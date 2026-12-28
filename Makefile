SHELL := /bin/sh

CARGO ?= cargo
BUN ?= bun
URL ?= about:blank
PREFIX ?= $(HOME)/.local

.DEFAULT_GOAL := help

.PHONY: help deps build release test check fmt fmt-check clippy electron-test electron-check run run-webkit install uninstall clean

help: ## Show the available targets
	@grep -E '^[a-zA-Z0-9_-]+:.*## ' $(MAKEFILE_LIST) | sort | awk 'BEGIN {FS = ":.*## "} {printf "  %-16s %s\n", $$1, $$2}'

deps: ## Install the Electron dependencies
	cd electron && $(BUN) install --frozen-lockfile

build: ## Rust workspace debug build
	$(CARGO) build --workspace

release: ## Rust workspace release build
	$(CARGO) build --workspace --release

test: ## Run the Rust workspace and Electron unit tests
	$(CARGO) test --workspace
	$(MAKE) electron-test

check: fmt-check clippy electron-check ## Full verification: formatting, lint, tests
	$(CARGO) test --workspace

fmt: ## Rust source formatting
	$(CARGO) fmt --all

fmt-check: ## Check the Rust formatting
	$(CARGO) fmt --all -- --check

clippy: ## Rust workspace lint
	$(CARGO) clippy --workspace --all-targets -- -D warnings

electron-test: ## Run the Electron unit tests
	cd electron && $(BUN) test

electron-check: electron-test ## Check the Electron JavaScript syntax
	node --check electron/main.cjs
	node --check electron/cdp/backend.cjs
	node --check electron/cdp/connection.cjs
	node --check electron/cdp/damage.cjs
	node --check electron/cdp/find-frames.cjs
	node --check electron/cdp/engine.cjs
	node --check electron/cdp/input.cjs
	node --check electron/cdp/preload-bridge.cjs
	node --check electron/cdp/sign-in-block.cjs
	node --check electron/cdp/web-contents.cjs
	node --check electron/chrome-sites.cjs
	node --check electron/engine-routing.cjs
	node --check electron/engine-capabilities.cjs
	node --check electron/agent-handoff.cjs
	node --check electron/agent-presence.cjs
	node --check electron/carry.cjs
	node --check electron/recorder.cjs
	node --check electron/webkit/engine.cjs
	node --check electron/webkit/helper.cjs
	node --check electron/webkit/web-contents.cjs
	node --check electron/context-menu.cjs
	node --check electron/preload.cjs
	node --check electron/gfx-worker.cjs
	node --check electron/png-encode.cjs
	node --check electron/watch-stream.cjs
	node --check electron/watch-encode-worker.cjs
	node --check electron/deflate-policy.cjs
	node --check electron/tmux-passthrough.cjs
	node --check electron/outer-tmux.cjs
	node --check electron/search-engines.cjs
	node --check electron/site-permissions.cjs
	node --check electron/start-page.cjs
	node --check electron/shm-frames.cjs
	node --check electron/oopif-input.cjs
	node --check electron/pointer-interpolation.cjs
	node --check electron/native-input.cjs
	node --check electron/settings.cjs
	node --check electron/hint-labels.cjs
	node --check electron/profile-hygiene.cjs
	node --check electron/mouse-click-state.cjs
	node --check electron/tmux-visibility.cjs
	node --check electron/window-session.cjs
	node --check electron/tab-dedupe.cjs
	node --check electron/agent-server.cjs
	node --check electron/paste-state.cjs
	node --check electron/url-normalization.cjs
	node --check electron/agent-wait.cjs
	node --check electron/agent-eval.cjs
	node --check electron/agent-navigate.cjs
	node --check electron/patch-geometry.cjs
	node --check electron/frame-rate-policy.cjs
	node --check electron/history-view.cjs
	node --check electron/audio-owner.cjs
	node --check electron/audio-focus.cjs
	node --check electron/orphan-watch.cjs
	node --check electron/orphan-reaper.cjs
	node --check electron/log-collapse.cjs
	node --check electron/surface-policy.cjs
	node --check electron/agent-key.cjs
	node --check electron/renderer-recovery.cjs
	node --check electron/renderer-memory.cjs
	node --check electron/keymap.cjs
	node --check electron/cdp-relay.cjs
	node --check electron/paint-memory.cjs
	node --check electron/find-session.cjs
	node --check electron/history-lock.cjs
	node --check electron/frame-writer.cjs
	node --check electron/pane-identity.cjs
	node --check electron/pane-registry.cjs
	node --check electron/pane-control.cjs
	node --check electron/control-gate.cjs
	node --check electron/hosted-runtime.cjs
	node --check electron/frame-context.cjs
	node --check electron/pane-windows.cjs
	node --check electron/input-trace.cjs
	node --check electron/runtime-info.cjs
	node --check electron/download-state.cjs
	node --check electron/file-chooser.cjs
	node --check electron/pdf-frame.cjs
	node --check electron/extension-policy.cjs
	node --check electron/extensions.cjs
	node --check electron/extension-report.cjs
	node --check electron/teardown.cjs
	node --check electron/remote-network.cjs
	node --check electron/markdown-page.cjs
	node --check electron/vendor/marked.umd.cjs
	node --check electron/transparent-pages.cjs
	node --check electron/popup-fresh-document.cjs
	node --check electron/float-display.cjs
	node --check electron/command-line.cjs
	node --check electron/terminal-focus.cjs
	node --check electron/relative-placement.cjs
	node --check electron/placeholder-cells.cjs
	node --check electron/patch-budget.cjs
	node --check electron/terminal-caret.cjs
	node --check electron/bookmarks.cjs
	node --check electron/copy-format.cjs
	node --check electron/float-preload.cjs
	node --check electron/hangul-keys.cjs
	node --check electron/held-keys.cjs
	node --check electron/input-source.cjs

run: build ## Run TWeb on the Electron engine (URL=...)
	./target/debug/tweb open --engine electron "$(URL)"

run-webkit: build ## Run TWeb on the WebKit engine (URL=...)
	./target/debug/tweb open --engine webkit "$(URL)"

# The app code lives in the binary (198KB) and the Electron runtime is fetched once on first run
# (295MB — not a size to put in a binary). So the only thing to install is the binary.
install: release ## Install tweb into PREFIX (default ~/.local)
	install -d "$(DESTDIR)$(PREFIX)/bin"
	install -m 0755 target/release/tweb "$(DESTDIR)$(PREFIX)/bin/tweb"
	@# The WebKit page host. `--engine webkit` finds it beside `tweb`. macOS only: elsewhere the
	@# binary is a stub that says WKWebView is missing, and `tweb` refuses the engine itself.
	@test "$$(uname)" != Darwin || test ! -f target/release/tweb-webkit \
		|| install -m 0755 target/release/tweb-webkit "$(DESTDIR)$(PREFIX)/bin/tweb-webkit"
	@# The macOS pointer/trackpad helper. The engine finds it beside `tweb`; without it a pane in
	@# tmux keeps the terminal's cell-snapped mouse and wheel notches.
	@test ! -f target/release/tweb-native-input \
		|| install -m 0755 target/release/tweb-native-input "$(DESTDIR)$(PREFIX)/bin/tweb-native-input"
	@# The supervisor. `tweb __pane` starts it on demand and finds it beside itself, so an install
	@# without it is an install where every pane silently spawns its own engine.
	@test ! -f target/release/twebd \
		|| install -m 0755 target/release/twebd "$(DESTDIR)$(PREFIX)/bin/twebd"
	@# 기존 binary 위에 덮어쓰면 macOS 서명이 깨지고 kernel이 exec 시 SIGKILL한다.
	@# 조용한 no-op처럼 보여서 원인을 찾기 어렵다.
	@test "$$(uname)" != Darwin || codesign -f -s - "$(DESTDIR)$(PREFIX)/bin/tweb"
	@test "$$(uname)" != Darwin || test ! -f "$(DESTDIR)$(PREFIX)/bin/tweb-webkit" \
		|| codesign -f -s - "$(DESTDIR)$(PREFIX)/bin/tweb-webkit"
	@test "$$(uname)" != Darwin || test ! -f "$(DESTDIR)$(PREFIX)/bin/twebd" \
		|| codesign -f -s - "$(DESTDIR)$(PREFIX)/bin/twebd"
	@test "$$(uname)" != Darwin || test ! -f "$(DESTDIR)$(PREFIX)/bin/tweb-native-input" \
		|| codesign -f -s - "$(DESTDIR)$(PREFIX)/bin/tweb-native-input"
	@echo "installed $(DESTDIR)$(PREFIX)/bin/tweb"
	@# A running daemon keeps the engine app its first pane named, so this install is not loaded
	@# until it restarts. Says so only when that is the case; silent with no daemon. Skipped for a
	@# staged install (DESTDIR), whose binaries are not the ones a daemon here would run.
	@test -n "$(DESTDIR)" || "$(PREFIX)/bin/tweb" daemon status --stale-only || true

uninstall: ## Remove what install placed (the cache is left alone)
	rm -f "$(DESTDIR)$(PREFIX)/bin/tweb" "$(DESTDIR)$(PREFIX)/bin/tweb-webkit" \
		"$(DESTDIR)$(PREFIX)/bin/tweb-tauri" \
		"$(DESTDIR)$(PREFIX)/bin/tweb-native-input" \
		"$(DESTDIR)$(PREFIX)/bin/twebd"

clean: ## Remove the Rust build output
	$(CARGO) clean
