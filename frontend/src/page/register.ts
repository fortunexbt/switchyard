import { count, type SignalBox } from "../box/signalbox.ts";
import type { Entry } from "../engine/box.ts";
import { audit, checkChain, parseLedger } from "../engine/verify.ts";
import { html } from "./claims.ts";

const SHOWN = 14;

/** The ledger as a page of the book, with the checks the command line runs. */
export function register(box: SignalBox) {
  const get = (id: string) => document.getElementById(id)!;
  let changed: number | null = null;
  let length = -1;
  let owner: unknown = null;
  let visible = false;

  /** The entries, with one amended if the visitor has been at the book. */
  const entries = (): Entry[] =>
    changed === null
      ? box.ledger
      : box.ledger.map((entry) => (entry.seq === changed ? { ...entry, code: "allowed", cost: 1 } : entry));

  const say = (rows: readonly Entry[], from: string, withPolicy: boolean) => {
    const broken = checkChain(rows);
    const findings = broken ? [broken] : withPolicy ? audit(rows, box.policy) : [];
    const [first] = findings;
    get("check").className = `check ${first ? "broken" : "holds"}`;
    get("check").textContent = first
      ? first.code.startsWith("chain")
        ? `${from}: entry ${first.seq} ${first.detail}.`
        : `${from}: the chain is intact, but entry ${first.seq} breaks a claim. ${first.detail[0]!.toUpperCase()}${first.detail.slice(1)}.`
      : `${from}: ${count(rows.length, "entry", "entries")}, chain intact${withPolicy ? ", and every decision follows the policy" : ""}.`;
  };

  // Checking hashes every entry again, so it waits until the book is in view.
  new IntersectionObserver(([entry]) => {
    visible = entry!.isIntersecting;
    draw();
  }).observe(get("register"));

  const draw = (force = false) => {
    if (!visible) return;
    if (owner !== box.box) {
      owner = box.box;
      changed = null;
      length = -1;
    }
    if (!force && length === box.ledger.length) return;
    length = box.ledger.length;
    const rows = entries();
    get("entries").innerHTML = rows
      .slice(-SHOWN)
      .map(
        (entry) =>
          `<tr class="${entry.event}${entry.seq === changed ? " changed" : ""}"><td>${entry.seq}</td><td>${(entry.at_ms / 1000).toFixed(1)} s</td><td>${entry.event}</td><td>${html(entry.agent ?? "")}</td><td>${html(entry.capability ?? "")}</td><td>${html(entry.code)}</td><td>${entry.hash.slice(0, 10)}</td></tr>`,
      )
      .join("");
    get("mend").hidden = changed === null;
    say(rows, "This ledger", true);
  };

  get("tamper").addEventListener("click", () => {
    const { ledger } = box;
    const target = ledger.findLast((entry) => entry.event === "hold" || entry.event === "refuse") ?? ledger.at(-1)!;
    changed = target.seq;
    draw(true);
  });
  get("mend").addEventListener("click", () => {
    changed = null;
    draw(true);
  });
  get("download").addEventListener("click", () =>
    save(
      "ledger.jsonl",
      `${entries()
        .map((entry) => JSON.stringify(entry))
        .join("\n")}\n`,
    ),
  );
  get("file").addEventListener("change", async (event) => {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;
    try {
      say(parseLedger(await file.text()), file.name, false);
    } catch (error) {
      get("check").className = "check broken";
      get("check").textContent = `${file.name}: ${(error as Error).message}.`;
    }
    input.value = "";
  });
  return { draw };
}

export function save(name: string, text: string): void {
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob([text], { type: "application/octet-stream" }));
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}
