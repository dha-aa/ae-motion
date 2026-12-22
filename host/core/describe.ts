// Turn After Effects objects into the plain JSON objects tools return.

/** A JSON object built field by field (tool results). */
type Obj = { [key: string]: any };
/** A layer as JSON (layerInfo); layerBrief removes the fields a comp's layer list doesn't need. */
type LayerJson = {
  id: number; index?: number; name: string; kind: string; "in"?: number; "out"?: number; start?: number; comp_id?: number; label?: number;
  source_id?: number; parent_id?: number; enabled?: boolean; locked?: boolean; shy?: boolean; solo?: boolean; three_d?: boolean;
  stretch?: number; blend_mode?: string; motion_blur?: boolean;
};

var MASKMODES: { [name: string]: string } = { none: "NONE", add: "ADD", subtract: "SUBTRACT", intersect: "INTERSECT", lighten: "LIGHTEN", darken: "DARKEN", difference: "DIFFERENCE" };
var MATTES: { [name: string]: string } = { alpha: "ALPHA", alpha_inverted: "ALPHA_INVERTED", luma: "LUMA", luma_inverted: "LUMA_INVERTED" };

// A parametric mesh (After Effects 26.3+)? The class doesn't exist in older versions, so typeof comes first.
function isMesh(l: Layer): boolean { return typeof ParametricMeshLayer !== "undefined" && l instanceof ParametricMeshLayer; }

function layerKind(l: Layer): string {
  if (l instanceof TextLayer) return "text";
  if (l instanceof ShapeLayer) return "shape";
  if (l instanceof CameraLayer) return "camera";
  if (l instanceof LightLayer) return "light";
  if (isMesh(l)) return "mesh";
  if ((l as AVLayer).nullLayer) return "null";
  if ((l as AVLayer).adjustmentLayer) return "adjustment";
  if ((l as AVLayer).source instanceof CompItem) return "precomp";
  if ((l as AVLayer).source && ((l as AVLayer).source as FootageItem).mainSource instanceof SolidSource) return "solid";
  return "footage";
}

// BlendingMode enum value -> its name (NORMAL, ADD, SCREEN and so on), the same names set_layer blend_mode takes.
function blendModeName(v: BlendingMode): string | undefined {
  var k;
  for (k in BlendingMode) { if (BlendingMode.hasOwnProperty(k) && (BlendingMode as any)[k] === v) return k; }
  return undefined;
}

// A layer as JSON. Only non-default values are included, to keep get_comp and every result that describes a layer
// small (the server instructions tell clients a missing flag means false, blend NORMAL, stretch 100, enabled true).
function layerInfo(l: AVLayer): LayerJson {
  var o: LayerJson = { id: l.id, index: l.index, name: l.name, kind: layerKind(l), "in": inOf(l), "out": outOf(l), start: l.startTime, comp_id: l.containingComp.id, label: l.label },
    bm = safe(function () { return blendModeName(l.blendingMode); }), st = safe(function () { return l.stretch; });
  if ((o.kind === "precomp" || o.kind === "footage") && l.source) o.source_id = l.source.id; // the comp / footage item it plays
  if (l.parent) o.parent_id = l.parent.id;
  if (l.enabled === false) o.enabled = false;
  if (l.locked) o.locked = true;
  if (l.shy) o.shy = true;
  if (l.solo) o.solo = true;
  if (safe(function () { return l.threeDLayer; })) o.three_d = true;
  if (st !== undefined && st !== 100) o.stretch = st;
  if (bm && bm !== "NORMAL") o.blend_mode = bm; // cameras and lights have no blend mode or motion blur
  if (safe(function () { return l.motionBlur; })) o.motion_blur = true;
  return o;
}

// What tools that change layers return: enough to address the layer again (get_layer has the rest).
function layerRef(l: Layer): Obj { return { id: l.id, index: l.index, name: l.name }; }

// layerRef plus timing, for the timeline tools.
function layerTiming(l: AVLayer): Obj {
  var o = layerRef(l), st = safe(function () { return l.stretch; });
  o["in"] = inOf(l); o.out = outOf(l); o.start = l.startTime;
  if (st !== undefined && st !== 100) o.stretch = st;
  return o;
}

var LAYER_FIELDS: { [field: string]: (l: AVLayer) => any } = {
  name: function (l) { return l.name; }, start: function (l) { return l.startTime; }, "in": function (l) { return inOf(l); },
  out: function (l) { return outOf(l); }, stretch: function (l) { return l.stretch; }, parent_id: function (l) { return l.parent ? l.parent.id : null; },
  enabled: function (l) { return l.enabled; }, locked: function (l) { return l.locked; }, shy: function (l) { return l.shy; },
  solo: function (l) { return l.solo; }, label: function (l) { return l.label; }, three_d: function (l) { return l.threeDLayer; },
  blend_mode: function (l) { return blendModeName(l.blendingMode); }, motion_blur: function (l) { return l.motionBlur; },
  // the rest of set_layer's fields, so every field it sets is read back (they were left out of its result)
  time_remap: function (l) { return l.timeRemapEnabled; }, separate_dimensions: function (l) { return tp(l, "ADBE Position").dimensionsSeparated; },
  auto_orient: function (l) { return l.autoOrient === AutoOrientType.ALONG_PATH ? "path" : "off"; },
  frame_blending: function (l) { return enumName(FRAMEBLEND, FrameBlendingType, l.frameBlendingType); },
  quality: function (l) { return enumName(QUALITY, LayerQuality, l.quality); },
  sampling: function (l) { return l.samplingQuality === LayerSamplingQuality.BICUBIC ? "bicubic" : "bilinear"; },
  collapse: function (l) { return l.collapseTransformation; }, guide: function (l) { return l.guideLayer; },
  adjustment: function (l) { return l.adjustmentLayer; }, effects: function (l) { return l.effectsActive; }, audio: function (l) { return l.audioEnabled; },
  preserve_transparency: function (l) { return l.preserveTransparency; },
  solid_color: function (l) { var c = (l.source as any).mainSource.color; return [c[0], c[1], c[2]]; },
  solid_size: function (l) { return [l.source.width, l.source.height]; }
};

// The tool's name for an After Effects enum value, from a tool name -> member name table (QUALITY, FRAMEBLEND).
function enumName(table: { [name: string]: string }, E: any, v: number): string | null {
  var k: string;
  for (k in table) { if (table.hasOwnProperty(k) && E[table[k]] === v) return k; }
  return null;
}

// layerRef plus the layer fields named in args, read back (set_layer). Changing any timing field reports all three
// (setting in moves out, and so on).
function layerFieldsSet(l: AVLayer, args: Obj): Obj {
  var o = layerRef(l), k: string;
  for (k in args) {
    if (!args.hasOwnProperty(k) || !LAYER_FIELDS.hasOwnProperty(k)) continue;
    if (k === "start" || k === "in" || k === "out" || k === "stretch") { o.start = l.startTime; o["in"] = inOf(l); o.out = outOf(l); }
    o[k] = safe(function () { return LAYER_FIELDS[k](l); });
  }
  return o;
}

// What a new comp reports (After Effects 26.5); it draws no parametric meshes.
var DEFAULT_RENDERER = "ADBE Advanced 3d";

// A comp as JSON, leaving out settings at their defaults (square pixels, work area = whole comp, playhead at 0,
// motion blur and frame blending off, no markers, the default renderer; the shutter only when motion blur is on).
function compInfo(c: CompItem, withLayers?: boolean): Obj {
  var o: Obj = {
    id: c.id, name: c.name, width: c.width, height: c.height, fps: c.frameRate, duration: c.duration,
    bg_color: [c.bgColor[0], c.bgColor[1], c.bgColor[2]], num_layers: c.numLayers
  }, nm = safe(function () { return c.markerProperty.numKeys; }), rn;
  if (c.pixelAspect !== 1) o.pixel_aspect = c.pixelAspect;
  if (c.workAreaStart !== 0 || Math.abs(c.workAreaDuration - c.duration) > 1e-6) { o.work_area_start = c.workAreaStart; o.work_area_duration = c.workAreaDuration; }
  if (c.time !== 0) o.time = c.time;
  if (c.motionBlur) o.motion_blur = true;
  if (c.motionBlur) { o.shutter_angle = c.shutterAngle; o.shutter_phase = c.shutterPhase; } // they only matter with blur on
  if (c.frameBlending) o.frame_blending = true;
  if (nm) o.num_markers = nm;
  rn = safe(function () { return c.renderer; });
  if (rn && rn !== DEFAULT_RENDERER) o.renderer = rn;
  if (withLayers) { o.layers = []; for (var i = 1; i <= c.numLayers; i++) o.layers.push(layerBrief(c.layer(i) as AVLayer, c)); }
  return o;
}

// A layer in a comp's layer list (get_comp): what layerInfo says minus what the list already tells (the comp, the
// stacking order) and the defaults: in is left out at 0, out at the comp's end, start at 0 or when it equals in.
// The label color is only in get_layer.
function layerBrief(l: AVLayer, c: CompItem): LayerJson {
  var o = layerInfo(l), fd = c.frameDuration;
  delete o.index; delete o.comp_id; delete o.label;
  if (o.start === 0 || Math.abs(o.start! - o["in"]!) < fd / 2) delete o.start;
  if (o["in"]! < fd / 2) delete o["in"];
  if (o.out! > c.duration - fd / 2) delete o.out;
  return o;
}

function itemType(it: _ItemClasses): string {
  return it instanceof CompItem ? "comp" : (it instanceof FolderItem ? "folder" : "footage");
}

function itemInfo(it: _ItemClasses): Obj {
  var o: Obj = { id: it.id, name: it.name, type: itemType(it) };
  if (it instanceof CompItem || it instanceof FootageItem) {
    if (it.width) { o.width = it.width; o.height = it.height; } // audio has no frame size
    o.duration = it.duration;
  }
  // footage frame rate (image sequences import at 30, whatever they were made at); stills have none
  if (it instanceof FootageItem && it.duration > 0 && it.frameRate > 0) o.fps = it.frameRate;
  // left out at the top level of the project
  if (it.parentFolder && it.parentFolder !== app.project.rootFolder) o.folder_id = it.parentFolder.id;
  return o;
}

// Short name for a property's value type.
function vt(p: Prop): string {
  var t = p.propertyValueType, V = PropertyValueType;
  if (t === V.OneD) return "1d"; if (t === V.TwoD) return "2d"; if (t === V.ThreeD) return "3d";
  if (t === V.COLOR) return "color"; if (t === V.TwoD_SPATIAL) return "2d_spatial"; if (t === V.ThreeD_SPATIAL) return "3d_spatial";
  if (t === V.SHAPE) return "shape"; if (t === V.TEXT_DOCUMENT) return "text"; if (t === V.NO_VALUE) return "none";
  if (t === V.MARKER) return "marker"; if (t === V.LAYER_INDEX) return "layer_index"; if (t === V.MASK_INDEX) return "mask_index";
  return "custom";
}

// A property's value at time as JSON (paths as shape specs), or undefined for types that do not serialize (markers, custom).
// pre: the value before any expression (keyframes or the static value).
function safeVal(p: Prop, time: number, pre?: boolean): any {
  var t = p.propertyValueType, V = PropertyValueType, v;
  try {
    if (t === V.TEXT_DOCUMENT) return p.value.text;
    if (t === V.SHAPE) return shapeToJson(p.valueAtTime(time, pre === true));
    if (t === V.OneD || t === V.TwoD || t === V.ThreeD || t === V.COLOR || t === V.TwoD_SPATIAL || t === V.ThreeD_SPATIAL || t === V.LAYER_INDEX || t === V.MASK_INDEX) {
      v = p.canVaryOverTime ? p.valueAtTime(time, pre === true) : p.value;
      return v instanceof Array ? copyArr(v) : v;
    }
  } catch (e) {}
  return undefined;
}

// Groups list_properties leaves out unless asked (all, or a group_path into them): the layer marker, and the shape
// "Material Options" groups (48 3D-only properties each, repeated in every shape group).
var WALK_SKIP: { [matchName: string]: number } = { "ADBE Marker": 1, "ADBE Vector Materials Group": 1 };
// 3D-only groups, listed for 3D layers only
var WALK_3D: { [matchName: string]: number } = { "ADBE Material Options Group": 1, "ADBE Extrsn Options Group": 1, "ADBE Plane Options Group": 1 };
var WALK_EXPR = 160; // longer expressions are cut (get_keyframes returns them whole)
// Every mesh layer carries the option groups of all six mesh types; only its own type's do anything.
var MESH_GROUP = /^ADBE (Cube|Sphere|Plane|Torus|Cone|Cylinder)(Mesh|Bevel)/;
var MESH_TYPES: { [name: string]: string } = { cube: "CUBE", sphere: "SPHERE", plane: "PLANE", cylinder: "CYLINDER", cone: "CONE", torus: "TORUS" };

// Is this match name one of a mesh layer's option groups for another mesh type?
function otherMeshGroup(m: string, layer: AVLayer): boolean {
  var hit = MESH_GROUP.exec(m);
  if (!hit || !isMesh(layer)) return false;
  return (ParametricMeshType as any)[hit[1].toUpperCase()] !== (layer as ParametricMeshLayer).parametricMeshType;
}

// Is any layer style turned on? (the Layer Styles group lists all nine styles' settings even when none is)
function stylesOn(g: PropertyGroup): boolean {
  var i;
  for (i = 1; i <= g.numProperties; i++) if (g.property(i).matchName !== "ADBE Blend Options Group" && safe(function () { return g.property(i!).enabled; }) === true) return true;
  return false;
}

// Should walk list p? Hidden splits (X/Y/Z position while not separated), 3D groups on 2D layers and unused layer
// styles are left out by default too.
// p: any property or group (walk lists both); "any" because the checks read members only one of them has.
function walkShows(p: any, layer: AVLayer): boolean {
  var m = p.matchName;
  if (WALK_SKIP[m]) return false;
  if (WALK_3D[m] && !safe(function () { return layer.threeDLayer; })) return false;
  if (m === "ADBE Layer Styles" && !stylesOn(p)) return false;
  // time remapping on a layer that has none on, and levels on a layer without sound, say nothing
  if (m === "ADBE Time Remapping" && !safe(function () { return layer.timeRemapEnabled; })) return false;
  if (m === "ADBE Audio Group" && !safe(function () { return layer.hasAudio; })) return false;
  if (otherMeshGroup(m, layer)) return false;
  if (/^ADBE Position_\d$/.test(m) && !safe(function () { return p.propertyGroup(1).property("ADBE Position").dimensionsSeparated; })) return false;
  if (p.propertyType !== PropertyType.PROPERTY && p.numProperties === 0) return false;
  return true;
}

// The selected item's name when p is a dropdown, else null. valueText (After Effects 26.0+) throws on a property with
// no menu, and is the only test that works: a native effect's dropdown says isDropdownEffect false.
function dropdownName(p: any): string | null {
  var s = safe(function () { return p.valueText; });
  return typeof s === "string" && s.length > 0 ? s : null;
}

// One property as list_properties shows it: a row with a value_type (no type field); num_keys only when it is animated.
function propRow(p: any, time: number, all?: boolean | "", index?: number): Obj {
  var node: Obj = { name: p.name, match_name: p.matchName }, v, dn;
  if (index) node.index = index;
  node.value_type = vt(p); if (p.numKeys) node.num_keys = p.numKeys;
  if (p.canSetExpression && p.expressionEnabled) node.expression = all || p.expression.length <= WALK_EXPR ? p.expression : p.expression.substr(0, 120) + " [cut: " + p.expression.length + " chars, get_keyframes has it all]";
  v = safeVal(p, time); if (v !== undefined) node.value = v;
  if (p.propertyValueType === PropertyValueType.OneD) {
    dn = dropdownName(p);
    if (dn !== null) { node.value_name = dn; if (all) node.options = dropdownItems(p.propertyParameters); }
  }
  return node;
}

// Walk a property group down to maxDepth (list_properties). Groups have type group | indexed_group. Children of an
// indexed group carry their index (paths address them by it); others are addressed by match name. Empty groups and
// the WALK_SKIP groups are left out unless all is set.
// all: truthy to list everything (list_properties passes "" for an empty group_path)
function walk(g: PropertyGroup, depth: number, maxDepth: number, time: number, all?: boolean | ""): Obj[] {
  var out: Obj[] = [], i, p: any, node: Obj, indexed = g.propertyType === PropertyType.INDEXED_GROUP;
  for (i = 1; i <= g.numProperties; i++) {
    p = g.property(i);
    // a child the scripting API can't read (After Effects (Beta) 27.1's UXP API: the mesh material group is an empty
    // MaterialAssignmentPropertyGroup proxy, with no name, match name or children) is left out
    if (!p || typeof p.propertyGroup !== "function") continue;
    if (!all && !walkShows(p, layerOf(p))) continue;
    if (p.propertyType === PropertyType.PROPERTY) node = propRow(p, time, all, indexed ? i : 0);
    else {
      node = { name: p.name, match_name: p.matchName };
      if (indexed) node.index = i;
      node.type = p.propertyType === PropertyType.INDEXED_GROUP ? "indexed_group" : "group";
      if (depth < maxDepth) node.children = walk(p, depth + 1, maxDepth, time, all); else node.num_children = p.numProperties;
    }
    out.push(node);
  }
  return out;
}

function maskModeName(mode: MaskMode): string { var k; for (k in MASKMODES) { if (MASKMODES.hasOwnProperty(k) && (MaskMode as any)[MASKMODES[k]] === mode) return k; } return "unknown"; }
function matteTypeName(t: TrackMatteType): string { var k; for (k in MATTES) { if (MATTES.hasOwnProperty(k) && (TrackMatteType as any)[MATTES[k]] === t) return k; } return "none"; }
