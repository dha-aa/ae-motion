// @ts-nocheck -- the fake After Effects DOM here is deliberately loose (untyped fakes patched per test); these tests are checked by running them.
// Logic tests for the 3D camera, light and 3D layer commands in the UXP host (uxp/plugin/host.js) against a minimal fake After Effects DOM.
// They check the camera maths and the bookkeeping (keys, expressions, rigs). They cannot prove After Effects accepts the calls;
// see "Test status" in the README.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { loadHost } from "./load-host.ts";
import assert from "node:assert/strict";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const near = (a, b, m = "", tol = 1e-3) => assert.ok(Math.abs(a - b) < tol, `${m} expected ${b}, got ${a}`);
const nearV = (a, b, m = "", tol = 1e-3) => { for (let i = 0; i < 3; i++) near(a[i], b[i], `${m}[${i}]`, tol); };
const norm = (v) => { const l = Math.hypot(...v); return v.map((x) => x / l); };

class Prop {
  constructor(value, spatial = false) {
    this._v = value; this.keys = []; this._expr = ""; this.expressionError = ""; this.canSetExpression = true; this.canVaryOverTime = true;
    this.isSpatial = spatial; this.propertyType = 1;
  }
  get value() { return this._v; }
  // hidden (a function): After Effects refuses to set a property another setting hides
  refuse() { if (this.hidden && this.hidden()) throw new Error("After Effects error: Can not \u201cset value\u201d with this property, because the property or a parent property is hidden."); }
  setValue(v) { this.refuse(); this._v = v; }
  get numKeys() { return this.keys.length; }
  get expression() { return this._expr; }
  set expression(v) { this._expr = v; }
  get expressionEnabled() { return this._expr !== ""; }
  setValueAtTime(t, v) {
    this.refuse();
    const k = this.keys.find((x) => Math.abs(x.t - t) < 1e-9);
    if (k) k.v = v; else { this.keys.push({ t, v, interp: ["bezier", "bezier"], ease: null }); this.keys.sort((a, b) => a.t - b.t); }
  }
  keyTime(i) { return this.keys[i - 1].t; }
  keyValue(i) { return this.keys[i - 1].v; }
  setValueAtKey(i, v) { this.keys[i - 1].v = v; }
  get dimensionsSeparated() { return false; }
  // the only key leaves its value behind
  removeKey(i) { const [k] = this.keys.splice(i - 1, 1); if (!this.keys.length) this._v = k.v; }
  nearestKeyIndex(t) { let best = 1, bd = Infinity; this.keys.forEach((k, i) => { const d = Math.abs(k.t - t); if (d < bd) { bd = d; best = i + 1; } }); return best; }
  valueAtTime(t) {
    if (!this.keys.length) return this._v;
    const ks = this.keys;
    if (t <= ks[0].t) return ks[0].v;
    if (t >= ks[ks.length - 1].t) return ks[ks.length - 1].v;
    for (let i = 0; i < ks.length - 1; i++) {
      if (t >= ks[i].t && t <= ks[i + 1].t) {
        const u = (t - ks[i].t) / (ks[i + 1].t - ks[i].t), a = ks[i].v, b = ks[i + 1].v;
        return Array.isArray(a) ? a.map((x, j) => x + (b[j] - x) * u) : a + (b - a) * u;
      }
    }
    return this._v;
  }
  setInterpolationTypeAtKey(i, a, b) { this.keys[i - 1].interp = [a, b]; }
  // new spatial keys are auto-bezier in After Effects (the path curves between them)
  setSpatialAutoBezierAtKey(i, b) { this.keys[i - 1].auto = b; }
  setSpatialContinuousAtKey(i, b) { this.keys[i - 1].cont = b; }
  setSpatialTangentsAtKey(i, a, b) { this.keys[i - 1].tan = [a, b]; }
  keyInInterpolationType(i) { return this.keys[i - 1].interp[0]; }
  keyOutInterpolationType(i) { return this.keys[i - 1].interp[1]; }
  setTemporalEaseAtKey(i, ine, oute) { this.keys[i - 1].ease = { in: ine, out: oute }; }
  keyInTemporalEase(i) { return this.keys[i - 1].ease ? this.keys[i - 1].ease.in : [{ speed: 0, influence: 16.67 }]; }
  keyOutTemporalEase(i) { return this.keys[i - 1].ease ? this.keys[i - 1].ease.out : [{ speed: 0, influence: 16.67 }]; }
}
class Group { constructor(props) { this.props = props; } property(n) { return this.props[n]; } }
const transformGroup = () => new Group({
  "ADBE Position": new Prop([0, 0, 0], true), "ADBE Anchor Point": new Prop([0, 0, 0], true), "ADBE Scale": new Prop([100, 100, 100]),
  "ADBE Orientation": new Prop([0, 0, 0], true), "ADBE Rotate X": new Prop(0), "ADBE Rotate Y": new Prop(0), "ADBE Rotate Z": new Prop(0),
});

// Walkable pieces for a mesh layer (list_properties): named or indexed lookups, like a real property tree.
class MeshProp extends Prop {
  constructor(matchName, value, layer) { super(value); this.matchName = matchName; this.name = matchName; this.layer = layer; this.propertyValueType = Array.isArray(value) && value.length === 4 ? 4 : 1; this.propertyDepth = 3; }
  propertyGroup() { return this.layer; }
}
class MeshGroup {
  constructor(matchName, children, layer, indexed = false) { this.matchName = matchName; this.name = matchName; this.children = children; this.layer = layer; this.propertyType = indexed ? 2 : 3; this.propertyDepth = 2; }
  get numProperties() { return this.children.length; }
  property(n) { return typeof n === "number" ? this.children[n - 1] : this.children.find((c) => c.matchName === n); }
  propertyGroup() { return this.layer; }
  // an effect stack takes a new effect with two sliders (apply_effect); as in After Effects, an unknown name gives nothing
  canAddProperty() { return this.matchName === "ADBE Effect Parade"; }
  addProperty(m) {
    const fx = new MeshGroup(m, [new PlainProp("Amount", 10, this.layer), new PlainProp("Other", 5, this.layer)], this.layer);
    fx.remove = () => { this.children.splice(this.children.indexOf(fx), 1); };
    this.children.push(fx); fx.propertyIndex = this.children.length; return fx;
  }
}
const MESH_WORDS = ["Cube", "Sphere", "Plane", "Torus", "Cone", "Cylinder"];

function makeWorld({ noMesh = false } = {}) {
  let nextId = 100;
  const world = { items: [], executed: [], noMenu: false };
  const MENU = {}; ["Active Camera", "Active Camera (Cam)", "Default", "Front", "Left", "Top", "Back", "Right", "Bottom", "Custom View 1", "Custom View 2", "Custom View 3"].forEach((n, i) => { MENU[n] = 2000 + i; });
  class Item { constructor() { this.id = nextId++; this.name = "item"; this.usedIn = []; } }
  class CompItem extends Item {
    constructor(name) {
      super(); this.name = name; this.width = 1280; this.height = 720; this.frameRate = 30; this.frameDuration = 1 / 30; this.duration = 10; this._layers = [];
      // What a new comp reports in After Effects 26.5: "ADBE Advanced 3d" draws no mesh at all, and raises no error.
      this.renderer = "ADBE Advanced 3d"; this.renderers = ["ADBE Advanced 3d", "ADBE Calder", "ADBE Ernst"];
      const comp = this;
      this.layers = {
        addNull() { const l = new Layer(comp, "Null " + (comp._layers.length + 1)); l.nullLayer = true; comp._layers.unshift(l); return l; },
        addCamera(name, c) { const l = new CameraLayer(comp, name); l.groups["ADBE Transform Group"].property("ADBE Position").setValue([0, 0, -1777.78]); l.groups["ADBE Transform Group"].property("ADBE Anchor Point").setValue([c[0], c[1], 0]); comp._layers.unshift(l); return l; },
        addSolid() { const l = new Layer(comp, "Solid"); comp._layers.unshift(l); return l; },
        ...(noMesh ? {} : { addParametricMesh(name, type) { const l = new ParametricMeshLayer(comp, name, type); comp._layers.unshift(l); return l; } }),
      };
    }
    get numLayers() { return this._layers.length; }
    openInViewer() { app.project.activeItem = this; return {}; }
    get activeCamera() { return this._layers.find((l) => l instanceof CameraLayer) || null; }
    layer(i) {
      if (typeof i === "string") { const l = this._layers.find((x) => x.name === i); if (!l) throw new Error("layer not found: " + i); return l; }
      return this._layers[i - 1];
    }
  }
  class Layer {
    constructor(comp, name) {
      this.comp = comp; this.id = nextId++; this.name = name; this.inPoint = 0; this.outPoint = comp.duration; this.startTime = 0; this.locked = false; this.enabled = true;
      this.shy = false; this.solo = false; this.label = 0; this.parent = null; this.nullLayer = false; this.adjustmentLayer = false; this.source = null; this.stretch = 100;
      this.threeDLayer = false; this.groups = { "ADBE Transform Group": transformGroup() };
    }
    property(n) { return this.groups[n]; }
    get containingComp() { return this.comp; }
    get index() { return this.comp._layers.indexOf(this) + 1; }
    remove() { this.comp._layers.splice(this.index - 1, 1); }
    setParentWithJump(p) { this.parent = p; this.jumped = true; }
    moveBefore(o) { const arr = this.comp._layers; arr.splice(arr.indexOf(this), 1); arr.splice(arr.indexOf(o), 0, this); }
  }
  class CameraLayer extends Layer {
    constructor(comp, name) {
      super(comp, name); this.autoOrient = AutoOrientType.CAMERA_OR_POINT_OF_INTEREST;
      this.groups["ADBE Camera Options Group"] = new Group({
        "ADBE Camera Zoom": new Prop(1777.78), "ADBE Camera Depth of Field": new Prop(0), "ADBE Camera Focus Distance": new Prop(1777.78), "ADBE Camera Aperture": new Prop(25),
        "ADBE Camera Blur Level": new Prop(100), "ADBE Iris Shape": new Prop(1), "ADBE Iris Rotation": new Prop(0), "ADBE Iris Roundness": new Prop(0), "ADBE Iris Aspect Ratio": new Prop(1),
        "ADBE Iris Diffraction Fringe": new Prop(0), "ADBE Iris Highlight Gain": new Prop(0), "ADBE Iris Highlight Threshold": new Prop(1), "ADBE Iris Hightlight Saturation": new Prop(0),
      });
      this.groups["ADBE Transform Group"].property("ADBE Anchor Point").hidden = () => this.autoOrient === AutoOrientType.NO_AUTO_ORIENT;
    }
  }
  class LightLayer extends Layer {
    constructor(comp, name) {
      super(comp, name); this.lightType = LightType.SPOT;
      this.groups["ADBE Light Options Group"] = new Group({
        "ADBE Light Intensity": new Prop(100), "ADBE Light Color": new Prop([1, 1, 1, 1]), "ADBE Light Cone Angle": new Prop(90), "ADBE Light Cone Feather 2": new Prop(50),
        "ADBE Light Falloff Type": new Prop(1), "ADBE Light Falloff Start": new Prop(500), "ADBE Light Falloff Distance": new Prop(500), "ADBE Casts Shadows": new Prop(0),
        "ADBE Light Shadow Darkness": new Prop(100), "ADBE Light Shadow Diffusion": new Prop(0),
      });
      const o = this.groups["ADBE Light Options Group"].props, tr = this.groups["ADBE Transform Group"].props, not = (...types) => () => !types.includes(this.lightType);
      o["ADBE Light Cone Angle"].hidden = o["ADBE Light Cone Feather 2"].hidden = not(LightType.SPOT);
      o["ADBE Light Falloff Start"].hidden = o["ADBE Light Falloff Distance"].hidden = () => this.lightType === LightType.AMBIENT || o["ADBE Light Falloff Type"].value === 1;
      o["ADBE Light Shadow Diffusion"].hidden = not(LightType.SPOT, LightType.POINT);
      for (const n of ["ADBE Light Falloff Type", "ADBE Casts Shadows", "ADBE Light Shadow Darkness"]) o[n].hidden = () => this.lightType === LightType.AMBIENT;
      tr["ADBE Position"].hidden = () => this.lightType === LightType.AMBIENT; tr["ADBE Anchor Point"].hidden = not(LightType.SPOT, LightType.PARALLEL);
      for (const n of ["ADBE Orientation", "ADBE Rotate X", "ADBE Rotate Y", "ADBE Rotate Z"]) tr[n].hidden = not(LightType.SPOT);
    }
  }
  class SolidLayer extends Layer {
    constructor(comp, name) {
      super(comp, name);
      this.groups["ADBE Material Options Group"] = new Group({
        "ADBE Casts Shadows": new Prop(0), "ADBE Accepts Shadows": new Prop(1), "ADBE Accepts Lights": new Prop(1), "ADBE Light Transmission": new Prop(0), "ADBE Ambient Coefficient": new Prop(100),
        "ADBE Diffuse Coefficient": new Prop(50), "ADBE Specular Coefficient": new Prop(50), "ADBE Shininess Coefficient": new Prop(5), "ADBE Metal Coefficient": new Prop(100),
      });
      const flat = () => !this.threeDLayer, tr = this.groups["ADBE Transform Group"].props;
      for (const p of [...Object.values(this.groups["ADBE Material Options Group"].props), tr["ADBE Orientation"], tr["ADBE Rotate X"], tr["ADBE Rotate Y"]]) p.hidden = flat;
    }
  }
  // Every mesh layer carries the groups of all six mesh types, as in After Effects 26.5, and reports a comp-sized box
  // from sourceRectAtTime that has nothing to do with the mesh.
  class ParametricMeshLayer extends Layer {
    constructor(comp, name, type) {
      super(comp, name); this.parametricMeshType = type; this.threeDLayer = true; this.propertyType = 3;
      const atom = new MeshGroup("ADBE3D Param Mat Atom", [["ADBE3D Base Color", [0.8, 0.8, 0.8, 1]], ["ADBE3D Roughness", 30], ["ADBE3D Metallic", 30], ["ADBE3D Emission", [1, 1, 1, 1]], ["ADBE3D Emission Intensity", 0]].map(([m, v]) => new MeshProp(m, v, this)), this);
      this.tree = [new MeshGroup("ADBE3D Para Mat Parade", [atom], this, true)];
      for (const w of MESH_WORDS) this.tree.push(new MeshGroup("ADBE " + w + "MeshOptionsSGrp", [new MeshProp("ADBE " + w + "SidesStrm", 48, this)], this));
      for (const m of ["ADBE CubeBevelOptionsSGrp", "ADBE ConeBevelBevelSGrp", "ADBE CylinderBevelOptionsSGrp"]) this.tree.push(new MeshGroup(m, [], this));
    }
    get numProperties() { return this.tree.length; }
    property(n) { return typeof n === "number" ? this.tree[n - 1] : (this.groups[n] || this.tree.find((g) => g.matchName === n)); }
    sourceRectAtTime() { return { left: 0, top: 0, width: this.comp.width, height: this.comp.height }; }
    // what the viewer shows: nothing unless the comp is on the one renderer that draws meshes
    get drawn() { return this.comp.renderer === "ADBE Calder"; }
  }
  class Stub {}
  class KeyframeEase { constructor(speed, influence) { this.speed = speed; this.influence = influence * 100; } } // UXP: 0-1 in, 0-100 read back
  const AutoOrientType = { CAMERA_OR_POINT_OF_INTEREST: 4212, NO_AUTO_ORIENT: 4213 };
  const LightType = { POINT: 1, SPOT: 2, PARALLEL: 3, AMBIENT: 4 };
  const app = {
    project: { get numItems() { return world.items.length; }, item(i) { return world.items[i - 1]; }, itemByID(id) { return world.items.find((x) => x.id === id) || null; },
      layerByID(id) { for (const c of world.items) for (let j = 1; j <= (c.numLayers || 0); j++) if (c.layer(j).id === id) return c.layer(j); return null; }, file: null, activeItem: null },
    beginUndoGroup() {}, endUndoGroup() {},
    findMenuCommandId(n) { return world.noMenu ? 0 : (MENU[n] || 0); }, executeCommand(id) { world.executed.push(id); },
  };
  const ctx = {
    app, CompItem, CameraLayer, LightLayer, TextLayer: Stub, ShapeLayer: Stub, FolderItem: Stub, FootageItem: Stub, SolidSource: Stub, KeyframeEase, AutoOrientType, LightType,
    KeyframeInterpolationType: { LINEAR: 6612, BEZIER: 6613, HOLD: 6614 }, PropertyType: { PROPERTY: 1, INDEXED_GROUP: 2, NAMED_GROUP: 3 },
    PropertyValueType: { OneD: 1, TwoD: 2, ThreeD: 3, COLOR: 4, TwoD_SPATIAL: 5, ThreeD_SPATIAL: 6, SHAPE: 7, TEXT_DOCUMENT: 8, NO_VALUE: 9, MARKER: 10, LAYER_INDEX: 11, MASK_INDEX: 12, CUSTOM_VALUE: 13 },
    console,
    ...(noMesh ? {} : { ParametricMeshLayer, ParametricMeshType: { CUBE: 14612, SPHERE: 14613, PLANE: 14614, TORUS: 14615, CYLINDER: 14617, CONE: 14616 } }),
  };
  vm.createContext(ctx);
  loadHost(ctx);
  const call = (cmd, args = {}) => JSON.parse(ctx.AEM.dispatch(JSON.stringify({ cmd, args })));
  const comp = () => { const c = new CompItem("Comp"); world.items.push(c); return c; };
  const camera = (c, pos = [0, 0, -1000], poi = [0, 0, 0], name = "Cam") => {
    const l = new CameraLayer(c, name); c._layers.unshift(l);
    l.groups["ADBE Transform Group"].property("ADBE Position").setValue(pos); l.groups["ADBE Transform Group"].property("ADBE Anchor Point").setValue(poi); return l;
  };
  const light = (c, name = "Light") => { const l = new LightLayer(c, name); c._layers.unshift(l); return l; };
  const solid = (c, name = "Solid") => { const l = new SolidLayer(c, name); c._layers.unshift(l); return l; };
  const prop = (l, g, n) => l.groups[g].property(n);
  const pos = (l) => prop(l, "ADBE Transform Group", "ADBE Position");
  const poi = (l) => prop(l, "ADBE Transform Group", "ADBE Anchor Point");
  const opt = (l, n) => prop(l, "ADBE Camera Options Group", n);
  return { call, comp, camera, light, solid, pos, poi, opt, prop, world, SolidLayer };
}

const results = [];
const t = (name, fn) => { try { fn(); results.push([name, true]); } catch (e) { results.push([name, false, e.message]); } };
const ok = (r, m = "") => assert.equal(r.ok, true, `${m} ${JSON.stringify(r.error)}`);
const fails = (r, code, m = "") => { assert.equal(r.ok, false, m + " should fail"); if (code) assert.equal(r.error.code, code, m + " " + JSON.stringify(r.error)); };
const lastKey = (p) => p.keys[p.keys.length - 1];

t("dolly moves along the view axis by distance or factor, keeping the target fixed", () => {
  const w = makeWorld(); const c = w.comp(); const cam = w.camera(c);
  const r = w.call("camera_move", { layer_id: cam.id, type: "dolly", distance: 400, duration: 2, easing: "linear" }); ok(r);
  assert.equal(w.pos(cam).keys.length, 2); nearV(lastKey(w.pos(cam)).v, [0, 0, -600]); assert.equal(w.poi(cam).keys.length, 0);
  assert.deepEqual(w.pos(cam).keys.map((k) => k.interp[0]), [6612, 6612], "linear easing sets linear interpolation");
  const w2 = makeWorld(); const c2 = w2.comp(); const cam2 = w2.camera(c2);
  ok(w2.call("camera_move", { layer_id: cam2.id, type: "dolly", factor: 0.5, duration: 1 })); nearV(lastKey(w2.pos(cam2)).v, [0, 0, -500]);
  fails(w2.call("camera_move", { layer_id: cam2.id, type: "dolly", distance: 5000, duration: 1 }), "BAD_ARGS");
  fails(w2.call("camera_move", { layer_id: cam2.id, type: "dolly", duration: 1 }), "BAD_ARGS");
});

t("combine layers a move over existing animation: dolly + truck over the same seconds add up, later keys keep the offset", () => {
  const w = makeWorld(); const c = w.comp(); const cam = w.camera(c);
  ok(w.call("camera_move", { layer_id: cam.id, type: "dolly", distance: 400, start: 0, duration: 2, easing: "linear" }));
  ok(w.call("camera_move", { layer_id: cam.id, type: "pedestal", distance: 50, start: 2, duration: 1, easing: "linear" })); // a later key to carry
  const r = w.call("camera_move", { layer_id: cam.id, type: "truck", distance: 300, start: 0, duration: 2, easing: "linear", combine: true }); ok(r);
  assert.equal(r.result.combined, true);
  const at = (t) => w.pos(cam).valueAtTime(t, true);
  nearV(at(0), [0, 0, -1000], "start unchanged");
  nearV(at(1), [150, 0, -800], "halfway: half the dolly and half the truck");
  nearV(at(2), [300, 0, -600], "end: both");
  nearV(at(3), [300, -50, -600], "the later pedestal key keeps the truck offset");
  nearV(r.result.final_position, [300, 0, -600]);
  // without combine the truck replaces the dolly inside its range (the old behaviour)
  const w2 = makeWorld(); const c2 = w2.comp(); const cam2 = w2.camera(c2);
  ok(w2.call("camera_move", { layer_id: cam2.id, type: "dolly", distance: 400, start: 0, duration: 2, easing: "linear" }));
  ok(w2.call("camera_move", { layer_id: cam2.id, type: "truck", distance: 300, start: 0, duration: 2, easing: "linear" }));
  nearV(w2.pos(cam2).valueAtTime(2, true), [300, 0, -1000], "replaced");
});

t("easing: ease_in_out eases both ends, ease_in only the start, ease_out only the end", () => {
  for (const [easing, firstEased, lastEased] of [["ease_in_out", true, true], ["ease_in", true, false], ["ease_out", false, true]]) {
    const w = makeWorld(); const c = w.comp(); const cam = w.camera(c);
    ok(w.call("camera_move", { layer_id: cam.id, type: "dolly", distance: 100, duration: 2, easing }));
    const ks = w.pos(cam).keys;
    assert.equal(!!ks[0].ease, firstEased, easing + " first key"); assert.equal(!!ks[1].ease, lastEased, easing + " last key");
    if (firstEased) assert.ok(ks[0].ease.out[0].influence > 33, "easy ease influence");
  }
});

t("orbit keeps the radius, follows the eased angle, and ends where asked", () => {
  const w = makeWorld(); const c = w.comp(); const cam = w.camera(c);
  const r = w.call("camera_move", { layer_id: cam.id, type: "orbit", degrees: 90, duration: 4, easing: "ease_in_out" }); ok(r);
  const ks = w.pos(cam).keys; assert.ok(ks.length >= 19, "sampled densely: " + ks.length);
  ks.forEach((k, i) => {
    near(Math.hypot(...k.v), 1000, "radius " + i, 1e-2);
    const ang = Math.atan2(k.v[0], -k.v[2]) * 180 / Math.PI, u = (k.t - 0) / 4;
    near(ang, 90 * (u * u * (3 - 2 * u)), "angle " + i, 1e-2);
  });
  nearV(lastKey(w.pos(cam)).v, [1000, 0, 0], "end", 1e-2);
  assert.ok(ks.every((k) => k.interp[0] === 6612), "sampled keys use linear timing");
  const w2 = makeWorld(); const c2 = w2.comp(); const cam2 = w2.camera(c2);
  ok(w2.call("camera_move", { layer_id: cam2.id, type: "orbit", degrees: -90, duration: 2, easing: "linear" })); nearV(lastKey(w2.pos(cam2)).v, [-1000, 0, 0], "left", 1e-2);
  const w3 = makeWorld(); const c3 = w3.comp(); const cam3 = w3.camera(c3);
  ok(w3.call("camera_move", { layer_id: cam3.id, type: "orbit", vertical_degrees: 30, duration: 2, easing: "linear" })); nearV(lastKey(w3.pos(cam3)).v, [0, -500, -866.025], "up", 1e-2);
  fails(w3.call("camera_move", { layer_id: cam3.id, type: "orbit", duration: 2 }), "BAD_ARGS");
});

t("orbit around a different target glides the point of interest there", () => {
  const w = makeWorld(); const c = w.comp(); const cam = w.camera(c);
  ok(w.call("camera_move", { layer_id: cam.id, type: "orbit", degrees: 60, duration: 2, target: [500, 0, 0], easing: "linear" }));
  w.pos(cam).keys.forEach((k) => near(Math.hypot(k.v[0] - 500, k.v[1], k.v[2]), Math.hypot(500, 1000), "radius about target", 1e-2));
  assert.equal(w.poi(cam).keys.length, 2); nearV(lastKey(w.poi(cam)).v, [500, 0, 0]);
});

t("truck and pedestal move camera and target together; crane moves only the camera", () => {
  const w = makeWorld(); const c = w.comp(); const cam = w.camera(c);
  ok(w.call("camera_move", { layer_id: cam.id, type: "truck", distance: 100, duration: 1, easing: "linear" }));
  nearV(lastKey(w.pos(cam)).v, [100, 0, -1000]); nearV(lastKey(w.poi(cam)).v, [100, 0, 0]);
  const w2 = makeWorld(); const c2 = w2.comp(); const cam2 = w2.camera(c2);
  ok(w2.call("camera_move", { layer_id: cam2.id, type: "pedestal", distance: 50, duration: 1, easing: "linear" }));
  nearV(lastKey(w2.pos(cam2)).v, [0, -50, -1000]); nearV(lastKey(w2.poi(cam2)).v, [0, -50, 0]);
  const w3 = makeWorld(); const c3 = w3.comp(); const cam3 = w3.camera(c3);
  ok(w3.call("camera_move", { layer_id: cam3.id, type: "crane", distance: 50, duration: 1, easing: "linear" }));
  nearV(lastKey(w3.pos(cam3)).v, [0, -50, -1000]); assert.equal(w3.poi(cam3).keys.length, 0);
  const w4 = makeWorld(); const c4 = w4.comp(); const cam4 = w4.camera(c4, [0, 0, 0], [1000, 0, 0]);
  ok(w4.call("camera_move", { layer_id: cam4.id, type: "truck", distance: 100, duration: 1, easing: "linear" }));
  nearV(lastKey(w4.pos(cam4)).v, [0, 0, -100], "truck is to the camera's right when looking along +x");
});

t("pan turns the point of interest right, tilt turns it up, both on an arc", () => {
  const w = makeWorld(); const c = w.comp(); const cam = w.camera(c);
  ok(w.call("camera_move", { layer_id: cam.id, type: "pan", degrees: 90, duration: 2, easing: "linear" }));
  nearV(lastKey(w.poi(cam)).v, [1000, 0, -1000], "pan end", 1e-2);
  w.poi(cam).keys.forEach((k) => near(Math.hypot(k.v[0], k.v[1], k.v[2] + 1000), 1000, "stays on the arc", 1e-2));
  assert.equal(w.pos(cam).keys.length, 0);
  const w2 = makeWorld(); const c2 = w2.comp(); const cam2 = w2.camera(c2);
  ok(w2.call("camera_move", { layer_id: cam2.id, type: "tilt", degrees: 45, duration: 2, easing: "linear" }));
  nearV(lastKey(w2.poi(cam2)).v, [0, -707.107, -292.893], "tilt end", 1e-2);
});

t("roll, zoom and rack focus animate the right properties", () => {
  const w = makeWorld(); const c = w.comp(); const cam = w.camera(c);
  ok(w.call("camera_move", { layer_id: cam.id, type: "roll", degrees: 15, duration: 1 }));
  const rz = w.prop(cam, "ADBE Transform Group", "ADBE Rotate Z"); assert.equal(rz.keys.length, 2); near(lastKey(rz).v, 15);
  ok(w.call("camera_move", { layer_id: cam.id, type: "zoom", to_focal_length: 100, duration: 1 })); near(lastKey(w.opt(cam, "ADBE Camera Zoom")).v, 1280 * 100 / 36, "to_focal_length", 0.01);
  const w2 = makeWorld(); const c2 = w2.comp(); const cam2 = w2.camera(c2);
  ok(w2.call("camera_move", { layer_id: cam2.id, type: "zoom", to_fov: 90, duration: 1 })); near(lastKey(w2.opt(cam2, "ADBE Camera Zoom")).v, 640, "to_fov", 0.01);
  ok(w2.call("camera_move", { layer_id: cam2.id, type: "zoom", factor: 2, start: 2, duration: 1 })); near(lastKey(w2.opt(cam2, "ADBE Camera Zoom")).v, 1280, "factor", 0.01);
  const w3 = makeWorld(); const c3 = w3.comp(); const cam3 = w3.camera(c3); const target = w3.solid(c3, "Subject"); w3.pos(target).setValue([0, 0, 300]);
  const r = w3.call("camera_move", { layer_id: cam3.id, type: "rack_focus", to_layer_id: target.id, duration: 1 }); ok(r);
  near(lastKey(w3.opt(cam3, "ADBE Camera Focus Distance")).v, 1300, "distance along the view axis"); assert.equal(w3.opt(cam3, "ADBE Camera Depth of Field").value, 1); assert.equal(r.result.depth_of_field_enabled, true);
  const behind = w3.solid(c3, "Behind"); w3.pos(behind).setValue([0, 0, -2000]);
  fails(w3.call("camera_move", { layer_id: cam3.id, type: "rack_focus", to_layer_id: behind.id, duration: 1 }), "BAD_ARGS");
});

t("path keys waypoints at absolute times and validates them", () => {
  const w = makeWorld(); const c = w.comp(); const cam = w.camera(c);
  const wp = [{ t: 1, position: [0, 0, -1000], point_of_interest: [0, 0, 0] }, { t: 3, position: [300, 0, -900] }, { t: 5, position: [600, 100, -800], point_of_interest: [100, 0, 0] }];
  const r = w.call("camera_move", { layer_id: cam.id, type: "path", waypoints: wp }); ok(r);
  assert.deepEqual(w.pos(cam).keys.map((k) => k.t), [1, 3, 5]); assert.deepEqual(w.poi(cam).keys.map((k) => k.t), [1, 5]); assert.equal(r.result.start, 1); assert.equal(r.result.end, 5);
  fails(w.call("camera_move", { layer_id: cam.id, type: "path", waypoints: [{ t: 2, position: [0, 0, 0] }, { t: 1, position: [1, 1, 1] }] }), "BAD_ARGS");
  fails(w.call("camera_move", { layer_id: cam.id, type: "path", waypoints: [{ t: 1 }, { t: 2 }] }), "BAD_ARGS");
  assert.ok(w.pos(cam).keys.every((k) => k.tan === undefined), "smooth (default) leaves After Effects' curved path");
  ok(w.call("camera_move", { layer_id: cam.id, type: "path", waypoints: wp, spatial: "linear" }));
  for (const p of [w.pos(cam), w.poi(cam)]) assert.ok(p.keys.every((k) => k.auto === false && k.cont === false && JSON.stringify(k.tan) === "[[0,0,0],[0,0,0]]"), "linear: straight between the waypoints");
  fails(w.call("camera_move", { layer_id: cam.id, type: "path", waypoints: wp, spatial: "curvy" }), "BAD_ARGS");
});

t("a move replaces keys inside its range and keeps the others", () => {
  const w = makeWorld(); const c = w.comp(); const cam = w.camera(c);
  [[0, -1000], [1, -900], [2, -800], [8, -300]].forEach(([tt, z]) => w.pos(cam).setValueAtTime(tt, [0, 0, z]));
  ok(w.call("camera_move", { layer_id: cam.id, type: "dolly", distance: 100, start: 1, duration: 2, easing: "linear" }));
  assert.deepEqual(w.pos(cam).keys.map((k) => k.t), [0, 1, 3, 8]); nearV(w.pos(cam).keys[1].v, [0, 0, -900]); nearV(w.pos(cam).keys[2].v, [0, 0, -800]);
});

t("moves are validated: one-node camera, bad type, bad times, non-camera layers", () => {
  const w = makeWorld(); const c = w.comp(); const cam = w.camera(c);
  fails(w.call("camera_move", { layer_id: cam.id, type: "wobble", duration: 1 }), "BAD_ARGS");
  fails(w.call("camera_move", { layer_id: cam.id, type: "dolly", distance: 1, duration: 0 }), "BAD_ARGS");
  fails(w.call("camera_move", { layer_id: cam.id, type: "dolly", distance: 1, duration: 20 }), "BAD_ARGS", "past the end of the comp");
  fails(w.call("camera_move", { layer_id: cam.id, type: "dolly", distance: 1, duration: 1, easing: "bouncy" }), "BAD_ARGS");
  ok(w.call("set_camera", { layer_id: cam.id, two_node: false })); assert.equal(cam.autoOrient, 4213);
  fails(w.call("camera_move", { layer_id: cam.id, type: "orbit", degrees: 10, duration: 1 }), "BAD_ARGS", "orbit needs two-node");
  ok(w.call("camera_move", { layer_id: cam.id, type: "roll", degrees: 5, duration: 1 }), "roll and zoom do not");
  const s = w.solid(c); fails(w.call("camera_move", { layer_id: s.id, type: "roll", degrees: 5, duration: 1 }), "BAD_ARGS");
});

t("camera_shake adds marked wiggle expressions, works with moves, and can be removed", () => {
  const w = makeWorld(); const c = w.comp(); const cam = w.camera(c);
  const r = w.call("camera_shake", { layer_id: cam.id, target: "all", amount: 8, frequency: 3, rotation_amount: 0.5 }); ok(r);
  assert.deepEqual(r.result.applied, ["position", "point_of_interest", "roll"]);
  assert.ok(w.pos(cam).expression.startsWith("// ae-motion shake")); assert.ok(w.pos(cam).expression.includes("wiggle(3, 8, 2)")); assert.ok(w.pos(cam).expression.includes("value[2]"));
  assert.ok(w.prop(cam, "ADBE Transform Group", "ADBE Rotate Z").expression.includes("wiggle(3, 0.5, 2)"));
  ok(w.call("camera_move", { layer_id: cam.id, type: "dolly", distance: 100, duration: 1 }), "moves work under a shake");
  const rm = w.call("camera_shake", { layer_id: cam.id, target: "all", remove: true }); ok(rm); assert.equal(rm.result.applied.length, 3); assert.equal(w.pos(cam).expression, "");
  w.pos(cam).expression = "value * 1"; fails(w.call("camera_shake", { layer_id: cam.id }), "BAD_ARGS"); fails(w.call("camera_move", { layer_id: cam.id, type: "dolly", distance: 10, duration: 1 }), "BAD_ARGS");
  const w2 = makeWorld(); const c2 = w2.comp(); const cam2 = w2.camera(c2); w2.call("set_camera", { layer_id: cam2.id, two_node: false });
  fails(w2.call("camera_shake", { layer_id: cam2.id, target: "point_of_interest" }), "BAD_ARGS");
});

t("camera_rig moves keys onto control layers, keys them for moves, and restores on remove", () => {
  const w = makeWorld(); const c = w.comp(); const cam = w.camera(c, [0, 0, -1000], [0, 0, 0], "Main Cam");
  w.pos(cam).setValueAtTime(0, [0, 0, -1000]); w.pos(cam).setValueAtTime(2, [0, 0, -800]);
  const before = c.numLayers; const r = w.call("camera_rig", { layer_id: cam.id, action: "create" }); ok(r);
  assert.equal(c.numLayers, before + 2); const posCtrl = c.layer("Main Cam Position"), tgtCtrl = c.layer("Main Cam Target");
  assert.equal(posCtrl.threeDLayer, true); assert.equal(w.pos(posCtrl).keys.length, 2); assert.equal(w.pos(cam).keys.length, 0);
  assert.ok(w.pos(cam).expression.startsWith("// ae-motion rig")); assert.ok(w.pos(cam).expression.includes('thisComp.layer("Main Cam Position")'));
  nearV(w.pos(tgtCtrl).value, [0, 0, 0]);
  ok(w.call("camera_move", { layer_id: cam.id, type: "truck", distance: 200, start: 3, duration: 1, easing: "linear" }));
  assert.equal(w.pos(cam).keys.length, 0, "camera itself stays unkeyed"); nearV(lastKey(w.pos(posCtrl)).v, [200, 0, -800]); nearV(lastKey(w.pos(tgtCtrl)).v, [200, 0, 0]);
  fails(w.call("camera_rig", { layer_id: cam.id, action: "create" }), "BAD_ARGS", "already rigged");
  const rm = w.call("camera_rig", { layer_id: cam.id, action: "remove" }); ok(rm);
  assert.equal(c.numLayers, before); assert.equal(w.pos(cam).expression, ""); assert.ok(w.pos(cam).keys.length >= 3, "animation restored onto the camera");
  fails(w.call("camera_rig", { layer_id: cam.id, action: "remove" }), "BAD_ARGS", "no rig left");
  const w2 = makeWorld(); const c2 = w2.comp(); const q = w2.camera(c2, [0, 0, -1000], [0, 0, 0], 'Bad "Name"');
  fails(w2.call("camera_rig", { layer_id: q.id, action: "create" }), "BAD_ARGS", "quotes in names");
  const w3 = makeWorld(); const c3 = w3.comp(); const k = w3.camera(c3); const keep = w3.call("camera_rig", { layer_id: k.id, action: "create" }); ok(keep);
  ok(w3.call("camera_rig", { layer_id: k.id, action: "remove", delete_controls: false })); assert.ok(c3.layer("Cam Position"));
});

t("set_camera sets the lens in any unit, validates conflicts, and keys with time", () => {
  const w = makeWorld(); const c = w.comp(); const cam = w.camera(c);
  ok(w.call("set_camera", { layer_id: cam.id, focal_length: 100 })); near(w.opt(cam, "ADBE Camera Zoom").value, 1280 * 100 / 36, "zoom", 0.01);
  const g = w.call("get_camera", { layer_id: cam.id }); ok(g); near(g.result.focal_length_mm, 100, "round trip", 1e-3); near(g.result.fov_horizontal, 2 * Math.atan(640 / (1280 * 100 / 36)) * 180 / Math.PI, "fov", 1e-3);
  ok(w.call("set_camera", { layer_id: cam.id, fov: 90 })); near(w.opt(cam, "ADBE Camera Zoom").value, 640, "fov to zoom", 0.01);
  fails(w.call("set_camera", { layer_id: cam.id, zoom: 500, fov: 60 }), "BAD_ARGS");
  fails(w.call("set_camera", { layer_id: cam.id, fov: 200 }), "BAD_ARGS");
  ok(w.call("set_camera", { layer_id: cam.id, zoom: 2000, time: 1 })); assert.equal(w.opt(cam, "ADBE Camera Zoom").keys.length, 1);
  fails(w.call("set_camera", { layer_id: cam.id, zoom: 100 }), "BAD_ARGS", "animated property needs time");
  ok(w.call("set_camera", { layer_id: cam.id, depth_of_field: true, aperture: 40, blur_level: 150, iris_shape: 5, highlight_gain: 20, position: [10, 20, -900], rotation: { z: 5 } }));
  assert.equal(w.opt(cam, "ADBE Camera Depth of Field").value, 1); assert.equal(w.opt(cam, "ADBE Camera Aperture").value, 40); assert.equal(w.opt(cam, "ADBE Iris Shape").value, 5);
  nearV(w.pos(cam).value, [10, 20, -900]); near(w.prop(cam, "ADBE Transform Group", "ADBE Rotate Z").value, 5);
  const s = w.solid(c); fails(w.call("set_camera", { layer_id: s.id, zoom: 1 }), "BAD_ARGS", "not a camera");
});

t("set_camera focus and look-at use other layers", () => {
  const w = makeWorld(); const c = w.comp(); const cam = w.camera(c); const subject = w.solid(c, "Subject"); w.pos(subject).setValue([200, 100, 300]);
  ok(w.call("set_camera", { layer_id: cam.id, focus_on_layer_id: subject.id })); near(w.opt(cam, "ADBE Camera Focus Distance").value, 1300, "distance along the axis");
  fails(w.call("set_camera", { layer_id: cam.id, focus_distance: 500, focus_on_layer_id: subject.id }), "BAD_ARGS");
  ok(w.call("set_camera", { layer_id: cam.id, look_at_layer_id: subject.id })); nearV(w.poi(cam).value, [200, 100, 300]);
  ok(w.call("set_camera", { layer_id: cam.id, look_at_layer_id: subject.id, follow: true, time: undefined }));
});

t("a layer from another comp is refused by name, with both comps and what to pass", () => {
  const w = makeWorld(), c = w.comp(), other = w.comp(), cam = w.camera(c), far = w.solid(other, "Far");
  for (const [tool, args, arg] of [
    ["set_camera", { focus_on_layer_id: far.id }, "focus_on_layer_id"], ["set_camera", { look_at_layer_id: far.id }, "look_at_layer_id"],
    ["camera_move", { type: "rack_focus", to_layer_id: far.id, duration: 1 }, "to_layer_id"],
  ]) {
    const r = w.call(tool, { layer_id: cam.id, ...args }); fails(r, "BAD_ARGS", arg);
    assert.ok(r.error.message.startsWith(`${arg} ${far.id} (Far) is in comp ${other.id} `), r.error.message); assert.ok(r.error.message.includes(`not comp ${c.id} `), r.error.message);
    assert.match(r.error.hint, new RegExp(`comp ${c.id} \\(get_comp`));
  }
});

t("an expression After Effects rejects says how to go on without it", () => {
  const reject = (p) => Object.defineProperty(p, "expressionError", { get() { return p.expression ? "bad" : ""; }, configurable: true });
  const w = makeWorld(), c = w.comp(), cam = w.camera(c), s = w.solid(c, "Subject"); reject(w.poi(cam)); reject(w.pos(cam));
  for (const [tool, args, hint] of [
    ["set_camera", { look_at_layer_id: s.id, follow: true }, /Leave out follow/], ["camera_shake", {}, /remove: true.*camera_move/], ["camera_rig", { action: "create" }, /undo this step.*camera_move/],
  ]) { const r = w.call(tool, { layer_id: cam.id, ...args }); fails(r, "AE_ERROR", tool); assert.match(r.error.hint, hint); }
});

t("set_camera changes nothing when any part of the call fails", () => {
  const w = makeWorld(), c = w.comp(), other = w.comp(), far = w.solid(other, "Far"), near1 = w.solid(c, "Subject"), quoted = w.solid(c, 'The "Hero"'), behind = w.solid(c, "Behind");
  w.pos(behind).setValue([0, 0, -9000]);
  const all = (cam) => JSON.stringify([cam.name, cam.autoOrient, w.opt(cam, "ADBE Camera Zoom"), w.opt(cam, "ADBE Camera Aperture"), w.opt(cam, "ADBE Camera Focus Distance"), w.pos(cam), w.poi(cam)].map((p) => (p && p.keys ? [p.value, p.keys, p.expression] : p)));
  const bad = {
    "focus layer in another comp": { focus_on_layer_id: far.id }, "focus layer behind the camera": { focus_on_layer_id: behind.id }, "look-at layer in another comp": { look_at_layer_id: far.id },
    "look-at with one node": { two_node: false, look_at_layer_id: near1.id }, "follow a name with quotes": { look_at_layer_id: quoted.id, follow: true }, "no such layer": { look_at_layer_id: 99999 },
    "point of interest on one node": { two_node: false, point_of_interest: [1, 2, 3] },
  };
  for (const [what, args] of Object.entries(bad)) {
    const cam = w.camera(c), before = all(cam);
    fails(w.call("set_camera", { layer_id: cam.id, name: "New", zoom: 500, aperture: 50, position: [5, 5, -500], ...args }), undefined, what);
    assert.equal(all(cam), before, what);
  }
  // one animated property among several static values
  const moving = w.camera(c); w.pos(moving).setValueAtTime(0, [0, 0, -1000]); w.pos(moving).setValueAtTime(1, [0, 0, -500]);
  const before = all(moving); fails(w.call("set_camera", { layer_id: moving.id, name: "New", zoom: 500, position: [1, 2, 3] }), "BAD_ARGS", "animated position"); assert.equal(all(moving), before);
  // an expression After Effects rejects
  const cam = w.camera(c), poi = w.poi(cam); Object.defineProperty(poi, "expressionError", { get() { return poi.expression ? "bad" : ""; }, configurable: true });
  const was = all(cam); fails(w.call("set_camera", { layer_id: cam.id, zoom: 500, look_at_layer_id: near1.id, follow: true }), "AE_ERROR"); assert.equal(all(cam), was);
  // out of the property's range: After Effects would refuse it halfway
  const lens = w.camera(c), ap = w.opt(lens, "ADBE Camera Aperture"); ap.hasMin = true; ap.minValue = 0;
  const then = all(lens), r = w.call("set_camera", { layer_id: lens.id, zoom: 500, aperture: -3 }); fails(r, "BAD_ARGS"); assert.match(r.error.hint, /0 or more/); assert.equal(all(lens), then);
});

// everything a call could have changed on a layer: values, keys and expressions of every property, name, type, 3D
const stateOf = (l) => JSON.stringify([l.name, l.lightType, l.threeDLayer, ...Object.values(l.groups).flatMap((g) => Object.values(g.props).map((p) => [p._v, p.keys, p.expression]))]);

t("set_light changes nothing when any part of the call fails, at rest or with keys", () => {
  const w = makeWorld(), c = w.comp();
  const change = { name: "New", intensity: 150, color: [1, 0, 0], position: [3, 4, 5] };
  const bad = {
    "distance without falloff": { falloff_distance: 900 }, "point of interest on a point light": { light_type: "point", point_of_interest: [1, 2, 3] }, "position on an ambient light": { light_type: "ambient" },
    "cone off a spot": { light_type: "point", cone_angle: 30 }, "unknown falloff": { falloff: "weird" }, "unknown type": { light_type: "laser" },
  };
  for (const time of [undefined, 0, 1, 2]) {
    for (const [what, args] of Object.entries(bad)) {
      const lt = w.light(c);
      // position has keys at 0 and 1; the rest has none
      if (time !== undefined) { w.pos(lt).setValueAtTime(0, [0, 0, 0]); w.pos(lt).setValueAtTime(1, [9, 9, 9]); }
      const before = stateOf(lt), r = w.call("set_light", { layer_id: lt.id, ...change, ...(time === undefined ? {} : { time }), ...args });
      fails(r, "BAD_ARGS", what); assert.equal(stateOf(lt), before, `${what}, time ${time}`);
    }
  }
  const r = w.call("set_light", { layer_id: w.light(c).id, falloff_distance: 900 }); assert.match(r.error.hint, /need falloff smooth/);
  const lt = w.light(c); ok(w.call("set_light", { layer_id: lt.id, ...change, light_type: "point", falloff: "smooth", falloff_distance: 900 }));
  assert.equal(lt.name, "New"); assert.equal(lt.lightType, 1); assert.equal(w.prop(lt, "ADBE Light Options Group", "ADBE Light Falloff Distance").value, 900);
});

t("set_3d changes nothing when any part of the call fails", () => {
  const w = makeWorld(), c = w.comp(), change = { scale: [50, 50, 50], orientation: [1, 2, 3] };
  for (const flat of [true, false]) {
    const card = w.solid(c, "Card"); card.threeDLayer = !flat;
    w.pos(card).setValueAtTime(0, [0, 0, 0]);
    for (const args of [{ position: [1, 2, 3] }, { material: { casts_shadows: "sometimes" } }, { three_d: false }, { position: [0, 0, 0], z: 5 }]) {
      const before = stateOf(card); fails(w.call("set_3d", { layer_id: card.id, ...change, ...args }), "BAD_ARGS", JSON.stringify(args)); assert.equal(stateOf(card), before, JSON.stringify(args));
    }
  }
  const card = w.solid(c, "Card"); ok(w.call("set_3d", { layer_id: card.id, position: [1, 2, 3], orientation: [4, 5, 6] }));
  ok(w.call("set_3d", { layer_id: card.id, three_d: false, position: [7, 8, 0], scale: [20, 20] })); assert.equal(card.threeDLayer, false); nearV(w.pos(card).value, [7, 8, 0]);
});

t("look-at follow adds a marked expression once", () => {
  const w = makeWorld(); const c = w.comp(); const cam = w.camera(c); const subject = w.solid(c, "Subject");
  ok(w.call("set_camera", { layer_id: cam.id, look_at_layer_id: subject.id, follow: true }));
  assert.ok(w.poi(cam).expression.startsWith("// ae-motion look-at")); assert.ok(w.poi(cam).expression.includes('thisComp.layer("Subject")'));
  fails(w.call("set_camera", { layer_id: cam.id, look_at_layer_id: subject.id, follow: true }), "BAD_ARGS");
  fails(w.call("camera_move", { layer_id: cam.id, type: "pan", degrees: 10, duration: 1 }), "BAD_ARGS", "look-at expression blocks pan");
  assert.equal(w.call("get_camera", { layer_id: cam.id }).result.driven_by.point_of_interest, "look-at");
});

t("add_layer centers new cameras over the comp", () => {
  const w = makeWorld(); const c = w.comp();
  const r = w.call("add_layer", { comp_id: c.id, kind: "camera", options: { name: "New Cam" } }); ok(r);
  const cam = c.layer("New Cam"); nearV(w.pos(cam).value, [640, 360, -1777.78]);
  const r2 = w.call("add_layer", { comp_id: c.id, kind: "camera", options: { name: "Offset Cam", center: [100, 50] } }); ok(r2);
  nearV(w.pos(c.layer("Offset Cam")).value, [100, 50, -1777.78]);
});

t("set_3d turns 3D on, sets the transform and material, and rejects cameras and lights", () => {
  const w = makeWorld(); const c = w.comp(); const s = w.solid(c, "Card");
  const r = w.call("set_3d", { layer_id: s.id, position: [100, 200, 300], rotation: { x: 10, y: 20 }, orientation: [1, 2, 3], scale: [50, 50, 50], material: { casts_shadows: "only", accepts_shadows: false, ambient: 80, metal: 20 } }); ok(r);
  assert.equal(s.threeDLayer, true); assert.equal(r.result.three_d, true); nearV(w.pos(s).value, [100, 200, 300]);
  near(w.prop(s, "ADBE Transform Group", "ADBE Rotate X").value, 10); near(w.prop(s, "ADBE Transform Group", "ADBE Rotate Y").value, 20);
  assert.equal(w.prop(s, "ADBE Material Options Group", "ADBE Casts Shadows").value, 2); assert.equal(w.prop(s, "ADBE Material Options Group", "ADBE Accepts Shadows").value, 0);
  assert.equal(w.prop(s, "ADBE Material Options Group", "ADBE Ambient Coefficient").value, 80); assert.equal(w.prop(s, "ADBE Material Options Group", "ADBE Metal Coefficient").value, 20);
  ok(w.call("set_3d", { layer_id: s.id, position: [0, 0, 500], time: 2 })); assert.equal(w.pos(s).keys.length, 1);
  fails(w.call("set_3d", { layer_id: s.id, material: { casts_shadows: "sometimes" } }), "BAD_ARGS");
  ok(w.call("set_3d", { layer_id: s.id, three_d: false })); assert.equal(s.threeDLayer, false);
  fails(w.call("set_3d", { layer_id: w.camera(c).id, position: [0, 0, 0] }), "BAD_ARGS"); fails(w.call("set_3d", { layer_id: w.light(c).id, position: [0, 0, 0] }), "BAD_ARGS");
});

t("set_3d z sets only the depth: x/y stay, and a moving layer keeps every key (each gets the new z)", () => {
  const w = makeWorld(); const c = w.comp(); const still = w.solid(c, "Still"); const moving = w.solid(c, "Moving");
  w.pos(still).setValue([300, 200, 0]);
  ok(w.call("set_3d", { layer_id: still.id, z: 900 })); assert.equal(still.threeDLayer, true); nearV(w.pos(still).value, [300, 200, 900]);
  w.pos(moving).setValueAtTime(1, [0, 0, 0]); w.pos(moving).setValueAtTime(2, [500, 100, 0]); w.pos(moving).keys[1].interp = ["hold", "hold"];
  ok(w.call("set_3d", { layer_id: moving.id, z: -250 }));
  assert.equal(JSON.stringify(w.pos(moving).keys.map((k) => k.v)), "[[0,0,-250],[500,100,-250]]");
  assert.equal(JSON.stringify(w.pos(moving).keys[1].interp), '["hold","hold"]', "key settings kept");
  fails(w.call("set_3d", { layer_id: still.id, z: 1, position: [0, 0, 0] }), "BAD_ARGS");
});

t("set_light edits a light, maps falloff, and checks spot-only fields", () => {
  const w = makeWorld(); const c = w.comp(); const lt = w.light(c);
  const r = w.call("set_light", { layer_id: lt.id, intensity: 150, color: [1, 0.5, 0.2], cone_angle: 60, cone_feather: 20, falloff: "smooth", falloff_radius: 100, falloff_distance: 900, casts_shadows: true, shadow_darkness: 70, shadow_diffusion: 5, position: [300, -200, -500], point_of_interest: [0, 0, 0] }); ok(r);
  const g = (n) => w.prop(lt, "ADBE Light Options Group", n).value;
  assert.equal(g("ADBE Light Intensity"), 150); assert.deepEqual(Array.from(g("ADBE Light Color")).slice(0, 3), [1, 0.5, 0.2]); assert.equal(g("ADBE Light Cone Angle"), 60); assert.equal(g("ADBE Light Falloff Type"), 2);
  assert.equal(g("ADBE Casts Shadows"), 1); assert.equal(r.result.light_type, "spot"); assert.equal(r.result.falloff, "smooth"); nearV(w.pos(lt).value, [300, -200, -500]);
  ok(w.call("set_light", { layer_id: lt.id, light_type: "point" })); fails(w.call("set_light", { layer_id: lt.id, cone_angle: 30 }), "BAD_ARGS", "cone on a point light");
  fails(w.call("set_light", { layer_id: lt.id, falloff: "weird" }), "BAD_ARGS");
  ok(w.call("set_light", { layer_id: lt.id, intensity: 50, time: 1 })); assert.equal(w.prop(lt, "ADBE Light Options Group", "ADBE Light Intensity").keys.length, 1);
  fails(w.call("set_light", { layer_id: w.solid(c).id, intensity: 1 }), "BAD_ARGS");
});

t("link_layers parents several layers to an existing layer, ignores duplicates, and unlinks", () => {
  const w = makeWorld(); const c = w.comp(); const boss = w.solid(c, "Boss"); const a = w.solid(c, "A"); const b = w.solid(c, "B");
  const r = w.call("link_layers", { layer_ids: [a.id, b.id, a.id], parent_id: boss.id }); ok(r);
  assert.equal(a.parent, boss); assert.equal(b.parent, boss); assert.equal(r.result.layers.length, 2); assert.equal(r.result.created_null, false); assert.equal(r.result.parent.id, boss.id);
  assert.equal(a.jumped, undefined, "default does not use setParentWithJump");
  const u = w.call("link_layers", { layer_ids: [a.id], parent_id: null }); ok(u); assert.equal(a.parent, null); assert.equal(b.parent, boss); assert.equal(u.result.parent, null);
  ok(w.call("link_layers", { layer_ids: [a.id], parent_id: boss.id, jump: true })); assert.equal(a.jumped, true); assert.equal(a.parent, boss);
});

t("link_layers refuses self-links, cycles, locked layers, mixed comps and bad arguments without changing anything", () => {
  const w = makeWorld(); const c = w.comp(); const p = w.solid(c, "P"); const k = w.solid(c, "K"); const other = w.comp(); const x = w.solid(other, "X");
  k.parent = p;
  fails(w.call("link_layers", { layer_ids: [p.id], parent_id: p.id }), "BAD_ARGS", "self");
  fails(w.call("link_layers", { layer_ids: [p.id], parent_id: k.id }), "BAD_ARGS", "cycle"); assert.equal(p.parent, null);
  fails(w.call("link_layers", { layer_ids: [k.id, x.id], parent_id: p.id }), "BAD_ARGS", "mixed comps");
  fails(w.call("link_layers", { layer_ids: [x.id], parent_id: p.id }), "BAD_ARGS", "parent in another comp");
  const lk = w.solid(c, "Locked"); lk.locked = true; const free = w.solid(c, "Free");
  fails(w.call("link_layers", { layer_ids: [free.id, lk.id], parent_id: p.id }), "BAD_ARGS", "locked"); assert.equal(free.parent, null, "nothing changed");
  fails(w.call("link_layers", { layer_ids: [free.id] }), "BAD_ARGS", "no target");
  fails(w.call("link_layers", { layer_ids: [free.id], parent_id: p.id, new_null: {} }), "BAD_ARGS", "both targets");
  fails(w.call("link_layers", { layer_ids: [], parent_id: p.id }), "BAD_ARGS", "empty");
  fails(w.call("link_layers", { layer_ids: [free.id], parent_id: 99999 }), "NOT_FOUND", "missing parent");
});

t("link_layers new_null makes a null at the layers' centre, above them, and links them", () => {
  const w = makeWorld(); const c = w.comp(); const a = w.solid(c, "A"); const b = w.solid(c, "B"); const d = w.solid(c, "D");
  w.pos(a).setValue([0, 0, 0]); w.pos(b).setValue([300, 0, 0]); w.pos(d).setValue([600, 300, 300]); d.threeDLayer = true;
  const r = w.call("link_layers", { layer_ids: [a.id, b.id, d.id], new_null: { name: "Group" } }); ok(r);
  const n = c.layer("Group"); assert.equal(r.result.created_null, true); assert.equal(n.nullLayer, true); assert.equal(n.threeDLayer, true, "3D because a child is 3D");
  nearV(w.pos(n).value, [300, 100, 100]); [a, b, d].forEach((l) => assert.equal(l.parent, n));
  assert.ok(n.index < Math.min(a.index, b.index, d.index), "the null sits above its children");
  const w2 = makeWorld(); const c2 = w2.comp(); const e = w2.solid(c2, "E"); const f = w2.solid(c2, "F");
  w2.pos(e).setValue([100, 100, 0]); w2.pos(f).setValue([300, 200, 0]);
  ok(w2.call("link_layers", { layer_ids: [e.id, f.id], new_null: {} })); const n2 = c2.layer("Link Null");
  assert.equal(n2.threeDLayer, false); assert.deepEqual(Array.from(w2.pos(n2).value), [200, 150]);
  const w3 = makeWorld(); const c3 = w3.comp(); const g = w3.solid(c3, "G");
  ok(w3.call("link_layers", { layer_ids: [g.id], new_null: { name: "P3", position: [50, 60, 70] } })); assert.equal(c3.layer("P3").threeDLayer, true); assert.deepEqual(Array.from(w3.pos(c3.layer("P3")).value), [50, 60, 70]);
  ok(w3.call("link_layers", { layer_ids: [g.id], new_null: { name: "P2", position: [50, 60, 70], three_d: false } })); assert.equal(c3.layer("P2").threeDLayer, false); assert.deepEqual(Array.from(w3.pos(c3.layer("P2")).value), [50, 60]);
  ok(w3.call("link_layers", { layer_ids: [g.id], new_null: { name: "PJ" }, jump: true })); assert.equal(g.jumped, true);
});

t("add_layer null takes a position and three_d", () => {
  const w = makeWorld(); const c = w.comp();
  ok(w.call("add_layer", { comp_id: c.id, kind: "null", options: { name: "Ctrl", position: [100, 200] } }));
  const n = c.layer("Ctrl"); assert.equal(n.threeDLayer, false); assert.deepEqual(Array.from(w.pos(n).value), [100, 200]);
  ok(w.call("add_layer", { comp_id: c.id, kind: "null", options: { name: "Ctrl3", position: [1, 2, 3] } }));
  const n3 = c.layer("Ctrl3"); assert.equal(n3.threeDLayer, true); assert.deepEqual(Array.from(w.pos(n3).value), [1, 2, 3]);
  ok(w.call("add_layer", { comp_id: c.id, kind: "null", options: { name: "Ctrl4", three_d: true } })); assert.equal(c.layer("Ctrl4").threeDLayer, true);
});

t("set_3d_view runs the matching View menu command and validates", () => {
  const w = makeWorld(); const c = w.comp();
  const r = w.call("set_3d_view", { view: "front", comp_id: c.id }); ok(r); assert.equal(r.result.menu_item, "Front"); assert.deepEqual(w.world.executed, [r.result.command_id]);
  const r2 = w.call("set_3d_view", { view: "custom_2", comp_id: c.id }); ok(r2); assert.equal(r2.result.menu_item, "Custom View 2"); assert.equal(w.world.executed.length, 2);
  const rc = w.call("set_3d_view", { view: "active_camera" }); ok(rc, "uses the active comp once one is open"); assert.equal(rc.result.menu_item, "Active Camera", "no camera yet"); assert.equal(w.world.executed.length, 3);
  w.camera(c); const rc2 = w.call("set_3d_view", { view: "active_camera" }); ok(rc2); assert.equal(rc2.result.menu_item, "Active Camera (Cam)", "the menu item carries the camera name"); assert.equal(w.world.executed.length, 4);
  fails(w.call("set_3d_view", { view: "sideways", comp_id: c.id }), "BAD_ARGS"); fails(w.call("set_3d_view", { view: "constructor", comp_id: c.id }), "BAD_ARGS");
  const w2 = makeWorld(); fails(w2.call("set_3d_view", { view: "top" }), "BAD_ARGS", "no active comp");
  const w3 = makeWorld(); const c3 = w3.comp(); w3.world.noMenu = true; fails(w3.call("set_3d_view", { view: "top", comp_id: c3.id }), "UNSUPPORTED");
});

const material = (l, m) => l.property("ADBE3D Para Mat Parade").property(1).property(m).value;

t("add_layer mesh: picks the renderer that draws meshes, and says so when it changed the comp's", () => {
  const w = makeWorld(); const c = w.comp();
  const r = w.call("add_layer", { comp_id: c.id, kind: "mesh", options: { name: "Box" } }); ok(r);
  const box = c.layer("Box");
  assert.equal(box.parametricMeshType, 14612, "cube by default");
  assert.equal(box.drawn, true, "on the default renderer a mesh draws nothing, without an error");
  assert.deepEqual(r.result.renderer_changed, { from: "ADBE Advanced 3d", to: "ADBE Calder" });
  const r2 = w.call("add_layer", { comp_id: c.id, kind: "mesh", options: { mesh: { type: "torus" } } }); ok(r2);
  assert.equal(r2.result.renderer_changed, undefined, "nothing to report the second time");
  assert.equal(c.layer("Mesh").parametricMeshType, 14615, "a nameless mesh is called Mesh");
});

t("add_layer mesh: color and material; emission without an intensity still shows", () => {
  const w = makeWorld(); const c = w.comp();
  ok(w.call("add_layer", { comp_id: c.id, kind: "mesh", options: { name: "A", color: [1, 0, 0], mesh: { roughness: 60, metallic: 90 } } }));
  const a = c.layer("A");
  assert.deepEqual(Array.from(material(a, "ADBE3D Base Color")), [1, 0, 0, 1], "colors get an alpha");
  assert.equal(material(a, "ADBE3D Roughness"), 60); assert.equal(material(a, "ADBE3D Metallic"), 90);
  assert.equal(material(a, "ADBE3D Emission Intensity"), 0, "no glow unless asked");
  ok(w.call("add_layer", { comp_id: c.id, kind: "mesh", options: { name: "B", mesh: { emission: [1, 0.8, 0.2] } } }));
  assert.deepEqual(Array.from(material(c.layer("B"), "ADBE3D Emission")), [1, 0.8, 0.2, 1]);
  assert.equal(material(c.layer("B"), "ADBE3D Emission Intensity"), 100, "intensity 0 would hide the emission just asked for");
  ok(w.call("add_layer", { comp_id: c.id, kind: "mesh", options: { name: "C", mesh: { emission: [1, 1, 1], emission_intensity: 25 } } }));
  assert.equal(material(c.layer("C"), "ADBE3D Emission Intensity"), 25);
});

t("add_layer mesh: position, duration; bad requests change nothing", () => {
  const w = makeWorld(); const c = w.comp();
  ok(w.call("add_layer", { comp_id: c.id, kind: "mesh", options: { name: "P", position: [10, 20, 30], duration: 2 } }));
  nearV(w.pos(c.layer("P")).value, [10, 20, 30]); near(c.layer("P").outPoint, 2, "duration");
  const w2 = makeWorld(); const c2 = w2.comp();
  fails(w2.call("add_layer", { comp_id: c2.id, kind: "mesh", options: { mesh: { type: "teapot" } } }), "BAD_ARGS");
  fails(w2.call("add_layer", { comp_id: c2.id, kind: "mesh", options: { mesh: { type: "constructor" } } }), "BAD_ARGS", "an inherited name is not a mesh type");
  fails(w2.call("add_layer", { comp_id: c2.id, kind: "mesh", options: { anchor: "center" } }), "BAD_ARGS", "no content box to measure");
  fails(w2.call("add_layer", { comp_id: c2.id, kind: "mesh", options: { three_d: false } }), "BAD_ARGS", "a mesh is always 3D");
  fails(w2.call("add_layer", { comp_id: c2.id, kind: "null", options: { mesh: { type: "cube" } } }), "BAD_ARGS", "mesh on another kind");
  assert.equal(c2.numLayers, 0); assert.equal(c2.renderer, "ADBE Advanced 3d", "a refused call leaves the renderer alone");
  const old = makeWorld({ noMesh: true }); const c3 = old.comp();
  fails(old.call("add_layer", { comp_id: c3.id, kind: "mesh" }), "UNSUPPORTED", "before After Effects 26.3");
  assert.equal(c3.renderer, "ADBE Advanced 3d");
  const noCalder = makeWorld(); const c4 = noCalder.comp(); c4.renderers = ["ADBE Advanced 3d"];
  fails(noCalder.call("add_layer", { comp_id: c4.id, kind: "mesh" }), "UNSUPPORTED", "the renderer is not installed");
  assert.equal(c4.numLayers, 0);
});

t("mesh layers: kind mesh, no content box, list_properties shows only their own type's groups", () => {
  const w = makeWorld(); const c = w.comp();
  const id = w.call("add_layer", { comp_id: c.id, kind: "mesh", options: { name: "S", mesh: { type: "sphere" } } }).result.id;
  const got = w.call("get_layer", { layer_id: id }); ok(got);
  assert.equal(got.result.kind, "mesh"); assert.equal(got.result.bounds, null, "its comp-sized box says nothing about the mesh");
  const names = (r) => r.result.properties.map((p) => p.match_name);
  const shown = names(w.call("list_properties", { layer_id: id, depth: 1 }));
  assert.ok(shown.includes("ADBE SphereMeshOptionsSGrp"), "own group: " + shown);
  assert.ok(shown.includes("ADBE3D Para Mat Parade"), "materials: " + shown);
  for (const hidden of ["ADBE CubeMeshOptionsSGrp", "ADBE TorusMeshOptionsSGrp", "ADBE CubeBevelOptionsSGrp", "ADBE ConeBevelBevelSGrp"]) assert.ok(!shown.includes(hidden), hidden + " is another type's: " + shown);
  const every = names(w.call("list_properties", { layer_id: id, depth: 1, all: true }));
  assert.ok(every.includes("ADBE CubeMeshOptionsSGrp"), "all lists them");
  const anchored = w.call("set_anchor", { layer_id: id, anchor: "center" });
  fails(anchored, "UNSUPPORTED", "set_anchor must not centre on the comp-sized box"); assert.ok(/point/.test(anchored.error.hint), "hint names point: " + anchored.error.hint);
});

// An effect with a dropdown, modelled as After Effects 26.5 reads one: valueText and propertyParameters work on the
// dropdown and throw on anything else, whatever isDropdownEffect says.
class Dropdown extends MeshProp {
  constructor(matchName, items, layer) { super(matchName, 1, layer); this.items = items; this.isDropdownEffect = false; }
  get valueText() { return this.items[this.value - 1]; }
  get propertyParameters() { return this.items; }
}
class PlainProp extends MeshProp {
  get valueText() { throw new Error("This property does not have dropdown menu options."); }
  get propertyParameters() { throw new Error("This property does not have dropdown menu options."); }
}
function effectLayer() {
  const w = makeWorld(); const c = w.comp();
  const id = w.call("add_layer", { comp_id: c.id, kind: "mesh", options: { name: "L" } }).result.id;
  const l = c.layer("L");
  const type = new Dropdown("Type", ["Basic", "(-", "Dynamic", "(-", "Max"], l), amount = new PlainProp("Amount", 10, l), other = new PlainProp("Other", 5, l);
  const fx = new MeshGroup("Fx", [type, amount, other], l);
  const parade = new MeshGroup("ADBE Effect Parade", [fx], l, true);
  l.tree.push(parade);
  return { w, id, type, amount, other, parade };
}

t("list_properties names a dropdown's selection; all lists its items; other properties get neither", () => {
  const { w, id } = effectLayer();
  const props = (all) => w.call("list_properties", { layer_id: id, group_path: ["ADBE Effect Parade", 1], depth: 1, all }).result.properties;
  const [t1, a1] = props(false);
  assert.equal(t1.value_name, "Basic"); assert.equal(t1.options, undefined, "items cost tokens: only when all is asked for");
  assert.equal(a1.value_name, undefined); assert.equal(a1.options, undefined);
  const [t2, a2] = props(true);
  assert.deepEqual(Array.from(t2.options), ["Basic", "Dynamic", "Max"], "separators are not items"); assert.equal(a2.options, undefined);
});

t("a dropdown's separator is refused by number and by name; values still count them", () => {
  const { w, id, type, amount } = effectLayer();
  const path = ["ADBE Effect Parade", 1, "Type"];
  const num = w.call("set_property", { layer_id: id, path, value: 2 });
  fails(num, "BAD_ARGS", "After Effects would accept it and render black"); assert.match(num.error.hint, /Basic, Dynamic, Max/); assert.equal(type.value, 1);
  fails(w.call("set_property", { layer_id: id, path, value: "(-" }), "BAD_ARGS");
  fails(w.call("edit_effect", { layer_id: id, effect_index: 1, action: "set", params: { Type: 4 } }), "BAD_ARGS");
  ok(w.call("set_property", { layer_id: id, path, value: "Max" })); assert.equal(type.value, 5, "Max is value 5, counting the two separators");
  ok(w.call("set_property", { layer_id: id, path, value: 3 })); assert.equal(type.value, 3, "a real item by number still works");
  ok(w.call("set_property", { layer_id: id, path: ["ADBE Effect Parade", 1, "Amount"], value: 2 })); assert.equal(amount.value, 2, "a slider is not affected");
});

t("set_property takes a dropdown item's name in any case; an unknown name lists the items and changes nothing", () => {
  const { w, id, type } = effectLayer();
  const path = ["ADBE Effect Parade", 1, "Type"];
  ok(w.call("set_property", { layer_id: id, path, value: "dynamic" })); assert.equal(type.value, 3, "Dynamic is value 3, counting the separator");
  const bad = w.call("set_property", { layer_id: id, path, value: "Nope" });
  fails(bad, "BAD_ARGS"); assert.match(bad.error.hint, /Basic, Dynamic, Max/); assert.equal(type.value, 3);
  fails(w.call("set_property", { layer_id: id, path: ["ADBE Effect Parade", 1, "Amount"], value: "Basic" }), "BAD_ARGS", "a name on a property with no menu");
});

t("a wrong effect parameter name: the error lists the effect's real parameters; apply_effect leaves no effect behind", () => {
  const { w, id, parade } = effectLayer();
  const bad = w.call("edit_effect", { layer_id: id, effect_index: 1, action: "set", params: { Amout: 50 } });
  fails(bad, "BAD_ARGS"); assert.match(bad.error.hint, /^Its parameters: Type, Amount, Other$/, bad.error.hint);
  const wrongValue = w.call("edit_effect", { layer_id: id, effect_index: 1, action: "set", params: { Type: "Nope" } });
  fails(wrongValue, "BAD_ARGS"); assert.doesNotMatch(wrongValue.error.hint, /Its parameters/, "a known name with a bad value is not about names");
  const added = w.call("apply_effect", { layer_id: id, match_name: "ADBE Glo2", params: { Amount: 2, Radius: 30 } });
  fails(added, "BAD_ARGS"); assert.match(added.error.message, /Radius: no such parameter/); assert.match(added.error.hint, /^Its parameters: Amount, Other$/, added.error.hint);
  assert.equal(parade.numProperties, 1, "the new effect was removed");
  ok(w.call("apply_effect", { layer_id: id, match_name: "ADBE Glo2", params: { Amount: 2 } })); assert.equal(parade.numProperties, 2);
});

t("edit_effect set: changes params by name; a wrong one changes nothing and keeps the effect", () => {
  const { w, id, type, amount, other } = effectLayer();
  const r = w.call("edit_effect", { layer_id: id, effect_index: 1, action: "set", params: { Amount: 50, Type: "Dynamic" } }); ok(r);
  assert.equal(amount.value, 50); assert.equal(type.value, 3);
  const bad = w.call("edit_effect", { layer_id: id, effect_index: 1, action: "set", params: { Other: 9, Missing: 1 } });
  fails(bad, "BAD_ARGS"); assert.match(bad.error.message, /Missing/);
  assert.equal(other.value, 5, "the good param was not applied either");
  fails(w.call("edit_effect", { layer_id: id, effect_index: 1, action: "set" }), "BAD_ARGS", "set needs params");
  amount.setValueAtTime(0, 1);
  fails(w.call("edit_effect", { layer_id: id, effect_index: 1, action: "set", params: { Other: 9, Amount: 2 } }), "BAD_ARGS", "keyframed");
  assert.equal(other.value, 5, "nothing applied when one is keyframed");
});

t("set_comp renderer: an installed one only; comp results name it unless it is the default", () => {
  const w = makeWorld(); const c = w.comp();
  Object.assign(c, { bgColor: [0, 0, 0], pixelAspect: 1, workAreaStart: 0, workAreaDuration: 10, time: 0, markerProperty: { numKeys: 0 } });
  const bad = w.call("set_comp", { comp_id: c.id, renderer: "Nope" });
  fails(bad, "BAD_ARGS"); assert.match(bad.error.hint, /ADBE Calder/); assert.equal(c.renderer, "ADBE Advanced 3d");
  assert.equal(w.call("set_comp", { comp_id: c.id, name: "x" }).result.renderer, undefined, "the default is left out");
  const r = w.call("set_comp", { comp_id: c.id, renderer: "ADBE Calder" }); ok(r);
  assert.equal(c.renderer, "ADBE Calder"); assert.equal(r.result.renderer, "ADBE Calder");
});

for (const [name, pass, msg] of results) console.log((pass ? "PASS" : "FAIL") + "  " + name + (pass ? "" : "\n      " + msg));
const failed = results.filter((r) => !r[1]).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
