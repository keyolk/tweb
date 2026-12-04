//! tweb __pane — the foreground process of a tmux browser pane.
//!
//! DESIGN.md section 5.2. The actual foreground process of every tmux browser pane.
//! Core job: spawn the Electron offscreen process and forward paint events (frames)
//! to the terminal as Kitty graphics on stdout.
//!
//! Minimum feature set:
//! - `tweb __pane <url>` → spawn Electron, load the URL
//! - paint event → Kitty graphics → shown in the terminal
//! - pane resize → Electron viewport resize
//! - pane kill → Electron shutdown, image delete

pub mod attach;
pub mod daemon_autostart;
pub mod display;
mod engine_app;
pub mod graphics;
pub mod hosted;
pub mod image_id;
pub mod image_sweep;
pub mod input;
pub mod launch_timeline;
pub mod outer_tmux;
pub mod pane_writer;
pub mod remote_terminal;
pub mod resize;
pub mod ssh;
pub mod terminal;
pub mod visibility;

use anyhow::{Context, Result};
use std::io::Write;
use std::process::Stdio;
use tokio::io::AsyncReadExt;
use tokio::process::Command;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum BrowserEngine {
    #[default]
    Electron,
    /// Pages in the user's Google Chrome over CDP, hosted by the Electron engine
    /// (`TWEB_BROWSER=chrome`, see electron/cdp/backend.cjs).
    Chrome,
    /// Pages in macOS WebKit, hosted by the Electron engine through the tweb-webkit process
    /// (`TWEB_BROWSER=webkit`, see electron/webkit/engine.cjs).
    Webkit,
}

#[derive(Clone, Debug)]
pub struct PaneOptions {
    pub engine: BrowserEngine,
    pub frame_rate: u16,
    pub adaptive_frame_rate: bool,
    pub restore_session: bool,
    /// `--ssh`: the pane's network goes through this host (see `ssh`). Electron engine only.
    pub ssh: Option<ssh::SshTarget>,
    /// `--transparent`: clear page backgrounds for this pane (see electron/transparent-pages.cjs).
    /// Only the flag; `page.transparent` in config.toml is read by the engine itself.
    pub transparent: bool,
}

impl Default for PaneOptions {
    fn default() -> Self {
        Self {
            engine: BrowserEngine::Electron,
            frame_rate: 30,
            adaptive_frame_rate: true,
            restore_session: false,
            ssh: None,
            transparent: false,
        }
    }
}

/// How many damage-patch image ids the engine reserves after the base id. Must match
/// `PATCH_ID_COUNT` in electron/main.cjs: the frontend deletes on paths the engine cannot
/// reach (a pane torn down under it), and deleting only the base leaves the patches on
/// screen — small strips of a page that is no longer there.
const PATCH_ID_COUNT: u32 = 8;

/// The byte a terminal in raw mode delivers when the user presses Ctrl-C.
///
/// It is a BYTE and not a signal, and that distinction is the whole of a defect this cost real
/// time to find. `RawModeGuard` enters raw mode with `cfmakeraw`, which clears `ISIG` — so the
/// terminal stops translating the interrupt character into SIGINT and hands it over as data.
/// Every signal handler in this file is therefore irrelevant to the key the user actually
/// presses: a pane with handlers installed for SIGINT still sat there when Ctrl-C arrived,
/// because no SIGINT was ever generated. The signal arms still matter for `tmux kill-pane`
/// (SIGHUP) and a plain `kill`; they were just never the answer to this.
const CTRL_C: u8 = 0x03;

/// Ctrl-C as a MODIFIED-KEY sequence, which is how it actually arrives here.
///
/// `terminal_setup` asks the terminal for modified keys — `CSI > 4 ; 2 m` inside tmux, Kitty
/// flags outside it — because the page needs to tell `Ctrl-[` from `Escape` and friends. The
/// consequence is that the interrupt character stops arriving as `0x03`: the terminal encodes it
/// as `CSI 99 ; 5 u`, unicode 99 (`c`) with modifier 5 (control).
///
/// Measured on the real thing, which is the only reason this is here: a pane logged
/// `input 1b5b39393b3575` for a keypress a byte-only check ignored, so Ctrl-C did nothing until
/// the user pressed it enough times to hit something else. A harness that types `0x03` into a
/// PTY never sees this, because nothing there turned modified keys on.
/// Other modifiers can ride alongside control — Ctrl-Shift-C, Ctrl-Alt-C and so on. The modifier
/// is a bitfield plus one: 5 is control, 6 adds shift, 7 adds alt. Only the control bit is
/// required, so this matches the prefix and checks the bit rather than listing the combinations,
/// and plain `CSI 99 ; 5 u` is just the case where no other bit is set. Ctrl-Shift-C is a copy
/// shortcut in many terminals and never reaches us, but a pane must not depend on which
/// combinations a terminal happens to intercept.
const CTRL_C_MODIFIED_PREFIX: &[u8] = b"\x1b[99;";

const PASTE_START: &[u8] = b"\x1b[200~";
const PASTE_END: &[u8] = b"\x1b[201~";

/// Whether `chunk` at `index` begins a modified-key Ctrl-C, and how many bytes it spans.
///
/// `CSI 99 ; <modifier> u`, accepted for any modifier whose control bit is set. Returns `None`
/// when this is not that sequence, so the caller can carry on scanning byte by byte.
fn modified_ctrl_c_at(chunk: &[u8], index: usize) -> Option<usize> {
    let rest = &chunk[index..];
    if !rest.starts_with(CTRL_C_MODIFIED_PREFIX) {
        return None;
    }
    let after = &rest[CTRL_C_MODIFIED_PREFIX.len()..];
    let digits = after
        .iter()
        .take_while(|byte| byte.is_ascii_digit())
        .count();
    if digits == 0 || after.get(digits) != Some(&b'u') {
        return None;
    }
    let modifier: u32 = std::str::from_utf8(&after[..digits]).ok()?.parse().ok()?;
    // The wire value is the bitfield plus one; bit 0 of the bitfield is control.
    if modifier == 0 || (modifier - 1) & 0b100 == 0 {
        return None;
    }
    Some(CTRL_C_MODIFIED_PREFIX.len() + digits + 1)
}

/// Tracks whether the bytes arriving are the user typing or a paste being delivered.
///
/// A paste can carry any byte, `0x03` included — clipboard content is not keystrokes, and
/// quitting the browser because someone pasted a control character would be worse than the bug
/// this exists for. tmux and modern terminals bracket a paste with `ESC[200~` and `ESC[201~`,
/// and both markers can land in the same read as the payload.
#[derive(Default)]
struct PasteTracker {
    inside: bool,
}

impl PasteTracker {
    /// Whether this chunk holds a Ctrl-C the user typed, and updates the paste state.
    ///
    /// Walks the chunk rather than testing `contains`, because the answer depends on WHERE the
    /// byte sits relative to the markers: a `0x03` after `ESC[200~` in the same read is pasted
    /// data, and one after `ESC[201~` is a keypress.
    fn typed_interrupt(&mut self, chunk: &[u8]) -> bool {
        let mut index = 0;
        while index < chunk.len() {
            let rest = &chunk[index..];
            if rest.starts_with(PASTE_START) {
                self.inside = true;
                index += PASTE_START.len();
                continue;
            }
            if rest.starts_with(PASTE_END) {
                self.inside = false;
                index += PASTE_END.len();
                continue;
            }
            if !self.inside {
                if chunk[index] == CTRL_C {
                    return true;
                }
                if modified_ctrl_c_at(chunk, index).is_some() {
                    return true;
                }
            }
            if let Some(span) = modified_ctrl_c_at(chunk, index) {
                index += span;
                continue;
            }
            index += 1;
        }
        false
    }
}

/// The directory the engine keeps per-pane runtime files in — its agent sockets, and the edit-mode
/// flag below. Same rule as `runtimeDir` in electron/agent-server.cjs.
fn agent_runtime_dir() -> std::path::PathBuf {
    if let Ok(dir) = std::env::var("TWEB_RUNTIME_DIR") {
        return std::path::PathBuf::from(dir);
    }
    if !cfg!(target_os = "macos") {
        if let Ok(dir) = std::env::var("XDG_RUNTIME_DIR") {
            return std::path::PathBuf::from(dir).join("tweb");
        }
    }
    // SAFETY: getuid(2) cannot fail.
    std::env::temp_dir().join(format!("tweb-{}", unsafe { libc::getuid() }))
}

/// Whether the pane is in edit mode, where Ctrl-C is the page's key and must not end the pane.
///
/// The engine writes `edit-<pane>` in its runtime directory while edit mode (Ctrl-;) is on —
/// see `setEditFlagFile` in electron/main.cjs. Only checked when a Ctrl-C arrives, so the stat
/// costs nothing the rest of the time. `pane` is the identity the engine names its files after:
/// the tmux pane id, or `pid-<engine pid>` on a bare terminal.
fn edit_mode_active(pane: &str) -> bool {
    agent_runtime_dir().join(format!("edit-{pane}")).exists()
}

/// Ends the engine process, and does not wait forever for it to agree.
///
/// SIGTERM first, because a clean exit lets the engine drop its own placements and save its
/// session. Then SIGKILL, because a SIGTERM the engine ignores is not hypothetical — measured
/// on a wedged pane, the engine sat through it and both processes had to be killed by hand.
/// An unbounded wait here reproduces exactly the defect this is fixing.
async fn end_engine(pid: Option<u32>) {
    let Some(pid) = pid else { return };
    let pid = pid as i32;
    // SAFETY: `kill` on a pid this process spawned; a reaped pid yields ESRCH, which is ignored.
    unsafe { libc::kill(pid, libc::SIGTERM) };
    for _ in 0..30 {
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        // SAFETY: signal 0 tests for existence without delivering anything.
        if unsafe { libc::kill(pid, 0) } != 0 {
            return;
        }
    }
    unsafe { libc::kill(pid, libc::SIGKILL) };
}

fn raw_kitty_delete(image_id: u32) -> String {
    let mut sequence = format!("\x1b_Ga=d,d=I,i={image_id},q=2\x1b\\");
    for slot in 0..PATCH_ID_COUNT {
        let patch = image_id + 1 + slot;
        sequence.push_str(&format!("\x1b_Ga=d,d=I,i={patch},q=2\x1b\\"));
    }
    sequence
}

fn resize_control_message(geometry: terminal::WindowGeometry) -> String {
    let size = geometry.size;
    if let Some((left, top)) = geometry.origin {
        format!(
            "RESIZE {} {} {} {} {} {}\n",
            size.cols, size.rows, size.width, size.height, left, top,
        )
    } else {
        format!(
            "RESIZE {} {} {} {}\n",
            size.cols, size.rows, size.width, size.height,
        )
    }
}

fn changed_geometry_message(
    previous: &mut Option<terminal::WindowGeometry>,
    current: Option<terminal::WindowGeometry>,
) -> Option<String> {
    let geometry = current?;
    if *previous == Some(geometry) {
        return None;
    }
    *previous = Some(geometry);
    Some(resize_control_message(geometry))
}

fn forward_changed_geometry(
    control_tx: &tokio::sync::mpsc::UnboundedSender<String>,
    previous: &mut Option<terminal::WindowGeometry>,
) -> bool {
    let current = terminal::window_geometry();
    tracing::debug!(?current, ?previous, "geometry poll");
    if let Some(message) = changed_geometry_message(previous, current) {
        let _ = control_tx.send(message);
        return true;
    }
    false
}

/// The tick that keeps the engine's view of this pane current: where it sits, how big it
/// is, and which terminal clients can see it. All three come from one chained `tmux` call
/// inside tmux, so a tick costs one child process instead of the three it would take to
/// ask separately — and the engine spawns none at all.
///
/// Outside tmux there is nothing to be visible *to*, so only geometry is forwarded and the
/// engine stays on its no-frontend default of always-visible.
///
/// Returns whether anything was pushed, which is what the poll's backoff runs on. A failed
/// probe counts as a change: it is no evidence the pane is settled, and staying fast is the
/// side that cannot leave a pane wrongly hidden.
fn forward_pane_state(
    control_tx: &tokio::sync::mpsc::UnboundedSender<String>,
    pane: &str,
    previous_geometry: &mut Option<terminal::WindowGeometry>,
    previous_visibility: &mut Option<String>,
) -> bool {
    if std::env::var_os("TMUX").is_none() {
        return forward_changed_geometry(control_tx, previous_geometry);
    }

    let Some(probe) = visibility::run_probe(pane) else {
        // A failed probe says nothing about the pane, so report nothing. Pushing a blank
        // result would land as "no client can see this pane" and stop painting.
        return true;
    };
    tracing::debug!(?probe, "pane probe");

    // `window_geometry()` is deliberately not called here: it would spawn its own tmux
    // child for placement this probe already has. The PTY ioctl fallback it also owns
    // only matters when tmux cannot answer, which is the branch that returned above.
    let mut changed = false;
    if let Some(message) = changed_geometry_message(previous_geometry, probe.geometry) {
        let _ = control_tx.send(message);
        changed = true;
    }
    if let Some(message) = visibility::changed_visibility_message(previous_visibility, &probe) {
        let _ = control_tx.send(message);
        changed = true;
    }
    changed
}

/// SIGUSR2 is the tmux hooks' "look now" (`image_sweep::WAKE_HOOKS`): a window or session
/// switch, attach/detach, zoom, or a pane moved. None of those sends SIGWINCH when the size
/// stays the same, and the poll may be at its slow end, so without this a pane that comes
/// into view would wait up to `SLOW_POLL` to paint.
fn wake_signal() -> tokio::signal::unix::Signal {
    tokio::signal::unix::signal(tokio::signal::unix::SignalKind::from_raw(libc::SIGUSR2))
        .expect("SIGUSR2")
}

/// The client TTYs that are actually showing this pane.
///
/// A delete written to a client TTY bypasses tmux, so the set has to be the panes a client
/// can really see rather than every client on the window. A zoomed window keeps its window
/// id while showing only its active pane, so matching on session and window alone treats
/// every other pane in that window as visible and writes escape bytes into a terminal that
/// is displaying something else. `electron/tmux-visibility.cjs` has always applied the zoom
/// rule; this is the same rule on the Rust side, so the two agree about what "visible" means.
fn matching_client_ttys(identity: &str, clients: &str) -> Vec<String> {
    let mut identity_fields = identity.trim().split('\t');
    let Some(session) = identity_fields.next() else {
        return Vec::new();
    };
    let Some(window) = identity_fields.next() else {
        return Vec::new();
    };
    // An identity without a pane id predates the zoom rule; falling back to window-only
    // matching keeps such a caller working rather than silently deleting nothing.
    let pane = identity_fields.next();
    clients
        .lines()
        .filter_map(|line| {
            let mut fields = line.split('\t');
            let tty = fields.next()?;
            let client_session = fields.next()?;
            let client_window = fields.next()?;
            if client_session != session || client_window != window || tty.is_empty() {
                return None;
            }
            let zoomed = fields.next().unwrap_or("");
            let active_pane = fields.next().unwrap_or("");
            if zoomed == "1" {
                // Only the active pane is on screen for this client.
                let pane = pane?;
                if active_pane != pane {
                    return None;
                }
            }
            Some(tty.to_string())
        })
        .collect()
}

fn visible_client_ttys(pane: &str) -> Vec<String> {
    let Ok(identity) = std::process::Command::new("tmux")
        .args([
            "display-message",
            "-p",
            "-t",
            pane,
            "#{session_name}\t#{window_id}\t#{pane_id}",
        ])
        .output()
    else {
        return Vec::new();
    };
    let Ok(clients) = std::process::Command::new("tmux")
        .args([
            "list-clients",
            "-F",
            "#{client_tty}\t#{client_session}\t#{window_id}\t#{window_zoomed_flag}\t#{pane_id}",
        ])
        .output()
    else {
        return Vec::new();
    };
    if !identity.status.success() || !clients.status.success() {
        return Vec::new();
    }
    matching_client_ttys(
        &String::from_utf8_lossy(&identity.stdout),
        &String::from_utf8_lossy(&clients.stdout),
    )
}

/// Removes the image both from the pane PTY and from every terminal client watching
/// this tmux window. PTY output can be lost while the pane is shutting down, so the
/// raw command also goes to the client TTYs.
///
/// Under a laptop tmux (`outer_tmux`) the pane's copy is wrapped once more, and a client TTY's —
/// written past this tmux but not past the laptop's, which drops a raw APC — is wrapped once.
fn write_kitty_delete(image_id: u32, pane: &str) {
    let delete = raw_kitty_delete(image_id);
    let in_tmux = std::env::var_os("TMUX").is_some();
    let outer = outer_tmux::current();
    let sequence = outer_tmux::passthrough(&delete, in_tmux, outer.as_ref());
    let _ = std::io::stdout().write_all(sequence.as_bytes());
    let _ = std::io::stdout().flush();

    if !in_tmux {
        return;
    }
    let client_delete = outer_tmux::passthrough(&delete, false, outer.as_ref());
    for tty in visible_client_ttys(pane) {
        if let Ok(mut client) = std::fs::OpenOptions::new().write(true).open(tty) {
            let _ = client.write_all(client_delete.as_bytes());
            let _ = client.flush();
        }
    }
}

/// Marks the current tmux pane as a TWeb browser. The root key binding enables
/// browser passthrough mode only in panes carrying this marker.
struct TmuxPaneMarker {
    pane: Option<String>,
}

impl TmuxPaneMarker {
    fn install(pane: &str) -> Self {
        if std::env::var_os("TMUX").is_some() {
            let _ = std::process::Command::new("tmux")
                .args(["set-option", "-p", "-t", pane, "@tweb_browser", "1"])
                .status();
            Self {
                pane: Some(pane.to_string()),
            }
        } else {
            Self { pane: None }
        }
    }
}

impl Drop for TmuxPaneMarker {
    fn drop(&mut self) {
        if let Some(pane) = &self.pane {
            // `@tweb_edit` too: the engine sets it while edit mode is on, and a pane left with it
            // would re-arm the passthrough key table each time focus came back to its shell.
            for option in ["@tweb_browser", "@tweb_edit"] {
                let _ = std::process::Command::new("tmux")
                    .args(["set-option", "-p", "-u", "-t", pane, option])
                    .status();
            }
        }
    }
}

/// Runs tweb __pane on the default Electron engine.
pub async fn run(url: &str) -> Result<()> {
    run_with_options(url, PaneOptions::default()).await
}

/// Runs tweb __pane on the chosen browser engine and frame policy.
pub async fn run_with_options(url: &str, options: PaneOptions) -> Result<()> {
    tracing::info!(url, ?options, "tweb __pane starting");
    // Where this pane's start-up time goes, written to launch.log when the page has loaded or the
    // pane ends; see `launch_timeline`.
    let _launch = launch_timeline::begin(
        &std::env::var("TMUX_PANE").unwrap_or_else(|_| "%0".to_string()),
        &format!("{:?}", options.engine).to_lowercase(),
        url,
    );

    // The WebKit engine's page host is WKWebView. Elsewhere the host binary exists only to say
    // so, and an engine that spawned it would sit on a blank pane; refusing here says it first.
    if options.engine == BrowserEngine::Webkit && !cfg!(target_os = "macos") {
        anyhow::bail!(
            "--engine webkit needs macOS (WKWebView); the default Electron engine runs here"
        );
    }

    // Before anything is installed or entered: a terminal that cannot render Kitty graphics
    // would otherwise get a running engine writing escape sequences at a pane that shows
    // nothing (DESIGN.md 5.2's missing text fallback). The probe reads stdin, so it has to
    // happen before the input loop takes it, and the message has to be written before the
    // alternate screen is entered or leaving the screen would erase it.
    //
    // This refuses only on proof — see `graphics::gate`. Inside tmux, on a pipe, or against
    // a terminal that never answers, it starts exactly as it did before this existed.
    let support = terminal::probe_graphics_support();
    let assume = std::env::var_os("TWEB_ASSUME_GRAPHICS").is_some();
    tracing::info!(?support, assume, "terminal graphics capability");
    if graphics::gate(support, assume) == graphics::Gate::Refuse {
        eprint!("{}", graphics::unsupported_message());
        // A clean exit rather than an error: the message above is the whole diagnosis, and
        // returning `Err` would stack anyhow's error formatting on top of text written to be
        // read as-is. Nothing here failed — tweb declined to start something unusable.
        return Ok(());
    }

    // Before the input loop takes stdin, for the same reason as the probe above: the reply is
    // read here or it arrives at the page as typing. A no-op unless the pixel size is unknown.
    if let Some(cell) = terminal::learn_cell_size() {
        tracing::info!(?cell, "cell size learned from the terminal");
    }

    let pane = std::env::var("TMUX_PANE").unwrap_or_else(|_| "%0".to_string());
    tracing::info!(pane = %pane, "tmux pane identity");

    // Before raw mode and the alternate screen, because ssh may need to ask the person in this
    // pane for a password or a host-key decision, and this is the last point where they can see
    // the question and type an answer. Held for the rest of this function: dropping it is what
    // ends ssh, so the tunnel lives exactly as long as the pane does (see `ssh`).
    let tunnel = match &options.ssh {
        Some(target) => {
            if options.engine != BrowserEngine::Electron {
                // The CLI refuses this first; kept so `__pane` cannot be talked into it either.
                anyhow::bail!("--ssh needs the Electron engine");
            }
            eprintln!("tweb: connecting to {} over ssh…", target.destination);
            let log = ssh::log_path(engine_app::cache_root().join("logs"), &pane);
            Some(ssh::open(target, &log)?)
        }
        None => None,
    };
    let _pane_marker = TmuxPaneMarker::install(&pane);

    // Enable raw terminal mode and browser input (mouse/Kitty keyboard).
    let _raw_guard = terminal::RawModeGuard::enter()?;
    let _input_guard = terminal::InputModeGuard::enter();
    // Declared after the others so it is dropped first: the screen has to still be
    // ours when the image is deleted, or the placement outlives the screen it was
    // put on.
    let _screen_guard = terminal::ScreenGuard::enter();

    // Spawn the engine process. stdin is the resize/raw input control channel, and
    // stdout is inherited so the engine writes Kitty graphics to the terminal itself.
    let initial_geometry = terminal::window_geometry();
    // Kitty image ids live in a terminal-wide namespace and a pane owns a whole range of it, so
    // this is allocated from the pane's *identity* rather than from this process. It used to be
    // `std::process::id()`: pids are consecutive, so two frontends at 30005 and 30007 put the
    // second one's base image inside the first one's patch pool, and one pane's damage patch then
    // overwrote the other pane's page. See `image_id`.
    let image_id = image_id::base_for(
        twebd::tmux::server_identity_from(std::env::var("TMUX").ok().as_deref())
            .as_deref()
            .unwrap_or_default(),
        &pane,
        std::process::id(),
    );
    // Before the pid is recorded where the wake hooks find it: SIGUSR2's default action ends
    // the process, so a window switch in the moment between the record and the poll loop
    // taking the signal would have killed this pane. tokio keeps one handler per signal for the
    // process, so this registration also covers the loops that ask for SIGUSR2 later, and a
    // handler (unlike SIG_IGN) is not inherited by the engine across exec.
    let _early_wake = wake_signal();
    // Recorded so a pane killed before its teardown runs still has its image deleted, by the
    // tmux hooks installed beside it. See `image_sweep`.
    let _image_registration = image_sweep::Registration::record(&pane, image_id);
    image_sweep::install_hooks();

    // The daemon path, off unless asked for. Every uncertainty inside this call falls through to
    // the spawn below, which is the path that ships — so a pane that opted in and found no daemon,
    // an incompatible daemon, or a daemon whose engine cannot host, behaves exactly as it does
    // today rather than degrading.
    //
    // A pane on a tunnel is not offered to the daemon: the hosted engine's panes share one session,
    // and a proxy is a property of a session, so hosting it would reroute every other hosted pane
    // through this pane's ssh. Its own engine has a session nobody else uses.
    //
    // Where the terminal is decides how whole frames travel; see `remote_terminal`. Decided
    // before hosting is considered, because a hosted engine is a daemon's, and its frame medium is
    // one setting for every pane it serves.
    let medium = remote_terminal::decide(&remote_terminal::observe());
    tracing::info!(medium = medium.medium.as_str(), remote = medium.remote, reason = %medium.reason,
        "frame medium");
    let hosted = if medium.medium != remote_terminal::Medium::File {
        Some(HostedOutcome::Spawn(attach::SpawnReason::InlineFrames(
            medium.reason.clone(),
        )))
    } else if tunnel.is_none() {
        Some(host_until_settled(url, &options, &pane, image_id).await)
    } else {
        None
    };
    let mut options = options;
    match hosted {
        Some(HostedOutcome::Finished) => return Ok(()),
        Some(HostedOutcome::Spawn(reason)) if !matches!(reason, attach::SpawnReason::FlagOff) => {
            tracing::info!(reason = %reason, "spawning this pane's own engine");
            // Its own engine writes the tty itself, so nothing after this is visible from here.
            launch_timeline::route(&format!("spawn ({reason})"));
            launch_timeline::finish();
            record_fallback(&pane, &reason);
            options.restore_session |= restores_after(&reason);
        }
        Some(HostedOutcome::Spawn(reason)) => {
            launch_timeline::route(&format!("spawn ({reason})"));
            launch_timeline::finish();
        }
        None => {
            launch_timeline::route("spawn (ssh tunnel)");
            launch_timeline::finish();
        }
    }

    let (mut command, engine_description) = match options.engine {
        BrowserEngine::Electron | BrowserEngine::Chrome | BrowserEngine::Webkit => {
            let (electron_path, electron_dir) = find_electron()?;
            tracing::debug!(path = %electron_path.display(), dir = %electron_dir.display(),
                "resolved electron engine");
            let description = format!(
                "{} (app dir {})",
                electron_path.display(),
                electron_dir.display()
            );
            // Linux only: the headless display backend on a machine with no display server, and
            // the sandbox decision. A machine that cannot sandbox the renderers stops here with
            // the reason, rather than inside Chromium with "No usable sandbox!".
            let switches = twebd::chromium_platform::engine_switches(&electron_path)
                .map_err(anyhow::Error::msg)?;
            let mut command = Command::new(&electron_path);
            command
                .args(&switches)
                .arg(".")
                .arg("--tweb-frame-rate")
                .arg(options.frame_rate.to_string())
                .arg("--tweb-adaptive-frame-rate")
                .arg(if options.adaptive_frame_rate {
                    "1"
                } else {
                    "0"
                })
                .current_dir(electron_dir);
            if options.transparent {
                command.arg("--tweb-transparent").arg("1");
            }
            command.arg(url);
            match options.engine {
                BrowserEngine::Chrome => {
                    command.env("TWEB_BROWSER", "chrome");
                }
                BrowserEngine::Webkit => {
                    command.env("TWEB_BROWSER", "webkit");
                }
                BrowserEngine::Electron => {}
            }
            // The page host is found beside this binary, so the engine and its host are one
            // build; electron/webkit/helper.cjs falls back to a checkout or PATH. Given to every
            // engine, not only a WebKit pane's: any tab can be moved to WebKit later (the engine
            // badge, engine.webkit_sites).
            if cfg!(target_os = "macos") {
                if let Some(host) = find_webkit() {
                    command.env("TWEB_WEBKIT", host);
                }
            }
            // Every engine kind reads the pointer and trackpad the same way, through the helper
            // beside this binary (electron/native-input.cjs falls back to a checkout or PATH).
            if let Some(helper) = find_sibling("TWEB_NATIVE_INPUT", "tweb-native-input") {
                command.env("TWEB_NATIVE_INPUT", helper);
            }
            (command, description)
        }
    };
    command
        .stdin(Stdio::piped())
        // stdout is the Kitty graphics channel and has to stay.
        .stdout(Stdio::inherit())
        .stderr(engine_stderr())
        .env("TWEB_FRONTEND_PID", std::process::id().to_string())
        // The CLI that started this engine, so the engine can open a site from
        // `engine.chrome_sites` with `tweb split --engine chrome` beside this pane — the same
        // build, not whichever `tweb` is first on PATH.
        .env(
            "TWEB_BIN",
            std::env::current_exe().unwrap_or_else(|_| std::path::PathBuf::from("tweb")),
        )
        .env("TWEB_IMAGE_ID", image_id.to_string())
        .env(
            "TWEB_RESTORE_SESSION",
            if options.restore_session { "1" } else { "0" },
        )
        .env("TWEB_URL", url)
        .env(remote_terminal::TRANSPORT_VARIABLE, medium.medium.as_str())
        .env(remote_terminal::REASON_VARIABLE, &medium.reason)
        .env(
            remote_terminal::REMOTE_VARIABLE,
            if medium.remote { "1" } else { "0" },
        );
    // The engine watches the laptop tmux file itself (electron/outer-tmux.cjs): the laptop pane
    // moves, hides and comes back while the page runs, and a hidden one must get no frames. The
    // path is resolved here, from the pane's environment, and not set at all when nesting is off.
    if let Some(path) = outer_tmux::path() {
        command.env(outer_tmux::FILE_VARIABLE, path);
    }
    // A headless engine has no display to read its scale from, and would render a Retina pane at
    // 1x — every page at half size. The cell height stands in; an explicit setting still wins.
    if twebd::chromium_platform::is_headless(
        std::env::var("DISPLAY").ok().as_deref(),
        std::env::var("WAYLAND_DISPLAY").ok().as_deref(),
    ) && cfg!(target_os = "linux")
        && std::env::var_os("TWEB_DEVICE_SCALE_FACTOR").is_none()
    {
        if let Some(size) = initial_geometry.as_ref().map(|geometry| geometry.size) {
            if size.rows > 0 {
                let scale = remote_terminal::scale_for_cell_height(
                    f64::from(size.height) / f64::from(size.rows),
                );
                tracing::info!(scale, "headless engine: scale from the cell height");
                command.env("TWEB_DEVICE_SCALE_FACTOR", scale.to_string());
            }
        }
    }
    if let Some(tunnel) = &tunnel {
        // The engine applies the proxy to its session and moves its profile to one of its own
        // for this destination; see `remoteNetwork` in electron/main.cjs.
        command
            .env("TWEB_PROXY_SERVER", tunnel.proxy_rules())
            .env("TWEB_REMOTE", &tunnel.destination);
    }
    if let Some(geometry) = initial_geometry {
        if let Some((left, top)) = geometry.origin {
            command.env("TWEB_PANE_ORIGIN", format!("{left},{top}"));
        }
        let size = geometry.size;
        command.env(
            "TWEB_VIEWPORT",
            format!("{},{},{},{}", size.cols, size.rows, size.width, size.height),
        );
    }
    let mut child = command
        .spawn()
        .with_context(|| format!("failed to spawn browser engine: {engine_description}"))?;

    let child_stdin = child.stdin.take();
    let child_id = child.id();
    tracing::debug!(pid = ?child_id, "browser engine spawned");

    // Engine stdin carries resize/raw input control messages and is never mixed with terminal input.
    let (control_tx, mut control_rx) = tokio::sync::mpsc::unbounded_channel::<String>();
    let control_handle = tokio::spawn(async move {
        use tokio::io::AsyncWriteExt;
        let Some(mut stdin) = child_stdin else {
            return;
        };
        while let Some(message) = control_rx.recv().await {
            if stdin.write_all(message.as_bytes()).await.is_err() {
                break;
            }
            if stdin.flush().await.is_err() {
                break;
            }
        }
    });

    // Input task: forward every raw byte to Electron. Whether Ctrl-C quits or goes to
    // the page is also Electron's call, since it is the side that knows the browser mode.
    // Hex framing keeps newlines, escape sequences and UTF-8 chunks intact on the way over.
    let input_handle = tokio::spawn({
        let control_tx = control_tx.clone();
        async move {
            let mut tty = tokio::io::stdin();
            let mut buf = [0u8; 256];
            let mut paste = PasteTracker::default();
            let edit_identity = std::env::var("TMUX_PANE")
                .unwrap_or_else(|_| format!("pid-{}", child_id.unwrap_or_default()));

            loop {
                match tty.read(&mut buf).await {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        // Ctrl-C ends the pane, and is NOT forwarded — see `CTRL_C` for why this
                        // is the only place that can see it. Ending the engine is what unblocks
                        // the `child.wait()` below, and the image delete after it then runs.
                        if paste.typed_interrupt(&buf[..n]) && !edit_mode_active(&edit_identity) {
                            end_engine(child_id).await;
                            break;
                        }
                        let mut hex = String::with_capacity(n * 2 + 7);
                        hex.push_str("INPUT ");
                        for byte in &buf[..n] {
                            use std::fmt::Write as _;
                            let _ = write!(hex, "{byte:02x}");
                        }
                        hex.push('\n');
                        if control_tx.send(hex).is_err() {
                            break;
                        }
                    }
                }
            }
        }
    });

    // SIGWINCH and tmux geometry polling are used together: tmux may not send SIGWINCH
    // for a layout change that moves the pane without changing its size. The same tick
    // carries visibility, which tmux cannot push at all — DESIGN.md 5.2 puts that
    // lifecycle here, and the engine no longer polls tmux for it.
    // SIGUSR1 is how Electron asks the frontend — the owner of the PTY stdout — to
    // re-declare keyboard mode after its native DevTools reset the terminal modes.
    let sig_handle = tokio::spawn({
        let control_tx = control_tx.clone();
        let pane = pane.clone();
        async move {
            let mut sighup = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::hangup())
                .expect("SIGHUP");
            let mut sigterm =
                tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
                    .expect("SIGTERM");
            let mut sigwinch = tokio::signal::unix::signal(
                tokio::signal::unix::SignalKind::from_raw(libc::SIGWINCH),
            )
            .expect("SIGWINCH");
            let mut sigusr1 = tokio::signal::unix::signal(
                tokio::signal::unix::SignalKind::from_raw(libc::SIGUSR1),
            )
            .expect("SIGUSR1");
            let mut sigusr2 = wake_signal();
            // Backs off while nothing changes; see `visibility::PollBackoff`.
            let mut backoff = visibility::PollBackoff::new();
            let mut previous_geometry = initial_geometry;
            // Nothing has been pushed yet, so the first tick always sends — which is what
            // gets the engine off its no-frontend default and onto the real answer.
            let mut previous_visibility = None;
            let poll = tokio::time::sleep(std::time::Duration::ZERO);
            tokio::pin!(poll);
            loop {
                let probe_now = tokio::select! {
                    // Bounded, for the same reason the typed-interrupt path is: a SIGTERM the
                    // engine ignores used to leave this pane waiting on it forever.
                    _ = sighup.recv() => { end_engine(child_id).await; false }
                    _ = sigterm.recv() => { end_engine(child_id).await; false }
                    _ = sigwinch.recv() => { backoff.reset(); true }
                    _ = sigusr2.recv() => { backoff.reset(); true }
                    _ = &mut poll => true,
                    _ = sigusr1.recv() => {
                        if std::env::var_os("TWEB_DEBUG").is_some() {
                            eprintln!("tweb-pane: keyboard mode restore signal");
                        }
                        terminal::restore_tracked_keyboard_mode();
                        false
                    }
                };
                if probe_now {
                    let changed = forward_pane_state(
                        &control_tx,
                        &pane,
                        &mut previous_geometry,
                        &mut previous_visibility,
                    );
                    let wait = backoff.after_probe(changed);
                    poll.as_mut().reset(tokio::time::Instant::now() + wait);
                }
            }
        }
    });

    // Wait for the child to exit.
    let status = child.wait().await;
    tracing::info!(?status, engine = ?options.engine, "browser engine exited");

    // Even if the engine died abnormally, drop this pane's image from the pane PTY and the real clients.
    write_kitty_delete(image_id, &pane);
    // After the engine, so no page is left loading through a proxy that has already gone.
    drop(tunnel);

    input_handle.abort();
    sig_handle.abort();
    control_handle.abort();

    Ok(())
}

/// The geometry a `host` request carries.
///
/// A pane that has not been measured yet sends zeroes and no origin rather than a made-up size:
/// the engine's rule for an unmeasured origin is "leave the anchor alone", which is not what an
/// origin of `(0, 0)` means — that is the window's top-left, and anchoring there would jump the
/// pane to the corner for one frame on every cold start.
fn host_geometry(measured: Option<terminal::WindowGeometry>) -> twebd::protocol::PaneGeometry {
    match measured {
        Some(geometry) => twebd::protocol::PaneGeometry {
            cols: geometry.size.cols,
            rows: geometry.size.rows,
            width: u32::from(geometry.size.width),
            height: u32::from(geometry.size.height),
            origin: geometry.origin,
        },
        None => twebd::protocol::PaneGeometry {
            cols: 0,
            rows: 0,
            width: 0,
            height: 0,
            origin: None,
        },
    }
}

/// This pane's tty, for the daemon's diagnostics.
///
/// Deliberately *not* a write target: frames come back over the connection and are written by this
/// process, which is already the sole writer of this pty. An engine that opened this path would be
/// a second writing process, and no in-process writer can serialise across that.
/// This pane's tmux window identity, for the hosted engine's window-session slot.
///
/// Probed here because a hosted engine cannot probe it: the query needs a pane id, and the only one
/// a host has is the daemon's. The field order matches what the per-pane engine reads from its own
/// `tmux display-message`, so both paths build the same identity and the same session key.
///
/// `None` outside tmux or when any field is missing, which costs the pane its window session and
/// nothing else — the state every hosted pane was in before this.
fn tmux_window_identity(pane: &str) -> Option<twebd::protocol::TmuxWindowIdentity> {
    let output = std::process::Command::new("tmux")
        .args([
            "display-message",
            "-p",
            "-t",
            pane,
            "#{socket_path}\t#{start_time}\t#{session_name}\t#{window_id}\t#{window_index}",
        ])
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8(output.stdout).ok()?;
    let mut fields = text.trim_end_matches('\n').split('\t');
    let socket_path = fields.next()?.to_string();
    let server_started_at = fields.next()?.to_string();
    let session = fields.next()?.to_string();
    let window_id = fields.next()?.to_string();
    let window_index = fields.next()?.to_string();
    // Refused rather than sent partial: the engine cannot key a slot without all of them, and a
    // half identity would disable session restore silently instead of visibly.
    if socket_path.is_empty()
        || server_started_at.is_empty()
        || session.is_empty()
        || window_id.is_empty()
        || window_index.is_empty()
    {
        return None;
    }
    Some(twebd::protocol::TmuxWindowIdentity {
        socket_path,
        server_started_at,
        session,
        window_id,
        window_index,
        pane: pane.to_string(),
    })
}

fn pane_tty() -> Option<String> {
    // A tty this process cannot name is not a fault: it only costs the daemon a diagnostic.
    let path = unsafe { libc::ttyname(0) };
    if path.is_null() {
        return None;
    }
    unsafe { std::ffi::CStr::from_ptr(path) }
        .to_str()
        .ok()
        .map(str::to_string)
}

/// The `ENGINE` a hosted pane's first tab opens on, or `None` for the host's own (Electron).
fn first_tab_engine(engine: BrowserEngine) -> Option<&'static str> {
    match engine {
        BrowserEngine::Electron => None,
        BrowserEngine::Chrome => Some("chrome"),
        BrowserEngine::Webkit => Some("webkit"),
    }
}

/// What a pane does after its retry budget, given why it is still not hosted.
#[derive(Debug, PartialEq, Eq)]
enum AfterBudget {
    /// Start an engine of its own.
    Spawn,
    /// Keep waiting for the daemon, `delay` before the next try, with a message in the pane.
    Wait(std::time::Duration),
}

/// How long a pane waits between tries once its budget is spent on [`EngineUnavailable`], by how
/// many waits it has done: doubling from 2s, capped at 30s.
///
/// EngineUnavailable means a daemon is running and its engine cannot host — on 2026-11-17 a build
/// missing a module, so the daemon's engine died on start. Falling back then is the one move that
/// cannot be undone: every pane started an Electron engine of its own on the shared profile, they
/// kept its storage locks after the daemon was fixed and restarted twice, and every hosted pane
/// opened afterwards could not open its service worker or CacheStorage (YouTube icons blank) until
/// those engines were killed by hand. A pane that waits, says so, and attaches the moment the
/// daemon can host costs a blank pane for as long as the daemon is broken; a fallback cost every
/// hosted pane its storage for as long as the fallback engines lived. `TWEB_DAEMON=0` still opts a
/// pane out of the daemon entirely.
///
/// [`EngineUnavailable`]: twebd::protocol::RefusalReason::EngineUnavailable
fn after_budget(reason: &attach::SpawnReason, waits: u32) -> AfterBudget {
    match reason {
        attach::SpawnReason::Refused(twebd::protocol::RefusalReason::EngineUnavailable, _) => {
            let seconds = 2u64.saturating_mul(1u64 << waits.min(4)).min(30);
            AfterBudget::Wait(std::time::Duration::from_secs(seconds))
        }
        // Once a pane is waiting, the daemon was alive a moment ago: a restart in between answers
        // `ConnectFailed` or ends a session, and is a reason to keep waiting, not to fall back.
        attach::SpawnReason::ConnectFailed(_)
        | attach::SpawnReason::DaemonStartFailed(_)
        | attach::SpawnReason::HostedSessionLost(_)
            if waits > 0 =>
        {
            AfterBudget::Wait(std::time::Duration::from_secs(2))
        }
        _ => AfterBudget::Spawn,
    }
}

/// Shows why the pane is blank while it waits for the daemon. Written by this process, which is
/// the pane's only writer; erased before the next try so a hosted page does not paint over it.
fn show_waiting(reason: &attach::SpawnReason, delay: std::time::Duration) {
    use std::io::Write as _;
    let text = format!(
        "\x1b[2J\x1b[H tweb: the daemon's engine cannot host this pane yet.\r\n\r\n \
         {reason}\r\n\r\n Trying again in {}s. Not starting an engine of its own: it would share \
         the profile with the daemon's and break storage in every hosted pane.\r\n Check \
         `tweb doctor` / `twebd status`, or close this pane.\r\n",
        delay.as_secs()
    );
    let mut out = std::io::stdout();
    let _ = out.write_all(text.as_bytes()).and_then(|()| out.flush());
}

fn clear_waiting() {
    use std::io::Write as _;
    let mut out = std::io::stdout();
    let _ = out.write_all(b"\x1b[2J\x1b[H").and_then(|()| out.flush());
}

/// What a hosted attempt produced.
enum HostedOutcome {
    /// The pane ran hosted and has ended. The caller returns.
    Finished,
    /// Spawn an engine for this pane — today's path, with the reason for the log.
    Spawn(attach::SpawnReason),
}

/// Whether the engine this pane falls back to restores the window's tabs instead of opening `url`.
///
/// A pane opened with a URL starts without restoring (`tweb open youtube.com` means that page). But
/// once hosting has run, the URL is history: the person has since opened tabs, and the hosted engine
/// saved them to the window session as it went. A daemon restart (`tweb daemon restart`, an
/// upgrade) ends every hosted session, and reopening the URL dropped all of them — measured: two
/// panes with four tabs between them came back with one each, the first URL each was opened with.
fn restores_after(reason: &attach::SpawnReason) -> bool {
    matches!(reason, attach::SpawnReason::HostedSessionLost(_))
}

/// How many times, and how far apart, a pane whose hosted session ended goes back to the daemon
/// before it starts an engine of its own. A daemon restart (an upgrade, `tweb daemon restart`) ends
/// every session at once and the new daemon's engine is up within a few seconds.
const REATTACH_ATTEMPTS: u32 = 6;
const REATTACH_DELAY: std::time::Duration = std::time::Duration::from_millis(750);

/// How long a hosted session has to have run for its end to start a fresh budget.
///
/// The budget is for one outage, not for the pane's life. It used to be one `for` loop over the
/// pane's whole life, and every hosted session is one turn of it, so each `tweb daemon restart`
/// spent an attempt: a pane that had lived through six restarts started an engine of its own at the
/// seventh, from the app embedded in its (old) binary. Seen 2026-11-26: four panes opened on
/// Nov 23-24 came back from a restart on their own engines running that old app, without the fixes
/// just installed, while three opened on Nov 25 went back to the daemon.
///
/// A session that ended at once is not a recovery: an engine that dies on every attach must still
/// use the budget up, so only a session that ran this long resets it.
const SETTLED_SESSION: std::time::Duration = std::time::Duration::from_secs(30);

/// The reattach attempts used so far, after a hosted try that ran for `ran` and ended with `reason`.
fn attempts_after(used: u32, reason: &attach::SpawnReason, ran: std::time::Duration) -> u32 {
    if matches!(reason, attach::SpawnReason::HostedSessionLost(_)) && ran >= SETTLED_SESSION {
        0
    } else {
        used
    }
}

/// [`try_hosted`], and again after a lost session or a daemon that could not be reached, until the
/// pane finishes or a lasting reason says to spawn.
///
/// The unreachable daemon is the cold start: N panes opening at once (a tmux restore, respawning
/// them after an upgrade) all race to start twebd, and the ones that lose the race for a moment saw
/// `DaemonStartFailed` or `ConnectFailed` and started engines of their own. Measured: six panes
/// respawned together, three ended on their own engines beside the daemon's.
///
/// Falling back at once was the wrong move: every Electron engine opens the same profile directory,
/// and Chromium's storage is one-process-at-a-time (LevelDB locks). Measured after a daemon restart:
/// six panes each started an engine and the new daemon's engine came up six seconds later, the
/// storage locks were split among them (Local Storage and the service worker database to one,
/// the file system to another, none to the daemon's), and in the daemon's panes `caches.open` and
/// `indexedDB.open` never settled. YouTube draws its icons out of CacheStorage, so its logo and
/// every icon stayed blank; every site keeping state in IndexedDB stalled the same way.
async fn host_until_settled(
    url: &str,
    options: &PaneOptions,
    pane: &str,
    image_id: u32,
) -> HostedOutcome {
    let mut started = std::time::Instant::now();
    let mut outcome = try_hosted(url, options.clone(), pane, image_id).await;
    let mut again = options.clone();
    let mut used = 0;
    loop {
        let reason = match &outcome {
            HostedOutcome::Spawn(reason @ attach::SpawnReason::HostedSessionLost(_)) => {
                // What the session was showing is in the window session by now (`restores_after`).
                again.restore_session = true;
                reason
            }
            HostedOutcome::Spawn(
                reason @ (attach::SpawnReason::DaemonStartFailed(_)
                | attach::SpawnReason::ConnectFailed(_)),
            ) => reason,
            // A daemon stopped while its engine is still starting answers every pane waiting on
            // that start with this refusal ("engine exited before declaring itself a pane host"),
            // and the next daemon is a moment away. On 2026-11-06 a pane started its own engine
            // 1.7s after `tweb daemon restart`, well inside this loop's budget: something lasting
            // sent it away, and this refusal is the one a restart produces.
            HostedOutcome::Spawn(
                reason @ attach::SpawnReason::Refused(
                    twebd::protocol::RefusalReason::EngineUnavailable,
                    _,
                ),
            ) => reason,
            _ => return outcome,
        };
        used = attempts_after(used, reason, started.elapsed()) + 1;
        if used > REATTACH_ATTEMPTS {
            break;
        }
        tracing::info!(%reason, attempt = used, "not hosted yet; going back to the daemon");
        tokio::time::sleep(REATTACH_DELAY).await;
        started = std::time::Instant::now();
        outcome = try_hosted(url, again.clone(), pane, image_id).await;
    }
    // The budget is spent. A daemon whose engine cannot host is waited out rather than fallen back
    // from; see `after_budget`.
    let mut waits = 0;
    while let HostedOutcome::Spawn(reason) = &outcome {
        let AfterBudget::Wait(delay) = after_budget(reason, waits) else {
            break;
        };
        if matches!(reason, attach::SpawnReason::HostedSessionLost(_)) {
            again.restore_session = true;
        }
        tracing::warn!(%reason, waits, ?delay, "daemon engine cannot host; waiting instead of spawning");
        show_waiting(reason, delay);
        tokio::time::sleep(delay).await;
        clear_waiting();
        waits = waits.saturating_add(1);
        outcome = try_hosted(url, again.clone(), pane, image_id).await;
    }
    outcome
}

/// Runs this pane against the daemon, or says why it cannot be.
///
/// The frontend keeps every job it has on the spawn path except starting a process: it still owns
/// the terminal, raw input, geometry and visibility polling, and — decisively — it is still the
/// only writer of this pane's pty. That is not incidental. A pty write is not atomic at any size,
/// and the frontend already writes caret, cursor-shape and teardown sequences to this tty, so
/// routing frames through it is what keeps one serialising writer per pane tty.
async fn try_hosted(url: &str, options: PaneOptions, pane: &str, image_id: u32) -> HostedOutcome {
    let socket = twebd::paths::socket_path_in(&twebd::paths::runtime_dir());
    let flag = std::env::var(attach::DAEMON_FLAG).ok();
    // A Chrome- or WebKit-first pane is hosted too, with its first tab moved to that engine by the
    // host (`ENGINE` line). It used to skip the daemon and start an engine of its own — an Electron
    // process on the same profile directory as the daemon's — which split the profile's storage
    // locks between the two: measured 2026-11-18, a `tweb split --engine chrome` pane held the
    // service-worker and Local Storage locks, and YouTube icons went blank in every hosted pane.
    // The host's ATTACH has no field for it, and a hosted engine reads `page.transparent` from
    // config.toml for every pane anyway. Only the per-pane flag needs a per-pane engine.
    if options.transparent {
        return HostedOutcome::Spawn(attach::SpawnReason::FlagOff);
    }
    // Decided BEFORE the daemon is started or consulted: a pane that opted out, or one asking for
    // something a host cannot do, must cost nothing — no binary lookup, no process spawn, no wait.
    if let Err(reason) = attach::initial_route(flag.as_deref()) {
        return HostedOutcome::Spawn(reason);
    }
    // Nothing else starts the supervisor — no service manager entry, no login hook — so a user who
    // has never run `twebd serve` would otherwise never have one, and every pane would fall back
    // while looking like the daemon was simply not wanted. N panes starting at once all try; the
    // `flock` in `twebd serve` decides, and the losers exit 0. See `daemon_autostart`.
    if let Err(err) = daemon_autostart::ensure_running(&socket) {
        tracing::debug!(%err, "no twebd for this pane");
        return HostedOutcome::Spawn(attach::SpawnReason::DaemonStartFailed(err));
    }
    launch_timeline::mark(launch_timeline::Step::Daemon);
    // A pane the daemon cannot name is a pane it cannot key, and its whole identity model is
    // (tmux server, pane id). Outside tmux there is no server identity, so there is nothing to
    // host against.
    let Some(tmux_server) =
        twebd::tmux::server_identity_from(std::env::var("TMUX").ok().as_deref())
    else {
        return HostedOutcome::Spawn(attach::SpawnReason::NoSocket);
    };
    // Resolved here rather than in the daemon: resolution walks up from the current directory, and
    // this process is the one standing in the pane's shell.
    let (executable, app_dir) = match find_electron() {
        Ok(paths) => paths,
        Err(err) => {
            return HostedOutcome::Spawn(attach::SpawnReason::ConnectFailed(err.to_string()))
        }
    };

    let pane_ref = twebd::protocol::PaneRef {
        pane: pane.to_string(),
        tmux_server,
    };
    let request = hosted::HostRequest {
        pane: pane_ref.clone(),
        image_id,
        url,
        frame_rate: options.frame_rate,
        adaptive_frame_rate: options.adaptive_frame_rate,
        restore_session: options.restore_session,
        // What lets a hosted pane have a window session at all. Without it a bare `tweb open` --
        // which means "restore this window's tabs" -- opened `about:blank` and sat there.
        session_identity: tmux_window_identity(pane).map(Box::new),
        // Measured here, not by the engine: a hosted engine's own `$TMUX_PANE` is the daemon's
        // pane, so it cannot measure any of the N it serves. Sending it with the open is what
        // keeps the first frame from being painted at a default size and then corrected.
        geometry: host_geometry(terminal::window_geometry()),
        tty: pane_tty(),
        engine_executable: executable.display().to_string(),
        engine_app_dir: app_dir.display().to_string(),
        engine: first_tab_engine(options.engine),
    };
    let (stream, generation) = match hosted::connect_and_host(&socket, &request, std::process::id())
    {
        Ok(session) => session,
        Err(reason) => return HostedOutcome::Spawn(reason),
    };
    tracing::info!(pane, %generation, "hosted by twebd");
    launch_timeline::route("hosted");
    launch_timeline::visible(
        visibility::run_probe(pane).and_then(|probe| visibility::pane_visible(&probe)),
    );
    launch_timeline::mark(launch_timeline::Step::Hosted);

    let outcome = run_hosted_session(stream, pane, &pane_ref, generation, options).await;
    // Whichever way the session ended, this pane's image has to come off the terminal before
    // anything else draws there. Skipping it on the fallback path leaves the hosted page's pixels
    // under the freshly spawned engine's.
    write_kitty_delete(image_id, pane);
    match outcome {
        Some(reason) => HostedOutcome::Spawn(reason),
        None => HostedOutcome::Finished,
    }
}

/// Drives one hosted pane until it ends. `None` means the pane finished; `Some` means fall back.
async fn run_hosted_session(
    stream: std::os::unix::net::UnixStream,
    pane: &str,
    pane_ref: &twebd::protocol::PaneRef,
    generation: twebd::protocol::Generation,
    options: PaneOptions,
) -> Option<attach::SpawnReason> {
    use std::io::Write as _;

    // stdout is this pane's tty. The frontend owns it on the spawn path too — what changes is only
    // that the bytes arrive over a socket instead of being written by a child that inherited it.
    let writer = std::sync::Arc::new(pane_writer::PaneWriter::new(Box::new(std::io::stdout())));

    // Control lines go up to the daemon on the same connection the frames come down. One writer
    // task owns the socket's write half so the input loop and the geometry tick cannot interleave
    // two JSON lines.
    let (control_tx, mut control_rx) = tokio::sync::mpsc::unbounded_channel::<String>();
    let mut socket_writer = match stream.try_clone() {
        Ok(clone) => clone,
        Err(err) => return Some(attach::SpawnReason::HostedSessionLost(err.to_string())),
    };
    let pane_for_control = pane_ref.clone();
    let control_handle = tokio::task::spawn_blocking(move || {
        while let Some(body) = control_rx.blocking_recv() {
            let request = hosted::control_request(&pane_for_control, generation, &body);
            let line = twebd::protocol::encode_request(&request);
            if socket_writer.write_all(line.as_bytes()).is_err() {
                break;
            }
            if socket_writer.flush().is_err() {
                break;
            }
        }
    });

    // A typed Ctrl-C reaches the session through this rather than through a signal, and ends it
    // the same way a signal does — so the teardown has exactly one shape.
    let (interrupt_tx, mut interrupt_rx) = tokio::sync::mpsc::channel::<()>(1);
    let input_handle = tokio::spawn({
        let control_tx = control_tx.clone();
        let interrupt_tx = interrupt_tx.clone();
        let edit_identity = pane.to_string();
        async move {
            let mut tty = tokio::io::stdin();
            let mut buf = [0u8; 256];
            let mut paste = PasteTracker::default();
            loop {
                match tty.read(&mut buf).await {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        // Ctrl-C ends the pane, and is NOT forwarded. Raw mode means it arrives
                        // as a byte rather than a signal (see `CTRL_C`), so this is the only
                        // place that can act on it. Swallowing it costs the page a literal
                        // Ctrl-C — worth it while the alternative is a pane the key does
                        // nothing to.
                        if paste.typed_interrupt(&buf[..n]) && !edit_mode_active(&edit_identity) {
                            let _ = interrupt_tx.send(()).await;
                            break;
                        }
                        let mut hex = String::with_capacity(n * 2 + 7);
                        hex.push_str("INPUT ");
                        for byte in &buf[..n] {
                            use std::fmt::Write as _;
                            let _ = write!(hex, "{byte:02x}");
                        }
                        if control_tx.send(hex).is_err() {
                            break;
                        }
                    }
                }
            }
        }
    });

    let state_handle = tokio::spawn({
        let control_tx = control_tx.clone();
        let pane = pane.to_string();
        async move {
            let mut sigwinch = tokio::signal::unix::signal(
                tokio::signal::unix::SignalKind::from_raw(libc::SIGWINCH),
            )
            .expect("SIGWINCH");
            let mut sigusr2 = wake_signal();
            // Backs off while nothing changes; see `visibility::PollBackoff`.
            let mut backoff = visibility::PollBackoff::new();
            let mut wait = std::time::Duration::ZERO;
            let mut previous_geometry = terminal::window_geometry();
            let mut previous_visibility = None;
            if let Some(geometry) = previous_geometry {
                let _ = control_tx.send(resize_control_message(geometry));
            }
            loop {
                tokio::select! {
                    _ = sigwinch.recv() => backoff.reset(),
                    _ = sigusr2.recv() => backoff.reset(),
                    _ = tokio::time::sleep(wait) => {}
                }
                let changed = forward_pane_state(
                    &control_tx,
                    &pane,
                    &mut previous_geometry,
                    &mut previous_visibility,
                );
                wait = backoff.after_probe(changed);
            }
        }
    });

    let _ = options;
    // The read side blocks, so it goes on its own thread: a frame must not wait behind the input
    // loop or the geometry tick.
    let pump = tokio::task::spawn_blocking(move || hosted::pump(stream, generation, writer));

    // Raced against the pump, because on this path a signal is not merely an exit — it is the
    // only chance this process gets to clean up after itself.
    //
    // The spawn path survives an unhandled Ctrl-C: the engine is this process's child, it dies
    // with the process group, and its own exit path takes the image off the terminal. A hosted
    // pane's engine belongs to the DAEMON and outlives it, so everything that undoes what this
    // pane did to the terminal is code HERE — `write_kitty_delete` at the caller, and
    // `ScreenGuard`'s Drop leaving the alternate screen. Dying by default action runs neither,
    // which is what left a dead page's pixels on an alternate screen nothing would exit: the
    // page vanished, a black screen stayed, and the pane was stuck.
    //
    // SIGINT is the one the user presses; SIGTERM and SIGHUP are how a session ending or a
    // terminal closing arrive, and they leave exactly the same mess. Ending as `None` rather
    // than a `SpawnReason` is the point — this is a pane that finished, not one that lost its
    // host and should fall back to spawning an engine.
    let mut sigint = signal_stream(libc::SIGINT);
    let mut sigterm = signal_stream(libc::SIGTERM);
    let mut sighup = signal_stream(libc::SIGHUP);
    // Who ended the pane, written to signals.log: on 2026-11-23 every frontend ended together three
    // times and nothing said why. See `twebd::signal_origin`.
    twebd::signal_origin::record(&[libc::SIGINT, libc::SIGTERM, libc::SIGHUP]);
    let ended_by = |how: &str| {
        twebd::signal_origin::append_log(&format!(
            "frontend pane={pane} pid={} ended by {how}",
            std::process::id()
        ));
    };
    let outcome = tokio::select! {
        finished = pump => Some(
            finished.unwrap_or_else(|err| attach::SpawnReason::HostedSessionLost(err.to_string())),
        ),
        _ = recv_any(&mut sigint) => { ended_by(&twebd::signal_origin::describe()); None }
        _ = recv_any(&mut sigterm) => { ended_by(&twebd::signal_origin::describe()); None }
        _ = recv_any(&mut sighup) => { ended_by(&twebd::signal_origin::describe()); None }
        _ = interrupt_rx.recv() => { ended_by("a Ctrl-C typed into the pane"); None }
    };

    input_handle.abort();
    state_handle.abort();
    control_handle.abort();
    outcome
}

/// A signal stream, or `None` when this process cannot install the handler.
///
/// Returning an option rather than panicking: a pane that cannot watch for SIGTERM should still
/// run. It is the same pane as before this existed — it just loses the tidy exit.
fn signal_stream(number: i32) -> Option<tokio::signal::unix::Signal> {
    tokio::signal::unix::signal(tokio::signal::unix::SignalKind::from_raw(number)).ok()
}

/// Waits for a signal, or forever when there is no stream to wait on.
///
/// `select!` needs every arm to be a future; an absent handler must simply never fire rather
/// than resolving immediately, which would end the session the moment it started.
async fn recv_any(stream: &mut Option<tokio::signal::unix::Signal>) {
    match stream {
        Some(signal) => {
            signal.recv().await;
        }
        None => std::future::pending().await,
    }
}

fn find_webkit() -> Option<std::path::PathBuf> {
    find_sibling("TWEB_WEBKIT", "tweb-webkit")
}

/// A helper binary: the variable naming it, else the file of that name beside this binary — so
/// the engine and its helpers come from one build.
fn find_sibling(variable: &str, name: &str) -> Option<std::path::PathBuf> {
    if let Some(path) = std::env::var_os(variable) {
        return Some(std::path::PathBuf::from(path));
    }
    let sibling = std::env::current_exe().ok()?.parent()?.join(name);
    sibling.exists().then_some(sibling)
}

/// Where `make install` puts things: if the binary is `<prefix>/bin/tweb`, the Electron
/// runtime sits at `<prefix>/libexec/tweb/electron`. An installed copy never runs from
/// inside the workspace, so a path relative to current_exe is the only clue available.
pub fn installed_electron_dir() -> Option<std::path::PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let dir = exe.parent()?.parent()?.join("libexec/tweb/electron");
    dir.is_dir().then_some(dir)
}

/// The Electron executable inside the given directory.
///
/// Both platforms' layouts are tried on both, since a candidate that is not there costs one
/// `stat`: macOS ships an app bundle, Linux a bare `electron` beside its `.so`s and paks.
pub fn electron_binary_in(directory: &std::path::Path) -> Option<std::path::PathBuf> {
    for relative in [
        "node_modules/electron/dist/Electron.app/Contents/MacOS/Electron",
        "node_modules/electron/dist/electron",
        "node_modules/.bin/electron",
        // The shape a one-shot install unpacks into: dist only, no node_modules.
        "dist/Electron.app/Contents/MacOS/Electron",
        "dist/electron",
        "Electron.app/Contents/MacOS/Electron",
    ] {
        let candidate = directory.join(relative);
        // The `.bin` shim is a node script that execs whatever `path.txt` names, and the
        // package's postinstall is what writes that file and downloads `dist/`. A package
        // manager that skips postinstall scripts — bun does on Linux unless told to trust the
        // package — leaves the shim in place with nothing behind it, and picking it here ends in
        // "Electron failed to install correctly" instead of falling through to the cache.
        if relative == "node_modules/.bin/electron"
            && !directory.join("node_modules/electron/path.txt").exists()
        {
            continue;
        }
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

/// `electron/` candidates for when we are running from the workspace.
/// The content tag of the engine app embedded in this binary: the `<tag>` of `app-<tag>` in the
/// engine cache, which is what `tweb diag` reports as `engineApp` for a pane running this build.
pub fn embedded_engine_app_tag() -> String {
    engine_app::content_tag()
}

/// The workspace's `electron/`, when THIS binary was built in that workspace.
///
/// Decided by where the executable lives, never by the current directory. It used to also try
/// `electron` and `../electron` relative to the cwd, so an installed `tweb` started anywhere inside
/// a checkout ran that checkout's app code instead of the code embedded in it — measured: after
/// installing a release, a pane opened from `~/src/keyolk/tweb` reported
/// `engineApp: …/tweb/electron` and ran the older checkout, so none of the installed fixes showed.
/// A development binary (`<root>/target/<profile>/tweb`) still uses `<root>/electron`, which is
/// what makes an edited preload take effect without a rebuild.
fn workspace_electron_dirs() -> Vec<std::path::PathBuf> {
    std::env::current_exe()
        .ok()
        .and_then(|exe| workspace_electron_dir_for(&exe))
        .into_iter()
        .collect()
}

/// `<root>/electron` for an executable at `<root>/target/<profile>/<name>`, else `None`.
fn workspace_electron_dir_for(exe: &std::path::Path) -> Option<std::path::PathBuf> {
    let profile = exe.parent()?;
    let target = profile.parent()?;
    if target.file_name()? != "target" {
        return None;
    }
    Some(target.parent()?.join("electron"))
}

/// The app directory Electron loads as `.`.
///
/// When running inside the workspace, use its `electron/` — development only works if an
/// edited preload takes effect without a rebuild. Elsewhere, unpack the app embedded in
/// the binary into the cache.
fn electron_app_directory() -> Result<std::path::PathBuf> {
    if let Ok(dir) = std::env::var("TWEB_ELECTRON_DIR") {
        return Ok(std::path::PathBuf::from(dir));
    }
    for candidate in workspace_electron_dirs() {
        if candidate.join("main.cjs").exists() && candidate.join("package.json").exists() {
            // A checkout's `electron/` has the app's text files but not the native addon, which
            // only exists as build output. Without this a development binary — the one every
            // measurement runs — silently loses the shm frame medium. Measured on Linux: a pane
            // from `<checkout>/target/debug/tweb` sent every patch as an inline PNG.
            if let Err(err) = engine_app::place_binary_files(&candidate) {
                tracing::warn!(error = %err, "cannot place the native addon in the workspace app");
            }
            return Ok(candidate);
        }
    }
    engine_app::extracted_app_dir()
}

/// The engine app directory a pane started by this binary would name, found without unpacking or
/// placing anything.
///
/// Public for `tweb daemon status`: a daemon keeps the engine app its first pane named for as
/// long as it runs, so after `make install` it can still run the previous install's. The same
/// precedence as `electron_app_directory`, minus the side effects a status query must not have.
pub fn engine_app_dir_for_this_build() -> std::path::PathBuf {
    let directory = std::env::current_dir().unwrap_or_default();
    if let Ok(dir) = std::env::var("TWEB_ELECTRON_DIR") {
        return absolute_from(std::path::PathBuf::from(dir), &directory);
    }
    for candidate in workspace_electron_dirs() {
        if candidate.join("main.cjs").exists() && candidate.join("package.json").exists() {
            return candidate;
        }
    }
    engine_app::extracted_app_path()
}

/// Where an Electron executable already is, and every directory looked in on the way.
fn locate_electron() -> (Option<std::path::PathBuf>, Vec<std::path::PathBuf>) {
    if let Ok(path) = std::env::var("TWEB_ELECTRON") {
        return (Some(std::path::PathBuf::from(path)), Vec::new());
    }
    let mut searched = Vec::new();
    for directory in workspace_electron_dirs()
        .into_iter()
        .chain(installed_electron_dir())
        .chain(std::iter::once(engine_app::runtime_dir()))
    {
        if let Some(binary) = electron_binary_in(&directory) {
            return (Some(binary), searched);
        }
        searched.push(directory);
    }
    (which::which("electron").ok(), searched)
}

/// The Electron executable a pane would run, without installing one. For `tweb doctor`, which
/// must report a missing runtime rather than download 295MB to find out.
pub fn installed_electron() -> Option<std::path::PathBuf> {
    locate_electron().0
}

/// Finds the Electron executable. The app code is embedded in the binary, so this is the
/// only piece that has to come from outside.
fn electron_executable() -> Result<std::path::PathBuf> {
    let (found, searched) = locate_electron();
    if let Some(binary) = found {
        return Ok(binary);
    }
    // Nowhere to be found: install it once. Rather than ship 295MB inside the binary, fetch it on demand.
    engine_app::install_runtime().with_context(|| {
        format!(
            "Could not find the Electron runtime, and installing it failed. Looked in: {}",
            searched
                .iter()
                .map(|path| path.display().to_string())
                .collect::<Vec<_>>()
                .join(", ")
        )
    })
}

/// Appends why this pane is starting its own engine to `logs/fallback.log`.
///
/// The `tracing` line above it is info, under a default filter of `tweb_pane=warn`, and stderr is
/// the pane's terminal anyway. So on 2026-11-06, when five panes fell back during a daemon restart
/// and split the profile, nothing recorded why, and the cause could not be traced afterwards.
fn record_fallback(pane: &str, reason: &attach::SpawnReason) {
    let directory = engine_app::cache_root().join("logs");
    if std::fs::create_dir_all(&directory).is_err() {
        return;
    }
    let Ok(mut file) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(directory.join("fallback.log"))
    else {
        return;
    };
    let at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_secs());
    // One write per line: panes fall back together, and O_APPEND keeps whole lines from
    // interleaving.
    let line = format!("{at} pane={pane} pid={} {reason}\n", std::process::id());
    let _ = std::io::Write::write_all(&mut file, line.as_bytes());
}

/// Where the engine's stderr goes.
///
/// Chromium writes its own diagnostics to stderr. Since the pane image started being drawn
/// **below** the terminal text, those lines show through on top of the page, so they cannot
/// go to the screen. What an agent actually needs is the `engine-log` the engine keeps in
/// memory, so stderr goes to a file — a startup that fails outright still has to be diagnosable.
fn engine_stderr() -> Stdio {
    if std::env::var("TWEB_DEBUG").is_ok() {
        return Stdio::inherit();
    }
    let name = std::env::var("TMUX_PANE")
        .map(|pane| pane.trim_start_matches('%').to_string())
        .unwrap_or_else(|_| format!("pid-{}", std::process::id()));
    let directory = engine_app::cache_root().join("logs");
    if std::fs::create_dir_all(&directory).is_err() {
        return Stdio::null();
    }
    std::fs::File::create(directory.join(format!("engine-{name}.log")))
        .map_or_else(|_| Stdio::null(), Stdio::from)
}

fn absolute_from(path: std::path::PathBuf, directory: &std::path::Path) -> std::path::PathBuf {
    if path.is_absolute() {
        path
    } else {
        directory.join(path)
    }
}

fn resolve_electron_paths(
    executable: std::path::PathBuf,
    app_directory: std::path::PathBuf,
    current_directory: &std::path::Path,
) -> (std::path::PathBuf, std::path::PathBuf) {
    (
        absolute_from(executable, current_directory),
        absolute_from(app_directory, current_directory),
    )
}

/// Finds the Electron binary path and the app directory.
/// Returns: (electron binary path, electron app dir with package.json)
///
/// Public for `tweb engine-paths`: a frontend that runs the engine itself (the cc-mods cockpit
/// bridge) asks this binary where its engine is instead of guessing from the cache, where an
/// older install's app directory can be the newest one on disk.
pub fn find_electron() -> Result<(std::path::PathBuf, std::path::PathBuf)> {
    // `Command::current_dir` is applied before a relative program path is resolved.
    // Resolve workspace-relative selections before changing into the Electron app
    // directory, or `electron/node_modules/...` becomes `electron/electron/...`.
    let directory = std::env::current_dir().context("cannot resolve the current directory")?;
    let executable = electron_executable()?;
    // Here, not at install: runtimes unpacked before this, and workspace node_modules, need it too.
    #[cfg(target_os = "macos")]
    engine_app::keep_out_of_dock(&executable);
    // Before the engine runs, every time: a runtime unpacked by an older tweb, or a workspace
    // `node_modules` Electron, has the fuse on. See `deny_file_protocol_privileges`.
    match engine_app::deny_file_protocol_privileges(&executable) {
        Ok(engine_app::FileFuse::Disabled) => {
            tracing::info!(path = %executable.display(), "file:// extra privileges turned off in Electron");
        }
        Ok(engine_app::FileFuse::NoWire) => {
            tracing::warn!(path = %executable.display(), "this Electron has no fuse wire; file:// pages can read local files");
        }
        Ok(engine_app::FileFuse::AlreadyOff) => {}
        Err(err) => {
            // Logged where a person sees it: the engine still starts, but a file:// page in it
            // can read every file this user can.
            eprintln!("tweb: warning: could not turn off Electron's file:// privileges: {err:#}");
            tracing::warn!(error = %format!("{err:#}"), "file:// extra privileges stay on");
        }
    }
    Ok(resolve_electron_paths(
        executable,
        electron_app_directory()?,
        &directory,
    ))
}

#[cfg(test)]
mod tests {
    use super::{
        changed_geometry_message, host_geometry, matching_client_ttys, raw_kitty_delete,
        resolve_electron_paths, restores_after, workspace_electron_dir_for, PasteTracker,
        PATCH_ID_COUNT,
    };

    // A daemon restart ends hosting; the pane's own engine then restores the tabs the hosted one
    // saved. Never hosted (no daemon, flag off, inline frames): the URL it was opened with.
    // The reattach budget is per outage. A session that ran resets it, so the seventh daemon restart
    // of a pane's life goes back to the daemon like the first; one that ended at once does not, so an
    // engine dying on every attach still runs the budget out.
    #[test]
    fn a_session_that_ran_starts_a_fresh_reattach_budget() {
        use super::{attempts_after, REATTACH_ATTEMPTS, SETTLED_SESSION};
        use crate::attach::SpawnReason;
        use std::time::Duration;
        let lost = SpawnReason::HostedSessionLost("twebd closed the connection".into());
        let mut used = 0;
        for _restart in 0..20 {
            used = attempts_after(used, &lost, Duration::from_secs(3600)) + 1;
            assert!(
                used <= REATTACH_ATTEMPTS,
                "a long-lived pane ran out of reattaches"
            );
        }
        let mut used = 0;
        for _ in 0..REATTACH_ATTEMPTS {
            used = attempts_after(used, &lost, Duration::from_millis(200)) + 1;
        }
        assert_eq!(
            attempts_after(used, &lost, Duration::from_millis(200)) + 1,
            REATTACH_ATTEMPTS + 1
        );
        let refused = SpawnReason::ConnectFailed("refused".into());
        assert_eq!(
            attempts_after(4, &refused, SETTLED_SESSION * 10),
            4,
            "only a lost session resets it"
        );
        assert_eq!(attempts_after(4, &lost, SETTLED_SESSION), 0);
    }

    #[test]
    fn a_daemon_whose_engine_cannot_host_is_waited_out_never_fallen_back_from() {
        use super::{after_budget, AfterBudget};
        use crate::attach::SpawnReason;
        use std::time::Duration;
        let unavailable = SpawnReason::Refused(
            twebd::protocol::RefusalReason::EngineUnavailable,
            "engine did not declare itself a pane host within 10000ms".into(),
        );
        // However long it lasts: a fallback engine would share the profile with the daemon's.
        for waits in [0, 1, 5, 50] {
            assert!(
                matches!(after_budget(&unavailable, waits), AfterBudget::Wait(_)),
                "{waits}"
            );
        }
        assert_eq!(
            after_budget(&unavailable, 0),
            AfterBudget::Wait(Duration::from_secs(2))
        );
        assert_eq!(
            after_budget(&unavailable, 50),
            AfterBudget::Wait(Duration::from_secs(30))
        );
        // A daemon restart while waiting is still the daemon, not a reason to spawn.
        assert!(matches!(
            after_budget(&SpawnReason::ConnectFailed("refused".into()), 3),
            AfterBudget::Wait(_)
        ));
        // Before any wait, a daemon that never answered keeps today's fallback.
        assert_eq!(
            after_budget(&SpawnReason::ConnectFailed("refused".into()), 0),
            AfterBudget::Spawn
        );
        assert_eq!(after_budget(&SpawnReason::FlagOff, 0), AfterBudget::Spawn);
    }

    #[test]
    fn a_chrome_or_webkit_first_pane_is_hosted_with_its_first_tab_engine() {
        use super::{first_tab_engine, BrowserEngine};
        assert_eq!(first_tab_engine(BrowserEngine::Electron), None);
        assert_eq!(first_tab_engine(BrowserEngine::Chrome), Some("chrome"));
        assert_eq!(first_tab_engine(BrowserEngine::Webkit), Some("webkit"));
        // And `try_hosted` no longer sends them away before asking the daemon.
        let source = include_str!("lib.rs");
        let body = &source[source.find("async fn try_hosted").unwrap()..];
        let body = &body[..body.find("daemon_autostart::ensure_running").unwrap()];
        assert!(
            !body.contains("options.engine != BrowserEngine::Electron"),
            "{body}"
        );
    }

    #[test]
    fn only_a_lost_hosted_session_restores_the_window_tabs() {
        use crate::attach::SpawnReason;
        assert!(restores_after(&SpawnReason::HostedSessionLost(
            "twebd closed the connection".into()
        )));
        for reason in [
            SpawnReason::FlagOff,
            SpawnReason::NoSocket,
            SpawnReason::ConnectFailed("refused".into()),
            SpawnReason::DaemonStartFailed("x".into()),
            SpawnReason::InlineFrames("ssh".into()),
        ] {
            assert!(!restores_after(&reason), "{reason}");
        }
    }

    #[test]
    fn only_a_binary_built_in_a_workspace_uses_its_electron_dir() {
        use std::path::Path;
        assert_eq!(
            workspace_electron_dir_for(Path::new("/src/tweb/target/release/tweb")),
            Some(Path::new("/src/tweb/electron").to_path_buf())
        );
        assert_eq!(
            workspace_electron_dir_for(Path::new("/src/tweb/target/debug/tweb")),
            Some(Path::new("/src/tweb/electron").to_path_buf())
        );
        // An installed binary embeds its app code; where it is started from must not matter.
        assert_eq!(
            workspace_electron_dir_for(Path::new("/Users/me/.local/bin/tweb")),
            None
        );
        assert_eq!(
            workspace_electron_dir_for(Path::new("/usr/local/bin/tweb")),
            None
        );
    }
    use crate::terminal::{WindowGeometry, WindowSize};

    // A pane that has not been measured must not claim a size, and above all must not claim an
    // origin: `(0, 0)` is the window's top-left, so sending it would anchor the pane in the corner
    // for one frame on every cold start. "Not measured" and "at the origin" are different facts.
    #[test]
    fn an_unmeasured_pane_sends_no_geometry_rather_than_a_made_up_one() {
        let unmeasured = host_geometry(None);
        assert_eq!(unmeasured.cols, 0);
        assert_eq!(unmeasured.rows, 0);
        assert_eq!(unmeasured.origin, None);

        let measured = host_geometry(Some(WindowGeometry {
            size: WindowSize {
                cols: 80,
                rows: 24,
                width: 800,
                height: 480,
            },
            origin: Some((20, 3)),
        }));
        assert_eq!(measured.cols, 80);
        assert_eq!(measured.width, 800);
        assert_eq!(measured.origin, Some((20, 3)));
    }

    // A measured size with an unmeasured placement is the ordinary first tick: the size comes from
    // an ioctl and the origin from a tmux query that may not have answered yet.
    #[test]
    fn a_measured_size_can_still_have_an_unmeasured_origin() {
        let geometry = host_geometry(Some(WindowGeometry {
            size: WindowSize {
                cols: 80,
                rows: 24,
                width: 800,
                height: 480,
            },
            origin: None,
        }));
        assert_eq!(geometry.rows, 24);
        assert_eq!(geometry.origin, None);
    }

    // The engine reserves `PATCH_ID_COUNT` ids after the base for damage patches. The
    // frontend deletes on paths the engine cannot reach, so it has to know about them too —
    // and the two constants live in different languages, where a drift is silent and shows
    // up only as strips of a dead page left on screen.
    // Ctrl-C in raw mode is a BYTE, not a signal — the defect these guard was a pane that sat
    // there while every signal handler waited for a SIGINT the terminal never generated.
    /// Edit mode hands Ctrl-C to the page: the engine's `edit-<pane>` file is what says so.
    #[test]
    fn edit_mode_is_read_from_the_engine_flag_file() {
        let dir = std::env::temp_dir().join(format!("tweb-edit-flag-{}", std::process::id()));
        std::fs::create_dir_all(&dir).expect("dir");
        let saved = std::env::var("TWEB_RUNTIME_DIR").ok();
        std::env::set_var("TWEB_RUNTIME_DIR", &dir);
        assert!(!super::edit_mode_active("%7"));
        std::fs::write(dir.join("edit-%7"), "1").expect("flag");
        assert!(super::edit_mode_active("%7"));
        assert!(!super::edit_mode_active("%8"));
        match saved {
            Some(value) => std::env::set_var("TWEB_RUNTIME_DIR", value),
            None => std::env::remove_var("TWEB_RUNTIME_DIR"),
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_typed_ctrl_c_is_an_interrupt() {
        let mut paste = PasteTracker::default();
        assert!(paste.typed_interrupt(b"\x03"));
        assert!(paste.typed_interrupt(b"ab\x03cd"), "mid-chunk counts too");
    }

    // THE BYTES A REAL PANE ACTUALLY SENDS. `terminal_setup` turns modified keys on, so the
    // terminal encodes the interrupt character rather than sending 0x03 — and a byte-only check
    // ignored it completely. Taken verbatim from a pane's log: `input 1b5b39393b3575`.
    #[test]
    fn a_modified_key_ctrl_c_is_an_interrupt() {
        let mut paste = PasteTracker::default();
        assert!(paste.typed_interrupt(b"\x1b[99;5u"), "CSI 99;5u is Ctrl-C");
        assert!(
            paste.typed_interrupt(b"\x1b[99;6u"),
            "Ctrl-Shift-C still has the control bit"
        );
        assert!(paste.typed_interrupt(b"\x1b[99;7u"), "Ctrl-Alt-C too");
    }

    #[test]
    fn the_same_key_without_control_is_not_an_interrupt() {
        let mut paste = PasteTracker::default();
        // Modifier 1 is no modifiers, 2 is shift — a plain `c` or `C` must reach the page.
        assert!(!paste.typed_interrupt(b"\x1b[99;1u"));
        assert!(!paste.typed_interrupt(b"\x1b[99;2u"));
        // And a different key with control is not this one.
        assert!(
            !paste.typed_interrupt(b"\x1b[100;5u"),
            "Ctrl-D is not Ctrl-C"
        );
    }

    #[test]
    fn a_pasted_modified_ctrl_c_is_not_an_interrupt() {
        let mut paste = PasteTracker::default();
        assert!(!paste.typed_interrupt(b"\x1b[200~\x1b[99;5u\x1b[201~"));
        assert!(
            paste.typed_interrupt(b"\x1b[99;5u"),
            "and a real one after it counts"
        );
    }

    #[test]
    fn ordinary_input_is_not_an_interrupt() {
        let mut paste = PasteTracker::default();
        assert!(!paste.typed_interrupt(b"hello"));
        assert!(
            !paste.typed_interrupt(b"\x1b[A"),
            "an arrow key is not a quit"
        );
    }

    // Clipboard content is not keystrokes. Quitting because someone pasted a control byte would
    // be a worse bug than the one this fixes, and a paste can carry any byte at all.
    #[test]
    fn a_pasted_ctrl_c_is_not_an_interrupt() {
        let mut paste = PasteTracker::default();
        assert!(!paste.typed_interrupt(b"\x1b[200~ab\x03cd\x1b[201~"));
        // ...and the tracker is back to normal afterwards.
        assert!(paste.typed_interrupt(b"\x03"));
    }

    #[test]
    fn a_paste_split_across_reads_still_shields_its_payload() {
        // The markers and the payload need not arrive in one read, which is what makes this
        // stateful rather than a `contains` check.
        let mut paste = PasteTracker::default();
        assert!(!paste.typed_interrupt(b"\x1b[200~begin"));
        assert!(!paste.typed_interrupt(b"middle\x03still-pasted"));
        assert!(!paste.typed_interrupt(b"end\x1b[201~"));
        assert!(
            paste.typed_interrupt(b"\x03"),
            "and a real one after it still counts"
        );
    }

    #[test]
    fn deleting_covers_the_base_image_and_every_patch_slot() {
        let sequence = raw_kitty_delete(4242);
        assert!(
            sequence.contains("i=4242,"),
            "base image id must be deleted"
        );
        for slot in 0..PATCH_ID_COUNT {
            let patch = 4243 + slot;
            assert!(
                sequence.contains(&format!("i={patch},")),
                "patch slot {patch} must be deleted"
            );
        }
        // One command per id, and nothing beyond the reserved range.
        assert_eq!(
            sequence.matches("a=d,d=I").count() as u32,
            PATCH_ID_COUNT + 1
        );
        let past_end = 4243 + PATCH_ID_COUNT;
        assert!(!sequence.contains(&format!("i={past_end},")));
    }

    #[test]
    fn electron_paths_resolve_against_the_original_working_directory() {
        let cwd = std::path::Path::new("/workspace/tweb");
        let paths = resolve_electron_paths(
            std::path::PathBuf::from("electron/node_modules/electron"),
            std::path::PathBuf::from("electron"),
            cwd,
        );
        assert_eq!(
            paths,
            (
                std::path::PathBuf::from("/workspace/tweb/electron/node_modules/electron"),
                std::path::PathBuf::from("/workspace/tweb/electron"),
            )
        );

        let absolute = resolve_electron_paths(
            std::path::PathBuf::from("/opt/electron"),
            std::path::PathBuf::from("/opt/tweb-app"),
            cwd,
        );
        assert_eq!(
            absolute,
            (
                std::path::PathBuf::from("/opt/electron"),
                std::path::PathBuf::from("/opt/tweb-app"),
            )
        );
    }

    // Every delete is q=2: the terminal must not answer. A reply would be read as terminal
    // input by whatever is running in the pane once the browser is gone.
    #[test]
    fn kitty_delete_asks_for_no_response() {
        let sequence = raw_kitty_delete(42);
        assert_eq!(
            sequence.matches("q=2").count(),
            sequence.matches("a=d,d=I").count()
        );
        assert!(sequence.starts_with("\x1b_Ga=d,d=I,i=42,q=2\x1b\\"));
    }

    #[test]
    fn tmux_passthrough_escapes_inner_sequences() {
        assert_eq!(
            crate::outer_tmux::wrap("\x1b_Ga=d,d=I,i=7,q=2\x1b\\"),
            "\x1bPtmux;\x1b\x1b_Ga=d,d=I,i=7,q=2\x1b\x1b\\\x1b\\"
        );
    }

    #[test]
    fn forwards_size_and_origin_changes_once() {
        let size = WindowSize {
            cols: 80,
            rows: 24,
            width: 800,
            height: 480,
        };
        let initial = WindowGeometry {
            size,
            origin: Some((0, 0)),
        };
        let moved = WindowGeometry {
            size,
            origin: Some((20, 0)),
        };
        let fallback = WindowGeometry { size, origin: None };
        let mut previous = Some(initial);

        assert_eq!(changed_geometry_message(&mut previous, Some(initial)), None);
        assert_eq!(
            changed_geometry_message(&mut previous, Some(moved)).as_deref(),
            Some("RESIZE 80 24 800 480 20 0\n")
        );
        assert_eq!(changed_geometry_message(&mut previous, Some(moved)), None);
        assert_eq!(
            changed_geometry_message(&mut previous, Some(fallback)).as_deref(),
            Some("RESIZE 80 24 800 480\n")
        );
        assert_eq!(changed_geometry_message(&mut previous, None), None);
    }

    #[test]
    fn cleanup_only_targets_clients_showing_the_same_window() {
        let clients = concat!(
            "/dev/ttys001\twork\t@3\t0\t%1\n",
            "/dev/ttys002\twork\t@4\t0\t%9\n",
            "/dev/ttys003\tother\t@3\t0\t%1\n",
            "/dev/ttys004\twork\t@3\t0\t%1\n",
        );
        assert_eq!(
            matching_client_ttys("work\t@3\t%1\n", clients),
            vec!["/dev/ttys001", "/dev/ttys004"]
        );
        assert!(matching_client_ttys("invalid", clients).is_empty());
    }

    #[test]
    fn a_zoomed_window_shows_only_its_active_pane() {
        // The window id is unchanged by zoom, so matching on session and window alone
        // would write a delete into a terminal that is displaying a different pane.
        let clients = concat!(
            "/dev/ttys001\twork\t@3\t1\t%7\n", // zoomed onto another pane
            "/dev/ttys002\twork\t@3\t1\t%1\n", // zoomed onto us
            "/dev/ttys003\twork\t@3\t0\t%7\n", // not zoomed: every pane is on screen
        );
        assert_eq!(
            matching_client_ttys("work\t@3\t%1", clients),
            vec!["/dev/ttys002", "/dev/ttys003"]
        );
    }

    #[test]
    fn a_client_line_without_zoom_fields_is_still_matched() {
        // Field order is append-only, but a truncated line must not silently drop a client
        // that is genuinely showing the pane.
        let clients = "/dev/ttys001\twork\t@3\n";
        assert_eq!(
            matching_client_ttys("work\t@3\t%1", clients),
            vec!["/dev/ttys001"]
        );
    }

    #[test]
    fn an_identity_without_a_pane_id_falls_back_to_window_matching() {
        let clients = concat!(
            "/dev/ttys001\twork\t@3\t0\t%1\n",
            "/dev/ttys002\twork\t@3\t1\t%7\n",
        );
        // Unzoomed still matches; a zoomed client cannot be judged without a pane id, so it
        // is left alone rather than written to.
        assert_eq!(
            matching_client_ttys("work\t@3", clients),
            vec!["/dev/ttys001"]
        );
    }
}
