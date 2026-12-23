"""What may run, and what may never run together.

A policy is a plain JSON document so the same file can drive the Python guard, the MCP proxy
and the browser signal box. frontend/src/engine/policy.ts reads it the same way, and
guard/vectors.json holds both to the same decisions.
"""

from __future__ import annotations

import json
import math
from collections.abc import Callable, Iterable, Mapping
from dataclasses import dataclass
from enum import IntEnum
from pathlib import Path, PurePath
from typing import Any

from .claims import Claim, parse_claim
from .errors import PolicyError
from .fingerprint import canonical_json, fingerprint

MAX_SAFE = 2**53 - 1


class Risk(IntEnum):
    """Ordered: a capability granted at one level admits calls at that level or below."""

    READ = 1
    WRITE = 2
    DESTRUCTIVE = 3

    @classmethod
    def parse(cls, value: Risk | str) -> Risk:
        if isinstance(value, Risk):
            return value
        if not isinstance(value, str) or value.upper() not in cls.__members__:
            raise PolicyError(f"risk must be read, write or destructive, not {value!r}")
        return cls[value.upper()]

    @property
    def label(self) -> str:
        return self.name.lower()


@dataclass(frozen=True)
class Call:
    """One tool call as the gate sees it, with the arguments it will run with."""

    tool: str
    capability: str
    risk: Risk
    args: Mapping[str, Any]
    agent: str = "main"


@dataclass(frozen=True)
class Rule:
    """A Python predicate over a call's arguments, for checks JSON can't express.
    Returning anything but True, or raising, refuses the call."""

    name: str
    check: Callable[[Call], bool]
    capabilities: frozenset[str] | None = None

    def applies_to(self, call: Call) -> bool:
        return self.capabilities is None or call.capability in self.capabilities

    def passes(self, call: Call) -> bool:
        try:
            return self.check(call) is True
        except Exception:
            return False  # A rule that cannot decide fails closed.


@dataclass(frozen=True)
class Budget:
    """A hard limit over one or more capabilities, in calls, in cost, or both. With a window it
    rolls: no stretch of `window_s` seconds ever holds more than the limit."""

    name: str
    on: tuple[str, ...]
    calls: int | None = None
    cost: int | None = None
    window_s: int | None = None


@dataclass(frozen=True)
class Capability:
    name: str
    risk: Risk
    args: Mapping[str, Mapping[str, Any]]
    cost: int | str = 0  # a fixed cost, or the name of the argument that carries it
    approvals: int = 0


class Policy:
    """Deny by default. Only capabilities named here can ever run.

    `Policy({"fs.read": "read"})` is enough to start. `Policy.load(path)` reads the full
    document described in guard/README.md. Unknown fields are errors, because a misspelt
    limit that is silently ignored is no limit.
    """

    def __init__(
        self,
        capabilities: Mapping[str, Any],
        rules: Iterable[Rule] = (),
        *,
        conflicts: Iterable[Iterable[str]] = (),
        sequences: Iterable[Iterable[str]] = (),
        budgets: Mapping[str, int] | Iterable[Mapping[str, Any]] = (),
        approvers: Iterable[str] = (),
        approval_ttl_s: int = 300,
        agents: Mapping[str, Iterable[str]] | None = None,
        tools: Mapping[str, str] | None = None,
        claims: Iterable[Mapping[str, Any]] = (),
        name: str = "",
    ) -> None:
        self.name = _text(name, "name", empty=True)
        self.rules = tuple(rules)
        if not isinstance(capabilities, Mapping):
            raise PolicyError("capabilities must be an object")
        self.capabilities = {key: _capability(key, spec) for key, spec in capabilities.items()}
        self.approvers = tuple(_text(person, "approver") for person in approvers)
        if len(set(self.approvers)) != len(self.approvers):
            raise PolicyError("an approver is listed twice")
        self.approval_ttl_s = _count(approval_ttl_s, "approval_ttl_s", least=1)

        pairs = {tuple(sorted(self._known(cap, "conflicts") for cap in _pair(pair))) for pair in conflicts}
        self.conflicts: tuple[tuple[str, str], ...] = tuple(sorted(pairs, key=canonical_json))  # type: ignore[arg-type]
        self._locks: dict[str, frozenset[str]] = {
            cap: frozenset(b if a == cap else a for a, b in self.conflicts if cap in (a, b)) for cap in self.capabilities
        }

        # Once an agent has run the first of a sequence it may not run the second.
        self.sequences: tuple[tuple[str, str], ...] = tuple(
            sorted({_pair(pair, "sequence") for pair in sequences}, key=canonical_json)
        )
        for pair in self.sequences:
            for cap in pair:
                self._known(cap, "sequences")

        if isinstance(budgets, Mapping):
            budgets = [{"name": cap, "on": [cap], "calls": calls} for cap, calls in budgets.items()]
        self.budgets = tuple(self._budget(spec) for spec in budgets)
        if len({budget.name for budget in self.budgets}) != len(self.budgets):
            raise PolicyError("two budgets share a name")
        self._budgets_on = {cap: tuple(b for b in self.budgets if cap in b.on) for cap in self.capabilities}

        self.agents = None if agents is None else {
            _text(agent, "agent"): tuple(self._known(cap, f"agent {agent}") for cap in caps)
            for agent, caps in agents.items()
        }
        self.tools = {_text(tool, "tool"): self._known(cap, f"tool {tool}") for tool, cap in (tools or {}).items()}

        self.claims: tuple[Claim, ...] = tuple(parse_claim(claim, self._known) for claim in claims)

        for capability in self.capabilities.values():
            if capability.approvals > len(self.approvers):
                raise PolicyError(
                    f"{capability.name} needs {capability.approvals} approvals and only "
                    f"{len(self.approvers)} approvers are named, so it could never run"
                )

    @classmethod
    def from_document(cls, document: Any, rules: Iterable[Rule] = ()) -> Policy:
        if not isinstance(document, Mapping):
            raise PolicyError("a policy is a JSON object")
        fields = {"name", "capabilities", "conflicts", "budgets", "approvers", "approval_ttl_s", "agents", "tools",
                  "sequences", "claims"}
        _only(document, fields, "the policy")
        if "capabilities" not in document:
            raise PolicyError("the policy names no capabilities")
        for key in ("conflicts", "sequences", "budgets", "approvers", "claims"):
            if not isinstance(document.get(key, []), list):
                raise PolicyError(f"{key} must be a list")
        for key in ("agents", "tools"):
            if not isinstance(document.get(key, {}), Mapping):
                raise PolicyError(f"{key} must be an object")
        return cls(**{key: value for key, value in document.items()}, rules=rules)

    @classmethod
    def load(cls, path: str | Path, rules: Iterable[Rule] = ()) -> Policy:
        try:
            document = json.loads(Path(path).read_text(encoding="utf-8"))
        except json.JSONDecodeError as error:
            raise PolicyError(f"{path} is not JSON: {error}") from error
        return cls.from_document(document, rules)

    def document(self) -> dict[str, Any]:
        """The policy in one normal form, whatever shorthand it was written in."""
        out: dict[str, Any] = {
            "capabilities": {
                cap.name: {
                    "risk": cap.risk.label,
                    **({"args": {name: dict(spec) for name, spec in cap.args.items()}} if cap.args else {}),
                    **({"cost": {"arg": cap.cost} if isinstance(cap.cost, str) else cap.cost} if cap.cost != 0 else {}),
                    **({"approvals": cap.approvals} if cap.approvals else {}),
                }
                for cap in self.capabilities.values()
            },
            "conflicts": [list(pair) for pair in self.conflicts],
            "budgets": [
                {"name": b.name, "on": list(b.on)}
                | {key: getattr(b, key) for key in ("calls", "cost", "window_s") if getattr(b, key) is not None}
                for b in self.budgets
            ],
            "approvers": list(self.approvers),
            "approval_ttl_s": self.approval_ttl_s,
        }
        if self.sequences:
            out["sequences"] = [list(pair) for pair in self.sequences]
        if self.claims:
            out["claims"] = [claim.document() for claim in self.claims]
        if self.name:
            out["name"] = self.name
        if self.agents is not None:
            out["agents"] = {agent: list(caps) for agent, caps in self.agents.items()}
        if self.tools:
            out["tools"] = dict(self.tools)
        return out

    @property
    def fingerprint(self) -> str:
        return fingerprint(self.document())

    def conflicts_with(self, capability: str) -> frozenset[str]:
        """Everything that may not run while `capability` runs. It includes `capability` itself
        when the policy says only one such call may run at a time."""
        return self._locks.get(capability, frozenset())

    def locked_after(self, capability: str) -> frozenset[str]:
        """What an agent may not have run before if it is to run `capability`."""
        return frozenset(first for first, then in self.sequences if then == capability)

    def budgets_on(self, capability: str) -> tuple[Budget, ...]:
        return self._budgets_on.get(capability, ())

    def cost_of(self, call: Call) -> int | None:
        """What the call costs, or None if the argument that should say so doesn't."""
        cost = self.capabilities[call.capability].cost
        if isinstance(cost, int):
            return cost
        value = call.args.get(cost)
        # A negative cost would refund the budget, so only whole numbers from zero up count.
        if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
            return None
        return int(value) if value == int(value) and 0 <= value <= MAX_SAFE else None

    def _known(self, capability: Any, where: str) -> str:
        if not isinstance(capability, str) or capability not in self.capabilities:
            raise PolicyError(f"{where} names {capability!r}, which is not a capability in this policy")
        return capability

    def _budget(self, spec: Any) -> Budget:
        if not isinstance(spec, Mapping):
            raise PolicyError("a budget must be an object")
        _only(spec, {"name", "on", "calls", "cost", "window_s"}, "a budget")
        name = _text(spec.get("name"), "budget name")
        on = spec.get("on")
        if not isinstance(on, (list, tuple)) or not on:
            raise PolicyError(f"budget {name} covers no capability")
        limits = {key: _count(spec[key], f"budget {name} {key}", least=1 if key == "window_s" else 0)
                  for key in ("calls", "cost", "window_s") if spec.get(key) is not None}
        if "calls" not in limits and "cost" not in limits:
            raise PolicyError(f"budget {name} sets neither calls nor cost")
        return Budget(name, tuple(self._known(cap, f"budget {name}") for cap in on), **limits)


# Argument constraints. Each takes the constraint's value and the argument, and says whether
# it holds. The set is small on purpose: every one behaves the same in Python and TypeScript.


def _number(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def _under(base: str, value: Any) -> bool:
    """Is this POSIX path inside `base`, once every `..` is worked out? A relative path is taken
    from `base`. Purely textual: a symlink inside `base` can still lead out of it."""
    if isinstance(value, PurePath):
        value = str(value)
    if not isinstance(value, str) or not value or value.startswith("~") or "\\" in value or "\0" in value:
        return False
    parts = value if value.startswith("/") else f"{base}/{value}"
    if parts.startswith("/") != base.startswith("/"):
        return False
    walked: list[str] = []
    for part in parts.split("/"):
        if part == "..":
            if not walked:
                return False
            walked.pop()
        elif part not in ("", "."):
            walked.append(part)
    root = [part for part in base.split("/") if part not in ("", ".")]
    return walked[: len(root)] == root


_HOST = frozenset("abcdefghijklmnopqrstuvwxyz0123456789.-")


def _host(allowed: list[str], value: Any) -> bool:
    """Is this an https URL to one of these hosts? The parse is strict because clients disagree
    about odd URLs: credentials, ports other than 443, spaces and backslashes are all refused."""
    if not isinstance(value, str) or not value.isascii() or value[:8].lower() != "https://":
        return False
    if any(char <= " " or char == "\\" or char == "\x7f" for char in value):
        return False
    rest = value[8:]
    end = min((rest.index(mark) for mark in "/?#" if mark in rest), default=len(rest))
    host = rest[:end].lower().removesuffix(":443")
    return bool(host) and set(host) <= _HOST and host in allowed


_CONSTRAINTS: dict[str, Callable[[Any, Any], bool]] = {
    "equals": lambda want, value: canonical_json(value) == canonical_json(want),
    "one_of": lambda want, value: canonical_json(value) in {canonical_json(item) for item in want},
    "min": lambda want, value: _number(value) and value >= want,
    "max": lambda want, value: _number(value) and value <= want,
    "max_length": lambda want, value: isinstance(value, str) and len(value) <= want,
    "under": _under,
    "host": _host,
}


def constraint_holds(spec: Mapping[str, Any], args: Mapping[str, Any], name: str) -> bool:
    if name not in args:
        return spec.get("optional") is True
    return all(_CONSTRAINTS[op](want, args[name]) for op, want in spec.items() if op != "optional")


def _capability(name: Any, spec: Any) -> Capability:
    _text(name, "capability name")
    if isinstance(spec, (Risk, str)):
        return Capability(name, Risk.parse(spec), {})
    if not isinstance(spec, Mapping):
        raise PolicyError(f"{name} must be a risk or an object")
    _only(spec, {"risk", "args", "cost", "approvals"}, name)
    args = spec.get("args", {})
    if not isinstance(args, Mapping):
        raise PolicyError(f"{name} args must be an object")
    for arg, constraint in args.items():
        _constraint(f"{name} argument {arg}", constraint)
    cost = spec.get("cost", 0)
    if isinstance(cost, Mapping):
        _only(cost, {"arg"}, f"{name} cost")
        cost = _text(cost.get("arg"), f"{name} cost argument")
    else:
        cost = _count(cost, f"{name} cost")
    return Capability(name, Risk.parse(spec.get("risk", "")), dict(args), cost,
                      _count(spec.get("approvals", 0), f"{name} approvals"))


_USABLE: dict[str, Callable[[Any], bool]] = {
    "equals": lambda v: v is None or isinstance(v, (str, int, float)),
    "one_of": lambda v: isinstance(v, list) and all(i is None or isinstance(i, (str, int, float)) for i in v),
    "min": _number,
    "max": _number,
    "max_length": lambda v: _whole(v),
    "under": lambda v: isinstance(v, str) and v != "" and ".." not in v.split("/"),
    "host": lambda v: isinstance(v, list) and all(isinstance(h, str) and h and set(h) <= _HOST for h in v),
    "optional": lambda v: isinstance(v, bool),
}


def _constraint(where: str, spec: Any) -> None:
    if not isinstance(spec, Mapping):
        raise PolicyError(f"{where} must be an object")
    _only(spec, {*_CONSTRAINTS, "optional"}, where)
    if not any(op in _CONSTRAINTS for op in spec):
        raise PolicyError(f"{where} constrains nothing")
    for op, want in spec.items():
        if not _USABLE[op](want):
            raise PolicyError(f"{where} has a {op} it can't use")


def _only(spec: Mapping[str, Any], known: set[str], where: str) -> None:
    unknown = sorted(str(key) for key in spec if key not in known)
    if unknown:
        raise PolicyError(f"{where} has a field this version doesn't know: {unknown[0]}")


def _text(value: Any, where: str, *, empty: bool = False) -> str:
    if not isinstance(value, str) or (not value and not empty):
        raise PolicyError(f"{where} must be text")
    return value


def _whole(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and 0 <= value <= MAX_SAFE


def _count(value: Any, where: str, *, least: int = 0) -> int:
    if not _whole(value) or value < least:
        raise PolicyError(f"{where} must be a whole number from {least} up")
    return int(value)


def _pair(pair: Any, what: str = "conflict") -> tuple[str, str]:
    if not isinstance(pair, (list, tuple)) or len(pair) != 2:
        raise PolicyError(f"each {what} is a pair of capabilities")
    return pair[0], pair[1]
