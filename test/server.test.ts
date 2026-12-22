// Integration tests for the MCP server against a fake bridge and a fake aerender (no After Effects needed):
// render job lifecycle, preview_frame, and how arguments are forwarded (path sandboxing, run_jsx gate).
// Uses a bash script as the fake aerender, so it is skipped on Windows.
import http from "node:http";
import os from "node:os";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import type { AddressInfo } from "node:net";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { PNG } from "pngjs";
import { startFakePlugin, type Out } from "./fake-plugin.ts";

/** A JSON-RPC reply from the server; `result` is a CallToolResult for tools/call. */
type RpcReply = { id?: number; result?: CallToolResult; error?: { code: number; message: string } };
type Json = Record<string, any>; // tool payloads and forwarded args are free-form JSON

if (process.platform === "win32") { console.log("SKIP  render tests (need bash)"); process.exit(0); }
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "ae-motion-render-"));
const SERVER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "dist", "index.js");
const { DESIGN_RULES, RUN_JSX_RULE, USER_RULES } = await import(new URL("../dist/prompts.js", import.meta.url).href) as { DESIGN_RULES: string; RUN_JSX_RULE: string; USER_RULES: string };
let prepareOk = true;
let prepareFps: number | undefined; // set: prepare_render reports a frame rate (and 240 frames), so the server passes a range
const received: Record<string, Json> = {}; // command -> args of the last call the fake bridge received
const calls: string[] = []; // every command the fake bridge received, in order
let reviewTextOld = false; // review_text is unknown, as in a host.jsx from before it
let heldClosed = 0; // held commands (split_layer at time 99) the server cancelled before they started

// The fake After Effects: answers a command (null: never answered, a command still waiting in the plugin's queue).
function handle(cmd: string, args: Json): Json | null {
  // never answered: stands for a command waiting in the plugin's queue, which the plugin drops when the server cancels it
  if (cmd === "split_layer" && args.time === 99) return null;
  if (cmd === "get_project" && args.name === "HOLD") return null; // a server-side tool
  if (cmd === "run_jsx") return { ok: true, result: { result: "x".repeat(30000) } }; // a read over CHARACTER_LIMIT
  if (cmd === "get_text" && args.layer_id === 777) return { ok: false, error: { code: "NOT_FOUND", message: "No text: " + "y".repeat(30000), hint: "Use get_comp" } };
  if (cmd === "add_layer") return { ok: true, result: { id: 42, name: args.options?.name ?? "L" } };
  if (cmd === "scene_source") return args.layer_id === 50 ? { ok: true, result: { path: "/m/cuts.mp4", start: 2, stretch: 200, in: 2, out: 12, frame_duration: 1 / 30 } } : { ok: false, error: { code: "BAD_ARGS", message: "Layer is not a footage layer with a file" } };
  if (cmd === "detect_scenes") return { ok: true, result: { cuts: args.cuts, action: args.action } };
  if (cmd === "delete_layer" && args.layer_id === 13) return { ok: false, error: { code: "NOT_FOUND", message: "No layer with id 13", hint: "Use get_comp" } };
  if (cmd === "prepare_render") {
    if (!prepareOk) return { ok: false, error: { code: "BAD_ARGS", message: "Project has never been saved" } };
    if (prepareFps) return { ok: true, result: { project_path: "/tmp/x.aep", comp_name: "C", total_frames: 240, aerender_dir: DIR, frame_rate: prepareFps, display_start_frame: 0 } };
    return { ok: true, result: { project_path: "/tmp/x.aep", comp_name: "C", total_frames: 10, aerender_dir: DIR } };
  }
  if (cmd === "save_project") { fs.writeFileSync(path.join(DIR, "proj.aep"), "aep v" + calls.length); return { ok: true, result: { project_path: path.join(DIR, "proj.aep") } }; }
  if (cmd === "get_selection") return { ok: false, error: { code: "AE_ERROR", message: "boom", hint: "try again" } };
  if (cmd === "beat_markers") return { ok: true, result: { times: "x".repeat(30000) } }; // a mutating tool over CHARACTER_LIMIT
  if (cmd === "list_properties") return { ok: true, result: { properties: "x".repeat(30000) } }; // over CHARACTER_LIMIT
  if (cmd === "preview_frame") {
    // After Effects writes the PNG after the command returns (a moment for light frames, seconds for heavy 3D ones):
    // half the file at 300 ms and the rest at 700 ms, so a server that took the half-written file would fail
    const png = PNG.sync.write(Object.assign(new PNG({ width: 64, height: 36 }), { data: Buffer.alloc(64 * 36 * 4, 200) }));
    setTimeout(() => fs.writeFileSync(args.output_path, png.subarray(0, png.length >> 1)), 300);
    setTimeout(() => fs.writeFileSync(args.output_path, png), 700);
    return { ok: true, result: args.time >= 5 ? { scene: "S02 Gold" } : {} };
  }
  // review_motion's host review (already sorted: warnings first, then by time) and review_text before it (small
  // text; comp 2 has a reveal from before 2.8.2, whose length it reads)
  if (cmd === "review_text" && reviewTextOld) return { ok: false, error: { code: "BAD_ARGS", message: "Unknown command: review_text" } };
  if (cmd === "review_text" && args.comp_id === 3) return { ok: false, error: { code: "NOT_FOUND", message: "No comp with id 3" } };
  if (cmd === "review_text" && args.comp_id === 2) return { ok: true, result: { issues: [], reveal_units: { "7": 12 } } };
  if (cmd === "review_motion") return { ok: true, result: { issues: [{ type: "late_start", severity: "warn", t: 0 }, { type: "linear", severity: "warn", t: 2 }], stats: { layers: 3 } } };
  if (cmd === "review_text") return { ok: true, result: { issues: [{ type: "small_text", severity: "warn", layer_id: 5, size: 12, t: [] }] } };
  return { ok: true, result: {} };
}

// the fake UXP plugin (test/fake-plugin.ts): records every command, then answers it with handle()
const plugin = startFakePlugin(DIR, (cmd, args) => {
  received[cmd] = args;
  calls.push(cmd);
  return handle(cmd, args) as Out | null;
}, () => { heldClosed++; });

const fake = path.join(DIR, "aerender");
fs.writeFileSync(fake, `#!/bin/bash\necho $$ > ${DIR}/aerender.pid\necho "$@" > ${DIR}/aerender.args\nif [ "$FAKE_MODE" = "dir" ]; then\n  while [ "$1" != "-output" ]; do shift; done\n  mkdir -p "$2"; printf data > "$2/part"; echo "PROGRESS: finished"; exit 0\nfi\nif [ "$FAKE_MODE" = "write" ] || [ "$FAKE_MODE" = "gpu" ]; then\n  while [ "$1" != "-output" ]; do shift; done\n  out="$2"\n  if [ "$FAKE_MODE" = "gpu" ]; then echo "PROGRESS:  0:00:29:00 (870): 0 Seconds"; echo "PROGRESS:  After Effects has encountered a failure (code: 19969) related to GPU-enabled effects on this frame. This is likely because your GPU is out of memory."; fi\n  echo "PROGRESS: finished"; printf data > "\${out%.*}.mp4"; exit 0\nfi\nif [ "$FAKE_MODE" = "badname" ]; then echo "PROGRESS: Adding specified comp to Render Queue"; echo "aerender ERROR: No output module template was found with the given name."; exit 0; fi\nif [ "$FAKE_MODE" = "progress" ]; then\n  sleep 0.6; for f in 1 2 3 4; do echo "PROGRESS:  0:00:00:0$f ($f): 0 Seconds"; sleep 0.25; done\nfi\nexec sleep 300\n`, { mode: 0o755 });

// a fake ffmpeg: a probe sees video and audio, the check finds black 2-4 s, deliver writes its output (last argument)
const fakeFf = path.join(DIR, "ffmpeg");
fs.writeFileSync(fakeFf, `#!/bin/bash\necho "$@" >> ${DIR}/ffmpeg.calls\nlast="\${@: -1}"\nif echo "$@" | grep -q scdet; then echo "[scdet] lavfi.scd.score: 50.0, lavfi.scd.time: 1" >&2; echo "[scdet] lavfi.scd.score: 40.0, lavfi.scd.time: 1.2" >&2; echo "[scdet] lavfi.scd.score: 45.0, lavfi.scd.time: 4.5" >&2; exit 0; fi\nif [ "$last" = "-" ]; then echo "[blackdetect] black_start:2 black_end:4 black_duration:2" >&2; exit 0; fi\nif [ "$#" -le 3 ]; then echo "  Duration: 00:00:04.00, start" >&2; echo "  Stream #0:0: Video: h264" >&2; echo "  Stream #0:1: Audio: aac" >&2; exit 1; fi\nprintf mp4 > "$last"; exit 0\n`, { mode: 0o755 });

function startServer(extraEnv: Record<string, string> = {}) {
  const p = spawn("node", [SERVER], {
    // update checks stay off unless a test turns them on (no real network calls from tests)
    env: { ...process.env, AE_MCP_BRIDGE_FILE: path.join(DIR, "bridge.json"), AE_AERENDER: fake, AE_MCP_ALLOWED_DIRS: DIR, AE_MCP_UPDATE_CHECK: "0", AE_MCP_FFMPEG: fakeFf, AE_MCP_TOOLSETS: "all", ...extraEnv },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let buf = "";
  const waiters = new Map<number, (reply: RpcReply) => void>();
  const notifications: string[] = []; // methods of server notifications, in order
  p.stdout.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      try {
        const j = JSON.parse(line);
        if (j.id !== undefined && waiters.has(j.id)) { waiters.get(j.id)!(j); waiters.delete(j.id); }
        else if (j.id === undefined && j.method) notifications.push(j.method);
      } catch {}
    }
  });
  let nextId = 1;
  const call = (method: string, params: Json): Promise<RpcReply> =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      waiters.set(id, resolve);
      p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      setTimeout(() => reject(new Error("timeout " + method)), 15000);
    });
  const exited = new Promise<{ code: number | null; sig: NodeJS.Signals | null }>((r) => p.on("exit", (code, sig) => r({ code, sig })));
  const init = async () => {
    await call("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "t", version: "0" } });
    p.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  };
  return { p, call, exited, init, notifications };
}

const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
/** First text block of a tool result. */
const textOf = (r: RpcReply): string => { const c = r.result?.content?.[0]; return c && c.type === "text" ? c.text : ""; };
const results: [name: string, pass: boolean, detail?: string][] = [];

// Phase A: a render that cannot start (project never saved) must not destroy the existing output file.
{
  const out = path.join(DIR, "existing.mov");
  fs.writeFileSync(out, "previous render");
  prepareOk = false;
  const s = startServer();
  await s.init();
  const r = await s.call("tools/call", { name: "render_start", arguments: { comp_id: 1, output_path: out, overwrite: true } });
  const text = textOf(r);
  results.push(["A: failed start is reported as an error", r.result?.isError === true && text.includes("never been saved")]);
  results.push(["A: existing output survives a failed start", fs.existsSync(out)]);
  s.p.stdin.end();
  await Promise.race([s.exited, sleep(3000)]);
  s.p.kill();
}

// Phase B: when the MCP client disconnects, running aerender jobs must be stopped and the server must exit.
{
  const out = path.join(DIR, "new.mov");
  try { fs.rmSync(out); } catch {}
  try { fs.rmSync(path.join(DIR, "aerender.pid")); } catch {}
  prepareOk = true;
  const s = startServer();
  await s.init();
  const r = await s.call("tools/call", { name: "render_start", arguments: { comp_id: 1, output_path: out } });
  let pid = 0;
  for (let i = 0; i < 50 && !pid; i++) { // first exec of a fresh script can be slow on macOS
    await sleep(100);
    try { pid = parseInt(fs.readFileSync(path.join(DIR, "aerender.pid"), "utf8"), 10) || 0; } catch {}
  }
  const spawned = r.result?.isError !== true && pid > 0 && alive(pid);
  if (!spawned) console.log("  debug:", JSON.stringify({ result: r.result, pid, alive: pid > 0 && alive(pid) }));
  results.push(["B: render_start spawns aerender", spawned]);
  s.p.stdin.end(); // client goes away
  const ex = await Promise.race([s.exited, sleep(4000).then(() => "still-running")]);
  results.push(["B: server exits when the client disconnects", ex !== "still-running"]);
  await sleep(300);
  results.push(["B: aerender is stopped on disconnect", pid > 0 && !alive(pid)]);
  if (pid > 0 && alive(pid)) process.kill(pid, "SIGKILL"); // cleanup if the check failed
  s.p.kill();
}

// Phase C: aerender writes a different extension than requested; render_status must report the real file.
{
  prepareOk = true;
  const s = startServer({ FAKE_MODE: "write" });
  await s.init();
  const out = path.join(DIR, "c.mov");
  const r = await s.call("tools/call", { name: "render_start", arguments: { comp_id: 1, output_path: out } });
  const job = JSON.parse(textOf(r)).job_id;
  let st: Json = {};
  for (let i = 0; i < 50 && st.state !== "done"; i++) {
    await sleep(100);
    const sr = await s.call("tools/call", { name: "render_status", arguments: { job_id: job } });
    st = JSON.parse(textOf(sr));
  }
  results.push(["C: job finishes", st.state === "done"]);
  results.push(["C: status reports the file actually written (.mp4)", typeof st.output_path === "string" && st.output_path.endsWith(".mp4") && st.output_exists === true]);
  results.push(["C: status keeps the requested path and explains the difference", typeof st.requested_path === "string" && st.requested_path.endsWith("c.mov") && typeof st.note === "string"]);
  s.p.stdin.end();
  await Promise.race([s.exited, sleep(3000)]);
  s.p.kill();
}

// Phase C5: the server passes an explicit frame range (the whole comp by default, start / end for a part, draft
// settings for a quick look) and fails a render whose file is shorter than asked for, even when aerender exits 0.
{
  prepareOk = true; prepareFps = 24;
  const s = startServer({ FAKE_MODE: "write" });
  await s.init();
  const wait = async (job: string) => {
    let st: Json = {};
    for (let i = 0; i < 50 && (st.state === undefined || st.state === "running"); i++) {
      await sleep(100);
      st = JSON.parse(textOf(await s.call("tools/call", { name: "render_status", arguments: { job_id: job } })));
    }
    return st;
  };
  // the fake file lasts 4 s; the comp is 240 frames at 24 fps = 10 s
  const full = JSON.parse(textOf(await s.call("tools/call", { name: "render_start", arguments: { comp_id: 1, output_path: path.join(DIR, "full.mp4") } }))).job_id;
  const st = await wait(full);
  const args = fs.readFileSync(path.join(DIR, "aerender.args"), "utf8");
  results.push(["C5: the whole comp is rendered (-s 0 -e 239), not aerender's own time span", / -s 0 -e 239/.test(args), args]);
  results.push(["C5: a file shorter than the comp fails the job even though aerender exited 0", st.state === "failed" && /stopped early/.test(String(st.errors?.[0])), JSON.stringify(st.errors)]);
  const part = JSON.parse(textOf(await s.call("tools/call", { name: "render_start", arguments: { comp_id: 1, output_path: path.join(DIR, "part.mp4"), start: 1, end: 5, draft: true } }))).job_id;
  const st2 = await wait(part);
  const args2 = fs.readFileSync(path.join(DIR, "aerender.args"), "utf8");
  results.push(["C5: start / end render frames 24-119 with the Draft Settings template", / -s 24 -e 119/.test(args2) && /-RStemplate Draft Settings/.test(args2) && st2.state === "done" && st2.total_frames === 96, args2 + JSON.stringify(st2)]);
  const [bad] = [JSON.parse(textOf(await s.call("tools/call", { name: "render_start", arguments: { comp_id: 1, output_path: path.join(DIR, "bad.mp4"), start: 5, end: 2 } })))];
  results.push(["C5: end before start is BAD_ARGS", bad.error?.code === "BAD_ARGS"]);
  prepareFps = undefined;
  s.p.stdin.end();
  await Promise.race([s.exited, sleep(3000)]);
  s.p.kill();
}

// Phase C2: aerender exits 0 after a GPU out-of-memory failure (black frames): the job fails, with the errors and the fix.
{
  prepareOk = true;
  const s = startServer({ FAKE_MODE: "gpu" });
  await s.init();
  const r = await s.call("tools/call", { name: "render_start", arguments: { comp_id: 1, output_path: path.join(DIR, "g.mp4"), software: true } });
  const job = JSON.parse(textOf(r)).job_id;
  let st: Json = {};
  for (let i = 0; i < 50 && (st.state === undefined || st.state === "running"); i++) {
    await sleep(100);
    st = JSON.parse(textOf(await s.call("tools/call", { name: "render_status", arguments: { job_id: job } })));
  }
  results.push(["C2: software: true reaches prepare_render", received.prepare_render?.software === true]);
  results.push(["C2: a GPU failure with exit code 0 fails the job and says to render with software: true",
    st.state === "failed" && Array.isArray(st.errors) && /GPU/.test(st.errors[0]) && /software: true/.test(st.hint)]);
  results.push(["C2: a failed job includes the log tail", Array.isArray(st.log_tail) && st.log_tail.length > 0, JSON.stringify(st.log_tail)]);
  s.p.stdin.end();
  await Promise.race([s.exited, sleep(3000)]);
  s.p.kill();
}

// Phase C2b: aerender exits 0 after it only logged an error (a template or comp it cannot find): no file will come, so
// the job fails at once instead of waiting for one ("running" for minutes). The names given go to After Effects first.
{
  prepareOk = true;
  const s = startServer({ FAKE_MODE: "badname" });
  await s.init();
  const r = await s.call("tools/call", { name: "render_start", arguments: { comp_id: 1, output_path: path.join(DIR, "n.mov"), om_template: "nope", rs_template: "zz" } });
  const job = JSON.parse(textOf(r)).job_id, t0 = Date.now();
  let st: Json = {};
  for (let i = 0; i < 30 && (st.state === undefined || st.state === "running"); i++) {
    await sleep(100);
    st = JSON.parse(textOf(await s.call("tools/call", { name: "render_status", arguments: { job_id: job } })));
  }
  results.push(["C2b: an aerender that only logged an error fails the job within seconds", st.state === "failed" && Date.now() - t0 < 3000 && /template/.test(String(st.errors?.[0])) && /before the first frame/.test(String(st.hint)), JSON.stringify(st)]);
  results.push(["C2b: the template names are checked in After Effects first", received.prepare_render?.om_template === "nope" && received.prepare_render?.rs_template === "zz"]);
  s.p.stdin.end();
  await Promise.race([s.exited, sleep(3000)]);
  s.p.kill();
}

// Phase C3: while a job runs, render_status says how far it is and how long it still needs.
{
  prepareOk = true;
  const s = startServer({ FAKE_MODE: "progress" });
  await s.init();
  const r = await s.call("tools/call", { name: "render_start", arguments: { comp_id: 1, output_path: path.join(DIR, "p.mp4") } });
  const job = JSON.parse(textOf(r)).job_id;
  const status = async () => JSON.parse(textOf(await s.call("tools/call", { name: "render_status", arguments: { job_id: job } })));
  const first = await status();
  // wait for the fake renderer's 4 frames (0.25 s apart after a 0.6 s start) instead of a fixed time: CI runners are
  // slower than a laptop, and a fixed 1.6 s once caught only 3 frames there
  let mid: Json = {};
  for (let i = 0; i < 100 && !(mid.frames_done >= 4); i++) { await sleep(100); mid = await status(); }
  results.push(["C3: before the first frame the job is 'starting' with a poll hint", first.frames_done === 0 && first.phase === "starting" && first.poll_after_s === 10]);
  results.push(["C3: mid-render status has frames, speed, eta, finish time and poll_after_s",
    mid.state === "running" && mid.frames_done === 4 && mid.total_frames === 10 && mid.percent === 40 && mid.seconds_per_frame > 0.05 && mid.seconds_per_frame < 3
    && mid.eta_s >= 0 && mid.eta_s <= 20 && typeof mid.finishes_at === "string" && mid.poll_after_s >= 5 && mid.poll_after_s <= 10 && mid.elapsed_s > 0.5,
    JSON.stringify({ frames: mid.frames_done, spf: mid.seconds_per_frame, eta: mid.eta_s, poll: mid.poll_after_s, elapsed: mid.elapsed_s })]);
  results.push(["C3: a running job's status leaves out the log (it repeated on every poll)", !("log_tail" in mid) && !("log_tail" in first)]);
  await s.call("tools/call", { name: "render_cancel", arguments: { job_id: job } });
  s.p.stdin.end();
  await Promise.race([s.exited, sleep(3000)]);
  s.p.kill();
}

// Phase C4: deliver renders a ProRes master, encodes the MP4 and removes the master; the finished file is checked.
{
  prepareOk = true;
  try { fs.rmSync(path.join(DIR, "ffmpeg.calls")); } catch {}
  const s = startServer({ FAKE_MODE: "write" });
  await s.init();
  const out = path.join(DIR, "film.mp4");
  const r = await s.call("tools/call", { name: "render_start", arguments: { comp_id: 1, output_path: out, deliver: true, loudness: -16 } });
  const job = JSON.parse(textOf(r)).job_id;
  let st: Json = {};
  for (let i = 0; i < 80 && st.state !== "done" && st.state !== "failed"; i++) {
    await sleep(100);
    st = JSON.parse(textOf(await s.call("tools/call", { name: "render_status", arguments: { job_id: job } })));
  }
  const ffCalls = fs.existsSync(path.join(DIR, "ffmpeg.calls")) ? fs.readFileSync(path.join(DIR, "ffmpeg.calls"), "utf8") : "";
  results.push(["C4: deliver encodes the MP4 at the loudness asked, then removes the master", st.state === "done" && fs.existsSync(out) && !fs.existsSync(path.join(DIR, "film.master.mp4")) && /loudnorm=I=-16/.test(ffCalls) && /libx264/.test(ffCalls)]);
  results.push(["C4: the finished file is checked and its issues reported", Array.isArray(st.check?.issues) && /^Black picture 2-4 s/.test(st.check.issues[0]) && st.check.black?.[0]?.[1] === 4]);
  const both = await s.call("tools/call", { name: "render_start", arguments: { comp_id: 1, output_path: path.join(DIR, "x.mp4"), deliver: true, audio_only: true } });
  const bothErr = both.result?.isError === true;
  results.push(["C4: deliver and audio_only together are refused", bothErr]);
  s.p.stdin.end();
  await Promise.race([s.exited, sleep(3000)]);
  s.p.kill();
}

// Phase C6: a master that cannot be removed after delivery (here a directory) must not stop the server or leave the
// job running: the delivery was made, so the job is done.
{
  prepareOk = true;
  const s = startServer({ FAKE_MODE: "dir" });
  await s.init();
  const out = path.join(DIR, "kept.mp4");
  const job = JSON.parse(textOf(await s.call("tools/call", { name: "render_start", arguments: { comp_id: 1, output_path: out, deliver: true } }))).job_id;
  let st: Json = {}, died = false;
  void s.exited.then(() => { died = true; });
  for (let i = 0; i < 80 && !died && st.state !== "done" && st.state !== "failed"; i++) {
    await sleep(100);
    st = await Promise.race([s.call("tools/call", { name: "render_status", arguments: { job_id: job } }).then((r) => JSON.parse(textOf(r))), s.exited.then(() => ({}))]);
  }
  results.push(["C6: a master that cannot be removed leaves the server up and the delivery done", !died && st.state === "done" && fs.existsSync(out), JSON.stringify({ died, state: st.state, errors: st.errors })]);
  s.p.stdin.end();
  await Promise.race([s.exited, sleep(3000)]);
  s.p.kill();
}

// Phase D: preview_frame must wait for a PNG that is written shortly after the command returns.
{
  prepareOk = true;
  const s = startServer();
  await s.init();
  const started = Date.now();
  const r = await s.call("tools/call", { name: "preview_frame", arguments: { comp_id: 1, time: 0 } });
  const content = r.result?.content ?? [];
  const waited = Date.now() - started;
  // in an edit the result says which scene (precomp) each time shows; a single frame outside any scene says nothing
  const multi = await s.call("tools/call", { name: "preview_frame", arguments: { comp_id: 1, time: [0, 6] } });
  const minfo = JSON.parse(textOf(multi) || "{}");
  const single = await s.call("tools/call", { name: "preview_frame", arguments: { comp_id: 1, time: 6 } });
  const sinfo = JSON.parse(textOf(single) || "{}");
  results.push(["D: preview_frame names the scene each time shows (scenes for a sheet, scene for one frame)",
    JSON.stringify(minfo.scenes) === '[null,"S02 Gold"]' && sinfo.scene === "S02 Gold", JSON.stringify([minfo, sinfo])]);
  results.push(["D: preview_frame waits for the whole PNG (written in two parts after the command returns), and no longer than that", r.result?.isError !== true && content.some((c) => c.type === "image") && waited >= 700 && waited < 1500]);
  // the token meter (src/usage.ts): this server's usage file next to the bridge file, for the panel
  await s.call("tools/list", {});
  await sleep(400);
  const uf = path.join(DIR, "usage"), files = fs.existsSync(uf) ? fs.readdirSync(uf) : [];
  const metered = files.map((f) => JSON.parse(fs.readFileSync(path.join(uf, f), "utf8"))).find((u) => u.tools?.preview_frame);
  results.push(["D: the token meter writes usage/<pid>.json with the preview's image tokens and the tool definitions' size", !!metered && metered.image_tokens > 0 && metered.calls >= 1 && metered.definitions_tokens > 1000]);
  results.push(["D: ...without waiting much longer than needed", Date.now() - started < 5000]);
  s.p.stdin.end();
  await Promise.race([s.exited, sleep(3000)]);
  s.p.kill();
}

// Phase E: argument forwarding. Only declared path arguments are sandboxed; everything else reaches the host unchanged.
{
  const s = startServer();
  await s.init();
  const callTool = (name: string, args: Json) => s.call("tools/call", { name, arguments: args });
  const errCode = (r: RpcReply): string | undefined => { try { return JSON.parse(textOf(r)).error.code; } catch { return undefined; } };

  await callTool("add_property", { layer_id: 1, match_name: "ADBE Text Animator", group_path: ["ADBE Text Properties", "ADBE Text Animators"] });
  results.push(["E: add_property forwards match_name unchanged (it is not a path)", received.add_property?.match_name === "ADBE Text Animator"]);

  const inside = path.join(DIR, "sub", "clip.mov");
  await callTool("import_footage", { path: inside });
  results.push(["E: path arguments inside the allowed folders are resolved and sent with forward slashes",
    received.import_footage?.path === fs.realpathSync(DIR).replace(/\\/g, "/") + "/sub/clip.mov"]);

  delete received.import_footage;
  const outside = await callTool("import_footage", { path: path.join(path.parse(DIR).root, "definitely-not-allowed", "x.mov") });
  results.push(["E: path arguments outside the allowed folders are refused before reaching the host", errCode(outside) === "FORBIDDEN" && !received.import_footage]);

  const jsx = await callTool("run_jsx", { code: "1+1" });
  results.push(["E: run_jsx is refused unless AE_MCP_ALLOW_JSX=1", errCode(jsx) === "FORBIDDEN" && !received.run_jsx]);

  s.p.stdin.end();
  await Promise.race([s.exited, sleep(3000)]);
  s.p.kill();
}

// Phase F: strict input validation and the response size cap.
{
  const s = startServer();
  await s.init();
  const callTool = (name: string, args: Json) => s.call("tools/call", { name, arguments: args });
  const text = textOf;

  delete received.set_layer;
  const typo = await callTool("set_layer", { layer_id: 1, colour: 5 });
  results.push(["F: an unknown argument is rejected, not silently dropped", typo.result?.isError === true && text(typo).includes("colour") && !received.set_layer]);

  delete received.add_layer;
  const nested = await callTool("add_layer", { comp_id: 1, kind: "shape", options: { shape: { type: "rect", fil: [1, 0, 0] } } });
  results.push(["F: unknown keys in nested objects are rejected too", nested.result?.isError === true && text(nested).includes("fil") && !received.add_layer]);
  // add_layer's options object itself (it was a plain z.object: a typo there was dropped and the call "succeeded")
  const optTypo = await callTool("add_layer", { comp_id: 1, kind: "text", options: { text: "Hi", colour: [1, 0, 0] } });
  results.push(["F: an unknown key in add_layer options is rejected, not dropped", optTypo.result?.isError === true && text(optTypo).includes("colour") && !received.add_layer]);

  await callTool("add_layer", { comp_id: 1, kind: "shape", options: { shape: { fill: [1, 0, 0] } } });
  results.push(["F: schema defaults still apply under strict validation", received.add_layer?.options?.shape?.type === "rect"]);

  const big = await callTool("list_properties", { layer_id: 1 });
  let body: Json = {};
  try { body = JSON.parse(text(big)); } catch {}
  results.push(["F: an over-limit response becomes an error with the tool's hint", big.result?.isError === true && /over the 25000 limit/.test(body.error?.message ?? "") && /group_path/.test(body.error?.hint ?? "")]);

  s.p.stdin.end();
  await Promise.race([s.exited, sleep(3000)]);
  s.p.kill();
}

// Phase H: batch runs bridged tools in order with the same validation, sandbox and references to earlier results.
{
  const s = startServer();
  await s.init();
  const callTool = (name: string, args: Json) => s.call("tools/call", { name, arguments: args });
  const body = async (name: string, args: Json): Promise<[Json, boolean]> => {
    const r = await callTool(name, args);
    let b: Json = {};
    try { b = JSON.parse(textOf(r)); } catch {}
    return [b, r.result?.isError === true];
  };

  calls.length = 0;
  const [ok] = await body("batch", { steps: [
    { tool: "add_layer", args: { comp_id: 1, kind: "null", options: { name: "Ctrl" } } },
    { tool: "set_layer", args: { layer_id: "$1.id", label: 3 } },
    { tool: "link_layers", args: { layer_ids: [5, 6], parent_id: "$1.id" } },
  ] });
  results.push(["H: batch runs the steps in order and fills $N.path references", calls.join(",") === "add_layer,set_layer,link_layers" && received.set_layer?.layer_id === 42 && received.link_layers?.parent_id === 42 && ok.steps === 3 && ok.results?.[0]?.id === 42]);

  calls.length = 0;
  const [bad, badErr] = await body("batch", { steps: [{ tool: "set_layer", args: { layer_id: 1, label: 2 } }, { tool: "set_layer", args: { layer_id: 1, colour: 2 } }, { tool: "set_layer", args: { layer_id: 1 } }] });
  results.push(["H: an invalid step anywhere means nothing runs, and it is reported", badErr && calls.length === 0 && bad.steps === 0 && bad.problems?.length === 1 && bad.problems[0].step === 2 && /colour/.test(bad.problems[0].message)]);

  calls.length = 0;
  const [pre, preErr] = await body("batch", { steps: [
    { tool: "add_layer", args: { comp_id: 1, kind: "null" } },
    { tool: "set_layer", args: { layer_id: "$1.id", label: 3 } },
    { tool: "add_shape", args: { layer_id: "$1.id", type: "rect" } },
    { tool: "set_layer", args: { layer_id: "$9.id" } },
    { tool: "camera_teleport", args: {} },
  ] });
  const msgs = (pre.problems ?? []).map((x: Json) => `${x.step}:${x.message}`).join(" | ");
  results.push(["H: the pre-check lists every problem: unknown keys next to a reference, forward references, unknown tools", preErr && calls.length === 0 && pre.problems?.length === 4 && /3:args: Unrecognized key.*"type"/.test(msgs) && /3:shape: Required/.test(msgs) && /4:.*step 9/.test(msgs) && /5:unknown/.test(msgs) && !/^2:/.test(msgs)]);

  calls.length = 0;
  const [failed, failedErr] = await body("batch", { steps: [{ tool: "delete_layer", args: { layer_id: 13 } }, { tool: "set_layer", args: { layer_id: 1 } }] });
  results.push(["H: a host error stops the batch with the host's code", failedErr && failed.error?.code === "NOT_FOUND" && calls.length === 1]);

  // resume: a batch that stopped at step 2 runs again from there with the fixed step, and $1 still resolves
  calls.length = 0;
  const three = (del: number) => [{ tool: "add_layer", args: { comp_id: 1, kind: "null" } }, { tool: "delete_layer", args: { layer_id: del } }, { tool: "set_layer", args: { layer_id: "$1.id" } }];
  const [stop, stopErr] = await body("batch", { steps: three(13) });
  calls.length = 0;
  const [resumed, resumedErr] = await body("batch", { steps: three(14), resume: { batch_id: stop.batch_id, from: 2 } });
  results.push(["H: a failed batch returns batch_id and says how to resume", stopErr && typeof stop.batch_id === "string" && /resume/.test(stop.error?.hint)]);
  results.push(["H: resume runs from the given step with the earlier results ($1 resolves, step 1 does not run again)",
    !resumedErr && resumed.steps === 3 && calls.join(",") === "delete_layer,set_layer" && received.set_layer?.layer_id === 42]);
  const [, unknownErr] = await body("batch", { steps: three(14), resume: { batch_id: "nope", from: 2 } });
  results.push(["H: resuming an unknown batch is refused", unknownErr]);

  calls.length = 0;
  const [outside, outsideErr0] = await body("batch", { steps: [{ tool: "import_footage", args: { path: "/etc/passwd" } }] });
  const outsideErr = outsideErr0 && outside.error?.code === "FORBIDDEN";
  await body("batch", { steps: [{ tool: "import_footage", args: { path: path.join(DIR, "a.png") } }] });
  const sandboxed = calls.length === 1 && !String(received.import_footage?.path).includes("\\");
  calls.length = 0;
  const [, refErr] = await body("batch", { steps: [{ tool: "set_layer", args: { layer_id: "$1.id" } }] });
  const [, jsxErr] = await body("batch", { steps: [{ tool: "run_jsx", args: { code: "1" } }] });
  const [, openErr] = await body("batch", { steps: [{ tool: "open_project", args: { path: path.join(DIR, "x.aep") } }] });
  results.push(["H: paths are sandboxed, forward references, run_jsx and open_project are refused", sandboxed && outsideErr && refErr && jsxErr && openErr && calls.length === 0]);

  const listed = (await s.call("tools/list", {})).result as unknown as { tools: { name: string; annotations?: { idempotentHint?: boolean } }[] };
  results.push(["H: edit_effect (removes by index) is not advertised as idempotent", listed.tools.find((x) => x.name === "edit_effect")?.annotations?.idempotentHint === false]);

  // a mutating tool whose result is over the limit has already made its change: a success that says so, not an error
  // (an error is run again); a read-only tool still gets the error (phase F)
  const [bigDone, bigDoneErr] = await body("beat_markers", { audio_layer_id: 1 });
  results.push(["H: an over-limit result of a mutating tool is a short success saying the call ran", !bigDoneErr && bigDone.applied === true && /Do not run it again/.test(bigDone.note ?? "") && /start\/end/.test(bigDone.next_time ?? ""), JSON.stringify(bigDone).slice(0, 300)]);

  // preview_frame reports progress after each frame when the client asks for it
  const pBefore = s.notifications.length;
  await s.call("tools/call", { name: "preview_frame", arguments: { comp_id: 1, time: [0, 1] }, _meta: { progressToken: "pv" } });
  results.push(["H: preview_frame sends a progress notification per frame when given a progress token", s.notifications.slice(pBefore).filter((m) => m === "notifications/progress").length === 2]);

  // resources and the prompt carry titles; a failed resource read is a JSON-RPC error with the internal-error code
  const resList = (await s.call("resources/list", {})).result as unknown as { resources: { title?: string }[] };
  const promptList = (await s.call("prompts/list", {})).result as unknown as { prompts: { title?: string }[] };
  const selFail = await s.call("resources/read", { uri: "ae://selection" });
  results.push(["H: resources and the prompt have titles; a failed read is error -32603", resList.resources.every((x) => x.title) && promptList.prompts.every((x) => x.title) && selFail.error?.code === -32603, JSON.stringify([resList, promptList, selFail.error])]);

  // an over-long error keeps its code, hint and the start of its message; a failed batch keeps its batch_id
  const [longErr, longErrIs] = await body("get_text", { layer_id: 777 });
  results.push(["H: an over-long error reply is cut, keeping its code, hint and the start of its message",
    longErrIs && longErr.error?.code === "NOT_FOUND" && longErr.error?.hint === "Use get_comp" && /^No text: y+\.\.\. \(error reply cut/.test(longErr.error?.message ?? "") && JSON.stringify(longErr).length < 3000, JSON.stringify(longErr).slice(0, 200)]);
  const [longBatch, longBatchIs] = await body("batch", { steps: [{ tool: "add_layer", args: { comp_id: 1, kind: "null" } }, { tool: "get_text", args: { layer_id: 777 } }] });
  results.push(["H: a failed batch whose error is over-long keeps batch_id (so it can resume)", longBatchIs && longBatch.error?.code === "NOT_FOUND" && typeof longBatch.batch_id === "string" && JSON.stringify(longBatch).length < 3000, JSON.stringify(longBatch).slice(0, 200)]);

  // an unknown tool in a step is a wrong name (every group is registered): the closest name, not load_tools
  const [wrongTool] = await body("batch", { steps: [{ tool: "get_cmp", args: { comp_id: 1 } }] });
  results.push(["H: an unknown tool in a batch step suggests the closest name", /did you mean get_comp/.test(wrongTool.problems?.[0]?.message ?? "") && !/load_tools/.test(JSON.stringify(wrongTool)), JSON.stringify(wrongTool)]);

  // a file-system error inside a step (snapshots is a file, so mkdir fails with EEXIST) is AE_ERROR, as in a direct call
  fs.writeFileSync(path.join(DIR, "snapshots"), "in the way");
  const [fsFail, fsFailErr] = await body("batch", { steps: [{ tool: "save_project", args: { snapshot: true } }] });
  fs.rmSync(path.join(DIR, "snapshots"));
  results.push(["H: a Node error in a batch step is reported with one of the server's codes", fsFailErr && fsFail.error?.code === "AE_ERROR", JSON.stringify(fsFail)]);

  // cancelling a call closes its request to the panel (which then drops the queued command), and a cancelled batch
  // does not run its later steps
  const until = async (cond: () => boolean): Promise<boolean> => { const end = Date.now() + 10000; while (Date.now() < end) { if (cond()) return true; await sleep(20); } return cond(); };
  const cancelCall = async (id: number, name: string, args: Json): Promise<boolean> => {
    const before = calls.length, closed = heldClosed;
    s.p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }) + "\n");
    if (!(await until(() => calls.length > before))) return false; // the held command reached the panel
    s.p.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id } }) + "\n");
    return until(() => heldClosed > closed);
  };
  const serverToolClosed = await cancelCall(9003, "get_project", { name: "HOLD" });
  results.push(["H: cancelling a server-side tool (get_project) closes its request to the panel too", serverToolClosed, `closed ${heldClosed}`]);
  const directClosed = await cancelCall(9001, "split_layer", { layer_ids: [1], time: 99 });
  results.push(["H: cancelling a call closes its request to the panel", directClosed, `closed ${heldClosed}`]);
  calls.length = 0;
  const batchClosed = await cancelCall(9002, "batch", { steps: [{ tool: "split_layer", args: { layer_ids: [1], time: 99 } }, { tool: "set_layer", args: { layer_id: 1, label: 3 } }] });
  await body("get_comp", { comp_id: 1 }); // a full round trip later, the batch would have run its second step
  results.push(["H: a cancelled batch stops before its next step", batchClosed && calls.join(",") === "split_layer,get_comp", calls.join(",")]);

  // a path array (import_footage paths) is sandboxed element by element, directly and inside a batch
  calls.length = 0;
  const [arrOut, arrOutErr] = await body("import_footage", { paths: [path.join(DIR, "a.png"), "/etc/passwd"] });
  const [bArrOut, bArrOutErr] = await body("batch", { steps: [{ tool: "import_footage", args: { paths: ["/etc/hosts"] } }] });
  const refusedBoth = arrOutErr && arrOut.error?.code === "FORBIDDEN" && bArrOutErr && bArrOut.error?.code === "FORBIDDEN" && calls.length === 0;
  await body("import_footage", { paths: [path.join(DIR, "a.png"), path.join(DIR, "b.png")] });
  const sent = received.import_footage?.paths as string[] | undefined;
  results.push(["H: path arrays are sandboxed per element and slash-normalised", refusedBoth && calls.length === 1 && sent?.length === 2 && sent.every((p) => !p.includes("\\"))]);

  // snapshot: true keeps numbered copies next to the project, named by the note; a plain save makes none
  await body("save_project", {});
  const [s1] = await body("save_project", { snapshot: true, note: "Before S01 change!" });
  const [s2] = await body("save_project", { snapshot: true });
  const snaps = fs.existsSync(path.join(DIR, "snapshots")) ? fs.readdirSync(path.join(DIR, "snapshots")).sort() : [];
  results.push(["H: save_project snapshot keeps numbered copies (proj_001_before-s01-change.aep, proj_002.aep) of the saved file",
    JSON.stringify(snaps) === '["proj_001_before-s01-change.aep","proj_002.aep"]' && s2.snapshots === 2 && String(s1.snapshot).endsWith("proj_001_before-s01-change.aep")
      && fs.readFileSync(path.join(DIR, "snapshots", "proj_002.aep"), "utf8") === fs.readFileSync(path.join(DIR, "proj.aep"), "utf8"), JSON.stringify([snaps, s1, s2])]);

  // a job the server no longer knows (e.g. after a client restart) says why, and what to do instead
  const [lost, lostErr] = await body("render_status", { job_id: "gone" });
  results.push(["H: an unknown render job is NOT_FOUND with a hint about server restarts", lostErr && lost.error?.code === "NOT_FOUND" && /restart/.test(lost.error?.hint ?? ""), JSON.stringify(lost)]);

  // detect_scenes: the host maps the layer to its file, ffmpeg finds cuts (file seconds), the server maps them to comp
  // time through start and stretch and drops one closer than min_shot; list stays on the server
  calls.length = 0;
  const [sceneList] = await body("detect_scenes", { layer_id: 50 });
  results.push(["H: detect_scenes lists the cuts in comp time (start + stretch), one too close dropped; nothing else sent", JSON.stringify(sceneList.cuts) === "[4,11]" && sceneList.shots === 3 && calls.join(",") === "scene_source", JSON.stringify([sceneList, calls])]);
  calls.length = 0;
  const [sceneMark] = await body("detect_scenes", { layer_id: 50, action: "markers", min_shot: 0.1 });
  results.push(["H: detect_scenes markers sends the cuts to the host", calls.join(",") === "scene_source,detect_scenes" && received.detect_scenes?.action === "markers" && JSON.stringify(received.detect_scenes?.cuts) === "[4,4.4,11]", JSON.stringify([sceneMark, received.detect_scenes])]);
  const ffArgs = fs.readFileSync(path.join(DIR, "ffmpeg.calls"), "utf8").trim().split("\n").pop() ?? "";
  results.push(["H: detect_scenes scans only the part the layer shows (file 0 to 5 s), in RGB", / -ss 0 -to 5 -i \/m\/cuts\.mp4 /.test(ffArgs) && /format=gbrp,scdet=threshold=10/.test(ffArgs), ffArgs]);
  const [notFootage, notFootageErr] = await body("detect_scenes", { layer_id: 51 });
  results.push(["H: detect_scenes on a layer without a file is the host's error", notFootageErr && notFootage.error?.code === "BAD_ARGS", JSON.stringify(notFootage)]);

  // a schema failure is a tool error in ae-motion's format (isError, BAD_ARGS, a hint), not the SDK's raw text
  calls.length = 0;
  const [badArgs, badArgsErr] = await body("set_layer", { layer_id: "abc", colour: 1 });
  results.push(["H: bad arguments come back as isError {error: {code: BAD_ARGS, message, hint}} without reaching the host",
    badArgsErr && badArgs.error?.code === "BAD_ARGS" && /layer_id/.test(badArgs.error.message) && /colour/.test(badArgs.error.message) && !/MCP error/.test(badArgs.error.message) && typeof badArgs.error.hint === "string" && calls.length === 0,
    JSON.stringify(badArgs)]);

  // an unknown key names the argument it most likely meant: a synonym (the closest when there are several), a near
  // spelling, never a key already passed, and nothing for a nested key or a key like no argument
  const [syn] = await body("copy_animation", { from_layer_id: 1, path: "opacity", to_layer_ids: [2], stagger: 0.1 });
  const [typo] = await body("set_text", { layer_id: 1, colr: [1, 1, 1], font_size: 20, ranges: [{ match: "a", sise: 2 }] });
  const [none] = await body("set_layer", { layer_id: 1, zzz: 1 });
  const [taken] = await body("get_layer", { layer_id: 1, layer: 2 });
  results.push(["H: unknown keys suggest the intended argument",
    /stagger -> stagger_seconds/.test(syn.error?.message) && /colr -> color/.test(typo.error?.message) && /font_size -> size/.test(typo.error?.message) &&
    !/sise ->/.test(typo.error?.message) && !/did you mean/.test(none.error?.message) && !/did you mean/.test(taken.error?.message) && calls.length === 0,
    JSON.stringify([syn, typo, none, taken])]);

  // an unknown tool is a NOT_FOUND result naming the closest tool (SDK v2 itself answers with a JSON-RPC error)
  const unknownTool = await s.call("tools/call", { name: "get_layr", arguments: {} });
  let unknownBody: Json = {};
  try { unknownBody = JSON.parse(textOf(unknownTool)); } catch {}
  results.push(["H: an unknown tool is isError NOT_FOUND with the closest name", unknownTool.result?.isError === true && unknownBody.error?.code === "NOT_FOUND" && /get_layer/.test(unknownBody.error?.hint ?? ""), JSON.stringify(unknownTool)]);

  // get_project passes its filter and paging to the host; a failed resource read is a resources/read error, not JSON
  await body("get_project", { name: "logo", type: "footage", limit: 5, offset: 10 });
  const [, projBadErr] = await body("get_project", { limit: 0 });
  const sel = await s.call("resources/read", { uri: "ae://selection" });
  results.push(["H: get_project forwards name/type/limit/offset; ae://selection fails as an error with code and hint",
    JSON.stringify(received.get_project) === '{"name":"logo","type":"footage","limit":5,"offset":10}' && projBadErr && !sel.result && /AE_ERROR: boom \(try again\)/.test(JSON.stringify(sel.error)),
    JSON.stringify([received.get_project, sel])]);

  // "$$" is a literal dollar: a price as text reaches the host as "$99"; a bare "$99" is a reference and says how to escape it
  calls.length = 0;
  const [, priceErr] = await body("batch", { steps: [{ tool: "add_layer", args: { comp_id: 1, kind: "text", options: { text: "$$99" } } }] });
  const [bare, bareErr] = await body("batch", { steps: [{ tool: "add_layer", args: { comp_id: 1, kind: "text", options: { text: "$99" } } }] });
  results.push(["H: \"$$99\" is the literal text $99; a bare \"$99\" is refused with the escape in the message", !priceErr && received.add_layer?.options?.text === "$99" && bareErr && /\$\$99/.test(JSON.stringify(bare)) && calls.length === 1]);

  // a reference inside an array (layer_ids) is a number once resolved: the pre-check must not reject it as a string
  calls.length = 0;
  const [inArr, inArrErr] = await body("batch", { steps: [{ tool: "add_layer", args: { comp_id: 1, kind: "null" } }, { tool: "shift_layers", args: { layer_ids: ["$1.id"], offset_seconds: 1 } }] });
  results.push(["H: references inside arrays pass the pre-check and resolve", !inArrErr && JSON.stringify(received.shift_layers?.layer_ids) === "[42]" && calls.join(",") === "add_layer,shift_layers", JSON.stringify(inArr)]);

  // named steps: "$ctrl.id" instead of counting; an undeclared "$word" stays literal text
  calls.length = 0;
  const [named, namedErr] = await body("batch", { steps: [
    { tool: "add_layer", as: "ctrl", args: { comp_id: 1, kind: "null" } },
    { tool: "add_layer", args: { comp_id: 1, kind: "text", options: { text: "$TSLA" } } },
    { tool: "set_layer", args: { layer_id: "$ctrl.id", label: 3 } },
  ] });
  results.push(["H: a step named with as is referred to as $name.path; an undeclared $word is literal text", !namedErr && received.set_layer?.layer_id === 42 && received.add_layer?.options?.text === "$TSLA" && calls.length === 3, JSON.stringify(named)]);

  calls.length = 0;
  const [badNames, badNamesErr] = await body("batch", { steps: [
    { tool: "add_layer", as: "a", args: { comp_id: 1, kind: "null" } },
    { tool: "set_layer", args: { layer_id: "$b.id" } },
    { tool: "add_layer", as: "b", args: { comp_id: 1, kind: "null" } },
    { tool: "add_layer", as: "a", args: { comp_id: 1, kind: "null" } },
  ] });
  const nameMsgs = (badNames.problems ?? []).map((x: Json) => `${x.step}:${x.message}`).join(" | ");
  results.push(["H: a repeated name and a name used before its step are reported; nothing runs", badNamesErr && calls.length === 0 && /4:.*already step 1/.test(nameMsgs) && /2:.*step 3, which has not run/.test(nameMsgs), nameMsgs]);

  // defaults: shared args merged under each step of that tool (nested objects merge, the step's own values win)
  calls.length = 0;
  const [def, defErr] = await body("batch", {
    defaults: { add_layer: { comp_id: 1, kind: "text", options: { position: [540, 1290], text_style: { size: 86, color: [1, 1, 1] } } } },
    steps: [{ tool: "add_layer", args: { options: { text: "one" } } }, { tool: "add_layer", args: { options: { text: "TWO", text_style: { color: [1, 0.85, 0.15] } } } }],
  });
  const sentOpts = received.add_layer?.options;
  results.push(["H: batch defaults merge under every step of that tool", !defErr && calls.length === 2 && received.add_layer?.comp_id === 1 && sentOpts?.text === "TWO" && sentOpts?.text_style?.size === 86 && JSON.stringify(sentOpts?.text_style?.color) === "[1,0.85,0.15]" && JSON.stringify(sentOpts?.position) === "[540,1290]", JSON.stringify(def) + JSON.stringify(sentOpts)]);

  calls.length = 0;
  const [, unusedDefErr] = await body("batch", { defaults: { set_text: { size: 10 } }, steps: [{ tool: "add_layer", args: { comp_id: 1, kind: "null" } }] });
  results.push(["H: defaults for a tool no step uses are refused before anything runs", unusedDefErr && calls.length === 0]);

  // results auto (default): small results whole, big ones cut to ids and names with a note; "all" keeps them whole
  const [autoRes] = await body("batch", { steps: [{ tool: "add_layer", args: { comp_id: 1, kind: "null" } }, { tool: "list_properties", args: { layer_id: 1 } }] });
  results.push(["H: results auto keeps small results whole and cuts big ones, with a note", autoRes.results?.[0]?.id === 42 && !JSON.stringify(autoRes.results?.[1] ?? "").includes("xxxx") && /1 result\(s\) over 600/.test(autoRes.note) && /results: "all"/.test(autoRes.note), JSON.stringify(autoRes).slice(0, 300)]);
  const [small] = await body("batch", { steps: [{ tool: "add_layer", args: { comp_id: 1, kind: "null" } }] });
  results.push(["H: results auto adds no note when nothing was cut", small.results?.[0]?.id === 42 && !("note" in small)]);

  const [last] = await body("batch", { steps: [{ tool: "add_layer", args: { comp_id: 1, kind: "null" } }, { tool: "set_layer", args: { layer_id: "$1.id" } }], results: "none" });
  results.push(["H: results none returns only the step count", JSON.stringify(last) === '{"steps":2}']);

  // the shapes models send by mistake: steps / args as JSON strings, name / arguments, client-prefixed names
  calls.length = 0;
  const [loose, looseErr] = await body("batch", { steps: JSON.stringify([
    { name: "mcp__ae-motion__add_layer", arguments: JSON.stringify({ comp_id: 1, kind: "null" }) },
    { tool: "set_layer", params: { layer_id: "$1.id", label: 2 } },
  ]) });
  results.push(["H: batch accepts JSON-string steps/args, name/arguments/params and prefixed tool names", !looseErr && loose.steps === 2 && calls.join(",") === "add_layer,set_layer" && received.set_layer?.layer_id === 42]);

  // server-side tools run as steps too (get_project adds no host command of its own beyond the bridge call)
  calls.length = 0;
  const [srv, srvErr] = await body("batch", { steps: [{ tool: "get_project", args: {} }, { tool: "add_layer", args: { comp_id: 1, kind: "null" } }] });
  const [, prevErr] = await body("batch", { steps: [{ tool: "preview_frame", args: { comp_id: 1, time: 0 } }] });
  results.push(["H: server tools such as get_project run in a batch; preview_frame is refused", !srvErr && srv.steps === 2 && calls.join(",") === "get_project,add_layer" && prevErr && calls.length === 2]);

  // results over the size limit are shortened, not turned into an error: every step already ran
  calls.length = 0;
  const big = await callTool("batch", { steps: [{ tool: "add_layer", args: { comp_id: 1, kind: "null" } }, { tool: "list_properties", args: { layer_id: 1 } }] });
  const bigBody = JSON.parse(textOf(big));
  results.push(["H: an over-limit batch result is shortened to ids and names, not an error", big.result?.isError !== true && bigBody.steps === 2 && bigBody.results?.[0]?.id === 42 && /shortened/.test(bigBody.note) && textOf(big).length < 25000]);

  // progress after each step when the client asks for it
  const before = s.notifications.length;
  await s.call("tools/call", { name: "batch", arguments: { steps: [{ tool: "add_layer", args: { comp_id: 1, kind: "null" } }, { tool: "set_layer", args: { layer_id: "$1.id" } }] }, _meta: { progressToken: "p1" } });
  results.push(["H: batch sends a progress notification per step when given a progress token", s.notifications.slice(before).filter((m) => m === "notifications/progress").length === 2]);

  s.p.stdin.end();
  await Promise.race([s.exited, sleep(3000)]);
  s.p.kill();
}

// Phase I: AE_MCP_TOOLSETS leaves groups out; load_tools adds them during the session.
{
  const s = startServer({ AE_MCP_TOOLSETS: "core" });
  const initReply = await s.call("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "t", version: "0" } });
  s.p.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  const listNames = async (srv: { call: typeof s.call }): Promise<string[]> => (((await srv.call("tools/list", {})).result as Json | undefined)?.tools ?? []).map((t: Json) => t.name);
  const names = (): Promise<string[]> => listNames(s);
  const before = await names();
  results.push(["I: a partial toolset lists load_tools and not the other groups' tools", before.includes("load_tools") && before.includes("batch") && before.includes("add_layer") && !before.includes("camera_move") && /load_tools/.test((initReply.result as Json | undefined)?.instructions ?? "")]);

  results.push(["I: the instructions name the tools of groups not loaded", /set_track_matte/.test((initReply.result as Json | undefined)?.instructions ?? "") && /camera_move/.test((initReply.result as Json | undefined)?.instructions ?? "")]);

  // a batch step naming a tool of an unloaded group loads that group, runs, and the client is told the list changed
  calls.length = 0;
  const notesBefore = s.notifications.length;
  const auto = await s.call("tools/call", { name: "batch", arguments: { steps: [{ tool: "set_track_matte", args: { layer_id: 2, matte_layer_id: 1 } }] } });
  let autoBody: Json = {};
  try { autoBody = JSON.parse(textOf(auto)); } catch {}
  await sleep(200);
  results.push(["I: a batch step loads its tool's group by itself and runs", auto.result?.isError !== true && calls.join(",") === "set_track_matte" && JSON.stringify(autoBody.loaded_groups) === '["masks"]' && (await names()).includes("add_mask") && s.notifications.slice(notesBefore).includes("notifications/tools/list_changed"), JSON.stringify(autoBody)]);

  const r = await s.call("tools/call", { name: "load_tools", arguments: { groups: ["scene3d"] } });
  let body: Json = {};
  try { body = JSON.parse(textOf(r)); } catch {}
  await sleep(200);
  const after = await names();
  results.push(["I: load_tools registers the group, reports its tools and sends tools/list_changed", body.loaded?.[0] === "scene3d" && body.tools?.includes("camera_move") && after.includes("camera_move") && s.notifications.includes("notifications/tools/list_changed")]);

  calls.length = 0;
  const viaBatch = await s.call("tools/call", { name: "batch", arguments: { steps: [{ tool: "set_light", args: { layer_id: 3, intensity: 50 } }] } });
  const again = JSON.parse(textOf(await s.call("tools/call", { name: "load_tools", arguments: { groups: ["scene3d"] } })));
  results.push(["I: loaded tools run through batch; loading a group twice adds nothing", viaBatch.result?.isError !== true && calls.join(",") === "set_light" && again.loaded.length === 0]);

  const all = startServer();
  await all.init();
  const allNames = await listNames(all);
  results.push(["I: with every group loaded there is no load_tools", !allNames.includes("load_tools") && allNames.includes("camera_move")]);

  // no AE_MCP_TOOLSETS: core, the smaller tool list on every request
  const dflt = startServer({ AE_MCP_TOOLSETS: "" });
  await dflt.init();
  const dfltNames = await listNames(dflt);
  results.push(["I: by default only core is loaded (load_tools present, 3D and masks not)", dfltNames.includes("load_tools") && dfltNames.includes("add_layer") && dfltNames.includes("preview_frame") && !dfltNames.includes("camera_move") && !dfltNames.includes("add_mask"), String(dfltNames.length)]);

  // Claude Code defers definitions itself: with no AE_MCP_TOOLSETS it is shown every tool, and no load_tools
  const cc = startServer({ AE_MCP_TOOLSETS: "" });
  const ccInit = await cc.call("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "claude-code", version: "2" } });
  cc.p.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  const ccNames = await listNames(cc);
  results.push(["I: Claude Code is shown every tool (no load_tools, no hidden-tools note)", ccNames.length === 82 && ccNames.includes("camera_move") && !ccNames.includes("load_tools") && !/not listed yet/.test((ccInit.result as Json | undefined)?.instructions ?? ""), String(ccNames.length)]);

  // the motion guide: Claude Code reads the instructions, so its guide leaves out what they already say
  const guideOf = async (srv: { call: typeof s.call }): Promise<string> => ((await srv.call("prompts/get", { name: "motion-guide" })).result as Json | undefined)?.messages?.[0]?.content?.text ?? "";
  const ccGuide = await guideOf(cc), fullGuide = await guideOf(dflt);
  results.push(["I: other clients get the whole motion guide (conventions, design rules, run_jsx rule)", /Work like a senior motion designer/.test(fullGuide) && /run_jsx is a last resort/.test(fullGuide) && /Time is in seconds/.test(fullGuide) && /Build loop/.test(fullGuide)]);
  // Claude Code shows the instructions cut at 4096 characters: every rule must be in that part or in its guide
  const ccShown = ((ccInit.result as Json | undefined)?.instructions ?? "").slice(0, 4096);
  const rules: string[] = [...DESIGN_RULES.split("\n"), RUN_JSX_RULE];
  const lost = rules.filter((l) => !ccShown.includes(l) && !ccGuide.includes(l));
  const twice = rules.filter((l) => ccShown.includes(l) && ccGuide.includes(l));
  const ccFull: string = (ccInit.result as Json | undefined)?.instructions ?? "";
  results.push(["I: the server instructions fit in Claude Code's 4096-character cut", ccFull.length <= 4096 && ccFull.includes(RUN_JSX_RULE), String(ccFull.length)]);
  // slimSchema drops additionalProperties: false from nested objects because the instructions say it
  results.push(["I: the instructions say unknown keys are rejected (nested schemas no longer do)", ccShown.includes("Unknown keys are rejected")]);
  // how to work with the person: in the instructions every client gets, in the guide, and on the render tool itself
  const guideTool = textOf(await cc.call("tools/call", { name: "guide", arguments: { topics: ["workflow"] } }));
  const renderTool: string = (((await cc.call("tools/list", {})).result as Json | undefined)?.tools ?? []).find((t: Json) => t.name === "render_start")?.description ?? "";
  results.push(["I: the working-with-the-user rules are in the instructions (inside the cut), the guide and render_start", ccShown.includes(USER_RULES) && /^Only when the user asks/.test(renderTool) && ["Render only when the user asks", "After the user edits by hand", "Change only what was asked", "Undo means exactly the earlier version", "Given a reference"].every((r) => guideTool.includes(r) && fullGuide.includes(r)), renderTool.slice(0, 60)]);
  results.push(["I: Claude Code's guide keeps every rule its cut instructions miss, and none they show", lost.length === 0 && twice.length === 0 && !/Time is in seconds/.test(ccGuide) && /Build loop/.test(ccGuide) && /one undo step/.test(ccGuide) && ccGuide.length < fullGuide.length, `lost ${lost.length}, twice ${twice.length}, ${ccGuide.length} vs ${fullGuide.length}`]);

  // advertised schemas use the short equivalent forms (one type list, no type beside a const)
  const ccTools: Json[] = ((await cc.call("tools/list", {})).result as Json | undefined)?.tools ?? [];
  const schemaOf = (n: string): Json => ccTools.find((t) => t.name === n)?.inputSchema ?? {};
  const listed = JSON.stringify(ccTools);
  results.push(["I: plain-type anyOf members are merged into one type list", JSON.stringify(schemaOf("set_property").properties?.value?.anyOf?.[0]) === '{"type":["number","string","boolean","object"]}' && JSON.stringify(schemaOf("set_layer").properties?.parent_id?.type) === '["integer","null"]', JSON.stringify(schemaOf("set_property").properties?.value)]);
  results.push(["I: no type beside a string const, no empty additionalProperties", !/"type":"string","const"/.test(listed) && !/"additionalProperties":\{\}/.test(listed)]);

  for (const x of [s, all, dflt, cc]) { x.p.stdin.end(); await Promise.race([x.exited, sleep(3000)]); x.p.kill(); }
}

// Phase G: update check against a fake GitHub tags API.
{
  const tagServer = http.createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify([{ name: "v99.1.0" }, { name: "v2.0.0" }, { name: "nightly" }, { name: "v99.0.9" }]));
  });
  await new Promise<void>((r) => tagServer.listen(0, "127.0.0.1", () => r()));
  const tagsUrl = `http://127.0.0.1:${(tagServer.address() as AddressInfo).port}/tags`;
  const cache = path.join(DIR, "update.json");
  try { fs.rmSync(cache); } catch {}

  const s = startServer({ AE_MCP_UPDATE_CHECK: "1", AE_MCP_UPDATE_URL: tagsUrl });
  await s.init();
  const check = JSON.parse(textOf(await s.call("tools/call", { name: "check_for_updates", arguments: { force: true } })));
  results.push(["G: check_for_updates finds the newest vX.Y.Z tag and how to update",
    check.latest === "99.1.0" && check.update_available === true && /node scripts\/update\.ts/.test(check.how ?? "") && !/git pull/.test(check.how ?? "")]);
  results.push(["G: the result is cached next to the bridge file (the panel reads it)", fs.existsSync(cache) && JSON.parse(fs.readFileSync(cache, "utf8")).latest === "99.1.0"]);
  const proj = JSON.parse(textOf(await s.call("tools/call", { name: "get_project", arguments: {} })));
  results.push(["G: get_project carries the update note", proj.update?.latest === "99.1.0"]);
  s.p.stdin.end(); await Promise.race([s.exited, sleep(3000)]); s.p.kill();

  const off = startServer({ AE_MCP_UPDATE_CHECK: "0", AE_MCP_UPDATE_URL: tagsUrl });
  await off.init();
  const disabled = JSON.parse(textOf(await off.call("tools/call", { name: "check_for_updates", arguments: {} })));
  const proj2 = JSON.parse(textOf(await off.call("tools/call", { name: "get_project", arguments: {} })));
  results.push(["G: AE_MCP_UPDATE_CHECK=0 turns the check and the note off", disabled.disabled === true && proj2.update === undefined]);
  off.p.stdin.end(); await Promise.race([off.exited, sleep(3000)]); off.p.kill();

  try { fs.rmSync(cache); } catch {}
  const down = startServer({ AE_MCP_UPDATE_CHECK: "1", AE_MCP_UPDATE_URL: "http://127.0.0.1:9/tags" });
  await down.init();
  const failed = await down.call("tools/call", { name: "check_for_updates", arguments: { force: true } });
  const fbody = JSON.parse(textOf(failed));
  results.push(["G: an unreachable update server is reported, not thrown", failed.result?.isError !== true && fbody.latest === null && typeof fbody.error === "string"]);
  down.p.stdin.end(); await Promise.race([down.exited, sleep(3000)]); down.p.kill();
  tagServer.close();
}

// Phase J: run_jsx is mostly used to read, so an over-long result is an error (ask for less), not "applied"
{
  const s = startServer({ AE_MCP_ALLOW_JSX: "1" });
  await s.init();
  const r = await s.call("tools/call", { name: "run_jsx", arguments: { code: "1" } });
  const b = JSON.parse(textOf(r) || "{}");
  results.push(["J: an over-long run_jsx result is a BAD_ARGS error, not the applied note", r.result?.isError === true && b.error?.code === "BAD_ARGS" && b.applied === undefined, JSON.stringify(b).slice(0, 200)]);
  s.p.stdin.end(); await Promise.race([s.exited, sleep(3000)]); s.p.kill();
}

// Phase K: the guide tool. Its map names exactly the registered tools, every example call in it passes that tool's
// real schema (batch steps through batch's own pre-check), and get_project points to it until it has been read.
{
  type Guide = { TOOL_MAP: [string, [string, string][]][]; TOPICS: readonly string[]; topicText: (t: string) => string; EXAMPLE: RegExp };
  const g = await import(new URL("../dist/guide.js", import.meta.url).href) as Guide;
  const { McpServer } = await import("@modelcontextprotocol/server");
  const { ToolRegistry } = await import(new URL("../dist/tools/registry.js", import.meta.url).href);
  const { registerAllTools } = await import(new URL("../dist/tools/index.js", import.meta.url).href);
  const { precheck, mergeArgs } = await import(new URL("../dist/tools/batch.js", import.meta.url).href);
  const reg = new ToolRegistry(new McpServer({ name: "t", version: "0" }), { bridge: {}, renders: {} });
  registerAllTools(reg);
  const names: string[] = reg.names;
  const mapped = g.TOOL_MAP.flatMap(([, rows]) => rows.map(([t]) => t));
  const missing = names.filter((t) => !mapped.includes(t)), unknown = mapped.filter((t) => !names.includes(t));
  const twice = mapped.filter((t, i) => mapped.indexOf(t) !== i);
  results.push(["K: the guide's tool map names every registered tool once, and no other", !missing.length && !unknown.length && !twice.length, `missing ${missing}, unknown ${unknown}, twice ${twice}`]);

  const bad: string[] = [];
  let examples = 0;
  for (const topic of g.TOPICS) {
    for (const line of g.topicText(topic).split("\n")) {
      const m = g.EXAMPLE.exec(line);
      if (!m) { if (/^ {2}\S/.test(line)) bad.push(`${topic}: not an example line: ${line.slice(0, 80)}`); continue; }
      examples++;
      const [, tool, raw] = m;
      let args: Json;
      try { args = JSON.parse(raw); } catch { bad.push(`${topic}: ${tool}: arguments are not JSON`); continue; }
      const schema = reg.schemas.get(tool);
      if (!schema) { bad.push(`${topic}: unknown tool ${tool}`); continue; }
      const parsed = schema.safeParse(args);
      if (!parsed.success) { bad.push(`${topic}: ${tool}: ${parsed.error.issues.map((x: { path: unknown[]; message: string }) => `${x.path.join(".")} ${x.message}`).join("; ")}`); continue; }
      if (tool === "batch") {
        const d = (parsed.data.defaults ?? {}) as Record<string, Json>;
        const steps = (parsed.data.steps as Json[]).map((st) => (d[st.tool] ? { ...st, args: mergeArgs(d[st.tool], st.args) } : st));
        for (const x of precheck(steps, reg)) bad.push(`${topic}: batch step ${x.step} (${x.tool}): ${x.message}`);
      }
    }
  }
  results.push(["K: every example call in the guide passes its tool's schema", !bad.length && examples > 40, `${examples} examples; ${bad.join(" | ")}`]);
  results.push(["K: every topic but tools and design has example calls", g.TOPICS.filter((t) => t !== "tools" && t !== "design").every((t) => g.topicText(t).split("\n").some((l) => g.EXAMPLE.test(l)))]);

  const s = startServer();
  const init = await s.call("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "claude-code", version: "2" } });
  s.p.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  const instructions: string = (init.result as Json | undefined)?.instructions ?? "";
  results.push(["K: the instructions send the model to guide first", /^Controls a live Adobe After Effects project\. First call guide/.test(instructions) && !/motion-guide prompt/.test(instructions)]);
  const proj = JSON.parse(textOf(await s.call("tools/call", { name: "get_project", arguments: {} })) || "{}");
  const map = await s.call("tools/call", { name: "guide", arguments: {} });
  const two = textOf(await s.call("tools/call", { name: "guide", arguments: { topics: ["motion", "3d", "motion"] } }));
  const proj2 = JSON.parse(textOf(await s.call("tools/call", { name: "get_project", arguments: {} })) || "{}");
  results.push(["K: guide with no topic returns the map, as plain text", map.result?.isError !== true && textOf(map).startsWith("# tools\nEvery ae-motion tool by job") && textOf(map).includes("- camera_move: ")]);
  results.push(["K: guide returns each topic asked for once, in order", two.startsWith("# motion\n") && two.includes("\n\n# 3d\n") && two.split("# motion").length === 2]);
  results.push(["K: get_project points to the guide until it has been read", /call guide/.test(proj.guide ?? "") && proj2.guide === undefined, JSON.stringify([proj, proj2])]);
  const bad2 = await s.call("tools/call", { name: "guide", arguments: { topics: ["animation"] } });
  results.push(["K: an unknown topic is a BAD_ARGS error", bad2.result?.isError === true && JSON.parse(textOf(bad2)).error?.code === "BAD_ARGS"]);
  s.p.stdin.end(); await Promise.race([s.exited, sleep(3000)]); s.p.kill();
}

// Phase L: review_motion is two host calls (review_text reads the TextDocuments in a call of its own, then the review:
// reading them inside the review's call crashed After Effects 27.0), merged in the host's order and cut to max
{
  const s = startServer();
  await s.init();
  const review = async (args: Json) => JSON.parse(textOf(await s.call("tools/call", { name: "review_motion", arguments: args })));
  calls.length = 0;
  const r = await review({ comp_id: 1, min_text: 40 });
  results.push(["L: review_motion runs review_text with comp_id and min_text, then the review", calls.join(",") === "review_text,review_motion" && received.review_text?.comp_id === 1 && received.review_text?.min_text === 40 && received.review_motion?.reveal_units === undefined, calls.join(",")]);
  results.push(["L: small text is merged in the host's order (warnings first, then by time)", r.issues?.map((i: Json) => i.type).join(",") === "late_start,small_text,linear" && r.stats?.layers === 3, JSON.stringify(r)]);
  const cut = await review({ comp_id: 1, max: 2 });
  results.push(["L: the merged list keeps max, the rest counted in more_issues", cut.issues?.length === 2 && cut.stats?.more_issues === 1 && received.review_text?.min_text === undefined, JSON.stringify(cut)]);
  await review({ comp_id: 2 });
  results.push(["L: old reveals' text lengths go on to the review", received.review_motion?.reveal_units?.["7"] === 12, JSON.stringify(received.review_motion)]);
  const missing = JSON.parse(textOf(await s.call("tools/call", { name: "review_motion", arguments: { comp_id: 3 } })));
  results.push(["L: a review_text error is the tool's error", missing.error?.code === "NOT_FOUND", JSON.stringify(missing)]);
  reviewTextOld = true; calls.length = 0;
  const old = await review({ comp_id: 1 });
  reviewTextOld = false;
  results.push(["L: a host.jsx without review_text still reviews (its review_motion checks small text itself)", calls.join(",") === "review_text,review_motion" && old.issues?.map((i: Json) => i.type).join(",") === "late_start,linear", JSON.stringify(old)]);
  s.p.stdin.end(); await Promise.race([s.exited, sleep(3000)]); s.p.kill();
}

for (const [name, ok, detail] of results) console.log((ok ? "PASS" : "FAIL") + "  " + name + (ok || !detail ? "" : "\n      " + detail));
plugin.close();
fs.rmSync(DIR, { recursive: true, force: true });
process.exit(results.every((x) => x[1]) ? 0 : 1);
