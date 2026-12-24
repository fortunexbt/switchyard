// The lever frame. It stands in front of the wall the page paints, so the canvas is clear
// everywhere else and one unit on the wall is one CSS pixel. It is drawn only when it has moved.

import { type Program, program, reflectance, reflections } from "./light.ts";
import { cross, type Finish, Solid, STRIDE, type Vec } from "./shapes.ts";
import type { SignalBox } from "./signalbox.ts";

/** How far a lever leans back at rest and forward when it is right over, in radians. */
const BACK = -0.3;
const OVER = 0.46;
const PIVOT = { y: 4, z: 150 };
const DRUM = 92;
const ARM = 304;

/** A colour as light adds up, from the way CSS writes it. */
const linear = (hex: number) =>
  [16, 8, 0].map((shift) => {
    const c = ((hex >> shift) & 255) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }) as unknown as Vec;
const times = (vec: Vec, by: number) => vec.map((value) => value * by) as unknown as Vec;

const STEEL: Finish = { colour: linear(0xd3d8da), metal: 1, rough: 0.24 };
const IRON: Finish = { colour: linear(0x24292b), metal: 0.35, rough: 0.55 };
const SLOT: Finish = { colour: linear(0x050606), metal: 0, rough: 1 };
const BRASS: Finish = { colour: linear(0xc89a45), metal: 1, rough: 0.3 };
const WHITE: Finish = { colour: linear(0xf3f4ee), metal: 0, rough: 0.32 };
const PLATE: Finish = { colour: [1, 1, 1], metal: 0, rough: 0.9, picture: true };
const CHEVRONS: Finish = { colour: [1, 1, 1], metal: 0, rough: 0.75, picture: true };
const coat = (hex: number): Finish => ({ colour: linear(hex), metal: 0, rough: 0.75 });
const PAINT = { read: coat(0xf0ad00), write: coat(0xc4201c), destructive: coat(0x17191a) } as const;

const SHADOW = { width: 2048, height: 1024 };

const VERTEX = `
layout(location = 0) in vec3 place;
layout(location = 1) in vec3 normal;
layout(location = 2) in vec2 picture;
layout(location = 3) in vec3 colour;
layout(location = 4) in vec3 finish;
uniform mat4 pose, eye, sun;
out vec3 at, facing, paint, coat, shade;
out vec2 uv;
void main() {
  vec4 world = pose * vec4(place, 1);
  at = world.xyz;
  facing = mat3(pose) * normal;
  uv = picture;
  paint = colour;
  coat = finish;
  shade = (sun * world).xyz * 0.5 + 0.5;
  gl_Position = eye * world;
}`;

/** How much sun gets here: five soft taps, turned differently at every pixel. */
const SUNLIT = `
uniform highp sampler2DShadow shadows;
in vec3 shade;
float sunlit() {
  float spin = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715)))) * 6.2831853;
  float sum = 0.0;
  for (int i = 0; i < 5; i++) {
    float turn = spin + float(i) * 2.39996323;
    vec2 off = 5.0 * sqrt((float(i) + 0.5) / 5.0) * vec2(cos(turn), sin(turn));
    sum += texture(shadows, shade + vec3(off / vec2(${SHADOW.width}, ${SHADOW.height}), 0));
  }
  return any(greaterThan(abs(shade.xy - 0.5), vec2(0.5))) ? 1.0 : sum / 5.0;
}
vec3 screen(vec3 c) {
  c = clamp(c, 0.0, 1.0);
  return mix(1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, c * 12.92, lessThanEqual(c, vec3(0.0031308)));
}`;

/** Painted and bare metal: a low sun, a sky and a floor, and the room reflected. */
const METAL = `
const float PI = 3.141592653589793;
in vec3 at, facing, paint, coat;
in vec2 uv;
uniform vec3 stand, sunward, sunshine, sky, ground;
uniform sampler2D picture, share;
uniform highp samplerCube studio;
out vec4 colour;
${SUNLIT}
float studioAt(vec3 way, float rough) { return 0.5 * textureLod(studio, way, 5.0 * rough * (2.0 - rough) - 2.0).r; }
/** What a surface sends back, counting light that bounces more than once inside its roughness. */
vec3 mirror(vec3 tint, vec2 part) {
  vec3 once = tint * part.x + part.y, mean = tint + (1.0 - tint) / 21.0;
  float lost = 1.0 - part.x - part.y;
  return once + once * mean / (1.0 - lost * mean) * lost;
}
void main() {
  vec3 n = normalize(facing), v = normalize(stand - at), h = normalize(sunward + v);
  vec3 edge = max(abs(dFdx(n)), abs(dFdy(n)));
  // A surface that bends away within one pixel looks rougher than it is.
  float rough = min(coat.y + max(edge.x, max(edge.y, edge.z)), 1.0);
  vec3 base = coat.z > 0.5 ? texture(picture, uv).rgb : paint;
  vec3 tint = mix(vec3(0.04), base, coat.x), matt = base * (1.0 - coat.x);
  float nv = clamp(dot(n, v), 0.0, 1.0), nl = clamp(dot(n, sunward), 0.0, 1.0);
  float nh = clamp(dot(n, h), 0.0, 1.0), glance = pow(1.0 - clamp(dot(v, h), 0.0, 1.0), 5.0);
  vec2 part = texture(share, vec2(rough, nv)).rg;

  float a = rough * rough, a2 = a * a, d = nh * nh * (a2 - 1.0) + 1.0;
  float shine = a2 / (PI * d * d) * 0.5 / max(nl * sqrt(a2 + (1.0 - a2) * nv * nv) + nv * sqrt(a2 + (1.0 - a2) * nl * nl), 1e-6);
  vec3 direct = mix(tint, vec3(1), glance) * shine * (1.0 + tint * (1.0 / (part.x + part.y) - 1.0));
  direct += matt / PI * (1.0 - mix(0.04, 1.0, glance));

  vec3 way = normalize(mix(reflect(-v, n), n, a2));
  float wide = 2.0 * a / (1.0 + a), rise = way.y / sqrt(way.y * way.y + wide * wide * (1.0 - way.y * way.y));
  vec3 seen = mix(ground, sky, 0.5 + 0.5 * rise) / PI + studioAt(way, rough);
  vec3 around = mix(ground, sky, 0.5 + 0.5 * n.y) / PI + studioAt(n, 1.0);
  vec3 plain = mirror(vec3(0.04), part);
  colour = vec4(screen(direct * sunshine * nl * sunlit() + around * matt * (1.0 - plain)
    + seen * mix(plain, mirror(base, part), coat.x)), 1);
}`;

const WALL = `
uniform vec3 dark;
out vec4 colour;
${SUNLIT}
void main() {
  float a = 0.3 * (1.0 - sunlit());
  colour = vec4(screen(dark) * a, a);
}`;

/** A run of triangles. The first `cast` of its indices throw a shadow, and all of them take one. */
type Part = { from: number; cast: number; count: number };
type Rig = { x: number; y: number; z: number; arm: Part; grip: Part; gripAt: number; picture: WebGLTexture };

export type Layout = { width: number; height: number; places: number[]; stop: number; scale: number };

export class Room {
  private readonly gl: WebGL2RenderingContext;
  private readonly metal: Program;
  private readonly wall: Program;
  private readonly shadow: Program;
  private readonly shadowMap: WebGLFramebuffer;
  private readonly pictures = new Map<string, WebGLTexture>();
  private solid = new Solid();
  private rigs: Rig[] = [];
  private drum: Part = { from: 0, cast: 0, count: 0 };
  private plaster: Part = this.drum;
  private layout: Layout | null = null;

  private readonly box: SignalBox;

  /** Throws without WebGL 2, or where it can't draw to the bright colours a reflection needs. */
  constructor(canvas: HTMLCanvasElement, box: SignalBox) {
    this.box = box;
    const gl = canvas.getContext("webgl2", { antialias: true, powerPreference: "low-power" });
    if (!gl || !(gl.getExtension("EXT_color_buffer_float") ?? gl.getExtension("EXT_color_buffer_half_float")))
      throw new Error("The lever frame needs WebGL 2");
    this.gl = gl;
    const studio = reflections(gl);
    this.shadow = program(gl, VERTEX, "void main() {}");
    this.metal = program(gl, VERTEX, METAL);
    this.wall = program(gl, VERTEX, WALL);

    const share = gl.createTexture();
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, share);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RG16F, 16, 16, 0, gl.RG, gl.FLOAT, reflectance());
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    this.clamp();
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_CUBE_MAP, studio);

    const depth = gl.createTexture();
    gl.activeTexture(gl.TEXTURE3);
    gl.bindTexture(gl.TEXTURE_2D, depth);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.DEPTH_COMPONENT24, SHADOW.width, SHADOW.height);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_COMPARE_MODE, gl.COMPARE_REF_TO_TEXTURE);
    this.clamp();
    this.shadowMap = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.shadowMap);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, depth, 0);

    this.metal.use();
    gl.uniform1i(this.metal.at("share"), 1);
    gl.uniform1i(this.metal.at("studio"), 2);
    gl.uniform1i(this.metal.at("shadows"), 3);
    gl.uniform3fv(this.metal.at("sunshine"), times(linear(0xfff3dc), 2.1));
    gl.uniform3fv(this.metal.at("sky"), times(linear(0xe9f6ff), 0.45));
    gl.uniform3fv(this.metal.at("ground"), times(linear(0x3b2a1e), 0.45));
    this.wall.use();
    gl.uniform1i(this.wall.at("shadows"), 3);
    gl.uniform3fv(this.wall.at("dark"), linear(0x04202f));

    gl.bindVertexArray(gl.createVertexArray());
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gl.createBuffer());
    let from = 0;
    for (const [index, size] of [3, 3, 2, 3, 3].entries()) {
      gl.enableVertexAttribArray(index);
      gl.vertexAttribPointer(index, size, gl.FLOAT, false, STRIDE * 4, from * 4);
      from += size;
    }
    gl.enable(gl.DEPTH_TEST);
    gl.enable(gl.CULL_FACE);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.activeTexture(gl.TEXTURE0);
  }

  /** Build the frame for this policy and this size of bay. */
  fit(layout: Layout): void {
    this.layout = layout;
    const { gl } = this;
    const { width, height, scale, places, stop } = layout;
    const sharp = Math.min(window.devicePixelRatio || 1, 2);
    gl.canvas.width = Math.floor(width * sharp);
    gl.canvas.height = Math.floor(height * sharp);

    this.solid = new Solid();
    this.casting(scale, [...places, stop]);
    const { policy, plan } = this.box;
    this.rigs = plan.rows.map((name, index) => {
      const { risk, approvals } = policy.capabilities.get(name)!;
      return this.lever(places[index]!, scale, PAINT[risk], String(index + 1), approvals);
    });
    this.rigs.push(this.lever(stop, scale * 1.08, CHEVRONS, "", 0));
    this.plaster = this.part(() =>
      this.solid.sheet(1, 1, SLOT, (u, v) => ({ at: [(u * 1.4 - 0.2) * width, (v * 2 - 0.5) * height, 0], out: [0, 0, 1] })),
    );
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(this.solid.vertices), gl.STATIC_DRAW);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint32Array(this.solid.indices), gl.STATIC_DRAW);

    this.aim(width, height, scale);
    this.draw();
  }

  /** An eye above the frame, with the picture shifted so the wall stays square to the page. */
  private aim(width: number, height: number, scale: number): void {
    const { gl } = this;
    const far = 2300 * scale + 300;
    const up = height + 640 * scale;
    const [near, end] = [100, far + 500];
    const depth = (end + near) / (near - end);
    // The wall fills the canvas exactly: its corners are at 0 and at width by height.
    // biome-ignore format: a matrix, a column to a line
    const eye = [
      (2 * far) / width, 0, 0, 0,
      0, (2 * far) / height, 0, 0,
      0, 1 - (2 * up) / height, depth, -1,
      0, 0, 0, 0,
    ];
    const stand: Vec = [width / 2, up, far];
    for (let row = 0; row < 4; row += 1)
      eye[12 + row] = -(eye[row]! * stand[0] + eye[4 + row]! * stand[1] + eye[8 + row]! * stand[2]);
    eye[14]! += (2 * end * near) / (near - end);

    const sunAt: Vec = [width * 0.24, height * 3.2, 620];
    const back: Vec = [width * -0.26, height * 3.2, 560];
    const sunward = times(back, 1 / Math.hypot(...back));
    const right = times([sunward[2], 0, -sunward[0]], 1 / Math.hypot(sunward[2], sunward[0]));
    const axes = [
      [right, 1 / (width * 0.62), 0],
      [cross(sunward, right), 1 / (height * 1.2), 0],
      [sunward, -2 / 2590, -2610 / 2590],
    ] as const;
    const sun = [0, 1, 2].flatMap((i) => [...axes.map(([axis, by]) => axis[i]! * by), 0]);
    sun.push(...axes.map(([axis, by, add]) => add - by * (axis[0] * sunAt[0] + axis[1] * sunAt[1] + axis[2] * sunAt[2])), 1);

    for (const [by, view] of [
      [this.shadow, sun],
      [this.metal, eye],
      [this.wall, eye],
    ] as const) {
      by.use();
      gl.uniformMatrix4fv(by.at("eye"), false, view);
      gl.uniformMatrix4fv(by.at("sun"), false, sun);
      gl.uniformMatrix4fv(by.at("pose"), false, leaning(0, 0, 0, 0, 0));
    }
    this.metal.use();
    gl.uniform3fv(this.metal.at("stand"), stand);
    gl.uniform3fv(this.metal.at("sunward"), sunward);
  }

  private part(casting: () => void, rest?: () => void): Part {
    const from = this.solid.indices.length;
    casting();
    const cast = this.solid.indices.length - from;
    rest?.();
    return { from, cast, count: this.solid.indices.length - from };
  }

  /** The curved iron cover the levers rise through, with a worn steel strip each side of a slot. */
  private casting(scale: number, places: number[]): void {
    const curve = (radius: number, length: number, x: number, finish: Finish, from = -1.35, to = 1.35) => {
      const r = radius * scale;
      const lying = ([a, b, c]: Vec): Vec => [x - b, PIVOT.y * scale + a, PIVOT.z * scale + c];
      this.solid.turned(tube(r, length), finish, { sides: 48, from: Math.PI / 2 + from, to: Math.PI / 2 + to, place: lying });
    };
    const left = Math.min(...places) - 62 * scale;
    const right = Math.max(...places) + 62 * scale;
    this.drum = this.part(
      () => curve(DRUM, right - left, (left + right) / 2, IRON),
      () => {
        for (const x of places) {
          curve(DRUM + 0.8, 24 * scale, x, SLOT, -0.62, 0.72);
          for (const side of [-1, 1]) curve(DRUM + 2.6, 4 * scale, x + side * 14.5 * scale, STEEL, -0.7, 0.8);
        }
        for (const x of [left, right]) curve(DRUM + 5, 9 * scale, x, BRASS);
      },
    );
  }

  private lever(x: number, s: number, paint: Finish, number: string, bands: number): Rig {
    const { solid } = this;
    const up =
      (y: number, z = 0) =>
      ([a, b, c]: Vec): Vec => [a, b + y * s, c + z * s];
    const size = (width: number, height: number, depth: number): Vec => [width * s, height * s, depth * s];
    const sized = (points: number[][]) => points.map(([a, b]) => [a! * s, b! * s] as const);
    const cylinder = (r: number, h: number) => tube(r * s, h * s);

    const low = 70;
    const high = 216;
    const arm = this.part(
      () => {
        solid.bar(size(17, high - low, 11), paint, up((low + high) / 2), 0.72);
        for (let band = 0; band < bands; band += 1) solid.bar(size(18.6, 13, 12.6), WHITE, up(196 - band * 22));
        solid.bar(size(18, 7, 14), STEEL, up(high + 2));
        const grip = [
          [5.2, 0],
          [5.6, 10],
          [7.6, 26],
          [8.4, 48],
          [7.8, 66],
          [6.6, 74],
          [8.2, 79],
          [7.4, 84],
          [0, 86],
        ];
        solid.turned(sized(grip), STEEL, { sides: 24, smooth: true, place: up(high + 4) });
        solid.turned(cylinder(1.9, 112), STEEL, { sides: 8, place: up(high - 76, 8.6) });
        if (number) solid.turned(cylinder(14, 3), BRASS, { place: ([a, b, c]) => up(122, 9.4)([a, -c, b]) });
      },
      () => number && solid.disc(12.5 * s, PLATE, up(122, 11.4)),
    );
    // The catch handle, which comes back to the grip while a hand is on it.
    const bend = [
      [-34, 9],
      [2, 12],
      [14, 19],
      [44, 22],
      [62, 20],
    ];
    const grip = this.part(() => solid.rod(sized(bend), 2.5 * s, STEEL));
    const by = Math.min(s, 1);
    return { x, y: PIVOT.y * by, z: PIVOT.z * by, arm, grip, gripAt: (high + 6) * s, picture: this.picture(number) };
  }

  /** Put every lever where the box says it is, and draw. */
  draw(): void {
    if (!this.layout) return;
    const { gl, drum } = this;
    const still = leaning(0, 0, 0, 0, 0);
    const placed = [...this.box.levers, this.box.stopLever].flatMap((lever, index) => {
      const rig = this.rigs[index];
      if (!rig) return [];
      // A lever thrown against its lock shivers in the frame.
      const shake = this.box.instant ? 0 : Math.sin(lever.knock * 44) * lever.knock * lever.knock;
      const tip = BACK + (OVER - BACK) * lever.at + shake * 0.012;
      const arm = leaning(rig.x, rig.y, rig.z, tip, shake * 0.014);
      // The catch hangs from a point up the arm.
      const [x, y, z] = [12, 13, 14].map((i) => arm[i]! + arm[i - 8]! * rig.gripAt) as [number, number, number];
      return [{ rig, arm, grip: leaning(x, y, z, tip - (lever.held ? 0.13 : 0), shake * 0.014) }];
    });
    const show = (by: Program, count: "cast" | "count") => {
      const one = (part: Part, pose: Float32Array) => {
        gl.uniformMatrix4fv(by.at("pose"), false, pose);
        gl.drawElements(gl.TRIANGLES, part[count], gl.UNSIGNED_INT, part.from * 4);
      };
      by.use();
      one(drum, still);
      for (const { rig, arm, grip } of placed) {
        if (count === "count") gl.bindTexture(gl.TEXTURE_2D, rig.picture);
        one(rig.arm, arm);
        one(rig.grip, grip);
      }
    };

    // Shadows come from the far side of each part, so a lit face can't shade itself.
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.shadowMap);
    gl.viewport(0, 0, SHADOW.width, SHADOW.height);
    gl.clear(gl.DEPTH_BUFFER_BIT);
    gl.cullFace(gl.FRONT);
    show(this.shadow, "cast");

    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.cullFace(gl.BACK);
    show(this.metal, "count");

    this.wall.use();
    gl.enable(gl.BLEND);
    gl.drawElements(gl.TRIANGLES, this.plaster.count, gl.UNSIGNED_INT, this.plaster.from * 4);
    gl.disable(gl.BLEND);
  }

  /** How far down the page, in pixels, a hand moves to bring a lever right over. */
  get travel(): number {
    return ARM * 0.36 * (this.layout?.scale ?? 1);
  }

  /** The number on a lever's plate, or the chevrons down the lever that has none. */
  private picture(number: string): WebGLTexture {
    const kept = this.pictures.get(number);
    if (kept) return kept;
    const { gl } = this;
    const made = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, made);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.SRGB8_ALPHA8, gl.RGBA, gl.UNSIGNED_BYTE, number ? numeral(number) : chevrons());
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    this.clamp();
    const fine = gl.getExtension("EXT_texture_filter_anisotropic");
    if (fine) gl.texParameterf(gl.TEXTURE_2D, fine.TEXTURE_MAX_ANISOTROPY_EXT, 8);
    this.pictures.set(number, made);
    return made;
  }

  private clamp(): void {
    const { gl } = this;
    for (const side of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T]) gl.texParameteri(gl.TEXTURE_2D, side, gl.CLAMP_TO_EDGE);
  }
}

/** The profile of a closed cylinder, standing on its middle. */
const tube = (radius: number, length: number) =>
  [
    [0, -length / 2],
    [radius, -length / 2],
    [radius, length / 2],
    [0, length / 2],
  ] as const;

/** Standing at a point, tipped forward by `tip` and then sideways by `side`. */
function leaning(x: number, y: number, z: number, tip: number, side: number): Float32Array {
  const [c, s, C, S] = [Math.cos(tip), Math.sin(tip), Math.cos(side), Math.sin(side)];
  return new Float32Array([C, c * S, s * S, 0, -S, c * C, s * C, 0, 0, -s, c, 0, x, y, z, 1]);
}

function painted(width: number, height: number, paint: (c: CanvasRenderingContext2D) => void): HTMLCanvasElement {
  const canvas = Object.assign(document.createElement("canvas"), { width, height });
  paint(canvas.getContext("2d")!);
  return canvas;
}

/** White chevrons on black, the marking for the lever that puts warnings on the line. */
const chevrons = () =>
  painted(64, 512, (c) => {
    c.fillStyle = "#17191a";
    c.fillRect(0, 0, 64, 512);
    c.strokeStyle = "#f3f4ee";
    c.lineWidth = 20;
    for (let y = -30; y < 560; y += 74) {
      c.beginPath();
      c.moveTo(-8, y);
      c.lineTo(32, y + 34);
      c.lineTo(72, y);
      c.stroke();
    }
  });

const numeral = (text: string) =>
  painted(96, 96, (c) => {
    c.fillStyle = "#f6f7f2";
    c.fillRect(0, 0, 96, 96);
    c.fillStyle = "#15191b";
    c.font = '64px "Hammersmith One", sans-serif';
    c.textAlign = "center";
    c.textBaseline = "middle";
    c.fillText(text, 48, 52);
  });
