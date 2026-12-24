# How it fits together

```
policy.json ──> Policy ──> Interlocking ──┬── Guard ─────── your Python tools
                (rules)    (decides)      ├── proxy ─────── any MCP server over stdio
                                          ├── prove ─────── the shortest break of each claim
                                          └── ledger ────── verify
```

**Interlocking** is one class with no clock, threads or files in it. It is given a call and the time, and it answers `clear`, `hold` or `refuse` with a code. It keeps what is running, what has been spent, who has approved what, and whether everything is stopped. A call's route is locked when it clears and unlocked when the call has really ended, which is not the same as when it was stopped.

**Guard** puts that behind one lock, adds commits, checkpoints and cancellation, and writes the ledger line under the same lock, so the ledger's order is the order things were decided in. A call's line is on disk before the call starts.

**Proxy** is a Guard in front of another program. It reads each message, checks it, and sends on its own copy. Operators talk to it through files in its box directory.

**Prove** asks a fork of the interlocking what each possible move would do, breadth-first, and watches the claims from outside. It takes four shortcuts, each explained where it is taken and each compared with a search that takes none:

- agents who may do the same things are interchangeable
- a call that locks nothing in the claim doesn't need to be kept
- positions that can't be told apart from here on are visited once
- budgets too large to matter within the bound are left out

**Verify** checks the chain, then replays the entries against its own reading of the policy. It shares no decision code with the interlocking, so a bug there shows up here.

**The page** runs the same interlocking, search, ledger and checks in TypeScript. `guard/vectors.json` holds inputs and answers written by Python: canonical JSON, constraints, policies, proofs and whole recorded days. Both suites check it, and the Python suite also runs random days through both engines and compares the ledgers hash for hash. `plan.ts` draws the track: one road per capability, and one shared length of line per group of capabilities that all conflict. `room.ts` draws the lever frame with WebGL and nothing else: `shapes.ts` makes the solids, and `light.ts` makes the room they reflect. The build stops if a module from a package would ship.
