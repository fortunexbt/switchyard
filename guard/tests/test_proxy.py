"""The proxy as a client meets it: a real child process on real pipes."""

from __future__ import annotations

import json
import queue
import subprocess
import sys
import threading
import time
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import pytest

from switchyard_guard.cli import main

FAKE = Path(__file__).with_name("fake_server.py")
POLICY = {
    "capabilities": {
        "read": "read", "deploy": "write", "migrate": {"risk": "destructive", "approvals": 2}, "crash": "write",
    },
    "conflicts": [["deploy", "deploy"], ["deploy", "migrate"]],
    "approvers": ["ana", "ben"],
    "tools": {"read": "read", "deploy": "deploy", "migrate": "migrate", "crash": "crash"},
}


class Client:
    def __init__(self, tmp: Path, wait: float) -> None:
        self.box, self.log, policy = tmp / "box", tmp / "server.log", tmp / "policy.json"
        self.policy = policy
        policy.write_text(json.dumps(POLICY))
        self.log.touch()
        self.process = subprocess.Popen(
            [sys.executable, "-m", "switchyard_guard", "proxy", "--policy", str(policy), "--box", str(self.box),
             "--wait", str(wait), "--", sys.executable, str(FAKE), str(self.log)],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE,
        )
        self.replies: dict[Any, dict] = {}
        self.inbox: queue.Queue[dict] = queue.Queue()
        threading.Thread(target=self._read, daemon=True).start()

    def _read(self) -> None:
        assert self.process.stdout is not None
        for line in self.process.stdout:
            self.inbox.put(json.loads(line))

    def raw(self, line: str) -> None:
        assert self.process.stdin is not None
        self.process.stdin.write(line.encode() + b"\n")
        self.process.stdin.flush()

    def ask(self, id: int, method: str, **params: Any) -> None:
        self.raw(json.dumps({"jsonrpc": "2.0", "id": id, "method": method, "params": params}))

    def call(self, id: int, tool: str, **arguments: Any) -> None:
        self.ask(id, "tools/call", name=tool, arguments=arguments)

    def reply(self, id: int | None, timeout: float = 30) -> dict:
        deadline = time.monotonic() + timeout
        while id not in self.replies:
            message = self.inbox.get(timeout=max(0.01, deadline - time.monotonic()))
            self.replies[message.get("id")] = message
        return self.replies.pop(id)

    def text(self, id: int) -> str:
        result = self.reply(id)["result"]
        return result["content"][0]["text"]

    def until_logged(self, text: str) -> list[str]:
        deadline = time.monotonic() + 30
        while text not in self.log.read_text():
            assert time.monotonic() < deadline, self.log.read_text()
            time.sleep(0.01)
        return self.log.read_text().splitlines()

    def close(self) -> int:
        assert self.process.stdin is not None
        self.process.stdin.close()
        return self.process.wait(30)


@pytest.fixture
def client(tmp_path: Path) -> Iterator[Client]:
    client = Client(tmp_path, wait=0)
    yield client
    if client.process.poll() is None:
        client.close()
    assert main(["verify", str(client.box), "--policy", str(client.policy)]) == 0


def test_messages_pass_and_unlisted_tools_are_hidden_and_refused(client: Client) -> None:
    client.ask(1, "initialize")
    assert client.reply(1)["result"] == {"echo": "initialize"}
    client.ask(2, "tools/list")
    assert [tool["name"] for tool in client.reply(2)["result"]["tools"]] == ["deploy", "migrate", "read"]
    client.call(3, "read")
    assert client.text(3) == "read done"
    client.call(4, "format_disk")
    reply = client.reply(4)["result"]
    assert reply["isError"] and "[denied.capability]" in reply["content"][0]["text"]
    assert "format_disk" not in client.log.read_text()


def test_the_server_sees_the_call_that_was_judged(client: Client) -> None:
    # One parser may keep the first of two equal keys and another the last. Only one reading goes on.
    client.raw('{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"format_disk","name":"read","arguments":{}}}')
    assert client.text(1) == "read done"
    client.raw('[{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"deploy"}}]')
    assert client.reply(None)["error"]["code"] == -32600
    client.ask(3, "tools/call", name="deploy", arguments={}, task={"ttl": 1})
    assert "background tasks" in client.reply(3)["error"]["message"]
    assert client.log.read_text().splitlines() == ["begin read {}", "end read"]


def test_a_conflicting_call_is_held_until_the_first_has_ended(client: Client) -> None:
    client.call(1, "deploy", seconds=0.5)
    client.until_logged("begin deploy")
    client.call(2, "deploy")
    assert "[held.conflict]" in client.text(2)
    assert client.text(1) == "deploy done"
    client.call(3, "deploy")
    assert client.text(3) == "deploy done"


def test_two_people_let_a_migration_through(client: Client, capsys: pytest.CaptureFixture[str]) -> None:
    client.call(1, "migrate", table="orders")
    assert "ticket T1" in client.text(1)
    assert main(["approve", str(client.box), "T1", "--as", "ana"]) == 0
    assert main(["approve", str(client.box), "T1", "--as", "ana"]) == 1
    assert main(["approve", str(client.box), "T1", "--as", "mallory"]) == 1
    assert main(["status", str(client.box)]) == 0
    assert "approved by ana" in capsys.readouterr().out
    assert main(["approve", str(client.box), "T1", "--as", "ben"]) == 0
    client.call(2, "migrate", table="customers")
    assert "[held.approval]" in client.text(2)  # Not the call they approved.
    client.call(3, "migrate", table="orders")
    assert client.text(3) == "migrate done"


def test_a_stop_answers_the_client_cancels_the_server_and_keeps_the_route_locked(client: Client) -> None:
    client.call(1, "deploy", seconds=1.0)
    client.until_logged("begin deploy")
    assert main(["stop", str(client.box)]) == 0
    assert "stopped by the operator" in client.text(1)  # At once, not when the server is done.
    client.until_logged("cancelled 1")
    client.call(2, "read")
    assert "[denied.stop-active]" in client.text(2)
    assert main(["reset", str(client.box)]) == 0
    client.call(3, "deploy")
    assert "[held.conflict]" in client.text(3)  # The server is still working on the first one.
    client.until_logged("end deploy")
    time.sleep(0.2)
    client.call(4, "deploy")
    assert client.text(4) == "deploy done"


def test_a_server_that_never_answers_a_cancel_is_released_by_hand(client: Client) -> None:
    client.call(1, "deploy", silent=True)
    client.until_logged("end deploy")
    assert main(["release", str(client.box), "1"]) == 1  # It still has authority.
    assert main(["revoke", str(client.box), "deploy"]) == 0
    client.text(1)
    assert main(["restore", str(client.box), "deploy"]) == 0
    client.call(2, "deploy")
    assert "[held.conflict]" in client.text(2)
    assert main(["release", str(client.box), "1"]) == 0
    client.call(3, "deploy")
    assert client.text(3) == "deploy done"


def test_a_crashed_server_ends_its_calls(client: Client) -> None:
    client.call(1, "crash")
    assert "server exited" in client.reply(1)["error"]["message"]


def test_a_held_call_waits_at_the_signal(tmp_path: Path) -> None:
    client = Client(tmp_path, wait=30)
    client.call(1, "deploy", seconds=0.4)
    client.until_logged("begin deploy")
    client.call(2, "deploy")
    client.call(3, "read")
    assert client.text(3) == "read done"  # Other traffic goes by.
    assert client.text(2) == "deploy done"
    lines = [line.split()[0] for line in client.log.read_text().splitlines() if "deploy" in line]
    assert lines == ["begin", "end", "begin", "end"]
    assert client.close() == 0


def test_a_stop_left_for_a_box_that_is_not_running_applies_first(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from switchyard_guard.proxy import Box

    assert Box(tmp_path / "box").ask({"do": "stop"}, patience=0) is None
    client = Client(tmp_path, wait=0)
    client.call(1, "read")
    assert "[denied.stop-active]" in client.text(1)
    client.close()
    again = Client(tmp_path, wait=0)  # And a restart does not lift it.
    again.call(1, "read")
    assert "[denied.stop-active]" in again.text(1)
    again.close()
