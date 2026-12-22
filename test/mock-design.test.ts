// @ts-nocheck -- the fake After Effects DOM here is deliberately loose (untyped fakes patched per test); these tests are checked by running them.
// Logic tests for the design commands in the UXP host (uxp/plugin/host.js) (bounds, align_layers, set_anchor, layer switches,
// solids, precompose "leave attributes", add_layer_style and add_shape validation) against a fake After Effects DOM.
// The geometry is checked against hand-computed transforms; see "Tests" in docs/development.md.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { loadHost } from "./load-host.ts";
import assert from "node:assert/strict";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const near = (a, b, m = "", tol = 1e-6) => assert.ok(Math.abs(a - b) < tol, `${m} expected ${b}, got ${a}`);
// Values must be arrays of the script's own realm: the host checks `v instanceof Array`, which fails across vm contexts.
let inner = (v) => v;
const plain = (v) => JSON.parse(JSON.stringify(v));

class Prop {
  constructor(v) { this._v = inner(v); this.keys = []; this.expression = ""; this.dimensionsSeparated = false; }
  get expressionEnabled() { return this.expression !== ""; }
  get canSetExpression() { return true; }
  get expressionError() { return /syntax error/.test(this.expression) ? "Error: bad syntax" : ""; }
  get value() { return this._v; }
  setValue(v) { this._v = v; }
  get numKeys() { return this.keys.length; }
  keyValue(i) { return this.keys[i - 1].v; }
  setValueAtKey(i, v) { this.keys[i - 1].v = v; }
  valueAtTime(t) {
    if (!this.keys.length) return this._v;
    const k = this.keys, u = Math.max(0, Math.min(1, (t - k[0].t) / (k[k.length - 1].t - k[0].t || 1))), a = k[0].v, b = k[k.length - 1].v;
    return Array.isArray(a) ? a.map((x, i) => x + (b[i] - x) * u) : a + (b - a) * u;
  }
}

// A TextDocument with per-character styling, as After Effects 24.3+ (verified in AE 26.3): a whole-document setter
// styles every character, a getter reads the first one; characterRange(start, end) reads undefined where the range is
// mixed and throws outside the text; new text takes the first character's style everywhere, but the LAST paragraph's
// alignment, indents and spacing (part styling is lost); superscript is read-only on a range.
// UXP (After Effects 27.1): paragraph attributes are set through a characterRange too (they reach every paragraph the
// range touches; modelled per character); paragraphRange(i, j) only gives the character span; the indents are
// startIndent / endIndent (writing leftIndent does nothing); boxOverflow reads true when box text does not fit and
// throws on point text.
const CHAR_ATTRS = ["font", "fontSize", "fillColor", "applyFill", "strokeColor", "strokeWidth", "applyStroke", "fauxBold", "fauxItalic", "tracking", "baselineShift", "horizontalScale", "verticalScale", "fontCapsOption"];
const PARA_ATTRS = ["justification", "firstLineIndent", "startIndent", "endIndent", "spaceBefore", "spaceAfter"];
function makeDoc(text, style) {
  const base = { fontCapsOption: 0, horizontalScale: 1, verticalScale: 1, baselineShift: 0, fauxItalic: false, applyStroke: false, strokeWidth: 1, fillColor: [1, 1, 1],
    justification: 1, firstLineIndent: 0, startIndent: 0, endIndent: 0, spaceBefore: 0, spaceAfter: 0, ...style };
  const doc = { _chars: [], _text: "" };
  const fill = (n, st) => { doc._chars = Array.from({ length: n }, () => ({ ...st })); };
  Object.defineProperty(doc, "text", { enumerable: true, get: () => doc._text, set(v) { const first = { ...(doc._chars[0] || base) }, last = doc._chars[doc._chars.length - 1] || base; for (const k of PARA_ATTRS) first[k] = last[k]; doc._text = v; fill(v.length, first); } });
  for (const k of [...CHAR_ATTRS, ...PARA_ATTRS]) {
    Object.defineProperty(doc, k, { enumerable: true, get: () => (doc._chars[0] || base)[k], set(v) { base[k] = v; for (const c of doc._chars) c[k] = v; } });
  }
  doc.text = text;
  // TextDocument values are copies: changes reach the layer only through setValue
  doc._clone = () => { const c = makeDoc("", base); c._text = doc._text; c._chars = doc._chars.map((x) => ({ ...x })); c._box = doc._box; return c; };
  // paragraphs end at a line break (After Effects stores "\r")
  const paras = () => { const out = []; let st = 0; for (let i = 0; i < doc._text.length; i++) if (doc._text[i] === "\r" || doc._text[i] === "\n") { out.push([st, i + 1]); st = i + 1; } out.push([st, doc._text.length]); return out; };
  Object.defineProperty(doc, "paragraphCount", { get: () => paras().length });
  Object.defineProperty(doc, "composedLineCount", { get: () => paras().length });
  doc.paragraphRange = (i, j) => { const p = paras(); if (i < 0 || j > p.length || i >= j) throw new Error("Paragraph index range is outside of TextDocument bounds."); return { characterStart: p[i][0], characterEnd: p[j - 1][1] }; };
  Object.defineProperty(doc, "boxText", { get: () => !!doc._box });
  Object.defineProperty(doc, "boxOverflow", { get() { if (!doc._box) throw new Error("Text document not of Box document type."); return doc._box.overflow === true; } });
  doc.characterRange = (s, e) => {
    if (e === -1) e = doc._text.length;
    if (s < 0 || e > doc._text.length || s > e) throw new Error("Character index range is outside of TextDocument bounds.");
    const r = { characterStart: s, characterEnd: e };
    for (const k of [...CHAR_ATTRS, ...PARA_ATTRS]) {
      Object.defineProperty(r, k, {
        get() { const vals = doc._chars.slice(s, e).map((c) => JSON.stringify(c[k])); return vals.length && vals.every((v) => v === vals[0]) ? doc._chars[s][k] : undefined; },
        set(v) { for (let i = s; i < e; i++) doc._chars[i][k] = v; },
      });
    }
    Object.defineProperty(r, "superscript", { get: () => false, set() { throw new Error("Unable to set \u201csuperscript\u201d. It is a readOnly attribute."); } });
    Object.defineProperty(r, "text", { get: () => doc._text.slice(s, e) });
    return r;
  };
  return doc;
}

function makeWorld() {
  let nextId = 10;
  class CompItem {}
  const comp = Object.assign(new CompItem(), { id: 1, width: 640, height: 360, duration: 10, frameDuration: 1 / 30, numLayers: 0, _layers: [], layer: (i) => comp._layers[i - 1], openInViewer() {} });
  class TextLayer {} class ShapeLayer {} class CameraLayer {} class LightLayer {} class SolidSource {} class Stub {}
  const layers = new Map();
  const make = (Kind, { name = "L", rect = [0, 0, 100, 50], pos = [0, 0], anchor = [0, 0], scale = [100, 100], rot = 0, solid = false } = {}) => {
    const l = Kind ? new Kind() : {};
    Object.assign(l, {
      id: nextId++, name, containingComp: comp, locked: false, enabled: true, parent: null, threeDLayer: false, inPoint: 0, outPoint: 2, startTime: 0,
      shy: false, solo: false, label: 0, guideLayer: false, adjustmentLayer: false, effectsActive: true, audioEnabled: true, preserveTransparency: false,
    });
    l.source = solid ? { mainSource: new SolidSource(), width: 100, height: 50 } : null;
    if (solid) l.source.mainSource.color = [1, 0, 0];
    const tg = { "ADBE Position": new Prop([...pos, 0]), "ADBE Anchor Point": new Prop([...anchor, 0]), "ADBE Scale": new Prop([...scale, 100]), "ADBE Rotate Z": new Prop(rot),
      "ADBE Rotate X": new Prop(0), "ADBE Rotate Y": new Prop(0), "ADBE Orientation": new Prop([0, 0, 0]), "ADBE Position_0": new Prop(pos[0]), "ADBE Position_1": new Prop(pos[1]) };
    l.property = (n) => (n === "ADBE Transform Group" ? { property: (m) => tg[m] } : null);
    l.sourceRectAtTime = () => ({ left: rect[0], top: rect[1], width: rect[2], height: rect[3] });
    comp._layers.push(l); comp.numLayers = comp._layers.length; l.index = comp.numLayers;
    layers.set(l.id, l);
    return l;
  };
  // Text layers whose glyph box grows with the font size (so anchor-after-style is observable), and an app.fonts
  // with allFonts grouped by family, as After Effects 24+ has.
  const carry = { tracking: 0, fauxBold: false };
  comp.layers = {
    // as After Effects: a new text layer takes the Character panel's current settings, i.e. the last ones used
    addText(text) {
      let doc = makeDoc(text, { font: "ArialMT", fontSize: 50, applyFill: true, tracking: carry.tracking, fauxBold: carry.fauxBold });
      const l = make(TextLayer, { name: text });
      const docProp = { get value() { return doc._clone(); }, numKeys: 0, setValue(d) { doc = d._clone(); carry.tracking = doc.tracking; carry.fauxBold = doc.fauxBold; } };
      const tgProp = l.property;
      l.property = (n) => (n === "ADBE Text Properties" ? { property: () => docProp } : tgProp(n));
      l.sourceRectAtTime = () => { const k = doc.fontSize / 50; return { left: 0, top: -40 * k, width: 200 * k, height: 50 * k }; };
      Object.defineProperty(l, "doc", { get: () => doc });
      return l;
    },
  };
  // Footage items and comp.layers.add: a new footage layer starts at 0 and runs the source's duration; as in After
  // Effects, changing startTime moves in and out with it, and stretch rescales the span from the start time.
  const items = new Map();
  const footage = (width, height, duration, pixelAspect = 1) => { const it = { id: nextId++, name: "clip", width, height, duration, pixelAspect }; items.set(it.id, it); return it; };
  comp.layers.add = (item) => {
    const l = make(null, { name: item.name }); l.source = item;
    let start = 0, stretch = 100; l.inPoint = 0; l.outPoint = item.duration || comp.duration;
    Object.defineProperty(l, "startTime", { get: () => start, set(v) { const d = v - start; start = v; l.inPoint += d; l.outPoint += d; } });
    Object.defineProperty(l, "stretch", { get: () => stretch, set(v) { stretch = v; l.outPoint = start + (item.duration || comp.duration) * v / 100; } });
    return l;
  };
  const font = (family, style, ps) => ({ familyName: family, styleName: style, postScriptName: ps });
  // as macOS: some fonts are installed more than once (PingFang Medium three times), same family, style and PostScript name
  const families = [[font("Arial", "Regular", "ArialMT"), font("Arial", "Bold", "Arial-BoldMT")], [font("Montserrat", "ExtraBold Italic", "Montserrat-ExtraBoldItalic"), font("Arial", "Bold", "Arial-BoldMT"), font("Montserrat", "Light", "Montserrat-Light")]];
  const fonts = { allFonts: families, getFontsByPostScriptName: (n) => families.flat().filter((f) => f.postScriptName === n) };
  const app = { project: { itemByID: (id) => (id === 1 ? comp : items.get(id) || null), layerByID: (id) => layers.get(id) || null }, fonts, beginUndoGroup() {}, endUndoGroup() {}, executeCommand() {}, findMenuCommandId: () => 0 };
  const ParagraphJustification = { LEFT_JUSTIFY: 1, CENTER_JUSTIFY: 2, RIGHT_JUSTIFY: 3, FULL_JUSTIFY_LASTLINE_LEFT: 4, FULL_JUSTIFY_LASTLINE_CENTER: 5, FULL_JUSTIFY_LASTLINE_RIGHT: 6, FULL_JUSTIFY_LASTLINE_FULL: 7 };
  const FontCapsOption = { FONT_NORMAL_CAPS: 0, FONT_SMALL_CAPS: 1, FONT_ALL_CAPS: 2 };
  const ctx = { app, ParagraphJustification, FontCapsOption, TextLayer, ShapeLayer, CameraLayer, LightLayer, SolidSource, CompItem, FolderItem: Stub, FootageItem: Stub, PropertyValueType: {}, PropertyType: {} };
  vm.createContext(ctx);
  const toInner = vm.runInContext("(function (v) { return Array.prototype.slice.call(v); })", ctx);
  inner = (v) => (Array.isArray(v) ? toInner(v) : v);
  loadHost(ctx);
  const call = (cmd, args = {}) => JSON.parse(ctx.AEM.dispatch(JSON.stringify({ cmd, args })));
  const tp = (l, m) => l.property("ADBE Transform Group").property(m);
  return { call, make, tp, comp, footage, layers, TextLayer, ShapeLayer, CameraLayer, CompItem };
}

const results = [];
const t = (name, fn) => { try { fn(); results.push([name, true]); } catch (e) { results.push([name, false, e.message]); } };
const ok = (r) => { assert.equal(r.ok, true, JSON.stringify(r.error)); return r.result; };
const fails = (r, code) => { assert.equal(r.ok, false, "should fail"); if (code) assert.equal(r.error.code, code, JSON.stringify(r.error)); return r.error; };
const bounds = (w, l) => ok(w.call("get_layer", { layer_id: l.id })).bounds.comp;

t("a new text layer starts from neutral character settings, not the last text's tracking", () => {
  const w = makeWorld();
  const a = ok(w.call("add_layer", { comp_id: 1, kind: "text", options: { text: "WIDE", text_style: { tracking: 400, faux_bold: true } } }));
  assert.equal(w.comp._layers.find((l) => l.id === a.id).doc.tracking, 400);
  const b = ok(w.call("add_layer", { comp_id: 1, kind: "text", options: { text: "plain" } }));
  const doc = w.comp._layers.find((l) => l.id === b.id).doc;
  assert.equal(doc.tracking, 0); assert.equal(doc.fauxBold, false);
  assert.equal(b.skipped, undefined);
});

t("get_layer reads several layers in one call, with a text layer's text and the comp a precomp plays", () => {
  const w = makeWorld();
  const txt = w.comp.layers.addText("REACH");
  const pre = w.make(null, { name: "Scene B" });
  pre.source = Object.assign(new w.CompItem(), { id: 32, name: "Scene B" });
  const r = ok(w.call("get_layer", { layer_ids: [txt.id, pre.id] }));
  assert.equal(r.layers.length, 2);
  assert.equal(r.layers[0].text, "REACH");
  assert.equal(r.layers[1].kind, "precomp");
  assert.equal(r.layers[1].source_id, 32);
  assert.equal(ok(w.call("get_layer", { layer_id: pre.id })).source_id, 32, "one layer still returns it bare");
  fails(w.call("get_layer", { layer_id: pre.id, layer_ids: [pre.id] }), "BAD_ARGS");
  fails(w.call("get_layer", {}), "BAD_ARGS");
});

t("comp bounds follow position, anchor, scale and rotation", () => {
  const w = makeWorld();
  const l = w.make(null, { rect: [0, 0, 100, 50], pos: [300, 200], anchor: [50, 25], scale: [200, 100], rot: 90 });
  const b = bounds(w, l);
  // scaled to 200 x 50 around the anchor, then turned 90 degrees: 50 wide, 200 tall, centered on the position
  near(b.width, 50); near(b.height, 200); near(b.center[0], 300); near(b.center[1], 200);
});

t("align center puts the content (not the anchor) in the middle of the comp", () => {
  const w = makeWorld();
  const text = w.make(w.TextLayer, { rect: [10, -90, 280, 94], pos: [100, 100] }); // text: glyphs above the baseline anchor
  ok(w.call("align_layers", { layer_ids: [text.id], align: "center" }));
  const b = bounds(w, text);
  near(b.center[0], 320); near(b.center[1], 180);
});

t("align right with a margin works through a rotated, scaled parent", () => {
  const w = makeWorld();
  const parent = w.make(null, { rect: [0, 0, 100, 100], pos: [150, 90], scale: [50, 50], rot: 30 });
  const child = w.make(w.ShapeLayer, { rect: [-60, -60, 120, 120], pos: [10, 20] });
  child.parent = parent;
  ok(w.call("align_layers", { layer_ids: [child.id], align: "right", margin: 20 }));
  near(bounds(w, child).right, 620);
});

t("align top to the selection and distribute horizontally", () => {
  const w = makeWorld();
  const a = w.make(null, { rect: [-20, -20, 40, 40], pos: [90, 300] }), b = w.make(null, { rect: [-30, -15, 60, 30], pos: [200, 270] }), c = w.make(null, { rect: [-25, -25, 50, 50], pos: [560, 310] });
  ok(w.call("align_layers", { layer_ids: [a.id, b.id, c.id], align: "top", to: "selection", distribute: "horizontal" }));
  const [ba, bb, bc] = [a, b, c].map((l) => bounds(w, l));
  near(ba.top, 255); near(bb.top, 255); near(bc.top, 255);
  near(bb.center[0], (ba.center[0] + bc.center[0]) / 2, "middle center evenly spaced");
  fails(w.call("align_layers", { layer_ids: [a.id, b.id], distribute: "horizontal" }), "BAD_ARGS");
  fails(w.call("align_layers", { layer_ids: [a.id], align: "middle" }), "BAD_ARGS");
});

t("align keeps an animated layer's motion (every key moves) and handles separated position", () => {
  const w = makeWorld();
  const l = w.make(null, { rect: [-15, -15, 30, 30], pos: [300, 40] });
  w.tp(l, "ADBE Position").keys = [{ t: 0, v: inner([300, 40, 0]) }, { t: 1, v: inner([400, 60, 0]) }];
  ok(w.call("align_layers", { layer_ids: [l.id], align: "left", margin: 10 }));
  assert.deepEqual(plain(w.tp(l, "ADBE Position").keys.map((k) => k.v.slice(0, 2))), [[25, 40], [125, 60]]);
  const s = w.make(null, { rect: [0, 0, 20, 20], pos: [50, 50] });
  w.tp(s, "ADBE Position").dimensionsSeparated = true;
  ok(w.call("align_layers", { layer_ids: [s.id], align: "top" }));
  assert.equal(w.tp(s, "ADBE Position_1").value, 0, "y moved on the separated Y property");
  assert.equal(w.tp(s, "ADBE Position_0").value, 50, "x untouched");
});

t("3D layers, cameras and locked layers are refused; a position expression is refused", () => {
  const w = makeWorld();
  const d3 = w.make(null); d3.threeDLayer = true;
  fails(w.call("align_layers", { layer_ids: [d3.id], align: "center" }), "UNSUPPORTED");
  const cam = w.make(w.CameraLayer);
  fails(w.call("align_layers", { layer_ids: [cam.id], align: "center" }), "UNSUPPORTED");
  const locked = w.make(null); locked.locked = true;
  fails(w.call("align_layers", { layer_ids: [locked.id], align: "center" }), "BAD_ARGS");
  const ex = w.make(null); w.tp(ex, "ADBE Position").expression = "wiggle(2,5)";
  fails(w.call("align_layers", { layer_ids: [ex.id], align: "center" }), "BAD_ARGS");
});

t("text_to_shapes on another kind of layer says which kind it is and how to find text layers", () => {
  const w = makeWorld(), l = w.make(null), e = fails(w.call("text_to_shapes", { layer_id: l.id }), "BAD_ARGS");
  assert.match(e.message, new RegExp(`^Layer ${l.id} \\(.*\\) is a \\w+ layer, not text$`)); assert.match(e.hint, /kind: text/);
});

t("set_anchor moves the anchor to the content center without moving the layer", () => {
  const w = makeWorld();
  const l = w.make(w.TextLayer, { rect: [10, -90, 280, 94], pos: [100, 200], scale: [50, 50], rot: 45 });
  const before = bounds(w, l);
  const r = ok(w.call("set_anchor", { layer_id: l.id }));
  assert.deepEqual(plain(r.anchor.slice(0, 2)), [150, -43]);
  const after = bounds(w, l);
  near(after.center[0], before.center[0]); near(after.center[1], before.center[1]);
  ok(w.call("set_anchor", { layer_id: l.id, anchor: "bottom_left", keep_position: false }));
  assert.deepEqual(plain(w.tp(l, "ADBE Anchor Point").value.slice(0, 2)), [10, 4]);
  w.tp(l, "ADBE Anchor Point").keys = [{ t: 0, v: inner([0, 0, 0]) }];
  fails(w.call("set_anchor", { layer_id: l.id }), "BAD_ARGS");
});

t("set_layer switches and solid color / size", () => {
  const w = makeWorld();
  const s = w.make(null, { solid: true });
  const r = ok(w.call("set_layer", { layer_id: s.id, guide: true, adjustment: true, effects: false, audio: false, preserve_transparency: true, solid_color: [0.1, 0.2, 0.3], solid_size: [700, 400] }));
  // every field set is read back (these were left out of the result)
  assert.deepEqual(plain({ ...r, id: undefined, index: undefined, name: undefined }), { guide: true, adjustment: true, effects: false, audio: false, preserve_transparency: true, solid_color: [0.1, 0.2, 0.3], solid_size: [700, 400] });
  assert.deepEqual([s.guideLayer, s.adjustmentLayer, s.effectsActive, s.audioEnabled, s.preserveTransparency], [true, true, false, false, true]);
  assert.deepEqual(plain(s.source.mainSource.color), [0.1, 0.2, 0.3]);
  assert.deepEqual([s.source.width, s.source.height], [700, 400]);
  const shape = w.make(w.ShapeLayer);
  fails(w.call("set_layer", { layer_id: shape.id, solid_color: [1, 1, 1] }), "BAD_ARGS");
});

t("precompose leave-attributes is refused for several layers and for layers without a source", () => {
  const w = makeWorld();
  const a = w.make(w.ShapeLayer), b = w.make(null, { solid: true });
  assert.match(fails(w.call("precompose", { layer_ids: [a.id], name: "x", move_attributes: false }), "BAD_ARGS").message, /source/);
  assert.match(fails(w.call("precompose", { layer_ids: [a.id, b.id], name: "x", move_attributes: false }), "BAD_ARGS").message, /single layer/);
});

t("add_layer_style checks parameter names before turning the style on", () => {
  const w = makeWorld();
  const l = w.make(w.TextLayer);
  let enabled = false;
  const params = { "dropShadow/distance": { value: 5, setValue(v) { this.value = v; }, propertyValueType: undefined }, "dropShadow/blur": { value: 0, setValue(v) { this.value = v; } } };
  const group = { get enabled() { return enabled; }, set enabled(v) { enabled = v; }, numProperties: 2, property: (n) => (typeof n === "number" ? { matchName: Object.keys(params)[n - 1] } : params[n] || null) };
  l.property = ((orig) => (n) => (n === "ADBE Layer Styles" ? { enabled: true, property: () => group } : orig(n)))(l.property);
  const e = fails(w.call("add_layer_style", { layer_id: l.id, style: "drop_shadow", params: { sise: 3 } }), "BAD_ARGS");
  assert.match(e.message, /sise/); assert.match(e.hint, /distance, blur/);
  assert.equal(enabled, false, "style untouched after a bad name");
});

t("add_layer_style takes panel labels (size is blur) and warns on a 3D layer", () => {
  const w = makeWorld();
  const l = w.make(w.TextLayer);
  const params = { "dropShadow/distance": { value: 5, propertyValueType: "1d", setValue(v) { this.value = v; } }, "dropShadow/blur": { value: 0, propertyValueType: "1d", setValue(v) { this.value = v; } } };
  const group = { enabled: true, numProperties: 2, property: (n) => (typeof n === "number" ? { matchName: Object.keys(params)[n - 1] } : params[n] || null) };
  l.property = ((orig) => (n) => (n === "ADBE Layer Styles" ? { enabled: true, canSetEnabled: true, property: () => group } : orig(n)))(l.property);
  let r = ok(w.call("add_layer_style", { layer_id: l.id, style: "drop_shadow", params: { size: 12 } }));
  assert.equal(params["dropShadow/blur"].value, 12); assert.equal(r.warning, undefined);
  l.threeDLayer = true;
  r = ok(w.call("add_layer_style", { layer_id: l.id, style: "drop_shadow" }));
  assert.match(r.warning, /track matte/);
});

t("add_shape and add_layer reject bad stroke options before creating anything", () => {
  const w = makeWorld();
  const l = w.make(w.ShapeLayer);
  let added = 0;
  l.property = ((orig) => (n) => (n === "ADBE Root Vectors Group" ? { numProperties: 0, addProperty() { added++; throw new Error("should not be reached"); } } : orig(n)))(l.property);
  fails(w.call("add_shape", { layer_id: l.id, shape: { type: "rect", dashes: [4, 2] } }), "BAD_ARGS"); // dashes without a stroke
  fails(w.call("add_shape", { layer_id: l.id, shape: { type: "rect", stroke: [1, 1, 1], line_cap: "pointy" } }), "BAD_ARGS");
  assert.equal(added, 0);
});

t("add_layer fit: cover fills the frame, contain shows the whole source (pixel aspect counted)", () => {
  const w = makeWorld(), wide = w.footage(1280, 1080, 5); // comp is 640x360
  const cover = ok(w.call("add_layer", { comp_id: 1, kind: "footage", options: { item_id: wide.id, fit: "cover" } }));
  near(cover.scale, 50); near(w.tp(w.layers.get(cover.id), "ADBE Scale").value[0], 50);
  const contain = ok(w.call("add_layer", { comp_id: 1, kind: "footage", options: { item_id: wide.id, fit: "contain" } }));
  near(contain.scale, 100 / 3, "", 1e-3);
  const anamorphic = w.footage(320, 360, 5, 2); // displays 640 wide
  near(ok(w.call("add_layer", { comp_id: 1, kind: "footage", options: { item_id: anamorphic.id, fit: "cover" } })).scale, 100);
  const n = w.comp.numLayers;
  fails(w.call("add_layer", { comp_id: 1, kind: "text", options: { text: "x", fit: "cover" } }), "BAD_ARGS");
  assert.equal(w.comp.numLayers, n, "nothing added when fit is refused");
});

t("add_layer source_in: the source time shown at in, with stretch (no start maths)", () => {
  const w = makeWorld(), clip = w.footage(640, 360, 20);
  const a = ok(w.call("add_layer", { comp_id: 1, kind: "footage", options: { item_id: clip.id, in: 2, source_in: 5 } }));
  const la = w.layers.get(a.id);
  near(la.startTime, -3); near(la.inPoint, 2); near(la.outPoint, 17, "runs to the source's end");
  // half speed: source 5 s shows at comp 2 s, so start = 2 - 5 * 2; the out point is trimmed as given
  const b = ok(w.call("add_layer", { comp_id: 1, kind: "footage", options: { item_id: clip.id, in: 2, out: 6, source_in: 5, stretch: 200 } }));
  const lb = w.layers.get(b.id);
  near(lb.startTime, -8); near(lb.inPoint, 2); near(lb.outPoint, 6); assert.equal(lb.stretch, 200);
  const n = w.comp.numLayers;
  assert.match(fails(w.call("add_layer", { comp_id: 1, kind: "footage", options: { item_id: clip.id, source_in: 5 } }), "BAD_ARGS").hint, /in: 0/, "says what to add");
  fails(w.call("add_layer", { comp_id: 1, kind: "footage", options: { item_id: clip.id, in: 0, start: 1, source_in: 5 } }), "BAD_ARGS");
  const past = fails(w.call("add_layer", { comp_id: 1, kind: "footage", options: { item_id: clip.id, in: 0, source_in: 25 } }), "BAD_ARGS");
  assert.match(past.message, /past the end/); assert.ok(past.hint, "with a hint");
  fails(w.call("add_layer", { comp_id: 1, kind: "footage", options: { item_id: clip.id, in: 0, source_in: 1, stretch: -100 } }), "BAD_ARGS");
  assert.equal(w.comp.numLayers, n, "nothing added when the timing is refused");
});

t("add_layer text: text_style, then anchor on the styled content, then position", () => {
  const w = makeWorld();
  const r = ok(w.call("add_layer", { comp_id: 1, kind: "text", options: { text: "25 lakh", text_style: { size: 100, font: "Montserrat-ExtraBoldItalic" }, anchor: "center", position: [320, 180] } }));
  const l = w.comp._layers.find((x) => x.id === r.id);
  assert.equal(l.doc.fontSize, 100); assert.equal(l.doc.font, "Montserrat-ExtraBoldItalic");
  const b = bounds(w, l);
  near(b.center[0], 320, "styled text centered on position"); near(b.center[1], 180); near(b.width, 400, "anchor measured after the size change");
  fails(w.call("add_layer", { comp_id: 1, kind: "null", options: { text_style: { size: 10 } } }), "BAD_ARGS");
});

t("find_fonts matches every word against family, style and PostScript name, with a limit", () => {
  const w = makeWorld();
  const r = ok(w.call("find_fonts", { query: "montserrat italic" }));
  // grouped by family, style -> PostScript name (the name set_text takes)
  assert.deepEqual(r, { total: 1, families: { Montserrat: { "ExtraBold Italic": "Montserrat-ExtraBoldItalic" } } });
  const all = ok(w.call("find_fonts", { limit: 3 }));
  assert.equal(all.total, 4); assert.equal(all.listed, 3, "listed says how many of total are shown");
  assert.equal(Object.values(all.families).reduce((n, s) => n + Object.keys(s).length, 0), 3);
  assert.equal(all.next_offset, 3, "next_offset points at the first font left out");
});

t("find_fonts pages with offset: the pages together list every font once", () => {
  const w = makeWorld();
  const names = (r) => Object.values(r.families).flatMap((s) => Object.values(s));
  const every = names(ok(w.call("find_fonts", { limit: 200 })));
  assert.equal(every.length, 4);
  const p1 = ok(w.call("find_fonts", { limit: 2 }));
  assert.equal(p1.next_offset, 2); assert.equal(p1.listed, 2);
  const p2 = ok(w.call("find_fonts", { limit: 2, offset: p1.next_offset }));
  assert.equal(p2.total, 4, "total counts every match, not just the page");
  assert.equal(p2.next_offset, undefined, "no next_offset on the last page");
  assert.deepEqual([...names(p1), ...names(p2)].sort(), [...every].sort());
  const past = ok(w.call("find_fonts", { offset: 10 }));
  assert.deepEqual(past.families, {}); assert.equal(past.listed, 0); assert.equal(past.next_offset, undefined);
});

t("set_text refuses a font that is not installed, before changing anything", () => {
  const w = makeWorld();
  const r = ok(w.call("add_layer", { comp_id: 1, kind: "text", options: { text: "x" } }));
  const e = fails(w.call("set_text", { layer_id: r.id, font: "AvenirNext-HeavyItalic", size: 80 }), "NOT_FOUND");
  assert.match(e.hint, /find_fonts/);
  assert.equal(w.comp._layers.find((x) => x.id === r.id).doc.fontSize, 50, "size unchanged");
});

t("set_expression on many layers: checked first, set on all, errors reported per layer", () => {
  const w = makeWorld();
  const a = w.make(null), b = w.make(null);
  const r = ok(w.call("set_expression", { layer_ids: [a.id, b.id], path: "position", expression: "wiggle(2, 10)" }));
  assert.deepEqual(r, { set: 2, valid: true });
  assert.equal(w.tp(b, "ADBE Position").expression, "wiggle(2, 10)");
  const bad = ok(w.call("set_expression", { layer_ids: [a.id, b.id], path: "position", expression: "syntax error" }));
  assert.equal(bad.valid, false); assert.equal(bad.errors.length, 2);
  fails(w.call("set_expression", { layer_ids: [a.id, 999], path: "position", expression: "value" }), "NOT_FOUND");
  assert.equal(w.tp(a, "ADBE Position").expression, "syntax error", "nothing set when a layer is missing");
  fails(w.call("set_expression", { layer_id: a.id, layer_ids: [b.id], path: "position", expression: "value" }), "BAD_ARGS");
});

t("set_text ranges style every match and a start/end span after the whole-layer fields", () => {
  const w = makeWorld();
  const id = ok(w.call("add_layer", { comp_id: 1, kind: "text", options: { text: "go big, go bold" } })).id;
  const r = ok(w.call("set_text", { layer_id: id, size: 60, ranges: [
    { match: "go", color: [1, 0.5, 0], font: "Arial-BoldMT" },
    { start: 8, stroke_color: [0, 0, 1], stroke_width: 2, all_caps: true },
  ] }));
  assert.deepEqual(plain(r.ranges), [
    { start: 0, end: 2, text: "go", font: "Arial-BoldMT", color: [1, 0.5, 0] }, { start: 8, end: 10, text: "go", font: "Arial-BoldMT", color: [1, 0.5, 0] },
    { start: 8, end: 15, text: "go bold", stroke_color: [0, 0, 1], stroke_width: 2, all_caps: true },
  ], "each range with its own fields, read back");
  const doc = w.comp._layers.find((x) => x.id === id).doc, ch = (i) => doc._chars[i];
  assert.equal(ch(3).fontSize, 60, "whole-layer size reaches every character");
  assert.deepEqual(plain(ch(0).fillColor), [1, 0.5, 0]); assert.equal(ch(0).font, "Arial-BoldMT");
  assert.equal(ch(3).font, "ArialMT", "unmatched text keeps its font");
  assert.equal(ch(9).fontSize, 60, "a range keeps what it does not set");
  assert.equal(ch(12).applyStroke, true, "a stroke colour turns the stroke on explicitly");
  assert.deepEqual(plain(ch(12).strokeColor), [0, 0, 1]); assert.equal(ch(12).fontCapsOption, 2);
  assert.equal(ch(7).applyStroke, false, "before start: untouched");
});

t("get_text lists part styling as runs that differ from the first character", () => {
  const w = makeWorld();
  const id = ok(w.call("add_layer", { comp_id: 1, kind: "text", options: { text: "plain HOT plain" } })).id;
  assert.equal(ok(w.call("get_text", { layer_id: id })).ranges, undefined, "uniform text: no ranges");
  ok(w.call("set_text", { layer_id: id, ranges: [{ match: "HOT", color: [1, 0, 0], faux_italic: true }] }));
  const g = ok(w.call("get_text", { layer_id: id }));
  assert.deepEqual(plain(g.ranges), [{ start: 6, end: 9, text: "HOT", color: [1, 0, 0], faux_italic: true }]);
});

t("set_text keeps part styling when the text changes: same words, the word that replaces a styled one, parts of a word", () => {
  // each letter of style: "." plain, "A" / "B" styled; [text, style, new text, style expected]
  const cases = [
    ["$49", ".AA", "$39", ".AA"], ["$49", ".AA", "$1,299", ".AAAAA"], ["$49", ".AA", "$149", ".AAA"], ["$49", ".AA", "$499", ".AAA"], ["$49", ".AA", "$9", ".A"], ["$49", ".AA", "\u20ac39", ".AA"],
    ["Save 40% today", ".....AAA......", "Save 50% today", ".....AAA......"], ["Save 40% today", ".....AAA......", "Get 50% off", "....AAA...."],
    ["Save 40% today", ".....AAA......", "Today only: save 40% more", "."], ["Save 40%", ".....AAA", "Save 40% now", ".....AAA...."], ["Save 40%", ".....AAA", "Save up to half", ".....AAAAAAAAAA"],
    ["Save 40% today", ".....AAA......", "Save today", ".........."], ["one two three", "....AAA.BBBBB", "two three one", "AAA.BBBBB...."], ["Hello world", "......AAAAA", "Goodbye cruel world", "..............AAAAA"],
    ["Big\rsmall", "AAA......", "Huge\rtiny", "AAAA....."], ["Big\rsmall line", "AAA...........", "New big title\rsmall", "AAAAAAAAAAAAA......"], ["Big\r\rsmall", "AAA.......", "Huge\rnew\rtiny", "AAAA........."], ["go slow go fast", "........AA.....", "stop slow go fast", "..........AA....."],
  ];
  cases[8][3] = "Today only: save 40% more".replace(/./g, (_c, i) => (i >= 17 && i < 20 ? "A" : ".")); // the same word anywhere
  const size = { ".": 50, A: 80, B: 30 };
  for (const [text, style, next, want] of cases) {
    const w = makeWorld(), id = ok(w.call("add_layer", { comp_id: 1, kind: "text", options: { text } })).id, layer = w.comp._layers.find((x) => x.id === id);
    const ranges = [...style].map((s, start) => ({ start, end: start + 1, size: size[s], ...(s === "." ? {} : { color: [1, 0, 0] }) }));
    ok(w.call("set_text", { layer_id: id, ranges }));
    const r = ok(w.call("set_text", { layer_id: id, text: next })), got = layer.doc._chars.map((c) => Object.keys(size).find((k) => size[k] === c.fontSize));
    // a space's own size does not show: compare the words
    const words = (s) => [...s].map((c, i) => (/\s/.test(next[i]) ? " " : c)).join("");
    assert.equal(words(got.join("")), words(want), `${text} to ${next}`);
    assert.ok(layer.doc._chars.every((c) => (c.fontSize === 50) === (JSON.stringify(c.fillColor) === "[1,1,1]")), "colour goes with size");
    const left = new Set(got).size > 1;
    assert.equal(!!r.ranges, left, "the result shows the styling"); assert.equal(r.ranges_cleared, left ? undefined : true);
    assert.deepEqual(plain(r.ranges ?? null), plain(ok(w.call("get_text", { layer_id: id })).ranges ?? null));
  }
  // paragraphs keep their layout, whatever their words
  {
    const w = makeWorld(), id = ok(w.call("add_layer", { comp_id: 1, kind: "text", options: { text: "Title here\rFirst line\rLast" } })).id, layer = w.comp._layers.find((x) => x.id === id);
    const set = ok(w.call("set_text", { layer_id: id, ranges: [{ paragraph: 1, justification: "center", space_before: 20, left_indent: 10, size: 80 }] }));
    assert.deepEqual(plain(set.ranges), [{ start: 11, end: 22, text: "First line\r", size: 80, justification: "center", left_indent: 10, space_before: 20 }], "paragraph fields are read back too");
    const r = ok(w.call("set_text", { layer_id: id, text: "A new title\rSecond\rEnd" })), at = (i, k) => layer.doc._chars[i][k];
    assert.deepEqual([at(0, "justification"), at(12, "justification"), at(12, "spaceBefore"), at(12, "startIndent"), at(12, "fontSize"), at(19, "justification"), at(19, "spaceBefore"), at(19, "fontSize")], [1, 2, 20, 10, 80, 1, 0, 50]);
    assert.equal(r.skipped, undefined);
  }
  // the last paragraph is the one After Effects lays new text out as: the others must not take its layout
  {
    const w = makeWorld(), id = ok(w.call("add_layer", { comp_id: 1, kind: "text", options: { text: "Title\rSecond" } })).id, layer = w.comp._layers.find((x) => x.id === id);
    ok(w.call("set_text", { layer_id: id, ranges: [{ paragraph: 1, justification: "center", space_before: 30, size: 40 }] }));
    ok(w.call("set_text", { layer_id: id, text: "A new title\rAnother line" }));
    const at = (i) => { const c = layer.doc._chars[i]; return [c.justification, c.spaceBefore, c.fontSize]; };
    assert.deepEqual([at(0), at(11), at(12), at(23)], [[1, 0, 50], [1, 0, 50], [2, 30, 40], [2, 30, 40]]);
  }
  // paragraphs keep their layout, whatever their words. The last one is what After Effects lays new text out as
  for (const [text, styled, next] of [["Title\rSecond", 1, "A new title\rAnother line"], ["Title\rSecond\rLast", 1, "A\rBb\rCcc"], ["Title\rSecond", 0, "Aaa\rBbb"]]) {
    const w = makeWorld(), id = ok(w.call("add_layer", { comp_id: 1, kind: "text", options: { text } })).id, layer = w.comp._layers.find((x) => x.id === id);
    const start = (s, i) => s.split("\r").slice(0, i).join("\r").length + (i ? 1 : 0), end = (s, i) => start(s, i) + s.split("\r")[i].length;
    Object.assign(layer.doc.characterRange(start(text, styled), end(text, styled) + (styled === text.split("\r").length - 1 ? 0 : 1)), { justification: 2, spaceBefore: 30, startIndent: 10 });
    const r = ok(w.call("set_text", { layer_id: id, text: next }));
    next.split("\r").forEach((_line, i) => { const c = layer.doc._chars[start(next, i)]; assert.deepEqual([c.justification, c.spaceBefore, c.startIndent], i === styled ? [2, 30, 10] : [1, 0, 0], `${next}: paragraph ${i}`); });
    assert.equal(r.skipped, undefined);
  }
  // whole-layer fields still reach every character, and ranges passed with the text are the only ones
  const w = makeWorld(), id = ok(w.call("add_layer", { comp_id: 1, kind: "text", options: { text: "$49" } })).id, layer = w.comp._layers.find((x) => x.id === id);
  ok(w.call("set_text", { layer_id: id, ranges: [{ start: 1, size: 80, color: [1, 0, 0] }] }));
  ok(w.call("set_text", { layer_id: id, text: "$39", size: 60 })); assert.deepEqual(layer.doc._chars.map((c) => c.fontSize), [60, 60, 60]); assert.deepEqual(plain(layer.doc._chars[1].fillColor), [1, 0, 0]);
  const r = ok(w.call("set_text", { layer_id: id, text: "$29", ranges: [{ start: 1, size: 90 }] }));
  assert.deepEqual(plain(r.ranges), [{ start: 1, end: 3, text: "29", size: 90 }]); assert.equal(r.ranges_cleared, true); assert.deepEqual(plain(layer.doc._chars[1].fillColor), [1, 1, 1]);
});

t("set_text ranges fail before anything changes; new text without a styled part left reports ranges_cleared", () => {
  const w = makeWorld();
  const id = ok(w.call("add_layer", { comp_id: 1, kind: "text", options: { text: "one two" } })).id;
  const layer = w.comp._layers.find((x) => x.id === id);
  let e = fails(w.call("set_text", { layer_id: id, text: "changed", size: 99, ranges: [{ match: "three", size: 10 }] }), "NOT_FOUND");
  assert.match(e.message, /three/);
  assert.equal(layer.doc.text, "one two", "text unchanged"); assert.equal(layer.doc.fontSize, 50, "size unchanged");
  fails(w.call("set_text", { layer_id: id, ranges: [{ start: 2, end: 40, size: 10 }] }), "BAD_ARGS");
  fails(w.call("set_text", { layer_id: id, ranges: [{ match: "one", start: 0 }] }), "BAD_ARGS");
  fails(w.call("set_text", { layer_id: id, ranges: [{ match: "one", font: "Nope-Bold" }] }), "NOT_FOUND");
  ok(w.call("set_text", { layer_id: id, ranges: [{ match: "two", size: 80 }] }));
  assert.equal(ok(w.call("set_text", { layer_id: id, text: "one two" })).ranges_cleared, undefined, "same text keeps part styling");
  assert.equal(layer.doc._chars[4].fontSize, 80);
  const r = ok(w.call("set_text", { layer_id: id, text: "one" }));
  assert.equal(r.ranges_cleared, true); assert.equal(r.ranges, undefined);
  assert.equal(layer.doc._chars[0].fontSize, 50);
  assert.equal(ok(w.call("set_text", { layer_id: id, text: "four" })).ranges_cleared, undefined, "nothing to clear");
});

t("set_text indents reach startIndent / endIndent (leftIndent / rightIndent do nothing)", () => {
  const w = makeWorld();
  const id = ok(w.call("add_layer", { comp_id: 1, kind: "text", options: { text: "Indented" } })).id;
  const r = ok(w.call("set_text", { layer_id: id, left_indent: 50, right_indent: 20, first_line_indent: 30 }));
  assert.deepEqual([r.left_indent, r.right_indent, r.first_line_indent], [50, 20, 30]);
  const ch = w.comp._layers.find((x) => x.id === id).doc._chars[0];
  assert.deepEqual([ch.startIndent, ch.endIndent, ch.firstLineIndent], [50, 20, 30]);
});

t("set_text paragraph ranges style one whole paragraph, paragraph fields included; get_text counts paragraphs", () => {
  const w = makeWorld();
  const id = ok(w.call("add_layer", { comp_id: 1, kind: "text", options: { text: "One\rTwo two\rThree" } })).id;
  const r = ok(w.call("set_text", { layer_id: id, ranges: [{ paragraph: 1, justification: "center", space_before: 20, left_indent: 10, color: [1, 0, 0] }] }));
  assert.deepEqual(plain(r.ranges), [{ start: 4, end: 12, text: "Two two\r", color: [1, 0, 0], justification: "center", left_indent: 10, space_before: 20 }]);
  const doc = w.comp._layers.find((x) => x.id === id).doc, ch = (i) => doc._chars[i];
  assert.deepEqual([ch(5).justification, ch(5).spaceBefore, ch(5).startIndent], [2, 20, 10]);
  assert.deepEqual([ch(0).justification, ch(13).spaceBefore], [1, 0], "the other paragraphs keep theirs");
  assert.deepEqual(plain(ch(5).fillColor), [1, 0, 0]);
  const g = ok(w.call("get_text", { layer_id: id }));
  assert.deepEqual([g.paragraphs, g.lines, g.overflow], [3, 3, undefined]);
  assert.equal(w.call("set_text", { layer_id: id, ranges: [{ paragraph: 3, justification: "left" }] }).error.code, "BAD_ARGS");
  assert.equal(w.call("set_text", { layer_id: id, ranges: [{ paragraph: 0, match: "One" }] }).error.code, "BAD_ARGS");
});

t("get_text says when box text overflows its box (point text never does)", () => {
  const w = makeWorld();
  const id = ok(w.call("add_layer", { comp_id: 1, kind: "text", options: { text: "Too long for its box" } })).id;
  const layer = w.comp._layers.find((x) => x.id === id);
  assert.equal(ok(w.call("get_text", { layer_id: id })).overflow, undefined, "point text: boxOverflow throws, nothing reported");
  layer.doc._box = { overflow: true };
  assert.equal(ok(w.call("get_text", { layer_id: id })).overflow, true);
});

t("set_text ranges need characterRange (After Effects 24.3+)", () => {
  const w = makeWorld();
  const id = ok(w.call("add_layer", { comp_id: 1, kind: "text", options: { text: "old" } })).id;
  const layer = w.comp._layers.find((x) => x.id === id);
  delete layer.doc.characterRange;
  const docProp = layer.property("ADBE Text Properties").property();
  const real = Object.getOwnPropertyDescriptor(docProp, "value").get;
  Object.defineProperty(docProp, "value", { get() { const d = real(); delete d.characterRange; return d; } });
  const e = fails(w.call("set_text", { layer_id: id, ranges: [{ match: "old", size: 10 }] }), "UNSUPPORTED");
  assert.match(e.hint, /animator/);
  assert.equal(ok(w.call("get_text", { layer_id: id })).ranges, undefined, "get_text still works");
});

for (const [name, pass, msg] of results) console.log((pass ? "PASS" : "FAIL") + "  " + name + (pass ? "" : "\n      " + msg));
console.log(`\n${results.filter((r) => r[1]).length}/${results.length} passed`);
process.exit(results.every((r) => r[1]) ? 0 : 1);
