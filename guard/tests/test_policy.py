from __future__ import annotations

from pathlib import Path, PurePosixPath

import pytest

from switchyard_guard import Policy, PolicyError
from switchyard_guard.cli import warnings
from switchyard_guard.policy import constraint_holds

POLICIES = Path(__file__).resolve().parents[2] / "policies"


@pytest.mark.parametrize("document, why", [
    ({}, "no capabilities"),
    ({"capabilities": {"a": "write"}, "conflict": [["a", "a"]]}, "field this version doesn't know: conflict"),
    ({"capabilities": {"a": {"risk": "write", "approval": 2}}}, "doesn't know: approval"),
    ({"capabilities": {"a": {"risk": "sometimes"}}}, "risk must be"),
    ({"capabilities": {"a": "write"}, "conflicts": [["a", "b"]]}, "'b', which is not a capability"),
    ({"capabilities": {"a": "write"}, "conflicts": [["a"]]}, "a pair"),
    ({"capabilities": {"a": "write"}, "budgets": [{"name": "x", "on": ["a"]}]}, "neither calls nor cost"),
    ({"capabilities": {"a": "write"}, "budgets": [{"name": "x", "on": ["a"], "calls": -1}]}, "whole number"),
    ({"capabilities": {"a": "write"}, "budgets": [{"name": "x", "on": ["a"], "calls": True}]}, "whole number"),
    ({"capabilities": {"a": "write"}, "budgets": [{"name": "x", "on": ["a"], "calls": 1, "window_s": 0}]}, "from 1 up"),
    ({"capabilities": {"a": {"risk": "write", "approvals": 2}}, "approvers": ["ana"]}, "could never run"),
    ({"capabilities": {"a": {"risk": "write", "approvals": 2}}, "approvers": ["ana", "ana"]}, "listed twice"),
    ({"capabilities": {"a": {"risk": "read", "args": {"p": {"regex": ".*"}}}}}, "doesn't know: regex"),
    ({"capabilities": {"a": {"risk": "read", "args": {"p": {"optional": True}}}}}, "constrains nothing"),
    ({"capabilities": {"a": {"risk": "read", "args": {"p": {"under": "../x"}}}}}, "under it can't use"),
    ({"capabilities": {"a": "read"}, "tools": {"t": "b"}}, "'b', which is not a capability"),
])
def test_a_policy_that_cannot_be_enforced_as_written_is_refused(document: dict, why: str) -> None:
    with pytest.raises(PolicyError) as refused:
        Policy.from_document(document)
    assert why in str(refused.value)


@pytest.mark.parametrize("path, inside", [
    ("notes/a.txt", True), ("./a", True), ("a/../b", True), ("/srv/ws/a", True), ("/srv/ws", True), ("..a", True),
    ("../a", False), ("a/../../b", False), ("/srv/ws/../secret", False), ("/srv/wsx/a", False), ("/etc/passwd", False),
    ("~/.ssh/id", False), ("a\\..\\..\\b", False), ("a\0b", False), ("", False), (7, False), (None, False),
    (PurePosixPath("notes/a.txt"), True), (PurePosixPath("../a"), False),
])
def test_under_keeps_a_path_inside(path: object, inside: bool) -> None:
    assert constraint_holds({"under": "/srv/ws"}, {"path": path}, "path") is inside


@pytest.mark.parametrize("url, allowed", [
    ("https://api.github.com/repos", True), ("https://API.GitHub.com", True), ("HTTPS://api.github.com?x", True),
    ("https://api.github.com:443/x", True), ("http://api.github.com/", False), ("https://api.github.com:8443/", False),
    ("https://api.github.com@evil.example/", False), ("https://evil.example/#api.github.com", False),
    ("https://evil.example\\@api.github.com/", False), ("https://api.github.com.evil.example/", False),
    ("https://api.github.com\t.evil.example/", False), (" https://api.github.com/", False), ("https:///x", False),
    ("//api.github.com/", False), ("https://api.git\u212aub.com/", False), (None, False),
])
def test_host_reads_a_url_the_strict_way(url: object, allowed: bool) -> None:
    assert constraint_holds({"host": ["api.github.com"]}, {"url": url}, "url") is allowed


def test_a_missing_argument_fails_unless_it_is_optional() -> None:
    assert not constraint_holds({"equals": False}, {}, "force")
    assert constraint_holds({"equals": False, "optional": True}, {}, "force")
    assert not constraint_holds({"equals": False, "optional": True}, {"force": True}, "force")
    assert not constraint_holds({"equals": 1}, {"force": True}, "force")  # True is not 1 here.


def test_a_document_survives_the_round_trip_and_keeps_its_fingerprint() -> None:
    for path in POLICIES.glob("*.json"):
        policy = Policy.load(path)
        again = Policy.from_document(policy.document())
        assert again.document() == policy.document() and again.fingerprint == policy.fingerprint


def test_conflict_order_does_not_change_the_fingerprint() -> None:
    caps = {"a": "write", "b": "write"}
    one, other = [["a", "b"], ["b", "b"]], [["b", "b"], ["b", "a"]]
    assert Policy(caps, conflicts=one).fingerprint == Policy(caps, conflicts=other).fingerprint


def test_warnings_name_what_can_never_run() -> None:
    policy = Policy(
        {"a": {"risk": "write", "cost": 9}, "b": "destructive"}, budgets=[{"name": "x", "on": ["a"], "cost": 5}],
        agents={"bot": ["a"]}, approvers=["bot"],
    )
    assert warnings(policy) == [
        "a can never run: a budget leaves no room for one call",
        "b is destructive with no approval and no budget",
        "b can never run: no agent may use it",
        "bot is both an agent and an approver",
    ]
