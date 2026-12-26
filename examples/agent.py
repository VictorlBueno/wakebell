"""An agent in Python, with nothing to install. Run Wake Bell, then: python3 examples/agent.py"""

import base64
import hashlib
import hmac
import json
import subprocess
import time
import urllib.request
from http.server import BaseHTTPRequestHandler, HTTPServer


def key(name: str) -> str:
    return subprocess.run(["wakebell", name], capture_output=True, text=True, check=True).stdout.strip()


TOKEN = key("token")
SECRET = base64.b64decode(key("secret").removeprefix("whsec_"))


def set_bell(bell_id: str, bell: dict) -> dict:
    request = urllib.request.Request(
        f"http://127.0.0.1:2355/v1/bells/{bell_id}",
        method="PUT",
        data=json.dumps(bell).encode(),
        headers={"Authorization": f"Bearer {TOKEN}", "Content-Type": "application/json"},
    )
    with urllib.request.urlopen(request) as response:
        return json.load(response)


def from_wake_bell(headers, body: bytes) -> bool:
    message_id = headers.get("webhook-id", "")
    timestamp = headers.get("webhook-timestamp", "0")
    if not timestamp.isdigit() or abs(time.time() - int(timestamp)) > 300:
        return False
    signed = f"{message_id}.{timestamp}.".encode() + body
    expected = "v1," + base64.b64encode(hmac.new(SECRET, signed, hashlib.sha256).digest()).decode()
    return hmac.compare_digest(expected, headers.get("webhook-signature", ""))


class Agent(BaseHTTPRequestHandler):
    def do_POST(self):
        body = self.rfile.read(int(self.headers.get("Content-Length", 0)))
        if not from_wake_bell(self.headers, body):
            self.send_response(401)
            self.end_headers()
            return
        # Answer first, think later: a slow answer looks like an agent that is off.
        self.send_response(202)
        self.end_headers()
        self.wfile.flush()
        ring = json.loads(body)
        print(f"{ring['name']} rang. Here the agent wakes up and works on: {ring['payload']}", flush=True)

    def log_message(self, *_):
        pass


if __name__ == "__main__":
    server = HTTPServer(("127.0.0.1", 3001), Agent)
    # Safe on every start: the same id and the same time keep the same next ring.
    bell = set_bell(
        "example-python",
        {
            "name": "Example",
            "every": "10s",
            "call": {"url": "http://127.0.0.1:3001/ring"},
            "payload": {"task": "say hello"},
        },
    )
    print(f"Next ring at {bell['next_ring_at']}. Stop with Ctrl+C, then: wakebell remove example-python", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
