// Runs the search off the main thread, so a large policy never freezes the page.

import { Policy } from "../engine/policy.ts";
import { type Proof, prove } from "../engine/prove.ts";

export const BOUND = { moves: 16, trains: 3, maxStates: 60_000 };
export type Answer = { ask: number; index: number; proof: Proof; ms: number };

self.onmessage = ({ data }: MessageEvent<{ ask: number; document: unknown }>) => {
  const policy = new Policy(data.document as ConstructorParameters<typeof Policy>[0]);
  for (const [index, claim] of policy.claims.entries()) {
    const started = performance.now();
    const proof = prove(policy, claim, BOUND);
    self.postMessage({ ask: data.ask, index, proof, ms: performance.now() - started } satisfies Answer);
  }
};
