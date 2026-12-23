// Works out the first screen at build time, so the page arrives with a real result in it.
// The browser searches again as soon as the policy changes.

import { claimText } from "../engine/claims.ts";
import { Policy, type PolicyDocument } from "../engine/policy.ts";
import { type Proof, prove } from "../engine/prove.ts";
import { claimRow } from "./claims.ts";

export function firstScreen(document: PolicyDocument): { claims: string; proofs: Proof[] } {
  const policy = new Policy(document);
  const proofs = policy.claims.map((claim) => prove(policy, claim));
  return { claims: proofs.map((proof, index) => claimRow(index, claimText(policy.claims[index]!), proof)).join(""), proofs };
}
