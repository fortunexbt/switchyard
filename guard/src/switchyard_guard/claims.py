"""What must never happen, said apart from the rules meant to prevent it.

A policy says what the gate does. A claim says what you are counting on. `prove` searches for a
way past the first that breaks the second, and `audit` checks recorded history the same way.
Nothing here asks the interlocking anything: a Watch only sees what was let in and what ended.
"""

from __future__ import annotations

from collections.abc import Callable, Mapping
from dataclasses import dataclass
from typing import Any

from .errors import PolicyError


@dataclass(frozen=True)
class Claim:
    kind: str
    on: tuple[str, ...]
    limit: int = 0
    unit: str = ""
    within_s: int | None = None
    anyone: bool = False

    def document(self) -> dict[str, Any]:
        if self.kind == "never_together":
            return {self.kind: list(self.on)}
        if self.kind == "never_after":
            return {self.kind: {"first": self.on[0], "then": self.on[1]} | ({"by": "anyone"} if self.anyone else {})}
        if self.kind == "never_without":
            return {self.kind: {"capability": self.on[0], "people": self.limit}}
        return {self.kind: {self.unit: self.limit, "on": list(self.on)}
                | ({"within_s": self.within_s} if self.within_s is not None else {})}

    def __str__(self) -> str:
        names = " and ".join(self.on)
        if self.kind == "never_together":
            return f"{self.on[0]} never runs twice at once" if self.on[0] == self.on[1] else f"{names} never run together"
        if self.kind == "never_after":
            who = "nobody runs" if self.anyone else "no agent runs"
            return f"{who} {self.on[1]} after {'anyone has run' if self.anyone else 'running'} {self.on[0]}"
        if self.kind == "never_without":
            return f"{self.on[0]} never runs without {self.limit} {'person' if self.limit == 1 else 'people'} approving"
        window = "in total" if self.within_s is None else f"in any {self.within_s} s"
        return f"{names} never pass {self.limit} {'calls' if self.unit == 'calls' else 'spent'} {window}"


def parse_claim(spec: Any, known: Callable[[Any, str], str]) -> Claim:
    if not isinstance(spec, Mapping) or len(spec) != 1:
        raise PolicyError("a claim is an object with one field, such as never_together")
    [(kind, body)] = spec.items()
    where = f"the claim {kind}"
    if kind == "never_together":
        if not isinstance(body, (list, tuple)) or len(body) != 2:
            raise PolicyError(f"{where} takes a pair of capabilities")
        a, b = sorted(known(cap, where) for cap in body)
        return Claim(kind, (a, b))
    fields = {"never_after": {"first", "then", "by"}, "never_without": {"capability", "people"},
              "never_more_than": {"calls", "cost", "on", "within_s"}}.get(kind)
    if fields is None:
        raise PolicyError(f"{kind} is not a claim this version knows")
    if not isinstance(body, Mapping) or not body.keys() <= fields:
        raise PolicyError(f"{where} takes {', '.join(sorted(fields))}")
    if kind == "never_after":
        if body.get("by", "anyone") != "anyone":
            raise PolicyError(f"{where} may only say by anyone")
        return Claim(kind, (known(body.get("first"), where), known(body.get("then"), where)), anyone="by" in body)
    if kind == "never_without":
        return Claim(kind, (known(body.get("capability"), where),), _count(body.get("people"), where, 1), "people")
    units = [unit for unit in ("calls", "cost") if unit in body]
    on = body.get("on")
    if len(units) != 1 or not isinstance(on, (list, tuple)) or not on:
        raise PolicyError(f"{where} needs calls or cost, and a list of capabilities")
    within = _count(body["within_s"], where, 1) if "within_s" in body else None
    return Claim(kind, tuple(sorted({known(cap, where) for cap in on})), _count(body[units[0]], where, 0), units[0], within)


def _count(value: Any, where: str, least: int) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or not least <= value <= 2**53 - 1:
        raise PolicyError(f"{where} needs a whole number from {least} up")
    return value


class Watch:
    """Follows one claim through a run. Each method returns True if that step broke it."""

    def __init__(self, claim: Claim) -> None:
        self.claim = claim
        self.running: dict[int, str] = {}
        self.spent: tuple[tuple[int, int], ...] = ()
        self.ran_first: frozenset[str] = frozenset()
        self.approved: dict[str, frozenset[str]] = {}

    def fork(self) -> Watch:
        copy = Watch(self.claim)
        copy.running, copy.spent, copy.ran_first, copy.approved = (
            dict(self.running), self.spent, self.ran_first, dict(self.approved)
        )
        return copy

    def recent(self, at: int) -> tuple[tuple[int, int], ...]:
        within = self.claim.within_s
        return self.spent if within is None else tuple(row for row in self.spent if at - row[0] < within * 1000)

    def clear(self, call: int, agent: str, capability: str, cost: int, ticket: str | None, at: int) -> bool:
        claim, broken = self.claim, False
        if capability not in claim.on:
            return False
        if claim.kind == "never_together":
            other = claim.on[1] if capability == claim.on[0] else claim.on[0]
            broken = other in self.running.values()
            self.running[call] = capability
        elif claim.kind == "never_more_than":
            self.spent = (*self.recent(at), (at, 1 if claim.unit == "calls" else cost))
            broken = sum(amount for _, amount in self.spent) > claim.limit
        elif claim.kind == "never_after":
            broken = capability == claim.on[1] and (bool(self.ran_first) if claim.anyone else agent in self.ran_first)
            if capability == claim.on[0]:
                self.ran_first |= {agent}
        else:
            broken = len(self.approved.pop(ticket or "", frozenset()) - {agent}) < claim.limit
        return broken

    def end(self, call: int) -> None:
        self.running.pop(call, None)

    def approve(self, ticket: str, person: str) -> None:
        self.approved[ticket] = self.approved.get(ticket, frozenset()) | {person}
