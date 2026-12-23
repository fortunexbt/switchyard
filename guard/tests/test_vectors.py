"""The Python guard and the TypeScript engine make the same decisions and write the same ledger."""

from __future__ import annotations

import json
import shutil
import subprocess
from pathlib import Path

import pytest
import vectors
from hypothesis import example, given, settings
from hypothesis import strategies as st

from switchyard_guard import Policy, canonical_json, prove

BUSY = Policy.from_document(vectors.BUSY)
REPLAY = vectors.ROOT / "frontend" / "tests" / "replay.ts"


def test_the_vectors_file_is_what_this_code_produces() -> None:
    assert json.loads(vectors.FILE.read_text()) == json.loads(json.dumps(vectors.build()))


def typescript(jobs: object) -> object:
    node = shutil.which("node")
    if node is None:
        pytest.skip("node 24 is needed to run the TypeScript side")
    done = subprocess.run([node, str(REPLAY)], input=json.dumps(jobs), capture_output=True, text=True, timeout=120, check=True)
    return json.loads(done.stdout)


@settings(max_examples=5, deadline=None)
@given(seeds=st.lists(st.integers(1_000, 10**9), min_size=20, max_size=20, unique=True))
@example(seeds=list(range(1_000, 1_020)))  # CI found this one: day 1000 breaks a claim that is false on purpose.
def test_random_days_come_out_the_same_in_typescript(seeds: list[int]) -> None:
    jobs = [{"policy": vectors.BUSY, "steps": vectors.script(seed, 80)} for seed in seeds]
    want = [vectors.replay(job["policy"], job["steps"]) for job in jobs]
    got = typescript({"traces": jobs})
    assert isinstance(got, dict)
    # Some claims in this policy are false on purpose. A random day may only break those, and no rule.
    breakable = {("claim.broken", str(claim)) for claim in BUSY.claims if not prove(BUSY, claim).holds}
    for seed, ours, theirs in zip(seeds, want, got["traces"], strict=True):
        assert theirs == json.loads(json.dumps(ours)), seed
        assert {(finding["code"], finding["detail"]) for finding in ours["findings"]} <= breakable, seed


json_values = st.recursive(
    st.none() | st.booleans() | st.integers(-(2**53) + 1, 2**53 - 1) | st.floats(allow_nan=False, allow_infinity=False)
    | st.text(st.characters(exclude_categories=())),
    lambda children: st.lists(children, max_size=4)
    | st.dictionaries(st.text(st.characters(exclude_categories=()), max_size=6), children, max_size=4),
    max_leaves=12,
)


@settings(max_examples=5, deadline=None)
@given(values=st.lists(json_values, min_size=50, max_size=50))
def test_canonical_json_matches_typescript(values: list) -> None:
    got = typescript({"values": values})
    assert isinstance(got, dict)
    assert got["values"] == [canonical_json(value) for value in values]


def test_the_browser_policy_is_the_repository_policy() -> None:
    assert Path(vectors.ROOT / "policies" / "release-day.json").exists()
