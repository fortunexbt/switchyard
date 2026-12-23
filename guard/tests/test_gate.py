from __future__ import annotations

import inspect
from pathlib import Path

import pytest

from switchyard_guard import (
    Call,
    Denied,
    Entry,
    Guard,
    JsonlLedger,
    MemoryLedger,
    Policy,
    Risk,
    Rule,
    Stopped,
    fingerprint,
)

SECRET = "private-argument-4f1c9e-never-store-me"


def make_guard(**grants: str) -> Guard:
    return Guard(Policy({key.replace("_", "."): risk for key, risk in grants.items()}))


def calls_in(guard: Guard) -> list[Entry]:
    """The ledger without its opening line and without the admission that precedes every end."""
    return [entry for entry in guard.ledger.entries() if entry.event not in ("open", "clear")]


def test_an_allowed_call_runs_once_and_leaves_a_body_free_receipt() -> None:
    guard = make_guard(kv_read="read")
    calls = []

    @guard.gated("kv.read", "read")
    def lookup(key: str, default: str = "none") -> str:
        calls.append(key)
        return f"value for {key}"

    assert lookup(SECRET) == f"value for {SECRET}"
    assert calls == [SECRET]
    [receipt] = calls_in(guard)
    assert (receipt.event, receipt.code, receipt.tool) == ("end", "completed", "lookup")
    assert receipt.result == fingerprint(f"value for {SECRET}")
    [cleared] = [entry for entry in guard.ledger.entries() if entry.event == "clear"]
    assert (cleared.risk, cleared.args) == ("read", fingerprint({"key": SECRET, "default": "none"}))
    assert SECRET not in repr(receipt.data())


def test_ungranted_capability_is_denied_without_running_the_tool() -> None:
    guard = make_guard(kv_read="read")
    ran = []

    @guard.gated("kv.delete", "destructive")
    def drop(key: str) -> None:
        ran.append(key)

    with pytest.raises(Denied) as denied:
        drop("users")
    assert ran == []
    assert denied.value.decision.code == "denied.capability"
    assert (denied.value.receipt.event, denied.value.receipt.result) == ("refuse", None)


def test_declared_risk_above_the_grant_is_denied() -> None:
    guard = make_guard(kv_write="read")

    @guard.gated("kv.write", Risk.WRITE)
    def put(key: str, value: str) -> None:
        raise AssertionError("must not run")

    with pytest.raises(Denied) as denied:
        put("a", "b")
    assert denied.value.decision.code == "denied.risk"
    assert [check.code for check in denied.value.decision.checks if not check.passed] == ["risk.within-grant"]


def test_rules_judge_the_real_arguments(tmp_path: Path) -> None:
    root = tmp_path.resolve()
    (root / "notes.txt").write_text("ok", encoding="utf-8")
    inside = Rule(
        "path.inside-root",
        lambda call: (root / call.args["path"]).resolve().is_relative_to(root),
        frozenset({"fs.read"}),
    )
    guard = Guard(Policy({"fs.read": "read"}, [inside]))

    @guard.gated("fs.read")
    def read(path: str) -> str:
        return (root / path).read_text(encoding="utf-8")

    assert read("notes.txt") == "ok"
    for escape in ("../outside.txt", "/etc/passwd", "sub/../../x"):
        with pytest.raises(Denied) as denied:
            read(escape)
        assert denied.value.decision.code == "denied.rule.path.inside-root"


def test_a_rule_that_raises_fails_closed() -> None:
    guard = Guard(Policy({"kv.read": "read"}, [Rule("needs-tenant", lambda call: call.args["tenant"] == "a")]))

    @guard.gated("kv.read")
    def get(key: str) -> str:
        return key

    with pytest.raises(Denied) as denied:
        get("k")  # no "tenant" argument, so the rule raises KeyError
    assert denied.value.decision.code == "denied.rule.needs-tenant"


def test_rules_scoped_to_other_capabilities_do_not_apply() -> None:
    never = Rule("never", lambda call: False, frozenset({"fs.write"}))
    guard = Guard(Policy({"fs.read": "read"}, [never]))

    @guard.gated("fs.read")
    def read() -> int:
        return 1

    assert read() == 1
    [receipt] = calls_in(guard)
    assert receipt.code == "completed"


def test_tool_errors_propagate_and_the_message_stays_out_of_the_receipt() -> None:
    guard = make_guard(kv_read="read")

    @guard.gated("kv.read")
    def boom() -> None:
        raise RuntimeError(SECRET)

    with pytest.raises(RuntimeError, match=SECRET):
        boom()
    [receipt] = calls_in(guard)
    assert (receipt.event, receipt.code) == ("end", "failed.exception")
    assert SECRET not in repr(receipt.data())


def test_the_wrapper_keeps_the_signature_agent_frameworks_read() -> None:
    guard = make_guard(kv_read="read")

    def search(query: str, limit: int = 10) -> list[str]:
        """Search the index."""
        return []

    wrapped = guard.gated("kv.read")(search)
    assert wrapped.__name__ == "search"
    assert wrapped.__doc__ == "Search the index."
    assert inspect.signature(wrapped) == inspect.signature(search)


def test_methods_can_be_gated_and_self_is_fingerprinted_by_type() -> None:
    guard = make_guard(kv_read="read")

    class Client:
        token = SECRET

        @guard.gated("kv.read")
        def get(self, key: str) -> str:
            return key.upper()

    assert Client().get("a") == "A"
    [receipt] = [entry for entry in guard.ledger.entries() if entry.event == "clear"]
    assert receipt.tool == "Client.get"
    assert receipt.args == fingerprint({"self": {"opaque": f"{__name__}.{Client.__qualname__}"}, "key": "a"})


def test_denied_is_an_exception_but_stopped_is_not() -> None:
    # An agent loop that turns tool exceptions into model feedback must not swallow a stop.
    assert issubclass(Denied, Exception)
    assert not issubclass(Stopped, Exception)
    assert issubclass(Stopped, BaseException)


def test_nothing_an_agent_passed_reaches_the_file(tmp_path: Path) -> None:
    path = tmp_path / "ledger.jsonl"
    ledger = JsonlLedger(path)
    guard = Guard(Policy({"kv.read": "read"}), ledger)

    @guard.gated("kv.read")
    def echo(text: str) -> str:
        return text

    echo(SECRET)
    guard.stop()
    ledger.close()
    assert SECRET.encode() not in path.read_bytes()
    assert len(path.read_bytes().splitlines()) == 4  # open, clear, end, stop


def test_a_failed_receipt_write_latches_the_stop() -> None:
    class BrokenLedger(MemoryLedger):
        def append(self, entry: Entry) -> None:
            if entry.event == "clear":
                raise OSError("disk full")
            super().append(entry)

    guard = Guard(Policy({"kv.read": "read"}), BrokenLedger())

    ran = []

    @guard.gated("kv.read")
    def get() -> None:
        ran.append(1)

    with pytest.raises(OSError):
        get()
    assert ran == [] and guard.state.running == ()  # No record, no call.
    assert guard.state.latched
    assert guard.state.reason == "ledger-write-failed"


def test_keyed_fingerprints_are_hmac_and_differ_from_plain_ones() -> None:
    import hashlib
    import hmac

    from switchyard_guard import canonical_json

    key = b"receipt-key"
    value = {"path": "notes.txt"}
    expected = hmac.new(key, canonical_json(value).encode(), hashlib.sha256).hexdigest()
    assert fingerprint(value, key) == expected
    assert fingerprint(value, key) != fingerprint(value)

    guard = Guard(Policy({"fs.read": "read"}), fingerprint_key=key)

    @guard.gated("fs.read")
    def read(path: str) -> str:
        return path

    read("notes.txt")
    assert guard.ledger.entries()[1].args == expected


def test_call_args_are_read_only_inside_rules() -> None:
    def tamper(call: Call) -> bool:
        call.args["path"] = "elsewhere"  # type: ignore[index]
        return True

    guard = Guard(Policy({"fs.read": "read"}, [Rule("tamper", tamper)]))
    seen = []

    @guard.gated("fs.read")
    def read(path: str) -> None:
        seen.append(path)

    with pytest.raises(Denied):
        read("here")
    assert seen == []
