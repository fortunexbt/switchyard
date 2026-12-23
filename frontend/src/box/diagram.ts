// The illuminated diagram: enamel, black roads with lamps let into them, painted lengths where
// roads share a line. White lamps mean a road is set and locked. Red lamps are a train.

import { claimText } from "../engine/claims.ts";
import { type Area, along, lengthOf, type Point, road, stretch } from "./plan.ts";
import type { SignalBox, Train } from "./signalbox.ts";

const ENAMEL = "#f1f4f3";
const INK = "#15252d";
const FAINT = "#5b6d75";
const ROAD = "#20292e";
const RED = "#e5231b";
const WHITE = "#fffbe8";
const AMBER = "#ffb52b";
/** Each shared stretch gets its own colour, as track circuits do on a real diagram. */
const PAINT = ["#2b6fb8", "#c98a12", "#8d3f97", "#1b8a83", "#b8472f", "#6a7d1c"];

export class Diagram {
  private readonly context: CanvasRenderingContext2D;
  private readonly plate = document.createElement("canvas");
  private stale = true;
  private width = 0;
  private height = 0;
  private scale = 1;
  private area: Area = { left: 0, right: 0, top: 0, gap: 0 };
  /** Where the column of names ends and the train describers begin. */
  private names = 0;
  private roads = new Map<string, { points: Point[]; lamps: Point[] }>();

  private readonly canvas: HTMLCanvasElement;
  private readonly box: SignalBox;

  constructor(canvas: HTMLCanvasElement, box: SignalBox) {
    this.canvas = canvas;
    this.box = box;
    this.context = canvas.getContext("2d")!;
  }

  resize(): void {
    this.width = this.canvas.clientWidth;
    this.height = this.canvas.clientHeight;
    this.scale = Math.min(window.devicePixelRatio || 1, 2);
    for (const canvas of [this.canvas, this.plate]) {
      canvas.width = Math.round(this.width * this.scale);
      canvas.height = Math.round(this.height * this.scale);
    }
    this.stale = true;
  }

  /** The policy changed, so the track did. */
  relay(): void {
    this.stale = true;
  }

  private get small(): boolean {
    return this.width < 560;
  }

  private lay(): void {
    const { plan } = this.box;
    const { small } = this;
    const gap = (this.height - (small ? 24 : 40)) / plan.rows.length;
    const c = this.context;
    c.font = this.font(700);
    this.names = Math.max(...plan.rows.map((name, index) => c.measureText(`${index + 1}  ${name}`).width)) + (small ? 12 : 26);
    this.area = {
      left: this.names + (small ? 66 : 122),
      right: this.width - (small ? 12 : 104),
      top: gap / 2 + (small ? 12 : 20),
      gap,
    };
    this.roads.clear();
    for (const name of plan.rows) {
      const points = road(plan, name, this.area);
      const lamps = Math.max(8, Math.round(lengthOf(points) / (small ? 11 : 15)));
      this.roads.set(name, { points, lamps: Array.from({ length: lamps }, (_, i) => along(points, (i + 0.5) / lamps)) });
    }
    this.paint();
    this.stale = false;
  }

  /** Everything that doesn't change until the policy does. */
  private paint(): void {
    const c = this.plate.getContext("2d")!;
    const { plan, policy } = this.box;
    const { small, area } = this;
    const thick = small ? 7 : 10;
    c.setTransform(this.scale, 0, 0, this.scale, 0, 0);
    c.fillStyle = ENAMEL;
    c.fillRect(0, 0, this.width, this.height);
    c.lineJoin = "round";
    const line = (points: Point[], width: number, colour: string) => {
      c.lineWidth = width;
      c.strokeStyle = colour;
      c.beginPath();
      for (const [index, { x, y }] of points.entries()) index ? c.lineTo(x, y) : c.moveTo(x, y);
      c.stroke();
    };
    // An enamel edge round each road, so one that only passes over another reads as a bridge.
    for (const { points } of this.roads.values()) {
      line(points, thick + 7, ENAMEL);
      line(points, thick, ROAD);
    }
    for (const [index, shared] of plan.shared.entries()) {
      const [from, to] = stretch(plan, shared, area);
      line([from, to], thick + 5, PAINT[index % PAINT.length]!);
    }
    for (const [index, name] of plan.rows.entries()) {
      const y = area.top + index * area.gap;
      const cap = policy.capabilities.get(name)!;
      line(
        [
          { x: area.right, y: y - 7 },
          { x: area.right, y: y + 7 },
        ],
        4,
        ROAD,
      );
      c.textBaseline = "middle";
      c.font = this.font(700);
      c.fillStyle = INK;
      c.fillText(`${index + 1}  ${name}`, small ? 6 : 16, y + 1);
      if (small) continue;
      const notes = [
        cap.approvals ? `${cap.approvals} ${cap.approvals === 1 ? "person" : "people"}` : "",
        ...policy.sequences.filter(([, then]) => then === name).map(([first]) => `after ${plan.rows.indexOf(first) + 1}: no`),
      ].filter(Boolean);
      c.font = this.font(400);
      c.fillStyle = FAINT;
      c.fillText(notes.join(", "), area.right + 14, y + 1);
    }
  }

  private font(weight: number): string {
    return `${weight} ${this.small ? 11.5 : 15}px Cabin, sans-serif`;
  }

  draw(seconds: number): void {
    if (!this.width) return;
    if (this.stale) this.lay();
    const c = this.context;
    c.setTransform(1, 0, 0, 1, 0, 0);
    c.drawImage(this.plate, 0, 0);
    c.setTransform(this.scale, 0, 0, this.scale, 0, 0);
    const { plan, trains } = this.box;
    const { small, area } = this;
    const size = small ? 2 : 2.9;

    const lit: { at: Point; red: boolean }[] = [];
    for (const [name, { lamps }] of this.roads) {
      const out = trains.filter((train) => train.request.capability === name && train.state === "running");
      const span = Math.max(3, Math.round(lamps.length * 0.13));
      for (const [index, at] of lamps.entries()) {
        const red = out.some((train) => {
          const head = Math.round(train.at * (lamps.length - 1));
          return index <= head && index > head - span;
        });
        if (red || out.length) lit.push({ at, red });
        else dot(c, at, size, "#4a565c");
      }
    }
    // Red over white: where two roads share a stretch, the train is what matters.
    for (const lamp of lit.sort((a, b) => Number(a.red) - Number(b.red))) {
      c.shadowColor = lamp.red ? RED : "#ffe9a0";
      c.shadowBlur = (lamp.red ? 9 : 5) * this.scale;
      dot(c, lamp.at, lamp.red ? size + 0.9 : size, lamp.red ? RED : WHITE);
    }
    c.shadowBlur = 0;

    for (const [index, name] of plan.rows.entries()) {
      const y = area.top + index * area.gap;
      const here = trains.filter((train) => train.request.capability === name && train.state !== "leaving");
      this.signal(
        area.left - (small ? 7 : 12),
        y,
        here.some((train) => train.state === "running" && !train.revoked),
        here,
        seconds,
      );
      this.describer(y, here.at(-1), seconds);
    }
    for (const train of trains) if (train.load && train.state === "running") this.load(train);
    this.verdict(seconds);
  }

  private signal(x: number, y: number, clear: boolean, here: Train[], seconds: number): void {
    const c = this.context;
    const r = this.small ? 4.4 : 6;
    const refused = here.some((train) => (train.state === "refused" || train.state === "held") && train.seconds < 1.2);
    c.fillStyle = "#10181c";
    c.beginPath();
    c.arc(x, y, r + 2.6, 0, 7);
    c.fill();
    const colour = clear ? "#28d468" : RED;
    c.shadowColor = colour;
    c.shadowBlur = (clear || (refused && seconds % 0.4 < 0.2) ? 12 : 4) * this.scale;
    dot(c, { x, y }, r, refused && seconds % 0.4 > 0.2 ? "#7c1a15" : colour);
    c.shadowBlur = 0;
  }

  /** The window that names the train standing at, or past, a signal. */
  private describer(y: number, train: Train | undefined, seconds: number): void {
    const c = this.context;
    const { small } = this;
    const [x, w, h] = small ? [this.names, 48, 16] : [this.names, 90, 22];
    c.fillStyle = "#11191d";
    c.beginPath();
    c.roundRect(x, y - h / 2, w, h, 3);
    c.fill();
    if (!train) return;
    const off = train.state === "refused";
    c.fillStyle = off && seconds % 0.5 > 0.3 ? "#6e4a12" : off ? "#ff6a4d" : AMBER;
    c.font = `700 ${small ? 11 : 14}px Cabin, sans-serif`;
    c.textBaseline = "middle";
    c.textAlign = "center";
    c.fillText(train.request.agent, x + w / 2, y + 0.5, w - 8);
    c.textAlign = "left";
  }

  /** What a train carries, when what it carries is counted. */
  private load(train: Train): void {
    const c = this.context;
    const { points } = this.roads.get(train.request.capability)!;
    const same = this.box.trains.filter(
      (other) => other.state === "running" && other.request.capability === train.request.capability && other.load,
    );
    const slot = same.indexOf(train);
    const at = along(points, Math.max(0.1, train.at - 0.07));
    c.font = `700 ${this.small ? 11 : 13}px Cabin, sans-serif`;
    const w = c.measureText(train.load).width + 12;
    const x = Math.min(at.x - w / 2 - slot * (w + 5), this.width - w - 6);
    const y = at.y + (this.small ? 7 : 9);
    c.fillStyle = RED;
    c.beginPath();
    c.roundRect(x, y, w, this.small ? 15 : 18, 3);
    c.fill();
    c.fillStyle = "#fff";
    c.textBaseline = "middle";
    c.fillText(train.load, x + 6, y + (this.small ? 8 : 9.5));
  }

  /** Tie together the roads whose trains have just broken a claim. */
  private verdict(seconds: number): void {
    const { broken, plan } = this.box;
    if (!broken) return;
    const c = this.context;
    const { area, small } = this;
    const rows = [...new Set<string>(broken.on)].map((name) => area.top + plan.rows.indexOf(name) * area.gap);
    const x = area.right - (small ? 30 : 74);
    c.strokeStyle = RED;
    c.lineWidth = small ? 3 : 4;
    c.setLineDash([9, 6]);
    c.lineDashOffset = this.box.instant ? 0 : -seconds * 24;
    for (const y of rows) {
      c.beginPath();
      c.arc(x, y, small ? 11 : 15, 0, 7);
      c.stroke();
    }
    if (rows.length > 1) {
      const reach = small ? 11 : 15;
      c.beginPath();
      c.moveTo(x, Math.min(...rows) + reach);
      c.lineTo(x, Math.max(...rows) - reach);
      c.stroke();
    }
    c.setLineDash([]);
  }

  /** The same picture in words. */
  describe(): string {
    const { trains, broken, plan } = this.box;
    const running = trains
      .filter((train) => train.state === "running")
      .map((train) => `${train.request.agent} is running ${train.request.capability}`);
    const held = trains
      .filter((train) => train.state === "held")
      .map((train) => `${train.request.agent} is waiting to run ${train.request.capability}`);
    return [
      `Track plan with ${plan.rows.length} roads.`,
      ...plan.shared.map(({ members }) => `${members.join(" and ")} share a line.`),
      ...(running.length || held.length ? [`${[...running, ...held].join(", ")}.`] : ["No trains."]),
      broken ? `Broken: ${claimText(broken)}.` : "",
    ].join(" ");
  }
}

function dot(c: CanvasRenderingContext2D, { x, y }: Point, radius: number, colour: string): void {
  c.fillStyle = colour;
  c.beginPath();
  c.arc(x, y, radius, 0, 7);
  c.fill();
}
