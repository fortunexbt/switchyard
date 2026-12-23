"""A tiny MCP server for the proxy tests: real process, real pipes, made-up tools."""

import json
import sys
import threading
import time
from pathlib import Path

log = Path(sys.argv[1])
out = threading.Lock()


def note(text: str) -> None:
    with out, log.open("a") as file:
        file.write(text + "\n")


def send(message: dict) -> None:
    with out:
        sys.stdout.write(json.dumps(message) + "\n")
        sys.stdout.flush()


def call(message: dict) -> None:
    name, args = message["params"]["name"], message["params"].get("arguments", {})
    note(f"begin {name} {json.dumps(args, sort_keys=True)}")
    if name == "crash":
        sys.stdout.flush()
        import os

        os._exit(3)
    time.sleep(args.get("seconds", 0))
    note(f"end {name}")
    if not args.get("silent"):
        send({"jsonrpc": "2.0", "id": message["id"], "result": {"content": [{"type": "text", "text": f"{name} done"}]}})


for line in sys.stdin:
    message = json.loads(line)
    method = message.get("method")
    if method == "tools/call":
        threading.Thread(target=call, args=(message,), daemon=True).start()
    elif method == "tools/list":
        tools = [{"name": n, "inputSchema": {"type": "object"}} for n in ("deploy", "migrate", "read", "format_disk")]
        send({"jsonrpc": "2.0", "id": message["id"], "result": {"tools": tools}})
    elif method == "notifications/cancelled":
        note(f"cancelled {message['params']['requestId']}")
    elif "id" in message:
        send({"jsonrpc": "2.0", "id": message["id"], "result": {"echo": method}})
