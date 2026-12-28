//! Embeds the Electron app code in the binary and unpacks it into the cache when needed.
//!
//! All the app requires is `electron`, node's built-in modules, and its own files embedded here,
//! so it runs without node_modules. That makes the 198KB of app code self-sufficient on its own
//! inside the binary, leaving the 295MB Electron runtime to live elsewhere.
//!
//! The directory name is a hash of the contents. The binary and the preload can never drift apart
//! (the same build always maps to the same directory), and re-running the same build never unpacks
//! it again.

use std::path::{Path, PathBuf};

use anyhow::{Context, Result};

const FILES: &[(&str, &str)] = &[
    (
        "package.json",
        include_str!("../../../electron/package.json"),
    ),
    ("main.cjs", include_str!("../../../electron/main.cjs")),
    (
        "context-menu.cjs",
        include_str!("../../../electron/context-menu.cjs"),
    ),
    ("preload.cjs", include_str!("../../../electron/preload.cjs")),
    (
        "gfx-worker.cjs",
        include_str!("../../../electron/gfx-worker.cjs"),
    ),
    (
        "png-encode.cjs",
        include_str!("../../../electron/png-encode.cjs"),
    ),
    (
        "watch-stream.cjs",
        include_str!("../../../electron/watch-stream.cjs"),
    ),
    ("carry.cjs", include_str!("../../../electron/carry.cjs")),
    (
        "watch-encode-worker.cjs",
        include_str!("../../../electron/watch-encode-worker.cjs"),
    ),
    (
        "deflate-policy.cjs",
        include_str!("../../../electron/deflate-policy.cjs"),
    ),
    (
        "tmux-passthrough.cjs",
        include_str!("../../../electron/tmux-passthrough.cjs"),
    ),
    (
        "outer-tmux.cjs",
        include_str!("../../../electron/outer-tmux.cjs"),
    ),
    (
        "shm-frames.cjs",
        include_str!("../../../electron/shm-frames.cjs"),
    ),
    (
        "profile-hygiene.cjs",
        include_str!("../../../electron/profile-hygiene.cjs"),
    ),
    (
        "oopif-input.cjs",
        include_str!("../../../electron/oopif-input.cjs"),
    ),
    (
        "pointer-interpolation.cjs",
        include_str!("../../../electron/pointer-interpolation.cjs"),
    ),
    (
        "native-input.cjs",
        include_str!("../../../electron/native-input.cjs"),
    ),
    (
        "hint-labels.cjs",
        include_str!("../../../electron/hint-labels.cjs"),
    ),
    (
        "settings.cjs",
        include_str!("../../../electron/settings.cjs"),
    ),
    (
        "search-engines.cjs",
        include_str!("../../../electron/search-engines.cjs"),
    ),
    (
        "site-permissions.cjs",
        include_str!("../../../electron/site-permissions.cjs"),
    ),
    (
        "start-page.cjs",
        include_str!("../../../electron/start-page.cjs"),
    ),
    (
        "settings-schema.json",
        include_str!("../../../electron/settings-schema.json"),
    ),
    (
        "mouse-click-state.cjs",
        include_str!("../../../electron/mouse-click-state.cjs"),
    ),
    (
        "paste-state.cjs",
        include_str!("../../../electron/paste-state.cjs"),
    ),
    (
        "tmux-visibility.cjs",
        include_str!("../../../electron/tmux-visibility.cjs"),
    ),
    (
        "window-session.cjs",
        include_str!("../../../electron/window-session.cjs"),
    ),
    (
        "tab-dedupe.cjs",
        include_str!("../../../electron/tab-dedupe.cjs"),
    ),
    (
        "url-normalization.cjs",
        include_str!("../../../electron/url-normalization.cjs"),
    ),
    (
        "agent-wait.cjs",
        include_str!("../../../electron/agent-wait.cjs"),
    ),
    (
        "agent-eval.cjs",
        include_str!("../../../electron/agent-eval.cjs"),
    ),
    (
        "agent-navigate.cjs",
        include_str!("../../../electron/agent-navigate.cjs"),
    ),
    (
        "patch-geometry.cjs",
        include_str!("../../../electron/patch-geometry.cjs"),
    ),
    (
        "frame-rate-policy.cjs",
        include_str!("../../../electron/frame-rate-policy.cjs"),
    ),
    (
        "agent-server.cjs",
        include_str!("../../../electron/agent-server.cjs"),
    ),
    (
        "history-view.cjs",
        include_str!("../../../electron/history-view.cjs"),
    ),
    (
        "audio-owner.cjs",
        include_str!("../../../electron/audio-owner.cjs"),
    ),
    (
        "audio-focus.cjs",
        include_str!("../../../electron/audio-focus.cjs"),
    ),
    (
        "orphan-watch.cjs",
        include_str!("../../../electron/orphan-watch.cjs"),
    ),
    (
        "orphan-reaper.cjs",
        include_str!("../../../electron/orphan-reaper.cjs"),
    ),
    (
        "log-collapse.cjs",
        include_str!("../../../electron/log-collapse.cjs"),
    ),
    (
        "surface-policy.cjs",
        include_str!("../../../electron/surface-policy.cjs"),
    ),
    (
        "agent-key.cjs",
        include_str!("../../../electron/agent-key.cjs"),
    ),
    (
        "renderer-recovery.cjs",
        include_str!("../../../electron/renderer-recovery.cjs"),
    ),
    (
        "renderer-memory.cjs",
        include_str!("../../../electron/renderer-memory.cjs"),
    ),
    ("keymap.cjs", include_str!("../../../electron/keymap.cjs")),
    (
        "cdp-relay.cjs",
        include_str!("../../../electron/cdp-relay.cjs"),
    ),
    (
        "paint-memory.cjs",
        include_str!("../../../electron/paint-memory.cjs"),
    ),
    (
        "find-session.cjs",
        include_str!("../../../electron/find-session.cjs"),
    ),
    (
        "history-lock.cjs",
        include_str!("../../../electron/history-lock.cjs"),
    ),
    (
        "frame-writer.cjs",
        include_str!("../../../electron/frame-writer.cjs"),
    ),
    (
        "pane-identity.cjs",
        include_str!("../../../electron/pane-identity.cjs"),
    ),
    (
        "pane-registry.cjs",
        include_str!("../../../electron/pane-registry.cjs"),
    ),
    (
        "pane-control.cjs",
        include_str!("../../../electron/pane-control.cjs"),
    ),
    (
        "control-gate.cjs",
        include_str!("../../../electron/control-gate.cjs"),
    ),
    (
        "hosted-runtime.cjs",
        include_str!("../../../electron/hosted-runtime.cjs"),
    ),
    (
        "frame-context.cjs",
        include_str!("../../../electron/frame-context.cjs"),
    ),
    (
        "pane-windows.cjs",
        include_str!("../../../electron/pane-windows.cjs"),
    ),
    (
        "input-trace.cjs",
        include_str!("../../../electron/input-trace.cjs"),
    ),
    (
        "runtime-info.cjs",
        include_str!("../../../electron/runtime-info.cjs"),
    ),
    (
        "download-state.cjs",
        include_str!("../../../electron/download-state.cjs"),
    ),
    (
        "file-chooser.cjs",
        include_str!("../../../electron/file-chooser.cjs"),
    ),
    (
        "pdf-frame.cjs",
        include_str!("../../../electron/pdf-frame.cjs"),
    ),
    (
        "extension-policy.cjs",
        include_str!("../../../electron/extension-policy.cjs"),
    ),
    (
        "extensions.cjs",
        include_str!("../../../electron/extensions.cjs"),
    ),
    (
        "extension-report.cjs",
        include_str!("../../../electron/extension-report.cjs"),
    ),
    (
        "teardown.cjs",
        include_str!("../../../electron/teardown.cjs"),
    ),
    (
        "remote-network.cjs",
        include_str!("../../../electron/remote-network.cjs"),
    ),
    (
        "markdown-page.cjs",
        include_str!("../../../electron/markdown-page.cjs"),
    ),
    (
        "vendor/marked.umd.cjs",
        include_str!("../../../electron/vendor/marked.umd.cjs"),
    ),
    (
        "transparent-pages.cjs",
        include_str!("../../../electron/transparent-pages.cjs"),
    ),
    (
        "popup-fresh-document.cjs",
        include_str!("../../../electron/popup-fresh-document.cjs"),
    ),
    (
        "float-display.cjs",
        include_str!("../../../electron/float-display.cjs"),
    ),
    (
        "command-line.cjs",
        include_str!("../../../electron/command-line.cjs"),
    ),
    (
        "terminal-focus.cjs",
        include_str!("../../../electron/terminal-focus.cjs"),
    ),
    (
        "relative-placement.cjs",
        include_str!("../../../electron/relative-placement.cjs"),
    ),
    (
        "placeholder-cells.cjs",
        include_str!("../../../electron/placeholder-cells.cjs"),
    ),
    (
        "patch-budget.cjs",
        include_str!("../../../electron/patch-budget.cjs"),
    ),
    (
        "bookmarks.cjs",
        include_str!("../../../electron/bookmarks.cjs"),
    ),
    (
        "terminal-caret.cjs",
        include_str!("../../../electron/terminal-caret.cjs"),
    ),
    (
        "copy-format.cjs",
        include_str!("../../../electron/copy-format.cjs"),
    ),
    (
        "hangul-keys.cjs",
        include_str!("../../../electron/hangul-keys.cjs"),
    ),
    (
        "held-keys.cjs",
        include_str!("../../../electron/held-keys.cjs"),
    ),
    (
        "input-source.cjs",
        include_str!("../../../electron/input-source.cjs"),
    ),
    (
        "float-preload.cjs",
        include_str!("../../../electron/float-preload.cjs"),
    ),
    (
        "float-viewer.html",
        include_str!("../../../electron/float-viewer.html"),
    ),
    (
        "cdp/backend.cjs",
        include_str!("../../../electron/cdp/backend.cjs"),
    ),
    (
        "cdp/connection.cjs",
        include_str!("../../../electron/cdp/connection.cjs"),
    ),
    (
        "cdp/damage.cjs",
        include_str!("../../../electron/cdp/damage.cjs"),
    ),
    (
        "cdp/engine.cjs",
        include_str!("../../../electron/cdp/engine.cjs"),
    ),
    (
        "cdp/find-frames.cjs",
        include_str!("../../../electron/cdp/find-frames.cjs"),
    ),
    (
        "cdp/input.cjs",
        include_str!("../../../electron/cdp/input.cjs"),
    ),
    (
        "cdp/preload-bridge.cjs",
        include_str!("../../../electron/cdp/preload-bridge.cjs"),
    ),
    (
        "cdp/sign-in-block.cjs",
        include_str!("../../../electron/cdp/sign-in-block.cjs"),
    ),
    (
        "cdp/web-contents.cjs",
        include_str!("../../../electron/cdp/web-contents.cjs"),
    ),
    (
        "chrome-sites.cjs",
        include_str!("../../../electron/chrome-sites.cjs"),
    ),
    (
        "engine-routing.cjs",
        include_str!("../../../electron/engine-routing.cjs"),
    ),
    (
        "engine-capabilities.cjs",
        include_str!("../../../electron/engine-capabilities.cjs"),
    ),
    (
        "agent-handoff.cjs",
        include_str!("../../../electron/agent-handoff.cjs"),
    ),
    (
        "agent-presence.cjs",
        include_str!("../../../electron/agent-presence.cjs"),
    ),
    (
        "recorder.cjs",
        include_str!("../../../electron/recorder.cjs"),
    ),
    (
        "webkit/engine.cjs",
        include_str!("../../../electron/webkit/engine.cjs"),
    ),
    (
        "webkit/helper.cjs",
        include_str!("../../../electron/webkit/helper.cjs"),
    ),
    (
        "webkit/web-contents.cjs",
        include_str!("../../../electron/webkit/web-contents.cjs"),
    ),
];

/// Binary files that ship beside the app code. Kept apart from `FILES` because those are text and
/// are read as such — the require-closure and syntax-check tests below walk their lines.
///
/// `native/tweb-frame.node` is the shared-memory frame addon `build.rs` compiles from
/// `crates/tweb-frame-native`. It is empty when that build was skipped or failed, and an empty
/// entry is simply not written: the engine then finds no addon and keeps the frame-file medium.
const BINARY_FILES: &[(&str, &[u8])] = &[(
    "native/tweb-frame.node",
    include_bytes!(concat!(env!("OUT_DIR"), "/tweb-frame.node")),
)];

/// A content hash of the embedded app code. FNV-1a, to avoid pulling in another dependency.
/// What is needed is not collision resistance but only "different contents, different directory".
/// The hash in the name of the cache directory this binary's embedded app unpacks to (`app-<tag>`).
pub fn content_tag() -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    let text = FILES.iter().map(|(name, body)| (*name, body.as_bytes()));
    for (name, body) in text.chain(BINARY_FILES.iter().copied()) {
        for byte in name.as_bytes().iter().chain(body) {
            hash ^= u64::from(*byte);
            hash = hash.wrapping_mul(0x100_0000_01b3);
        }
    }
    format!("{hash:016x}")
}

pub fn cache_root() -> PathBuf {
    if let Ok(dir) = std::env::var("TWEB_CACHE_DIR") {
        return PathBuf::from(dir);
    }
    if let Ok(dir) = std::env::var("XDG_CACHE_HOME") {
        return PathBuf::from(dir).join("tweb");
    }
    std::env::var("HOME")
        .map(|home| PathBuf::from(home).join(".cache/tweb"))
        .unwrap_or_else(|_| std::env::temp_dir().join("tweb"))
}

fn write_app(directory: &Path) -> Result<()> {
    std::fs::create_dir_all(directory)
        .with_context(|| format!("cannot create {}", directory.display()))?;
    let text = FILES.iter().map(|(name, body)| (*name, body.as_bytes()));
    for (name, body) in text.chain(BINARY_FILES.iter().copied()) {
        if body.is_empty() {
            continue;
        }
        let path = directory.join(name);
        // `cdp/…`, `native/` and any other subdirectory the app keeps.
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)
                .with_context(|| format!("cannot create {}", parent.display()))?;
        }
        std::fs::write(&path, body).with_context(|| format!("cannot write {}", path.display()))?;
    }
    Ok(())
}

/// Writes the embedded binary files (the native addon) into an app directory that was not unpacked
/// from this binary — a checkout's `electron/` in development. Only when the bytes differ, so a
/// running engine never has its loaded addon replaced underneath it by an identical copy; the write
/// is a rename, so an engine starting concurrently sees the old file or the new one, never half.
pub fn place_binary_files(directory: &Path) -> Result<()> {
    for (name, body) in BINARY_FILES {
        if body.is_empty() {
            continue;
        }
        let path = directory.join(name);
        if std::fs::read(&path).is_ok_and(|current| current == *body) {
            continue;
        }
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)
                .with_context(|| format!("cannot create {}", parent.display()))?;
        }
        let staging = path.with_extension(format!("tmp-{}", std::process::id()));
        std::fs::write(&staging, body)
            .with_context(|| format!("cannot write {}", staging.display()))?;
        std::fs::rename(&staging, &path)
            .with_context(|| format!("cannot place {}", path.display()))?;
    }
    Ok(())
}

/// The directory the embedded app code was unpacked into. If it already exists, it is used as is.
/// Where this build's embedded app is unpacked, whether or not it has been yet.
pub fn extracted_app_path() -> PathBuf {
    cache_root().join(format!("app-{}", content_tag()))
}

pub fn extracted_app_dir() -> Result<PathBuf> {
    let target = extracted_app_path();
    // If main.cjs is there, treat it as complete. The swap below happens via rename, so a
    // half-written directory never appears under this name.
    if target.join("main.cjs").exists() {
        return Ok(target);
    }
    // In case another process unpacks concurrently, write into a per-pid staging directory and rename.
    let staging = cache_root().join(format!(".app-{}-{}", content_tag(), std::process::id()));
    let _ = std::fs::remove_dir_all(&staging);
    write_app(&staging)?;
    if std::fs::rename(&staging, &target).is_err() {
        // Having lost the race, use the winner's result — the content hash matches, so it is identical.
        let _ = std::fs::remove_dir_all(&staging);
        if !target.join("main.cjs").exists() {
            anyhow::bail!("cannot place the engine app at {}", target.display());
        }
    }
    Ok(target)
}

/// The Electron version `package.json` asks for. App code and runtime are pinned in one place.
fn electron_version() -> Result<String> {
    let manifest = FILES
        .iter()
        .find(|(name, _)| *name == "package.json")
        .map(|(_, body)| *body)
        .context("bundle has no package.json")?;
    let parsed: serde_json::Value =
        serde_json::from_str(manifest).context("package.json is not JSON")?;
    let spec = parsed["dependencies"]["electron"]
        .as_str()
        .context("package.json does not depend on electron")?;
    // "^43.2.0" → "43.2.0". The range is not interpreted; the base version as written is used.
    Ok(spec.trim_start_matches(['^', '~', '=', 'v']).to_string())
}

/// The platform-arch used in Electron's release filenames.
fn platform_tag() -> Result<String> {
    let platform = match std::env::consts::OS {
        "macos" => "darwin",
        "linux" => "linux",
        other => anyhow::bail!("no Electron build for {other}"),
    };
    let arch = match std::env::consts::ARCH {
        "aarch64" => "arm64",
        "x86_64" => "x64",
        other => anyhow::bail!("no Electron build for {other}"),
    };
    Ok(format!("{platform}-{arch}"))
}

/// Marks the Electron.app around `executable` as an agent app (`LSUIElement`), so macOS never
/// gives an engine a Dock tile.
///
/// main.cjs already sets the activation policy to "prohibited" and hides the dock icon, but that
/// runs after launch: Launch Services has registered the process as a regular app by then, and the
/// Dock adds a tile ("Electron", the bundle's name) for it. Measured on macOS 27: six engines
/// started together showed six extra tiles until their policy changed, and engines started by a
/// `tweb daemon restart` kept theirs — seven "Electron" tiles for seven panes. With the key in
/// Info.plist the Dock never adds one, even for that first moment.
///
/// Editing Info.plist leaves the signature as it was: Electron's own build is ad-hoc and
/// linker-signed with no sealed resources, and `codesign --verify` reports the same before and
/// after. Best effort: a bundle we cannot write (a read-only install) only keeps its tiles.
#[cfg(target_os = "macos")]
pub fn keep_out_of_dock(executable: &Path) {
    let Some(contents) = executable.parent().and_then(Path::parent) else {
        return;
    };
    if contents.file_name().and_then(|name| name.to_str()) != Some("Contents") {
        return;
    }
    let plist = contents.join("Info.plist");
    let Ok(text) = std::fs::read_to_string(&plist) else {
        return;
    };
    if let Some(updated) = with_agent_key(&text) {
        if let Err(err) = std::fs::write(&plist, updated) {
            tracing::debug!(path = %plist.display(), %err, "cannot mark Electron as an agent app");
        }
    }
}

/// `text` with `LSUIElement` set, or `None` when it already has the key or is not the XML plist
/// shape Electron ships.
// Called only by the macOS-only keep_out_of_dock, but tested everywhere.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn with_agent_key(text: &str) -> Option<String> {
    if text.contains("<key>LSUIElement</key>") {
        return None;
    }
    let end = text.rfind("</dict>")?;
    Some(format!(
        "{}\t<key>LSUIElement</key>\n\t<true/>\n{}",
        &text[..end],
        &text[end..]
    ))
}

/// Electron's fuse wire: a sentinel, a version byte, a length byte, then one byte per fuse —
/// `'1'` enabled, `'0'` disabled, `'r'` removed. The order is Electron's `FuseV1Options`.
const FUSE_SENTINEL: &[u8] = b"dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX";
const FUSE_GRANT_FILE_PROTOCOL_EXTRA_PRIVILEGES: usize = 7;

/// What [`deny_file_protocol_privileges`] found or did.
#[derive(Debug, PartialEq, Eq)]
pub enum FileFuse {
    /// The fuse was enabled and is now disabled.
    Disabled,
    /// It was already off (or removed from this build).
    AlreadyOff,
    /// No fuse wire in the binary: a build that predates fuses.
    NoWire,
}

/// `bytes` with Electron's `GrantFileProtocolExtraPrivileges` fuse turned off, or what stopped it.
///
/// Pure, for the test: the caller does the reading, the signing and the swap.
fn without_file_privileges(bytes: &mut [u8]) -> FileFuse {
    let Some(at) = bytes
        .windows(FUSE_SENTINEL.len())
        .position(|window| window == FUSE_SENTINEL)
    else {
        return FileFuse::NoWire;
    };
    let wire = at + FUSE_SENTINEL.len();
    let (Some(&version), Some(&length)) = (bytes.get(wire), bytes.get(wire + 1)) else {
        return FileFuse::NoWire;
    };
    if version != 1 || usize::from(length) <= FUSE_GRANT_FILE_PROTOCOL_EXTRA_PRIVILEGES {
        return FileFuse::NoWire;
    }
    let fuse = wire + 2 + FUSE_GRANT_FILE_PROTOCOL_EXTRA_PRIVILEGES;
    match bytes.get(fuse) {
        Some(b'1') => {
            bytes[fuse] = b'0';
            FileFuse::Disabled
        }
        Some(_) => FileFuse::AlreadyOff,
        None => FileFuse::NoWire,
    }
}

/// The file that carries the fuse wire: the framework on macOS, the executable elsewhere.
fn fuse_carrier(executable: &Path) -> PathBuf {
    if cfg!(target_os = "macos") {
        if let Some(contents) = executable.parent().and_then(Path::parent) {
            let framework = contents
                .join("Frameworks/Electron Framework.framework/Versions/A/Electron Framework");
            if framework.is_file() {
                return framework;
            }
        }
    }
    executable.to_path_buf()
}

/// Turns off Electron's `GrantFileProtocolExtraPrivileges` fuse in the runtime about to run.
///
/// WHY. With it on — Electron's default — a `file://` page reads any other file on the disk:
/// `fetch` and XHR of a sibling file and of `file:///etc/hosts` answered 200 with the content, and
/// the DOM of a same-folder `<iframe>` was readable. Measured in a tweb pane on Electron 43. A brief
/// is a `file://` page, and briefs include Artifacts other people wrote, so one of them could read
/// `~/.aws` or `~/.ssh` and send it out. Chrome treats every file URL as its own opaque origin and
/// refuses all three; with the fuse off Electron does exactly the same, while a relative `<img>` or
/// stylesheet still loads. There is no webPreferences switch for this: the fuse is a byte in the
/// binary, read before any app code runs.
///
/// Never written in place: an engine already running maps this file, and overwriting the pages
/// of a running executable gets it killed. The patched copy is signed (macOS kills an arm64 binary
/// whose pages no longer match its signature) and renamed over the original, which leaves the
/// running engine on the old inode. A marker records the carrier's size and mtime so later
/// starts skip the 200MB read.
pub fn deny_file_protocol_privileges(executable: &Path) -> Result<FileFuse> {
    let carrier = fuse_carrier(executable);
    let metadata = std::fs::metadata(&carrier)
        .with_context(|| format!("cannot read {}", carrier.display()))?;
    let stamp = format!("{} {:?}\n", metadata.len(), metadata.modified().ok());
    let marker = carrier.with_extension("tweb-file-fuse");
    if std::fs::read_to_string(&marker).ok().as_deref() == Some(stamp.as_str()) {
        return Ok(FileFuse::AlreadyOff);
    }
    let mut bytes =
        std::fs::read(&carrier).with_context(|| format!("cannot read {}", carrier.display()))?;
    let outcome = without_file_privileges(&mut bytes);
    if outcome == FileFuse::Disabled {
        let staging = carrier.with_extension(format!("tweb-fuse-{}", std::process::id()));
        std::fs::write(&staging, &bytes)
            .with_context(|| format!("cannot write {}", staging.display()))?;
        std::fs::set_permissions(&staging, metadata.permissions()).ok();
        #[cfg(target_os = "macos")]
        if let Err(err) = run(
            "codesign",
            &["--force", "--sign", "-", &staging.to_string_lossy()],
        ) {
            let _ = std::fs::remove_file(&staging);
            return Err(err.context("cannot sign the patched Electron"));
        }
        std::fs::rename(&staging, &carrier).with_context(|| {
            let _ = std::fs::remove_file(&staging);
            format!("cannot replace {}", carrier.display())
        })?;
    }
    if let Ok(after) = std::fs::metadata(&carrier) {
        let stamp = format!("{} {:?}\n", after.len(), after.modified().ok());
        let _ = std::fs::write(&marker, stamp);
    }
    Ok(outcome)
}

/// The directory a one-shot install puts the runtime in.
pub fn runtime_dir() -> PathBuf {
    let version = electron_version().unwrap_or_else(|_| "unknown".to_string());
    cache_root().join(format!("electron-{version}"))
}

fn run(program: &str, args: &[&str]) -> Result<()> {
    let status = std::process::Command::new(program)
        .args(args)
        .status()
        .with_context(|| format!("cannot run {program}"))?;
    if !status.success() {
        anyhow::bail!("{program} failed with {status}");
    }
    Ok(())
}

fn capture(program: &str, args: &[&str]) -> Result<String> {
    let out = std::process::Command::new(program)
        .args(args)
        .output()
        .with_context(|| format!("cannot run {program}"))?;
    if !out.status.success() {
        anyhow::bail!("{program} failed with {}", out.status);
    }
    Ok(String::from_utf8_lossy(&out.stdout).to_string())
}

/// Verifies the downloaded zip matches what Electron published. This is a binary we are about to
/// execute, so the size alone is not enough to go on.
fn verify_checksum(zip: &Path, sums: &str, name: &str) -> Result<()> {
    let expected = sums
        .lines()
        .filter_map(|line| {
            let mut fields = line.split_whitespace();
            let sum = fields.next()?;
            let file = fields.next()?.trim_start_matches('*');
            (file == name).then_some(sum)
        })
        .next()
        .with_context(|| format!("{name} is not listed in SHASUMS256.txt"))?;
    let tool = if std::env::consts::OS == "macos" {
        ("shasum", vec!["-a", "256"])
    } else {
        ("sha256sum", vec![])
    };
    let mut args = tool.1;
    let path = zip.to_string_lossy().to_string();
    args.push(&path);
    let actual = capture(tool.0, &args)?;
    let actual = actual.split_whitespace().next().unwrap_or_default();
    if actual != expected {
        anyhow::bail!("checksum mismatch for {name}: got {actual}, expected {expected}");
    }
    Ok(())
}

/// Downloads the Electron runtime once and unpacks it into the cache.
///
/// At 295MB the runtime is not embedded in the binary (the 198KB of app code is). Instead it is
/// fetched once when it is genuinely missing, and used from the cache thereafter. `curl`/`unzip`
/// ship by default on both platforms, so this adds no crate dependency.
pub fn install_runtime() -> Result<PathBuf> {
    if std::env::var("TWEB_NO_AUTO_INSTALL").is_ok() {
        anyhow::bail!("TWEB_NO_AUTO_INSTALL is set, so the automatic install is skipped");
    }
    let version = electron_version()?;
    let target = runtime_dir();
    let name = format!("electron-v{version}-{}.zip", platform_tag()?);
    let base = format!("https://github.com/electron/electron/releases/download/v{version}");

    let staging = cache_root().join(format!(".electron-{version}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&staging);
    std::fs::create_dir_all(&staging)
        .with_context(|| format!("cannot create {}", staging.display()))?;
    let zip = staging.join(&name);

    eprintln!(
        "tweb: downloading Electron runtime {version} (once only, {})",
        target.display()
    );
    run(
        "curl",
        &[
            "-fL",
            "--retry",
            "2",
            "-o",
            &zip.to_string_lossy(),
            &format!("{base}/{name}"),
        ],
    )?;
    let sums = capture(
        "curl",
        &["-fL", "--retry", "2", &format!("{base}/SHASUMS256.txt")],
    )?;
    verify_checksum(&zip, &sums, &name)?;
    let unpacked = staging.join("dist");
    run(
        "unzip",
        &[
            "-q",
            "-o",
            &zip.to_string_lossy(),
            "-d",
            &unpacked.to_string_lossy(),
        ],
    )?;
    let _ = std::fs::remove_file(&zip);

    let _ = std::fs::remove_dir_all(&target);
    std::fs::create_dir_all(target.parent().unwrap_or(&target)).ok();
    std::fs::rename(&staging, &target)
        .with_context(|| format!("cannot place the runtime at {}", target.display()))?;

    super::electron_binary_in(&target).with_context(|| {
        format!(
            "the runtime unpacked into {} has no Electron",
            target.display()
        )
    })
}

#[cfg(test)]
mod tests {
    use super::{content_tag, extracted_app_dir, FILES};

    // Every embedded .cjs ships inside the binary, but only the ones named in the
    // Makefile's `electron-check` target are syntax-checked. A file in one list and not
    // the other fails nowhere: `make check` passes, and the error surfaces when the app
    // directory is unpacked at runtime. Two files sat in that gap before this test.
    // The opposite gap: a module main.cjs requires that is not embedded. Tests run from the
    // checkout, where the file exists, so they pass; the installed engine unpacks without it
    // and fails at startup. held-keys.cjs shipped this way in the first build of #234.
    // Not only main.cjs: cdp/find-frames.cjs, required by cdp/web-contents.cjs, shipped missing in
    // #335 and the installed engine died at load with every pane down. So every embedded module's
    // relative requires are resolved against the embedded set.
    #[test]
    fn every_local_module_an_embedded_file_requires_is_embedded() {
        let embedded: Vec<&str> = FILES.iter().map(|(name, _)| *name).collect();
        let mut missing: Vec<String> = Vec::new();
        for (name, body) in FILES.iter().filter(|(name, _)| name.ends_with(".cjs")) {
            let dir: Vec<&str> = name
                .rsplit_once('/')
                .map(|(d, _)| d.split('/').collect())
                .unwrap_or_default();
            for (at, _) in body.match_indices("require(\"") {
                // A require quoted in a comment is not one.
                let line_start = body[..at].rfind('\n').map_or(0, |i| i + 1);
                if body[line_start..at].contains("//") {
                    continue;
                }
                let rest = &body[at + "require(\"".len()..];
                let Some(spec) = rest.split('"').next() else {
                    continue;
                };
                if !spec.starts_with("./") && !spec.starts_with("../") {
                    continue;
                }
                let mut parts = dir.clone();
                for segment in spec.split('/') {
                    match segment {
                        "." => {}
                        ".." => {
                            parts.pop();
                        }
                        other => parts.push(other),
                    }
                }
                let resolved = parts.join("/");
                if !embedded.contains(&resolved.as_str()) {
                    missing.push(format!("{name} -> {spec}"));
                }
            }
        }
        assert!(
            missing.is_empty(),
            "required by an embedded module but not embedded: {missing:?}"
        );
    }

    #[test]
    fn every_embedded_module_is_syntax_checked_by_make() {
        let makefile = include_str!("../../../Makefile");
        let checked: Vec<&str> = makefile
            .lines()
            .filter_map(|line| line.trim().strip_prefix("node --check electron/"))
            .collect();
        let missing: Vec<&str> = FILES
            .iter()
            .map(|(name, _)| *name)
            .filter(|name| name.ends_with(".cjs") && !checked.contains(name))
            .collect();
        assert!(
            missing.is_empty(),
            "embedded but not in the Makefile electron-check target: {missing:?}"
        );
    }

    #[test]
    fn the_app_carries_every_file_it_requires() {
        let names: Vec<&str> = FILES.iter().map(|(name, _)| *name).collect();
        // EVERY embedded module, not just main.cjs. This checked main.cjs alone and a
        // `require` added to preload.cjs walked straight through it: `command-line.cjs` was
        // written, tested and committed without being embedded, and the failure that produced
        // is the worst shape available — preload.cjs throws while loading, so the pane loses
        // EVERY shortcut rather than just the feature that was added. It surfaces only at run
        // time on a fresh engine, which is why it survived a green `make check`.
        for (name, body) in FILES {
            if !name.ends_with(".cjs") {
                continue;
            }
            for line in body.lines() {
                // Line comments are skipped: the comment in preload.cjs that explains why a
                // sandboxed preload cannot require a relative path quotes the very form it
                // warns about, and reading it as a real require fails this test on prose.
                if line.trim_start().starts_with("//") {
                    continue;
                }
                let Some((_, rest)) = line.split_once("require(\"./") else {
                    continue;
                };
                let relative = rest.split('"').next().unwrap_or_default();
                // Resolved against the requiring file's own directory, as node does.
                let required = match name.rsplit_once('/') {
                    Some((directory, _)) => format!("{directory}/{relative}"),
                    None => relative.to_string(),
                };
                assert!(
                    names.contains(&required.as_str()),
                    "{name} requires {required}, which the bundle does not carry"
                );
            }
        }
    }

    #[test]
    fn a_workspace_app_dir_gets_the_addon_once() {
        let directory = std::env::temp_dir().join(format!("tweb-place-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&directory);
        super::place_binary_files(&directory).expect("place");
        for (name, body) in super::BINARY_FILES {
            let path = directory.join(name);
            if body.is_empty() {
                assert!(!path.exists(), "an empty (unbuilt) addon is not written");
                continue;
            }
            assert_eq!(std::fs::read(&path).expect("placed"), *body);
            let placed = std::fs::metadata(&path)
                .and_then(|m| m.modified())
                .expect("mtime");
            super::place_binary_files(&directory).expect("place again");
            let again = std::fs::metadata(&path)
                .and_then(|m| m.modified())
                .expect("mtime");
            assert_eq!(placed, again, "identical bytes are not rewritten");
        }
        let _ = std::fs::remove_dir_all(&directory);
    }

    /// The runtime download is named after this, so a range prefix left in place
    /// would ask GitHub for a release that does not exist.
    #[test]
    fn electron_is_marked_an_agent_app_once() {
        let shipped = "<plist version=\"1.0\">\n<dict>\n\t<key>CFBundleName</key>\n\t<string>Electron</string>\n</dict>\n</plist>\n";
        let marked = super::with_agent_key(shipped).unwrap();
        assert!(marked.ends_with("\t<key>LSUIElement</key>\n\t<true/>\n</dict>\n</plist>\n"));
        assert!(marked.contains("<string>Electron</string>"));
        assert_eq!(super::with_agent_key(&marked), None);
        assert_eq!(super::with_agent_key("not a plist"), None);
    }

    /// The fuse wire as Electron 43 ships it: `GrantFileProtocolExtraPrivileges` is byte 7, on.
    #[test]
    fn the_file_protocol_fuse_is_turned_off_and_only_that_byte() {
        let mut binary = b"....dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX\x01\x09101100011....".to_vec();
        let before = binary.clone();
        assert_eq!(
            super::without_file_privileges(&mut binary),
            super::FileFuse::Disabled
        );
        let changed: Vec<usize> = (0..binary.len())
            .filter(|&i| binary[i] != before[i])
            .collect();
        assert_eq!(changed.len(), 1);
        assert_eq!(&binary[changed[0]..=changed[0]], b"0");
        assert!(binary.windows(9).any(|w| w == b"101100001"));
        // Idempotent.
        assert_eq!(
            super::without_file_privileges(&mut binary),
            super::FileFuse::AlreadyOff
        );
        // A build without the wire, or one too short to have this fuse, is left alone.
        assert_eq!(
            super::without_file_privileges(&mut b"no fuses here".to_vec()),
            super::FileFuse::NoWire
        );
        let mut short = b"dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX\x01\x05101100".to_vec();
        let kept = short.clone();
        assert_eq!(
            super::without_file_privileges(&mut short),
            super::FileFuse::NoWire
        );
        assert_eq!(short, kept);
    }

    #[test]
    fn the_electron_version_drops_its_range_prefix() {
        let version = super::electron_version().expect("version");
        assert!(
            version.starts_with(|c: char| c.is_ascii_digit()),
            "version {version} still carries a range prefix"
        );
        assert!(
            version.split('.').count() >= 2,
            "version {version} is not a release"
        );
    }

    #[test]
    fn the_platform_tag_matches_electron_release_names() {
        let tag = super::platform_tag().expect("tag");
        let (platform, arch) = tag.split_once('-').expect("platform-arch");
        assert!(
            ["darwin", "linux"].contains(&platform),
            "unexpected platform {platform}"
        );
        assert!(["arm64", "x64"].contains(&arch), "unexpected arch {arch}");
    }

    /// The zip becomes an executable, so a mismatch has to stop the install.
    #[test]
    fn a_checksum_mismatch_is_refused() {
        let file = std::env::temp_dir().join(format!("tweb-sum-{}.zip", std::process::id()));
        std::fs::write(&file, b"not really a zip").expect("write");
        let name = file.file_name().unwrap().to_string_lossy().to_string();

        let wrong = format!("{}  {name}\n", "0".repeat(64));
        assert!(super::verify_checksum(&file, &wrong, &name).is_err());

        let missing = format!("{}  something-else.zip\n", "0".repeat(64));
        assert!(super::verify_checksum(&file, &missing, &name).is_err());

        // The real sum, taken the same way the installer takes it.
        let tool = if std::env::consts::OS == "macos" {
            "shasum"
        } else {
            "sha256sum"
        };
        let mut args: Vec<String> = if tool == "shasum" {
            vec!["-a".into(), "256".into()]
        } else {
            vec![]
        };
        args.push(file.to_string_lossy().to_string());
        let out = std::process::Command::new(tool)
            .args(&args)
            .output()
            .expect("sum");
        let sum = String::from_utf8_lossy(&out.stdout)
            .split_whitespace()
            .next()
            .unwrap_or_default()
            .to_string();
        let right = format!("{sum}  {name}\n");
        assert!(super::verify_checksum(&file, &right, &name).is_ok());
        let _ = std::fs::remove_file(&file);
    }

    #[test]
    fn extracting_twice_reuses_the_same_directory() {
        let cache = std::env::temp_dir().join(format!("tweb-app-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&cache);
        std::env::set_var("TWEB_CACHE_DIR", &cache);

        let first = extracted_app_dir().expect("extract");
        let stamp = std::fs::metadata(first.join("main.cjs"))
            .and_then(|meta| meta.modified())
            .expect("mtime");
        let second = extracted_app_dir().expect("extract again");

        assert_eq!(first, second);
        assert!(first.ends_with(format!("app-{}", content_tag())));
        assert_eq!(
            stamp,
            std::fs::metadata(second.join("main.cjs"))
                .and_then(|meta| meta.modified())
                .expect("mtime")
        );
        std::env::remove_var("TWEB_CACHE_DIR");
        let _ = std::fs::remove_dir_all(&cache);
    }
}
