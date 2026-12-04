//! `tweb daemon status|stop|restart` — thin wrappers over `twebd`.
//!
//! The supervisor (`twebd`) already has `status`, `list` and `stop` subcommands, but they live
//! on the `twebd` binary — which a person running `tweb` does not type. `tweb status` is the
//! *page* state, and `tweb diag` is geometry, so neither answers "is the engine up, what is it
//! doing, and how do I make it reload the preload I just changed?" This surfaces that without
//! asking the user to know about a second binary.
//!
//! Each subcommand shells out to `twebd` rather than speaking the socket protocol from here.
//! The protocol is `twebd`'s own, and the daemon binary is the one thing guaranteed to speak
//! the current version of it — a `tweb` built against a different `twebd` would produce a
//! protocol-mismatch error that `twebd status` already reports in plain language.

use std::path::Path;
use std::process::Command;
use std::time::{Duration, Instant};

use anyhow::{bail, Context, Result};
use twebd::protocol::{Request, Response};

/// Finds the supervisor binary beside this `tweb`, then on `PATH`. Reuses the pane's resolver
/// because it is the same question and the same precedence — `make install` puts both beside
/// each other, and a workspace `cargo build` does too.
fn twebd_binary() -> Result<std::path::PathBuf> {
    tweb_pane::daemon_autostart::find_twebd().context("twebd not found beside tweb or on PATH")
}

/// Runs `twebd <sub>` and lets its stdout/stderr through unchanged.
fn twebd(sub: &str) -> Result<()> {
    let path = twebd_binary()?;
    let status = Command::new(&path)
        .arg(sub)
        .status()
        .with_context(|| format!("cannot run {} {}", path.display(), sub))?;
    if !status.success() {
        bail!("twebd {sub} exited with {status}");
    }
    Ok(())
}

/// `tweb daemon status` — supervisor diagnostics: pid, socket, uptime, pane count, engine state,
/// then one line saying whether the engine runs this build's app.
///
/// `make install` replaces the binaries but not the running daemon, which keeps the engine app its
/// first pane named until it is restarted. Nothing said so: an install looked loaded while every
/// hosted pane ran the previous build's preload. `--stale-only` is the form `make install` runs.
pub fn status(stale_only: bool) -> Result<()> {
    if !stale_only {
        twebd("status")?;
    }
    let socket = twebd::paths::socket_path_in(&twebd::paths::runtime_dir());
    let Some(Response::Status {
        engine, engine_app, ..
    }) = daemon_status(&socket)
    else {
        // No daemon: the next pane starts one with this build. `twebd status` above said so.
        return Ok(());
    };
    let this_build = tweb_pane::engine_app_dir_for_this_build();
    let verdict = engine_app_verdict(&engine, engine_app.as_deref(), &this_build);
    if stale_only && !verdict.needs_restart() {
        return Ok(());
    }
    println!("{}", verdict.describe(&this_build));
    Ok(())
}

/// Whether the daemon's engine runs the app this `tweb` would start.
#[derive(Debug, PartialEq, Eq)]
enum EngineApp {
    /// No pane has named an engine and none is pinned; the next pane names this build's.
    NotChosen,
    Current,
    Stale {
        running: String,
    },
    /// An engine is up under a daemon older than the `engine_app` field, so older than this build.
    Unreported,
}

impl EngineApp {
    fn needs_restart(&self) -> bool {
        matches!(self, Self::Stale { .. } | Self::Unreported)
    }

    fn describe(&self, this_build: &Path) -> String {
        let this_build = this_build.display();
        match self {
            Self::NotChosen => format!("engine app: none yet; the next pane starts {this_build}"),
            Self::Current => "engine app: this build's".to_string(),
            Self::Stale { running } => format!(
                "stale engine: it runs {running}, this tweb carries {this_build}; \
                 `tweb daemon restart` loads this build"
            ),
            Self::Unreported => "stale daemon: this twebd predates this tweb and does not report \
                                 its engine app; `tweb daemon restart` loads this build"
                .to_string(),
        }
    }
}

/// Pure, so each verdict is testable without a daemon.
fn engine_app_verdict(engine: &str, reported: Option<&str>, this_build: &Path) -> EngineApp {
    match reported {
        Some(running) if same_directory(Path::new(running), this_build) => EngineApp::Current,
        Some(running) => EngineApp::Stale {
            running: running.to_string(),
        },
        // `idle` is the state before any engine host exists, in this daemon and older ones alike.
        None if engine == "idle" => EngineApp::NotChosen,
        None => EngineApp::Unreported,
    }
}

/// Equal paths, or two spellings of one directory (a symlinked cache, a trailing component).
fn same_directory(a: &Path, b: &Path) -> bool {
    a == b
        || matches!(
            (a.canonicalize(), b.canonicalize()),
            (Ok(a), Ok(b)) if a == b
        )
}

/// `tweb daemon stop` — shut the supervisor down. Every pane it hosted goes with it; the next
/// `tweb open` or `tweb split` starts a fresh one.
pub fn stop() -> Result<()> {
    twebd("stop")
}

/// `tweb daemon restart` — stop, then start a new supervisor in the background.
///
/// `serve` detaches so this command returns once the new daemon has bound its socket, not when
/// it exits — `serve` keeps running. The pane frontend (`tweb open`) reattaches on its next
/// navigation, so no pane needs to be reopened by hand.
pub fn restart() -> Result<()> {
    let socket = twebd::paths::socket_path_in(&twebd::paths::runtime_dir());
    let old = daemon_pid(&socket);
    twebd("stop").ok();
    let path = twebd_binary()?;
    // The same command a pane starts the daemon with: its own session (`setsid`), no terminal, the
    // daemon log for stderr. Built here before, without `setsid`, the daemon stayed in the caller's
    // process group, and an agent shell tool signalling that group when the command was done took
    // the daemon, its engine and every pane it hosted down with it. See `serve_command`.
    let mut serve = tweb_pane::daemon_autostart::serve_command(&path);
    // A restart is usually how newly installed code is loaded, but the engine app is named by
    // whichever pane reattaches first — an old frontend, naming the app it extracted when it
    // started. This `tweb` is the installed one, so its engine is pinned for the new daemon.
    if let Ok((executable, app_dir)) = tweb_pane::find_electron() {
        serve
            .env(twebd::server::PINNED_ENGINE_EXECUTABLE, executable)
            .env(twebd::server::PINNED_ENGINE_APP_DIR, app_dir);
    }
    let mut child = serve
        .spawn()
        .with_context(|| format!("cannot start {} serve", path.display()))?;
    // Printed "restarted" unconditionally before, with the new daemon's stderr discarded, so a
    // `serve` that lost the lock to a daemon a reattaching pane started looked like a success.
    match wait_for_serve(&mut child, old, &socket, SERVE_BUDGET) {
        ServeStart::Ours => println!("twebd restarted"),
        // Panes reattach every 750ms, so one can still win the gap. Its daemon works, but runs
        // whichever engine app that pane names — say so rather than claim new code is loaded.
        ServeStart::Other(pid) => bail!(
            "another twebd (pid {pid}) started first, likely by a reattaching pane, so the \
             installed engine is not pinned; run `tweb daemon restart` again"
        ),
        ServeStart::Exited(status) => bail!("twebd serve exited with {status} before listening"),
        ServeStart::Timeout => bail!("twebd serve did not listen on {}", socket.display()),
    }
    Ok(())
}

const SERVE_BUDGET: Duration = Duration::from_secs(10);
const POLL: Duration = Duration::from_millis(20);

enum ServeStart {
    Ours,
    Other(u32),
    Exited(std::process::ExitStatus),
    Timeout,
}

/// Which daemon ended up listening: the `serve` this command started, or another one.
///
/// `old` is the daemon `stop` was sent to, which can still answer for a moment after its `ok`.
fn wait_for_serve(
    child: &mut std::process::Child,
    old: Option<u32>,
    socket: &Path,
    budget: Duration,
) -> ServeStart {
    let deadline = Instant::now() + budget;
    while Instant::now() < deadline {
        // A live socket is not enough: a daemon a pane started answers on the same name.
        match daemon_pid(socket) {
            Some(pid) if pid == child.id() => return ServeStart::Ours,
            Some(pid) if Some(pid) != old => return ServeStart::Other(pid),
            _ => {}
        }
        // Checked after the socket: a `serve` that lost the lock exits 0, and the winner is then
        // the daemon to report.
        if let Ok(Some(status)) = child.try_wait() {
            if !status.success() {
                return ServeStart::Exited(status);
            }
        }
        std::thread::sleep(POLL);
    }
    ServeStart::Timeout
}

/// The pid of the daemon listening on `socket`, if one answers.
fn daemon_pid(socket: &Path) -> Option<u32> {
    match daemon_status(socket)? {
        Response::Status { pid, .. } => Some(pid),
        _ => None,
    }
}

/// The status of the daemon listening on `socket`, if one answers.
fn daemon_status(socket: &Path) -> Option<Response> {
    let mut client = twebd::client::Client::connect(socket).ok()?;
    match client.call(&Request::Status).ok()? {
        status @ Response::Status { .. } => Some(status),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const THIS: &str = "/cache/tweb/app-new";

    #[test]
    fn an_engine_on_this_builds_app_is_current() {
        let verdict = engine_app_verdict("running", Some(THIS), Path::new(THIS));
        assert_eq!(verdict, EngineApp::Current);
        assert!(!verdict.needs_restart());
    }

    #[test]
    fn an_engine_on_an_earlier_installs_app_is_stale_and_names_both() {
        let verdict = engine_app_verdict("running", Some("/cache/tweb/app-old"), Path::new(THIS));
        assert!(verdict.needs_restart());
        let line = verdict.describe(Path::new(THIS));
        assert!(line.starts_with("stale engine"), "{line}");
        assert!(
            line.contains("app-old") && line.contains("app-new"),
            "{line}"
        );
        assert!(line.contains("tweb daemon restart"), "{line}");
    }

    #[test]
    fn a_pin_waiting_for_its_first_pane_is_judged_like_a_running_engine() {
        // The daemon reports the pinned app while idle; a pin from an older restart is stale too.
        let verdict = engine_app_verdict("idle", Some("/cache/tweb/app-old"), Path::new(THIS));
        assert!(verdict.needs_restart());
    }

    #[test]
    fn an_idle_daemon_with_nothing_chosen_needs_no_restart() {
        let verdict = engine_app_verdict("idle", None, Path::new(THIS));
        assert_eq!(verdict, EngineApp::NotChosen);
        assert!(!verdict.needs_restart());
    }

    #[test]
    fn a_running_engine_without_a_report_is_from_an_older_daemon() {
        let verdict = engine_app_verdict("running", None, Path::new(THIS));
        assert_eq!(verdict, EngineApp::Unreported);
        assert!(verdict.needs_restart());
    }

    #[test]
    fn two_spellings_of_one_directory_are_the_same_app() {
        let dir = std::env::temp_dir().join(format!("tweb-same-dir-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("app")).unwrap();
        let dotted = dir.join("app").join(".");
        assert!(same_directory(&dotted, &dir.join("app")));
        assert!(!same_directory(&dir.join("app"), &dir.join("other")));
        std::fs::remove_dir_all(&dir).ok(); // ok: test temp cleanup
    }
}
