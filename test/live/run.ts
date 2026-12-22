// Live tests: the behaviours the mock tests model, checked against a real After Effects through the built server.
// The mocks (test/mock-*.test.ts) are fakes written by hand; these catch a mock that no longer matches After Effects
// (a new AE version, a quirk modelled wrong). Not part of `npm test` (CI has no After Effects): run before a release.
//
//   npm run build && node test/live/run.ts --yes [--only <name substring>[|<another>...]]
//
// Needs After Effects with the ae-motion panel open. It replaces the open project with a new one (--yes confirms).
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PNG } from "pngjs";
import { startClient, type ToolResult } from "../../scripts/mcp-client.ts";

const argv = process.argv.slice(2);
if (!argv.includes("--yes")) {
  console.error("Live tests replace the project open in After Effects with a new, unsaved one. Save your work, then run with --yes.");
  process.exit(2);
}
const only = argv.includes("--only") ? argv[argv.indexOf("--only") + 1] : undefined;

type Json = Record<string, any>;
const c = await startClient();
const status = await c.call("get_project");
if (status.isError) { console.error("After Effects is not reachable: " + JSON.stringify(status.value)); c.close(); process.exit(1); }

/** Call a tool and return its result, failing the check on an error result. */
async function call(tool: string, args: Json = {}): Promise<any> {
  const r: ToolResult = await c.call(tool, args);
  if (r.isError) throw new Error(`${tool} failed: ${JSON.stringify(r.value)}`);
  return r.value;
}
async function callError(tool: string, args: Json): Promise<Json> {
  const r = await c.call(tool, args);
  if (!r.isError) throw new Error(`${tool} should have failed, got ${JSON.stringify(r.value)}`);
  return r.value.error;
}
const near = (a: number, b: number, tol = 0.01): boolean => Math.abs(a - b) <= tol;
function expect(cond: boolean, what: string, got?: unknown): void { if (!cond) throw new Error(what + (got === undefined ? "" : `; got ${JSON.stringify(got)}`)); }
function expectNear(a: number[] | number, b: number[] | number, what: string, tol = 0.01): void {
  const x = ([] as number[]).concat(a), y = ([] as number[]).concat(b);
  expect(y.every((v, i) => near(x[i], v, tol)), `${what}: expected ${JSON.stringify(b)}`, a);
}

let comp = 0;
/** A fresh 1920x1080, 30 fps, 10 s comp for one check. */
const newComp = async (name: string, extra: Json = {}): Promise<number> => (await call("create_comp", { name, width: 1920, height: 1080, fps: 30, duration: 10, ...extra })).id;
const solid = async (name: string, options: Json = {}): Promise<number> => (await call("add_layer", { comp_id: comp, kind: "solid", options: { name, color: [0.5, 0.5, 0.5], ...options } })).id;
/** A temp folder for files a check imports; list the imported item ids in `items`. done() deletes those items
 *  (with the layers that use them) before the folder: footage left pointing at deleted files makes After Effects
 *  show a "Files could not be found" dialog, which also blocks scripting until someone clicks OK. */
function tempFolder() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ae-motion-live-"));
  const items: number[] = [];
  return {
    dir, items,
    async done() {
      for (const id of items.reverse()) await c.call("delete_item", { item_id: id, force: true }); // an id already gone is an error result, ignored
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

const checks: [name: string, fn: () => Promise<void>][] = [];
const check = (name: string, fn: () => Promise<void>): void => { checks.push([name, fn]); };

// ----- layers and timing (mock-host) -----
check("setting in keeps out; changing start moves in and out", async () => {
  const l = await solid("L");
  let r = await call("set_layer", { layer_id: l, in: 1 });
  expect(r.in === 1 && r.out === 10, "in 1 keeps out at the comp end", r);
  r = await call("set_layer", { layer_id: l, start: 2 });
  expect(r.start === 2 && r.in === 3 && r.out === 12, "start 2 moves in to 3 and out to 12", r);
  r = await call("set_layer", { layer_id: l, out: 5 });
  expect(r.in === 3 && r.out === 5, "out alone leaves in", r);
});

check("timeline commands snap times to whole frames", async () => {
  const l = await solid("L");
  await call("split_layer", { layer_ids: [l], time: 4.01 });
  const ids = (await call("get_comp", { comp_id: comp })).layers.map((x: Json) => x.id);
  const ins = (await call("get_layer", { layer_ids: ids })).layers.map((x: Json) => x.in).sort();
  expect(ins.length === 2 && near(ins[1], 4, 1e-4), "split at 4.01 cuts at frame 120 (4 s)", ins);
});

check("split_layer cuts one layer into two at the time", async () => {
  const l = await solid("L");
  const r = await call("split_layer", { layer_ids: [l], time: 4 });
  const layers = (await call("get_comp", { comp_id: comp })).layers;
  expect(layers.length === 2, "two layers", layers);
  const info = (await call("get_layer", { layer_ids: layers.map((x: Json) => x.id) })).layers;
  const outs = info.map((x: Json) => [x.in, x.out]).sort((a: number[], b: number[]) => a[0] - b[0]);
  expect(JSON.stringify(outs) === JSON.stringify([[0, 4], [4, 10]]), "pieces 0-4 and 4-10", { outs, r });
});

check("a track matte layer is hidden", async () => {
  const fill = await solid("Fill");
  const matte = (await call("add_layer", { comp_id: comp, kind: "text", options: { name: "M", text: "MATTE", text_style: { size: 200 } } })).id;
  await call("set_track_matte", { layer_id: fill, matte_layer_id: matte, type: "alpha" });
  const m = await call("get_layer", { layer_id: matte });
  expect(m.enabled === false, "matte layer disabled", m.enabled);
});

check("parenting keeps a layer in place on screen", async () => {
  const n = (await call("add_layer", { comp_id: comp, kind: "null", options: { name: "N", position: [100, 100] } })).id;
  const l = await solid("L", { position: [500, 500], size: [100, 100] });
  await call("link_layers", { layer_ids: [l], parent_id: n });
  const g = await call("get_layer", { layer_id: l });
  expect(g.parent_id === n, "parent set", g.parent_id);
  expectNear(g.transform.position.slice(0, 2), [400, 400], "position becomes relative to the null");
  expectNear(g.bounds.comp.center, [500, 500], "still centred where it was", 0.5);
});

check("precompose moves layers into a new comp", async () => {
  const a = await solid("A"), b = await solid("B");
  const r = await call("precompose", { layer_ids: [a, b], name: "Inner" });
  const outer = (await call("get_comp", { comp_id: comp })).layers;
  expect(outer.length === 1 && outer[0].kind === "precomp", "one precomp layer left", outer);
  const item = (await call("get_project")).items.find((x: Json) => x.name === "Inner");
  const inner = await call("get_comp", { comp_id: item?.id });
  expect(inner.num_layers === 2, "inner comp has both layers", { inner, r });
});

check("insert_time pushes later layers and extends the comp", async () => {
  const l = await solid("L");
  await call("set_layer", { layer_id: l, start: 3 });
  await call("insert_time", { comp_id: comp, at: 1, duration: 2, extend_comp: true });
  const g = await call("get_layer", { layer_id: l });
  expect(g.start === 5, "layer pushed 2 s", g.start);
  expect((await call("get_comp", { comp_id: comp })).duration === 12, "comp extended to 12 s");
});

// ----- markers (mock-host) -----
check("update_marker writes the marker back (keyValue is a copy)", async () => {
  await call("add_marker", { comp_id: comp, time: 2, comment: "A" });
  await call("update_marker", { comp_id: comp, index: 1, comment: "B", duration: 1 });
  const m = (await call("list_markers", { comp_id: comp })).markers;
  expect(m.length === 1 && m[0].comment === "B" && m[0].duration === 1, "comment and duration changed", m);
});

// ----- keyframes (mock-keyframes) -----
check("keys get the easing asked for, and edit_keyframes keeps it when moving a key", async () => {
  const l = await solid("L");
  await call("set_keyframes", { layer_id: l, path: "position", keys: [{ t: 0, v: [0, 540], ease_out: "easy" }, { t: 1, v: [960, 540], ease_in: "easy" }] });
  let k = (await call("get_keyframes", { layer_id: l, path: "position" })).keys;
  expect(k.length === 2 && k[0].interp_out === "bezier" && k[1].interp_in === "bezier", "eased keys are bezier", k);
  const before = k[1];
  await call("edit_keyframes", { layer_id: l, path: "position", edits: [{ action: "move", index: 2, to: 2 }] });
  k = (await call("get_keyframes", { layer_id: l, path: "position" })).keys;
  expect(k.length === 2 && k[1].t === 2 && k[1].interp_in === "bezier", "moved key is still eased", k);
  expect(JSON.stringify({ ...k[1], t: 0, index: 0 }) === JSON.stringify({ ...before, t: 0, index: 0 }), "and kept every setting", { before, after: k[1] });
});

check("a spring overshoots and lands exactly on the next key", async () => {
  const l = await solid("L", { size: [200, 200] });
  await call("set_keyframes", { layer_id: l, path: "scale", keys: [{ t: 0, v: [0, 0], interp: "spring" }, { t: 1, v: [100, 100] }] });
  const at = async (t: number): Promise<number> => (await call("get_layer", { layer_id: l, time: t })).transform.scale[0];
  const samples = [];
  for (const t of [0.2, 0.3, 0.4, 0.5, 0.6]) samples.push(await at(t));
  expect(Math.max(...samples) > 100, "overshoots 100 somewhere", samples);
  expectNear(await at(1), 100, "lands on 100 at the key", 1e-3);
  expectNear(await at(0), 0, "starts at 0", 1e-3);
});

check("get_project and get_comp return what fits in one reply, with next_offset for the rest", async () => {
  // 300 null layers with long names: more than one reply holds
  const name = "A layer with a long descriptive name, as people give them in big projects, number";
  const first = (await call("add_layer", { comp_id: comp, kind: "null", options: { name } })).id;
  for (let left = 299; left > 0; left -= 50) await call("duplicate_layer", { layer_id: first, count: Math.min(50, left) });
  const page = await call("get_comp", { comp_id: comp, limit: 500 });
  const rest = await call("get_comp", { comp_id: comp, limit: 500, offset: page.next_offset });
  expect(page.next_offset === page.layers.length && page.layers.length + rest.layers.length === 300, "two pages hold all 300 layers", [page.next_offset, page.layers.length, rest.layers.length]);
  const p = await call("get_project");
  const it = p.items.find((x: Json) => x.id === comp);
  expect(it && !it.layers && (p.layers_listed === false || (it.layers_listed === false && it.num_layers === 300)), "get_project lists the comp without its layers", [p.layers_listed, it?.num_layers]);
});

check("get_keyframes gives an unanimated value before its expression", async () => {
  const l = await solid("L");
  await call("set_expression", { layer_id: l, path: "rotation", expression: "45" });
  const k = await call("get_keyframes", { layer_id: l, path: "rotation" });
  expect(k.num_keys === 0 && k.value === 0 && k.expression === "45", "value 0 under expression 45", k);
  expect((await call("get_layer", { layer_id: l })).transform.rotation === 45, "get_layer shows the expression's result");
});

// ----- text, effects, masks, shapes -----
check("text layers: size and text read back", async () => {
  const t = (await call("add_layer", { comp_id: comp, kind: "text", options: { name: "T", text: "HELLO", text_style: { size: 80 } } })).id;
  await call("set_text", { layer_id: t, size: 50, text: "WORLD" });
  const g = await call("get_text", { layer_id: t });
  expect(g.text === "WORLD" && g.size === 50, "text and size", g);
});

check("find_fonts pages through every installed font once; fonts installed twice count once", async () => {
  const seen = new Set<string>();
  let offset: number | undefined = 0, total = -1, pages = 0;
  while (offset !== undefined) {
    const r = await call("find_fonts", { limit: 200, offset });
    const names = Object.values(r.families as Record<string, Record<string, string>>).flatMap((s) => Object.values(s));
    // listed (present when the page is not everything) is how many entries the page shows: no copy hidden in the grouping
    expect((r.listed ?? r.total) === names.length, `page at ${offset}: listed matches the fonts shown`, { listed: r.listed, shown: names.length });
    for (const n of names) { expect(!seen.has(n), `${n} listed once`); seen.add(n); }
    total = r.total; offset = r.next_offset; pages++;
    expect(pages < 100, "pages end");
  }
  expect(seen.size === total, "the pages together list total fonts", { listed: seen.size, total });
});

check("text ranges: part styling sticks (stroke too), reads back, and new text keeps it", async () => {
  const t = (await call("add_layer", { comp_id: comp, kind: "text", options: { name: "R", text: "Make every frame count", text_style: { size: 60 } } })).id;
  await call("set_text", { layer_id: t, ranges: [{ match: "every", color: [1, 0.5, 0], size: 80 }, { start: 17, stroke_color: [0, 0, 1], stroke_width: 3 }] });
  const g = await call("get_text", { layer_id: t });
  const every = g.ranges?.find((r: { text: string }) => r.text === "every"), count = g.ranges?.find((r: { text: string }) => r.text === "count");
  expect(g.size === 60 && every?.size === 80 && JSON.stringify(every?.color) === "[1,0.5,0]", "every: size 80, orange; layer size 60", g);
  expect(count?.stroke === true && count?.stroke_width === 3, "count: stroke on (needs applyStroke set explicitly)", g);
  const r = await call("set_text", { layer_id: t, text: "Make every second count" });
  expect(r.ranges_cleared === undefined && r.ranges.length === 2 && r.ranges[0].text === "every" && r.ranges[0].size === 80 && r.ranges[1].text === "count" && r.ranges[1].stroke_width === 3, "new text keeps the styled words", r);
  expect(JSON.stringify(r.ranges[1].stroke_color) === "[0,0,1]" && JSON.stringify((await call("get_text", { layer_id: t })).ranges) === JSON.stringify(r.ranges), "as get_text shows them", r);
  const p = (await call("add_layer", { comp_id: comp, kind: "text", options: { name: "P", text: "$49", text_style: { size: 40, color: [1, 0.7, 0.2] } } })).id;
  await call("set_text", { layer_id: p, ranges: [{ start: 1, size: 120, color: [1, 1, 1], tracking: -20, baseline_shift: -5, horizontal_scale: 90, all_caps: true, faux_bold: true }] });
  const before = (await call("get_text", { layer_id: p })).ranges[0], after = (await call("set_text", { layer_id: p, text: "$39" }));
  expect(after.skipped === undefined && JSON.stringify({ ...before, text: "39" }) === JSON.stringify(after.ranges[0]), "$49 to $39: the digits keep every field", [before, after]);
  expect((await call("set_text", { layer_id: p, text: "$" })).ranges_cleared === true, "no styled part left is said");
});

check("text paragraphs: indents stick, and new text keeps each paragraph's alignment, indents and spacing", async () => {
  const on = await startClient({ AE_MCP_ALLOW_JSX: "1" });
  try {
    const id = (await call("add_layer", { comp_id: comp, kind: "text", options: { name: "Paragraphs", text: "Title\nSecond line", text_style: { size: 40, justification: "left" } } })).id;
    // styled as a person would by hand; then read every line's layout
    const lines = async (style: string): Promise<number[][]> => {
      const r = await on.call("run_jsx", { code: `var p = app.project.layerByID(${id}).property("ADBE Text Properties").property("ADBE Text Document"), d = p.value, o = [], i, j, r; ${style}
        for (i = 0; i < d.text.length; i = j + 1) { j = d.text.indexOf("\\r", i); if (j < 0) j = d.text.length; r = d.characterRange(i, j); o.push([r.justification === ParagraphJustification.CENTER_JUSTIFY ? 1 : 0, r.spaceBefore, r.startIndent]); } o` });
      if (r.isError) throw new Error(JSON.stringify(r.value));
      return r.value.result;
    };
    const before = await lines("r = d.characterRange(6, d.text.length); r.justification = ParagraphJustification.CENTER_JUSTIFY; r.spaceBefore = 30; r.startIndent = 10; p.setValue(d); d = p.value;");
    expect(JSON.stringify(before) === "[[0,0,0],[1,30,10]]", "only the second paragraph is styled", before);
    await call("set_text", { layer_id: id, text: "A new title\nAnother line" });
    const after = await lines("");
    expect(JSON.stringify(after) === JSON.stringify(before), "the same after new text", { before, after });
    const set = await call("set_text", { layer_id: id, left_indent: 50, right_indent: 20 }), real = await lines("");
    expect(set.left_indent === 50 && set.right_indent === 20 && real.every((l) => l[2] === 50), "left_indent and right_indent reach After Effects", { set, real });
  } finally { on.close(); }
});

check("import_footage: a sequence conforms to fps into a folder; a still refuses fps; set_item renames and moves", async () => {
  const tmp = tempFolder(), dir = tmp.dir;
  const png = new PNG({ width: 16, height: 16 }); png.data.fill(200);
  for (let i = 1; i <= 10; i++) fs.writeFileSync(path.join(dir, `f_${String(i).padStart(3, "0")}.png`), PNG.sync.write(png));
  fs.mkdirSync(path.join(dir, "still")); fs.writeFileSync(path.join(dir, "still", "logo.png"), PNG.sync.write(png));
  try {
    const seq = await call("import_footage", { path: path.join(dir, "f_001.png"), as: "sequence", fps: 20, loop: 2, folder: "Live imports" });
    tmp.items.push(seq.folder_id, seq.id); // done() deletes in reverse: the footage, then the folder
    expect(seq.fps === 20 && near(seq.duration, 1) && typeof seq.folder_id === "number", "10 frames at 20 fps looped twice = 1 s, in a folder", seq);
    const still = await call("import_footage", { path: path.join(dir, "still", "logo.png"), fps: 12, folder: "Live imports" });
    tmp.items.push(still.id);
    expect(still.folder_id === seq.folder_id && still.skipped?.[0]?.field === "fps", "still: same folder, fps skipped", still);
    expect((await callError("import_footage", { path: path.join(dir, "still", "logo.png"), as: "sequence" })).code === "BAD_ARGS", "an unnumbered file is not taken as a sequence");
    const moved = await call("set_item", { item_id: seq.id, name: "Seq", folder: null, label: 2 });
    expect(moved.name === "Seq" && moved.folder_id === undefined && moved.label === 2, "renamed, at the top level", moved);
    expect((await callError("set_item", { item_id: comp, fps: 24 })).code === "BAD_ARGS", "fps on a comp is refused");
  } finally { await tmp.done(); }
});

check("audio: duck_music dips, audio_fade and volume keys all live under the duck expression", async () => {
  const tmp = tempFolder(), dir = tmp.dir;
  // 4 s of a 220 Hz tone, 16-bit mono PCM
  const rate = 48000, n = rate * 4, wav = Buffer.alloc(44 + n * 2);
  wav.write("RIFF", 0); wav.writeUInt32LE(36 + n * 2, 4); wav.write("WAVEfmt ", 8); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(rate, 24); wav.writeUInt32LE(rate * 2, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write("data", 36); wav.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) wav.writeInt16LE(Math.round(8000 * Math.sin((2 * Math.PI * 220 * i) / rate)), 44 + i * 2);
  fs.writeFileSync(path.join(dir, "tone.wav"), wav);
  try {
    const item = await call("import_footage", { path: path.join(dir, "tone.wav") });
    tmp.items.push(item.id);
    const m = (await call("add_layer", { comp_id: comp, kind: "footage", options: { item_id: item.id } })).id;
    const d = await call("duck_music", { music_layer_id: m, dips: [{ start: 2, end: 2.5 }] });
    expect(d.dips === 1 && d.valid === true, "the dip expression is valid in After Effects", d);
    const f = await call("set_layer", { layer_id: m, audio_fade: { in: 0.5, out: 1 } });
    expect(f.audio_fade?.in === 0.5, "fades set", f);
    await call("set_keyframes", { layer_id: m, path: "volume", keys: [{ t: 1, v: -3 }], merge: true });
    const k = await call("get_keyframes", { layer_id: m, path: "volume" });
    expect(k.num_keys === 11 && /^\/\/ ae-motion duck/.test(k.expression ?? ""), "5 + 5 fade keys and the new one, under the duck expression", k);
  } finally { await tmp.done(); }
});

check("blend modes and adjustment layers render as defined; previews show the comp's background, opaque", async () => {
  const vc = await newComp("Visual", { width: 640, height: 360, bg_color: [0.05, 0.06, 0.09] });
  const add = async (name: string, color: number[], x: number) => (await call("add_layer", { comp_id: vc, kind: "solid", options: { name, color, size: [300, 200], position: [x, 180] } })).id;
  await add("Blue", [0, 0, 1], 260);
  const red = await add("Red", [1, 0, 0], 380);
  const shot = async () => {
    const r = await c.call("preview_frame", { comp_id: vc, time: 0.5, size: 640 });
    const p = PNG.sync.read(Buffer.from(r.imageData[0], "base64"));
    return (x: number, y: number): number[] => [...p.data.subarray((y * p.width + x) * 4, (y * p.width + x) * 4 + 4)];
  };
  let px = await shot();
  expect(JSON.stringify(px(20, 20)) === "[13,15,23,255]", "the comp background, opaque (it was alpha 0: shown white)", px(20, 20));
  // red over blue where they overlap (x 230-410)
  const want: Record<string, number[]> = { NORMAL: [255, 0, 0], ADD: [255, 0, 255], MULTIPLY: [0, 0, 0], SCREEN: [255, 0, 255], DIFFERENCE: [255, 0, 255] };
  for (const [mode, rgb] of Object.entries(want)) {
    const r = await call("set_layer", { layer_id: red, blend_mode: mode });
    px = await shot();
    expect(r.blend_mode === mode && JSON.stringify(px(320, 180).slice(0, 3)) === JSON.stringify(rgb), mode + " overlap " + JSON.stringify(rgb), [r.blend_mode, px(320, 180)]);
  }
  await call("set_layer", { layer_id: red, blend_mode: "NORMAL" });
  const adj = (await call("add_layer", { comp_id: vc, kind: "adjustment", options: { name: "Adj" } })).id;
  await call("apply_effect", { layer_id: adj, match_name: "ADBE Invert" });
  px = await shot();
  expect(JSON.stringify(px(500, 180).slice(0, 3)) === "[0,255,255]" && JSON.stringify(px(20, 20).slice(0, 3)) === "[13,15,23]", "an adjustment layer inverts the layers under it (red -> cyan), not the empty background", [px(500, 180), px(20, 20)]);
  const off = await call("set_layer", { layer_id: adj, adjustment: false });
  px = await shot();
  expect(off.adjustment === false && JSON.stringify(px(20, 20).slice(0, 3)) === "[0,0,0]", "adjustment off: a plain (white) solid, inverted to black; read back", [off, px(20, 20)]);
});

check("meshes: add_layer picks the renderer that draws them; on a new comp's renderer they draw nothing; no bogus box", async () => {
  const on = await startClient({ AE_MCP_ALLOW_JSX: "1" });
  try {
    const mc = await newComp("Mesh", { width: 640, height: 360, bg_color: [0.05, 0.06, 0.09] });
    const shot = async () => {
      const r = await c.call("preview_frame", { comp_id: mc, time: 0.5, size: 640 });
      const p = PNG.sync.read(Buffer.from(r.imageData[0], "base64"));
      return (x: number, y: number): number[] => [...p.data.subarray((y * p.width + x) * 4, (y * p.width + x) * 4 + 3)];
    };
    const renderer = (set?: string) => on.call("run_jsx", { code: `var i, it; for (i = 1; i <= app.project.numItems; i++) { it = app.project.item(i); if (it.id === ${mc}) { ${set ? `it.renderer = "${set}"; ` : ""}break; } } it.renderer` });
    const bg = [13, 15, 23];
    if (parseFloat(status.value.ae_version) < 26.3) {
      const old = await callError("add_layer", { comp_id: mc, kind: "mesh" });
      expect(old.code === "UNSUPPORTED", "before After Effects 26.3 a mesh is refused", old);
      return;
    }
    expect((await renderer("ADBE Advanced 3d")).value.result === "ADBE Advanced 3d", "the test starts on a new comp's renderer");
    const m = await call("add_layer", { comp_id: mc, kind: "mesh", options: { name: "Box", color: [1, 0, 0], position: [320, 180, 0], mesh: { type: "cube", roughness: 60, emission: [1, 0, 0] } } });
    expect(m.renderer_changed?.to === "ADBE Calder" && (await renderer()).value.result === "ADBE Calder", "add_layer moved the comp to the mesh renderer and said so", m);
    const px = await shot();
    // After Effects (Beta) 27.1's UXP API can't reach the mesh material: add_layer then says so, and the mesh is drawn grey
    if (m.note) expect(/material/.test(m.note) && px(320, 180).some((v, i) => Math.abs(v - bg[i]) > 40), "the mesh is drawn; its colour could not be set and the result says so", { m, px: px(320, 180) });
    else expect(px(320, 180)[0] > 100 && px(320, 180)[1] < 90, "the mesh is drawn, in its color", px(320, 180));
    expect(JSON.stringify(px(20, 20)) === JSON.stringify(bg), "around it the comp's background", px(20, 20));
    const got = await call("get_layer", { layer_id: m.id });
    expect(got.kind === "mesh" && got.bounds === undefined, "kind mesh, no content box", got);
    const list = JSON.stringify(await call("list_properties", { layer_id: m.id, depth: 1 }));
    expect(list.includes("ADBE CubeMeshOptionsSGrp") && !list.includes("ADBE TorusMeshOptionsSGrp"), "only its own type's groups are listed");
    await call("set_property", { layer_id: m.id, path: ["ADBE CubeMeshOptionsSGrp", "ADBE CubeWidthStrm"], value: 40 });
    await call("set_property", { layer_id: m.id, path: ["ADBE CubeMeshOptionsSGrp", "ADBE CubeHeightStrm"], value: 40 });
    const small = await shot();
    expect(JSON.stringify(small(320, 110)) === JSON.stringify(bg) && small(320, 180)[0] > 100, "mesh options resize it", [small(320, 110), small(320, 180)]);
    const anchor = await callError("set_anchor", { layer_id: m.id, anchor: "center" });
    expect(anchor.code === "UNSUPPORTED", "no anchor on the comp-sized box", anchor);
    const rev = await call("review_motion", { comp_id: mc });
    expect(!JSON.stringify(rev.issues).includes("off screen"), "review_motion does not judge it by the comp-sized box", rev.issues);
    await renderer("ADBE Advanced 3d");
    const gone = await shot();
    expect(JSON.stringify(gone(320, 180)) === JSON.stringify(bg), "on a new comp's renderer the mesh draws nothing (the reason add_layer changes it)", gone(320, 180));
  } finally { on.close(); }
});

check("effects by name: dropdown names read and set, edit_effect set, every item of a real dropdown maps to its value", async () => {
  const fc = await newComp("Names", { width: 320, height: 180 });
  const l = (await call("add_layer", { comp_id: fc, kind: "solid", options: { name: "N", color: [0, 0, 0] } })).id;
  await call("apply_effect", { layer_id: l, match_name: "ADBE Fractal Noise" });
  const list = async (all = false) => (await call("list_properties", { layer_id: l, group_path: ["ADBE Effect Parade", 1], depth: 1, all })).properties;
  const prop = (ps: Json[], name: string) => ps.find((p) => p.name === name)!;
  const start = prop(await list(), "Fractal Type");
  expect(start.value_name === "Basic" && start.options === undefined && prop(await list(), "Contrast").value_name === undefined, "a dropdown says its selection, a slider does not", start);
  const items: string[] = prop(await list(true), "Fractal Type").options;
  expect(items.length > 5, "all lists the items", items);
  expect(!items.some((i) => i.startsWith("(-")), "separators are not listed as items", items);
  for (const item of items) {
    await call("set_property", { layer_id: l, path: ["ADBE Effect Parade", 1, start.match_name], value: item });
    const now = prop(await list(), "Fractal Type");
    expect(now.value_name === item, `setting "${item}" selects it`, now);
  }
  // Fractal Type 2 is a separator: After Effects takes it with no error and the noise renders black
  const sep = await callError("set_property", { layer_id: l, path: ["ADBE Effect Parade", 1, start.match_name], value: 2 });
  expect(sep.code === "BAD_ARGS" && /separator/.test(sep.message) && sep.hint.includes("Turbulent Smooth"), "a separator's number is refused, naming the items", sep);
  expect((await callError("set_property", { layer_id: l, path: ["ADBE Effect Parade", 1, start.match_name], value: "(-" })).code === "BAD_ARGS", "and its name");
  await call("set_property", { layer_id: l, path: ["ADBE Effect Parade", 1, start.match_name], value: 3 });
  expect(prop(await list(), "Fractal Type").value_name === "Turbulent Smooth", "a real item's number still works");
  const bad = await callError("set_property", { layer_id: l, path: ["ADBE Effect Parade", 1, start.match_name], value: "Nonsense" });
  expect(bad.code === "BAD_ARGS" && bad.hint.includes(items[0]), "an unknown name lists the items", bad);
  await call("edit_effect", { layer_id: l, effect_index: 1, action: "set", params: { Contrast: 150, Brightness: -10, "Fractal Type": "Basic" } });
  const set = await list();
  expect(prop(set, "Contrast").value === 150 && prop(set, "Brightness").value === -10 && prop(set, "Fractal Type").value_name === "Basic", "edit_effect set changes params by name", set);
  const wrong = await callError("edit_effect", { layer_id: l, effect_index: 1, action: "set", params: { Contrast: 99, Nope: 1 } });
  const kept = await list();
  expect(wrong.code === "BAD_ARGS" && prop(kept, "Contrast").value === 150, "a wrong name changes nothing and keeps the effect", wrong);
});

check("review and preview judge what shows: masks, light-adding blends over nothing, overlays are not scenes, renderer", async () => {
  const solid = async (id: number, name: string) => (await call("add_layer", { comp_id: id, kind: "solid", options: { name, color: [0.4, 0.4, 0.4] } })).id;
  const types = async (id: number, type: string) => (await call("review_motion", { comp_id: id, all: true })).issues.filter((i: Json) => i.type === type);
  const mc = await newComp("Masked", { width: 320, height: 180 });
  await solid(mc, "Under");
  const strip = await solid(mc, "Strip");
  expect((await types(mc, "hidden")).some((i: Json) => i.by === "Strip"), "control: a full solid hides what is under it");
  await call("add_mask", { layer_id: strip, shape: { type: "rect", position: [160, 160], size: [320, 40] } });
  expect(!(await types(mc, "hidden")).some((i: Json) => i.by === "Strip"), "a masked strip does not");
  const gc = await newComp("Glow", { width: 100, height: 100 });
  await solid(gc, "G");
  const nb = await newComp("No background", { width: 320, height: 180 });
  const glow = (await call("add_layer", { comp_id: nb, kind: "precomp", options: { name: "Overlay", item_id: gc } })).id;
  await call("set_layer", { layer_id: glow, blend_mode: "ADD" });
  expect((await types(nb, "no_background")).length === 1, "Add over nothing is flagged");
  const under = await solid(nb, "BG");
  await call("reorder_layer", { layer_id: under, to: "bottom" });
  expect((await types(nb, "no_background")).length === 0, "with a layer under it, quiet");
  const p = await c.call("preview_frame", { comp_id: nb, time: 0.5, size: 64 });
  expect(p.value.scene === undefined, "a small Add precomp is an overlay, not a scene", p.value);
  const ma = await newComp("Master", { width: 320, height: 180 });
  const sc = await newComp("Scene", { width: 320, height: 180 });
  await solid(sc, "S");
  await call("add_layer", { comp_id: ma, kind: "precomp", options: { name: "Scene", item_id: sc } });
  const p2 = await c.call("preview_frame", { comp_id: ma, time: 0.5, size: 64 });
  expect(p2.value.scene === "Scene", "a full-frame precomp is a scene", p2.value);
  const rc = await newComp("Renderer", { width: 320, height: 180 });
  await call("add_layer", { comp_id: rc, kind: "mesh", options: { name: "Box" } });
  expect((await call("get_comp", { comp_id: rc })).renderer === "ADBE Calder", "get_comp names a renderer that is not the default");
  await call("set_comp", { comp_id: rc, renderer: "ADBE Advanced 3d" });
  expect((await call("get_comp", { comp_id: rc })).renderer === undefined && (await types(rc, "renderer")).length === 1, "on the default a mesh draws nothing: review_motion says so");
  await call("set_comp", { comp_id: rc, renderer: "ADBE Calder" });
  expect((await types(rc, "renderer")).length === 0, "set_comp fixes it");
  const d = await call("batch", { steps: [{ tool: "duplicate_layer", args: { layer_id: under, name: "Copy" } }, { tool: "set_layer", args: { layer_id: "$1.id", shy: true } }], results: "last" });
  expect(d.results[0].shy === true, "$1.id works on a single duplicate", d);
});

check("run_jsx: refused unless enabled; when enabled it runs, returns values as JSON and reports script errors", async () => {
  const off = await startClient({ AE_MCP_ALLOW_JSX: "0" }), on = await startClient({ AE_MCP_ALLOW_JSX: "1" });
  try {
    const refused = await off.call("run_jsx", { code: "app.project.items.addComp('jsx refused', 100, 100, 1, 1, 30)" });
    expect(refused.isError && refused.value.error.code === "FORBIDDEN" && /AE_MCP_ALLOW_JSX/.test(refused.value.error.hint), "disabled: FORBIDDEN with the setting to change", refused.value);
    const run = async (code: string): Promise<any> => { const r = await on.call("run_jsx", { code }); if (r.isError) throw new Error(code + ": " + JSON.stringify(r.value)); return r.value.result; };
    expect((await run("1 + 2")) === 3 && /^\d/.test(await run("app.version")) && (await run("undefined")) === null, "numbers, strings, undefined as null");
    expect(JSON.stringify(await run("[1, 'a', true]")) === '[1,"a",true]' && JSON.stringify(await run("({ a: 1, b: [2] })")) === '{"a":1,"b":[2]}', "arrays and plain objects as JSON");
    expect(/Project/.test(await run("app.project")), "an After Effects object comes back as its name, not an error");
    const id = await run("app.project.items.addComp('jsx made', 100, 100, 1, 1, 30).id");
    expect((await call("get_project", { name: "jsx made" })).items.some((i: { id: number }) => i.id === id), "a change made by run_jsx shows in the project", id);
    expect((await on.call("get_project", { name: "jsx refused" })).value.items.length === 0, "nothing ran while it was disabled");
    const thrown = await on.call("run_jsx", { code: "throw new Error('boom')" });
    expect(thrown.isError && thrown.value.error.code === "AE_ERROR" && /boom/.test(thrown.value.error.message), "a thrown error is AE_ERROR with its message", thrown.value);
    const bad = await on.call("run_jsx", { code: "var x = ;" }); // no JavaScript engine parses this
    expect(bad.isError && bad.value.error.code === "AE_ERROR", "a script that does not parse is AE_ERROR", bad.value);
  } finally { off.close(); on.close(); }
});

check("effects apply with parameters and can be removed", async () => {
  const l = await solid("L");
  await call("apply_effect", { layer_id: l, match_name: "ADBE Gaussian Blur 2", params: { "ADBE Gaussian Blur 2-0001": 12 } });
  let e = (await call("get_layer", { layer_id: l })).effects;
  expect(e.length === 1 && /Gaussian/.test(JSON.stringify(e)), "one Gaussian Blur", e);
  const v = await call("list_properties", { layer_id: l, group_path: ["ADBE Effect Parade", 1], depth: 1 });
  expect(/"value":12\b/.test(JSON.stringify(v)), "blurriness 12", v);
  await call("edit_effect", { layer_id: l, effect_index: 1, action: "remove" });
  e = (await call("get_layer", { layer_id: l })).effects;
  expect(e === undefined, "removed", e);
});

check("every effect the guide names exists, with the parameter names and values its examples use", async () => {
  // the guide's apply_effect examples (src/guide.ts), run on a real layer: a made-up match name or parameter fails here
  const g = await import(new URL("../../dist/guide.js", import.meta.url).href) as { TOPICS: readonly string[]; topicText: (t: string) => string; EXAMPLE: RegExp };
  const examples = g.TOPICS.flatMap((t) => g.topicText(t).split("\n")).map((line) => g.EXAMPLE.exec(line)).filter((m): m is RegExpExecArray => !!m && m[1] === "apply_effect").map((m) => JSON.parse(m[2]) as Json);
  expect(examples.length >= 2, "the guide has apply_effect examples", examples.length);
  for (const ex of examples) {
    const l = await solid("Guide fx");
    const r = await c.call("apply_effect", { ...ex, layer_id: l });
    expect(!r.isError, `guide example ${ex.match_name} applies`, r.value);
  }
});

check("masks and shape layers draw where asked", async () => {
  const l = await solid("L");
  await call("add_mask", { layer_id: l, shape: { type: "rect", size: [400, 200] } });
  expect((await call("get_layer", { layer_id: l })).masks.length === 1, "one mask");
  const s = (await call("add_layer", { comp_id: comp, kind: "shape", options: { name: "S", position: [960, 540], shape: { type: "rect", size: [300, 100], fill: [1, 0, 0] } } })).id;
  const b = (await call("get_layer", { layer_id: s })).bounds.comp;
  expectNear([b.width, b.height], [300, 100], "shape bounds", 1);
  expectNear(b.center, [960, 540], "shape centre", 1);
});

// ----- layout (mock-design) -----
check("align_layers centres a layer in the comp by its bounds", async () => {
  const s = (await call("add_layer", { comp_id: comp, kind: "shape", options: { name: "S", position: [200, 200], shape: { type: "rect", size: [300, 100], fill: [1, 0, 0] } } })).id;
  await call("align_layers", { layer_ids: [s], align: "center", to: "comp" });
  expectNear((await call("get_layer", { layer_id: s })).bounds.comp.center, [960, 540], "centred", 0.5);
});

// ----- 3D and cameras (mock-camera) -----
check("a new camera sits in front of the comp (negative z) and a dolly in moves it closer", async () => {
  const cam = (await call("add_layer", { comp_id: comp, kind: "camera", options: { name: "Cam" } })).id;
  const g = await call("get_camera", { layer_id: cam });
  expectNear(g.position.slice(0, 2), [960, 540], "centred on the comp", 0.5);
  expect(g.position[2] < 0, "negative z", g.position);
  await call("camera_move", { layer_id: cam, type: "dolly", start: 0, duration: 2, distance: 500 });
  const k = (await call("get_keyframes", { layer_id: cam, path: "position" })).keys;
  expect(k.length >= 2 && k[k.length - 1].v[2] > k[0].v[2], "z increases (towards the comp)", k);
});

check("set_camera changes nothing when part of the call fails", async () => {
  const cam = (await call("add_layer", { comp_id: comp, kind: "camera", options: { name: "Cam" } })).id, other = await newComp("another comp");
  const far = (await call("add_layer", { comp_id: other, kind: "null", options: { name: "Far" } })).id, here = (await call("add_layer", { comp_id: comp, kind: "null", options: { name: "Here", position: [900, 500, 0] } })).id;
  const before = JSON.stringify(await call("get_camera", { layer_id: cam }));
  const change = { layer_id: cam, name: "New", zoom: 500, position: [5, 5, -500] };
  for (const bad of [{ focus_on_layer_id: far }, { look_at_layer_id: far }, { two_node: false, look_at_layer_id: here }, { iris_roundness: 5000 }]) {
    await callError("set_camera", { ...change, ...bad });
    const now = JSON.stringify(await call("get_camera", { layer_id: cam }));
    expect(now === before, `the camera is as it was after ${JSON.stringify(bad)}`, now);
  }
  const done = await call("set_camera", { ...change, look_at_layer_id: here, follow: true });
  expect(done.zoom === 500 && done.layer.name === "New" && done.driven_by.point_of_interest === "look-at", "a good call changes all of it", done);
  expectNear(done.position, [5, 5, -500], "position");
});

check("set_light and set_3d change nothing when After Effects refuses part of the call", async () => {
  const light = (await call("add_layer", { comp_id: comp, kind: "light", options: { name: "Key", light_type: "spot" } })).id, card = await solid("Card");
  const state = async (id: number) => JSON.stringify([await call("get_layer", { layer_id: id }), await call("list_properties", { layer_id: id, depth: 3, all: true })]);
  for (const time of [undefined, 1]) {
    const at = time === undefined ? {} : { time };
    for (const bad of [{ falloff_distance: 900 }, { light_type: "point", point_of_interest: [1, 2, 3] }, { light_type: "ambient" }]) {
      const before = await state(light);
      const e = await callError("set_light", { layer_id: light, ...at, name: "New", intensity: 150, color: [1, 0, 0], position: [3, 4, 5], ...bad });
      const now = await state(light);
      expect(e.code === "BAD_ARGS" && e.hint.length > 0 && now === before, `the light is as it was after ${JSON.stringify({ ...at, ...bad })}`, [e, before, now]);
    }
  }
  const moving = await solid("Moving"); await call("set_keyframes", { layer_id: moving, path: "position", keys: [{ t: 0, v: [0, 0] }, { t: 2, v: [100, 0] }] });
  for (const [id, bad] of [[moving, { position: [1, 2, 3] }], [card, { material: { ambient: 500 } }], [card, { three_d: false }]] as [number, Json][]) {
    const before = await state(id);
    await callError("set_3d", { layer_id: id, orientation: [1, 2, 3], scale: [50, 50, 50], ...bad });
    const now = await state(id);
    expect(now === before, `the layer is as it was after ${JSON.stringify(bad)}`, [before, now]);
  }
  const done = await call("set_light", { layer_id: light, light_type: "point", falloff: "smooth", falloff_distance: 900, intensity: 150, time: 1 });
  expect(done.light_type === "point" && done.falloff === "smooth" && done.intensity === 150, "a good call changes all of it", done);
});

check("add_layer gives a light its colour in the same call", async () => {
  for (const light_type of ["point", "spot", "parallel", "ambient"]) {
    const l = (await call("add_layer", { comp_id: comp, kind: "light", options: { light_type, color: [1, 0.5, 0] } })).id;
    const row = (await call("list_properties", { layer_id: l, group_path: ["ADBE Light Options Group", "ADBE Light Color"] })).properties[0];
    expectNear(row.value.slice(0, 3), [1, 0.5, 0], light_type);
  }
});

check("set_3d places a layer in depth", async () => {
  const l = await solid("L");
  await call("set_3d", { layer_id: l, three_d: true, z: 300 });
  const g = await call("get_layer", { layer_id: l });
  expect(g.three_d === true && g.transform.position[2] === 300, "3D at z 300", g);
});

// ----- motion (mock-motion) -----
check("animate, text_reveal and review_motion run on real layers", async () => {
  const l = await solid("L", { size: [300, 300] });
  await call("animate", { layer_ids: [l], move: "pop", time: 1 });
  const t = (await call("add_layer", { comp_id: comp, kind: "text", options: { name: "T", text: "REVEAL ME", text_style: { size: 100 } } })).id;
  await call("text_reveal", { layer_id: t, style: "rise", time: 0.5 });
  const g = await call("get_layer", { layer_id: t });
  expect(g.expressions?.length > 0 || /reveal/i.test(JSON.stringify(g)), "reveal added an expression", g.expressions);
  const r = await call("review_motion", { comp_id: comp });
  expect(typeof r === "object", "review result", r);
});

// After Effects 27.0 (host/CLAUDE.md): TextDocuments read inside review_motion's call corrupted ExtendScript's memory.
// The crash needs a big comp, so this checks the split itself on real text: an expression-driven and a keyed Source
// Text, small text still found through review_text, run after run.
check("review_motion finds small text with its sizes read in a call of their own, run after run", async () => {
  const text = async (name: string, s: string, size: number): Promise<number> => (await call("add_layer", { comp_id: comp, kind: "text", options: { name, text: s, text_style: { size } } })).id;
  const small = await text("Fine print", "fine print", 14);
  const count = await text("Count", "0", 120);
  await call("set_expression", { layer_id: count, path: ["ADBE Text Properties", "ADBE Text Document"], expression: "Math.round(time * 10).toString();" });
  const keyed = await text("Keyed", "one", 120);
  await call("set_text", { layer_id: keyed, time: 0, text: "one" });
  await call("set_text", { layer_id: keyed, time: 1, text: "two" });
  for (let run = 1; run <= 3; run++) {
    const s = (await call("review_motion", { comp_id: comp })).issues.filter((i: Json) => i.type === "small_text");
    expect(s.length === 1 && (s[0].layer_id ?? s[0].layer_ids?.[0]) === small, `run ${run}: the 14 px text is the one small text`, s);
  }
  expect((await call("get_comp", { comp_id: comp })).num_layers === 3, "After Effects still answers with all three layers");
});

// ----- output -----
check("preview_frame returns one tiled image for several times", async () => {
  await solid("L");
  const r = await c.call("preview_frame", { comp_id: comp, time: [0, 1, 2] });
  expect(!r.isError && r.images === 1, "one image", r);
});

// Undo and reads go through AppleScript's DoScript (macOS), outside the panel: an Undo run inside run_jsx's undo group
// does not act like Edit > Undo. After Effects 26.x is "Adobe After Effects 2026".
const AS_OUT = path.join(os.tmpdir(), "ae-motion-live-doscript.txt");
// The After Effects that is running ("Adobe After Effects 2027", "Adobe After Effects (Beta)"), from its process path.
function runningAeApp(): string {
  const ps = execFileSync("ps", ["-axo", "command"], { encoding: "utf8" });
  const m = /\/Applications\/[^\n]*?\/(Adobe After Effects[^/\n]*)\.app\/Contents\/MacOS\/After Effects/.exec(ps);
  return m ? m[1] : `Adobe After Effects 20${String(status.value.ae_version).split(".")[0]}`;
}
function viaAppleScript(code: string): Json {
  try { fs.rmSync(AS_OUT); } catch {}
  const js = `var f = new File(${JSON.stringify(AS_OUT)}); f.open("w"); f.write((function () { ${code} })()); f.close();`;
  const app = runningAeApp();
  execFileSync("osascript", ["-e", `tell application ${JSON.stringify(app)} to DoScript ${JSON.stringify(js)}`], { timeout: 30_000 });
  return JSON.parse(fs.readFileSync(AS_OUT, "utf8"));
}
const compState = (c: number, undo: boolean): Json =>
  // plain ExtendScript has no JSON (the CEP panel used to load a polyfill into it): build the text by hand
  viaAppleScript(`${undo ? "app.executeCommand(16); " : ""}var c = app.project.itemByID(${c}); return '{"layers":' + c.numLayers + ',"rf":' + c.resolutionFactor[0] + '}';`);

check("preview_frame leaves the undo history and the comp's resolution as they were", async () => {
  if (process.platform !== "darwin") return; // needs AppleScript
  // a full-resolution comp is rendered as it is: the next Undo takes back the last edit, not a resolution change
  await solid("bg");
  for (const time of [0.5, [0, 1, 2, 3]]) {
    await solid("last edit", { size: [200, 200] });
    await call("preview_frame", { comp_id: comp, time });
    const u = compState(comp, true);
    expect(u.layers === 1 && u.rf === 1, `after preview_frame time ${JSON.stringify(time)}, Undo takes back the last edit`, u);
  }
  // a comp the user (or After Effects) left at quarter resolution is previewed at half and left at quarter
  viaAppleScript(`app.project.itemByID(${comp}).resolutionFactor = [4, 4]; return "1";`);
  const q = await call("preview_frame", { comp_id: comp, time: 1 });
  expect(PNG.sync.read(fs.readFileSync(q.path)).width === 960 && compState(comp, false).rf === 4, "previewed at half, left at quarter", q);
});

// ----- UXP API additions (the uxp-migration branch) -----
const ffmpegBin = (): string | null => { for (const b of [process.env.AE_MCP_FFMPEG, "/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg", "ffmpeg"]) { if (!b) continue; try { execFileSync(b, ["-version"], { stdio: "ignore" }); return b; } catch {} } return null; };

check("detect_scenes finds the cuts in a clip, marks them and splits the layer into shots", async () => {
  const ff = ffmpegBin();
  if (!ff) return; // needs ffmpeg, like the tool
  const tmp = tempFolder(), clip = path.join(tmp.dir, "cuts.mp4");
  // red, green, blue, a second each: cuts at 1 s and 2 s (red and green have nearly the same brightness)
  execFileSync(ff, ["-loglevel", "error", "-y", "-f", "lavfi", "-i", "color=c=red:s=640x360:d=1:r=30", "-f", "lavfi", "-i", "color=c=green:s=640x360:d=1:r=30",
    "-f", "lavfi", "-i", "color=c=blue:s=640x360:d=1:r=30", "-filter_complex", "[0][1][2]concat=n=3:v=1:a=0", "-c:v", "libx264", "-pix_fmt", "yuv420p", clip]);
  try {
    const it = await call("import_footage", { path: clip });
    tmp.items.push(it.id);
    const l = (await call("add_layer", { comp_id: comp, kind: "footage", options: { item_id: it.id } })).id;
    const list = await call("detect_scenes", { layer_id: l });
    expect(list.shots === 3 && near(list.cuts[0], 1) && near(list.cuts[1], 2), "two cuts, at 1 and 2 s", list);
    await call("detect_scenes", { layer_id: l, action: "markers" });
    const m = await call("list_markers", { layer_id: l });
    expect(m.total === 2 && m.markers[0].comment === "Scene 2" && near(m.markers[1].time, 2), "markers Scene 2 and Scene 3 at the cuts", m);
    const sp = await call("detect_scenes", { layer_id: l, action: "split" });
    expect(sp.layers.length === 3 && near(sp.layers[1].in, 1) && near(sp.layers[2].in, 2) && near(sp.layers[0].out, 1), "one layer per shot", sp);
    expect((await callError("detect_scenes", { layer_id: await solid("S") })).code === "BAD_ARGS", "a solid has no video file");
  } finally { await tmp.done(); }
});

check("text layout: indents stick, a paragraph range styles one paragraph, box text overflow is reported and reviewed", async () => {
  const t = (await call("add_layer", { comp_id: comp, kind: "text", options: { text: "Title\nSecond paragraph\nThird", box_size: [900, 500], text_style: { size: 60 } } })).id;
  const set = await call("set_text", { layer_id: t, left_indent: 50, right_indent: 20, ranges: [{ paragraph: 1, justification: "center", space_before: 30 }] });
  expect(set.left_indent === 50 && set.right_indent === 20 && set.ranges[0].start === 6, "indents read back; paragraph 1 starts after the first line", set);
  const g = await call("get_text", { layer_id: t });
  expect(g.paragraphs === 3 && g.lines === 3 && g.overflow === undefined && g.justification === null, "3 paragraphs; alignment now differs between them; it fits", g);
  const over = (await call("add_layer", { comp_id: comp, kind: "text", options: { text: "This text is far too long for such a small box at this size", box_size: [300, 80], text_style: { size: 60 } } })).id;
  expect((await call("get_text", { layer_id: over })).overflow === true, "the small box overflows");
  const review = await call("review_motion", { comp_id: comp, scene: false, all: true });
  expect(JSON.stringify(review).includes("text_overflow"), "review_motion warns about it", review);
  expect((await callError("set_text", { layer_id: t, ranges: [{ paragraph: 9, justification: "left" }] })).code === "BAD_ARGS", "a paragraph that does not exist");
  // new text keeps each paragraph's layout: only the second one is centred with 30 px before it
  const two = (await call("add_layer", { comp_id: comp, kind: "text", options: { text: "Title\nSecond paragraph", text_style: { size: 60 } } })).id;
  const first = await call("set_text", { layer_id: two, ranges: [{ paragraph: 1, justification: "center", space_before: 30, size: 40 }] });
  expect(first.ranges[0].justification === "center" && first.ranges[0].space_before === 30, "paragraph fields are read back", first);
  await call("set_text", { layer_id: two, text: "A new title\nAnother line" });
  const kept = await call("get_text", { layer_id: two });
  expect(kept.justification === null && kept.ranges?.length === 1 && kept.ranges[0].size === 40 && kept.ranges[0].text.trim() === "Another line", "the second paragraph is still 40 px and laid out differently from the first", kept);
});

check("essential_graphics adds controls and names the template; set_comp guides add, convert percent and clear", async () => {
  const t = (await call("add_layer", { comp_id: comp, kind: "text", options: { text: "Headline" } })).id;
  const s1 = await solid("BG");
  const eg = await call("essential_graphics", { comp_id: comp, name: "Live Template", add: [{ layer_id: t, path: ["ADBE Text Properties", "ADBE Text Document"], name: "Title" }, { layer_id: s1, path: "opacity" }] });
  expect(eg.template === "Live Template" && eg.added === 2 && eg.controls.includes("Title") && eg.controls.length === 2, "two controls, one named", eg);
  expect((await callError("essential_graphics", { comp_id: comp, add: [{ layer_id: s1, path: "ADBE Transform Group" }] })).code === "BAD_ARGS", "a group can't be a control");
  const g1 = await call("set_comp", { comp_id: comp, guides: [{ orientation: "horizontal", position: 540 }, { orientation: "vertical", position: 10, unit: "percent" }] });
  expect(JSON.stringify(g1.guides) === JSON.stringify([{ orientation: "horizontal", position: 540, unit: "px" }, { orientation: "vertical", position: 192, unit: "px" }]), "a horizontal guide at 540 and a vertical one at 10% of 1920", g1.guides);
  const g2 = await call("set_comp", { comp_id: comp, clear_guides: true });
  expect(g2.guides.length === 0, "cleared", g2.guides);
});

check("set_item proxy sets, switches and removes a proxy; clean_project consolidates duplicates and replaces a font", async () => {
  const tmp = tempFolder();
  const png = new PNG({ width: 16, height: 16 }); png.data.fill(120);
  fs.writeFileSync(path.join(tmp.dir, "a.png"), PNG.sync.write(png)); fs.writeFileSync(path.join(tmp.dir, "a_proxy.png"), PNG.sync.write(png));
  try {
    const a = await call("import_footage", { path: path.join(tmp.dir, "a.png") });
    tmp.items.push(a.id);
    const p1 = await call("set_item", { item_id: a.id, proxy: path.join(tmp.dir, "a_proxy.png") });
    expect(p1.use_proxy === true && /a_proxy\.png$/.test(p1.proxy), "the proxy is set and used", p1);
    expect((await call("set_item", { item_id: a.id, use_proxy: false })).use_proxy === false, "switched back to the original");
    expect((await call("set_item", { item_id: a.id, proxy: null })).proxy === null, "removed");
    const dup = await call("import_footage", { path: path.join(tmp.dir, "a.png") });
    tmp.items.push(dup.id);
    const cl = await call("clean_project", { consolidate: true });
    expect(cl.consolidated >= 1, "the duplicate import was merged", cl);
    const t = (await call("add_layer", { comp_id: comp, kind: "text", options: { text: "Font swap", text_style: { font: "ArialMT" } } })).id;
    const fr = await call("clean_project", { replace_font: { from: "ArialMT", to: "Georgia" } });
    expect(fr.font_replaced?.to === "Georgia" && (await call("get_text", { layer_id: t })).font === "Georgia", "ArialMT became Georgia", fr);
  } finally { await tmp.done(); }
});

// ----- server-side features against the real host -----
check("batch runs several steps with $N references", async () => {
  const r = await call("batch", { steps: [
    { tool: "add_layer", args: { comp_id: comp, kind: "solid", options: { name: "B1" } } },
    { tool: "set_layer", args: { layer_id: "$1.id", in: 2 } },
  ] });
  const g = (await call("get_comp", { comp_id: comp })).layers;
  expect(g.length === 1 && g[0].name === "B1" && g[0].in === 2, "layer added and changed", { g, r });
});

check("batch named steps and defaults; an undeclared $word stays text", async () => {
  const r = await call("batch", {
    defaults: { add_layer: { comp_id: comp, kind: "text", options: { text_style: { size: 80 } } } },
    steps: [
      { tool: "add_layer", as: "cap", args: { options: { text: "costs $TSLA" } } },
      { tool: "set_layer", args: { layer_id: "$cap.id", in: 2 } },
    ],
  });
  const t = await call("get_text", { layer_id: r.results[0].id });
  const g = (await call("get_comp", { comp_id: comp })).layers;
  expect(t.text === "costs $TSLA" && near(t.size, 80) && g[0].in === 2, "default style applied, literal $TSLA, named reference resolved", { t, g });
});

check("add_layer fit covers or contains; source_in and stretch place the clip", async () => {
  const src = await newComp("4K source", { width: 3840, height: 2160, duration: 20 });
  const tall = await newComp("vertical", { width: 1080, height: 1920 });
  const cover = await call("add_layer", { comp_id: tall, kind: "precomp", options: { item_id: src, fit: "cover", in: 1, source_in: 9.3, stretch: 200, out: 4 } });
  const contain = await call("add_layer", { comp_id: tall, kind: "precomp", options: { item_id: src, fit: "contain" } });
  expectNear([cover.scale, contain.scale], [1920 / 2160 * 100, 1080 / 3840 * 100], "cover fills the height, contain the width", 1e-3);
  const l = await call("get_layer", { layer_id: cover.id });
  expectNear([l.start, l.in, l.out, l.stretch], [1 - 9.3 * 2, 1, 4, 200], "start = in - source_in * stretch, in and out kept", 1e-3);
  const e = await callError("add_layer", { comp_id: tall, kind: "precomp", options: { item_id: src, source_in: 3 } });
  expect(e.code === "BAD_ARGS" && /in/.test(e.hint), "source_in without in is refused with a hint", e);
});

check("errors use the ae-motion format", async () => {
  const e = await callError("get_layer", { layer_id: 999999 });
  expect(e.code === "NOT_FOUND" && typeof e.hint === "string", "NOT_FOUND with a hint", e);
});

// ----- a call does what it says or changes nothing (mock-rollback) -----
/** The comp and everything on its layers, as the tools read it. */
const snapshot = async (ids: number[]): Promise<string> => JSON.stringify([
  await call("get_comp", { comp_id: comp }), await call("get_layer", { layer_ids: ids }), await Promise.all(ids.map((i) => call("list_properties", { layer_id: i, depth: 5 }))),
]);

check("a call that fails changes nothing: settings, keys, effects, new layers and folders", async () => {
  const other = await newComp("Elsewhere");
  const a = await solid("A", { size: [300, 300] }), b = await solid("B"), far = (await call("add_layer", { comp_id: other, kind: "solid", options: {} })).id;
  const cam = (await call("add_layer", { comp_id: comp, kind: "camera", options: {} })).id, sh = (await call("add_layer", { comp_id: comp, kind: "shape", options: { shape: { type: "rect", fill: [1, 0, 0] } } })).id;
  await call("set_keyframes", { layer_id: a, path: "position", keys: [{ t: 0, v: [0, 0] }, { t: 1, v: [200, 100], interp: "spring" }, { t: 2, v: [300, 100], ease_in: "easy" }] });
  await call("apply_effect", { layer_id: a, match_name: "ADBE Fill" });
  const ids = [a, b, cam, sh], items = async (): Promise<number> => (await call("get_project", { limit: 1 })).num_items, n0 = await items();
  let before = await snapshot(ids);
  const calls: [string, Json, RegExp][] = [
    ["set_comp", { comp_id: comp, name: "X", duration: 5, work_area: { start: 4, duration: 5 } }, /0 to 5 s/],
    ["set_layer", { layer_id: a, name: "X", start: 2, quality: "draft", parent_id: a }, /its own parent/],
    ["set_layer", { layer_id: a, name: "X", parent_id: far }, /is in comp/],
    ["set_layer", { layer_id: a, in: 5, out: 3 }, /before it starts/],
    ["set_layer", { layer_id: cam, name: "X", blend_mode: "ADD" }, /no blend_mode/],
    ["set_property", { layer_ids: [b, cam], path: "opacity", value: 10 }, /Another setting hides it/],
    ["set_keyframes", { layer_id: a, path: "position", keys: [{ t: 0, v: [9, 9] }, { t: 1, v: 3 }] }, /takes \[x,y/],
    ["edit_keyframes", { layer_id: a, path: "position", edits: [{ action: "set", t: 0, v: [7, 7] }, { action: "delete", t: 1 }, { action: "delete", t: 8 }] }, /Edit 2/],
    ["edit_effect", { layer_id: a, effect_index: 1, action: "set", params: { Color: [0, 1, 0], Opacity: 50 } }, /0 to 1/],
    ["add_layer_style", { layer_id: b, style: "stroke", params: { size: "x" } }, /number/],
    ["animate", { layer_ids: [b, cam], move: "pop" }, /camera_move/],
    ["add_shape", { layer_id: sh, shape: { type: "path", vertices: [[0, 0], [9, 9]], in_tangents: [[0, 0]] } }, /per vertex/],
    ["add_layer", { comp_id: comp, kind: "shape", options: { shape: { type: "path" } } }, /2 vertices/],
    ["add_layer", { comp_id: comp, kind: "solid", options: { text: "Hi" } }, /does nothing for a solid/],
    ["transition", { comp_id: comp, time: 30 }, /past the comp's end/],
    ["preview_frame", { comp_id: comp, time: 30 }, /past the comp's end/],
  ];
  for (const [tool, args, re] of calls) {
    const e = await callError(tool, args), now = await snapshot(ids);
    expect(re.test(e.message + " " + e.hint), `${tool}: the error says why`, e);
    expect(now === before, `${tool} ${JSON.stringify(args).slice(0, 90)} left a change behind`);
    before = now;
  }
  const tmp = tempFolder();
  try {
    fs.writeFileSync(path.join(tmp.dir, "x.txt"), "no");
    await callError("import_footage", { path: path.join(tmp.dir, "x.txt"), folder: "Never made" });
    expect((await items()) === n0, "no layer source, folder or item left", [n0, await items()]);
  } finally { await tmp.done(); }
});

check("solo, durations and reversed layers: what was asked is what the layer has", async () => {
  const s = await solid("S", { duration: 2, start: 1 }); let l = await call("get_layer", { layer_id: s });
  expectNear([l.in, l.out], [1, 3], "a solid keeps the duration asked for");
  l = await call("set_layer", { layer_id: s, in: 5, out: 8 }); expectNear([l.in, l.out], [5, 8], "in and out past the old end");
  expect(/before it starts/.test((await callError("set_layer", { layer_id: s, in: 9, out: 2 })).message), "out before in is refused");
  let r = await call("set_layer", { layer_id: s, enabled: false }); r = await call("set_layer", { layer_id: s, enabled: true, solo: true }); expect(r.solo === true && r.enabled === true, "shown and soloed in one call", r);
  await call("set_layer", { layer_id: s, solo: false, enabled: false }); await call("set_layer", { layer_id: s, solo: false });
  const src = await newComp("Clip", { duration: 4 }), v = (await call("add_layer", { comp_id: comp, kind: "precomp", options: { item_id: src, start: 2 } })).id;
  r = await call("set_layer", { layer_id: v, stretch: -100 }); expectNear([r.in, r.out], [2, 6], "reversed over the same seconds");
  r = await call("set_layer", { layer_id: v, in: 3, out: 5 }); expectNear([r.in, r.out], [3, 5], "in and out trim a reversed layer");
  expect(/before it starts/.test((await callError("set_layer", { layer_id: v, in: 5.5, out: 4 })).message), "out before in is refused on a reversed layer too");
  const cut = await call("split_layer", { layer_ids: [v], time: 4 }); l = await call("get_comp", { comp_id: comp, at: 4.5, kind: "precomp" });
  expect(l.layers.length === 1 && l.layers[0].id === cut.splits[0].second.id, "the second half shows after the cut", [cut, l.layers]);
});

check("apply_preset goes on the layer it names, not on the selected one", async () => {
  const root = process.platform === "darwin" ? "/Applications" : "C:\\Program Files\\Adobe", dirs = fs.readdirSync(root).filter((d) => d.startsWith("Adobe After Effects")).map((d) => path.join(root, d, "Presets", "Behaviors"));
  const ffx = dirs.filter((d) => fs.existsSync(d)).flatMap((d) => fs.readdirSync(d).filter((x) => x.endsWith(".ffx")).map((x) => path.join(d, x))).sort()[0];
  if (!ffx) return; // presets are an optional part of the installation
  const tmp = tempFolder();
  try {
    fs.copyFileSync(ffx, path.join(tmp.dir, "p.ffx"));
    const a = await solid("Named"), b = await solid("Selected"); // the newest layer is the selected one
    const r = await call("apply_preset", { layer_id: a, ffx_path: path.join(tmp.dir, "p.ffx") });
    expect(r.id === a && r.effects?.length > 0, "the effects it brought are listed", r);
    expect((await call("get_layer", { layer_id: a })).effects?.length === r.effects.length && !(await call("get_layer", { layer_id: b })).effects, "only the named layer has them");
  } finally { await tmp.done(); }
});

check("edit tools on real layers: sequence, shift, ripple delete, trim, markers, playhead, order, source", async () => {
  const a = await solid("A", { out: 3 }), b = await solid("B", { out: 2 }), d = await solid("C", { in: 6, out: 8 });
  let r = await call("sequence_layers", { layer_ids: [a, b], overlap: 0.5 }); expectNear([r.layers[1].in, r.layers[1].out], [2.5, 4.5], "B starts half a second before A ends");
  r = await call("shift_layers", { layer_ids: [b], offset_seconds: 1 }); expectNear(r.layers[0].in, 3.5, "shifted");
  r = await call("delete_range", { comp_id: comp, start: 5, end: 6 }); expect(r.shifted.length === 1 && !("deleted" in r), "C moves up, empty lists left out", r); expectNear((await call("get_layer", { layer_id: d })).in, 5, "ripple");
  await call("add_marker", { comp_id: comp, time: 1 }); await call("add_marker", { comp_id: comp, time: 4 });
  r = await call("align_to_markers", { layer_ids: [a, b], trim_to_next: true }); expectNear([(await call("get_layer", { layer_id: a })).in, (await call("get_layer", { layer_id: b })).in], [1, 4], "one layer per marker");
  await call("delete_marker", { comp_id: comp, index: 1 }); expect((await call("list_markers", { comp_id: comp })).markers.length === 1, "one marker left");
  r = await call("set_playhead", { comp_id: comp, time: 2 }); expect(r.frame === 60, "playhead", r);
  const src = await newComp("Src"); r = await call("replace_source", { layer_id: d, item_id: src }); expect((await call("get_layer", { layer_id: d })).kind === "precomp", "source replaced");
  r = await call("trim_comp", { comp_id: comp, to: "layers" }); expectNear((await call("get_comp", { comp_id: comp })).duration, r.duration, "trimmed");
  await call("delete_layer", { layer_id: d }); expect((await callError("get_layer", { layer_id: d })).code === "NOT_FOUND", "deleted");
});

check("animation and design tools on real layers: copy, stagger, style, modifier, outlines, transition, links", async () => {
  const a = await solid("A", { size: [100, 100] }), b = await solid("B", { size: [100, 100] });
  await call("set_keyframes", { layer_id: a, path: "opacity", keys: [{ t: 0, v: 0 }, { t: 1, v: 100, ease_in: "easy" }] });
  await call("copy_animation", { from_layer_id: a, path: "opacity", to_layer_ids: [b] }); await call("stagger", { layer_ids: [a, b], path: "opacity", offset_seconds: 0.5 });
  const k = await call("get_keyframes", { layer_id: b, path: "opacity" }); expectNear([k.keys[0].t, k.keys[1].t], [0.5, 1.5], "copied, then staggered"); expect(k.keys[1].ease_in === "easy", "with its easing", k.keys[1]);
  let r = await call("add_layer_style", { layer_id: b, style: "drop_shadow", params: { distance: 12 } }); expect(r.enabled === true, "style on", r);
  const sh = (await call("add_layer", { comp_id: comp, kind: "shape", options: { shape: { type: "path", vertices: [[0, 0], [200, 0], [200, 200]], stroke: [1, 1, 1], stroke_width: 6 } } })).id;
  await call("add_shape", { layer_id: sh, shape: { type: "star", fill: [1, 1, 0] } }); await call("add_shape_modifier", { layer_id: sh, modifier: "trim_paths", params: { End: 50 } });
  const t = (await call("add_layer", { comp_id: comp, kind: "text", options: { text: "Hi" } })).id; r = await call("text_to_shapes", { layer_id: t }); expect(r.groups === 2, "one group per letter", r);
  r = await call("add_property", { layer_id: t, group_path: ["ADBE Text Properties", "ADBE Text Animators"], match_name: "ADBE Text Animator" }); expect(r.path.length === 3, "animator path", r);
  r = await call("transition", { comp_id: comp, time: 5, type: "bars" }); expectNear(r.covered_at, 5, "covers the frame at 5 s");
  const row = await call("list_properties", { layer_id: b, group_path: "scale" }); expect(row.properties[0]?.match_name === "ADBE Scale", "a path to one property shows it", row);
  // unlinking keeps the place, or with jump the layer's own values
  const n = (await call("add_layer", { comp_id: comp, kind: "null", options: { position: [100, 100] } })).id, pos = async (): Promise<number[]> => (await call("get_layer", { layer_id: b })).transform.position;
  const free = await pos(); await call("link_layers", { layer_ids: [b], parent_id: n }); const own = await pos();
  await call("link_layers", { layer_ids: [b], parent_id: null, jump: true }); expectNear(await pos(), own, "jump keeps its own values");
  await call("link_layers", { layer_ids: [b], parent_id: n, jump: true }); await call("link_layers", { layer_ids: [b], parent_id: null }); expect(!near(own[0], free[0]), "the parent gave it other values", [own, free]);
});

check("camera shake, rig and views on a real camera", async () => {
  const cam = (await call("add_layer", { comp_id: comp, kind: "camera", options: {} })).id;
  await call("camera_shake", { layer_id: cam, target: "all" }); expect(/camera_shake remove/.test((await callError("camera_rig", { layer_id: cam, action: "create" })).hint), "the rig names the shake");
  let r = await call("camera_shake", { layer_id: cam, remove: true }); expect(r.removed.length === 3, "every shake gone", r);
  r = await call("camera_rig", { layer_id: cam, action: "create" }); expect(r.controls.length === 2, "two controls", r);
  r = await call("get_camera", { layer_id: cam }); expect(r.driven_by.position === "rig" && !("zoom" in r.driven_by), "only what is driven", r.driven_by);
  await call("camera_rig", { layer_id: cam, action: "remove" }); expect(!(await call("get_camera", { layer_id: cam })).driven_by, "static again");
  await call("set_3d_view", { view: "top", comp_id: comp }); await call("set_3d_view", { view: "active_camera", comp_id: comp });
});

check("sound tools on a real track: beats found, a muted track stays muted, effects placed by their peak, reactions", async () => {
  const tmp = tempFolder();
  try {
    // 8 s of clicks at 120 bpm, and a sound loudest at 0.5 s
    const wav = (name: string, dur: number, f: (t: number) => number): string => {
      const sr = 44100, n = Math.round(sr * dur), b = Buffer.alloc(44 + n * 2);
      b.write("RIFF"); b.writeUInt32LE(36 + n * 2, 4); b.write("WAVEfmt ", 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(sr, 24); b.writeUInt32LE(sr * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write("data", 36); b.writeUInt32LE(n * 2, 40);
      for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(32000 * Math.max(-1, Math.min(1, f(i / sr)))), 44 + i * 2);
      const p = path.join(tmp.dir, name); fs.writeFileSync(p, b); return p;
    };
    const beat = await call("import_footage", { path: wav("beat.wav", 8, (t) => Math.exp(-((t + 0.25) % 0.5) * 30) * Math.sin(t * 700)) }); tmp.items.push(beat.id);
    const m = (await call("add_layer", { comp_id: comp, kind: "footage", options: { item_id: beat.id } })).id, box = await solid("Box", { size: [100, 100] });
    await call("set_layer", { layer_id: m, audio: false });
    let r = await call("beat_markers", { audio_layer_id: m }); expect(Math.abs(r.bpm - 120) < 2 && r.count >= 14, "120 bpm", r);
    r = await call("set_layer", { layer_id: m, name: "Music" }); expect((await callError("add_layer", { comp_id: comp, kind: "footage", options: { item_id: beat.id, color: [1, 1, 1] } })).code === "BAD_ARGS", "a color does nothing for footage");
    r = await call("audio_react", { audio_layer_id: m, layer_ids: [box], path: "scale", from: [100, 100], to: [150, 150] }); expect(r.valid === true, "the reaction is valid", r);
    expect(/takes one number/.test((await callError("audio_react", { audio_layer_id: m, layer_ids: [box], path: "opacity", from: 0, to: [1, 2] })).message), "a wrong range is refused before anything is made");
    r = await call("add_sfx", { comp_id: comp, path: wav("hit.wav", 1, (t) => Math.exp(-Math.abs(t - 0.5) * 20) * Math.sin(t * 900)), time: 3 }); expectNear([r.hit, r.peak_offset], [3, 0.5], "its peak lands on 3 s", 0.05);
    const l = (await call("get_layer", { layer_id: r.layer.id })).source_id; if (l) tmp.items.push(l);
    await call("animate", { layer_ids: [await solid("Card")], move: "pop", time: 5 }); expect((await call("find_sound_cues", { comp_id: comp })).count > 0, "the move wants a sound");
  } finally { await tmp.done(); }
});

check("a render template name After Effects does not have is refused before a render starts", async () => {
  const tmp = tempFolder();
  try {
    await call("save_project", { path: path.join(tmp.dir, "p.aep") });
    const e = await callError("render_start", { comp_id: comp, output_path: path.join(tmp.dir, "x.mov"), om_template: "no such template" });
    expect(e.code === "NOT_FOUND" && /Installed: .*Lossless|Installed: .*High Quality/.test(e.hint), "the installed names are listed", e);
    await call("save_project", { snapshot: true, note: "live" }); expect(fs.existsSync(path.join(tmp.dir, "snapshots")), "a snapshot next to it");
    await call("open_project", { path: path.join(tmp.dir, "p.aep"), discard_unsaved: true });
    await call("open_project", { new: true, discard_unsaved: true });
  } finally { await tmp.done(); }
});

// ----- run -----
await call("open_project", { new: true, discard_unsaved: true });
const results: [string, boolean, string?][] = [];
for (const [name, fn] of checks) {
  if (only && !only.split("|").some((o) => name.includes(o))) continue;
  try {
    comp = await newComp(name.slice(0, 30));
    await fn();
    results.push([name, true]);
  } catch (e) { results.push([name, false, e instanceof Error ? e.message : String(e)]); }
}
c.close();
let failed = 0;
for (const [name, pass, msg] of results) { console.log((pass ? "PASS  " : "FAIL  ") + name + (msg ? "\n      " + msg : "")); if (!pass) failed++; }
console.log(`\n${results.length - failed}/${results.length} live checks passed (After Effects ${status.value.ae_version})`);
process.exit(failed ? 1 : 0);
