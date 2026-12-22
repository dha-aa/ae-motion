// @ts-nocheck -- the fake After Effects DOM here is deliberately loose (untyped fakes patched per test); these tests are checked by running them.
// A call that fails changes nothing (host/core/rollback.ts), and a call that cannot do what it was asked says so
// instead of answering "ok": the audit of every tool in real After Effects found calls that did neither. The fake DOM
// refuses what After Effects refuses (values of the wrong form or range, a locked or hidden target), and the whole
// project is compared before and after each failing call.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { loadHost } from "./load-host.ts";
import assert from "node:assert/strict";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PVT = { OneD: 1, TwoD: 2, ThreeD: 3, COLOR: 4, TwoD_SPATIAL: 5, ThreeD_SPATIAL: 6, SHAPE: 7, TEXT_DOCUMENT: 8, NO_VALUE: 9, MARKER: 10, LAYER_INDEX: 11, MASK_INDEX: 12, CUSTOM_VALUE: 13 };
const KIT = { LINEAR: 6612, BEZIER: 6613, HOLD: 6614 };
const PT = { PROPERTY: 1, INDEXED_GROUP: 2, NAMED_GROUP: 3 };
const RENDERERS = ["ADBE Advanced 3d", "ADBE Calder"];
const plain = (v) => JSON.parse(JSON.stringify(v));

class Prop {
  constructor(name, matchName, type, v, { min, max, hidden = false } = {}) {
    Object.assign(this, { name, matchName, propertyValueType: type, _v: v, keys: [], expression: "", _on: false, min, max, hidden, propertyType: PT.PROPERTY, isSpatial: type === PVT.TwoD_SPATIAL || type === PVT.ThreeD_SPATIAL });
  }
  get canVaryOverTime() { return true; } get canSetExpression() { return true; } get expressionEnabled() { return this.expression !== ""; }
  get expressionError() { return /BROKEN/.test(this.expression) ? "bad" : ""; }
  get hasMin() { return this.min !== undefined; } get hasMax() { return this.max !== undefined; } get minValue() { return this.min; } get maxValue() { return this.max; }
  get numKeys() { return this.keys.length; } get value() { return this.keys.length ? this.keys[0].v : this._v; }
  check(v, call) {
    if (this.hidden) throw new Error(`After Effects error: Can not “${call}” with this property, because the property or a parent property is hidden.`);
    if (this.propertyValueType !== PVT.OneD && this.propertyValueType !== PVT.SHAPE && !Array.isArray(v)) throw new Error("After Effects error: Unable to call “setValue” because of parameter 1. Value is not an array.");
    if (this.propertyValueType === PVT.OneD && (v < this.min || v > this.max)) throw new Error(`After Effects error: Unable to call “setValue” because of parameter 1. Value ${v} out of range ${this.min} to ${this.max}.`);
  }
  setValue(v) { this.check(v, "set value"); this._v = v; }
  setValueAtTime(t, v) {
    this.check(v, "set value at time");
    const k = this.keys.find((x) => Math.abs(x.t - t) < 1e-9);
    if (k) k.v = v; else { this.keys.push({ t, v, ii: KIT.LINEAR, oi: KIT.LINEAR, ie: [{ speed: 0, influence: 16 }], oe: [{ speed: 0, influence: 16 }] }); this.keys.sort((a, b) => a.t - b.t); }
  }
  setValueAtKey(i, v) { this.check(v, "set value at key"); this.keys[i - 1].v = v; }
  removeKey(i) { this._v = this.keys[i - 1].v; this.keys.splice(i - 1, 1); }
  keyTime(i) { return this.keys[i - 1].t; } keyValue(i) { return this.keys[i - 1].v; }
  valueAtTime(t) { const k = this.keys.find((x) => Math.abs(x.t - t) < 1e-9); return k ? k.v : this.value; }
  nearestKeyIndex(t) { let b = 1, d = Infinity; this.keys.forEach((k, i) => { if (Math.abs(k.t - t) < d) { d = Math.abs(k.t - t); b = i + 1; } }); return b; }
  keyInInterpolationType(i) { return this.keys[i - 1].ii; } keyOutInterpolationType(i) { return this.keys[i - 1].oi; }
  setInterpolationTypeAtKey(i, a, b) { Object.assign(this.keys[i - 1], { ii: a, oi: b }); }
  keyInTemporalEase(i) { return this.keys[i - 1].ie; } keyOutTemporalEase(i) { return this.keys[i - 1].oe; }
  setTemporalEaseAtKey(i, a, b) { Object.assign(this.keys[i - 1], { ie: a, oe: b, ii: KIT.BEZIER, oi: KIT.BEZIER }); }
  state() { return { v: this.keys.length ? undefined : this._v, keys: this.keys, ex: this.expression }; }
}
class Group {
  constructor(matchName, items = [], { indexed = false, make = null } = {}) { Object.assign(this, { name: matchName, matchName, items, make, enabled: true, propertyType: indexed ? PT.INDEXED_GROUP : PT.NAMED_GROUP }); }
  get numProperties() { return this.items.length; }
  property(n) { const p = typeof n === "number" ? this.items[n - 1] : this.items.find((i) => i.matchName === n || i.name === n); if (p) { p.up = this; p.remove = () => { this.items = this.items.filter((x) => x !== p); }; Object.defineProperty(p, "propertyIndex", { configurable: true, get: () => this.items.indexOf(p) + 1 }); } return p || null; }
  canAddProperty(m) { return !!this.make?.[m]; }
  addProperty(m) { this.items.push(this.make[m]()); return this.property(this.items.length); }
  state() { return { m: this.matchName, n: this.name, on: this.enabled, items: this.items.map((i) => i.state()) }; }
}

function makeWorld() {
  let nextId = 100, ctx;
  const num = (n, m, v, o) => new Prop(n, m, PVT.OneD, v, o);
  class Item { constructor() { this.id = nextId++; this.name = "item"; this.comment = ""; this.label = 0; this.parentFolder = root; this.usedIn = []; } remove() { items.splice(items.indexOf(this), 1); } }
  class FolderItem extends Item {} class SolidSource { constructor() { this.color = [1, 1, 1]; } }
  class FootageItem extends Item { constructor() { super(); this.width = 100; this.height = 100; this.duration = 4; this.mainSource = { isStill: false }; } }
  class Layer {
    constructor(comp, kind = {}) {
      const three = kind.three, hidden = !!kind.camera;
      Object.assign(this, { id: nextId++, name: "L", containingComp: comp, enabled: true, _solo: false, shy: false, locked: false, label: 1, _parent: null, stretch_: 100, startTime_: 0, a: 0, b: comp.duration, source: null, selected: false, threeDLayer: !!three });
      const root = kind.shape && new Group("ADBE Root Vectors Group", [], { indexed: true, make: { "ADBE Vector Group": () => new Group("ADBE Vector Group", [new Group("ADBE Vectors Group", [], { indexed: true, make: SHAPES }), new Group("ADBE Vector Transform Group", [])]) } });
      this.tree = new Group("root", [
        new Group("ADBE Transform Group", [new Prop("Position", "ADBE Position", PVT.ThreeD_SPATIAL, [100, 100, 0]), new Prop("Scale", "ADBE Scale", PVT.ThreeD, [100, 100, 100], { hidden }), num("Rotation", "ADBE Rotate Z", 0), num("Opacity", "ADBE Opacity", 100, { min: 0, max: 100, hidden }), new Prop("Anchor", "ADBE Anchor Point", PVT.ThreeD_SPATIAL, [0, 0, 0])]),
        new Group("ADBE Effect Parade", [], { indexed: true, make: { "ADBE Fill": () => new Group("ADBE Fill", [new Prop("Color", "ADBE Fill-0002", PVT.COLOR, [1, 0, 0, 1]), num("Opacity", "ADBE Fill-0007", 1, { min: 0, max: 1 })]) } }),
        ...(root ? [root] : []),
      ]);
      this.tree.property("ADBE Transform Group").property("ADBE Position").dimensionsSeparated = false;
    }
    property(n) { return this.tree.property(n); } get index() { return this.containingComp._layers.indexOf(this) + 1; }
    get solo() { return this._solo; } set solo(v) { if (!this.enabled) throw new Error("After Effects error: Solo flag can not be set on a layer if the layer is not enabled."); this._solo = v; }
    get parent() { return this._parent; } set parent(p) { this._parent = p; const q = this.property("ADBE Transform Group").property("ADBE Position"); q._v = [q._v[0] + (p ? -50 : 50), q._v[1], q._v[2]]; } // keeps its place: other values
    setParentWithJump(p) { this._parent = p; }
    // as After Effects: a reversed layer lies before its start time, its out point where it appears; setting the in point
    // moves the out point with it, reversed or not
    get inPoint() { return this.stretch_ < 0 ? this.b : this.a; } get outPoint() { return this.stretch_ < 0 ? this.a : this.b; }
    set inPoint(v) { if (this.stretch_ < 0) { this.a += v - this.b; this.b = v; } else { this.b += v - this.a; this.a = v; } } set outPoint(v) { if (this.stretch_ < 0) this.a = v; else this.b = v; }
    get startTime() { return this.startTime_; } set startTime(v) { const d = v - this.startTime_; this.startTime_ = v; this.a += d; this.b += d; }
    get stretch() { return this.stretch_; }
    set stretch(p) { const k = p / this.stretch_, s = this.startTime_, x = s + (this.a - s) * k, y = s + (this.b - s) * k; this.stretch_ = p; this.a = Math.min(x, y); this.b = Math.max(x, y); }
    get collapseTransformation() { return false; } set collapseTransformation(v) { throw new Error("cannot collapse"); }
    remove() { const l = this.containingComp._layers; l.splice(l.indexOf(this), 1); if (this.source) this.source.usedIn = []; }
    applyPreset() { for (const l of this.containingComp._layers) if (l.selected) l.property("ADBE Effect Parade").items.push(new Group("Preset FX")); } // the selection, not this layer
    state() { return { id: this.id, name: this.name, on: this.enabled, solo: this._solo, shy: this.shy, locked: this.locked, label: this.label, parent: this._parent?.id, st: [this.stretch_, this.startTime_, this.a, this.b], q: this.quality, bm: this.blendingMode, three: this.threeDLayer, tree: this.tree.state() }; }
  }
  const shapeProp = (n, m) => new Prop(n, m, PVT.SHAPE, null);
  const SHAPES = {
    "ADBE Vector Shape - Group": () => new Group("ADBE Vector Shape - Group", [shapeProp("Path", "ADBE Vector Shape")]), "ADBE Vector Shape - Rect": () => new Group("ADBE Vector Shape - Rect", [new Prop("Size", "ADBE Vector Rect Size", PVT.TwoD, [100, 100])]),
  };
  class AVLayer extends Layer {} class ShapeLayer extends AVLayer { constructor(c) { super(c, { shape: true }); } } class CameraLayer extends Layer { constructor(c) { super(c, { camera: true, three: true }); } } class LightLayer extends CameraLayer {} class TextLayer extends AVLayer {}
  class CompItem extends Item {
    constructor() {
      super(); Object.assign(this, { name: "Comp", width: 1920, height: 1080, pixelAspect: 1, frameRate: 25, frameDuration: 0.04, _d: 10, bgColor: [0, 0, 0], renderer: RENDERERS[0], renderers: RENDERERS, wa: [0, 10], _layers: [], motionBlur: false, frameBlending: false, shutterAngle: 180, shutterPhase: 0, time: 0, markerProperty: new Prop("Marker", "ADBE Marker", PVT.MARKER, null) });
      const add = (l) => { this._layers.unshift(l); return l; };
      this.layers = {
        addSolid: (color, name, w, h) => { const l = new AVLayer(this), src = new FootageItem(); src.mainSource = new SolidSource(); src.name = name; src.usedIn = [this]; items.push(src); l.source = src; l.name = name; return add(l); }, // the duration it takes does nothing
        addLight: (name) => { const l = new LightLayer(this); l.name = name; l.tree.items.push(new Group("ADBE Light Options Group", [new Prop("Color", "ADBE Light Color", PVT.COLOR, [1, 1, 1, 1])])); return add(l); },
        addShape: () => add(new ShapeLayer(this)), addNull: () => add(new AVLayer(this)), add: (it) => { const l = new AVLayer(this); l.source = it; l.b = it.duration; return add(l); },
      };
    }
    get duration() { return this._d; } set duration(v) { this._d = v; this.wa = [Math.min(this.wa[0], v), Math.min(this.wa[1], v)]; }
    get workAreaStart() { return this.wa[0]; } set workAreaStart(v) { this.wa[1] = this.wa[0] + this.wa[1] - v; this.wa[0] = v; } get workAreaDuration() { return this.wa[1]; } set workAreaDuration(v) { this.wa[1] = v; }
    get numLayers() { return this._layers.length; } layer(i) { return this._layers[i - 1]; } openInViewer() {} saveFrameToPng(t) { this.shot = t; }
    state() { return { ...plain({ w: this.width, d: this._d, wa: this.wa, r: this.renderer, bg: this.bgColor, fps: this.frameRate }), layers: this._layers.map((l) => l.state()) }; }
  }
  const root = { id: 0, name: "Root" }, items = [], queue = [];
  const project = {
    file: { fsName: "/p.aep" }, save() {}, renderQueue: { items: { add() { const q = { templates: ["Best Settings"], outputModule: () => ({ templates: ["Lossless", "_HIDDEN X-Factor 8"] }), remove() { queue.splice(queue.indexOf(q), 1); } }; queue.push(q); return q; } } },
    get numItems() { return items.length; }, item: (i) => items[i - 1], itemByID: (id) => items.find((i) => i.id === id) || null, rootFolder: root,
    layerByID: (id) => { for (const c of items) if (c instanceof CompItem) for (const l of c._layers) if (l.id === id) return l; return null; },
    items: { addFolder(name) { const f = new FolderItem(); f.name = name; items.push(f); return f; } },
    importFile(io) { const file = String(io.file.path ?? io.file); if (/unreadable/.test(file)) throw new Error("After Effects error: Could not read from source. Please check the settings and try again."); const f = new FootageItem(); f.name = file.split("/").pop(); items.push(f); return f; },
  };
  ctx = { app: { project, beginUndoGroup() {}, endUndoGroup() {} }, CompItem, FolderItem, FootageItem, SolidSource, AVLayer, TextLayer, ShapeLayer, CameraLayer, LightLayer, console, PropertyValueType: PVT, PropertyType: PT, KeyframeInterpolationType: KIT,
    KeyframeEase: class { constructor(s, i) { this.speed = s; this.influence = i; } }, Shape: class {}, ImportAsType: { FOOTAGE: 1 }, ImportOptions: class { constructor(f) { this.file = f; } canImportAs() { return true; } },
    BlendingMode: { NORMAL: 5212, ADD: 5220 }, LayerQuality: { BEST: 1, DRAFT: 2, WIREFRAME: 3 }, LightType: { SPOT: 1, AMBIENT: 2 }, FrameBlendingType: {}, LayerSamplingQuality: {}, AutoOrientType: { NO_AUTO_ORIENT: 1, CAMERA_OR_POINT_OF_INTEREST: 2 },
    GpuAccelType: { SOFTWARE: 1 }, File: class { constructor(p) { this.path = this.fsName = p; this.exists = true; this.parent = { exists: true }; } } };
  vm.createContext(ctx);
  // arrays the host makes and checks (instanceof Array) must be its own
  loadHost(ctx);
  const comp = () => { const c = new CompItem(); items.push(c); return c; }, solid = (c) => c.layers.addSolid([1, 1, 1], "S", 10, 10);
  const call = (cmd, args) => JSON.parse(ctx.AEM.dispatch(JSON.stringify({ cmd, args })));
  const state = () => JSON.stringify(items.map((i) => [i.id, i.name, i.comment, i.label, i.parentFolder.id, i.state?.()]));
  const tp = (l, m) => l.property("ADBE Transform Group").property(m);
  return { call, comp, solid, state, tp, items, queue, CameraLayer, ShapeLayer, FootageItem, add: (c, K) => { const l = new K(c); c._layers.push(l); return l; }, footage: () => { const f = new FootageItem(); items.push(f); return f; } };
}

const results = [];
function t(name, fn) { try { fn(); results.push([name, true]); } catch (e) { results.push([name, false, e.message]); } }
const ok = (r) => { assert.equal(r.ok, true, JSON.stringify(r.error)); return r.result; };
/** The call fails with this code, its message or hint matches, and the project is exactly as it was. */
function clean(w, cmd, args, code, re) {
  const before = w.state(), r = w.call(cmd, args);
  assert.equal(r.ok, false, `${cmd} ${JSON.stringify(args)} should fail`);
  assert.equal(r.error.code, code, JSON.stringify(r.error));
  if (re) assert.match(r.error.message + " | " + r.error.hint, re);
  assert.equal(w.state(), before, `${cmd} left a change behind`);
  assert.doesNotMatch(r.error.hint, /ExtendScript line/, "a hint a caller can use");
}

t("comp and item settings: a wrong one changes none of the others", () => {
  const w = makeWorld(), c = w.comp(), f = w.footage();
  clean(w, "set_comp", { comp_id: c.id, name: "X", duration: 5, work_area: { start: 4, duration: 5 } }, "BAD_ARGS", /0 to 5 s/);
  clean(w, "set_item", { item_id: f.id, name: "X", comment: "c", folder: 9999 }, "NOT_FOUND");
  clean(w, "import_footage", { paths: ["/a/ok.mov", "/a/unreadable.txt"], folder: "New" }, "AE_ERROR", /cannot read this file/);
  c.addGuide = () => {}; clean(w, "set_comp", { comp_id: c.id, name: "X", guides: [{ orientation: "vertical", position: 120, unit: "percent" }] }, "BAD_ARGS", /0 to 100/);
  clean(w, "set_item", { item_id: f.id, name: "X", use_proxy: true }, "BAD_ARGS", /no proxy/);
  assert.deepEqual(ok(w.call("set_comp", { comp_id: c.id, work_area: { start: 4 } })).work_area_duration, 6, "a start alone keeps the end inside the comp");
});

t("set_layer: every check comes first, and a switch After Effects refuses puts the rest back", () => {
  const w = makeWorld(), c = w.comp(), other = w.comp(), s = w.solid(c), kid = w.solid(c), far = w.solid(other), cam = w.add(c, w.CameraLayer);
  kid._parent = s;
  clean(w, "set_layer", { layer_id: s.id, name: "X", parent_id: s.id }, "BAD_ARGS", /its own parent/);
  clean(w, "set_layer", { layer_id: s.id, name: "X", parent_id: kid.id }, "BAD_ARGS", /its own child/);
  clean(w, "set_layer", { layer_id: s.id, name: "X", parent_id: far.id }, "BAD_ARGS", /is in comp/);
  clean(w, "set_layer", { layer_id: s.id, name: "X", label: 9, start: 2, quality: "draft", collapse: false }, "BAD_ARGS", /collapse/);
  clean(w, "set_layer", { layer_id: s.id, in: 5, out: 3 }, "BAD_ARGS", /before it starts/);
  clean(w, "set_layer", { layer_id: cam.id, name: "X", blend_mode: "ADD", three_d: true }, "BAD_ARGS", /no blend_mode, three_d/);
  clean(w, "set_layer", { layer_id: s.id, enabled: false, solo: true }, "BAD_ARGS", /enabled: true/);
  s.locked = true; clean(w, "set_layer", { layer_id: s.id, name: "X" }, "BAD_ARGS", /locked: false/); s.locked = false;
  // visible first, then solo; and solo off on a hidden layer is already so
  s.enabled = false; assert.equal(ok(w.call("set_layer", { layer_id: s.id, solo: true, enabled: true })).solo, true);
  ok(w.call("set_layer", { layer_id: s.id, solo: false, enabled: false })); ok(w.call("set_layer", { layer_id: s.id, solo: false }));
});

t("in and out past the layer's old end: both are set as asked", () => {
  const w = makeWorld(), c = w.comp(), id = ok(w.call("add_layer", { comp_id: c.id, kind: "solid", options: { duration: 3 } })).id;
  const r = ok(w.call("set_layer", { layer_id: id, in: 5, out: 8 })); assert.deepEqual([r.in, r.out], [5, 8]);
  clean(w, "set_layer", { layer_id: id, in: 9, out: 2 }, "BAD_ARGS", /before it starts/);
  clean(w, "set_layer", { layer_id: id, in: 9 }, "BAD_ARGS", /before it starts/);
});

t("a reversed layer plays over the same seconds, and in / out are when it appears and goes", () => {
  const w = makeWorld(), c = w.comp(), f = w.footage(), s = c.layers.add(f); s.startTime = 2;
  const r = ok(w.call("set_layer", { layer_id: s.id, stretch: -100 }));
  assert.deepEqual([r.in, r.out], [2, 6]);
  assert.deepEqual(ok(w.call("set_layer", { layer_id: s.id, in: 3, out: 5 })).in, 3); assert.deepEqual([s.a, s.b], [3, 5]);
  clean(w, "set_layer", { layer_id: s.id, in: 6, out: 4 }, "BAD_ARGS", /end \(4 s\) before it starts \(6 s\)/);
  assert.deepEqual([ok(w.call("shift_layers", { layer_ids: [s.id], offset_seconds: 1 })).layers[0].in, s.a, s.b], [4, 4, 6]);
  assert.equal(ok(w.call("get_comp", { comp_id: c.id, at: 5 })).layers.length, 1, "found at a time it shows");
  const made = ok(w.call("add_layer", { comp_id: c.id, kind: "footage", options: { item_id: f.id, start: 1, stretch: -100 } }));
  assert.deepEqual([c._layers.find((l) => l.id === made.id).a, c._layers.find((l) => l.id === made.id).b], [1, 5]);
});

t("add_layer: duration is kept, an option the kind does not use is refused, a failed add leaves nothing", () => {
  const w = makeWorld(), c = w.comp(), last = () => c._layers.find((l) => l.id === id);
  let id = ok(w.call("add_layer", { comp_id: c.id, kind: "solid", options: { duration: 2, start: 1 } })).id;
  assert.deepEqual([last().a, last().b], [1, 3]);
  id = ok(w.call("add_layer", { comp_id: c.id, kind: "null", options: { duration: 1, in: 4 } })).id; assert.deepEqual([last().a, last().b], [4, 5]);
  clean(w, "add_layer", { comp_id: c.id, kind: "solid", options: { text: "Hi" } }, "BAD_ARGS", /text does nothing for a solid layer.*kind: text/);
  clean(w, "add_layer", { comp_id: c.id, kind: "text", options: { text: "Hi", color: [1, 0, 0] } }, "BAD_ARGS", /text_style\.fill/);
  clean(w, "add_layer", { comp_id: c.id, kind: "solid", options: { in: 5, out: 3 } }, "BAD_ARGS", /before it starts/);
  clean(w, "add_layer", { comp_id: c.id, kind: "shape", options: { shape: { type: "path" } } }, "BAD_ARGS", /2 vertices/);
  id = ok(w.call("add_layer", { comp_id: c.id, kind: "light", options: { color: [1, 0.5, 0] } })).id;
  assert.deepEqual(plain(last().property("ADBE Light Options Group").property("ADBE Light Color").value), [1, 0.5, 0, 1], "a light takes its colour");
  clean(w, "add_layer", { comp_id: c.id, kind: "solid", options: { duration: 2, out: 3 } }, "BAD_ARGS", /not both/);
});

t("shapes: a path needs its vertices and one tangent per vertex", () => {
  const w = makeWorld(), c = w.comp(), sh = w.add(c, w.ShapeLayer);
  clean(w, "add_shape", { layer_id: sh.id, shape: { type: "path" } }, "BAD_ARGS", /2 vertices/);
  clean(w, "add_shape", { layer_id: sh.id, shape: { type: "path", vertices: [[0, 0], [9, 9]], in_tangents: [[0, 0]] } }, "BAD_ARGS", /one \[x,y\] per vertex \(2\)/);
});

t("properties and keys: a value one layer or one key cannot take changes none of them", () => {
  const w = makeWorld(), c = w.comp(), a = w.solid(c), b = w.solid(c), cam = w.add(c, w.CameraLayer), pos = w.tp(a, "ADBE Position");
  clean(w, "set_property", { layer_ids: [a.id, cam.id], path: "opacity", value: 10 }, "AE_ERROR", /Another setting hides it/);
  clean(w, "set_property", { layer_ids: [a.id, b.id], path: "position", value: 5 }, "BAD_ARGS", /Position takes \[x,y,z\], not 5/);
  clean(w, "set_property", { layer_id: a.id, path: "opacity", value: [5, 5] }, "BAD_ARGS", /takes one number/);
  clean(w, "set_keyframes", { layer_id: a.id, path: "opacity", keys: [{ t: 0, v: 5 }, { t: 1, v: 900 }] }, "BAD_ARGS", /cannot be 900: it takes 0 to 100/);
  pos.setValueAtTime(0, [0, 0, 0]); pos.setValueAtTime(1, [9, 9, 9]); pos.setTemporalEaseAtKey(2, [{ speed: 1, influence: 70 }], [{ speed: 0, influence: 20 }]);
  clean(w, "set_keyframes", { layer_id: a.id, path: "position", keys: [{ t: 0, v: [1, 1, 1] }, { t: 1, v: 3 }] }, "BAD_ARGS");
  clean(w, "edit_keyframes", { layer_id: a.id, path: "position", edits: [{ action: "set", t: 0, v: [7, 7, 7] }, { action: "delete", t: 1 }, { action: "delete", t: 8 }] }, "NOT_FOUND", /Edit 2/);
  // the first key goes in before After Effects refuses the property of the second layer
  w.tp(b, "ADBE Position").hidden = true; clean(w, "copy_animation", { from_layer_id: a.id, path: "position", to_layer_ids: [w.solid(c).id, b.id] }, "AE_ERROR");
});

t("effects and moves: nothing half set, no key left on the first layer", () => {
  const w = makeWorld(), c = w.comp(), a = w.solid(c), b = w.solid(c), cam = w.add(c, w.CameraLayer);
  ok(w.call("apply_effect", { layer_id: a.id, match_name: "ADBE Fill" }));
  clean(w, "edit_effect", { layer_id: a.id, effect_index: 1, action: "set", params: { Color: [0, 1, 0], Opacity: 50 } }, "BAD_ARGS", /0 to 1/);
  clean(w, "animate", { layer_ids: [a.id, cam.id], move: "pop" }, "BAD_ARGS", /camera_move/);
  // the Beta names itself in its errors: the same hint
  w.tp(b, "ADBE Scale").setValue = () => { throw new Error("After Effects (Beta) error: Can not “set value” with this property, because the property or a parent property is hidden."); };
  clean(w, "set_property", { layer_id: b.id, path: "scale", value: [5, 5, 5] }, "AE_ERROR", /Another setting hides it/);
  delete w.tp(b, "ADBE Scale").setValue;
  w.tp(b, "ADBE Opacity").hidden = true; clean(w, "animate", { layer_ids: [a.id, b.id], move: "pop" }, "AE_ERROR");
  clean(w, "animate", { layer_ids: [a.id], move: "pop", time: 30 }, "BAD_ARGS", /past the comp's end \(10 s\)/);
  clean(w, "transition", { comp_id: c.id, time: 30 }, "BAD_ARGS", /past the comp's end/);
});

t("apply_preset goes on the layer it names, whatever is selected, and lists the effects it brought", () => {
  const w = makeWorld(), c = w.comp(), a = w.solid(c), b = w.solid(c), fx = (l) => l.property("ADBE Effect Parade").numProperties;
  b.selected = true;
  const r = ok(w.call("apply_preset", { layer_id: a.id, ffx_path: "/p.ffx" }));
  assert.deepEqual([fx(a), fx(b)], [1, 0]); assert.equal(r.effects[0].index, 1);
  a.locked = true; clean(w, "apply_preset", { layer_id: a.id, ffx_path: "/p.ffx" }, "BAD_ARGS", /locked/);
});

t("link_layers: jump keeps a layer's own values when it unlinks too", () => {
  const w = makeWorld(), c = w.comp(), a = w.solid(c), n = w.solid(c), pos = w.tp(a, "ADBE Position"); a._parent = n;
  const own = plain(pos.value);
  ok(w.call("link_layers", { layer_ids: [a.id], parent_id: null, jump: true })); assert.deepEqual(plain(pos.value), own); assert.equal(a.parent, null);
  a._parent = n; ok(w.call("link_layers", { layer_ids: [a.id], parent_id: null })); assert.notDeepEqual(plain(pos.value), own, "without it the layer keeps its place");
});

t("camera_shake remove takes every shake off; a rig refused by one says so", () => {
  const w = makeWorld(), c = w.comp(), cam = w.add(c, w.CameraLayer); cam.autoOrient = 2;
  ok(w.call("camera_shake", { layer_id: cam.id, target: "all" }));
  clean(w, "camera_rig", { layer_id: cam.id, action: "create" }, "BAD_ARGS", /camera_shake remove/);
  assert.deepEqual(ok(w.call("camera_shake", { layer_id: cam.id, remove: true })), { removed: ["position", "point_of_interest", "roll"] });
  assert.equal(w.tp(cam, "ADBE Anchor Point").expression, "");
});

t("list_properties on one property shows it; get_layer leaves out what a layer has none of", () => {
  const w = makeWorld(), c = w.comp(), a = w.solid(c);
  assert.deepEqual(ok(w.call("list_properties", { layer_id: a.id, group_path: "scale" })).properties, [{ name: "Scale", match_name: "ADBE Scale", value_type: "3d", value: [100, 100, 100] }]);
  const g = ok(w.call("get_layer", { layer_id: a.id }));
  for (const k of ["effects", "masks", "expressions", "num_markers", "track_matte"]) assert.equal(k in g, false, k);
  ok(w.call("apply_effect", { layer_id: a.id, match_name: "ADBE Fill" })); assert.equal(ok(w.call("get_layer", { layer_id: a.id })).effects.length, 1);
});

t("times past the comp's end: a preview or marker there is refused, the end itself previews the last frame", () => {
  const w = makeWorld(), c = w.comp();
  clean(w, "preview_frame", { comp_id: c.id, time: 99, output_path: "/x.png" }, "BAD_ARGS", /past the comp's end \(10 s\)/);
  ok(w.call("preview_frame", { comp_id: c.id, time: 10, output_path: "/x.png" })); assert.equal(c.shot, 9.96);
  clean(w, "add_marker", { comp_id: c.id, time: 99 }, "BAD_ARGS", /past the comp's end/);
});

t("a render template After Effects does not have is refused with the names it has; the queue stays empty", () => {
  const w = makeWorld(), c = w.comp();
  clean(w, "prepare_render", { comp_id: c.id, om_template: "nope" }, "NOT_FOUND", /named nope \| Installed: Lossless$/);
  clean(w, "prepare_render", { comp_id: c.id, rs_template: "zz" }, "NOT_FOUND", /Best Settings/);
  assert.equal(w.queue.length, 0);
});

for (const [name, pass, msg] of results) console.log(`${pass ? "PASS" : "FAIL"}  ${name}${pass ? "" : "\n      " + msg}`);
const failed = results.filter((r) => !r[1]).length;
console.log(failed ? `${failed} of ${results.length} failed` : `all ${results.length} tests passed`);
process.exit(failed ? 1 : 0);
