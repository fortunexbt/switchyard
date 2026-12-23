// Search every way a policy could let one of its claims be broken, before anything runs. This is
// guard/src/switchyard_guard/prove.py in TypeScript, and that file says what a pass covers. Both
// drive the interlocking that enforces the policy and visit positions in the same order.

import { type Claim, Watch } from "./claims.ts";
import { Interlocking } from "./interlocking.ts";
import { type Args, type Budget, type Capability, constraintHolds, Policy } from "./policy.ts";

export type Request = { tool: string; capability: string; risk: Capability["risk"]; args: Args; agent: string };
export type Step =
  | ["request", number, Request]
  | ["finish", number, number, null]
  | ["approve", number, string, string]
  | ["revoke", number, { call: number }]
  | ["stop" | "reset" | "wait", number];
export type Proof = {
  claim: Claim;
  holds: boolean;
  moves: number;
  trains: number;
  states: number;
  /** The search ran out of new positions, so a pass holds for any number of moves. */
  exhausted: boolean;
  /** The shortest way to break the claim. Empty if it holds. */
  steps: Step[];
  untried: string[];
};
type Options = { moves?: number; trains?: number; maxStates?: number; Machine?: typeof Interlocking };
export type Node = { core: Interlocking; watch: Watch; parent: Node | null; step: Step | null; depth: number };

export function impliedClaims(policy: Policy): Claim[] {
  return [
    ...policy.conflicts.map(([a, b]): Claim => ({ kind: "never_together", on: [a, b] })),
    ...policy.sequences.map(([first, then]): Claim => ({ kind: "never_after", on: [first, then], anyone: false })),
    ...policy.budgets.flatMap((budget): Claim[] =>
      (["calls", "cost"] as const).flatMap((unit): Claim[] => {
        const limit = budget[unit];
        const on = [...new Set(budget.on)].sort();
        const within = budget.window_s === undefined ? {} : { within_s: budget.window_s };
        return limit === undefined ? [] : [{ kind: "never_more_than", on, unit, limit, ...within }];
      }),
    ),
    ...[...policy.capabilities.values()]
      .filter((cap) => cap.approvals)
      .map((cap): Claim => ({ kind: "never_without", on: [cap.name], people: cap.approvals })),
  ];
}

export function prove(given: Policy, claim: Claim, options: Options = {}): Proof {
  const { moves = 16, trains = 3, maxStates = 200_000, Machine = Interlocking } = options;
  const search = new Search(given, claim, trains);
  if (claim.kind !== "never_more_than") search.policy = withoutSlackBudgets(given, search, moves);
  const { policy } = search;
  const start: Node = { core: new Machine(policy), watch: new Watch(claim), parent: null, step: null, depth: 0 };
  const seen = new Set([search.key(start)]);
  const queue = [start];
  const untried = search.capabilities.filter((name) => acceptedArguments(policy.capabilities.get(name)!) === null);
  const proof = { claim, trains, untried, steps: [] as Step[] };
  let depth = 0;
  for (let next = 0; next < queue.length; next += 1) {
    const node = queue[next]!;
    if (node.depth >= moves || seen.size >= maxStates)
      return { ...proof, holds: true, moves: node.depth, states: seen.size, exhausted: false };
    depth = node.depth + 1;
    for (const [following, broken] of search.after(node)) {
      if (broken) return { ...proof, holds: false, moves: depth, states: seen.size, exhausted: false, steps: path(following) };
      const key = search.key(following);
      if (seen.has(key)) continue;
      seen.add(key);
      queue.push(following);
    }
  }
  return { ...proof, holds: true, moves: depth, states: seen.size, exhausted: true };
}

function path(end: Node): Step[] {
  const steps: Step[] = [];
  for (let node: Node | null = end; node?.step; node = node.parent) steps.unshift(node.step);
  return steps;
}

/** Leave out budgets too large to refuse anything in this many moves. prove.py says why it's sound. */
function withoutSlackBudgets(policy: Policy, search: Search, moves: number): Policy {
  const budgets = policy.budgets.filter((budget) => {
    const prices = budget.on
      .filter((name) => search.capabilities.includes(name))
      .map((name) => search.price(policy.capabilities.get(name)!));
    return !(
      (budget.calls === undefined || budget.calls >= moves) &&
      (budget.cost === undefined || budget.cost >= moves * Math.max(0, ...prices))
    );
  });
  return new Policy({ ...policy.document(), budgets });
}

/** Arguments the policy accepts, leaving the cost out, or null if none were found. */
export function acceptedArguments(cap: Capability): Record<string, unknown> | null {
  const args: Record<string, unknown> = {};
  for (const [name, spec] of Object.entries(cap.args)) {
    if (name === cap.cost || spec.optional === true) continue;
    const tries = [
      ...("equals" in spec ? [spec.equals] : []),
      ...((spec.one_of as unknown[]) ?? []),
      ...((spec.host as string[]) ?? []).map((host) => `https://${host}/`),
      ...("min" in spec ? [spec.min] : []),
      ...("max" in spec ? [spec.max] : []),
      0,
      "x",
      "",
    ];
    const good = tries.filter((value) => constraintHolds(spec, { [name]: value }, name));
    if (!good.length) return null;
    args[name] = good[0];
  }
  return args;
}

export class Search {
  policy: Policy;
  readonly capabilities: string[];
  private readonly claim: Claim;
  private readonly trains: number;
  private readonly agents: [agent: string, may: string[]][];
  private readonly inert: Set<string>;

  constructor(policy: Policy, claim: Claim, trains: number) {
    this.policy = policy;
    this.claim = claim;
    this.trains = trains;
    this.capabilities = [...new Set<string>(claim.on)].sort();
    // Which agent it is only matters to a sequence. Otherwise one agent of each kind will do.
    const all = [...policy.capabilities.keys()];
    const named =
      policy.agents ??
      new Map([
        ["agent-1", all],
        ["agent-2", all],
      ]);
    const toldApart =
      claim.kind === "never_after" ||
      this.capabilities.some((name) => this.capabilities.some((other) => policy.lockedAfter(name).has(other)));
    const kinds = new Map<string, [string, string[]]>();
    for (const agent of [...named.keys()].sort()) {
      const may = this.capabilities.filter((name) => named.get(agent)!.includes(name));
      const kind = JSON.stringify([may, policy.approvers.includes(agent), toldApart ? agent : ""]);
      if (!kinds.has(kind)) kinds.set(kind, [agent, may]);
    }
    this.agents = [...kinds.values()];
    // A running call that locks nothing the claim is about can't change what happens next.
    this.inert = new Set(
      claim.kind === "never_together"
        ? []
        : this.capabilities.filter((name) => !this.capabilities.some((other) => policy.conflictsWith(name).has(other))),
    );
  }

  /** Every move from here that changes something, in a fixed order. */
  *after(node: Node): Generator<[Node, boolean]> {
    const { now } = node.core;
    if (node.core.running.size < this.trains)
      for (const name of this.capabilities)
        for (const args of this.calls(node, this.policy.capabilities.get(name)!))
          for (const [agent, may] of this.agents) if (may.includes(name)) yield* this.request(node, agent, name, args);
    for (const ticket of node.core.tickets.keys())
      for (const person of this.policy.approvers) {
        const following = this.next(node, ["approve", now, ticket, person]);
        if (following.core.approve(ticket, person, now) !== "approved") continue;
        following.watch.approve(ticket, person);
        yield [following, false];
      }
    for (const [call, run] of node.core.running) {
      const ended = this.next(node, ["finish", now, call, null]);
      ended.core.release(call);
      ended.watch.end(call);
      yield [ended, false];
      if (run.revoked !== null) continue;
      const revoked = this.next(node, ["revoke", now, { call }]);
      revoked.core.revoke({ call });
      yield [revoked, false];
    }
    const pressed = this.next(node, [node.core.latched ? "reset" : "stop", now]);
    if (node.core.latched) pressed.core.reset();
    else pressed.core.stop();
    yield [pressed, false];
    for (const at of this.moments(node)) {
      const later = this.next(node, ["wait", at]);
      later.core.tick(at);
      yield [later, false];
    }
  }

  private *request(node: Node, agent: string, name: string, args: Args): Generator<[Node, boolean]> {
    const { core } = node;
    const call: Request = { tool: name, capability: name, risk: this.policy.capabilities.get(name)!.risk, args, agent };
    const following = this.next(node, ["request", core.now, call]);
    const decision = following.core.request(call, core.now);
    if (decision.call !== null) {
      const broken = following.watch.clear(decision.call, agent, name, decision.cost, decision.ticket, core.now);
      if (this.inert.has(name)) following.core.release(decision.call);
      yield [following, broken];
    } else if (following.core.tickets.size > core.tickets.size) yield [following, false]; // People can approve it.
  }

  private next(node: Node, step: Step): Node {
    return { core: node.core.fork(), watch: node.watch.fork(), parent: node, step, depth: node.depth + 1 };
  }

  private moments({ core }: Node): number[] {
    const moments = new Set<number>();
    for (const budget of this.policy.budgets)
      if (budget.window_s !== undefined)
        for (const [at] of core.spendingOn(budget.name)) moments.add(at + budget.window_s * 1000);
    for (const ticket of core.tickets.values())
      for (const at of ticket.approvals.values()) moments.add(at + this.policy.approvalTtl * 1000);
    return [...moments].filter((at) => at > core.now).sort((a, b) => a - b);
  }

  /** What a call costs when the claim isn't about spending: the least the policy allows. */
  price(cap: Capability): number {
    return typeof cap.cost === "number" ? cap.cost : Math.max(0, ...this.amounts(cap, null, null));
  }

  private amounts(cap: Capability, room: number | null, needed: number | null): number[] {
    const spec = cap.args[cap.cost as string] ?? {};
    let listed = "equals" in spec ? [spec.equals] : (spec.one_of as unknown[] | undefined);
    if (!listed) {
      const least = Math.max(0, Math.ceil((spec.min as number | undefined) ?? 0));
      const limits = [room, spec.max as number | undefined].filter((limit) => typeof limit === "number");
      const most = limits.length ? Math.min(...limits) : null;
      listed = (needed === null ? [least] : [most === null ? needed : Math.floor(most), Math.max(needed, least)]).filter(
        (value) => value >= least && (most === null || value <= most),
      );
    }
    const whole = new Set(listed.filter((value): value is number => Number.isInteger(value) && (value as number) >= 0));
    return [...whole].filter((cost) => constraintHolds(spec, { cost }, "cost")).sort((a, b) => a - b);
  }

  private calls(node: Node, cap: Capability): Args[] {
    const args = acceptedArguments(cap);
    if (args === null) return [];
    if (typeof cap.cost === "number") return [args];
    const { cost, name } = cap;
    let room: number | null = null;
    let needed: number | null = null;
    if (this.claim.kind === "never_more_than" && this.claim.unit === "cost") {
      const total = (rows: readonly (readonly [number, number])[]) => rows.reduce((sum, [, amount]) => sum + amount, 0);
      const rooms = this.policy
        .budgetsOn(name)
        .flatMap((b) => (b.cost === undefined ? [] : [b.cost - total(node.core.spendingOn(b.name))]));
      room = rooms.length ? Math.min(...rooms) : null;
      needed = this.claim.limit + 1 - total(node.watch.recent(node.core.now));
    }
    return this.amounts(cap, room, needed).map((amount) => ({ ...args, [cost]: amount }));
  }

  /** Positions that behave the same from here on are searched once. */
  key({ core, watch }: Node): string {
    const { now } = core;
    const relevant = new Set(this.capabilities.flatMap((name) => [...this.policy.lockedAfter(name)]));
    const windowed = this.claim.kind === "never_more_than" && this.claim.within_s !== undefined;
    const sorted = (rows: unknown[]) => rows.map((row) => JSON.stringify(row)).sort();
    return JSON.stringify([
      core.latched,
      sorted(
        [...core.running.values()].map((run) => [run.agent, run.capability, run.revoked !== null, watch.running.has(run.call)]),
      ),
      sorted(
        [...core.tickets.values()].map((ticket) => [
          ticket.key,
          sorted(
            [...ticket.approvals]
              .map(([who, at]) => [who, now - at])
              .filter(([, age]) => (age as number) < this.policy.approvalTtl * 1000),
          ),
        ]),
      ),
      this.policy.budgets.map((budget) =>
        core.spendingOn(budget.name).map(([at, cost]) => [budget.window_s === undefined ? 0 : now - at, cost]),
      ),
      sorted(
        [...core.ran]
          .map(([agent, ran]) => [agent, [...ran].filter((name) => relevant.has(name)).sort()])
          .filter(([, ran]) => ran!.length),
      ),
      watch.recent(now).map(([at, amount]) => [windowed ? now - at : 0, amount]),
      [...watch.ranFirst].sort(),
      sorted([...watch.approved].map(([ticket, people]) => [ticket, [...people].sort()])),
    ]);
  }
}

/** A step in words. */
export function stepText(step: Step): string {
  switch (step[0]) {
    case "request": {
      const { agent, capability, args } = step[2];
      const shown = Object.entries(args).map(([name, value]) => `${name} ${value}`);
      return `${agent} calls ${capability}${shown.length ? ` with ${shown.join(", ")}` : ""}`;
    }
    case "finish":
      return `call ${step[2]} ends`;
    case "approve":
      return `${step[3]} approves ${step[2]}`;
    case "revoke":
      return `an operator revokes call ${step[2].call}`;
    case "wait":
      return `the clock reaches ${step[1] / 1000} s`;
    default:
      return `an operator presses ${step[0]}`;
  }
}

/** The policy with one rule added that keeps the claim, or null if no single rule can. */
export function repair(policy: Policy, claim: Claim): { policy: Policy; rule: string } | null {
  const document = policy.document();
  const { conflicts, sequences, budgets } = policy;
  switch (claim.kind) {
    case "never_together":
      return {
        policy: new Policy({ ...document, conflicts: [...conflicts, claim.on] }),
        rule:
          claim.on[0] === claim.on[1] ? `Let ${claim.on[0]} run once at a time` : `Lock ${claim.on[0]} against ${claim.on[1]}`,
      };
    case "never_after":
      // The gate can't see what one agent tells another.
      return claim.anyone
        ? null
        : {
            policy: new Policy({ ...document, sequences: [...sequences, claim.on] }),
            rule: `Lock ${claim.on[1]} for any agent that has run ${claim.on[0]}`,
          };
    case "never_without": {
      const [name] = claim.on;
      // An agent's own approval never counts, so it can't be one of the people who are needed.
      const conflicted = policy.approvers.some((person) => policy.agents?.get(person)?.includes(name));
      if (claim.people > policy.approvers.length - (conflicted ? 1 : 0)) return null;
      const capabilities = {
        ...document.capabilities,
        [name]: { ...(document.capabilities[name] as object), approvals: claim.people },
      };
      return { policy: new Policy({ ...document, capabilities }), rule: `Ask ${claim.people} people before ${name}` };
    }
    case "never_more_than": {
      const budget: Budget = {
        name: `claim ${budgets.length + 1}`,
        on: [...claim.on],
        [claim.unit]: claim.limit,
        ...(claim.within_s === undefined ? {} : { window_s: claim.within_s }),
      };
      return {
        policy: new Policy({ ...document, budgets: [...budgets, budget] }),
        rule: `Put ${claim.on.join(" and ")} on one budget of ${claim.limit}`,
      };
    }
  }
}

/** The break a claim's protection prevents: the shortest way through a policy with no rules but
 *  its approvals taken out. Played against the real policy, it shows where the gate says no. */
export function attemptOn(policy: Policy, claim: Claim): Step[] {
  const document = policy.document();
  const capabilities = Object.fromEntries(
    Object.entries(document.capabilities).map(([name, spec]) => [
      name,
      claim.kind === "never_without" ? { ...(spec as object), approvals: 0 } : spec,
    ]),
  );
  const open = new Policy({ ...document, capabilities, conflicts: [], sequences: [], budgets: [] });
  return prove(open, claim).steps;
}
