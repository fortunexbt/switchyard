"""Property-based attempts to break the guarantees listed in guard/README.md.

Each test drives real threads (or a real event loop) with hypothesis-chosen worker counts,
unit counts, timings and stop/reset sequences, then checks the guarantee against an
ordered event log.
"""

from __future__ import annotations

import asyncio
import threading
import time
from itertools import pairwise

import pytest
from hypothesis import HealthCheck, given, settings
from hypothesis import strategies as st

from switchyard_guard import (
    BudgetExhausted,
    Denied,
    Guard,
    Held,
    Policy,
    Rule,
    Stopped,
    audit,
    check_chain,
    checkpoint,
    commit,
)

PROPERTY = settings(max_examples=40, deadline=None, suppress_health_check=[HealthCheck.too_slow])


class Log:
    def __init__(self) -> None:
        self.events: list[tuple] = []
        self._lock = threading.Lock()

    def add(self, *event: object) -> None:
        with self._lock:
            self.events.append(event)


def _make() -> Guard:
    return Guard(Policy({"job.run": "write"}))


class Workers:
    """Threads whose gated calls are all admitted once `admitted.wait()` returns in the test.
    Anything a worker raises other than Stopped is kept, and `join` re-raises it."""

    def __init__(self, guard: Guard, count: int, body) -> None:  # type: ignore[no-untyped-def]
        self.admitted = threading.Barrier(count + 1)
        self.errors: list[BaseException] = []

        @guard.gated("job.run", "write")
        def job(worker: int) -> int:
            self.admitted.wait()
            return body(worker)

        def target(worker: int) -> None:
            try:
                job(worker)
            except Stopped:
                pass
            except BaseException as error:
                self.errors.append(error)

        self.threads = [threading.Thread(target=target, args=(worker,), daemon=True) for worker in range(count)]
        for thread in self.threads:
            thread.start()

    def join(self) -> None:
        for thread in self.threads:
            thread.join(10)
            assert not thread.is_alive(), "a worker never halted"
        if self.errors:
            raise self.errors[0]


# Guarantee 1: no side effect commits after the stop latches.
@PROPERTY
@given(
    workers=st.integers(1, 6),
    units=st.integers(1, 30),
    unit_s=st.floats(0, 0.002),
    commit_s=st.floats(0, 0.002),
    stop_after_s=st.floats(0, 0.02),
    reset_after=st.booleans(),
)
def test_no_side_effect_commits_after_the_stop_latches(
    workers: int, units: int, unit_s: float, commit_s: float, stop_after_s: float, reset_after: bool
) -> None:
    guard = _make()
    log = Log()

    def body(worker: int) -> int:
        for unit in range(units):
            checkpoint()
            time.sleep(unit_s)
            with commit():
                time.sleep(commit_s)
                log.add("commit", worker, unit)
        return worker

    pool = Workers(guard, workers, body)
    pool.admitted.wait()
    time.sleep(stop_after_s)
    guard.stop()
    log.add("stopped")
    if reset_after:
        guard.reset()  # Must not let the calls admitted before the stop commit again.
    pool.join()

    marker = log.events.index(("stopped",))
    assert [event for event in log.events[marker + 1 :] if event[0] == "commit"] == []


# Guarantee 2: a stale generation cannot resurrect a run.
@PROPERTY
@given(
    ops=st.lists(st.sampled_from(["stop", "reset", "admit"]), min_size=1, max_size=8),
    gap_s=st.floats(0, 0.004),
    unit_s=st.floats(0, 0.001),
)
def test_a_stale_generation_never_commits_or_returns(ops: list[str], gap_s: float, unit_s: float) -> None:
    guard = _make()
    log = Log()
    outcomes: dict[int, str] = {}
    threads: list[threading.Thread] = []
    stop_all = threading.Event()

    @guard.gated("job.run", "write")
    def job(call_id: int, admitted: threading.Event) -> int:
        token = guard.state.generation
        log.add("admitted", call_id, token)
        admitted.set()
        while not stop_all.is_set():
            checkpoint()
            with commit():
                log.add("commit", call_id, token)
            time.sleep(unit_s)
        return call_id

    def admit(call_id: int) -> None:
        admitted = threading.Event()

        def target() -> None:
            try:
                job(call_id, admitted)
                outcomes[call_id] = "returned"
            except Stopped as stopped:
                outcomes[call_id] = stopped.receipt.code  # type: ignore[union-attr]
            except BaseException as error:
                outcomes[call_id] = f"error: {error!r}"

        thread = threading.Thread(target=target)
        thread.start()
        threads.append(thread)
        admitted.wait(0.2)  # A call made while latched is refused and never sets this.

    for index, op in enumerate([*ops, "admit"]):
        if op == "admit":
            admit(index)
        elif op == "stop":
            guard.stop()
        else:
            guard.reset()
        log.add("transition", guard.state.generation)
        time.sleep(gap_s)
    stop_all.set()
    for thread in threads:
        thread.join(10)

    assert all(thread.is_alive() is False for thread in threads)
    assert not [outcome for outcome in outcomes.values() if outcome.startswith("error")]
    newest = 0
    for event in log.events:
        if event[0] == "transition":
            newest = max(newest, event[1])
        elif event[0] == "commit":
            _, call_id, token = event
            assert token >= newest, (call_id, token, newest)  # Never after a later generation was announced.
    final = guard.state
    tokens = {event[1]: event[2] for event in log.events if event[0] == "admitted"}
    for call_id, outcome in outcomes.items():
        if outcome == "returned":
            assert tokens[call_id] == final.generation and not final.latched, (call_id, tokens[call_id], final)


# Guarantee 3: pressing stop many times, from many threads at once, equals pressing it once.
@PROPERTY
@given(presses=st.integers(1, 8), workers=st.integers(0, 4))
def test_double_stop_is_idempotent(presses: int, workers: int) -> None:
    guard = _make()

    def body(worker: int) -> int:
        # Bounded, so a stop that never lands fails the test instead of hanging it.
        for _ in range(4000):
            checkpoint()
            time.sleep(0.0005)
        return worker

    pool = Workers(guard, workers, body)
    pool.admitted.wait()
    go = threading.Barrier(presses)
    receipts = []

    def press(index: int) -> None:
        go.wait()
        receipts.append(guard.stop(f"press-{index}"))

    pressers = [threading.Thread(target=press, args=(index,)) for index in range(presses)]
    for thread in pressers:
        thread.start()
    for thread in pressers:
        thread.join(10)
    pool.join()

    state = guard.state
    assert state.latched and state.generation == 1
    assert state.reason in {f"press-{index}" for index in range(presses)}
    assert sorted(entry.code == "already-stopped" for entry in receipts) == [False] + [True] * (presses - 1)
    stopped = [e for e in guard.ledger.entries() if e.event == "end"]
    assert len(stopped) == workers and all(r.code == "stopped.in-flight" for r in stopped)


@settings(max_examples=25, deadline=None)
@given(presses=st.integers(1, 6), calls=st.integers(1, 4))
def test_double_stop_cancels_each_async_call_once(presses: int, calls: int) -> None:
    async def scenario() -> None:
        guard = _make()

        @guard.gated("job.run", "write")
        async def wait_forever(call_id: int) -> int:
            await asyncio.sleep(3600)
            return call_id

        async def caller(call_id: int) -> int:
            try:
                await wait_forever(call_id)
            except Stopped:
                pass
            # The caller's own task must come out with no cancel left pending.
            return asyncio.current_task().cancelling()  # type: ignore[union-attr]

        tasks = [asyncio.create_task(caller(index)) for index in range(calls)]
        await asyncio.sleep(0.01)
        pressers = [threading.Thread(target=guard.stop) for _ in range(presses)]
        for thread in pressers:
            thread.start()
        async with asyncio.timeout(2):
            pending = await asyncio.gather(*tasks)
        for thread in pressers:
            thread.join(2)
        assert pending == [0] * calls
        stopped = [e for e in guard.ledger.entries() if e.event == "end"]
        assert len(stopped) == calls and {r.code for r in stopped} == {"stopped.in-flight"}
        assert guard.state.generation == 1

    asyncio.run(scenario())


# Guarantee 4: a stopped call halts at the first checkpoint it reaches after the latch, so
# within one checkpoint gap. Measured against the gaps the worker actually had, not a fixed
# slack, so a loaded machine slows both sides alike.
@settings(max_examples=30, deadline=None)
@given(gap_s=st.floats(0.001, 0.03), commit_share=st.floats(0, 1), stop_after_s=st.floats(0, 0.05))
def test_time_to_halt_is_bounded_by_the_checkpoint_gap(gap_s: float, commit_share: float, stop_after_s: float) -> None:
    guard = _make()
    began: list[float] = []
    stamps: list[float] = []  # when each checkpoint or commit was reached; both can halt the call
    halted: list[float] = []
    commit_s = gap_s * commit_share

    def reach() -> None:
        stamps.append(time.monotonic())

    def body(worker: int) -> int:
        began.append(time.monotonic())
        give_up = began[0] + 1  # so a stop that never lands fails instead of hanging
        try:
            while time.monotonic() < give_up:
                reach()
                checkpoint()
                time.sleep(gap_s - commit_s)
                reach()
                with commit():
                    time.sleep(commit_s)
        except Stopped:
            halted.append(stamps[-1])
            raise
        return worker

    pool = Workers(guard, 1, body)
    pool.admitted.wait()
    time.sleep(stop_after_s)
    guard.stop()
    returned = time.monotonic()
    pool.join()
    assert halted, "the call never halted at a checkpoint or commit"
    # At most one halt point is reached once stop() has returned: the one that raises.
    assert sum(1 for stamp in stamps if stamp >= returned) <= 1
    # And it comes no later than one gap after the latch, or after the call started running.
    points = began + stamps
    longest_gap = max(later - earlier for earlier, later in pairwise(points))
    assert halted[0] - max(returned, began[0]) <= longest_gap


@settings(max_examples=20, deadline=None)
@given(stop_after_s=st.floats(0, 0.05))
def test_an_async_call_halts_at_its_current_await(stop_after_s: float) -> None:
    async def scenario() -> Stopped:
        guard = _make()

        @guard.gated("job.run", "write")
        async def hang() -> None:
            await asyncio.Event().wait()  # never checkpoints, never finishes on its own

        threading.Timer(stop_after_s, guard.stop).start()
        with pytest.raises(Stopped) as stopped:
            async with asyncio.timeout(2):  # a cancel that never comes fails here
                await hang()
        return stopped.value

    receipt = asyncio.run(scenario()).receipt
    # Stopped where it was waiting, or refused at the gate if the stop came first.
    assert receipt is not None and receipt.code in {"stopped.in-flight", "stopped.before-start", "denied.stop-active"}


# Guarantee 5: once a capability's budget is spent, no call to it executes.
@PROPERTY
@given(
    budget=st.integers(0, 8),
    threads=st.integers(1, 8),
    amounts=st.lists(st.integers(-3, 50), min_size=1, max_size=6),
    stop_and_reset=st.booleans(),
)
def test_no_call_executes_once_the_budget_is_spent(
    budget: int, threads: int, amounts: list[int], stop_and_reset: bool
) -> None:
    positive = Rule("amount.positive", lambda call: call.args["amount"] > 0)
    guard = Guard(Policy({"bank.transfer": "write"}, [positive], budgets={"bank.transfer": budget}))
    executed = Log()
    outcomes = Log()

    @guard.gated("bank.transfer", "write")
    def transfer(amount: int) -> int:
        executed.add(amount)
        time.sleep(0.0002)
        return amount

    start = threading.Barrier(threads)

    def caller() -> None:
        start.wait()
        for amount in amounts:
            try:
                transfer(amount)
                outcomes.add(amount > 0, "ran")
            except BudgetExhausted:
                outcomes.add(amount > 0, "budget")
            except Denied as denied:
                outcomes.add(amount > 0, denied.decision.code)

    pool = [threading.Thread(target=caller) for _ in range(threads)]
    for thread in pool:
        thread.start()
    for thread in pool:
        thread.join(10)

    valid = [code for is_valid, code in outcomes.events if is_valid]
    invalid = [code for is_valid, code in outcomes.events if not is_valid]
    ran = len(executed.events)
    # Exactly the budget runs (or every valid call, if there are fewer), whatever the interleaving.
    assert ran == min(budget, len(valid)) == valid.count("ran")
    assert valid.count("budget") == len(valid) - ran
    # A call refused for another reason never runs and does not spend budget.
    assert set(invalid) <= {"denied.rule.amount.positive"}
    assert guard.spent("bank.transfer")[0] == ran

    if stop_and_reset:
        guard.stop()
        guard.reset()  # Reopening the stop does not refill the budget.
    if ran == budget:
        with pytest.raises(BudgetExhausted):
            transfer(1)
        assert len(executed.events) == ran


# Guarantee 6: calls the policy says conflict never overlap, whatever the threads do.
CAPS = ["a", "b", "c", "d"]


@PROPERTY
@given(
    conflicts=st.lists(st.tuples(st.sampled_from(CAPS), st.sampled_from(CAPS)), max_size=6),
    work=st.lists(st.lists(st.sampled_from(CAPS), min_size=1, max_size=6), min_size=2, max_size=6),
    hold_s=st.floats(0, 0.002),
    wait=st.sampled_from([0.0, 5.0]),
    interrupt=st.sampled_from([None, "stop", "revoke"]),
)
def test_conflicting_calls_never_overlap(
    conflicts: list[tuple[str, str]], work: list[list[str]], hold_s: float, wait: float, interrupt: str | None
) -> None:
    policy = Policy({cap: "write" for cap in CAPS}, conflicts=conflicts)
    guard = Guard(policy)
    declared = {frozenset(pair) for pair in conflicts}
    inside: list[str] = []
    overlaps: list[tuple[str, str]] = []
    lock = threading.Lock()

    def tool(cap: str):  # type: ignore[no-untyped-def]
        @guard.gated(cap, "write", wait=wait)
        def run() -> None:
            # The oracle keeps its own list and never asks the guard who is running. It also never
            # checkpoints, so a stopped call is still inside until it returns.
            with lock:
                overlaps.extend((cap, other) for other in inside if frozenset((cap, other)) in declared)
                inside.append(cap)
            time.sleep(hold_s)
            with lock:
                inside.remove(cap)

        return run

    tools = {cap: tool(cap) for cap in CAPS}
    start = threading.Barrier(len(work) + 1)
    surprises = Log()

    def worker(caps: list[str]) -> None:
        start.wait()
        for cap in caps:
            try:
                tools[cap]()
            except (Held, Stopped):
                pass
            except Denied as denied:
                if denied.decision.code != "denied.revoked":
                    surprises.add(denied)

    threads = [threading.Thread(target=worker, args=(caps,), daemon=True) for caps in work]
    for thread in threads:
        thread.start()
    start.wait()
    if interrupt == "stop":
        guard.stop()
        guard.reset()  # New calls may start at once, but not across one that is still ending.
    elif interrupt == "revoke":
        guard.revoke(capability="a")
        guard.restore(capability="a")
    for thread in threads:
        thread.join(20)
        assert not thread.is_alive(), "a call never got through"
    assert overlaps == [] and surprises.events == []
    # The record says the same thing, checked by code that never saw the gate.
    entries = guard.ledger.entries()
    assert check_chain(entries) is None and audit(entries, policy) == []
    if wait and not interrupt:
        assert sum(entry.event == "clear" for entry in entries) == sum(map(len, work))


# Guarantee 7: no window ever holds more than its budget, in calls or in cost.
@PROPERTY
@given(
    calls=st.none() | st.integers(0, 5),
    cost=st.integers(0, 60),
    window_s=st.integers(1, 5),
    spends=st.lists(st.tuples(st.integers(0, 2500), st.integers(-5, 40)), min_size=1, max_size=40),
)
def test_no_window_ever_exceeds_its_budget(
    calls: int | None, cost: int, window_s: int, spends: list[tuple[int, int]]
) -> None:
    now = [0]
    limit = {"name": "b", "on": ["pay"], "cost": cost, "window_s": window_s} | ({} if calls is None else {"calls": calls})
    policy = Policy({"pay": {"risk": "write", "cost": {"arg": "amount"}}}, budgets=[limit])
    guard = Guard(policy, clock=lambda: now[0])
    paid: list[tuple[int, int]] = []

    @guard.gated("pay", "write")
    def pay(amount: int) -> None:
        paid.append((now[0], amount))

    for step, amount in spends:
        now[0] += step
        try:
            pay(amount)
        except BudgetExhausted as spent:
            retry = spent.decision.retry_after_ms
            if retry is None:
                assert amount > cost or calls == 0
            else:
                # The promise is exact: refused a millisecond early, let in on time.
                now[0] += retry - 1
                with pytest.raises(BudgetExhausted):
                    pay(amount)
                now[0] += 1
                pay(amount)
        except Denied as denied:
            assert amount < 0 and denied.decision.code == "denied.cost"
    for at, _ in paid:
        window = [amount for when, amount in paid if at - window_s * 1000 < when <= at]
        assert sum(window) <= cost and (calls is None or len(window) <= calls)
    assert audit(guard.ledger.entries(), policy) == []


# Guarantee 8: a call that needs people runs only on enough live approvals of that exact call.
@PROPERTY
@given(
    needed=st.integers(1, 3),
    steps=st.lists(
        st.tuples(st.sampled_from(["ana", "ben", "cy", "bot", "mallory", "wait", "stop"]), st.integers(0, 2)), max_size=14
    ),
)
def test_a_call_runs_only_on_enough_live_approvals(needed: int, steps: list[tuple[str, int]]) -> None:
    now = [0]
    policy = Policy(
        {"drop": {"risk": "destructive", "approvals": needed}}, approvers=["ana", "ben", "cy", "bot"], approval_ttl_s=10
    )
    guard = Guard(policy, clock=lambda: now[0])

    @guard.gated("drop", "destructive")
    def drop(table: int) -> int:
        return table

    model: dict[int, dict[str, int]] = {0: {}, 1: {}, 2: {}}

    def attempt(table: int) -> str | None:
        with guard.agent("bot"):
            try:
                drop(table)
            except Held as held:
                return held.ticket
        return None

    for who, table in steps:
        live = {name for name, at in model[table].items() if now[0] - at < 10_000}
        if who == "wait":
            now[0] += 4_000
        elif who == "stop":
            guard.stop()
            guard.reset()
            model = {key: {} for key in model}
        else:
            ticket = attempt(table)
            assert (ticket is None) == (len(live) >= needed)
            if ticket is None:
                model[table] = {}
                continue
            code = guard.approve(ticket, who).code
            good = who in ("ana", "ben", "cy") and who not in live
            assert (code == "approved") == good, (code, who, live)
            if good:
                model[table][who] = now[0]
    assert audit(guard.ledger.entries(), policy) == []
