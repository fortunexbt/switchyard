"""Search every way a policy could let one of its claims be broken, before anything runs.

The search drives the Interlocking that will enforce the policy, not a model of it, so there is
no translation to get wrong. It goes breadth first, so the first break it meets takes the fewest
moves. A move is one of: an agent makes a call, a call ends, a person approves, an operator
stops, resets or revokes, or the clock moves on.

What is bounded or chosen, and so what a pass does not cover:

* At most `trains` calls run at once and at most `moves` moves are made. If the search runs out
  of new positions first, the pass holds for any number of moves and `exhausted` says so.
* Only the capabilities a claim names make calls. Any other call can only add locks and use up
  budgets, which refuses more. tests/test_prove.py compares this with a search that skips it.
* The clock moves to moments when something rolls off: a budget, an approval, or the claim's
  own window. Spending calls try the most the gate would accept and the least that would break
  the claim. tests/test_prove.py compares both choices with trying every time and amount.
* A call has whatever effect it has between being let in and ending. What a tool really does
  is outside the search, and so are Python rules, which are assumed to allow everything.
"""

from __future__ import annotations

from collections import deque
from collections.abc import Iterator
from dataclasses import dataclass, field
from typing import Any, NamedTuple

from .claims import Claim, Watch
from .interlocking import Interlocking
from .policy import Call, Capability, Policy, constraint_holds

Step = list[Any]


@dataclass
class Proof:
    """One claim's answer. `steps` is empty if it holds; otherwise it is the shortest way to
    break it, in the form Guard replays and the signal box plays."""

    claim: Claim
    holds: bool
    moves: int
    trains: int
    states: int
    exhausted: bool
    steps: list[Step] = field(default_factory=list)
    untried: list[str] = field(default_factory=list)


def implied_claims(policy: Policy) -> list[Claim]:
    """What the policy's own rules promise. These should always hold, so a failure here is a
    fault in the interlocking and not in the policy."""
    out = [Claim("never_together", pair) for pair in policy.conflicts]
    out += [Claim("never_after", pair) for pair in policy.sequences]
    for budget in policy.budgets:
        on = tuple(sorted(set(budget.on)))
        out += [Claim("never_more_than", on, limit, unit, budget.window_s)
                for unit, limit in (("calls", budget.calls), ("cost", budget.cost)) if limit is not None]
    return out + [Claim("never_without", (cap.name,), cap.approvals, "people")
                  for cap in policy.capabilities.values() if cap.approvals]


def prove(policy: Policy, claim: Claim, *, moves: int = 16, trains: int = 3, max_states: int = 200_000,
          machine: type[Interlocking] = Interlocking) -> Proof:
    search = _Search(policy, claim, trains)
    if claim.kind != "never_more_than":
        policy = search.policy = _without_slack_budgets(policy, search, moves)
    start = _Node(machine(policy), Watch(claim), None, None, 0)
    seen = {search.key(start)}
    queue = deque([start])
    untried = sorted(name for name in set(claim.on) if search.arguments(policy.capabilities[name]) is None)
    depth = 0
    while queue:
        node = queue.popleft()
        if node.depth >= moves or len(seen) >= max_states:
            return Proof(claim, True, node.depth, trains, len(seen), False, untried=untried)
        depth = node.depth + 1
        for following, broken in search.after(node):
            if broken:
                return Proof(claim, False, depth, trains, len(seen), False, following.path(), untried)
            key = search.key(following)
            if key not in seen:
                seen.add(key)
                queue.append(following)
    return Proof(claim, True, depth, trains, len(seen), True, untried=untried)


def _without_slack_budgets(policy: Policy, search: _Search, moves: int) -> Policy:
    """Leave out budgets too large to refuse anything in this many moves. Without them more can
    happen, so if the claim holds here it holds with them. If it breaks, it breaks in few enough
    moves that they would not have stepped in."""

    def slack(on: tuple[str, ...], calls: int | None, cost: int | None) -> bool:
        prices = [search.price(policy.capabilities[name]) for name in on if name in search.capabilities]
        return (calls is None or calls >= moves) and (cost is None or cost >= moves * max(prices, default=0))

    document = policy.document()
    document["budgets"] = [b for b in document["budgets"] if not slack(tuple(b["on"]), b.get("calls"), b.get("cost"))]
    return Policy.from_document(document)


@dataclass
class _Node:
    core: Interlocking
    watch: Watch
    parent: _Node | None
    step: Step | None
    depth: int

    def path(self) -> list[Step]:
        node: _Node | None = self
        steps = []
        while node is not None and node.step is not None:
            steps.append(node.step)
            node = node.parent
        return steps[::-1]


class _Search:
    def __init__(self, policy: Policy, claim: Claim, trains: int) -> None:
        self.policy, self.claim, self.trains = policy, claim, trains
        self.capabilities = sorted(set(claim.on))
        # Which agent it is only matters to a sequence. Otherwise agents that may do the same
        # things are alike and one of each kind will do. With no agents named, all are alike.
        named = {"agent-1": policy.capabilities, "agent-2": policy.capabilities} if policy.agents is None else policy.agents
        told_apart = claim.kind == "never_after" or any(policy.locked_after(name) & set(claim.on) for name in claim.on)
        kinds: dict[Any, str] = {}
        for agent in sorted(named):
            may = tuple(name for name in self.capabilities if name in named[agent])
            kinds.setdefault((may, agent in policy.approvers, agent if told_apart else ""), agent)
        self.agents = {agent: may for (may, _, _), agent in kinds.items()}
        # A running call that locks nothing the claim is about can't change what happens next.
        # It is left running, and not counted as one of the calls at once.
        self.inert = {name for name in claim.on
                      if claim.kind != "never_together" and not policy.conflicts_with(name) & set(claim.on)}

    def after(self, node: _Node) -> Iterator[tuple[_Node, bool]]:
        """Every move from here that changes something, in a fixed order."""
        now = node.core.now
        if len(node.core.running) < self.trains:
            for name in self.capabilities:
                for args in self._calls(node, self.policy.capabilities[name]):
                    for agent, may in self.agents.items():
                        if name in may:
                            yield from self._request(node, agent, name, args)
        for ticket in node.core.tickets.values():
            for person in self.policy.approvers:
                following = self._next(node, ["approve", now, ticket.ticket, person])
                if following.core.approve(ticket.ticket, person, now) == "approved":
                    following.watch.approve(ticket.ticket, person)
                    yield following, False
        for call, run in node.core.running.items():
            following = self._next(node, ["finish", now, call, None])
            following.core.release(call)
            following.watch.end(call)
            yield following, False
            if run.revoked is None:
                following = self._next(node, ["revoke", now, {"call": call}])
                following.core.revoke(call=call)
                yield following, False
        following = self._next(node, ["reset" if node.core.latched else "stop", now])
        if node.core.latched:
            following.core.reset()
        else:
            following.core.stop()
        yield following, False
        for at in self._moments(node):
            following = self._next(node, ["wait", at])
            following.core.tick(at)
            yield following, False

    def _request(self, node: _Node, agent: str, name: str, args: dict[str, Any]) -> Iterator[tuple[_Node, bool]]:
        core = node.core
        risk = self.policy.capabilities[name].risk
        step = ["request", core.now, {"tool": name, "capability": name, "risk": risk.label, "args": args, "agent": agent}]
        following = self._next(node, step)
        decision = following.core.request(Call(name, name, risk, args, agent), core.now)
        if decision.call is not None:
            broken = following.watch.clear(decision.call, agent, name, decision.cost, decision.ticket, core.now)
            if name in self.inert:
                following.core.release(decision.call)
            yield following, broken
        elif len(following.core.tickets) > len(core.tickets):
            yield following, False  # Refused for now, but people can approve it.

    def _next(self, node: _Node, step: Step) -> _Node:
        return _Node(node.core.fork(), node.watch.fork(), node, step, node.depth + 1)

    def _moments(self, node: _Node) -> list[int]:
        core = node.core
        moments = {at + budget.window_s * 1000 for budget in self.policy.budgets if budget.window_s is not None
                   for at, _ in core.spending(budget.name)}
        moments |= {at + self.policy.approval_ttl_s * 1000 for t in core.tickets.values() for at in t.approvals.values()}
        return sorted(at for at in moments if at > core.now)

    # Arguments

    def arguments(self, cap: Capability) -> dict[str, Any] | None:
        """Arguments the policy accepts, leaving the cost out, or None if none were found."""
        args: dict[str, Any] = {}
        for name, spec in cap.args.items():
            if name == cap.cost or spec.get("optional") is True:
                continue
            tries = [*([spec["equals"]] if "equals" in spec else []), *spec.get("one_of", []),
                     *(f"https://{host}/" for host in spec.get("host", [])), *([spec["min"]] if "min" in spec else []),
                     *([spec["max"]] if "max" in spec else []), 0, "x", ""]
            good = [value for value in tries if constraint_holds(spec, {name: value}, name)]
            if not good:
                return None
            args[name] = good[0]
        return args

    def price(self, cap: Capability) -> int:
        """What a call costs when the claim isn't about spending: the least the policy allows."""
        if isinstance(cap.cost, int):
            return cap.cost
        return max(self._amounts(cap, None, None), default=0)

    def _amounts(self, cap: Capability, most: int | None, needed: int | None) -> list[int]:
        """Worthwhile costs: the most the gate would take and just enough to break the claim, or
        the least allowed if the claim isn't about spending."""
        spec = cap.args.get(str(cap.cost), {})
        listed = [spec["equals"]] if "equals" in spec else spec.get("one_of")
        if listed is None:
            least = max(0, -int(-spec.get("min", 0) // 1))
            most = min((limit for limit in (most, spec.get("max")) if limit is not None), default=None)
            listed = [least] if needed is None else [needed if most is None else int(most // 1), max(needed, least)]
            listed = [value for value in listed if value >= least and (most is None or value <= most)]
        whole = {int(v) for v in listed if isinstance(v, (int, float)) and not isinstance(v, bool) and v == v // 1 and v >= 0}
        return sorted(v for v in whole if not spec or constraint_holds(spec, {"cost": v}, "cost"))

    def _calls(self, node: _Node, cap: Capability) -> list[dict[str, Any]]:
        args = self.arguments(cap)
        if args is None:
            return []
        if isinstance(cap.cost, int):
            return [args]
        most = needed = None
        if self.claim.kind == "never_more_than" and self.claim.unit == "cost":
            most = min((budget.cost - sum(cost for _, cost in node.core.spending(budget.name))
                        for budget in self.policy.budgets_on(cap.name) if budget.cost is not None), default=None)
            needed = self.claim.limit + 1 - sum(cost for _, cost in node.watch.recent(node.core.now))
        return [args | {cap.cost: amount} for amount in self._amounts(cap, most, needed)]

    # Positions that behave the same from here on are searched once.

    def key(self, node: _Node) -> Any:
        core, watch, now = node.core, node.watch, node.core.now
        relevant = {first for then in self.capabilities for first in self.policy.locked_after(then)}
        return (
            core.latched,
            tuple(sorted((r.agent, r.capability, r.revoked is not None, call in watch.running)
                         for call, r in core.running.items())),
            tuple(sorted((t.key, tuple(sorted((who, now - at) for who, at in t.approvals.items()
                                              if now - at < self.policy.approval_ttl_s * 1000)))
                         for t in core.tickets.values())),
            tuple(tuple((now - at if b.window_s is not None else 0, cost) for at, cost in core.spending(b.name))
                  for b in self.policy.budgets),
            tuple(sorted((agent, tuple(sorted(caps & relevant))) for agent, caps in core.ran.items() if caps & relevant)),
            tuple((now - at if self.claim.within_s is not None else 0, cost) for at, cost in watch.recent(now)),
            tuple(sorted(watch.ran_first)),
            tuple(sorted((ticket, tuple(sorted(people))) for ticket, people in watch.approved.items())),
        )


class Repair(NamedTuple):
    policy: Policy
    field: str
    rule: Any  # What was added to that field of the policy file.


def repair(policy: Policy, claim: Claim) -> Repair | None:
    """The policy with one rule added that keeps the claim, or None if no single rule can."""
    document = policy.document()
    if claim.kind == "never_without":
        [name] = claim.on
        # An agent's own approval never counts, so it can't be one of the people who are needed.
        own = any(name in (policy.agents or {}).get(person, ()) for person in policy.approvers)
        if claim.limit > len(policy.approvers) - own:
            return None
        document["capabilities"][name]["approvals"] = claim.limit
        return Repair(Policy.from_document(document), f"capabilities.{name}.approvals", claim.limit)
    if claim.kind == "never_after" and claim.anyone:
        return None  # The gate can't see what one agent tells another.
    rule: Any = list(claim.on)
    field = {"never_together": "conflicts", "never_after": "sequences"}.get(claim.kind, "budgets")
    if claim.kind == "never_more_than":
        rule = {"name": f"claim {len(document['budgets']) + 1}", "on": rule, claim.unit: claim.limit}
        if claim.within_s is not None:
            rule["window_s"] = claim.within_s
    document.setdefault(field, []).append(rule)
    return Repair(Policy.from_document(document), field, rule)


def step_text(step: Step) -> str:
    """A step in words."""
    op, at, *rest = step
    match op:
        case "request":
            call = rest[0]
            shown = ", ".join(f"{name} {value}" for name, value in call["args"].items())
            return f"{call['agent']} calls {call['capability']}" + (f" with {shown}" if shown else "")
        case "finish":
            return f"call {rest[0]} ends"
        case "approve":
            return f"{rest[1]} approves {rest[0]}"
        case "revoke":
            return f"an operator revokes call {rest[0]['call']}"
        case "wait":
            return f"the clock reaches {at / 1000:g} s"
        case _:
            return f"an operator presses {op}"
