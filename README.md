# TWeb

TWeb is a terminal-native browser runtime that runs Chromium (Electron), the user's own Google Chrome (over CDP) or macOS WebKit pages as pane processes on top of Ghostty/Kitty and tmux.

```text
Ghostty / Kitty
└── tmux
    ├── agent pane
    ├── server pane
    └── TWeb browser pane
```

## Demo

![TWeb float mode demo](media/tweb-float-demo.gif)

## Features

- **Floating mode** — press `w` to detach the page into an OS desktop window. Fullscreen via the command palette takes another monitor while the terminal stays operational.
- **Command palette** — press `c` for a fuzzy-search menu of actions: Open in Chrome, Fullscreen, and more.
- **Agent control** — drive the page from a CLI or MCP agent over a per-pane unix socket, on the same screen the user is watching.

See [docs/FEATURES.md](docs/FEATURES.md) for details.

## Core principles

- **tmux-native**: tmux is the authority for sessions, windows, panes, resize, focus and lifecycle.
- **Terminal graphics-native**: Kitty graphics on stock Ghostty/Kitty, with no terminal fork required.
- **Browser mode**: input ownership is split between tmux shortcuts and browser shortcuts, per client mode.
- **Shared browser profile**: every browser pane shares one persistent Chromium profile — cookies, storage and history are the same across panes and across restarts.
- **Agent control on the user's own screen**: an agent drives the very page the user is looking at, over a per-pane unix socket, with no separate headless session.

Read the [Status](#status) section before switching to TWeb as a daily browser. It states what runs,
what is broken today, and which Chrome behaviours are deliberately not attempted.

## Installation

```sh
make install              # ~/.local/bin/tweb
make install PREFIX=/usr/local
make uninstall
```

Prebuilt binaries are attached to each `v*` release with a `checksums.txt`, for macOS and Linux on
arm64 and amd64. `tweb_<version>_darwin_<arch>.tar.gz` holds `tweb`, `twebd`, `tweb-webkit` and
`tweb-native-input`; `tweb_<version>_linux_<arch>.tar.gz` holds `tweb` and `twebd` (built on Ubuntu
22.04, glibc 2.35 or newer; the WebKit host and the pointer helper are macOS-only). The binaries go
side by side on `PATH` (`tweb` finds its helpers beside itself). Pushing a `v*` tag that matches the workspace version runs `.github/workflows/release.yml`.

Only the binary gets installed. The Electron app code (`main.cjs`, `preload.cjs` and friends, 198KB)
is embedded in the binary and unpacked into `~/.cache/tweb/app-<hash>` on first run. The directory
name is a content hash, so the binary and the preload can never drift apart.

The Electron **runtime** is 295MB and is not embedded. When missing, it is fetched once on first run
(into `~/.cache/tweb/electron-<version>`, verified against `SHASUMS256.txt`) and used from the cache
thereafter. Running inside the workspace prefers `electron/node_modules`, and a system `electron`
takes precedence over the download. Set `TWEB_NO_AUTO_INSTALL=1` to block the automatic install, or
`TWEB_ELECTRON=<binary>` to point at one yourself. `TWEB_CACHE_DIR` changes the cache location.

### Linux, and machines you reach over SSH (Coder, dev VMs)

TWeb builds and runs on Linux x64 and arm64 with the same `make install`. The terminal stays on
your laptop; tweb, tmux and the engine run on the remote machine. Run `tweb doctor` there first —
it reports each of the points below.

- **Electron's shared libraries.** The runtime download is the official Linux zip, which expects the
  usual desktop libraries. A minimal image (a Coder workspace, a container) has none of them, and
  `tweb doctor` lists the ones `ldd` cannot resolve. On Ubuntu 24.04:

  ```sh
  sudo apt-get install --no-install-recommends curl unzip ca-certificates libnss3 libatk-bridge2.0-0t64 \
    libcups2t64 libgtk-3-0t64 libgbm1 libxkbcommon0 libasound2t64 libxcomposite1 libxdamage1 \
    libxrandr2 fonts-dejavu-core fonts-noto-cjk
  ```

  (Drop the `t64` suffixes on 22.04.) `curl` and `unzip` fetch and unpack the runtime on first run;
  without them the first pane fails with "cannot run curl". Without fonts the engine starts and
  draws every glyph as nothing.
- **No display server is needed.** With neither `DISPLAY` nor `WAYLAND_DISPLAY` set, the engine
  starts on Chromium's headless Ozone platform with SwiftShader for GL, so WebGL works. Floating
  mode (`w`) needs a real display and says so instead.
- **The renderer sandbox.** Chromium sandboxes page renderers with unprivileged user namespaces or
  a setuid `chrome-sandbox`. Many containers allow neither — a Coder workspace has
  `user.max_user_namespaces = 0` and no `CAP_SYS_ADMIN`, so even a setuid helper fails there. TWeb
  then refuses to start and says why. It does not turn the sandbox off by itself: if you accept
  that a compromised renderer would not be contained, `export TWEB_NO_SANDBOX=1` allows it, and
  `tweb diag` reports `sandboxed: false` from then on.
- **Frames travel inline.** When the terminal is on another machine (`SSH_CONNECTION`/`SSH_TTY` in
  the pane, or on the tmux client attached to it), whole frames go as `t=d` inline PNG rather than
  as frame files the laptop could never open, and are paced to a link budget of 4MB/s
  (`TWEB_REMOTE_BUDGET`, bytes per second). `TWEB_FRAME_TRANSPORT=file|direct` overrides the choice;
  `tweb doctor` and `tweb diag` show the medium in use and why.
- **Pixel size.** Coder's SSH server forwards rows and columns but not pixels. TWeb then asks your
  terminal for its cell size through tmux and renders at your laptop's resolution and scale. If your
  terminal does not answer, set it yourself: `TWEB_CELL_SIZE=18x36` (device pixels per cell).
- **tmux.** Run `tweb doctor --fix` on the remote machine for its tmux settings (passthrough,
  extended keys; tmux 3.4 is fine). Ghostty's own settings live on your laptop — run
  `tweb doctor --fix` there for those.
- **A tmux on the laptop too.** Ghostty → laptop tmux → `warren ssh` → remote tmux → tweb works,
  given three things. Both tmuxes need passthrough (`allow-passthrough all` on the laptop, which
  `tweb doctor --fix` sets there; `on` or `all` on the remote). And tweb has to know where the
  laptop pane is, because nothing on the remote machine can see the laptop tmux: `warren ssh`
  writes `~/.warren/outer-tmux` on the remote machine while your terminal is in tmux, and removes
  it when it ends.

  ```json
  {"left":12,"top":1,"visible":true,"at":1796313568}
  ```

  `left`/`top` are the laptop pane's `pane_left`/`pane_top` (0-based cells), `visible` whether
  that pane is on screen (its window active in an attached session, not hidden by a zoomed pane),
  and `at` the Unix time of the last write — rewrite it at least every 20s, or tweb ignores the file
  after 60s. Any other setup can write the same file by hand or from a tmux hook;
  `TWEB_OUTER_TMUX_FILE` names another path, and `TWEB_OUTER_TMUX=0` turns all of this off.
  With the file present, every graphics sequence is wrapped once per tmux and addressed on the
  laptop terminal's screen, frames go inline as over SSH, and a laptop pane that is not on screen
  gets no frames until it is shown again. `tweb doctor` and `tweb diag` say which laptop pane
  they found. Asking the terminal for its cell size through both tmuxes may get no answer; set
  `TWEB_CELL_SIZE` then.
- **macOS-only parts.** `--engine webkit` (WKWebView) is refused on Linux, and the Chrome engine and
  `tweb chrome` handoff assume a local desktop Chrome.

## Commands

The official executable is `tweb`. `twb` is an optional alias.

```sh
# Open in the current pane. With no arguments this behaves like open and restores the previous state
tweb

# Use the explicit subcommand when passing a URL or any open option
tweb open https://localhost:5173

# Create a tmux browser pane (default: Electron, adaptive: 30fps after input, 4fps idle)
tweb split https://localhost:5173

# Open on the macOS WebKit engine (`--engine tauri` is the old name and still works)
tweb split --engine webkit https://localhost:5173

# Run the pages in your own (managed) Google Chrome — Okta device trust, Endpoint Verification
tweb split --engine chrome https://sendbird.okta.com/

# Put the pane on a remote host's network: its localhost is the remote's (see "Remote network")
tweb split --ssh coder.regular http://localhost:3000

# A local Markdown file opens rendered (GFM), with its relative links and images working
tweb split ./README.md

# Let the terminal background show through pages without a background colour
tweb open --transparent ./notes.html

# Tune the active maximum frame rate
# adaptive uses the given value while active and drops to at most 4fps when idle
tweb open --frame-rate 24 --adaptive-frame-rate https://localhost:5173

# Pin the given frame rate instead
tweb open --frame-rate 15 --no-adaptive-frame-rate https://localhost:5173

# Drive a specific pane's browser from an agent or the CLI
tweb panes
tweb snapshot --pane %3
tweb click a --pane %3
tweb screenshot shot.png --pane %3

# Save the page as a PDF (caller-specified path, or base64 without one)
tweb pdf report.pdf --pane %3

# Recent network requests (--clear resets the buffer)
tweb network --limit 50 --pane %3

# Capture the whole page, including content below the fold
tweb full-screenshot full.png --pane %3

# Emulate a mobile device viewport (--reset clears it)
tweb device "iPhone 12" --pane %3
tweb device --reset --pane %3

# Console + network + screenshot in one call
tweb capture --pane %3

# The element the user picked in inspect mode (selector, HTML, text, box)
tweb inspect-element --pane %3

# ...and paste it, with a screenshot of the element, into the agent pane beside it
tweb inspect-element --send --pane %3

# Record while the user reproduces a bug; stop writes timeline.md and pastes its path to the agent
tweb record start --pane %3
tweb record stop --pane %3        # --no-send to only write it
# Show a flow once so agents can repeat it: the stop also asks for the site's playbook
tweb record start --learn --pane %3
tweb playbook show                # what agents learned about the page's site
# The agent asks to be shown, and waits: the pane shows "● SHOW ME: <goal>" until gR or :decline
tweb learn "buy the item with 쿠페이" --pane %3
tweb playbook write < coupang.md  # the lesson, into the site's file

# Supervisor status, stop and restart. status ends with whether the engine runs this build's app:
# a daemon keeps the app its first pane named, so after `make install` it says "stale engine"
# until `tweb daemon restart` (make install prints the same warning)
tweb daemon status
tweb daemon restart

# Look at the page an agent drives in a pane on another machine (see "Watching a pane")
tweb watch --ssh devbox --pane %3

# Hand a site that needs real Chrome to Chrome
tweb chrome open https://argocd.example.com/

# Diagnose the environment
tweb doctor

# Install the Ghostty Cmd passthrough and tmux CSI-u/mouse settings as a separate include file
tweb doctor --fix
```

`tweb --help` also lists `resource` and `profile`. Those are **placeholders for unbuilt
subsystems** — each one parses its arguments and then exits with
`command not yet implemented`. They are listed here so nobody discovers it mid-migration; see
[Status](#status). `chrome` is built — see [Sites that need real Chrome](#sites-that-need-real-chrome).

## Settings

Preferences live in `config.toml`, next to the files `tweb doctor --fix` writes
(`${TWEB_CONFIG_DIR:-${XDG_CONFIG_HOME:-~/.config}/tweb}/config.toml`).

```sh
tweb config                          # every setting, its value, and where it came from
tweb config set scroll.invert true   # write one value (validated against the schema)
tweb config unset scroll.invert      # back to the default
tweb config edit                     # $EDITOR; a new file lists every setting commented out
```

| Setting | Default | Takes effect |
|---|---|---|
| `scroll.invert` | `false` | live |
| `scroll.distance` | `100` | live |
| `input.native` | `true` | live |
| `zoom.default` | `0.8` | next new tab |
| `frame_rate.max` | `30` | next `tweb open` |
| `frame_rate.adaptive` | `true` | next `tweb open` |
| `frame_rate.typing_paint` | `typing` (`always`, `off`) | live |
| `agent.cdp` | `true` | live |
| `keys.map` | `[]` — e.g. `["n=j", "e=k", "-x"]` | live |
| `memory.renderer_limit_mb` | `1536` (0 turns it off) | live |
| `page.transparent` | `false` | next new tab |
| `downloads.dir` | system Downloads | next engine start |
| `ime.slot_cells` | `3` | live |
| `search.engine` | `google` (or `duckduckgo`, `bing`, `brave`, `kagi`, `ecosia`, `perplexity`, or a URL with `%s`) | live |
| `search.suggest` | `off` (an engine name or a URL with `%s` turns on omnibox suggestions; every keystroke typed there then goes to that provider) | live |

"Live" means a running pane picks the change up within a second, no restart. An environment variable
that already set one of these (`TWEB_DEFAULT_ZOOM`, `TWEB_FRAME_RATE`, `TWEB_ADAPTIVE_FRAME_RATE`,
`TWEB_DOWNLOAD_DIR`, `TWEB_IME_SLOT_CELLS`) still wins over the file, and a flag on `tweb open` wins
over both. The list itself is `electron/settings-schema.json`, shared by the CLI and the engine.

`page.transparent` (or `tweb open --transparent` for one pane) lets the terminal show through pages
that paint no background of their own: the frame keeps its alpha channel and is placed under the
text, so the terminal's background colour, opacity and blur show wherever the page is clear. Pages
with a background of their own are unaffected. A transparent tab sends whole frames only, because a
damage patch is a second image over the base one and its clear pixels would show the stale frame
beneath. Electron engine only (Chrome's screencast is JPEG; the WebKit host has no transparent
path). The floating window (`w`) relays JPEG, so a clear page is black there.

Wheel direction needs no setting to match macOS: the terminal has already applied natural scrolling
when it reports the wheel, and TWeb follows the report. `scroll.invert` is for wanting it the other way.

Inside tmux the terminal can only report the mouse in cells and a trackpad as wheel notches. On macOS
`tweb-native-input` (installed beside `tweb`) watches the real pointer and the real scroll gesture, so a
drag is drawn pixel by pixel and a trackpad scrolls by its own deltas, inertia included. It needs no
permission: mouse and scroll events are readable by any process, and it reads nothing else. It only acts
while the pointer is over the pane in the window in front, and leaves the terminal's reports alone
otherwise. `tweb config set input.native false` turns it off.

## Extensions

TWeb loads **unpacked** extensions from its managed source directory at engine startup:

```text
~/Library/Application Support/tweb-electron/extensions/<extension>/manifest.json
```

Copy an unpacked extension directory there, then restart every TWeb pane. TWeb never loads from or
writes to the Chrome profile in place, and it does not parse CRX files or download updates. Load
order is the sorted directory name. Refused or degraded extensions are explained by
`tweb engine-log --pane %N`; `loadExtension` succeeding by itself is not treated as evidence that an
extension works.

The support boundary is measured rather than claimed:

- **uBlock Origin Lite (Manifest V3) works.** TWeb creates a versioned runtime copy under
  `~/Library/Application Support/tweb-electron/extension-runtime/`, applies a narrow Electron
  compatibility adapter, and leaves the unpacked source byte-for-byte unchanged. In a real hidden
  pane its actual EasyList rules removed both known ad requests while leaving the control request
  intact. On a remote ad-block test page it reduced 99 resource loads to 67 and seven iframes to one.
- **uBlock Origin (Manifest V2) cannot block here.** Electron 43 does not expose
  `chrome.webRequest` to extensions. It loads and looks healthy while blocking nothing, so TWeb
  refuses it with the reason instead of offering false protection.
- **Manifest V2 content-script-only extensions can work.** This is measured in an offscreen window;
  MV2 is not rejected merely for its version.
- **Popup-only extensions do not work.** A tmux pane has no browser toolbar, and Electron does not
  expose `chrome.action` through which a popup could be opened. Extensions requiring any other
  missing API are refused rather than partially loaded.

uBlock Origin Lite's popup/dashboard and cosmetic filtering that requires `userScripts` remain
unavailable. When several Electron engines share one profile, one process owns an extension service
worker; its DNR rules still apply to the other panes, but filter-list updates require restarting all
TWeb panes together.

## Sites that need real Chrome

Some pages refuse to work anywhere but Google Chrome. Okta's Device Trust is the reason: the
check is an attestation performed by an extension inside a *managed* Chrome and evaluated on
every authentication. A user agent string cannot answer it, and neither can a copied session
cookie — the cookie is what the check produces, not what it accepts. TWeb does not pretend
otherwise, and DESIGN.md names both shortcuts in its non-goals:

> - Do not imitate Google Chrome by spoofing the User-Agent.
> - Do not replicate Okta session cookies automatically or continuously.

What TWeb offers instead is the real thing. `--engine chrome` runs the pane's pages in the user's
own Google Chrome, driven over the DevTools protocol, so Chrome answers the check itself.

Rather than remembering the flag, pin each site to its page engine once:

```bash
tweb config set engine.chrome_sites okta.com,accounts.google.com,argo.example.com
tweb config set engine.webkit_sites localhost
tweb config set engine.electron_sites login.okta.com  # a narrower exception to okta.com
```

An entry covers its host and every subdomain (`okta.com` matches `sendbird.okta.com`, not
`notokta.com`). The most specific entry across the three lists wins; an equal tie prefers Chrome,
then WebKit, then Electron. Then:

- `tweb open`/`tweb split URL` without `--engine` opens a listed site on its pinned engine and says so
  on stderr; an explicit `--engine` still overrides it.
- One pane can hold tabs on all three engines. A URL typed in its omnibox, a followed top-page link,
  or a new tab for a pinned site opens on that engine **in the same tab place**. The page reloads
  there; cookies and history do not move between engines.
- A server **redirect** does not move the tab. Moving an SSO chain mid-way loses the state/PKCE
  cookies it started with, so the engine badge turns amber (`electron → chrome?`) instead. Click it
  to see the current engine, the pin, unavailable engines and the switch actions.
- The badge is grey on the pane's ordinary engine, blue after a manual switch, green on the engine a
  site is pinned to, and amber on a mismatch. The command palette offers all three switches, and
  `:engine chrome` / `tweb tab engine chrome` do the same. `c` still opens a separate Chrome pane.
- `--ssh` panes stay on Electron: the proxy is Electron's session, while Chrome is shared and WebKit
  has no per-pane proxy. Their badge explains that the other engines are unavailable.

This is the support path for company-required extensions too. Endpoint Verification reads
`chrome.enterprise.deviceAttributes` and `platformKeys` and talks to its native host; Cyberhaven talks
to `com.cyberhaven.nativeproxy` and watches `webRequest` and `downloads`. Electron exposes none of
those APIs to extensions and WebKit runs no Chrome extensions, and faking them would mean claiming a
managed Chrome that is not there. On the Chrome engine the machine policy installs both into TWeb's
Chrome profile, and they run for real.

Directly:

```bash
tweb open --engine chrome https://argocd.example.com/
tweb split --engine chrome https://sendbird.okta.com/
```

Measured on a managed Mac (Chrome 154): the pane landed on the Okta dashboard without a password
prompt — macOS Extensible SSO answers Chrome and not Electron — and Chrome's machine policy
force-installed the managed extensions (Endpoint Verification, Cyberhaven) into TWeb's Chrome
profile within seconds. See [Browser engines](#browser-engines-and-frame-policy) for what that engine
is and how it compares.

**Signing in to Google.** Google refuses sign-in inside the engine — "Couldn't sign you in. This
browser or app may not be secure." — and it is right to: the engine's Chrome is headless
(`HeadlessChrome` in its user agent) and driven over CDP (`navigator.webdriver` is `true`), which is
what that check exists to stop. TWeb does not hide either. Sign in once in an ordinary Chrome window
on the same profile instead:

```bash
tweb chrome login                      # opens accounts.google.com; sign in, then Cmd-Q that window
tweb chrome login https://example.com  # any other site that blocks automated browsers
```

That window has no DevTools port and no automation flags, so it is a plain Chrome; the session it
stores lands in the profile every `--engine chrome` pane uses (measured: a cookie survives a
normal-window run and is read back by the engine). It refuses to start while an `--engine chrome`
pane holds the profile, because Chrome cannot open one profile twice. Nothing is copied from your own
Chrome. A pane that reaches Google's refusal page shows these steps in its place.

When Chrome cannot be driven — a policy that forbids remote debugging, which `tweb doctor` checks —
the fallback is a manual handoff:

```bash
tweb chrome open https://argocd.example.com/    # the whole site, in Chrome
tweb chrome status                              # bridge, tmux-chrome, Chrome
```

**Hand over the site, not the identity provider.** An SSO login is a redirect chain that ends
back where it started — `/auth/login` sets a state cookie, the IdP authenticates, the
`/callback` needs that cookie again — and a browser boundary anywhere inside it breaks the
flow. Routing only `*.okta.com` was tried and produced exactly that: the login started in TWeb
and the callback landed in Chrome, where dex answered `Bad Request — User session error`,
because the cookie it was looking for was in the other browser's store. Two browsers cannot
share one OAuth flow. So open the *entry point* in Chrome and let the whole chain happen
there.

[tmux-chrome](https://github.com/keyolk/tmux-chrome) is preferred when it is running, because
the tab then joins this tmux window's Chrome tab group and the handoff stays part of the same
workspace. Without it the URL still opens, through `open -a "Google Chrome"`. Neither path
reads or writes the Chrome profile: they hand over a URL and nothing else.

## Remote network (`--ssh`)

`tweb open --ssh <dest>` and `tweb split --ssh <dest>` put the pane's network on a remote host. The
pane runs `ssh -N -D 127.0.0.1:<free port> <dest>` and sends every request through that SOCKS
proxy — `localhost` included, and host names are resolved on the far side — so a dev server
bound to the remote's loopback opens as `http://localhost:<port>` with no `-L` per port.

```sh
tweb split --ssh me@box http://localhost:5173
tweb split --ssh "-J bastion -p 2222 me@box" http://localhost:8080   # ssh flags pass through
tweb split --ssh coder.regular http://localhost:3000                 # after `coder config-ssh`
tweb split --ssh coder:owner/workspace http://localhost:3000         # without it: coder ssh --stdio
```

- **The tunnel is the pane's.** ssh starts before the pane takes the terminal, so a password,
  passphrase or host-key question is asked in the pane and answered there. It stops when the pane
  closes, and it cannot outlive the pane: ssh runs under a guard that kills it when the pane's
  process is gone, however it went (verified with `kill -9`).
- **A separate profile per destination.** Panes share one profile by design, but a proxied pane's
  `localhost:3000` is a different site from the local one under the same name, so sharing would
  send each one's cookies to the other and restore remote tabs onto the local network. The pane
  uses `remote/<dest>/` inside the profile directory instead. It persists, so the remote app's
  login survives a reconnect. The trade: it starts signed out of everything else and without the
  shared profile's extensions.
- **Electron engine only, and its own engine process.** The Chrome engine's browser is shared by
  every Chrome pane, and the WebKit host has no per-pane proxy, so `--ssh` with either is refused
  rather than quietly loading pages on the local network. A proxied pane is not hosted by `twebd`
  either: a proxy is per session and hosted panes share one.
- WebRTC is limited to the proxy, so a page cannot learn the local machine's addresses.
- A tunnel that drops (three missed 15s keepalives) is not reconnected. Pages then fail with a
  proxy error; reopen the pane. `tweb diag --json` reports `remote` (destination, proxy, profile),
  and ssh's own stderr is in `~/.cache/tweb/logs/ssh-<pane>.log`.

## Watching a pane from another machine (`tweb watch`)

`tweb watch` shows the page that an agent drives in a tweb pane on another machine. The page is
drawn in the pane where you run `tweb watch`. You attach when you need to look, and you leave
with `q`. While you watch, the page is laid out for your pane, and the agent can see that.

```sh
tweb watch --pane %5
tweb watch --ssh devbox --pane %1
tweb watch --via 'warren ssh --no-companions default --' --pane %3
```

`--ssh` accepts a host or an alias from SSH config and runs without a TTY. For a different
transport, `--via` accepts a shell command prefix. tweb passes the relay command as one argument.
The transport runs that command on the destination, carries stdin and stdout unchanged, and
sends any diagnostics to stderr. The destination must have `tweb` on its PATH.

For a Warren workspace previously passed as a positional argument, use the explicit `--via`
form above.

- **Page frames, not terminal output.** The engine sends PNG frames of the active tab. Your tweb
  scales them to your pane and draws them with your terminal's rules. The remote pane's escape
  sequences never travel, so your tmux and the remote tmux do not have to agree on wrapping or
  offsets.
- **The page takes your screen.** A person who attached is the one looking, so the remote page
  is laid out in your pane's cells and pixels instead of being shrunk from the agent pane's shape,
  so it reads as it does in a tweb pane of your own and frames need no resize. Only when your
  cells are wider than the engine's (a scale-1 engine watched from a Retina screen) does the page
  keep the engine's cell width, and the frames are scaled to your pane. With several
  watchers, the one holding the input decides, else the one who attached or resized last. When
  the last watcher leaves, the page goes back to the pane's own size. The agent reads this in
  `tweb status` under `watch`: `watchers`, `input` (`agent` or `person`) and `viewport` (null
  while the page has the pane's size).
- **Only what changed is sent.** A paint that changed less than 40% of the page goes as a patch:
  a PNG of the changed rectangle, which the viewer draws into the image on screen (a Kitty frame
  edit, `a=f`). A typed character or a hint label is 1-30KB, and it goes as soon as it is painted.
  Larger changes go as whole frames. A repaint that changed nothing is not sent, and the viewer
  draws each whole frame under the image id that is not on screen before it deletes the old one,
  so the page does not blank while a large frame crosses the link.
- **The image stays in your pane.** Under tmux, every image command moves the cursor to your
  pane first. When tmux stops showing the pane (another window, a zoomed pane), the viewer deletes
  the image on that client directly, and draws the last frame again when the pane comes back.
- **View only, until you take the input.** `c` takes the input. Your keys then go to the remote
  pane's own key handling, so `f`, `v`, the palette and the other pane keys work as if you sat at
  that pane; clicks and the wheel go to the page. A pane whose tweb predates this sends your keys
  to the page only. `Ctrl-]` gives the input back. While you hold it, the
  agent's input commands (`click`, `press`, `type`, `navigate`, tab changes, `tweb action`) fail
  with "a person has control of this pane". The agent's reads (`snapshot`, `text`, `screenshot`)
  still work. Closing the viewer gives the input back too.
- **A hidden pane is laid out while you watch.** A hidden pane normally collapses its surface
  (see [Browser engines and frame policy](#browser-engines-and-frame-policy)). A watch keeps the
  surface at full size for as long as it is connected. The pane's own terminal still gets no
  frames.
- **Whole frames are paced for the link.** The default is 10 whole frames per second (`--fps`, at
  most 30); patches are not paced. A slow link drops frames: the engine keeps only the newest one,
  and it waits while more than 2MB is unsent.
- **The far end ends with you.** The viewer runs `tweb __watch-relay` on the pane's machine. The
  relay exits when its stdin closes, or after 30 seconds without the viewer's heartbeat. The
  heartbeat also covers transports that leave commands running when a client disconnects. The
  relay passes on each read as it arrives.
- **Where the time goes.** Every frame and patch carries `ms`: `wait` (the paint waiting for its
  turn), `encode`, `input` (since this watcher's last input) and `at` (the engine's clock when it
  was sent). `TWEB_WATCH_TRACE=<file>` makes the viewer log each key it reads, each line it
  receives with that `ms`, and each draw, all with its own clock in ms.
- **Both ends need this version.** A pane whose tweb is older answers that it does not know
  `watch`. Update tweb on that machine and reopen the pane.

Measured from a laptop to a warren workspace (aarch64), on a hidden pane: the first frame arrived
1.1s after `tweb watch` started. A 1200x675 frame of a small test page was 21KB. Typing into a
Wikipedia search box through a 1998x1880 watch, each character's change arrived 55-80ms after the
key was sent, as a 28-34KB patch. With whole frames only, every change was a 1MB frame and the
page streamed 4.6MB/s; with patches it streamed 6-60KB/s.

The relay once used `std::io::copy`, which on Linux splices the socket into the pipe. On a warren
workspace that held a frame in the relay until the next input went the other way: a frame reached
the viewer 0.4-1.9s after the engine sent it, while a reader on the engine's socket had it within
2ms. With a plain read and write loop, a `j` scroll through a 1414x1344 watch shows its first
740-880KB frame 100-120ms after the key (engine 53-71ms of it), and frames leave the relay within
4ms.

## Carrying a sign-in to a workspace pane (`tweb session carry`)

`tweb session carry` copies this laptop's cookies for chosen domains into a tweb pane on a warren
workspace. An agent there can then use a site you are signed in to here, without your password.
The laptop pane asks you first.

```sh
tweb session carry default .airbusan.com --pane %3          # into the only tweb pane on "default"
tweb session carry default .airbusan.com --to-pane %7        # into a chosen pane there
tweb-laptop session carry default .airbusan.com              # an agent on the workspace asks
```

- **Only listed domains go.** The person lists them per workspace in `config.toml`. `.example.com`
  is the domain and every subdomain; `example.com` is that host alone. `tweb config set` refuses
  `carry.*` keys, so edit the file.

  ```toml
  [carry.workspaces.default]
  domains = [".airbusan.com", ".samsungfire.com"]
  ```

- **Corporate sign-in never goes by default.** Google (`google.com`, `googleusercontent.com`,
  `youtube.com`), Okta, Microsoft sign-in, `live.com` and `slack.com` are refused even when listed.
  Use `WARREN_SHARE_TWEB` or a handoff instead. `allow_sso = [".google.com"]` lifts one entry,
  exactly as written.
- **You type the code.** The laptop pane shows a bar: what goes, where, and a two-letter code. Type
  the code to allow; `Esc`, `Ctrl-C` or three wrong codes refuse. Only keys from the pane's
  terminal answer. While the bar is up, every agent call to that pane except `status` fails with
  "a carry is waiting for the person's answer", so an agent can neither type the code nor read it
  with a screenshot. `tmux send-keys` still reaches the pane like your own keys; the code only
  makes that harder.
- **An agent's request checks that you are there.** `tweb-laptop` marks the request as remote. The
  engine asks `~/.claude/hooks/presence.py`: `present` shows the bar for 30 seconds; `reachable`
  shows it for 60 seconds and rings a banner that names the pane (never the code); `absent` fails
  at once with "the person is not at the laptop".
- **A grant covers later carries.** An agent that works on its own cannot wait for you at every
  carry. `--grant 12h` asks for more on the same bar ("allow this and the next 12h of carries"):
  after you type the code, carries of the same domains to the same workspace go without a bar until
  the grant runs out, even when you are away. A request that adds a domain is not covered. Grants
  last 12 hours at most, live only in the laptop engine's memory (an engine restart drops them),
  and never cover a sign-in domain lifted by `allow_sso`. Every carry a grant allows is still
  recorded, and the laptop pane flashes it.

  ```sh
  tweb-laptop session carry default .airbusan.com --grant 12h   # asks once
  tweb session grants                                           # workspace, domains, time left
  tweb session revoke default                                   # take them back (all, without a name)
  ```

- **Values travel on stdin only.** The engine hands the cookies to `tweb __carry-push`, which writes
  them to the stdin of `warren ssh <ws> -- tweb __session-import`. They are never an argument, a
  log line or an answer; the agent gets counts. Both ends append a line without values to
  `~/.local/state/tweb/carry.log`.
- **Session cookies on the workspace.** The expiry is dropped, so the cookies go when the workspace
  engine restarts. Carry again just before the work that needs them. Partitioned (CHIPS) cookies
  are skipped and counted.
- **Electron engine, both ends.** A Chrome or WebKit tab is refused. The workspace's tweb must have
  this version: an older one answers that it does not know `__session-import`. A macOS engine
  refuses to import carried cookies, since that is the laptop end.

## Local Markdown

A local `.md`/`.markdown` file — a path or a `file://` URL — opens rendered as GitHub-flavoured
Markdown (tables, task lists, strikethrough, autolinks, heading anchors) instead of as raw text.
The engine answers `file:` itself and renders a Markdown document requested as a page, so the
page's URL stays the file's own: `./docs/setup.md` and `images/arch.png` resolve as they do on disk,
a link to another `.md` opens rendered too, and reload re-reads the file. A script that `fetch()`es
a `.md` still gets its source. Raw HTML in the document is kept (`<details>`, `<img width>`) but the
page runs no script and loads no frame. The renderer is [marked](https://github.com/markedjs/marked)
18.0.14, vendored as its single published file (`electron/vendor/`, MIT). Electron engine only.

## Agent control (CLI · MCP)

Finishing frontend work in the terminal means agents have to be able to drive the same browser. A
running browser pane opens a unix socket in the runtime directory (`agent-%3.sock`), and both the
`tweb` CLI and `tweb mcp` attach to it over line-delimited JSON-RPC. No separate headless session is
started, so **the screen the agent operates is the screen the user is looking at**.

The refs are the same values the `f` hints draw as labels. When an agent clicks `@a`, the user watches
the very element that carried the `a` badge get pressed, and a human looking at the screen can say
"press a". There is no separate coordinate space and no translation step.

```bash
tweb panes                       # browser panes available to drive
tweb snapshot                    # interactive elements + refs (--text for a reading snapshot)
tweb text                        # the whole page's text (`tweb text a` for one element)
tweb click a                     # trusted native click (isTrusted=true)
tweb fill s "agent@example.com"  # framework-safe value assignment
pass show web/site | head -1 | tweb fill s --stdin  # a secret: not in argv, not printed back
tweb select d Green
tweb press Enter --mod shift
tweb wait --selector "#result" --timeout 5000
tweb errors                      # console errors only
tweb network --limit 40          # requests the page made, with status
tweb eval "location.pathname"
tweb tabs                        # the tabs (`tweb tab list` is the same)
tweb tab new https://localhost:5173
tweb diag                        # pane geometry, zoom, frame and input state
tweb engine-log --limit 40       # engine debug lines (resize and frame accounting)
tweb devtools                    # Chrome DevTools for the page, in a pane beside it (--engine chrome)
```

`tweb devtools` opens Chrome's own DevTools (Elements, Console, Network, Sources…) for a
Chrome-engine pane's page, in a new pane beside it. The DevTools pane starts with TWeb's shortcuts
off so every key reaches DevTools; `Ctrl-/` turns them back on. It needs the engine Chrome to have
been started by this version or later, which allows exactly its own DevTools page to connect to its
debugging port. An engine Chrome started earlier answers with an error: quit it while no
Chrome-engine pane is open, and the next pane starts a new one.

`tweb action -- <command>` runs an [agent-browser](https://github.com/vercel-labs/agent-browser)
command on the pane's tab, for an agent that already speaks agent-browser (and, with a release that
has it, its WebMCP commands). Everything after `--` goes to agent-browser unchanged; tweb finds the
pane's tab among the CDP targets (one engine serves many panes), selects it, and holds a hidden pane's
page at its real size for the run — a bare `agent-browser --cdp` on a hidden pane reads a page one
pixel tall. `close`, `connect`, `launch` and the connection flags are refused: over CDP `close` would
close tweb's engine. It needs agent-browser on PATH (or `TWEB_AGENT_BROWSER`).

The Electron engine keeps no CDP port open. Each `tweb action` run gets an endpoint of its own on
127.0.0.1, at a random port and a path holding a one-time token, that shows only that pane's tab and
relays it through the tab's own debugger; it closes when the run ends (or after a minute if the run
is killed). Commands that would act on the engine rather than the tab (`Browser.close`,
`Target.createTarget`…) are refused there. `agent.cdp = false` refuses `tweb action` on Electron tabs
altogether. A Chrome-engine tab is driven through the engine Chrome's own debugging port.

```bash
tweb action -- snapshot -i
tweb action -- click @e1
tweb action -- get title
```

An agent's commands act on the pane's active tab — the one the person is looking at — so the two
share it, and the tab shows when an agent is at work: while it changes the page (click, fill,
navigate, eval…) an orange frame runs round the page and the status line reads `◐ AGENT <verb>` for
eight seconds after its last such call; the element it acts on is outlined for a moment, labelled
`AGENT click`/`AGENT fill`; a read (snapshot, screenshot) shows `◔ AGENT <verb>` for three seconds.
Input from the person meanwhile is not blocked, only flagged as racing the agent. For work that must
not share a screen with a person, give the agent a pane of its own (`tweb split`).

Output defaults to a human-readable summary; `--json` returns the raw form. `--pane` can be omitted —
with one pane it picks that one, and with several it uses **panes in the same tmux window**. Browsers
in other windows are never candidates, so you can keep a browser open per window without looking up
a pane id every time.

When the problem is the pane rather than the page, look at `diag`. It returns the pane cell/pixel
size, the window content size, zoom, the last frame's size against the expected size, the frame rate
and the input mode all at once, which turns a screen-only symptom like "it isn't keeping up with
resize" into numbers — if the frame size differs from the expected size, those frames are being
dropped. `engine-log` returns the engine lines behind that judgement (`resize generation=…`,
`frame dropped got=… want=…`). Those used to go only to the pane's stderr, so observing them
previously meant relaunching the pane under a separate harness.

An exception the engine catches does not stop it or raise a dialog. It is logged with the pane it
happened in, shown for a few seconds as a red `⚠ engine error` badge in that pane's status line
(the mode is left alone; a repeat of the same failure only raises its count), and counted:
`tweb status` then leads with `engine errors: N (last: …)`, and `--json`/`diag` list the kinds.

`diag`'s `page` is the shortcut runtime's own state — the current mode and its detail, the kind of
picker open with its candidate count and the label being typed, the visual/caret state, the scroll
surface currently held (including which frame it is in), and how many targets `f`/`v` would find
right now. The preload runs in an isolated world and cannot be reached via `eval`, so this path is
the only window into it. If `targets.frames` is 1 but `visual` is 0, for instance, the frame was
recognized but there is nothing inside it to pick.

`snapshot` returns roles, accessible names, values, CSS selectors and screen coordinates together, so
an element an agent verified can be carried straight into test code as a selector. `console`/`errors`
read a buffer accumulated since the page started, so asking after the fact is not too late.

Register it with an MCP client as a stdio server.

```json
{ "mcpServers": { "tweb": { "command": "tweb", "args": ["mcp"] } } }
```

The agent socket is provided by the Electron engine, which also hosts the Chrome and WebKit engines'
pages — so it serves all three.

To teach a coding agent all of this, install the agent skill (`skill/tweb/SKILL.md`, compiled into
the binary so it always matches the `tweb` that wrote it):

```sh
tweb skill install            # for each of Claude Code (~/.claude) and Codex (~/.codex) found here
tweb skill install --claude   # ~/.claude/skills/tweb/SKILL.md ($CLAUDE_CONFIG_DIR when set)
tweb skill install --codex    # ~/.codex/skills/tweb/SKILL.md ($CODEX_HOME), plus a sandbox note
tweb skill print              # to stdout, for any other agent
tweb skill uninstall
```

Rerun `install` after upgrading tweb. It replaces only a copy it wrote itself; a SKILL.md you wrote
is left alone unless you pass `--force`.

## Browser engines and frame policy

`open` and `split` both accept `--engine electron|chrome|webkit`. The default is Electron, or the
engine the first URL is pinned to. Tabs opened later choose independently, so one pane can mix all
three; the engine badge reports and changes the active tab's engine.

- **Electron**: built on Chromium offscreen paint. Provides all current TWeb browser features — Vimium-style modes, tabs/omnibox, visual/inspect, smart copy, detached DevTools. This is the engine every measurement in [Status](#status) was taken on.
- **Chrome**: the pages run in the installed Google Chrome, headless, on a profile of TWeb's own (`<userData>/chrome-profile`, or `TWEB_CHROME_PROFILE`), driven over CDP. Use it for sites that only work in managed Chrome — see [Sites that need real Chrome](#sites-that-need-real-chrome). The Electron process stays the host and the pane logic is the same code: `electron/cdp/` presents each Chrome tab to `main.cjs` as an Electron `BrowserWindow`/`webContents`, and the same `preload.cjs`, byte for byte, is injected into each frame's isolated world. One Chrome serves every pane on the profile and exits with the last of them. `TWEB_CHROME` picks the binary, `TWEB_CHROME_HEADED=1` runs it with a (hidden) window, `TWEB_CDP_TRACE=1` logs the protocol. Because this Chrome has the installed Chrome's bundle id, macOS can send an outside link (Slack, `open URL`) to it instead of to your own Chrome; such a tab — no opener, nobody attached — is closed and its url handed to your Chrome.
- **WebKit (macOS)**: the pages are `WKWebView`s in `tweb-webkit`, a small Rust host the Electron engine starts beside itself. As with Chrome, the Electron process stays the host and the pane logic is the same code: `electron/webkit/` presents each view to `main.cjs` as an Electron `BrowserWindow`/`webContents`, and the same `preload.cjs`, byte for byte, runs in each frame's isolated content world. Input is native `NSEvent`s, so WebKit routes clicks, keys and the wheel into cross-origin frames itself and they arrive trusted. WebKit has no paint event: the host snapshots at the pane's frame rate, drops unchanged pictures, and sends a changed one's dirty box only. `TWEB_WEBKIT` picks the host binary; `TWEB_WEBKIT_PROFILE=1` logs where each frame and eval spent its time.

What the WebKit engine does not have that Electron does — measured where a number is given:

| | WebKit engine |
|---|---|
| Extensions | none: WebKit loads no Chrome extensions |
| `tweb devtools`, inspect `d` | open Safari's Web Inspector on the page (SPI); no element is preselected. Safari > Develop also lists every pane |
| `tweb network` | always empty: WebKit gives an embedder no view of a page's requests |
| `tweb device` | resizes the viewport only; no touch or mobile-viewport emulation |
| Context menu inside an iframe | opens at the frame's own coordinates, so off by the frame's offset |
| Key-to-picture latency (`bench/feel.py`, 2880x1800) | `j` scroll p50 56ms (Electron 3.6ms, Chrome 86ms); `f` label pick p50 17–25ms (Electron 1.1ms). `f` open, rapid `f` and reload-then-`f` match Electron |
| Hosting | each pane runs its own engine, as Chrome panes do; `twebd` hosts Electron pages only |
| Idle cost (`bench/compare.py`, 2880x1800) | 1.6–2% CPU on a static page, where Electron spends 0%: WebKit has no paint event, so a quiet page is watched through quarter-width pictures and only a changed one is taken whole. A change the page makes on its own reaches the pane in p50 131ms (Electron 33ms) |

Everything else was driven side by side with Electron in bare PTYs at 2880x1800 and behaved the same: typing (`hello 한글` through real key bytes), the wheel (375px for three notches at zoom 0.8 on both), `f` hints across a cross-origin iframe, SPA `pushState` routes, `target=_blank` tabs, `window.open` popups kept as tabs with `window.opener` intact, Back (including WebKit's back-forward cache), downloads, `tweb screenshot`/`pdf`/`console`/`snapshot`/`click`, and frames at exactly the pane's pixel size. A page restored from the back-forward cache re-registers its preload, and a navigation WebKit turns into a download is not shown as a failed load.

The Chrome engine was driven through the same scenarios as Electron, side by side in bare PTYs at
2880x1800, through the real key and SGR-mouse paths and the agent socket:

| Area | Chrome vs Electron |
|---|---|
| Keyboard modes | same: scroll, `gg`/`G`, `/` search, `?`, zoom, omnibox, tabs (`t` `J` `K` `x` `X`), `H`/`L`, `r`, insert mode, `f` hints across a cross-origin iframe |
| Mouse | same: hint click, terminal click, drag, wheel distance, clicks inside an out-of-process iframe, context menu and its actions |
| Agent | same: snapshot, fill, select, press, wait, console, errors, network, screenshot, full-screenshot, pdf, device, capture, tabs |
| Page features | same: downloads, alert/confirm answered, print to PDF, popups keeping `window.opener`, resize, audio ownership, paste |
| Frames | idle page sends nothing; a caret blink goes out as a patch; motion is drawn at half resolution until it settles (see below) |
| Better | Cmd-C reaches the system clipboard (Electron's offscreen copy does not); tab titles follow `document.title` live |
| Startup | first frame 1.6–2.1s when Chrome is launched, 0.8–1.7s when it is already running (Electron 0.6–0.8s) |

Differences that remain: TWeb's unpacked-extension directory is not loaded (Chrome has its own,
managed extensions); audio is detected from media elements and `AudioContext`, not from Chrome's
tab state; JavaScript dialogs are answered the way Electron's offscreen window answers them.

Chrome has no damage reporting and no offscreen paint event, so the engine builds both. While the
page moves, the screencast frame itself is drawn, scaled to the pane: it arrives at up to 60fps but
only at CSS-pixel size, half resolution on a Retina pane. 150ms after the last change one device-pixel
`captureScreenshot` replaces it, and its dirty rect is recovered by comparing with the previous capture,
so a caret blink still goes out as a patch. Capturing every frame at device size was the first design
and cost 270–300ms per frame on a playing YouTube video — 6.4 frames/s and 140–190% CPU; drawing motion
from the screencast measured 9.2 frames/s at 23% CPU (Electron: 9.6 at 7%). One Chrome defect is worked around, and measured rather than
assumed: once a tab has been both screencast and captured, Chrome routes mouse input as if it were in
device pixels, so every point lands at `(x, y) / deviceScaleFactor`. The engine measures that with one
probe move and undoes it; `tweb engine-log` shows `chrome input skew … measured, correcting` when it
applies.


Every engine persists the open tab URLs, the active tab and each tab's zoom per tmux window.
Omitting the URL — plain `tweb open` — restores the last state. Naming a URL restores it too and shows
that URL among the tabs: the tab already on that page (any `#fragment` of it), or a new last tab.
A pane keeps one tab per page. `tweb navigate` and `tweb tab new` switch to the tab that already shows
the page and leave it as it is — a half-filled form or a scroll position survives; the output says
the tab was reused. `--reload` loads the page again in that tab, `--new` opens a second tab for it
anyway. A stored session keeps each URL once, so
copies saved before this are dropped on the next restore. Following a link inside a page is left as
the page does it. Electron does not store
`about:blank` or its internal loading/notice pages, so a valid previous session is never overwritten.
With no URL to restore it shows an address prompt rather than a black screen. The Electron persistence
key uses the tmux socket, the session name and the window index, so the same slot is restored across a
tmux server restart. Renaming the session or changing the window index is treated as separate state.

> **The persistence key does not include the pane id, so two browser panes in one tmux window share
> one session slot and the last to exit silently overwrites the other's tabs.** Measured this run:
> four tabs in one pane were replaced by a second pane's single tab, and the key was independently
> re-derived from `sha256('v2', socket, session, window index)` to confirm the collision is
> structural rather than a race. Until it is fixed, keep one browser pane per tmux window if you
> care about the restore.


`--frame-rate N` is the maximum frame rate during the active window right after user input or a resize,
in the range 1–60. Adaptive mode, the default, uses the maximum for 700ms after terminal input or a
resize, then settles by what the page is doing. While the page is still painting on its own — video,
an animation, a canvas — it holds a **playback** rate, and it drops to 4fps once the page stops.
Playback is detected by counting paints over a window rather than by watching for a keystroke, so a
video holds a watchable rate without anyone touching the keyboard, and a page that merely finished
loading still falls all the way to idle.

The playback rate is bounded by bytes per second, not by a fixed number: a small pane keeps the full
rate, and a large one gets what fits in about 60MB/s of raw frames (`TWEB_PLAYBACK_BUDGET`, in bytes per
second), never below 8fps. A 980x456 pane plays at 30fps; a full 2520x1400 Retina pane at about 8–17fps,
rising as frames keep up. The full rate was tried and measured: Ghostty's CPU follows bytes/second, and
on a busy machine that delayed input in other tmux panes (see `electron/frame-rate-policy.cjs`). Whole
frames travel as raw pixels through shared memory on a local Ghostty (a file otherwise), leaving only a
small Kitty graphics command on the tmux/Ghostty stream, and when the writer falls behind, intermediate
frames are dropped and only the latest is kept.
A key typed into a page that plays does not wait for the playback rate. While someone types (3s after
each key), Chromium paints at the full rate and frames are still sent at the playback rate, and each key's
own frames go at the full rate for 200ms; at 2880x1800 that took a key's echo beside an animation from
p50 ~100ms / max ~250ms to ~45ms / ~80ms (`bench/keyvis.py`). It costs browser CPU only while typing;
`frame_rate.typing_paint = "always"` keeps it on, `"off"` turns it off.
`--no-adaptive-frame-rate` pins the given value, holding it even on a still page;
`--adaptive-frame-rate` states the default policy explicitly. `tweb diag` reports which tier is
in force as `frames.rateKind`.

## Browser input modes

The modal shortcuts and mode indicator below are the same code on every engine, which share one
preload runtime. The only per-engine difference is DevTools: Electron opens detached Chromium
DevTools, WebKit the Safari Web Inspector.

`Ctrl-;` and `Ctrl-/` are two independent toggles.

- **`Ctrl-;` — edit mode**: for typing in a rich editor (an artifact, a code editor, a document).
  While this pane has focus, **every key goes to the page as a real key** — Escape, `Ctrl-C`,
  `Ctrl-W`, the tmux prefix (`C-a`), `Ctrl-/` — and TWeb claims none of them. The keys carry the
  macOS editing commands a real key would run, so `Ctrl-A`/`Ctrl-E`/`Ctrl-K`, `Option-←/→`
  (word), `Shift`/`Option-Shift`/`Cmd-Shift`-arrows (select) and `Cmd-Z` work in any text field,
  including one inside an iframe. The badge shows a red **EDIT**. `Ctrl-;` again leaves it.
- **`Ctrl-/` — vimium**: turns Vimium-style normal mode and the TWeb browser shortcuts on and off. With no input element focused, `f`/`j`/`k` and friends work; while typing they are not intercepted and `Esc` clears the focus.

**Edit mode is scoped to the focused pane.** It is a property of the pane (`@tweb_edit`), and tmux
itself switches the client's key table: the moment focus leaves the pane — a mouse click, a
`select-pane`, another window — the client is back on the `root` table before the next key, so no
other pane ever sees edit-mode keys. Coming back to the pane re-arms it. Since the prefix goes to the
page while the pane has focus, leave the pane with the mouse or turn edit mode off with `Ctrl-;`.

| | edit mode on | edit mode off |
|---|---|---|
| **vimium on** | EDIT — every key to the page | N (normal) |
| **vimium off** | EDIT — every key to the page | web only (passthrough table) |

With vimium off and edit mode off ("web only"), keys go to the page natively too and the passthrough
table is armed, but TWeb still owns `Ctrl-C` (quit) and the tab keys. Leaving the TWeb pane or ending
the process restores that client's previous tmux key table.

To use a page's own shortcuts briefly — `j`/`k` in a feed, `m` in a player — enter **insert mode** with
`i` from normal mode. Every key except `Esc` reaches the page as a real engine-generated key event, so
shortcuts on sites that check `isTrusted` work and Korean keys are not converted into command
characters. `Esc` returns to normal mode immediately, and the tmux configuration is left untouched.

When focus moves into a cross-origin iframe (an ad or an embed), that frame's preload does not handle
shortcuts. TWeb tracks which frames can handle shortcuts and sends keys to the main frame in that case,
so `?` and `f` keep working even after clicking an iframe.

Application shortcuts that macOS or the terminal emulator consumes before the PTY cannot reach the web
without extra configuration. `tweb doctor` diagnoses conflicts like Ghostty's `Cmd-K` along with the
tmux CSI-u/mouse/passthrough settings. `tweb doctor --fix` backs up the existing file and installs only
a single marker-delimited include line into the user's Ghostty/tmux config, keeping the actual TWeb
settings in `${XDG_CONFIG_HOME:-~/.config}/tweb/ghostty.conf` and `tmux.conf`. Older inline doctor
blocks and identifiable legacy TWeb bindings are migrated automatically. On a change it also sends a
reload signal to running Ghostty processes.

Ghostty **produces no PTY encoding at all** for `Cmd` combinations — a key probe confirmed that
`Cmd-K`/`Cmd-A` send not a single byte in plain, modifyOtherKeys or Kitty-flag mode. So they are
**carried as private sequences**, the same way `Ctrl-;` is. doctor's `CMD_PASSTHROUGH_KEYS` is the
single definition, and all four layers have to line up for one key to arrive.

1. `keybind = super+k=text:\x1b[5020~` — Ghostty emits the sequence.
2. tmux `user-keys[120]` plus the root/`tweb-pass` bindings — without them tmux re-encodes the leading ESC of a sequence it does not recognise, turning `ESC[5020~` into `ESC[91;3u5020~`.
3. the engine's `CMD_PRIVATE_KEYS` — turns the code back into the original `Cmd` key event.
4. the engine's private sequence parser — it has to recognise this code range.

For editing in a page (edit mode, `Ctrl-;`), `Cmd-Z`, `Cmd-Shift-Z`, `Cmd-B`/`I`/`U`,
`Cmd-Backspace`, `Cmd-Delete` and `Cmd-/` are carried the same way (codes 5032–5039, slots
132–139). Claiming them costs Ghostty's own meaning for the key — `Cmd-Z`/`Cmd-Shift-Z` undo and
redo closing a tab or split — and tmux sends them only to a tweb pane, so a shell beside it gets
nothing rather than a stray code. `Cmd-F` (search) and `Cmd-Enter` (fullscreen) stay Ghostty's.
Run `tweb doctor --fix` to install them; `tweb doctor` lists the slots that are missing.

The bindings live at the **Ghostty root**, not inside a key table. A table can only be entered by
pressing its binding — no action, IPC or escape sequence activates one from outside — so a
table-scoped binding leaves a freshly opened pane unable to deliver `Cmd` until `Ctrl-;` is pressed.
A root binding instead costs the key across all of Ghostty, so the list is limited to shortcuts whose
terminal meaning is expendable. `Cmd-K` only clears the screen, and `Ctrl-L` still does that. `Cmd-A`
selects the scrollback, which is only useful for copying it — and a tweb pane draws a webpage there,
so there is nothing to select.

`Cmd-V` works without being on that list, because it takes a different path. Ghostty's
`paste_from_clipboard` writes the clipboard straight into the PTY, and since the pane turns on
`DECSET 2004` (bracketed paste) that content arrives wrapped in `ESC[200~ … ESC[201~`. On the opening
bracket the engine collects every byte up to the closing one and handles it as a single paste
(`electron/paste-state.cjs`). The body is arbitrary bytes including ESC and arrives across several read
chunks, so it cannot go through the key sequence parser and gets its own state machine. When the
content matches the clipboard, `webContents.paste()` is used so a real paste event fires — pages like
Slack read that event to handle formatting and attachments. Without the bracketing the clipboard is
typed one character at a time, and newlines go out as `Enter`, sending a message midway through a
multi-line paste.

`Cmd-V` alone is **never bound at the root.** Doing that once killed pasting across all of Ghostty, and
there is nothing to gain since the path above already works. A test enforces this.

`Cmd-C`/`Cmd-X` are passed through. `super+x` has no Ghostty default binding at all, so it costs
nothing, and the `copy_to_clipboard` that `Cmd-C` takes is mostly redundant because **`copy-on-select`
defaults to `true` on macOS** — selecting text in the terminal already puts it on the clipboard.
Inside a page, meanwhile, there is no way to copy while typing without `Cmd-C`. For anyone who turned
`copy-on-select` off this trade is a loss, so doctor warns about it under `Ghostty terminal copy`; in
that case bind `copy_to_clipboard` to `super+shift+c` directly.

`Cmd` combinations are always delivered as native key events, regardless of mode. The reason to press
them is the web app's own handler, and those handlers are exactly the ones checking `isTrusted`. To add
a new combination, add one line to `CMD_PASSTHROUGH_KEYS` and one to the engine's `CMD_PRIVATE_KEYS`;
a test catches a layer that falls out of step.

> Ghostty sometimes does not reparse its config even after receiving a reload signal. If a new `Cmd`
> binding does not respond after `doctor --fix`, quit Ghostty entirely (`Cmd-Q`) and start it again.

### Mode indicator

The current mode shows as a single character in the lower right: `N` normal, `E` editable/insert,
`H` hint, `/` search, `V` visual, `I` inspect, `T` tab list, `O` omnibox, `?` shortcut help. Only what
matters — a target count, the kind of selection — is appended briefly beside it.

The two input toggles are a separate badge beside it, not a mode, because they are settings rather
than something the keyboard is doing: with a mode label reporting them, focusing an input showed the
toggle state instead of `E`. The badge appears **only when a toggle is away from its default** — one
that is always lit says nothing — and reads `⌘` when Cmd combinations go to the page, or `web` when
TWeb's shortcuts are off. With both off there is a single `web` badge rather than two, since the pane
is then simply out of the way.

IME composition (Korean and the like) is drawn by the terminal emulator in its own layer. Putting the
Kitty placement above the text (`z >= 0`) hides that layer behind the page image and the syllable being
composed becomes invisible, so the image goes **below** the text (`z=-1`) — tmux's default background
cells that fill the pane are transparent, so the page still shows through. The terminal cursor follows
the web caret — a focused input, or the caret in visual caret mode — and is hidden whenever there is
no caret to sit on, including at startup: a pane inherits the shell's cursor, and left in the corner it
reads as a caret that started in the wrong place. If some terminal
paints those cells opaque, `TWEB_IMAGE_Z=0` returns to the old layering.

The first tab shows a placeholder until the real page commits. Chromium paints nothing until the page
commits, and on a real site that takes seconds — google.com measured 5.5s. The placeholder commits
within 0.5s, and paint holding then keeps that screen up until the real page is ready. The second tab
onward is unaffected, since the previous page is still on screen.

The pane frontend runs on the alternate screen. `tweb open` starts inside the pane the user was already
working in, so the shell prompt and output left there would show through beneath the image; exiting
brings the original screen back untouched.

The price of moving the image below the text is that Chromium's own stderr output, previously hidden
behind the image, now shows on top of the page. Engine stderr therefore goes to
`~/.cache/tweb/logs/engine-<pane>.log`. Diagnostic lines always accumulate in a ring buffer inside the
engine as well, so `tweb engine-log` reads them, and `TWEB_DEBUG=1` inherits stderr directly and lets
it flow to the terminal too.

On a Korean 2-set layout, physical keys and a jamo `langmap` are used, so the normal/hint/visual/inspect
commands behave exactly as on an English layout. In `E` mode, with an input element focused, Korean is
inserted as typed without conversion.

IME composition is handled by the terminal emulator rather than the browser, and the syllable being
composed is drawn at the **terminal cursor position**. The terminal and the page use different fonts and
coordinate spaces, and preedit text is never delivered over the PTY, so the two cannot be overlaid as
if they were the same glyph. At the end of the text, TWeb parks the hidden terminal cursor on a cell
boundary after the web caret. The terminal draws preedit only during composition, leaving the
browser's text visible at full contrast during ordinary typing. `TWEB_IME_SLOT_CELLS` controls how
many cells must fit after the caret and defaults to 3.

The page draws its own caret. The terminal aligns composition to the cell nearest that caret. When
there is insufficient room to the right, composition moves to an adjacent terminal row. TWeb uses the
pane geometry and browser zoom to recompute the cursor position after zoom, pane resize and tab
switches.

Since it is the emulator that draws the terminal cursor and the composition preview, the font size and
color follow the terminal settings rather than the page. It will not match the page font exactly, but
the composition preview never overlays existing page glyphs directly. When input focus goes away, the
composition area and the terminal cursor are removed with it.

### Shortcuts mode keys

The keys follow [Vimium](https://github.com/philc/vimium)'s defaults: a key Vimium binds does what
Vimium does with it, or nothing; tweb's own actions sit on keys Vimium leaves free.
`electron/vimium-keys.test.cjs` holds the table this is checked against. `?` lists every key, and
every `:` command with its arguments.

| Key | Action |
| --- | --- |
| `?` | Open the supported-shortcut help (`?` or `Esc` closes it) |
| `f` / `F` | Hint the clickable elements on screen / open the link in a new tab |
| `/`, `n`, `N` | Find in page (`Enter` confirms) / next / previous match — **broken, see [Status](#status): the bar opens and accepts typing but matches nothing** |
| `v` / `V` | Pick a target with the visual picker / open the whole page's text as a Visual selection (inside visual, `c` enters caret mode; from caret, `v` selects from that point). Teal labels in `v` are inner scroll or drag-pan areas: picking one points `h`/`j`/`k`/`l` at it — the mode indicator gains a `⇅` — and `Esc` hands them back to the page |
| `T` | Search the open tabs (`j`/`k`, `1`–`9`, `Enter`, `x` closes, `Esc`) |
| `I` | inspect picker: check element info and selectors; `a` on a pick sends it to the agent pane |
| `h` / `l` | Scroll left / right |
| `j` / `k` | Scroll down / up |
| `d` / `u` | Scroll half a page down / up |
| `gg` / `G` | Top / bottom of the page |
| `gi` | Focus the first input element |
| `H` / `L` | History back / forward |
| `J` / `K`, `gT` / `gt` | Previous / next browser tab |
| `g0` / `g$` / `^` | First / last tab / the tab you were on before |
| `t`, `O` | Open the new-tab fuzzy omnibox (open tabs plus the full visit history) |
| `o` | Open the current-tab fuzzy omnibox (prefilled with the current URL) |
| `ge` / `gE` | Edit the current URL here / in a new tab |
| `gx` / `gX` | Open a link by hints / this page in the desktop's default browser (http, https and mailto only; on a remote terminal the URL is copied instead) |
| `gu` / `gU` | Up one level of the URL / to its root |
| `p` / `P` | Paste into the focused field, else open the clipboard URL here / in a new tab |
| `x` / `X` | Close the current tab / restore the most recently closed tab |
| `y` | Copy menu: `yy` page URL, `yt` duplicate tab, `yf` link URL by hints, `yw` selected text, `yu`/`yl`/`yi`/`ys`/`yc` URL, markdown link, image, image URL, code block — each row previews what it would copy |
| `r` / `R` | Reload / reload bypassing the cache |
| `gr` | Record for the agent; `gr` again stops and pastes the timeline into the agent pane |
| `gR` | Record a flow for the agent to learn; `gR` again stops, pastes the timeline and asks for the site's playbook |
| `zi` / `zo` / `zz` | Zoom in / out / reset |
| `i` | insert mode: use the page's own shortcuts (`Esc` returns) |
| `ga` | Take audio back for this pane (only one TWeb pane is audible at a time) |
| `W`, `w` | Float the page into a desktop window, or bring it back |
| `Esc` | Cancel hint/search/visual/inspect/omnibox · clear input focus · leave fullscreen |
| `Esc` (normal) | Close site autocomplete and popups as an outside click |

Each TWeb pane shows a `current/total` tab badge in the bottom right, separate from the mode indicator.
The second of five tabs reads `N  2/5`. Hovering or clicking the badge opens that pane's list of tab
titles, and clicking a title switches to that tab. Tab state is per-pane and is never published to the
pane title in the tmux status line.

### Audio

Only one TWeb pane is audible at a time. When a page starts making noise, that pane claims the
speakers and every other pane mutes — muted, not paused, so a video keeps playing and keeps its
position. A muted pane shows a `🔇 %<pane>` badge next to its mode indicator naming the pane that
owns audio; `ga` takes it back, which mutes the previous owner instead.

Ownership is a claim file in the runtime directory (`audio-owner.json`), refreshed by the owner and
re-read by every pane a few times a second. A pane that is killed rather than closed therefore does
not leave the others muted: the claim stops being refreshed and its pid stops existing, and the next
pane to notice clears it. `tweb diag --json` reports the whole state under `audio`.

After picking a text target in Visual, or selecting the whole page's text with `V` from normal mode,
`h`/`l` adjust the active edge by character, `b`/`w`/`e` by word, `k`/`j` by line, `0`/`$` by line
boundary and `{`/`}` by paragraph, while `o` switches which selection endpoint is being adjusted. Over
that adjusted range, `y`/`Y` copy the selected text — Vimium's visual keys. On an image target (no
text selected), `y` opens the copy menu (`yy` the displayed bitmap), `Y` copies the alt text, `u` the
image URL actually being displayed (`currentSrc`), `D` downloads the image and `t`/`T` open it in the
current/a new tab. On link/editable targets, `y` opens the copy menu (`yy` the link URL or the
text/value), `u` gives the link URL, `t`/`T` open the link and `p` pastes the clipboard. `I` inspects
the target.

To move the selection's **start**, drop into caret mode with `c`. The selection collapses to a single
caret and the motions above move the caret instead of extending a selection, so pressing `v` at the
point you want restarts the selection from there — the flow for grabbing a single word in the middle
of a paragraph. Motions are not confined to the block picked by the hint, so `}` or `j` can carry the
selection into the next text block, and the view scrolls along when the selection leaves the screen. In
caret mode, `y` copies the whole block the caret sits in.

After picking a target in Inspect, `y` copies the CSS selector, `h` the outer HTML and `t` the text,
`a` hands the element to the coding agent beside the pane (below), while `d` opens DevTools. Electron selects that element directly in detached Chromium DevTools; WebKit
opens the Safari Web Inspector on the page without selecting the element.

### Handing a pick to the agent (`I` then `a`)

`a` on an inspect pick pastes it into the coding agent in the same tmux window: the page URL, the
selector, the box, the text (500 chars), the trimmed outer HTML (2000 chars), and the absolute path
of a PNG of just that element under `~/.cache/tweb/handoff/` — Claude Code and Codex read an image
given its path. The paste is one bracketed paste and nothing is pressed after it, so the message
sits in the agent's input until you add what you want done and send it yourself. Focus then moves
to the agent pane.

The agent pane is found from each pane's processes (`tmux list-panes` plus `ps -t <tty>`), looking
for `claude`, `codex`, `gemini`, `cursor-agent`, `opencode` or `aider`, including when run as
`node .../@anthropic-ai/claude-code/...` or under a wrapper in the same pane. With two, the pane you
were in last wins. **Nothing is ever typed into a shell**: with no agent in the window, or an agent
that has not asked for bracketed paste (busy, not at its prompt), the toast says so and nothing is
sent. `tweb inspect-element --send` does the same from the CLI or for an agent in another pane.

The element PNGs are kept (the newest 200), mode 0600, because the agent may read them later.

### Recording for the agent (`gr`)

`gr` (or the palette's *Record for agent*, `:record`, `tweb record start`) starts a recording of the
pane, and a red `● REC` badge stays up for as long as it runs. `gr` again stops it, writes a
directory under `~/.cache/tweb/recordings/<time>/`, and pastes the path of its `timeline.md` and a
one-line summary into the agent pane — the same delivery, and the same refusal, as `I` `a`.

`timeline.md` is a table of timestamped actions with the absolute path of each keyframe; the same
events are in `events.json`. What is recorded:

- navigations, clicks (the element's selector and up to 80 characters of its text),
- field changes when a field is committed (`change`, not each keystroke) with the new value,
- console errors and requests that failed or answered 400 or above (method, URL, status),
- keyframes (JPEG, at most 1440 wide): at the start and stop, on each navigation, after each click,
  and every 5s (`--interval`) only while the page is painting. At most 60 keyframes and 1000 events.

What is not: the value of a password field, or of any field whose type, name, id or autocomplete
says it holds a password, card number, one-time code, token or secret — the page itself drops the
value before reporting the change, and the engine checks again. Keystrokes, request bodies and
cookies are never recorded. Keyframes are pictures of the pane, so anything **visible** on screen
(text you typed into an ordinary field, for one) is in them; password fields show only dots.
Files are mode 0600 in a 0700 directory, and nothing is deleted automatically.

Per engine: Electron and Chrome record all of the above. On the Chrome engine the console also
carries errors from the managed Chrome profile's extensions' content scripts, which are real errors
on that page. The WebKit engine cannot see a page's requests at all, so a recording there has no
failed requests and says so — in the start toast, `tweb record start`, the timeline header and
the pasted summary — rather than reporting zero.

### Playbooks: learning a site (`gR`)

A recording is one demonstration, read once. A playbook is what an agent drew from it, kept so the
next session does not work the site out again: one Markdown file per site in
`~/.config/tweb/playbooks/<host>.md` (under `TWEB_CONFIG_DIR` or `XDG_CONFIG_HOME` when set).
tweb never writes one. Deciding what a flow means is the agent's job; tweb fixes where the file
lives and points at it.

- `gR` (or the palette's *Learn a flow*, `tweb record start --learn`) records exactly as `gr` does.
  The stop pastes the timeline and one more line asking the agent to write the site's playbook,
  naming `tweb playbook path <url>` for the file.
- `tweb snapshot` prints `playbook <path>` under the title when the page's site has one, so an
  agent that never heard of the file still finds it before it acts. The MCP `tweb_snapshot` does
  the same.
- A host is looked up as itself and then each parent domain, with `www.` dropped:
  `checkout.coupang.com` reads `coupang.com.md`. `tweb playbook path` names the file that already
  applies, so a lesson learned on a subdomain joins the site's file.
- `tweb playbook show | path | list` read them. `tweb playbook write [--append]` writes one from
  stdin into the file `path` names; any editor works too.
- **The agent can ask first.** `tweb learn "<goal>"` starts a learning recording that names the
  goal on the pane (`● SHOW ME: <goal>`, and a flash when it starts). Then it waits, 10 minutes by
  default. The user does the flow and presses `gR`, and the timeline comes back to that call
  instead of being pasted into a pane. `:decline` (or the palette's *Decline* row) refuses, and the
  call says it was declined. A call that runs out says "still waiting"; `tweb record wait` keeps
  waiting for the same recording, and still gets the result if the user finished in between.
- MCP has the same loop: `tweb_learn`, `tweb_record_wait`, `tweb_playbook_show`,
  `tweb_playbook_write` and `tweb_playbook_list`. MCP waits 5 minutes by default, since a client
  may give up on a long call.

The skill tells agents what goes in one — steps named by visible text, shortcut URLs, how to tell a
step worked, and every step that pays, sends or needs a password marked as the user's — and what
never does: credentials and the personal data a timeline shows.

The omnibox's visit history is appended to a per-profile file, so it is shared across panes and
restarts. `o` prefills the current URL, so it opens filtered to that URL; use `t`/`O` to start from an
empty list.

`f` hints cover more than plain links and buttons: ARIA roles, `jsaction`, `contenteditable`, pointer
cursors and delegated click areas, and interactive elements in open shadow DOM. The chosen target gets
a brief outline/ripple feedback. Cross-origin iframes and ad frames are not made hint targets as outer
frames themselves, to avoid focus getting stuck.

A page that draws its own click targets — graph nodes on a `<canvas>`, cells of a map — can give each
one a hint. At the start of a hint round tweb dispatches a `tweb:targets` event (it bubbles) on every
`<canvas>` and every element with a `data-tweb-targets` attribute. The page answers inside its handler
by writing `data-tweb-targets` on that element: a JSON array of boxes in CSS pixels relative to the
element's own box. A page whose targets never move can set the attribute once without listening.

```js
canvas.addEventListener("tweb:targets", () => {
  canvas.setAttribute("data-tweb-targets", JSON.stringify(nodes.map((n) => ({
    x: n.x - n.r, y: n.y - n.r, w: 2 * n.r, h: 2 * n.r,
    label: n.title,          // optional: the name `tweb snapshot` reports
    text: n.summary,         // optional: what `v` then `y`/`Y` copies and `tweb text @ref` reads
    // action: "dblclick",   // optional: picking it double-clicks
  }))));
});
```

Each box on screen gets a badge, and picking it sends a real click at its centre, so the page's own
hit test decides what was clicked. An element that declares any box loses its own single badge; one
that never answers keeps it. The answer goes through a DOM attribute, not the event's `detail`,
because tweb's script runs in an isolated world and the DOM is all it shares with the page. Up to 300
boxes are read per element.

| field | type | meaning |
|---|---|---|
| `x`, `y`, `w`, `h` | number, CSS px | the target's box, relative to the element's own top-left corner (not the page, not device pixels) |
| `label` | string, ≤200 chars | its name: what `tweb snapshot` prints for its ref |
| `text` | string, ≤4000 chars | what it says: a canvas's text is pixels, so `v` cannot select it. A `v` pick of the target copies this with `y`/`Y`, and `tweb text @ref` returns it. Falls back to `label` |
| `action` | `"dblclick"` | picking it double-clicks instead |

The same boxes serve every picker: `f` clicks one, `v` points the mouse at one (the page's hover
shows) and Enter clicks it, and `tweb snapshot` lists each as a `button` ref that `tweb click @ref`
clicks. A box whose centre is off the element, off the viewport or under another element is
skipped, so a page may answer with all its targets and let tweb keep the visible ones. The event is
sent on every hint round, `v` and `snapshot` included, so a page that pans or zooms answers with
where things are now.

A canvas app that does not answer — Excalidraw, a map — is offered as a **grid**. A `<canvas>` at
least 240x160 CSS px in view, whose cursor is not the default or which sets `touch-action: none`
(itself or up to two parents), and which has no `data-tweb-targets` attribute, gets cells of about
160px in the `f` round, each with a badge at its top-left and a faint edge. Picking a cell does not
click: it splits the cell into up to 4x4 parts with one-letter labels, and the pointer moves to the
middle of the region so the page's own hover shows what is there. Typing a part's letter narrows to
it, and a part no bigger than 24px is clicked at its centre — on a 1086x549 atlas that is three
picks. Enter clicks the middle of the region now shown, Backspace goes back out one level, Escape
gives up. Only `f` gets the grid: a cell names nothing, so `v` and `snapshot` leave it out, and only
in the top frame, where the refine keys arrive. Even an empty answer (`[]`) turns the grid off,
since the page said where its targets are.

A video's control bar is hidden behind hover, so before collecting hints the pointer is moved over the
largest video to bring up **the controls the site draws itself**, and the hints attach to those real
buttons. On a site with its own controls, like YouTube, the hints point at the same positions and
shapes as the controls you normally see. A separate proxy is used only for the browser's built-in
controls (`<video controls>`), which are unreachable from script.

If input locks up completely, `Ctrl-Shift-;` safely detaches just the current tmux client, and
`tmux attach` brings you back. The tmux server and other clients survive. Inside tmux, TWeb uses the
`modifyOtherKeys` that tmux tracks: `pane_key_mode=Ext 2` while running, restored to `VT10x` on exit.
The protocol mismatch where Kitty keyboard mode remained only in Ghostty while tmux stayed on `VT10x`
was the cause of the earlier input lockups.

## Components

```text
tweb          The CLI and the tmux pane frontend. One multi-call Rust binary.
electron/     The engine: an Electron main process plus the preload that carries
              the modal shortcuts, hints, omnibox, history and tab runtime.
twebd         A Rust supervisor. Built, and it owns pane identity and lifecycle —
              but it hosts no page today. See the note below.
```

`twebd` is the seam for one Electron process hosting N panes instead of one Electron per pane. That
saves a measured ≈58 MB of duplicated Node/V8 per additional pane (DESIGN.md §5.1). The seams exist —
registry, protocol, frame writer, identity — but **the engine deliberately withdraws its host
declaration rather than accepting an attach it cannot serve**, so the shipping path is still one
Electron per `tweb __pane`. That withholding is intentional and load-bearing; it is what keeps a pane
from attaching to a host that would render nothing.

The published package uses `@keyolk/tweb` to avoid an unscoped name collision.

## Implementation languages

```text
Rust              tweb, twebd, the tmux/terminal protocol, the frame and input path
JavaScript (CJS)  the Electron main process and the page preload runtime
```

Rust is the core choice. The memory argument for it is narrower than it looks: the saving comes from
keeping Node/V8 out of the daemon and the pane frontend, not from the language. The engine is still
Electron, and removing it was measured and rejected — stock headless Chrome over CDP cost 830 MB for
four pages against shared Electron's 386 MB (DESIGN.md §5.1).

> DESIGN.md §6.3 additionally names C++, Objective-C++, Zig and TypeScript. **None of those exist in
> this repository** — there is not one `.cc`, `.cpp`, `.mm`, `.zig` or `.ts` file outside
> `node_modules`. They belong to the design's long-term shape, not to what ships.


## Status

TWeb is a working browser, not a design document. Sixteen merged PRs (#14–#29) of runtime ship the
Electron → Kitty graphics pipeline, the modal input runtime, tabs/omnibox/history/session restore, and
the agent socket.

It is **not yet a safe replacement for Chrome as a daily browser.** The capability verdicts below were
measured on 2026-08-16 against HEAD `947891b` by driving real panes on the Electron engine. The
sections above this one describe the implementation as built; they stand where the audit did not
contradict them, but most of their mechanics were not re-exercised.

### What works

| Capability | Note |
|---|---|
| Page rendering, resize, zoom | The default path is damage-aware Kitty graphics on stock Ghostty/Kitty. |
| Modal shortcuts (`f`/`v`/`I`/`b`/`o`…) | TWeb's own preload, not a Vimium extension. |
| Back / forward (`H`/`L`) | Measured, and fast. But `Alt-Left`, `Alt-Right` and `Backspace` — the keys a Chrome user's hands already know, and all three deliverable through tmux — are simply unbound and fail silently. The capability is there; only the muscle memory is missing. |
| History (`gh`) | Measured: 343 real visits, live incremental search, `Enter` opens, `Ctrl-D` deletes. |
| Tabs, close and reopen (`x`/`X`) | Measured: `X` restores the tab at its original strip position. |
| Session restore across a pane kill | Measured: four tabs, order, active index and per-tab zoom all came back. One pane per window only — see the caveat above. |
| Right-click context menu | Measured: built from Chromium's own params, varies by target, and the items execute. |
| Downloads (the transfer) | Measured: lands in `~/Downloads`, the same directory Chrome uses. Collision handling is exact Chrome parity — the original is kept and the new file gets ` (1)`. A 156 KB PDF was byte-identical to its source. |
| Login forms | Measured: fill and submit work; cookies persist, so existing sessions survive restarts. |
| `mailto:` links | Measured twice: hands off to the OS default mail client, exactly as Chrome does, and leaves no orphan `about:blank` tab. |
| Popups / `window.open` | Measured: becomes a TWeb tab rather than a floating OS window. See the `opener` caveat below. |
| Video with sound | Measured: real decode, a live `AudioService` child process, `audible=true`. |
| Korean IME | **Validated this run**, and this README previously listed it as unvalidated. `안녕하세요` and `한글 렌더 테스트 abc123` land byte-exact (`U+C548 U+B155 U+D558 U+C138 U+C694`, no mojibake, no doubling) and render correctly with the caret in the right place. Two honest limits: a live macOS 2-set IME with per-jamo backspace mid-composition was **not** driven, and typing hangul with no field focused flips the mode indicator to `insert` cosmetically — the keys still work and `Esc` clears it. |
| Agent control (CLI · MCP) | Measured throughout the audit; it is how most of this table was driven. |
| Scrollbars | The OS widget paints a light-mode track over dark content. A style injected at engine start makes the track transparent and the thumb a thin muted slate, so it reads on both light and dark pages. |
| PDF export | `tweb pdf` saves the page as a caller-specified path. `printToPDF` was already used by the in-page print command, but only to write a generated name into `~/Downloads`; this exposes it to an agent. |
| Network monitoring | `tweb network` shows recent requests (URL, method, status, resource type) from a 200-entry ring buffer fed by `webRequest` interceptors. `--clear` resets it. |
| Full-page screenshot | `tweb full-screenshot` captures a page taller than the viewport by scrolling and stitching, rather than by resizing the window (which the surface watchdog would fight). |
| Device emulation | `tweb device` emulates a mobile viewport (iPhone 12, iPad, Pixel 5) via `enableDeviceEmulation`. `--reset` clears it. |
| Combined capture | `tweb capture` returns console + network + screenshot in one call, so the logs and the picture describe the same moment. |
| Inspect → agent | Inspect mode's `y`/`h`/`t` keys now send the element context (selector, HTML, text, bounding box, URL) to an agent as well as the clipboard — Orca design-mode parity. Exposed as `tweb inspect-element` (CLI) and `tweb_inspect_element` (MCP). `a` (or `--send`) pushes it into the agent pane as a bracketed paste with an element screenshot. |
| Daemon control | `tweb daemon status` / `stop` / `restart` — the supervisor's pid, socket, uptime, pane count and engine state, plus a one-command restart that panes reattach from automatically. `status` also says when the engine still runs an earlier install's app (`--stale-only` prints just that warning, which `make install` runs). |
| Chrome handoff | `tweb chrome open <url>` hands a site that needs real Chrome (Okta Device Trust, etc.) to Chrome via tmux-chrome or `open -a`. Neither path reads or writes the Chrome profile. |

### What is broken today

These are ordered by what a Chrome user hits and how badly. Every one of them **fails silently** — no
error, no beep, no toast — which is what makes them worse than an honest absence.

1. **`window.print()` wedges the renderer.** There is no print handler anywhere, so `window.print()`
   falls through to Chromium's native print dialog, which cannot draw from an offscreen `show:false`
   window. The renderer never returns. Reproduced twice with a control before each: `eval` and
   `page-diag` time out afterwards, the real key path is dead too, and **the pane keeps painting the
   page perfectly**, so it looks healthy. Recovery by navigate or reload failed on the second
   reproduction. Killing the tmux pane afterwards left an orphaned `tweb __pane` at PPID 1 still
   holding its Electron. Sites call `window.print()` from their own Print button, so this is reachable
   without ever pressing `Ctrl-P`.
2. **File uploads do nothing.** The page draws a normal `Choose File` button, `tweb snapshot`
   enumerates it, `tweb click` reports `ok`, a DOM click event fires — and no chooser opens, no native
   window appears, no error is raised. `dialog` is not imported in `electron/main.cjs` and there is no
   file-chooser handler at all. `tweb fill` cannot work around it; Chromium forbids setting a file
   input's value from script. This costs every attachment: Gmail, Slack, GitHub, any upload form.
3. **Find in page finds nothing.** `/` opens a Chrome-styled find bar, accepts typing, and
   `contents.findInPage()` is genuinely called — but the `found-in-page` event never fires. Measured:
   the result span stays empty for 8 seconds against a query that is on the page, nothing highlights,
   and `Enter` closes the bar without scrolling to the match. Control: `window.find()` on the same
   text in the same pane at the same moment returns true and selects it. The text is findable;
   `findInPage` is what does not deliver.
4. **PDFs are inert after page one.** Chromium's full PDF viewer is present and paints beautifully —
   toolbar, thumbnail sidebar, `1 / 5` page indicator, download and print icons. None of it responds.
   `j`, `Down` and `PageDown` all leave the rendered bytes identical, on both the real key path and
   the agent socket, while the same keys scroll an HTML page in the same pane. The viewer lives in a
   separate extension frame the preload does not reach: `snapshot` returns zero refs and an empty
   title. You can read page one of a bank statement and nothing else.
5. **Nothing tells you a download happened.** The transfer works, but the pane is unchanged,
   `capture-pane` shows nothing, and the only record is a line in the engine's retained log that a
   user would have to know to run `tweb engine-log` and read out of a raw JSON array. No progress for
   a large file, no completion signal, no `chrome://downloads` equivalent. A user who thinks nothing
   happened clicks again and gets `file (1)`.
6. **Middle-click foregrounds the new tab.** It does open a tab, but it activates it, which defeats
   the entire point of the gesture — middle-click six links off a results page and the second click
   lands on the wrong document. `setWindowOpenHandler` calls `createTab(target, true)` for both
   `window.open` and middle-click; Chrome differentiates the two.
7. **Two browser panes in one tmux window destroy each other's session.** Described above under frame
   policy. Silent tab loss.
8. **`window.opener` is null in popups.** Forced by `action: 'deny'`. OAuth and SSO popup flows that
   `postMessage` back to the opener — the classic "Sign in with Google" pattern — will authenticate
   and then hang, because the parent never learns it succeeded. Ordinary `target=_blank` links are
   unaffected.
9. **Copying an image is a region capture, not an image copy.** `Cmd`-menu → Copy image calls
   `capturePage(rect)` rather than copying the decoded resource, because `copyImageAt` does not update
   the pasteboard offscreen. An image that is partly scrolled off copies clipped and contaminated with
   surrounding page; a 4000px photo shown at 300px copies at 300px; a transparent PNG copies
   composited. It works for the ordinary small, fully-visible image, and fails silently otherwise.

**These are one bug, not nine.** Items 1–4 are the same class: a Chromium path that expects a native
window or a focused `webContents`, with no offscreen workaround written. `electron/main.cjs` already
carries that workaround for two paths somebody did hit — the context menu at `:3854` and copy-image at
`:2688` — and both of those work.

### What is missing

Honestly absent, with no code pretending otherwise:

- **Extensions are partial, not missing.** Unpacked MV3 extensions with a capability Electron 43
  exposes can be loaded from the TWeb-managed directory described above. uBlock Origin Lite passes
  the real-pane blocking bar with a versioned compatibility copy; its popup/dashboard and
  `userScripts` cosmetic layer do not. MV2 `webRequest` blockers and popup-only extensions are
  refused rather than loaded inert. See [Extensions](#extensions) for the measured boundary and
  installation path.
- **Saved passwords and autofill.** No `Login Data`, no `Web Data` in the profile. Nothing offers to
  save a password and nothing autofills on revisit. This is deliberate: **TWeb should not build its
  own credential store.** A homegrown one is a security liability. 1Password is not yet a substitute
  here: its popup/native-messaging path was not measured, and popup-only extensions have no usable
  surface in a tmux pane.
- **Bookmarks, and any Chrome profile import.** `tweb profile bootstrap` and `tweb profile list` both
  exit with `command not yet implemented` — run against a real Chrome profile to confirm. Nothing
  reads Chrome's bookmarks, extensions or site state. The *import* is the migration blocker, more than
  the bookmarks bar itself.
- **Agent resource exchange as a broker.** `tweb resource list` exits with `command not yet
  implemented` and `ResourceBrokerImpl` is 38 lines. What does work is the agent socket:
  `snapshot`, `screenshot`, `console`, `errors` and `eval` genuinely hand page context to an agent.
- **The Ghostty GPU surface fast path.** No TWeb-enhanced Ghostty build exists and nothing in the tree
  exports an `IOSurface`. Everything runs on the standard Kitty path, which is the point — TWeb works
  on official Ghostty and stock Kitty with no fork.

### Deliberately not attempted

A terminal cannot do these, and TWeb is not going to pretend otherwise. Nobody should build something
that merely looks like them:

- **Drag and drop from Finder onto a page.** There is no path from a GUI file manager into a tmux
  pane. This is a permanent delta for uploads, not a to-do.
- **Chrome's native file chooser** — previews, sidebar favourites, search. The honest terminal answer
  is a path prompt with completion, which is *faster* than a Finder dialog for anyone who lives in a
  shell. It does not exist yet, so uploads are broken today, but the GUI chooser is not the target.
- **Chrome's print preview GUI** — paper size, margins, scaling, page range, a live preview, the macOS
  print dialog. The honest split is `tweb pdf` (save-as-PDF via `printToPDF()`) for the common case and
  `lpr` for actual paper. The GUI preview itself is not the target.
- **Chrome's autofill dropdown** anchored to a field, and its Touch ID / keychain confirmation. Those
  are OS-level surfaces. A terminal port of autofill should be *more* explicit than Chrome's, not
  less — silent autofill without a visible origin confirmation is a phishing risk.
- **`Cmd` chords the way Chrome receives them.** Ghostty emits no PTY bytes at all for `Cmd`
  combinations, so each one has to be carried as a private sequence through four cooperating layers
  (see the input-modes section). The ones on that list work; an arbitrary `Cmd` chord does not, and
  `Cmd+[` for back can never work.
- **A live IME pre-edit underline inside the page.** Composition is drawn by the terminal emulator in
  its own layer and pre-edit text never crosses the PTY. TWeb reserves a composition area next to the
  web caret instead. Arguably an improvement: the page never sees half-formed state.

### Where TWeb beats Chrome

Not consolation prizes — these are things Chrome cannot do because it owns its own windows:

- **tmux owns window management.** `split-window`, `resize-pane`, `swap-pane`, `join-pane`,
  `break-pane` and zoom apply to a browser page like anything else. A browser pane sits beside the
  server log and the agent, in a layout that survives detach and reattach, on the same keys as the
  rest of the terminal. Chrome's window management is Chrome's; here it is yours.
- **Exclusive audio across panes.** Exactly one TWeb pane holds the speakers. Takeover is automatic,
  the loser is told *why* (`mutedByOther` distinguishes "I muted this" from "something took it"), and
  `ga` takes it back with one chord. And an autoplaying ad **cannot** steal your audio — a page
  starting playback is not treated as consent. Chrome gives you N tabs shouting at once and a small
  speaker icon to hunt for.
- **History as a keyboard overlay.** `gh` opens a searchable overlay on the page you are already on,
  filtered live as you type, over the whole store rather than a visible slice. Chrome makes you spend
  a tab and navigate to it.
- **Popups become tabs.** No chromeless window floating over your work.
- **Session restore is on by default and per window.** Chrome only reopens tabs if you turned
  "Continue where you left off" on, and it does so per profile.
- **A download's absolute path beats "Show in folder".** A path in a terminal is directly actionable
  by your own tools; a Finder window is not. This is the right shape, once TWeb actually prints it.
- **Modal shortcuts are native.** The Vimium-style layer is TWeb's own preload rather than an
  extension, so it survives the extension gap entirely.

### Linux and remote terminals

Measured on 2026-10-15 on a Coder workspace (Ubuntu 24.04, arm64, no GPU, no display) reached from
a Mac over `ssh` (relayed, 83ms RTT, ~6.5MB/s bulk), with the Mac side played by a PTY that records
what a terminal would receive.

| What | Result |
|---|---|
| Build, `make check` | Passes on Linux arm64 as on macOS. |
| Runtime install | The linux-arm64 Electron zip downloads, verifies and runs from `~/.cache/tweb`. |
| Headless engine | Starts on Ozone headless; GPU process up on SwiftShader, WebGL enabled. |
| Sandbox | Refused with the reason in a container that cannot sandbox; runs with `TWEB_NO_SANDBOX=1`. |
| Frames over SSH, in remote tmux | Every whole frame `t=d` PNG, no `o=z`, no raw: 29 of 29 whole frames and 5 patches arrived intact, 2880x1764 at scale 2. |
| Input over SSH | Keys typed on the laptop side reached the page (`hello` into a field), `j`/PageDown scrolled. |
| Link load, scrolling Wikipedia | ~740KB a frame; the rate cap settled at 5fps, ~2MB/s on the link with peaks of 2.9-3.2MB/s across two runs. |
| Link load, full-screen canvas animation | ~290KB a frame, ~6.6fps, 1.9MB/s steady, nothing lost. |

Not yet: the per-pane daemon (`twebd`) does not host remote panes — each gets its own engine — and a
pane keeps the medium it chose at start if you later attach to it from the other side.

### What still needs validating

1. The damage-aware Kitty path's frame pacing against the release gate in DESIGN.md §7.7
2. Chrome extension/profile bootstrap compatibility — nothing is built, so nothing is validated
3. tmux window-scoped agent resource exchange, beyond the agent socket that ships
4. Remote video at scale: one link, one pane, measured above; several panes sharing a link are not
5. The WebKit engine inside a real tmux client: every WebKit number above is from a bare PTY
6. A live macOS 2-set hangul IME with per-jamo backspace mid-composition

See [DESIGN.md](DESIGN.md) for the design and [DETAIL.md](DETAIL.md) for the implementation-depth
design. Both are design documents that predate most of this runtime and mark their unbuilt sections
inline; this Status section is the authority on what runs.

## Reference projects

- [awrit](https://github.com/chase/awrit)
- [cliweb](https://github.com/atomashevic/cliweb)
- [casty](https://github.com/sanohiro/casty)
- [Orca](https://www.onorca.dev/docs)
- [Ghostty](https://github.com/ghostty-org/ghostty)
- [tmux](https://github.com/tmux/tmux)
