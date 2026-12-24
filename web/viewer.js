import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { readMlnk, pointAt, layerOf } from "./mlnk.js";
import { t, translateDom } from "./i18n.js";

translateDom();

const EXTRUDE = 0x80;
// Assembly-sheet palette: graphite sheet, paper-white ink, cobalt only for the layer being added.
const SHEET = 0x121416, PLATE = 0x1a1d20, INK = 0xe9ebe6, DIM = 0x5c625d, GRID = 0x2c312d, COBALT = 0x6e8bff, RULE = 0x3a3f3b;
const $ = (id) => document.getElementById(id);

// ---------- renderer, camera
const view = $("view");
// No MSAA on 2× screens: lines stay crisp there, and it saves a big multisample buffer and fill work.
const renderer = new THREE.WebGLRenderer({ antialias: devicePixelRatio < 2, alpha: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
view.prepend(renderer.domElement);
const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(30, 1, 10, 20000); // near 10 mm: depth precision for lines that sit close together
// As in a slicer: left drag turns, right (or two-finger) drag moves the view, wheel zooms to the cursor.
const controls = new OrbitControls(camera, renderer.domElement);
Object.assign(controls, {
  enableDamping: true, maxPolarAngle: Math.PI * 0.49, zoomToCursor: true, minDistance: 40,
});

// Line-art solids: a flat fill that hides what is behind it, outlined in ink.
const fill = (color) => new THREE.MeshBasicMaterial({ color, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1 });
const line = (color) => new THREE.LineBasicMaterial({ color });
const edgeMat = { [INK]: line(INK), [DIM]: line(DIM) };
// Posts, top frame and rails that pass in front of the print open up in an oval around it, with a stippled
// rim like a cut-away in an assembly drawing. hole: centre and radii in device pixels, see aimHole.
const hole = { value: new THREE.Vector4(0, 0, 1e-3, 1e-3) }, holeZ = { value: 0 };
function cutaway(mat) {
  mat.onBeforeCompile = (s) => {
    Object.assign(s.uniforms, { hole, holeZ });
    s.fragmentShader = "uniform vec4 hole;\nuniform float holeZ;\n" + s.fragmentShader.replace("#include <clipping_planes_fragment>", `
      vec2 q = (gl_FragCoord.xy - hole.xy) / hole.zw;
      float r = dot(q, q);
      if (gl_FragCoord.z < holeZ && (r < 0.7 || r < 1.0 && mod(floor(gl_FragCoord.x / 3.0) + floor(gl_FragCoord.y / 3.0), 2.0) < 1.0)) discard;`);
  };
  return mat;
}
const cutEdge = { [INK]: cutaway(line(INK)), [DIM]: cutaway(line(DIM)) };
function drawn(parent, geo, face, edge = INK, x = 0, y = 0, z = 0, cut = false) {
  const g = new THREE.Group();
  g.add(new THREE.Mesh(geo, cut ? cutaway(fill(face)) : fill(face)), new THREE.LineSegments(new THREE.EdgesGeometry(geo, 30), (cut ? cutEdge : edgeMat)[edge]));
  g.position.set(x, y, z);
  parent.add(g);
  return g;
}
const box = (parent, w, h, d, face, edge, x, y, z, cut) => drawn(parent, new THREE.BoxGeometry(w, h, d), face, edge, x, y, z, cut);

// ---------- printer rig, sized from Klipper (see printer_info in server.py)
// bed: {shape: "rect", min: [x, y], max: [x, y], height} | {shape: "circle", radius, height}
const DEFAULT_BED = { shape: "rect", min: [0, 0], max: [256, 256], height: 256 };
let bed = null, bedKey = "", center = [0, 0], half = [128, 128], frame = null;
const rig = new THREE.Group();
scene.add(rig);

// Toolhead drawn as a hotend: carriage, heater block, cobalt nozzle. The group origin is the nozzle tip.
const HEAD_Y = 42; // carriage centre above the tip, where the gantry beam runs
const head = new THREE.Group();
const nozzle = new THREE.Mesh(new THREE.ConeGeometry(5, 12, 20), new THREE.MeshBasicMaterial({ color: COBALT }));
nozzle.rotation.x = Math.PI;
nozzle.position.y = 6;
head.add(nozzle);
box(head, 24, 10, 24, SHEET, INK, 0, 17, 0); // heater block
box(head, 46, 40, 46, SHEET, INK, 0, HEAD_Y + 2, 0); // carriage + heatsink
scene.add(head);

// G-code (machine) coordinates -> scene: x right, y up, z towards the viewer, plate centred.
const toScene = (X, Y, Z, v = new THREE.Vector3()) => v.set(X - center[0], Z, center[1] - Y);

function buildRig(b) {
  bed = b;
  rig.traverse((o) => o.geometry?.dispose());
  rig.clear();
  const top = b.height + 34;
  if (b.shape === "circle") { // delta: round plate, three towers, no gantry
    const r = b.radius;
    center = [0, 0];
    half = [r, r];
    drawn(rig, new THREE.CylinderGeometry(r, r, 4, 96), PLATE, INK, 0, -2, 0);
    drawn(rig, new THREE.CylinderGeometry(r + 14, r + 14, 8, 96), SHEET, DIM, 0, -8, 0);
    const grid = new THREE.PolarGridHelper(r - 1, 12, 6, 96, GRID, GRID); // 1 mm inside the ink rim, see rect grid
    grid.position.y = 0.1;
    rig.add(grid);
    for (const a of [90, 210, 330]) {
      const rad = (a * Math.PI) / 180, R = r + 26;
      box(rig, 12, top, 12, SHEET, DIM, R * Math.cos(rad), top / 2 - 12, -R * Math.sin(rad), true);
    }
    frame = { fx: r + 26, fz: r + 26, top, beams: null };
  } else {
    const w = b.max[0] - b.min[0], d = b.max[1] - b.min[1];
    center = [(b.min[0] + b.max[0]) / 2, (b.min[1] + b.max[1]) / 2];
    half = [w / 2, d / 2];
    const fx = w / 2 + 16, fz = d / 2 + 16;
    for (const sx of [-1, 1]) for (const sz of [-1, 1]) box(rig, 7, top, 7, SHEET, DIM, sx * fx, top / 2 - 12, sz * fz, true);
    for (const s of [-1, 1]) {
      box(rig, 2 * fx + 7, 7, 7, SHEET, DIM, 0, top - 12, s * fz, true);
      box(rig, 7, 7, 2 * fz + 7, SHEET, DIM, s * fx, top - 12, 0, true);
    }
    box(rig, w + 24, 8, d + 24, SHEET, DIM, 0, -8, 0); // bed carrier
    box(rig, w, 4, d, PLATE, INK, 0, -2, 0); // build plate
    // inner grid lines only: a border would sit on the plate's ink edge and flicker against it
    const pts = [];
    for (let i = 1; i < 16; i++) {
      const x = -w / 2 + (w * i) / 16, z = -d / 2 + (d * i) / 16;
      pts.push(x, 0.1, -d / 2, x, 0.1, d / 2, -w / 2, 0.1, z, w / 2, 0.1, z);
    }
    const gg = new THREE.BufferGeometry().setAttribute("position", new THREE.Float32BufferAttribute(pts, 3));
    rig.add(new THREE.LineSegments(gg, new THREE.LineBasicMaterial({ color: GRID })));
    frame = {
      fx, fz, top,
      beams: [box(rig, 2 * fx, 8, 10, SHEET, INK), box(rig, 8, 8, 2 * fz, SHEET, INK, -fx, 0, 0, true), box(rig, 8, 8, 2 * fz, SHEET, INK, fx, 0, 0, true)],
    };
  }
  fitCamera();
  placeHead(toScene(center[0], center[1], b.height * 0.75));
}

// Fit the whole rig, or just the print, in view at any aspect, keeping the 3/4 angle: project its bounding box,
// find the distance where it just fits, and centre it with a view offset. While the detail callout
// shows, fit into the larger free area left of it or below it, so the frame never runs behind the lens.
const VIEW_DIR = new THREE.Vector3(430, 230, 520).normalize();
const FIT_MARGIN = 0.9; // share of the free area the rig may fill; leaves room as it auto-rotates
const pivot = new THREE.Vector3(); // auto-rotation turns around the vertical axis through this point
let fitPrint = false;
try { fitPrint = localStorage.getItem("fit") === "print"; } catch { /* blocked storage: whole printer */ }
function fitCamera() {
  const W = view.clientWidth, H = view.clientHeight;
  if (!W || !H) return;
  const fx = (frame?.fx ?? half[0]) + 4, fz = (frame?.fz ?? half[1]) + 4, top = frame?.top ?? bed.height;
  let x0 = 0, y0 = 0, sw = W, sh = H;
  const co = $("callout");
  if (!co.hidden) {
    const v = view.getBoundingClientRect(), c = co.getBoundingClientRect(), gap = c.top - v.top;
    const left = c.left - v.left - gap, below = v.bottom - c.bottom - gap;
    if (Math.min(left, H) >= Math.min(W, below)) sw = left;
    else { y0 = H - below; sh = below; }
  }
  const lg = $("legend");
  if (fitPrint && !lg.hidden) { // the print sits lower and larger than the rig: keep it clear of the legend
    const right = lg.getBoundingClientRect().right - view.getBoundingClientRect().left;
    if (sw - right > W / 2) { x0 = right; sw -= right; }
  }
  const target = controls.target.set(0, top * 0.42, 0);
  const corners = [], print = fitPrint && model?.focus;
  if (print) { // the cylinder it sweeps while turning
    print.getCenter(target);
    const r = Math.max(10, Math.hypot(print.max.x - print.min.x, print.max.z - print.min.z) / 2);
    for (let a = 0; a < 12; a++) for (const y of [print.min.y, print.max.y])
      corners.push(new THREE.Vector3(target.x + r * Math.cos((a * Math.PI) / 6), y, target.z + r * Math.sin((a * Math.PI) / 6)));
  } else for (const x of [-fx, fx]) for (const y of [-12, top - 8]) for (const z of [-fz, fz]) corners.push(new THREE.Vector3(x, y, z));
  pivot.copy(target);
  camera.clearViewOffset();
  const pv = new THREE.Vector3();
  const extent = (dist) => { // projected box of the rig, in pixels: [width, height, centre x, centre y]
    camera.position.copy(VIEW_DIR).multiplyScalar(dist).add(target);
    camera.lookAt(target);
    camera.updateMatrixWorld();
    let x0 = Infinity, x1 = -Infinity, ya = Infinity, yb = -Infinity;
    for (const c of corners) {
      const p = pv.copy(c).project(camera);
      x0 = Math.min(x0, p.x); x1 = Math.max(x1, p.x); ya = Math.min(ya, p.y); yb = Math.max(yb, p.y);
    }
    return [(x1 - x0) * W / 2, (yb - ya) * H / 2, (x0 + x1 + 2) * W / 4, (2 - ya - yb) * H / 4];
  };
  let lo = 10, hi = 50000; // bisect the distance; the box shrinks as the camera backs off
  for (let i = 0; i < 40; i++) {
    const mid = (lo + hi) / 2, [ew, eh] = extent(mid);
    if (ew <= sw * FIT_MARGIN && eh <= sh * FIT_MARGIN) hi = mid; else lo = mid;
  }
  const [, , cx, cy] = extent(hi);
  camera.setViewOffset(W, H, cx - (x0 + sw / 2), cy - (y0 + sh / 2), W, H);
  controls.maxDistance = 6 * Math.hypot(2 * fx, top, 2 * fz);
  controls.update();
}

$("fit").addEventListener("click", () => {
  fitPrint = !fitPrint;
  try { localStorage.setItem("fit", fitPrint ? "print" : "printer"); } catch { /* not remembered */ }
  labelFit();
  fitCamera();
});
function labelFit() { $("fit").querySelector("span").textContent = t(fitPrint ? "fitPrint" : "fitPrinter"); }
labelFit();

// Keep the oval in the rig on the part of the print that is laid so far and the head above it.
const HEAD_H = 50; // mm
function aimHole() {
  const f = model?.shown && model.focus;
  if (!f) { hole.value.set(0, 0, 1e-3, 1e-3); return; }
  const top = THREE.MathUtils.clamp(head.position.y, f.min.y, f.max.y), v = new THREE.Vector3();
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
  for (const x of [f.min.x, f.max.x]) for (const y of [f.min.y, top + HEAD_H]) for (const z of [f.min.z, f.max.z]) {
    v.set(x, y, z).project(camera);
    x0 = Math.min(x0, v.x); x1 = Math.max(x1, v.x); y0 = Math.min(y0, v.y); y1 = Math.max(y1, v.y);
  }
  const { width: W, height: H } = renderer.domElement, pad = 24 * renderer.getPixelRatio();
  hole.value.set((x0 + x1 + 2) * W / 4, (y0 + y1 + 2) * H / 4, (x1 - x0) * W / 4 * 1.25 + pad, (y1 - y0) * H / 4 * 1.25 + pad);
  holeZ.value = (v.set((f.min.x + f.max.x) / 2, (f.min.y + top) / 2, (f.min.z + f.max.z) / 2).project(camera).z + 1) / 2;
}

function placeHead(v) {
  head.position.copy(v);
  if (!frame?.beams) return;
  const y = v.y + HEAD_Y;
  const [beamX, railL, railR] = frame.beams;
  beamX.position.set(0, y, v.z);
  railL.position.y = railR.position.y = y;
}

function setBed(b) {
  const key = JSON.stringify(b);
  if (key === bedKey) return;
  bedKey = key;
  buildRig(b);
  if (model) setModel(model.data); // positions depend on the plate centre
}

// ---------- model
let model = null; // see build()
setBed(DEFAULT_BED);

const NOT_THE_PRINT = new Set(["skirt", "tower", "other"]); // purge line, brim, prime tower: not worth framing
function build(data) {
  const { header, xyz, kinds } = data;
  const n = header.points, s = header.scale, [ox, oy, oz] = header.origin;
  const segBefore = new Uint32Array(n + 1);
  let segs = 0;
  for (let i = 0; i < n; i++) {
    segBefore[i] = segs;
    if (i > 0 && kinds[i] & EXTRUDE) segs++;
  }
  segBefore[n] = segs;

  // Positions stay in the file's quantized u16 machine coordinates (half the memory of floats);
  // the object matrix turns them into scene space, see toScene.
  const pos = new Uint16Array(segs * 6), types = new Uint8Array(segs), toolOf = new Uint16Array(segs);
  const cats = header.types.map(category), framed = cats.map((c) => !NOT_THE_PRINT.has(c));
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  const tools = header.tools ?? [], spans = [{ tool: 0, a: 0, b: 0, len: 0 }]; // stretches printed with one tool
  for (let i = 1, k = 0, next = 0, span = spans[0]; i < n; i++) {
    while (next < tools.length && tools[next][0] <= i) spans.push(span = { tool: tools[next++][1], a: k, b: k, len: 0 });
    if (!(kinds[i] & EXTRUDE)) continue;
    const p = 6 * k, q = 3 * i - 3, type = kinds[i] & 0x7f;
    for (let j = 0; j < 6; j++) pos[p + j] = xyz[q + j];
    if (framed[type]) for (let j = 0; j < 3; j++) {
      if (pos[p + 3 + j] < lo[j]) lo[j] = pos[p + 3 + j];
      if (pos[p + 3 + j] > hi[j]) hi[j] = pos[p + 3 + j];
    }
    const dx = pos[p + 3] - pos[p], dy = pos[p + 4] - pos[p + 1];
    span.len += Math.sqrt(dx * dx + dy * dy);
    types[k] = type;
    toolOf[k] = span.tool;
    span.b = ++k;
  }
  const M = new THREE.Matrix4().set(
    1 / s, 0, 0, ox - center[0],
    0, 0, 1 / s, oz,
    0, -1 / s, 0, center[1] - oy,
    0, 0, 0, 1);

  const posAttr = new THREE.BufferAttribute(pos, 3);
  const colAttr = new THREE.BufferAttribute(new Uint8Array(segs * 6), 3, true);
  // Three views of the same buffers, only index and draw range differ: the covered layers, the ones on top
  // of them in full detail, and the layer being printed.
  const painted = new THREE.LineBasicMaterial({ vertexColors: true });
  const group = new THREE.Group();
  const [shell, done, current] = [painted, painted, new THREE.LineBasicMaterial({ color: COBALT })].map((mat) => {
    const geo = new THREE.BufferGeometry().setAttribute("position", posAttr).setAttribute("color", colAttr);
    const o = new THREE.LineSegments(geo, mat);
    Object.assign(o, { frustumCulled: false, matrixAutoUpdate: false, matrixWorldNeedsUpdate: true });
    o.matrix.copy(M);
    group.add(o);
    return o;
  });
  scene.add(group);
  const focus = lo[0] <= hi[0] ? new THREE.Box3().setFromPoints([lo, hi].map((c) => new THREE.Vector3(...c).applyMatrix4(M))) : null;
  const m = { data, group, shell, done, current, segBefore, colAttr, pos, M, types, toolOf, cats, spans, focus, segs, shown: true };
  index(m);
  paint(m);
  return m;
}

// ---------- which segments are drawn
// Legend switches hide feature types ("t3") and filaments ("f1"). The shell also leaves out what the walls
// around it cover, a quarter of a supported print and more of a solid one, for views too coarse to see between
// the lines.
const hidden = new Set();
const INSIDE = new Set(["inner", "sparse", "solid", "gap", "bottom", "bridge"]);
const COARSE = 0.15; // mm per device pixel, about where gaps open between layers
let coarse = true, fromLayer = 0;
function index(m) {
  const { types, toolOf, cats, segs } = m;
  const toolOk = Array.from({ length: Math.max(...m.spans.map((s) => s.tool)) + 1 }, (_, i) => !hidden.has(`f${i}`));
  const pick = (typeOk) => {
    let n = 0;
    for (let k = 0; k < segs; k++) if (typeOk[types[k]] && toolOk[toolOf[k]]) n++;
    if (n === segs) return null; // everything: no index needed
    const a = new Uint32Array(n * 2);
    for (let k = 0, j = 0; k < segs; k++) if (typeOk[types[k]] && toolOk[toolOf[k]]) { a[j++] = 2 * k; a[j++] = 2 * k + 1; }
    return new THREE.BufferAttribute(a, 1);
  };
  const typeOk = cats.map((_, i) => !hidden.has(`t${i}`));
  const full = pick(typeOk);
  m.done.geometry.setIndex(full);
  m.current.geometry.setIndex(full);
  m.shell.geometry.setIndex(hidden.size ? full : pick(cats.map((c) => !INSIDE.has(c)))); // with walls hidden the inside shows
}
// Draw segments a..b-1 of an object: positions of a and b in its index, which is sorted.
function drawRange({ geometry: g }, a, b) {
  const at = (seg) => {
    if (!g.index) return seg * 2;
    let lo = 0, hi = g.index.count / 2;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (g.index.array[2 * mid] < 2 * seg) lo = mid + 1; else hi = mid; }
    return lo * 2;
  };
  const s = at(a);
  g.setDrawRange(s, Math.max(0, at(b) - s));
}
function drawLayers() {
  const { data: { layerStarts: ls }, segBefore, end, layerSeg } = model;
  const start = Math.min(segBefore[ls[fromLayer]], end), top = Math.max(start, layerSeg);
  const split = coarse ? THREE.MathUtils.clamp(segBefore[ls[Math.max(shownLayer - 3, 0)]], start, top) : start;
  drawRange(model.shell, start, split);
  drawRange(model.done, split, top);
  drawRange(model.current, top, end);
}

function setModel(data) {
  if (model) {
    scene.remove(model.group);
    for (const o of model.group.children) o.geometry.dispose();
  }
  if (model?.data !== data) { hidden.clear(); fromLayer = 0; }
  model = build(data);
  lens.layer = -1;
  $("layer").max = $("layer-from").max = data.header.layers;
  $("layer-from").value = fromLayer;
  if (fitPrint) fitCamera();
}

function point(i, v = new THREE.Vector3()) {
  const { xyz, header: { scale: s, origin: [ox, oy, oz] } } = model.data;
  return toScene(xyz[3 * i] / s + ox, xyz[3 * i + 1] / s + oy, xyz[3 * i + 2] / s + oz, v);
}

// ---------- colours: alternating ink layers, or by slicer feature type (;TYPE:)
// Line art: outer walls of every 10th layer drawn brighter, like index contours on a survey map.
const INK_INKS = { wall: [233, 235, 230], stripes: [[112, 119, 113], [92, 98, 93]] };
// Filament colour, adjusted only where it would vanish on the graphite sheet: black is lifted to a
// visible grey. Index contours are the colour mixed 30% towards ink.
function filamentInks(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex ?? "");
  if (!m) return null;
  const n = parseInt(m[1], 16);
  let c = [n >> 16, (n >> 8) & 255, n & 255];
  const lum = (v) => (0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2]) / 255;
  const mix = (a, b, t) => a.map((x, i) => Math.round(x + (b[i] - x) * t));
  const ink = INK_INKS.wall, L = lum(c);
  if (L < 0.32) c = mix(c, ink, (0.32 - L) / (lum(ink) - L));
  return { wall: mix(c, ink, 0.3), stripes: [c, c.map((x) => Math.round(x * 0.84))] };
}
let filament = []; // slicer filament colours, "#rrggbb" per tool (T0, T1, …)
const CATEGORY = { // no cobalt here: cobalt is reserved for the layer being printed
  outer: 0xe9ebe6, inner: 0x9aa298, overhang: 0xb79cff, sparse: 0xd0705f, solid: 0xc77dd6, top: 0xf2c14e,
  bottom: 0x7fd1c7, bridge: 0x4fb39a, gap: 0xc9c4b4, skirt: 0x6f766e, support: 0x6cc46a,
  supportInterface: 0x3e8f3c, tower: 0x8b918a, ironing: 0xf5a3c7, other: 0x5c625d,
};
// Orca/Prusa/Bambu/Super names ("Outer wall", "External perimeter", "Internal infill")
// and Cura names ("WALL-OUTER", "SKIN", "FILL") map onto the same categories.
function category(name) {
  const n = name.toLowerCase();
  if (/support.?(interface|transition)/.test(n)) return "supportInterface";
  if (n.includes("support")) return "support";
  if (n.includes("overhang")) return "overhang";
  if (/outer|external/.test(n)) return "outer";
  if (/wall|perimeter/.test(n)) return "inner";
  if (n.includes("bridge")) return "bridge";
  if (n.includes("top")) return "top";
  if (n.includes("bottom")) return "bottom";
  if (n.includes("gap")) return "gap";
  if (/sparse|internal infill|^fill$|^infill$/.test(n)) return "sparse";
  if (/solid|skin/.test(n)) return "solid";
  if (/skirt|brim/.test(n)) return "skirt";
  if (/tower|wipe/.test(n)) return "tower";
  if (n.includes("ironing")) return "ironing";
  return "other";
}
const rgb = (hex) => [hex >> 16, (hex >> 8) & 255, hex & 255];
const hexCss = (hex) => `#${hex.toString(16).padStart(6, "0")}`;
let colorMode = "layers";

const WALLS = new Set(["outer", "inner", "overhang", "support", "tower"]);
const LIGHT = [0.42, 0.91]; // from the front right of the plate, fixed to the model like hill shading on a map
function tintLens(m) { // the lens looks straight down: no wall shading, brighter ink
  const { color } = lens.laid.geometry.attributes;
  for (let k = 0; k < color.count / 2; k++) {
    const c = m.flat(lens.a + k);
    color.array.set(c, 6 * k);
    color.array.set(c, 6 * k + 3);
  }
  color.needsUpdate = lens.dirty = true;
}
function paint(m) {
  const { data: { header, layerStarts: ls }, cats, types, toolOf, pos, segBefore } = m;
  const col = m.colAttr.array, byType = colorMode === "type";
  // three.js treats vertex colours as linear and converts the output to sRGB, so convert our sRGB picks first
  const lin = (c) => c.map((v) => 255 * THREE.MathUtils.clamp(new THREE.Color().setRGB(v / 255, 0, 0, THREE.SRGBColorSpace).r, 0, 1));
  const typeRgb = cats.map((c) => lin(rgb(CATEGORY[c])));
  const outer = cats.map((c) => c === "outer"), wall = cats.map((c) => WALLS.has(c));
  const used = [...new Set(m.spans.filter((s) => s.b > s.a).map((s) => s.tool))].sort((a, b) => a - b);
  const raws = [], inks = [];
  for (const tl of used) {
    raws[tl] = filamentInks(filament[tl] ?? filament[0]) ?? INK_INKS;
    inks[tl] = { wall: lin(raws[tl].wall), stripes: raws[tl].stripes.map(lin) };
  }
  for (let layer = 0; layer < ls.length - 1; layer++) {
    for (let k = segBefore[ls[layer]], b = segBefore[ls[layer + 1]]; k < b; k++) {
      const type = types[k], j = 6 * k, ink = inks[toolOf[k]];
      const c = byType ? typeRgb[type] : outer[type] && layer % 10 === 0 ? ink.wall : ink.stripes[layer % 2];
      let f = 1;
      if (wall[type]) { // darker the more a wall turns away from the light
        const dx = pos[j + 3] - pos[j], dy = pos[j + 4] - pos[j + 1], len = Math.sqrt(dx * dx + dy * dy);
        if (len) f = 0.45 + 0.55 * Math.abs(dx * LIGHT[1] - dy * LIGHT[0]) / len;
      }
      col[j] = col[j + 3] = c[0] * f;
      col[j + 1] = col[j + 4] = c[1] * f;
      col[j + 2] = col[j + 5] = c[2] * f;
    }
  }
  m.colAttr.needsUpdate = true;
  m.flat = (k) => byType ? typeRgb[types[k]] : inks[toolOf[k]].wall;
  if (lens.planned && m === model) tintLens(m); // while a new model is built the lens still holds the old one

  // Legend: feature types, or the filaments when more than one is printed. Each row switches its lines off and on.
  const row = (key, css, text) => {
    const li = document.createElement("li"), b = document.createElement("button");
    b.type = "button";
    b.dataset.key = key;
    b.style.setProperty("--c", css);
    b.title = t("legendHint");
    b.setAttribute("aria-pressed", !hidden.has(key));
    b.append(text, document.createElement("small"));
    li.append(b);
    return li;
  };
  const count = new Array(cats.length).fill(0);
  for (const type of types) count[type]++;
  $("legend").replaceChildren(...byType
    ? cats.map((c, i) => [c, i]).filter(([, i]) => count[i]).sort((a, b) => count[b[1]] - count[a[1]]).map(([c, i]) => row(`t${i}`, hexCss(CATEGORY[c]), header.types[i]))
    : used.map((tl) => row(`f${tl}`, `rgb(${raws[tl].stripes[0].join(" ")})`, t("filamentN", { n: tl + 1 }))));
  $("legend").hidden = !byType && used.length < 2;
  if (last) showFilament();
}
$("legend").addEventListener("click", (e) => {
  const b = e.target.closest("button");
  if (!b) return;
  const on = hidden.delete(b.dataset.key);
  if (!on) hidden.add(b.dataset.key);
  b.setAttribute("aria-pressed", on);
  index(model);
  drawLayers();
});

$("color-mode").addEventListener("click", () => {
  colorMode = colorMode === "type" ? "layers" : "type";
  $("color-mode").querySelector("span").textContent = t(colorMode === "type" ? "colorsType" : "colorsLayers");
  if (model) paint(model);
});

const tmp = new THREE.Vector3();

// ---------- detail callout: the current layer seen from above, in a round lens
const lens = {
  renderer: new THREE.WebGLRenderer({ antialias: true, alpha: true }),
  scene: new THREE.Scene(),
  camera: new THREE.OrthographicCamera(-1, 1, 1, -1, -1000, 1000),
  planned: null, laid: null, tip: null, layer: -1, a: 0, centre: new THREE.Vector3(), dirty: true,
  bb: new THREE.Box3(), counted: 0, slice: null, end: 0, tipFrom: 0,
};
lens.renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
$("lens").append(lens.renderer.domElement);
lens.camera.up.set(0, 0, -1); // machine +Y points up in the lens
lens.camera.position.set(0, 500, 0);
lens.camera.lookAt(0, 0, 0);

function lensLayer(L) {
  const { data, segBefore, pos, M } = model;
  const ls = data.layerStarts;
  const a = segBefore[ls[L]], b = segBefore[Math.min(ls[L + 1], data.header.points)];
  if (lens.planned) {
    lens.scene.remove(lens.planned, lens.laid, lens.tip);
    lens.planned.geometry.dispose();
  }
  lens.layer = L;
  lens.a = a;
  if (b <= a) { lens.planned = lens.laid = lens.tip = null; return; }
  lens.slice = pos.subarray(a * 6, b * 6);
  lens.bb.makeEmpty();
  lens.counted = 0;
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.BufferAttribute(lens.slice, 3));
  geo.setAttribute("color", new THREE.BufferAttribute(new Uint8Array((b - a) * 6), 3, true));
  // planned contour, what is laid in its own colours, and the last bit behind the nozzle in cobalt
  lens.planned = new THREE.LineSegments(geo, line(RULE));
  lens.laid = new THREE.LineSegments(geo, new THREE.LineBasicMaterial({ vertexColors: true }));
  lens.tip = new THREE.LineSegments(geo, line(COBALT));
  for (const o of [lens.planned, lens.laid, lens.tip]) { o.frustumCulled = false; o.matrixAutoUpdate = false; o.matrix.copy(M); o.matrixWorldNeedsUpdate = true; }
  lens.scene.add(lens.planned, lens.laid, lens.tip);
  tintLens(model);
}

// The lens frames what has been laid on this layer so far (growing, never shrinking, so it does not jump),
// so the contour fills the circle instead of the whole plate's worth of objects.
const LENS_MIN_R = 12; // mm
const TIP = 25; // mm of cobalt behind the nozzle
function updateLens(L, endSeg) {
  if (L !== lens.layer) lensLayer(L);
  if (!lens.planned) return;
  const total = lens.slice.length / 6;
  lens.end = Math.min(Math.max(endSeg - lens.a, 0), total);
  if (lens.end < lens.counted) { lens.bb.makeEmpty(); lens.counted = 0; } // scrubbed back
  const p = lens.slice, v = tmp;
  for (let i = lens.counted * 6, e = Math.max(lens.end, 1) * 6; i < e; i += 3) lens.bb.expandByPoint(v.set(p[i], p[i + 1], p[i + 2]).applyMatrix4(model.M));
  lens.counted = lens.end;
  lens.tipFrom = lens.end;
  for (let len = 0, max = TIP * model.data.header.scale; lens.tipFrom > 0 && len < max;) {
    const j = --lens.tipFrom * 6;
    len += Math.hypot(p[j + 3] - p[j], p[j + 4] - p[j + 1]);
  }
  lens.bb.getCenter(lens.centre);
  const r = Math.max(LENS_MIN_R, Math.hypot(lens.bb.max.x - lens.bb.min.x, lens.bb.max.z - lens.bb.min.z) / 2 * 1.06 + 2); // corners stay inside the circle
  Object.assign(lens.camera, { left: -r, right: r, top: r, bottom: -r });
  lens.camera.position.set(lens.centre.x, lens.centre.y + 500, lens.centre.z);
  lens.camera.lookAt(lens.centre);
  lens.camera.updateProjectionMatrix();
  lens.dirty = true;
  $("callout-label").textContent = t("layerN", { n: L });
}

function renderLens() {
  const el = $("lens");
  const w = el.clientWidth;
  if (!w || !lens.planned) return;
  if (lens.renderer.domElement.width !== Math.round(w * lens.renderer.getPixelRatio())) { lens.renderer.setSize(w, w); lens.dirty = true; }
  if (!lens.dirty) return;
  lens.dirty = false;
  const geo = lens.planned.geometry;
  lens.renderer.clear();
  lens.renderer.autoClear = false;
  for (const [o, from, to] of [[lens.planned, 0, Infinity], [lens.laid, 0, lens.end], [lens.tip, lens.tipFrom, lens.end]]) {
    for (const x of lens.scene.children) x.visible = x === o;
    geo.setDrawRange(from * 2, (to - from) * 2);
    lens.renderer.render(lens.scene, lens.camera);
  }
  lens.renderer.autoClear = true;
}

// Leader line from the lens edge to the layer in the 3D view.
function placeLeader() {
  const on = !$("callout").hidden && lens.planned;
  $("leader").toggleAttribute("hidden", !on); // SVG elements have no .hidden property
  if (!on) return;
  const vr = view.getBoundingClientRect(), lr = $("lens").getBoundingClientRect();
  const cx = lr.left - vr.left + lr.width / 2, cy = lr.top - vr.top + lr.height / 2, r = lr.width / 2;
  tmp.copy(lens.centre).project(camera);
  const tx = ((tmp.x + 1) / 2) * vr.width, ty = ((1 - tmp.y) / 2) * vr.height;
  const dx = tx - cx, dy = ty - cy, d = Math.hypot(dx, dy) || 1;
  const line = $("leader-line"), dot = $("leader-dot");
  line.setAttribute("x1", cx + (dx / d) * r); line.setAttribute("y1", cy + (dy / d) * r);
  line.setAttribute("x2", tx); line.setAttribute("y2", ty);
  dot.setAttribute("cx", tx); dot.setAttribute("cy", ty);
}

// ---------- reveal
let shownLayer = 0, shownPoint = -1;
// Show everything printed up to and including point p; highlight=false paints the last layer too.
function reveal(p, highlight = true) {
  const { data, segBefore } = model;
  p = Math.min(p, data.header.points - 1);
  const end = segBefore[p + 1];
  const layer = layerOf(data.layerStarts, Math.max(p, 0));
  model.end = end;
  model.layerSeg = highlight ? segBefore[data.layerStarts[layer]] : end;
  if (layer < fromLayer) $("layer-from").value = fromLayer = layer;
  shownLayer = layer;
  shownPoint = p;
  drawLayers();
  if (p >= 0) placeHead(point(p));
  updateLens(layer, end);
  $("layer").value = layer;
  $("layer-val").textContent = fromLayer ? `${fromLayer}–${layer}` : `${layer} / ${data.header.layers}`;
  $("big").textContent = layer;
  $("total").textContent = `/ ${data.header.layers}`;
  return layer;
}

function resize() {
  renderer.setSize(view.clientWidth, view.clientHeight);
  camera.aspect = view.clientWidth / view.clientHeight;
  camera.updateProjectionMatrix();
  if (bed) fitCamera();
}
new ResizeObserver(resize).observe(view);
// Full frame rate while the user drags; otherwise (auto-rotation, live updates) 30 fps is plenty
// and halves the GPU work of redrawing a million-segment model.
let interacting = false, lastFrame = -Infinity, restUntil = 0;
const REST = 4000; // ms without auto-rotation after the user let go, time to look
controls.addEventListener("start", () => { interacting = true; });
controls.addEventListener("end", () => { interacting = false; restUntil = performance.now() + REST; });
// Own auto-rotation: OrbitControls turns around its target, which would swing a moved model around the
// screen. Turning camera and target together about the fitted centre spins the model where it stands.
const UP = new THREE.Vector3(0, 1, 0), SPIN = -Math.PI / 3600; // per frame, a turn takes 2 min at 60 fps
renderer.setAnimationLoop((time) => {
  tick(time);
  if (!interacting && time > restUntil) for (const v of [camera.position, controls.target]) v.sub(pivot).applyAxisAngle(UP, SPIN).add(pivot);
  controls.update();
  if (!interacting && time - lastFrame < 32) return;
  lastFrame = time;
  if (model) {
    const mmPerPixel = 2 * camera.position.distanceTo(controls.target) * Math.tan((camera.fov * Math.PI) / 360) / renderer.domElement.height;
    if (coarse !== (coarse = mmPerPixel > COARSE) && model.end != null) drawLayers();
  }
  aimHole();
  renderer.render(scene, camera);
  renderLens();
  placeLeader();
});

// ---------- manual scrubbing vs following the print
let follow = true, last = null;
function setFollow(on) {
  follow = on;
  if (on) setPlaying(false);
  $("follow").dataset.live = on;
  $("follow").title = t(on ? "followOn" : "followOff");
  if (last) apply(last); // jumps back to the printer's position when following
}
function manualLayer(L) {
  if (!model) return;
  setPlaying(false);
  setFollow(false);
  L = Math.max(0, Math.min(L, model.data.header.layers));
  reveal(model.data.layerStarts[L + 1] - 1);
}
$("follow").addEventListener("click", () => setFollow(true));
$("layer").addEventListener("input", (e) => manualLayer(+e.target.value));
$("layer-from").addEventListener("input", (e) => { // cuts the print open from below; the live view keeps following
  if (!model) return;
  e.target.value = fromLayer = Math.min(+e.target.value, shownLayer);
  reveal(shownPoint, model.layerSeg < model.end);
});
addEventListener("keydown", (e) => {
  const d = e.target.id !== "layer-from" && { ArrowRight: 1, ArrowLeft: -1 }[e.key];
  if (d) { manualLayer(shownLayer + d); e.preventDefault(); }
  else if (e.key === " " && e.target === document.body) { setPlaying(!playing); e.preventDefault(); }
});

// ---------- playback: replays the print move by move (not real time; 1× = whole print in 10 min)
const SPEEDS = [1, 2, 5, 10, 20];
const BASE_SECONDS = 600;
let playing = false, speedIdx = 0, playPos = 0, lastT = 0;
function setPlaying(on) {
  playing = on && !!model;
  $("play").dataset.playing = playing;
  $("play").setAttribute("aria-label", t(playing ? "pause" : "play"));
  if (!playing) return;
  setFollow(false);
  playPos = shownPoint >= model.data.header.points - 1 ? 0 : Math.max(shownPoint, 0);
  lastT = performance.now();
}
function tick(time) {
  if (!playing) return;
  const n = model.data.header.points;
  playPos += (n / BASE_SECONDS) * SPEEDS[speedIdx] * Math.min(time - lastT, 100) / 1000;
  lastT = time;
  if (playPos >= n - 1) { reveal(n - 1, false); setPlaying(false); }
  else reveal(Math.floor(playPos));
}
$("play").addEventListener("click", () => setPlaying(!playing));
$("speed").addEventListener("click", () => {
  speedIdx = (speedIdx + 1) % SPEEDS.length;
  $("speed").textContent = `${SPEEDS[speedIdx]}×`;
});

// ---------- HUD
const STATES = { // print_stats.state -> [string key, tone]
  printing: ["printing", "live"], paused: ["paused", "warn"], complete: ["complete", "ok"],
  cancelled: ["cancelled", "warn"], error: ["error", "bad"], standby: ["standby", "idle"],
};

function headline(label, tone, sub = "") {
  document.body.dataset.tone = tone;
  const plate = $("state-label");
  if (plate.textContent !== label) { // restart the two-frame step
    plate.textContent = label;
    plate.style.animation = "none";
    void plate.offsetWidth;
    plate.style.animation = "";
  }
  $("state-detail").textContent = sub;
}

function heater(id, h, withTarget = true) {
  const val = $(`${id}-val`);
  val.textContent = h?.temperature == null ? "–" : `${Math.round(h.temperature)}°`;
  const heating = withTarget && h?.target > 0 && Math.abs(h.temperature - h.target) > 2;
  $(`part-${id}`).classList.toggle("heating", heating);
  if (withTarget) $(`${id}-target`).textContent = heating ? `→ ${Math.round(h.target)}°` : "";
}
const prettyName = (fn) => fn.split("/").pop().replace(/\.gcode$/i, "").replace(/_/g, " ");

function remaining(ps, vs, m) {
  const d = ps.print_duration ?? 0, prog = vs.progress ?? 0;
  const slicer = m?.estimated_time ? Math.max(m.estimated_time - d, 0) : null;
  const file = prog > 0.01 ? d / prog - d : null;
  // shortcut: plain average of slicer and file-progress estimates (Mainsail's default); refine if it drifts
  if (slicer != null && file != null) return (slicer + file) / 2;
  return slicer ?? file;
}

function hms(sec) {
  const m = Math.round(sec / 60), h = Math.floor(m / 60);
  return h ? t("hm", { h, m: m % 60 }) : t("m", { m });
}
// Grams every tool still has to give: the slicer's figure for the part not printed yet, plus the flushes
// AFC makes at each filament change, which slicers leave out.
function gramsLeft(p) {
  const { spans, segBefore, data: { header: { used_mm: mm = [], used_g: g = [], purges = [] } } } = model;
  const end = segBefore[p + 1], all = {}, laid = {}, left = {};
  for (const { tool, a, b, len } of spans) if (b > a) {
    all[tool] = (all[tool] ?? 0) + len;
    laid[tool] = (laid[tool] ?? 0) + len * THREE.MathUtils.clamp((end - a) / (b - a), 0, 1);
  }
  for (const tool in all) if (g[tool]) left[tool] = g[tool] * (1 - laid[tool] / all[tool]);
  for (const [i, tool, len] of purges) if (i > p && left[tool] != null && mm[tool]) left[tool] += (len * g[tool]) / mm[tool];
  return left;
}

// The next filament change, and in the legend what each filament still needs and has on its spool.
function showFilament() {
  const st = last.status.print_stats?.state, fp = last.status.virtual_sdcard?.file_position;
  const live = model && modelId === last.model?.id && (st === "printing" || st === "paused") && fp != null;
  const p = live ? pointAt(model.data.offsets, fp) : -1;
  const { tools = [], times = [] } = live ? model.data.header : {};
  const i = tools.findIndex(([at]) => at > p), next = tools[i];
  $("part-next").hidden = !live || !next;
  if (live && next) {
    const minutes = (at) => times.findLast(([q]) => q <= at)?.[1];
    const m = minutes(p) - minutes(next[0]);
    const ink = filamentInks(filament[next[1]] ?? filament[0]) ?? INK_INKS;
    $("next-val").style.setProperty("--c", `rgb(${ink.stripes[0].join(" ")})`);
    $("next-val").textContent = next[1] + 1;
    $("next-info").textContent = [Number.isNaN(m) ? "" : m < 1 ? t("soon") : t("about", { time: hms(m * 60) }), t("changesLeft", { n: tools.length - i })].filter(Boolean).join(" · ");
  }
  const left = live ? gramsLeft(p) : {};
  for (const b of $("legend").querySelectorAll('[data-key^="f"]')) {
    const tl = b.dataset.key.slice(1), need = left[tl], have = last.lanes?.grams?.[tl], small = b.querySelector("small");
    small.textContent = need == null ? "" : have == null ? t("need", { need: Math.ceil(need) }) : t("needHave", { need: Math.ceil(need), have });
    small.classList.toggle("short", need > have);
    b.title = [need != null && have != null && t("needTitle", { need: Math.ceil(need), have }), t("legendHint")].filter(Boolean).join(" ");
  }
}
const clock = (sec) => new Date(Date.now() + sec * 1000).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });

function progress(label, pct, left, layerText = "") {
  $("prog-label").textContent = label;
  $("prog-left").textContent = left;
  $("prog-fill").style.width = `${pct}%`;
  $("mini").textContent = [layerText, left].filter(Boolean).join(" · "); // embed mode status line
}

// ---------- live state
let modelId = null, loading = false;

async function fetchModel(url, onProgress) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  if (!onProgress || !r.body) return r.arrayBuffer();
  const reader = r.body.getReader(), parts = [];
  let n = 0;
  for (;;) { // count decoded bytes as they arrive, for the loading card
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    n += value.length;
    onProgress(n);
  }
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out.buffer;
}

// Browser-side model cache in IndexedDB, keyed by model id (ids change whenever the file does).
// Plain-http pages get no Cache Storage, and some webviews (Mainsail inside a slicer) don't keep large
// HTTP responses, so without this every reload downloads the whole model again.
const IDB_KEEP = 2;
function idbStore(mode) {
  return new Promise((res, rej) => {
    const r = indexedDB.open("moonlink", 1);
    r.onupgradeneeded = () => r.result.createObjectStore("models");
    r.onsuccess = () => res(r.result.transaction("models", mode).objectStore("models"));
    r.onerror = () => rej(r.error);
  });
}
async function cachedModel(id) {
  try {
    const st = await idbStore("readonly");
    return await new Promise((res) => { const q = st.get(id); q.onsuccess = () => res(q.result?.buf ?? null); q.onerror = () => res(null); });
  } catch { return null; } // private mode, blocked storage: just download
}
async function storeModel(id, buf) {
  try {
    const st = await idbStore("readwrite");
    st.put({ buf, at: Date.now() }, id);
    const seen = [], cur = st.openKeyCursor(); // keep the newest few, drop the rest
    cur.onsuccess = () => {
      if (cur.result) { seen.push(cur.result.key); cur.result.continue(); return; }
      if (seen.length <= IDB_KEEP) return;
      const ages = [];
      for (const k of seen) { const g = st.get(k); g.onsuccess = () => { ages.push([k, g.result?.at ?? 0]);
        if (ages.length === seen.length) ages.sort((a, b) => b[1] - a[1]).slice(IDB_KEEP).forEach(([key]) => st.delete(key)); }; }
    };
  } catch { /* quota or blocked storage: the next reload downloads again */ }
}

// Loading card: server download -> server parse -> browser download, with real byte counts.
let loadBytes = null;
function prep(m, current) {
  const on = !!m && !m.error && !current;
  $("prep").hidden = !on;
  if (!on) return;
  const mb = (b) => (b / 1048576).toFixed(1);
  let step, share = null;
  if (loadBytes != null) {
    share = m.model_size ? loadBytes / m.model_size : null;
    step = t("prepLoad", { done: mb(loadBytes), total: m.model_size ? mb(m.model_size) : "?" });
  } else if (m.stage === "downloading") {
    share = m.size ? m.bytes / m.size : null;
    step = m.size ? t("prepDownload", { done: mb(m.bytes), total: mb(m.size) }) : t("prepDownloadNoSize", { done: mb(m.bytes) });
  } else if (m.stage === "parsing") step = t("prepParse");
  else step = t("prepWait");
  $("prep-file").textContent = prettyName(m.filename);
  $("prep-step").textContent = step;
  $("prep").toggleAttribute("data-busy", share == null);
  $("prep-fill").style.width = share == null ? "" : `${Math.min(100, share * 100).toFixed(1)}%`;
}

function showModel(on) {
  if (model) model.shown = model.group.visible = on; // never show a stale model
  if ($("callout").hidden === on) {
    $("callout").hidden = !on;
    if (bed) fitCamera(); // make room for the callout, or give it back
  }
}

async function apply(s) {
  last = s;
  if (s.printer) setBed(s.printer);
  const m = s.model;
  if (m?.ready && m.id !== modelId && !loading) {
    loading = true;
    try {
      loadBytes = 0;
      prep(m, false);
      let buf = await cachedModel(m.id);
      if (!buf) {
        buf = await fetchModel(`/api/model/${m.id}.mlnk`, (n) => { loadBytes = n; prep(m, false); });
        storeModel(m.id, buf);
      }
      setModel(readMlnk(buf));
      modelId = m.id;
    } catch (err) {
      m.error = t("loadFailed", { error: err.message });
    } finally {
      loading = false;
      loadBytes = null;
    }
  }
  // What is really loaded beats the slicer profile, whose colour is often a default grey:
  // AFC lanes (CANVAS, BoxTurtle: RFID or set on the printer) first, then the Spoolman spool.
  const colors = [...(m?.colors ?? [])];
  const lanes = s.lanes?.tools ?? {};
  const tools = model?.data.header.tools ?? [];
  if (model && (!tools.length || (tools.length === 1 && tools[0][0] === 0))) { // one filament for the whole print
    const tl = tools[0]?.[1] ?? 0, real = s.lanes?.loaded ?? lanes[tl] ?? s.spool?.color;
    if (real) colors[tl] = real;
  } else {
    for (const [tl, c] of Object.entries(lanes)) colors[tl] = c;
  }
  for (let i = 0; i < colors.length; i++) colors[i] ??= colors[0]; // sparse after a high tool number
  if (colors.join() !== filament.join()) {
    filament = colors;
    if (model) paint(model);
  }
  const st = s.status, ps = st.print_stats ?? {}, vs = st.virtual_sdcard ?? {};
  const current = !!model && modelId === m?.id;
  showModel(current);
  if (!loading) prep(m, current);
  showFilament();

  // active extruder (tool changers: extruder1, …), bed and chamber only when the printer has them
  const ext = st[st.toolhead?.extruder] ?? st.extruder;
  const chamberKey = Object.keys(st).find((k) => /chamber/i.test(k));
  heater("nozzle", ext);
  heater("bed", st.heater_bed);
  $("part-bed").hidden = !st.heater_bed;
  heater("chamber", st[chamberKey], false);
  $("part-chamber").hidden = !chamberKey;

  const info = ps.info ?? {};
  // Orca's total can be one more than the layers in the file: once the model is here, count those
  let layerNow = info.total_layer ? [info.current_layer, current ? model.data.header.layers : info.total_layer] : null;
  if (!layerNow && current && vs.file_position != null) { // slicer without SET_PRINT_STATS_INFO
    layerNow = [layerOf(model.data.layerStarts, Math.max(pointAt(model.data.offsets, vs.file_position), 0)),
      model.data.header.layers];
  }
  if (!current) { // nothing drawn yet: the numeral shows the printer's own layer, or a dash
    $("big").textContent = layerNow ? layerNow[0] : "–";
    $("total").textContent = layerNow ? `/ ${layerNow[1]}` : "";
  }
  const layerText = layerNow ? `${layerNow[0]} / ${layerNow[1]}` : "";
  $("part-ends").hidden = true;

  if (!s.connected) { progress(t("offline"), 0, ""); return headline(t("offline"), "bad", t("printerDown")); }
  if (s.klippy !== "ready") { progress("Klipper", 0, ""); return headline("Klipper", "bad", t("klippyWait", { state: s.klippy })); }

  const [key, tone] = STATES[ps.state] ?? ["unknown", "idle"];
  const label = t(key);
  const sub = ps.message || (m?.error ? t("modelError", { error: m.error })
    : !m ? t("noPrint") : !current ? t("preparing") : prettyName(m.filename));
  const active = ps.state === "printing" || ps.state === "paused";
  headline(label, tone, sub);

  const pct = ps.state === "complete" ? 100 : Math.round(100 * (vs.progress ?? 0));
  const left = active ? remaining(ps, vs, m) : null;
  if (left != null) {
    $("ends-val").textContent = clock(left);
    $("part-ends").hidden = false;
  }
  progress(`${pct} %`, pct,
    left != null ? t("left", { time: hms(left) }) : ps.state === "complete" ? hms(ps.print_duration ?? 0) : "", layerText);

  if (current && follow) {
    // finished or idle: the whole model in ink; otherwise stop exactly where the head is
    const whole = ps.state === "complete" || ps.state === "standby";
    if (whole) reveal(model.data.header.points - 1, false);
    else if (vs.file_position != null) reveal(pointAt(model.data.offsets, vs.file_position));
  }
}
window.moonlinkApply = apply; // debug hook: feed a fake snapshot from the console

function live() {
  const connect = () => {
    const ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/live`);
    ws.onmessage = (e) => apply(JSON.parse(e.data));
    ws.onclose = () => {
      headline(t("disconnected"), "bad", t("serviceDown"));
      setTimeout(connect, 2000);
    };
  };
  connect();
}

// ?src=<file.mlnk> opens a model offline (no printer), otherwise follow the service.
const src = new URLSearchParams(location.search).get("src");
setFollow(true);
headline(t("connecting"), "idle");
if (src) {
  fetchModel(src)
    .then((buf) => {
      const data = readMlnk(buf);
      const b = data.header.bounds; // no printer: fit a plate around the print
      if (b) setBed({ shape: "rect", min: [Math.min(0, b.min[0] - 10), Math.min(0, b.min[1] - 10)],
        max: [Math.max(256, b.max[0] + 10), Math.max(256, b.max[1] + 10)], height: Math.max(256, b.max[2] + 20) });
      filament = data.header.colors ?? [];
      setModel(data);
      showModel(true);
      reveal(data.header.points - 1, false);
      headline(t("preview"), "idle", src.split("/").pop());
    })
    .catch((err) => headline(t("error"), "bad", t("notLoaded", { error: err.message })));
} else {
  live();
}
