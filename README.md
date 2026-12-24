# Switchyard

Put a signal box between your agents and anything that matters, and prove it holds.

You write down what your agents may do. Switchyard decides every call against that, the way an interlocking decides a train: two routes that conflict can't both be clear, and a stopped call keeps its line until it has really gone. Then you write down what must never happen, and it searches for the shortest way your own rules still allow it.

**The guard has zero dependencies.** `switchyard-guard` is Python's standard library and nothing else. setuptools packages it, and pytest, Hypothesis, Ruff and mypy only check it. The demo page ships no third-party code.

**[Open the signal box](https://switchyard-phi.vercel.app/)**

![A track diagram above a row of levers. Two trains are out together, and a message form lists the five moves that let it happen](docs/box.png)

## The search

The policy the page opens with looks careful. It has a budget for refunds, a budget for credits, two people behind every migration. Three of its five claims are false:

```
$ switchyard prove policies/release-day.json
BROKEN  customer.credit and customer.refund never pass 500 spent in any 60 s
        in 3 moves:
        1. support calls customer.credit with amount 200
        2. support calls customer.credit with amount 200
        3. support calls customer.refund with amount 101
        closed by adding to budgets: {"name": "claim 4", "on": ["customer.credit", "customer.refund"], "cost": 500, "window_s": 60}
```

Give it a policy and what must never happen, and it returns the shortest sequence of overlapping calls, approvals, stops and clock moves that breaks it. It searches the gate that will enforce the policy, not a model of it, and the page plays the answer as trains.

When nothing is found it says how far it looked. If it ran out of new positions, the claim holds for any number of moves. Otherwise it holds up to the bound, and no further. Either way the bound includes how many calls may overlap. It is 16 moves and 3 calls at once unless you change it.

### How far to trust it

I tried to catch the search out in four ways. All of them are in [`test_prove.py`](guard/tests/test_prove.py) or the shared vectors.

- **Against brute force.** A second search takes no shortcuts: it tries every small amount, every second and every operator action, and judges the claims with separate code. On 300 random policies, to a depth of 3 moves, the two gave the same answer every time: 159 held and 141 broke. The depth is small because brute force gets no further in reasonable time.
- **On the real guard.** Every break found on 80 random policies is run again on the threaded `Guard`, and the ledger check finds the same broken claim.
- **On faulty gates.** Three gates with a deliberate bug, such as unlocking a stopped call's route too early, are each caught in 2 or 3 moves.
- **In two languages.** The Python and TypeScript searches return the same steps and count the same positions.

Its limits are real. A policy with many approvals and locks can reach the position limit before it runs out, and then the pass covers fewer moves than you asked for: on some random policies of 5 to 8 capabilities, 20,000 positions covered only 8 moves. A claim about calls can't see what is inside an argument. [`guard/README.md`](guard/README.md#searching-a-policy) lists the rest.

### What is close to it

- [Anchor](https://builder.aws.com/content/3JLEp0h3JNI4Tc2kKGfgjNYkxqT/anchor) translates Dogwood policies to TLA+, finds bounded counterexamples and replays them on the Dogwood engine. You write the property as a TLA+ module. Its write-up doesn't mention calls that overlap, or stopping one that is running.
- [TraceFix](https://arxiv.org/abs/2605.07935) model-checks how agents coordinate, in PlusCal. What it checks is a model that then becomes prompts, not the gate that decides the calls.
- [Dogwood in AgentCore](https://aws.amazon.com/blogs/opensource/introducing-dogwood-runtime-verification-for-ai-agents/) enforces rules about what happened earlier in a session, while the agent runs.

That is what I found on 23 December 2026. If you know of something closer, open an issue.

## Use it

```bash
pip install "git+https://github.com/fortunexbt/switchyard#subdirectory=guard"

switchyard prove policy.json                                                # exits 1 if a claim breaks
switchyard proxy --policy policy.json --box .switchyard -- npx some-mcp-server
switchyard stop .switchyard
switchyard verify .switchyard --policy policy.json
```

Or in front of your own Python functions:

```python
from switchyard_guard import Guard, JsonlLedger, Policy

guard = Guard(Policy.load("policy.json"), JsonlLedger("ledger.jsonl"))


@guard.gated("customer.refund", "write")
def refund(amount: int): ...
```

[`guard/README.md`](guard/README.md) has the policy format, the claims, what the gate promises and its limits. It has no dependencies.

## The page

![The same box on a phone](docs/phone.png)

The track plan is drawn from the policy: one road per capability, one shared length of line for each group that conflicts. Pull a lever that is locked and it gives a little, stops dead and tells you which lever is holding it. Change the policy and the track, the locks and the proofs change with it. Eight attack scripts are included, and one gets through.

The agents and their calls are simulated. The gate, the search, the ledger and its checks are real, and run in your browser as a TypeScript copy of the Python engine. Nothing is sent anywhere.

## Work on it

```bash
python3 -m venv .venv && .venv/bin/pip install -e "guard[test]" ruff mypy
cd frontend && npm ci && npm run dev
scripts/check.sh      # everything CI runs
```

You need Python 3.11 and Node 24. [ARCH.md](ARCH.md) says how the parts fit and [SECURITY.md](SECURITY.md) says what it doesn't defend. The page is deployed from `main` with `vercel deploy --prod`. Merging alone doesn't deploy it.

If Switchyard is useful to you, you can [support this project](https://fortunexbt.com/support).

MIT licensed. The fonts are Hammersmith One, Cabin and Courier Prime, kept in this repo under the [SIL Open Font License](frontend/public/font-licences.txt).
