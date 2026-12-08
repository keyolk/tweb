//! tweb CLI — `tweb open/split/snapshot/click/profile/doctor`.
//!
//! DESIGN.md section 4.1. The subcommand always comes before the action, target selectors
//! after: `tweb snapshot --pane %3`. A leading `--pane %3` is moved behind the subcommand
//! (`hoist_leading_pane`), so `tweb --pane %3 snapshot` works too.

pub mod action;
pub mod agent;
pub mod carry;
pub mod chrome;
pub mod config;
pub mod daemon;
pub mod doctor;
pub mod ime;
pub mod learn;
pub mod mcp;
pub mod playbook;
pub mod sites;
pub mod skill;
pub mod watch;

use std::ffi::OsString;
use std::path::{Component, Path, PathBuf};

use anyhow::{Context, Result};
use clap::{Args, Parser, Subcommand, ValueEnum};
use serde_json::json;

#[derive(Clone, Copy, Debug, ValueEnum)]
pub enum BrowserEngineArg {
    Electron,
    /// The user's real Google Chrome over CDP, for sites that need managed Chrome: Okta device
    /// trust, Endpoint Verification, policy-installed extensions. Hosted by the Electron engine.
    Chrome,
    /// macOS WebKit, through the tweb-webkit page host. Hosted by the Electron engine, so every
    /// feature but the Chromium-only ones (extensions, CDP) is the same code.
    #[value(alias = "tauri")]
    Webkit,
}

#[derive(Args, Clone, Debug)]
pub struct BrowserOptions {
    /// Browser rendering engine.
    /// Default: electron, or the engine a URL is pinned to (`engine.chrome_sites`,
    /// `engine.webkit_sites`, `engine.electron_sites`).
    #[arg(long, value_enum)]
    pub engine: Option<BrowserEngineArg>,

    /// Maximum active frame rate. Default: `frame_rate.max` in config.toml (30).
    #[arg(long, value_parser = clap::value_parser!(u16).range(1..=60))]
    pub frame_rate: Option<u16>,

    /// Explicitly enable activity-aware frame-rate adaptation (default).
    #[arg(long, overrides_with = "no_adaptive_frame_rate")]
    pub adaptive_frame_rate: bool,

    /// Disable activity-aware frame-rate adaptation.
    #[arg(long, overrides_with = "adaptive_frame_rate")]
    pub no_adaptive_frame_rate: bool,

    /// Send the pane's network through an ssh host, so its `localhost` is that host's.
    /// `host`, `user@host[:port]`, an ssh_config alias (`coder.<workspace>` after
    /// `coder config-ssh`), `coder:<workspace>`, or ssh flags and a destination in one
    /// quoted string (`"-J bastion me@box"`). The tunnel closes with the pane.
    /// Electron engine only; the pane gets its own profile for that host.
    // Hyphen values allowed: the pass-through form starts with an ssh flag (`-J bastion me@box`).
    #[arg(long, value_name = "DEST", allow_hyphen_values = true)]
    pub ssh: Option<String>,

    /// Let the terminal show through pages that paint no background of their own.
    /// `page.transparent` in config.toml turns it on for every pane. Electron engine only.
    #[arg(long)]
    pub transparent: bool,
}

impl BrowserOptions {
    /// The engine for `url`: the flag when given; otherwise the engine its site is pinned to
    /// (`engine.*_sites`), electron for everything else (and for a restored session). Tabs the
    /// pane opens later follow the pins on their own (electron/engine-routing.cjs).
    fn with_engine_for(&self, url: Option<&str>) -> BrowserOptions {
        let mut resolved = self.clone();
        // A tunnelled pane is an Electron pane: the Chrome engine's browser is shared by every
        // Chrome pane, so a proxy there would reroute all of them, and the WebKit host has no
        // per-pane proxy. `engine.chrome_sites` therefore does not apply to it.
        if resolved.ssh.is_some() && resolved.engine.is_none() {
            resolved.engine = Some(BrowserEngineArg::Electron);
        }
        if resolved.engine.is_none() {
            let pin = url.and_then(|url| sites::pinned_engine(url, &config::pinned_site_lists()));
            let engine = match pin.as_ref().map(|(engine, _)| *engine) {
                Some("chrome") => BrowserEngineArg::Chrome,
                // WebKit is macOS only; a site pinned to it opens on Electron elsewhere.
                Some("webkit") if cfg!(target_os = "macos") => BrowserEngineArg::Webkit,
                _ => BrowserEngineArg::Electron,
            };
            if let Some((pinned, site)) = &pin {
                if *pinned != "electron" {
                    let shown = match engine {
                        BrowserEngineArg::Chrome => "Chrome",
                        BrowserEngineArg::Webkit => "WebKit",
                        BrowserEngineArg::Electron => "Electron (WebKit is macOS only)",
                    };
                    eprintln!(
                        "tweb: {site} is in engine.{pinned}_sites; opening on {shown} \
                         (--engine electron to override)"
                    );
                }
            }
            resolved.engine = Some(engine);
        }
        resolved
    }

    fn engine(&self) -> BrowserEngineArg {
        self.engine.unwrap_or(BrowserEngineArg::Electron)
    }

    /// `--ssh`, parsed. Checked in the calling process, before any pane is split, so a typo is
    /// reported where it was typed rather than in a pane that closes as it opens.
    fn ssh_target(&self) -> Result<Option<tweb_pane::ssh::SshTarget>> {
        let Some(value) = &self.ssh else {
            return Ok(None);
        };
        if !matches!(self.engine(), BrowserEngineArg::Electron) {
            anyhow::bail!(
                "--ssh needs the Electron engine: the Chrome engine shares one browser across \
                 panes and the WebKit host has no per-pane proxy"
            );
        }
        tweb_pane::ssh::parse_target(value).map(Some)
    }

    /// Refuses `--transparent` where it cannot be honoured. Only the flag: `page.transparent`
    /// from config.toml is ignored by those engines instead, because a setting meant for every
    /// pane must not stop a Chrome pane from opening.
    fn check_transparent(&self) -> Result<()> {
        if self.transparent && !matches!(self.engine(), BrowserEngineArg::Electron) {
            anyhow::bail!(
                "--transparent needs the Electron engine: the Chrome engine's frames are JPEG and \
                 the WebKit host has no transparent path"
            );
        }
        Ok(())
    }

    /// A flag on this command line wins; otherwise `frame_rate.adaptive` from config.toml.
    fn adaptive(&self) -> bool {
        if self.adaptive_frame_rate {
            true
        } else if self.no_adaptive_frame_rate {
            false
        } else {
            config::frame_rate_adaptive()
        }
    }

    /// A flag on this command line wins; otherwise `frame_rate.max` from config.toml.
    fn max_frame_rate(&self) -> u16 {
        self.frame_rate.unwrap_or_else(config::frame_rate_max)
    }

    /// The options a split pane's `tweb __pane` is started with, one argument each.
    fn pane_args(&self) -> Vec<String> {
        let mut args = vec![
            "--engine".to_string(),
            match self.engine() {
                BrowserEngineArg::Electron => "electron",
                BrowserEngineArg::Chrome => "chrome",
                BrowserEngineArg::Webkit => "webkit",
            }
            .to_string(),
            "--frame-rate".to_string(),
            self.max_frame_rate().to_string(),
            if self.adaptive() {
                "--adaptive-frame-rate"
            } else {
                "--no-adaptive-frame-rate"
            }
            .to_string(),
        ];
        if let Some(ssh) = &self.ssh {
            args.push(format!("--ssh={ssh}"));
        }
        if self.transparent {
            args.push("--transparent".to_string());
        }
        args
    }
}

/// TWeb — terminal-native browser runtime.
///
/// Runs a real Chromium browser inside a tmux pane. Humans and agents share the same page.
#[derive(Parser, Debug)]
#[command(name = "tweb", version, about, long_about = None)]
pub struct Cli {
    #[command(subcommand)]
    pub command: Command,
}

#[derive(Subcommand, Debug)]
pub enum Command {
    /// Run the browser frontend in the current terminal/pane.
    Open {
        #[command(flatten)]
        browser: BrowserOptions,
        url: Option<String>,
    },
    /// Create a browser pane in the current tmux window.
    Split {
        #[command(flatten)]
        browser: BrowserOptions,
        url: Option<String>,
        #[arg(short = 'H')]
        horizontal: bool,
        /// Print the new pane as JSON (`{"pane": "%N"}`) instead of the bare pane id.
        #[arg(long)]
        json: bool,
    },
    /// List automatable browser panes.
    Panes {
        #[command(flatten)]
        agent: AgentOptions,
    },
    /// Navigate the resolved browser page. Exits non-zero when the page fails to load.
    /// Show a URL in the pane. A tab that already shows the page is switched to and left as it
    /// is, not loaded again; otherwise the active tab loads it.
    Navigate {
        /// URL, host or local path. `back`, `forward` and `reload` run those commands instead.
        url: String,
        /// Load the page again in the tab already showing it.
        #[arg(long, conflicts_with = "new")]
        reload: bool,
        /// Open the page in a new tab even when one already shows it.
        #[arg(long)]
        new: bool,
        #[command(flatten)]
        agent: AgentOptions,
    },
    /// Go back in history.
    Back {
        #[command(flatten)]
        agent: AgentOptions,
    },
    /// Go forward in history.
    Forward {
        #[command(flatten)]
        agent: AgentOptions,
    },
    /// page reload.
    Reload {
        #[command(flatten)]
        agent: AgentOptions,
    },
    /// Browser page state.
    Status {
        #[command(flatten)]
        agent: AgentOptions,
    },
    /// Snapshot of the interactive elements in view (scroll for the rest). The refs match the `f` hint labels.
    Snapshot {
        /// Reading snapshot that also includes links, headings and text.
        #[arg(long)]
        text: bool,
        #[command(flatten)]
        agent: AgentOptions,
    },
    /// Look up a CSS selector by ref (single lookup, no snapshot needed).
    Query {
        selector: String,
        #[command(flatten)]
        agent: AgentOptions,
    },
    /// element click.
    Click {
        /// The ref a snapshot assigned (e.g. a, sd).
        r#ref: String,
        #[command(flatten)]
        agent: AgentOptions,
    },
    /// element hover.
    Hover {
        r#ref: String,
        #[command(flatten)]
        agent: AgentOptions,
    },
    /// Set the value of an input/textarea/contenteditable.
    Fill {
        r#ref: String,
        #[arg(required_unless_present = "stdin", conflicts_with = "stdin")]
        value: Option<String>,
        /// Read the value from stdin instead of the command line, and never print it back.
        /// For secrets: `pass show <entry> | head -1 | tweb fill <ref> --stdin` keeps the value
        /// out of argv (`ps`), shell history and this command's output. One trailing newline is
        /// dropped.
        #[arg(long)]
        stdin: bool,
        #[command(flatten)]
        agent: AgentOptions,
    },
    /// Type text into the focused element.
    Type {
        text: String,
        #[command(flatten)]
        agent: AgentOptions,
    },
    /// key press (e.g. Enter, Tab, Escape, or a chord such as Meta+k).
    Press {
        key: String,
        /// modifier (shift, control, alt, meta). Repeatable.
        #[arg(long = "mod")]
        modifiers: Vec<String>,
        #[command(flatten)]
        agent: AgentOptions,
    },
    /// Pick a select option.
    Select {
        r#ref: String,
        value: String,
        #[command(flatten)]
        agent: AgentOptions,
    },
    /// Check a checkbox/radio.
    Check {
        r#ref: String,
        #[command(flatten)]
        agent: AgentOptions,
    },
    /// Uncheck a checkbox.
    Uncheck {
        r#ref: String,
        #[command(flatten)]
        agent: AgentOptions,
    },
    /// Read an element's text. Without REF, the whole page's text (`document.body.innerText`),
    /// line breaks kept.
    Text {
        /// The ref a snapshot assigned. Omitted, the page body.
        r#ref: Option<String>,
        #[command(flatten)]
        agent: AgentOptions,
    },
    /// Read an element's outer HTML.
    Html {
        r#ref: String,
        #[command(flatten)]
        agent: AgentOptions,
    },
    /// Run JavaScript in the page.
    Eval {
        script: String,
        #[command(flatten)]
        agent: AgentOptions,
    },
    /// Wait until a condition holds.
    Wait {
        /// Wait for a CSS selector to appear.
        #[arg(long)]
        selector: Option<String>,
        /// Wait for text to appear in the body.
        #[arg(long)]
        text: Option<String>,
        /// Wait for a partial URL match.
        #[arg(long)]
        url: Option<String>,
        /// Wait for loading to finish.
        #[arg(long)]
        load: bool,
        /// Wait a fixed amount of time (ms).
        #[arg(long)]
        ms: Option<u64>,
        #[arg(long, default_value_t = 10000)]
        timeout: u64,
        #[command(flatten)]
        agent: AgentOptions,
    },
    /// console records.
    Console {
        #[arg(long, default_value_t = 100)]
        limit: usize,
        /// Clear the buffer after reading.
        #[arg(long)]
        clear: bool,
        #[command(flatten)]
        agent: AgentOptions,
    },
    /// Network requests the page made.
    Network {
        #[arg(long, default_value_t = 100)]
        limit: usize,
        /// Clear the buffer after reading.
        #[arg(long)]
        clear: bool,
        #[command(flatten)]
        agent: AgentOptions,
    },
    /// console errors only.
    Errors {
        #[arg(long, default_value_t = 50)]
        limit: usize,
        #[command(flatten)]
        agent: AgentOptions,
    },
    /// List tabs. `tweb tab list` is the same command.
    Tabs {
        #[command(flatten)]
        agent: AgentOptions,
    },
    /// List, switch, create and close tabs.
    Tab {
        #[command(subcommand)]
        action: TabAction,
    },
    /// Record the pane for a coding agent: keyframes plus an interaction log, written as a
    /// timeline. `gr` in the pane does the same.
    Record {
        #[command(subcommand)]
        action: RecordAction,
    },
    /// Ask the user to show you a flow in the pane, and wait until they have: a learning
    /// recording that names GOAL on the pane (`● SHOW ME`). The user does it and presses `gR`,
    /// or `:decline`; the timeline comes back here. Write the site's playbook from it.
    Learn {
        /// What the user should do, in the user's terms ("buy the item with 쿠페이").
        goal: String,
        /// Seconds to wait before returning "still waiting" (`tweb record wait` waits again).
        #[arg(long, default_value_t = learn::DEFAULT_WAIT.as_secs())]
        timeout: u64,
        /// Seconds between keyframes while the page keeps changing (at least 1).
        #[arg(long, default_value_t = 5.0)]
        interval: f64,
        #[command(flatten)]
        agent: AgentOptions,
    },
    /// What agents learned about driving a site, one Markdown file per site, read again by the
    /// next session. `snapshot` names the file when the page's site has one.
    Playbook {
        #[command(subcommand)]
        action: PlaybookAction,
    },
    /// screenshot.
    Screenshot {
        /// Where to save it. Without a path, a base64 PNG is printed.
        path: Option<String>,
        #[command(flatten)]
        agent: AgentOptions,
    },
    /// Screenshot of the whole document, including what is below the fold.
    FullScreenshot {
        /// Where to save it. Without a path, a base64 PNG is printed.
        path: Option<String>,
        #[command(flatten)]
        agent: AgentOptions,
    },
    /// Emulate a mobile device viewport.
    Device {
        /// iPhone 12, iPad or Pixel 5. Matched without regard to case.
        name: Option<String>,
        /// Go back to the pane's own viewport and user agent.
        #[arg(long)]
        reset: bool,
        #[command(flatten)]
        agent: AgentOptions,
    },
    /// Save the page as a PDF.
    Pdf {
        /// Where to save it. Without a path, a base64 PDF is printed.
        path: Option<String>,
        #[command(flatten)]
        agent: AgentOptions,
    },
    /// Console, network and a screenshot from one moment.
    Capture {
        /// Where to save the screenshot. Without a path, the PNG comes back inline.
        path: Option<String>,
        #[arg(long, default_value_t = 100)]
        limit: usize,
        #[command(flatten)]
        agent: AgentOptions,
    },
    /// Run an agent-browser command on this pane's tab: `tweb action -- snapshot -i`.
    ///
    /// Everything after `--` goes to agent-browser (on PATH, or `TWEB_AGENT_BROWSER`) unchanged,
    /// pointed at the pane's tab over CDP. A hidden pane's page is held at its real size for the
    /// run. Needs the Electron engine with `agent.cdp` on (the default) or the Chrome engine.
    Action {
        /// End a hold left by an interrupted run, now rather than when it times out.
        #[arg(long)]
        done: bool,
        #[command(flatten)]
        agent: AgentOptions,
        /// The agent-browser command and its arguments.
        #[arg(last = true)]
        args: Vec<String>,
    },
    /// Open Chrome's DevTools for a Chrome-engine pane's page in a pane beside it.
    ///
    /// Without `--pane`, the Chrome-engine panes are listed and you pick one (a single one is
    /// used as is). The DevTools pane starts with TWeb's shortcuts off, so DevTools gets every
    /// key; `Ctrl-/` turns them back on.
    Devtools {
        #[command(flatten)]
        agent: AgentOptions,
    },
    /// The element the user picked in inspect mode — selector, HTML, text, box.
    InspectElement {
        /// Also paste it, with a screenshot of the element, into the coding agent pane in the
        /// browser pane's tmux window — what inspect mode's `a` key does. Never presses Enter.
        #[arg(long)]
        send: bool,
        #[command(flatten)]
        agent: AgentOptions,
    },
    /// Show the current pane's page as an OS desktop window (floating mode).
    Float {
        #[command(flatten)]
        agent: AgentOptions,
    },
    /// Bring a floating page back into the tmux pane.
    Pin {
        #[command(flatten)]
        agent: AgentOptions,
    },
    /// Say that a controller (a plugin in the next tmux pane, say) is linked to the pane, for
    /// `--ttl` seconds. The pane shows `⇄ <owner>` until the link lapses; call again to renew.
    /// Agent calls themselves show as `◐ AGENT <verb>` without a link.
    Link {
        /// Who is linking, shown in the pane (default: "pane <$TMUX_PANE>").
        #[arg(long)]
        owner: Option<String>,
        /// Seconds the link lives without a renewal.
        #[arg(long, default_value_t = 30)]
        ttl: u64,
        /// Drop the link now instead of waiting for it to lapse.
        #[arg(long)]
        clear: bool,
        #[command(flatten)]
        agent: AgentOptions,
    },
    /// MCP server for agents (stdio).
    Mcp {
        #[command(flatten)]
        agent: AgentOptions,
    },
    /// Inspect, hand off and materialize resources.
    Resource {
        #[command(subcommand)]
        action: ResourceAction,
    },
    /// Bootstrap and manage profiles.
    Profile {
        #[command(subcommand)]
        action: ProfileAction,
    },
    /// The agent skill that teaches Claude Code or Codex to drive tweb: install, uninstall, print.
    Skill {
        #[command(subcommand)]
        action: SkillAction,
    },
    /// Settings in config.toml: list, get, set, unset, edit, path.
    Config {
        #[command(subcommand)]
        action: Option<ConfigAction>,
    },
    /// Manage the managed-Chrome handoff and bridge.
    Chrome {
        #[command(subcommand)]
        action: ChromeAction,
    },
    /// Supervisor (twebd) status, stop and restart.
    Daemon {
        #[command(subcommand)]
        action: DaemonAction,
    },
    /// Look at the page an agent drives in a tweb pane on another machine, and take the input when
    /// you have to. The page is drawn here, in this pane: view only until `c`, Ctrl-] gives the
    /// input back, `q` quits.
    Watch {
        /// SSH host or alias ([user@]host). Omit both --ssh and --via to watch locally.
        #[arg(long, value_name = "HOST", conflicts_with = "via")]
        ssh: Option<String>,
        /// The pane to watch, e.g. `%3`. Default: the only tweb pane there.
        #[arg(long)]
        pane: Option<String>,
        /// Whole frames per second at most (up to 30). Small changes go as patches, unpaced.
        #[arg(long, default_value_t = 10)]
        fps: u32,
        /// Command prefix that receives one remote shell command and forwards its stdin/stdout without a TTY.
        #[arg(long, value_name = "COMMAND")]
        via: Option<String>,
    },
    /// Web sessions: `carry` copies the laptop's cookies for chosen domains into a tweb pane on a
    /// warren workspace, after the person confirms in the laptop pane.
    Session {
        #[command(subcommand)]
        action: SessionAction,
    },
    /// internal: which domains a workspace may receive (the laptop engine asks before a carry).
    #[command(name = "__carry-plan", hide = true)]
    CarryPlanInternal {
        workspace: String,
        domains: Vec<String>,
    },
    /// internal: sends the cookie list on stdin to the workspace's `__session-import`.
    #[command(name = "__carry-push", hide = true)]
    CarryPushInternal {
        workspace: String,
        #[arg(long)]
        to_pane: Option<String>,
    },
    /// internal: the workspace end of a carry; one JSON line on stdin into the pane's engine.
    #[command(name = "__session-import", hide = true)]
    SessionImportInternal {
        #[arg(long)]
        pane: Option<String>,
    },
    /// internal: the far end of a `tweb watch`, run on the pane's machine.
    #[command(name = "__watch-relay", hide = true)]
    WatchRelayInternal {
        #[arg(long)]
        pane: Option<String>,
    },
    /// A running pane's geometry, zoom, frame and input state.
    Diag {
        #[command(flatten)]
        agent: AgentOptions,
    },
    /// Which browser extensions loaded, and what each one actually got.
    Extensions {
        #[command(flatten)]
        agent: AgentOptions,
    },
    /// Read the engine debug log (the TWEB_DEBUG lines).
    EngineLog {
        #[arg(long, default_value_t = 60)]
        limit: usize,
        #[command(flatten)]
        agent: AgentOptions,
    },
    /// Print the Electron binary and the app directory this tweb runs its engine from,
    /// unpacking the embedded app first if needed. For frontends that start the engine themselves.
    #[command(name = "engine-paths")]
    EnginePaths {
        /// Print `{"electron": ..., "app": ...}` instead of two lines.
        #[arg(long)]
        json: bool,
    },
    /// Diagnose and configure terminal/tmux/GPU capabilities.
    Doctor {
        /// Install the safely managed configuration block, then diagnose again.
        #[arg(long)]
        fix: bool,
    },
    /// internal: select the input source a pane's keys need (`normal` or `restore`), run by tmux's
    /// pane-focus hooks and the engine. See ime.rs.
    #[command(name = "__ime", hide = true)]
    ImeInternal { action: String },
    /// internal: delete the images of panes tmux no longer lists, run by tmux's pane, window and
    /// session close hooks. See tweb-pane image_sweep.rs.
    #[command(name = "__sweep-images", hide = true)]
    SweepImagesInternal,
    /// internal: tell every pane frontend on this tmux server to probe its pane now, run by
    /// tmux's window/session switch hooks. See tweb-pane image_sweep.rs `WAKE_HOOKS`.
    #[command(name = "__wake-panes", hide = true)]
    WakePanesInternal,
    /// internal: the pane frontend (launched by tmux; not a documented automation API).
    #[command(name = "__pane", hide = true)]
    PaneInternal {
        #[command(flatten)]
        browser: BrowserOptions,
        /// A resolved page id. When given, it is used instead of the URL.
        #[arg(long)]
        page: Option<String>,
        url: Option<String>,
    },
}

/// Shared options for every command that drives a running browser pane.
#[derive(Args, Clone, Debug)]
pub struct AgentOptions {
    /// Target tmux pane (e.g. %3). Omitted, it means the only running pane.
    #[arg(long, global = true)]
    pub pane: Option<String>,

    /// Print raw JSON instead of the human-readable summary.
    #[arg(long, global = true)]
    pub json: bool,
}

#[derive(Args, Clone, Debug)]
pub struct SkillAgents {
    /// Claude Code: `~/.claude/skills/tweb/SKILL.md` (`$CLAUDE_CONFIG_DIR` when set).
    #[arg(long)]
    pub claude: bool,
    /// Codex: `~/.codex/skills/tweb/SKILL.md` (`$CODEX_HOME` when set).
    #[arg(long)]
    pub codex: bool,
}

impl SkillAgents {
    fn agents(&self) -> Vec<skill::Agent> {
        let mut agents = Vec::new();
        if self.claude {
            agents.push(skill::Agent::Claude);
        }
        if self.codex {
            agents.push(skill::Agent::Codex);
        }
        agents
    }
}

#[derive(Subcommand, Debug)]
pub enum SkillAction {
    /// Write the skill for the agents named, or for each agent installed here when none is.
    Install {
        #[command(flatten)]
        agents: SkillAgents,
        /// Replace a SKILL.md that tweb did not write.
        #[arg(long)]
        force: bool,
    },
    /// Remove the skill tweb installed. A SKILL.md it did not write is kept.
    Uninstall {
        #[command(flatten)]
        agents: SkillAgents,
    },
    /// Print the skill to stdout, for an agent tweb does not know where to install for.
    Print {
        /// Include the Codex section.
        #[arg(long)]
        codex: bool,
    },
}

#[derive(Subcommand, Debug)]
pub enum TabAction {
    /// List tabs, the same as `tweb tabs`.
    #[command(visible_alias = "ls")]
    List {
        #[command(flatten)]
        agent: AgentOptions,
    },
    /// Switch to a tab by index.
    Switch {
        index: usize,
        #[command(flatten)]
        agent: AgentOptions,
    },
    /// New tab. A URL already open in a tab switches to that tab instead, as `navigate` does.
    New {
        url: Option<String>,
        /// Load the page again in the tab already showing it.
        #[arg(long, conflicts_with = "new")]
        reload: bool,
        /// Make a new tab even when one already shows the page.
        #[arg(long)]
        new: bool,
        #[command(flatten)]
        agent: AgentOptions,
    },
    /// Close a tab.
    Close {
        index: Option<usize>,
        #[command(flatten)]
        agent: AgentOptions,
    },
    /// Show the tabs with their page engines, or move a tab to another engine in place:
    /// `tweb tab engine chrome`. The page is reloaded there; cookies do not move with it.
    Engine {
        /// electron, chrome or webkit. Without it, only lists the tabs.
        engine: Option<String>,
        /// The tab to move (default: the active one).
        #[arg(long)]
        index: Option<usize>,
        #[command(flatten)]
        agent: AgentOptions,
    },
}

#[derive(Subcommand, Debug)]
pub enum RecordAction {
    /// Start recording: keyframes on navigation, after clicks and while the page changes, and
    /// a log of navigations, clicks, field changes (never password values), console errors and
    /// failed requests.
    Start {
        /// Seconds between keyframes while the page keeps changing (at least 1).
        #[arg(long, default_value_t = 5.0)]
        interval: f64,
        /// Record a flow for the agent to learn: the stop also asks it to write the site's
        /// playbook. `gR` in the pane does the same.
        #[arg(long)]
        learn: bool,
        #[command(flatten)]
        agent: AgentOptions,
    },
    /// Stop, write `timeline.md`, and paste its path and a summary into the coding agent pane.
    Stop {
        /// Write the recording but do not paste it anywhere.
        #[arg(long)]
        no_send: bool,
        #[command(flatten)]
        agent: AgentOptions,
    },
    /// Whether the pane is recording, and where to.
    Status {
        #[command(flatten)]
        agent: AgentOptions,
    },
    /// Wait until the pane's recording stops (the user pressed `gr`/`gR` or `:decline`), and
    /// print its timeline: what `tweb learn` does after it starts one.
    Wait {
        /// Seconds to wait before returning "still waiting".
        #[arg(long, default_value_t = learn::DEFAULT_WAIT.as_secs())]
        timeout: u64,
        #[command(flatten)]
        agent: AgentOptions,
    },
}

#[derive(Subcommand, Debug)]
pub enum PlaybookAction {
    /// Print the playbook for a site (default: the page in the pane), or where to write one.
    Show {
        /// A URL or host.
        target: Option<String>,
        #[arg(long)]
        pane: Option<String>,
    },
    /// The file to read or write for a site (default: the page in the pane).
    Path {
        /// A URL or host.
        target: Option<String>,
        #[arg(long)]
        pane: Option<String>,
    },
    /// Write the playbook for a site (default: the page in the pane) from stdin, replacing it,
    /// or after what is there with --append. The file is the one `path` names.
    Write {
        /// A URL or host.
        target: Option<String>,
        #[arg(long)]
        append: bool,
        #[arg(long)]
        pane: Option<String>,
    },
    /// Every site with a playbook.
    List,
}

#[derive(Subcommand, Debug)]
pub enum ResourceAction {
    /// List resources.
    List {
        #[arg(long)]
        window: Option<String>,
    },
    /// Resource details.
    Inspect { id: String },
    /// Materialize a resource at a path.
    Materialize {
        id: String,
        #[arg(long)]
        to: String,
    },
    /// Hand a resource to another pane.
    Send {
        id: String,
        #[arg(long)]
        to_pane: i32,
    },
    /// Clean up expired resources.
    Gc,
}

#[derive(Subcommand, Debug)]
pub enum ProfileAction {
    /// Not built yet (DESIGN.md §10): it will import a Chrome profile's state into tweb.
    ///
    /// Today it exits with "not yet implemented". To browse as your everyday Chrome account, run a
    /// pane with `--engine chrome` and sign that profile in once with `tweb chrome login`.
    Bootstrap {
        /// The Chrome profile to import from: a profile directory name such as `Default` or
        /// `"Profile 1"` (see `chrome://version` → Profile Path), or a path to one.
        source: String,
    },
    /// The browser profiles panes run on, and the Google account each is signed in as.
    List {
        #[arg(long)]
        json: bool,
    },
}

#[derive(Subcommand, Debug)]
pub enum ConfigAction {
    /// Every setting, its value, and where the value came from (the default with no subcommand).
    List {
        #[arg(long)]
        json: bool,
    },
    /// One setting's value as it is in effect now.
    Get { key: String },
    /// Write one setting to config.toml.
    Set { key: String, value: String },
    /// Remove one setting from config.toml, back to its default.
    Unset { key: String },
    /// Open config.toml in $VISUAL / $EDITOR (created with every setting commented out).
    Edit,
    /// Print where config.toml is.
    Path,
}

#[derive(Subcommand, Debug)]
pub enum ChromeAction {
    /// Open a URL in managed Chrome.
    Open { url: String },
    /// Open the current tab's URL in managed Chrome.
    Current,
    /// Bridge status.
    Status,
    /// Open the `--engine chrome` profile in a normal Chrome window to sign in (Google refuses
    /// sign-in inside the engine's automated Chrome). Quit that window when done.
    Login {
        #[arg(default_value = "https://accounts.google.com/")]
        url: String,
    },
}

#[derive(Subcommand, Debug)]
pub enum SessionAction {
    /// Copy the cookies for DOMAINS from this laptop's tweb into a tweb pane on WORKSPACE.
    ///
    /// Only domains listed under `[carry.workspaces.<WORKSPACE>] domains` in config.toml go, and
    /// corporate sign-in domains (Google, Okta, Microsoft, Slack) never do unless `allow_sso`
    /// names them. The laptop pane asks the person to type a two-letter code first. The cookies
    /// arrive as session cookies: they are gone when the workspace engine restarts.
    ///
    /// `--grant 12h` asks for more than this carry: the same code then lets carries of these
    /// domains to WORKSPACE go without asking until the grant runs out (12h at most, held in the
    /// laptop engine's memory). Sign-in domains are never granted.
    Carry {
        workspace: String,
        #[arg(required = true)]
        domains: Vec<String>,
        /// The laptop tweb pane whose profile holds the cookies (and shows the question).
        #[arg(long)]
        pane: Option<String>,
        /// The workspace tweb pane to put them in. Default: the only tweb pane there.
        #[arg(long)]
        to_pane: Option<String>,
        /// Ask the person for a standing grant this long (`90s`, `30m`, `12h`; 12h at most).
        #[arg(long, value_parser = carry::parse_grant)]
        grant: Option<u64>,
    },
    /// List the grants the laptop engine holds: workspace, domains and time left.
    Grants {
        /// The laptop tweb pane whose engine holds them.
        #[arg(long)]
        pane: Option<String>,
    },
    /// Take back grants: every one for WORKSPACE, or all of them.
    Revoke {
        workspace: Option<String>,
        /// The laptop tweb pane whose engine holds them.
        #[arg(long)]
        pane: Option<String>,
    },
}

#[derive(Subcommand, Debug)]
pub enum DaemonAction {
    /// Show the supervisor's pid, socket, uptime, pane count and engine state, and whether its
    /// engine runs this build's app or one from an earlier install.
    Status {
        /// Print only a warning when the engine runs another build's app; nothing otherwise, and
        /// nothing when no daemon is running. For `make install`.
        #[arg(long)]
        stale_only: bool,
    },
    /// Shut the supervisor down. Every hosted pane goes with it.
    Stop,
    /// Stop the supervisor and start a fresh one. Panes reattach on their next navigation.
    Restart,
}

fn default_open_args(mut args: Vec<OsString>) -> Vec<OsString> {
    // The installed command is the browser entry point. Requiring an otherwise
    // redundant `open` makes `make install && tweb` look like a broken install.
    if args.len() == 1 {
        args.push(OsString::from("open"));
    }
    hoist_leading_pane(args)
}

/// Accepts `tweb --pane %N status` as well as `tweb status --pane %N`. `--pane` is declared per
/// subcommand (AgentOptions, playbook, ...), so clap rejects it before the subcommand. Agents
/// reasonably treat it as a global option; the flag moves to the end of the arguments, ahead of any
/// `--`, so the leaf subcommand's parser sees it where it is defined.
fn hoist_leading_pane(mut args: Vec<OsString>) -> Vec<OsString> {
    let Some(first) = args.get(1).and_then(|a| a.to_str()) else {
        return args;
    };
    let width = if first == "--pane" {
        2
    } else if first.starts_with("--pane=") {
        1
    } else {
        return args;
    };
    // Needs the value (if separate) and a subcommand word after it.
    if args.len() < 2 + width || args[1 + width].to_str().is_none_or(|w| w.starts_with('-')) {
        return args;
    }
    let pane: Vec<OsString> = args.drain(1..1 + width).collect();
    // The leaf subcommand (`tab new`) is what defines `--pane`, so it goes last, before `--`.
    let at = args.iter().position(|a| a == "--").unwrap_or(args.len());
    for (i, item) in pane.into_iter().enumerate() {
        args.insert(at + i, item);
    }
    args
}

fn normalize_path(path: &Path) -> PathBuf {
    let mut normalized = PathBuf::new();
    for component in path.components() {
        match component {
            Component::Prefix(prefix) => normalized.push(prefix.as_os_str()),
            Component::RootDir => normalized.push(component.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                if normalized.file_name().is_some() {
                    normalized.pop();
                } else if !normalized.has_root() {
                    normalized.push(component.as_os_str());
                }
            }
            Component::Normal(value) => normalized.push(value),
        }
    }
    normalized
}

/// Resolves a file path an agent asked us to write, against the caller's directory.
///
/// The engine is the process that writes the file, and its cwd is the Electron app
/// directory — not wherever the user ran `tweb`. So `tweb screenshot shot.png` used to
/// land in the app directory (in a dev checkout, inside the source tree) while the caller
/// looked for it beside them and found nothing. The path is made absolute here, where the
/// caller's directory is still known.
pub(crate) fn resolve_output_path(value: &str, working_directory: &Path) -> String {
    let path = Path::new(value.trim());
    let absolute = if path.is_absolute() {
        path.to_path_buf()
    } else {
        working_directory.join(path)
    };
    normalize_path(&absolute).to_string_lossy().into_owned()
}

fn resolve_url_argument(value: &str, working_directory: &Path) -> String {
    let value = value.trim();
    let path = Path::new(value);
    let explicit_relative =
        value == "." || value == ".." || value.starts_with("./") || value.starts_with("../");
    let candidate: Option<PathBuf> = if path.is_absolute() {
        Some(path.to_path_buf())
    } else {
        let joined = working_directory.join(path);
        (explicit_relative || joined.exists()).then_some(joined)
    };

    candidate
        .map(|path| normalize_path(&path))
        .and_then(|path| url::Url::from_file_path(path).ok())
        .map(Into::into)
        .unwrap_or_else(|| value.to_string())
}

/// Runs the CLI.
pub async fn run() -> Result<()> {
    let cli = Cli::parse_from(default_open_args(std::env::args_os().collect()));
    tracing::debug!(?cli, "tweb command");
    let working_directory =
        std::env::current_dir().context("cannot resolve the current directory")?;

    match cli.command {
        Command::Open { browser, url } => {
            // Resolve local paths before Electron changes into its app directory or a
            // split pane starts in a different shell directory.
            let url = url.map(|value| resolve_url_argument(&value, &working_directory));
            // An omitted URL is carried through to the pane frontend so it restores the tmux window session.
            run_pane(url.as_deref(), &browser.with_engine_for(url.as_deref())).await?;
        }
        Command::Split {
            browser,
            url,
            horizontal,
            json,
        } => {
            let url = url.map(|value| resolve_url_argument(&value, &working_directory));
            // An omitted URL is preserved across tmux split-window too.
            let browser = browser.with_engine_for(url.as_deref());
            browser.ssh_target()?;
            browser.check_transparent()?;
            let pane = split_and_run_pane(url.as_deref(), &browser, horizontal, None, &[]).await?;
            // The id is the only proof the caller gets that the pane exists. Without it a caller
            // that saw no output split again and left two panes behind.
            if json {
                println!("{}", json!({ "pane": pane }));
            } else {
                println!("{pane}");
            }
        }
        Command::ImeInternal { action } => {
            if let Some(action) = ime::Action::parse(&action) {
                ime::run(action);
            }
        }
        Command::SweepImagesInternal => tweb_pane::image_sweep::run(),
        Command::WakePanesInternal => tweb_pane::image_sweep::wake(),
        Command::PaneInternal { browser, page, url } => {
            // Without a URL, restore the tmux window session.
            let result = run_pane(page.as_deref().or(url.as_deref()), &browser).await;
            // A split pane closes the moment this returns, taking the error with it — and an ssh
            // that could not connect is the one failure here a person has to read to fix (a host
            // name, a key, a refused login). So that pane waits for Enter first.
            if let (Err(error), Some(_)) = (&result, &browser.ssh) {
                use std::io::{BufRead, IsTerminal};
                if std::io::stdin().is_terminal() {
                    eprintln!("tweb: {error:#}\n\npress Enter to close this pane");
                    let _ = std::io::stdin().lock().read_line(&mut String::new());
                    // Already reported. Returning the error would print it a second time, after
                    // the person dismissed the first. The tunnel is gone with `run_pane`'s frame,
                    // so there is nothing left for a destructor to do.
                    std::process::exit(1);
                }
            }
            result?;
        }
        Command::EnginePaths { json } => {
            let (electron, app) = tweb_pane::find_electron()?;
            if json {
                println!(
                    "{}",
                    serde_json::json!({ "electron": electron.display().to_string(), "app": app.display().to_string() })
                );
            } else {
                println!("{}\n{}", electron.display(), app.display());
            }
        }
        Command::Doctor { fix } => {
            doctor::run(fix).await?;
        }
        Command::Skill { action } => match action {
            SkillAction::Install { agents, force } => skill::install(&agents.agents(), force)?,
            SkillAction::Uninstall { agents } => skill::uninstall(&agents.agents())?,
            SkillAction::Print { codex } => print!(
                "{}",
                skill::render(if codex {
                    skill::Agent::Codex
                } else {
                    skill::Agent::Claude
                })
            ),
        },
        Command::Config { action } => match action.unwrap_or(ConfigAction::List { json: false }) {
            ConfigAction::List { json } => config::list(json)?,
            ConfigAction::Get { key } => config::get(&key)?,
            ConfigAction::Set { key, value } => config::set(&key, &value)?,
            ConfigAction::Unset { key } => config::unset(&key)?,
            ConfigAction::Edit => config::edit()?,
            ConfigAction::Path => println!("{}", config::path().display()),
        },
        Command::Chrome { action } => match action {
            ChromeAction::Open { url } => {
                let url = resolve_url_argument(&url, &working_directory);
                match chrome::open(&url)? {
                    chrome::Handoff::Bridge => println!("Opened in managed Chrome: {url}"),
                    chrome::Handoff::SystemOpen => {
                        println!("Opened in Google Chrome (no tmux-chrome bridge): {url}");
                    }
                }
            }
            ChromeAction::Status => println!("{}", chrome::status().report()),
            ChromeAction::Login { url } => chrome::login(&url)?,
            ChromeAction::Current => {
                // Ask the pane for the URL it is showing, then hand it to Chrome.
                // `agent::run` prints the rendered result, so call `request` directly
                // to get the JSON back and pull the URL out of it.
                let result = agent::request(None, "status", json!({}))?;
                let url = result
                    .get("url")
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or("")
                    .to_string();
                if url.is_empty() {
                    println!("no browser pane to hand off");
                } else {
                    match chrome::open(&url)? {
                        chrome::Handoff::Bridge => println!("Opened in managed Chrome: {url}"),
                        chrome::Handoff::SystemOpen => {
                            println!("Opened in Google Chrome (no tmux-chrome bridge): {url}");
                        }
                    }
                }
            }
        },
        Command::Daemon { action } => match action {
            DaemonAction::Status { stale_only } => daemon::status(stale_only)?,
            DaemonAction::Stop => daemon::stop()?,
            DaemonAction::Restart => daemon::restart()?,
        },
        Command::Watch {
            ssh,
            pane,
            fps,
            via,
        } => {
            let target = match (ssh, via) {
                (Some(host), _) => watch::Target::Ssh(host),
                (None, Some(via)) => watch::Target::Via(via),
                (None, None) => watch::Target::Local,
            };
            watch::watch(target, pane.as_deref(), fps)?
        }
        Command::WatchRelayInternal { pane } => watch::relay(pane.as_deref())?,
        Command::Session { action } => match action {
            SessionAction::Carry {
                workspace,
                domains,
                pane,
                to_pane,
                grant,
            } => carry::carry(
                &workspace,
                &domains,
                pane.as_deref(),
                to_pane.as_deref(),
                grant,
            )?,
            SessionAction::Grants { pane } => carry::grants(pane.as_deref())?,
            SessionAction::Revoke { workspace, pane } => {
                carry::revoke(workspace.as_deref(), pane.as_deref())?
            }
        },
        Command::CarryPlanInternal { workspace, domains } => carry::plan(&workspace, &domains)?,
        Command::CarryPushInternal { workspace, to_pane } => {
            carry::push(&workspace, to_pane.as_deref())?
        }
        Command::SessionImportInternal { pane } => carry::import(pane.as_deref())?,
        Command::Panes { agent } => agent::list_panes(agent.json)?,
        Command::Devtools { agent } => open_devtools(agent.pane.as_deref()).await?,
        Command::Action { done, agent, args } => {
            let code = action::run(agent.pane.as_deref(), done, &args)?;
            if code != 0 {
                std::process::exit(code);
            }
        }
        Command::Profile {
            action: ProfileAction::List { json },
        } => chrome::list_profiles(json)?,
        Command::Mcp { agent } => mcp::serve(agent.pane.as_deref())?,
        Command::Record { action } => {
            let (method, params, agent) = match action {
                RecordAction::Start {
                    interval,
                    learn,
                    agent,
                } => (
                    "record-start",
                    json!({ "interval": interval, "learn": learn }),
                    agent,
                ),
                RecordAction::Stop { no_send, agent } => {
                    ("record-stop", json!({ "send": !no_send }), agent)
                }
                RecordAction::Status { agent } => ("record-status", json!({}), agent),
                RecordAction::Wait { timeout, agent } => {
                    let result = learn::wait(
                        agent.pane.as_deref(),
                        None,
                        std::time::Duration::from_secs(timeout),
                    )?;
                    print_learn(&result, agent.json);
                    return Ok(());
                }
            };
            agent::run(agent.pane.as_deref(), method, params, agent.json)?;
        }
        Command::Learn {
            goal,
            timeout,
            interval,
            agent,
        } => {
            let result = learn::ask(
                agent.pane.as_deref(),
                &goal,
                interval,
                std::time::Duration::from_secs(timeout),
            )?;
            print_learn(&result, agent.json);
        }
        Command::Playbook { action } => match action {
            PlaybookAction::Show { target, pane } => {
                playbook::show(&playbook_target(target, pane.as_deref())?)?
            }
            PlaybookAction::Path { target, pane } => {
                playbook::print_path(&playbook_target(target, pane.as_deref())?)?
            }
            PlaybookAction::Write {
                target,
                append,
                pane,
            } => {
                let mut content = String::new();
                std::io::Read::read_to_string(&mut std::io::stdin(), &mut content)
                    .context("cannot read the playbook from stdin")?;
                let path =
                    playbook::write(&playbook_target(target, pane.as_deref())?, &content, append)?;
                println!("wrote {}", path.display());
            }
            PlaybookAction::List => playbook::list()?,
        },
        Command::Tab { action } => {
            let (method, params, agent) = match action {
                TabAction::List { agent } => ("tabs", json!({}), agent),
                TabAction::Switch { index, agent } => ("tab", json!({ "index": index }), agent),
                TabAction::New {
                    url,
                    reload,
                    new,
                    agent,
                } => {
                    let url = url.map(|value| resolve_url_argument(&value, &working_directory));
                    (
                        "tab-new",
                        json!({ "url": url, "reload": reload, "new": new }),
                        agent,
                    )
                }
                TabAction::Close { index, agent } => {
                    ("tab-close", json!({ "index": index }), agent)
                }
                TabAction::Engine {
                    engine,
                    index,
                    agent,
                } => (
                    "tab-engine",
                    json!({ "engine": engine, "index": index }),
                    agent,
                ),
            };
            agent::run(agent.pane.as_deref(), method, params, agent.json)?;
        }
        // Without a ref there is no snapshot element to read, so the page's text comes from
        // `eval`, which every engine answers; it is printed the way `text <ref>` prints, so a
        // caller reading `--json` gets `{"text": …}` either way.
        Command::Text { r#ref: None, agent } => {
            let result = agent::request(
                agent.pane.as_deref(),
                "eval",
                json!({ "script": PAGE_TEXT_SCRIPT }),
            )?;
            let text = result
                .get("value")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("");
            let result = json!({ "text": text });
            if agent.json {
                println!("{}", agent::render_json("act", &result));
            } else {
                print!("{}", agent::render("act", &result));
            }
        }
        // A value from stdin is a secret by contract: the page's reply carries the field's value
        // back for anything but a password input (a username field, a token box), and `run`
        // would print it. Say only that it worked.
        fill @ Command::Fill { stdin: true, .. } => {
            let (method, params, agent) = agent_call(fill, &working_directory)?;
            agent::request(agent.pane.as_deref(), method, params)?;
            if agent.json {
                println!("{}", json!({ "ok": true }));
            } else {
                println!("ok");
            }
        }
        other => {
            let (method, params, agent) = agent_call(other, &working_directory)?;
            agent::run(agent.pane.as_deref(), method, params, agent.json)?;
        }
    }

    Ok(())
}

/// The site a `tweb playbook` command is about: the one named, or the page in the pane.
fn print_learn(result: &serde_json::Value, as_json: bool) {
    if as_json {
        println!("{result}");
    } else {
        print!("{}", learn::render(result));
    }
}

pub(crate) fn playbook_target(target: Option<String>, pane: Option<&str>) -> Result<String> {
    if let Some(target) = target {
        return Ok(target);
    }
    let status = agent::request(pane, "status", json!({}))
        .context("no site given and no browser pane to read one from")?;
    Ok(active_tab_url(&status).unwrap_or_default())
}

/// The URL of the active tab in a `status` result. Status has no top-level `url`; each tab
/// carries its own.
fn active_tab_url(status: &serde_json::Value) -> Option<String> {
    let tabs = status.get("tabs")?;
    let active = tabs.get("active").and_then(serde_json::Value::as_u64);
    tabs.get("tabs")?
        .as_array()?
        .iter()
        .find(|tab| {
            tab.get("active").and_then(serde_json::Value::as_bool) == Some(true)
                || tab.get("index").and_then(serde_json::Value::as_u64) == active
        })?
        .get("url")?
        .as_str()
        .map(str::to_string)
}

/// The value `tweb fill --stdin` reads: everything on stdin, less one trailing newline, so
/// `pass show … | head -1` and `printf '%s'` give the same value. An empty value is refused: an
/// empty pipe (a `pass` that failed to decrypt) must not silently clear the field.
fn read_fill_value(mut input: impl std::io::Read) -> Result<String> {
    let mut value = String::new();
    input
        .read_to_string(&mut value)
        .context("cannot read the fill value from stdin")?;
    if value.ends_with('\n') {
        value.pop();
        if value.ends_with('\r') {
            value.pop();
        }
    }
    if value.is_empty() {
        anyhow::bail!("tweb fill --stdin: stdin was empty; nothing filled");
    }
    Ok(value)
}

/// `tweb text` without a ref. `innerText` keeps the page's line breaks, which an element's text
/// (collapsed to one line) does not; the document element covers a page without a body.
const PAGE_TEXT_SCRIPT: &str =
    "String((document.body || document.documentElement)?.innerText ?? '').trim()";

/// Map a page-driving subcommand onto its JSON-RPC method and params.
fn agent_call(
    command: Command,
    working_directory: &Path,
) -> Result<(&'static str, serde_json::Value, AgentOptions)> {
    let act = |r#ref: String, action: &str, value: Option<String>| json!({ "ref": r#ref, "action": action, "value": value });
    Ok(match command {
        // `back`, `forward` and `reload` are commands, not hosts: as URLs they became
        // `https://back`, a DNS failure that left every following read on an error page.
        Command::Navigate {
            url,
            reload,
            new,
            agent,
        } => match url.trim().to_ascii_lowercase().as_str() {
            "back" => ("back", json!({}), agent),
            "forward" => ("forward", json!({}), agent),
            "reload" => ("reload", json!({}), agent),
            _ => {
                let url = resolve_url_argument(&url, working_directory);
                (
                    "navigate",
                    json!({ "url": url, "reload": reload, "new": new }),
                    agent,
                )
            }
        },
        Command::Back { agent } => ("back", json!({}), agent),
        Command::Forward { agent } => ("forward", json!({}), agent),
        Command::Reload { agent } => ("reload", json!({}), agent),
        Command::Status { agent } => ("status", json!({}), agent),
        Command::Diag { agent } => ("diag", json!({}), agent),
        Command::Extensions { agent } => ("extensions", json!({}), agent),
        Command::EngineLog { limit, agent } => ("engine-log", json!({ "limit": limit }), agent),
        Command::Snapshot { text, agent } => (
            "snapshot",
            json!({ "mode": if text { "text" } else { "interactive" } }),
            agent,
        ),
        Command::Query { selector, agent } => ("query", json!({ "selector": selector }), agent),
        Command::Click { r#ref, agent } => ("act", act(r#ref, "click", None), agent),
        Command::Hover { r#ref, agent } => ("act", act(r#ref, "hover", None), agent),
        Command::Fill {
            r#ref,
            value,
            stdin,
            agent,
        } => {
            let value = match value {
                Some(value) if !stdin => value,
                _ => read_fill_value(std::io::stdin().lock())?,
            };
            ("act", act(r#ref, "fill", Some(value)), agent)
        }
        Command::Select {
            r#ref,
            value,
            agent,
        } => ("act", act(r#ref, "select", Some(value)), agent),
        Command::Check { r#ref, agent } => ("act", act(r#ref, "check", None), agent),
        Command::Uncheck { r#ref, agent } => ("act", act(r#ref, "uncheck", None), agent),
        Command::Text {
            r#ref: Some(r#ref),
            agent,
        } => ("act", act(r#ref, "text", None), agent),
        Command::Html { r#ref, agent } => ("act", act(r#ref, "html", None), agent),
        Command::Type { text, agent } => ("type", json!({ "text": text }), agent),
        Command::Press {
            key,
            modifiers,
            agent,
        } => (
            "press",
            json!({ "key": key, "modifiers": modifiers }),
            agent,
        ),
        Command::Eval { script, agent } => ("eval", json!({ "script": script }), agent),
        Command::Screenshot { path, agent } => {
            // Without a path the PNG comes back as base64 and nothing is written, so
            // there is nothing to resolve.
            let path = path.map(|value| resolve_output_path(&value, working_directory));
            ("screenshot", json!({ "path": path }), agent)
        }
        Command::FullScreenshot { path, agent } => {
            // Same resolution as `screenshot`, and the same reason: the engine writes the
            // file from its own directory rather than the caller's.
            let path = path.map(|value| resolve_output_path(&value, working_directory));
            ("full-screenshot", json!({ "path": path }), agent)
        }
        Command::Device { name, reset, agent } => {
            ("device", json!({ "name": name, "reset": reset }), agent)
        }
        Command::Pdf { path, agent } => {
            // Same resolution as the screenshot path, and for the same reason: the engine
            // writes the file from its own directory, not the caller's.
            let path = path.map(|value| resolve_output_path(&value, working_directory));
            ("pdf", json!({ "path": path }), agent)
        }
        Command::Capture { path, limit, agent } => {
            // Same resolution as the screenshot path: the screenshot inside the capture is
            // written by the engine, from the engine's directory rather than the caller's.
            let path = path.map(|value| resolve_output_path(&value, working_directory));
            ("capture", json!({ "path": path, "limit": limit }), agent)
        }
        Command::InspectElement { send, agent } => {
            ("inspect-element", json!({ "send": send }), agent)
        }
        Command::Float { agent } => ("float", json!({}), agent),
        Command::Pin { agent } => ("pin", json!({}), agent),
        Command::Link {
            owner,
            ttl,
            clear,
            agent,
        } => {
            let owner = owner.or_else(|| {
                std::env::var("TMUX_PANE")
                    .ok()
                    .filter(|pane| !pane.is_empty())
                    .map(|pane| format!("pane {pane}"))
            });
            (
                "link",
                json!({ "owner": owner, "ttl": ttl, "clear": clear }),
                agent,
            )
        }
        Command::Console {
            limit,
            clear,
            agent,
        } => ("console", json!({ "limit": limit, "clear": clear }), agent),
        Command::Network {
            limit,
            clear,
            agent,
        } => ("network", json!({ "limit": limit, "clear": clear }), agent),
        Command::Errors { limit, agent } => ("errors", json!({ "limit": limit }), agent),
        Command::Tabs { agent } => ("tabs", json!({}), agent),
        Command::Wait {
            selector,
            text,
            url,
            load,
            ms,
            timeout,
            agent,
        } => (
            "wait",
            json!({
                "selector": selector, "text": text, "url": url,
                "load": load, "ms": ms, "timeout": timeout,
            }),
            agent,
        ),
        other => anyhow::bail!("command not yet implemented: {other:?}"),
    })
}

/// Runs the browser frontend in the current pane.
///
/// `tweb` is a single multi-call executable, so the pane frontend runs in this very process
/// rather than being spawned as a separate binary. That is what keeps version skew from
/// appearing between the CLI and the frontend (DESIGN.md 4.1).
async fn run_pane(url: Option<&str>, browser: &BrowserOptions) -> Result<()> {
    browser.check_transparent()?;
    // The frontend locates the engine paths itself. If the CLI guessed and passed them in, the
    // binary and the app directory could end up mismatched (node_modules/electron has a
    // package.json too), and being the same process there is no reason to pass them anyway.
    // An omitted URL is a request to restore the tmux window session.
    let options = tweb_pane::PaneOptions {
        engine: match browser.engine() {
            BrowserEngineArg::Electron => tweb_pane::BrowserEngine::Electron,
            BrowserEngineArg::Chrome => tweb_pane::BrowserEngine::Chrome,
            BrowserEngineArg::Webkit => tweb_pane::BrowserEngine::Webkit,
        },
        frame_rate: browser.max_frame_rate(),
        adaptive_frame_rate: browser.adaptive(),
        restore_session: url.is_none(),
        ssh: browser.ssh_target()?,
        transparent: browser.transparent,
    };
    tweb_pane::run_with_options(url.unwrap_or("about:blank"), options).await
}

/// What a split pane runs: the command line, and whether it goes through the default shell.
#[derive(Debug, Clone, PartialEq, Eq)]
enum PaneCommand {
    /// `NAME=VALUE` pairs and the argv, which tmux execs directly. Given more than one argument,
    /// tmux runs them as they are instead of handing one string to `default-shell -c`. That shell
    /// was fish here, and `fish -c` cost 150-280ms on every split (zsh: 10-30ms) before tweb
    /// started, then stayed resident as the pane's parent for the pane's whole life. Measured
    /// 2026-11-23; see keyolk/tweb#301.
    Direct { env: Vec<String>, argv: Vec<String> },
    /// One shell command line. Kept for `--ssh`: ssh finds its agent, keys and config through the
    /// environment the person's shell sets up, which the tmux server's environment may not have.
    Shell(String),
}

/// Arguments for tmux split-window. Knowing the calling pane, we split the window that pane
/// belongs to rather than the client's active window.
fn split_window_args(pane: Option<&str>, command: &PaneCommand) -> Vec<String> {
    // -P -F makes tmux print the new pane's id once the pane exists.
    let mut args = ["split-window", "-h", "-p", "50", "-P", "-F", "#{pane_id}"]
        .map(String::from)
        .to_vec();
    if let Some(pane) = pane {
        args.extend(["-t".to_string(), pane.to_string()]);
    }
    match command {
        PaneCommand::Direct { env, argv } => {
            for pair in env {
                args.extend(["-e".to_string(), pair.clone()]);
            }
            args.extend(argv.iter().cloned());
        }
        PaneCommand::Shell(line) => args.push(line.clone()),
    }
    args
}

/// The split pane's command: `tweb __pane <options> [url]` with `env` set for it alone.
fn pane_command(
    executable: &str,
    browser: &BrowserOptions,
    url: Option<&str>,
    env: &[(String, String)],
) -> PaneCommand {
    let mut argv = vec![executable.to_string(), "__pane".to_string()];
    argv.extend(browser.pane_args());
    argv.extend(url.map(str::to_string));
    if browser.ssh.is_some() {
        let mut line = String::new();
        for (name, value) in env {
            line.push_str(&format!("{name}={} ", shell_quote(value)));
        }
        let quoted: Vec<String> = argv.iter().map(|arg| shell_quote(arg)).collect();
        line.push_str(&quoted.join(" "));
        return PaneCommand::Shell(line);
    }
    PaneCommand::Direct {
        env: env
            .iter()
            .map(|(name, value)| format!("{name}={value}"))
            .collect(),
        argv,
    }
}

/// Creates a pane via tmux split-window and runs `tweb __pane` inside it.
/// `beside` splits that pane instead of the calling one; `extra_env` is set for the new pane only.
async fn split_and_run_pane(
    url: Option<&str>,
    browser: &BrowserOptions,
    _horizontal: bool,
    beside: Option<&str>,
    extra_env: &[(&str, &str)],
) -> Result<String> {
    // Re-invoke the same executable through an internal subcommand. Nothing looks up a separate
    // binary, so a split pane cannot end up running a different build than this CLI.
    let executable = std::env::current_exe().context("cannot resolve the running tweb binary")?;
    let pane_bin_str = executable.to_string_lossy().to_string();

    // The split pane is this same executable, so it resolves the Electron engine and its app code
    // by the same rules — from where the binary lives, not from the directory `tweb split` was run
    // in. Resolving them here instead looked for `electron/` under the cwd, so a split opened from
    // inside a checkout ran that checkout's older app code. Only an explicit override is passed on.
    let mut env = Vec::new();
    for name in [
        "TWEB_ELECTRON",
        "TWEB_ELECTRON_DIR",
        "TWEB_WEBKIT",
        "TWEB_NATIVE_INPUT",
    ] {
        if let Ok(value) = std::env::var(name) {
            env.push((name.to_string(), value));
        }
    }
    for (name, value) in extra_env {
        env.push((name.to_string(), value.to_string()));
    }

    let command = pane_command(&pane_bin_str, browser, url, &env);
    let target_pane = beside
        .map(str::to_string)
        .or_else(|| std::env::var("TMUX_PANE").ok());
    let split_args = split_window_args(target_pane.as_deref(), &command);
    let output = std::process::Command::new("tmux")
        .args(split_args)
        .output()
        .context("cannot run tmux")?;

    if !output.status.success() {
        anyhow::bail!(
            "tmux split-window failed ({}): {}",
            output.status,
            String::from_utf8_lossy(&output.stderr).trim()
        );
    }
    let pane = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if !pane.starts_with('%') {
        anyhow::bail!("tmux split-window printed no pane id: {pane:?}");
    }
    // split-window returning means the pane exists; asking tmux again catches a pane whose
    // command exited at once (a bad binary path) before the caller is told it is there.
    let alive = std::process::Command::new("tmux")
        .args(["display-message", "-p", "-t", &pane, "#{pane_id}"])
        .output()
        .map(|out| out.status.success() && String::from_utf8_lossy(&out.stdout).trim() == pane)
        .unwrap_or(false);
    if !alive {
        anyhow::bail!("tmux pane {pane} is gone right after split-window");
    }
    Ok(pane)
}

/// `tweb devtools`: ask the pane for its page's DevTools URL and open it beside that pane.
///
/// The URL is Chrome's own DevTools page, served by the engine Chrome over its debugging port, so
/// the new pane is a Chrome-engine pane too: it reaches 127.0.0.1 on the same machine, and its
/// origin is the one the engine Chrome allows (see `chromeArgs` in electron/cdp/connection.cjs).
async fn open_devtools(pane: Option<&str>) -> Result<()> {
    // Which page to inspect is the user's choice, not something to infer: without `--pane` the
    // Chrome-engine panes are listed and one is picked, rather than the caller having to look a
    // pane id up first, or getting whichever pane happens to sit next to the shell.
    let picked;
    let pane = match pane {
        Some(pane) => pane,
        None => {
            picked = pick_inspect_target()?;
            picked.as_str()
        }
    };
    let result = agent::request(Some(pane), "devtools", json!({}))?;
    // WebKit has no inspector page to put in a pane: the engine opens Safari's Web Inspector itself
    // and says so.
    if result.get("opened").is_some() {
        if let Some(message) = result.get("message").and_then(serde_json::Value::as_str) {
            println!("{message}");
        }
        return Ok(());
    }
    let Some(url) = result.get("url").and_then(serde_json::Value::as_str) else {
        let message = result
            .get("message")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("the pane did not return a DevTools URL");
        anyhow::bail!("{message}");
    };
    // Beside the inspected pane, which is not necessarily the one `tweb devtools` was typed in.
    // A pane started outside tmux is named `pid-<N>` and has nothing to split; the DevTools pane
    // then opens beside the caller instead.
    let beside = pane.starts_with('%').then(|| pane.to_string());
    let browser = BrowserOptions {
        engine: Some(BrowserEngineArg::Chrome),
        frame_rate: None,
        adaptive_frame_rate: false,
        no_adaptive_frame_rate: false,
        ssh: None,
        transparent: false,
    };
    split_and_run_pane(
        Some(url),
        &browser,
        false,
        beside.as_deref(),
        &[("TWEB_START_VIMIUM", "0")],
    )
    .await?;
    Ok(())
}

/// The pane `tweb devtools` inspects when none was named: the only Chrome-engine pane, or the one
/// picked from a numbered list.
fn pick_inspect_target() -> Result<String> {
    use std::io::{BufRead, IsTerminal, Write};
    let targets = agent::inspect_targets();
    match targets.as_slice() {
        [] => anyhow::bail!("no Chrome-engine pane is running (open one with --engine chrome)"),
        [only] => {
            eprintln!("inspecting {} {}", only.pane, describe_target(only));
            return Ok(only.pane.clone());
        }
        _ => {}
    }
    let listing = targets
        .iter()
        .enumerate()
        .map(|(index, target)| {
            format!(
                "  {}) {:<5} {}{}",
                index + 1,
                target.pane,
                describe_target(target),
                if target.nearby { "" } else { "  (elsewhere)" }
            )
        })
        .collect::<Vec<_>>()
        .join("\n");
    if !std::io::stdin().is_terminal() {
        anyhow::bail!("several Chrome-engine panes are running; pass --pane:\n{listing}");
    }
    eprintln!("Inspect which page?\n{listing}");
    let mut stderr = std::io::stderr();
    loop {
        write!(stderr, "number [1]: ")?;
        stderr.flush()?;
        let mut line = String::new();
        if std::io::stdin().lock().read_line(&mut line)? == 0 {
            anyhow::bail!("no pane picked");
        }
        let line = line.trim();
        let choice = if line.is_empty() {
            Ok(1)
        } else {
            line.parse::<usize>()
        };
        match choice {
            Ok(number) if (1..=targets.len()).contains(&number) => {
                return Ok(targets[number - 1].pane.clone());
            }
            _ => eprintln!("pick a number from 1 to {}", targets.len()),
        }
    }
}

fn describe_target(target: &agent::InspectTarget) -> String {
    let title: String = target.title.chars().take(48).collect();
    let url: String = target.url.chars().take(60).collect();
    if title.is_empty() {
        url
    } else {
        format!("{title} — {url}")
    }
}

fn shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

#[cfg(test)]
mod tests {
    use std::ffi::OsString;
    use std::path::Path;

    use clap::Parser;

    use super::{
        default_open_args, resolve_output_path, resolve_url_argument, split_window_args, Cli,
        Command,
    };

    #[test]
    fn engine_paths_is_a_command_of_its_own_not_an_open_url() {
        // `default_open_args` turns an unknown first word into `open <url>`; this must not.
        let cli = Cli::try_parse_from(default_open_args(vec![
            OsString::from("tweb"),
            OsString::from("engine-paths"),
            OsString::from("--json"),
        ]))
        .expect("engine-paths should parse");
        assert!(matches!(cli.command, Command::EnginePaths { json: true }));
    }

    #[test]
    fn leading_pane_flag_is_accepted_before_the_subcommand() {
        let parse = |v: &[&str]| {
            Cli::try_parse_from(default_open_args(v.iter().map(OsString::from).collect()))
        };
        for form in [
            ["tweb", "--pane", "%7", "status"].as_slice(),
            ["tweb", "--pane=%7", "status"].as_slice(),
            ["tweb", "status", "--pane", "%7"].as_slice(),
        ] {
            let cli = parse(form).unwrap_or_else(|e| panic!("{form:?}: {e}"));
            let dbg = format!("{cli:?}");
            assert!(dbg.contains("\"%7\""), "{form:?} lost the pane: {dbg}");
        }
        // Nested subcommands and a trailing `--` keep working.
        parse(&["tweb", "--pane", "%7", "tab", "new", "about:blank"]).expect("nested");
    }

    /// Agents reach for `tab list`; it has to be `tabs`, `--json` and `--pane` included.
    #[test]
    fn tab_list_and_ls_are_tabs() {
        use super::TabAction;
        for word in ["list", "ls"] {
            let cli = Cli::try_parse_from(["tweb", "tab", word, "--pane", "%476", "--json"])
                .unwrap_or_else(|e| panic!("tab {word}: {e}"));
            let Command::Tab {
                action: TabAction::List { agent },
            } = cli.command
            else {
                panic!("tab {word} parsed as {:?}", cli.command);
            };
            assert_eq!(agent.pane.as_deref(), Some("%476"));
            assert!(agent.json);
        }
    }

    /// `tweb text` alone reads the page; with a ref it still reads that element.
    #[test]
    fn text_ref_is_optional() {
        let cli = Cli::try_parse_from(["tweb", "text", "--pane", "%3"]).expect("parse");
        assert!(matches!(cli.command, Command::Text { r#ref: None, .. }));
        let cli = Cli::try_parse_from(["tweb", "text", "a"]).expect("parse");
        let (method, params, _) =
            super::agent_call(cli.command, Path::new("/")).expect("element text");
        assert_eq!(method, "act");
        assert_eq!(params["ref"], "a");
        assert_eq!(params["action"], "text");
    }

    #[test]
    fn no_subcommand_opens_the_browser() {
        let cli = Cli::try_parse_from(default_open_args(vec![OsString::from("tweb")]))
            .expect("bare tweb should parse as open");
        match cli.command {
            Command::Open { browser, url } => {
                assert!(url.is_none());
                // Unset on the command line, so config.toml (or its default) decides.
                assert_eq!(browser.frame_rate, None);
                assert!(!browser.no_adaptive_frame_rate);
            }
            other => panic!("bare tweb parsed as {other:?}"),
        }
    }

    /// `tweb split --ssh` re-runs this binary as `__pane` through a shell command line, so the
    /// value has to survive quoting — including the pass-through form that starts with a flag.
    #[test]
    fn ssh_survives_the_split_command_line() {
        let cli = Cli::try_parse_from([
            "tweb",
            "split",
            "--frame-rate",
            "30",
            "--adaptive-frame-rate",
            "--ssh",
            "-J bastion me@box",
            "http://localhost:3000",
        ])
        .expect("split --ssh should parse");
        let Command::Split { browser, .. } = cli.command else {
            panic!("not a split");
        };
        // Electron without consulting `engine.chrome_sites`, which would read config.toml.
        let browser = browser.with_engine_for(Some("http://localhost:3000"));
        assert!(matches!(
            browser.engine,
            Some(super::BrowserEngineArg::Electron)
        ));
        let target = browser.ssh_target().unwrap().unwrap();
        assert_eq!(target.destination, "me@box");
        let command = super::pane_command("/bin/tweb", &browser, None, &[]);
        let super::PaneCommand::Shell(line) = command else {
            panic!("an ssh pane goes through the shell: {command:?}");
        };
        assert!(line.ends_with("'--ssh=-J bastion me@box'"), "{line}");
        // And the pane parses what the split wrote.
        let pane =
            Cli::try_parse_from(["tweb", "__pane", "--ssh=-J bastion me@box", "about:blank"])
                .expect("__pane --ssh= should parse");
        let Command::PaneInternal { browser, .. } = pane.command else {
            panic!("not a pane");
        };
        assert_eq!(browser.ssh.as_deref(), Some("-J bastion me@box"));
    }

    #[test]
    fn ssh_refuses_the_engines_that_cannot_proxy_one_pane() {
        let cli =
            Cli::try_parse_from(["tweb", "open", "--engine", "chrome", "--ssh", "box"]).unwrap();
        let Command::Open { browser, .. } = cli.command else {
            panic!("not an open");
        };
        assert!(browser.ssh_target().is_err());
    }

    #[test]
    fn transparent_reaches_the_split_pane_and_only_on_electron() {
        let cli = Cli::try_parse_from([
            "tweb",
            "split",
            "--frame-rate",
            "30",
            "--adaptive-frame-rate",
            "--transparent",
            "--engine",
            "electron",
        ])
        .unwrap();
        let Command::Split { browser, .. } = cli.command else {
            panic!("not a split");
        };
        assert!(browser.check_transparent().is_ok());
        assert_eq!(
            browser.pane_args().last().map(String::as_str),
            Some("--transparent")
        );
        for engine in ["chrome", "webkit"] {
            let cli =
                Cli::try_parse_from(["tweb", "open", "--engine", engine, "--transparent"]).unwrap();
            let Command::Open { browser, .. } = cli.command else {
                panic!("not an open");
            };
            assert!(browser.check_transparent().is_err(), "{engine}");
        }
    }

    #[test]
    fn explicit_arguments_are_not_rewritten() {
        let args = vec![OsString::from("tweb"), OsString::from("--version")];
        assert_eq!(default_open_args(args.clone()), args);
    }

    #[test]
    fn local_paths_resolve_against_the_calling_directory() {
        let directory = Path::new("/Users/example/project");
        assert_eq!(
            resolve_url_argument("./README.md", directory),
            "file:///Users/example/project/README.md"
        );
        assert_eq!(
            resolve_url_argument("../docs/계획 #1.md", directory),
            "file:///Users/example/docs/%EA%B3%84%ED%9A%8D%20%231.md"
        );
        assert_eq!(
            resolve_url_argument("example.com", directory),
            "example.com"
        );
    }

    /// `tweb navigate back` loaded https://back, failed DNS, and every read after it ran on the
    /// error page. History words map onto their own commands, even with a `./back` file around.
    #[test]
    fn navigate_history_words_are_history_commands() {
        let directory = std::env::temp_dir().join(format!("tweb-nav-{}", std::process::id()));
        std::fs::create_dir_all(&directory).expect("dir");
        std::fs::write(directory.join("back"), "").expect("file");
        for (word, method) in [
            ("back", "back"),
            ("Forward", "forward"),
            ("reload", "reload"),
        ] {
            let cli = Cli::try_parse_from(["tweb", "navigate", word]).expect("parse");
            let (called, params, _) = super::agent_call(cli.command, &directory).expect("call");
            assert_eq!(called, method, "{word}");
            assert_eq!(params, serde_json::json!({}));
        }
        let cli = Cli::try_parse_from(["tweb", "navigate", "back.example.com"]).expect("parse");
        let (called, params, _) = super::agent_call(cli.command, &directory).expect("call");
        assert_eq!(called, "navigate");
        assert_eq!(params["url"], "back.example.com");
        let _ = std::fs::remove_dir_all(&directory);
    }

    /// A page already open in a tab is switched to, not loaded again; `--reload` and `--new` are
    /// the two ways out of that, and they cannot both be asked for.
    #[test]
    fn navigate_reload_and_new_reach_the_engine() {
        let directory = std::env::temp_dir().join(format!("tweb-nav-flags-{}", std::process::id()));
        std::fs::create_dir_all(&directory).expect("dir");
        let call = |args: &[&str]| {
            let cli = Cli::try_parse_from(args).expect("parse");
            super::agent_call(cli.command, &directory).expect("call").1
        };
        let plain = call(&["tweb", "navigate", "https://a.test/"]);
        assert_eq!(
            (plain["reload"].as_bool(), plain["new"].as_bool()),
            (Some(false), Some(false))
        );
        assert_eq!(
            call(&["tweb", "navigate", "https://a.test/", "--reload"])["reload"],
            true
        );
        assert_eq!(
            call(&["tweb", "navigate", "https://a.test/", "--new"])["new"],
            true
        );
        assert!(
            Cli::try_parse_from(["tweb", "navigate", "https://a.test/", "--reload", "--new"])
                .is_err()
        );
        let _ = std::fs::remove_dir_all(&directory);
    }

    /// `fill --stdin` takes the value off the command line; the plain form keeps working, and
    /// giving both is refused rather than guessing which one was meant.
    #[test]
    fn fill_takes_its_value_from_the_argument_or_stdin_not_both() {
        let parsed = Cli::try_parse_from(["tweb", "fill", "e", "hello"]).expect("parse");
        assert!(matches!(
            parsed.command,
            Command::Fill { stdin: false, ref value, .. } if value.as_deref() == Some("hello")
        ));
        let parsed = Cli::try_parse_from(["tweb", "fill", "e", "--stdin"]).expect("parse");
        assert!(matches!(
            parsed.command,
            Command::Fill {
                stdin: true,
                value: None,
                ..
            }
        ));
        assert!(Cli::try_parse_from(["tweb", "fill", "e", "x", "--stdin"]).is_err());
        assert!(Cli::try_parse_from(["tweb", "fill", "e"]).is_err());
    }

    #[test]
    fn fill_stdin_drops_one_trailing_newline_and_refuses_empty() {
        let read = |text: &str| super::read_fill_value(text.as_bytes());
        assert_eq!(read("s3cret\n").unwrap(), "s3cret");
        assert_eq!(read("s3cret\r\n").unwrap(), "s3cret");
        assert_eq!(read("s3cret").unwrap(), "s3cret");
        assert_eq!(read("two\n\n").unwrap(), "two\n");
        assert_eq!(read(" padded ").unwrap(), " padded ");
        assert!(read("").is_err());
        assert!(read("\n").is_err());
    }

    /// `tweb link` is the controller's heartbeat: owner and ttl go through as given, and
    /// `--clear` drops the link.
    #[test]
    fn link_carries_owner_ttl_and_clear() {
        let directory = std::env::temp_dir();
        let cli = Cli::try_parse_from([
            "tweb",
            "link",
            "--owner",
            "cc-mods %42",
            "--ttl",
            "20",
            "--pane",
            "%43",
        ])
        .expect("parse");
        let (called, params, agent) = super::agent_call(cli.command, &directory).expect("call");
        assert_eq!(called, "link");
        assert_eq!(
            params,
            serde_json::json!({ "owner": "cc-mods %42", "ttl": 20, "clear": false })
        );
        assert_eq!(agent.pane.as_deref(), Some("%43"));
        let cli = Cli::try_parse_from(["tweb", "link", "--owner", "x", "--clear"]).expect("parse");
        let (_, params, _) = super::agent_call(cli.command, &directory).expect("call");
        assert_eq!(params["clear"], true);
        assert_eq!(params["ttl"], 30);
    }

    // 2026-11-23: one command string made tmux run it through `default-shell -c`, which was fish
    // here: 150-280ms on every split before tweb started, and a fish left as the pane's parent.
    // More than one argument makes tmux exec them directly; the environment goes through `-e`.
    #[test]
    fn a_split_pane_is_execed_without_the_shell() {
        let cli = Cli::try_parse_from([
            "tweb",
            "split",
            "--engine",
            "chrome",
            "--frame-rate",
            "30",
            "--adaptive-frame-rate",
            "https://a.test/?q=1 2",
        ])
        .unwrap();
        let Command::Split { browser, .. } = cli.command else {
            panic!("not a split");
        };
        let env = [(
            "TWEB_ELECTRON_DIR".to_string(),
            "/a dir/electron".to_string(),
        )];
        let command = super::pane_command(
            "/opt/my tweb/tweb",
            &browser,
            Some("https://a.test/?q=1 2"),
            &env,
        );
        assert_eq!(
            split_window_args(Some("%42"), &command),
            vec![
                "split-window",
                "-h",
                "-p",
                "50",
                "-P",
                "-F",
                "#{pane_id}",
                "-t",
                "%42",
                "-e",
                "TWEB_ELECTRON_DIR=/a dir/electron",
                "/opt/my tweb/tweb",
                "__pane",
                "--engine",
                "chrome",
                "--frame-rate",
                "30",
                "--adaptive-frame-rate",
                "https://a.test/?q=1 2",
            ]
        );
        // What the pane receives parses back to the same options, spaces and all.
        let super::PaneCommand::Direct { argv, .. } = command else {
            panic!("not direct");
        };
        let pane = Cli::try_parse_from(&argv).expect("the pane parses its argv");
        let Command::PaneInternal { browser, url, .. } = pane.command else {
            panic!("not a pane");
        };
        assert_eq!(url.as_deref(), Some("https://a.test/?q=1 2"));
        assert!(matches!(
            browser.engine,
            Some(super::BrowserEngineArg::Chrome)
        ));
    }

    #[test]
    fn split_targets_the_calling_pane() {
        let line = super::PaneCommand::Shell("tweb __pane".into());
        assert_eq!(
            split_window_args(Some("%42"), &line),
            vec![
                "split-window",
                "-h",
                "-p",
                "50",
                "-P",
                "-F",
                "#{pane_id}",
                "-t",
                "%42",
                "tweb __pane"
            ]
        );
        assert_eq!(
            split_window_args(None, &line),
            vec![
                "split-window",
                "-h",
                "-p",
                "50",
                "-P",
                "-F",
                "#{pane_id}",
                "tweb __pane"
            ]
        );
    }

    /// The bug this guards: picking `node_modules/electron` as the app directory
    /// makes Electron load itself instead of TWeb, and the pane stays blank.
    /// The bug this guards: a relative screenshot path was sent to the engine verbatim,
    /// and the engine resolved it against *its* cwd — the Electron app directory. In a dev
    /// checkout that wrote the PNG into the source tree while the caller found nothing.
    #[test]
    fn screenshot_paths_resolve_against_the_calling_directory() {
        let directory = Path::new("/Users/example/project");
        assert_eq!(
            resolve_output_path("shot.png", directory),
            "/Users/example/project/shot.png"
        );
        assert_eq!(
            resolve_output_path("./out/shot.png", directory),
            "/Users/example/project/out/shot.png"
        );
        assert_eq!(
            resolve_output_path("../shot.png", directory),
            "/Users/example/shot.png"
        );
        // Whitespace around a shell-quoted path is the caller's, not part of the name.
        assert_eq!(
            resolve_output_path("  shot.png  ", directory),
            "/Users/example/project/shot.png"
        );
    }

    #[test]
    fn an_absolute_screenshot_path_is_left_where_the_caller_put_it() {
        let directory = Path::new("/Users/example/project");
        assert_eq!(
            resolve_output_path("/tmp/shot.png", directory),
            "/tmp/shot.png"
        );
        // Still normalized, so the engine never has to interpret a `..` of its own.
        assert_eq!(
            resolve_output_path("/tmp/a/../shot.png", directory),
            "/tmp/shot.png"
        );
    }
}
