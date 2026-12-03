#!/usr/bin/env python3
"""Loopback-only, read-only receiver for the FXBot MT5 heartbeat."""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from datetime import datetime, timezone
from pathlib import Path
from urllib.request import Request, urlopen
from urllib.error import URLError, HTTPError
import json
import os

HOST = "127.0.0.1"
PORT = int(os.environ.get("FXBOT_BRIDGE_PORT", "8788"))
STATUS_FILE = Path(os.environ.get("FXBOT_STATUS_FILE", "/home/fxbot/data/mt5-status.json"))
SUPABASE_TELEMETRY_URL = os.environ.get("FXBOT_SUPABASE_TELEMETRY_URL", "")
SUPABASE_INGEST_TOKEN = os.environ.get("FXBOT_SUPABASE_INGEST_TOKEN", "")
MAX_BODY = 16_384


class Handler(BaseHTTPRequestHandler):
    server_version = "FXBotBridge/0.3"

    def _send(self, status, payload):
        body = json.dumps(payload, separators=(",", ":")).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _forward_to_supabase(self, payload):
        if not SUPABASE_TELEMETRY_URL or not SUPABASE_INGEST_TOKEN:
            return
        request = Request(
            SUPABASE_TELEMETRY_URL,
            data=json.dumps(payload, separators=(",", ":")).encode(),
            headers={"Content-Type": "application/json",
                     "Authorization": f"Bearer {SUPABASE_INGEST_TOKEN}"},
            method="POST",
        )
        try:
            with urlopen(request, timeout=8) as response:
                if 200 <= response.status < 300:
                    print("Supabase telemetry forwarded successfully", flush=True)
                else:
                    print(f"Supabase telemetry returned HTTP {response.status}", flush=True)
        except (URLError, HTTPError, TimeoutError) as exc:
            print(f"Supabase telemetry forwarding failed: {exc}", flush=True)

    def do_GET(self):
        if self.path == "/health":
            return self._send(200, {"ok": True, "service": "fxbot-bridge"})
        if self.path == "/mt5/status":
            try:
                state = json.loads(STATUS_FILE.read_text())
            except (OSError, json.JSONDecodeError):
                return self._send(200, {"connected": False, "reason": "No MT5 heartbeat received"})
            age = datetime.now(timezone.utc).timestamp() - state.get("received_at_epoch", 0)
            state["connected"] = age <= 45 and state.get("terminal_connected") is True
            state["heartbeat_age_seconds"] = max(0, int(age))
            return self._send(200, state)
        return self._send(404, {"error": "not_found"})

    def do_POST(self):
        if self.path != "/mt5/heartbeat":
            return self._send(404, {"error": "not_found"})
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if length < 2 or length > MAX_BODY:
                return self._send(413, {"error": "invalid_body_size"})
            payload = json.loads(self.rfile.read(length))
            required = {"login", "server", "currency", "balance", "equity", "is_demo",
                        "server_matches", "terminal_connected", "observed_at"}
            if not required.issubset(payload):
                return self._send(400, {"error": "missing_fields"})
            if payload["is_demo"] is not True:
                return self._send(403, {"error": "account_not_reported_as_demo"})
            if payload["server"] != "FBS-Demo" or payload["server_matches"] is not True:
                return self._send(403, {"error": "expected_server_FBS-Demo"})
            state = dict(payload)
            state["received_at"] = datetime.now(timezone.utc).isoformat()
            state["received_at_epoch"] = datetime.now(timezone.utc).timestamp()
            STATUS_FILE.parent.mkdir(parents=True, exist_ok=True)
            temporary = STATUS_FILE.with_suffix(".tmp")
            temporary.write_text(json.dumps(state, separators=(",", ":")))
            temporary.replace(STATUS_FILE)
            self._forward_to_supabase(payload)
            return self._send(202, {"accepted": True})
        except (ValueError, TypeError, json.JSONDecodeError):
            return self._send(400, {"error": "invalid_json"})

    def log_message(self, fmt, *args):
        print("%s - %s" % (self.log_date_time_string(), fmt % args), flush=True)


if __name__ == "__main__":
    print(f"FXBot bridge listening on http://{HOST}:{PORT} (loopback only)", flush=True)
    ThreadingHTTPServer((HOST, PORT), Handler).serve_forever()
