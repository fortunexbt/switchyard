"""The lever frame: every decision about what may run, as a plain state machine.

There are no threads, clocks or files here. The caller passes the time in and holds whatever
lock it needs, which is what lets the same machine run in guard.py, in the exhaustive locking
test, and line for line in frontend/src/engine/interlocking.ts.

Three ideas come from railway signalling:

* A signal can't clear while a conflicting route is locked.
* A route stays locked until the train has left it. Stopping or revoking a call takes away its
  authority at once, but nothing that conflicts with it may start until it has really ended.
* When anything is missing or unknown, the signal stays at danger.
"""

from __future__ import annotations

from collections import deque
from collections.abc import Iterable, Mapping
from dataclasses import dataclass, field, replace
from typing import Literal

from .fingerprint import fingerprint
from .policy import Budget, Call, Policy, constraint_holds

Outcome = Literal["clear", "hold", "refuse"]


@dataclass(frozen=True)
class Check:
    code: str
    passed: bool


@dataclass(frozen=True)
class Decision:
    """`hold` means the same call may clear later, once people approve it or a conflicting call
    ends. `refuse` means waiting won't help, except for a rolling budget (`retry_after_ms`)."""

    outcome: Outcome
    code: str
    checks: tuple[Check, ...]
    call: int | None = None
    cost: int = 0
    ticket: str | None = None
    blockers: tuple[int, ...] = ()
    retry_after_ms: int | None = None

    @property
    def allowed(self) -> bool:
        return self.outcome == "clear"


@dataclass
class Running:
    """A call that has been let in and has not ended. `revoked` holds the reason once its
    authority is gone; it keeps its route locked regardless."""

    call: int
    agent: str
    capability: str
    revoked: str | None = None


@dataclass
class Ticket:
    """A call waiting for people. Approvals are tied to its exact arguments by `key`."""

    ticket: str
    key: str
    agent: str
    tool: str
    capability: str
    args_fingerprint: str
    seen: int
    approvals: dict[str, int] = field(default_factory=dict)


_DENIED = {
    "stop.open": "denied.stop-active",
    "capability.granted": "denied.capability",
    "capability.open": "denied.revoked",
    "agent.open": "denied.agent-revoked",
    "agent.allowed": "denied.agent",
    "risk.within-grant": "denied.risk",
    "cost.valid": "denied.cost",
    "sequence.clear": "denied.sequence",
}


class Interlocking:
    def __init__(self, policy: Policy) -> None:
        self.policy = policy
        self.latched = False
        self.reason: str | None = None
        self.generation = 0
        self.running: dict[int, Running] = {}
        self.closed_capabilities: set[str] = set()
        self.closed_agents: set[str] = set()
        self.tickets: dict[str, Ticket] = {}
        self.ran: dict[str, set[str]] = {}  # What each agent has run, for sequences.
        self.now = 0
        self._spent: dict[str, deque[tuple[int, int]]] = {budget.name: deque() for budget in policy.budgets}
        self._last_call = 0
        self._last_ticket = 0

    # Letting calls in and out

    def request(self, call: Call, now: int, args_fingerprint: str | None = None,
                rules: Iterable[Check] = ()) -> Decision:
        """Decide one call and, if it clears, lock its route and spend its budget in the same step."""
        now = self.tick(now)
        policy = self.policy
        capability = policy.capabilities.get(call.capability)
        checks = [Check("stop.open", not self.latched), Check("capability.granted", capability is not None)]
        cost: int | None = 0
        if capability is not None:
            checks.append(Check("capability.open", call.capability not in self.closed_capabilities))
            if policy.agents is not None:
                checks.append(Check("agent.allowed", call.capability in policy.agents.get(call.agent, ())))
            checks.append(Check("agent.open", call.agent not in self.closed_agents))
            checks.append(Check("risk.within-grant", call.risk <= capability.risk))
            checks += [Check(f"arg.{name}", constraint_holds(spec, call.args, name))
                       for name, spec in capability.args.items()]
            if after := policy.locked_after(call.capability):
                checks.append(Check("sequence.clear", not after & self.ran.get(call.agent, set())))
            cost = policy.cost_of(call)
            if isinstance(capability.cost, str):
                checks.append(Check("cost.valid", cost is not None))
            checks += rules
            if cost is not None:
                checks += [Check(f"budget.{b.name}", self._fits(b, cost, now)) for b in policy.budgets_on(call.capability)]

        failed = next((check.code for check in checks if not check.passed), None)
        if failed is not None or capability is None or cost is None:
            assert failed is not None
            retry = None
            if failed.startswith("budget."):
                budget = next(b for b in policy.budgets if f"budget.{b.name}" == failed)
                retry = self._retry_after(budget, cost or 0, now)
            return Decision("refuse", _DENIED.get(failed, f"denied.{failed}"), tuple(checks), retry_after_ms=retry)

        ticket: Ticket | None = None
        if capability.approvals:
            ticket = self._ticket_for(call, args_fingerprint or fingerprint(dict(call.args)), now)
            ready = len(self._live_approvals(ticket, now)) >= capability.approvals
            checks.append(Check("approval.complete", ready))
        blockers = self.blockers(call.capability)
        checks.append(Check("conflict.clear", not blockers))
        name = ticket.ticket if ticket else None
        if ticket and not checks[-2].passed:
            return Decision("hold", "held.approval", tuple(checks), cost=cost, ticket=name, blockers=blockers)
        if blockers:
            return Decision("hold", "held.conflict", tuple(checks), cost=cost, ticket=name, blockers=blockers)

        if ticket:
            del self.tickets[ticket.ticket]  # Approvals are for one run of these arguments.
        self._last_call += 1
        self.running[self._last_call] = Running(self._last_call, call.agent, call.capability)
        self.ran.setdefault(call.agent, set()).add(call.capability)
        self._spend(call.capability, cost, now)
        return Decision("clear", "allowed", tuple(checks), call=self._last_call, cost=cost, ticket=name)

    def release(self, call: int) -> Running:
        """The call has really ended, so its route unlocks."""
        return self.running.pop(call)

    def blockers(self, capability: str) -> tuple[int, ...]:
        locks = self.policy.conflicts_with(capability)
        return tuple(run.call for run in self.running.values() if run.capability in locks)

    # Taking authority away

    def stop(self, reason: str = "operator-stop") -> bool:
        """Everything to danger. Returns False, and changes nothing, if it already was."""
        if self.latched:
            return False
        self.latched, self.reason = True, reason
        self.generation += 1
        self.tickets.clear()
        for run in self.running.values():
            run.revoked = run.revoked or "stop"
        return True

    def reset(self) -> bool:
        """Open the frame to new calls. Calls stopped earlier stay stopped, budgets stay spent,
        and anything closed by `revoke` stays closed. Returns False if nothing was stopped."""
        if not self.latched:
            return False
        self.generation += 1
        self.latched, self.reason = False, None
        return True

    def revoke(self, *, capability: str | None = None, agent: str | None = None, call: int | None = None) -> list[int]:
        """Take authority from one call, or close a capability or an agent and take it from every
        call they have running. Returns the calls this reached."""
        if capability is not None:
            self.closed_capabilities.add(capability)
        if agent is not None:
            self.closed_agents.add(agent)
        hit = [run for run in self.running.values()
               if run.revoked is None and (run.capability == capability or run.agent == agent or run.call == call)]
        for run in hit:
            run.revoked = "revoked"
        return [run.call for run in hit]

    def restore(self, *, capability: str | None = None, agent: str | None = None) -> None:
        self.closed_capabilities.discard(capability or "")
        if agent is not None:
            self.closed_agents.discard(agent)
            self.ran.pop(agent, None)  # A person has vouched for it, so its sequences start again.

    # People

    def approve(self, ticket: str, person: str, now: int) -> str:
        """Record one person's approval of one waiting call. Returns `approved` or why not."""
        now = self.tick(now)
        waiting = self.tickets.get(ticket)
        if waiting is None:
            return "denied.ticket"
        if person not in self.policy.approvers:
            return "denied.not-an-approver"
        if person == waiting.agent:
            return "denied.own-call"
        if person in self._live_approvals(waiting, now):
            return "denied.already-approved"
        waiting.approvals[person] = now
        return "approved"

    def approvals(self, ticket: str) -> list[str]:
        waiting = self.tickets.get(ticket)
        return sorted(self._live_approvals(waiting, self.now)) if waiting else []

    def _live_approvals(self, ticket: Ticket, now: int) -> set[str]:
        return {who for who, at in ticket.approvals.items() if now - at < self.policy.approval_ttl_s * 1000}

    def _ticket_for(self, call: Call, args_fingerprint: str, now: int) -> Ticket:
        for old in [t for t in self.tickets.values() if now - t.seen >= self.policy.approval_ttl_s * 1000]:
            if not self._live_approvals(old, now):
                del self.tickets[old.ticket]  # Abandoned, so a flood of made-up calls can't pile up.
        key = fingerprint([call.agent, call.tool, call.capability, call.risk.label, args_fingerprint])
        for ticket in self.tickets.values():
            if ticket.key == key:
                ticket.seen = now
                return ticket
        self._last_ticket += 1
        ticket = Ticket(f"T{self._last_ticket}", key, call.agent, call.tool, call.capability, args_fingerprint, now)
        self.tickets[ticket.ticket] = ticket
        return ticket

    # Budgets

    def spent(self, budget: str) -> tuple[int, int]:
        """Calls and cost counted against a budget right now."""
        limit = next(b for b in self.policy.budgets if b.name == budget)
        rows = self._window(limit, self.now)
        return len(rows), sum(cost for _, cost in rows)

    def resume(self, *, spends: Iterable[tuple[int, str, int]] = (), latched: str | None = None, generation: int = 0,
               closed_capabilities: Iterable[str] = (), closed_agents: Iterable[str] = (),
               ran: Mapping[str, Iterable[str]] | None = None, last_call: int = 0, last_ticket: int = 0) -> None:
        """Take over from an earlier process, so a restart neither refills a budget nor lifts a stop."""
        for at, capability, cost in spends:
            self._spend(capability, cost, at)
            self.tick(at)
        self.latched, self.reason, self.generation = latched is not None, latched, generation
        self.closed_capabilities |= set(closed_capabilities)
        self.closed_agents |= set(closed_agents)
        self.ran = {agent: set(caps) for agent, caps in (ran or {}).items()}
        self._last_call, self._last_ticket = last_call, last_ticket

    def fork(self) -> Interlocking:
        """A separate frame in the same position, for searching what could happen next."""
        copy = type(self)(self.policy)
        copy.latched, copy.reason, copy.generation, copy.now = self.latched, self.reason, self.generation, self.now
        copy.running = {call: replace(run) for call, run in self.running.items()}
        copy.closed_capabilities, copy.closed_agents = set(self.closed_capabilities), set(self.closed_agents)
        copy.ran = {agent: set(caps) for agent, caps in self.ran.items()}
        copy.tickets = {name: replace(ticket, approvals=dict(ticket.approvals)) for name, ticket in self.tickets.items()}
        copy._spent = {name: deque(rows) for name, rows in self._spent.items()}
        copy._last_call, copy._last_ticket = self._last_call, self._last_ticket
        return copy

    def spending(self, budget: str) -> list[tuple[int, int]]:
        """The (time, cost) of everything a budget is counting right now."""
        return list(self._window(next(b for b in self.policy.budgets if b.name == budget), self.now))

    def _spend(self, capability: str, cost: int, now: int) -> None:
        for budget in self.policy.budgets_on(capability):
            self._spent[budget.name].append((now, cost))

    def _window(self, budget: Budget, now: int) -> deque[tuple[int, int]]:
        rows = self._spent[budget.name]
        if budget.window_s is not None:
            while rows and now - rows[0][0] >= budget.window_s * 1000:
                rows.popleft()
        return rows

    def _fits(self, budget: Budget, cost: int, now: int) -> bool:
        rows = self._window(budget, now)
        return (budget.calls is None or len(rows) + 1 <= budget.calls) and (
            budget.cost is None or sum(spent for _, spent in rows) + cost <= budget.cost
        )

    def _retry_after(self, budget: Budget, cost: int, now: int) -> int | None:
        """How long until enough old spending rolls out of the window, or None if it never will."""
        if budget.window_s is None or budget.calls == 0 or (budget.cost is not None and cost > budget.cost):
            return None
        rows = list(self._window(budget, now))
        calls, total = len(rows), sum(spent for _, spent in rows)
        for at, spent in rows:
            calls, total = calls - 1, total - spent
            if (budget.calls is None or calls + 1 <= budget.calls) and (budget.cost is None or total + cost <= budget.cost):
                return at + budget.window_s * 1000 - now
        return None

    def tick(self, now: int) -> int:
        # A clock set backwards must not reopen a budget window, so time here never goes back.
        self.now = max(self.now, now)
        return self.now



