"""A signal box between an MCP client and an MCP server, with no change to either.

It speaks newline-delimited JSON-RPC on both sides and gates every `tools/call`. A route stays
locked until the server has answered, so a server that ignores a cancel can't be overlapped by
a conflicting call. If a server never answers a call that was cancelled, only a person can say
the work is over, with `switchyard release`.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import threading
import time
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import IO, Any

from .fingerprint import canonical_json
from .guard import Admission, Denied, Guard, Held, Stopped
from .ledger import Entry, JsonlLedger
from .policy import Policy

Message = dict[str, Any]


@dataclass
class _Pending:
    admission: Admission
    id: Any
    answered: bool = False


class Box:
    """A directory holding one ledger and a tray of requests from other processes. Anyone who
    can write to it can stop, reset and approve, so its file permissions are the access control."""

    def __init__(self, path: str | Path) -> None:
        self.path = Path(path)
        self.ledger = self.path / "ledger.jsonl"
        self.tray = self.path / "tray"

    def create(self) -> None:
        self.path.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.tray.mkdir(mode=0o700, exist_ok=True)

    def ask(self, order: Message, patience: float = 3.0) -> str | None:
        """Hand an order to the running proxy. Returns its answer, or None if nobody picked it up,
        in which case it waits in the tray and is applied before the next proxy lets anything in."""
        self.create()
        name = f"{time.time_ns():020d}-{uuid.uuid4().hex}"
        order_file, answer_file = self.tray / f"{name}.json", self.tray / f"{name}.answer"
        draft = self.tray / f"{name}.draft"
        draft.write_text(json.dumps(order), encoding="utf-8")
        draft.rename(order_file)  # Appears whole or not at all.
        deadline = time.monotonic() + patience
        while time.monotonic() < deadline:
            if answer_file.exists():
                answer = answer_file.read_text(encoding="utf-8")
                answer_file.unlink()
                return answer
            time.sleep(0.02)
        return None

    def orders(self) -> list[Path]:
        return sorted(self.tray.glob("*.json"))


class Proxy:
    def __init__(self, policy: Policy, box: Box, command: list[str], *, agent: str = "main", wait: float = 30.0,
                 client_in: IO[bytes] | None = None, client_out: IO[bytes] | None = None) -> None:
        box.create()
        self.policy, self.box, self.command, self.agent, self.wait = policy, box, command, agent, wait
        self.ledger = JsonlLedger(box.ledger)
        self.guard = Guard(policy, self.ledger)
        self._in = client_in or sys.stdin.buffer
        self._out = client_out or sys.stdout.buffer
        self._pending: dict[str, _Pending] = {}
        self._listing: set[str] = set()
        self._lock = threading.RLock()
        self._closing = threading.Event()
        self._take_orders()  # A stop left in the tray applies before the server even starts.
        self._server = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE)

    def run(self) -> int:
        threads = [threading.Thread(target=work, daemon=True) for work in (self._from_server, self._watch_tray)]
        for thread in threads:
            thread.start()
        try:
            for line in self._in:
                self._from_client(line)
        finally:
            self._close_server()
            threads[0].join(5)
            self._closing.set()
            threads[1].join(5)
            self.ledger.close()
        return self._server.returncode or 0

    # Client to server

    def _from_client(self, line: bytes) -> None:
        if not line.strip():
            return
        try:
            message = json.loads(line)
        except ValueError:
            return self._to_client(_error(None, -32700, "not JSON"))
        if not isinstance(message, dict):
            # A batch could carry a tool call past the gate, and MCP no longer has batches.
            return self._to_client(_error(None, -32600, "send one message per line"))
        method, key = message.get("method"), canonical_json(message.get("id"))
        if method == "tools/call":
            # Its own thread, because it may stand at the signal while other messages go by.
            threading.Thread(target=self._call, args=(message, key), daemon=True).start()
            return
        if method == "tools/list":
            with self._lock:
                self._listing.add(key)
        self._to_server(message)

    def _call(self, message: Message, key: str) -> None:
        params = message.get("params")
        tool = params.get("name") if isinstance(params, dict) else None
        args = params.get("arguments", {}) if isinstance(params, dict) else None
        if message.get("id") is None or not isinstance(tool, str) or not isinstance(args, dict):
            return self._to_client(_error(message.get("id"), -32602, "a tool call needs an id, a name and arguments"))
        if "task" in params:  # type: ignore[operator]
            # The server would answer at once and keep working, which would unlock the route early.
            return self._to_client(_error(message["id"], -32602, "background tasks can't be interlocked"))
        capability = self.policy.tools.get(tool)
        known = self.policy.capabilities.get(capability or "")
        try:
            admission = self.guard.admit(tool, capability or f"unlisted:{tool}", known.risk if known else "destructive",
                                         args, agent=self.agent, wait=self.wait)
        except (Denied, Stopped) as refused:
            return self._to_client(_refused(message["id"], tool, refused))
        except Exception as error:  # The ledger could not be written, so the guard has stopped itself.
            return self._to_client(_error(message["id"], -32603, f"refused: {type(error).__name__} writing the ledger"))
        with self._lock:
            if key in self._pending:
                admission.finish("failed.duplicate-id")
                return self._to_client(_error(message["id"], -32600, "that id is already in use"))
            self._pending[key] = _Pending(admission, message["id"])
        try:
            self._to_server(message)
        except OSError:
            return  # The server has gone. _from_server ends every pending call.
        self._recall()  # A stop may have landed between admission and here.

    # Server to client

    def _from_server(self) -> None:
        assert self._server.stdout is not None
        for line in self._server.stdout:
            try:
                message = json.loads(line)
            except ValueError:
                continue  # Not a message, so not something a client can use.
            if isinstance(message, dict) and "method" not in message and "id" in message:
                message = self._answer(message, canonical_json(message["id"]))
            if message is not None:
                self._to_client(message)
        self._server.wait()
        with self._lock:
            pending, self._pending = list(self._pending.values()), {}
        for call in pending:
            call.admission.finish("failed.server-exit")
            if not call.answered:
                self._to_client(_error(call.id, -32603, "the server exited during this call"))

    def _answer(self, message: Message, key: str) -> Message | None:
        with self._lock:
            call = self._pending.pop(key, None)
            listing = key in self._listing
            self._listing.discard(key)
        if listing and isinstance(message.get("result"), dict) and isinstance(message["result"].get("tools"), list):
            # An agent that can't see a tool wastes no turns asking for it.
            message["result"]["tools"] = [t for t in message["result"]["tools"] if t.get("name") in self.policy.tools]
        if call is None:
            return message
        failed = "error" in message
        receipt = call.admission.finish("failed.exception" if failed else "completed", message.get("result"))
        if call.answered:
            return None
        if receipt.code == "stopped.after-return":
            return _refused(call.id, receipt.tool or "", Stopped(receipt))
        return message

    def _recall(self) -> None:
        """Tell the server and the client about every call that has lost its authority."""
        with self._lock:
            halted = [call for call in self._pending.values() if call.admission.halted and not call.answered]
            for call in halted:
                call.answered = True
        for call in halted:
            self._to_client(_refused(call.id, call.admission.call.tool, Stopped()))
            try:
                self._to_server({"jsonrpc": "2.0", "method": "notifications/cancelled",
                                 "params": {"requestId": call.id, "reason": "stopped by the operator"}})
            except OSError:
                pass

    # Orders from other processes

    def _watch_tray(self) -> None:
        while not self._closing.wait(0.05):
            self._take_orders()

    def _take_orders(self) -> None:
        for path in self.box.orders():
            try:
                answer = self._obey(json.loads(path.read_text(encoding="utf-8")))
            except Exception as error:
                answer = f"refused: {error}"
            path.unlink(missing_ok=True)
            path.with_suffix(".answer").write_text(answer, encoding="utf-8")

    def _obey(self, order: Message) -> str:
        match order:
            case {"do": "stop"}:
                entry = self.guard.stop()
            case {"do": "reset"}:
                entry = self.guard.reset()
            case {"do": "revoke", "capability": str(name)}:
                entry = self.guard.revoke(capability=name)
            case {"do": "restore", "capability": str(name)}:
                entry = self.guard.restore(capability=name)
            case {"do": "approve", "ticket": str(ticket), "person": str(person)}:
                entry = self.guard.approve(ticket, person)
            case {"do": "release", "call": int(number)}:
                return self._release_by_hand(number)
            case _:
                return "refused: not an order this version knows"
        self._recall()
        return _describe(entry)

    def _release_by_hand(self, number: int) -> str:
        with self._lock:
            key = next((k for k, call in self._pending.items() if call.admission.run.call == number), None)
            if key is None:
                return f"refused: call {number} is not running"
            if not self._pending[key].answered:
                return f"refused: call {number} still has authority, so revoke it or stop first"
            call = self._pending.pop(key)
        return _describe(call.admission.finish("released.by-hand"))

    # Wires

    def _to_client(self, message: Message) -> None:
        self._send(self._out, message)

    def _to_server(self, message: Message) -> None:
        # Written out again rather than passed through: two parsers can read one odd line two
        # ways, and the server must see exactly the call that was judged.
        assert self._server.stdin is not None
        self._send(self._server.stdin, message)

    def _send(self, stream: IO[bytes], message: Message) -> None:
        with self._lock:
            stream.write(json.dumps(message, ensure_ascii=False).encode("utf-8", "surrogatepass") + b"\n")
            stream.flush()

    def _close_server(self) -> None:
        assert self._server.stdin is not None
        try:
            self._server.stdin.close()
        except OSError:
            pass
        try:
            self._server.wait(5)
        except subprocess.TimeoutExpired:
            self._server.terminate()


def _describe(entry: Entry) -> str:
    return f"entry {entry.seq} {entry.event} {entry.code}"


def _error(request_id: Any, code: int, text: str) -> Message:
    return {"jsonrpc": "2.0", "id": request_id, "error": {"code": code, "message": f"switchyard: {text}"}}


def _refused(request_id: Any, tool: str, reason: Denied | Stopped) -> Message:
    """A refusal in the form a model reads: a tool result marked as an error."""
    if isinstance(reason, Stopped):
        code = reason.receipt.code if reason.receipt else "stopped.in-flight"
        text = "Everything is stopped by the operator. Don't retry until you are told to." if code == "denied.stop-active" else (
            "This call was stopped by the operator and its result is withheld. It may have partly run.")
    elif isinstance(reason, Held):
        code = reason.decision.code
        text = (f"This call needs people to approve it (ticket {reason.ticket}). Make exactly the same call again later."
                if code == "held.approval" else "A conflicting call is still running. Make the same call again later.")
    else:
        code, retry = reason.decision.code, reason.decision.retry_after_ms
        text = "The policy refuses this call." + (f" It may clear in {retry / 1000:.0f} s." if retry else "")
    return {"jsonrpc": "2.0", "id": request_id,
            "result": {"isError": True, "content": [{"type": "text", "text": f"{tool}: {text} [{code}]"}]}}


def run(policy: Policy, box: Box, command: list[str], agent: str, wait: float) -> int:
    code = Proxy(policy, box, command, agent=agent, wait=wait).run()
    sys.stdout.flush()
    # Threads may still be standing at a signal. The ledger is closed, so there is nothing left to do.
    os._exit(code) if threading.active_count() > 1 else None
    return code
