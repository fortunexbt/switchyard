// How many mistakes in a policy does the search find? Run: node frontend/tests/evaluate.ts [policies]
//
// Each trial takes a policy that keeps every claim, makes one mistake in it, and searches it
// again with the claims unchanged. Random testing gets the same mistakes: 200 runs of 16 moves,
// picked from the moves the search itself would consider. Misses are printed, not tuned away.

import { type Claim, claimText, parseClaim, Watch } from "../src/engine/claims.ts";
import { Interlocking } from "../src/engine/interlocking.ts";
import { Policy } from "../src/engine/policy.ts";
import { impliedClaims, type Node, type Proof, prove, Search } from "../src/engine/prove.ts";

const MOVES = 16;
const RUNS = 200;
const BOUND = { moves: MOVES, maxStates: 20_000 };

type Budget = { name: string; on: string[]; calls?: number; cost?: number; window_s: number };
type Spec = { risk: string; cost?: object; args?: { amount: { min: number; max?: number } }; approvals?: number };
type Draft = {
  capabilities: Record<string, Spec>;
  conflicts: string[][];
  sequences: string[][];
  budgets: Budget[];
  approvers: string[];
  approval_ttl_s: number;
};

class Pick {
  private state: number;
  constructor(seed: number) {
    this.state = seed + 1;
  }
  next(): number {
    this.state = (this.state + 0x6d2b79f5) | 0;
    let t = Math.imul(this.state ^ (this.state >>> 15), 1 | this.state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  }
  one<T>(from: readonly T[]): T {
    return from[Math.floor(this.next() * from.length)]!;
  }
  some<T>(from: readonly T[], most: number): T[] {
    const pool = [...from];
    const size = 1 + Math.floor(this.next() * Math.min(most, pool.length));
    return Array.from({ length: size }, () => pool.splice(Math.floor(this.next() * pool.length), 1)[0]!);
  }
}

/** The size and shape of a policy someone would write. */
function policyLike(pick: Pick): Draft {
  const names = Array.from({ length: 5 + Math.floor(pick.next() * 4) }, (_, n) => `cap${n}`);
  const draft: Draft = {
    capabilities: {},
    conflicts: [],
    sequences: [],
    budgets: [],
    approvers: ["ana", "ben", "cy"],
    approval_ttl_s: 900,
  };
  for (const name of names) {
    const risk = pick.one(["read", "write", "destructive"]);
    draft.capabilities[name] = {
      risk,
      ...(pick.next() < 0.5
        ? { cost: { arg: "amount" }, args: { amount: { min: 1, max: pick.one([50, 100, 200, 1000]) } } }
        : {}),
      ...(risk === "destructive" ? { approvals: pick.one([1, 2, 3]) } : {}),
    };
  }
  for (const a of names)
    for (const b of names) {
      if (a <= b && pick.next() < 0.2) draft.conflicts.push([a, b]);
      if (a !== b && pick.next() < 0.04) draft.sequences.push([a, b]);
    }
  const paid = names.filter((name) => draft.capabilities[name]!.cost);
  for (let index = 0; index < pick.one([1, 2, 3]); index += 1) {
    const spend = paid.length > 0 && pick.next() < 0.5;
    draft.budgets.push({
      name: `b${index}`,
      on: pick.some(spend ? paid : names, 3).sort(),
      ...(spend ? { cost: pick.one([200, 500, 2000]) } : { calls: pick.one([1, 3, 5, 10, 20]) }),
      window_s: pick.one([10, 60, 3600]),
    });
  }
  return draft;
}

const known = (name: unknown) => String(name);
type Mistake = [what: string, draft: Draft, noticedBy: Claim | null];

function* mistakes(draft: Draft): Generator<Mistake> {
  const edit = (change: (copy: Draft) => void): Draft => {
    const copy = structuredClone(draft);
    change(copy);
    return copy;
  };
  for (const [index, pair] of draft.conflicts.entries())
    yield ["conflict left out", edit((d) => d.conflicts.splice(index, 1)), parseClaim({ never_together: pair }, known)];
  for (const [index, [first, then]] of draft.sequences.entries())
    yield ["sequence left out", edit((d) => d.sequences.splice(index, 1)), parseClaim({ never_after: { first, then } }, known)];
  for (const [index, { on, calls, cost, window_s }] of draft.budgets.entries()) {
    const claim = parseClaim(
      { never_more_than: { ...(cost === undefined ? { calls } : { cost }), on, within_s: window_s } },
      known,
    );
    const at = (d: Draft) => d.budgets[index]!;
    yield ["budget one too high", edit((d) => (cost === undefined ? (at(d).calls! += 1) : (at(d).cost! += 1))), claim];
    yield ["budget window one second short", edit((d) => (at(d).window_s -= 1)), claim];
    if (on.length > 1) yield ["capability left off a budget", edit((d) => at(d).on.pop()), claim];
  }
  for (const [name, { approvals, args }] of Object.entries(draft.capabilities)) {
    if (approvals) {
      const claim = parseClaim({ never_without: { capability: name, people: approvals } }, known);
      yield ["one approval too few", edit((d) => (d.capabilities[name]!.approvals = approvals - 1)), claim];
    }
    if (args) yield ["argument limit left out", edit((d) => delete d.capabilities[name]!.args!.amount.max), null];
  }
  yield ["approvals that last a day", edit((d) => (d.approval_ttl_s = 86_400)), null];
}

function randomRun(policy: Policy, claim: Claim, pick: Pick): boolean {
  const search = new Search(policy, claim, 3);
  let node: Node = { core: new Interlocking(policy), watch: new Watch(claim), parent: null, step: null, depth: 0 };
  for (let move = 0; move < MOVES; move += 1) {
    const [next, broken] = pick.one([...search.after(node)]);
    if (broken) return true;
    node = next;
  }
  return false;
}

const policies = Number(process.argv[2] ?? 15);
const tally = new Map<string, { made: number; found: number; random: number }>();
const missed: string[] = [];
const lengths: number[] = [];
let slowest = 0;
let searches = 0;
let kept = 0;
let exhausted = 0;
for (let seed = 0; seed < policies; seed += 1) {
  const pick = new Pick(seed);
  const draft = policyLike(pick);
  const whole = new Policy(draft);
  const claims = impliedClaims(whole);
  for (const claim of claims) {
    const proof = prove(whole, claim, BOUND);
    if (!proof.holds) throw new Error(`seed ${seed}: ${claimText(claim)} breaks before any mistake was made`);
    kept += 1;
    exhausted += Number(proof.exhausted);
  }
  for (const [what, changed, target] of mistakes(draft)) {
    const policy = new Policy(changed);
    const proofs: Proof[] = [];
    for (const claim of target ? [target] : claims) {
      const began = performance.now();
      proofs.push(prove(policy, claim, BOUND));
      slowest = Math.max(slowest, performance.now() - began);
      searches += 1;
    }
    const broken = proofs.find((proof) => !proof.holds);
    if (broken) lengths.push(broken.moves);
    const row = tally.get(what) ?? tally.set(what, { made: 0, found: 0, random: 0 }).get(what)!;
    row.made += 1;
    row.found += Number(broken !== undefined);
    if (target) {
      row.random += Number(Array.from({ length: RUNS }).some(() => randomRun(policy, target, pick)));
      if (!broken)
        missed.push(`${what}: ${claimText(target)} (stopped at ${proofs[0]!.moves} moves, ${proofs[0]!.states} positions)`);
    }
  }
}

const pad = (value: unknown, width: number) => String(value).padStart(width);
console.log(`${policies} policies kept all ${kept} of their claims before any mistake, ${exhausted} for any number of moves.\n`);
console.log(`${"mistake".padEnd(32)}${pad("made", 6)}${pad("found", 7)}${pad("random", 8)}`);
for (const [what, { made, found, random }] of tally)
  console.log(`${what.padEnd(32)}${pad(made, 6)}${pad(found, 7)}${pad(random, 8)}`);
console.log(`\nLongest break ${Math.max(...lengths)} moves. Slowest of ${searches} searches ${(slowest / 1000).toFixed(1)} s.`);
console.log(`\nMissed although a claim covers it: ${missed.length}`);
for (const line of missed) console.log(`  ${line}`);
