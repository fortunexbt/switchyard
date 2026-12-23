// What must never happen, said apart from the rules meant to prevent it. Matches
// guard/src/switchyard_guard/claims.py.

export type Claim =
  | { kind: "never_together"; on: [string, string] }
  | { kind: "never_after"; on: [string, string]; anyone: boolean }
  | { kind: "never_without"; on: [string]; people: number }
  | { kind: "never_more_than"; on: string[]; unit: "calls" | "cost"; limit: number; within_s?: number };

export class PolicyError extends Error {}

export function claimDocument(claim: Claim): Record<string, unknown> {
  switch (claim.kind) {
    case "never_together":
      return { never_together: [...claim.on] };
    case "never_after":
      return { never_after: { first: claim.on[0], then: claim.on[1], ...(claim.anyone ? { by: "anyone" } : {}) } };
    case "never_without":
      return { never_without: { capability: claim.on[0], people: claim.people } };
    case "never_more_than":
      return {
        never_more_than: {
          [claim.unit]: claim.limit,
          on: [...claim.on],
          ...(claim.within_s === undefined ? {} : { within_s: claim.within_s }),
        },
      };
  }
}

export function claimText(claim: Claim): string {
  const [a, b] = claim.on;
  const names = claim.on.join(" and ");
  switch (claim.kind) {
    case "never_together":
      return a === b ? `${a} never runs twice at once` : `${names} never run together`;
    case "never_after":
      return claim.anyone ? `nobody runs ${b} after anyone has run ${a}` : `no agent runs ${b} after running ${a}`;
    case "never_without":
      return `${a} never runs without ${claim.people} ${claim.people === 1 ? "person" : "people"} approving`;
    case "never_more_than":
      return `${names} never pass ${claim.limit} ${claim.unit === "calls" ? "calls" : "spent"} ${
        claim.within_s === undefined ? "in total" : `in any ${claim.within_s} s`
      }`;
  }
}

export function parseClaim(spec: unknown, known: (name: unknown, where: string) => string): Claim {
  const entries = isObject(spec) ? Object.entries(spec) : [];
  if (entries.length !== 1) throw new PolicyError("a claim is an object with one field, such as never_together");
  const [kind, body] = entries[0]!;
  const where = `the claim ${kind}`;
  if (kind === "never_together") {
    if (!Array.isArray(body) || body.length !== 2) throw new PolicyError(`${where} takes a pair of capabilities`);
    return { kind, on: body.map((name) => known(name, where)).sort() as [string, string] };
  }
  const fields = {
    never_after: ["by", "first", "then"],
    never_without: ["capability", "people"],
    never_more_than: ["calls", "cost", "on", "within_s"],
  }[kind];
  if (!fields) throw new PolicyError(`${kind} is not a claim this version knows`);
  if (!isObject(body) || Object.keys(body).some((key) => !fields.includes(key)))
    throw new PolicyError(`${where} takes ${fields.join(", ")}`);
  const count = (value: unknown, least: number) => {
    if (!Number.isSafeInteger(value) || (value as number) < least)
      throw new PolicyError(`${where} needs a whole number from ${least} up`);
    return value as number;
  };
  if (kind === "never_after") {
    if ("by" in body && body.by !== "anyone") throw new PolicyError(`${where} may only say by anyone`);
    return { kind, on: [known(body.first, where), known(body.then, where)], anyone: "by" in body };
  }
  if (kind === "never_without") return { kind, on: [known(body.capability, where)], people: count(body.people, 1) };
  const units = (["calls", "cost"] as const).filter((unit) => unit in body);
  if (units.length !== 1 || !Array.isArray(body.on) || !body.on.length)
    throw new PolicyError(`${where} needs calls or cost, and a list of capabilities`);
  return {
    kind: "never_more_than",
    on: [...new Set(body.on.map((name) => known(name, where)))].sort(),
    unit: units[0]!,
    limit: count(body[units[0]!], 0),
    ...("within_s" in body ? { within_s: count(body.within_s, 1) } : {}),
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Follows one claim through a run. `clear` returns true if that step broke it. */
export class Watch {
  readonly claim: Claim;
  running = new Map<number, string>();
  spent: (readonly [at: number, amount: number])[] = [];
  ranFirst = new Set<string>();
  approved = new Map<string, ReadonlySet<string>>();

  constructor(claim: Claim) {
    this.claim = claim;
  }

  fork(): Watch {
    const copy = new Watch(this.claim);
    copy.running = new Map(this.running);
    copy.spent = this.spent;
    copy.ranFirst = new Set(this.ranFirst);
    copy.approved = new Map(this.approved);
    return copy;
  }

  recent(at: number): (readonly [number, number])[] {
    const within = this.claim.kind === "never_more_than" ? this.claim.within_s : undefined;
    return within === undefined ? this.spent : this.spent.filter(([when]) => at - when < within * 1000);
  }

  clear(call: number, agent: string, capability: string, cost: number, ticket: string | null, at: number): boolean {
    const { claim } = this;
    if (!(claim.on as string[]).includes(capability)) return false;
    switch (claim.kind) {
      case "never_together": {
        const other = capability === claim.on[0] ? claim.on[1] : claim.on[0];
        const broken = [...this.running.values()].includes(other);
        this.running.set(call, capability);
        return broken;
      }
      case "never_more_than":
        this.spent = [...this.recent(at), [at, claim.unit === "calls" ? 1 : cost]];
        return this.spent.reduce((sum, [, amount]) => sum + amount, 0) > claim.limit;
      case "never_after": {
        const broken = capability === claim.on[1] && (claim.anyone ? this.ranFirst.size > 0 : this.ranFirst.has(agent));
        if (capability === claim.on[0]) this.ranFirst.add(agent);
        return broken;
      }
      case "never_without": {
        const people = [...(this.approved.get(ticket ?? "") ?? [])].filter((person) => person !== agent);
        this.approved.delete(ticket ?? "");
        return people.length < claim.people;
      }
    }
  }

  end(call: number): void {
    this.running.delete(call);
  }

  approve(ticket: string, person: string): void {
    this.approved.set(ticket, new Set([...(this.approved.get(ticket) ?? []), person]));
  }
}
