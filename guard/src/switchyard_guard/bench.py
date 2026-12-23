"""What the gate adds to a call, measured on the machine you run it on."""

from __future__ import annotations

import platform
import tempfile
import threading
import time
from collections.abc import Callable
from pathlib import Path

from .guard import Guard, Held, checkpoint, commit
from .ledger import JsonlLedger
from .policy import Policy

DOCUMENT = {
    "capabilities": {
        "repo.push": {"risk": "write", "args": {"branch": {"under": "agents"}, "force": {"equals": False, "optional": True}}},
        "deploy": "write",
        "refund": {"risk": "write", "cost": {"arg": "amount"}},
    },
    "conflicts": [["repo.push", "deploy"], ["deploy", "deploy"]],
    "budgets": [{"name": "refunds", "on": ["refund"], "cost": 500, "window_s": 60}],
}


def _each(call: Callable[[], object], calls: int) -> list[int]:
    times = []
    for _ in range(calls):
        began = time.perf_counter_ns()
        call()
        times.append(time.perf_counter_ns() - began)
    return sorted(times)


def _row(name: str, times: list[int]) -> str:
    return f"{name:<40}{times[len(times) // 2] / 1000:>9.1f}{times[len(times) * 99 // 100] / 1000:>9.1f}"


def _push(guard: Guard) -> Callable[..., object]:
    @guard.gated("repo.push", "write")
    def push(branch: str, force: bool = False) -> str:
        return branch

    return push


def report(calls: int = 20_000) -> str:
    policy = Policy.from_document(DOCUMENT)
    rows = [f"{platform.python_implementation()} {platform.python_version()} on {platform.machine()}, {calls:,} calls each",
            f"{'microseconds per call':<40}{'median':>9}{'p99':>9}"]

    rows.append(_row("the bare function", _each(lambda: (lambda branch, force=False: branch)("agents/a"), calls)))
    push = _push(Guard(policy))
    rows.append(_row("gated, ledger in memory", _each(lambda: push("agents/a"), calls)))
    with tempfile.TemporaryDirectory() as directory:
        for sync, name, count in (
            (False, "gated, ledger in a file", calls),
            (True, "gated, file forced to disk", max(calls // 50, 20)),
        ):
            ledger = JsonlLedger(Path(directory) / f"{sync}.jsonl", sync=sync)
            push = _push(Guard(policy, ledger))
            rows.append(_row(name, _each(lambda: push("agents/a"), count)))  # noqa: B023
            ledger.close()

    guard = Guard(policy)
    push = _push(guard)

    @guard.gated("deploy", "write")
    def deploy() -> list[int]:
        def refused() -> None:
            try:
                push("agents/a")
            except Held:
                pass

        return _each(refused, calls)

    rows.append(_row("held by a conflicting call", deploy()))

    @guard.gated("repo.push", "write")
    def inside(branch: str) -> tuple[list[int], list[int]]:
        def one_commit() -> None:
            with commit():
                pass

        return _each(checkpoint, calls), _each(one_commit, calls)

    points, commits = inside("agents/a")
    rows += [_row("checkpoint()", points), _row("commit()", commits)]

    push = _push(Guard(policy))
    each = max(calls // 8, 1)
    threads = [threading.Thread(target=lambda: [push("agents/a") for _ in range(each)]) for _ in range(8)]
    began = time.perf_counter()
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    rows.append(f"8 threads at once: {each * 8 / (time.perf_counter() - began):,.0f} gated calls per second")
    return "\n".join(rows)
