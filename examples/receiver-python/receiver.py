"""A minimal HookRelay receiver using only the Python standard library.

    HOOKRELAY_SECRET=whsec_... python3 examples/receiver-python/receiver.py      # listen on 127.0.0.1:4300
    python3 examples/receiver-python/receiver.py --self-test                     # check against test-vectors.json

Read the raw body, check the timestamp, compare HMACs in constant time, de-duplicate on the delivery id.
"""
from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import sys
import time
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

SKEW_SECONDS = 300


def verify(secrets: list[str], headers: dict[str, str], body: bytes, now: int | None = None) -> tuple[bool, str]:
    h = {k.lower(): v for k, v in headers.items()}
    delivery_id = h.get("hookrelay-delivery-id")
    ts_raw = h.get("hookrelay-timestamp", "")
    sig_header = h.get("hookrelay-signature")
    if not delivery_id or not ts_raw.isdigit() or not sig_header:
        return False, "missing headers"
    ts = int(ts_raw)
    now = int(time.time()) if now is None else now
    if abs(now - ts) > SKEW_SECONDS:
        return False, "timestamp outside tolerance"
    given = [base64.b64decode(s[3:]) for s in sig_header.replace(",", " ").split() if s.startswith("v1=")]
    for secret in secrets:
        if not secret.startswith("whsec_"):
            continue
        key = base64.b64decode(secret[len("whsec_"):])
        want = hmac.new(key, f"{delivery_id}.{ts}.".encode() + body, hashlib.sha256).digest()
        if any(hmac.compare_digest(g, want) for g in given):
            return True, delivery_id
    return False, "signature mismatch"


def self_test() -> int:
    vectors = json.loads((Path(__file__).parent.parent / "test-vectors.json").read_text())["vectors"]
    failed = 0
    for v in vectors:
        ok, _ = verify(
            ["whsec_" + v["key_base64"]],
            {
                "HookRelay-Delivery-Id": v["delivery_id"],
                "HookRelay-Timestamp": str(v["timestamp"]),
                "HookRelay-Signature": v["signature"],
            },
            v["body"].encode(),
            now=v["timestamp"],
        )
        print(("ok   " if ok else "FAIL ") + v["name"])
        failed += 0 if ok else 1
    return 1 if failed else 0


class Handler(BaseHTTPRequestHandler):
    secrets: list[str] = []
    seen: set[str] = set()  # use a table with a unique key in real code

    def do_POST(self) -> None:  # noqa: N802
        body = self.rfile.read(int(self.headers.get("content-length", "0")))
        ok, detail = verify(self.secrets, dict(self.headers), body)
        if not ok:
            self.send_response(401)
            self.end_headers()
            self.wfile.write(detail.encode())
            return
        status = "duplicate ignored" if detail in self.seen else "ok"
        self.seen.add(detail)
        print("accepted", detail, json.loads(body).get("type"))
        self.send_response(200)
        self.end_headers()
        self.wfile.write(status.encode())


if __name__ == "__main__":
    if "--self-test" in sys.argv:
        sys.exit(self_test())
    Handler.secrets = [s for s in os.environ.get("HOOKRELAY_SECRET", "").split(",") if s]
    if not Handler.secrets:
        sys.exit("set HOOKRELAY_SECRET (comma-separate two secrets during a key rotation)")
    port = int(os.environ.get("PORT", "4300"))
    print(f"receiver on http://127.0.0.1:{port}/")
    HTTPServer(("127.0.0.1", port), Handler).serve_forever()
