//! The hosted engine: one Electron process, N panes, owned by the supervisor.
//!
//! **Where the process lives, and why.** The engine is a child of `twebd`, not of any frontend.
//! It has to be: N frontends cannot each be the parent of one process, and making the first
//! frontend the parent would mean every other pane dies when that one pane closes. It is started
//! *lazily*, on the first pane that actually asks to be hosted, because DESIGN.md 5.1 measured the
//! runtime floor at 43 MB and an idle daemon should not be holding it.
//!
//! **What happens on each death.**
//! - *The engine dies with N panes attached.* Its exit is noticed by the reader task, every hosted
//!   pane is told `engine_lost`, and the engine is restarted if the crash budget allows. Past the
//!   budget the daemon reports `engine_unavailable` and every frontend spawns its own engine — a
//!   pane never ends up dead because the shared runtime is.
//! - *`twebd` stops.* It stops the engine on its way out ([`EngineHost::shutdown`]): SIGTERM, then
//!   SIGKILL after a grace, because an engine stuck in a busy loop never handles SIGTERM.
//! - *`twebd` dies with the engine alive.* The engine must not outlive its supervisor. An orphaned
//!   engine keeps painting into panes that have moved on — the four-hour stale-page bug
//!   `electron/orphan-watch.cjs` exists for. `TWEB_SUPERVISOR_PID` is passed so the engine's
//!   orphan watchdog reaps it on exactly the same rule it already applies to a dead frontend. The
//!   watchdog runs on a worker thread (`electron/orphan-reaper.cjs`) and kills the engine if its
//!   quit does not happen within a grace, so a busy main thread cannot keep it alive (2026-12-28:
//!   one survived thirteen days at ppid 1). The frontends see their socket close and fall back to
//!   spawning their own engines.
//! - *A frontend dies.* Its connection closes, the registration is reaped (`server::reap_connection`)
//!   and the pane is closed on the engine. The other panes are untouched.

use crate::engine_wire::{self, EngineEvent};
use crate::protocol::PaneKey;
use anyhow::{Context, Result};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::mpsc::{UnboundedReceiver, UnboundedSender};

/// How many engine starts are allowed inside [`CRASH_WINDOW_MS`] before the daemon stops trying.
///
/// A restart loop against a permanently broken engine is worse than no engine at all: it burns the
/// machine while every pane waits for frames that will never come. Falling back to per-pane
/// engines is a working browser, so giving up quickly is the better failure.
pub const CRASH_BUDGET: usize = 3;
pub const CRASH_WINDOW_MS: u64 = 60_000;

/// Whether a crashed engine should be started again.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RestartDecision {
    Restart,
    /// Too many starts too fast. Hosting is off until something changes.
    GiveUp,
}

/// Decides on the restart, given when the engine was started before.
///
/// Pure, and a sliding window rather than a counter: an engine that has run for a day and then
/// crashes once is not in a crash loop, and a counter that never forgets would refuse to restart
/// it. Only starts inside the window count.
pub fn restart_decision(recent_starts_ms: &[u64], now_ms: u64) -> RestartDecision {
    let in_window = recent_starts_ms
        .iter()
        .filter(|start| now_ms.saturating_sub(**start) < CRASH_WINDOW_MS)
        .count();
    if in_window >= CRASH_BUDGET {
        RestartDecision::GiveUp
    } else {
        RestartDecision::Restart
    }
}

/// Drops start timestamps that have aged out, so the window does not grow without bound over a
/// daemon's lifetime.
pub fn prune_starts(recent_starts_ms: &[u64], now_ms: u64) -> Vec<u64> {
    recent_starts_ms
        .iter()
        .copied()
        .filter(|start| now_ms.saturating_sub(*start) < CRASH_WINDOW_MS)
        .collect()
}

/// How long the daemon waits for an engine to declare itself a pane host.
///
/// Generous rather than tight: this is Electron reaching `app.whenReady()` on a cold start. A
/// timeout is not a verdict on the build, though: frontends no longer fall back to an engine of
/// their own (it would share the daemon's profile), they wait and ask again. So a start that ran
/// out this clock is a [`StartFailure::Retryable`], and the next request tries again within
/// [`CRASH_BUDGET`].
pub const READY_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);

/// The engine's stdout, line by line.
type EngineLines = tokio::io::Lines<BufReader<tokio::process::ChildStdout>>;

/// Reads until the engine declares its host protocol, or its stdout ends.
///
/// Everything before the declaration is discarded: Chromium writes GPU and sandbox diagnostics to
/// this stream from the moment it starts, and none of them are an answer to this question.
async fn wait_for_ready(lines: &mut EngineLines) -> Option<u32> {
    while let Ok(Some(line)) = lines.next_line().await {
        if let Some(EngineEvent::Ready { protocol }) = engine_wire::parse_event(&line) {
            return Some(protocol);
        }
        tracing::debug!(line = %line, "engine stdout before the host handshake");
    }
    None
}

/// Ignores the signals a hosted engine sends to the process it believes is its pane frontend.
///
/// The engine asks the owner of the pane's pty to re-declare keyboard mode by sending it SIGUSR1,
/// which is right when that owner is a per-pane frontend. A daemon hosting N panes owns no pty and
/// has nothing to re-declare — but it is the process the engine signals, and the default action for
/// SIGUSR1 is *terminate*. Measured: the daemon died with `rc=-30` the moment a real engine
/// started, which read as "the daemon randomly disappears when you use the feature".
///
/// Ignoring rather than handling: there is genuinely nothing to do, and a handler that did nothing
/// would only be a place for someone to later add something that does not belong in a supervisor.
pub fn ignore_frontend_signals() {
    // Safe: `signal` with SIG_IGN takes no pointers and cannot fail in a way that matters here —
    // a refusal leaves the default action, which is the behaviour without this call.
    unsafe {
        libc_signal(libc_sigusr1(), SIG_IGN);
    }
}

const SIG_IGN: usize = 1;

extern "C" {
    #[link_name = "signal"]
    fn libc_signal(signum: i32, handler: usize) -> usize;
}

/// SIGUSR1 is 30 on macOS and 10 on Linux, so it is spelled per platform rather than hardcoded.
const fn libc_sigusr1() -> i32 {
    if cfg!(target_os = "macos") {
        30
    } else {
        10
    }
}

/// Whether an engine app directory looks like it could host panes.
///
/// A cheap pre-filter and **not** the capability decision — the [`READY_TIMEOUT`] handshake is.
/// This exists only so an app that is obviously not a tweb engine at all is refused without paying
/// for an Electron start. Believing it instead of the handshake was measured to leave a pane blank
/// forever: the modules below shipped in a release *before* the host that uses them, so their
/// presence proved nothing, the daemon started a healthy single-pane engine, and that engine
/// painted its own default page into the pipe while the pane waited for frames.
pub fn app_dir_looks_like_an_engine(app_dir: &Path) -> bool {
    app_dir.join("main.cjs").is_file() && app_dir.join("package.json").is_file()
}

/// The engine's public state, for `status` and for deciding whether a `host` can be served.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EngineState {
    /// Never started — no pane has asked for hosting yet.
    Idle,
    Running {
        pid: u32,
    },
    /// Started and gone, but startable again.
    Stopped,
    /// The last start did not reach `READY`, or the starts are over [`CRASH_BUDGET`] for now. The
    /// next request starts it again once the budget allows.
    Failed {
        reason: String,
    },
    /// Never startable with this launcher: no executable, not an engine app, no sandbox, or an
    /// engine that speaks another host protocol.
    Unavailable {
        reason: String,
    },
}

/// Why a start did not produce a hosting engine, and whether trying again can change that.
#[derive(Debug, Clone, PartialEq, Eq)]
enum StartFailure {
    /// The same engine app can succeed next time: it was slow, it crashed, or it could not be
    /// spawned right now.
    Retryable(String),
    /// Starting this engine app again gives the same answer.
    Permanent(String),
}

impl std::fmt::Display for EngineState {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Idle => write!(f, "idle"),
            Self::Running { pid } => write!(f, "running (pid {pid})"),
            Self::Stopped => write!(f, "stopped"),
            Self::Failed { reason } => write!(f, "failed, will retry: {reason}"),
            Self::Unavailable { reason } => write!(f, "unavailable: {reason}"),
        }
    }
}

/// How the engine reaches the panes it hosts: one channel per attached frontend connection.
pub type PaneSink = UnboundedSender<EngineEvent>;

/// The engine process plus the routing table from pane key to the frontend serving it.
pub struct EngineHost {
    launcher: Launcher,
    inner: parking_lot::Mutex<HostState>,
    /// Held from "is there an engine" to "it said READY", so only one start runs at a time.
    ///
    /// Without it every `open` that arrived during a start saw no stdin yet and started an engine
    /// of its own. Measured with six panes opened together: the starts used up [`CRASH_BUDGET`]
    /// before any engine had answered, the next requests were refused as "failed 3 times in 60s",
    /// and those panes started per-pane engines on the same profile as the daemon's — Chromium's
    /// storage then split between processes and `indexedDB.open` hung in the daemon's pages.
    starting: tokio::sync::Mutex<()>,
}

struct HostState {
    state: EngineState,
    /// Writes to the engine's stdin. Every hosted pane's control lines go through this one sender,
    /// so ordering between panes is whatever order the daemon saw them in — which is the only
    /// ordering that can be defined across independent frontends.
    stdin: Option<UnboundedSender<String>>,
    sinks: HashMap<PaneKey, PaneSink>,
    recent_starts_ms: Vec<u64>,
    /// Asks the running engine's `watch_exit` to stop it. `None` when no engine is running.
    stop: Option<tokio::sync::oneshot::Sender<StopRequest>>,
    /// Set by [`EngineHost::shutdown`]; no engine is started after it.
    shut_down: bool,
}

/// A stop handed to the task that owns the engine's `Child`; see [`EngineHost::shutdown`].
struct StopRequest {
    grace: std::time::Duration,
    /// Answered once the process has been reaped.
    done: tokio::sync::oneshot::Sender<()>,
}

/// Everything needed to start the engine, resolved once so a failure is reported at `host` time
/// rather than discovered per restart.
#[derive(Debug, Clone)]
pub struct Launcher {
    pub executable: PathBuf,
    pub app_dir: PathBuf,
    /// Chromium switches the platform needs, from `chromium_platform::engine_switches`. Decided
    /// once where the launcher is built, not per start: the answer is about the machine.
    pub switches: Vec<String>,
    /// Whether the engine's stderr goes to `engine-hosted.log` (started over with each engine) or
    /// nowhere. The daemon logs; tests do not: their stand-in engines went through the same file
    /// and truncated the person's log on every `cargo test`.
    pub log_stderr: bool,
}

impl EngineHost {
    pub fn new(launcher: Launcher) -> Self {
        Self {
            launcher,
            inner: parking_lot::Mutex::new(HostState {
                state: EngineState::Idle,
                stdin: None,
                sinks: HashMap::new(),
                recent_starts_ms: Vec::new(),
                stop: None,
                shut_down: false,
            }),
            starting: tokio::sync::Mutex::new(()),
        }
    }

    /// An engine host that can never host, so `host` requests are refused with a reason instead of
    /// the daemon pretending it has an engine it could not find.
    pub fn unavailable(reason: impl Into<String>) -> Self {
        let host = Self::new(Launcher {
            executable: PathBuf::new(),
            app_dir: PathBuf::new(),
            switches: Vec::new(),
            log_stderr: false,
        });
        host.inner.lock().state = EngineState::Unavailable {
            reason: reason.into(),
        };
        host
    }

    pub fn app_dir(&self) -> &Path {
        &self.launcher.app_dir
    }

    pub fn state(&self) -> EngineState {
        self.inner.lock().state.clone()
    }

    pub fn hosted_pane_count(&self) -> usize {
        self.inner.lock().sinks.len()
    }

    /// A pane already hosted under the same tmux pane id but a *different* tmux server, if any.
    ///
    /// The engine addresses control lines `@%N` and carries no server identity, so two panes with
    /// one id are indistinguishable to it: every `VIS`, `RESIZE` and `INPUT` for that id becomes
    /// ambiguous and the engine drops it rather than guessing. Refusing the second here is what
    /// keeps the answer unique — and it has to be refused HERE rather than only in the engine,
    /// because an engine-only refusal leaves this daemon believing the pane was accepted while the
    /// frontend stops falling back. That is the records-only accept this whole seam is built to
    /// avoid.
    pub fn conflicting_pane_id(&self, key: &PaneKey) -> Option<PaneKey> {
        self.inner
            .lock()
            .sinks
            .keys()
            .find(|hosted| hosted.pane == key.pane && hosted.tmux_server != key.tmux_server)
            .cloned()
    }

    /// Stops the engine, if one is running, and returns once it is gone.
    ///
    /// SIGTERM first, so an engine that can still quit runs its own teardown (which takes each
    /// pane's image off its terminal); SIGKILL once `grace` has passed. The kill is what makes the
    /// stop bounded: on 2026-12-28 an engine stuck in a busy loop ignored SIGTERM — Electron turns it
    /// into a task for the main thread, which never got a turn — and outlived the daemon that started
    /// it by thirteen days. Before this the daemon did not stop its engine at all and relied on the
    /// engine's orphan watchdog, which ran on that same starved thread.
    ///
    /// The signals are sent by the task that owns the `Child` (`watch_exit`), not here: only that
    /// task knows the pid has not been reaped yet, so a stop can never signal a reused pid.
    ///
    /// A host that has been shut down starts nothing again: the daemon is on its way out, and an
    /// engine a late `open` started now would be left behind by the very exit this stop is for.
    /// Taken under the start lock, so a start already in flight finishes and is then stopped.
    pub async fn shutdown(&self, grace: std::time::Duration) {
        let _starting = self.starting.lock().await;
        let stop = {
            let mut inner = self.inner.lock();
            inner.shut_down = true;
            inner.stop.take()
        };
        let Some(stop) = stop else {
            return;
        };
        let (done_tx, done_rx) = tokio::sync::oneshot::channel();
        if stop
            .send(StopRequest {
                grace,
                done: done_tx,
            })
            .is_err()
        {
            // The engine exited on its own in the meantime; `watch_exit` has already run.
            return;
        }
        let _ = done_rx.await;
    }

    pub fn can_host(&self) -> bool {
        !matches!(self.state(), EngineState::Unavailable { .. })
    }

    /// Starts the engine if it is not already running, and registers this pane's event sink.
    ///
    /// Returns the reason hosting is impossible, if it is. The caller turns that into a refusal the
    /// frontend answers by spawning its own engine.
    ///
    /// Async because starting the engine means *waiting for it to say it can host* — see
    /// [`Self::spawn_engine`]. Measured the hard way: an engine that ignores `TWEB_MULTIPANE`
    /// starts perfectly well, opens its own default page, paints into the pipe, and leaves the
    /// pane blank with no fallback, because nothing ever fails.
    pub async fn open(
        self: &Arc<Self>,
        key: PaneKey,
        sink: PaneSink,
        open: &engine_wire::OpenRequest<'_>,
        now_ms: u64,
    ) -> std::result::Result<(), String> {
        // The session line first, and in the same write as the attach below, so the two cannot be
        // separated by another pane's traffic: the engine holds the identity by pane id until the
        // attach consumes it, and an attach that arrived first would claim no slot at all.
        let line = format!(
            "{}{}{}",
            engine_wire::session_line(open),
            engine_wire::engine_line(open),
            engine_wire::open_line(open)
        );
        self.ensure_started(now_ms).await?;
        let Some(stdin) = self.register(&key, sink) else {
            return Err("engine stdin closed".to_string());
        };
        stdin.send(line).map_err(|_| {
            self.inner.lock().sinks.remove(&key);
            "engine stdin closed".to_string()
        })
    }

    /// Starts the engine before any pane asks for it, so the first pane after `tweb daemon
    /// restart` attaches to a running engine. Measured 2026-11-23: that pane took 2.7-6.1s to its
    /// first picture, 0.8-2.2s of it the engine starting, against 0.3-0.8s for every pane after.
    /// A pane that arrives while this start is still running waits on the same start.
    pub async fn prewarm(self: &Arc<Self>, now_ms: u64) -> std::result::Result<(), String> {
        self.ensure_started(now_ms).await
    }

    /// The engine running and declared a pane host, started here if it is not. Shared by every
    /// caller: one starts it, the rest wait on `starting` and find it running.
    async fn ensure_started(self: &Arc<Self>, now_ms: u64) -> std::result::Result<(), String> {
        // Waited on by every pane that arrives during a start; the first one through starts the
        // engine, and the rest find its stdin and only register.
        let _starting = self.starting.lock().await;
        let needs_start = {
            let mut inner = self.inner.lock();
            if let EngineState::Unavailable { reason } = &inner.state {
                return Err(reason.clone());
            }
            if inner.shut_down {
                return Err("the daemon is stopping".to_string());
            }
            if inner.stdin.is_none() {
                inner.recent_starts_ms = prune_starts(&inner.recent_starts_ms, now_ms);
                if restart_decision(&inner.recent_starts_ms, now_ms) == RestartDecision::GiveUp {
                    let reason = format!(
                        "the hosted engine failed {CRASH_BUDGET} times in {}s",
                        CRASH_WINDOW_MS / 1000
                    );
                    // Refused for now, not for the daemon's life: the window slides, and a
                    // request after it starts the engine again. A permanent refusal here left
                    // every pane waiting on a daemon that would never try again (2026-12-03).
                    inner.state = EngineState::Failed {
                        reason: reason.clone(),
                    };
                    return Err(reason);
                }
                inner.recent_starts_ms.push(now_ms);
                true
            } else {
                false
            }
        };
        if needs_start {
            // The failed engine is already killed by `spawn_engine`; what is left to decide is
            // whether the next request may start another.
            //
            // It used to be "never", for every failure. That was right while a refused pane
            // started an engine of its own. Frontends now wait instead (a second engine on the
            // daemon's profile splits Chromium's storage), so a permanent refusal turned one
            // slow start into a pane that said "Trying again in 2s" forever. Measured
            // 2026-12-03: the hosted engine crashed, the next start missed READY_TIMEOUT under
            // load, and every pane — the visual brief among them — stayed blank until a manual
            // `tweb daemon restart`, whose engine then answered READY in 0.5s.
            match self.clone().spawn_engine().await {
                Ok(()) => {}
                Err(StartFailure::Retryable(reason)) => {
                    self.inner.lock().state = EngineState::Failed {
                        reason: reason.clone(),
                    };
                    return Err(reason);
                }
                Err(StartFailure::Permanent(reason)) => {
                    self.inner.lock().state = EngineState::Unavailable {
                        reason: reason.clone(),
                    };
                    return Err(reason);
                }
            }
        }
        Ok(())
    }

    /// Puts a pane in the routing table and returns the engine's stdin — or, with no engine to feed
    /// it, leaves the table alone and returns `None`.
    ///
    /// The engine can die between `spawn_engine` returning and this lock: `watch_exit` is already
    /// running, and an engine that exits right after `READY` drains the table before this pane is in
    /// it. A sink registered then would count as a hosted pane that nothing ever closes, while the
    /// caller is already falling back to its own engine.
    fn register(&self, key: &PaneKey, sink: PaneSink) -> Option<UnboundedSender<String>> {
        let mut inner = self.inner.lock();
        let stdin = inner.stdin.clone()?;
        inner.sinks.insert(key.clone(), sink);
        Some(stdin)
    }

    /// Forwards one control line to an already-hosted pane. A pane the engine does not have is not
    /// an error: it is what a frontend sees for the moment between the engine dying and the
    /// `engine_lost` push reaching it.
    pub fn control(&self, key: &PaneKey, body: &str) {
        let inner = self.inner.lock();
        if !inner.sinks.contains_key(key) {
            return;
        }
        if let Some(stdin) = &inner.stdin {
            let _ = stdin.send(engine_wire::control_line(&key.pane.to_string(), body));
        }
    }

    /// Drops a pane from the engine. Called when a frontend's connection closes for any reason.
    pub fn close(&self, key: &PaneKey) {
        let inner = self.inner.lock();
        if !inner.sinks.contains_key(key) {
            return;
        }
        if let Some(stdin) = &inner.stdin {
            let _ = stdin.send(engine_wire::close_line(&key.pane.to_string()));
        }
        drop(inner);
        self.inner.lock().sinks.remove(key);
    }

    /// Starts the engine and waits for it to declare that it can host panes.
    ///
    /// The handshake is the whole point. File presence is not evidence of behaviour: the modules a
    /// hosted engine needs shipped in a release *before* the host that uses them, so a daemon that
    /// checked for them started a perfectly healthy single-pane engine which opened its own default
    /// page, painted into the pipe, and left the requesting pane blank forever — with no failure
    /// anywhere to trigger a fallback. An engine that answers `READY` has run the code; an engine
    /// that does not is killed here.
    ///
    /// Only a wrong protocol version is [`StartFailure::Permanent`]: that engine app answers the
    /// same way every time. Silence and an early exit are not evidence of the build — a crash or
    /// a loaded machine produce both — so they are retryable within the crash budget.
    async fn spawn_engine(self: Arc<Self>) -> std::result::Result<(), StartFailure> {
        let mut child = start_process(&self.launcher)
            .map_err(|err| StartFailure::Retryable(err.to_string()))?;
        let pid = child.id().unwrap_or(0);
        let stdout = child.stdout.take();
        let stdin = child.stdin.take();

        let Some(stdout) = stdout else {
            let _ = child.kill().await;
            return Err(StartFailure::Retryable("engine has no stdout".to_string()));
        };
        let mut lines = BufReader::new(stdout).lines();
        let ready = tokio::time::timeout(READY_TIMEOUT, wait_for_ready(&mut lines)).await;
        match ready {
            Ok(Some(protocol)) if protocol == crate::protocol::PROTOCOL_VERSION => {}
            Ok(Some(protocol)) => {
                let _ = child.kill().await;
                return Err(StartFailure::Permanent(format!(
                    "engine speaks host protocol {protocol}, daemon speaks {}",
                    crate::protocol::PROTOCOL_VERSION
                )));
            }
            Ok(None) => {
                let _ = child.kill().await;
                return Err(StartFailure::Retryable(
                    "engine exited before declaring itself a pane host".to_string(),
                ));
            }
            Err(_) => {
                let _ = child.kill().await;
                return Err(StartFailure::Retryable(format!(
                    "engine did not declare itself a pane host within {}ms — a slow start, or a build without multipane hosting",
                    READY_TIMEOUT.as_millis()
                )));
            }
        }

        let (tx, rx) = tokio::sync::mpsc::unbounded_channel::<String>();
        let (stop_tx, stop_rx) = tokio::sync::oneshot::channel();
        {
            let mut inner = self.inner.lock();
            inner.state = EngineState::Running { pid };
            inner.stdin = Some(tx);
            inner.stop = Some(stop_tx);
        }
        if let Some(stdin) = stdin {
            tokio::spawn(pump_stdin(stdin, rx));
        }
        tokio::spawn(self.clone().pump_stdout(lines));
        tokio::spawn(self.watch_exit(child, stop_rx));
        Ok(())
    }

    async fn pump_stdout(self: Arc<Self>, mut lines: EngineLines) {
        while let Ok(Some(line)) = lines.next_line().await {
            let Some(event) = engine_wire::parse_event(&line) else {
                // Chromium's own diagnostics come out here. Logging at debug rather than warn
                // keeps a normal startup from looking like a fault.
                tracing::debug!(line = %line, "engine stdout line ignored");
                continue;
            };
            self.deliver(event);
        }
    }

    fn deliver(&self, event: EngineEvent) {
        let pane = match &event {
            EngineEvent::Ready { protocol } => {
                tracing::info!(protocol, "hosted engine ready");
                return;
            }
            EngineEvent::Frame { pane, .. }
            | EngineEvent::AgentSocket { pane, .. }
            | EngineEvent::Audio { pane, .. }
            | EngineEvent::KeyboardRestore { pane }
            | EngineEvent::Closed { pane, .. } => pane.clone(),
        };
        let inner = self.inner.lock();
        // The engine names a pane by its id alone, since a hosted engine only ever serves one tmux
        // server's worth of frontends per socket. Matching on the id is therefore exact here, and
        // the generation check that makes a late frame droppable happens on the frontend's own
        // connection, where the generation is known.
        let Some((_, sink)) = inner
            .sinks
            .iter()
            .find(|(key, _)| key.pane.to_string() == pane)
        else {
            return;
        };
        let _ = sink.send(event);
    }

    async fn watch_exit(
        self: Arc<Self>,
        mut child: Child,
        mut stop: tokio::sync::oneshot::Receiver<StopRequest>,
    ) {
        let mut done = None;
        let status = tokio::select! {
            status = child.wait() => status,
            // A dropped sender (the host itself dropped) is not a stop: keep waiting on the child.
            Ok(request) = &mut stop => {
                done = Some(request.done);
                stop_child(&mut child, request.grace).await
            }
        };
        let reason = match &status {
            Ok(status) => format!("engine exited: {status}"),
            Err(err) => format!("engine wait failed: {err}"),
        };
        tracing::warn!(%reason, "hosted engine is gone");
        let sinks: Vec<PaneSink> = {
            let mut inner = self.inner.lock();
            inner.stdin = None;
            inner.stop = None;
            inner.state = EngineState::Stopped;
            // Every hosted pane loses its page at once. Dropping the routing table here — rather
            // than waiting for each frontend to detach — is what makes a subsequent `host` from
            // any of them start a fresh engine instead of writing into a dead pipe.
            inner.sinks.drain().map(|(_, sink)| sink).collect()
        };
        for sink in sinks {
            let _ = sink.send(EngineEvent::Closed {
                pane: String::new(),
                reason: reason.clone(),
            });
        }
        if let Some(done) = done {
            let _ = done.send(());
        }
    }
}

/// SIGTERM, then SIGKILL once `grace` has passed; returns the reaped status.
///
/// Called only by the task that owns `child`, before it has been waited on, so `child.id()` is still
/// this process and not a reused pid.
async fn stop_child(
    child: &mut Child,
    grace: std::time::Duration,
) -> std::io::Result<std::process::ExitStatus> {
    if let Some(pid) = child.id().and_then(|pid| i32::try_from(pid).ok()) {
        // SAFETY: `pid` is our own unreaped child (see above); SIGTERM has no memory effects here.
        unsafe {
            libc::kill(pid, libc::SIGTERM);
        }
    }
    if let Ok(status) = tokio::time::timeout(grace, child.wait()).await {
        return status;
    }
    tracing::warn!(
        grace_ms = grace.as_millis() as u64,
        "hosted engine ignored SIGTERM; killing it"
    );
    // `kill` sends SIGKILL and reaps.
    child.kill().await?;
    child.wait().await
}

async fn pump_stdin(mut stdin: tokio::process::ChildStdin, mut rx: UnboundedReceiver<String>) {
    while let Some(line) = rx.recv().await {
        if stdin.write_all(line.as_bytes()).await.is_err() {
            break;
        }
        if stdin.flush().await.is_err() {
            break;
        }
    }
}

/// Which pid a hosted engine's orphan watchdog must watch, and under which name.
///
/// A pure statement of the contract `electron/orphan-watch.cjs` reads, so the rule is asserted in
/// this repo's tests rather than only in the shape of a `Command`. Exactly one variable is set:
/// two would leave the watchdog choosing, and neither leaves a hosted engine with no watchdog at
/// all — which is the four-hour stale-page case that module exists for, now with N panes behind it.
///
/// Returns `(name, pid)`.
pub fn orphan_watch_variable(supervisor_pid: u32) -> (&'static str, String) {
    ("TWEB_SUPERVISOR_PID", supervisor_pid.to_string())
}

/// The variable a hosted engine must *not* inherit.
///
/// It means "a per-pane frontend owns my pty". A supervisor owns no pty, and an engine that
/// believed otherwise sent it the SIGUSR1 that killed it.
pub const FRONTEND_PID_VARIABLE: &str = "TWEB_FRONTEND_PID";

/// Whether a hosted engine should still be running.
///
/// A parent that has gone means every pane this engine draws for is gone too. Mirrors
/// `isOrphaned` in `electron/orphan-watch.cjs`, including its refusal to act without a pid: an
/// engine started by hand or by a test has no parent to watch, and exiting on a guess would kill a
/// legitimately parentless run.
pub fn is_orphaned(watched_pid: Option<u32>, parent_pid: u32) -> bool {
    // Chromium reparents the engine during startup, so `ppid` is not a stable identity — but
    // landing on init specifically is unambiguous, because nothing else adopts a live child.
    matches!(watched_pid, Some(pid) if pid > 1) && parent_pid == 1
}

/// `spawn`, retried briefly when the executable is "busy".
///
/// Linux refuses to exec a file that some process holds open for writing (ETXTBSY). That happens
/// for a moment after the file is written whenever another thread forks: the forked child holds a
/// copy of the writer's descriptor until its own exec closes it. Measured in this crate's tests on
/// Linux arm64: a freshly written fake engine failed to start in 5 of 10 full test runs, never
/// alone. A real Electron binary is not written just before it runs, so this costs nothing there;
/// Go's os/exec and cargo retry the same error for the same reason.
fn spawn_retrying_busy(command: &mut Command) -> std::io::Result<Child> {
    let mut attempt = 0;
    loop {
        match command.spawn() {
            Err(err) if err.kind() == std::io::ErrorKind::ExecutableFileBusy && attempt < 5 => {
                attempt += 1;
                std::thread::sleep(std::time::Duration::from_millis(10 * attempt));
            }
            other => return other,
        }
    }
}

fn start_process(launcher: &Launcher) -> Result<Child> {
    let (watch_variable, watch_pid) = orphan_watch_variable(std::process::id());
    let mut command = Command::new(&launcher.executable);
    command
        .args(&launcher.switches)
        .arg(".")
        .current_dir(&launcher.app_dir)
        .stdin(Stdio::piped())
        // Unlike the per-pane path, the engine's stdout is a pipe rather than a tty: it hosts N
        // panes and has no single terminal to inherit. Frames come back here and go out over each
        // frontend's own connection.
        .stdout(Stdio::piped())
        .stderr(if launcher.log_stderr {
            engine_stderr()
        } else {
            Stdio::null()
        })
        // The engine must die when its supervisor does. An orphaned engine keeps painting into
        // panes that have moved on — `electron/orphan-watch.cjs` exists because one drew a stale
        // page over two other panes for four hours, and a hosted engine is that hazard with N
        // panes behind it.
        //
        // **Exactly one of the two pid variables is ever set, and which one says what kind of
        // parent this engine has.** `TWEB_FRONTEND_PID` means "a per-pane frontend owns my pty";
        // `TWEB_SUPERVISOR_PID` means "a twebd supervisor owns me and I own no pty". The daemon
        // therefore removes the frontend variable rather than impersonating a frontend with it,
        // which is what it used to do — and that lie had teeth: the engine SIGUSR1s whatever it
        // believes is its frontend to ask for a keyboard-mode re-declaration, the default action
        // for SIGUSR1 is terminate, and the daemon died of it with every hosted pane attached
        // (measured, rc=-30). A hosted engine now asks the pane's own frontend over the wire
        // (`KEYBOARD restore`), which is the process that actually holds the pty.
        //
        // `orphan-watch.cjs` watches whichever variable is present, so the "my parent became init"
        // rule applies unchanged — and the daemon genuinely *is* this process's parent, so it is
        // the right pid to watch.
        .env(watch_variable, watch_pid)
        .env_remove(FRONTEND_PID_VARIABLE)
        .env("TWEB_MULTIPANE", "1")
        // No pane's url, viewport or image id here: a hosted engine gets those per pane, over the
        // control channel, because one process cannot have N values of an environment variable.
        .env_remove("TWEB_URL")
        .env_remove("TWEB_VIEWPORT")
        .env_remove("TWEB_PANE_ORIGIN")
        .env_remove("TWEB_IMAGE_ID");
    // The pointer/trackpad helper beside this binary, so a hosted engine reads the same build's
    // helper a per-pane one does (electron/native-input.cjs falls back to a checkout or PATH).
    // The WebKit page host likewise: a hosted pane is an Electron pane, but any of its tabs can be
    // moved to WebKit (the engine badge, engine.webkit_sites), which starts the host on demand.
    for (variable, binary) in [
        ("TWEB_NATIVE_INPUT", "tweb-native-input"),
        ("TWEB_WEBKIT", "tweb-webkit"),
    ] {
        if std::env::var_os(variable).is_some() {
            continue;
        }
        if let Some(path) = std::env::current_exe()
            .ok()
            .and_then(|exe| exe.parent().map(|dir| dir.join(binary)))
            .filter(|path| path.exists())
        {
            command.env(variable, path);
        }
    }
    spawn_retrying_busy(&mut command)
        .with_context(|| format!("cannot start {}", launcher.executable.display()))
}

/// Where the hosted engine's stderr goes.
///
/// A file, for the same reason the per-pane path uses one: Chromium's diagnostics on a terminal
/// show through on top of the page. The daemon has no terminal at all, but its stderr is the
/// operator's log and interleaving Chromium's output into it would bury the supervisor's own.
/// Started over with each engine, in this daemon's own logs directory (`paths::logs_dir`): it was
/// `$HOME/.cache/tweb/logs` for every daemon, so a test daemon truncated the person's.
fn engine_stderr() -> Stdio {
    crate::paths::open_log("engine-hosted.log", true).map_or_else(Stdio::null, Stdio::from)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_first_start_is_always_allowed() {
        assert_eq!(restart_decision(&[], 1_000), RestartDecision::Restart);
    }

    #[test]
    fn a_crash_loop_stops_inside_the_window() {
        let starts = vec![1_000, 2_000, 3_000];
        assert_eq!(restart_decision(&starts, 4_000), RestartDecision::GiveUp);
        assert_eq!(
            restart_decision(&starts[..2], 4_000),
            RestartDecision::Restart
        );
    }

    // An engine that ran for a day and then crashed once is not in a crash loop. A plain counter
    // would refuse to restart it, which is the failure mode this window exists to avoid.
    #[test]
    fn starts_older_than_the_window_do_not_count() {
        let starts = vec![1_000, 2_000, 3_000];
        let now = 3_000 + CRASH_WINDOW_MS;
        assert_eq!(restart_decision(&starts, now), RestartDecision::Restart);
        assert_eq!(prune_starts(&starts, now), Vec::<u64>::new());
    }

    #[test]
    fn pruning_keeps_only_what_is_still_in_the_window() {
        let starts = vec![1_000, 50_000, 59_000];
        assert_eq!(prune_starts(&starts, 62_000), vec![50_000, 59_000]);
    }

    // A clock that went backwards must not be read as "these starts are far in the future and
    // therefore outside the window", which would silently reset the budget.
    #[test]
    fn a_backwards_clock_does_not_reset_the_budget() {
        let starts = vec![10_000, 11_000, 12_000];
        assert_eq!(restart_decision(&starts, 5_000), RestartDecision::GiveUp);
    }

    #[test]
    fn an_app_dir_that_is_not_an_engine_at_all_is_refused_without_starting_one() {
        let dir = tempdir();
        assert!(!app_dir_looks_like_an_engine(&dir));
        std::fs::write(dir.join("main.cjs"), "").expect("write");
        assert!(!app_dir_looks_like_an_engine(&dir));
        std::fs::write(dir.join("package.json"), "{}").expect("write");
        assert!(
            app_dir_looks_like_an_engine(&dir),
            "this only says 'an engine' — whether it HOSTS is the READY handshake's answer"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_ready_line_is_the_capability_answer_and_noise_before_it_is_skipped() {
        // Chromium writes diagnostics from the moment it starts; none of them answer this
        // question, and treating one as an answer either way is how a pane ends up blank.
        assert_eq!(
            engine_wire::parse_event("READY 1"),
            Some(EngineEvent::Ready { protocol: 1 })
        );
        assert_eq!(
            engine_wire::parse_event(
                "[1:0814/221500.1:ERROR:gpu_init.cc(521)] Passthrough is not supported"
            ),
            None
        );
    }

    #[tokio::test]
    async fn an_unavailable_host_refuses_with_its_reason() {
        let host = EngineHost::unavailable("no engine here");
        assert!(!host.can_host());
        assert_eq!(host.state().to_string(), "unavailable: no engine here");
        let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
        let host = Arc::new(host);
        let error = host
            .open(
                PaneKey {
                    pane: tweb_core::page::PaneId(3),
                    tmux_server: "srv".into(),
                },
                tx,
                &engine_wire::OpenRequest {
                    pane: "%3",
                    tmux_server: "srv",
                    generation: crate::protocol::Generation(1),
                    image_id: 1,
                    frame_rate: 30,
                    adaptive_frame_rate: true,
                    restore_session: false,
                    geometry: crate::protocol::PaneGeometry {
                        cols: 80,
                        rows: 24,
                        width: 800,
                        height: 480,
                        origin: None,
                    },
                    tty: None,
                    url: "https://example.com",
                    session_identity: None,
                    engine: None,
                },
                0,
            )
            .await
            .expect_err("cannot host");
        assert_eq!(error, "no engine here");
        assert_eq!(host.hosted_pane_count(), 0);
    }

    // THE CONTRACT `electron/orphan-watch.cjs` READS. The daemon used to set `TWEB_FRONTEND_PID`
    // to its own pid, impersonating a per-pane frontend. The engine then SIGUSR1'd it to ask for a
    // keyboard-mode re-declaration, and SIGUSR1's default action is terminate: the daemon died
    // with every hosted pane attached (measured, rc=-30).
    #[test]
    fn a_hosted_engine_is_handed_the_supervisor_pid_and_never_a_frontend_pid() {
        let (name, pid) = orphan_watch_variable(4711);
        assert_eq!(name, "TWEB_SUPERVISOR_PID");
        assert_eq!(pid, "4711");
        assert_ne!(
            name, FRONTEND_PID_VARIABLE,
            "a supervisor owns no pty and must not claim to"
        );
    }

    // Exactly one of the two is set. Both would leave the watchdog choosing; neither would leave a
    // hosted engine with no watchdog at all — it would keep painting after its supervisor died,
    // which is precisely the four-hour stale-page case, now with N panes behind it.
    #[test]
    fn a_hosted_engine_always_has_exactly_one_watchable_pid() {
        let (name, pid) = orphan_watch_variable(std::process::id());
        assert!(!pid.is_empty());
        // What the engine resolves: the frontend variable is absent, so it falls to the supervisor
        // one, and the result is a pid it can actually watch.
        let watched: Option<u32> = None
            .or_else(|| Some(pid.parse::<u32>().expect("a pid")))
            .filter(|value| *value > 1);
        assert!(watched.is_some(), "{name} must yield a watchable pid");
        assert!(is_orphaned(watched, 1), "a reparented engine is orphaned");
        assert!(!is_orphaned(watched, 999), "a live parent is not init");
    }

    // An engine started by hand or by a test has no parent to watch, and exiting on a guess would
    // kill a legitimately parentless run.
    #[test]
    fn an_engine_with_no_watchable_pid_is_never_reaped() {
        assert!(!is_orphaned(None, 1));
        assert!(!is_orphaned(Some(1), 1));
    }

    #[test]
    fn engine_state_reads_as_one_diagnostic_line() {
        assert_eq!(EngineState::Idle.to_string(), "idle");
        assert_eq!(
            EngineState::Running { pid: 42 }.to_string(),
            "running (pid 42)"
        );
        assert_eq!(EngineState::Stopped.to_string(), "stopped");
    }

    fn tempdir() -> PathBuf {
        // A counter, not the thread id: a harness reuses thread ids as tests finish, so two tests
        // on the same worker would share a directory — and these write shell scripts into it.
        use std::sync::atomic::{AtomicU64, Ordering};
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let dir = std::env::temp_dir().join(format!(
            "twebd-engine-host-test-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    /// A stand-in engine: a shell script that behaves the way a real one would.
    ///
    /// A script rather than a mock, because the thing under test is what happens to a *process* —
    /// its stdout, its handshake and its death. A mock of the handshake would have passed against
    /// the very build that left a pane blank.
    fn fake_engine(name: &str, script: &str) -> Launcher {
        let dir = tempdir().join(name);
        std::fs::create_dir_all(&dir).expect("create app dir");
        std::fs::write(dir.join("main.cjs"), "").expect("write");
        std::fs::write(dir.join("package.json"), "{}").expect("write");
        let executable = dir.join("engine.sh");
        std::fs::write(&executable, script).expect("write");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o755))
                .expect("chmod");
        }
        Launcher {
            executable,
            app_dir: dir,
            switches: Vec::new(),
            log_stderr: false,
        }
    }

    fn open_request<'a>() -> engine_wire::OpenRequest<'a> {
        engine_wire::OpenRequest {
            pane: "%3",
            tmux_server: "srv",
            generation: crate::protocol::Generation(1),
            image_id: 4242,
            frame_rate: 30,
            adaptive_frame_rate: true,
            restore_session: false,
            geometry: crate::protocol::PaneGeometry {
                cols: 80,
                rows: 24,
                width: 800,
                height: 480,
                origin: Some((20, 0)),
            },
            tty: Some("/dev/ttys004"),
            url: "https://example.com",
            session_identity: None,
            engine: None,
        }
    }

    fn key() -> PaneKey {
        PaneKey {
            pane: tweb_core::page::PaneId(3),
            tmux_server: "srv".into(),
        }
    }

    // THE REGRESSION. A perfectly healthy engine that does not implement hosting used to be
    // accepted, because the check was "are the host's source files on disk" and those shipped
    // one release ahead of the host itself. The daemon then started it, it painted its own default
    // page into the pipe, and the requesting pane sat blank forever with nothing failing anywhere
    // to trigger a fallback. Nothing short of starting the process and demanding an answer catches
    // this.
    #[tokio::test]
    async fn an_engine_that_never_says_ready_is_refused_rather_than_left_running() {
        let launcher = fake_engine(
            "silent",
            "#!/bin/sh\necho '[0814/1:ERROR:gpu_init.cc(1)] noise'\nsleep 30\n",
        );
        let host = Arc::new(EngineHost::new(launcher));
        let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
        // The real timeout is 10s of Electron cold start; the test drives virtual time so it
        // costs nothing to wait for it.
        tokio::time::pause();
        let error = host
            .open(key(), tx, &open_request(), 0)
            .await
            .expect_err("a silent engine cannot host");
        assert!(
            error.contains("did not declare itself a pane host"),
            "the refusal has to name the cause: {error}"
        );
        assert_eq!(host.hosted_pane_count(), 0);
        // Refused for this request only: silence is what a slow start looks like too, and the
        // frontend waits for this daemon rather than starting its own engine.
        assert!(matches!(host.state(), EngineState::Failed { .. }));
        assert!(host.can_host());
    }

    /// A stand-in engine that exits before `READY` on its first start and hosts on every start
    /// after, counting starts in `starts`.
    fn engine_that_fails_once(name: &str) -> (Launcher, PathBuf) {
        let starts = tempdir().join(format!("{name}-starts"));
        let _ = std::fs::remove_file(&starts);
        let launcher = fake_engine(
            name,
            &format!(
                "#!/bin/sh\nif [ ! -e '{starts}' ]; then echo start >> '{starts}'; exit 3; fi\n\
                 echo start >> '{starts}'\necho 'READY {}'\nwhile IFS= read -r line; do :; done\n",
                crate::protocol::PROTOCOL_VERSION,
                starts = starts.display(),
            ),
        );
        (launcher, starts)
    }

    // 2026-12-03. The hosted engine crashed; the next start missed READY_TIMEOUT on a loaded
    // machine, and the host was marked unavailable for the daemon's whole life. Frontends do not
    // fall back (a second engine would share the profile), so every pane — the visual brief among
    // them — printed "Trying again in 2s" forever while the daemon refused without trying. A
    // manual `tweb daemon restart` started an engine that answered in 0.5s.
    #[tokio::test]
    async fn a_start_that_failed_is_tried_again_by_the_next_request() {
        let (launcher, starts) = engine_that_fails_once("retry-after-failure");
        let host = Arc::new(EngineHost::new(launcher));
        let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
        host.open(key(), tx, &open_request(), 0)
            .await
            .expect_err("the first start exits before READY");
        assert!(matches!(host.state(), EngineState::Failed { .. }));

        let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
        host.open(key(), tx, &open_request(), 2_000)
            .await
            .expect("the next request starts the engine again and is hosted");
        assert!(matches!(host.state(), EngineState::Running { .. }));
        assert_eq!(host.hosted_pane_count(), 1);
        let started = std::fs::read_to_string(&starts).expect("the engine ran");
        assert_eq!(started.lines().count(), 2);
    }

    // The budget still bounds a broken engine: three starts inside the window, then refusals that
    // start nothing — until the window slides past them, because a refusal for the daemon's life
    // is the hang above with a longer fuse.
    #[tokio::test]
    async fn failed_starts_past_the_budget_wait_for_the_window_instead_of_ending_hosting() {
        let starts = tempdir().join("budget-starts");
        let _ = std::fs::remove_file(&starts);
        let host = Arc::new(EngineHost::new(fake_engine(
            "budget",
            &format!("#!/bin/sh\necho start >> '{}'\nexit 3\n", starts.display()),
        )));
        let count = || {
            std::fs::read_to_string(&starts)
                .map(|text| text.lines().count())
                .unwrap_or(0)
        };
        for at in [0, 1_000, 2_000] {
            host.prewarm(at).await.expect_err("this engine never hosts");
        }
        assert_eq!(count(), CRASH_BUDGET);

        let error = host.prewarm(3_000).await.expect_err("over budget");
        assert!(error.contains("failed 3 times"), "{error}");
        assert_eq!(count(), CRASH_BUDGET, "over budget, nothing is started");
        assert!(host.can_host(), "over budget is a pause, not the end");

        host.prewarm(CRASH_WINDOW_MS + 1_000)
            .await
            .expect_err("still broken");
        assert_eq!(
            count(),
            CRASH_BUDGET + 1,
            "after the window it is started again"
        );
    }

    // The one failure that is about the build rather than the moment: the same engine app gives
    // the same wrong version every time, so it is not started again.
    #[tokio::test]
    async fn an_engine_on_another_host_protocol_is_not_started_again() {
        let starts = tempdir().join("protocol-starts");
        let _ = std::fs::remove_file(&starts);
        let host = Arc::new(EngineHost::new(fake_engine(
            "protocol",
            &format!(
                "#!/bin/sh\necho start >> '{}'\necho 'READY {}'\nwhile IFS= read -r line; do :; done\n",
                starts.display(),
                crate::protocol::PROTOCOL_VERSION + 1,
            ),
        )));
        let error = host.prewarm(0).await.expect_err("wrong protocol");
        assert!(error.contains("host protocol"), "{error}");
        assert!(!host.can_host());
        host.prewarm(1_000).await.expect_err("still refused");
        let started = std::fs::read_to_string(&starts).expect("the engine ran");
        assert_eq!(started.lines().count(), 1, "refused without a second start");
    }

    // The first pane after a restart used to pay for the engine start. Prewarmed, the engine is
    // running before any pane, and the pane that comes next attaches to it instead of starting one.
    #[tokio::test]
    async fn a_prewarmed_engine_is_the_one_the_first_pane_attaches_to() {
        let starts = tempdir().join("starts");
        let launcher = fake_engine(
            "prewarm",
            &format!(
                "#!/bin/sh\necho start >> '{}'\necho 'READY {}'\nwhile IFS= read -r line; do :; done\n",
                starts.display(),
                crate::protocol::PROTOCOL_VERSION,
            ),
        );
        let host = Arc::new(EngineHost::new(launcher));
        host.prewarm(0).await.expect("a ready engine prewarms");
        assert!(host.can_host());
        assert_eq!(host.hosted_pane_count(), 0, "prewarming hosts no pane");
        let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
        host.open(key(), tx, &open_request(), 0)
            .await
            .expect("the pane attaches");
        assert_eq!(host.hosted_pane_count(), 1);
        let started = std::fs::read_to_string(&starts).expect("the engine ran");
        assert_eq!(
            started.lines().count(),
            1,
            "one engine, started by the prewarm"
        );
    }

    #[tokio::test]
    async fn a_prewarm_that_cannot_start_reports_the_reason_and_leaves_the_host_retryable() {
        let host = Arc::new(EngineHost::new(fake_engine(
            "prewarm-silent",
            "#!/bin/sh\nexit 3\n",
        )));
        let error = host
            .prewarm(0)
            .await
            .expect_err("an engine that exits cannot host");
        assert!(error.contains("exited before declaring"), "{error}");
        assert!(
            host.state().to_string().contains("exited before declaring"),
            "status carries the reason: {}",
            host.state()
        );
        assert!(host.can_host());
    }

    // 2026-11-23: every `cargo test` truncated the person's engine-hosted.log, because the stand-in
    // engines below were started through the same stderr file as the daemon's real one. A test
    // engine's stderr goes nowhere; this one writes a marker there and the log must not have it.
    #[tokio::test]
    async fn a_test_engine_never_writes_the_daemons_engine_log() {
        let marker = format!("stand-in-engine-stderr-{}", std::process::id());
        let launcher = fake_engine(
            "stderr-marker",
            &format!(
                "#!/bin/sh\necho '{marker}' >&2\necho 'READY {}'\nwhile IFS= read -r line; do :; done\n",
                crate::protocol::PROTOCOL_VERSION,
            ),
        );
        assert!(!launcher.log_stderr);
        let host = Arc::new(EngineHost::new(launcher));
        let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
        host.open(key(), tx, &open_request(), 0)
            .await
            .expect("a ready engine hosts");
        // Read, never written: the file is the person's if it exists.
        let log = crate::paths::logs_dir().map(|dir| dir.join("engine-hosted.log"));
        let text = log
            .and_then(|path| std::fs::read_to_string(path).ok())
            .unwrap_or_default();
        assert!(!text.contains(&marker));
    }

    // Two panes with one tmux pane id cannot both be hosted here, because the engine addresses
    // control lines `@%N` and carries no server identity: every `VIS`, `RESIZE` and `INPUT` for that
    // id would be ambiguous, and the engine answers ambiguity with silence rather than a guess.
    //
    // This is the daemon's half of the refusal, and it is the half that matters. An engine-only
    // refusal leaves the daemon answering `Hosted`, which is the frontend's signal to stop falling
    // back — so the pane would sit blank with nothing reporting a fault.
    #[tokio::test]
    async fn a_pane_id_hosted_for_another_tmux_server_is_reported_as_a_conflict() {
        let launcher = fake_engine(
            "pane-id-conflict",
            &format!(
                "#!/bin/sh\necho 'READY {}'\nwhile IFS= read -r line; do :; done\n",
                crate::protocol::PROTOCOL_VERSION,
            ),
        );
        let host = Arc::new(EngineHost::new(launcher));
        let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
        host.open(key(), tx, &open_request(), 0)
            .await
            .expect("a ready engine hosts");

        // Same pane id, different tmux server: a conflict the caller must refuse.
        let twin = PaneKey {
            pane: tweb_core::page::PaneId(3),
            tmux_server: "another-server".into(),
        };
        let conflict = host
            .conflicting_pane_id(&twin)
            .expect("the conflict is reported");
        assert_eq!(conflict.tmux_server, "srv");
        assert_eq!(conflict.pane, tweb_core::page::PaneId(3));

        // The same pane on the SAME server is the reattach case, not a conflict — supersession
        // handles that, and treating it as a conflict would refuse every pane whose frontend was
        // restarted.
        assert!(host.conflicting_pane_id(&key()).is_none());

        // A different id on another server is not a conflict either.
        let other = PaneKey {
            pane: tweb_core::page::PaneId(9),
            tmux_server: "another-server".into(),
        };
        assert!(host.conflicting_pane_id(&other).is_none());
    }

    #[tokio::test]
    async fn an_engine_that_says_ready_is_hosted_and_gets_the_open_line() {
        // Echoes its stdin to a file so the test can assert the pane was actually opened on it.
        let record = tempdir().join("opened.txt");
        // Appends each control line as it arrives rather than on EOF: the daemon holds the engine's
        // stdin open for the process lifetime, so a script waiting for EOF would never write.
        let launcher = fake_engine(
            "ready",
            &format!(
                "#!/bin/sh\necho 'READY {}'\nwhile IFS= read -r line; do echo \"$line\" >> {}; done\n",
                crate::protocol::PROTOCOL_VERSION,
                record.display()
            ),
        );
        let host = Arc::new(EngineHost::new(launcher));
        let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
        host.open(key(), tx, &open_request(), 0)
            .await
            .expect("a ready engine hosts");
        assert!(matches!(host.state(), EngineState::Running { .. }));
        assert_eq!(host.hosted_pane_count(), 1);

        // The engine appends each line as it arrives, so the assertion waits for the close rather
        // than for the process to exit.
        host.close(&key());
        for _ in 0..100 {
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            if let Ok(written) = std::fs::read_to_string(&record) {
                if written.contains("DETACH") {
                    assert!(
                        written.contains(
                            "@%3 ATTACH srv 1 4242 30 1 0 80 24 800 480 20 0 /dev/ttys004 https://example.com"
                        ),
                        "the open line has to reach the engine: {written:?}"
                    );
                    return;
                }
            }
        }
        panic!("the engine never received the pane's control lines");
    }

    // An engine from a different build answers, but with a version this daemon cannot talk to.
    // Refusing is what turns that into a pane running its own engine rather than a pane waiting
    // for frames in a shape nobody is sending.
    #[tokio::test]
    async fn an_engine_speaking_another_host_protocol_is_refused() {
        let launcher = fake_engine("wrong-version", "#!/bin/sh\necho 'READY 99'\nsleep 30\n");
        let host = Arc::new(EngineHost::new(launcher));
        let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
        let error = host
            .open(key(), tx, &open_request(), 0)
            .await
            .expect_err("a mismatched engine cannot host");
        assert!(error.contains("99"), "say which version: {error}");
        assert!(!host.can_host());
    }

    // The engine dying with panes attached must reach every one of them, or they wait forever for
    // frames from a process that no longer exists.
    #[tokio::test]
    async fn an_engine_that_dies_tells_every_hosted_pane() {
        let launcher = fake_engine(
            "dies",
            &format!(
                // Dies once the pane's attach has reached it, not as soon as it is ready: an engine
                // that exits straight after `READY` can be gone before `open` registers the pane,
                // which is a refused open (covered below), not the death this test is about.
                "#!/bin/sh\necho 'READY {}'\nread -r line\nexit 0\n",
                crate::protocol::PROTOCOL_VERSION
            ),
        );
        let host = Arc::new(EngineHost::new(launcher));
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        host.open(key(), tx, &open_request(), 0)
            .await
            .expect("a ready engine hosts");
        let event = tokio::time::timeout(std::time::Duration::from_secs(5), rx.recv())
            .await
            .expect("the pane is told within a reasonable time")
            .expect("the sink is still open");
        // An unnamed close is the host's own death, which the daemon turns into `engine_lost`.
        assert!(matches!(
            event,
            EngineEvent::Closed { ref pane, .. } if pane.is_empty()
        ));
        assert_eq!(host.hosted_pane_count(), 0, "the routing table is dropped");
    }

    // An engine gone before the pane is registered refuses it, and the pane is not left in the
    // routing table: the race between `spawn_engine` and `watch_exit`, made deterministic by
    // registering against a host whose engine is already gone.
    #[test]
    fn a_pane_is_not_routed_to_an_engine_that_is_gone() {
        let host = EngineHost::new(fake_engine("never-started", "#!/bin/sh\n"));
        let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
        assert!(host.register(&key(), tx).is_none(), "no engine, no stdin");
        assert_eq!(host.hosted_pane_count(), 0, "and no pane left routed");
    }

    fn pid_alive(pid: u32) -> bool {
        // SAFETY: signal 0 only checks that the pid exists; nothing is delivered.
        unsafe { libc::kill(pid as i32, 0) == 0 }
    }

    async fn running_pid(host: &Arc<EngineHost>) -> u32 {
        let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
        host.open(key(), tx, &open_request(), 0)
            .await
            .expect("a ready engine hosts");
        match host.state() {
            EngineState::Running { pid } => pid,
            other => panic!("expected a running engine, got {other}"),
        }
    }

    // 2026-12-28. A hosted engine stuck in a busy loop ignored SIGTERM (Electron turns it into a
    // task for the main thread, which never got a turn) and outlived the daemon that started it:
    // it was found at ppid 1, thirteen days later, and only SIGKILL ended it. A daemon that stops
    // must not leave its engine behind, however busy the engine is. The stand-in ignores SIGTERM,
    // spins, and never reads its stdin — the worst engine a stop can meet.
    #[tokio::test]
    async fn a_stopping_daemon_ends_an_engine_that_ignores_sigterm_within_the_grace() {
        let launcher = fake_engine(
            "deaf",
            &format!(
                "#!/bin/sh\ntrap '' TERM\necho 'READY {}'\nwhile :; do :; done\n",
                crate::protocol::PROTOCOL_VERSION
            ),
        );
        let host = Arc::new(EngineHost::new(launcher));
        let pid = running_pid(&host).await;
        assert!(pid_alive(pid));

        let started = std::time::Instant::now();
        tokio::time::timeout(
            std::time::Duration::from_secs(5),
            host.shutdown(std::time::Duration::from_millis(300)),
        )
        .await
        .expect("the stop is bounded");
        assert!(
            started.elapsed() < std::time::Duration::from_secs(3),
            "the stop took {:?}",
            started.elapsed()
        );
        assert!(!pid_alive(pid), "engine pid {pid} outlived the stop");
        assert!(matches!(host.state(), EngineState::Stopped));
    }

    // The kill is the backstop, not the request: an engine that can still quit gets SIGTERM and
    // quits through its own teardown, which is what takes its images off the terminals.
    #[tokio::test]
    async fn a_stop_asks_with_sigterm_first() {
        let marker = tempdir().join("term-seen");
        let launcher = fake_engine(
            "polite",
            &format!(
                "#!/bin/sh\ntrap 'echo term > {}; exit 0' TERM\necho 'READY {}'\nwhile :; do sleep 0.05; done\n",
                marker.display(),
                crate::protocol::PROTOCOL_VERSION
            ),
        );
        let host = Arc::new(EngineHost::new(launcher));
        let pid = running_pid(&host).await;
        tokio::time::timeout(
            std::time::Duration::from_secs(5),
            host.shutdown(std::time::Duration::from_secs(3)),
        )
        .await
        .expect("the stop is bounded");
        assert!(!pid_alive(pid));
        assert!(marker.exists(), "the engine was never asked with SIGTERM");
    }

    // A pane that asks after the stop (its connection outlived the accept loop) must not start an
    // engine the exiting daemon would then leave behind.
    #[tokio::test]
    async fn a_host_that_was_shut_down_starts_no_engine() {
        let launcher = fake_engine(
            "after-stop",
            &format!(
                "#!/bin/sh\necho 'READY {}'\nwhile IFS= read -r line; do :; done\n",
                crate::protocol::PROTOCOL_VERSION
            ),
        );
        let host = Arc::new(EngineHost::new(launcher));
        host.shutdown(std::time::Duration::from_secs(1)).await;
        let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
        let error = host
            .open(key(), tx, &open_request(), 0)
            .await
            .expect_err("a stopped host starts nothing");
        assert!(error.contains("stopping"), "{error}");
        assert!(!matches!(host.state(), EngineState::Running { .. }));
    }

    #[tokio::test]
    async fn stopping_a_host_with_no_engine_returns_at_once() {
        let host = EngineHost::new(fake_engine("never", "#!/bin/sh\n"));
        tokio::time::timeout(
            std::time::Duration::from_millis(500),
            host.shutdown(std::time::Duration::from_secs(5)),
        )
        .await
        .expect("nothing to wait for");
    }
}
