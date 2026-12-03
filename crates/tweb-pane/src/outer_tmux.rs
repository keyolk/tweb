//! A second tmux between this pane and the terminal, and the path to the terminal through it.
//!
//! The chain this exists for: Ghostty on a laptop runs tmux, one of its panes runs `warren ssh`,
//! which attaches the workspace's tmux, and tweb runs in a pane of that. A graphics sequence wrapped
//! once gets through the workspace tmux, which writes the raw APC to its client — the laptop tmux
//! pane — and the laptop tmux drops it. What crosses N tmuxes has to be wrapped N times, and every
//! absolute cursor address is on the terminal's screen, where the laptop pane starts at its own
//! origin. `electron/outer-tmux.cjs` is the same rule for the engine's writes.
//!
//! Nothing in the workspace can see the laptop tmux, so the laptop says where it is: `warren ssh`
//! writes `$HOME/.warren/outer-tmux` while its terminal is in tmux,
//! `{"left":12,"top":1,"visible":true,"at":1796313568}` — the laptop pane's `pane_left`/`pane_top`,
//! whether it is on screen, and when this was last written (at least every 20s; the file is
//! removed when `warren ssh` ends). Written by hand for any other setup.
//!
//! Absent, unparsable, or with `at` more than [`STALE_AFTER`] seconds old, the file means "no
//! outer tmux", and every byte written is what was written before this module existed.

use std::path::{Path, PathBuf};

/// Names another file than `$HOME/.warren/outer-tmux`. Also how the frontend tells its engine
/// which file to watch.
pub const FILE_VARIABLE: &str = "TWEB_OUTER_TMUX_FILE";
/// `0` turns nesting off: the file is neither read here nor watched by the engine.
pub const SWITCH_VARIABLE: &str = "TWEB_OUTER_TMUX";
/// A file not rewritten for this long belongs to a `warren ssh` that died without removing it.
pub const STALE_AFTER: u64 = 60;

/// The laptop tmux pane, as the file describes it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Deserialize)]
pub struct OuterTmux {
    pub left: u32,
    pub top: u32,
    pub visible: bool,
    pub at: u64,
}

/// The file's contents, or `None` when they do not describe a live laptop pane. Only an old `at`
/// is stale: one from the future is a laptop clock ahead of the workspace's, still being refreshed.
pub fn parse(text: &str, now: u64) -> Option<OuterTmux> {
    let outer: OuterTmux = serde_json::from_str(text).ok()?;
    (now.saturating_sub(outer.at) <= STALE_AFTER).then_some(outer)
}

/// The file to read, or `None` when nesting is turned off (or there is no `HOME` to find it in).
pub fn path_from(lookup: impl Fn(&str) -> Option<String>) -> Option<PathBuf> {
    if lookup(SWITCH_VARIABLE).as_deref() == Some("0") {
        return None;
    }
    if let Some(path) = lookup(FILE_VARIABLE).filter(|value| !value.is_empty()) {
        return Some(PathBuf::from(path));
    }
    let home = lookup("HOME").filter(|value| !value.is_empty())?;
    Some(Path::new(&home).join(".warren").join("outer-tmux"))
}

/// [`path_from`] this process's environment.
pub fn path() -> Option<PathBuf> {
    path_from(|name| std::env::var(name).ok())
}

fn now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_secs())
        .unwrap_or(0)
}

/// What the file says right now, if it says there is a live laptop pane.
pub fn read(path: &Path) -> Option<OuterTmux> {
    parse(&std::fs::read_to_string(path).ok()?, now())
}

/// The laptop pane this process is behind, from its own environment's file.
pub fn current() -> Option<OuterTmux> {
    read(&path()?)
}

/// `path` with the home directory written as `~`, for a reason a person reads.
pub fn display_path(path: &Path) -> String {
    match std::env::var("HOME") {
        Ok(home) if !home.is_empty() => match path.strip_prefix(&home) {
            Ok(rest) => format!("~/{}", rest.display()),
            Err(_) => path.display().to_string(),
        },
        _ => path.display().to_string(),
    }
}

/// One tmux passthrough: each ESC doubled, the whole wrapped in `ESC P tmux; … ESC \`.
pub fn wrap(sequence: &str) -> String {
    let escaped = sequence.replace('\x1b', "\x1b\x1b");
    format!("\x1bPtmux;{escaped}\x1b\\")
}

/// A sequence that positions nothing (a delete, a query), for the path to the terminal: wrapped
/// once for this pane's own tmux when `inner_tmux`, and once more for a laptop tmux.
///
/// For a write to a client TTY of this pane's tmux — past it, but not past the laptop's — pass
/// `inner_tmux: false`.
pub fn passthrough(sequence: &str, inner_tmux: bool, outer: Option<&OuterTmux>) -> String {
    let layers = usize::from(inner_tmux) + usize::from(outer.is_some());
    (0..layers).fold(sequence.to_string(), |body, _| wrap(&body))
}

#[cfg(test)]
mod tests {
    use super::{parse, passthrough, path_from, wrap, OuterTmux, STALE_AFTER};
    use std::path::PathBuf;

    const OUTER: OuterTmux = OuterTmux {
        left: 12,
        top: 1,
        visible: true,
        at: 1_796_313_568,
    };

    #[test]
    fn the_file_warren_writes_parses() {
        let text = r#"{"left":12,"top":1,"visible":true,"at":1796313568}"#;
        assert_eq!(parse(text, OUTER.at + 5), Some(OUTER));
        // A field more is a newer writer, not a broken file.
        let newer = r#"{"left":12,"top":1,"visible":false,"at":1796313568,"client":"x"}"#;
        assert_eq!(
            parse(newer, OUTER.at),
            Some(OuterTmux {
                visible: false,
                ..OUTER
            })
        );
    }

    #[test]
    fn a_stale_or_broken_file_is_no_outer_tmux() {
        let text = r#"{"left":12,"top":1,"visible":true,"at":1796313568}"#;
        assert!(parse(text, OUTER.at + STALE_AFTER).is_some());
        assert_eq!(parse(text, OUTER.at + STALE_AFTER + 1), None);
        // A laptop clock ahead of this one is not stale.
        assert!(parse(text, OUTER.at - 300).is_some());
        assert_eq!(parse("", OUTER.at), None);
        assert_eq!(parse("{\"left\":12", OUTER.at), None);
        assert_eq!(
            parse(r#"{"left":-1,"top":1,"visible":true,"at":1}"#, 1),
            None
        );
        assert_eq!(parse(r#"{"left":1,"top":1,"at":1}"#, 1), None);
    }

    #[test]
    fn the_path_follows_the_environment() {
        let env = |pairs: &'static [(&'static str, &'static str)]| {
            move |name: &str| {
                pairs
                    .iter()
                    .find(|(key, _)| *key == name)
                    .map(|(_, value)| (*value).to_string())
            }
        };
        assert_eq!(
            path_from(env(&[("HOME", "/home/me")])),
            Some(PathBuf::from("/home/me/.warren/outer-tmux"))
        );
        assert_eq!(
            path_from(env(&[
                ("HOME", "/home/me"),
                ("TWEB_OUTER_TMUX_FILE", "/tmp/o")
            ])),
            Some(PathBuf::from("/tmp/o"))
        );
        assert_eq!(
            path_from(env(&[("HOME", "/home/me"), ("TWEB_OUTER_TMUX", "0")])),
            None
        );
        assert_eq!(path_from(env(&[])), None);
    }

    #[test]
    fn each_tmux_on_the_way_is_one_wrap() {
        let delete = "\x1b_Ga=d,d=I,i=7,q=2\x1b\\";
        // No tmux at all: the bytes as they are.
        assert_eq!(passthrough(delete, false, None), delete);
        // One tmux, no laptop tmux: exactly the single wrap tweb always wrote.
        assert_eq!(
            passthrough(delete, true, None),
            "\x1bPtmux;\x1b\x1b_Ga=d,d=I,i=7,q=2\x1b\x1b\\\x1b\\"
        );
        // The cell-size query `terminal::learn_cell_size` sent inside tmux before this existed.
        assert_eq!(
            passthrough("\x1b[16t", true, None),
            "\x1bPtmux;\x1b\x1b[16t\x1b\\"
        );
        // A client TTY of the workspace tmux, under a laptop tmux: one wrap, for the laptop.
        assert_eq!(passthrough(delete, false, Some(&OUTER)), wrap(delete));
        // Both: the laptop's wrap inside, the workspace's around it, every ESC doubled twice.
        assert_eq!(
            passthrough(delete, true, Some(&OUTER)),
            "\x1bPtmux;\x1b\x1bPtmux;\x1b\x1b\x1b\x1b_Ga=d,d=I,i=7,q=2\
             \x1b\x1b\x1b\x1b\\\x1b\x1b\\\x1b\\"
        );
    }
}
