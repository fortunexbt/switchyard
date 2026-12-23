from __future__ import annotations

import json
from pathlib import Path

import pytest

from switchyard_guard import Guard, JsonlLedger, LedgerInUse, MemoryLedger, Policy, check_chain
from switchyard_guard.cli import main
from switchyard_guard.guard import LedgerBroken
from switchyard_guard.ledger import read_jsonl

POLICY = {"capabilities": {"pay": {"risk": "write", "cost": {"arg": "amount"}}},
          "budgets": [{"name": "pay", "on": ["pay"], "cost": 500}]}


@pytest.fixture
def written(tmp_path: Path) -> Path:
    path = tmp_path / "ledger.jsonl"
    ledger = JsonlLedger(path)
    guard = Guard(Policy.from_document(POLICY), ledger)
    for amount in (20, 200, 150):
        guard.admit("pay", "pay", "write", {"amount": amount}).finish()
    ledger.close()
    (tmp_path / "policy.json").write_text(json.dumps(POLICY))
    return path


def edit(path: Path, change) -> None:  # type: ignore[no-untyped-def]
    lines = path.read_text().splitlines()
    path.write_text("\n".join(change(lines)) + "\n")


def test_the_file_verifies_and_the_policy_held(written: Path, capsys: pytest.CaptureFixture[str]) -> None:
    assert main(["verify", str(written), "--policy", str(written.parent / "policy.json")]) == 0
    out = capsys.readouterr().out
    assert "Chain holds over 7 entries" in out and "held for all 3 calls" in out


@pytest.mark.parametrize("change, seq, code", [
    (lambda rows: [row.replace('"cost":200', '"cost":2') for row in rows], 3, "chain.hash"),
    (lambda rows: rows[:2] + rows[3:], 3, "chain.sequence"),
    (lambda rows: [rows[0], rows[2], rows[1], *rows[3:]], 2, "chain.sequence"),
    (lambda rows: rows[1:], 1, "chain.sequence"),
])
def test_an_edit_a_removal_and_a_swap_are_all_found(written: Path, change, seq: int, code: str) -> None:  # type: ignore[no-untyped-def]
    edit(written, change)
    broken = check_chain(list(read_jsonl(written)))
    assert broken is not None and (broken.seq, broken.code) == (seq, code)
    assert main(["verify", str(written)]) == 1


def test_cutting_the_end_off_needs_a_remembered_head(written: Path) -> None:
    head = list(read_jsonl(written))[-1].hash
    edit(written, lambda rows: rows[:-2])
    entries = list(read_jsonl(written))
    assert check_chain(entries) is None
    broken = check_chain(entries, head=head)
    assert broken is not None and broken.code == "chain.head"


def test_a_rewritten_chain_needs_the_key(written: Path) -> None:
    """Without a key, someone who can write the file can rebuild every hash. With one they can't."""
    policy = Policy.from_document(POLICY)
    guard = Guard(policy, fingerprint_key=b"held elsewhere")
    guard.admit("pay", "pay", "write", {"amount": 5}).finish()
    entries = guard.ledger.entries()
    assert check_chain(entries, b"held elsewhere") is None
    forged = [entry.sealed() for entry in entries]
    broken = check_chain(forged, b"held elsewhere")
    assert broken is not None and broken.code == "chain.hash"


def test_a_guard_will_not_carry_on_from_a_broken_ledger(written: Path) -> None:
    edit(written, lambda rows: [row.replace('"cost":200', '"cost":2') for row in rows])
    with pytest.raises(LedgerBroken, match="entry 3 was changed"):
        Guard(Policy.from_document(POLICY), JsonlLedger(written))


def test_two_writers_cannot_share_a_file(written: Path) -> None:
    first = JsonlLedger(written)
    with pytest.raises(LedgerInUse):
        JsonlLedger(written)
    first.close()
    JsonlLedger(written).close()


@pytest.mark.parametrize("line, why", [
    ("nonsense", "is not JSON"), ("[]", "is not a ledger entry"), ('{"seq":0}', "is not a ledger entry"),
])
def test_a_line_that_is_not_an_entry_is_named(written: Path, line: str, why: str, capsys: pytest.CaptureFixture[str]) -> None:
    edit(written, lambda rows: [*rows, line])
    assert main(["verify", str(written)]) == 2
    assert f"line 8 {why}" in capsys.readouterr().err


def test_memory_ledger_hands_out_copies() -> None:
    ledger = MemoryLedger()
    Guard(Policy({"a": "read"}), ledger)
    ledger.entries().clear()
    assert len(ledger.entries()) == 1
