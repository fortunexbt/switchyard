"""An async HTTP tool with a host allowlist, stopped while a request is in flight.

Needs network access. Run: python examples/http_fetch.py

stop() cancels an async gated call at whatever it is awaiting, so the slow
request below ends when the stop lands rather than when the server answers.
"""

from __future__ import annotations

import asyncio
import time
from urllib.parse import urlsplit

from switchyard_guard import Denied, Guard, Policy, Stopped

guard = Guard(Policy({"http.get": {"risk": "read", "args": {"url": {"host": ["www.python.org", "httpbin.org"]}}}}))


@guard.gated("http.get", "read")
async def http_get(url: str) -> tuple[int, int]:
    """Fetch a URL over HTTPS and return (status, body bytes)."""
    parts = urlsplit(url)
    reader, writer = await asyncio.open_connection(parts.hostname, 443, ssl=True)
    try:
        path = parts.path or "/"
        writer.write(f"GET {path} HTTP/1.1\r\nHost: {parts.hostname}\r\nConnection: close\r\n\r\n".encode())
        await writer.drain()
        response = await reader.read()
    finally:
        writer.close()
    status = int(response.split(b" ", 2)[1])
    return status, len(response.partition(b"\r\n\r\n")[2])


async def main() -> None:
    for url in ("https://www.python.org/", "https://example.com/"):
        try:
            print(f"GET {url} -> {await http_get(url)}")
        except Denied as denied:
            print(f"GET {url} -> denied: {denied.decision.code}")

    # httpbin waits five seconds before answering. Stop after half a second.
    asyncio.get_running_loop().call_later(0.5, guard.stop)
    started = time.monotonic()
    try:
        await http_get("https://httpbin.org/delay/5")
    except Stopped as stopped:
        print(f"GET https://httpbin.org/delay/5 -> {stopped.receipt.code} after {time.monotonic() - started:.2f} s")

    print("\nledger:")
    for entry in guard.ledger.entries():
        print(f"  {entry.seq} {entry.event:<8} {entry.tool or '':<10} {entry.code}")


if __name__ == "__main__":
    asyncio.run(main())
