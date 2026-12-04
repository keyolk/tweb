//! `tweb watch` — look at the page an agent drives in a tweb pane somewhere else, and take the
//! input when a person has to (a sign-in, a confirmation).
//!
//! The watched pane may be on a warren workspace that nobody is attached to. Its own terminal
//! output is escape sequences placed for its own tty, behind however many tmux servers sit
//! between it and a screen, so this does not relay that. It asks the pane's engine for the page
//! instead — PNG frames of the active tab, over the pane's agent socket (`watch`, electron
//! `watch-stream.cjs`) — and draws them here with this terminal's own rules. Whatever tmux this
//! runs in only ever sees one image placed in its own pane.
//!
//! Two processes, so the link can be any command that runs one on the other machine:
//!
//! ```text
//! tweb watch (here)  ──stdin/stdout──  tweb __watch-relay (there)  ──agent socket──  engine
//! ```
//!
//! The relay copies lines both ways and exits when this side stops sending its heartbeat. A warren
//! gateway does not end a command when the laptop leaves, so EOF alone would leave a relay holding
//! the pane's surface open forever.

use std::io::{BufRead, BufReader, Read, Write};
use std::os::unix::io::AsRawFd;
use std::os::unix::net::UnixStream;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc;
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use anyhow::{bail, Context, Result};
use serde_json::{json, Value};

/// How often the viewer tells the relay it is still there.
const HEARTBEAT: Duration = Duration::from_secs(10);
/// How long the relay waits for a heartbeat before it ends the watch.
const RELAY_SILENCE: Duration = Duration::from_secs(30);
/// The bytes of base64 in one Kitty escape; more go as `m=1` continuations.
const CHUNK: usize = 4096;
/// Ctrl-] gives the input back to the agent, as it leaves telnet: a key no page binds.
const RELEASE_KEY: u8 = 0x1d;

// --- relay (the machine the pane is on) -------------------------------------------------------

/// `tweb __watch-relay`: one agent-socket connection for a `tweb watch` on another machine.
pub fn relay(pane: Option<&str>) -> Result<()> {
    let socket = crate::agent::resolve_socket(pane)?;
    let stream = UnixStream::connect(&socket)
        .with_context(|| format!("cannot reach browser pane at {}", socket.display()))?;
    let mut to_pane = stream.try_clone()?;
    let last_heard = Arc::new(AtomicU64::new(now_ms()));

    // Pane -> viewer. The pane closing the socket ends the relay.
    let mut from_pane = stream;
    std::thread::spawn(move || {
        let mut stdout = std::io::stdout().lock();
        // ok: a closed stdout means the viewer is gone, which the exit below handles either way.
        let _ = std::io::copy(&mut from_pane, &mut stdout);
        std::process::exit(0);
    });

    // A viewer that vanished without closing the link (a laptop that slept) stops the heartbeat.
    let heard = last_heard.clone();
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_secs(1));
        if now_ms().saturating_sub(heard.load(Ordering::Relaxed)) > RELAY_SILENCE.as_millis() as u64
        {
            eprintln!("tweb: watch relay: no heartbeat for {RELAY_SILENCE:?}, ending the watch");
            std::process::exit(0);
        }
    });

    // Viewer -> pane, minus the heartbeats, which are for this process.
    for line in std::io::stdin().lock().lines() {
        let line = line?;
        last_heard.store(now_ms(), Ordering::Relaxed);
        if is_heartbeat(&line) {
            continue;
        }
        to_pane.write_all(line.as_bytes())?;
        to_pane.write_all(b"\n")?;
        to_pane.flush()?;
    }
    Ok(())
}

fn is_heartbeat(line: &str) -> bool {
    serde_json::from_str::<Value>(line)
        .ok()
        .and_then(|value| value.get("method")?.as_str().map(|m| m == "ping"))
        .unwrap_or(false)
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_millis() as u64)
}

// --- viewer (here) -----------------------------------------------------------------------------

/// Where the watched pane is.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Target {
    /// A warren workspace, reached with `warren ssh`.
    Workspace(String),
    /// Any command that runs a program on the pane's machine, e.g. `ssh devbox`.
    Via(String),
    /// This machine.
    Local,
}

impl Target {
    fn describe(&self) -> String {
        match self {
            Self::Workspace(name) => name.clone(),
            Self::Via(command) => command.clone(),
            Self::Local => "this machine".to_string(),
        }
    }
}

/// The relay command line for a target, as `sh -c` text for the remote cases.
fn relay_command(target: &Target, pane: Option<&str>) -> Result<Command> {
    let pane_arg = pane
        .map(|pane| format!(" --pane {}", shell_quote(pane)))
        .unwrap_or_default();
    Ok(match target {
        Target::Local => {
            let mut command = Command::new(std::env::current_exe()?);
            command.arg("__watch-relay");
            if let Some(pane) = pane {
                command.args(["--pane", pane]);
            }
            command
        }
        // `--no-companions`: the viewer is usually run in tmux, where a `warren ssh` command
        // would start the companions too and contend with the person's own login for their lock.
        //
        // The remote command goes as one string. `warren ssh` joins everything after `--` with
        // spaces and hands it to the workspace's `bash -lc`, so the remote shell parses it once:
        // `warren ssh ws -- printf '[%s]' "a b"` prints `[a][b]`. A nested `sh -lc "<cmd>"`
        // therefore ran only `tweb` with the rest as positional parameters.
        Target::Workspace(name) => {
            let mut command = Command::new("warren");
            command.args(["ssh", "--no-companions", name, "--"]);
            command.arg(format!("tweb __watch-relay{pane_arg}"));
            command
        }
        Target::Via(via) => {
            let mut command = Command::new("sh");
            command.arg("-c");
            command.arg(format!("{via} tweb __watch-relay{pane_arg}"));
            command
        }
    })
}

fn shell_quote(text: &str) -> String {
    format!("'{}'", text.replace('\'', "'\\''"))
}

/// Where the page goes in this pane, in cells: the largest box with the frame's aspect that fits
/// above the status row, centred.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Placement {
    col: u16,
    cols: u16,
    rows: u16,
}

fn placement(frame: (u32, u32), grid: (u16, u16), pixels: (u16, u16)) -> Placement {
    let (cols, rows) = (grid.0.max(1), grid.1.saturating_sub(1).max(1));
    let cell_w = f64::from(pixels.0.max(1)) / f64::from(grid.0.max(1));
    let cell_h = f64::from(pixels.1.max(1)) / f64::from(grid.1.max(1));
    let (area_w, area_h) = (f64::from(cols) * cell_w, f64::from(rows) * cell_h);
    let (w, h) = (f64::from(frame.0.max(1)), f64::from(frame.1.max(1)));
    let scale = (area_w / w).min(area_h / h);
    let used_cols = ((w * scale / cell_w).round() as u16).clamp(1, cols);
    let used_rows = ((h * scale / cell_h).round() as u16).clamp(1, rows);
    Placement {
        col: (cols - used_cols) / 2,
        cols: used_cols,
        rows: used_rows,
    }
}

/// The Kitty escapes that put a PNG (already base64) at the cursor, replacing the last one.
fn kitty_image(id: u32, png_base64: &str, place: Placement) -> Vec<String> {
    let mut commands = Vec::new();
    let mut offset = 0;
    while offset < png_base64.len() || commands.is_empty() {
        let end = (offset + CHUNK).min(png_base64.len());
        let more = u8::from(end < png_base64.len());
        let chunk = &png_base64[offset..end];
        commands.push(if offset == 0 {
            format!(
                "\x1b_Ga=T,f=100,t=d,i={id},p=1,q=2,C=1,c={},r={},m={more};{chunk}\x1b\\",
                place.cols, place.rows
            )
        } else {
            format!("\x1b_Gm={more};{chunk}\x1b\\")
        });
        offset = end;
    }
    commands
}

/// What the person's keys and mouse mean while they hold control.
#[derive(Debug, Clone, PartialEq)]
enum Input {
    Text(String),
    Key(&'static str, Vec<&'static str>),
    Click { col: u16, row: u16 },
    Wheel { col: u16, row: u16, down: bool },
    Release,
}

/// Terminal input bytes, as page input. Unknown sequences are dropped rather than typed.
fn parse_input(bytes: &[u8]) -> Vec<Input> {
    let mut out = Vec::new();
    let mut text = String::new();
    let flush = |text: &mut String, out: &mut Vec<Input>| {
        if !text.is_empty() {
            out.push(Input::Text(std::mem::take(text)));
        }
    };
    let mut i = 0;
    while i < bytes.len() {
        let byte = bytes[i];
        if byte == RELEASE_KEY {
            flush(&mut text, &mut out);
            out.push(Input::Release);
            i += 1;
            continue;
        }
        if byte == 0x1b {
            flush(&mut text, &mut out);
            let (input, used) = parse_escape(&bytes[i..]);
            out.extend(input);
            i += used;
            continue;
        }
        let named = match byte {
            b'\r' | b'\n' => Some("Enter"),
            b'\t' => Some("Tab"),
            0x7f | 0x08 => Some("Backspace"),
            _ => None,
        };
        if let Some(key) = named {
            flush(&mut text, &mut out);
            out.push(Input::Key(key, Vec::new()));
            i += 1;
            continue;
        }
        if (0x01..=0x1a).contains(&byte) {
            flush(&mut text, &mut out);
            out.push(Input::Key(LETTERS[usize::from(byte - 1)], vec!["control"]));
            i += 1;
            continue;
        }
        // A UTF-8 character: its length comes from the lead byte.
        let len = match byte {
            0x00..=0x7f => 1,
            0xc0..=0xdf => 2,
            0xe0..=0xef => 3,
            _ => 4,
        };
        let end = (i + len).min(bytes.len());
        if let Ok(character) = std::str::from_utf8(&bytes[i..end]) {
            text.push_str(character);
        }
        i = end;
    }
    flush(&mut text, &mut out);
    out
}

const LETTERS: [&str; 26] = [
    "a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k", "l", "m", "n", "o", "p", "q", "r", "s",
    "t", "u", "v", "w", "x", "y", "z",
];

/// One escape sequence at the start of `bytes`: what it means, and how many bytes it was.
fn parse_escape(bytes: &[u8]) -> (Option<Input>, usize) {
    if bytes.len() == 1 {
        return (Some(Input::Key("Escape", Vec::new())), 1);
    }
    let key = |name| Some(Input::Key(name, Vec::new()));
    match bytes[1] {
        b'[' if bytes.get(2) == Some(&b'<') => parse_sgr_mouse(bytes),
        b'[' | b'O' => {
            // CSI: parameters, then a final byte in 0x40..=0x7e.
            let Some(end) = bytes[2..].iter().position(|b| (0x40..=0x7e).contains(b)) else {
                return (None, bytes.len());
            };
            let params = &bytes[2..2 + end];
            let input = match (bytes[2 + end], params) {
                (b'A', _) => key("ArrowUp"),
                (b'B', _) => key("ArrowDown"),
                (b'C', _) => key("ArrowRight"),
                (b'D', _) => key("ArrowLeft"),
                (b'H', _) => key("Home"),
                (b'F', _) => key("End"),
                (b'Z', _) => Some(Input::Key("Tab", vec!["shift"])),
                (b'~', b"3") => key("Delete"),
                (b'~', b"5") => key("PageUp"),
                (b'~', b"6") => key("PageDown"),
                (b'~', b"1" | b"7") => key("Home"),
                (b'~', b"4" | b"8") => key("End"),
                _ => None,
            };
            (input, 3 + end)
        }
        // Alt+key arrives as ESC then the key; the page gets the plain key.
        _ => (key("Escape"), 1),
    }
}

/// `ESC [ < button ; col ; row M|m`, 1-based cells.
fn parse_sgr_mouse(bytes: &[u8]) -> (Option<Input>, usize) {
    let Some(end) = bytes[3..].iter().position(|b| *b == b'M' || *b == b'm') else {
        return (None, bytes.len());
    };
    let used = 3 + end + 1;
    let pressed = bytes[3 + end] == b'M';
    let fields: Vec<u16> = std::str::from_utf8(&bytes[3..3 + end])
        .unwrap_or("")
        .split(';')
        .filter_map(|field| field.parse().ok())
        .collect();
    let [button, col, row] = fields[..] else {
        return (None, used);
    };
    let (col, row) = (col.saturating_sub(1), row.saturating_sub(1));
    let input = match button {
        0 if pressed => Some(Input::Click { col, row }),
        64 => Some(Input::Wheel {
            col,
            row,
            down: false,
        }),
        65 => Some(Input::Wheel {
            col,
            row,
            down: true,
        }),
        _ => None,
    };
    (input, used)
}

/// The fraction of the frame a cell's centre is at, or `None` off the frame.
fn frame_fraction(place: Placement, col: u16, row: u16) -> Option<(f64, f64)> {
    if col < place.col || col >= place.col + place.cols || row >= place.rows {
        return None;
    }
    Some((
        (f64::from(col - place.col) + 0.5) / f64::from(place.cols),
        (f64::from(row) + 0.5) / f64::from(place.rows),
    ))
}

/// What a request the viewer sent was, so its reply can be read.
enum Pending {
    Watch,
    Control,
    Input,
}

enum Event {
    Line(Value),
    Closed,
}

struct Viewer {
    stdin: ChildStdin,
    next_id: u64,
    pending: std::collections::HashMap<u64, Pending>,
    token: Option<String>,
    control: bool,
    in_tmux: bool,
    image_id: u32,
    place: Option<Placement>,
    title: String,
    where_: String,
    note: Option<(String, Instant)>,
    frames: u64,
}

impl Viewer {
    fn send(&mut self, method: &str, params: Value, kind: Pending) -> Result<()> {
        self.next_id += 1;
        let id = self.next_id;
        self.pending.insert(id, kind);
        let line = json!({ "id": id, "method": method, "params": params });
        writeln!(self.stdin, "{line}").context("the link to the pane closed")?;
        self.stdin.flush()?;
        Ok(())
    }

    fn heartbeat(&mut self) -> Result<()> {
        writeln!(self.stdin, "{}", json!({ "method": "ping" })).context("the link closed")?;
        self.stdin.flush()?;
        Ok(())
    }

    fn out(&self, sequence: &str) -> String {
        tweb_pane::outer_tmux::passthrough(sequence, self.in_tmux, None)
    }

    fn draw_frame(&mut self, frame: &Value, grid: (u16, u16, u16, u16)) -> Result<()> {
        let (Some(png), Some(width), Some(height)) = (
            frame.get("png").and_then(Value::as_str),
            frame.get("width").and_then(Value::as_u64),
            frame.get("height").and_then(Value::as_u64),
        ) else {
            return Ok(());
        };
        let place = placement(
            (width as u32, height as u32),
            (grid.0, grid.1),
            (grid.2, grid.3),
        );
        let mut buffer = String::new();
        if self.place.is_some_and(|old| old != place) {
            // A smaller placement would leave the old one's edges on screen.
            buffer.push_str("\x1b[H\x1b[J");
        }
        buffer.push_str(&format!("\x1b[1;{}H", place.col + 1));
        for command in kitty_image(self.image_id, png, place) {
            buffer.push_str(&self.out(&command));
        }
        self.place = Some(place);
        self.frames += 1;
        if let Some(title) = frame.get("title").and_then(Value::as_str) {
            self.title = title.to_string();
        }
        let mut stdout = std::io::stdout().lock();
        stdout.write_all(buffer.as_bytes())?;
        stdout.flush()?;
        self.draw_status(grid)
    }

    fn draw_status(&self, grid: (u16, u16, u16, u16)) -> Result<()> {
        let mode = if self.control {
            "CONTROL · keys and clicks go to the page · Ctrl-] gives it back"
        } else {
            "view only · c take control · q quit"
        };
        let note = self
            .note
            .as_ref()
            .filter(|(_, at)| at.elapsed() < Duration::from_secs(6))
            .map(|(text, _)| format!(" · {text}"))
            .unwrap_or_default();
        let line = format!(" {mode} · {} · {}{note}", self.where_, self.title);
        let width = usize::from(grid.0.max(1));
        let line: String = line.chars().take(width).collect();
        let style = if self.control {
            "\x1b[30;43m"
        } else {
            "\x1b[7m"
        };
        let mut stdout = std::io::stdout().lock();
        write!(
            stdout,
            "\x1b[{};1H\x1b[2K{style}{line:<width$}\x1b[0m",
            grid.1
        )?;
        stdout.flush()?;
        Ok(())
    }

    fn set_note(&mut self, text: impl Into<String>) {
        self.note = Some((text.into(), Instant::now()));
    }
}

fn grid() -> (u16, u16, u16, u16) {
    let geometry = tweb_pane::terminal::window_geometry();
    geometry.map_or((80, 24, 640, 384), |geometry| {
        let size = geometry.size;
        (size.cols, size.rows, size.width, size.height)
    })
}

/// `tweb watch`.
pub fn watch(target: Target, pane: Option<&str>, fps: u32) -> Result<()> {
    let mut child: Child = relay_command(&target, pane)?
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .with_context(|| format!("cannot start the relay on {}", target.describe()))?;
    let stdin = child.stdin.take().context("relay stdin")?;
    let stdout = child.stdout.take().context("relay stdout")?;
    let mut stderr = child.stderr.take().context("relay stderr")?;
    let (events, inbox) = mpsc::channel();
    std::thread::spawn(move || {
        for line in BufReader::new(stdout).lines() {
            let Ok(line) = line else { break };
            if let Ok(value) = serde_json::from_str::<Value>(&line) {
                if events.send(Event::Line(value)).is_err() {
                    return;
                }
            }
        }
        // ok: the receiver is gone only when the viewer already ended.
        let _ = events.send(Event::Closed);
    });

    let in_tmux = std::env::var_os("TMUX").is_some();
    let mut viewer = Viewer {
        stdin,
        next_id: 0,
        pending: Default::default(),
        token: None,
        control: false,
        in_tmux,
        image_id: 0x7a00_0000 | (std::process::id() & 0x00ff_ffff),
        place: None,
        title: String::new(),
        where_: target.describe(),
        note: None,
        frames: 0,
    };
    let mut size = grid();
    // The pixels this pane has for the page, so the engine sends no more than can be shown.
    let max = |size: (u16, u16, u16, u16)| {
        let rows = size.1.saturating_sub(1).max(1);
        let height = u32::from(size.3) * u32::from(rows) / u32::from(size.1.max(1));
        (u32::from(size.2), height)
    };
    let (max_width, max_height) = max(size);
    viewer.send(
        "watch",
        json!({ "maxWidth": max_width, "maxHeight": max_height, "fps": fps }),
        Pending::Watch,
    )?;

    let raw = tweb_pane::terminal::RawModeGuard::enter()?;
    let mut stdout = std::io::stdout().lock();
    write!(stdout, "\x1b[?1049h\x1b[?25l\x1b[H\x1b[J")?;
    stdout.flush()?;
    drop(stdout);
    viewer.set_note("connecting…");
    viewer.draw_status(size)?;

    let outcome = run(&mut viewer, &inbox, &mut size);

    // Teardown in reverse, whatever ended the loop.
    let mut stdout = std::io::stdout().lock();
    let delete = format!("\x1b_Ga=d,d=I,i={},q=2\x1b\\", viewer.image_id);
    write!(
        stdout,
        "{}\x1b[?1000l\x1b[?1006l\x1b[?25h\x1b[?1049l",
        viewer.out(&delete)
    )?;
    stdout.flush()?;
    drop(stdout);
    drop(raw);
    // ok: killing a relay that already exited fails harmlessly.
    let _ = child.kill();
    let mut relay_error = String::new();
    // ok: what the relay said is only extra detail for the error below.
    let _ = stderr.read_to_string(&mut relay_error);
    // ok: reaping; the exit status adds nothing to what the outcome says.
    let _ = child.wait();
    match outcome {
        Ok(()) => Ok(()),
        Err(err) => {
            let detail = relay_error.trim();
            if detail.is_empty() {
                Err(err)
            } else {
                Err(err.context(detail.to_string()))
            }
        }
    }
}

fn run(
    viewer: &mut Viewer,
    inbox: &mpsc::Receiver<Event>,
    size: &mut (u16, u16, u16, u16),
) -> Result<()> {
    let mut last_beat = Instant::now();
    let mut last_size_check = Instant::now();
    let fd = std::io::stdin().as_raw_fd();
    let mut buffer = [0u8; 4096];
    loop {
        // Newest frame only: frames that queued behind a slow terminal are skipped.
        let mut frame = None;
        loop {
            match inbox.try_recv() {
                Ok(Event::Line(value)) => {
                    if value.get("event").and_then(Value::as_str) == Some("frame") {
                        frame = Some(value);
                    } else {
                        handle_line(viewer, &value, *size)?;
                    }
                }
                Ok(Event::Closed) => bail!("the watched pane closed the link"),
                Err(mpsc::TryRecvError::Empty) => break,
                Err(mpsc::TryRecvError::Disconnected) => bail!("the link to the pane closed"),
            }
        }
        if let Some(frame) = frame {
            viewer.draw_frame(&frame, *size)?;
        }
        if last_beat.elapsed() >= HEARTBEAT {
            viewer.heartbeat()?;
            last_beat = Instant::now();
        }
        if last_size_check.elapsed() >= Duration::from_secs(1) {
            last_size_check = Instant::now();
            let now = grid();
            if now != *size {
                *size = now;
                viewer.place = None;
                let mut stdout = std::io::stdout().lock();
                write!(stdout, "\x1b[H\x1b[J")?;
                stdout.flush()?;
                viewer.draw_status(*size)?;
            }
        }

        let mut poll = libc::pollfd {
            fd,
            events: libc::POLLIN,
            revents: 0,
        };
        // SAFETY: one valid pollfd for the duration of the call.
        let ready = unsafe { libc::poll(&mut poll, 1, 40) };
        if ready <= 0 || poll.revents & libc::POLLIN == 0 {
            continue;
        }
        let count = std::io::stdin().lock().read(&mut buffer)?;
        if count == 0 {
            return Ok(());
        }
        let bytes = &buffer[..count];
        if !viewer.control {
            match bytes {
                b"q" | b"\x03" => return Ok(()),
                b"c" => {
                    if let Some(token) = viewer.token.clone() {
                        viewer.send(
                            "watch-control",
                            json!({ "token": token, "take": true }),
                            Pending::Control,
                        )?;
                    }
                }
                _ => {}
            }
            continue;
        }
        let token = viewer.token.clone().unwrap_or_default();
        for input in parse_input(bytes) {
            let params = match input {
                // View mode starts here, not when the engine's `control` event comes back. Across a
                // warren link that answer took over 1.5s, and a `q` typed in between went to the
                // page as a letter instead of closing the viewer. Whatever followed `^]` in the same
                // read was typed for view mode too, so none of it is sent.
                Input::Release => {
                    viewer.send(
                        "watch-control",
                        json!({ "token": token, "take": false }),
                        Pending::Control,
                    )?;
                    set_control(viewer, false)?;
                    viewer.set_note("giving the input back");
                    viewer.draw_status(*size)?;
                    break;
                }
                Input::Text(text) => json!({ "token": token, "kind": "text", "text": text }),
                Input::Key(key, modifiers) => {
                    json!({ "token": token, "kind": "key", "key": key, "modifiers": modifiers })
                }
                Input::Click { col, row } | Input::Wheel { col, row, .. } => {
                    let Some(place) = viewer.place else { continue };
                    let Some((fx, fy)) = frame_fraction(place, col, row) else {
                        continue;
                    };
                    match input {
                        Input::Wheel { down, .. } => json!({
                            "token": token, "kind": "wheel", "fx": fx, "fy": fy,
                            "deltaY": if down { -120 } else { 120 },
                        }),
                        _ => json!({ "token": token, "kind": "click", "fx": fx, "fy": fy }),
                    }
                }
            };
            viewer.send("watch-input", params, Pending::Input)?;
        }
    }
}

fn handle_line(viewer: &mut Viewer, value: &Value, size: (u16, u16, u16, u16)) -> Result<()> {
    if value.get("event").and_then(Value::as_str) == Some("control") {
        let mine = value.get("mine").and_then(Value::as_bool).unwrap_or(false);
        set_control(viewer, mine)?;
        let holder = value
            .get("holder")
            .and_then(Value::as_str)
            .unwrap_or("agent");
        viewer.set_note(if mine {
            "you have the input; the agent waits".to_string()
        } else if holder == "person" {
            "another watcher has the input".to_string()
        } else {
            "the agent has the input again".to_string()
        });
        return viewer.draw_status(size);
    }
    let Some(id) = value.get("id").and_then(Value::as_u64) else {
        return Ok(());
    };
    let Some(kind) = viewer.pending.remove(&id) else {
        return Ok(());
    };
    if let Some(error) = value.get("error").and_then(Value::as_str) {
        match kind {
            Pending::Watch => bail!("{}", watch_refused(error)),
            Pending::Control | Pending::Input => viewer.set_note(error.to_string()),
        }
        return viewer.draw_status(size);
    }
    if let Pending::Watch = kind {
        let result = value.get("result").cloned().unwrap_or(Value::Null);
        viewer.token = result
            .get("token")
            .and_then(Value::as_str)
            .map(str::to_string);
        if let Some(title) = result.get("title").and_then(Value::as_str) {
            viewer.title = title.to_string();
        }
        let pane = result.get("pane").and_then(Value::as_str).unwrap_or("?");
        viewer.where_ = format!("{pane} on {}", viewer.where_);
        viewer.set_note("watching");
        viewer.draw_status(size)?;
    }
    Ok(())
}

fn set_control(viewer: &mut Viewer, control: bool) -> Result<()> {
    viewer.control = control;
    // Mouse reports only while the clicks go somewhere; in view mode tmux keeps its own mouse.
    let mut stdout = std::io::stdout().lock();
    stdout.write_all(if control {
        b"\x1b[?1000h\x1b[?1006h"
    } else {
        b"\x1b[?1000l\x1b[?1006l"
    })?;
    stdout.flush()?;
    Ok(())
}

/// The engine's answer to `watch`, in terms of what to do about it.
fn watch_refused(error: &str) -> String {
    if error.contains("unknown") {
        format!(
            "the tweb running that pane does not know `watch` ({error}); update tweb there \
             (`make install` in its checkout) and reopen the pane"
        )
    } else {
        error.to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_frame_fills_the_pane_above_the_status_row_keeping_its_aspect() {
        // 100x40 cells of 10x20px: 39 rows, 1000x780px, above the status row. A 16:10 frame is limited by
        // the width: 1000x625px, 100 cols by 31 rows.
        let place = placement((1600, 1000), (100, 40), (1000, 800));
        assert_eq!((place.col, place.cols, place.rows), (0, 100, 31));
        // A tall frame is limited by the height instead, and centred: 487x780px.
        let tall = placement((1000, 1600), (100, 40), (1000, 800));
        assert_eq!((tall.col, tall.cols, tall.rows), (25, 49, 39));
    }

    #[test]
    fn a_big_image_goes_in_chunks_and_only_the_first_carries_the_placement() {
        let payload = "A".repeat(CHUNK * 2 + 10);
        let place = Placement {
            col: 0,
            cols: 10,
            rows: 5,
        };
        let commands = kitty_image(7, &payload, place);
        assert_eq!(commands.len(), 3);
        assert!(commands[0].starts_with("\x1b_Ga=T,f=100,t=d,i=7,p=1,q=2,C=1,c=10,r=5,m=1;"));
        assert!(commands[1].starts_with("\x1b_Gm=1;"));
        assert!(commands[2].starts_with("\x1b_Gm=0;"));
    }

    #[test]
    fn typed_text_named_keys_and_control_keys_are_told_apart() {
        assert_eq!(
            parse_input("hi 한\r".as_bytes()),
            vec![Input::Text("hi 한".into()), Input::Key("Enter", vec![])]
        );
        assert_eq!(parse_input(b"\x7f"), vec![Input::Key("Backspace", vec![])]);
        assert_eq!(parse_input(b"\x01"), vec![Input::Key("a", vec!["control"])]);
        assert_eq!(
            parse_input(b"\x1b[A\x1b[6~\x1b"),
            vec![
                Input::Key("ArrowUp", vec![]),
                Input::Key("PageDown", vec![]),
                Input::Key("Escape", vec![]),
            ]
        );
    }

    #[test]
    fn the_release_key_is_never_sent_to_the_page() {
        assert_eq!(
            parse_input(b"ab\x1dcd"),
            vec![
                Input::Text("ab".into()),
                Input::Release,
                Input::Text("cd".into())
            ]
        );
    }

    #[test]
    fn a_click_and_the_wheel_arrive_in_zero_based_cells() {
        assert_eq!(
            parse_input(b"\x1b[<0;11;6M"),
            vec![Input::Click { col: 10, row: 5 }]
        );
        // The release of the same click is not a second click.
        assert_eq!(parse_input(b"\x1b[<0;11;6m"), vec![]);
        assert_eq!(
            parse_input(b"\x1b[<65;3;4M"),
            vec![Input::Wheel {
                col: 2,
                row: 3,
                down: true
            }]
        );
    }

    #[test]
    fn a_cell_maps_to_the_fraction_of_the_frame_under_it() {
        let place = Placement {
            col: 10,
            cols: 20,
            rows: 10,
        };
        assert_eq!(frame_fraction(place, 10, 0), Some((0.025, 0.05)));
        assert_eq!(frame_fraction(place, 29, 9), Some((0.975, 0.95)));
        // Beside the frame, or on the status row: nothing to click.
        assert_eq!(frame_fraction(place, 9, 0), None);
        assert_eq!(frame_fraction(place, 10, 10), None);
    }

    #[test]
    fn heartbeats_stay_in_the_relay() {
        assert!(is_heartbeat(r#"{"method":"ping"}"#));
        assert!(!is_heartbeat(
            r#"{"id":2,"method":"watch-input","params":{}}"#
        ));
        assert!(!is_heartbeat("not json"));
    }

    #[test]
    fn a_workspace_is_reached_through_warren_without_its_companions() {
        let command = relay_command(&Target::Workspace("default".into()), Some("%3")).unwrap();
        let args: Vec<String> = command
            .get_args()
            .map(|arg| arg.to_string_lossy().into_owned())
            .collect();
        assert_eq!(command.get_program(), "warren");
        assert_eq!(
            args,
            [
                "ssh",
                "--no-companions",
                "default",
                "--",
                "tweb __watch-relay --pane '%3'"
            ]
        );
    }

    #[test]
    fn an_older_engine_is_reported_as_one_to_update() {
        assert!(watch_refused("unknown agent command: watch").contains("update tweb there"));
        assert_eq!(watch_refused("no active tab"), "no active tab");
    }
}
