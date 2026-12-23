// The lever frame, line for line with guard/src/switchyard_guard/interlocking.py.
// guard/vectors.json and a live differential test hold the two to the same decisions.

import { fingerprint } from "./canonical.ts";
import { type Budget, type Call, constraintHolds, type Policy, RISKS } from "./policy.ts";

export type Check = { code: string; passed: boolean };
export type Decision = {
  /** `hold` may clear later. `refuse` won't, except for a rolling budget (`retryAfter`). */
  outcome: "clear" | "hold" | "refuse";
  code: string;
  checks: Check[];
  call: number | null;
  cost: number;
  ticket: string | null;
  blockers: number[];
  retryAfter: number | null;
};
/** A call that has been let in and has not ended. It keeps its route locked even once revoked. */
export type Running = { call: number; agent: string; capability: string; revoked: string | null };
export type Ticket = {
  ticket: string;
  key: string;
  agent: string;
  tool: string;
  capability: string;
  args: string;
  seen: number;
  approvals: Map<string, number>;
};

const DENIED: Record<string, string> = {
  "stop.open": "denied.stop-active",
  "capability.granted": "denied.capability",
  "capability.open": "denied.revoked",
  "agent.open": "denied.agent-revoked",
  "agent.allowed": "denied.agent",
  "risk.within-grant": "denied.risk",
  "cost.valid": "denied.cost",
  "sequence.clear": "denied.sequence",
};

export class Interlocking {
  readonly policy: Policy;
  latched = false;
  reason: string | null = null;
  generation = 0;
  now = 0;
  readonly running = new Map<number, Running>();
  readonly closedCapabilities = new Set<string>();
  readonly closedAgents = new Set<string>();
  readonly tickets = new Map<string, Ticket>();
  /** What each agent has run, for sequences. */
  readonly ran = new Map<string, Set<string>>();
  private readonly spending = new Map<string, [at: number, cost: number][]>();
  private lastCall = 0;
  private lastTicket = 0;

  constructor(policy: Policy) {
    this.policy = policy;
    for (const budget of policy.budgets) this.spending.set(budget.name, []);
  }

  /** Decide one call and, if it clears, lock its route and spend its budget in the same step. */
  request(call: Call, at: number, args = fingerprint(call.args)): Decision {
    const now = this.tick(at);
    const { policy } = this;
    const capability = policy.capabilities.get(call.capability);
    const checks: Check[] = [];
    const check = (code: string, passed: boolean) => checks.push({ code, passed });
    check("stop.open", !this.latched);
    check("capability.granted", capability !== undefined);
    let cost: number | null = 0;
    if (capability) {
      check("capability.open", !this.closedCapabilities.has(call.capability));
      if (policy.agents) check("agent.allowed", (policy.agents.get(call.agent) ?? []).includes(call.capability));
      check("agent.open", !this.closedAgents.has(call.agent));
      check("risk.within-grant", RISKS.indexOf(call.risk) <= RISKS.indexOf(capability.risk));
      for (const [name, spec] of Object.entries(capability.args)) check(`arg.${name}`, constraintHolds(spec, call.args, name));
      const after = policy.lockedAfter(call.capability);
      if (after.size) check("sequence.clear", ![...(this.ran.get(call.agent) ?? [])].some((name) => after.has(name)));
      cost = policy.costOf(call);
      if (typeof capability.cost === "string") check("cost.valid", cost !== null);
      if (cost !== null)
        for (const budget of policy.budgetsOn(call.capability)) check(`budget.${budget.name}`, this.fits(budget, cost, now));
    }
    const base = { checks, call: null, cost: 0, ticket: null, blockers: [], retryAfter: null };
    const failed = checks.find((item) => !item.passed)?.code;
    if (failed !== undefined || !capability || cost === null) {
      const budget = policy.budgets.find((item) => `budget.${item.name}` === failed);
      return {
        ...base,
        outcome: "refuse",
        code: DENIED[failed!] ?? `denied.${failed}`,
        retryAfter: budget ? this.retryAfter(budget, cost ?? 0, now) : null,
      };
    }

    let ticket: Ticket | null = null;
    let approved = true;
    if (capability.approvals) {
      ticket = this.ticketFor(call, args, now);
      approved = this.liveApprovals(ticket, now).length >= capability.approvals;
      check("approval.complete", approved);
    }
    const blockers = this.blockers(call.capability);
    check("conflict.clear", !blockers.length);
    const known = { ...base, cost, ticket: ticket?.ticket ?? null, blockers };
    if (!approved) return { ...known, outcome: "hold", code: "held.approval" };
    if (blockers.length) return { ...known, outcome: "hold", code: "held.conflict" };

    if (ticket) this.tickets.delete(ticket.ticket); // Approvals are for one run of these arguments.
    this.lastCall += 1;
    this.running.set(this.lastCall, { call: this.lastCall, agent: call.agent, capability: call.capability, revoked: null });
    if (!this.ran.has(call.agent)) this.ran.set(call.agent, new Set());
    this.ran.get(call.agent)!.add(call.capability);
    for (const budget of policy.budgetsOn(call.capability)) this.spending.get(budget.name)!.push([now, cost]);
    return { ...known, outcome: "clear", code: "allowed", call: this.lastCall };
  }

  /** The call has really ended, so its route unlocks. */
  release(call: number): Running {
    const run = this.running.get(call);
    if (!run) throw new Error(`call ${call} is not running`);
    this.running.delete(call);
    return run;
  }

  blockers(capability: string): number[] {
    const locks = this.policy.conflictsWith(capability);
    return [...this.running.values()].filter((run) => locks.has(run.capability)).map((run) => run.call);
  }

  /** Everything to danger. Returns false, and changes nothing, if it already was. */
  stop(reason = "operator-stop"): boolean {
    if (this.latched) return false;
    this.latched = true;
    this.reason = reason;
    this.generation += 1;
    this.tickets.clear();
    for (const run of this.running.values()) run.revoked ??= "stop";
    return true;
  }

  /** Open the frame to new calls. Stopped calls stay stopped and budgets stay spent. */
  reset(): boolean {
    if (!this.latched) return false;
    this.generation += 1;
    this.latched = false;
    this.reason = null;
    return true;
  }

  /** Take authority from one call, or close a capability or agent and reach all it has running. */
  revoke({ capability, agent, call }: { capability?: string; agent?: string; call?: number }): number[] {
    if (capability !== undefined) this.closedCapabilities.add(capability);
    if (agent !== undefined) this.closedAgents.add(agent);
    const hit = [...this.running.values()].filter(
      (run) => run.revoked === null && (run.capability === capability || run.agent === agent || run.call === call),
    );
    for (const run of hit) run.revoked = "revoked";
    return hit.map((run) => run.call);
  }

  restore({ capability, agent }: { capability?: string; agent?: string }): void {
    if (capability !== undefined) this.closedCapabilities.delete(capability);
    if (agent !== undefined) {
      this.closedAgents.delete(agent);
      this.ran.delete(agent); // A person has vouched for it, so its sequences start again.
    }
  }

  /** Record one person's approval of one waiting call. Returns `approved` or why not. */
  approve(ticket: string, person: string, at: number): string {
    const now = this.tick(at);
    const waiting = this.tickets.get(ticket);
    if (!waiting) return "denied.ticket";
    if (!this.policy.approvers.includes(person)) return "denied.not-an-approver";
    if (person === waiting.agent) return "denied.own-call";
    if (this.liveApprovals(waiting, now).includes(person)) return "denied.already-approved";
    waiting.approvals.set(person, now);
    return "approved";
  }

  approvals(ticket: string): string[] {
    const waiting = this.tickets.get(ticket);
    return waiting ? this.liveApprovals(waiting, this.now).sort() : [];
  }

  /** Calls and cost counted against a budget right now. */
  spent(name: string): { calls: number; cost: number } {
    const rows = this.window(this.policy.budgets.find((budget) => budget.name === name)!, this.now);
    return { calls: rows.length, cost: total(rows) };
  }

  /** The (time, cost) of everything a budget is counting right now. */
  spendingOn(name: string): readonly (readonly [at: number, cost: number])[] {
    return this.window(this.policy.budgets.find((budget) => budget.name === name)!, this.now);
  }

  /** A separate frame in the same position, for searching what could happen next. */
  fork(): Interlocking {
    const copy = new (this.constructor as typeof Interlocking)(this.policy);
    copy.latched = this.latched;
    copy.reason = this.reason;
    copy.generation = this.generation;
    copy.now = this.now;
    for (const [call, run] of this.running) copy.running.set(call, { ...run });
    for (const name of this.closedCapabilities) copy.closedCapabilities.add(name);
    for (const agent of this.closedAgents) copy.closedAgents.add(agent);
    for (const [agent, ran] of this.ran) copy.ran.set(agent, new Set(ran));
    for (const [name, ticket] of this.tickets) copy.tickets.set(name, { ...ticket, approvals: new Map(ticket.approvals) });
    for (const [name, rows] of this.spending) copy.spending.set(name, [...rows]);
    copy.lastCall = this.lastCall;
    copy.lastTicket = this.lastTicket;
    return copy;
  }

  tick(now: number): number {
    // A clock set backwards must not reopen a budget window, so time here never goes back.
    this.now = Math.max(this.now, now);
    return this.now;
  }

  private liveApprovals(ticket: Ticket, now: number): string[] {
    return [...ticket.approvals].filter(([, at]) => now - at < this.policy.approvalTtl * 1000).map(([person]) => person);
  }

  private ticketFor(call: Call, args: string, now: number): Ticket {
    for (const old of [...this.tickets.values()])
      if (now - old.seen >= this.policy.approvalTtl * 1000 && !this.liveApprovals(old, now).length)
        this.tickets.delete(old.ticket); // Abandoned, so a flood of made-up calls can't pile up.
    const key = fingerprint([call.agent, call.tool, call.capability, call.risk, args]);
    for (const ticket of this.tickets.values())
      if (ticket.key === key) {
        ticket.seen = now;
        return ticket;
      }
    this.lastTicket += 1;
    const { agent, tool, capability } = call;
    const ticket = { ticket: `T${this.lastTicket}`, key, agent, tool, capability, args, seen: now, approvals: new Map() };
    this.tickets.set(ticket.ticket, ticket);
    return ticket;
  }

  private window(budget: Budget, now: number): [number, number][] {
    const rows = this.spending.get(budget.name)!;
    if (budget.window_s !== undefined) while (rows.length && now - rows[0]![0] >= budget.window_s * 1000) rows.shift();
    return rows;
  }

  private fits(budget: Budget, cost: number, now: number): boolean {
    const rows = this.window(budget, now);
    return (
      (budget.calls === undefined || rows.length + 1 <= budget.calls) &&
      (budget.cost === undefined || total(rows) + cost <= budget.cost)
    );
  }

  /** How long until enough old spending rolls out of the window, or null if it never will. */
  private retryAfter(budget: Budget, cost: number, now: number): number | null {
    if (budget.window_s === undefined || budget.calls === 0 || (budget.cost !== undefined && cost > budget.cost)) return null;
    const rows = this.window(budget, now);
    let calls = rows.length;
    let sum = total(rows);
    for (const [at, spent] of rows) {
      calls -= 1;
      sum -= spent;
      if ((budget.calls === undefined || calls + 1 <= budget.calls) && (budget.cost === undefined || sum + cost <= budget.cost))
        return at + budget.window_s * 1000 - now;
    }
    return null;
  }
}

const total = (rows: [number, number][]) => rows.reduce((sum, [, cost]) => sum + cost, 0);
