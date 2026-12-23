// Check a ledger without trusting the gate that wrote it, as guard/src/switchyard_guard/verify.py
// does. It shares no code with interlocking.ts, so a bug there shows up here.

import { type Entry, GENESIS, hashOf } from "./box.ts";
import { claimText, Watch } from "./claims.ts";
import { type Policy, RISKS, type Risk } from "./policy.ts";

export type Finding = { seq: number; code: string; detail: string };

export function checkChain(entries: readonly Entry[], head?: string): Finding | null {
  let prev = GENESIS;
  for (const [index, entry] of entries.entries()) {
    const at = (code: string, detail: string) => ({ seq: entry.seq, code, detail });
    if (entry.seq !== index) return at("chain.sequence", `entry ${index} is numbered ${entry.seq}`);
    if (entry.prev !== prev) return at("chain.link", "does not follow the entry before it");
    if (entry.hash !== hashOf(entry)) return at("chain.hash", "was changed after it was written");
    if (index && entry.at_ms < entries[index - 1]!.at_ms) return at("chain.time", "is dated before the entry before it");
    prev = entry.hash;
  }
  return head !== undefined && head !== prev
    ? { seq: entries.length, code: "chain.head", detail: "the ledger does not end where you last saw it end" }
    : null;
}

/** Every place the record breaks a claim. An empty list means none did. */
export function audit(entries: readonly Entry[], policy: Policy): Finding[] {
  const found: Finding[] = [];
  let stopped = false;
  const running = new Map<number, { capability: string; agent: string; revoked: boolean }>();
  const admitted: { at: number; capability: string; cost: number }[] = [];
  const closed = new Set<string>();
  const tickets = new Map<string, { agent: string; capability: string; args?: string; people: Map<string, number> }>();
  const seen = new Set<number>();
  const ran = new Map<string, Set<string>>();
  const watches = policy.claims.map((claim) => new Watch(claim));

  for (const entry of entries) {
    const fail = (code: string, detail: string) => found.push({ seq: entry.seq, code, detail });
    const { capability = "", agent = "", call = 0, ticket = "" } = entry;
    if (entry.event === "open") {
      if (entry.policy !== policy.fingerprint)
        fail("policy.changed", "this stretch ran under a different policy from the one given");
    } else if (entry.event === "stop") {
      stopped = true;
      tickets.clear();
      for (const run of running.values()) run.revoked = true;
    } else if (entry.event === "reset") stopped = false;
    else if (entry.event === "revoke" || entry.event === "restore") {
      if (!call)
        for (const key of [capability && `capability ${capability}`, agent && `agent ${agent}`])
          if (key) entry.event === "revoke" ? closed.add(key) : closed.delete(key);
      if (entry.event === "restore" && agent) ran.delete(agent);
      if (entry.event === "revoke")
        for (const [number, run] of running)
          run.revoked ||= call ? number === call : run.capability === capability || run.agent === agent;
    } else if (entry.event === "hold" && ticket) {
      if (!tickets.has(ticket)) tickets.set(ticket, { agent, capability, args: entry.args, people: new Map() });
    } else if (entry.event === "approve" && entry.code === "approved") {
      const waiting = tickets.get(ticket);
      if (!waiting) fail("approval.unknown", `${agent} approved ${ticket}, which was not waiting`);
      else if (!policy.approvers.includes(agent) || agent === waiting.agent)
        fail("approval.person", `${agent} may not approve ${ticket}`);
      else {
        waiting.people.set(agent, entry.at_ms);
        for (const watch of watches) watch.approve(ticket, agent);
      }
    } else if (entry.event === "clear") {
      if (stopped) fail("stop.started", `call ${call} started while everything was stopped`);
      const spec = policy.capabilities.get(capability);
      if (!spec) fail("capability.unknown", `${capability} is not in the policy`);
      else {
        if (policy.agents && !(policy.agents.get(agent) ?? []).includes(capability))
          fail("agent.not-allowed", `${agent} may not use ${capability}`);
        if (closed.has(`capability ${capability}`) || closed.has(`agent ${agent}`))
          fail("revoked.started", `call ${call} started after ${capability} or ${agent} was revoked`);
        const level = RISKS.indexOf(entry.risk as Risk);
        if (level < 0 || level > RISKS.indexOf(spec.risk))
          fail("risk.exceeded", `${capability} is granted for ${spec.risk}, not ${entry.risk}`);
        for (const [a, b] of policy.conflicts) {
          if (capability !== a && capability !== b) continue;
          const other = capability === a ? b : a;
          for (const [number, run] of running)
            if (run.capability === other)
              fail("conflict.overlap", `${capability} started while call ${number} (${other}) had not ended`);
        }
        for (const budget of policy.budgets) {
          if (!budget.on.includes(capability)) continue;
          const since = budget.window_s === undefined ? -Infinity : entry.at_ms - budget.window_s * 1000;
          const spent = admitted.filter((item) => budget.on.includes(item.capability) && item.at > since);
          const cost = spent.reduce((sum, item) => sum + item.cost, entry.cost ?? 0);
          if (budget.calls !== undefined && spent.length + 1 > budget.calls)
            fail("budget.exceeded", `${budget.name} reached ${spent.length + 1} calls against ${budget.calls}`);
          if (budget.cost !== undefined && cost > budget.cost)
            fail("budget.exceeded", `${budget.name} reached ${cost} against ${budget.cost}`);
        }
        if (spec.approvals) {
          const waiting = tickets.get(ticket);
          tickets.delete(ticket);
          if (!waiting || waiting.agent !== agent || waiting.capability !== capability || waiting.args !== entry.args)
            fail("approval.mismatch", `call ${call} is not the one people approved`);
          else {
            const live = [...waiting.people.values()].filter((at) => entry.at_ms - at < policy.approvalTtl * 1000).length;
            if (live < spec.approvals) fail("approval.missing", `${capability} ran on ${live} of ${spec.approvals} approvals`);
          }
        }
      }
      const before = ran.get(agent) ?? new Set();
      for (const [first, then] of policy.sequences)
        if (capability === then && before.has(first)) fail("sequence.broken", `${agent} ran ${then} after running ${first}`);
      ran.set(agent, before.add(capability));
      for (const watch of watches)
        if (watch.clear(call, agent, capability, entry.cost ?? 0, entry.ticket ?? null, entry.at_ms))
          fail("claim.broken", claimText(watch.claim));
      if (seen.has(call)) fail("call.repeated", `call ${call} was let in twice`);
      seen.add(call);
      running.set(call, { capability, agent, revoked: false });
      admitted.push({ at: entry.at_ms, capability, cost: entry.cost ?? 0 });
    } else if (entry.event === "end") {
      for (const watch of watches) watch.end(call);
      const run = running.get(call);
      if (!run) {
        fail("call.unknown", `call ${call} ended without being let in`);
        continue;
      }
      running.delete(call);
      if (run.revoked && entry.code === "completed")
        fail("revoked.completed", `call ${call} released a result after its authority was taken away`);
    }
  }
  return found;
}

const TEXT = new Set([
  "event",
  "code",
  "prev",
  "agent",
  "tool",
  "capability",
  "risk",
  "ticket",
  "policy",
  "args",
  "result",
  "hash",
]);
const WHOLE = new Set(["seq", "at_ms", "generation", "call", "cost"]);

/** Read a ledger file. Throws with the line number of anything that is not an entry. */
export function parseLedger(text: string): Entry[] {
  return text
    .split("\n")
    .filter((line, index, all) => line !== "" || index < all.length - 1)
    .map((line, index) => {
      const bad = (why: string) => new Error(`line ${index + 1} ${why}`);
      let data: Record<string, unknown>;
      try {
        data = JSON.parse(line);
      } catch {
        throw bad("is not JSON");
      }
      if (
        typeof data !== "object" ||
        data === null ||
        !["seq", "at_ms", "event", "code", "generation", "prev", "hash"].every((key) => key in data)
      )
        throw bad("is not a ledger entry");
      for (const [key, value] of Object.entries(data)) {
        if (!TEXT.has(key) && !WHOLE.has(key)) throw bad(`has an unknown field, ${key}`);
        if (TEXT.has(key) ? typeof value !== "string" : !Number.isInteger(value))
          throw bad(`has the wrong kind of value in ${key}`);
      }
      return data as Entry;
    });
}
