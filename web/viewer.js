import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { readMlnk, pointAt, layerOf } from "./mlnk.js";
import { t, translateDom } from "./i18n.js";

translateDom();

const EXTRUDE = 0x80;
const BLUE = 0x5aaef2, ORANGE = 0xf07a30, STEEL = 0x5d6372, BEAM = 0x7a8090, DARK = 0x2b2f38;
const PLATE = 0xe9e6dc, GRID = 0xd3cfc2;
const $ = (id) => document.getElementById(id);

// ---------- renderer, camera
const view = $("view");
const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
view.prepend(renderer.domElement);
const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(30, 1, 1, 20000);
const controls = new OrbitControls(camera, renderer.domElement);
Object.assign(controls, {
  enableDamping: true, autoRotate: true, autoRotateSpeed: 0.5, enablePan: false, maxPolarAngle: Math.PI * 0.49,
});

const mat = (color) => new THREE.MeshBasicMaterial({ color });
function box(parent, w, h, d, color, x = 0, y = 0, z = 0) {
  const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat(color));
  m.position.set(x, y, z);
  parent.add(m);
  return m;
}

// ---------- printer rig, sized from Klipper (see printer_info in server.py)
// bed: {shape: "rect", min: [x, y], max: [x, y], height} | {shape: "circle", radius, height}
const DEFAULT_BED = { shape: "rect", min: [0, 0], max: [256, 256], height: 256 };
let bed = null, bedKey = "", center = [0, 0], half = [128, 128], frame = null;
const rig = new THREE.Group();
scene.add(rig);

// Toolhead; the group origin is the nozzle tip.
const head = new THREE.Group();
const nozzle = new THREE.Mesh(new THREE.ConeGeometry(4.5, 9, 16), mat(ORANGE));
nozzle.rotation.x = Math.PI;
nozzle.position.y = 4.5;
head.add(nozzle);
box(head, 30, 24, 30, DARK, 0, 21, 0);
box(head, 36, 5, 36, ORANGE, 0, 35, 0);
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
    const plate = new THREE.Mesh(new THREE.CylinderGeometry(r, r, 4, 96), mat(PLATE));
    plate.position.y = -2;
    const carrier = new THREE.Mesh(new THREE.CylinderGeometry(r + 14, r + 14, 8, 96), mat(DARK));
    carrier.position.y = -8;
    const grid = new THREE.PolarGridHelper(r, 12, 6, 96, GRID, GRID);
    grid.position.y = 0.1;
    rig.add(plate, carrier, grid);
    for (const a of [90, 210, 330]) {
      const rad = (a * Math.PI) / 180, R = r + 26;
      box(rig, 12, top, 12, STEEL, R * Math.cos(rad), top / 2 - 12, -R * Math.sin(rad));
    }
    frame = { fx: r + 26, fz: r + 26, top, beams: null };
  } else {
    const w = b.max[0] - b.min[0], d = b.max[1] - b.min[1];
    center = [(b.min[0] + b.max[0]) / 2, (b.min[1] + b.max[1]) / 2];
    half = [w / 2, d / 2];
    const fx = w / 2 + 16, fz = d / 2 + 16;
    for (const sx of [-1, 1]) for (const sz of [-1, 1]) box(rig, 7, top, 7, STEEL, sx * fx, top / 2 - 12, sz * fz);
    for (const s of [-1, 1]) {
      box(rig, 2 * fx + 7, 7, 7, STEEL, 0, top - 12, s * fz);
      box(rig, 7, 7, 2 * fz + 7, STEEL, s * fx, top - 12, 0);
    }
    box(rig, 2 * fx, 3, 3, BLUE, 0, top - 4, fz); // LED strip on the front top rail
    box(rig, w + 24, 8, d + 24, DARK, 0, -8, 0); // bed carrier
    box(rig, w, 4, d, PLATE, 0, -2, 0); // build plate
    const grid = new THREE.GridHelper(1, 16, GRID, GRID);
    grid.scale.set(w, 1, d);
    grid.position.y = 0.1;
    rig.add(grid);
    frame = {
      fx, fz, top,
      beams: [box(rig, 2 * fx, 8, 10, BEAM), box(rig, 8, 8, 2 * fz, BEAM, -fx), box(rig, 8, 8, 2 * fz, BEAM, fx)],
    };
  }
  fitCamera();
  placeHead(toScene(center[0], center[1], b.height * 0.75));
}

function fitCamera() {
  const size = Math.max(2 * half[0], 2 * half[1], bed.height);
  const k = size / 256; // framing tuned on a 256 mm machine
  camera.position.set(430 * k, 230 * k, 520 * k);
  controls.target.set(0, bed.height * 0.33, 0);
  controls.minDistance = 250 * k;
  controls.maxDistance = 1800 * k;
  controls.update();
}

function placeHead(v) {
  head.position.copy(v);
  if (!frame?.beams) return;
  const y = v.y + 21;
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
let model = null; // { data, done, current, segBefore, colAttr }
setBed(DEFAULT_BED);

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

  const pos = new Float32Array(segs * 6);
  const v = new THREE.Vector3();
  const put = (j, i) => {
    toScene(xyz[3 * i] / s + ox, xyz[3 * i + 1] / s + oy, xyz[3 * i + 2] / s + oz, v);
    pos[j] = v.x; pos[j + 1] = v.y; pos[j + 2] = v.z;
  };
  let k = 0;
  for (let i = 1; i < n; i++) {
    if (!(kinds[i] & EXTRUDE)) continue;
    put(k * 6, i - 1);
    put(k * 6 + 3, i);
    k++;
  }

  const posAttr = new THREE.BufferAttribute(pos, 3);
  const colAttr = new THREE.BufferAttribute(new Uint8Array(segs * 6), 3, true);
  const doneGeo = new THREE.BufferGeometry();
  doneGeo.setAttribute("position", posAttr);
  doneGeo.setAttribute("color", colAttr);
  const curGeo = new THREE.BufferGeometry();
  curGeo.setAttribute("position", posAttr); // shared, only the draw range differs
  const done = new THREE.LineSegments(doneGeo, new THREE.LineBasicMaterial({ vertexColors: true }));
  const current = new THREE.LineSegments(curGeo, new THREE.LineBasicMaterial({ color: ORANGE }));
  done.frustumCulled = current.frustumCulled = false;
  scene.add(done, current);
  const m = { data, done, current, segBefore, colAttr };
  paint(m);
  return m;
}

function setModel(data) {
  if (model) {
    scene.remove(model.done, model.current);
    model.done.geometry.dispose();
    model.current.geometry.dispose();
  }
  model = build(data);
  $("layer").max = data.header.layers;
}

function point(i, v = new THREE.Vector3()) {
  const { xyz, header: { scale: s, origin: [ox, oy, oz] } } = model.data;
  return toScene(xyz[3 * i] / s + ox, xyz[3 * i + 1] / s + oy, xyz[3 * i + 2] / s + oz, v);
}

// ---------- colours: alternating layer stripes, or by slicer feature type (;TYPE:)
const STRIPES = [[62, 138, 204], [90, 174, 242]];
const CATEGORY = { // no orange here: orange is reserved for the layer being printed
  outer: 0x5aaef2, inner: 0x2f6fb3, overhang: 0x9b7cf0, sparse: 0xb8584a, solid: 0xc77dd6, top: 0xf2c14e,
  bottom: 0x7fd1c7, bridge: 0x4fb39a, gap: 0xe6e3da, skirt: 0x8a8f99, support: 0x6cc46a,
  supportInterface: 0x3e8f3c, tower: 0xa7adb8, ironing: 0xf5a3c7, other: 0x5d6372,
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

function paint(m) {
  const { kinds, layerStarts: ls, header } = m.data;
  const col = m.colAttr.array, n = header.points;
  const typeHex = header.types.map((name) => CATEGORY[category(name)]);
  const typeRgb = typeHex.map(rgb);
  const used = new Map(); // type index -> segment count
  let k = 0, layer = 0;
  for (let i = 1; i < n; i++) {
    while (layer + 1 < ls.length - 1 && ls[layer + 1] <= i) layer++;
    if (!(kinds[i] & EXTRUDE)) continue;
    const ti = kinds[i] & 0x7f;
    used.set(ti, (used.get(ti) ?? 0) + 1);
    const c = colorMode === "type" ? typeRgb[ti] : STRIPES[layer % 2];
    const j = k * 6;
    col[j] = col[j + 3] = c[0];
    col[j + 1] = col[j + 4] = c[1];
    col[j + 2] = col[j + 5] = c[2];
    k++;
  }
  m.colAttr.needsUpdate = true;

  const legend = $("legend");
  legend.replaceChildren(...[...used].sort((a, b) => b[1] - a[1]).map(([ti]) => {
    const li = document.createElement("li");
    li.style.setProperty("--c", hexCss(typeHex[ti]));
    li.textContent = header.types[ti];
    return li;
  }));
  legend.hidden = colorMode !== "type";
}

$("color-mode").addEventListener("click", () => {
  colorMode = colorMode === "type" ? "layers" : "type";
  $("color-mode").textContent = t(colorMode === "type" ? "colorsType" : "colorsLayers");
  if (model) paint(model);
});

// ---------- reveal
let shownLayer = 0, shownPoint = -1;
// Show everything printed up to and including point p; highlight=false paints the last layer too.
function reveal(p, highlight = true) {
  const { data, done, current, segBefore } = model;
  p = Math.min(p, data.header.points - 1);
  const end = segBefore[p + 1];
  const layer = layerOf(data.layerStarts, Math.max(p, 0));
  const layerSeg = highlight ? segBefore[data.layerStarts[layer]] : end;
  done.geometry.setDrawRange(0, layerSeg * 2);
  current.geometry.setDrawRange(layerSeg * 2, (end - layerSeg) * 2);
  if (p >= 0) placeHead(point(p));
  shownLayer = layer;
  shownPoint = p;
  $("layer").value = layer;
  $("layer-val").textContent = `${layer} / ${data.header.layers}`;
  $("layerz-val").textContent = `${layer}/${data.header.layers}`;
  return layer;
}

// ---------- 3D-anchored labels (HTML positioned from projected points each frame)
const tags = {
  nozzle: { el: $("tag-nozzle"), right: true, at: () => head.position.clone().setY(head.position.y + 30) },
  layer: {
    el: $("tag-layer"),
    at: () => {
      const b = model?.data.header.bounds;
      return b && toScene(b.min[0], (b.min[1] + b.max[1]) / 2, 0).setY(head.position.y);
    },
  },
  bed: { el: $("tag-bed"), at: () => new THREE.Vector3(half[0] * 0.85, 0, half[1] * 0.85) },
  chamber: { el: $("tag-chamber"), right: true, at: () => frame && new THREE.Vector3(frame.fx, frame.top - 12, -frame.fz) },
};
const shown = { nozzle: false, layer: false, bed: false, chamber: false };
const tmp = new THREE.Vector3();
function placeTags() {
  const w = view.clientWidth, h = view.clientHeight;
  for (const [name, tag] of Object.entries(tags)) {
    const a = shown[name] && tag.at();
    tag.el.hidden = !a;
    if (!a) continue;
    tmp.copy(a).project(camera);
    const lw = tag.el.offsetWidth, lh = tag.el.offsetHeight, pad = 10;
    // keep the whole label inside the chamber
    const x = Math.min(Math.max(((tmp.x + 1) / 2) * w, tag.right ? pad : lw + pad), tag.right ? w - lw - pad : w - pad);
    const y = Math.min(Math.max(((1 - tmp.y) / 2) * h, lh / 2 + 48), h - lh / 2 - pad); // 48: below the top buttons
    tag.el.style.transform = `translate(${x}px, ${y}px) translate(${tag.right ? 0 : -100}%, -50%)`;
  }
}

function resize() {
  renderer.setSize(view.clientWidth, view.clientHeight);
  camera.aspect = view.clientWidth / view.clientHeight;
  camera.updateProjectionMatrix();
}
new ResizeObserver(resize).observe(view);
renderer.setAnimationLoop((time) => { tick(time); controls.update(); renderer.render(scene, camera); placeTags(); });

// ---------- manual scrubbing vs following the print
let follow = true, last = null;
function setFollow(on) {
  follow = on;
  if (on) setPlaying(false);
  $("follow").dataset.live = on;
  $("follow").title = t(on ? "followOn" : "followOff");
  if (last) apply(last); // refreshes the Live/Manual chip; reveals only when following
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
addEventListener("keydown", (e) => {
  const d = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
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
  $("play").textContent = playing ? "❚❚" : "▶";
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
  printing: ["printing", "ok"], paused: ["paused", "warn"], complete: ["complete", "ok"],
  cancelled: ["cancelled", "warn"], error: ["error", "bad"], standby: ["standby", "idle"],
};

function headline(label, tone, sub = "", chip = "") {
  document.body.dataset.tone = tone;
  $("state-label").textContent = `${label}.`;
  $("chip").textContent = chip;
  $("chip").hidden = !chip;
  $("state-detail").textContent = sub;
}

const deg = (h) => (h?.temperature == null ? "–" : `${Math.round(h.temperature)}°C`);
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

function progress(label, pct, left) {
  $("prog-label").textContent = label;
  $("prog-left").textContent = left;
  $("prog-fill").style.width = `${pct}%`;
  $("mini").textContent = left ? `${label} · ${left}` : label; // embed mode status pill
}

// ---------- live state
let modelId = null, loading = false;

async function fetchModel(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  return r.arrayBuffer();
}

async function apply(s) {
  last = s;
  if (s.printer) setBed(s.printer);
  const m = s.model;
  if (m?.ready && m.id !== modelId && !loading) {
    loading = true;
    try {
      setModel(readMlnk(await fetchModel(`/api/model/${m.id}.mlnk`)));
      modelId = m.id;
    } catch (err) {
      m.error = t("loadFailed", { error: err.message });
    } finally {
      loading = false;
    }
  }
  const st = s.status, ps = st.print_stats ?? {}, vs = st.virtual_sdcard ?? {};
  const current = !!model && modelId === m?.id;
  if (model) model.done.visible = model.current.visible = current; // never show a stale model

  // active extruder (tool changers: extruder1, …), bed and chamber only when the printer has them
  const ext = st[st.toolhead?.extruder] ?? st.extruder;
  const chamberKey = Object.keys(st).find((k) => /chamber/i.test(k));
  $("nozzle-val").textContent = deg(ext);
  $("bed-val").textContent = deg(st.heater_bed);
  $("chamber-val").textContent = deg(st[chamberKey]);
  Object.assign(shown, { nozzle: current, layer: current, bed: !!st.heater_bed, chamber: !!chamberKey });

  const info = ps.info ?? {};
  let layerNow = info.total_layer ? [info.current_layer, info.total_layer] : null;
  if (!layerNow && current && vs.file_position != null) { // slicer without SET_PRINT_STATS_INFO
    layerNow = [layerOf(model.data.layerStarts, Math.max(pointAt(model.data.offsets, vs.file_position), 0)),
      model.data.header.layers];
  }
  $("counter").textContent = layerNow ? `${String(layerNow[0]).padStart(3, "0")} / ${layerNow[1]}` : "";

  if (!s.connected) { progress(t("offline"), 0, ""); return headline(t("offline"), "bad", t("printerDown")); }
  if (s.klippy !== "ready") { progress("Klipper", 0, ""); return headline("Klipper", "bad", t("klippyWait", { state: s.klippy })); }

  const [key, tone] = STATES[ps.state] ?? ["unknown", "idle"];
  const label = t(key);
  const sub = ps.message || (m?.error ? t("modelError", { error: m.error })
    : !m ? t("noPrint") : !current ? t("preparing") : prettyName(m.filename));
  const active = ps.state === "printing" || ps.state === "paused";
  headline(label, tone, sub, !active ? "" : t(follow ? "live" : "manual"));

  const pct = ps.state === "complete" ? 100 : Math.round(100 * (vs.progress ?? 0));
  const left = active ? remaining(ps, vs, m) : null;
  progress(`${label} · ${pct} %`, pct,
    left != null ? t("left", { time: hms(left) }) : ps.state === "complete" ? hms(ps.print_duration ?? 0) : "");

  if (current && follow) {
    // finished or idle: whole model in blue; otherwise stop exactly where the head is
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
      setModel(data);
      shown.nozzle = shown.layer = true;
      reveal(data.header.points - 1, false);
      headline(t("preview"), "idle", src.split("/").pop());
    })
    .catch((err) => headline(t("error"), "bad", t("notLoaded", { error: err.message })));
} else {
  live();
}
