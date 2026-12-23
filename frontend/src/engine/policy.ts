// The policy document, read the way guard/src/switchyard_guard/policy.py reads it.

import { canonicalJson, fingerprint } from "./canonical.ts";
import { type Claim, claimDocument, PolicyError, parseClaim } from "./claims.ts";

export type Risk = "read" | "write" | "destructive";
export const RISKS: readonly Risk[] = ["read", "write", "destructive"];
const MAX_SAFE = Number.MAX_SAFE_INTEGER;

export type Args = Readonly<Record<string, unknown>>;
export type Call = { tool: string; capability: string; risk: Risk; args: Args; agent: string };
export type Constraint = Record<string, unknown>;
export type Capability = {
  name: string;
  risk: Risk;
  args: Record<string, Constraint>;
  cost: number | string;
  approvals: number;
};
export type Budget = { name: string; on: string[]; calls?: number; cost?: number; window_s?: number };
export type PolicyDocument = {
  name?: string;
  capabilities: Record<string, unknown>;
  conflicts?: unknown[];
  budgets?: unknown[];
  approvers?: unknown[];
  approval_ttl_s?: unknown;
  agents?: Record<string, unknown>;
  tools?: Record<string, unknown>;
  sequences?: unknown[];
  claims?: unknown[];
};

export { PolicyError };

const NOTHING: ReadonlySet<string> = new Set();

export class Policy {
  readonly name: string;
  readonly capabilities = new Map<string, Capability>();
  readonly conflicts: readonly (readonly [string, string])[];
  readonly sequences: readonly (readonly [string, string])[];
  readonly claims: readonly Claim[];
  readonly budgets: readonly Budget[];
  readonly approvers: readonly string[];
  readonly approvalTtl: number;
  readonly agents: ReadonlyMap<string, readonly string[]> | null;
  readonly tools: ReadonlyMap<string, string>;
  readonly fingerprint: string;
  private readonly locks = new Map<string, ReadonlySet<string>>();

  constructor(document: unknown) {
    if (!isObject(document)) throw new PolicyError("a policy is a JSON object");
    only(document, ["name", "capabilities", "conflicts", "budgets", "approvers", "approval_ttl_s", "agents", "tools", "sequences", "claims"], "the policy");
    if (document.capabilities === undefined) throw new PolicyError("the policy names no capabilities");
    if (!isObject(document.capabilities)) throw new PolicyError("capabilities must be an object");
    for (const key of ["conflicts", "sequences", "budgets", "approvers", "claims"])
      if (!Array.isArray(document[key] ?? [])) throw new PolicyError(`${key} must be a list`);
    for (const key of ["agents", "tools"])
      if (!isObject(document[key] ?? {})) throw new PolicyError(`${key} must be an object`);

    this.name = document.name === undefined ? "" : text(document.name, "name", true);
    for (const [name, spec] of Object.entries(document.capabilities)) this.capabilities.set(name, capability(name, spec));
    this.approvers = list(document.approvers).map((person) => text(person, "approver"));
    if (new Set(this.approvers).size !== this.approvers.length) throw new PolicyError("an approver is listed twice");
    this.approvalTtl = count(document.approval_ttl_s ?? 300, "approval_ttl_s", 1);

    const pairs = new Map<string, readonly [string, string]>();
    for (const pair of list(document.conflicts)) {
      if (!Array.isArray(pair) || pair.length !== 2) throw new PolicyError("each conflict is a pair of capabilities");
      const [a, b] = pair.map((name) => this.known(name, "conflicts")).sort() as [string, string];
      pairs.set(canonicalJson([a, b]), [a, b]);
    }
    this.conflicts = [...pairs.keys()].sort().map((key) => pairs.get(key)!);
    for (const name of this.capabilities.keys())
      this.locks.set(name, new Set(this.conflicts.filter((pair) => pair.includes(name)).map(([a, b]) => (a === name ? b : a))));

    const sequences = new Map<string, readonly [string, string]>();
    for (const pair of list(document.sequences)) {
      if (!Array.isArray(pair) || pair.length !== 2) throw new PolicyError("each sequence is a pair of capabilities");
      const [first, then] = pair.map((name) => this.known(name, "sequences")) as [string, string];
      sequences.set(canonicalJson([first, then]), [first, then]);
    }
    this.sequences = [...sequences.keys()].sort().map((key) => sequences.get(key)!);

    this.budgets = list(document.budgets).map((spec) => this.budget(spec));
    if (new Set(this.budgets.map((budget) => budget.name)).size !== this.budgets.length)
      throw new PolicyError("two budgets share a name");
    this.agents =
      document.agents === undefined
        ? null
        : new Map(
            Object.entries(document.agents as object).map(([agent, names]) => [
              text(agent, "agent"),
              list(names).map((name) => this.known(name, `agent ${agent}`)),
            ]),
          );
    this.tools = new Map(
      Object.entries((document.tools as object) ?? {}).map(([tool, name]) => [text(tool, "tool"), this.known(name, `tool ${tool}`)]),
    );
    this.claims = list(document.claims).map((claim) => parseClaim(claim, (name, where) => this.known(name, where)));
    for (const { name, approvals } of this.capabilities.values())
      if (approvals > this.approvers.length)
        throw new PolicyError(
          `${name} needs ${approvals} approvals and only ${this.approvers.length} approvers are named, so it could never run`,
        );
    this.fingerprint = fingerprint(this.document());
  }

  /** The policy in one normal form, whatever shorthand it was written in. */
  document(): PolicyDocument {
    return {
      ...(this.name ? { name: this.name } : {}),
      capabilities: Object.fromEntries(
        [...this.capabilities.values()].map((cap) => [
          cap.name,
          {
            risk: cap.risk,
            ...(Object.keys(cap.args).length ? { args: cap.args } : {}),
            ...(cap.cost === 0 ? {} : { cost: typeof cap.cost === "string" ? { arg: cap.cost } : cap.cost }),
            ...(cap.approvals ? { approvals: cap.approvals } : {}),
          },
        ]),
      ),
      conflicts: this.conflicts.map((pair) => [...pair]),
      budgets: this.budgets.map((budget) => ({ ...budget })),
      approvers: [...this.approvers],
      approval_ttl_s: this.approvalTtl,
      ...(this.sequences.length ? { sequences: this.sequences.map((pair) => [...pair]) } : {}),
      ...(this.claims.length ? { claims: this.claims.map(claimDocument) } : {}),
      ...(this.agents ? { agents: Object.fromEntries([...this.agents].map(([agent, names]) => [agent, [...names]])) } : {}),
      ...(this.tools.size ? { tools: Object.fromEntries(this.tools) } : {}),
    };
  }

  conflictsWith(name: string): ReadonlySet<string> {
    return this.locks.get(name) ?? NOTHING;
  }

  /** What an agent may not have run before if it is to run `name`. */
  lockedAfter(name: string): ReadonlySet<string> {
    return new Set(this.sequences.filter(([, then]) => then === name).map(([first]) => first));
  }

  budgetsOn(name: string): Budget[] {
    return this.budgets.filter((budget) => budget.on.includes(name));
  }

  /** What the call costs, or null if the argument that should say so doesn't. */
  costOf(call: Call): number | null {
    const { cost } = this.capabilities.get(call.capability)!;
    if (typeof cost === "number") return cost;
    const value = Object.hasOwn(call.args, cost) ? call.args[cost] : undefined;
    // A negative cost would refund the budget, so only whole numbers from zero up count.
    return Number.isInteger(value) && (value as number) >= 0 && (value as number) <= MAX_SAFE ? (value as number) : null;
  }

  private known(name: unknown, where: string): string {
    if (typeof name !== "string" || !this.capabilities.has(name))
      throw new PolicyError(`${where} names ${JSON.stringify(name)}, which is not a capability in this policy`);
    return name;
  }

  private budget(spec: unknown): Budget {
    if (!isObject(spec)) throw new PolicyError("a budget must be an object");
    only(spec, ["name", "on", "calls", "cost", "window_s"], "a budget");
    const name = text(spec.name, "budget name");
    if (!Array.isArray(spec.on) || !spec.on.length) throw new PolicyError(`budget ${name} covers no capability`);
    const budget: Budget = { name, on: spec.on.map((cap) => this.known(cap, `budget ${name}`)) };
    for (const key of ["calls", "cost", "window_s"] as const)
      if (spec[key] !== undefined && spec[key] !== null)
        budget[key] = count(spec[key], `budget ${name} ${key}`, key === "window_s" ? 1 : 0);
    if (budget.calls === undefined && budget.cost === undefined)
      throw new PolicyError(`budget ${name} sets neither calls nor cost`);
    return budget;
  }
}

/** Is this POSIX path inside `base`, once every `..` is worked out? Purely textual. */
function under(base: string, value: unknown): boolean {
  if (typeof value !== "string" || !value || value.startsWith("~") || value.includes("\\") || value.includes("\0")) return false;
  const path = value.startsWith("/") ? value : `${base}/${value}`;
  if (path.startsWith("/") !== base.startsWith("/")) return false;
  const walked: string[] = [];
  for (const part of path.split("/")) {
    if (part === "..") {
      if (walked.pop() === undefined) return false;
    } else if (part !== "" && part !== ".") walked.push(part);
  }
  return base
    .split("/")
    .filter((part) => part !== "" && part !== ".")
    .every((part, index) => walked[index] === part);
}

/** Is this an https URL to one of these hosts? Strict, because clients disagree about odd URLs. */
function host(allowed: string[], value: unknown): boolean {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: refusing control characters is the point
  if (typeof value !== "string" || !/^https:\/\/[!-~]*$/i.test(value) || value.includes("\\")) return false;
  const name = value.slice(8).split(/[/?#]/, 1)[0]!.toLowerCase().replace(/:443$/, "");
  return /^[a-z0-9.-]+$/.test(name) && allowed.includes(name);
}

const isNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const same = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);
const scalar = (value: unknown) => value === null || ["string", "number", "boolean"].includes(typeof value);

const CONSTRAINTS: Record<string, { holds: (want: never, value: unknown) => boolean; usable: (want: unknown) => boolean }> = {
  equals: { holds: (want: unknown, value) => same(want, value), usable: scalar },
  one_of: {
    holds: (want: unknown[], value) => want.some((item) => same(item, value)),
    usable: (want) => Array.isArray(want) && want.every(scalar),
  },
  min: { holds: (want: number, value) => isNumber(value) && value >= want, usable: isNumber },
  max: { holds: (want: number, value) => isNumber(value) && value <= want, usable: isNumber },
  max_length: { holds: (want: number, value) => typeof value === "string" && [...value].length <= want, usable: whole },
  under: { holds: under, usable: (want) => typeof want === "string" && want !== "" && !want.split("/").includes("..") },
  host: {
    holds: host,
    usable: (want) => Array.isArray(want) && want.every((name) => typeof name === "string" && /^[a-z0-9.-]+$/.test(name)),
  },
};

export function constraintHolds(spec: Constraint, args: Args, name: string): boolean {
  if (!Object.hasOwn(args, name) || args[name] === undefined) return spec.optional === true;
  return Object.entries(spec).every(([op, want]) => op === "optional" || CONSTRAINTS[op]!.holds(want as never, args[name]));
}

function capability(name: string, spec: unknown): Capability {
  text(name, "capability name");
  if (typeof spec === "string") return { name, risk: risk(spec), args: {}, cost: 0, approvals: 0 };
  if (!isObject(spec)) throw new PolicyError(`${name} must be a risk or an object`);
  only(spec, ["risk", "args", "cost", "approvals"], name);
  const args = spec.args ?? {};
  if (!isObject(args)) throw new PolicyError(`${name} args must be an object`);
  for (const [arg, constraint] of Object.entries(args)) {
    const where = `${name} argument ${arg}`;
    if (!isObject(constraint)) throw new PolicyError(`${where} must be an object`);
    only(constraint, [...Object.keys(CONSTRAINTS), "optional"], where);
    const ops = Object.entries(constraint);
    if (!ops.some(([op]) => op !== "optional")) throw new PolicyError(`${where} constrains nothing`);
    for (const [op, want] of ops)
      if (!(op === "optional" ? typeof want === "boolean" : CONSTRAINTS[op]!.usable(want)))
        throw new PolicyError(`${where} has a ${op} it can't use`);
  }
  let cost: number | string;
  if (isObject(spec.cost)) {
    only(spec.cost, ["arg"], `${name} cost`);
    cost = text(spec.cost.arg, `${name} cost argument`);
  } else cost = count(spec.cost ?? 0, `${name} cost`);
  return {
    name,
    risk: risk(spec.risk),
    args: args as Record<string, Constraint>,
    cost,
    approvals: count(spec.approvals ?? 0, `${name} approvals`),
  };
}

function risk(value: unknown): Risk {
  const found = typeof value === "string" ? RISKS.find((name) => name === value.toLowerCase()) : undefined;
  if (!found) throw new PolicyError(`risk must be read, write or destructive, not ${JSON.stringify(value) ?? "nothing"}`);
  return found;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function list(value: unknown): unknown[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new PolicyError("expected a list");
  return value;
}

function only(spec: Record<string, unknown>, known: string[], where: string): void {
  const unknown = Object.keys(spec)
    .filter((key) => !known.includes(key))
    .sort()[0];
  if (unknown !== undefined) throw new PolicyError(`${where} has a field this version doesn't know: ${unknown}`);
}

function text(value: unknown, where: string, empty = false): string {
  if (typeof value !== "string" || (!value && !empty)) throw new PolicyError(`${where} must be text`);
  return value;
}

function whole(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= 0 && (value as number) <= MAX_SAFE;
}

function count(value: unknown, where: string, least = 0): number {
  if (!whole(value) || value < least) throw new PolicyError(`${where} must be a whole number from ${least} up`);
  return value;
}
