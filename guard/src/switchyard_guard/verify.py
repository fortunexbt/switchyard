"""Check a ledger without trusting the gate that wrote it.

`check_chain` finds edits. `audit` replays the entries against a policy and asks whether the
safety claims held in what actually happened. It shares no code with interlocking.py, so a bug
there shows up here instead of being repeated.
"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass, field

from .claims import Watch
from .ledger import GENESIS, Entry
from .policy import Policy


@dataclass(frozen=True)
class Finding:
    seq: int
    code: str
    detail: str


def check_chain(entries: Sequence[Entry], key: bytes | None = None, head: str | None = None) -> Finding | None:
    """The first place the chain breaks, or None. Cutting entries off the end leaves a valid
    shorter chain, so pass the last hash you saw as `head` to catch that too."""
    prev = GENESIS
    for index, entry in enumerate(entries):
        if entry.seq != index:
            return Finding(entry.seq, "chain.sequence", f"entry {index} is numbered {entry.seq}")
        if entry.prev != prev:
            return Finding(entry.seq, "chain.link", "does not follow the entry before it")
        if entry.hash != entry.expected_hash(key):
            return Finding(entry.seq, "chain.hash", "was changed after it was written")
        if index and entry.at_ms < entries[index - 1].at_ms:
            return Finding(entry.seq, "chain.time", "is dated before the entry before it")
        prev = entry.hash
    if head is not None and head != prev:
        return Finding(len(entries), "chain.head", "the ledger does not end where you last saw it end")
    return None


@dataclass
class _Ticket:
    agent: str
    capability: str
    args: str | None
    people: dict[str, int] = field(default_factory=dict)


def audit(entries: Sequence[Entry], policy: Policy) -> list[Finding]:
    """Every place the record breaks a claim. An empty list means none did."""
    found: list[Finding] = []
    stopped = False
    running: dict[int, tuple[str, str, bool]] = {}  # call -> capability, agent, authority revoked
    admitted: list[tuple[int, str, int]] = []
    closed: set[tuple[str, str]] = set()
    tickets: dict[str, _Ticket] = {}
    seen_calls: set[int] = set()
    ran: dict[str, set[str]] = {}
    watches = [Watch(claim) for claim in policy.claims]

    for entry in entries:
        def fail(code: str, detail: str, seq: int = entry.seq) -> None:
            found.append(Finding(seq, code, detail))

        cap, agent, call = entry.capability or "", entry.agent or "", entry.call or 0
        if entry.event == "open":
            if entry.policy != policy.fingerprint:
                fail("policy.changed", "this stretch ran under a different policy from the one given")
        elif entry.event == "stop":
            stopped = True
            tickets.clear()
            running = {number: (c, a, True) for number, (c, a, _) in running.items()}
        elif entry.event == "reset":
            stopped = False
        elif entry.event in ("revoke", "restore"):
            for kind, value in (("capability", cap), ("agent", agent)):
                if value and entry.call is None:
                    (closed.add if entry.event == "revoke" else closed.discard)((kind, value))
            if entry.event == "restore" and agent:
                ran.pop(agent, None)
            if entry.event == "revoke":
                running = {
                    number: (c, a, r or number == call or (not call and (c == cap or a == agent)))
                    for number, (c, a, r) in running.items()
                }
        elif entry.event == "hold" and entry.ticket:
            tickets.setdefault(entry.ticket, _Ticket(agent, cap, entry.args))
        elif entry.event == "approve" and entry.code == "approved":
            waiting = tickets.get(entry.ticket or "")
            if waiting is None:
                fail("approval.unknown", f"{agent} approved {entry.ticket}, which was not waiting")
            elif agent not in policy.approvers or agent == waiting.agent:
                fail("approval.person", f"{agent} may not approve {entry.ticket}")
            else:
                waiting.people[agent] = entry.at_ms
                for watch in watches:
                    watch.approve(entry.ticket or "", agent)
        elif entry.event == "clear":
            _audit_clear(entry, policy, stopped, running, admitted, closed, tickets, fail)
            for first, then in policy.sequences:
                if cap == then and first in ran.get(agent, set()):
                    fail("sequence.broken", f"{agent} ran {then} after running {first}")
            ran.setdefault(agent, set()).add(cap)
            for watch in watches:
                if watch.clear(call, agent, cap, entry.cost or 0, entry.ticket, entry.at_ms):
                    fail("claim.broken", str(watch.claim))
            if call in seen_calls:
                fail("call.repeated", f"call {call} was let in twice")
            seen_calls.add(call)
            running[call] = (cap, agent, False)
            admitted.append((entry.at_ms, cap, entry.cost or 0))
        elif entry.event == "end":
            for watch in watches:
                watch.end(call)
            if call not in running:
                fail("call.unknown", f"call {call} ended without being let in")
                continue
            _, _, revoked = running.pop(call)
            if revoked and entry.code == "completed":
                fail("revoked.completed", f"call {call} released a result after its authority was taken away")
    return found


def _audit_clear(entry, policy, stopped, running, admitted, closed, tickets, fail) -> None:  # type: ignore[no-untyped-def]
    cap, agent = entry.capability or "", entry.agent or ""
    if stopped:
        fail("stop.started", f"call {entry.call} started while everything was stopped")
    spec = policy.capabilities.get(cap)
    if spec is None:
        fail("capability.unknown", f"{cap} is not in the policy")
        return
    if policy.agents is not None and cap not in policy.agents.get(agent, ()):
        fail("agent.not-allowed", f"{agent} may not use {cap}")
    if ("capability", cap) in closed or ("agent", agent) in closed:
        fail("revoked.started", f"call {entry.call} started after {cap} or {agent} was revoked")
    if entry.risk not in ("read", "write", "destructive") or (
        ("read", "write", "destructive").index(entry.risk) >= int(spec.risk)
    ):
        fail("risk.exceeded", f"{cap} is granted for {spec.risk.label}, not {entry.risk}")

    for a, b in policy.conflicts:
        if cap in (a, b):
            other = b if cap == a else a
            for number, (running_cap, _, _) in running.items():
                if running_cap == other:
                    fail("conflict.overlap", f"{cap} started while call {number} ({other}) had not ended")

    for budget in policy.budgets:
        if cap not in budget.on:
            continue
        since = None if budget.window_s is None else entry.at_ms - budget.window_s * 1000
        spent = [cost for at, c, cost in admitted if c in budget.on and (since is None or at > since)]
        if budget.calls is not None and len(spent) + 1 > budget.calls:
            fail("budget.exceeded", f"{budget.name} reached {len(spent) + 1} calls against {budget.calls}")
        if budget.cost is not None and sum(spent) + (entry.cost or 0) > budget.cost:
            fail("budget.exceeded", f"{budget.name} reached {sum(spent) + (entry.cost or 0)} against {budget.cost}")

    if spec.approvals:
        ticket = tickets.pop(entry.ticket or "", None)
        if ticket is None or (ticket.agent, ticket.capability, ticket.args) != (agent, cap, entry.args):
            fail("approval.mismatch", f"call {entry.call} is not the one people approved")
            return
        live = [who for who, at in ticket.people.items() if entry.at_ms - at < policy.approval_ttl_s * 1000]
        if len(live) < spec.approvals:
            fail("approval.missing", f"{cap} ran on {len(live)} of {spec.approvals} approvals")
