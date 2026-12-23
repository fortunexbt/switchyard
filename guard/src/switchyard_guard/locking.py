"""The locking test: pull every lever in every order and look for a pair that shouldn't move.

Signal engineers prove a new lever frame this way before trains use it. Here it is a bounded
search over the real Interlocking: every sequence of starting, ending and revoking calls,
stopping and resetting, up to a number of calls running at once. Budgets, approvals, agents and
argument limits are taken out first because they only ever refuse more. The locking left over
is checked against the conflicts as the policy document writes them.
"""

from __future__ import annotations

from dataclasses import dataclass, field

from .interlocking import Interlocking, Running
from .policy import Call, Policy, Risk

State = tuple[bool, tuple[tuple[str, bool], ...]]


@dataclass
class LockingTest:
    trains: int
    states: int = 0
    moves: int = 0
    refusals: int = 0
    violations: list[str] = field(default_factory=list)

    @property
    def passed(self) -> bool:
        return not self.violations


def locking_test(policy: Policy, trains: int = 3, machine: type[Interlocking] = Interlocking) -> LockingTest:
    bare = Policy({name: cap.risk for name, cap in policy.capabilities.items()}, conflicts=policy.conflicts)
    declared = {frozenset(pair) for pair in policy.document()["conflicts"]}
    caps = sorted(bare.capabilities)
    result = LockingTest(trains)

    def frame(state: State) -> Interlocking:
        locking = machine(bare)
        locking.latched = state[0]
        for number, (cap, revoked) in enumerate(state[1], 1):
            locking.running[number] = Running(number, "test", cap, "revoked" if revoked else None)
        locking.resume(latched="test" if state[0] else None, last_call=len(state[1]))
        return locking

    def read(locking: Interlocking) -> State:
        return locking.latched, tuple(sorted((run.capability, run.revoked is not None) for run in locking.running.values()))

    def bad(message: str) -> None:
        if message not in result.violations:
            result.violations.append(message)

    start: State = (False, ())
    seen, queue = {start}, [start]
    while queue:
        state = queue.pop()
        latched, routes = state
        after: list[State] = []
        for cap in caps:
            locking = frame(state)
            decision = locking.request(Call("test", cap, Risk.READ, {}, "test"), 0)
            conflicting = sorted({other for other, _ in routes if frozenset((cap, other)) in declared})
            result.moves += 1
            if decision.allowed:
                if latched:
                    bad(f"{cap} started while stopped")
                for other in conflicting:
                    bad(f"{cap} started while {other} was running")
                after.append(read(locking))
            else:
                result.refusals += 1
                if not latched and not conflicting:
                    bad(f"{cap} was refused with nothing in its way")
        for number in range(1, len(routes) + 1):
            locking = frame(state)
            locking.release(number)
            after.append(read(locking))
            locking = frame(state)
            locking.revoke(call=number)
            after.append(read(locking))
            result.moves += 2
        locking = frame(state)
        locking.reset() if latched else locking.stop()
        after.append(read(locking))
        result.moves += 1
        if locking.latched and any(run.revoked is None for run in locking.running.values()):
            bad("a call kept its authority through a stop")
        for following in after:
            if len(following[1]) <= trains and following not in seen:
                seen.add(following)
                queue.append(following)
    result.states = len(seen)
    return result
