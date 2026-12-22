// @ts-nocheck -- the fake After Effects DOM here is deliberately loose (untyped fakes patched per test); these tests are checked by running them.
// Logic tests for the UXP host (uxp/plugin/host.js) (timeline, reorder, markers, comp and item tools) against a minimal fake After Effects DOM.
// They cannot check real After Effects behavior; see "Test status" in the README.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { loadHost } from "./load-host.ts";
import assert from "node:assert/strict";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const FD = 1 / 30;
const near = (a, b, m = "") => assert.ok(Math.abs(a - b) < 1e-4, `${m} expected ${b}, got ${a}`);

class FakeProp {
  constructor() { this.keys = []; }
  get numKeys() { return this.keys.length; }
  // as in After Effects, a value set at an existing key's time replaces that key
  setValueAtTime(t, v) { const k = this.keys.find((x) => Math.abs(x.t - t) < 1e-9); if (k) k.v = v; else { this.keys.push({ t, v }); this.keys.sort((a, b) => a.t - b.t); } }
  keyTime(i) { return this.keys[i - 1].t; }
  keyValue(i) { return this.keys[i - 1].v; }
  removeKey(i) { this.keys.splice(i - 1, 1); }
  nearestKeyIndex(t) { let best = 1, bd = Infinity; this.keys.forEach((k, i) => { const d = Math.abs(k.t - t); if (d < bd) { bd = d; best = i + 1; } }); return best; }
}

// startShiftsInOut: changing startTime moves in/out too (true in real After Effects).
// inKeepsDuration: setting inPoint moves outPoint so the layer keeps its length (also true in real After Effects, observed on solids).
function makeWorld({ startShiftsInOut = true, inKeepsDuration = true } = {}) {
  let nextId = 100;
  const world = { items: [] };
  const root = { id: 0, name: "root" };
  class Item { constructor() { this.id = nextId++; this.name = "item"; this.usedIn = []; this.comment = ""; this.label = 0; this.parentFolder = root; } remove() { world.items = world.items.filter((i) => i !== this); } }
  class FolderItem extends Item { constructor() { super(); this.numItems = 0; } }
  // as After Effects 26.3: stills refuse loop and conformFrameRate; image sequences import at 30 fps; loop multiplies the duration
  class MainSource {
    constructor(still, alpha) { this.isStill = still; this.hasAlpha = alpha; this._fps = still ? 0 : 30; this._loop = 1; this.alphaMode = 5412; }
    get conformFrameRate() { return this._fps; }
    set conformFrameRate(v) { if (this.isStill) throw new Error("Can not change conformFrameRate because the footage source is a still."); this._fps = v; }
    get loop() { return this._loop; }
    set loop(v) { if (this.isStill) throw new Error("Can not change attribute \u201cloop\u201d because the footage source is a still."); this._loop = v; }
  }
  class FootageItem extends Item {
    constructor(file, { still = false, alpha = false, frames = 10 } = {}) { super(); if (file) this.name = file.split("/").pop(); this.file = file; this._frames = frames; this.mainSource = new MainSource(still, alpha); this.width = 100; this.height = 100; }
    get frameRate() { return this.mainSource.conformFrameRate; }
    get duration() { return this.mainSource.isStill ? 0 : (this._frames / this.mainSource.conformFrameRate) * this.mainSource.loop; }
    get hasVideo() { return !this.mainSource.isStill; }
    // as After Effects (UXP): setting a proxy switches to it; setProxyToNone drops it
    setProxy(f) { this.proxySource = { file: f }; this.useProxy = true; }
    setProxyToNone() { this.proxySource = null; this.useProxy = false; }
    replace(f) { this.file = f; this.name = f.split("/").pop(); this.replacedWith = "file"; } // UXP: paths are strings
    replaceWithSequence(f, forceAlpha) { this.file = f; this.name = f.split("/").pop(); this.replacedWith = "sequence"; }
  }
  class CompItem extends Item {
    constructor(name) {
      super(); this.name = name; this.width = 1920; this.height = 1080; this.frameRate = 30; this.frameDuration = FD; this.duration = 10;
      this.pixelAspect = 1; this.bgColor = [0, 0, 0]; this._layers = []; this.time = 0; this._wa = [0, 10]; this.markerProperty = new FakeProp();
    }
    get numLayers() { return this._layers.length; }
    layer(i) { return this._layers[i - 1]; }
    get workAreaStart() { return this._wa[0]; }
    // as After Effects 26.3: a new start keeps the end where it is; a start past the end moves the end instead
    set workAreaStart(v) { const [s, d] = this._wa, e = s + d; if (v < e - 1e-9) this._wa = [v, e - v]; else this._wa = [s, v + d - s]; }
    get workAreaDuration() { return this._wa[1]; }
    set workAreaDuration(v) { if (this._wa[0] + v > this.duration + 1e-9) throw new Error("work area too long"); this._wa[1] = v; }
    addLayer(name, i, o) { const l = new Layer(this, name, i, o); this._layers.push(l); return l; }
    // as After Effects 27.1 (UXP): addGuide(orientation, px) takes 0 or 1 (only 1 is vertical: an enum value such as
    // GuideOrientationType.VERTICAL makes a horizontal guide); read back, a guide reports the enum values
    get guides() { return this._guides || (this._guides = []); }
    addGuide(o, pos) { if (typeof pos !== "number") throw new Error("addGuide: parameter 1 is not of the correct type"); this.guides.push({ orientationType: o === 1 ? 14213 : 14212, position: pos, positionType: 14412 }); return this.guides.length - 1; }
    removeGuide(i) { this.guides.splice(i, 1); }
    getGuideAsObject(i) { return this.guides[i]; }
    // Essential Graphics: the newest control is listed first (as After Effects 27.1)
    get motionGraphicsTemplateControllerCount() { return (this._mgt || []).length; }
    getMotionGraphicsTemplateControllerName(i) { return this._mgt[i - 1]; }
    _addControl(name) { (this._mgt || (this._mgt = [])).unshift(name); }
  }
  class Layer {
    constructor(comp, name, i, o) {
      this.comp = comp; this.id = nextId++; this.name = name; this._in = i; this._out = o; this._start = i; this.locked = false; this.enabled = true;
      this.shy = false; this.solo = false; this.label = 0; this.parent = null; this.nullLayer = false; this.adjustmentLayer = false; this.source = null; this.stretch = 100;
      this.marker = new FakeProp();
    }
    get inPoint() { return this._in; }
    set inPoint(v) { if (inKeepsDuration) { const len = this._out - this._in; this._in = v; this._out = v + len; } else { this._in = v; } }
    get outPoint() { return this._out; } set outPoint(v) { this._out = v; }
    get startTime() { return this._start; }
    set startTime(v) { const d = v - this._start; this._start = v; if (startShiftsInOut) { this._in += d; this._out += d; } }
    get containingComp() { return this.comp; }
    get index() { return this.comp._layers.indexOf(this) + 1; }
    duplicate() { const d = new Layer(this.comp, this.name, this._in, this._out); d._start = this._start; this.comp._layers.splice(this.index - 1, 0, d); return d; }
    remove() { this.comp._layers.splice(this.index - 1, 1); }
    moveBefore(r) { this.comp._layers.splice(this.index - 1, 1); this.comp._layers.splice(r.index - 1, 0, this); }
    moveAfter(r) { this.comp._layers.splice(this.index - 1, 1); this.comp._layers.splice(r.index, 0, this); }
    moveToBeginning() { this.comp._layers.splice(this.index - 1, 1); this.comp._layers.unshift(this); }
    moveToEnd() { this.comp._layers.splice(this.index - 1, 1); this.comp._layers.push(this); }
    get timeRemapEnabled() { return false; }
    property(n) {
      if (n === "ADBE Marker") return this.marker;
      if (n === "ADBE Transform Group") {
        const layer = this, comp = this.comp;
        const prop = (name, ok) => ({ name, canAddToMotionGraphicsTemplate: (c) => ok && c === comp, addToMotionGraphicsTemplate: (c) => c._addControl(layer.name + " " + name), addToMotionGraphicsTemplateAs: (c, as) => c._addControl(as) });
        return { name: "Transform", property: (m) => (m === "ADBE Opacity" ? prop("Opacity", true) : undefined), canAddToMotionGraphicsTemplate: () => false };
      }
      return undefined;
    }
    replaceSource(item, fix) { this.source = item; this.fixedExpressions = fix; }
  }
  class Stub {}
  const app = {
    project: {
      get numItems() { return world.items.length; },
      item(i) { return world.items[i - 1]; },
      itemByID(id) { return world.items.find((i) => i.id === id) || null; },
      layerByID(id) { for (const c of world.items) for (let j = 1; j <= (c.numLayers || 0); j++) if (c.layer(j).id === id) return c.layer(j); return null; },
      file: null, dirty: false, closed: null, rootFolder: root,
      items: { addFolder(name) { const f = new FolderItem(); f.name = name; world.items.push(f); return f; } },
      importFile(io) {
        const p = io.file, layered = /\.(psd|ai)$/.test(p);
        let it;
        if (io.importAs === ImportAsType.COMP || io.importAs === ImportAsType.COMP_CROPPED_LAYERS) {
          // as After Effects: a comp, plus a "<name> Layers" folder holding one footage item per layer
          it = new CompItem(p.split("/").pop()); it.croppedLayers = io.importAs === ImportAsType.COMP_CROPPED_LAYERS;
          const lf = new FolderItem(); lf.name = it.name + " Layers"; world.items.push(lf);
          const src = new FootageItem(p, { still: true }); src.parentFolder = lf; world.items.push(src);
          it.addLayer("Layer 1", 0, 10).source = src;
        }
        else it = new FootageItem(p, { still: !io.sequence && /\.(png|jpg|psd)$/.test(p), alpha: /\.png$/.test(p) || layered });
        world.items.push(it); return it;
      },
      close(opt) { this.closed = opt; },
      saves: [], save(f) { if (f) this.file = f; this.saves.push(world.items.length); }, // UXP: project.file is a path string
      // as After Effects: removes footage no comp uses and returns how many items went (folders stay)
      // as After Effects: duplicate imports of one file become one item; the count removed comes back
      consolidateFootage() { const seen = new Map(); let n = 0; for (const it of [...world.items]) { if (!(it instanceof FootageItem) || !it.file) continue; if (seen.has(it.file)) { world.items = world.items.filter((x) => x !== it); n++; } else seen.set(it.file, it); } return n; },
      reduceProject(keep) { const before = world.items.length; world.items = world.items.filter((i) => keep.includes(i) || (i instanceof FootageItem && keep.some((c) => c._layers && c._layers.some((l) => l.source === i)))); return before - world.items.length; },
      replaceFont(from, to) { world.fontSwaps = (world.fontSwaps || []).concat([[from.postScriptName, to.postScriptName]]); },
      removeUnusedFootage() { const unused = world.items.filter((i) => i instanceof FootageItem && i.usedIn.length === 0); world.items = world.items.filter((i) => !unused.includes(i)); return unused.length; },
    },
    beginUndoGroup() {}, endUndoGroup() {},
    // 120 blurs and one glow; After Effects builds the whole list anew each time it is asked for
    effectsReads: 0, get effects() { this.effectsReads++; return [...Array.from({ length: 120 }, (_, i) => ({ displayName: "Blur " + (i + 1), matchName: "MOCK Blur " + (i + 1), category: "Blur & Sharpen" })), { displayName: "Glow", matchName: "ADBE Glo2", category: "Stylize" }]; },
    opened: [], open(f) { this.opened.push(f); return {}; },
    fonts: { getFontsByPostScriptName: (n) => (/^(ArialMT|Georgia)$/.test(n) ? [{ postScriptName: n }] : []) },
    newProjects: 0, newProject() { this.newProjects++; return {}; },
  };
  const ImportAsType = { COMP_CROPPED_LAYERS: 3812, FOOTAGE: 3813, COMP: 3814, PROJECT: 3815 };
  class ImportOptions {
    constructor(f) { this.file = f; this.sequence = false; this.importAs = ImportAsType.FOOTAGE; }
    canImportAs(t) { return t === ImportAsType.FOOTAGE || /\.(psd|ai)$/.test(this.file); }
  }
  class MarkerValue { constructor(c) { this.comment = c; this.duration = 0; this.chapter = ""; this.url = ""; this.label = 0; } }
  const ctx = { app, CompItem, FolderItem, FootageItem, TextLayer: Stub, ShapeLayer: Stub, CameraLayer: Stub, LightLayer: Stub, SolidSource: Stub, MarkerValue, console, ImportOptions, ImportAsType, AlphaMode: { STRAIGHT: 5412, IGNORE: 5413, PREMULTIPLIED: 5414 },
    FrameBlendingType: { NO_FRAME_BLEND: 1, FRAME_MIX: 2, PIXEL_MOTION: 3 }, LayerQuality: { BEST: 1, DRAFT: 2, WIREFRAME: 3 },
    BlendingMode: { NORMAL: 5212, ADD: 5220, SCREEN: 5232 }, CloseOptions: { DO_NOT_SAVE_CHANGES: 1, SAVE_CHANGES: 2 },
    GuideOrientationType: { HORIZONTAL: 14212, VERTICAL: 14213 }, GuidePositionType: { PIXEL: 14412, PERCENTAGE: 14413 },
    File: class { constructor(p) { this.path = p; this.exists = !/missing/.test(p); this.parent = { exists: true }; } } };
  vm.createContext(ctx);
  loadHost(ctx);
  const call = (cmd, args = {}) => JSON.parse(ctx.AEM.dispatch(JSON.stringify({ cmd, args })));
  const comp = (name = "Comp") => { const c = new CompItem(name); world.items.push(c); return c; };
  const layer = (c, name, i, o) => c.addLayer(name, i, o);
  const names = (c) => c._layers.map((l) => l.name);
  return { call, comp, layer, names, world, root, FolderItem, FootageItem, CompItem, app };
}

const results = [];
function t(name, fn) {
  try { fn(); results.push([name, true]); } catch (e) { results.push([name, false, e.message]); }
}
const ok = (r, m = "") => assert.equal(r.ok, true, `${m} ${JSON.stringify(r.error)}`);
const fails = (r, code, m = "") => { assert.equal(r.ok, false, m + " should fail"); if (code) assert.equal(r.error.code, code, m + " " + JSON.stringify(r.error)); };

for (const [shifts, keeps] of [[true, true], [true, false], [false, true], [false, false]]) {
  const tag = (shifts ? "start moves in/out" : "start leaves in/out") + ", " + (keeps ? "in keeps length" : "in leaves out");

  t(`split_layer splits at a frame-snapped time (${tag})`, () => {
    const w = makeWorld({ startShiftsInOut: shifts, inKeepsDuration: keeps }); const c = w.comp(); const A = w.layer(c, "A", 0, 10);
    const r = w.call("split_layer", { layer_ids: [A.id], time: 4.04 }); ok(r);
    near(r.result.time, 121 / 30, "snapped time");
    assert.equal(c.numLayers, 2);
    near(c.layer(2).outPoint, 121 / 30); near(c.layer(1).inPoint, 121 / 30); near(c.layer(1).outPoint, 10);
    assert.equal(c.layer(2), A, "original stays below, keeps first part");
  });

  t(`split_layer is all-or-nothing and respects locks (${tag})`, () => {
    const w = makeWorld({ startShiftsInOut: shifts, inKeepsDuration: keeps }); const c = w.comp(); const A = w.layer(c, "A", 0, 10); const B = w.layer(c, "B", 5, 8);
    fails(w.call("split_layer", { layer_ids: [A.id, B.id], time: 2 }), "BAD_ARGS", "time outside B");
    assert.equal(c.numLayers, 2, "no partial change");
    A.locked = true;
    fails(w.call("split_layer", { layer_ids: [A.id], time: 2 }), "BAD_ARGS", "locked");
    assert.equal(c.numLayers, 2);
  });

  t(`delete_range ripple handles every overlap case (${tag})`, () => {
    const w = makeWorld({ startShiftsInOut: shifts, inKeepsDuration: keeps }); const c = w.comp();
    const A = w.layer(c, "A", 0, 10), B = w.layer(c, "B", 3.5, 4.5), C = w.layer(c, "C", 4, 8), D = w.layer(c, "D", 6, 9), E = w.layer(c, "E", 0, 2), F = w.layer(c, "F", 1, 4), G = w.layer(c, "G", 0, 10);
    G.locked = true;
    const r = w.call("delete_range", { comp_id: c.id, start: 3, end: 5 }); ok(r);
    assert.deepEqual(r.result.deleted, [B.id]); assert.ok(!c._layers.includes(B));
    near(A.inPoint, 0); near(A.outPoint, 3);
    const second = c._layers.find((l) => l.id === r.result.split[0].second); near(second.inPoint, 3); near(second.outPoint, 8);
    near(C.inPoint, 3); near(C.outPoint, 6);
    near(D.inPoint, 4); near(D.outPoint, 7);
    near(E.inPoint, 0); near(E.outPoint, 2);
    near(F.inPoint, 1); near(F.outPoint, 3);
    near(G.inPoint, 0); near(G.outPoint, 10); assert.deepEqual(r.result.skipped_locked, [G.id]);
  });

  t(`delete_range without ripple leaves the gap (${tag})`, () => {
    const w = makeWorld({ startShiftsInOut: shifts, inKeepsDuration: keeps }); const c = w.comp();
    const A = w.layer(c, "A", 0, 10), C = w.layer(c, "C", 4, 8), D = w.layer(c, "D", 6, 9);
    const r = w.call("delete_range", { comp_id: c.id, start: 3, end: 5, ripple: false }); ok(r);
    near(A.outPoint, 3); const second = c._layers.find((l) => l.id === r.result.split[0].second); near(second.inPoint, 5); near(second.outPoint, 10);
    near(C.inPoint, 5); near(C.outPoint, 8); near(D.inPoint, 6); near(D.outPoint, 9);
    assert.equal(r.result.shifted, undefined, "empty lists are left out"); assert.equal(r.result.skipped_locked, undefined);
  });

  t(`shift_layers moves in/out together (${tag})`, () => {
    const w = makeWorld({ startShiftsInOut: shifts, inKeepsDuration: keeps }); const c = w.comp(); const A = w.layer(c, "A", 2, 5);
    ok(w.call("shift_layers", { layer_ids: [A.id], offset_seconds: 1.5 })); near(A.inPoint, 3.5); near(A.outPoint, 6.5);
    ok(w.call("shift_layers", { layer_ids: [A.id], offset_seconds: -3 })); near(A.inPoint, 0.5); near(A.outPoint, 3.5);
  });

  t(`sequence_layers chains layers with overlap (${tag})`, () => {
    const w = makeWorld({ startShiftsInOut: shifts, inKeepsDuration: keeps }); const c = w.comp();
    const L1 = w.layer(c, "1", 0, 2), L2 = w.layer(c, "2", 5, 8), L3 = w.layer(c, "3", 9, 10);
    ok(w.call("sequence_layers", { layer_ids: [L1.id, L2.id, L3.id], overlap: 0.5 }));
    near(L1.inPoint, 0); near(L1.outPoint, 2); near(L2.inPoint, 1.5); near(L2.outPoint, 4.5); near(L3.inPoint, 4); near(L3.outPoint, 5);
    ok(w.call("sequence_layers", { layer_ids: [L1.id, L2.id], start: 3 })); near(L1.inPoint, 3); near(L2.inPoint, 5);
  });
}

t("delete_range can shorten the comp and rejects bad ranges", () => {
  const w = makeWorld(); const c = w.comp(); w.layer(c, "A", 0, 10);
  const r = w.call("delete_range", { comp_id: c.id, start: 3, end: 5, shorten_comp: true }); ok(r); near(c.duration, 8);
  fails(w.call("delete_range", { comp_id: c.id, start: 5, end: 5 }), "BAD_ARGS");
});

t("reorder_layer covers to/index/before/after and validates input", () => {
  const w = makeWorld(); const c = w.comp(); const a = w.layer(c, "a", 0, 1), b = w.layer(c, "b", 0, 1), d = w.layer(c, "c", 0, 1);
  ok(w.call("reorder_layer", { layer_id: d.id, to: "top" })); assert.deepEqual(w.names(c), ["c", "a", "b"]);
  ok(w.call("reorder_layer", { layer_id: a.id, to: "bottom" })); assert.deepEqual(w.names(c), ["c", "b", "a"]);
  ok(w.call("reorder_layer", { layer_id: a.id, to: "up" })); assert.deepEqual(w.names(c), ["c", "a", "b"]);
  ok(w.call("reorder_layer", { layer_id: d.id, to: "down" })); assert.deepEqual(w.names(c), ["a", "c", "b"]);
  ok(w.call("reorder_layer", { layer_id: a.id, index: 3 })); assert.deepEqual(w.names(c), ["c", "b", "a"]);
  ok(w.call("reorder_layer", { layer_id: a.id, index: 1 })); assert.deepEqual(w.names(c), ["a", "c", "b"]);
  ok(w.call("reorder_layer", { layer_id: b.id, before_layer_id: a.id })); assert.deepEqual(w.names(c), ["b", "a", "c"]);
  ok(w.call("reorder_layer", { layer_id: b.id, after_layer_id: d.id })); assert.deepEqual(w.names(c), ["a", "c", "b"]);
  fails(w.call("reorder_layer", { layer_id: a.id }), "BAD_ARGS");
  fails(w.call("reorder_layer", { layer_id: a.id, to: "top", index: 2 }), "BAD_ARGS");
  fails(w.call("reorder_layer", { layer_id: a.id, index: 9 }), "BAD_ARGS");
  fails(w.call("reorder_layer", { layer_id: a.id, before_layer_id: a.id }), "BAD_ARGS");
});

t("a reference or marker layer in another comp is named, with both comps and a hint", () => {
  const w = makeWorld(), c = w.comp("Main"), o = w.comp("Other"), a = w.layer(c, "a", 0, 1), far = w.layer(o, "far", 0, 1);
  for (const [tool, args, arg] of [
    ["reorder_layer", { layer_id: a.id, after_layer_id: far.id }, "after_layer_id"], ["align_to_markers", { layer_ids: [a.id], marker_layer_id: far.id }, "marker_layer_id"],
    ["link_layers", { layer_ids: [a.id, far.id], new_null: {} }, "layer_ids: layer"],
  ]) {
    const r = w.call(tool, args); fails(r, "BAD_ARGS", tool);
    assert.equal(r.error.message, `${arg} ${far.id} (far) is in comp ${o.id} (Other), not comp ${c.id} (Main)`); assert.match(r.error.hint, /get_comp/);
  }
});

t("duplicate_layer makes offset copies", () => {
  const w = makeWorld(); const c = w.comp(); const a = w.layer(c, "a", 0, 2);
  const r = w.call("duplicate_layer", { layer_id: a.id, count: 2, name: "copy", offset_seconds: 1 }); ok(r);
  assert.equal(c.numLayers, 3); assert.deepEqual(r.result.layers.map((l) => l.name), ["copy 1", "copy 2"]);
  near(r.result.layers[0].in, 1); near(r.result.layers[1].in, 2);
  fails(w.call("duplicate_layer", { layer_id: a.id, count: 99 }), "BAD_ARGS");
  assert.equal(r.result.id, undefined, "several copies have no single id");
  const one = w.call("duplicate_layer", { layer_id: a.id, name: "solo" }); ok(one);
  assert.equal(one.result.id, one.result.layers[0].id, "one copy: its id at the top, for $1.id in a batch");
});

t("markers: add, list, delete on layers and comps", () => {
  const w = makeWorld(); const c = w.comp(); const a = w.layer(c, "a", 0, 5);
  ok(w.call("add_marker", { layer_id: a.id, time: 2, comment: "hit", duration: 0.5 }));
  ok(w.call("add_marker", { layer_id: a.id, time: 1, comment: "intro" }));
  let r = w.call("list_markers", { layer_id: a.id }); ok(r); assert.equal(r.result.total, 2); assert.deepEqual(r.result.markers.map((m) => m.comment), ["intro", "hit"]);
  fails(w.call("delete_marker", { layer_id: a.id, time: 4 }), "NOT_FOUND");
  ok(w.call("delete_marker", { layer_id: a.id, time: 2.01 }));
  r = w.call("list_markers", { layer_id: a.id }); assert.equal(r.result.total, 1);
  ok(w.call("add_marker", { comp_id: c.id, time: 3, comment: "scene" }));
  r = w.call("list_markers", { comp_id: c.id }); assert.equal(r.result.markers[0].comment, "scene");
  ok(w.call("delete_marker", { comp_id: c.id, index: 1 }));
  fails(w.call("list_markers", {}), "BAD_ARGS"); fails(w.call("list_markers", { layer_id: a.id, comp_id: c.id }), "BAD_ARGS");
  fails(w.call("delete_marker", { comp_id: c.id, index: 1 }), "NOT_FOUND");
  for (let i = 0; i < 5; i++) ok(w.call("add_marker", { comp_id: c.id, time: i, comment: "m" + i }));
  r = w.call("list_markers", { comp_id: c.id, limit: 2, offset: 1 }); ok(r);
  assert.deepEqual(r.result.markers.map((m) => m.comment), ["m1", "m2"]); assert.equal(r.result.total, 5); assert.equal(r.result.next_offset, 3);
  r = w.call("list_markers", { comp_id: c.id, offset: 3 }); assert.equal(r.result.markers.length, 2); assert.equal(r.result.next_offset, undefined);
});

t("get_project filters by name and type and pages with limit / offset", () => {
  const w = makeWorld();
  for (let i = 0; i < 4; i++) w.comp("Shot " + i);
  const f = new w.FootageItem(); f.name = "logo.png"; w.world.items.push(f);
  let r = w.call("get_project"); ok(r);
  assert.equal(r.result.items.length, 5); assert.equal(r.result.matched, undefined); assert.equal(r.result.next_offset, undefined);
  r = w.call("get_project", { type: "comp", limit: 2, offset: 1 });
  assert.deepEqual(r.result.items.map((x) => x.name), ["Shot 1", "Shot 2"]); assert.equal(r.result.matched, 4); assert.equal(r.result.next_offset, 3); assert.equal(r.result.num_items, 5);
  r = w.call("get_project", { name: "LOGO" }); assert.deepEqual(r.result.items.map((x) => x.type), ["footage"]); assert.equal(r.result.matched, undefined);
  // comps on the page carry their layers; one of over 100 only their number, unless it is alone on the page
  w.layer(w.world.items[0], "bg", 0, 5);
  r = w.call("get_project", { type: "comp", limit: 1 }); assert.equal(r.result.layers_listed, true); assert.deepEqual(r.result.items[0].layers.map((l) => l.name), ["bg"]);
  for (let i = 0; i < 300; i++) w.layer(w.world.items[1], "l" + i, 0, 5);
  r = w.call("get_project", { type: "comp" }); assert.equal(r.result.layers_listed, true); assert.equal(r.result.items[0].layers.length, 1);
  assert.equal(r.result.items[1].layers, undefined); assert.equal(r.result.items[1].num_layers, 300); assert.equal(r.result.items[1].layers_listed, false); assert.equal(r.result.items[0].num_layers, undefined);
  const captions = w.comp("Captions"); for (let i = 0; i < 120; i++) w.layer(captions, "c" + i, 0, 5);
  r = w.call("get_project", { name: "captions" }); assert.equal(r.result.layers_listed, true); assert.equal(r.result.items[0].layers.length, 120);
  // over 300 layers in comps of an ordinary size: none are listed; a smaller page brings them back
  for (let k = 0; k < 4; k++) { const c = w.comp("Scene " + k); for (let i = 0; i < 90; i++) w.layer(c, "l" + i, 0, 5); }
  r = w.call("get_project", { type: "comp" }); assert.equal(r.result.layers_listed, false); assert.equal(r.result.items[0].layers, undefined);
  r = w.call("get_project", { type: "comp", limit: 1 }); assert.equal(r.result.layers_listed, true); assert.equal(r.result.items[0].layers.length, 1);
  ok(w.call("open_project", { new: true }));
});

// the server refuses a reply over 25,000 characters: pages stop before that, leaving room for the notes it adds
const REPLY_MAX = 24000;
// as the server sends it: numbers at 6 significant digits (roundNumbers in src/tools/registry.ts)
const sentSize = (v) => JSON.stringify(v, (_k, x) => (typeof x === "number" && !Number.isInteger(x) ? Number(x.toPrecision(6)) : x)).length;
const pageAll = (call, key) => {
  const seen = []; let offset = 0, pages = 0;
  for (; offset !== undefined; pages++) {
    assert.ok(pages < 50, "paging moves on");
    const r = call(offset); ok(r);
    assert.ok(r.result[key].length > 0, "a page is never empty");
    assert.ok(sentSize(r.result) <= REPLY_MAX, `page at ${offset} is ${sentSize(r.result)} characters`);
    seen.push(...r.result[key].map((x) => x.id)); offset = r.result.next_offset;
  }
  return { seen, pages };
};

t("get_project leaves out layers, then items, rather than pass the reply limit", () => {
  const w = makeWorld();
  for (let i = 0; i < 26; i++) { const c = w.comp("Scene number " + i); for (let j = 0; j < 10; j++) w.layer(c, `A headline "line" with a long descriptive name ${j}`, 1, 5); }
  let r = w.call("get_project"); ok(r);
  assert.equal(r.result.layers_listed, false); assert.equal(r.result.items.length, 26); assert.equal(r.result.next_offset, undefined); assert.equal(r.result.items[0].layers, undefined);
  r = w.call("get_project", { limit: 5 }); assert.equal(r.result.layers_listed, true); assert.equal(r.result.items[0].layers.length, 10);
  const big = makeWorld();
  for (let i = 0; i < 450; i++) { const f = new big.FootageItem("/footage/A001_C" + i + "_a camera clip with a really long file name, as cameras and stock sites make them.mov"); big.world.items.push(f); }
  r = big.call("get_project"); ok(r);
  assert.ok(r.result.items.length < 200); assert.equal(r.result.matched, 450); assert.equal(r.result.next_offset, r.result.items.length);
  const { seen } = pageAll((offset) => big.call("get_project", { limit: 500, offset }), "items");
  assert.deepEqual(seen, big.world.items.map((x) => x.id));
});

t("get_comp returns the layers that fit when limit asks for more than one reply holds", () => {
  const w = makeWorld(), c = w.comp("Big");
  for (let i = 0; i < 480; i++) w.layer(c, "A layer with a fairly descriptive name " + i, 1, 5);
  const r = w.call("get_comp", { comp_id: c.id, limit: 500 }); ok(r);
  assert.equal(r.result.matched, 480); assert.equal(r.result.next_offset, r.result.layers.length); assert.equal(Object.values(r.result.kinds).reduce((a, b) => a + b, 0), 480);
  const { seen, pages } = pageAll((offset) => w.call("get_comp", { comp_id: c.id, limit: 500, offset }), "layers");
  assert.ok(pages > 1); assert.equal(new Set(seen).size, 480); assert.equal(seen.length, 480);
});

t("set_comp changes settings and handles the work area order", () => {
  const w = makeWorld(); const c = w.comp();
  const r = w.call("set_comp", { comp_id: c.id, name: "Main", width: 1080, height: 1350, work_area: { start: 2, duration: 3 } }); ok(r);
  assert.equal(c.name, "Main"); assert.equal(c.width, 1080); near(c.workAreaStart, 2); near(c.workAreaDuration, 3);
  assert.equal(r.result.work_area_start, 2);
  fails(w.call("set_comp", { comp_id: c.id, work_area: { start: 9, duration: 5 } }), "BAD_ARGS");
});

t("delete_item guards used items and non-empty folders", () => {
  const w = makeWorld(); const c = w.comp(); const f = new w.FootageItem(); w.world.items.push(f); f.usedIn = [c];
  fails(w.call("delete_item", { item_id: f.id }), "BAD_ARGS");
  ok(w.call("delete_item", { item_id: f.id, force: true })); assert.ok(!w.world.items.includes(f));
  const fo = new w.FolderItem(); fo.numItems = 2; w.world.items.push(fo);
  fails(w.call("delete_item", { item_id: fo.id }), "BAD_ARGS");
  fails(w.call("delete_item", { item_id: 99999 }), "NOT_FOUND");
});

const res = (r) => { ok(r); return r.result; };

t("import_footage: several files into a folder, sequence fps and loop, stills skipped, all checked first", () => {
  const w = makeWorld();
  const none = w.world.items.length;
  fails(w.call("import_footage", { paths: ["/m/seq/f_001.png", "/m/still.png"], as: "sequence" }), "BAD_ARGS"); // AE would take the whole folder
  assert.equal(w.world.items.length, none, "an unnumbered file is refused before anything is imported");
  let r = res(w.call("import_footage", { paths: ["/m/seq/f_001.png", "/m/seq2/g_0001.png"], as: "sequence", fps: 20, loop: 2, folder: "Imports" }));
  const folder = w.world.items.find((i) => i instanceof w.FolderItem && i.name === "Imports");
  assert.ok(folder, "folder created");
  assert.equal(r.items.length, 2); assert.equal(r.items[0].fps, 20); near(r.items[0].duration, 1, "10 frames at 20 fps, looped twice");
  assert.equal(r.items[0].folder_id, folder.id);
  r = res(w.call("import_footage", { path: "/m/logo.png", folder: "Imports", fps: 12, alpha: "premultiplied", name: "Logo" }));
  assert.equal(r.name, "Logo"); assert.equal(r.fps, undefined, "a still has no fps");
  assert.deepEqual(r.skipped.map((s) => s.field), ["fps"], "the still refuses fps; alpha is set");
  assert.equal(w.world.items.find((i) => i.id === r.id).mainSource.alphaMode, 5414);
  assert.equal(w.world.items.filter((i) => i instanceof w.FolderItem).length, 1, "the folder is reused by name");
  const before = w.world.items.length;
  const e = w.call("import_footage", { paths: ["/m/a.mov", "/m/missing.mov"] }); fails(e, "NOT_FOUND");
  assert.match(e.error.message, /missing\.mov/); assert.match(e.error.hint, /AE_MCP_ALLOWED_DIRS/, "a missing file says where files may be"); assert.equal(w.world.items.length, before, "nothing imported");
  fails(w.call("import_footage", { paths: ["/m/a.mov", "/m/b.mov"], as: "comp" }), "BAD_ARGS");
  assert.equal(w.world.items.length, before, "nothing imported when one cannot be a comp");
  r = res(w.call("import_footage", { path: "/m/board.psd", as: "comp_cropped", folder: "Boards" }));
  assert.equal(r.type, "comp"); assert.match(r.note, /set_comp duration/);
  const boards = w.world.items.find((i) => i instanceof w.FolderItem && i.name === "Boards");
  assert.equal(w.world.items.find((i) => i.name === "board.psd Layers").parentFolder, boards, "the layers folder goes along");
  fails(w.call("import_footage", { paths: ["/m/a.mov"], name: "x" }), "BAD_ARGS");
  fails(w.call("import_footage", { path: "/m/board.psd", as: "comp", fps: 24 }), "BAD_ARGS");
  fails(w.call("import_footage", {}), "BAD_ARGS");
});

t("set_item renames, labels, files into folders, interprets and swaps files", () => {
  const w = makeWorld();
  const f = new w.FootageItem("/m/clip.mov"); w.world.items.push(f);
  const c = w.comp("Main");
  let r = res(w.call("set_item", { item_id: f.id, name: "Hero", comment: "v2", label: 3, folder: "Footage", fps: 24, loop: 3 }));
  assert.equal(f.name, "Hero"); assert.equal(r.comment, "v2"); assert.equal(r.label, 3); assert.equal(r.fps, 24);
  assert.equal(f.parentFolder.name, "Footage"); assert.equal(r.folder_id, f.parentFolder.id);
  r = res(w.call("set_item", { item_id: f.id, folder: null }));
  assert.equal(f.parentFolder, w.root); assert.equal(r.folder_id, undefined, "top level is left out");
  res(w.call("set_item", { item_id: f.id, file: "/m/clip_v3.mov" })); assert.equal(f.replacedWith, "file");
  res(w.call("set_item", { item_id: f.id, file: "/m/seq/f_001.png", sequence: true })); assert.equal(f.replacedWith, "sequence");
  fails(w.call("set_item", { item_id: f.id, file: "/m/missing.mov" }), "NOT_FOUND");
  fails(w.call("set_item", { item_id: c.id, file: "/m/x.mov" }), "BAD_ARGS");
  fails(w.call("set_item", { item_id: f.id, sequence: true }), "BAD_ARGS");
  fails(w.call("set_item", { item_id: c.id, name: "Renamed", fps: 12 }), "BAD_ARGS");
  assert.equal(c.name, "Main", "refused before anything changes");
  const fo = res(w.call("set_item", { item_id: c.id, folder: "Comps" })).folder_id;
  fails(w.call("set_item", { item_id: fo, folder: fo }), "BAD_ARGS");
  fails(w.call("set_item", { item_id: c.id, folder: c.id }), "BAD_ARGS");
});

t("set_playhead snaps and validates; get_comp reports timeline fields only when not default", () => {
  const w = makeWorld(); const c = w.comp();
  const r = w.call("set_playhead", { comp_id: c.id, time: 2.01 }); ok(r); near(r.result.time, 2 + 0 / 30 + 0, "snapped"); assert.equal(r.result.frame, 60);
  fails(w.call("set_playhead", { comp_id: c.id, time: 99 }), "BAD_ARGS");
  const g = w.call("get_comp", { comp_id: c.id }); ok(g);
  near(g.result.time, 2);
  assert.ok(!("work_area_start" in g.result) && !("num_markers" in g.result) && !("motion_blur" in g.result) && !("pixel_aspect" in g.result), "defaults left out");
  ok(w.call("set_comp", { comp_id: c.id, work_area: { start: 1, duration: 2 } }));
  ok(w.call("add_marker", { comp_id: c.id, time: 1 }));
  const g2 = w.call("get_comp", { comp_id: c.id }); ok(g2);
  near(g2.result.work_area_start, 1); near(g2.result.work_area_duration, 2); assert.equal(g2.result.num_markers, 1);
});

t("set_layer returns the layer's ref plus only the fields passed (all timing when one changes)", () => {
  const w = makeWorld(); const c = w.comp(); const a = w.layer(c, "a", 0, 10);
  const r = w.call("set_layer", { layer_id: a.id, name: "b", in: 3, shy: false }); ok(r);
  assert.deepEqual(Object.keys(r.result).sort(), ["id", "in", "index", "name", "out", "shy", "start"]);
  assert.equal(r.result.name, "b"); near(r.result.in, 3); near(r.result.out, 10); assert.equal(r.result.shy, false);
});

t("set_layer in/out only changes what you pass", () => {
  const w = makeWorld(); const c = w.comp(); const a = w.layer(c, "a", 0, 10);
  ok(w.call("set_layer", { layer_id: a.id, in: 3 })); near(a.inPoint, 3); near(a.outPoint, 10, "out unchanged when only in is set");
  ok(w.call("set_layer", { layer_id: a.id, out: 6 })); near(a.inPoint, 3); near(a.outPoint, 6);
});

t("set_layer flags and stretch validation", () => {
  const w = makeWorld(); const c = w.comp(); const a = w.layer(c, "a", 0, 5);
  fails(w.call("set_layer", { layer_id: a.id, stretch: 0 }), "BAD_ARGS");
  const bm = w.call("set_layer", { layer_id: a.id, blend_mode: "glow" }); fails(bm, "BAD_ARGS"); assert.match(bm.error.hint, /MULTIPLY/);
  ok(w.call("set_layer", { layer_id: a.id, shy: true, solo: true, label: 5, locked: true })); assert.equal(a.shy, true); assert.equal(a.label, 5); assert.equal(a.locked, true);
  ok(w.call("set_layer", { layer_id: a.id, locked: false, name: "renamed" })); assert.equal(a.locked, false); assert.equal(a.name, "renamed");
});

// ---------- insert_time, align_to_markers, trim_comp, update_marker, replace_source ----------
const marks = (c) => c.markerProperty.keys.map((k) => [+k.t.toFixed(4), k.v.comment]);
for (const [shifts, keeps] of [[true, true], [true, false], [false, true], [false, false]]) {
  const tag = (shifts ? "start moves in/out" : "start leaves in/out") + ", " + (keeps ? "in keeps length" : "in leaves out");

  t(`insert_time opens a gap: shifts later layers, splits spanning ones, extends the comp, moves markers (${tag})`, () => {
    const w = makeWorld({ startShiftsInOut: shifts, inKeepsDuration: keeps }); const c = w.comp();
    const before = w.layer(c, "before", 0, 1), span = w.layer(c, "span", 1, 4), after = w.layer(c, "after", 5, 8);
    ok(w.call("add_marker", { comp_id: c.id, time: 0.5, comment: "early" }));
    ok(w.call("add_marker", { comp_id: c.id, time: 6, comment: "late" }));
    const r = w.call("insert_time", { comp_id: c.id, at: 2, duration: 1.5, move_markers: true }); ok(r);
    near(before.inPoint, 0); near(before.outPoint, 1, "before untouched");
    near(span.inPoint, 1); near(span.outPoint, 2, "first part ends at the insert point");
    const second = c._layers.find((l) => l.id === r.result.split[0].second);
    near(second.inPoint, 3.5, "second part starts after the gap"); near(second.outPoint, 5.5);
    near(after.inPoint, 6.5); near(after.outPoint, 9.5);
    near(c.duration, 11.5, "comp extended");
    assert.deepEqual(marks(c), [[0.5, "early"], [7.5, "late"]]);
  });

  t(`align_to_markers puts in points on markers and trims to the next (${tag})`, () => {
    const w = makeWorld({ startShiftsInOut: shifts, inKeepsDuration: keeps }); const c = w.comp();
    const a = w.layer(c, "a", 0, 3), b = w.layer(c, "b", 0, 1);
    for (const tm of [1, 2.5, 6]) ok(w.call("add_marker", { comp_id: c.id, time: tm }));
    ok(w.call("align_to_markers", { layer_ids: [a.id, b.id], trim_to_next: true }));
    near(a.inPoint, 1); near(a.outPoint, 2.5, "a trimmed at the next marker");
    near(b.inPoint, 2.5); near(b.outPoint, 3.5, "b is shorter than the gap: untouched length");
  });

  t(`trim_comp to work_area moves everything to start at 0 and drops markers outside (${tag})`, () => {
    const w = makeWorld({ startShiftsInOut: shifts, inKeepsDuration: keeps }); const c = w.comp();
    const a = w.layer(c, "a", 1, 5), locked = w.layer(c, "locked", 3, 9); locked.locked = true;
    ok(w.call("add_marker", { comp_id: c.id, time: 1, comment: "out" }));
    ok(w.call("add_marker", { comp_id: c.id, time: 3, comment: "in" }));
    ok(w.call("set_comp", { comp_id: c.id, work_area: { start: 2, duration: 4 } }));
    const r = w.call("trim_comp", { comp_id: c.id, to: "work_area" }); ok(r);
    near(a.inPoint, -1); near(a.outPoint, 3);
    near(locked.inPoint, 1, "locked layers move too"); assert.equal(locked.locked, true, "and stay locked");
    near(c.duration, 4); near(c.workAreaStart, 0); near(c.workAreaDuration, 4);
    assert.deepEqual(marks(c), [[1, "in"]]);
    assert.equal(r.result.markers_removed, 1);
  });
}

t("trim_comp to layers uses the span of all layers", () => {
  const w = makeWorld(); const c = w.comp(); w.layer(c, "a", 2, 4); w.layer(c, "b", 3, 7);
  const r = w.call("trim_comp", { comp_id: c.id, to: "layers" }); ok(r);
  assert.deepEqual(r.result.removed_range, [2, 7]); near(c.duration, 5);
  fails(w.call("trim_comp", { comp_id: w.comp().id, to: "layers" }), "BAD_ARGS");
});

t("delete_range move_markers removes markers inside the range and pulls later ones in", () => {
  const w = makeWorld(); const c = w.comp(); w.layer(c, "a", 0, 10);
  for (const [tm, cm] of [[1, "keep"], [3, "gone"], [6, "pulled"]]) ok(w.call("add_marker", { comp_id: c.id, time: tm, comment: cm }));
  const r = w.call("delete_range", { comp_id: c.id, start: 2, end: 4, move_markers: true }); ok(r);
  assert.deepEqual(marks(c), [[1, "keep"], [4, "pulled"]]);
  assert.deepEqual(r.result.markers, { moved: 1, removed: 1 });
  ok(w.call("add_marker", { comp_id: c.id, time: 8, comment: "stays" }));
  ok(w.call("delete_range", { comp_id: c.id, start: 2, end: 3 }));
  assert.ok(marks(c).some((m) => m[0] === 8), "markers stay put without move_markers");
});

t("marker results leave out empty fields", () => {
  const w = makeWorld(); const c = w.comp();
  const plain = (v) => JSON.parse(JSON.stringify(v)); // results come from the vm context: compare as plain JSON
  assert.deepEqual(plain(w.call("add_marker", { comp_id: c.id, time: 1, comment: "beat" }).result), { index: 1, time: 1, comment: "beat" });
  assert.deepEqual(plain(w.call("add_marker", { comp_id: c.id, time: 2 }).result), { index: 2, time: 2 });
  ok(w.call("update_marker", { comp_id: c.id, index: 2, duration: 0.5, chapter: "two", url: "https://example.com", label: 3 }));
  assert.deepEqual(plain(w.call("list_markers", { comp_id: c.id }).result.markers), [{ index: 1, time: 1, comment: "beat" }, { index: 2, time: 2, duration: 0.5, chapter: "two", url: "https://example.com", label: 3 }]);
});

t("update_marker edits fields in place, moves with to_time, refuses collisions", () => {
  const w = makeWorld(); const c = w.comp();
  ok(w.call("add_marker", { comp_id: c.id, time: 1, comment: "a" }));
  ok(w.call("add_marker", { comp_id: c.id, time: 2, comment: "b" }));
  const r = w.call("update_marker", { comp_id: c.id, index: 1, comment: "A", label: 4, to_time: 1.5 }); ok(r);
  assert.equal(r.result.comment, "A"); assert.equal(r.result.label, 4); near(r.result.time, 1.5);
  assert.deepEqual(marks(c), [[1.5, "A"], [2, "b"]]);
  fails(w.call("update_marker", { comp_id: c.id, time: 1.5, to_time: 2 }), "EXISTS");
  fails(w.call("update_marker", { comp_id: c.id, time: 9 }), "NOT_FOUND");
});

t("replace_source swaps the item, refuses non-AV items and the layer's own comp", () => {
  const w = makeWorld(); const c = w.comp(); const other = w.comp("other");
  const footage = new w.FootageItem(); w.world.items.push(footage);
  const folder = new w.FolderItem(); w.world.items.push(folder);
  const l = w.layer(c, "shot", 0, 5); l.source = footage;
  ok(w.call("replace_source", { layer_id: l.id, item_id: other.id })); assert.equal(l.source, other); assert.equal(l.fixedExpressions, true);
  fails(w.call("replace_source", { layer_id: l.id, item_id: folder.id }), "BAD_ARGS");
  fails(w.call("replace_source", { layer_id: l.id, item_id: c.id }), "BAD_ARGS");
});

t("set_layer frame_blending / quality / collapse map to After Effects enums", () => {
  const w = makeWorld(); const c = w.comp(); const l = w.layer(c, "shot", 0, 5);
  ok(w.call("set_layer", { layer_id: l.id, frame_blending: "pixel_motion", quality: "draft", collapse: true }));
  assert.equal(l.frameBlendingType, 3); assert.equal(l.quality, 2); assert.equal(l.collapseTransformation, true);
  fails(w.call("set_layer", { layer_id: l.id, frame_blending: "blurry" }), "BAD_ARGS");
});

t("layer info reports blend mode by name and the motion blur switch", () => {
  const w = makeWorld(); const c = w.comp(); const l = w.layer(c, "stars", 0, 5);
  l.blendingMode = 5220; l.motionBlur = true;
  const info = w.call("get_comp", { comp_id: c.id }).result.layers[0];
  assert.equal(info.blend_mode, "ADD"); assert.equal(info.motion_blur, true);
  ok(w.call("set_layer", { layer_id: l.id, blend_mode: "screen" }));
  assert.equal(l.blendingMode, 5232, "set_layer accepts the same names (any case)");
});

t("save_project clean removes unused footage before saving and says how much", () => {
  const w = makeWorld(); const c = w.comp();
  const used = new w.FootageItem("/m/used.mov"); used.usedIn = [c]; const spare = new w.FootageItem("/m/spare.mov");
  w.world.items.push(used, spare);
  fails(w.call("save_project", { clean: true }), "BAD_ARGS"); // never saved: nothing removed either
  assert.equal(w.world.items.length, 3);
  const r = res(w.call("save_project", { path: "/m/missing_new.aep", clean: true }));
  assert.equal(r.removed_footage, 1); assert.ok(!w.world.items.includes(spare)); assert.ok(w.world.items.includes(used));
  assert.deepEqual(w.app.project.saves, [2], "saved after cleaning");
  assert.equal(res(w.call("save_project", {})).removed_footage, undefined);
});

t("detect_scenes: scene_source maps the footage; markers at the cuts, or one layer per shot", () => {
  const w = makeWorld();
  const f = new w.FootageItem("/m/cuts.mp4", { frames: 300 }); w.world.items.push(f);
  const c = w.comp("Edit"), l = w.layer(c, "clip", 0, 9); l.source = f;
  const src = res(w.call("scene_source", { layer_id: l.id }));
  assert.deepEqual([src.path, src.start, src.stretch, src.in, src.out], ["/m/cuts.mp4", 0, 100, 0, 9]);
  const solid = w.layer(c, "solid", 0, 9);
  fails(w.call("scene_source", { layer_id: solid.id }), "BAD_ARGS");
  const still = new w.FootageItem("/m/still.png", { still: true }); w.world.items.push(still); solid.source = still;
  fails(w.call("scene_source", { layer_id: solid.id }), "BAD_ARGS");
  // cuts snap to frames; one at the layer's end and a repeat are dropped
  const m = res(w.call("detect_scenes", { layer_id: l.id, cuts: [3.01, 6, 6, 9], action: "markers" }));
  assert.deepEqual(m.cuts, [3, 6]); assert.equal(m.markers_added, 2);
  assert.deepEqual(l.marker.keys.map((k) => [k.t, k.v.comment]), [[3, "Scene 2"], [6, "Scene 3"]]);
  const sp = res(w.call("detect_scenes", { layer_id: l.id, cuts: [3, 6], action: "split" }));
  assert.equal(sp.shots, 3);
  assert.deepEqual(sp.layers.map((x) => [x.in ?? 0, x.out]), [[0, 3], [3, 6], [6, 9]]);
});

t("set_comp guides: add in px or percent, clear first; listed back", () => {
  const w = makeWorld();
  const c = w.comp("Guides");
  let r = res(w.call("set_comp", { comp_id: c.id, guides: [{ orientation: "horizontal", position: 540 }, { orientation: "vertical", position: 10, unit: "percent" }] }));
  assert.deepEqual(r.guides, [{ orientation: "horizontal", position: 540, unit: "px" }, { orientation: "vertical", position: 192, unit: "px" }]);
  r = res(w.call("set_comp", { comp_id: c.id, clear_guides: true, guides: [{ orientation: "vertical", position: 960 }] }));
  assert.deepEqual(r.guides, [{ orientation: "vertical", position: 960, unit: "px" }]);
  fails(w.call("set_comp", { comp_id: c.id, guides: [{ orientation: "vertical", position: 140, unit: "percent" }] }), "BAD_ARGS");
});

t("set_item proxy: set (switches to it), use_proxy, remove; refuses a missing file or no proxy", () => {
  const w = makeWorld();
  const f = new w.FootageItem("/m/clip.mov"); w.world.items.push(f);
  let r = res(w.call("set_item", { item_id: f.id, proxy: "/m/clip_proxy.mov" }));
  assert.equal(r.proxy, "/m/clip_proxy.mov"); assert.equal(r.use_proxy, true);
  r = res(w.call("set_item", { item_id: f.id, use_proxy: false })); assert.equal(r.use_proxy, false);
  r = res(w.call("set_item", { item_id: f.id, proxy: null })); assert.equal(r.proxy, null);
  fails(w.call("set_item", { item_id: f.id, use_proxy: true }), "BAD_ARGS");
  fails(w.call("set_item", { item_id: f.id, proxy: "/m/missing.mov" }), "NOT_FOUND");
});

t("essential_graphics: every property checked first, controls added (named or not), template named", () => {
  const w = makeWorld();
  const c = w.comp("Lower third"), l = w.layer(c, "BG", 0, 5);
  fails(w.call("essential_graphics", { comp_id: c.id, add: [{ layer_id: l.id, path: ["ADBE Transform Group", "ADBE Opacity"] }, { layer_id: l.id, path: ["ADBE Transform Group"] }] }), "BAD_ARGS");
  assert.equal(c.motionGraphicsTemplateControllerCount, 0, "a bad property adds nothing");
  const r = res(w.call("essential_graphics", { comp_id: c.id, name: "Lower Third", add: [{ layer_id: l.id, path: ["ADBE Transform Group", "ADBE Opacity"], name: "Fade" }, { layer_id: l.id, path: ["ADBE Transform Group", "ADBE Opacity"] }] }));
  assert.equal(r.template, "Lower Third"); assert.equal(r.added, 2); assert.deepEqual(r.controls, ["BG Opacity", "Fade"]);
  const other = w.comp("Other");
  fails(w.call("essential_graphics", { comp_id: other.id, add: [{ layer_id: l.id, path: ["ADBE Transform Group", "ADBE Opacity"] }] }), "BAD_ARGS");
});

t("clean_project: consolidate, remove unused, reduce to comps, replace a font; counts what changed", () => {
  const w = makeWorld();
  const a = new w.FootageItem("/m/a.mov"), a2 = new w.FootageItem("/m/a.mov"), b = new w.FootageItem("/m/b.mov");
  w.world.items.push(a, a2, b);
  const keep = w.comp("Keep"), drop = w.comp("Drop");
  w.layer(keep, "a", 0, 5).source = a; a.usedIn = [keep];
  fails(w.call("clean_project", {}), "BAD_ARGS");
  fails(w.call("clean_project", { replace_font: { from: "NoSuch-Font", to: "Georgia" } }), "NOT_FOUND");
  let r = res(w.call("clean_project", { consolidate: true, remove_unused: true }));
  assert.equal(r.consolidated, 1); assert.equal(r.removed_unused, 1); assert.equal(r.items, 3);
  r = res(w.call("clean_project", { reduce_to: [keep.id], replace_font: { from: "ArialMT", to: "Georgia" } }));
  assert.equal(r.reduced_removed, 1); assert.deepEqual(w.world.items.map((i) => i.name), ["a.mov", "Keep"]);
  assert.deepEqual(w.world.fontSwaps, [["ArialMT", "Georgia"]]);
  assert.ok(!w.world.items.includes(drop));
});

t("open_project protects unsaved work and closes without a save dialog when discarding", () => {
  const w = makeWorld();
  fails(w.call("open_project", { path: "/x/notes.txt" }), "BAD_ARGS");
  fails(w.call("open_project", { path: "/x/missing.aep" }), "NOT_FOUND");
  w.app.project.dirty = true;
  const e = w.call("open_project", { path: "/x/scene.aep" });
  fails(e, "BAD_ARGS"); assert.match(e.error.hint, /save_project|discard_unsaved/);
  assert.equal(w.app.opened.length, 0, "nothing opened");
  ok(w.call("open_project", { path: "/x/scene.aep", discard_unsaved: true }));
  assert.equal(w.app.project.closed, 1, "closed with DO_NOT_SAVE_CHANGES first");
  assert.deepEqual(w.app.opened, ["/x/scene.aep"]);
  // new: true starts an empty project, with the same protection for unsaved work
  fails(w.call("open_project", {}), "BAD_ARGS"); fails(w.call("open_project", { new: true, path: "/x/scene.aep" }), "BAD_ARGS");
  w.app.project.dirty = true;
  fails(w.call("open_project", { new: true }), "BAD_ARGS"); assert.equal(w.app.newProjects, 0);
  ok(w.call("open_project", { new: true, discard_unsaved: true })); assert.equal(w.app.newProjects, 1);
  // as After Effects 26.5: newProject() returns null when the open project is already blank; that is a success
  w.app.newProject = () => null;
  w.world.items = []; w.app.project.dirty = false;
  ok(w.call("open_project", { new: true }));
  w.world.items.push(new w.CompItem("left over"));
  fails(w.call("open_project", { new: true, discard_unsaved: true }), "AE_ERROR");
});

t("find_effects pages its matches: limit / offset, matched and next_offset only when there are more", () => {
  const { call, app } = makeWorld();
  const one = call("find_effects", { query: "glow" }).result;
  assert.equal(app.effectsReads, 1, "the list is read once, not at every step (4.5 s and more in After Effects)");
  if (one.effects.length !== 1 || one.effects[0].match_name !== "ADBE Glo2" || "matched" in one || "next_offset" in one) throw new Error("one match: " + JSON.stringify(one));
  const first = call("find_effects", { query: "blur" }).result;
  if (first.effects.length !== 50 || first.matched !== 120 || first.next_offset !== 50) throw new Error("default page: " + JSON.stringify([first.effects.length, first.matched, first.next_offset]));
  const last = call("find_effects", { query: "blur", limit: 100, offset: 100 }).result;
  if (last.effects.length !== 20 || last.effects[0].display_name !== "Blur 101" || last.matched !== 120 || "next_offset" in last) throw new Error("last page: " + JSON.stringify([last.effects.length, last.effects[0], last.matched, last.next_offset]));
});

for (const [name, pass, msg] of results) console.log((pass ? "PASS" : "FAIL") + "  " + name + (pass ? "" : "\n      " + msg));
const failed = results.filter((r) => !r[1]).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
