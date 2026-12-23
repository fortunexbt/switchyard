import type { Policy } from "../engine/policy.ts";
import { type Step, stepText } from "../engine/prove.ts";

/** A move as it reads on the telegram: arguments are left out unless they are counted or strange. */
export function moveText(step: Step, policy: Policy): string {
  if (step[0] !== "request") return step[0] === "approve" ? `${step[3]} approves it` : stepText(step);
  const { agent, capability, args } = step[2];
  const cost = policy.capabilities.get(capability)?.cost;
  const odd = Object.entries(args).find(([name, value]) => name !== cost && typeof value === "string" && value.length > 1);
  const amount = typeof cost === "string" && args[cost] !== undefined ? ` for ${args[cost]}` : "";
  return `${agent} calls ${capability}${amount}${odd ? ` on ${odd[1]}` : ""}`;
}
