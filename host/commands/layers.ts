// Layer commands: add, edit, link, delete, duplicate, reorder, precompose, replace source. (src/tools/layers.ts)

var FRAMEBLEND: { [name: string]: string } = { off: "NO_FRAME_BLEND", frame_mix: "FRAME_MIX", pixel_motion: "PIXEL_MOTION" };
var QUALITY: { [name: string]: string } = { best: "BEST", draft: "DRAFT", wireframe: "WIREFRAME" };

// A box that fits another layer's content (a highlight behind a word, a pill, a button): its rect is sized and placed
// from the target's sourceRectAtTime by expressions, and it is parented to the target and sits just under it, so it
// keeps fitting when the text changes, moves, scales or turns 3D. padding is px (a number, or [x, y]).
function fitToLayer(l: AVLayer, target: AVLayer, padding?: number | number[]): void {
  var n = typeof padding === "number" ? padding : 0, pad = padding instanceof Array ? padding : [n, n],
    root = l.property("ADBE Root Vectors Group"), rect = null, i, j, g;
  if (!root.numProperties) addShapeContent(l, { type: "rect" });
  for (i = 1; i <= root.numProperties && !rect; i++) {
    g = root.property(i).property("ADBE Vectors Group");
    for (j = 1; g && j <= g.numProperties; j++) { if (g.property(j).matchName === "ADBE Vector Shape - Rect") { rect = g.property(j); break; } }
  }
  if (!rect) fail("BAD_ARGS", "fit_to needs a rect shape");
  if (target.threeDLayer) l.threeDLayer = true;
  l.parent = target;
  // in the target's own layer space: the target's content bounds are the box's coordinates
  tp(l, "ADBE Anchor Point").setValue(l.threeDLayer ? [0, 0, 0] : [0, 0]);
  tp(l, "ADBE Position").setValue(l.threeDLayer ? [0, 0, 0] : [0, 0]);
  tp(l, "ADBE Scale").setValue(l.threeDLayer ? [100, 100, 100] : [100, 100]);
  tp(l, "ADBE Rotate Z").setValue(0);
  rect.property("ADBE Vector Rect Size").expression = "// ae-motion fit\nvar r = thisLayer.parent.sourceRectAtTime(time, false);\n[r.width + " + 2 * pad[0] + ", r.height + " + 2 * pad[1] + "]";
  rect.property("ADBE Vector Rect Position").expression = "// ae-motion fit\nvar r = thisLayer.parent.sourceRectAtTime(time, false);\n[r.left + r.width / 2, r.top + r.height / 2]";
  l.moveAfter(target);
}

// After Effects gives a new text layer the Character panel's current settings, so it inherits whatever the last
// text was styled with (tracking 400 made every later title wide-spaced). New text starts from these instead.
var NEUTRAL_TEXT: { [field: string]: number | boolean } = {
  tracking: 0, baseline_shift: 0, tsume: 0, horizontal_scale: 100, vertical_scale: 100, faux_bold: false, faux_italic: false,
  all_caps: false, small_caps: false, superscript: false, subscript: false, auto_leading: true
};

// The only renderer that draws parametric meshes; on the others (a new comp's "ADBE Advanced 3d") a mesh draws nothing,
// with no error. Verified in After Effects 26.5.
var MESH_RENDERER = "ADBE Calder";

// Refuse a mesh request before anything changes: no API (before After Effects 26.3) or no renderer for it.
function checkMesh(comp: CompItem, o: NonNullable<Args["add_layer"]["options"]>): void {
  var type = o.mesh && o.mesh.type, i, found = false;
  if (typeof ParametricMeshType === "undefined" || typeof comp.layers.addParametricMesh !== "function") fail("UNSUPPORTED", "Mesh layers need After Effects 26.3 or newer", "Update After Effects, or build the object from shape layers");
  if (type && !MESH_TYPES.hasOwnProperty(type)) fail("BAD_ARGS", "mesh.type must be cube, sphere, plane, cylinder, cone or torus");
  if (o.anchor) fail("BAD_ARGS", "anchor needs content bounds, which a mesh does not have", "Leave anchor out: position places the mesh's centre");
  if (o.three_d === false) fail("BAD_ARGS", "A mesh is always 3D", "Leave three_d out");
  for (i = 0; i < comp.renderers.length; i++) { if (comp.renderers[i] === MESH_RENDERER) found = true; }
  if (!found) fail("UNSUPPORTED", "This After Effects has no renderer that draws meshes (" + MESH_RENDERER + ")", "Installed: " + comp.renderers.join(", "));
}

// Base color and material of a new mesh. Emission intensity starts at 0, so an emission color alone would not show.
// Returns a note when colour or material was asked for but can't be set: in After Effects (Beta) 27.1's UXP API the
// "ADBE3D Para Mat Parade" group is an empty MaterialAssignmentPropertyGroup proxy (no property(), no children).
function setMeshMaterial(l: AVLayer, color: number[] | undefined, mesh: NonNullable<NonNullable<Args["add_layer"]["options"]>["mesh"]>): string | null {
  var group = l.property("ADBE3D Para Mat Parade"), mat;
  if (!group || typeof group.property !== "function") {
    return color || has(mesh, "roughness") || has(mesh, "metallic") || mesh.emission || has(mesh, "emission_intensity")
      ? "The mesh's colour and material were not set: this After Effects version's scripting API can't reach the mesh material" : null;
  }
  mat = group.property(1);
  if (color) mat.property("ADBE3D Base Color").setValue([color[0], color[1], color[2], 1]);
  if (has(mesh, "roughness")) mat.property("ADBE3D Roughness").setValue(mesh.roughness);
  if (has(mesh, "metallic")) mat.property("ADBE3D Metallic").setValue(mesh.metallic);
  if (mesh.emission) mat.property("ADBE3D Emission").setValue([mesh.emission[0], mesh.emission[1], mesh.emission[2], 1]);
  if (has(mesh, "emission_intensity")) mat.property("ADBE3D Emission Intensity").setValue(mesh.emission_intensity);
  else if (mesh.emission) mat.property("ADBE3D Emission Intensity").setValue(100);
  return null;
}

// The add_layer options each kind uses, besides ALL_KINDS. One that does nothing for a kind is an error: it used to be
// dropped without a word (a text on a solid, a color on a text layer), and the result looked like success.
var KIND_OPTS: { [kind: string]: string } = {
  solid: "color size fit", adjustment: "color size fit", text: "text box_size text_style", shape: "shape fit_to", "null": "",
  footage: "item_id fit source_in", precomp: "item_id fit source_in", camera: "center", light: "center light_type color", mesh: "color mesh"
};
var ALL_KINDS = "name duration start in out position three_d anchor stretch";
var OPT_ELSEWHERE: { [opt: string]: string } = {
  color: "text: text_style.fill; shape: shape.fill", size: "text: text_style.size; shape: shape.size; footage: fit, or set_property scale",
  center: "Use position", text: "Use kind: text", item_id: "Use kind: footage or precomp", shape: "Use kind: shape", box_size: "Use kind: text",
  fit: "Set scale with set_property, or size the shape", fit_to: "Use kind: shape", light_type: "Use kind: light", source_in: "Only footage and precomps have a source time: use in and out"
};

function checkKindOpts(kind: string, o: Obj): void {
  var ok = " " + ALL_KINDS + " " + KIND_OPTS[kind] + " ", k, bad: string[] = [], where: string[] = [];
  for (k in o) {
    if (!o.hasOwnProperty(k) || !has(o, k) || ok.indexOf(" " + k + " ") !== -1) continue;
    bad.push(k); if (OPT_ELSEWHERE[k]) where.push(k + ": " + OPT_ELSEWHERE[k]);
  }
  if (bad.length) fail("BAD_ARGS", bad.join(", ") + (bad.length > 1 ? " do" : " does") + " nothing for a " + kind + " layer", where.join(". "));
}

C.add_layer = function (a: Args["add_layer"]) {
  need(a, ["comp_id", "kind"]);
  var comp = getComp(a.comp_id), o = a.options || {}, kind = a.kind,
    center = o.center || [comp.width / 2, comp.height / 2], l, item, col, size, lt, styled = null, styleArgs: Obj, k, kept, out, fit: AVLayer | null = null,
    src: AVItem, sw: number, fitScale: number | null = null, rendererWas: string | null = null, meshNote: string | null = null;
  if (KIND_OPTS[kind] === undefined) fail("BAD_ARGS", "Unknown layer kind: " + kind);
  if (o.text_style && kind !== "text") fail("BAD_ARGS", "text_style is for text layers", "Use kind: text, or leave text_style out");
  if (o.mesh && kind !== "mesh") fail("BAD_ARGS", "mesh is for mesh layers", "Use kind: mesh, or leave mesh out");
  if (kind === "mesh") checkMesh(comp, o);
  if (o.text_style && o.text_style.font) checkFont(o.text_style.font as string); // before the layer exists
  if (kind === "shape" && o.shape && o.shape.type && " rect ellipse star polygon path ".indexOf(" " + o.shape.type + " ") === -1) fail("BAD_ARGS", "shape.type must be rect, ellipse, star, polygon or path");
  if (kind === "light" && o.light_type) {
    lt = LIGHTTYPES[o.light_type];
    if (!lt) fail("BAD_ARGS", "light_type must be point, spot, parallel or ambient");
  }
  if (kind === "footage" || kind === "precomp") { need(o, ["item_id"]); item = getItem(o.item_id); }
  if (has(o, "fit")) {
    if (o.fit !== "cover" && o.fit !== "contain") fail("BAD_ARGS", "fit must be cover or contain", "cover fills the frame (edges cropped); contain shows the whole source");
    if (" footage precomp solid adjustment ".indexOf(" " + kind + " ") === -1) fail("BAD_ARGS", "fit is for footage, precomp and solid layers", "Text and shapes: set scale, or size the shape");
  }
  checkKindOpts(kind, o);
  if (has(o, "stretch") && !o.stretch) fail("BAD_ARGS", "stretch cannot be 0", "100 is normal speed, 200 half speed, -100 reversed");
  if (has(o, "duration") && has(o, "out")) fail("BAD_ARGS", "Pass duration or out, not both", "duration counts from the in point");
  if (has(o, "source_in")) {
    if (!has(o, "in")) fail("BAD_ARGS", "source_in needs in: the comp time where that source time shows", "Add in (comp seconds), e.g. in: 0, source_in: 12 shows the source from 12 s at the comp's start");
    if (has(o, "start")) fail("BAD_ARGS", "Pass start or source_in, not both", "source_in sets start for you");
    if (has(o, "stretch") && o.stretch! < 0) fail("BAD_ARGS", "source_in needs a positive stretch", "For a reversed clip set start and stretch");
    if (item && (item as AVItem).duration > 0 && o.source_in! >= (item as AVItem).duration) fail("BAD_ARGS", "source_in " + o.source_in + " s is past the end of the source (" + (item as AVItem).duration + " s)", "Use a source time inside the clip; get_project lists each item's duration");
  }
  if (kind === "shape" && o.shape) checkShapeSpec(o.shape);
  if (o.fit_to) {
    if (kind !== "shape" || (o.shape && o.shape.type && o.shape.type !== "rect")) fail("BAD_ARGS", "fit_to makes a rect shape layer (kind shape, shape type rect)");
    fit = getLayer(o.fit_to.layer_id);
    if (fit.containingComp !== comp) fail("BAD_ARGS", "fit_to must be a layer in the same comp", "get_comp lists the comp's layers");
    if (typeof fit.sourceRectAtTime !== "function") fail("BAD_ARGS", "fit_to needs a layer with content bounds (text, shape, footage)");
  }
  if (kind === "solid" || kind === "adjustment") {
    col = o.color || [1, 1, 1]; size = o.size || [comp.width, comp.height];
    l = comp.layers.addSolid([col[0], col[1], col[2]], o.name || (kind === "solid" ? "Solid" : "Adjustment Layer"), size[0], size[1], 1);
    if (kind === "adjustment") l.adjustmentLayer = true;
  } else if (kind === "text") {
    l = o.box_size ? comp.layers.addBoxText([o.box_size[0], o.box_size[1]], has(o, "text") ? o.text : "Text") : comp.layers.addText(has(o, "text") ? o.text : "Text");
  } else if (kind === "shape") {
    l = comp.layers.addShape(); l.name = "Shape Layer"; dropOnFail(l);
    if (o.shape) addShapeContent(l, o.shape);
  } else if (kind === "null") {
    l = comp.layers.addNull(comp.duration);
  } else if (kind === "footage" || kind === "precomp") {
    l = comp.layers.add(item as AVItem);
  } else if (kind === "camera") {
    l = comp.layers.addCamera(o.name || "Camera 1", center as [number, number]);
    centerLayer(l, center);
  } else if (kind === "light") {
    l = comp.layers.addLight(o.name || "Light 1", [center[0], center[1]]);
    centerLayer(l, center);
    if (lt) l.lightType = (LightType as any)[lt];
    if (o.color) { dropOnFail(l); (l as any).property("ADBE Light Options Group").property("ADBE Light Color").setValue(rgba(o.color)); }
  } else if (kind === "mesh") {
    if (comp.renderer !== MESH_RENDERER) {
      rendererWas = comp.renderer; put(comp, "renderer", MESH_RENDERER);
      if (comp.renderer !== MESH_RENDERER) fail("AE_ERROR", "After Effects kept the comp on " + comp.renderer + ", which draws no meshes", "Try set_comp renderer (an unknown name lists those installed), then add the mesh again");
    }
    l = comp.layers.addParametricMesh!(o.name || "Mesh", (ParametricMeshType as any)[MESH_TYPES[(o.mesh && o.mesh.type) || "cube"]]);
    meshNote = setMeshMaterial(l, o.color, o.mesh || {});
  } else { fail("BAD_ARGS", "Unknown layer kind: " + kind); }
  if (kind !== "shape") dropOnFail(l);
  if (o.name) l.name = o.name;
  if (has(o, "three_d")) (l as AVLayer).threeDLayer = o.three_d;
  // fit: scale so the source covers (no gaps, edges cropped) or fits inside (whole picture) the comp frame
  if (has(o, "fit")) {
    src = (l as AVLayer).source as AVItem;
    sw = src.width * (src.pixelAspect || 1) / (comp.pixelAspect || 1);
    fitScale = (o.fit === "cover" ? Math.max : Math.min)(comp.width / sw, comp.height / src.height) * 100;
    tp(l, "ADBE Scale").setValue((l as AVLayer).threeDLayer ? [fitScale, fitScale, fitScale] : [fitScale, fitScale]);
  }
  // style, then anchor (it measures the styled content), then position (it places that anchor)
  if (kind === "text") {
    styleArgs = { layer_id: l.id };
    for (k in NEUTRAL_TEXT) { if (NEUTRAL_TEXT.hasOwnProperty(k)) styleArgs[k] = NEUTRAL_TEXT[k]; }
    if (o.text_style) { for (k in o.text_style) { if (o.text_style.hasOwnProperty(k)) styleArgs[k] = o.text_style[k]; } }
    styled = C.set_text(styleArgs);
    // report only what the caller asked for: a neutral default an older After Effects refuses is not news
    if (styled && styled.skipped) {
      kept = 0;
      for (k in styled.skipped) {
        if (!styled.skipped.hasOwnProperty(k)) continue;
        if (o.text_style && o.text_style.hasOwnProperty(k)) kept++; else delete styled.skipped[k];
      }
      if (kept === 0) delete styled.skipped;
    }
  }
  if (fit) fitToLayer(l as AVLayer, fit, o.fit_to!.padding);
  if (o.anchor) C.set_anchor({ layer_id: l.id, anchor: o.anchor, keep_position: fit !== null });
  if (has(o, "position") && !fit) setLayerPosition(l, o.position);
  if (fit && !has(o, "in") && !has(o, "out") && !has(o, "start")) { l.startTime = fit.startTime; setIn(l, inOf(fit)); setOut(l, outOf(fit)); }
  // stretch first: it rescales the layer's span around its start time. source_in then places the start so the
  // source time source_in shows at the in point (source time = (comp time - start) * 100 / stretch).
  if (has(o, "stretch")) setStretch(l, o.stretch!);
  if (has(o, "source_in")) l.startTime = o["in"]! - o.source_in! * (has(o, "stretch") ? o.stretch! : 100) / 100;
  if (has(o, "start")) setStart(l, o.start);
  if (has(o, "in")) setIn(l, o["in"]);
  if (has(o, "out")) setOut(l, o.out);
  if (has(o, "duration")) setOut(l, inOf(l) + o.duration!); // After Effects ignores the duration addSolid takes
  checkSpan(l);
  out = layerRef(l);
  if (fitScale !== null) out.scale = Math.round(fitScale * 1000) / 1000;
  if (styled && styled.skipped) out.skipped = styled.skipped;
  if (rendererWas !== null) out.renderer_changed = { from: rendererWas, to: MESH_RENDERER }; // it changes how the comp's other 3D layers draw
  if (meshNote) out.note = meshNote;
  return out;
};

// Time stretch. After Effects reverses a layer around its start time, which leaves it before that time (a clip at the
// comp's start went to -4..0 s, off the timeline): it is moved back so it plays over the same seconds.
function setStretch(l: Layer, pct: number): void {
  var from = inOf(l);
  l.stretch = pct;
  if (pct < 0) placeReversed(l, from);
}

// Move a reversed layer so that it appears at t (its startTime is the source's first frame, which it ends on).
function placeReversed(l: Layer, t: number): void {
  var c = l.containingComp, b: number, e: number;
  l.startTime = l.startTime + t - inOf(l);
  b = snapT(c, inOf(l)); e = snapT(c, outOf(l)); // After Effects leaves both a fraction of a frame off
  setIn(l, b); setOut(l, e);
}

// start in add_layer and set_layer: where the layer's time 0 is; for a reversed layer, where it appears.
function setStart(l: Layer, t: number): void { if (l.stretch < 0) placeReversed(l, t); else l.startTime = t; }

// A layer that would end before it starts shows nothing.
function checkSpan(l: Layer): void {
  var back = l.stretch < 0, from = back ? l.outPoint : l.inPoint, to = back ? l.inPoint : l.outPoint; // reversed: After Effects swaps the two
  if (to <= from + EPS) fail("BAD_ARGS", "The layer would end (" + to + " s) before it starts (" + from + " s)", "Pass an out later than in");
}

// What cameras and lights do not have (After Effects took these without an error and did nothing).
var AV_ONLY = ["blend_mode", "three_d", "motion_blur", "time_remap", "frame_blending", "quality", "sampling", "collapse", "guide", "adjustment", "effects", "audio", "preserve_transparency"];

C.set_layer = function (a: Args["set_layer"]) {
  need(a, ["layer_id"]);
  var l = getLayer(a.layer_id), par, bm, fd, len, replaced = 0, res: Obj, i, bad: string[] = [], was: number[], anc: Layer | null;
  // validate before changing anything
  if (has(a, "blend_mode")) {
    bm = (BlendingMode as any)[String(a.blend_mode).toUpperCase().replace(/ /g, "_")];
    if (bm === undefined) fail("BAD_ARGS", "Unknown blend mode: " + a.blend_mode, "Use an After Effects BlendingMode name, e.g. NORMAL, ADD, SCREEN, MULTIPLY, OVERLAY, SOFT_LIGHT, HARD_LIGHT, LIGHTEN, DARKEN, DIFFERENCE, COLOR_DODGE, COLOR_BURN, LINEAR_DODGE, HUE, SATURATION, COLOR, LUMINOSITY");
  }
  if (has(a, "parent_id")) {
    par = getLayer(a.parent_id); needInComp(par, l.containingComp, "parent_id"); // from another comp, After Effects ignored it
    for (anc = par; anc; anc = anc.parent) if (anc.id === l.id) fail("BAD_ARGS", par.id === l.id ? "A layer cannot be its own parent" : "That would parent the layer to its own child " + par.name, "Pick another parent (get_comp shows parent_id), or unparent the child first");
  }
  if (l instanceof CameraLayer || l instanceof LightLayer) {
    for (i = 0; i < AV_ONLY.length; i++) if (has(a as Obj, AV_ONLY[i])) bad.push(AV_ONLY[i]);
    if (bad.length) fail("BAD_ARGS", "Cameras and lights have no " + bad.join(", "), "set_camera and set_light have their settings");
  }
  if (l.locked && a.locked !== false) {
    // only the switches After Effects still changes on a locked layer
    for (i in a) if (a.hasOwnProperty(i) && has(a as Obj, i) && " layer_id locked enabled solo shy label audio motion_blur ".indexOf(" " + i + " ") === -1) fail("BAD_ARGS", "Layer " + l.id + " (" + l.name + ") is locked", "Add locked: false to this call");
  }
  if (a.solo === true && (has(a, "enabled") ? !a.enabled : !l.enabled)) fail("BAD_ARGS", "A hidden layer cannot be soloed", "Add enabled: true");
  if (has(a, "auto_orient") && a.auto_orient !== "path" && a.auto_orient !== "off") fail("BAD_ARGS", "auto_orient must be path or off");
  if (has(a, "auto_orient") && (l instanceof CameraLayer || l instanceof LightLayer)) fail("BAD_ARGS", "For cameras and lights use set_camera two_node / point_of_interest");
  if (has(a, "frame_blending") && !FRAMEBLEND[a.frame_blending]) fail("BAD_ARGS", "frame_blending must be off, frame_mix or pixel_motion");
  if (has(a, "quality") && !QUALITY[a.quality]) fail("BAD_ARGS", "quality must be best, draft or wireframe");
  if (has(a, "sampling") && a.sampling !== "bilinear" && a.sampling !== "bicubic") fail("BAD_ARGS", "sampling must be bilinear or bicubic");
  if ((has(a, "solid_color") || has(a, "solid_size")) && !(l.source && l.source.mainSource instanceof SolidSource)) fail("BAD_ARGS", "solid_color and solid_size need a solid (or adjustment / null) layer");
  if (a.audio_fade) { needAudio(l); if (!has(a.audio_fade, "in") && !has(a.audio_fade, "out")) fail("BAD_ARGS", "audio_fade needs in and/or out (seconds)"); }
  if (has(a, "time_remap") && !l.canSetTimeRemapEnabled) fail("BAD_ARGS", "This layer cannot use time remapping", "Only footage and precomp layers can be time-remapped");
  if (has(a, "stretch") && !a.stretch) fail("BAD_ARGS", "stretch cannot be 0", "100 is normal speed, 200 half speed, -100 reversed");
  // unlock first and lock last, so the other edits in the same call can be applied
  if (a.locked === false) put(l, "locked", false);
  if (has(a, "name")) put(l, "name", a.name);
  // timing
  if (has(a, "stretch") || has(a, "start") || has(a, "in") || has(a, "out")) {
    was = [l.stretch, l.startTime, l.inPoint, l.outPoint];
    onFail(function () { l.stretch = was[0]; l.startTime = was[1]; l.inPoint = was[2]; l.outPoint = was[3]; });
    if (has(a, "stretch")) setStretch(l, a.stretch);
    if (has(a, "start")) setStart(l, a.start);
    if (has(a, "in")) setIn(l, a["in"]);
    if (has(a, "out")) setOut(l, a.out);
    checkSpan(l);
  }
  if (a.audio_fade) {
    fd = a.audio_fade; len = outOf(l) - inOf(l);
    if ((fd["in"] || 0) + (fd.out || 0) > len + EPS) fail("BAD_ARGS", "audio_fade in + out (" + ((fd["in"] || 0) + (fd.out || 0)) + " s) is longer than the layer (" + len + " s)", "Shorten the fades, or lengthen the layer (set_layer out)");
  }
  // solo needs a visible layer: show it before, hide it after
  if (a.enabled === true) put(l, "enabled", true);
  if (has(a, "solo") && l.solo !== a.solo) put(l, "solo", a.solo);
  if (a.enabled === false) put(l, "enabled", false);
  if (has(a, "three_d")) put(l, "threeDLayer", a.three_d);
  if (has(a, "shy")) put(l, "shy", a.shy);
  if (has(a, "label")) put(l, "label", a.label);
  if (has(a, "motion_blur")) put(l, "motionBlur", a.motion_blur);
  if (has(a, "time_remap")) put(l, "timeRemapEnabled", a.time_remap);
  // separated position is addressed as x_position / y_position / z_position (ADBE Position_0/1/2)
  if (has(a, "separate_dimensions")) put(tp(l, "ADBE Position"), "dimensionsSeparated", a.separate_dimensions);
  if (has(a, "frame_blending")) putOr(l, "frameBlendingType", (FrameBlendingType as any)[FRAMEBLEND[a.frame_blending]], "This layer has no frame blending (only footage and precomp layers do)");
  if (has(a, "quality")) put(l, "quality", (LayerQuality as any)[QUALITY[a.quality]]);
  // bicubic keeps scaled-up images and screenshots sharp (bilinear softens text in them)
  if (has(a, "sampling")) putOr(l, "samplingQuality", a.sampling === "bicubic" ? LayerSamplingQuality.BICUBIC : LayerSamplingQuality.BILINEAR, "This layer has no sampling quality (only footage, precomp and solid layers do)");
  if (has(a, "collapse")) putOr(l, "collapseTransformation", a.collapse, "This layer cannot collapse transformations (only precomp and vector layers can)");
  if (has(a, "guide")) put(l, "guideLayer", a.guide);
  if (has(a, "adjustment")) put(l, "adjustmentLayer", a.adjustment);
  if (has(a, "effects")) put(l, "effectsActive", a.effects);
  if (has(a, "audio")) putOr(l, "audioEnabled", a.audio, "This layer has no audio", "Only footage and precomp layers with sound have audio");
  if (has(a, "preserve_transparency")) put(l, "preserveTransparency", a.preserve_transparency);
  // a solid's color and size live on its source item, so every layer using that solid changes
  if (has(a, "solid_color")) put(l.source.mainSource, "color", [a.solid_color[0], a.solid_color[1], a.solid_color[2]]);
  if (has(a, "solid_size")) { put(l.source, "width", a.solid_size[0]); put(l.source, "height", a.solid_size[1]); }
  if (has(a, "auto_orient")) put(l, "autoOrient", a.auto_orient === "path" ? AutoOrientType.ALONG_PATH : AutoOrientType.NO_AUTO_ORIENT);
  if (bm !== undefined) put(l, "blendingMode", bm);
  if (a.parent_id === null) l.parent = null; else if (par) l.parent = par;
  // fades last, on the final in / out points
  if (a.audio_fade) {
    fd = a.audio_fade;
    if (has(fd, "in") && fd["in"]! > 0) replaced += audioFade(l as AVLayer, inOf(l), fd["in"]!, false);
    if (has(fd, "out") && fd.out! > 0) replaced += audioFade(l as AVLayer, outOf(l) - fd.out!, fd.out!, true);
  }
  if (a.locked === true) l.locked = true;
  res = layerFieldsSet(l, a);
  if (a.audio_fade) { res.audio_fade = a.audio_fade; if (replaced) res.keys_replaced = replaced; }
  return res;
};

// parent = x keeps the layer where it is on screen (After Effects compensates); setParentWithJump keeps its own values.
C.link_layers = function (a: Args["link_layers"]) {
  need(a, ["layer_ids"]);
  var ids = a.layer_ids, layers: AVLayer[] = [], seen: { [id: number]: boolean } = {}, i, l, comp: CompItem | null = null, par: Layer | null = null, nn: NonNullable<Args["link_layers"]["new_null"]> | null = null, byId = has(a, "parent_id"), unlink = (a.parent_id === null),
    anc, top, sum = [0, 0, 0], v, any3 = false, pos, made = null, out = [];
  if (!(ids instanceof Array) || ids.length === 0) fail("BAD_ARGS", "layer_ids must be a non-empty array");
  if (has(a, "new_null")) nn = (a.new_null as unknown) === true ? {} : a.new_null; // older clients sent true
  if (((byId || unlink) ? 1 : 0) + (nn ? 1 : 0) !== 1) fail("BAD_ARGS", "Pass exactly one of parent_id (a layer id, or null to unlink) and new_null");
  for (i = 0; i < ids.length; i++) {
    if (seen[ids[i]]) continue;
    seen[ids[i]] = true;
    l = getLayer(ids[i]);
    if (comp === null) comp = l.containingComp;
    else if (l.containingComp.id !== comp!.id) needInComp(l, comp!, "layer_ids: layer");
    if (l.locked) fail("BAD_ARGS", "Layer " + l.name + " is locked", "Unlock it with set_layer locked: false");
    layers.push(l);
  }
  // validate everything before changing anything
  if (byId) {
    par = getLayer(a.parent_id as number);
    if (par.containingComp.id !== comp!.id) fail("BAD_ARGS", "The parent is in a different composition", "Parent to a layer in the same comp (get_comp lists them)");
    if (seen[par.id]) fail("BAD_ARGS", "A layer cannot be its own parent", "Leave the parent out of layer_ids");
    for (anc = par.parent; anc; anc = anc.parent) {
      if (seen[anc.id]) fail("BAD_ARGS", "That would link " + anc.name + " to its own child " + par.name, "Unlink the child first (link_layers parent_id null)");
    }
  }
  if (nn) {
    top = layers[0];
    for (i = 0; i < layers.length; i++) {
      l = layers[i];
      if (l.threeDLayer === true) any3 = true;
      v = tp(l, "ADBE Position").value;
      sum[0] += v[0]; sum[1] += v[1]; sum[2] += (v.length > 2 ? v[2] : 0);
      if (l.index < top.index) top = l;
    }
    pos = has(nn, "position") ? v3(nn.position) : [sum[0] / layers.length, sum[1] / layers.length, sum[2] / layers.length];
    made = comp!.layers.addNull(comp!.duration); dropOnFail(made);
    made.name = nn.name || "Link Null";
    if (has(nn, "three_d") ? nn.three_d : (any3 || (has(nn, "position") && nn.position.length > 2))) made.threeDLayer = true;
    setLayerPosition(made, made.threeDLayer ? pos : [pos[0], pos[1]]);
    made.moveBefore(top);
    par = made;
  }
  for (i = 0; i < layers.length; i++) {
    if (a.jump === true) layers[i].setParentWithJump(par as Layer); // null too: unlinks and keeps the values
    else if (par === null) layers[i].parent = null;
    else layers[i].parent = par;
  }
  for (i = 0; i < layers.length; i++) out.push(layerRef(layers[i]));
  return { parent: par ? layerRef(par) : null, created_null: made !== null, layers: out };
};

// Swap the footage / precomp / solid a layer shows, keeping its timing, keyframes and effects.
C.replace_source = function (a: Args["replace_source"]) {
  need(a, ["layer_id", "item_id"]);
  var l = getLayer(a.layer_id), it = getItem(a.item_id);
  if (!l.source || l instanceof TextLayer || l instanceof ShapeLayer) fail("BAD_ARGS", "Layer " + l.id + " has no source to replace (only footage, precomp, solid and null layers do)");
  if (!(it instanceof FootageItem || it instanceof CompItem)) fail("BAD_ARGS", "Item " + it.id + " is not footage or a composition", "get_project with type: footage or comp lists what a layer can show");
  if (it === l.containingComp) fail("BAD_ARGS", "A comp cannot contain itself", "Pick another comp");
  try { l.replaceSource(it, a.fix_expressions !== false); }
  catch (e: any) { fail("BAD_ARGS", "After Effects refused the replacement: " + (e.message || e), "A precomp cannot contain the comp it is placed in"); }
  return layerRef(l);
};

C.delete_layer = function (a: Args["delete_layer"]) {
  need(a, ["layer_id"]);
  var l = getLayer(a.layer_id), info = layerRef(l);
  l.remove();
  return { deleted: info };
};

C.duplicate_layer = function (a: Args["duplicate_layer"]) {
  need(a, ["layer_id"]);
  var l = getLayer(a.layer_id), n = has(a, "count") ? a.count : 1, out = [], i, d;
  if (n < 1 || n > 50) fail("BAD_ARGS", "count must be 1 to 50");
  for (i = 0; i < n; i++) {
    d = l.duplicate();
    if (a.name) d.name = n === 1 ? a.name : a.name + " " + (i + 1);
    if (has(a, "offset_seconds")) shiftLayer(d, a.offset_seconds * (i + 1));
    out.push(layerTiming(d as AVLayer));
  }
  // one copy: its id at the top too, as every other tool that makes a layer returns it ("$1.id" in a batch)
  return n === 1 ? { id: out[0].id, layers: out } : { layers: out };
};

C.reorder_layer = function (a: Args["reorder_layer"]) {
  need(a, ["layer_id"]);
  var l = getLayer(a.layer_id), comp = l.containingComp, n = 0, ref, to = a.to;
  if (to !== undefined && to !== null) n++;
  if (has(a, "index")) n++;
  if (has(a, "before_layer_id")) n++;
  if (has(a, "after_layer_id")) n++;
  if (n !== 1) fail("BAD_ARGS", "Pass exactly one of: to, index, before_layer_id, after_layer_id");
  if (has(a, "before_layer_id") || has(a, "after_layer_id")) {
    ref = getLayer(has(a, "before_layer_id") ? a.before_layer_id : a.after_layer_id);
    needInComp(ref, comp, has(a, "before_layer_id") ? "before_layer_id" : "after_layer_id");
    if (ref.id === l.id) fail("BAD_ARGS", "Reference layer is the same layer", "Pass another layer, or to: top / bottom / up / down");
    if (has(a, "before_layer_id")) l.moveBefore(ref); else l.moveAfter(ref);
  } else if (has(a, "index")) {
    if (a.index < 1 || a.index > comp.numLayers) fail("BAD_ARGS", "index must be 1 to " + comp.numLayers);
    ref = comp.layer(a.index);
    if (ref.id !== l.id) { if (a.index < l.index) l.moveBefore(ref); else l.moveAfter(ref); }
  } else if (to === "top") { l.moveToBeginning();
  } else if (to === "bottom") { l.moveToEnd();
  } else if (to === "up") { if (l.index > 1) l.moveBefore(comp.layer(l.index - 1));
  } else if (to === "down") { if (l.index < comp.numLayers) l.moveAfter(comp.layer(l.index + 1));
  } else { fail("BAD_ARGS", "to must be top, bottom, up or down"); }
  return layerRef(l);
};

C.precompose = function (a: Args["precompose"]) {
  need(a, ["layer_ids", "name"]);
  var ls = pickLayers(a.layer_ids), comp = sameComp(ls), idx = [], i, move = a.move_attributes !== false;
  // "leave all attributes" keeps transforms, effects and masks on the layer; After Effects only allows it for one layer
  if (!move && ls.length !== 1) fail("BAD_ARGS", "move_attributes: false works on a single layer only");
  if (!move && (!ls[0].source || ls[0] instanceof TextLayer || ls[0] instanceof ShapeLayer)) fail("BAD_ARGS", "move_attributes: false needs a layer with a source (footage, solid or precomp); text and shape layers can only move their attributes");
  for (i = 0; i < ls.length; i++) idx.push(ls[i].index);
  idx.sort(function (x, y) { return x - y; });
  return compInfo(comp.layers.precompose(idx, a.name, move), true);
};
