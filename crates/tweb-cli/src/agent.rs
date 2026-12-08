//! Agent automation client.
//!
//! Talks line-delimited JSON-RPC to the unix socket a running browser pane
//! exposes (see `electron/agent-server.cjs`). Refs are the same labels the `f`
//! hint overlay paints, so an agent and the human at the terminal address the
//! page identically.

use anyhow::{bail, Context, Result};
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Write};
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::time::Duration;

/// Runtime directory holding one socket per live browser pane.
pub fn runtime_dir() -> PathBuf {
    if let Ok(dir) = std::env::var("TWEB_RUNTIME_DIR") {
        return PathBuf::from(dir);
    }
    if !cfg!(target_os = "macos") {
        if let Ok(dir) = std::env::var("XDG_RUNTIME_DIR") {
            return PathBuf::from(dir).join("tweb");
        }
    }
    // getuid(2) cannot fail, so it needs no error path and no libc dependency.
    extern "C" {
        fn getuid() -> u32;
    }
    std::env::temp_dir().join(format!("tweb-{}", unsafe { getuid() }))
}

/// Pane ids sharing a tmux window with us, nearest first (ours, then the rest in
/// layout order).
///
/// Without this, a second browser pane anywhere — another window, another session
/// — made `--pane` mandatory, so every call had to be preceded by a `panes`
/// lookup. `list-panes -a` is used rather than `display-message` because the
/// latter needs an attached client and fails outright without one.
pub fn panes_in_our_window() -> Vec<String> {
    let Ok(ours) = std::env::var("TMUX_PANE") else {
        return Vec::new();
    };
    let Ok(output) = std::process::Command::new("tmux")
        .args(["list-panes", "-a", "-F", "#{pane_id} #{window_id}"])
        .output()
    else {
        return Vec::new();
    };
    if !output.status.success() {
        return Vec::new();
    }
    let listing = String::from_utf8_lossy(&output.stdout);
    let rows: Vec<(&str, &str)> = listing
        .lines()
        .filter_map(|line| line.split_once(' '))
        .map(|(pane, window)| (pane.trim(), window.trim()))
        .collect();
    let Some(window) = rows
        .iter()
        .find(|(pane, _)| *pane == ours)
        .map(|(_, window)| *window)
    else {
        return Vec::new();
    };
    rows.iter()
        .filter(|(_, candidate)| *candidate == window)
        .map(|(pane, _)| (*pane).to_string())
        .collect()
}

/// Sockets that currently accept connections.
pub fn discover_sockets() -> Vec<PathBuf> {
    let mut found: Vec<PathBuf> = std::fs::read_dir(runtime_dir())
        .into_iter()
        .flatten()
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| {
            path.file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| name.starts_with("agent-") && name.ends_with(".sock"))
        })
        .filter(|path| UnixStream::connect(path).is_ok())
        .collect();
    found.sort();
    found
}

/// Pick the socket to drive: explicit override, named pane, or the only one up.
pub fn resolve_socket(pane: Option<&str>) -> Result<PathBuf> {
    if let Ok(path) = std::env::var("TWEB_AGENT_SOCKET") {
        return Ok(PathBuf::from(path));
    }
    if let Some(pane) = pane {
        let name = pane
            .strip_prefix('%')
            .map_or(pane.to_string(), |rest| format!("%{rest}"));
        let path = runtime_dir().join(format!("agent-{name}.sock"));
        if !path.exists() {
            // A stale id (a pane closed since the caller looked it up) left the caller guessing
            // the next id; naming the panes that are up turns the retry into a lookup.
            bail!("{}", missing_pane_message(&name, &path, &live_panes()));
        }
        return Ok(path);
    }
    let sockets = discover_sockets();
    match sockets.len() {
        0 => bail!(
            "no running tweb browser pane found in {}",
            runtime_dir().display()
        ),
        1 => Ok(sockets.into_iter().next().expect("checked length")),
        _ => {
            let names: Vec<String> = sockets
                .iter()
                .filter_map(|path| path.file_stem()?.to_str())
                .map(|stem| stem.trim_start_matches("agent-").to_string())
                .collect();
            // Panes in other windows are almost never what a caller in this window
            // means, so they do not count towards the ambiguity.
            let nearby = panes_in_our_window();
            let ours: Vec<&String> = names
                .iter()
                .filter(|name| nearby.iter().any(|pane| pane == *name))
                .collect();
            if let [only] = ours[..] {
                return Ok(runtime_dir().join(format!("agent-{only}.sock")));
            }
            let listed = if ours.is_empty() {
                names.join(", ")
            } else {
                ours.iter()
                    .map(|name| name.as_str())
                    .collect::<Vec<_>>()
                    .join(", ")
            };
            bail!("multiple browser panes are running ({listed}); pass --pane")
        }
    }
}

/// A browser pane that answers on its socket, as `tweb panes` lists it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LivePane {
    pub pane: String,
    pub title: String,
    pub url: String,
}

/// How long a pane named in an error may take to say what it shows. The error is the answer the
/// caller is waiting for; one wedged page must not hold it for the full read timeout.
const LISTING_TIMEOUT: Duration = Duration::from_secs(2);

/// Every pane with a live socket, those in the caller's tmux window first. A pane that does not
/// answer `status` in time is still listed, without a title or URL.
pub fn live_panes() -> Vec<LivePane> {
    let nearby = panes_in_our_window();
    let mut panes: Vec<LivePane> = discover_sockets()
        .iter()
        .filter_map(|socket| {
            let pane = socket
                .file_stem()?
                .to_str()?
                .trim_start_matches("agent-")
                .to_string();
            let status = call_with_timeout(socket, "status", json!({}), LISTING_TIMEOUT)
                .unwrap_or(Value::Null);
            let active = active_tab(&status);
            Some(LivePane {
                pane,
                title: text_field(&active, "title"),
                url: text_field(&active, "url"),
            })
        })
        .collect();
    panes.sort_by_key(|pane| !nearby.contains(&pane.pane));
    panes
}

/// The error for `--pane` naming no running pane: what is up instead, in at most six lines.
pub fn missing_pane_message(name: &str, socket: &Path, live: &[LivePane]) -> String {
    let mut lines = vec![format!(
        "no browser pane at {name} (socket {} missing)",
        socket.display()
    )];
    if live.is_empty() {
        lines.push("no browser pane is running; open one with `tweb split <url>`".to_string());
        return lines.join("\n");
    }
    lines.push("running browser panes:".to_string());
    // Three rows fit; past that, two and a count, so the message stays at six lines.
    let shown = if live.len() > 3 { 2 } else { live.len() };
    for pane in &live[..shown] {
        let row = format!("  {} {} {}", pane.pane, pane.title, pane.url);
        lines.push(row.trim_end().to_string());
    }
    if live.len() > shown {
        lines.push(format!("  … and {} more", live.len() - shown));
    }
    lines.push("pass one of them with --pane; `tweb panes` lists them all".to_string());
    lines.join("\n")
}

/// How long to wait for a pane to answer before giving up.
///
/// A page that wedges its main thread — an infinite loop in a script, a synchronous XHR —
/// stops answering the page-side methods while the engine itself stays perfectly healthy.
/// The wait has to outlast an ordinary slow page and still end.
const READ_TIMEOUT: Duration = Duration::from_secs(60);

/// How long one call may take. A `wait` runs for as long as the caller asked, and cutting it off
/// at the default read timeout hid both of its outcomes — the match and the timeout error — behind
/// a socket error. The margin covers the engine's last poll and its reply.
pub(crate) fn read_timeout(method: &str, params: &Value) -> Duration {
    let asked = match method {
        "wait" => params
            .get("timeout")
            .and_then(Value::as_u64)
            .unwrap_or(0)
            .max(params.get("ms").and_then(Value::as_u64).unwrap_or(0)),
        // `tweb learn` and `record wait` wait on a person doing a flow by hand.
        "record-wait" => params.get("timeout").and_then(Value::as_u64).unwrap_or(0),
        // A carry waits up to 60s for the person to answer, then for the workspace to import.
        "carry" => 150_000,
        _ => 0,
    };
    READ_TIMEOUT.max(Duration::from_millis(asked) + Duration::from_secs(15))
}

/// `--json` output. Most methods print the engine's reply as it is; `eval` prints the value
/// alone, JSON-encoded, because a script reading it needs the type — the string `"true"` and the
/// boolean `true` were indistinguishable, and `undefined` arrived as `{}` (a `{ value: undefined }`
/// loses its key on the way through JSON).
pub fn render_json(method: &str, result: &Value) -> String {
    match method {
        "eval" => {
            serde_json::to_string(result.get("value").unwrap_or(&Value::Null)).unwrap_or_default()
        }
        _ => serde_json::to_string_pretty(result).unwrap_or_default(),
    }
}

/// One request/response round trip.
pub fn call(socket: &Path, method: &str, params: Value) -> Result<Value> {
    let timeout = read_timeout(method, &params);
    call_with_timeout(socket, method, params, timeout)
}

/// [`call`] with the caller's own read timeout.
fn call_with_timeout(
    socket: &Path,
    method: &str,
    params: Value,
    timeout: Duration,
) -> Result<Value> {
    let stream = UnixStream::connect(socket)
        .with_context(|| format!("cannot reach browser pane at {}", socket.display()))?;
    stream.set_read_timeout(Some(timeout))?;
    let mut writer = stream.try_clone()?;
    let request = json!({ "id": 1, "method": method, "params": params });
    writeln!(writer, "{request}")?;
    writer.flush()?;

    let mut line = String::new();
    // A timeout and a closed socket are different diagnoses and were reported as the same
    // one. Measured on a live pane whose renderer was wedged for 90s: the pane was up and
    // `status` answered instantly, yet `eval` reported "browser pane closed the connection"
    // — which sends someone looking for a dead engine that is not dead.
    let read = BufReader::new(stream)
        .read_line(&mut line)
        .map_err(|error| match error.kind() {
            std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut => anyhow::anyhow!(
                "browser pane did not answer {method} within {}s; the page is busy or its \
                 renderer is gone (run `tweb diag --pane ...`: its `page` field probes the \
                 page with its own short timeout, while `status` only reports the engine)",
                timeout.as_secs()
            ),
            _ => anyhow::Error::new(error).context("browser pane closed the connection"),
        })?;
    // Zero bytes is EOF: the engine went away mid-call rather than answering with nothing.
    if read == 0 {
        bail!("browser pane closed the connection before answering {method}");
    }
    if line.trim().is_empty() {
        bail!("browser pane returned an empty response");
    }
    let response: Value = serde_json::from_str(line.trim())
        .with_context(|| format!("malformed response: {}", line.trim()))?;
    if let Some(error) = response.get("error").and_then(Value::as_str) {
        bail!("{error}");
    }
    Ok(response.get("result").cloned().unwrap_or(Value::Null))
}

/// Resolve the pane and issue one call.
pub fn request(pane: Option<&str>, method: &str, params: Value) -> Result<Value> {
    call(&resolve_socket(pane)?, method, params)
}

fn text_field(node: &Value, key: &str) -> String {
    node.get(key)
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string()
}

/// Compact one-line-per-node rendering; agents read this instead of JSON.
pub fn render_snapshot(result: &Value) -> String {
    let mut out = String::new();
    out.push_str(&format!(
        "url {}\ntitle {}\n",
        text_field(result, "url"),
        text_field(result, "title")
    ));
    for node in result
        .get("nodes")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        let mut line = format!(
            "@{} {} {:?}",
            text_field(node, "ref"),
            text_field(node, "role"),
            text_field(node, "name")
        );
        if let Some(value) = node.get("value").and_then(Value::as_str) {
            if !value.is_empty() {
                line.push_str(&format!(" value={value:?}"));
            }
        }
        if let Some(href) = node.get("href").and_then(Value::as_str) {
            line.push_str(&format!(" href={href}"));
        }
        if let Some(state) = node.get("state").and_then(Value::as_object) {
            let flags = state
                .iter()
                .map(|(key, value)| format!("{key}={value}"))
                .collect::<Vec<_>>()
                .join(" ");
            line.push_str(&format!(" [{flags}]"));
        }
        if let Some(text) = node.get("text").and_then(Value::as_str) {
            if !text.is_empty() {
                line.push_str(&format!("\n    {text}"));
            }
        }
        out.push_str(&line);
        out.push('\n');
    }
    out
}

/// Human-facing rendering per method; falls back to pretty JSON.
pub fn render(method: &str, result: &Value) -> String {
    // Said first, on its own line: the page was already open, so nothing was loaded. A caller
    // that expected a fresh load reads `--reload` from this.
    let reused = result.get("reused").and_then(Value::as_bool) == Some(true)
        && result.get("reloaded").and_then(Value::as_bool) != Some(true);
    if reused && (method == "navigate" || method == "tab-new") {
        let rest = render_inner(method, result);
        return format!("switched to the tab already showing this page (not reloaded; --reload to load it again)\n{rest}");
    }
    render_inner(method, result)
}

/// The one line `tweb status` leads with when the engine has caught exceptions: how many, and the
/// last. Nothing when there are none, so a healthy status reads as before.
fn engine_error_line(result: &Value) -> Option<String> {
    let errors = result.get("engineErrors")?;
    let count = errors.get("count").and_then(Value::as_u64).unwrap_or(0);
    if count == 0 {
        return None;
    }
    let last = errors.get("last").and_then(Value::as_str).unwrap_or("");
    Some(format!("engine errors: {count} (last: {last})\n"))
}

fn render_inner(method: &str, result: &Value) -> String {
    if method == "status" {
        if let Some(line) = engine_error_line(result) {
            let rest = serde_json::to_string_pretty(result).unwrap_or_default();
            return format!("{line}{rest}\n");
        }
    }
    match method {
        "snapshot" => render_snapshot(result),
        // Strings bare, as before, so `$(tweb eval 'location.href')` stays a plain string.
        // Anything else is JSON. `undefined` prints nothing rather than `{}`.
        "eval" => match result.get("value") {
            None => String::new(),
            Some(Value::String(text)) => format!("{text}\n"),
            Some(other) => format!("{other}\n"),
        },
        // Read actions carry their payload alongside the ok flag; print the payload.
        "act" => {
            for key in ["text", "html", "value"] {
                if let Some(Value::String(value)) = result.get(key) {
                    return format!("{value}\n");
                }
            }
            "ok\n".to_string()
        }
        // A dead service worker leaves the rules unarmed while everything still reports
        // success, so the state column names that rather than showing a bare "loaded".
        "extensions" => {
            let entries = result
                .get("extensions")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            if entries.is_empty() {
                let dir = text_field(result, "dir");
                return if dir.is_empty() {
                    "no extensions\n".to_string()
                } else {
                    format!("no extensions in {dir}\n")
                };
            }
            entries
                .iter()
                .map(|entry| {
                    format!(
                        "{:<10} {:<28} {}",
                        text_field(entry, "state"),
                        text_field(entry, "name"),
                        text_field(entry, "detail")
                    )
                    .trim_end()
                    .to_string()
                })
                .collect::<Vec<_>>()
                .join("\n")
                + "\n"
        }
        // Two shapes from one command: a written file, or the bytes themselves when the
        // caller gave no path. Printing the base64 raw keeps it pipeable into `base64 -d`.
        "pdf" => {
            if let Some(Value::String(encoded)) = result.get("pdf") {
                return format!("{encoded}\n");
            }
            format!(
                "{} ({} bytes)\n",
                text_field(result, "path"),
                result.get("size").and_then(Value::as_i64).unwrap_or(0)
            )
        }
        // A stitched capture is taller than the pane, which is the one fact worth stating:
        // the height is how the caller sees that anything below the fold was reached at all.
        // The inline form stays a bare base64 line so it still pipes into `base64 -d`.
        "full-screenshot" => {
            if let Some(Value::String(encoded)) = result.get("png") {
                return format!("{encoded}\n");
            }
            let size = result.get("size");
            let axis = |key: &str| {
                size.and_then(|value| value.get(key))
                    .and_then(Value::as_i64)
                    .unwrap_or(0)
            };
            format!(
                "{} ({}x{})\n",
                text_field(result, "path"),
                axis("width"),
                axis("height")
            )
        }
        "console" | "errors" => {
            let key = if method == "console" {
                "messages"
            } else {
                "errors"
            };
            let entries = result
                .get(key)
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            if entries.is_empty() {
                return format!("no {key}\n");
            }
            entries
                .iter()
                .map(|entry| {
                    format!(
                        "{:<7} {} {}",
                        text_field(entry, "level"),
                        text_field(entry, "message"),
                        text_field(entry, "source")
                    )
                    .trim_end()
                    .to_string()
                })
                .collect::<Vec<_>>()
                .join("\n")
                + "\n"
        }
        // Needs its own arm rather than the single-key fallback below: a reset answers
        // `{ reset: true }`, which that fallback would print as a bare `true`.
        "device" => {
            if result
                .get("reset")
                .and_then(Value::as_bool)
                .unwrap_or(false)
            {
                return "reset\n".to_string();
            }
            format!(
                "{} {}x{}\n",
                text_field(result, "device"),
                result.get("width").and_then(Value::as_i64).unwrap_or(0),
                result.get("height").and_then(Value::as_i64).unwrap_or(0)
            )
        }
        // An entry with no status is a request that has not come back yet (or one whose
        // completion arrived after it aged out of the ring) — "-" says that, where a bare
        // 0 would read as a real status code.
        "network" => {
            let entries = result
                .get("requests")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            if entries.is_empty() {
                return "no requests\n".to_string();
            }
            entries
                .iter()
                .map(|entry| {
                    let status = entry
                        .get("statusCode")
                        .and_then(Value::as_i64)
                        .map(|code| code.to_string())
                        .unwrap_or_else(|| "-".to_string());
                    let cached = if entry
                        .get("fromCache")
                        .and_then(Value::as_bool)
                        .unwrap_or(false)
                    {
                        " (cached)"
                    } else {
                        ""
                    };
                    format!(
                        "{:<7} {:<4} {}{}",
                        text_field(entry, "method"),
                        status,
                        text_field(entry, "url"),
                        cached
                    )
                    .trim_end()
                    .to_string()
                })
                .collect::<Vec<_>>()
                .join("\n")
                + "\n"
        }
        // A summary, not the three logs: the point of the combined call is to see at a glance
        // whether anything was recorded, and `tweb console` / `tweb network` print the entries
        // themselves. The inline PNG is counted rather than printed — it is a screenful of
        // base64 that would bury the two lines above it.
        "capture" => {
            let count = |key: &str| {
                result
                    .get(key)
                    .and_then(Value::as_array)
                    .map(Vec::len)
                    .unwrap_or(0)
            };
            let shot = result.get("screenshot");
            let screenshot = match shot.and_then(|value| value.get("path")) {
                Some(Value::String(path)) => path.clone(),
                _ => {
                    let bytes = shot
                        .and_then(|value| value.get("png"))
                        .and_then(Value::as_str)
                        .map(str::len)
                        .unwrap_or(0);
                    format!("inline png ({bytes} base64 chars)")
                }
            };
            format!(
                "console: {}\nnetwork: {}\nscreenshot: {}\n",
                count("console"),
                count("network"),
                screenshot
            )
        }
        "inspect-element" => {
            if result.get("ok").and_then(|v| v.as_bool()) == Some(false) {
                return "no element picked\n".to_string();
            }
            let selector = text_field(result, "selector");
            let tag = text_field(result, "tag");
            let url = text_field(result, "url");
            if selector.is_empty() {
                return "no element picked\n".to_string();
            }
            let mut out = format!("{}  {}  {}\n", tag, selector, url);
            // `--send`: where the pick went, or why it went nowhere.
            if let Some(sent) = result.get("sent") {
                if sent.get("ok").and_then(Value::as_bool) == Some(true) {
                    out.push_str(&format!(
                        "sent to {} {}\n",
                        text_field(sent, "agent"),
                        text_field(sent, "pane")
                    ));
                } else {
                    out.push_str(&format!("not sent: {}\n", text_field(sent, "reason")));
                }
                if let Some(Value::String(path)) = sent.get("screenshot") {
                    out.push_str(&format!("screenshot: {path}\n"));
                }
            }
            out
        }
        "record-start" | "record-status" => {
            if result.get("recording").and_then(Value::as_bool) != Some(true) {
                return "not recording\n".to_string();
            }
            let mut out = format!("recording to {}\n", text_field(result, "directory"));
            // An engine that cannot see something says so up front, not as a silent zero later.
            for limit in result
                .get("unavailable")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
            {
                out.push_str(&format!("not recorded on this engine: {limit}\n"));
            }
            out
        }
        // The timeline path first: it is the thing to open. Then where it went.
        "record-stop" => {
            if result.get("ok").and_then(Value::as_bool) != Some(true) {
                return "not recording\n".to_string();
            }
            let mut out = text_field(result, "summary");
            match result.get("sent") {
                Some(sent) if sent.get("ok").and_then(Value::as_bool) == Some(true) => {
                    out.push_str(&format!(
                        "sent to {} {}\n",
                        text_field(sent, "agent"),
                        text_field(sent, "pane")
                    ));
                }
                Some(sent) if !sent.is_null() => {
                    out.push_str(&format!("not sent: {}\n", text_field(sent, "reason")));
                }
                _ => {}
            }
            out
        }
        "float" => {
            if result.get("floating").and_then(|v| v.as_bool()) == Some(true) {
                "floating\n".to_string()
            } else {
                "not floating\n".to_string()
            }
        }
        "link" => {
            if result.get("linked").and_then(Value::as_bool) == Some(true) {
                format!("linked {}\n", text_field(result, "owner"))
            } else {
                "unlinked\n".to_string()
            }
        }
        "pin" => {
            if result.get("floating").and_then(|v| v.as_bool()) == Some(false) {
                "pinned\n".to_string()
            } else {
                "still floating\n".to_string()
            }
        }
        "tabs" | "tab" | "tab-new" | "tab-close" | "tab-engine" => {
            let tabs = result
                .get("tabs")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            tabs.iter()
                .map(|tab| {
                    // The page engine in brackets, when the engine says (an older one does not).
                    let engine = tab
                        .get("engine")
                        .and_then(Value::as_str)
                        .map(|engine| format!(" [{engine}]"))
                        .unwrap_or_default();
                    // The renderer's size, when the engine knows it (Electron tabs only). A shared
                    // renderer is marked, because its bytes belong to every tab that lives in it.
                    let memory = tab
                        .get("memoryMb")
                        .and_then(Value::as_u64)
                        .map(|mb| {
                            let shared =
                                tab.get("sharedRenderer").and_then(Value::as_bool) == Some(true);
                            format!(" {mb}MB{}", if shared { " shared" } else { "" })
                        })
                        .unwrap_or_default();
                    let sound = if tab.get("audible").and_then(Value::as_bool) == Some(true) {
                        " ♪"
                    } else {
                        ""
                    };
                    format!(
                        "{}{}{}{}{} {} {}",
                        if tab.get("active").and_then(Value::as_bool).unwrap_or(false) {
                            "*"
                        } else {
                            " "
                        },
                        tab.get("index").and_then(Value::as_i64).unwrap_or(-1),
                        engine,
                        memory,
                        sound,
                        text_field(tab, "title"),
                        text_field(tab, "url")
                    )
                })
                .collect::<Vec<_>>()
                .join("\n")
                + "\n"
        }
        _ => match result {
            Value::Null => String::new(),
            Value::String(value) => format!("{value}\n"),
            Value::Object(map) if map.len() == 1 => {
                let (_, value) = map.iter().next().expect("checked length");
                match value {
                    Value::String(text) => format!("{text}\n"),
                    other => format!("{other}\n"),
                }
            }
            other => format!(
                "{}\n",
                serde_json::to_string_pretty(other).unwrap_or_default()
            ),
        },
    }
}

/// Methods whose answer is a picture of the page, which is what an engine without the hidden-pane
/// frame fixes (#241) gets wrong without saying so.
fn takes_picture(method: &str) -> bool {
    matches!(method, "screenshot" | "full-screenshot" | "capture")
}

/// A warning when the pane's engine runs a different embedded app than this `tweb` carries.
///
/// A `twebd` outlives `make install`: it keeps hosting the engine app it started with, so a fix
/// that is installed and merged is not the code answering. A picture from such a pane can be a
/// frame from before the page's last change, and the DOM (`eval`, `snapshot`) is right every time,
/// so nothing else says why. Only two cache apps (`app-<tag>`) are compared: a development binary
/// runs its workspace's `electron/`, which differs from any installed tag by design.
pub fn stale_engine_notice(engine_app: &str, own_tag: &str) -> Option<String> {
    let name = Path::new(engine_app).file_name()?.to_str()?;
    let theirs = name.strip_prefix("app-")?;
    if theirs == own_tag {
        return None;
    }
    Some(format!(
        "tweb: this pane's engine runs app-{theirs}, not this tweb's app-{own_tag}. It may be missing \
         fixes that are installed, and a screenshot from it can show the page as it was before its \
         last change. Compare consecutive PNGs by hash and read the DOM with `tweb eval` when they \
         match. A `tweb daemon restart` loads the installed app, but it closes every pane the daemon \
         hosts; save `tweb tabs` first."
    ))
}

/// Run one command and print it.
pub fn run(pane: Option<&str>, method: &str, mut params: Value, as_json: bool) -> Result<()> {
    let remote = agent_is_remote();
    // A pane on another machine (TWEB_AGENT_REMOTE, set by warren's `tweb-laptop`) would write
    // the file on its own disk: ask for the bytes and write them here instead.
    let local_file = if remote {
        take_output_path(method, &mut params)
    } else {
        None
    };
    let mut result = request(pane, method, params)?;
    if let Some(path) = local_file {
        keep_output_here(method, &path, &mut result)?;
    }
    // What no engine can see: the other engines on this profile. A pane's own engine beside the
    // daemon's splits the profile's storage locks (see doctor `profile engines`).
    if method == "diag" {
        let engines = crate::doctor::engine::ProfileEngines::observe();
        if let Some(object) = result.as_object_mut() {
            object.insert(
                "profileEngines".to_string(),
                json!({
                    "hosts": engines.hosts,
                    "standalone": engines.standalone.iter()
                        .map(|(pid, pane)| json!({ "pid": pid, "pane": pane }))
                        .collect::<Vec<_>>(),
                    "shared": engines.shared(),
                }),
            );
        }
        if engines.shared() {
            eprintln!(
                "tweb: {} — they share one profile; reopen those panes so the daemon hosts them",
                engines.describe()
            );
        }
    }
    if as_json {
        println!("{}", render_json(method, &result));
    } else {
        print!("{}", render_for_agent(method, &result));
    }
    // A remote engine is another machine's install: comparing it with this one says nothing.
    if takes_picture(method) && !remote {
        warn_if_engine_is_stale(pane);
    }
    Ok(())
}

/// The agent socket reaches a pane on another machine (warren's `tweb-laptop` sets this).
fn agent_is_remote() -> bool {
    std::env::var("TWEB_AGENT_REMOTE").is_ok_and(|value| value == "1")
}

/// Removes the output path of a command that writes a file, so the engine returns the bytes.
fn take_output_path(method: &str, params: &mut Value) -> Option<String> {
    if !matches!(method, "screenshot" | "full-screenshot" | "pdf" | "capture") {
        return None;
    }
    let path = params.get("path")?.as_str()?.to_string();
    params.as_object_mut()?.remove("path");
    Some(path)
}

/// Writes the bytes a remote engine returned to `path` here and makes the result read as if the
/// engine had written the file, so the command prints what it prints for a local pane.
fn keep_output_here(method: &str, path: &str, result: &mut Value) -> Result<()> {
    let holder = if method == "capture" {
        result.get_mut("screenshot")
    } else {
        Some(&mut *result)
    };
    let key = if method == "pdf" { "pdf" } else { "png" };
    let Some(holder) = holder.and_then(Value::as_object_mut) else {
        bail!("the pane returned no {key} for {method}");
    };
    let Some(Value::String(encoded)) = holder.remove(key) else {
        bail!("the pane returned no {key} for {method}");
    };
    let bytes = decode_base64(&encoded).context("the pane's bytes are not base64")?;
    std::fs::write(path, &bytes).with_context(|| format!("writing {path}"))?;
    holder.insert("path".to_string(), json!(path));
    if method == "pdf" {
        holder.insert("size".to_string(), json!(bytes.len()));
    } else if let Some(size) = png_size(&bytes) {
        holder
            .entry("size")
            .or_insert(json!({ "width": size.0, "height": size.1 }));
    }
    Ok(())
}

/// Standard base64 with padding, as the engine's `Buffer.toString("base64")` writes it.
fn decode_base64(text: &str) -> Result<Vec<u8>> {
    fn value(byte: u8) -> Option<u32> {
        match byte {
            b'A'..=b'Z' => Some(u32::from(byte - b'A')),
            b'a'..=b'z' => Some(u32::from(byte - b'a') + 26),
            b'0'..=b'9' => Some(u32::from(byte - b'0') + 52),
            b'+' => Some(62),
            b'/' => Some(63),
            _ => None,
        }
    }
    let clean: Vec<u8> = text
        .bytes()
        .filter(|byte| !byte.is_ascii_whitespace() && *byte != b'=')
        .collect();
    let mut out = Vec::with_capacity(clean.len() * 3 / 4);
    for chunk in clean.chunks(4) {
        let mut acc = 0u32;
        for (index, byte) in chunk.iter().enumerate() {
            let Some(bits) = value(*byte) else {
                bail!("invalid base64 byte {byte:#x}");
            };
            acc |= bits << (18 - 6 * index);
        }
        let produced = match chunk.len() {
            4 => 3,
            3 => 2,
            2 => 1,
            _ => bail!("truncated base64"),
        };
        out.extend_from_slice(&acc.to_be_bytes()[1..1 + produced]);
    }
    Ok(out)
}

/// Width and height from a PNG's IHDR, which always comes first.
fn png_size(bytes: &[u8]) -> Option<(u32, u32)> {
    if bytes.len() < 24 || &bytes[..8] != b"\x89PNG\r\n\x1a\n" {
        return None;
    }
    let read =
        |at: usize| -> Option<u32> { Some(u32::from_be_bytes(bytes[at..at + 4].try_into().ok()?)) };
    Some((read(16)?, read(20)?))
}

/// Asks the pane which app its engine runs and says so on stderr when it is not this build's.
/// Best effort: a pane that cannot answer `diag` costs the picture nothing.
fn warn_if_engine_is_stale(pane: Option<&str>) {
    let Ok(diag) = request(pane, "diag", json!({})) else {
        return;
    };
    let Some(engine_app) = diag.get("engineApp").and_then(Value::as_str) else {
        return;
    };
    if let Some(notice) = stale_engine_notice(engine_app, &tweb_pane::embedded_engine_app_tag()) {
        eprintln!("{notice}");
    }
}

/// [`render`], plus what the pane cannot know: for a snapshot, the site's playbook if one has
/// been written. Kept out of `render` so that stays a pure function of the result.
pub fn render_for_agent(method: &str, result: &Value) -> String {
    let rendered = render(method, result);
    if method != "snapshot" {
        return rendered;
    }
    let url = text_field(result, "url");
    let playbook = crate::playbook::find(&url);
    crate::playbook::annotate_snapshot(rendered, &url, playbook.as_deref())
}

/// The active tab in a `status` reply, or null.
fn active_tab(status: &Value) -> Value {
    status
        .pointer("/tabs/tabs")
        .and_then(Value::as_array)
        .and_then(|tabs| {
            tabs.iter()
                .find(|tab| tab.get("active").and_then(Value::as_bool) == Some(true))
        })
        .cloned()
        .unwrap_or(Value::Null)
}

/// A browser pane `tweb devtools` can inspect.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InspectTarget {
    pub pane: String,
    pub title: String,
    pub url: String,
    /// Shares the caller's window, which is where the DevTools pane is most likely wanted.
    pub nearby: bool,
}

/// Every Chrome-engine pane, those beside the caller first. A pane already showing DevTools is
/// left out: inspecting the inspector is never what was meant.
pub fn inspect_targets() -> Vec<InspectTarget> {
    let nearby = panes_in_our_window();
    let mut targets: Vec<InspectTarget> = discover_sockets()
        .iter()
        .filter_map(|socket| {
            let pane = socket
                .file_stem()?
                .to_str()?
                .trim_start_matches("agent-")
                .to_string();
            let status = call(socket, "status", json!({})).ok()?;
            inspect_target(pane, &status, &nearby)
        })
        .collect();
    targets.sort_by_key(|target| !target.nearby);
    targets
}

fn inspect_target(pane: String, status: &Value, nearby: &[String]) -> Option<InspectTarget> {
    let active = active_tab(status);
    // The active tab's engine, not the pane's: a tab moved with the engine badge is on Chrome in a
    // pane started on Electron, and the engine answers `devtools` by the tab. `browser` is the
    // fallback for an engine that predates per-tab engines.
    let engine = active
        .get("engine")
        .and_then(Value::as_str)
        .or_else(|| status.get("browser").and_then(Value::as_str));
    if !matches!(engine, Some("chrome" | "webkit")) {
        return None;
    }
    let url = text_field(&active, "url");
    if url.starts_with("http://127.0.0.1:") && url.contains("/devtools/inspector.html") {
        return None;
    }
    Some(InspectTarget {
        nearby: nearby.contains(&pane),
        title: text_field(&active, "title"),
        url,
        pane,
    })
}

/// `tweb panes` — every browser pane an agent could drive.
/// ` ◐agent:<verb>` while an agent drives the pane, ` ⇄<owner>` while a controller is linked.
fn presence_marker(entry: &Value) -> String {
    let mut out = String::new();
    if let Some(verb) = entry
        .pointer("/status/presence/driving/method")
        .and_then(Value::as_str)
    {
        out.push_str(&format!(" ◐agent:{verb}"));
    }
    if let Some(owner) = entry
        .pointer("/status/presence/link/owner")
        .and_then(Value::as_str)
    {
        out.push_str(&format!(" ⇄{owner}"));
    }
    out
}

/// ` ♪` when a tab of the pane is making sound, naming the tab when it is not the one on screen
/// (a background YouTube tab is the usual culprit), and where the pane is in tmux: with many panes
/// open, the pane id alone does not say which window to go to.
fn sound_marker(entry: &Value, location: Option<&str>) -> String {
    let tabs = entry
        .pointer("/status/tabs/tabs")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let playing: Vec<&Value> = tabs
        .iter()
        .filter(|tab| tab.get("audible").and_then(Value::as_bool) == Some(true))
        .collect();
    if playing.is_empty() {
        return String::new();
    }
    let mut out = String::from(" ♪");
    let background: Vec<String> = playing
        .iter()
        .filter(|tab| tab.get("active").and_then(Value::as_bool) != Some(true))
        .filter_map(|tab| tab.get("index").and_then(Value::as_i64))
        .map(|index| index.to_string())
        .collect();
    if !background.is_empty() {
        out.push_str(&format!("tab{}", background.join(",")));
    }
    if let Some(location) = location.filter(|location| !location.is_empty()) {
        out.push_str(&format!("@{location}"));
    }
    out
}

/// `session:window` of a tmux pane, or None outside tmux or for a pane tmux does not know.
fn tmux_location(pane: &str) -> Option<String> {
    if !pane.starts_with('%') {
        return None;
    }
    let output = std::process::Command::new("tmux")
        .args([
            "display-message",
            "-p",
            "-t",
            pane,
            "#{session_name}:#{window_index}",
        ])
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout).trim().to_string();
    (!text.is_empty()).then_some(text)
}

pub fn list_panes(as_json: bool) -> Result<()> {
    let sockets = discover_sockets();
    let mut entries = Vec::new();
    for socket in &sockets {
        let name = socket
            .file_stem()
            .and_then(|stem| stem.to_str())
            .unwrap_or("")
            .trim_start_matches("agent-")
            .to_string();
        let status = call(socket, "status", json!({})).unwrap_or(Value::Null);
        entries.push(json!({ "pane": name, "socket": socket, "status": status }));
    }
    if as_json {
        println!("{}", serde_json::to_string_pretty(&entries)?);
        return Ok(());
    }
    if entries.is_empty() {
        println!("no running tweb browser pane");
        return Ok(());
    }
    for entry in &entries {
        let active = active_tab(entry.get("status").unwrap_or(&Value::Null));
        let pane = text_field(entry, "pane");
        let sound = if entry
            .pointer("/status/tabs/tabs")
            .and_then(Value::as_array)
            .is_some_and(|tabs| {
                tabs.iter()
                    .any(|tab| tab.get("audible").and_then(Value::as_bool) == Some(true))
            }) {
            sound_marker(entry, tmux_location(&pane).as_deref())
        } else {
            String::new()
        };
        println!(
            "{}{}{} {} {}",
            pane,
            sound,
            presence_marker(entry),
            text_field(&active, "title"),
            text_field(&active, "url")
        );
    }
    Ok(())
}

#[cfg(test)]
mod tests {

    /// `tweb status` leads with one line when the engine has caught exceptions, and reads as before
    /// when it has not.
    #[test]
    fn status_leads_with_engine_errors_only_when_there_are_some() {
        let quiet = serde_json::json!({ "pid": 1, "engineErrors": { "count": 0, "last": null } });
        assert!(!super::render("status", &quiet).starts_with("engine errors"));
        let noisy = serde_json::json!({
            "pid": 1,
            "engineErrors": { "count": 3, "last": "exception in %5: Object has been destroyed" },
        });
        let text = super::render("status", &noisy);
        assert!(text
            .starts_with("engine errors: 3 (last: exception in %5: Object has been destroyed)\n"));
        assert!(text.contains("\"pid\": 1"));
    }
    use serde_json::json;

    #[test]
    fn an_engine_running_another_installed_app_is_named() {
        let notice =
            super::stale_engine_notice("/h/.cache/tweb/app-f5ef21bd4d732295", "4a9cfd33ca61c8f8")
                .expect("a different cache app is stale");
        assert!(notice.contains("app-f5ef21bd4d732295"), "{notice}");
        assert!(notice.contains("app-4a9cfd33ca61c8f8"), "{notice}");
        assert!(notice.contains("tweb daemon restart"), "{notice}");
    }

    #[test]
    fn the_same_app_and_development_checkouts_are_not_warned_about() {
        assert_eq!(
            super::stale_engine_notice("/h/.cache/tweb/app-aa", "aa"),
            None
        );
        // A development binary runs its workspace's electron/, which is never an installed tag.
        assert_eq!(super::stale_engine_notice("/w/tweb/electron", "aa"), None);
        assert_eq!(super::stale_engine_notice("", "aa"), None);
    }

    fn live(pane: &str, title: &str, url: &str) -> super::LivePane {
        super::LivePane {
            pane: pane.into(),
            title: title.into(),
            url: url.into(),
        }
    }

    #[test]
    fn a_missing_pane_names_the_panes_that_are_up() {
        let socket = std::path::Path::new("/run/tweb/agent-%99999.sock");
        let message = super::missing_pane_message(
            "%99999",
            socket,
            &[
                live("%476", "Report", "file:///r.html"),
                live("%12", "", ""),
            ],
        );
        assert_eq!(
            message,
            "no browser pane at %99999 (socket /run/tweb/agent-%99999.sock missing)\n\
             running browser panes:\n  \
             %476 Report file:///r.html\n  \
             %12\n\
             pass one of them with --pane; `tweb panes` lists them all"
        );
    }

    #[test]
    fn a_missing_pane_with_none_running_says_so() {
        let socket = std::path::Path::new("/run/tweb/agent-%3.sock");
        let message = super::missing_pane_message("%3", socket, &[]);
        assert_eq!(message.lines().count(), 2, "{message}");
        assert!(message.contains("no browser pane is running"), "{message}");
        assert!(message.contains("tweb split"), "{message}");
    }

    #[test]
    fn a_missing_pane_message_stays_at_six_lines() {
        let socket = std::path::Path::new("/run/tweb/agent-%3.sock");
        let panes: Vec<_> = (0..9)
            .map(|n| live(&format!("%{n}"), "t", "about:blank"))
            .collect();
        for count in 1..=panes.len() {
            let message = super::missing_pane_message("%3", socket, &panes[..count]);
            assert!(message.lines().count() <= 6, "{count} panes:\n{message}");
            assert!(message.contains("tweb panes"), "{message}");
        }
        let message = super::missing_pane_message("%3", socket, &panes);
        assert!(message.contains("… and 7 more"), "{message}");
    }

    #[test]
    fn only_pictures_are_checked() {
        assert!(super::takes_picture("screenshot"));
        assert!(super::takes_picture("full-screenshot"));
        assert!(super::takes_picture("capture"));
        assert!(!super::takes_picture("eval"));
        assert!(!super::takes_picture("snapshot"));
    }

    #[test]
    fn tabs_show_each_renderers_size_when_the_engine_knows_it() {
        let result = json!({ "tabs": [
            { "index": 0, "active": true, "engine": "electron", "memoryMb": 2007,
              "sharedRenderer": false, "title": "Office", "url": "http://localhost:8796/" },
            { "index": 1, "active": false, "engine": "electron", "memoryMb": 310,
              "sharedRenderer": true, "title": "Brief", "url": "file:///b.html" },
            { "index": 2, "active": false, "engine": "chrome", "memoryMb": null,
              "title": "Okta", "url": "https://okta.test/" },
        ] });
        assert_eq!(
            super::render("tabs", &result),
            "*0 [electron] 2007MB Office http://localhost:8796/\n \
             1 [electron] 310MB shared Brief file:///b.html\n \
             2 [chrome] Okta https://okta.test/\n"
        );
    }

    #[test]
    fn a_tab_making_sound_is_marked() {
        let result = json!({ "tabs": [
            { "index": 0, "active": false, "engine": "electron", "audible": true,
              "title": "Music", "url": "https://www.youtube.com/watch?v=x" },
            { "index": 1, "active": true, "engine": "electron", "audible": false,
              "title": "Search", "url": "https://www.google.com/" },
        ] });
        assert_eq!(
            super::render("tabs", &result),
            " 0 [electron] ♪ Music https://www.youtube.com/watch?v=x\n\
             *1 [electron] Search https://www.google.com/\n"
        );
    }

    #[test]
    fn panes_name_the_background_tab_making_sound_and_where_the_pane_is() {
        let entry = |audible: [bool; 2]| {
            json!({ "pane": "%205", "status": { "tabs": { "tabs": [
                { "index": 0, "active": false, "audible": audible[0] },
                { "index": 1, "active": true, "audible": audible[1] },
            ] } } })
        };
        assert_eq!(
            super::sound_marker(&entry([true, false]), Some("main:3")),
            " ♪tab0@main:3"
        );
        assert_eq!(
            super::sound_marker(&entry([false, true]), Some("main:3")),
            " ♪@main:3"
        );
        assert_eq!(super::sound_marker(&entry([false, true]), None), " ♪");
        assert_eq!(
            super::sound_marker(&entry([false, false]), Some("main:3")),
            ""
        );
    }

    fn status(browser: &str, url: &str) -> serde_json::Value {
        json!({ "browser": browser, "tabs": { "tabs": [
            { "active": false, "title": "other", "url": "https://other.test/" },
            { "active": true, "title": "Page", "url": url },
        ] } })
    }

    #[test]
    fn devtools_targets_are_chrome_panes_showing_a_page() {
        let nearby = vec!["%1".to_string()];
        let target =
            super::inspect_target("%1".into(), &status("chrome", "https://a.test/"), &nearby)
                .expect("a chrome pane is a target");
        assert_eq!(target.title, "Page");
        assert_eq!(target.url, "https://a.test/");
        assert!(target.nearby);
        let far = super::inspect_target("%2".into(), &status("chrome", "https://b.test/"), &nearby)
            .expect("a chrome pane elsewhere is a target too");
        assert!(!far.nearby);
        // Electron panes have no DevTools page to open.
        assert!(super::inspect_target(
            "%3".into(),
            &status("electron", "https://c.test/"),
            &nearby
        )
        .is_none());
        // Nor is a DevTools pane itself something to inspect.
        let devtools =
            "http://127.0.0.1:62052/devtools/inspector.html?ws=127.0.0.1:62052/devtools/page/X";
        assert!(super::inspect_target("%4".into(), &status("chrome", devtools), &nearby).is_none());
    }

    /// The tab's engine decides, not the pane's: a tab moved to Chrome with the engine badge in a
    /// pane started on Electron was never offered, and a tab moved back off Chrome still was.
    #[test]
    fn devtools_targets_follow_the_active_tabs_engine() {
        let nearby = Vec::new();
        let tabbed = |browser: &str, engine: &str| {
            json!({ "browser": browser, "tabs": { "tabs": [
                { "active": true, "title": "Page", "url": "https://a.test/", "engine": engine },
            ] } })
        };
        assert!(
            super::inspect_target("%1".into(), &tabbed("electron", "chrome"), &nearby).is_some()
        );
        assert!(
            super::inspect_target("%2".into(), &tabbed("chrome", "electron"), &nearby).is_none()
        );
        // WebKit opens Safari's Web Inspector, so it is a target as well.
        assert!(
            super::inspect_target("%3".into(), &tabbed("electron", "webkit"), &nearby).is_some()
        );
    }

    /// Outside tmux there is no window to scope to, and the lookup must not shell
    /// out or panic — resolution just falls back to the ambiguity error.
    #[test]
    fn scoping_needs_a_tmux_pane() {
        let saved = std::env::var("TMUX_PANE").ok();
        std::env::remove_var("TMUX_PANE");
        assert!(super::panes_in_our_window().is_empty());
        if let Some(value) = saved {
            std::env::set_var("TMUX_PANE", value);
        }
    }

    /// A request still in flight has no status. Rendering its `null` as a number would
    /// print `0`, which reads as a real (and alarming) status code.
    #[test]
    fn pending_requests_render_without_a_status_code() {
        let result = serde_json::json!({
            "requests": [
                { "method": "GET", "url": "https://example.com/a.js", "statusCode": 200,
                  "fromCache": true },
                { "method": "POST", "url": "https://example.com/api", "statusCode": null,
                  "fromCache": false },
            ]
        });
        let rendered = super::render("network", &result);
        assert!(
            rendered.contains("GET     200  https://example.com/a.js (cached)"),
            "{rendered}"
        );
        assert!(
            rendered.contains("POST    -    https://example.com/api"),
            "{rendered}"
        );
    }

    /// `--send` says where the pick went — or why it went nowhere, which is the line a user
    /// with no agent pane needs to see rather than a silent success.
    #[test]
    fn inspect_send_reports_the_destination_or_the_reason() {
        let picked = serde_json::json!({ "selector": "h1", "tag": "h1", "url": "https://a.test/" });
        assert_eq!(
            super::render("inspect-element", &picked),
            "h1  h1  https://a.test/\n"
        );
        let mut sent = picked.clone();
        sent["sent"] = serde_json::json!({ "ok": true, "agent": "claude", "pane": "%2",
                                           "screenshot": "/c/handoff/x-element.png" });
        let rendered = super::render("inspect-element", &sent);
        assert!(rendered.contains("sent to claude %2\n"), "{rendered}");
        assert!(
            rendered.contains("screenshot: /c/handoff/x-element.png\n"),
            "{rendered}"
        );
        let mut refused = picked;
        refused["sent"] = serde_json::json!({ "ok": false,
                                              "reason": "no coding agent pane in this tmux window" });
        assert!(super::render("inspect-element", &refused)
            .contains("not sent: no coding agent pane in this tmux window\n"));
    }

    /// A stopped recording prints the summary that was pasted, then where it went.
    #[test]
    fn record_stop_prints_the_timeline_and_the_destination() {
        let stopped = serde_json::json!({ "ok": true, "summary": "tweb recording: /r/timeline.md\n1.0s\n",
            "sent": { "ok": false, "reason": "no coding agent pane in this tmux window" } });
        assert_eq!(
            super::render("record-stop", &stopped),
            "tweb recording: /r/timeline.md\n1.0s\nnot sent: no coding agent pane in this tmux window\n"
        );
        assert_eq!(
            super::render("record-stop", &serde_json::json!({ "ok": false })),
            "not recording\n"
        );
        assert_eq!(
            super::render(
                "record-start",
                &serde_json::json!({ "recording": true, "directory": "/r" })
            ),
            "recording to /r\n"
        );
        let limited = serde_json::json!({ "recording": true, "directory": "/r",
            "unavailable": ["failed requests (this engine cannot see a page's requests)"] });
        assert_eq!(
            super::render("record-start", &limited),
            "recording to /r\nnot recorded on this engine: failed requests (this engine cannot see a page's requests)\n"
        );
    }

    /// `undefined` used to come back as `{}` — the engine's `{ value: undefined }` loses its key
    /// in JSON — so "no value" read as an empty object. It prints nothing now, and `null` in JSON.
    #[test]
    fn eval_undefined_is_not_an_empty_object() {
        let result = serde_json::json!({});
        assert_eq!(super::render("eval", &result), "");
        assert_eq!(super::render_json("eval", &result), "null");
    }

    /// `--json` is what a script parses, so it carries the type: the string "true" and the
    /// boolean true were both printed as `true`.
    #[test]
    fn eval_json_keeps_the_type() {
        let text = serde_json::json!({ "value": "true" });
        let boolean = serde_json::json!({ "value": true });
        assert_eq!(super::render_json("eval", &text), "\"true\"");
        assert_eq!(super::render_json("eval", &boolean), "true");
        assert_eq!(
            super::render_json("eval", &serde_json::json!({ "value": "abc" })),
            "\"abc\""
        );
        // The human form stays as it was: strings bare, everything else as JSON.
        assert_eq!(super::render("eval", &text), "true\n");
        assert_eq!(
            super::render("eval", &serde_json::json!({ "value": { "a": 1 } })),
            "{\"a\":1}\n"
        );
    }

    /// The socket read used to give up at a fixed 60s, so `tweb wait --timeout 90000` was cut
    /// off by the CLI before the engine could report either outcome.
    #[test]
    fn a_long_wait_outlasts_the_default_read_timeout() {
        let params = serde_json::json!({ "selector": "#x", "timeout": 90_000 });
        assert!(super::read_timeout("wait", &params) > std::time::Duration::from_secs(90));
        assert_eq!(
            super::read_timeout("eval", &serde_json::json!({})),
            super::READ_TIMEOUT
        );
        let short = serde_json::json!({ "selector": "#x", "timeout": 1000 });
        assert_eq!(super::read_timeout("wait", &short), super::READ_TIMEOUT);
    }

    /// A page exception reaches the engine as an error reply, and that has to become a failed
    /// command (non-zero exit, message on stderr) rather than printed output.
    #[test]
    fn an_error_reply_is_a_failed_call() {
        use std::io::{BufRead, BufReader, Write};
        let dir = std::env::temp_dir().join(format!("tweb-agent-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).expect("dir");
        let socket = dir.join("agent.sock");
        let _ = std::fs::remove_file(&socket);
        let listener = std::os::unix::net::UnixListener::bind(&socket).expect("bind");
        let server = std::thread::spawn(move || {
            let (stream, _) = listener.accept().expect("accept");
            let mut line = String::new();
            BufReader::new(stream.try_clone().expect("clone"))
                .read_line(&mut line)
                .expect("read");
            let mut writer = stream;
            writeln!(
                writer,
                "{}",
                serde_json::json!({ "id": 1, "error": "TypeError: Cannot read properties of undefined (reading 'click')" })
            )
            .expect("write");
        });
        let error = super::call(
            &socket,
            "eval",
            serde_json::json!({ "script": "[][0].click()" }),
        )
        .expect_err("a page exception must fail the call");
        assert!(error.to_string().contains("TypeError"), "{error}");
        server.join().expect("server");
        let _ = std::fs::remove_dir_all(&dir);
    }

    // A 1x1 PNG, as `Buffer.toString("base64")` writes it.
    const PNG: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

    #[test]
    fn decode_base64_reads_padded_and_unpadded() {
        assert_eq!(super::decode_base64("aGk=").unwrap(), b"hi");
        assert_eq!(super::decode_base64("aGk").unwrap(), b"hi");
        assert_eq!(
            super::decode_base64("aGVsbG8gd29ybGQ=").unwrap(),
            b"hello world"
        );
        assert!(super::decode_base64("a$==").is_err());
        let png = super::decode_base64(PNG).unwrap();
        assert_eq!(super::png_size(&png), Some((1, 1)));
    }

    #[test]
    fn a_remote_pane_is_asked_for_bytes_and_the_file_is_written_here() {
        let dir = std::env::temp_dir().join(format!("tweb-remote-out-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let shot = dir.join("s.png").to_string_lossy().into_owned();

        let mut params = json!({ "path": shot });
        assert_eq!(
            super::take_output_path("screenshot", &mut params),
            Some(shot.clone())
        );
        assert_eq!(
            params,
            json!({}),
            "the engine must not get a path on its own disk"
        );
        let mut result = json!({ "png": PNG });
        super::keep_output_here("screenshot", &shot, &mut result).unwrap();
        assert_eq!(result["path"], json!(shot));
        assert_eq!(result["size"], json!({ "width": 1, "height": 1 }));
        assert!(result.get("png").is_none());
        assert_eq!(std::fs::read(&shot).unwrap()[..4], *b"\x89PNG");

        let cap = dir.join("c.png").to_string_lossy().into_owned();
        let mut result = json!({ "console": [], "screenshot": { "png": PNG } });
        super::keep_output_here("capture", &cap, &mut result).unwrap();
        assert_eq!(result["screenshot"]["path"], json!(cap));

        let pdf = dir.join("p.pdf").to_string_lossy().into_owned();
        let mut result = json!({ "pdf": "JVBERg==" });
        super::keep_output_here("pdf", &pdf, &mut result).unwrap();
        assert_eq!(result["size"], json!(4));
        assert_eq!(std::fs::read(&pdf).unwrap(), b"%PDF");

        // Commands that write nothing keep their parameters.
        let mut params = json!({ "path": "x" });
        assert_eq!(super::take_output_path("text", &mut params), None);
        assert_eq!(params, json!({ "path": "x" }));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
