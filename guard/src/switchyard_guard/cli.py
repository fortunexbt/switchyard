"""The `switchyard` command."""

from __future__ import annotations

import argparse
import json
import os
import sys
from collections.abc import Callable
from pathlib import Path

from .bench import report
from .errors import PolicyError
from .ledger import BadEntry, Entry, read_jsonl
from .policy import Policy
from .prove import implied_claims, prove, repair, step_text
from .proxy import Box, run
from .verify import audit, check_chain


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="switchyard", description="A signal box for the tools an agent calls.")
    commands = parser.add_subparsers(dest="command", required=True, metavar="command")

    def command(name: str, help: str, run: Callable[[argparse.Namespace], int]) -> argparse.ArgumentParser:
        sub = commands.add_parser(name, help=help, description=help)
        sub.set_defaults(run=run)
        return sub

    sub = command("check", "Read a policy, print its locking table and point out mistakes.", _check)
    sub.add_argument("policy")
    sub = command("prove", "Search for the shortest way each of a policy's claims could be broken.", _prove)
    sub.add_argument("policy")
    sub.add_argument("--moves", type=int, default=12, help="how many moves deep to look (default 12)")
    sub.add_argument("--calls", type=int, default=3, help="how many calls may run at once (default 3)")
    sub = command("verify", "Check a ledger's hash chain and, given a policy, that the policy held.", _verify)
    sub.add_argument("ledger", help="a ledger file, or a box directory")
    sub.add_argument("--policy")
    sub.add_argument("--head", help="the last hash you saw, to catch entries cut off the end")
    sub.add_argument("--key-env", metavar="NAME", help="environment variable holding the ledger's HMAC key")
    sub = command("proxy", "Gate an MCP server: switchyard proxy --policy p.json --box DIR -- server args", _proxy)
    sub.add_argument("--policy", required=True)
    sub.add_argument("--box", required=True, help="directory for the ledger and operator commands")
    sub.add_argument("--agent", default="main", help="the name this client's calls are made under")
    sub.add_argument("--wait", type=float, default=30.0, help="seconds a held call waits before it is sent back (default 30)")
    sub.add_argument("server", nargs=argparse.REMAINDER)
    command("status", "Show what is running, stopped or waiting in a box.", _status).add_argument("box")
    for name, help in (("stop", "Stop everything in a box."), ("reset", "Open a stopped box to new calls.")):
        command(name, help, _order).add_argument("box")
    for name, help in (("revoke", "Close one capability and stop its running calls."), ("restore", "Open a revoked capability.")):
        sub = command(name, help, _order)
        sub.add_argument("box")
        sub.add_argument("capability")
    sub = command("approve", "Approve one waiting call.", _order)
    sub.add_argument("box")
    sub.add_argument("ticket")
    sub.add_argument("--as", dest="person", required=True, help="an approver named in the policy")
    sub = command("release", "Unlock the route of a stopped call you know has ended.", _order)
    sub.add_argument("box")
    sub.add_argument("call", type=int)
    sub = command("bench", "Measure what the gate adds to a call on this machine.", _bench)
    sub.add_argument("--calls", type=int, default=20_000)

    args = parser.parse_args(argv)
    try:
        return int(args.run(args))
    except (PolicyError, BadEntry, OSError) as error:
        print(f"switchyard: {error}", file=sys.stderr)
        return 2


def warnings(policy: Policy) -> list[str]:
    """Things that are legal but probably not meant."""
    out = []
    for cap in policy.capabilities.values():
        budgets = policy.budgets_on(cap.name)
        if any(b.calls == 0 or (b.cost is not None and isinstance(cap.cost, int) and cap.cost > b.cost) for b in budgets):
            out.append(f"{cap.name} can never run: a budget leaves no room for one call")
        if cap.risk.label == "destructive" and not cap.approvals and not budgets:
            out.append(f"{cap.name} is destructive with no approval and no budget")
        if policy.agents is not None and not any(cap.name in caps for caps in policy.agents.values()):
            out.append(f"{cap.name} can never run: no agent may use it")
        if policy.tools and cap.name not in policy.tools.values():
            out.append(f"{cap.name} is not reached by any tool")
    for person in policy.approvers:
        if policy.agents and person in policy.agents:
            out.append(f"{person} is both an agent and an approver")
    return out


def _check(args: argparse.Namespace) -> int:
    policy = Policy.load(args.policy)
    names = list(policy.capabilities)
    width = max(map(len, names), default=0)
    print(f"{policy.name or args.policy}, fingerprint {policy.fingerprint[:16]}\n")
    print(f"{'lever':>5}  {'capability':<{width}}  {'risk':<11}  approvals  locks")
    for number, name in enumerate(names, 1):
        cap = policy.capabilities[name]
        locks = ", ".join(str(names.index(other) + 1) for other in sorted(policy.conflicts_with(name), key=names.index))
        print(f"{number:>5}  {name:<{width}}  {cap.risk.label:<11}  {cap.approvals or '':<9}  {locks}")
    found = warnings(policy)
    for warning in found:
        print(f"\nwarning: {warning}", end="")
    print("\n" if found else "")
    return 0


def _prove(args: argparse.Namespace) -> int:
    policy = Policy.load(args.policy)
    broken = 0
    for claim in [*policy.claims, *(c for c in implied_claims(policy) if c not in policy.claims)]:
        proof = prove(policy, claim, moves=args.moves, trains=args.calls)
        reach = "any number of moves" if proof.exhausted else f"up to {proof.moves} moves"
        if proof.holds:
            print(f"holds   {claim}\n        {reach}, {args.calls} calls at once, {proof.states:,} positions")
        else:
            broken += 1
            print(f"BROKEN  {claim}\n        in {proof.moves} moves:")
            for number, step in enumerate(proof.steps, 1):
                print(f"        {number}. {step_text(step)}")
            fixed = repair(policy, claim)
            if fixed is None:
                print("        no single rule closes this")
            else:
                before, after = policy.document(), fixed.document()
                changed = {key: after[key] for key in after if after[key] != before.get(key)}
                rule = [item for value in changed.values() if isinstance(value, list) for item in value
                        if item not in before.get(next(iter(changed)), [])] or f"approvals: {claim.limit}"
                print(f"        closed by adding to {next(iter(changed))}: {json.dumps(rule[0] if isinstance(rule, list) else rule)}")
        for name in proof.untried:
            print(f"        not tried: found no arguments the policy accepts for {name}")
    return 1 if broken else 0


def _ledger_path(given: str) -> Path:
    return Box(given).ledger if Path(given).is_dir() else Path(given)


def _verify(args: argparse.Namespace) -> int:
    key = os.environ[args.key_env].encode() if args.key_env else None
    entries = list(read_jsonl(_ledger_path(args.ledger)))
    if broken := check_chain(entries, key, args.head):
        print(f"FAILED {broken.code} at entry {broken.seq}: {broken.detail}")
        return 1
    print(f"Chain holds over {len(entries):,} entries. Head {entries[-1].hash if entries else 'none'}")
    if not args.policy:
        print("Pass --policy to check that the policy held too.")
        return 0
    findings = audit(entries, Policy.load(args.policy))
    for finding in findings:
        print(f"FAILED {finding.code} at entry {finding.seq}: {finding.detail}")
    calls = sum(entry.event == "clear" for entry in entries)
    if not findings:
        print(f"The policy held for all {calls:,} calls: conflicts, budgets, approvals, stops and revocations.")
    return 1 if findings else 0


def _proxy(args: argparse.Namespace) -> int:
    server = args.server[1:] if args.server[:1] == ["--"] else args.server
    if not server:
        print("switchyard: name the server to run after --", file=sys.stderr)
        return 2
    policy = Policy.load(args.policy)
    if not policy.tools:
        raise PolicyError("a proxy policy needs a tools map from MCP tool names to capabilities")
    return run(policy, Box(args.box), server, args.agent, args.wait)


def _status(args: argparse.Namespace) -> int:
    entries = list(read_jsonl(Box(args.box).ledger))
    running: dict[int, Entry] = {}
    waiting: dict[str, Entry] = {}
    approved: dict[str, list[str]] = {}
    stopped = False
    for entry in entries:
        if entry.event == "clear":
            running[entry.call or 0] = entry
            waiting.pop(entry.ticket or "", None)
        elif entry.event == "end":
            running.pop(entry.call or 0, None)
        elif entry.event == "hold" and entry.ticket:
            waiting[entry.ticket] = entry
        elif entry.event == "approve" and entry.code == "approved":
            approved.setdefault(entry.ticket or "", []).append(entry.agent or "")
        elif entry.event in ("stop", "reset"):
            stopped = entry.event == "stop"
            waiting.clear()
        elif entry.event == "open":
            waiting.clear()
    print("Stopped. Nothing new can start." if stopped else "Open.")
    for call, entry in running.items():
        print(f"running  call {call}  {entry.agent}  {entry.tool}  {entry.capability}")
    for ticket, entry in waiting.items():
        people = ", ".join(approved.get(ticket, [])) or "nobody"
        print(f"waiting  {ticket}  {entry.agent}  {entry.tool}  {entry.capability}  approved by {people}")
    return 0


def _order(args: argparse.Namespace) -> int:
    order = {"do": args.command} | {
        key: getattr(args, key) for key in ("capability", "ticket", "person", "call") if hasattr(args, key)
    }
    answer = Box(args.box).ask(order)
    if answer is None:
        print(f"No proxy is running on {args.box}. This will apply before the next one lets anything in.")
        return 3
    print(answer)
    return 1 if answer.startswith("refused") or "denied." in answer else 0


def _bench(args: argparse.Namespace) -> int:
    print(report(args.calls))
    return 0
