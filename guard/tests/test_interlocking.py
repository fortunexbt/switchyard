"""The state machine on its own: the locking test, an independent model, and proof that both
notice when something is wrong."""

from __future__ import annotations

import broken
import pytest
from hypothesis import given, settings
from hypothesis import strategies as st

from switchyard_guard import (
    Budget,
    Call,
    Entry,
    Guard,
    Held,
    Interlocking,
    Policy,
    Risk,
    Stopped,
    audit,
    locking_test,
)

POLICY = Policy({"a": "write", "b": "write", "c": "write", "d": "write"}, conflicts=[["a", "b"], ["b", "c"], ["c", "c"]])
CAPS = "abcd"


def test_the_locking_test_passes_the_real_interlocking() -> None:
    result = locking_test(POLICY)
    assert result.passed, result.violations
    assert result.states > 100 and result.refusals > 100  # It went somewhere, and met real conflicts.


@pytest.mark.parametrize("machine, fault", [
    (broken.OneWayConflicts, "a started while b was running"),
    (broken.ReleasesOnStop, "b started while a was running"),
    (broken.IgnoresStop, None),
    (broken.ForgetsItself, "c started while c was running"),
    (broken.OverLocks, "d was refused with nothing in its way"),
])
def test_the_locking_test_catches_a_broken_interlocking(machine: type[Interlocking], fault: str | None) -> None:
    result = locking_test(POLICY, machine=machine)
    if machine is broken.IgnoresStop:
        # A frame that can't be stopped never reaches a stopped state, so half the space is missing.
        assert result.states < locking_test(POLICY).states
    else:
        assert fault in result.violations


def guard_with(machine: type[Interlocking], policy: Policy, clock=lambda: 0) -> Guard:  # type: ignore[no-untyped-def]
    guard = Guard(policy, clock=clock)
    core = machine(policy)
    guard._core = core
    return guard


def codes(guard: Guard) -> set[str]:
    return {finding.code for finding in audit(guard.ledger.entries(), guard.policy)}


def test_the_audit_catches_an_overlap_from_the_ledger_alone() -> None:
    guard = guard_with(broken.ReleasesOnStop, POLICY)
    first = guard.admit("t", "a", "write", {})
    guard.stop()
    guard.reset()
    guard.admit("t", "b", "write", {})  # The real one would hold this until `first` ends.
    first.finish()
    assert codes(guard) == {"conflict.overlap"}


def test_the_audit_catches_a_start_after_a_stop() -> None:
    guard = guard_with(broken.IgnoresStop, POLICY)
    guard.stop()
    guard.admit("t", "a", "write", {})
    assert codes(guard) == {"stop.started"}


def test_the_audit_catches_a_budget_that_resets_on_the_boundary() -> None:
    now = [0]
    policy = Policy({"pay": "write"}, budgets=[{"name": "pay", "on": ["pay"], "calls": 3, "window_s": 10}])
    guard = guard_with(broken.FixedWindow, policy, lambda: now[0])
    for at in (9_800, 9_900, 9_990, 10_000):
        now[0] = at
        guard.admit("t", "pay", "write", {}).finish()
    assert codes(guard) == {"budget.exceeded"}


def test_the_audit_catches_an_approval_used_for_another_call() -> None:
    policy = Policy({"drop": {"risk": "destructive", "approvals": 1}}, approvers=["ana"])
    guard = guard_with(broken.ApprovesAnything, policy)
    with pytest.raises(Held) as held:
        guard.admit("drop", "drop", "destructive", {"table": "scratch"})
    guard.approve(held.value.ticket or "", "ana")
    guard.admit("drop", "drop", "destructive", {"table": "customers"})
    assert codes(guard) == {"approval.mismatch"}


@settings(max_examples=300, deadline=None)
@given(
    conflicts=st.lists(st.tuples(st.sampled_from(CAPS), st.sampled_from(CAPS)), max_size=6),
    ops=st.lists(st.tuples(
        st.sampled_from(["request", "request", "request", "release", "stop", "reset", "close", "open", "revoke"]),
        st.integers(0, 7),
    ), max_size=40),
)
def test_decisions_match_a_model_written_the_slow_way(conflicts: list[tuple[str, str]], ops: list[tuple[str, int]]) -> None:
    policy = Policy({cap: "write" for cap in CAPS}, conflicts=conflicts, budgets={"d": 4})
    core = Interlocking(policy)
    running: list[tuple[int, str]] = []
    stopped, closed, used = False, set[str](), 0
    for op, number in ops:
        cap = CAPS[number % 4]
        if op == "request":
            decision = core.request(Call("t", cap, Risk.WRITE, {}), 0)
            clash = any((cap, other) in conflicts or (other, cap) in conflicts for _, other in running)
            want = ("denied.stop-active" if stopped else "denied.revoked" if cap in closed
                    else "denied.budget.d" if cap == "d" and used == 4 else "held.conflict" if clash else "allowed")
            assert decision.code == want
            if decision.call is not None:
                running.append((decision.call, cap))
                used += cap == "d"
        elif op == "release" and running:
            core.release(running.pop(number % len(running))[0])
        elif op == "revoke" and running:
            core.revoke(call=running[number % len(running)][0])
        elif op == "stop":
            assert core.stop() is not stopped
            stopped = True
        elif op == "reset":
            assert core.reset() is stopped
            stopped = False
        elif op == "close":
            core.revoke(capability=cap)
            closed.add(cap)
        elif op == "open":
            core.restore(capability=cap)
            closed.discard(cap)
        assert [(run.call, run.capability) for run in core.running.values()] == running


def test_an_abandoned_ticket_is_dropped_and_its_number_is_not_reused() -> None:
    policy = Policy({"drop": {"risk": "destructive", "approvals": 1}}, approvers=["ana"], approval_ttl_s=10)
    core = Interlocking(policy)
    for table in range(500):
        core.request(Call("drop", "drop", Risk.DESTRUCTIVE, {"table": table}), table * 1000)
    assert len(core.tickets) == 10
    assert core.approve("T1", "ana", 500_000) == "denied.ticket"


def test_a_clock_set_back_does_not_reopen_a_window() -> None:
    policy = Policy({"pay": "write"}, budgets=[{"name": "pay", "on": ["pay"], "calls": 1, "window_s": 10}])
    core = Interlocking(policy)
    assert core.request(Call("pay", "pay", Risk.WRITE, {}), 50_000).allowed
    assert not core.request(Call("pay", "pay", Risk.WRITE, {}), 0).allowed
    assert not core.request(Call("pay", "pay", Risk.WRITE, {}), 59_999).allowed
    assert core.request(Call("pay", "pay", Risk.WRITE, {}), 60_000).allowed


def test_a_budget_shared_by_two_capabilities_counts_both() -> None:
    policy = Policy({"sms": "write", "mail": "write"}, budgets=[{"name": "messages", "on": ["sms", "mail"], "calls": 2}])
    core = Interlocking(policy)
    codes = [core.request(Call("t", cap, Risk.WRITE, {}), 0).code for cap in ("sms", "mail", "sms", "mail")]
    assert codes == ["allowed", "allowed", "denied.budget.messages", "denied.budget.messages"]
    assert policy.budgets == (Budget("messages", ("sms", "mail"), calls=2),)


def test_a_restart_keeps_the_budget_spent_the_stop_latched_and_the_record_chained() -> None:
    now = [1_000]
    policy = Policy({"pay": "write", "read": "read"}, budgets=[{"name": "pay", "on": ["pay"], "calls": 2, "window_s": 60}])
    first = Guard(policy, clock=lambda: now[0])
    first.admit("pay", "pay", "write", {}).finish()
    first.admit("pay", "pay", "write", {})  # Still running when the process dies.
    first.revoke(capability="read")

    now[0] = 5_000
    second = Guard(policy, first.ledger, clock=lambda: now[0])
    lost = [entry for entry in second.ledger.entries() if entry.code == "lost.restart"]
    assert [entry.call for entry in lost] == [2]
    assert _refused(second, "pay", "write") == "denied.budget.pay"
    assert _refused(second, "read", "read") == "denied.revoked"
    second.stop()
    third = Guard(policy, second.ledger, clock=lambda: now[0])
    assert third.state.latched
    with pytest.raises(Stopped):
        third.admit("pay", "pay", "write", {})
    third.reset()
    now[0] = 61_000
    assert third.admit("pay", "pay", "write", {}).run.call == 3
    assert audit(third.ledger.entries(), policy) == []


def _refused(guard: Guard, cap: str, risk: str) -> str:
    from switchyard_guard import Denied

    with pytest.raises(Denied) as denied:
        guard.admit(cap, cap, risk, {})
    return denied.value.decision.code


def test_the_audit_reports_a_different_policy() -> None:
    guard = Guard(POLICY)
    assert [f.code for f in audit(guard.ledger.entries(), Policy({"a": "write"}))] == ["policy.changed"]


def test_the_audit_catches_a_released_result() -> None:
    entries = [
        Entry(0, 0, "clear", "allowed", 0, call=1, agent="main", tool="t", capability="a", risk="write", cost=0),
        Entry(1, 0, "stop", "operator-stop", 1),
        Entry(2, 0, "end", "completed", 1, call=1, agent="main", tool="t", capability="a"),
    ]
    assert [finding.code for finding in audit(entries, POLICY)] == ["revoked.completed"]
