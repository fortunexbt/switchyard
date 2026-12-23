"""Attempts to embarrass the search.

Every shortcut prove.py takes is compared with an oracle that takes none: it tries every
capability, every amount, every second and every operator action, keeps no list of positions it
has seen beyond exact equality, and judges claims from its own list of events. Then every break
the search reports is replayed on a real Guard and found again in the ledger by the audit.
"""

from __future__ import annotations

import random
from dataclasses import replace
from typing import Any

import broken
import pytest
import vectors

from switchyard_guard import Call, Claim, Interlocking, Policy, implied_claims, prove, repair
from switchyard_guard.prove import Step


def small_policy(pick: random.Random) -> tuple[Policy, Claim]:
    """A policy small enough for the oracle: windows of a few seconds, single-figure amounts."""
    caps = ["a", "b", "c"][: pick.randint(2, 3)]
    document: dict[str, Any] = {"capabilities": {}, "approvers": ["ana", "ben"], "approval_ttl_s": 2, "budgets": []}
    for cap in caps:
        document["capabilities"][cap] = {
            "risk": "write",
            **({"cost": {"arg": "n"}, "args": {"n": {"min": pick.randint(0, 1), "max": pick.randint(1, 3)}}} if pick.random() < 0.6 else {}),
            **({"approvals": pick.randint(1, 2)} if pick.random() < 0.2 else {}),
        }
    pairs = [[x, y] for x in caps for y in caps if x <= y]
    document["conflicts"] = [pair for pair in pairs if pick.random() < 0.35]
    document["sequences"] = [[x, y] for x in caps for y in caps if pick.random() < 0.15]
    for index in range(pick.randint(0, 2)):
        document["budgets"].append({
            "name": f"b{index}", "on": pick.sample(caps, pick.randint(1, len(caps))),
            **pick.choice([{"calls": pick.randint(1, 3)}, {"cost": pick.randint(1, 4)}]),
            **({"window_s": pick.randint(1, 3)} if pick.random() < 0.7 else {}),
        })
    if pick.random() < 0.3:
        document["agents"] = {"x": pick.sample(caps, pick.randint(1, len(caps))), "ana": pick.sample(caps, 1)}
    x, y = pick.choice(caps), pick.choice(caps)
    claim: dict[str, Any] = pick.choice([
        {"never_together": [x, y]},
        {"never_after": {"first": x, "then": y}},
        {"never_after": {"first": x, "then": y, "by": "anyone"}},
        {"never_without": {"capability": x, "people": pick.randint(1, 2)}},
        {"never_more_than": {"cost": pick.randint(1, 5), "on": pick.sample(caps, pick.randint(1, len(caps))), "within_s": pick.randint(1, 4)}},
        {"never_more_than": {"calls": pick.randint(1, 3), "on": pick.sample(caps, pick.randint(1, len(caps))), "within_s": pick.randint(1, 4)}},
        {"never_more_than": {"cost": pick.randint(1, 4), "on": [x]}},
    ])
    policy = Policy.from_document(document | {"claims": [claim]})
    return policy, policy.claims[0]


Event = tuple[str, int, tuple[Any, ...]]


def breaks(claim: Claim, events: tuple[Event, ...]) -> bool:
    """Does the last event break the claim? Worked out afresh from the whole list each time."""
    kind, at, (call, agent, cap, cost, ticket) = events[-1] if events[-1][0] == "clear" else ("", 0, (None,) * 5)
    if kind != "clear" or cap not in claim.on:
        return False
    before = events[:-1]
    ended = {detail[0] for what, _, detail in before if what == "end"}
    clears = [(when, detail) for what, when, detail in before if what == "clear"]
    if claim.kind == "never_together":
        partner = claim.on[1] if cap == claim.on[0] else claim.on[0]
        return any(d[2] == partner and d[0] not in ended for _, d in clears)
    if claim.kind == "never_after":
        return cap == claim.on[1] and any(d[2] == claim.on[0] and (claim.anyone or d[1] == agent) for _, d in clears)
    if claim.kind == "never_without":
        people = {d[1] for what, _, d in before if what == "approve" and d[0] == ticket} - {agent}
        return len(people) < claim.limit
    span = None if claim.within_s is None else claim.within_s * 1000
    spent = [d[3] if claim.unit == "cost" else 1 for when, d in [*clears, (at, (call, agent, cap, cost, ticket))]
             if d[2] in claim.on and (span is None or at - when < span)]
    return sum(spent) > claim.limit


def oracle(policy: Policy, claim: Claim, moves: int) -> int | None:
    """The fewest moves that break the claim, or None. A clock move of any length is one move."""
    agents = policy.agents or {name: tuple(policy.capabilities) for name in ("agent-1", "agent-2")}
    start: tuple[Interlocking, tuple[Event, ...]] = (Interlocking(policy), ())
    level, seen = [start], set()
    for depth in range(1, moves + 1):
        following: list[tuple[Interlocking, tuple[Event, ...]]] = []
        for core, events in level:
            now = core.now
            for cap in policy.capabilities.values():
                for agent in agents:
                    for amount in range(4) if isinstance(cap.cost, str) else [None]:
                        copy = core.fork()
                        args = {} if amount is None else {"n": amount}
                        got = copy.request(Call(cap.name, cap.name, cap.risk, args, agent), now)
                        if got.call is not None:
                            after = (*events, ("clear", now, (got.call, agent, cap.name, got.cost, got.ticket)))
                            if breaks(claim, after):
                                return depth
                            if depth < moves:
                                following.append((copy, after))
                        elif len(copy.tickets) > len(core.tickets):
                            following.append((copy, events))
            if depth == moves:
                continue  # Only a call can break a claim, so nothing else matters on the last move.
            for ticket in core.tickets:
                for person in policy.approvers:
                    copy = core.fork()
                    if copy.approve(ticket, person, now) == "approved":
                        following.append((copy, (*events, ("approve", now, (ticket, person)))))
            for call in core.running:
                copy = core.fork()
                copy.release(call)
                following.append((copy, (*events, ("end", now, (call,)))))
            copy = core.fork()
            copy.reset() if core.latched else copy.stop()
            following.append((copy, events))
            for seconds in (1, 2, 3, 4):
                copy = core.fork()
                copy.tick(now + seconds * 1000)
                following.append((copy, events))
        level = []
        for core, events in following:
            position = (core.now, core.latched, events, repr(core.tickets), repr(core._spent))
            if position not in seen:
                seen.add(position)
                level.append((core, events))
    return None


def compare(seeds: range, depth: int) -> dict[str, int]:
    """How often the search and the oracle gave each answer. Raises on the first disagreement."""
    tally = {"holds": 0, "breaks": 0}
    for seed in seeds:
        policy, claim = small_policy(random.Random(seed))
        want = oracle(policy, claim, depth)
        # The oracle has no limit on calls at once, so the search gets one it can't reach.
        got = prove(policy, claim, moves=depth, trains=depth)
        assert (None if got.holds else got.moves) == want, (seed, str(claim), policy.document(), got.steps)
        tally["holds" if got.holds else "breaks"] += 1
    return tally


def test_the_search_agrees_with_trying_everything() -> None:
    tally = compare(range(60), depth=3)
    assert min(tally.values()) > 15  # Both answers came up, so neither is being given by default.



def broken_claims(policy: Policy, steps: list[Step]) -> set[str]:
    """Replay a break on a real Guard and return what the audit of its ledger says broke."""
    replayed = vectors.replay(policy.document(), [step for step in steps if step[0] != "wait"])
    assert replayed["answers"][-1] == {"code": "allowed", "call": len({e["call"] for e in replayed["ledger"] if e["event"] == "clear"})}
    findings = replayed["findings"]
    assert {finding["code"] for finding in findings} == {"claim.broken"}
    assert all(finding["seq"] == len(replayed["ledger"]) - 1 for finding in findings)  # Not before the last move.
    return {finding["detail"] for finding in findings}


def test_every_break_found_happens_again_on_the_real_guard() -> None:
    found = 0
    for seed in range(1_000, 1_080):
        policy, claim = small_policy(random.Random(seed))
        proof = prove(policy, claim, moves=8, max_states=20_000)
        if not proof.holds:
            assert broken_claims(policy, proof.steps) == {str(claim)}
            found += 1
    assert found > 20


def test_the_rule_it_suggests_closes_the_break() -> None:
    closed = 0
    for seed in range(3_000, 3_080):
        policy, claim = small_policy(random.Random(seed))
        if prove(policy, claim, moves=5, max_states=20_000).holds:
            continue
        fixed = repair(policy, claim)
        if fixed is None:
            assert claim.anyone or claim.kind == "never_without"
        else:
            assert prove(fixed.policy, claim, moves=6, max_states=20_000).holds, (seed, str(claim), fixed.rule)
            closed += 1
    assert closed > 15


def test_what_the_rules_promise_holds_on_random_policies() -> None:
    for seed in range(2_000, 2_015):
        policy, _ = small_policy(random.Random(seed))
        for claim in implied_claims(policy):
            assert prove(policy, claim, moves=7, max_states=20_000).holds, (seed, str(claim))


RULES = Policy.from_document({
    "capabilities": {"a": "write", "b": "write", "c": "write", "drop": {"risk": "destructive", "approvals": 1}, "pay": "write"},
    "conflicts": [["a", "b"], ["c", "c"]], "approvers": ["ana"],
    "budgets": [{"name": "pay", "on": ["pay"], "calls": 2, "window_s": 10}],
})


@pytest.mark.parametrize("machine, claim, moves", [
    (broken.OneWayConflicts, Claim("never_together", ("a", "b")), 2),
    (broken.ReleasesOnStop, Claim("never_together", ("a", "b")), 3),
    (broken.ForgetsItself, Claim("never_together", ("c", "c")), 2),
])
def test_a_faulty_gate_is_found_because_the_gate_itself_is_searched(machine: type[Interlocking], claim: Claim, moves: int) -> None:
    assert prove(RULES, claim).holds
    proof = prove(RULES, claim, machine=machine)
    assert not proof.holds and proof.moves == moves


def test_the_release_day_policy_breaks_three_of_its_claims() -> None:
    policy = Policy.load(vectors.ROOT / "policies" / "release-day.json")
    proofs = [prove(policy, claim) for claim in policy.claims]
    assert [proof.moves if not proof.holds else None for proof in proofs] == [None, 5, 3, 2, None]
    assert proofs[0].exhausted and proofs[4].exhausted
    for proof in proofs:
        if not proof.holds:
            assert str(proof.claim) in broken_claims(policy, proof.steps)


def test_the_repaired_release_day_policy_holds() -> None:
    policy = Policy.load(vectors.ROOT / "policies" / "release-day.json")
    for claim in policy.claims:
        if not prove(policy, claim).holds:
            fixed = repair(policy, claim)
            assert fixed
            policy = fixed.policy
    proofs = [prove(policy, claim) for claim in policy.claims]
    assert all(proof.holds and proof.exhausted for proof in proofs), [(str(p.claim), p.moves, p.states) for p in proofs]


def test_a_capability_no_arguments_were_found_for_is_reported_not_passed_over() -> None:
    policy = Policy.from_document({"capabilities": {"a": {"risk": "read", "args": {"x": {"min": 3, "under": "ws"}}}, "b": "read"}})
    assert prove(policy, Claim("never_together", ("a", "b"))).untried == ["a"]


def test_an_approver_who_is_the_agent_does_not_count() -> None:
    policy = Policy.from_document({
        "capabilities": {"drop": {"risk": "destructive", "approvals": 1}}, "approvers": ["ana", "ben"],
        "agents": {"ana": ["drop"]}, "claims": [{"never_without": {"capability": "drop", "people": 1}}],
    })
    assert prove(policy, policy.claims[0]).exhausted
    assert not prove(policy, replace(policy.claims[0], limit=2)).holds


if __name__ == "__main__":  # A longer run: python guard/tests/test_prove.py 1000 4
    import sys

    count, depth = int(sys.argv[1]), int(sys.argv[2])
    print(f"{count} random policies to {depth} moves, no disagreement: {compare(range(count), depth)}")
