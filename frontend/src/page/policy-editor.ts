import release from "../../../policies/release-day.json";
import { planTracks } from "../box/plan.ts";
import { Policy, type PolicyDocument } from "../engine/policy.ts";
import { html } from "./claims.ts";
import { save } from "./register.ts";
import { writeLink } from "./share.ts";

const KINDS = {
  never_together: ["", "and", "never run together"],
  never_after: ["no agent runs", "after running", ""],
  never_more_than: ["", "and", "never pass a total of"],
  never_without: ["", "", "never runs without this many people"],
} as const;

/** The locking table, the limits and the file, all editing one policy. */
export function policyEditor(use: (policy: Policy, play?: number) => void) {
  const get = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
  const json = get<HTMLTextAreaElement>("json");
  let policy: Policy;
  let names: string[] = [];

  /** Try an edit. A policy that makes no sense is never put in the frame. */
  const change = (edit: (document: PolicyDocument) => void, problem = "problem", play?: number): boolean => {
    const document = structuredClone(policy.document());
    try {
      edit(document);
      const next = new Policy(document);
      get(problem).textContent = "";
      use(next, play);
      return true;
    } catch (error) {
      get(problem).textContent = `${(error as Error).message}.`;
      return false;
    }
  };

  const drawLocking = () => {
    const locked = (a: string, b: string) => policy.conflictsWith(a).has(b);
    const head = names.map((name, index) => `<th scope="col" title="${html(name)}">${index + 1}</th>`).join("");
    const rows = names.map((name, row) => {
      const cells = names
        .slice(0, row + 1)
        .map((other, column) => {
          const label = row === column ? `Let ${name} run once at a time` : `Lock ${name} against ${other}`;
          return `<td><button type="button" data-a="${row}" data-b="${column}" aria-pressed="${locked(name, other)}" aria-label="${html(label)}"></button></td>`;
        })
        .join("");
      const { approvals } = policy.capabilities.get(name)!;
      const needs = `<div class="stepper"><button type="button" data-approvals="${row}" data-by="-1" aria-label="Fewer approvals for ${html(name)}"${approvals ? "" : " disabled"}>−</button><output>${approvals}</output><button type="button" data-approvals="${row}" data-by="1" aria-label="More approvals for ${html(name)}"${approvals < policy.approvers.length ? "" : " disabled"}>+</button></div>`;
      return `<tr><th scope="row"><b>${row + 1}</b>${html(name)}</th>${cells}${row < names.length - 1 ? `<td class="none" colspan="${names.length - 1 - row}"></td>` : ""}<td class="needs">${needs}</td></tr>`;
    });
    get("locking").innerHTML =
      `<caption>Locking table. A filled square means the pair can’t run together.</caption><thead><tr><th scope="col">Lever</th>${head}<th scope="col" class="needs">Approvals</th></tr></thead><tbody>${rows.join("")}</tbody>`;
  };

  const drawLimits = () => {
    const budgets = policy.budgets
      .map((budget, index) => {
        const unit = budget.cost === undefined ? "calls" : "cost";
        const within = budget.window_s === undefined ? "in total" : `in any ${budget.window_s} s`;
        return `<li><label for="budget-${index}">${html(budget.on.join(" and "))}</label> <span>${unit === "cost" ? "may spend" : "may run"} <input id="budget-${index}" type="number" inputmode="numeric" min="0" step="1" value="${budget[unit]}" data-budget="${index}" data-unit="${unit}" /> ${unit === "cost" ? "" : "times "}${within}</span> <button type="button" data-drop-budget="${index}" aria-label="Remove the budget ${html(budget.name)}">Remove</button></li>`;
      })
      .join("");
    const sequences = policy.sequences
      .map(
        ([first, then], index) =>
          `<li><span>${html(then)} is locked for an agent that has run ${html(first)}</span> <button type="button" data-drop-sequence="${index}">Remove</button></li>`,
      )
      .join("");
    get("limits").innerHTML = `<h3>Limits</h3><ul>${budgets}${sequences}</ul>`;
  };

  const drawMaker = (kind: keyof typeof KINDS = "never_together") => {
    const pick = (id: string, chosen: number) =>
      `<select id="${id}" aria-label="Capability">${names.map((name, index) => `<option${index === chosen ? " selected" : ""}>${html(name)}</option>`).join("")}</select>`;
    const [before, between, after] = KINDS[kind];
    const kinds = {
      never_together: "Never together",
      never_after: "Never after",
      never_more_than: "Never more than",
      never_without: "Never without",
    };
    const pair = kind === "never_after" ? [pick("claim-b", 1), pick("claim-a", 0)] : [pick("claim-a", 0), pick("claim-b", 1)];
    get("sentence").innerHTML = `<select id="claim-kind" aria-label="Kind of claim">${Object.entries(kinds)
      .map(([value, text]) => `<option value="${value}"${value === kind ? " selected" : ""}>${text}</option>`)
      .join(
        "",
      )}</select> <span>${before}</span> ${pair[0]} ${kind === "never_without" ? "" : `<span>${between}</span> ${pair[1]}`} <span>${after}</span>${
      kind === "never_more_than"
        ? ' <input id="claim-limit" type="number" inputmode="numeric" min="0" value="500" aria-label="Limit" /> <span>in any 60 s</span>'
        : kind === "never_without"
          ? ' <input id="claim-limit" type="number" inputmode="numeric" min="1" value="1" aria-label="People" />'
          : ""
    }`;
  };

  get("locking").addEventListener("click", (event) => {
    const button = (event.target as HTMLElement).closest<HTMLElement>("button");
    if (!button) return;
    if (button.dataset.a) {
      const pair = [names[Number(button.dataset.a)]!, names[Number(button.dataset.b)]!];
      const id = button.getAttribute("aria-label");
      change((document) => {
        const same = (other: unknown) => JSON.stringify([...(other as string[])].sort()) === JSON.stringify([...pair].sort());
        const conflicts = document.conflicts ?? [];
        document.conflicts = conflicts.some(same) ? conflicts.filter((other) => !same(other)) : [...conflicts, pair];
      });
      refocus("locking", id);
    } else {
      const name = names[Number(button.dataset.approvals)]!;
      const id = button.getAttribute("aria-label");
      change((document) => {
        const cap = document.capabilities[name] as { approvals?: number };
        cap.approvals = (cap.approvals ?? 0) + Number(button.dataset.by);
      });
      refocus("locking", id);
    }
  });
  /** Redrawing a table takes the focus with it, so give it back. */
  const refocus = (id: string, label: string | null) => {
    const next = [...get(id).querySelectorAll<HTMLElement>("button")].find((item) => item.getAttribute("aria-label") === label);
    next?.focus({ preventScroll: true });
  };

  get("limits").addEventListener("change", (event) => {
    const { dataset, valueAsNumber } = event.target as HTMLInputElement;
    change((document) => {
      (document.budgets![Number(dataset.budget)] as Record<string, unknown>)[dataset.unit!] = valueAsNumber;
    });
  });
  get("limits").addEventListener("click", (event) => {
    const { dropBudget, dropSequence } = (event.target as HTMLElement).dataset;
    if (dropBudget) change((document) => document.budgets!.splice(Number(dropBudget), 1));
    if (dropSequence) change((document) => document.sequences!.splice(Number(dropSequence), 1));
  });
  get("maker").addEventListener("change", (event) => {
    const { id, value } = event.target as HTMLSelectElement;
    if (id === "claim-kind") {
      drawMaker(value as keyof typeof KINDS);
      get("claim-kind").focus();
    }
  });
  get("maker").addEventListener("submit", (event) => {
    event.preventDefault();
    const value = (id: string) => (document.getElementById(id) as HTMLInputElement | null)?.value ?? "";
    const [a, b, limit] = [value("claim-a"), value("claim-b"), Number(value("claim-limit"))];
    const claim = {
      never_together: { never_together: [a, b] },
      never_after: { never_after: { first: a, then: b } },
      never_more_than: { never_more_than: { cost: limit, on: [a, b], within_s: 60 } },
      never_without: { never_without: { capability: a, people: limit } },
    }[value("claim-kind")]!;
    if (change((document) => (document.claims = [...(document.claims ?? []), claim]), "maker-problem", policy.claims.length))
      document.querySelector(".box")!.scrollIntoView({ block: "start" });
  });
  get("use").addEventListener("click", () => {
    try {
      const next = new Policy(JSON.parse(json.value));
      get("problem").textContent = "";
      use(next);
      document.querySelector(".box")!.scrollIntoView({ block: "start" });
    } catch (error) {
      const text = (error as Error).message;
      get("problem").textContent = error instanceof SyntaxError ? `That isn’t valid JSON. ${text}` : `${text}.`;
    }
  });
  get("share").addEventListener("click", async () => {
    const link = writeLink(policy);
    history.replaceState(null, "", link);
    try {
      await navigator.clipboard.writeText(link);
      get("share").textContent = "Link copied";
    } catch {
      get("share").textContent = "The link is in the address bar";
    }
    setTimeout(() => (get("share").textContent = "Copy a link to this policy"), 2400);
  });
  get("save").addEventListener("click", () => save("policy.json", `${JSON.stringify(policy.document(), null, 2)}\n`));
  get("original").addEventListener("click", () => {
    history.replaceState(null, "", location.pathname);
    use(new Policy(release as PolicyDocument));
  });

  return {
    draw(next: Policy) {
      policy = next;
      names = planTracks(policy).rows;
      drawLocking();
      drawLimits();
      drawMaker();
      json.value = JSON.stringify(policy.document(), null, 2);
      get("problem").textContent = "";
    },
  };
}
