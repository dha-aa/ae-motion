// Is this version better than an older one? Runs the same tool calls on both in the running After Effects, on the same
// fixed project (test/eval/fixture.ts), and prints what each reply costs in tokens, how long it takes and whether it
// failed. No model and no cost.
//
//   npm run build && node test/compare/run.ts --yes [--from v2.28.2] [--only word] [--out folder]
//
// --from is any git tag, branch or commit (default: the newest release, or the last commit while no release is a UXP
// build). It is built in a temp folder and kept there for the next run. Both versions must be UXP builds: the plugin
// can't run the old CEP panel's ExtendScript. Replaces the project open in After Effects with a new, unsaved one. Not
// part of `npm test`.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startClient, type Client } from "../../scripts/mcp-client.ts";
import { buildFixture, must } from "../eval/fixture.ts";
import { hostSwap } from "./host-swap.ts";

type Json = Record<string, any>;
/** What one call gave: tokens and ok are the same every time; ms is the middle of its runs. */
type Result = { tokens: number; ms: number; error: string; reply: string };
type Version = { label: string; dir: string; definitions: number; instructions: number; results: Map<string, Result> };

const argv = process.argv.slice(2);
const option = (name: string): string | undefined => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
if (!argv.includes("--yes")) {
  console.error("The comparison replaces the project open in After Effects with a new, unsaved one. Save your work, then run with --yes.");
  process.exit(2);
}
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const git = (...args: string[]): string => execFileSync("git", args, { cwd: ROOT, encoding: "utf8" }).trim();
const only = option("--only"), out = path.resolve(option("--out") ?? path.join(os.tmpdir(), "ae-motion-compare", "replies"));
const isUxp = (ref: string): boolean => git("ls-tree", "--name-only", ref, "uxp/plugin/main.js") !== "";
const newest = git("tag", "--list", "v*", "--sort=-v:refname").split("\n")[0], from = option("--from") ?? (newest && isUxp(newest) ? newest : "HEAD");
if (!isUxp(from)) { console.error(`${from} has no UXP plugin (uxp/plugin/), so it can't be compared here. Pass --from a commit that has it.`); process.exit(2); }
const { textTokens, imageTokens } = await import(path.join(ROOT, "dist", "usage.js")) as { textTokens: (chars: number) => number; imageTokens: (base64: string) => number };

/** The dependencies a checkout's lock file names (its own version number, which changes with every release, left out). */
function locked(dir: string): string {
  const lock = JSON.parse(fs.readFileSync(path.join(dir, "package-lock.json"), "utf8")) as Json;
  delete lock.version; delete lock.packages[""].version;
  return JSON.stringify(lock);
}

/** Build a git ref in a temp folder (once per commit) and return the folder. */
function buildRef(ref: string): string {
  const commit = git("rev-parse", "--verify", `${ref}^{commit}`), dir = path.join(os.tmpdir(), "ae-motion-compare", commit.slice(0, 12)), done = path.join(dir, ".built");
  if (fs.existsSync(done)) return dir;
  console.log(`Building ${ref}...`);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const tar = path.join(dir, "source.tar");
  git("archive", "--format=tar", "-o", tar, commit);
  execFileSync("tar", ["-xf", "source.tar"], { cwd: dir });
  fs.rmSync(tar);
  const shell = process.platform === "win32"; // npm is a .cmd there
  // the same dependencies: share this checkout's; others: install that version's own
  if (locked(dir) === locked(ROOT)) fs.symlinkSync(path.join(ROOT, "node_modules"), path.join(dir, "node_modules"), "junction");
  else execFileSync("npm", ["ci"], { cwd: dir, shell, stdio: ["ignore", "ignore", "inherit"] });
  execFileSync("npm", ["run", "build"], { cwd: dir, shell, stdio: ["ignore", "ignore", "inherit"] });
  fs.writeFileSync(done, "");
  return dir;
}

/** Make the connected plugin run this build's host commands, until it is reloaded or another build is loaded. */
async function loadHost(dir: string): Promise<void> {
  const c = await startClient({ AE_MCP_ALLOW_JSX: "1" }), file = path.join(dir, "uxp", "plugin", "host.js").replace(/\\/g, "/");
  try {
    await must(c, "run_jsx", { code: hostSwap(file) });
  } finally { c.close(); }
}

/** The calls, in order: what models used most in the evaluation. ids: the fixture's comps; layer: a layer's id. */
function calls(ids: Json, layer: (comp: string, name: string) => number): { reads: [string, string, Json][]; edits: [string, string, Json][] } {
  const film = ids["Launch film"], offer = ids.Offer, headline = layer("Offer", "Headline"), cam = layer("Map", "Map camera"), glow = layer("Pour", "Cup glow");
  return {
    reads: [
      ["whole project", "get_project", {}],
      ["one comp by name", "get_project", { name: "Offer" }],
      ["comp: the film", "get_comp", { comp_id: film }],
      ["comp: 14 layers", "get_comp", { comp_id: ids["End card"] }],
      ["comp: 180 captions", "get_comp", { comp_id: ids["Captions 9x16"] }],
      ["layer: text", "get_layer", { layer_id: headline }],
      ["layer: keys", "get_layer", { layer_id: layer("Pour", "Kettle") }],
      ["layer: effect, expression", "get_layer", { layer_id: glow }],
      ["properties", "list_properties", { layer_id: glow, depth: 2 }],
      ["properties: all of them", "list_properties", { layer_id: glow, depth: 6, all: true }],
      ["keyframes", "get_keyframes", { layer_id: layer("Offer", "Price badge"), path: "rotation" }],
      ["text and styling", "get_text", { layer_id: headline }],
      ["camera", "get_camera", { layer_id: cam, time: 2 }],
      ["markers", "list_markers", { comp_id: film }],
      ["review a comp", "review_motion", { comp_id: ids["End card"] }],
      ["review the film", "review_motion", { comp_id: film }],
      ["find effects", "find_effects", { query: "blur" }],
      ["find fonts", "find_fonts", { query: "helvetica" }],
      ["preview 1 frame", "preview_frame", { comp_id: offer, time: 2 }],
      ["preview 6 frames", "preview_frame", { comp_id: film, time: [1, 7, 13, 18, 24, 32] }],
      ["guide", "guide", {}],
      ["guide: text, motion", "guide", { topics: ["text", "motion"] }],
      ["mistake: no such layer", "get_layer", { layer_id: 999999 }],
      ["mistake: wrong argument", "set_text", { layer_id: headline, colour: [1, 0, 0] }],
      ["mistake: layer elsewhere", "set_camera", { layer_id: cam, focus_on_layer_id: headline }],
    ],
    // each once, as it changes the project
    edits: [
      ["change styled text", "set_text", { layer_id: headline, text: "Three bags for the price of one" }],
      ["style part of a text", "set_text", { layer_id: headline, ranges: [{ match: "price", size: 140, color: [1, 1, 1] }] }],
      ["add text", "add_layer", { comp_id: offer, kind: "text", options: { name: "Note", text: "Until Sunday", text_style: { size: 60 }, position: [960, 950] } }],
      ["add a shape", "add_layer", { comp_id: offer, kind: "shape", options: { name: "Bar", shape: { type: "rect", size: [400, 12], fill: [1, 0.7, 0.2] }, position: [960, 520] } }],
      ["keyframes", "set_keyframes", { layer_id: layer("Tasting", "Spoon"), path: "position", keys: [{ t: 0, v: [400, 760], ease_out: "easy" }, { t: 1, v: [960, 760], ease_in: "easy" }] }],
      ["animate in", "animate", { layer_ids: [layer("End card", "Wordmark"), layer("End card", "Tagline")], move: "slide", phase: "in" }],
      ["reveal text", "text_reveal", { layer_id: layer("Tasting", "Line 1"), style: "rise", by: "words" }],
      ["camera move", "camera_move", { layer_id: cam, type: "dolly", start: 0, duration: 3, distance: 300 }],
      ["move a layer in 3D", "set_3d", { layer_id: layer("Map", "Street"), z: 400 }],
      ["align", "align_layers", { layer_ids: [layer("Map", "Place"), layer("Map", "Hours")], align: "h_center", to: "comp" }],
      ["batch of 3", "batch", { steps: [
        { tool: "add_layer", as: "a", args: { comp_id: ids.Tasting, kind: "text", options: { name: "New", text: "New", position: [960, 200] } } },
        { tool: "apply_effect", args: { layer_id: "$a.id", match_name: "ADBE Gaussian Blur 2" } },
        { tool: "set_property", args: { layer_id: "$a.id", path: "opacity", value: 60 } },
      ] }],
    ],
  };
}

async function measure(label: string, dir: string): Promise<Version> {
  await loadHost(dir);
  const c = await startClient({}, path.join(dir, "dist", "index.js"));
  try {
    const v: Version = { label, dir, definitions: textTokens(JSON.stringify(await c.tools()).length), instructions: textTokens(c.instructions.length), results: new Map() };
    const started = Date.now(), ids = await buildFixture(c);
    console.log(`${label}: project built in ${((Date.now() - started) / 1000).toFixed(1)} s, measuring...`);
    const layers = new Map<string, number>();
    for (const [name, id] of Object.entries(ids)) if (name !== "Captions 9x16") for (const l of (await must(c, "get_comp", { comp_id: id })).layers) layers.set(`${name}/${l.name}`, l.id);
    const layer = (comp: string, name: string): number => { const id = layers.get(`${comp}/${name}`); if (!id) throw new Error(`the project has no layer ${comp}/${name}`); return id; };
    const { reads, edits } = calls(ids, layer);
    const wanted = (name: string, tool: string): boolean => !only || name.includes(only) || tool.includes(only);
    for (const [name, tool, args] of reads) if (wanted(name, tool)) v.results.set(`${tool}  ${name}`, await time(c, tool, args, 5));
    for (const [name, tool, args] of edits) if (wanted(name, tool)) v.results.set(`${tool}  ${name} (edit)`, await time(c, tool, args, 1));
    return v;
  } finally { c.close(); }
}

async function time(c: Client, tool: string, args: Json, times: number): Promise<Result> {
  const ms: number[] = [];
  let r;
  // a slow call needs no repeats: what varies is small next to it
  for (let i = 0, all = 0; i < times && all < 800; i++) { const t = performance.now(); r = await c.call(tool, args); ms.push(performance.now() - t); all += ms[i]; }
  const reply = typeof r!.value === "string" ? r!.value : JSON.stringify(r!.value, null, 1);
  const tokens = textTokens(typeof r!.value === "string" ? r!.value.length : JSON.stringify(r!.value).length) + r!.imageData.reduce((n, d) => n + imageTokens(d), 0);
  return { tokens, ms: ms.sort((a, b) => a - b)[Math.floor(ms.length / 2)], error: r!.isError ? String(r!.value?.error?.code ?? "error") : "", reply };
}

const oldDir = buildRef(from), clean = git("status", "--porcelain", "host", "src", "uxp") === "";
const versions: Version[] = [];
try {
  versions.push(await measure(from, oldDir));
  versions.push(await measure(`now (${git("rev-parse", "--short", "HEAD")}${clean ? "" : " + local changes"})`, ROOT));
} finally { await loadHost(ROOT); } // After Effects keeps this checkout's build, whatever happened
const [before, after] = versions;

// ----- the report -----
// token counts are exact, so any change of 1% counts; times vary from run to run, so only clear differences do
const pct = (a: number, b: number): string => (a === b ? "" : `${b > a ? "+" : "-"}${Math.abs(Math.round(((b - a) / Math.max(a, 1)) * 100))}%`);
const slower = (a: number, b: number): string => (Math.abs(b - a) < 40 || Math.abs(b - a) / Math.max(a, 1) < 0.3 ? "" : b > a ? "slower" : "faster");
const rows: string[][] = [["call", "tokens before", "now", "", "ms before", "now", "", "note"]];
const totals = { before: 0, after: 0, msBefore: 0, msAfter: 0 }, broke: string[] = [], fixed: string[] = [];
fs.rmSync(path.join(out, "before"), { recursive: true, force: true }); fs.rmSync(path.join(out, "now"), { recursive: true, force: true });
for (const [key, a] of before.results) {
  const b = after.results.get(key)!, file = key.replace(/[^a-z0-9]+/gi, "-").replace(/-+$/, "") + ".json", notes: string[] = [];
  if (!a.error && b.error) { broke.push(key); notes.push(`FAILS NOW: ${b.error}`); }
  else if (a.error && !b.error) { fixed.push(key); notes.push(`failed before: ${a.error}`); }
  else if (a.error) notes.push(key.includes("  mistake: ") ? "refused, as it should" : `fails in both: ${b.error}`);
  // ids are given out anew in each project; a preview's file name has the time in it
  const same = (r: Result): string => r.reply.replace(/preview_[\w.-]+/g, "");
  if (!b.error === !a.error && same(a) !== same(b)) notes.push("reply changed");
  totals.before += a.tokens; totals.after += b.tokens; totals.msBefore += a.ms; totals.msAfter += b.ms;
  rows.push([key, String(a.tokens), String(b.tokens), pct(a.tokens, b.tokens), a.ms.toFixed(0), b.ms.toFixed(0), slower(a.ms, b.ms), notes.join("; ")]);
  for (const [folder, r] of [["before", a], ["now", b]] as const) { fs.mkdirSync(path.join(out, folder), { recursive: true }); fs.writeFileSync(path.join(out, folder, file), r.reply); }
}
rows.push(["all calls", String(totals.before), String(totals.after), pct(totals.before, totals.after), totals.msBefore.toFixed(0), totals.msAfter.toFixed(0), slower(totals.msBefore, totals.msAfter), ""]);
rows.push(["tool definitions", String(before.definitions), String(after.definitions), pct(before.definitions, after.definitions), "", "", "", ""]);
rows.push(["instructions", String(before.instructions), String(after.instructions), pct(before.instructions, after.instructions), "", "", "", ""]);
const width = rows[0].map((_, i) => Math.max(...rows.map((r) => r[i].length)));
console.log(`\n${before.label} compared with ${after.label}\n`);
for (const r of rows) console.log(r.map((x, i) => (i === 0 || i === 3 || i >= 6 ? x.padEnd(width[i]) : x.padStart(width[i]))).join("  ").trimEnd());
console.log(`\nFails now but worked before: ${broke.join(", ") || "none"}. Works now but failed before: ${fixed.join(", ") || "none"}.`);
console.log(`Replies to compare: diff -r "${path.join(out, "before")}" "${path.join(out, "now")}"`);
process.exitCode = broke.length ? 1 : 0;
