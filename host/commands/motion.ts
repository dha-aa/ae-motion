// Motion vocabulary: entrance and exit moves with spring physics, per-unit text reveals, shape transitions, and a
// review that flags what makes animation look amateur. (src/tools/motion.ts)
//
// Springs and reveals are expressions whose values are pure functions of time (closed-form step responses over a
// key interval), so they scrub, render and preview the same everywhere. Line 1 marks them: // ae-motion spring,
// // ae-motion reveal.

/** One part of a move: [property, axis, rest value -> off-state value, fraction of the duration, springs?]. */
type MovePart = [string, string, (v: any) => any, number, boolean];
/** A keyframe segment review_motion looks at (or a text reveal's span). */
type Seg = { p: Prop; k: number; t0: number; t1: number; linear: boolean; sampled: boolean; spring: boolean; reveal?: boolean };
/** A camera's view: position, forward / right / down axes and zoom. */
type CamView = { P: Vec; f: Vec; r: Vec; d: Vec; zoom: number };
/** A layer's box on screen, and whether it is 3D and how far along the view. */
type ScreenBox = { x0: number; y0: number; x1: number; y1: number; three: boolean; z: number };
/** A layer the scene checks look at, with what they need of it read once (each read is a call into After Effects, and
 * the checks compare every layer with every other): id, name, stack index, in / out, the time it is judged at, and
 * whether it could hide what is behind it (hides: unset until first asked). */
type SceneItem = { l: AVLayer; kind: string; t: number; id: number; name: string; index: number; i0: number; o0: number; hides?: boolean };

var REVEAL_TAG = "// ae-motion reveal";
var MOVES: { [move: string]: number } = { fade: 1, pop: 1, grow: 1, slide: 1, drop: 1, spin: 1, push: 1, drift: 1 };
// Moves that keep a layer alive through a hold instead of bringing it in or out: a slow scale push-in, or a slow
// float in a direction. They start where the layer's animation ends and run to its out point unless told otherwise.
var CONTINUOUS: { [move: string]: number } = { push: 1, drift: 1 };
var MOVE_STYLES: { [style: string]: number } = { snappy: 1, smooth: 1, spring: 1, bounce: 1, linear: 1 };

// One side of a key: "linear", or bezier with speed 0 and the given influence.
function keySide(p: Prop, idx: number, side: string, influence: number | null): void {
  var dims = p.isSpatial ? 1 : (p.value instanceof Array ? p.value.length : 1), inE: KeyframeEase[] = p.keyInTemporalEase(idx), outE: KeyframeEase[] = p.keyOutTemporalEase(idx),
    inT = p.keyInInterpolationType(idx), outT = p.keyOutInterpolationType(idx), e: KeyframeEase[] = [], d, B = KeyframeInterpolationType.BEZIER, L = KeyframeInterpolationType.LINEAR;
  if (influence !== null) {
    for (d = 0; d < dims; d++) e.push(new KeyframeEase(0, influence));
    if (side === "in") inE = e; else outE = e;
    p.setTemporalEaseAtKey(idx, inE as [KeyframeEase], outE as [KeyframeEase]); // switches the key to bezier: set the interpolation types after
  }
  if (side === "in") inT = influence === null ? L : B; else outT = influence === null ? L : B;
  p.setInterpolationTypeAtKey(idx, inT, outT);
}

// Curve of the segment from key i0 to key i1. Entrances decelerate (snappy: fast start, long settle), exits
// accelerate, smooth eases both ends. Springs keep linear keys: the expression shapes the motion.
function shapeSegment(p: Prop, i0: number, i1: number, curve: string): void {
  var c = ({ snappy: [null, 85], smooth: [70, 70], accelerate: [85, null], linear: [null, null] } as { [curve: string]: (number | null)[] })[curve] || [70, 70];
  keySide(p, i0, "out", c[0]);
  keySide(p, i1, "in", c[1]);
}

// The property a move animates; position is split into x / y when its dimensions are separated.
function moveProp(l: AVLayer, what: string, axis: string): Prop {
  var pos;
  if (what !== "position") return tp(l, ({ scale: "ADBE Scale", rotation: "ADBE Rotate Z", opacity: "ADBE Opacity" } as { [what: string]: string })[what]);
  pos = tp(l, "ADBE Position");
  if (pos.dimensionsSeparated) return tp(l, axis === "y" ? "ADBE Position_1" : "ADBE Position_0");
  return pos;
}

// What a move changes: [property, axis, function(rest value) -> off-state value, fraction of the duration, springs?]
function movePlan(l: AVLayer, move: string, dir: string, dist: number): MovePart[] {
  var dx = dir === "left" ? -dist : (dir === "right" ? dist : 0), dy = dir === "up" ? -dist : (dir === "down" ? dist : 0), sep, out: MovePart[] = [];
  function scaled(f: number) { return function (v: number[]) { var o: number[] = [], i; for (i = 0; i < v.length; i++) o.push(v[i] * f); return o; }; }
  function zero() { return 0; }
  // the off-state sits behind the direction of travel: moving up, the layer comes from below
  function offset(v: number[]) { var o = copyArr(v); o[0] -= dx; o[1] -= dy; return o; }
  if (move === "fade") out.push(["opacity", "", zero, 1, false]);
  if (move === "pop" || move === "spin") { out.push(["scale", "", scaled(0), 1, true]); out.push(["opacity", "", zero, 0.35, false]); }
  if (move === "spin") out.push(["rotation", "", function (v) { return v - 90; }, 1, true]);
  if (move === "grow") { out.push(["scale", "", scaled(0.8), 1, true]); out.push(["opacity", "", zero, 0.6, false]); }
  if (move === "slide" || move === "drop") {
    sep = tp(l, "ADBE Position").dimensionsSeparated;
    if (sep) {
      if (dx) out.push(["position", "x", function (v) { return v - dx; }, 1, true]);
      if (dy) out.push(["position", "y", function (v) { return v - dy; }, 1, true]);
    } else out.push(["position", "", offset, 1, true]);
    out.push(["opacity", "", zero, move === "drop" ? 0.25 : 0.5, false]);
  }
  return out;
}

// Key one part of a move between t0 and t1 (rest -> off for exits, off -> rest for entrances), replacing keys
// inside that span.
function keyMove(p: Prop, part: MovePart, t0: number, t1: number, phase: string, curve: string): void {
  var tRest = phase === "in" ? t1 : t0, rest = p.valueAtTime(tRest, true), off = part[2](rest), ta = t0, tb, a, b, i0, i1;
  tb = phase === "in" ? t0 + (t1 - t0) * part[3] : t1;
  if (phase === "out") ta = t1 - (t1 - t0) * part[3];
  a = phase === "in" ? off : rest; b = phase === "in" ? rest : off;
  clearKeysBetween(p, ta, tb);
  p.setValueAtTime(ta, a); p.setValueAtTime(tb, b);
  i0 = p.nearestKeyIndex(ta); i1 = p.nearestKeyIndex(tb);
  if (SPRINGS[curve] && part[4] && phase === "in") { shapeSegment(p, i0, i1, "linear"); addSpring(p, ta, curve); }
  else shapeSegment(p, i0, i1, SPRINGS[curve] ? (phase === "in" ? "snappy" : "accelerate") : curve);
}

// The last transform key of a layer (where its entrance has landed), or its in point when nothing is keyed.
function lastTransformKey(l: AVLayer): number {
  var names = ["ADBE Position", "ADBE Scale", "ADBE Rotate Z", "ADBE Opacity"], t = inOf(l), i: number, p;
  for (i = 0; i < names.length; i++) { p = safe(function () { return tp(l, names[i]); }); if (p && p.numKeys) t = Math.max(t, p.keyTime(p.numKeys)); }
  return t;
}

// Key one property from its value at t0 to target(value) at t1 with a gentle ease at both ends. A key already at t0
// (an entrance landing) is kept with its incoming ease: only the segment after it is shaped. Keys inside (t0, t1] go.
function keyContinuous(p: Prop, t0: number, t1: number, target: (v: any) => any, curve: string, fd: number): void {
  var rest = p.valueAtTime(t0, true), i0, i1, k, lin = KeyframeInterpolationType.LINEAR;
  for (k = p.numKeys; k >= 1; k--) if (p.keyTime(k) > t0 + fd / 2 && p.keyTime(k) <= t1 + EPS) p.removeKey(k);
  if (!p.numKeys || Math.abs(p.keyTime(p.nearestKeyIndex(t0)) - t0) > fd / 2) p.setValueAtTime(t0, rest);
  p.setValueAtTime(t1, target(rest));
  i0 = p.nearestKeyIndex(t0); i1 = p.nearestKeyIndex(t1);
  if (curve === "linear") { p.setInterpolationTypeAtKey(i0, p.keyInInterpolationType(i0), lin); p.setInterpolationTypeAtKey(i1, lin, p.keyOutInterpolationType(i1)); }
  else { keySide(p, i0, "out", 45); keySide(p, i1, "in", 45); }
}

// Nothing after the comp's end shows, and a layer made there is broken (its out point falls before its in point).
function needInside(c: CompItem, t: number, what: string): void {
  if (t >= c.duration - EPS) fail("BAD_ARGS", "The " + what + " would start at " + t + " s, past the comp's end (" + c.duration + " s)", "Pass an earlier time, or lengthen the comp first (set_comp duration)");
}

C.animate = function (a: Args["animate"]) {
  need(a, ["layer_ids", "move"]);
  var ls = pickLayers(a.layer_ids), c = sameComp(ls), phase = a.phase || "in", move = a.move, i, j, l, plan, t0, dur, curve, list: { l: AVLayer; plan: MovePart[]; t0: number }[] = [], p, out: Obj[] = [], order;
  if (!MOVES[move]) fail("BAD_ARGS", "move must be fade, pop, grow, slide, drop, spin, push or drift");
  if (CONTINUOUS[move]) return animateContinuous(a, ls, c);
  if (phase !== "in" && phase !== "out") fail("BAD_ARGS", "phase must be in or out");
  curve = a.style || (move === "pop" || move === "spin" ? "spring" : (move === "drop" ? "bounce" : (phase === "in" ? "snappy" : "accelerate")));
  if (!MOVE_STYLES[curve] && curve !== "accelerate") fail("BAD_ARGS", "style must be snappy, smooth, spring, bounce or linear");
  dur = has(a, "duration") ? a.duration : (phase === "in" ? 0.6 : 0.4);
  if (!(dur > 0)) fail("BAD_ARGS", "duration must be above 0");
  assertUnlocked(ls);
  order = copyArr(ls); if (a.order === "reverse") order.reverse();
  // check every property before changing anything: another expression on it would fight the keys
  for (i = 0; i < order.length; i++) {
    l = order[i];
    if (l instanceof CameraLayer || l instanceof LightLayer || !l.property("ADBE Transform Group")) fail("BAD_ARGS", "Layer " + l.id + " (" + l.name + ") has no scale or opacity to animate", "For cameras use camera_move; for lights set_light");
    plan = movePlan(l, move, a.direction || (move === "drop" ? "down" : "up"), has(a, "distance") ? a.distance : (move === "drop" ? c.height * 0.25 : c.height * 0.08));
    for (j = 0; j < plan.length; j++) {
      p = moveProp(l, plan[j][0], plan[j][1]);
      if (springList(p) === null) fail("BAD_ARGS", "Layer " + l.id + ": " + p.name + " has an expression", "Clear it with set_expression and an empty expression");
    }
    t0 = has(a, "time") ? a.time : (phase === "in" ? inOf(l) : outOf(l) - dur);
    t0 = snapT(c, t0 + i * (a.stagger || 0));
    if (t0 < 0) fail("BAD_ARGS", "The move would start before 0 s", "Pass a later time or a shorter duration");
    needInside(c, t0, "move");
    list.push({ l: l, plan: plan, t0: t0 });
  }
  for (i = 0; i < list.length; i++) {
    for (j = 0; j < list[i].plan.length; j++) {
      p = moveProp(list[i].l, list[i].plan[j][0], list[i].plan[j][1]); keepProp(p);
      keyMove(p, list[i].plan[j], list[i].t0, snapT(c, list[i].t0 + dur), phase, curve);
    }
    out.push({ id: list[i].l.id, start: list[i].t0, end: snapT(c, list[i].t0 + dur) });
  }
  return { move: move, phase: phase, style: curve, layers: out };
};

// push / drift: from where each layer's animation lands (or time) to its out point (or time + duration).
function animateContinuous(a: Args["animate"], ls: AVLayer[], c: CompItem): Obj {
  var fd = c.frameDuration, curve = a.style || "smooth", amt = (has(a, "amount") ? a.amount : 4) / 100,
    dir = a.direction || "up", dist = has(a, "distance") ? a.distance : Math.round(c.height * 0.02),
    dx = dir === "left" ? -dist : (dir === "right" ? dist : 0), dy = dir === "up" ? -dist : (dir === "down" ? dist : 0),
    out: Obj[] = [], order = copyArr(ls), i, l, t0, t1, p;
  if (curve !== "smooth" && curve !== "linear") fail("BAD_ARGS", "push and drift take style smooth (default) or linear");
  assertUnlocked(ls);
  if (a.order === "reverse") order.reverse();
  for (i = 0; i < order.length; i++) {
    l = order[i];
    t0 = snapT(c, (has(a, "time") ? a.time : lastTransformKey(l)) + i * (a.stagger || 0));
    t1 = snapT(c, has(a, "duration") ? t0 + a.duration : outOf(l) - fd);
    if (t1 - t0 < 0.25) fail("BAD_ARGS", "Layer " + l.id + ": less than 0.25 s left for the " + a.move + " (from " + t0 + " s)", "Pass time and duration");
    if (a.move === "push") {
      p = tp(l, "ADBE Scale");
      if (springList(p) === null) fail("BAD_ARGS", "Layer " + l.id + ": Scale has an expression", "Clear it with set_expression and an empty expression, or pick another move");
      keyContinuous(p, t0, t1, function (v: number[]) { var o: number[] = [], k; for (k = 0; k < v.length; k++) o.push(v[k] * (1 + amt)); return o; }, curve, fd);
    } else {
      p = tp(l, "ADBE Position");
      if (p.dimensionsSeparated) {
        if (dx) keyContinuous(tp(l, "ADBE Position_0"), t0, t1, function (v: number) { return v + dx; }, curve, fd);
        if (dy) keyContinuous(tp(l, "ADBE Position_1"), t0, t1, function (v: number) { return v + dy; }, curve, fd);
      } else {
        if (springList(p) === null) fail("BAD_ARGS", "Layer " + l.id + ": Position has an expression", "Clear it with set_expression and an empty expression, or pick another move");
        keyContinuous(p, t0, t1, function (v: number[]) { var o = copyArr(v); o[0] += dx; o[1] += dy; return o; }, curve, fd);
      }
    }
    out.push({ id: l.id, start: t0, end: t1 });
  }
  return { move: a.move, phase: "hold", style: curve, layers: out };
}

// ---------- text reveals ----------

var REVEAL_BASED: { [by: string]: number } = { chars: 1, words: 3, lines: 4 };
// The curve u (0-1) -> e (0-1) as expression code.
var REVEAL_CURVES: { [curve: string]: string } = {
  linear: "u",
  smooth: "u<.5?4*u*u*u:1-Math.pow(-2*u+2,3)/2",
  snappy: "(1-Math.pow(2,-10*u))/(1-Math.pow(2,-10))",
  accelerate: "u*u*u",
  spring: "(1-Math.exp(-6*u)*Math.cos(9.42*u))/(1-Math.exp(-6)*Math.cos(9.42))",
  bounce: "1-Math.abs(Math.exp(-5*u)*Math.cos(14.137*u))"
};
var REVEAL_ORDERS: { [order: string]: number } = { forward: 0, reverse: 1, center: 2, random: 3 };

// The Amount expression of a reveal's expression selector: 100 = the animator's off state, 0 = at rest.
function revealExpr(t0: number, d: number, st: number, out: boolean, ord: number, curve: string, k: number): string {
  return REVEAL_TAG + "\nvar t0=" + t0 + ",d=" + d + ",st=" + st + ",o=" + ord + ",k=" + k + ";\n" +
    "var i=textIndex-1,n=textTotal;\n" +
    "if(o==1)i=n-1-i;else if(o==2)i=Math.abs(i-(n-1)/2);else if(o==3){var r=Math.sin((i+1)*12.9898)*43758.5453;i=Math.floor((r-Math.floor(r))*n);}\n" +
    "var u=d>0?Math.min(Math.max((time-t0-i*st)/d,0),1):(time>=t0+i*st?1:0);\n" +
    "var e=" + REVEAL_CURVES[curve] + ";\n" + (out ? "100*e" : "100*(1-e)");
}

// How many units a reveal staggers over (textTotal's count for the chosen basis).
function unitCount(txt: string, by: string): number {
  var parts, n = 0, i;
  if (by === "chars") return txt.length;
  parts = txt.split(by === "lines" ? /[\r\n]+/ : /\s+/);
  for (i = 0; i < parts.length; i++) if (parts[i] !== "") n++;
  return n;
}

C.text_reveal = function (a: Args["text_reveal"]) {
  need(a, ["layer_id"]);
  var l = getLayer(a.layer_id), c = l.containingComp, style = a.style || "rise", by = a.by || "chars", phase = a.phase || "in",
    curve = a.ease || (style === "pop" ? "spring" : (phase === "in" ? "snappy" : "accelerate")), d, st, t0, n, an: any, props, sel: any, dist, r, m, pad, ms, amount, end;
  if (!(l instanceof TextLayer)) fail("BAD_ARGS", "Layer " + l.id + " is not a text layer", "text_reveal works on text layers; animate moves any layer");
  if (!REVEAL_BASED[by]) fail("BAD_ARGS", "by must be chars, words or lines");
  if (!REVEAL_CURVES[curve]) fail("BAD_ARGS", "ease must be snappy, smooth, spring, bounce or linear");
  if (" rise drop fade pop blur typewriter ".indexOf(" " + style + " ") === -1) fail("BAD_ARGS", "style must be rise, drop, fade, pop, blur or typewriter");
  if (!has(REVEAL_ORDERS, a.order || "forward")) fail("BAD_ARGS", "order must be forward, reverse, center or random");
  d = style === "typewriter" ? 0 : (has(a, "duration") ? a.duration : 0.5);
  st = has(a, "stagger") ? a.stagger : (style === "typewriter" ? 0.05 : { chars: 0.03, words: 0.08, lines: 0.15 }[by]);
  n = unitCount(l.property("ADBE Text Properties").property("ADBE Text Document").value.text, by);
  t0 = has(a, "time") ? a.time : (phase === "in" ? inOf(l) : outOf(l) - d - Math.max(0, n - 1) * st);
  if (t0 < 0) fail("BAD_ARGS", "The reveal would start before 0 s", "Pass a later time, or a shorter duration or stagger");
  needInside(c, t0, "reveal");
  dist = has(a, "distance") ? a.distance : Math.round(c.height * 0.05);
  an = l.property("ADBE Text Properties").property("ADBE Text Animators").addProperty("ADBE Text Animator");
  onFail(function () { an.remove(); });
  an.name = "Reveal (" + style + ")";
  props = an.property("ADBE Text Animator Properties");
  props.addProperty("ADBE Text Opacity").setValue(0);
  if (style === "rise" || style === "drop") props.addProperty("ADBE Text Position 3D").setValue([0, style === "rise" ? dist : -dist, 0]);
  if (style === "pop") props.addProperty("ADBE Text Scale 3D").setValue([0, 0, 0]);
  if (style === "blur") props.addProperty("ADBE Text Blur").setValue([24, 24]);
  sel = an.property("ADBE Text Selectors").addProperty("ADBE Text Expressible Selector");
  safe(function () { sel.property("ADBE Text Range Type2").setValue(REVEAL_BASED[by]); });
  amount = sel.property("ADBE Text Expressible Amount");
  amount.expression = revealExpr(Math.round(t0 * 1e4) / 1e4, d, st, phase === "out", REVEAL_ORDERS[a.order || "forward"], curve, n);
  if (amount.expressionError) fail("AE_ERROR", "After Effects rejected the reveal expression: " + amount.expressionError, "Use animate on the whole layer instead");
  end = t0 + d + Math.max(0, n - 1) * st;
  // a mask along the text's baseline (rise) or cap line (drop) so letters slide out from behind a line
  if (a.mask && (style === "rise" || style === "drop")) {
    r = l.sourceRectAtTime(phase === "in" ? end : t0, false); pad = Math.max(r.height, dist) * 1.5;
    m = l.property("ADBE Mask Parade").addProperty("ADBE Mask Atom"); m.name = "Reveal line";
    ms = style === "rise" ? [r.top - pad, r.top + r.height + r.height * 0.12] : [r.top - r.height * 0.05, r.top + r.height + pad];
    m.property("ADBE Mask Shape").setValue(boxShape("rect", r.left + r.width / 2, (ms[0] + ms[1]) / 2, r.width + pad * 2, ms[1] - ms[0]));
  }
  return { layer: layerRef(l), animator: an.propertyIndex, units: n, start: t0, end: Math.round(end * 1e4) / 1e4 };
};

// ---------- transitions ----------

function fdHalf(c: CompItem): number { return c.frameDuration / 2; }

// A full-frame color move that covers the frame at time (cut the scenes there) and clears it again by
// time + duration/2: a wipe or staggered bars travelling across, or an iris circle that grows to a disc and then
// opens from its centre (a ring whose stroke shrinks).
C.transition = function (a: Args["transition"]) {
  need(a, ["comp_id", "time"]);
  var c = getComp(a.comp_id), type = a.type || "wipe", d = has(a, "duration") ? a.duration : 0.8, col = a.color || [0.05, 0.05, 0.06], dir = a.direction || "right",
    W = c.width, H = c.height, ts = snapT(c, a.time - d / 2), tm = snapT(c, a.time), te = snapT(c, a.time + d / 2), l, n, i, horiz, grp: any, pos, st, R, cx, cy, sz: any, sw, g, k;
  if (" wipe bars iris ".indexOf(" " + type + " ") === -1) fail("BAD_ARGS", "type must be wipe, bars or iris");
  if (" left right up down ".indexOf(" " + dir + " ") === -1) fail("BAD_ARGS", "direction must be left, right, up or down");
  if (ts < 0) fail("BAD_ARGS", "The transition would start before 0 s", "Use a later time or a shorter duration");
  needInside(c, a.time, "transition");
  l = c.layers.addShape(); l.name = "Transition (" + type + ")"; dropOnFail(l);
  setIn(l, ts); setOut(l, Math.min(c.duration, te + c.frameDuration));
  if (type === "iris") {
    cx = a.center ? a.center[0] - W / 2 : 0; cy = a.center ? a.center[1] - H / 2 : 0;
    // radius that covers the farthest corner from the centre
    R = Math.sqrt(Math.pow(W / 2 + Math.abs(cx), 2) + Math.pow(H / 2 + Math.abs(cy), 2));
    grp = addShapeContent(l, { type: "ellipse", size: [1, 1], stroke: col, stroke_width: 1, name: "Iris" });
    grp.property("ADBE Vector Transform Group").property("ADBE Vector Position").setValue([cx, cy]);
    g = grp.property("ADBE Vectors Group");
    sz = g.property(1).property("ADBE Vector Ellipse Size");
    sw = g.property(2).property("ADBE Vector Stroke Width");
    sz.setValueAtTime(ts, [0, 0]); sz.setValueAtTime(tm, [R, R]); sz.setValueAtTime(te, [2 * R, 2 * R]);
    sw.setValueAtTime(ts, 0); sw.setValueAtTime(tm, R); sw.setValueAtTime(te, 0);
    for (k = 1; k <= 3; k++) { applyKeyMeta(sz, k, { ease_in: { influence: 60 }, ease_out: { influence: 60 } }); applyKeyMeta(sw, k, { ease_in: { influence: 60 }, ease_out: { influence: 60 } }); }
  } else {
    n = type === "bars" ? Math.max(2, Math.min(20, a.bars || 5)) : 1;
    horiz = dir === "left" || dir === "right";
    // bars arrive one after another, all cover the frame at time, then leave in the same order
    st = n > 1 ? d * 0.25 / (n - 1) : 0;
    k = dir === "left" || dir === "up" ? -1 : 1;
    for (i = 0; i < n; i++) {
      grp = addShapeContent(l, { type: "rect", size: horiz ? [W + 4, H / n + 2] : [W / n + 2, H + 4], fill: col, name: "Bar " + (i + 1) });
      pos = grp.property("ADBE Vector Transform Group").property("ADBE Vector Position");
      cx = horiz ? 0 : -W / 2 + (i + 0.5) * W / n; cy = horiz ? -H / 2 + (i + 0.5) * H / n : 0;
      sz = [snapT(c, ts + i * st), snapT(c, tm - (n - 1 - i) * st), snapT(c, tm + i * st)];
      sz.push(snapT(c, sz[2] + (sz[1] - sz[0])));
      pos.setValueAtTime(sz[0], horiz ? [-k * (W + 4), cy] : [cx, -k * (H + 4)]);
      pos.setValueAtTime(sz[1], [cx, cy]);
      if (sz[2] > sz[1] + fdHalf(c)) pos.setValueAtTime(sz[2], [cx, cy]);
      pos.setValueAtTime(sz[3], horiz ? [k * (W + 4), cy] : [cx, k * (H + 4)]);
      shapeSegment(pos, 1, 2, "snappy"); shapeSegment(pos, pos.numKeys - 1, pos.numKeys, "accelerate");
    }
  }
  return { layer: layerTiming(l), covered_at: tm, type: type };
};

// ---------- review ----------

// Changes smaller than this are invisible (a 1 px nudge, a 0.5 % scale wobble) and don't count as motion, so a layer
// that only wobbles is still reported as holding.
var REVIEW_MIN: { [matchName: string]: number } = {
  "ADBE Position": 2, "ADBE Position_0": 2, "ADBE Position_1": 2, "ADBE Position_2": 2, "ADBE Anchor Point": 2,
  "ADBE Scale": 1, "ADBE Rotate Z": 0.5, "ADBE Rotate X": 0.5, "ADBE Rotate Y": 0.5, "ADBE Opacity": 2
};
// "ADBE Vector Materials Group": 48 3D-only settings in every shape group, never the motion being reviewed
var REVIEW_SKIP: { [matchName: string]: number } = { "ADBE Marker": 1, "ADBE Audio Group": 1, "ADBE Vector Materials Group": 1 };
// expressions that keep moving all the time (springs only reshape their keys; reveals are timed: revealSpan)
var REVIEW_LIVE = /wiggle|loopOut|loopIn|time\s*\*|ae-motion (rig|shake)/;

// A text_reveal expression's timing: t0, d, st and (since 2.8.2) k, the unit count.
var REVEAL_TIMING = /var t0=([\d.]+),d=([\d.]+),st=([\d.]+)(?:,o=\d+)?(?:,k=(\d+))?/;

// The time a text_reveal expression moves over: [t0, t0 + d + (units - 1) * st]. k is the unit count text_reveal
// wrote; older reveals fall back to the text's length (an upper bound), read here unless units has it by layer id:
// review_motion reads no TextDocument (host/CLAUDE.md), so review_text reads those lengths in a call of its own.
function revealSpan(p: Prop, l: Layer, units?: { [layerId: string]: number }): number[] | null {
  var m = REVEAL_TIMING.exec(p.expression), n;
  if (!m) return null;
  if (m[4]) n = parseInt(m[4], 10);
  else if (units) n = units[l.id] || 1;
  else n = safe(function () { return l.property("ADBE Text Properties").property("ADBE Text Document").value.text.length; }) || 1;
  return [parseFloat(m[1]), parseFloat(m[1]) + parseFloat(m[2]) + Math.max(0, n - 1) * parseFloat(m[3])];
}

// A text layer has a reveal from before 2.8.2 (no unit count in its expression): reads expressions only.
function oldReveal(l: Layer): boolean {
  var ans: any, sels: any, ex: string, m, i: number, j: number;
  try { ans = l.property("ADBE Text Properties").property("ADBE Text Animators"); } catch (e) { return false; }
  for (i = 1; ans && i <= ans.numProperties; i++) {
    try { sels = ans.property(i).property("ADBE Text Selectors"); } catch (e2) { continue; }
    for (j = 1; sels && j <= sels.numProperties; j++) {
      try { ex = sels.property(j).matchName === "ADBE Text Expressible Selector" ? String(sels.property(j).property("ADBE Text Expressible Amount").expression) : ""; } catch (e3) { ex = ""; }
      if (ex.indexOf(REVEAL_TAG) === 0 && (m = REVEAL_TIMING.exec(ex)) && !m[4]) return true;
    }
  }
  return false;
}

// A key's value, or undefined when After Effects can't give one. A plain function, not safe(): the walk below runs it
// for every key of every property, and a closure per call was the churn behind the After Effects 27.0 crash
// (host/CLAUDE.md).
function reviewKey(p: any, k: number): any {
  try { return p.keyValue(k); } catch (e) { return undefined; }
}

// Motion segments of a layer: every pair of neighbouring keys whose values differ, on any property.
function motionSegments(g: any, out: Seg[], live: { on: boolean }, l: Layer, units: { [layerId: string]: number }): Seg[] {
  var i, p: any, k: number, v0, v1, rs, ex: string, nk: number, sprung: boolean, doc: boolean;
  for (i = 1; i <= g.numProperties; i++) {
    p = g.property(i);
    if (!p || REVIEW_SKIP[p.matchName]) continue;
    if (p.propertyType === PropertyType.PROPERTY) {
      // the expression is read once per property, and each key's value once: this walks every property of every layer
      try { ex = p.expressionEnabled ? String(p.expression) : ""; } catch (e) { ex = ""; }
      if (ex && REVIEW_LIVE.test(ex)) live.on = true;
      if (ex && ex.indexOf(REVEAL_TAG) === 0) {
        rs = revealSpan(p, l, units);
        if (rs) out.push({ p: p, k: 0, t0: rs[0], t1: rs[1], linear: false, sampled: false, spring: false, reveal: true });
      }
      nk = p.numKeys;
      if (!nk || nk < 2) continue;
      sprung = ex.indexOf(SPRING_TAG) === 0;
      // Source Text keys always count as a change (two TextDocuments never compare equal), so their values are not
      // read: no TextDocument is made during the walk (host/CLAUDE.md, After Effects 27.0)
      doc = p.propertyValueType === PropertyValueType.TEXT_DOCUMENT;
      v1 = doc ? undefined : reviewKey(p, 1);
      for (k = 1; k < nk; k++) {
        v0 = v1; v1 = doc ? undefined : reviewKey(p, k + 1);
        if (v0 !== undefined && v1 !== undefined && typeof v0 !== "object" && v0 === v1) continue;
        if (v0 instanceof Array && v1 instanceof Array && dist(v0, v1) < 1e-6) continue;
        if (REVIEW_MIN[p.matchName] !== undefined && v0 !== undefined && v1 !== undefined && dist(v0, v1) < REVIEW_MIN[p.matchName]) continue;
        out.push({ p: p, k: k, t0: p.keyTime(k), t1: p.keyTime(k + 1),
          linear: p.keyOutInterpolationType(k) === KeyframeInterpolationType.LINEAR && p.keyInInterpolationType(k + 1) === KeyframeInterpolationType.LINEAR,
          sampled: nk > 8, spring: sprung });
      }
    } else motionSegments(p, out, live, l, units);
  }
  return out;
}

// Merge issues of one type (and property) across layers into one entry with layer_ids and times; info-level issues
// become counts in stats.info unless all.
function groupIssues(list: Obj[], all: boolean, stats: Obj): Obj[] {
  var out: Obj[] = [], by: { [key: string]: Obj } = {}, i, x, k, g: Obj;
  for (i = 0; i < list.length; i++) {
    x = list[i];
    if (x.severity === "info" && !all) { stats.info = stats.info || {}; stats.info[x.type] = (stats.info[x.type] || 0) + 1; continue; }
    if (!has(x, "layer_id")) { out.push(x); continue; }
    k = x.type + "|" + (x.property || "") + "|" + (x.by || "");
    g = by[k];
    if (!g) {
      g = { type: x.type, severity: x.severity, msg: x.msg, layer_ids: [], t: [] };
      if (x.property) g.property = x.property;
      if (has(x, "size")) g.size = x.size;
      if (x.by) g.by = x.by;
      by[k] = g; out.push(g);
    }
    g.layer_ids.push(x.layer_id); if (has(x, "t")) g.t.push(x.t);
  }
  for (i = 0; i < out.length; i++) {
    g = out[i];
    if (g.layer_ids && g.layer_ids.length === 1) { g.layer_id = g.layer_ids[0]; delete g.layer_ids; g.t = g.t[0]; }
    else if (g.t && g.t.length) g.t = g.t[0]; // the first time; get the rest from the layers
  }
  return out;
}

// ---- scene checks: what the camera actually sees (review_motion) ----
// Read-only maths, nothing added to the project: each layer's content box is carried through its transform chain
// (2D matrices, or 4x4 for 3D) and, for 3D, projected through the active camera (or After Effects' default camera).

// 4x4 matrices as 16 numbers, row-major; points are columns [x, y, z, 1].
function m4mul(a: number[], b: number[]): number[] {
  var o: number[] = [], i, j, k, s;
  for (i = 0; i < 4; i++) for (j = 0; j < 4; j++) { s = 0; for (k = 0; k < 4; k++) s += a[i * 4 + k] * b[k * 4 + j]; o.push(s); }
  return o;
}
function m4pt(m: number[], v: number[]): Vec { return [m[0] * v[0] + m[1] * v[1] + m[2] * v[2] + m[3], m[4] * v[0] + m[5] * v[1] + m[6] * v[2] + m[7], m[8] * v[0] + m[9] * v[1] + m[10] * v[2] + m[11]]; }
function m4t(x: number, y: number, z: number): number[] { return [1, 0, 0, x, 0, 1, 0, y, 0, 0, 1, z, 0, 0, 0, 1]; }
function m4s(x: number, y: number, z: number): number[] { return [x, 0, 0, 0, 0, y, 0, 0, 0, 0, z, 0, 0, 0, 0, 1]; }
function m4rx(d: number): number[] { var c = Math.cos(rad(d)), s = Math.sin(rad(d)); return [1, 0, 0, 0, 0, c, -s, 0, 0, s, c, 0, 0, 0, 0, 1]; }
function m4ry(d: number): number[] { var c = Math.cos(rad(d)), s = Math.sin(rad(d)); return [c, 0, s, 0, 0, 1, 0, 0, -s, 0, c, 0, 0, 0, 0, 1]; }
function m4rz(d: number): number[] { var c = Math.cos(rad(d)), s = Math.sin(rad(d)); return [c, -s, 0, 0, s, c, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]; }

// A transform value at t after expressions; position is read per axis when its dimensions are separated.
function xval(l: Layer, match: string, t: number): Vec {
  var P = tp(l, match);
  if (match === "ADBE Position" && P.dimensionsSeparated) return [tp(l, "ADBE Position_0").valueAtTime(t, false), tp(l, "ADBE Position_1").valueAtTime(t, false), (l as AVLayer).threeDLayer ? tp(l, "ADBE Position_2").valueAtTime(t, false) : 0];
  return v3(copyArr(P.valueAtTime(t, false)));
}

// Layer space -> world (comp) space at t: position * orientation * rotation x/y/z * scale * -anchor, through parents.
function worldMatrix(l: Layer, t: number): number[] {
  var m: number[] | null = null, q: Layer | null, p, an, sc, o, r;
  for (q = l; q; q = q.parent) {
    p = xval(q, "ADBE Position", t); an = xval(q, "ADBE Anchor Point", t); sc = v3(copyArr(tp(q, "ADBE Scale").valueAtTime(t, false)));
    if (!(q as AVLayer).threeDLayer) { p[2] = 0; an[2] = 0; sc[2] = 100; }
    r = m4t(p[0], p[1], p[2]);
    if ((q as AVLayer).threeDLayer) {
      o = tp(q, "ADBE Orientation").valueAtTime(t, false);
      r = m4mul(r, m4mul(m4rx(o[0]), m4mul(m4ry(o[1]), m4rz(o[2]))));
      r = m4mul(r, m4mul(m4rx(tp(q, "ADBE Rotate X").valueAtTime(t, false)), m4ry(tp(q, "ADBE Rotate Y").valueAtTime(t, false))));
    }
    r = m4mul(r, m4mul(m4rz(tp(q, "ADBE Rotate Z").valueAtTime(t, false)), m4mul(m4s(sc[0] / 100, sc[1] / 100, sc[2] / 100), m4t(-an[0], -an[1], -an[2]))));
    m = m ? m4mul(r, m) : r;
  }
  return m!;
}

// The camera that sees the comp at t: its position, forward / right / down axes and zoom (After Effects' default
// camera when there is none). One-node cameras look along their orientation.
function viewAt(c: CompItem, t: number): CamView {
  var cam: CameraLayer | null = null, i, l, P, f, m, z;
  for (i = 1; i <= c.numLayers; i++) { l = c.layer(i); if (l instanceof CameraLayer && l.enabled && inOf(l) <= t && outOf(l) > t) { cam = l; break; } }
  if (!cam) { z = c.width * 50 / 36; return { P: [c.width / 2, c.height / 2, -z], f: [0, 0, 1], r: [1, 0, 0], d: [0, 1, 0], zoom: z }; }
  P = v3(copyArr(tp(cam, "ADBE Position").valueAtTime(t, false)));
  if (cam.autoOrient === AutoOrientType.CAMERA_OR_POINT_OF_INTEREST) f = vnorm(vsub(v3(copyArr(tp(cam, "ADBE Anchor Point").valueAtTime(t, false))), P));
  else { m = worldMatrix(cam, t); f = vnorm(vsub(m4pt(m, [0, 0, 1]), m4pt(m, [0, 0, 0]))); }
  var r = rightOf(f);
  return { P: P, f: f, r: r, d: [f[1] * r[2] - f[2] * r[1], f[2] * r[0] - f[0] * r[2], f[0] * r[1] - f[1] * r[0]], zoom: camOpt(cam, "ADBE Camera Zoom").valueAtTime(t, false) };
}

// A layer's box on screen at t, and its depth along the camera's view (0 for 2D layers, which are not seen through it).
function screenBox(l: AVLayer, c: CompItem, v: CamView, t: number): ScreenBox | null {
  var r = l.sourceRectAtTime(t, false), xs = [r.left, r.left + r.width], ys = [r.top, r.top + r.height], m = worldMatrix(l, t), three = false, q: Layer | null, i, j, w, d, k, x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9, ctr;
  for (q = l; q; q = q.parent) if ((q as AVLayer).threeDLayer) three = true;
  for (i = 0; i < 2; i++) for (j = 0; j < 2; j++) {
    w = m4pt(m, [xs[i], ys[j], 0]);
    if (three) {
      d = vsub(w, v.P); k = vdot(d, v.f);
      if (k < 1) return null; // behind the camera
      w = [c.width / 2 + v.zoom * vdot(d, v.r) / k, c.height / 2 + v.zoom * vdot(d, v.d) / k];
    }
    x0 = Math.min(x0, w[0]); y0 = Math.min(y0, w[1]); x1 = Math.max(x1, w[0]); y1 = Math.max(y1, w[1]);
  }
  ctr = m4pt(m, [r.left + r.width / 2, r.top + r.height / 2, 0]);
  return { x0: x0, y0: y0, x1: x1, y1: y1, three: three, z: three ? vdot(vsub(ctr, v.P), v.f) : 0 };
}

function sceneLayer(l: AVLayer, kind: string): boolean {
  // meshes too: their sourceRectAtTime is the comp's size, so any box worked out from it would be wrong
  if (!l.enabled || kind === "camera" || kind === "light" || kind === "null" || kind === "adjustment" || kind === "mesh") return false;
  if (safe(function () { return l.guideLayer; }) || safe(function () { return l.hasAudio && !l.hasVideo; })) return false;
  return typeof l.sourceRectAtTime === "function";
}

// Solid colour that hides what is behind it: a solid, or a shape layer with a full-strength fill; normal blending,
// full opacity, no matte.
// The part of that which holds at any time (kind, mask, blending, matte, fill); opaqueAt adds the opacity at t.
function canHide(l: AVLayer, kind: string): boolean {
  if (kind !== "solid" && kind !== "shape") return false;
  if (safe(function () { return l.property("ADBE Mask Parade").numProperties; })) return false; // a mask shows only part of it
  if (l.blendingMode !== BlendingMode.NORMAL || safe(function () { return l.isTrackMatte || l.trackMatteType !== TrackMatteType.NO_TRACK_MATTE; })) return false;
  if (kind === "shape") return safe(function () { return shapeHasFill(l.property("ADBE Root Vectors Group")); }) === true;
  return true;
}
function opaqueAt(x: SceneItem, t: number): boolean {
  if (x.hides === undefined) x.hides = canHide(x.l, x.kind);
  if (!x.hides) return false;
  return !((safe(function () { return tp(x.l, "ADBE Opacity").valueAtTime(t, false); }) as number) < 99.5);
}

function shapeHasFill(g: any): boolean {
  var i, p;
  for (i = 1; i <= g.numProperties; i++) {
    p = g.property(i);
    if (p.matchName === "ADBE Vector Graphic - Fill" && p.enabled && p.property("ADBE Vector Fill Opacity").value >= 99.5) return true;
    if (p.matchName === "ADBE Vector Group" && p.enabled && shapeHasFill(p.property("ADBE Vectors Group"))) return true;
  }
  return false;
}

// Why a text box (screen px) is outside the title-safe area, or "" when it is inside. Vertical (9:16-ish) comps are
// social video: the apps' UI covers the top ~10% and bottom ~20%.
function outsideSafe(c: CompItem, O: ScreenBox): string {
  if (c.height > c.width * 1.3) {
    if (O.x0 < c.width * 0.05 || O.x1 > c.width * 0.95 || O.y0 < c.height * 0.1 || O.y1 > c.height * 0.8) return "Text is where social apps put their UI (vertical: keep it below the top 10%, above the bottom 20%, 5% from the sides)";
    return "";
  }
  if (O.x0 < c.width * 0.05 || O.x1 > c.width * 0.95 || O.y0 < c.height * 0.05 || O.y1 > c.height * 0.95) return "Text crosses the title-safe margin (5% of the frame on each side)";
  return "";
}

function sceneChecks(c: CompItem, issue: (o: Obj) => void): void {
  var ls: SceneItem[] = [], views: { [t: number]: CamView } = {}, boxes: { [key: string]: ScreenBox | null } = {}, i, j, l, kind, t: number, L: SceneItem, O, X, front, tt, E: string, tEnd: number, Oe,
    times: number[] | null, was: boolean, gap: ScreenBox | null, sides: string[], cover: ScreenBox[];
  if (c.numLayers > 400) return;
  function boxOf(x: SceneItem, at: number): ScreenBox | null {
    var k = x.id + "@" + at;
    if (!has(boxes, k)) boxes[k] = safe(function () { return screenBox(x.l, c, views[at] || (views[at] = viewAt(c, at)), at); }) || null;
    return boxes[k];
  }
  for (i = 1; i <= c.numLayers; i++) {
    l = c.layer(i) as AVLayer; kind = layerKind(l);
    if (sceneLayer(l, kind)) {
      L = { l: l, kind: kind, t: 0, id: l.id, name: l.name, index: i, i0: inOf(l), o0: outOf(l) };
      L.t = Math.round(Math.max(0, Math.min(c.duration - c.frameDuration, (L.i0 + L.o0) / 2)) / c.frameDuration) * c.frameDuration;
      ls.push(L);
    }
  }
  for (i = 0; i < ls.length; i++) {
    L = ls[i]; t = L.t; tt = Math.round(t * 1000) / 1000;
    if ((safe(function () { return tp(L.l, "ADBE Opacity").valueAtTime(t, false); }) as number) < 1) continue;
    O = boxOf(L, t);
    if (!O) continue;
    if (O.x1 < 0 || O.x0 > c.width || O.y1 < 0 || O.y0 > c.height) {
      issue({ type: "off_screen", severity: "warn", layer_id: L.id, layer: L.name, t: tt, msg: "Entirely outside the frame (as the camera sees it)" });
      continue;
    }
    // text is checked mid-way and again on its last frame: a camera push often carries a title out of the frame
    // only by the end (seen: titles clipped at the top as the camera moved in, fine at the midpoint)
    if (L.kind === "text") {
      E = outsideSafe(c, O);
      tEnd = Math.round(Math.max(0, Math.min(c.duration, L.o0) - c.frameDuration) / c.frameDuration) * c.frameDuration;
      // (not when it has faded out by then: a title the camera flies past grows out of the frame as it disappears)
      if (!E && tEnd > t + 1e-6 && !((safe(function () { return tp(L.l, "ADBE Opacity").valueAtTime(tEnd, false); }) as number) < 30)) { Oe = boxOf(L, tEnd); if (Oe && (E = outsideSafe(c, Oe))) { tt = Math.round(tEnd * 1000) / 1000; E += " by the end of its time on screen"; } }
      if (E) issue({ type: "outside_safe", severity: "warn", layer_id: L.id, layer: L.name, t: tt, msg: E });
      tt = Math.round(t * 1000) / 1000;
    }
    for (j = 0; j < ls.length; j++) {
      if (j === i || ls[j].i0 > t || ls[j].o0 <= t || !opaqueAt(ls[j], t)) continue;
      X = boxOf(ls[j], t);
      if (!X) continue;
      // in front: closer to the camera when both are 3D, otherwise higher in the layer stack
      front = X.three && O.three ? X.z < O.z - 1 : ls[j].index < L.index;
      if (!front) continue;
      if (X.x0 <= O.x0 + 1 && X.y0 <= O.y0 + 1 && X.x1 >= O.x1 - 1 && X.y1 >= O.y1 - 1) {
        issue({ type: "hidden", severity: "warn", layer_id: L.id, layer: L.name, t: tt, by: ls[j].name, msg: "Hidden behind " + ls[j].name + (X.three && O.three ? " (it is closer to the camera)" : "") });
        break;
      }
      if (L.kind === "text" && X.x0 < O.x1 && X.x1 > O.x0 && X.y0 < O.y1 && X.y1 > O.y0) {
        issue({ type: "covered", severity: "warn", layer_id: L.id, layer: L.name, t: tt, by: ls[j].name, msg: "Text partly covered by " + ls[j].name });
        break;
      }
    }
  }
  // A background that stops covering the frame: a layer that fills it at one of its keys and, at another, is still
  // in the frame but leaves a strip of it bare, with nothing else covering that strip then (a push-in or a move that
  // went too far: the comp's background colour shows in the gap). The layers behind count together, so two scenes
  // pushing past each other are fine. A layer that leaves entirely is an exit, not this.
  for (i = 0; i < ls.length; i++) {
    L = ls[i];
    if (L.kind === "text") continue;
    times = coverTimes(L, c);
    if (!times) continue;
    was = false; gap = null; t = 0;
    for (j = 0; j < times.length; j++) {
      O = boxOf(L, times[j]);
      if (!O || O.three) { gap = null; break; }
      if (fillsFrame(O, c)) { if (backsFrame(L, times[j])) was = true; }
      else if (!gap && O.x1 > 0 && O.x0 < c.width && O.y1 > 0 && O.y0 < c.height) { gap = O; t = times[j]; }
    }
    if (!was || !gap) continue;
    cover = [gap];
    for (j = 0; j < ls.length; j++) {
      if (j === i || ls[j].i0 > t || ls[j].o0 <= t || !backsFrame(ls[j], t)) continue;
      X = boxOf(ls[j], t);
      if (X && !X.three) cover.push(X);
    }
    if (boxesCover(cover, c)) continue;
    sides = [];
    if (gap.x0 > 1) sides.push("left"); if (gap.x1 < c.width - 1) sides.push("right"); if (gap.y0 > 1) sides.push("top"); if (gap.y1 < c.height - 1) sides.push("bottom");
    issue({ type: "uncovered", severity: "warn", layer_id: L.id, layer: L.name, t: Math.round(t * 1000) / 1000, msg: "Fills the frame at another time but leaves it bare on the " + sides.join(", ") + ": the comp's background shows there (move or scale it to cover)" });
  }
}

function fillsFrame(O: ScreenBox, c: CompItem): boolean { return O.x0 <= 1 && O.y0 <= 1 && O.x1 >= c.width - 1 && O.y1 >= c.height - 1; }

// Do the boxes together cover the frame? The frame is cut into cells at every box edge; each cell's centre must lie
// in some box (1 px of slack, as fillsFrame).
function boxesCover(bs: ScreenBox[], c: CompItem): boolean {
  var xs = [0, c.width], ys = [0, c.height], i, j, k, cx, cy, hit;
  var add = function (a: number[], v: number, max: number): void { if (v > 1 && v < max - 1) a.push(v); };
  for (i = 0; i < bs.length; i++) { add(xs, bs[i].x0, c.width); add(xs, bs[i].x1, c.width); add(ys, bs[i].y0, c.height); add(ys, bs[i].y1, c.height); }
  xs.sort(function (a, b) { return a - b; }); ys.sort(function (a, b) { return a - b; });
  for (i = 0; i + 1 < xs.length; i++) for (j = 0; j + 1 < ys.length; j++) {
    if (xs[i + 1] - xs[i] < 1 || ys[j + 1] - ys[j] < 1) continue;
    cx = (xs[i] + xs[i + 1]) / 2; cy = (ys[j] + ys[j + 1]) / 2; hit = false;
    for (k = 0; k < bs.length && !hit; k++) hit = bs[k].x0 <= cx + 1 && bs[k].x1 >= cx - 1 && bs[k].y0 <= cy + 1 && bs[k].y1 >= cy - 1;
    if (!hit) return false;
  }
  return true;
}

// Is what an item shows opaque over its whole frame? A solid; footage without an alpha channel; a precomp holding an
// enabled, unmasked, normally blended, fully opaque layer at least its size whose own source is opaque (two levels
// deep). A precomp's box is always its whole frame, so one holding only a logo must not count as a background.
function opaqueSource(src: any, depth: number): boolean {
  var i, l: AVLayer, op;
  if (!src) return false;
  if (src instanceof FootageItem) return safe(function () { return src.mainSource instanceof SolidSource || src.mainSource.hasAlpha === false; }) === true;
  if (!(src instanceof CompItem) || depth > 2) return false;
  for (i = 1; i <= src.numLayers; i++) {
    l = src.layer(i) as AVLayer;
    if (!l.enabled || !l.source || l.blendingMode !== BlendingMode.NORMAL) continue;
    if (safe(function () { return l.property("ADBE Mask Parade").numProperties; })) continue;
    op = safe(function () { return tp(l, "ADBE Opacity").value; }) as number;
    if (op < 99.5 || l.source.width < src.width || l.source.height < src.height) continue;
    if (opaqueSource(l.source, depth + 1)) return true;
  }
  return false;
}

// Could x be what the viewer sees behind everything at t? An opaque solid or filled shape, or a precomp / footage
// layer at full opacity with normal blending whose source is opaque (opaqueSource).
function backsFrame(x: SceneItem, t: number): boolean {
  if (opaqueAt(x, t)) return true;
  if (x.kind !== "precomp" && x.kind !== "footage") return false;
  if (x.l.blendingMode !== BlendingMode.NORMAL || !opaqueSource(x.l.source, 0)) return false;
  return !((safe(function () { return tp(x.l, "ADBE Opacity").valueAtTime(t, false); }) as number) < 99.5);
}

// The times at which a layer's place on screen is set: the position (also separated x / y), scale, rotation and anchor
// keys of the layer and its parents while it shows, with its first and last frame. Null when none of them is keyed
// (its box never changes, so there is nothing to compare).
function coverTimes(x: SceneItem, c: CompItem): number[] | null {
  var names = ["ADBE Position", "ADBE Position_0", "ADBE Position_1", "ADBE Scale", "ADBE Rotate Z", "ADBE Anchor Point"], fd = c.frameDuration, out: number[] = [], i: number, k, p, kt,
    t0 = Math.max(0, x.i0), t1 = Math.min(c.duration, x.o0) - fd, q: Layer | null;
  for (q = x.l; q; q = q.parent) for (i = 0; i < names.length; i++) {
    p = safe(function () { return tp(q!, names[i]); });
    if (!p || !p.numKeys) continue;
    for (k = 1; k <= p.numKeys && out.length < 40; k++) { kt = p.keyTime(k); if (kt > t0 + fd / 2 && kt < t1 - fd / 2) out.push(Math.round(kt / fd) * fd); }
  }
  if (!out.length) return null;
  out.push(t0); if (t1 > t0) out.push(t1);
  return out;
}

// Comp setups that look wrong with no error: a mesh on a renderer that draws nothing, and a light-adding blend over
// nothing, where the layer's black shows as black (a comp's background colour is not a layer, so nothing adds to it).
function blendIssues(c: CompItem, issue: (o: Obj) => void): void {
  var i, j, l: AVLayer, u: AVLayer, kind: string, under: boolean, meshSeen = false, bm;
  for (i = 1; i <= c.numLayers; i++) {
    l = c.layer(i) as AVLayer; kind = layerKind(l);
    if (!l.enabled) continue;
    if (kind === "mesh" && !meshSeen && c.renderer !== MESH_RENDERER) {
      meshSeen = true;
      issue({ type: "renderer", severity: "warn", layer_id: l.id, layer: l.name, msg: "Meshes draw nothing on the renderer " + c.renderer + ": set_comp renderer " + MESH_RENDERER });
    }
    if (kind !== "solid" && kind !== "precomp" && kind !== "footage") continue;
    bm = safe(function () { return l.blendingMode; });
    if (bm !== BlendingMode.ADD && bm !== BlendingMode.SCREEN && bm !== BlendingMode.LINEAR_DODGE && bm !== BlendingMode.COLOR_DODGE) continue;
    under = false;
    for (j = i + 1; j <= c.numLayers && !under; j++) {
      u = c.layer(j) as AVLayer;
      if (u.enabled && !(u instanceof CameraLayer) && !(u instanceof LightLayer) && inOf(u) < outOf(l) && outOf(u) > inOf(l)) under = true;
    }
    if (!under) issue({ type: "no_background", severity: "warn", layer_id: l.id, layer: l.name, t: inOf(l), msg: "Nothing under this light-adding blend, so its black shows as black: add a background layer (the comp's background colour does not count)" });
  }
}

// A slow, small move at constant speed (a push-in over a whole shot, clouds drifting) is a choice, not easing left
// undone: animate push / drift offer it as style linear. Two seconds or more, and at most about 10% of scale, 8% of the
// frame's short side, or 8 degrees.
function slowDrift(s: Seg, c: CompItem): boolean {
  var m = s.p.matchName, d;
  if (s.reveal || s.t1 - s.t0 < 2) return false;
  d = safe(function () { return dist(s.p.keyValue(s.k), s.p.keyValue(s.k + 1)); });
  if (d === undefined) return false;
  if (m === "ADBE Scale") return d <= 18;
  if (m === "ADBE Position" || m === "ADBE Position_0" || m === "ADBE Position_1") return d <= Math.min(c.width, c.height) * 0.08;
  if (m === "ADBE Rotate Z") return d <= 8;
  return false;
}

// The smallest readable text in a comp: min_text, else 3% of its short side.
function reviewMinText(c: CompItem, minText: number | undefined): number {
  return minText !== undefined && minText !== null ? minText : Math.round(Math.min(c.width, c.height) * 0.03);
}

// review_motion's TextDocument reads, a command of its own that the server runs before review_motion
// (src/tools/motion.ts): text under min_text px on its last frame (the font size at its in point times its vertical
// scale), and the text length of layers with a reveal from before 2.8.2 (reveal_units, which the server passes on to
// review_motion for revealSpan). Reading TextDocuments inside review_motion's call corrupted ExtendScript's memory in
// After Effects 27.0, and After Effects crashed soon after (host/CLAUDE.md); in a call of their own they are safe.
C.review_text = function (a: HostArgs["review_text"]) {
  need(a, ["comp_id"]);
  var c = getComp(a.comp_id), fd = c.frameDuration, minText = reviewMinText(c, a.min_text), issues: Obj[] = [], units: { [layerId: string]: number } = {}, hasUnits = false,
    out: Obj, i, l: AVLayer, size: number, sc: any, n: number, doc: any;
  for (i = 1; i <= c.numLayers; i++) {
    l = c.layer(i) as AVLayer;
    if (layerKind(l) !== "text") continue;
    if (oldReveal(l)) {
      try { n = l.property("ADBE Text Properties").property("ADBE Text Document").value.text.length; } catch (e0) { n = 0; }
      if (n) { units[l.id] = n; hasUnits = true; }
    }
    if (!l.enabled || safe(function () { return l.guideLayer; })) continue;
    try { doc = l.property("ADBE Text Properties").property("ADBE Text Document").valueAtTime(inOf(l), false); size = doc.fontSize; } catch (e) { doc = null; size = 0; }
    try { sc = tp(l, "ADBE Scale").valueAtTime(outOf(l) - fd, false); } catch (e2) { sc = null; }
    if (size && sc && size * Math.abs(sc[1]) / 100 < minText) {
      issues.push({ type: "small_text", severity: "warn", layer_id: l.id, layer: l.name, size: Math.round(size * Math.abs(sc[1]) / 100), msg: "Text under " + minText + " px is hard to read on a phone" });
    }
    // box text that does not fit its box: After Effects cuts the end off (boxOverflow throws on point text)
    if (doc && safe(function () { return doc.boxText; }) === true && safe(function () { return doc.boxOverflow; }) === true) {
      issues.push({ type: "text_overflow", severity: "warn", layer_id: l.id, layer: l.name, msg: "Box text does not fit its box: the end is cut off (a bigger box, smaller text or fewer words)" });
    }
  }
  out = { issues: groupIssues(issues, true, {}) };
  if (hasUnits) out.reveal_units = units;
  return out;
};

C.review_motion = function (a: HostArgs["review_motion"]) {
  need(a, ["comp_id"]);
  // no TextDocument is read in this call: small text and old reveals' lengths are review_text's (see there)
  var units = a.reveal_units || {}, c = getComp(a.comp_id), fd = c.frameDuration, maxHold = has(a, "max_hold") ? a.max_hold : 1,
    issues: Obj[] = [], spans: number[][] = [], events: number[] = [], starts: { [frame: string]: number[] } = {}, beats: number[] = [], lin: { [key: string]: boolean } = {}, i, j, l: AVLayer, segs: Seg[], s: Seg, kind, live: { on: boolean },
    first: number | null, fs: string, sc: any, mk, gap, cur, onBeat = 0, starts2: Obj[] = [], near: any, hold = 0, b;
  function issue(o: Obj): void { issues.push(o); }
  blendIssues(c, issue);
  mk = c.markerProperty;
  for (i = 1; i <= mk.numKeys; i++) if (mk.keyValue(i).comment === "beat") beats.push(mk.keyTime(i));
  for (i = 1; i <= c.numLayers; i++) {
    l = c.layer(i) as AVLayer; kind = layerKind(l);
    if (!l.enabled || kind === "light" || /^Audio Amplitude/.test(l.name)) continue;
    if (safe(function () { return l.guideLayer; }) || safe(function () { return l.hasAudio && !l.hasVideo; })) continue;
    if (inOf(l) > fd / 2) events.push(inOf(l));
    if (outOf(l) < c.duration - fd / 2) events.push(outOf(l));
    live = { on: false };
    segs = motionSegments(l, [], live, l, units);
    if (live.on || kind === "precomp" || (kind === "footage" && !safe(function () { return l.source.mainSource.isStill; }))) spans.push([inOf(l), outOf(l)]);
    first = null;
    for (j = 0; j < segs.length; j++) {
      s = segs[j];
      spans.push([Math.max(s.t0, inOf(l)), Math.min(s.t1, outOf(l))]);
      if (first === null || s.t0 < first) first = s.t0;
      starts2.push({ t: s.t0, layer_id: l.id });
      if (s.linear && !s.sampled && !s.spring && !lin[l.id + s.p.name] && !slowDrift(s, c)) {
        lin[l.id + s.p.name] = true;
        issue({ type: "linear", severity: "warn", layer_id: l.id, layer: l.name, property: s.p.name, t: s.t0, msg: "Linear keys: ease them (style snappy / smooth) or use animate" });
      }
      if (s.t1 > outOf(l) + fd / 2 && s.t0 < outOf(l)) issue({ type: "cut_off", severity: "warn", layer_id: l.id, layer: l.name, property: s.p.name, t: outOf(l), msg: "The layer ends before this move finishes" });
      if (!s.reveal && s.t1 - s.t0 < 0.1 && s.p.matchName === "ADBE Position" && dist(s.p.keyValue(s.k), s.p.keyValue(s.k + 1)) > Math.min(c.width, c.height) * 0.1) {
        issue({ type: "jump", severity: "info", layer_id: l.id, layer: l.name, t: s.t0, msg: "Moves far in under 0.1 s: reads as a jump" });
      }
    }
    if (first !== null) { fs = String(Math.round(first / fd)); (starts[fs] = starts[fs] || []).push(l.id); }
    if (inOf(l) > fd / 2 && kind !== "adjustment" && kind !== "null" && kind !== "camera") {
      near = false;
      for (j = 0; j < segs.length; j++) if (segs[j].t0 <= inOf(l) + 0.25 && segs[j].t1 >= inOf(l) - fd) near = true;
      if (!near) issue({ type: "pops_on", severity: "info", layer_id: l.id, layer: l.name, t: inOf(l), msg: "Appears with no entrance (fine for a hard cut; otherwise animate it in)" });
    }
  }
  for (fs in starts) {
    if (starts.hasOwnProperty(fs) && starts[fs].length >= 3) issue({ type: "unison", severity: "warn", t: parseInt(fs, 10) * fd, layer_ids: starts[fs], msg: starts[fs].length + " layers start moving on the same frame: stagger them 0.03-0.08 s (animate stagger)" });
  }
  // holds: stretches with nothing moving and no cut
  for (i = 0; i < events.length; i++) spans.push([events[i], events[i]]);
  spans.sort(function (x, y) { return x[0] - y[0]; });
  cur = 0;
  for (i = 0; i <= spans.length; i++) {
    b = i < spans.length ? spans[i] : [c.duration, c.duration];
    gap = b[0] - cur;
    if (gap > hold) hold = gap;
    if (gap > maxHold + fd / 2) issue({ type: "hold", severity: gap > maxHold * 2 ? "warn" : "info", t: Math.round(cur * 1000) / 1000, duration: Math.round(gap * 1000) / 1000, msg: "Nothing moves for " + (Math.round(gap * 10) / 10) + " s" });
    if (b[1] > cur) cur = b[1];
  }
  // a late first move (a longer empty opening is already a hold): the first frames are where viewers decide to stay
  near = spans.length ? spans[0][0] : c.duration;
  if (near > 0.3 + fd / 2 && near <= maxHold + fd / 2) issue({ type: "late_start", severity: "warn", t: 0, duration: Math.round(near * 1000) / 1000, msg: "Nothing moves for the first " + (Math.round(near * 10) / 10) + " s: start the first move within about 0.2 s" });
  // beat sync: how many moves start within a frame and a half of a beat marker
  if (beats.length >= 4 && starts2.length) {
    for (i = 0; i < starts2.length; i++) {
      near = 1e9;
      for (j = 0; j < beats.length; j++) near = Math.min(near, Math.abs(beats[j] - starts2[i].t));
      if (near <= fd * 1.5) onBeat++;
    }
  }
  if (a.scene !== false) sceneChecks(c, issue);
  // one entry per kind of problem: the same issue on several layers lists them together; info notes are only
  // counted unless all is set
  issues = groupIssues(issues, a.all === true, sc = {});
  issues.sort(function (x, y) { return (x.severity === y.severity ? 0 : (x.severity === "warn" ? -1 : 1)) || ((x.t || 0) - (y.t || 0)); });
  sc.layers = c.numLayers; sc.moves = starts2.length; sc.longest_hold = Math.round(hold * 1000) / 1000;
  if (beats.length >= 4 && starts2.length) sc.on_beat = Math.round(onBeat / starts2.length * 100) / 100;
  if (issues.length > (a.max || 30)) { sc.more_issues = issues.length - (a.max || 30); issues = issues.slice(0, a.max || 30); }
  return { issues: issues, stats: sc };
};
