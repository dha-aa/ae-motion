// Read-only commands: project, comp, layer, property tree, keyframes, effects. (src/tools/inspect.ts)

// Project items in panel order. On big projects, name / type narrow the list and limit / offset page it (the same
// fields as get_comp: matched and next_offset only when not everything was returned). The comps on the page include
// their layers (as in get_comp's list) unless the page holds too many, so a model can go straight from here to the
// layer it needs (get_project, get_comp, get_layer was the usual start: two turns more). A page too big for one reply
// (26 comps of 10 layers) first leaves out the layers, then ends early: it is the first call every client makes, and
// an error there cost a turn.
var PROJECT_LAYERS_MAX = 300;
// A comp with more layers than this (captions, say) gives only their number, unless it is the only comp on the page:
// one such comp used to fill most of the reply, or push every other comp's layers out of it.
var PROJECT_COMP_LAYERS_MAX = 100;
// What one get_project or get_comp reply holds, in characters: under the server's 25,000 limit, with room for the
// counts here and the update and guide notes the server adds.
var LIST_ROOM = 23500;
C.get_project = function (a?: Args["get_project"]) {
  var p = app.project, page: _ItemClasses[] = [], items: Obj[] = [], i, j, it, ai = p.activeItem, o: Obj, info: Obj, n = 0, q, lim, off, total = 0, comps = 0, big: boolean[] = [], withLayers, room, lists: Obj[][] = [];
  a = a || {};
  q = a.name ? String(a.name).toLowerCase() : ""; lim = a.limit || 200; off = a.offset || 0;
  for (i = 1; i <= p.numItems; i++) {
    it = p.item(i);
    if (q && it.name.toLowerCase().indexOf(q) === -1) continue;
    if (a.type && itemType(it) !== a.type) continue;
    if (n++ < off || page.length >= lim) continue;
    page.push(it);
    if (it instanceof CompItem) comps++;
  }
  for (i = 0; i < page.length; i++) {
    it = page[i];
    big[i] = it instanceof CompItem && comps > 1 && it.numLayers > PROJECT_COMP_LAYERS_MAX;
    if (it instanceof CompItem && !big[i]) total += it.numLayers;
  }
  o = {
    ae_version: app.version, project_path: p.file ? p.file.fsName : null, active_comp_id: (ai instanceof CompItem) ? ai.id : null,
    num_items: p.numItems, items: items, layers_listed: false
  };
  room = LIST_ROOM - jsonSize(o);
  for (i = 0; i < page.length; i++) {
    info = itemInfo(page[i]);
    if (big[i]) { info.num_layers = (page[i] as CompItem).numLayers; info.layers_listed = false; }
    room -= jsonSize(info) + 1;
    if (room < 0 && items.length) break; // always at least one item, so paging moves on
    items.push(info);
  }
  // all the other comps' layers or none, so layers_listed holds for the whole page
  withLayers = total <= PROJECT_LAYERS_MAX && items.length === page.length;
  for (i = 0; withLayers && i < items.length; i++) {
    it = page[i]; lists[i] = [];
    if (!(it instanceof CompItem) || big[i]) continue;
    room -= 12; // "layers":[],
    for (j = 1; j <= it.numLayers && room >= 0; j++) { info = layerBrief(it.layer(j) as AVLayer, it); room -= jsonSize(info) + 1; lists[i].push(info); }
    if (room < 0) withLayers = false;
  }
  for (i = 0; withLayers && i < items.length; i++) { if (page[i] instanceof CompItem && !big[i]) items[i].layers = lists[i]; }
  o.layers_listed = withLayers;
  if (n !== items.length) { o.matched = n; if (off + items.length < n) o.next_offset = off + items.length; }
  return o;
};

// Backs the ae://selection resource (not a tool).
C.get_selection = function () {
  var ai = app.project.activeItem, out = [], i;
  if (!(ai instanceof CompItem)) return { comp_id: null, layers: [] };
  for (i = 0; i < ai.selectedLayers.length; i++) out.push(layerInfo(ai.selectedLayers[i] as AVLayer));
  return { comp_id: ai.id, layers: out };
};

// A comp and its layers (top of the stack first). On big comps, name / kind / at narrow the list and limit / offset
// page it; kinds counts every layer by kind. A page ends early when the reply is full, whatever limit asks for.
C.get_comp = function (a: Args["get_comp"]) {
  need(a, ["comp_id"]);
  var c = getComp(a.comp_id), o = compInfo(c, false), q = a.name ? String(a.name).toLowerCase() : "", lim = a.limit || 150, off = a.offset || 0,
    rows: LayerJson[] = [], kinds: { [kind: string]: number } = {}, i, l, k, n = 0, row, room = LIST_ROOM - jsonSize(o), full = false;
  for (i = 1; i <= c.numLayers; i++) {
    l = c.layer(i); k = layerKind(l); kinds[k] = (kinds[k] || 0) + 1;
    if (q && l.name.toLowerCase().indexOf(q) === -1) continue;
    if (a.kind && k !== a.kind) continue;
    if (has(a, "at") && (a.at < inOf(l) - 1e-6 || a.at >= outOf(l) - 1e-6)) continue;
    if (n++ < off || full || rows.length >= lim) continue;
    row = layerBrief(l as AVLayer, c); room -= jsonSize(row) + 1;
    if (room < 0 && rows.length) { full = true; continue; } // always at least one layer; the rest are only counted
    rows.push(row);
  }
  o.layers = rows;
  if (c.numLayers > 20) o.kinds = kinds;
  if (n !== rows.length) { o.matched = n; if (off + rows.length < n) o.next_offset = off + rows.length; }
  return o;
};

C.get_layer = function (a: Args["get_layer"]) {
  var many = has(a, "layer_ids"), out = [], i;
  if (many === has(a, "layer_id")) fail("BAD_ARGS", "Pass layer_id or layer_ids (not both)", "layer_ids reads several layers in one call");
  if (!many) return layerDetail(getLayer(a.layer_id!), a.time || 0);
  if (!(a.layer_ids instanceof Array) || a.layer_ids.length === 0) fail("BAD_ARGS", "layer_ids must list at least one layer");
  for (i = 0; i < a.layer_ids.length; i++) out.push(layerDetail(getLayer(a.layer_ids[i]), a.time || 0));
  return { layers: out };
};

var DETAIL_LISTS = ["expressions", "effects", "masks", "num_markers", "track_matte", "bounds"];

function layerDetail(l: AVLayer, time: number): Obj {
  var o: Obj = layerInfo(l), names = ["anchor", "position", "scale", "rotation", "opacity"], i, p, v, fx, eff;
  o.transform = {}; o.expressions = []; // what a layer has none of is left out at the end
  for (i = 0; i < names.length; i++) {
    try {
      p = resolvePath(l, names[i]); v = safeVal(p, time);
      if (v !== undefined) o.transform[names[i]] = v;
      if (p.expressionEnabled) o.expressions.push(names[i]);
    } catch (e1) {}
  }
  if (o.kind === "text") o.text = safe(function () {
    var d = l.property("ADBE Text Properties").property("ADBE Text Document");
    return (d.numKeys ? d.valueAtTime(time, false) : d.value).text;
  });
  o.effects = []; fx = l.property("ADBE Effect Parade");
  if (fx) for (i = 1; i <= fx.numProperties; i++) { eff = fx.property(i); o.effects.push({ index: i, name: eff.name, match_name: eff.matchName, enabled: eff.enabled }); }
  o.num_markers = safe(function () { return l.property("ADBE Marker").numKeys; });
  o.masks = safe(function () {
    var ms = l.property("ADBE Mask Parade"), out: Obj[] = [], k, m;
    if (!ms) return out;
    for (k = 1; k <= ms.numProperties; k++) { m = ms.property(k); out.push({ index: k, name: m.name, mode: maskModeName(m.maskMode), inverted: m.inverted, locked: m.locked }); }
    return out;
  });
  o.bounds = safe(function () {
    var r = contentRect(l, time);
    return r ? { content: r, comp: compBounds(l, time) } : null;
  });
  o.track_matte = safe(function () {
    if (!l.hasTrackMatte) return null;
    return { type: matteTypeName(l.trackMatteType), matte_layer_id: safe(function () { return l.trackMatteLayer!.id; }) };
  });
  for (i = 0; i < DETAIL_LISTS.length; i++) { v = o[DETAIL_LISTS[i]]; if (!v || v.length === 0) delete o[DETAIL_LISTS[i]]; }
  return o;
}

C.list_properties = function (a: Args["list_properties"]) {
  need(a, ["layer_id"]);
  var l = getLayer(a.layer_id), root: PropertyGroup = l, maxDepth = a.depth === undefined ? 3 : a.depth;
  if (a.group_path) root = resolvePath<PropertyGroup>(l, a.group_path);
  // a path to one property (scale, a slider) is that property's own row; it used to be an empty list
  if ((root as any).propertyType === PropertyType.PROPERTY) return { properties: [propRow(root, a.time || 0, a.all === true)] };
  // a group_path straight into a skipped group (e.g. Material Options) lists it
  return { properties: walk(root, 1, maxDepth, a.time || 0, a.all === true || (a.group_path && WALK_SKIP[root.matchName] === 1)) };
};

// The length of v as the server will send it (compact JSON, numbers at 6 significant digits), a little over.
function jsonSize(v: any): number {
  var n = 2, i, k;
  if (v === null || v === undefined) return 4;
  if (typeof v === "number") return String(v % 1 === 0 ? v : Number(v.toPrecision(6))).length;
  if (typeof v === "string") return v.length + 2 + (v.split(/["\\\n\r\t]/).length - 1); // each of these takes two characters
  if (typeof v === "boolean") return v ? 4 : 5;
  if (v instanceof Array) { for (i = 0; i < v.length; i++) n += jsonSize(v[i]) + 1; return n; }
  for (k in v) { if (v.hasOwnProperty(k) && v[k] !== undefined) n += k.length + 4 + jsonSize(v[k]); }
  return n;
}

// What one get_keyframes reply holds of keys (and its expression), in characters: under the server's 25,000 limit.
var KEYS_ROOM = 24000;
// The longest expression sent (on the first page only): one longer is cut, so the keys can still be read.
var EXPR_SENT = 12000;

// Every key in one reply when they fit, which is the usual case; otherwise as many as fit, with next_offset for the
// rest. Sending them all whatever their size passed the response limit (a sampled 3D camera path from about 150
// keys) and nothing could read them; a fixed page size made short keys take several calls for no reason.
C.get_keyframes = function (a: Args["get_keyframes"]) {
  need(a, ["layer_id", "path"]);
  var l = getLayer(a.layer_id), p = resolvePath(l, a.path), out: KeyInfo[] = [], i, n, v, res: Obj, lim = a.limit || 1e9, off = a.offset || 0, ex: string | null, room, k, full;
  if (p.propertyType !== PropertyType.PROPERTY) fail("BAD_ARGS", "path must point to a property, not a group", "Use list_properties");
  n = p.numKeys;
  ex = (p.canSetExpression && p.expressionEnabled) ? p.expression : null;
  full = ex ? ex.length : 0;
  // the expression goes with the first page only (it is the same on every page), cut when it would crowd out the keys
  if (off > 0) ex = null;
  else if (ex && ex.length > EXPR_SENT) ex = ex.substring(0, EXPR_SENT);
  room = KEYS_ROOM - (ex ? Math.round(ex.length * 1.1) : 0);
  for (i = off + 1; i <= n && out.length < lim; i++) {
    k = keyInfo(p, i); room -= jsonSize(k) + 1;
    if (room < 0 && out.length) break; // always at least one key, so paging moves on
    out.push(k);
  }
  res = { num_keys: n };
  if (off + out.length < n) res.next_offset = off + out.length;
  if (n === 0) { v = safeVal(p, 0, true); if (v !== undefined) res.value = v; } // unanimated: its value, before any expression
  res.keys = out;
  if (off === 0) res.expression = ex;
  if (ex && full > ex.length) res.expression_cut = full; // its full length (list_properties all: true shows it whole)
  return res;
};

C.find_effects = function (a: Args["find_effects"]) {
  var qs = String(a.query || "").toLowerCase(), out = [], lim = a.limit || 50, off = a.offset || 0, n = 0, i, e, o: Obj,
    all = app.effects; // once: After Effects builds the whole list anew each time (4.5 s and more in the loop, 10 ms here)
  for (i = 0; i < all.length; i++) {
    e = all[i];
    if ((e.displayName + " " + e.matchName + " " + e.category).toLowerCase().indexOf(qs) === -1) continue;
    if (n++ < off || out.length >= lim) continue;
    out.push({ display_name: e.displayName, match_name: e.matchName, category: e.category });
  }
  // as get_comp: matched and next_offset only when not everything was returned
  o = { effects: out };
  if (n !== out.length) { o.matched = n; if (off + out.length < n) o.next_offset = off + out.length; }
  return o;
};
