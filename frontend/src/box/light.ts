// What the metal reflects: a bright studio room, traced once into a cube and blurred to match how
// rough each surface is. Nothing is downloaded for it.

export type Program = { use(): void; at(name: string): WebGLUniformLocation | null };

export function program(gl: WebGL2RenderingContext, vertex: string, fragment: string): Program {
  const made = gl.createProgram();
  const shaders = [
    [gl.VERTEX_SHADER, vertex],
    [gl.FRAGMENT_SHADER, fragment],
  ] as const;
  for (const [kind, text] of shaders) {
    const shader = gl.createShader(kind)!;
    gl.shaderSource(shader, `#version 300 es\nprecision highp float;\n${text}`);
    gl.compileShader(shader);
    gl.attachShader(made, shader);
  }
  gl.linkProgram(made);
  // A lost context fails every link, and says so itself.
  if (!gl.getProgramParameter(made, gl.LINK_STATUS) && !gl.isContextLost())
    throw new Error(
      [gl.getProgramInfoLog(made), ...gl.getAttachedShaders(made)!.map((shader) => gl.getShaderInfoLog(shader))].join("\n"),
    );
  const places = new Map<string, WebGLUniformLocation | null>();
  return {
    use: () => gl.useProgram(made),
    at: (name) => {
      if (!places.has(name)) places.set(name, gl.getUniformLocation(made, name));
      return places.get(name)!;
    },
  };
}

/** Draws one face of a cube. `towards` is the direction each pixel looks in. */
const FACE = `
uniform int face;
out vec3 towards;
void main() {
  vec2 p = vec2(gl_VertexID == 1 ? 3 : -1, gl_VertexID == 2 ? 3 : -1);
  gl_Position = vec4(p, 0, 1);
  towards = face == 0 ? vec3(1, -p.y, -p.x) : face == 1 ? vec3(-1, -p.y, p.x)
    : face == 2 ? vec3(p.x, 1, p.y) : face == 3 ? vec3(p.x, -1, -p.y)
    : face == 4 ? vec3(p.x, -p.y, 1) : vec3(-p.x, -p.y, -1);
}`;

const GOLDEN = 2.39996323;
/** Pixels along a face of the traced room, and of the sharpest reflection made from it. */
const STUDIO = 128;
const SHARPEST = 64;
/** The first is for the smoothest metal in the frame. The last is matt, and lights paint too. */
const ROUGHNESS = [0.2254, 0.3675, 0.5528, 1];

const AROUND = `
const float GOLDEN = ${GOLDEN};
const float PI = 3.141592653589793;
mat3 around(vec3 n) {
  vec3 x = normalize(cross(abs(n.z) < 0.999 ? vec3(0, 0, 1) : vec3(1, 0, 0), n));
  return mat3(x, cross(n, x), n);
}`;

/** The room, seen from where the frame stands: a lamp, six crates and six glowing panels. */
const ROOM = `
in vec3 towards;
out vec4 colour;
${AROUND}
const vec3 LAMP = vec3(0.418, 12.699, 0.3);
const vec3 MIDDLE = vec3(-0.757, 9.719, 0.717);
const vec3 HALF = vec3(15.8565, 14.1525, 14.2955);
// Where each box stands and how far it is turned, then its size and how brightly it glows.
const vec4 PLACE[12] = vec4[](
  vec4(-10.906, -1.491, 1.846, -0.195), vec4(-5.607, -4.254, -0.758, 0.994), vec4(6.167, -2.643, 7.803, 0.561),
  vec4(-2.017, -3.482, 6.124, 0.333), vec4(2.291, -4.256, -2.621, -0.286), vec4(-2.193, -3.869, -5.547, 0.516),
  vec4(-16.116, 10.87, 8.208, 0), vec4(-16.109, 14.521, -8.207, 0), vec4(14.904, 8.698, -1.832, 0),
  vec4(-0.462, 5.39, 14.52, 0), vec4(3.235, 7.986, -12.541, 0), vec4(0, 16.5, 0, 0));
const vec4 SIZE[12] = vec4[](
  vec4(2.328, 7.905, 4.651, 0), vec4(1.97, 1.534, 3.955, 0), vec4(3.927, 6.285, 3.687, 0),
  vec4(2.002, 4.566, 2.064, 0), vec4(1.546, 1.552, 1.496, 0), vec4(3.875, 3.487, 2.986, 0),
  vec4(0.1, 2.428, 2.739, 50), vec4(0.1, 2.425, 2.751, 50), vec4(0.15, 4.265, 6.331, 17),
  vec4(4.38, 5.441, 0.088, 43), vec4(2.5, 2, 0.1, 20), vec4(1, 0.1, 1, 100));

float look(vec3 d) {
  vec3 t = (MIDDLE + sign(d) * HALF) / d;
  float near = min(t.x, min(t.y, t.z));
  vec3 n = -sign(d) * step(t, vec3(near));
  float glow = 0.0;
  for (int i = 0; i < 12; i++) {
    float c = cos(PLACE[i].w), s = sin(PLACE[i].w);
    mat3 turn = mat3(c, 0, s, 0, 1, 0, -s, 0, c);
    vec3 e = turn * d, o = turn * PLACE[i].xyz, h = sign(e) * SIZE[i].xyz / 2.0;
    vec3 enter = (o - h) / e, leave = (o + h) / e;
    float a = max(enter.x, max(enter.y, enter.z));
    if (a < 0.0 || a > near || a > min(leave.x, min(leave.y, leave.z))) continue;
    near = a;
    glow = SIZE[i].w;
    n = -sign(e) * step(vec3(a), enter) * turn;
  }
  if (glow > 0.0) return glow;
  vec3 l = LAMP - d * near;
  float far = length(l), nl = dot(n, l) / far, nv = -dot(n, d);
  if (nl <= 0.0) return 0.0;
  float fade = max(0.0, 1.0 - pow(far / 28.0, 4.0));
  return 900.0 / (far * far) * fade * fade * nl / PI * (0.96 + 0.02 / (nl + nv));
}
void main() {
  // A slight blur, so no panel edge is sharp enough to shimmer.
  mat3 frame = around(normalize(towards));
  float sum = 0.0;
  for (int i = 0; i < 32; i++) {
    float r = 0.03 * sqrt(-2.0 * log(1.0 - (float(i) + 0.5) / 32.0 * 0.989)), turn = float(i) * GOLDEN;
    sum += look(normalize(frame * vec3(r * cos(turn), r * sin(turn), 1)));
  }
  colour = vec4(vec3(sum / 32.0), 1);
}`;

/** The room as a surface of this roughness sees it: the average over the GGX lobe. */
const BLUR = `
in vec3 towards;
out vec4 colour;
uniform samplerCube studio;
uniform float rough;
${AROUND}
void main() {
  mat3 frame = around(normalize(towards));
  float a2 = pow(rough, 4.0), sum = 0.0, weight = 0.0;
  for (int i = 0; i < 512; i++) {
    float x = (float(i) + 0.5) / 512.0, turn = float(i) * GOLDEN;
    float h2 = (1.0 - x) / (1.0 + (a2 - 1.0) * x), nl = 2.0 * h2 - 1.0;
    if (nl <= 0.0) continue;
    // Read the size of the room's pixels that covers what one sample stands for.
    float d = 1.0 + (a2 - 1.0) * h2;
    float level = log2(${STUDIO}.0) + 0.5 * log2(6.0 * d * d / (512.0 * a2)) + 0.5;
    vec3 l = frame * vec3(sqrt(1.0 - nl * nl) * vec2(cos(turn), sin(turn)), nl);
    sum += textureLod(studio, l, max(level, 0.0)).r * nl;
    weight += nl;
  }
  colour = vec4(vec3(sum / weight), 1);
}`;

/** The room at every roughness, sharpest first. */
export function reflections(gl: WebGL2RenderingContext): WebGLTexture {
  const into = gl.createFramebuffer();
  gl.bindFramebuffer(gl.FRAMEBUFFER, into);
  gl.bindVertexArray(null);
  gl.activeTexture(gl.TEXTURE0);
  gl.disable(gl.DEPTH_TEST);
  gl.disable(gl.CULL_FACE);
  gl.disable(gl.BLEND);
  const cube = (size: number, levels: number) => {
    const made = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_CUBE_MAP, made);
    gl.texStorage2D(gl.TEXTURE_CUBE_MAP, levels, gl.RGBA16F, size, size);
    gl.texParameteri(gl.TEXTURE_CUBE_MAP, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    return made;
  };
  const paint = (cube: WebGLTexture, size: number, level: number, by: Program) => {
    gl.viewport(0, 0, size, size);
    for (let face = 0; face < 6; face += 1) {
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_CUBE_MAP_POSITIVE_X + face, cube, level);
      gl.uniform1i(by.at("face"), face);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }
  };
  const trace = program(gl, FACE, ROOM);
  const blur = program(gl, FACE, BLUR);
  const room = cube(STUDIO, Math.log2(STUDIO) + 1);
  trace.use();
  paint(room, STUDIO, 0, trace);
  gl.generateMipmap(gl.TEXTURE_CUBE_MAP);
  const made = cube(SHARPEST, ROUGHNESS.length);
  blur.use();
  gl.bindTexture(gl.TEXTURE_CUBE_MAP, room);
  for (const [level, rough] of ROUGHNESS.entries()) {
    gl.uniform1f(blur.at("rough"), rough);
    paint(made, SHARPEST >> level, level, blur);
  }
  gl.deleteTexture(room);
  gl.deleteFramebuffer(into);
  return made;
}

/**
 * How much of its surroundings a rough surface reflects, as a share of its colour and a share that
 * is always white. Across: roughness. Down: how squarely it is seen.
 */
export function reflectance(size = 16, samples = 256): Float32Array {
  const table = new Float32Array(size * size * 2);
  for (let row = 0; row < size; row += 1)
    for (let column = 0; column < size; column += 1) {
      const a2 = ((column + 0.5) / size) ** 4;
      const nv = (row + 0.5) / size;
      let own = 0;
      let white = 0;
      for (let i = 0; i < samples; i += 1) {
        const x = (i + 0.5) / samples;
        const nh = Math.sqrt((1 - x) / (1 + (a2 - 1) * x));
        const vh = Math.sqrt(1 - nv * nv) * Math.sqrt(1 - nh * nh) * Math.cos(i * GOLDEN) + nv * nh;
        const nl = 2 * vh * nh - nv;
        if (nl <= 0 || vh <= 0) continue;
        const seen = (2 * nl * vh) / nh / (nl * Math.sqrt(a2 + (1 - a2) * nv * nv) + nv * Math.sqrt(a2 + (1 - a2) * nl * nl));
        const edge = (1 - vh) ** 5;
        own += (1 - edge) * seen;
        white += edge * seen;
      }
      table[(row * size + column) * 2] = own / samples;
      table[(row * size + column) * 2 + 1] = white / samples;
    }
  return table;
}
