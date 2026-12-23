# switchyard-guard

A gate for the Python functions you give an agent as tools, and a search that looks for the holes in the policy it enforces. It needs Python 3.11 or newer and nothing outside the standard library.

## Quickstart

```python
# pip install "git+https://github.com/fortunexbt/switchyard#subdirectory=guard"
from pathlib import Path

from switchyard_guard import Guard, JsonlLedger, Policy, Rule, checkpoint, commit

root = Path("workspace").resolve()
inside = Rule("path.inside-workspace", lambda call: (root / call.args["path"]).resolve().is_relative_to(root))
guard = Guard(Policy({"fs.read": "read", "fs.write": "write"}, [inside]), JsonlLedger("ledger.jsonl"))


@guard.gated("fs.read", "read")
def read_file(path: str) -> str:
    return (root / path).read_text()


@guard.gated("fs.write", "write")
def append_lines(path: str, lines: list[str]) -> int:
    with (root / path).open("a") as file:
        for line in lines:
            checkpoint()          # a stop lands here
            with commit():        # runs whole or not at all
                file.write(line + "\n")
    return len(lines)
```

`read_file("../.ssh/id_rsa")` raises `Denied` with the code `denied.rule.path.inside-workspace` and the function never runs. `guard.stop()` from any thread makes a running `append_lines` raise `Stopped` at its next `checkpoint()`, and nothing else starts until `guard.reset()`.

`Denied` is an `Exception` an agent loop can hand back to the model. `Stopped` is a `BaseException`, so a tool's own `except Exception` can't swallow it.

## A policy file

The same policy can live in JSON, where the command line, the MCP proxy and the web page read it too. [`release-day.json`](../policies/release-day.json) is the one the page opens with.

| Field | What it says |
| --- | --- |
| `capabilities` | What may be called, and at most how risky: `read`, `write` or `destructive`. Anything not listed is refused. |
| `args` | What each argument must be: `equals`, `one_of`, `min`, `max`, `max_length`, `under` a folder, on a `host`. An argument that isn't listed is refused. |
| `approvals`, `approvers` | How many named people must agree to this exact call before it runs. |
| `conflicts` | Pairs that may not run at the same time. A pair can name one capability twice. |
| `sequences` | `[first, then]`: an agent that has run the first may not run the second. |
| `budgets` | A limit on calls or cost over a set of capabilities, in total or over a rolling window. |
| `agents` | Which capabilities each agent may use. |
| `claims` | What must never happen. The gate doesn't enforce these. The search tests them. |

## Searching a policy

```
$ switchyard prove policies/release-day.json
BROKEN  customer.credit and customer.refund never pass 500 spent in any 60 s
        in 3 moves:
        1. support calls customer.credit with amount 200
        2. support calls customer.credit with amount 200
        3. support calls customer.refund with amount 101
        closed by adding to budgets: {"name": "claim 4", "on": ["customer.credit", "customer.refund"], "cost": 500, "window_s": 60}
```

It exits with 1 if any claim breaks, so it can stand in CI. There are four kinds of claim:

```json
{"never_together": ["db.migrate", "customer.credit"]}
{"never_more_than": {"cost": 500, "on": ["customer.refund", "customer.credit"], "within_s": 60}}
{"never_after": {"first": "customer.read", "then": "email.send"}}
{"never_without": {"capability": "db.migrate", "people": 2}}
```

The search is breadth-first over the `Interlocking` class that `Guard` runs, so there is no second model of the policy to fall out of step. A move is a call, the end of a call, an approval, a revocation, a stop, a reset or a jump of the clock. If it runs out of new positions the claim holds for any number of moves. If it reaches the bound first (16 moves and 3 calls at once, unless you pass `--moves` and `--calls`), it says so.

What a pass doesn't cover:

- Only the amounts that matter are tried: the most the policy allows, and just enough to break the claim. Other arguments get one accepted value each.
- A claim about calls can't see what is in an argument, how long an approval lasts, or that one agent told another something. `"by": "anyone"` covers the last one.
- A limit of more than 15 calls can't be broken inside 16 moves. Pass a higher `--moves`.

## What the gate promises

1. A call runs only if every rule allows it. Two calls that conflict are never let in together, from any number of threads.
2. A stopped or revoked call commits nothing more and its result is withheld, even if someone resets straight away.
3. A stopped call keeps its route locked until it has really ended. Losing its authority isn't the same as being gone.
4. `stop()` returns only when no commit is in progress.
5. A budget is never overspent, and the time a call takes to finish doesn't matter.
6. An approval counts once per person, for one exact set of arguments, for one call. An agent can't approve its own.
7. If the ledger can't be written, everything stops.

These are tested with random operations on real threads in [`test_properties.py`](tests/test_properties.py) and against deliberately broken gates in [`broken.py`](tests/broken.py).

## The ledger

Every decision is one line of JSON with the hash of the line before. A call's line is on disk before the call starts. Arguments and results are written as SHA-256 fingerprints, never as values.

```
switchyard verify ledger.jsonl --policy policy.json
```

This checks the chain, then replays the entries to check the policy held. A cut-off end can't be seen from the file alone, so keep the last hash somewhere else and pass it as `--head`. Someone who can write the file can also rebuild the whole chain, unless the ledger was given a `key`. A fingerprint of a short value can be guessed by trying candidates; `Guard(..., fingerprint_key=...)` stops that.

0.1 wrote receipts to SQLite with no chain. This version doesn't read them.

## In front of an MCP server

```
switchyard proxy --policy policy.json --box .switchyard -- npx some-mcp-server
switchyard status .switchyard
switchyard stop .switchyard
```

The proxy speaks MCP over stdio. It hides tools the policy doesn't map, checks every call, answers the client at once when you press stop, and keeps the route locked until the server has answered.

## Limits

- The gate sees arguments, not what a function does with them.
- A function with no `checkpoint()` runs to its end. A stop then only withholds the result.
- A gated call cost a median of 62 µs with the ledger in memory and 112 µs with it in a file (20,000 calls each, CPython 3.13 on Apple silicon). The Mac was busy with other work, so treat these as high. `switchyard bench` measures yours.
- State lives in one process. Two processes with one ledger file is refused.
- An agent that can reach a service some other way isn't guarded.

## Tests

```bash
pip install -e "./guard[test]"
pytest -c guard/pyproject.toml guard/tests     # needs node 24 for the TypeScript half
switchyard bench                               # what the gate costs on this machine
```

[`examples/`](examples/) has three scripts to run: a workspace that can't be climbed out of, a long job stopped from another thread, and a guarded HTTP fetch.
