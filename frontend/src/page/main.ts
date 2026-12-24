import release from "../../../policies/release-day.json";
import { ATTACKS, applies } from "../box/attacks.ts";
import { Diagram } from "../box/diagram.ts";
import { type Layout, Room } from "../box/room.ts";
import { LOCKED, SignalBox } from "../box/signalbox.ts";
import { Bells } from "../box/sound.ts";
import { claimText } from "../engine/claims.ts";
import { Policy, type PolicyDocument } from "../engine/policy.ts";
import { type Proof, repair } from "../engine/prove.ts";
import { attackTable } from "./attack-table.ts";
import { claimRow, html } from "./claims.ts";
import { moveText } from "./moves.ts";
import { policyEditor } from "./policy-editor.ts";
import type { Answer } from "./prover.ts";
import { register } from "./register.ts";
import { readLink } from "./share.ts";

/** What the search said about the release day policy when the page was built. */
declare const FIRST_PROOFS: Proof[];

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

const still = window.matchMedia("(prefers-reduced-motion: reduce)");
const box = new SignalBox();
const bells = new Bells();
const diagram = new Diagram($("diagram") as HTMLCanvasElement, box);
const book = register(box);
const attacks = attackTable(box, (attack) => {
  chosen = { tab: "tries", index: ATTACKS.indexOf(attack) };
  document.querySelector(".box")!.scrollIntoView({ block: "start" });
  box.attack(attack);
});
let room: Room | null = null;
let chosen: { tab: "claims" | "tries"; index: number } = { tab: "claims", index: 0 };
let ask = 0;
let searched = 0;

// Time. Nothing is drawn while nothing moves.

let running = 0;
let last = 0;
/** Main-thread milliseconds each frame took, for the measurements in the README. */
const work: number[] = [];

function frame(at: number): void {
  running = 0;
  const dt = Math.min((at - last) / 1000, 0.05);
  last = at;
  const started = performance.now();
  const moving = box.tick(dt);
  paint(at / 1000);
  work.push(performance.now() - started);
  if (work.length > 1200) work.shift();
  if (moving && onScreen) wake();
}

function wake(): void {
  if (running) return;
  if (performance.now() - last > 100) last = performance.now() - 16;
  running = requestAnimationFrame(frame);
}

let posed = "";
function paint(seconds: number): void {
  diagram.draw(seconds);
  // Levers move far less often than trains, so the frame is only drawn when one has.
  const pose = [...box.levers, box.stopLever]
    .map((lever) => `${lever.at.toFixed(4)},${lever.knock.toFixed(2)},${lever.held}`)
    .join();
  if (pose === posed) return;
  posed = pose;
  room?.draw();
}

let onScreen = true;
new IntersectionObserver(([entry]) => {
  onScreen = entry!.isIntersecting;
  if (onScreen) wake();
}).observe(document.querySelector(".box")!);

// The board

function drawBoard(): void {
  const { policy, proofs } = box;
  const claims = $("claims");
  claims.innerHTML = policy.claims
    .map((claim, index) => claimRow(index, claimText(claim), proofs[index], chosen.tab === "claims" && chosen.index === index))
    .join("");
  $("tries").innerHTML = ATTACKS.map((attack, index) => {
    const current = chosen.tab === "tries" && chosen.index === index ? ' aria-current="true"' : "";
    const off = applies(attack, policy) ? "" : " disabled";
    return `<li><button type="button" class="claim" data-attack="${index}"${current}${off}><b>${index + 1}</b><span>${html(attack.name)}</span></button></li>`;
  }).join("");
}

function draw(): void {
  const { notice, playing } = box;
  $("telegram").dataset.tone = notice.tone;
  if ($("verdict").textContent !== notice.title) $("verdict").textContent = notice.title;
  $("reason").textContent = notice.text;
  $("moves").innerHTML = playing
    ? playing.steps
        .map((step, index) => {
          const state = index < playing.next ? (playing.refusedAt === index + 1 ? "no" : "done") : "";
          return `<li class="${state}">${html(moveText(step, box.policy))}</li>`;
        })
        .join("")
    : "";
  $("moves").hidden = !playing;

  const claim = playing?.claim == null ? null : box.policy.claims[playing.claim]!;
  const mend = claim && playing!.done && !playing!.attempt ? repair(box.policy, claim) : null;
  const fix = $("fix");
  fix.hidden = !mend;
  if (mend) fix.textContent = mend.rule;
  $("again").hidden = !playing?.done;

  for (const [index, lever] of box.levers.entries()) {
    const button = $("levers").children[index] as HTMLElement;
    const out = box.trains.filter((train) => train.request.capability === lever.name && train.state === "running");
    const blocking = box.lastRefusal?.blockers.some((call) => out.some((train) => train.call === call)) ?? false;
    button.setAttribute("aria-pressed", String(out.length > 0));
    button.classList.toggle("blocking", blocking && notice.tone === "stopped");
  }
  $("levers").lastElementChild!.setAttribute("aria-pressed", String(box.core.latched));
  for (const plunger of $("people").children as HTMLCollectionOf<HTMLElement>)
    plunger.classList.toggle("wanted", box.wantsApproval(plunger.dataset.person!) !== null);
  const working = $("work");
  working.setAttribute("aria-pressed", String(box.working));
  working.textContent = box.working ? "Hold new calls" : "Let the agents work";
  drawDials();
  $("diagram").setAttribute("aria-label", diagram.describe());
  book.draw();
}

box.onChange = () => {
  draw();
  wake();
};
box.onSound = (sound) => bells.play(sound);

// Budgets on the shelf

function drawDials(): void {
  const { policy } = box;
  $("dials").innerHTML = policy.budgets
    .map((budget) => {
      const rows = box.core.spendingOn(budget.name);
      const limit = budget.cost ?? budget.calls ?? 0;
      const used = budget.cost === undefined ? rows.length : rows.reduce((sum, [, cost]) => sum + cost, 0);
      const turn = -120 + 240 * Math.min(used / Math.max(limit, 1), 1);
      const ticks = [-120, -60, 0, 60, 120].map((at) => `<path d="M24 6v5" transform="rotate(${at} 24 24)"/>`).join("");
      return `<div class="dial"><svg viewBox="0 0 48 48" aria-hidden="true"><circle cx="24" cy="24" r="22.5"/><g>${ticks}</g><path class="hand" d="M24 28V9" transform="rotate(${turn} 24 24)"/><circle class="boss" cx="24" cy="24" r="3"/></svg><span>${html(budget.name)}<b>${used} of ${limit}</b></span></div>`;
    })
    .join("");
}

// Levers

function layLevers(): void {
  const { plan, policy } = box;
  $("levers").innerHTML = `${plan.rows
    .map((name, index) => {
      const { risk } = policy.capabilities.get(name)!;
      const [first, ...rest] = name.split(".");
      return `<button type="button" class="lever" data-lever="${html(name)}" aria-pressed="false" aria-label="Lever ${index + 1}, ${html(name)}"><span class="plate ${risk}"><b>${index + 1}</b><span>${html(first!)}${rest.length ? `<wbr>.${html(rest.join("."))}` : ""}</span></span></button>`;
    })
    .join(
      "",
    )}<button type="button" class="lever stop" data-lever="" aria-pressed="false" aria-label="Stop everything"><span class="plate stop"><span>Stop</span></span></button>`;
  $("people").innerHTML = policy.approvers
    .map(
      (person) =>
        `<button type="button" class="plunger" data-person="${html(person)}"><i></i><span>${html(person)}<small>approves</small></span></button>`,
    )
    .join("");
  measure();
}

function measure(): void {
  diagram.resize();
  const bay = $("bay").getBoundingClientRect();
  const centres = [...$("levers").children].map((button) => {
    const { left, width } = button.getBoundingClientRect();
    return left + width / 2 - bay.left;
  });
  const pitch = centres.length > 2 ? centres[1]! - centres[0]! : 60;
  const layout: Layout = {
    width: bay.width,
    height: bay.height,
    places: centres.slice(0, -1),
    stop: centres.at(-1)!,
    scale: Math.min(bay.height / 318, pitch / 46, 1.15),
  };
  room?.fit(layout);
  posed = "";
  wake();
}

/** A drag brings the lever with it, up to the lock. A tap throws it. */
function handleLevers(): void {
  const levers = $("levers");
  let hold: {
    button: HTMLElement;
    from: number;
    start: number;
    moved: boolean;
    name: string;
    free: boolean;
    struck: boolean;
  } | null = null;
  const leverOf = (name: string) => (name ? box.lever(name)! : box.stopLever);

  levers.addEventListener("pointerdown", (event) => {
    const button = (event.target as HTMLElement).closest<HTMLElement>(".lever");
    if (!button || event.button !== 0) return;
    const name = button.dataset.lever!;
    const lever = leverOf(name);
    button.setPointerCapture(event.pointerId);
    hold = {
      button,
      from: event.clientY,
      start: lever.at,
      moved: false,
      name,
      free: name ? box.free(name) : true,
      struck: false,
    };
  });
  levers.addEventListener("pointermove", (event) => {
    if (!hold) return;
    const lever = leverOf(hold.name);
    const by = (event.clientY - hold.from) / (room?.travel ?? 120);
    if (!hold.moved && Math.abs(event.clientY - hold.from) < 6) return;
    hold.moved = true;
    lever.held = true;
    let at = Math.min(Math.max(hold.start + by, 0), 1);
    if (lever.rest === 0 && !hold.free && at > LOCKED) {
      // It gives a little, as a real one does, and no more however hard it is pulled.
      at = LOCKED + 0.025 * (1 - Math.exp(-(at - LOCKED) * 3));
      if (!hold.struck) {
        hold.struck = true;
        box.pull(hold.name);
      }
    }
    lever.at = at;
    lever.speed = 0;
    wake();
  });
  const release = () => {
    if (!hold) return;
    const { name, moved, struck } = hold;
    const lever = leverOf(name);
    lever.held = false;
    hold = null;
    if (moved && !struck) {
      if (lever.rest === 0 && lever.at > 0.6) act(name);
      else if (lever.rest > 0 && lever.at < lever.rest - 0.4) act(name);
    }
    wake();
    if (moved) levers.dataset.dragged = "yes";
  };
  levers.addEventListener("pointerup", release);
  levers.addEventListener("pointercancel", release);
  levers.addEventListener("click", (event) => {
    const button = (event.target as HTMLElement).closest<HTMLElement>(".lever");
    const dragged = levers.dataset.dragged;
    delete levers.dataset.dragged;
    if (button && !dragged) act(button.dataset.lever!);
  });
}

function act(name: string): void {
  chosen = { ...chosen, index: -1 };
  drawBoard();
  if (!name && box.core.latched) box.reset();
  else if (!name) box.stop();
  else if (box.lever(name)!.rest > 0) box.putBack(name);
  else box.pull(name);
}

// The policy

const worker = new Worker(new URL("./prover.ts", import.meta.url), { type: "module" });
let play = 0;

/** Lay the track for a policy and search its claims again, then play the one asked for. */
function usePolicy(policy: Policy, then = -1): void {
  ask += 1;
  searched = 0;
  play = then;
  chosen = { tab: "claims", index: then };
  layPolicy(policy, []);
  worker.postMessage({ ask, document: policy.document() });
}

function layPolicy(policy: Policy, proofs: Proof[]): void {
  box.load(policy, proofs);
  diagram.relay();
  layLevers();
  drawBoard();
  editor.draw(policy);
  attacks.draw();
  draw();
}

worker.onmessage = ({ data }: MessageEvent<Answer>) => {
  if (data.ask !== ask) return;
  box.proofs[data.index] = data.proof;
  searched += 1;
  if (searched === box.policy.claims.length) {
    drawBoard();
    if (play < 0)
      play = Math.max(
        0,
        box.proofs.findIndex((proof) => !proof.holds),
      );
    if (!box.playing && box.policy.claims.length) choose(play);
  }
};

function choose(index: number): void {
  chosen = { tab: "claims", index };
  drawBoard();
  box.play(index);
}

const editor = policyEditor(usePolicy);

$("claims").addEventListener("click", (event) => {
  const row = (event.target as HTMLElement).closest<HTMLElement>("[data-claim]");
  if (row && box.proofs[Number(row.dataset.claim)]) choose(Number(row.dataset.claim));
});
$("tries").addEventListener("click", (event) => {
  const row = (event.target as HTMLElement).closest<HTMLElement>("[data-attack]");
  if (!row) return;
  chosen = { tab: "tries", index: Number(row.dataset.attack) };
  drawBoard();
  box.attack(ATTACKS[chosen.index]!);
});

const tabs = [$("tab-claims"), $("tab-tries")];
function show(tab: HTMLElement): void {
  for (const other of tabs) {
    other.setAttribute("aria-selected", String(other === tab));
    other.tabIndex = other === tab ? 0 : -1;
    $(other.getAttribute("aria-controls")!).hidden = other !== tab;
  }
}
for (const tab of tabs) {
  tab.addEventListener("click", () => show(tab));
  tab.addEventListener("keydown", (event) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    const other = tabs.find((item) => item !== tab)!;
    show(other);
    other.focus();
  });
}

$("fix").addEventListener("click", () => {
  const index = box.playing?.claim;
  if (index == null) return;
  const mended = repair(box.policy, box.policy.claims[index]!);
  if (mended) usePolicy(mended.policy, index);
});
$("again").addEventListener("click", () => {
  const { playing } = box;
  if (playing?.attack) box.attack(playing.attack);
  else if (playing?.claim != null) box.play(playing.claim);
});
$("people").addEventListener("click", (event) => {
  const person = (event.target as HTMLElement).closest<HTMLElement>("[data-person]")?.dataset.person;
  if (person) box.approve(person);
});
$("work").addEventListener("click", () => {
  chosen = { ...chosen, index: -1 };
  drawBoard();
  box.work(!box.working);
});
$("sound").addEventListener("click", async () => {
  const on = await bells.toggle();
  $("sound").setAttribute("aria-pressed", String(on));
  $("sound").textContent = on ? "Sound is on" : "Sound is off";
});

still.addEventListener("change", () => (box.instant = still.matches));
box.instant = still.matches;
new ResizeObserver(measure).observe($("bay"));
new ResizeObserver(measure).observe($("diagram"));

handleLevers();
const linked = readLink();
if (linked) usePolicy(linked);
else {
  // The page arrives with these claims searched, so the first train can leave at once.
  layPolicy(new Policy(release as PolicyDocument), FIRST_PROOFS);
  choose(FIRST_PROOFS.findIndex((proof) => !proof.holds));
}
window.addEventListener("hashchange", () => {
  const policy = readLink();
  if (policy) usePolicy(policy);
});

const iron = $("frame") as HTMLCanvasElement;

/** Stand the lever frame up. Without WebGL the plates still work as buttons, and the diagram shows everything. */
function raise(): void {
  try {
    room = new Room(iron, box);
  } catch {
    room = null;
  }
  document.documentElement.classList.toggle("no-webgl", !room);
  measure();
}
iron.addEventListener("webglcontextlost", (event) => {
  // Without this the browser never gives the context back.
  event.preventDefault();
  room = null;
  document.documentElement.classList.add("no-webgl");
});
iron.addEventListener("webglcontextrestored", raise);
// The numbers on the levers are painted in the page's own type.
document.fonts.ready.then(raise);

Object.assign(window, { switchyard: { box, work } });
