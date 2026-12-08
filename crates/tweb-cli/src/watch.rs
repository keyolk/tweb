//! `tweb watch` — look at the page an agent drives in a tweb pane somewhere else, and take the
//! input when a person has to (a sign-in, a confirmation).
//!
//! The watched pane may be on a machine that nobody is attached to. Its own terminal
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
//! The relay copies lines both ways and exits when this side stops sending its heartbeat. A
//! transport can leave a remote command running after the client disconnects, so EOF alone would
//! leave a relay holding the pane's surface open forever.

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
/// How often the viewer asks tmux where the pane is and who shows it: one chained tmux call
/// (`visibility::probe_args`), so a window switch clears the image within this.
const PLACE_CHECK: Duration = Duration::from_millis(300);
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
        // ok: a closed stdout means the viewer is gone, which the exit below handles either way.
        let _ = pump(&mut from_pane, &mut std::io::stdout().lock());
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

/// Copies what arrives on to `to` as it arrives. Not `std::io::copy`: on Linux it splices a socket
/// into a pipe, and on a warren workspace that held a frame in the relay until the next input line
/// went the other way, 0.4 to 1.9 seconds after the engine sent it (a reader on the socket itself
/// had it within 2ms).
fn pump(from: &mut impl Read, to: &mut impl Write) -> std::io::Result<()> {
    let mut buffer = vec![0u8; 256 * 1024];
    loop {
        let count = match from.read(&mut buffer) {
            Ok(0) => return Ok(()),
            Ok(count) => count,
            Err(err) if err.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(err) => return Err(err),
        };
        to.write_all(&buffer[..count])?;
        to.flush()?;
    }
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
    /// An SSH destination, including aliases defined in SSH config.
    Ssh(String),
    /// A command prefix that accepts one shell command and connects its stdin/stdout.
    Via(String),
    /// This machine.
    Local,
}

impl Target {
    fn describe(&self) -> String {
        match self {
            Self::Ssh(host) => host.clone(),
            Self::Via(command) => command.clone(),
            Self::Local => "this machine".to_string(),
        }
    }
}

/// The relay command line for a target.
fn relay_command(target: &Target, pane: Option<&str>) -> Result<Command> {
    remote_tweb(target, "__watch-relay", pane)
}

/// `tweb <subcommand> [--pane P]` run on the target's machine, with stdin and stdout as the link.
/// `web.session.carry` (carry.rs) rides the same transport.
pub(crate) fn remote_tweb(
    target: &Target,
    subcommand: &str,
    pane: Option<&str>,
) -> Result<Command> {
    let mut remote = format!("tweb {subcommand}");
    if let Some(pane) = pane {
        remote.push_str(" --pane ");
        remote.push_str(&shell_quote(pane));
    }
    Ok(match target {
        Target::Local => {
            let mut command = Command::new(std::env::current_exe()?);
            command.arg(subcommand);
            if let Some(pane) = pane {
                command.args(["--pane", pane]);
            }
            command
        }
        Target::Ssh(host) => {
            let mut command = Command::new("ssh");
            command.args(["-T", "--", host, &remote]);
            command
        }
        Target::Via(via) => {
            if via.trim().is_empty() {
                bail!("--via needs a command prefix");
            }
            let mut command = Command::new("sh");
            // The local shell parses the user-specified prefix. Only the receiver parses the
            // remote command, so a pane target with spaces or quotes survives both hops.
            // Replace the shell so viewer teardown reaches the transport process.
            command.args(["-c", &format!("exec {via} \"$1\""), "tweb-watch", &remote]);
            command
        }
    })
}

pub(crate) fn shell_quote(text: &str) -> String {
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

/// A patch drawn into image `id` where it changed: a frame edit (`a=f`) of the root frame (`r=1`)
/// at pixel `x`,`y`, overwriting (`X=1`) rather than blending. The placement is untouched, so it
/// needs no cursor, and the image on screen shows the change without being sent again.
fn kitty_patch(id: u32, png_base64: &str, x: u64, y: u64) -> Vec<String> {
    let mut commands = Vec::new();
    let mut offset = 0;
    while offset < png_base64.len() || commands.is_empty() {
        let end = (offset + CHUNK).min(png_base64.len());
        let more = u8::from(end < png_base64.len());
        let chunk = &png_base64[offset..end];
        commands.push(if offset == 0 {
            format!("\x1b_Ga=f,f=100,t=d,i={id},r=1,x={x},y={y},X=1,q=2,m={more};{chunk}\x1b\\")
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
    Click {
        col: u16,
        row: u16,
    },
    Wheel {
        col: u16,
        row: u16,
        down: bool,
    },
    Release,
    /// Keys as the terminal sent them, for the watched pane's own key decoder.
    Raw(Vec<u8>),
}

/// Terminal input bytes while holding control, for an engine that takes raw keys: everything
/// but the mouse and `^]` goes as it came, so the watched pane decodes `f`, `v`, the palette and
/// every other pane key exactly as from its own keyboard. Mouse reports stay ours to translate:
/// they are cells of this pane, which mean nothing in the watched one.
fn control_input(bytes: &[u8]) -> Vec<Input> {
    let mut out = Vec::new();
    let mut raw = Vec::new();
    let flush = |raw: &mut Vec<u8>, out: &mut Vec<Input>| {
        if !raw.is_empty() {
            out.push(Input::Raw(std::mem::take(raw)));
        }
    };
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == RELEASE_KEY {
            flush(&mut raw, &mut out);
            out.push(Input::Release);
            i += 1;
        } else if bytes[i..].starts_with(b"\x1b[<") {
            flush(&mut raw, &mut out);
            let (input, used) = parse_sgr_mouse(&bytes[i..]);
            out.extend(input);
            i += used;
        } else {
            raw.push(bytes[i]);
            i += 1;
        }
    }
    flush(&mut raw, &mut out);
    out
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
    Refresh,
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
    /// This pane's top-left cell on the terminal, under tmux. A passthrough reaches the terminal
    /// with the cursor wherever tmux last left it (often another pane's prompt), so every image
    /// command moves there first, as the engine's frames do.
    origin: Option<(u32, u32)>,
    /// The client ttys that showed this pane at the last probe. tmux stops drawing a pane that is
    /// no longer on screen but leaves a terminal image where it was, so it is deleted on each.
    shown_on: Vec<String>,
    /// The newest frame, drawn again when the pane comes back.
    last_frame: Option<Value>,
    /// tmux says no client shows this pane: frames are kept, not drawn.
    hidden: bool,
    /// Which of `ids()` the next frame does NOT use: the one on screen.
    back: bool,
    /// A digest of the PNG on screen.
    drawn: Option<u64>,
    /// Keys go raw to the watched pane's decoder; false once an older engine refused that.
    raw_keys: bool,
    /// The engine sends patches (it answered `patches: true`) and takes `watch-refresh`.
    patches: bool,
    /// The size of the whole frame on screen, the image patches edit.
    frame_size: Option<(u64, u64)>,
    /// The screen has moved on from `last_frame` (patches drawn or dropped since), so redrawing
    /// that frame alone would show an old page: the engine is asked for a whole one.
    stale: bool,
    /// A `watch-refresh` is out and its whole frame not yet here.
    refreshing: bool,
    /// `TWEB_WATCH_TRACE`: keys read, lines received and draws, each with its time in ms.
    trace: Option<std::fs::File>,
}

fn open_trace() -> Option<std::fs::File> {
    let path = std::env::var_os("TWEB_WATCH_TRACE")?;
    std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .ok()
}

fn trace_line(file: &mut Option<std::fs::File>, text: std::fmt::Arguments) {
    if let Some(file) = file {
        // ok: the trace is for measuring; a full disk must not end the watch.
        let _ = writeln!(file, "{} {text}", now_ms());
    }
}

/// An image command for the terminal from the pane at `origin`, `col` cells in on its first row:
/// the cursor saved, moved there, and restored, all inside the passthrough so they act on the
/// terminal rather than on the pane.
fn anchored(sequence: &str, origin: Option<(u32, u32)>, col: u16, in_tmux: bool) -> String {
    let body = match origin {
        Some((left, top)) if in_tmux => format!(
            "\x1b7\x1b[{};{}H{sequence}\x1b8",
            top + 1,
            left + u32::from(col) + 1
        ),
        _ => sequence.to_string(),
    };
    tweb_pane::outer_tmux::passthrough(&body, in_tmux, None)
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

    /// The two image ids this viewer draws with, in turn.
    fn ids(&self) -> [u32; 2] {
        [self.image_id, self.image_id ^ 0x0100_0000]
    }

    /// Deletes for both ids, for a pane leaving a client or the viewer ending.
    fn delete_all(&self) -> String {
        self.ids().iter().map(|id| kitty_delete(*id)).collect()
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
        if self.hidden {
            return Ok(());
        }
        let place = placement(
            (width as u32, height as u32),
            (grid.0, grid.1),
            (grid.2, grid.3),
        );
        // The engine sends a frame per paint, and a page that repaints without changing (a caret,
        // a hover, a timer) sent the same 1.5MB PNG ten times a second. The terminal is not asked
        // to replace an image with itself.
        let digest = {
            use std::hash::{Hash, Hasher};
            let mut hasher = std::collections::hash_map::DefaultHasher::new();
            png.hash(&mut hasher);
            hasher.finish()
        };
        if self.place == Some(place) && self.drawn == Some(digest) {
            return Ok(());
        }
        self.drawn = Some(digest);
        let mut buffer = String::new();
        if self.place.is_some_and(|old| old != place) {
            // A smaller placement would leave the old one's edges on screen.
            buffer.push_str("\x1b[H\x1b[J");
        }
        buffer.push_str(&format!("\x1b[1;{}H", place.col + 1));
        // Every chunk is anchored: a terminal may place the image at the cursor of the first chunk
        // or of the last, and tmux can move the cursor between two passthroughs.
        // Two ids in turn: the new frame goes in under the id not on screen, and the one on screen
        // is deleted only after it. Re-sending the same id blanks the page in a terminal that drops
        // the old image at the first chunk, for as long as the whole PNG takes to cross tmux.
        let (next, shown) = (
            self.ids()[usize::from(!self.back)],
            self.ids()[usize::from(self.back)],
        );
        for command in kitty_image(next, png, place) {
            buffer.push_str(&anchored(&command, self.origin, place.col, self.in_tmux));
        }
        if self.place.is_some() {
            buffer.push_str(&self.out(&kitty_delete(shown)));
        }
        self.back = !self.back;
        self.place = Some(place);
        self.frame_size = Some((width, height));
        self.frames += 1;
        if let Some(title) = frame.get("title").and_then(Value::as_str) {
            self.title = title.to_string();
        }
        let mut stdout = std::io::stdout().lock();
        stdout.write_all(buffer.as_bytes())?;
        stdout.flush()?;
        self.draw_status(grid)
    }

    /// Draws a patch into the image on screen. One that cannot be (nothing drawn yet, an image of
    /// another size, the pane off screen) leaves the screen behind the page, and a whole frame is
    /// asked for.
    fn draw_patch(&mut self, patch: &Value) -> Result<()> {
        let (Some(png), Some(x), Some(y), Some(width), Some(height)) = (
            patch.get("png").and_then(Value::as_str),
            patch.get("x").and_then(Value::as_u64),
            patch.get("y").and_then(Value::as_u64),
            patch.get("frameWidth").and_then(Value::as_u64),
            patch.get("frameHeight").and_then(Value::as_u64),
        ) else {
            return Ok(());
        };
        self.stale = true;
        // A later whole frame equal to the one before this patch is a change to draw again.
        self.drawn = None;
        if self.hidden {
            return Ok(());
        }
        if self.place.is_none() || self.frame_size != Some((width, height)) {
            return self.request_refresh();
        }
        let shown = self.ids()[usize::from(self.back)];
        let buffer: String = kitty_patch(shown, png, x, y)
            .iter()
            .map(|command| self.out(command))
            .collect();
        let mut stdout = std::io::stdout().lock();
        stdout.write_all(buffer.as_bytes())?;
        stdout.flush()?;
        Ok(())
    }

    fn request_refresh(&mut self) -> Result<()> {
        if !self.patches || self.refreshing {
            return Ok(());
        }
        let Some(token) = self.token.clone() else {
            return Ok(());
        };
        self.refreshing = true;
        self.send("watch-refresh", json!({ "token": token }), Pending::Refresh)
    }

    fn draw_status(&self, grid: (u16, u16, u16, u16)) -> Result<()> {
        let mode = if self.control {
            "CONTROL · keys go to the pane (f, v, palette), clicks to the page · Ctrl-] gives it back"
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

    /// Asks tmux which clients show this pane, deletes the image on each one that stopped, and
    /// says whether the pane just came back. Outside tmux, or when tmux cannot place the pane,
    /// nothing changes.
    fn track_visibility(&mut self) -> bool {
        if !self.in_tmux {
            return false;
        }
        let Some(pane) = std::env::var("TMUX_PANE").ok().filter(|p| !p.is_empty()) else {
            return false;
        };
        let Some(ttys) = tweb_pane::visibility::run_probe(&pane)
            .and_then(|probe| tweb_pane::visibility::visible_ttys(&probe))
        else {
            return false;
        };
        for tty in self.shown_on.iter().filter(|tty| !ttys.contains(tty)) {
            if let Err(error) = delete_on_tty(tty, &self.delete_all()) {
                // A client that detached took its screen, and the image, with it.
                self.note = Some((format!("could not clear {tty}: {error}"), Instant::now()));
            }
        }
        let was_hidden = self.hidden;
        self.hidden = ttys.is_empty();
        self.shown_on = ttys;
        was_hidden && !self.hidden
    }

    fn set_note(&mut self, text: impl Into<String>) {
        self.note = Some((text.into(), Instant::now()));
    }
}

/// The screen this viewer has for the page, for the engine to lay the page out for: the cells above
/// the status row and their pixels. A person who attached is the one looking, so the page takes
/// this shape instead of being shrunk from the agent pane's.
fn view(size: (u16, u16, u16, u16)) -> Value {
    let rows = size.1.saturating_sub(1).max(1);
    let height = u32::from(size.3) * u32::from(rows) / u32::from(size.1.max(1));
    json!({ "cols": size.0, "rows": rows, "width": size.2, "height": height })
}

/// A pane's columns, rows, pixel width and pixel height.
type Cells = (u16, u16, u16, u16);

/// The pane's cells and pixels, and under tmux its top-left cell on the terminal.
fn grid() -> (Cells, Option<(u32, u32)>) {
    let geometry = tweb_pane::terminal::window_geometry();
    geometry.map_or(((80, 24, 640, 384), None), |geometry| {
        let size = geometry.size;
        (
            (size.cols, size.rows, size.width, size.height),
            geometry.origin,
        )
    })
}

/// A Kitty delete written straight to a client tty, past tmux, which no longer forwards anything
/// from a pane that client stopped showing.
fn delete_on_tty(tty: &str, delete: &str) -> std::io::Result<()> {
    tweb_pane::pane_writer::open_tty(tty)?.write_all(delete.as_bytes())
}

fn kitty_delete(id: u32) -> String {
    format!("\x1b_Ga=d,d=I,i={id},q=2\x1b\\")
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
    let mut reader_trace = open_trace();
    std::thread::spawn(move || {
        for line in BufReader::new(stdout).lines() {
            let Ok(line) = line else { break };
            if let Ok(value) = serde_json::from_str::<Value>(&line) {
                if let Some(event) = value.get("event").and_then(Value::as_str) {
                    let ms = value.get("ms").map(Value::to_string).unwrap_or_default();
                    trace_line(
                        &mut reader_trace,
                        format_args!("recv {event} {} {ms}", line.len()),
                    );
                }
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
        // Above every id a pane allocates (`tweb_pane::image_id`, up to 0x7FFF_FFFF), so a viewer
        // never replaces or deletes the page of a tweb pane in the same terminal.
        image_id: 0x8000_0000 | (std::process::id() & 0x00ff_ffff),
        place: None,
        title: String::new(),
        where_: target.describe(),
        note: None,
        frames: 0,
        origin: None,
        shown_on: Vec::new(),
        last_frame: None,
        hidden: false,
        back: false,
        drawn: None,
        raw_keys: true,
        patches: false,
        frame_size: None,
        stale: false,
        refreshing: false,
        trace: open_trace(),
    };
    let (mut size, origin) = grid();
    viewer.origin = origin;
    viewer.track_visibility();
    // The pixels this pane has for the page, so the engine sends no more than can be shown.
    let max = |size: (u16, u16, u16, u16)| {
        let rows = size.1.saturating_sub(1).max(1);
        let height = u32::from(size.3) * u32::from(rows) / u32::from(size.1.max(1));
        (u32::from(size.2), height)
    };
    let (max_width, max_height) = max(size);
    viewer.send(
        "watch",
        json!({
            "maxWidth": max_width, "maxHeight": max_height, "fps": fps, "view": view(size),
            "patches": true,
        }),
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
    let delete = viewer.delete_all();
    write!(
        stdout,
        "{}\x1b[?1000l\x1b[?1006l\x1b[?25h\x1b[?1049l",
        viewer.out(&delete)
    )?;
    stdout.flush()?;
    drop(stdout);
    // The pane's delete reaches only clients still showing it, and only if tmux forwards it
    // before the pane goes; each client the image was placed on gets one directly as well.
    for tty in &viewer.shown_on {
        // ok: a client that detached took its screen, and the image, with it.
        let _ = delete_on_tty(tty, &delete);
    }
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
        // Newest frame only: frames that queued behind a slow terminal are skipped, and so are the
        // patches to them. Patches after the newest frame are drawn over it in order.
        let mut frame = None;
        let mut patches = Vec::new();
        loop {
            match inbox.try_recv() {
                Ok(Event::Line(value)) => match value.get("event").and_then(Value::as_str) {
                    Some("frame") => {
                        frame = Some(value);
                        patches.clear();
                    }
                    Some("patch") => patches.push(value),
                    _ => handle_line(viewer, &value, *size)?,
                },
                Ok(Event::Closed) => bail!("the watched pane closed the link"),
                Err(mpsc::TryRecvError::Empty) => break,
                Err(mpsc::TryRecvError::Disconnected) => bail!("the link to the pane closed"),
            }
        }
        if let Some(frame) = frame {
            let started = Instant::now();
            viewer.draw_frame(&frame, *size)?;
            let took = started.elapsed().as_millis();
            trace_line(&mut viewer.trace, format_args!("drawn frame {took}"));
            viewer.last_frame = Some(frame);
            viewer.stale = false;
            viewer.refreshing = false;
        }
        for patch in &patches {
            let started = Instant::now();
            viewer.draw_patch(patch)?;
            let took = started.elapsed().as_millis();
            trace_line(&mut viewer.trace, format_args!("drawn patch {took}"));
        }
        if last_beat.elapsed() >= HEARTBEAT {
            viewer.heartbeat()?;
            last_beat = Instant::now();
        }
        if last_size_check.elapsed() >= PLACE_CHECK {
            last_size_check = Instant::now();
            let came_back = viewer.track_visibility();
            let (now, origin) = grid();
            if now != *size {
                if let Some(token) = viewer.token.clone() {
                    let rows = now.1.saturating_sub(1).max(1);
                    let max_height = u32::from(now.3) * u32::from(rows) / u32::from(now.1.max(1));
                    viewer.send(
                        "watch-view",
                        json!({
                            "token": token, "view": view(now),
                            "maxWidth": now.2, "maxHeight": max_height,
                        }),
                        Pending::Input,
                    )?;
                }
            }
            if now != *size || origin != viewer.origin || came_back {
                *size = now;
                viewer.origin = origin;
                viewer.place = None;
                let mut stdout = std::io::stdout().lock();
                write!(stdout, "\x1b[H\x1b[J")?;
                stdout.flush()?;
                drop(stdout);
                viewer.draw_status(*size)?;
                // A pane that moved or came back shows the page now, not at the next frame: the last
                // whole frame at once, and the page as it is now once the engine sends it.
                if let Some(frame) = viewer.last_frame.take() {
                    viewer.draw_frame(&frame, *size)?;
                    viewer.last_frame = Some(frame);
                }
                if viewer.stale {
                    viewer.request_refresh()?;
                }
            }
        }

        let mut poll = libc::pollfd {
            fd,
            events: libc::POLLIN,
            revents: 0,
        };
        // SAFETY: one valid pollfd for the duration of the call.
        // Short: the link's lines are read on another thread and drawn only from here, so this
        // wait is added to every frame and patch. A key's echo is a patch.
        let ready = unsafe { libc::poll(&mut poll, 1, 8) };
        if ready <= 0 || poll.revents & libc::POLLIN == 0 {
            continue;
        }
        let count = std::io::stdin().lock().read(&mut buffer)?;
        if count == 0 {
            return Ok(());
        }
        let bytes = &buffer[..count];
        if viewer.trace.is_some() {
            let hex: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
            trace_line(&mut viewer.trace, format_args!("key {hex}"));
        }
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
        let inputs = if viewer.raw_keys {
            control_input(bytes)
        } else {
            parse_input(bytes)
        };
        for input in inputs {
            let params = match input {
                // View mode starts here, not when the engine's `control` event comes back. Across a
                // slow link that answer took over 1.5s, and a `q` typed in between went to the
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
                Input::Raw(raw) => {
                    let hex: String = raw.iter().map(|byte| format!("{byte:02x}")).collect();
                    json!({ "token": token, "kind": "raw", "hex": hex })
                }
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
            // An engine from before raw keys: keys go to the page as before, without pane keys.
            Pending::Input if error.contains("unknown watch input raw") => {
                viewer.raw_keys = false;
                viewer.set_note("the watched tweb is older: keys go to the page only");
            }
            Pending::Control | Pending::Input => viewer.set_note(error.to_string()),
            Pending::Refresh => viewer.refreshing = false,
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
        viewer.patches = result.get("patches").and_then(Value::as_bool) == Some(true);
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
    fn control_keys_go_raw_but_the_mouse_and_release_stay_here() {
        assert_eq!(control_input(b"f"), vec![Input::Raw(b"f".to_vec())]);
        // A click is this pane's cell; it is translated, not forwarded.
        assert_eq!(
            control_input(b"v\x1b[<0;5;3Mx"),
            vec![
                Input::Raw(b"v".to_vec()),
                Input::Click { col: 4, row: 2 },
                Input::Raw(b"x".to_vec()),
            ]
        );
        // ^] gives the input back; what follows in the same read was typed for view mode.
        assert_eq!(
            control_input(b"\x1b[A\x1dq"),
            vec![
                Input::Raw(b"\x1b[A".to_vec()),
                Input::Release,
                Input::Raw(b"q".to_vec())
            ]
        );
        // A button release reports nothing.
        assert_eq!(control_input(b"\x1b[<0;5;3m"), vec![]);
    }

    #[test]
    fn a_patch_edits_the_image_on_screen_in_place_and_chunks_like_a_frame() {
        let payload = "A".repeat(CHUNK + 10);
        let commands = kitty_patch(7, &payload, 120, 48);
        assert_eq!(commands.len(), 2);
        assert!(commands[0].starts_with("\x1b_Ga=f,f=100,t=d,i=7,r=1,x=120,y=48,X=1,q=2,m=1;"));
        // No placement keys: the image stays where it is.
        assert!(!commands[0].contains("c=") && !commands[0].contains("p="));
        assert!(commands[1].starts_with("\x1b_Gm=0;"));
    }

    #[test]
    fn an_image_command_under_tmux_moves_to_the_pane_first() {
        // Pane at column 183, row 0 of the terminal; the page starts 4 cells in. The move, the
        // command and the restore all travel inside the one passthrough, ESCs doubled.
        assert_eq!(
            anchored("\x1b_Gm=0;\x1b\\", Some((183, 0)), 4, true),
            "\x1bPtmux;\x1b\x1b7\x1b\x1b[1;188H\x1b\x1b_Gm=0;\x1b\x1b\\\x1b\x1b8\x1b\\"
        );
        // Without tmux the cursor is already in the pane, so nothing is added.
        assert_eq!(
            anchored("\x1b_Gm=0;\x1b\\", Some((183, 0)), 4, false),
            "\x1b_Gm=0;\x1b\\"
        );
        // A pane tmux could not place is drawn unanchored rather than not at all.
        assert_eq!(
            anchored("\x1b_Gm=0;\x1b\\", None, 4, true),
            "\x1bPtmux;\x1b\x1b_Gm=0;\x1b\x1b\\\x1b\\"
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
    fn the_relay_passes_on_each_read_whole_and_flushed() {
        let mut from: &[u8] = b"{\"event\":\"patch\"}\n{\"event\":";
        let mut to = Vec::new();
        pump(&mut from, &mut to).unwrap();
        assert_eq!(to, b"{\"event\":\"patch\"}\n{\"event\":");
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
    fn ssh_runs_one_remote_command_without_allocating_a_tty() {
        let command = relay_command(&Target::Ssh("user@host".into()), Some("%3")).unwrap();
        assert_eq!(command.get_program(), "ssh");
        assert_eq!(
            command.get_args().collect::<Vec<_>>(),
            ["-T", "--", "user@host", "tweb __watch-relay --pane '%3'"]
        );
    }

    #[test]
    fn custom_transport_gets_one_shell_command_with_the_pane_preserved() {
        let pane = "a pane's name";
        let output = relay_command(&Target::Via("printf '%s\\n'".into()), Some(pane))
            .unwrap()
            .output()
            .unwrap();
        assert!(output.status.success());
        assert_eq!(
            String::from_utf8(output.stdout).unwrap(),
            format!("tweb __watch-relay --pane {}\n", shell_quote(pane))
        );
    }

    #[test]
    fn an_older_engine_is_reported_as_one_to_update() {
        assert!(watch_refused("unknown agent command: watch").contains("update tweb there"));
        assert_eq!(watch_refused("no active tab"), "no active tab");
    }
}
