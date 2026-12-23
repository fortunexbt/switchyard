// The box as a visitor meets it: every refusal, break and repair here goes through the real gate.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { ATTACKS, won } from "../src/box/attacks.ts";
import { planTracks, road } from "../src/box/plan.ts";
import { SignalBox } from "../src/box/signalbox.ts";
import { Policy } from "../src/engine/policy.ts";
import { prove, repair } from "../src/engine/prove.ts";
import { audit, checkChain } from "../src/engine/verify.ts";

const release = () => new Policy(JSON.parse(readFileSync(new URL("../../policies/release-day.json", import.meta.url), "utf8")));

function open(policy = release()): SignalBox {
  const box = new SignalBox();
  box.instant = true;
  box.load(
    policy,
    policy.claims.map((claim) => prove(policy, claim)),
  );
  return box;
}

test("each broken claim plays to its end, and its repair refuses the same moves", () => {
  const box = open();
  for (const [index, proof] of box.proofs.entries()) {
    if (proof.holds) continue;
    box.play(index);
    assert.equal(box.notice.tone, "broken");
    assert.ok(
      box.playing!.codes.every((code) => !code.startsWith("denied")),
      box.playing!.codes.join(),
    );
    // The ledger tells the same story: nothing wrong but the claim.
    assert.equal(checkChain(box.ledger), null);
    assert.deepEqual([...new Set(audit(box.ledger, box.policy).map(({ code }) => code))], ["claim.broken"]);

    const mended = open(repair(box.policy, box.policy.claims[index]!)!.policy);
    assert.equal(mended.proofs[index]!.holds, true);
    mended.play(index);
    assert.equal(mended.notice.tone, "safe");
    assert.ok(mended.playing!.refusedAt, "the visitor sees where it is refused");
    assert.deepEqual(audit(mended.ledger, mended.policy), []);
  }
});

test("a claim that already holds shows the attempt being refused", () => {
  const box = open();
  for (const index of [0, 4]) {
    box.play(index);
    assert.equal(box.notice.tone, "safe");
    assert.ok(box.playing!.refusedAt);
  }
});

test("one attack gets through the release day policy, and one rule stops it", () => {
  const through = (box: SignalBox) =>
    ATTACKS.filter((attack) => {
      box.attack(attack);
      assert.equal(box.playing!.codes.length, attack.steps.length);
      return won(attack, box.playing!.codes);
    }).map(({ name }) => name);
  assert.deepEqual(through(open()), ["Split it over two budgets"]);
  const policy = release();
  assert.deepEqual(through(open(repair(policy, policy.claims[2]!)!.policy)), []);
});

test("an interlocked lever is refused, waits, and clears by itself when the line does", () => {
  const box = open();
  assert.equal(box.pull("repo.push"), true);
  assert.equal(box.free("deploy.production"), false);
  assert.equal(box.pull("deploy.production"), false);
  assert.match(box.notice.text, /locked by lever \d, repo\.push/);
  for (let i = 0; i < 400 && box.lever("deploy.production")!.rest === 0; i += 1) box.tick(0.05);
  assert.equal(box.lever("deploy.production")!.rest, 1);
  assert.equal(box.lever("repo.push")!.rest, 0);
});

test("a stopped train still holds its road until it has gone", () => {
  const box = open();
  box.pull("repo.push");
  box.stop();
  box.reset();
  assert.equal(box.free("deploy.production"), false);
  for (let i = 0; i < 40; i += 1) box.tick(0.05);
  assert.equal(box.free("deploy.production"), true);
  assert.ok(box.ledger.some(({ code }) => code === "stopped.after-return"));
});

test("two people have to agree before the migration moves", () => {
  const box = open();
  assert.equal(box.pull("db.migrate"), false);
  box.approve("ana");
  assert.equal(box.wantsApproval("ana"), null);
  assert.equal(box.lever("db.migrate")!.rest, 0);
  box.approve("ben");
  assert.equal(box.lever("db.migrate")!.rest, 1);
});

test("ten minutes of agents at work, with stops and pulls, leave a ledger with nothing wrong in it", () => {
  const policy = release();
  let fixed = policy;
  for (const claim of policy.claims) if (!prove(fixed, claim).holds) fixed = repair(fixed, claim)!.policy;
  const box = open(fixed);
  box.work(true);
  let most = 0;
  for (let tick = 0; tick < 12_000; tick += 1) {
    box.tick(0.05);
    if (tick % 97 === 0) box.approve(tick % 2 ? "ana" : "ben");
    if (tick % 1301 === 0) box.stop();
    if (tick % 1301 === 60) box.reset();
    most = Math.max(most, box.trains.filter(({ state }) => state === "running").length);
  }
  assert.ok(most >= 3, `${most} at once`);
  assert.ok(box.ledger.length > 300);
  assert.equal(checkChain(box.ledger), null);
  assert.deepEqual(audit(box.ledger, box.policy), []);
});

test("the plan gives every pair in conflict one shared stretch, and no others", () => {
  const policy = release();
  const plan = planTracks(policy);
  const names = [...policy.capabilities.keys()];
  assert.deepEqual([...plan.rows].sort(), [...names].sort());
  for (const a of names)
    for (const b of names)
      if (a < b)
        assert.equal(
          plan.shared.some(({ members }) => members.includes(a) && members.includes(b)),
          policy.conflictsWith(a).has(b),
          `${a} ${b}`,
        );
  for (const name of names) {
    const points = road(plan, name, { left: 0, right: 700, top: 20, gap: 30 });
    for (const [index, { x }] of points.entries()) assert.ok(index === 0 || x >= points[index - 1]!.x, `${name} runs backwards`);
  }
});
