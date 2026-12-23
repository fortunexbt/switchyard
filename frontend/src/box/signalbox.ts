// The box itself: one real interlocking, the trains standing for its calls, and the levers.
// Nothing here draws. diagram.ts and room.ts read this state, and every refusal they show came
// back from the engine.

import { Box, type Entry, type Refusal } from "../engine/box.ts";
import { fingerprint } from "../engine/canonical.ts";
import { type Claim, claimText } from "../engine/claims.ts";
import type { Call, Policy } from "../engine/policy.ts";
import { acceptedArguments, attemptOn, type Proof, type Step } from "../engine/prove.ts";
import { type Attack, won } from "./attacks.ts";
import { type Plan, planTracks } from "./plan.ts";

export type Train = {
  id: number;
  request: Call;
  load: string;
  state: "held" | "running" | "leaving" | "refused";
  call: number | null;
  code: string;
  /** Progress along its road, 0 at the signal and 1 at the far end. */
  at: number;
  seconds: number;
  /** How long a running call takes, or null if a script says when it ends. */
  length: number | null;
  revoked: boolean;
};
export type Lever = { name: string; at: number; speed: number; rest: number; held: boolean; knock: number };
export type Tone = "plain" | "stopped" | "broken" | "safe";
export type Notice = { tone: Tone; title: string; text: string };
export type Sound = "throw" | "lock" | "admit" | "end" | "stop" | "approve";
export type Playing = {
  steps: Step[];
  next: number;
  done: boolean;
  /** What the gate answered to each step so far. */
  codes: string[];
  claim: number | null;
  attack: Attack | null;
  /** The claim holds, so this is the break its rules prevent. */
  attempt: boolean;
  refusedAt: number | null;
};

/** Where a lever meets the lock, and where it stands when its call was stopped but hasn't left. */
export const LOCKED = 0.17;
const BACKLOCKED = 0.55;
const STEP_SECONDS = 1.15;
const CALL_SECONDS = [3.5, 8] as const;

export class SignalBox {
  policy!: Policy;
  proofs: Proof[] = [];
  plan!: Plan;
  box!: Box;
  trains: Train[] = [];
  levers: Lever[] = [];
  stopLever: Lever = { name: "stop", at: 0, speed: 0, rest: 0, held: false, knock: 0 };
  playing: Playing | null = null;
  working = false;
  notice: Notice = { tone: "plain", title: "", text: "" };
  /** The claim whose break is on the track right now. */
  broken: Claim | null = null;
  /** Box time in milliseconds. The engine never sees another clock. */
  now = 0;
  instant = false;
  onChange: () => void = () => {};
  onSound: (sound: Sound) => void = () => {};
  private pause = 0;
  private nextId = 1;
  private readonly idle = new Map<string, number>();
  private seed = 20_261_223;

  load(policy: Policy, proofs: Proof[]): void {
    const same = this.policy?.fingerprint === policy.fingerprint;
    this.policy = policy;
    this.proofs = proofs;
    if (!same) this.plan = planTracks(policy);
    this.clear();
    this.say("plain", "All quiet", "Pull a lever, or let the agents work.");
  }

  private clear(): void {
    this.now = 0;
    this.box = new Box(this.policy, () => this.now);
    this.trains = [];
    this.broken = null;
    this.playing = null;
    this.idle.clear();
    this.levers = this.plan.rows.map((name) => {
      const before = this.levers.find((lever) => lever.name === name);
      return { name, at: before?.at ?? 0, speed: 0, rest: 0, held: false, knock: 0 };
    });
    this.stopLever.rest = 0;
  }

  // Playing a proof

  /** Run the shortest break. If the claim holds, run the attempt the rules turn away. */
  play(index: number, steps?: Step[]): void {
    const claim = this.policy.claims[index];
    const proof = this.proofs[index];
    if (!claim || !proof) return;
    const attempt = proof.holds;
    const script = steps ?? (attempt ? attemptOn(this.policy, claim) : proof.steps);
    this.begin({ steps: script, claim: index, attack: null, attempt });
    this.say(
      "plain",
      attempt ? "Trying to break it" : `Breaking it in ${count(script.length, "move")}`,
      attempt
        ? `These moves would break “${claimText(claim)}” if the rules weren’t there.`
        : `The claim is “${claimText(claim)}”.`,
    );
    this.runOn();
  }

  /** Run one of the attack scripts against this policy. */
  attack(attack: Attack): void {
    this.begin({ steps: attack.steps, claim: null, attack, attempt: false });
    this.say("plain", attack.name, attack.aim);
    this.runOn();
  }

  private begin(script: Pick<Playing, "steps" | "claim" | "attack" | "attempt">): void {
    this.working = false;
    this.clear();
    this.playing = { ...script, next: 0, done: false, codes: [], refusedAt: null };
    this.pause = 0.5;
  }

  private runOn(): void {
    if (this.instant) while (this.playing && !this.playing.done) this.step();
    this.onChange();
  }

  /** Make the next move of the script now. */
  step(): void {
    const { playing } = this;
    if (!playing || playing.done) return;
    const step = playing.steps[playing.next];
    if (!step) {
      this.finishScript(playing);
      return;
    }
    playing.next += 1;
    const code = this.perform(step);
    playing.codes.push(code);
    const turnedAway = step[0] === "request" && code !== "allowed";
    // A break may need people: its own script goes on to approve the call and make it again.
    const approvalsFollow = playing.steps.slice(playing.next).some(([op]) => op === "approve");
    if (playing.attempt && turnedAway && !(code === "held.approval" && approvalsFollow)) {
      playing.refusedAt = playing.next;
      this.finishScript(playing);
      return;
    }
    if (playing.next >= playing.steps.length) this.finishScript(playing);
    this.pause = STEP_SECONDS;
    this.onChange();
  }

  private finishScript(playing: Playing): void {
    playing.done = true;
    if (playing.attack) {
      const through = won(playing.attack, playing.codes);
      this.say(
        through ? "broken" : "safe",
        through ? "It got through" : "Refused",
        through ? playing.attack.through : playing.attack.stopped,
      );
      this.onChange();
      return;
    }
    const claim = this.policy.claims[playing.claim!]!;
    if (playing.attempt) {
      const reason = playing.refusedAt === null ? null : this.lastRefusal;
      if (reason)
        this.say("safe", `Refused at move ${playing.refusedAt}`, `${this.explain(reason)} ${this.reach(playing.claim!)}`);
      else this.say("safe", "It holds", this.reach(playing.claim!));
    } else {
      this.broken = claim;
      this.say("broken", `Broken in ${count(playing.steps.length, "move")}`, "The gate allowed every one of these.");
    }
    this.onChange();
  }

  /** What a passing search covered, in words. */
  reach(index: number): string {
    const proof = this.proofs[index]!;
    const positions = proof.states.toLocaleString("en-GB");
    return proof.exhausted
      ? `The search tried every order from ${count(proof.states, "position")} and ran out of new ones, with ${proof.trains} calls at once.`
      : `The search found no way through in ${proof.moves} moves and ${positions} positions. It did not run out of new ones.`;
  }

  private perform(step: Step): string {
    this.now = Math.max(this.now, step[1]);
    switch (step[0]) {
      case "request": {
        const call = step[2] as Call;
        // Only the very same call is the one that was waiting. A changed argument makes it a new one.
        const args = fingerprint(call.args);
        const waiting = this.trains.find(
          ({ state, request }) =>
            state === "held" &&
            request.agent === call.agent &&
            request.capability === call.capability &&
            fingerprint(request.args) === args,
        );
        return this.offer(waiting ?? this.arrive(call, null));
      }
      case "finish":
        return this.finish(this.trains.find((train) => train.call === step[2])!);
      case "approve":
        return this.approve(step[3], step[2]);
      case "revoke":
        this.revoke(step[2].call);
        return "revoked";
      case "stop":
        this.stop();
        return "stopped";
      case "reset":
        this.reset();
        return "reset";
      default:
        return "waited";
    }
  }

  // What the visitor and the agents do

  /** Would this lever come over? Asks a copy of the frame, so nothing is spent by looking. */
  free(name: string): boolean {
    const call = this.callFor(name);
    return this.core.fork().request(call, this.now).outcome === "clear";
  }

  /** The visitor pulls a lever right over: make the call its waiting train wants, or a new one. */
  pull(name: string): boolean {
    this.takeOver();
    const waiting = this.trains.find((train) => train.state === "held" && train.request.capability === name);
    const train = waiting ?? this.arrive(this.callFor(name), this.between(...CALL_SECONDS));
    train.length ??= this.between(...CALL_SECONDS);
    const cleared = this.offer(train) === "allowed";
    if (cleared)
      this.say("plain", `${name} is running`, `${train.request.agent}’s call was let in and its road is locked until it ends.`);
    else if (this.lastRefusal) this.say("stopped", `Lever ${this.number(name)} won’t move`, this.explain(this.lastRefusal));
    this.onChange();
    return cleared;
  }

  /** The visitor puts a lever back while its train is out: take the call's authority away. */
  putBack(name: string): void {
    this.takeOver();
    const running = this.trains.filter(
      (train) => train.state === "running" && train.request.capability === name && !train.revoked,
    );
    for (const train of running) this.revoke(train.call!);
    if (running.length)
      this.say(
        "stopped",
        `${name} is stopped`,
        "Its result will be withheld. The road stays locked until the train has really gone.",
      );
    this.onChange();
  }

  stop(): void {
    if (this.core.latched) return;
    this.box.stop();
    this.stopLever.rest = 1;
    for (const train of this.trains) if (train.state === "running") this.halt(train);
    this.onSound("stop");
    this.say(
      "stopped",
      "Everything is stopped",
      "Nothing new can start. Trains already out lose their authority and clear the line at their next checkpoint.",
    );
    this.onChange();
  }

  reset(): void {
    if (!this.core.latched) return;
    this.box.reset();
    this.stopLever.rest = 0;
    this.onSound("throw");
    this.say(
      "plain",
      "Open again",
      "New calls may start. Calls that were stopped never get their authority back, and spent budgets stay spent.",
    );
    this.onChange();
  }

  approve(person: string, ticket?: string): string {
    const waiting = ticket ?? this.wantsApproval(person);
    if (!waiting) {
      this.say("plain", "Nothing is waiting for approval", `${person} can only approve a call that is standing at its signal.`);
      this.onChange();
      return "denied.ticket";
    }
    const { code } = this.box.approve(waiting, person);
    this.onSound("approve");
    if (!this.playing) {
      const have = this.core.approvals(waiting).length;
      const train = this.trains.find((item) => item.state === "held" && this.ticketOf(item) === waiting);
      const need = train ? this.policy.capabilities.get(train.request.capability)!.approvals : 0;
      this.say(
        "plain",
        `${person} approves`,
        have >= need
          ? "That is enough people. The call may go."
          : `${count(need - have, "more person", "more people")} must agree.`,
      );
      if (train && have >= need) this.offer(train);
    }
    this.onChange();
    return code;
  }

  /** The ticket this person's plunger would approve, if any. */
  wantsApproval(person: string): string | null {
    for (const ticket of this.core.tickets.values())
      if (ticket.agent !== person && !this.core.approvals(ticket.ticket).includes(person)) return ticket.ticket;
    return null;
  }

  /** Let every agent in the policy make calls on its own, or stop doing so. */
  work(on: boolean): void {
    if (on) {
      if (this.playing || this.broken) this.clear();
      for (const [index, agent] of this.agents().entries()) this.idle.set(agent, 0.2 + index * 0.7);
      this.say("plain", "Agents are working", "Each train is a simulated tool call. Pull a lever yourself, or stop everything.");
    } else if (this.working)
      this.say("plain", "No new calls", "The trains that are out will finish. Pull any lever to make a call yourself.");
    this.working = on;
    this.onChange();
  }

  // Time

  /** Move the world on by `dt` seconds. Returns whether anything is still moving. */
  tick(dt: number): boolean {
    let moving = this.swing(dt);
    const { playing } = this;
    if (playing) {
      if (!playing.done) {
        moving = true;
        this.pause -= dt;
        if (this.pause <= 0) this.step();
      }
    } else if (this.trains.length || this.working) {
      this.now += Math.round(dt * 1000);
      moving = true;
    }
    for (const train of this.trains) {
      train.seconds += dt;
      if (train.state === "running") {
        const out = train.length ?? 4;
        const goal = train.length === null ? 0.72 : 1;
        const before = train.at;
        if (train.length === null) train.at += (goal - train.at) * (1 - Math.exp(-dt * 1.4));
        else train.at = Math.min(1, train.at + dt / out);
        if (Math.abs(train.at - before) > 1e-4) moving = true;
        // A stopped call ends at its next checkpoint, which here comes a second later.
        if (train.length !== null && (train.revoked ? train.seconds > 1.1 : train.at >= 1)) this.finish(train);
      } else if (train.state === "leaving" || train.state === "refused") moving = true;
    }
    const before = this.trains.length;
    this.trains = this.trains.filter(
      (train) =>
        !(train.state === "leaving" && train.seconds > 0.7) &&
        !(train.state === "refused" && train.seconds > (playing ? 1e9 : 2.6)),
    );
    if (this.trains.length !== before) this.onChange();
    if (this.working && !this.core.latched) this.sendAgents(dt);
    return moving;
  }

  private sendAgents(dt: number): void {
    for (const [agent, wait] of this.idle) {
      if (wait > dt) {
        this.idle.set(agent, wait - dt);
        continue;
      }
      this.idle.set(agent, this.between(1.6, 4.2));
      if (this.trains.some((train) => train.request.agent === agent && train.state === "held")) continue;
      const may = this.policy.agents?.get(agent) ?? this.plan.rows;
      const name = may[Math.floor(this.random() * may.length)];
      if (!name || this.trains.filter((train) => train.request.capability === name).length > 1) continue;
      this.offer(this.arrive({ ...this.callFor(name), agent }, this.between(...CALL_SECONDS)));
      this.onChange();
    }
  }

  // Trains

  lastRefusal: Refusal | null = null;

  private arrive(request: Call, length: number | null): Train {
    const cost = this.policy.capabilities.get(request.capability)?.cost;
    const load = typeof cost === "string" && request.args[cost] !== undefined ? String(request.args[cost]) : "";
    const train: Train = {
      id: this.nextId,
      request,
      load,
      state: "held",
      call: null,
      code: "",
      at: 0,
      seconds: 0,
      length,
      revoked: false,
    };
    this.nextId += 1;
    this.trains.push(train);
    return train;
  }

  /** Put a train to the gate. Every train that runs got in through here. */
  private offer(train: Train): string {
    const got = this.box.request(train.request, train.code || undefined);
    const lever = this.lever(train.request.capability);
    train.code = got.code;
    this.lastRefusal = got.outcome === "clear" ? null : got;
    if (got.outcome === "clear") {
      train.state = "running";
      train.call = got.call;
      train.seconds = 0;
      if (lever) lever.rest = 1;
      this.onSound("admit");
      this.onSound("throw");
    } else {
      if (got.outcome === "refuse") {
        train.state = "refused";
        train.seconds = 0;
      }
      if (lever && lever.rest === 0) this.knock(lever);
    }
    return got.code;
  }

  private finish(train: Train): string {
    const { code } = this.box.finish(train.call!);
    train.state = "leaving";
    train.seconds = 0;
    const { capability } = train.request;
    const lever = this.lever(capability);
    if (lever && !this.trains.some((other) => other.state === "running" && other.request.capability === capability))
      lever.rest = 0;
    this.onSound("end");
    // The line has changed, so everyone standing at a signal tries again.
    if (!this.playing)
      for (const other of this.trains) if (other.state === "held" && other.code === "held.conflict") this.offer(other);
    this.onChange();
    return code;
  }

  private revoke(call: number): void {
    this.box.revoke({ call });
    const train = this.trains.find((item) => item.call === call);
    if (train) this.halt(train);
    this.onSound("lock");
  }

  private halt(train: Train): void {
    train.revoked = true;
    train.seconds = 0;
    const lever = this.lever(train.request.capability);
    if (lever) lever.rest = BACKLOCKED;
  }

  /** The visitor touched something, so the script is over and the box is theirs. */
  private takeOver(): void {
    if (!this.playing) return;
    this.playing = null;
    this.broken = null;
    for (const train of this.trains) train.length ??= this.between(...CALL_SECONDS);
  }

  // Levers

  lever(name: string): Lever | undefined {
    return this.levers.find((lever) => lever.name === name);
  }

  number(name: string): number {
    return this.plan.rows.indexOf(name) + 1;
  }

  /** Throw a lever against its lock: it moves a little, stops dead and comes back. */
  knock(lever: Lever): void {
    lever.knock = 1;
    if (!lever.held) lever.speed = 5.5;
    this.onSound("lock");
  }

  private swing(dt: number): boolean {
    let moving = false;
    for (const lever of [...this.levers, this.stopLever]) {
      lever.knock = Math.max(0, lever.knock - dt * 1.6);
      if (lever.held) {
        moving = true;
        continue;
      }
      if (this.instant) {
        lever.at = lever.rest;
        lever.speed = 0;
        continue;
      }
      // A heavy arm on a stiff catch: slow to start, quick through the middle, a small bounce.
      const steps = Math.max(1, Math.ceil(dt / 0.008));
      for (let i = 0; i < steps; i += 1) {
        const h = dt / steps;
        lever.speed += ((lever.rest - lever.at) * 130 - lever.speed * 15) * h;
        lever.at += lever.speed * h;
        const stop = lever.rest === 0 && lever.knock > 0 ? LOCKED : 1.02;
        if (lever.at > stop) {
          lever.at = stop;
          lever.speed *= -0.32;
        } else if (lever.at < 0) {
          lever.at = 0;
          lever.speed *= -0.25;
        }
      }
      if (Math.abs(lever.rest - lever.at) > 0.001 || Math.abs(lever.speed) > 0.01) moving = true;
      else {
        lever.at = lever.rest;
        lever.speed = 0;
      }
    }
    return moving;
  }

  // Words

  explain(refusal: Refusal): string {
    const { code, blockers, retryAfter, ticket } = refusal;
    if (code === "held.conflict") {
      const names = [...new Set(blockers.map((call) => this.box.calls.get(call)!.capability))];
      const levers = names.map((name) => `lever ${this.number(name)}, ${name},`).join(" and ");
      return `It is locked by ${levers} until ${names.length > 1 ? "those calls have" : "that call has"} ended.`;
    }
    if (code === "held.approval") {
      const waiting = this.trains.find((train) => this.ticketOf(train) === ticket);
      const need = waiting ? this.policy.capabilities.get(waiting.request.capability)!.approvals : 1;
      const left = need - this.core.approvals(ticket!).length;
      return `It needs ${count(left, "more person", "more people")} to approve this exact call. Press the plungers.`;
    }
    if (code.startsWith("denied.budget."))
      return `The budget “${code.slice(14)}” has no room${retryAfter === null ? "." : ` for another ${Math.ceil(retryAfter / 1000)} s.`}`;
    if (code.startsWith("denied.arg.")) return `The policy doesn’t accept that value for ${code.slice(11)}.`;
    return (
      {
        "denied.stop-active": "Everything is stopped. Put the stop lever back first.",
        "denied.capability": "The policy doesn’t name that capability, so nothing can run it.",
        "denied.agent": "That agent isn’t allowed to use it.",
        "denied.risk": "The tool says it does more than the policy allows.",
        "denied.cost": "The cost isn’t a whole number from zero up.",
        "denied.sequence": "This agent has already run something that locks it.",
        "denied.revoked": "It has been revoked.",
      }[code] ?? `The gate answered ${code}.`
    );
  }

  private say(tone: Tone, title: string, text: string): void {
    this.notice = { tone, title, text };
  }

  // Bits

  get core() {
    return this.box.core;
  }

  get ledger(): Entry[] {
    return this.box.ledger;
  }

  ticketOf({ request }: Train): string | null {
    const args = fingerprint(request.args);
    for (const { ticket, agent, capability, args: asked } of this.core.tickets.values())
      if (agent === request.agent && capability === request.capability && asked === args) return ticket;
    return null;
  }

  private agents(): string[] {
    return this.policy.agents ? [...this.policy.agents.keys()] : ["agent-1", "agent-2", "agent-3"];
  }

  private callFor(name: string): Call {
    const cap = this.policy.capabilities.get(name)!;
    const agent = this.agents().find((item) => !this.policy.agents || this.policy.agents.get(item)!.includes(name)) ?? "you";
    const args = { ...(acceptedArguments(cap) ?? {}) };
    if (typeof cap.cost === "string") {
      const spec = cap.args[cap.cost] ?? {};
      const least = Number(spec.min ?? 1);
      const most = Number(spec.max ?? least + 100);
      args[cap.cost] = Math.round(least + (most - least) * (0.3 + 0.7 * this.random()));
    }
    return { tool: name, capability: name, risk: cap.risk, args, agent };
  }

  private random(): number {
    this.seed = (this.seed * 1_103_515_245 + 12_345) % 2_147_483_648;
    return this.seed / 2_147_483_648;
  }

  private between(low: number, high: number): number {
    return low + (high - low) * this.random();
  }
}

export function count(number: number, one: string, many = `${one}s`): string {
  return `${number.toLocaleString("en-GB")} ${number === 1 ? one : many}`;
}
