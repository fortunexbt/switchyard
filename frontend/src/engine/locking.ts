// The locking test, as guard/src/switchyard_guard/locking.py runs it: every order of starting,
// ending, revoking, stopping and resetting, up to a number of calls running at once.

import { Interlocking } from "./interlocking.ts";
import { Policy } from "./policy.ts";

export type LockingTest = { trains: number; states: number; moves: number; refusals: number; violations: string[] };
type State = { latched: boolean; routes: [capability: string, revoked: boolean][] };

export function lockingTest(policy: Policy, trains = 3, Machine: typeof Interlocking = Interlocking): LockingTest {
  const bare = new Policy({
    capabilities: Object.fromEntries([...policy.capabilities.values()].map((cap) => [cap.name, cap.risk])),
    conflicts: policy.conflicts,
  });
  const declared = new Set(policy.document().conflicts!.map((pair) => JSON.stringify(pair)));
  const clash = (a: string, b: string) => declared.has(JSON.stringify([a, b])) || declared.has(JSON.stringify([b, a]));
  const result: LockingTest = { trains, states: 0, moves: 0, refusals: 0, violations: [] };
  const bad = (message: string) => {
    if (!result.violations.includes(message)) result.violations.push(message);
  };

  const frame = ({ latched, routes }: State) => {
    const locking = new Machine(bare);
    locking.latched = latched;
    // Numbered below zero so they can't meet the numbers the machine gives out.
    for (const [index, [capability, revoked]] of routes.entries())
      locking.running.set(-1 - index, { call: -1 - index, agent: "test", capability, revoked: revoked ? "revoked" : null });
    return locking;
  };
  const read = (locking: Interlocking): State => ({
    latched: locking.latched,
    routes: [...locking.running.values()]
      .map((run): [string, boolean] => [run.capability, run.revoked !== null])
      .sort((a, b) => (a[0] === b[0] ? Number(a[1]) - Number(b[1]) : a[0] < b[0] ? -1 : 1)),
  });

  const start: State = { latched: false, routes: [] };
  const seen = new Set([JSON.stringify(start)]);
  const queue = [start];
  for (let state = queue.pop(); state; state = queue.pop()) {
    const after: State[] = [];
    for (const capability of bare.capabilities.keys()) {
      const locking = frame(state);
      const decision = locking.request({ tool: "test", capability, risk: "read", args: {}, agent: "test" }, 0, "");
      const conflicting = new Set(state.routes.map(([other]) => other).filter((other) => clash(capability, other)));
      result.moves += 1;
      if (decision.outcome === "clear") {
        if (state.latched) bad(`${capability} started while stopped`);
        for (const other of conflicting) bad(`${capability} started while ${other} was running`);
        after.push(read(locking));
      } else {
        result.refusals += 1;
        if (!state.latched && !conflicting.size) bad(`${capability} was refused with nothing in its way`);
      }
    }
    for (const index of state.routes.keys()) {
      const ended = frame(state);
      ended.release(-1 - index);
      const revoked = frame(state);
      revoked.revoke({ call: -1 - index });
      after.push(read(ended), read(revoked));
      result.moves += 2;
    }
    const locking = frame(state);
    if (state.latched) locking.reset();
    else locking.stop();
    after.push(read(locking));
    result.moves += 1;
    if (locking.latched && [...locking.running.values()].some((run) => run.revoked === null))
      bad("a call kept its authority through a stop");
    for (const next of after) {
      const key = JSON.stringify(next);
      if (next.routes.length > trains || seen.has(key)) continue;
      seen.add(key);
      queue.push(next);
    }
  }
  result.states = seen.size;
  return result;
}
