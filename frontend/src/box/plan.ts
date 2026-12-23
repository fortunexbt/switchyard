// Draws a track plan from a policy: one road per capability, and one shared stretch of single
// line for every group of capabilities that may not run together. If two trains can't be in the
// same place, the plan shows why.

import type { Policy } from "../engine/policy.ts";

export type Shared = { members: string[]; column: number; row: number };
export type Plan = { rows: string[]; shared: Shared[]; columns: number; single: ReadonlySet<string> };

export function planTracks(policy: Policy): Plan {
  const names = [...policy.capabilities.keys()];
  const pairs = policy.conflicts.filter(([a, b]) => a !== b);
  const groups = cliques(pairs.map(([a, b]) => [a, b]));
  const rows = arrange(names, groups);
  const at = (name: string) => rows.indexOf(name);
  const spans = groups
    .map((members) => members.sort((a, b) => at(a) - at(b)))
    .sort((a, b) => at(a[0]!) - at(b[0]!) || at(a.at(-1)!) - at(b.at(-1)!));

  const shared: Shared[] = [];
  for (const members of spans) {
    const top = at(members[0]!);
    const bottom = at(members.at(-1)!);
    const clear = (column: number) =>
      shared.every((other) => other.column !== column || at(other.members.at(-1)!) < top || at(other.members[0]!) > bottom);
    let column = 0;
    while (!clear(column)) column += 1;
    const middle = Math.floor((top + bottom) / 2);
    const row = members.includes(rows[middle]!) && members.length > 2 ? middle : middle + 0.5;
    shared.push({ members, column, row });
  }
  return {
    rows,
    shared,
    columns: Math.max(1, ...shared.map(({ column }) => column + 1)),
    single: new Set(policy.conflicts.filter(([a, b]) => a === b).map(([a]) => a)),
  };
}

/** Groups in which every pair conflicts, covering every pair. */
function cliques(pairs: [string, string][]): string[][] {
  const clash = new Set(pairs.flatMap(([a, b]) => [`${a}\n${b}`, `${b}\n${a}`]));
  const names = [...new Set(pairs.flat())];
  const groups: string[][] = [];
  for (const [a, b] of pairs) {
    if (groups.some((group) => group.includes(a) && group.includes(b))) continue;
    const group = [a, b];
    for (const name of names)
      if (!group.includes(name) && group.every((member) => clash.has(`${name}\n${member}`))) group.push(name);
    groups.push(group);
  }
  return groups;
}

/** An order that keeps roads that share track close together. Swaps rows while that helps. */
function arrange(names: string[], groups: string[][]): string[] {
  const cost = (order: string[]) =>
    groups.reduce((sum, group) => {
      const places = group.map((name) => order.indexOf(name));
      return sum + (Math.max(...places) - Math.min(...places)) * 100;
    }, 0) + order.reduce((sum, name, index) => sum + Math.abs(index - names.indexOf(name)), 0);
  let best = [...names];
  let score = cost(best);
  for (let improved = true; improved; ) {
    improved = false;
    for (let i = 0; i < best.length; i += 1)
      for (let j = 0; j < best.length; j += 1) {
        if (i === j) continue;
        const moved = best.toSpliced(i, 1);
        moved.splice(j, 0, best[i]!);
        const next = cost(moved);
        if (next < score) {
          best = moved;
          score = next;
          improved = true;
        }
      }
  }
  return best;
}

export type Point = { x: number; y: number };
export type Area = { left: number; right: number; top: number; gap: number };

/** The road one capability takes, as points to join with straight lines. */
export function road(plan: Plan, name: string, area: Area): Point[] {
  const home = area.top + plan.rows.indexOf(name) * area.gap;
  const width = (area.right - area.left) / plan.columns;
  const points: Point[] = [{ x: area.left, y: home }];
  for (const { members, column, row } of [...plan.shared].sort((a, b) => a.column - b.column)) {
    if (!members.includes(name)) continue;
    const y = area.top + row * area.gap;
    const from = area.left + column * width + width * 0.24;
    const to = area.left + (column + 1) * width - width * 0.24;
    const run = Math.min(Math.abs(y - home), width * 0.24);
    points.push({ x: from - run, y: home }, { x: from, y }, { x: to, y }, { x: to + run, y: home });
  }
  points.push({ x: area.right, y: home });
  return points;
}

/** The ends of a shared stretch, for painting it. */
export function stretch(plan: Plan, { column, row }: Shared, area: Area): [Point, Point] {
  const width = (area.right - area.left) / plan.columns;
  const y = area.top + row * area.gap;
  return [
    { x: area.left + column * width + width * 0.24, y },
    { x: area.left + (column + 1) * width - width * 0.24, y },
  ];
}

export function along(points: Point[], fraction: number): Point {
  const lengths = points.slice(1).map((point, index) => Math.hypot(point.x - points[index]!.x, point.y - points[index]!.y));
  let left = lengths.reduce((sum, length) => sum + length, 0) * Math.min(Math.max(fraction, 0), 1);
  for (const [index, length] of lengths.entries()) {
    if (left <= length || index === lengths.length - 1) {
      const a = points[index]!;
      const b = points[index + 1]!;
      const t = length ? Math.min(left / length, 1) : 0;
      return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
    }
    left -= length;
  }
  return points[0]!;
}

export const lengthOf = (points: Point[]) =>
  points.slice(1).reduce((sum, point, index) => sum + Math.hypot(point.x - points[index]!.x, point.y - points[index]!.y), 0);
