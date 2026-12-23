import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { canonicalJson, fingerprint, sha256 } from "../src/engine/canonical.ts";
import { Interlocking } from "../src/engine/interlocking.ts";
import { lockingTest } from "../src/engine/locking.ts";
import { constraintHolds, Policy } from "../src/engine/policy.ts";
import { checkChain, parseLedger } from "../src/engine/verify.ts";
import { replay } from "./replay.ts";

const vectors = JSON.parse(readFileSync(new URL("../../guard/vectors.json", import.meta.url), "utf8"));
const plain = (value: unknown) => JSON.parse(JSON.stringify(value));

test("sha256 agrees with node at every length around a block", () => {
  for (let length = 0; length < 200; length += 1) {
    const text = "switchyard ".repeat(20).slice(0, length);
    assert.equal(sha256(text), createHash("sha256").update(text).digest("hex"));
  }
});

test("canonical JSON and fingerprints match Python", () => {
  for (const { value, canonical, sha256 } of vectors.values) {
    assert.equal(canonicalJson(value), canonical);
    assert.equal(fingerprint(value), sha256);
  }
});

test("argument constraints match Python", () => {
  for (const { spec, value, holds } of vectors.constraints)
    assert.equal(constraintHolds(spec, { x: value }, "x"), holds, JSON.stringify([spec, value]));
});

test("policies normalise, fingerprint and lock the same as in Python", () => {
  for (const { document, fingerprint, normal, locking } of vectors.policies) {
    const policy = new Policy(document);
    assert.deepEqual(plain(policy.document()), normal);
    assert.equal(policy.fingerprint, fingerprint);
    assert.deepEqual(lockingTest(policy), locking);
  }
});

test("both refuse the same bad policies", () => {
  for (const { document } of vectors.bad_policies) assert.throws(() => new Policy(document), JSON.stringify(document));
});

test("every recorded day replays to the same answers and the same ledger, hash for hash", () => {
  for (const { policy, steps, answers, ledger, findings } of vectors.traces) {
    const got = plain(replay({ policy, steps }));
    assert.deepEqual(got.answers, answers);
    assert.deepEqual(got.ledger, ledger);
    assert.deepEqual(got.findings, findings);
  }
});

test("the chain check finds an edit, a removal and a cut-off end", () => {
  const entries = vectors.traces[0].ledger;
  const head = entries.at(-1).hash;
  assert.equal(checkChain(entries, head), null);
  assert.equal(checkChain(entries.toSpliced(9, 1, { ...entries[9], code: "allowed!" }))?.code, "chain.hash");
  assert.equal(checkChain(entries.toSpliced(9, 1))?.code, "chain.sequence");
  assert.equal(checkChain(entries.slice(0, -1)), null);
  assert.equal(checkChain(entries.slice(0, -1), head)?.code, "chain.head");
});

test("a ledger file is read line by line and a bad line is named", () => {
  const entries = vectors.traces[0].ledger;
  const file = `${entries.map(canonicalJson).join("\n")}\n`;
  assert.deepEqual(parseLedger(file), entries);
  assert.throws(() => parseLedger(`${file}nonsense\n`), /line \d+ is not JSON/);
  assert.throws(() => parseLedger(`${file}{}\n`), /is not a ledger entry/);
});

test("the locking test notices a machine that unlocks a stopped call's route too early", () => {
  class Early extends Interlocking {
    override blockers(capability: string) {
      return super.blockers(capability).filter((call) => this.running.get(call)!.revoked === null);
    }
  }
  const policy = new Policy({ capabilities: { a: "write", b: "write" }, conflicts: [["a", "b"]] });
  assert.deepEqual(lockingTest(policy).violations, []);
  assert.ok(lockingTest(policy, 3, Early).violations.includes("a started while b was running"));
});
