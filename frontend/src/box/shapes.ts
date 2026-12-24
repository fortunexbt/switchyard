// The solids the lever frame is made of. Each is a few curved sheets, wound so the outside faces
// front, and every one goes into the same list of vertices.

export type Vec = readonly [number, number, number];
/** Linear colour, how metallic, how rough, and whether the lever's picture is painted on it. */
export type Finish = { colour: Vec; metal: number; rough: number; picture?: boolean };
type Corner = { at: Vec; out: Vec; uv?: readonly [number, number] };
type Place = (point: Vec) => Vec;

/** Numbers to a vertex: place 3, normal 3, picture 2, colour 3, finish 3. */
export const STRIDE = 14;

export class Solid {
  readonly vertices: number[] = [];
  readonly indices: number[] = [];

  /** A grid of quads. Going along `u` and then along `v` must turn anticlockwise seen from outside. */
  sheet(columns: number, rows: number, finish: Finish, corner: (u: number, v: number) => Corner): void {
    const first = this.vertices.length / STRIDE;
    const { colour, metal, rough, picture } = finish;
    for (let row = 0; row <= rows; row += 1)
      for (let column = 0; column <= columns; column += 1) {
        const { at, out, uv = [0, 0] } = corner(column / columns, row / rows);
        this.vertices.push(...at, ...out, ...uv, ...colour, metal, rough, picture ? 1 : 0);
      }
    for (let row = 0; row < rows; row += 1)
      for (let column = 0; column < columns; column += 1) {
        const a = first + row * (columns + 1) + column;
        const b = a + columns + 1;
        this.indices.push(a, a + 1, b + 1, a, b + 1, b);
      }
  }

  /** A profile of [radius, height] points, from the bottom up, turned round the upright axis. */
  turned(
    profile: readonly (readonly [number, number])[],
    finish: Finish,
    { sides = 32, smooth = false, from = 0, to = 2 * Math.PI, place = (point: Vec) => point } = {},
  ): void {
    const faces = profile.slice(1).map(([r, y], i) => [y - profile[i]![1], profile[i]![0] - r] as const);
    const normal = (face: number, end: number) => {
      const [a, b] = smooth ? [faces[face + end - 1], faces[face + end]] : [faces[face], undefined];
      const [x, y] = [(a?.[0] ?? 0) + (b?.[0] ?? 0), (a?.[1] ?? 0) + (b?.[1] ?? 0)];
      const size = Math.hypot(x, y);
      return [x / size, y / size] as const;
    };
    for (const face of faces.keys())
      this.sheet(sides, 1, finish, (u, v) => {
        const [sin, cos] = [Math.sin(from + (to - from) * u), Math.cos(from + (to - from) * u)];
        const [r, y] = profile[face + v]!;
        const [out, up] = normal(face, v);
        return { at: place([r * sin, y, r * cos]), out: turn(place, [out * sin, up, out * cos]) };
      });
  }

  /** A bar standing on its middle, narrowed towards the top by `top`. */
  bar([width, height, depth]: Vec, finish: Finish, place: Place, top = 1): void {
    const sides: Vec[] = [
      [1, 0, 0],
      [-1, 0, 0],
      [0, 1, 0],
      [0, -1, 0],
      [0, 0, 1],
      [0, 0, -1],
    ];
    for (const out of sides) {
      const up: Vec = out[1] ? [0, 0, -out[1]] : [0, 1, 0];
      const along = cross(up, out);
      this.sheet(1, 1, finish, (u, v) => {
        const [x, y, z] = [0, 1, 2].map((i) => out[i]! / 2 + along[i]! * (u - 0.5) + up[i]! * (v - 0.5)) as [
          number,
          number,
          number,
        ];
        const by = 1 + (top - 1) * (y + 0.5);
        return { at: place([x * width * by, y * height, z * depth * by]), out: turn(place, out), uv: [u, v] };
      });
    }
  }

  /** A flat round plate facing the room, with a picture on it. */
  disc(radius: number, finish: Finish, place: Place): void {
    this.sheet(32, 1, finish, (u, v) => {
      const [x, y] = [Math.cos(u * 2 * Math.PI) * (1 - v), Math.sin(u * 2 * Math.PI) * (1 - v)];
      return { at: place([x * radius, y * radius, 0]), out: [0, 0, 1], uv: [(x + 1) / 2, (y + 1) / 2] };
    });
  }

  /** A round rod bent through [height, depth] points, all in the upright plane the lever swings in. */
  rod(points: readonly (readonly [number, number])[], radius: number, finish: Finish): void {
    this.sheet(10, 28, finish, (u, v) => {
      const [y, z] = through(points, v);
      const [before, after] = [through(points, Math.max(0, v - 1e-3)), through(points, Math.min(1, v + 1e-3))];
      const [dy, dz] = [after[0] - before[0], after[1] - before[1]];
      const size = Math.hypot(dy, dz);
      const [cos, sin] = [Math.cos(u * 2 * Math.PI), Math.sin(u * 2 * Math.PI)];
      const out: Vec = [cos, (sin * dz) / size, (-sin * dy) / size];
      return { at: [out[0] * radius, y + out[1] * radius, z + out[2] * radius], out };
    });
  }
}

/** A direction under a placing, which may turn and move but not stretch. */
function turn(place: Place, [x, y, z]: Vec): Vec {
  const [to, from] = [place([x, y, z]), place([0, 0, 0])];
  return [to[0] - from[0], to[1] - from[1], to[2] - from[2]];
}

export const cross = (a: Vec, b: Vec): Vec => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

/** A centripetal Catmull-Rom curve, which passes through every point without overshooting. */
function through(points: readonly (readonly [number, number])[], at: number): [number, number] {
  const last = points.length - 2;
  const span = Math.min(last, Math.floor(at * (last + 1)));
  const point = (i: number): [number, number] => {
    if (points[i]) return [...points[i]];
    const [end, next] = i < 0 ? [points[0]!, points[1]!] : [points.at(-1)!, points.at(-2)!];
    return [2 * end[0] - next[0], 2 * end[1] - next[1]];
  };
  const p = [-1, 0, 1, 2].map((i) => point(span + i));
  const knots = [0];
  for (const i of [1, 2, 3]) knots.push(knots[i - 1]! + Math.sqrt(Math.hypot(p[i]![0] - p[i - 1]![0], p[i]![1] - p[i - 1]![1])));
  const t = knots[1]! + (knots[2]! - knots[1]!) * (at * (last + 1) - span);
  // Blend neighbours, then blend the blends, until one point is left.
  for (let width = 1; width < 4; width += 1)
    for (let i = 0; i < 4 - width; i += 1) {
      const [from, to] = width === 3 ? [1, 2] : [i, i + width];
      const by = (t - knots[from]!) / (knots[to]! - knots[from]!);
      p[i] = [p[i]![0] + (p[i + 1]![0] - p[i]![0]) * by, p[i]![1] + (p[i + 1]![1] - p[i]![1]) * by];
    }
  return p[0]!;
}
