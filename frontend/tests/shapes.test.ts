// The far side of a solid is not drawn, so a face wound the wrong way is a hole in the picture.

import assert from "node:assert/strict";
import { test } from "node:test";
import { cross, Solid, STRIDE, type Vec } from "../src/box/shapes.ts";

const finish = { colour: [1, 1, 1], metal: 0, rough: 1 } as const;
const profile = [
  [0, -3],
  [2, -3],
  [3, 1],
  [0, 4],
] as const;

const solids: Record<string, (solid: Solid) => void> = {
  "a turned grip": (solid) => solid.turned(profile, finish, { smooth: true }),
  "a cylinder on its side": (solid) => solid.turned(profile, finish, { from: 0.2, to: 2.9, place: ([x, y, z]) => [5 - y, x, z] }),
  "a tapered bar": (solid) => solid.bar([2, 9, 1], finish, ([x, y, z]) => [x, y + 40, z], 0.7),
  "a plate": (solid) => solid.disc(3, finish, ([x, y, z]) => [x, y, z + 8]),
  "a bent rod": (solid) =>
    solid.rod(
      [
        [-34, 9],
        [2, 12],
        [14, 19],
        [62, 20],
      ],
      2,
      finish,
    ),
};

for (const [name, make] of Object.entries(solids))
  test(`${name} shows its outside`, () => {
    const solid = new Solid();
    make(solid);
    const read = (vertex: number, from: number) => solid.vertices.slice(vertex * STRIDE + from).slice(0, 3) as unknown as Vec;
    let faces = 0;
    for (let i = 0; i < solid.indices.length; i += 3) {
      const [a, b, c] = solid.indices.slice(i, i + 3) as [number, number, number];
      const [p, q, r] = [read(a, 0), read(b, 0), read(c, 0)];
      const front = cross([q[0] - p[0], q[1] - p[1], q[2] - p[2]], [r[0] - p[0], r[1] - p[1], r[2] - p[2]]);
      if (Math.hypot(...front) < 1e-9) continue;
      faces += 1;
      for (const corner of [a, b, c]) {
        const out = read(corner, 3);
        assert.ok(Math.abs(Math.hypot(...out) - 1) < 1e-6, "a normal is one long");
        assert.ok(front[0] * out[0] + front[1] * out[1] + front[2] * out[2] > 0, `face ${i / 3} is inside out`);
      }
    }
    assert.ok(faces > 1);
  });
