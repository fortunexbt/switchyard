// The lever frame. It stands in front of the wall the page paints, so the canvas is clear
// everywhere else and one unit on the wall is one CSS pixel. It is drawn only when it has moved.

import {
  BoxGeometry,
  CanvasTexture,
  CatmullRomCurve3,
  CircleGeometry,
  CylinderGeometry,
  DirectionalLight,
  Group,
  HemisphereLight,
  LatheGeometry,
  type Material,
  Mesh,
  MeshStandardMaterial,
  type Object3D,
  PCFSoftShadowMap,
  PerspectiveCamera,
  PlaneGeometry,
  PMREMGenerator,
  Scene,
  ShadowMaterial,
  SRGBColorSpace,
  TubeGeometry,
  Vector2,
  Vector3,
  WebGLRenderer,
} from "three";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import type { SignalBox } from "./signalbox.ts";

/** How far a lever leans back at rest and forward when it is right over, in radians. */
const BACK = -0.3;
const OVER = 0.46;
const PIVOT = { y: 4, z: 150 };
const DRUM = 92;
const ARM = 304;

const PAINT = { read: 0xf0ad00, write: 0xc4201c, destructive: 0x17191a } as const;

type Rig = { arm: Group; catchBar: Object3D; x: number };

export type Layout = { width: number; height: number; places: number[]; stop: number; scale: number };

export class Room {
  private readonly renderer: WebGLRenderer;
  private readonly scene = new Scene();
  private readonly camera = new PerspectiveCamera();
  private readonly frame = new Group();
  private readonly sun = new DirectionalLight(0xfff3dc, 2.1);
  private readonly wall = new Mesh(new PlaneGeometry(1, 1), new ShadowMaterial({ opacity: 0.3, color: 0x04202f }));
  private readonly steel = new MeshStandardMaterial({ color: 0xd3d8da, metalness: 1, roughness: 0.24 });
  private readonly iron = new MeshStandardMaterial({ color: 0x24292b, metalness: 0.35, roughness: 0.55 });
  private readonly slot = new MeshStandardMaterial({ color: 0x050606, metalness: 0, roughness: 1 });
  private readonly brass = new MeshStandardMaterial({ color: 0xc89a45, metalness: 1, roughness: 0.3 });
  private rigs: Rig[] = [];
  private layout: Layout | null = null;

  private readonly box: SignalBox;

  constructor(canvas: HTMLCanvasElement, box: SignalBox) {
    this.box = box;
    this.renderer = new WebGLRenderer({ canvas, alpha: true, antialias: true, powerPreference: "low-power" });
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = PCFSoftShadowMap;
    const maker = new PMREMGenerator(this.renderer);
    this.scene.environment = maker.fromScene(new RoomEnvironment(), 0.03).texture;
    this.scene.environmentIntensity = 0.5;
    maker.dispose();
    this.wall.receiveShadow = true;
    this.sun.castShadow = true;
    this.sun.shadow.mapSize.set(2048, 1024);
    this.sun.shadow.radius = 5;
    this.scene.add(this.wall, this.frame, this.sun, this.sun.target, new HemisphereLight(0xe9f6ff, 0x3b2a1e, 0.45));
    this.camera.matrixAutoUpdate = true;
  }

  /** Build the frame for this policy and this size of bay. */
  fit(layout: Layout): void {
    this.layout = layout;
    const { width, height, scale } = layout;
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.setSize(width, height, false);
    this.aim(width, height, scale);
    this.wall.scale.set(width * 1.4, height * 2, 1);
    this.wall.position.set(width / 2, height / 2, 0);

    this.sun.position.set(width * 0.24, height * 3.2, 620);
    this.sun.target.position.set(width * 0.5, 0, 60);
    const { camera } = this.sun.shadow;
    Object.assign(camera, {
      left: -width * 0.62,
      right: width * 0.62,
      top: height * 1.2,
      bottom: -height * 1.2,
      near: 10,
      far: 2600,
    });
    camera.updateProjectionMatrix();

    this.frame.traverse((item) => {
      if (item instanceof Mesh) item.geometry.dispose();
    });
    this.frame.clear();
    this.rigs = [];
    this.casting(scale, [...layout.places, layout.stop]);
    const { policy, plan } = this.box;
    for (const [index, name] of plan.rows.entries()) {
      const cap = policy.capabilities.get(name)!;
      this.rigs.push(this.lever(layout.places[index]!, scale, PAINT[cap.risk], String(index + 1), cap.approvals));
    }
    this.rigs.push(this.lever(layout.stop, scale * 1.08, "chevrons", "", 0));
    this.draw();
  }

  /** An eye above the frame, with the picture shifted so the wall stays square to the page. */
  private aim(width: number, height: number, scale: number): void {
    const far = 2300 * scale + 300;
    const eye = height + 640 * scale;
    const near = 100;
    const onWall = near / far;
    this.camera.position.set(width / 2, eye, far);
    this.camera.updateMatrixWorld();
    this.camera.projectionMatrix.makePerspective(
      (-width / 2) * onWall,
      (width / 2) * onWall,
      (height - eye) * onWall,
      -eye * onWall,
      near,
      far + 500,
      this.camera.coordinateSystem,
    );
    this.camera.projectionMatrixInverse.copy(this.camera.projectionMatrix).invert();
  }

  /** The curved iron cover the levers rise through, with a worn steel strip each side of a slot. */
  private casting(scale: number, places: number[]): void {
    const drum = new Group();
    drum.position.set(0, PIVOT.y * scale, PIVOT.z * scale);
    const curve = (radius: number, length: number, x: number, material: Material, from = -1.35, to = 1.35) => {
      const shell = new Mesh(new CylinderGeometry(radius, radius, length, 48, 1, false, Math.PI / 2 + from, to - from), material);
      shell.rotation.z = Math.PI / 2;
      shell.position.x = x;
      shell.receiveShadow = true;
      drum.add(shell);
      return shell;
    };
    const left = Math.min(...places) - 62 * scale;
    const right = Math.max(...places) + 62 * scale;
    curve(DRUM * scale, right - left, (left + right) / 2, this.iron).castShadow = true;
    for (const x of places) {
      curve((DRUM + 0.8) * scale, 24 * scale, x, this.slot, -0.62, 0.72);
      for (const side of [-1, 1]) curve((DRUM + 2.6) * scale, 4 * scale, x + side * 14.5 * scale, this.steel, -0.7, 0.8);
    }
    for (const x of [left, right]) curve((DRUM + 5) * scale, 9 * scale, x, this.brass);
    this.frame.add(drum);
  }

  private lever(x: number, s: number, paint: number | "chevrons", number: string, bands: number): Rig {
    const arm = new Group();
    arm.position.set(x, PIVOT.y * Math.min(s, 1), PIVOT.z * Math.min(s, 1));
    const add = (mesh: Mesh, y: number, z = 0) => {
      mesh.position.set(0, y * s, z * s);
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      arm.add(mesh);
      return mesh;
    };
    const coat =
      paint === "chevrons"
        ? new MeshStandardMaterial({ map: chevrons(), roughness: 0.75, envMapIntensity: 0.4 })
        : new MeshStandardMaterial({ color: paint, roughness: 0.75, envMapIntensity: 0.4 });
    const white = new MeshStandardMaterial({ color: 0xf3f4ee, roughness: 0.32 });

    const low = 70;
    const high = 216;
    const body = new BoxGeometry(17 * s, (high - low) * s, 11 * s, 1, 1, 1);
    taper(body, 0.72);
    add(new Mesh(body, coat), (low + high) / 2);
    for (let band = 0; band < bands; band += 1)
      add(new Mesh(new BoxGeometry(18.6 * s, 13 * s, 12.6 * s), white), 196 - band * 22);
    add(new Mesh(new BoxGeometry(18 * s, 7 * s, 14 * s), this.steel), high + 2);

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
    ].map(([r, y]) => new Vector2(r! * s, y! * s));
    add(new Mesh(new LatheGeometry(grip, 24), this.steel), high + 4);

    // The catch handle, which comes back to the grip while a hand is on it.
    const path = new CatmullRomCurve3(
      [
        [0, -34, 9],
        [0, 2, 12],
        [0, 14, 19],
        [0, 44, 22],
        [0, 62, 20],
      ].map(([a, b, c]) => new Vector3(a! * s, b! * s, c! * s)),
    );
    const catchBar = new Mesh(new TubeGeometry(path, 28, 2.5 * s, 10), this.steel);
    add(catchBar, high + 6);
    add(new Mesh(new CylinderGeometry(1.9 * s, 1.9 * s, 112 * s, 8), this.steel), high - 76, 8.6);

    if (number) {
      const plate = new Mesh(
        new CircleGeometry(12.5 * s, 32),
        new MeshStandardMaterial({ map: numeral(number), roughness: 0.9, envMapIntensity: 0.3 }),
      );
      add(plate, 122, 11.4);
      add(new Mesh(new CylinderGeometry(14 * s, 14 * s, 3 * s, 32), this.brass), 122, 9.4).rotation.x = Math.PI / 2;
      plate.castShadow = false;
    }
    this.frame.add(arm);
    return { arm, catchBar, x };
  }

  /** Put every lever where the box says it is, and draw. */
  draw(): void {
    if (!this.layout) return;
    for (const [index, lever] of [...this.box.levers, this.box.stopLever].entries()) {
      const rig = this.rigs[index];
      if (!rig) continue;
      // A lever thrown against its lock shivers in the frame.
      const shake = this.box.instant ? 0 : Math.sin(lever.knock * 44) * lever.knock * lever.knock;
      rig.arm.rotation.x = BACK + (OVER - BACK) * lever.at + shake * 0.012;
      rig.arm.rotation.z = shake * 0.014;
      rig.catchBar.rotation.x = lever.held ? -0.13 : 0;
    }
    this.renderer.render(this.scene, this.camera);
  }

  /** How far down the page, in pixels, a hand moves to bring a lever right over. */
  get travel(): number {
    return ARM * 0.36 * (this.layout?.scale ?? 1);
  }

  dispose(): void {
    this.renderer.dispose();
  }
}

/** Narrow a bar towards its top. */
function taper(shape: BoxGeometry, top: number): void {
  const at = shape.getAttribute("position");
  const { height } = shape.parameters;
  for (let i = 0; i < at.count; i += 1) {
    const by = 1 + (top - 1) * (at.getY(i) / height + 0.5);
    at.setX(i, at.getX(i) * by);
    at.setZ(i, at.getZ(i) * by);
  }
}

function painted(width: number, height: number, paint: (c: CanvasRenderingContext2D) => void): CanvasTexture {
  const canvas = Object.assign(document.createElement("canvas"), { width, height });
  paint(canvas.getContext("2d")!);
  const texture = new CanvasTexture(canvas);
  texture.colorSpace = SRGBColorSpace;
  texture.anisotropy = 8;
  return texture;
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
