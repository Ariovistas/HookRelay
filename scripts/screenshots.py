"""Capture dashboard screenshots for the README from a running demo.

    npm run demo:serve                         # terminal 1 (in-memory demo on 127.0.0.1:8080)
    pip install PyQt6 PyQt6-WebEngine          # once, in a virtualenv
    xvfb-run -a python scripts/screenshots.py  # terminal 2 (headless Linux) -> docs/screenshots/*.png

Uses Qt WebEngine (Chromium) so no browser download is needed. Only talks to 127.0.0.1.
"""
from __future__ import annotations

import json
import os
import sys
from pathlib import Path

os.environ.setdefault("QTWEBENGINE_CHROMIUM_FLAGS", "--no-sandbox --disable-gpu --force-color-profile=srgb")

from PyQt6.QtCore import QSize, QTimer, QUrl  # noqa: E402
from PyQt6.QtWebEngineWidgets import QWebEngineView  # noqa: E402
from PyQt6.QtWidgets import QApplication  # noqa: E402

BASE = os.environ.get("HOOKRELAY_URL", "http://127.0.0.1:8080")
OUT = Path(__file__).resolve().parent.parent / "docs" / "screenshots"
EMAIL, PASSWORD = "admin@acme.example", "demo-password-not-secret"  # demo-only account

# Fill the real sign-in form (React-controlled inputs need the native value setter) and submit it.
LOGIN_JS = f"""
(() => {{
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
  const [email, password] = document.querySelectorAll('input');
  set.call(email, {json.dumps(EMAIL)}); email.dispatchEvent(new Event('input', {{bubbles: true}}));
  set.call(password, {json.dumps(PASSWORD)}); password.dispatchEvent(new Event('input', {{bubbles: true}}));
  document.querySelector('form button[type=submit], form button').click();
  return true;
}})()
"""
# Open the first failed delivery's detail panel by clicking its row.
FAILED_JS = """
(() => {
  const row = [...document.querySelectorAll('tbody tr')].find(r => /FAILED/.test(r.textContent));
  if (row) row.click();
  return !!row;
})()
"""

ALL_JS = "[...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'All')?.click()"

app = QApplication(sys.argv)
view = QWebEngineView()
view.resize(QSize(1440, 900))
view.show()
OUT.mkdir(parents=True, exist_ok=True)
steps: list = []


def later(ms, fn):
    QTimer.singleShot(ms, fn)


def grab(name):
    view.grab().save(str(OUT / f"{name}.png"))
    print("saved", name)


def go(hash_):
    view.page().runJavaScript(f"location.hash = {json.dumps(hash_)}")


def run_steps():
    if not steps:
        app.quit()
        return
    wait, fn = steps.pop(0)
    later(wait, lambda: (fn(), run_steps()))


def after_login(_status):
    steps.extend(
        [
            (0, lambda: go("#/overview")),
            (3500, lambda: grab("overview")),
            (0, lambda: go("#/endpoints")),
            (2500, lambda: grab("endpoints")),
            (0, lambda: go("#/deliveries")),
            (1500, lambda: view.page().runJavaScript(ALL_JS)),
            (2000, lambda: grab("deliveries")),
            (0, lambda: go("#/deliveries")),
            (1500, lambda: view.page().runJavaScript(FAILED_JS)),
            (2500, lambda: grab("delivery-detail")),
            (0, lambda: go("#/events")),
            (2500, lambda: grab("events")),
            (0, lambda: go("#/audit")),
            (2500, lambda: grab("audit")),
            (0, lambda: go("#/settings")),
            (2500, lambda: grab("settings")),
        ]
    )
    run_steps()


def start():
    grab("login")
    view.page().runJavaScript(LOGIN_JS)
    later(2500, lambda: after_login(None))


view.load(QUrl(BASE + "/"))
view.loadFinished.connect(lambda _ok: None)
later(3000, start)
later(90_000, app.quit)  # safety net
app.exec()
