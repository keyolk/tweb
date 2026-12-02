#!/usr/bin/env python3
"""Does a same-site `window.open` popup get a viewport, paint, and keep its opener?

Under Electron 43 an offscreen popup whose first page is on its opener's site came up 0x0 and never
painted: `tweb screenshot` wrote an empty PNG (Naver Pay's password keypad). This opens one with
window features from a page on the same origin and checks that the popup tab has the pane's size, a
non-empty screenshot, one fetch of its page, and that a click in it reaches the opener through
`window.opener.postMessage`. See electron/popup-fresh-document.cjs.

  python3 bench/popup-viewport.py [--tweb PATH] [--daemon]

Set TWEB_ELECTRON_DIR=$PWD/electron to run this checkout's app code. `--daemon` hosts the pane in a
daemon of its own (private runtime directory and HOME), never the one in use. Exits non-zero on a
failure.
"""

import argparse
import functools
import http.server
import json
import os
import re
import subprocess
import sys
import tempfile
import threading
import time

from feel import REPO, Pane


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--tweb", default=str(REPO / "target" / "release" / "tweb"))
    parser.add_argument("--daemon", action="store_true")
    args = parser.parse_args()

    fetches = []

    class Counting(http.server.SimpleHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_GET(self):
            if self.path.startswith("/popup-page"):
                fetches.append(self.path)
            return super().do_GET()

    server = http.server.ThreadingHTTPServer(
        ("127.0.0.1", 0), functools.partial(Counting, directory=str(REPO / "bench" / "pages")))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{server.server_address[1]}"
    work = tempfile.mkdtemp(prefix="popup-viewport-")
    if args.daemon:
        # The daemon's engine log and signals follow HOME; a private one keeps the real ones intact.
        os.environ.setdefault("TWEB_CACHE_DIR", os.path.expanduser("~/.cache/tweb"))
        os.environ["HOME"] = os.path.join(work, "home")
        os.makedirs(os.environ["HOME"], exist_ok=True)
    pane = Pane(args.tweb, "electron", f"{base}/popup-opener.html", work, (160, 50, 1280, 800),
                tmux=True, daemon=args.daemon)
    env = dict(os.environ, **pane.cli_env)
    env.pop("TWEB_AGENT_SOCKET", None)
    pane_id = subprocess.run(["tmux", "-L", pane.tmux, "display", "-p", "-t", "feel", "#{pane_id}"],
                             capture_output=True, text=True).stdout.strip()

    def tweb(*argv):
        if args.daemon:
            out = subprocess.run([args.tweb, *argv, "--pane", pane_id], capture_output=True, text=True,
                                 timeout=30, env=env)
            return out.stdout.strip() or out.stderr.strip()
        _, out, err = pane.agent(*argv, timeout=30)
        return out or err

    failures = []
    try:
        for _ in range(80):
            if "complete" in tweb("eval", "document.readyState"):
                break
            time.sleep(0.5)
        time.sleep(1)
        tweb("eval", "document.getElementById('sized').click()")
        time.sleep(3)
        print(tweb("tabs"))
        size = json.loads(tweb("eval", "JSON.stringify([innerWidth, innerHeight, !!window.opener])"))
        shot = os.path.join(work, "popup.png")
        tweb("screenshot", shot)
        shot_bytes = os.path.getsize(shot) if os.path.exists(shot) else 0
        ref = re.search(r'@(\w+) button "back"', tweb("snapshot"))
        if ref:
            tweb("click", ref.group(1))
        time.sleep(1)
        tweb("tab", "switch", "0")
        time.sleep(0.5)
        result = tweb("eval", "document.getElementById('result').textContent")
        print(f"popup viewport {size[0]}x{size[1]} opener={size[2]}  screenshot {shot_bytes} B  "
              f"page fetched {len(fetches)}x  opener got {result!r}")
        if not (size[0] > 0 and size[1] > 0):
            failures.append("the popup has no viewport")
        if not size[2]:
            failures.append("the popup lost window.opener")
        if shot_bytes == 0:
            failures.append("the popup's screenshot is empty")
        if len(fetches) != 1:
            failures.append(f"the popup's page was fetched {len(fetches)} times")
        if "got:paid" not in result:
            failures.append("a click in the popup did not reach the opener")
    finally:
        pane.close()
        server.shutdown()
    print("ok" if not failures else "FAIL: " + "; ".join(failures))
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
