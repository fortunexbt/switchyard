"""Shared test vectors: what the Python guard does, written down for the TypeScript engine.

Run `python guard/tests/vectors.py` to rewrite guard/vectors.json after a deliberate change.
test_vectors.py fails if the file and the code disagree.
"""

from __future__ import annotations

import json
import random
from dataclasses import asdict
from pathlib import Path
from typing import Any

from switchyard_guard import Admission, Guard, Policy, PolicyError, audit, canonical_json, fingerprint, prove
from switchyard_guard.policy import constraint_holds

ROOT = Path(__file__).resolve().parents[2]
FILE = ROOT / "guard" / "vectors.json"

BUSY = {
    "capabilities": {
        "read": {"risk": "read", "args": {"path": {"under": "workspace"}}},
        "push": {"risk": "write", "args": {"force": {"equals": False, "optional": True}}},
        "deploy": "write",
        "migrate": {"risk": "destructive", "approvals": 2},
        "refund": {"risk": "write", "cost": {"arg": "amount"}},
        "email": {"risk": "write", "cost": 1},
    },
    "conflicts": [["push", "deploy"], ["deploy", "deploy"], ["migrate", "deploy"], ["migrate", "refund"]],
    "budgets": [
        {"name": "refunds", "on": ["refund"], "cost": 300, "window_s": 20},
        {"name": "messages", "on": ["email", "refund"], "calls": 6, "window_s": 15},
        {"name": "deploys", "on": ["deploy"], "calls": 4},
    ],
    "approvers": ["ana", "ben", "ops"],
    "approval_ttl_s": 12,
    "sequences": [["read", "email"]],
    "claims": [
        {"never_together": ["push", "deploy"]}, {"never_after": {"first": "read", "then": "refund"}},
        {"never_after": {"first": "read", "then": "email", "by": "anyone"}},
        {"never_more_than": {"cost": 300, "on": ["refund"], "within_s": 30}}, {"never_more_than": {"calls": 9, "on": ["deploy"]}},
        {"never_without": {"capability": "migrate", "people": 3}},
    ],
    "agents": {"dev": ["read", "push", "deploy"], "ops": ["read", "deploy", "migrate"], "desk": ["refund", "email", "read"]},
}


def replay(document: dict[str, Any], steps: list[list[Any]]) -> dict[str, Any]:
    """Drive a Guard through a script and record every answer and the ledger it left."""
    now = [0]
    guard = Guard(Policy.from_document(document), clock=lambda: now[0])
    admitted: dict[int, Admission] = {}
    answers: list[Any] = []
    for op, at, *rest in steps:
        now[0] = at
        if op == "request":
            call = rest[0]
            prepared = guard._prepare(call["tool"], call["capability"], _risk(call["risk"]), call["args"], call["agent"])
            with guard._lock:
                got = guard._try(*prepared, None, None)
            if isinstance(got, Admission):
                admitted[got.run.call] = got
                answers.append({"code": "allowed", "call": got.run.call})
            else:
                decision = got[0]
                answers.append({
                    "code": decision.code, "ticket": decision.ticket, "blockers": list(decision.blockers),
                    "retry_after": decision.retry_after_ms, "checks": [[c.code, c.passed] for c in decision.checks],
                })
        elif op == "finish":
            answers.append(admitted.pop(rest[0]).finish("completed", rest[1]).code if rest[0] in admitted else None)
        elif op == "approve":
            answers.append(guard.approve(*rest).code)
        elif op in ("revoke", "restore"):
            answers.append(getattr(guard, op)(**rest[0]).code)
        else:
            answers.append(getattr(guard, op)().code)
    entries = guard.ledger.entries()
    return {"answers": answers, "ledger": [entry.data() for entry in entries],
            "findings": [asdict(finding) for finding in audit(entries, guard.policy)]}


def _risk(name: str) -> Any:
    from switchyard_guard import Risk

    return Risk.parse(name)


def script(seed: int, length: int) -> list[list[Any]]:
    """A busy, badly behaved day for the BUSY policy."""
    pick = random.Random(seed)
    at, calls, tickets = 0, 0, 0
    steps: list[list[Any]] = []
    for _ in range(length):
        at += pick.choice([0, 1, 40, 400, 3_000])
        op = pick.choices(["request", "finish", "approve", "stop", "reset", "revoke", "restore"], [50, 30, 18, 1, 5, 3, 5])[0]
        if op == "request":
            capability = pick.choice([*BUSY["capabilities"], "drop"])
            args: dict[str, Any] = {
                "read": {"path": pick.choice(["a.txt", "../a", "/etc/passwd", "src/../b"])},
                "push": pick.choice([{}, {"force": False}, {"force": True}]),
                "migrate": {"step": pick.randint(1, 2)},
                "refund": {"amount": pick.choice([10, 90, 150, 301, -50, 2.5, "10", True])},
            }.get(capability, {})
            steps.append(["request", at, {
                "tool": f"{capability}_tool", "capability": capability, "args": args,
                "risk": pick.choices(["read", "write", "destructive"], [2, 5, 2 if capability != "migrate" else 9])[0],
                "agent": pick.choice(["dev", "ops", "desk", "ops"]),
            }])
            calls, tickets = calls + 1, tickets + (capability == "migrate")
        elif op == "finish":
            steps.append(["finish", at, pick.randint(1, max(calls // 3, 1)), {"ok": pick.random() < 0.5, "text": "d\u00e9j\u00e0 \U0001f682"}])
        elif op == "approve":
            steps.append(["approve", at, f"T{pick.randint(1, max(tickets // 2, 1))}", pick.choice(["ana", "ben", "ops", "eve"])])
        elif op in ("revoke", "restore"):
            steps.append([op, at, pick.choice([{"capability": pick.choice(["push", "email"])}, {"agent": "desk"}])])
        else:
            steps.append([op, at])
    return steps


HOSTS, WORKSPACE = {"host": ["api.github.com"]}, {"under": "/srv/ws"}
CONSTRAINTS: list[tuple[dict[str, Any], Any]] = [
    *((WORKSPACE, path) for path in ("a", "a/../b", "../a", "a/../../b", "/srv/ws", "/srv/ws/../x", "/srv/wsx", "~/x", "a\\..\\b", "", 7, None, "..a", "a//b/./c", "\0")),
    *(({"under": "ws"}, path) for path in ("a", "/a", "../ws/a", "../wsx", "../../ws")),
    *((HOSTS, url) for url in ("https://api.github.com/x", "https://API.github.com", "https://api.github.com:443", "https://api.github.com:8443/", "http://api.github.com", "https://api.github.com@evil.example", "https://evil.example\\@api.github.com", "https://api.github.com.evil.example", "https://api.git\u212aub.com", "https:// api.github.com", "https://api.github.com\n", "https://", 3)),
    *(({"equals": want}, value) for want, value in ((False, False), (False, 0), (1, True), (1, 1.0), ("a", "a"), (None, None))),
    *(({"one_of": [1, "main", None]}, value) for value in (1, "1", "main", True, None)),
    *(({"min": 1, "max": 200}, value) for value in (0, 1, 200, 200.5, "5", True, None)),
    *(({"max_length": 3}, value) for value in ("abc", "abcd", "\U0001f682\U0001f682\U0001f682", 3)),
]

BAD_POLICIES: list[Any] = [
    [], {}, {"capabilities": []}, {"capabilities": {"a": "sometimes"}}, {"capabilities": {"a": {"risk": "read", "budget": 1}}},
    {"capabilities": {"a": "read"}, "conflicts": [["a", "b"]]}, {"capabilities": {"a": "read"}, "conflicts": [["a"]]},
    {"capabilities": {"a": "read"}, "budgets": [{"name": "x", "on": [], "calls": 1}]},
    {"capabilities": {"a": "read"}, "budgets": [{"name": "x", "on": ["a"]}]},
    {"capabilities": {"a": "read"}, "budgets": [{"name": "x", "on": ["a"], "calls": 1.5}]},
    {"capabilities": {"a": {"risk": "read", "approvals": 1}}}, {"capabilities": {"a": "read"}, "agents": {"x": ["b"]}},
    {"capabilities": {"a": {"risk": "read", "args": {"x": {"optional": True}}}}},
    {"capabilities": {"a": {"risk": "read", "args": {"x": {"under": "../a"}}}}}, {"capabilities": {"a": "read"}, "note": "hi"},
    {"capabilities": {"a": {"risk": "read", "cost": -1}}}, {"capabilities": {"a": "read"}, "approval_ttl_s": 0},
]

VALUES: list[Any] = [
    None, True, 0, -0.0, 1.0, 0.1, 1e21, 1e-7, 123456789012, "", "caf\u00e9 \u2028 \U0001f682 \x7f", [1, [2, {}]],
    {"b": 1, "a": {"z": None}, "\uffff": 1, "\U0001f682": 2}, {"path": "notes/plan.md", "limit": 10, "recursive": False},
]


def build() -> dict[str, Any]:
    policies = [json.loads(path.read_text()) for path in sorted((ROOT / "policies").glob("*.json"))] + [BUSY]
    return {
        "about": "Written by guard/tests/vectors.py from the Python guard. Both test suites check against it.",
        "values": [{"value": v, "canonical": canonical_json(v), "sha256": fingerprint(v)} for v in VALUES],
        "constraints": [{"spec": s, "value": v, "holds": constraint_holds(s, {"x": v}, "x")} for s, v in CONSTRAINTS],
        "bad_policies": [{"document": d, "error": _error(d)} for d in BAD_POLICIES],
        "policies": [
            {"document": d, "fingerprint": Policy.from_document(d).fingerprint, "normal": Policy.from_document(d).document(),
             "proofs": [_proof(Policy.from_document(d), claim) for claim in Policy.from_document(d).claims]}
            for d in policies
        ],
        "traces": [
            {"policy": BUSY, "steps": steps, **replay(BUSY, steps)} for steps in (script(seed, 120) for seed in range(6))
        ],
    }


def _proof(policy: Policy, claim: Any) -> dict[str, Any]:
    proof = prove(policy, claim)
    return {"claim": str(claim), "holds": proof.holds, "moves": proof.moves, "states": proof.states,
            "exhausted": proof.exhausted, "steps": proof.steps, "untried": proof.untried}


def _error(document: Any) -> str:
    try:
        Policy.from_document(document)
    except PolicyError as error:
        return str(error)
    raise AssertionError(f"accepted {document}")


if __name__ == "__main__":
    FILE.write_text(json.dumps(build(), ensure_ascii=True, separators=(",", ":")) + "\n")
    data = json.loads(FILE.read_text())
    codes: dict[str, int] = {}
    for trace in data["traces"]:
        for answer in trace["answers"]:
            code = answer["code"] if isinstance(answer, dict) else answer
            codes[str(code)] = codes.get(str(code), 0) + 1
    print(FILE, FILE.stat().st_size, "bytes")
    print(json.dumps(codes, indent=1, sort_keys=True))
