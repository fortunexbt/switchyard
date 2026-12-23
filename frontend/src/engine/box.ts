// The interlocking with its ledger: what guard.py does, for a world with one thread.

import { fingerprint } from "./canonical.ts";
import { type Decision, Interlocking } from "./interlocking.ts";
import type { Call, Policy } from "./policy.ts";

export type Event = "open" | "clear" | "hold" | "refuse" | "end" | "stop" | "reset" | "revoke" | "restore" | "approve";
export type Entry = {
  seq: number;
  at_ms: number;
  event: Event;
  code: string;
  generation: number;
  prev: string;
  call?: number;
  agent?: string;
  tool?: string;
  capability?: string;
  risk?: string;
  cost?: number;
  ticket?: string;
  policy?: string;
  args?: string;
  result?: string;
  hash: string;
};
export const GENESIS = "0".repeat(64);

export function hashOf(entry: Omit<Entry, "hash"> & { hash?: string }): string {
  const { hash: _, ...body } = entry;
  return fingerprint(body);
}

export type Refusal = Decision & { entry: Entry | null };

export class Box {
  readonly policy: Policy;
  readonly core: Interlocking;
  readonly ledger: Entry[] = [];
  /** What each running call was let in with. */
  readonly calls = new Map<number, Call>();
  private readonly clock: () => number;

  constructor(policy: Policy, clock: () => number, core = new Interlocking(policy)) {
    this.policy = policy;
    this.clock = clock;
    this.core = core;
    this.write("open", "opened", { policy: policy.fingerprint });
  }

  get head(): string {
    return this.ledger.at(-1)?.hash ?? GENESIS;
  }

  /** One attempt at the gate. A held call that tries again is written down only when the
   *  reason changes, so pass the code it was held with before. */
  request(call: Call, held?: string): Refusal {
    const args = fingerprint(call.args);
    const decision = this.core.request(call, this.clock(), args);
    if (decision.outcome !== "clear" && decision.code === held) return { ...decision, entry: null };
    const { agent, tool, capability, risk } = call;
    const entry = this.write(decision.outcome, decision.code, {
      agent,
      tool,
      capability,
      risk,
      args,
      ...(decision.ticket ? { ticket: decision.ticket } : {}),
      ...(decision.call === null ? {} : { call: decision.call, cost: decision.cost }),
    });
    if (decision.call !== null) this.calls.set(decision.call, call);
    return { ...decision, entry };
  }

  /** The work has really ended. A result that comes back after a stop is withheld. */
  finish(number: number, code = "completed", result: unknown = null): Entry {
    const call = this.calls.get(number)!;
    this.calls.delete(number);
    const run = this.core.release(number);
    const late = code === "completed" && run.revoked !== null;
    return this.write("end", late ? "stopped.after-return" : code, {
      call: number,
      agent: call.agent,
      tool: call.tool,
      capability: call.capability,
      ...(code === "completed" && !late ? { result: fingerprint(result) } : {}),
    });
  }

  stop(reason = "operator-stop"): Entry {
    return this.write("stop", this.core.stop(reason) ? reason : "already-stopped");
  }

  reset(): Entry {
    return this.write("reset", this.core.reset() ? "operator-reset" : "already-open");
  }

  revoke(target: { capability?: string; agent?: string; call?: number }): Entry {
    this.core.revoke(target);
    return this.write("revoke", "operator-revoke", target);
  }

  restore(target: { capability?: string; agent?: string }): Entry {
    this.core.restore(target);
    return this.write("restore", "operator-restore", target);
  }

  approve(ticket: string, person: string): Entry {
    const waiting = this.core.tickets.get(ticket);
    const code = this.core.approve(ticket, person, this.clock());
    return this.write("approve", code, {
      agent: person,
      ticket,
      ...(waiting ? { capability: waiting.capability, args: waiting.args } : {}),
    });
  }

  private write(event: Event, code: string, fields: Partial<Entry> = {}): Entry {
    const body = {
      seq: this.ledger.length,
      at_ms: this.core.tick(this.clock()),
      event,
      code,
      generation: this.core.generation,
      prev: this.head,
      ...fields,
    };
    const entry = { ...body, hash: hashOf(body) };
    this.ledger.push(entry);
    return entry;
  }
}
