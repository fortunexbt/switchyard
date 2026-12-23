"""Interlockings with one deliberate fault each. A check that can't tell these from the real one
proves nothing, so the locking test, the audit and the model test must each catch theirs."""

from __future__ import annotations

from switchyard_guard import Interlocking


class OneWayConflicts(Interlocking):
    """A locks out B, but B does not lock out A."""

    def blockers(self, capability: str) -> tuple[int, ...]:
        return tuple(
            run.call for run in self.running.values()
            if any((run.capability, capability) == pair for pair in self.policy.conflicts)
        )


class ReleasesOnStop(Interlocking):
    """Unlocks a stopped call's route at once instead of when the call has ended."""

    def blockers(self, capability: str) -> tuple[int, ...]:
        return tuple(call for call in super().blockers(capability) if self.running[call].revoked is None)


class IgnoresStop(Interlocking):
    def stop(self, reason: str = "operator-stop") -> bool:
        self.latched, self.reason = False, None
        return True


class ForgetsItself(Interlocking):
    """Misses a capability that conflicts with itself."""

    def blockers(self, capability: str) -> tuple[int, ...]:
        return tuple(call for call in super().blockers(capability) if self.running[call].capability != capability)


class OverLocks(Interlocking):
    """Safe, but refuses calls nothing stands in the way of."""

    def blockers(self, capability: str) -> tuple[int, ...]:
        return tuple(self.running)


class FixedWindow(Interlocking):
    """Resets its budgets on the window boundary, so two bursts can straddle it."""

    def _window(self, budget, now):  # type: ignore[no-untyped-def]
        rows = self._spent[budget.name]
        if budget.window_s is not None:
            size = budget.window_s * 1000
            while rows and rows[0][0] // size < now // size:
                rows.popleft()
        return rows


class ApprovesAnything(Interlocking):
    """Counts approvals of a tool rather than of the exact call."""

    def _ticket_for(self, call, args_fingerprint, now):  # type: ignore[no-untyped-def]
        return next(iter(self.tickets.values()), None) or super()._ticket_for(call, args_fingerprint, now)
