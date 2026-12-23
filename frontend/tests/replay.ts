// Drives the TypeScript engine through a script written for the Python one. Run on its own it
// reads {traces, values} on stdin and answers on stdout, for guard/tests/test_vectors.py.

import { Box } from "../src/engine/box.ts";
import { canonicalJson } from "../src/engine/canonical.ts";
import { Policy } from "../src/engine/policy.ts";
import { audit } from "../src/engine/verify.ts";

// biome-ignore lint/suspicious/noExplicitAny: scripts are plain JSON
export type Trace = { policy: any; steps: any[][] };

export function replay({ policy, steps }: Trace) {
  let now = 0;
  const box = new Box(new Policy(policy), () => now);
  const answers = steps.map(([op, at, first, second]) => {
    now = at;
    switch (op) {
      case "request": {
        const got = box.request(first);
        if (got.outcome === "clear") return { code: got.code, call: got.call };
        const { code, ticket, blockers, retryAfter, checks } = got;
        return { code, ticket, blockers, retry_after: retryAfter, checks: checks.map((check) => [check.code, check.passed]) };
      }
      case "finish":
        return box.calls.has(first) ? box.finish(first, "completed", second).code : null;
      case "approve":
        return box.approve(first, second).code;
      case "revoke":
        return box.revoke(first).code;
      case "restore":
        return box.restore(first).code;
      case "stop":
        return box.stop().code;
      default:
        return box.reset().code;
    }
  });
  return { answers, ledger: box.ledger, findings: audit(box.ledger, box.policy) };
}

if (import.meta.main) {
  let input = "";
  for await (const chunk of process.stdin) input += chunk;
  const { traces = [], values = [] } = JSON.parse(input);
  process.stdout.write(JSON.stringify({ traces: traces.map(replay), values: values.map(canonicalJson) }));
}
