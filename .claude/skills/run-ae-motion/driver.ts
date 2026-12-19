#!/usr/bin/env node
// Agent driver for ae-motion-mcp: a tiny MCP client that spawns dist/index.js over stdio and calls tools,
// plus raw access to the After Effects panel bridge. Run from the repo root after `npm run build`.
//
//   node .claude/skills/run-ae-motion/driver.ts [--fake] [--allow-jsx] <command> [...]
//
//   status                     is the AE panel reachable? (reads the bridge file, GET /health)
//   list                       tool names (+ resources, prompts)
//   describe <tool>            one tool's description and arguments, as the model gets them
//   seen [client]              what a client gets at connect time: the server instructions and the tools listed
//                              (default claude-code; try "claude-ai" for the core-only list other clients get)
//   call <tool> [json]         call one tool; prints the JSON result; images -> $SHOTS/<tool>-<ts>.png
//   script <file|->            run many calls in ONE server session; each line: {"tool": "...", "args": {...}}
//                              "$N.path.to.field" strings in args are replaced with values from result N (0-based)
//   script <file> --from N     resume at step N (0-based) after a failure, with the results of steps before N from
//                              <file>.results.json (written by every script run); fix the failed line first
//   bridge <cmd> [json]        send a host command straight to the panel, bypassing the MCP server
//                              (also reaches non-tool commands: get_selection, prepare_render)
//   reload-host                re-evaluate panel/host/host.jsx inside AE (after `npm run build:host`),
//                              no installer re-run or panel reopen needed for host/ changes
//   smoke                      end-to-end: comp -> shapes -> eased keys -> preview PNG -> delete comp (leaves nothing behind)
//
//   --fake       start a fake panel (echoes {fake, cmd, args, id}; previews are a blank PNG) instead of After Effects
//   --allow-jsx  set AE_MCP_ALLOW_JSX=1 for the spawned server (enables run_jsx)
//
// Env: SHOTS (default /tmp/ae-motion-shots), AE_MCP_BRIDGE_FILE (default ~/.ae-motion-mcp/bridge.json).
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { PNG } from "pngjs";
import type { CallToolResult } from "@modelcontextprotocol/server";

type Json = Record<string, any>; // free-form tool args and results
type Rpc = { id?: number; result?: any; error?: unknown };
type Server = { ready: Promise<any>; request: (method: string, params?: Json) => Promise<any>; close: () => void };

const ROOT = process.cwd();
const SERVER = path.join(ROOT, "dist", "index.js");
const SHOTS = process.env.SHOTS || "/tmp/ae-motion-shots";

let argv = process.argv.slice(2);
const flag = (f: string): boolean => { const i = argv.indexOf(f); if (i < 0) return false; argv.splice(i, 1); return true; };
const FAKE = flag("--fake");
const ALLOW_JSX = flag("--allow-jsx");
const [cmd, ...rest] = argv;

const die = (msg: string): never => { console.error(msg); process.exit(1); };
const print = (o: unknown): void => console.log(typeof o === "string" ? o : JSON.stringify(o, null, 2));

// ---------- bridge (fake or real) ----------
let fakeServer: http.Server | null = null;
let bridgeFile = process.env.AE_MCP_BRIDGE_FILE || path.join(os.homedir(), ".ae-motion-mcp", "bridge.json");

async function startFakeBridge() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ae-motion-fake-"));
  const token = "fake-token";
  let nextId = 1; // every reply has an id, so "$N.id" references in scripts and smoke resolve
  fakeServer = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      if (req.headers["x-ae-token"] !== token) { res.statusCode = 401; return res.end("{}"); }
      if (req.method === "GET") return res.end(JSON.stringify({ ok: true, result: { panel: "fake" } }));
      const { cmd, args } = JSON.parse(body);
      // a whole PNG: the server waits for the file's IEND chunk
      if (cmd === "preview_frame" && args.output_path) fs.writeFileSync(args.output_path, PNG.sync.write(new PNG({ width: 64, height: 36 })));
      res.end(JSON.stringify({ ok: true, result: { fake: true, cmd, args, id: nextId++ } }));
    });
  });
  await new Promise<void>((r) => fakeServer!.listen(0, "127.0.0.1", () => r()));
  bridgeFile = path.join(dir, "bridge.json");
  fs.writeFileSync(bridgeFile, JSON.stringify({ port: (fakeServer.address() as AddressInfo).port, token }));
}

function bridgeInfo(): { port: number; token: string } {
  try { return JSON.parse(fs.readFileSync(bridgeFile, "utf8")); }
  catch { return die(`No bridge file at ${bridgeFile}: open After Effects > Window > Extensions > AE Motion MCP (or use --fake)`); }
}

async function rawBridge(command: string, args: Json = {}, timeoutMs = 60000): Promise<Json> {
  const { port, token } = bridgeInfo();
  const r = await fetch(`http://127.0.0.1:${port}/cmd`, {
    method: "POST", headers: { "content-type": "application/json", "x-ae-token": token },
    body: JSON.stringify({ cmd: command, args }), signal: AbortSignal.timeout(timeoutMs),
  });
  if (r.status === 401) die("Bridge rejected the token: stale bridge file. Close and reopen the panel.");
  return r.json();
}

// ---------- MCP client over stdio ----------
function startServer(client = "ae-motion-driver", toolsets: string | null = "all"): Server {
  if (!fs.existsSync(SERVER)) die(`${SERVER} not found: run \`npm run build\` from the repo root first`);
  const env: NodeJS.ProcessEnv = { ...process.env, AE_MCP_BRIDGE_FILE: bridgeFile };
  // pinned here, not inherited: a value exported in the shell would change what list, describe and seen show
  if (toolsets) env.AE_MCP_TOOLSETS = toolsets; else delete env.AE_MCP_TOOLSETS;
  if (ALLOW_JSX) env.AE_MCP_ALLOW_JSX = "1";
  const p = spawn(process.execPath, [SERVER], { env, stdio: ["pipe", "pipe", "inherit"] });
  let buf = "", nextId = 1;
  const waiters = new Map<number, (m: Rpc) => void>();
  p.stdout.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && waiters.has(msg.id)) { waiters.get(msg.id)!(msg); waiters.delete(msg.id); }
    }
  });
  const request = (method: string, params: Json = {}): Promise<any> => new Promise((resolve, reject) => {
    const id = nextId++;
    const t = setTimeout(() => reject(new Error(`timeout waiting for ${method}`)), 120000);
    waiters.set(id, (m) => { clearTimeout(t); m.error ? reject(new Error(JSON.stringify(m.error))) : resolve(m.result); });
    p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
  const ready = request("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: client, version: "1" } })
    .then((init) => { p.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n"); return init; });
  const close = () => { p.stdin.end(); setTimeout(() => p.kill(), 2000).unref(); };
  return { ready, request, close };
}

/** Call a tool; returns {isError, value} where value is the parsed JSON text. Images are saved to SHOTS. */
async function callTool(srv: Server, tool: string, args: Json = {}): Promise<{ isError: boolean; value: any }> {
  const r: CallToolResult = await srv.request("tools/call", { name: tool, arguments: args });
  let value: any = null;
  const images: string[] = [];
  for (const c of r.content || []) {
    if (c.type === "text") { try { value = JSON.parse(c.text); } catch { value = c.text; } }
    if (c.type === "image") {
      fs.mkdirSync(SHOTS, { recursive: true });
      const f = path.join(SHOTS, `${tool}-${Date.now()}.png`);
      fs.writeFileSync(f, Buffer.from(c.data, "base64"));
      images.push(f);
    }
  }
  if (images.length) value = { ...(typeof value === "object" && value ? value : { text: value }), saved: images };
  return { isError: !!r.isError, value };
}

// "$2.layers.0.id" -> results[2].layers[0].id; "$$99" -> the literal "$99" (as in batch)
function substitute(v: unknown, results: unknown[]): unknown {
  if (typeof v === "string" && v.startsWith("$$")) return v.slice(1);
  if (typeof v === "string" && /^\$\d+(\.|$)/.test(v)) {
    const [n, ...keys] = v.slice(1).split(".");
    return keys.reduce<any>((o, k) => (o == null ? o : o[k]), results[+n]);
  }
  if (Array.isArray(v)) return v.map((x) => substitute(x, results));
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, substitute(x, results)]));
  return v;
}

type Step = { tool: string; args?: Json; allowError?: boolean };

async function runScript(lines: Step[], stateFile: string | null, from = 0): Promise<number> {
  let results: unknown[] = [];
  if (from > 0) {
    if (!stateFile || !fs.existsSync(stateFile)) return die(`--from needs the results of an earlier run (${stateFile ?? "a script file"})`);
    results = (JSON.parse(fs.readFileSync(stateFile, "utf8")) as unknown[]).slice(0, from);
    if (results.length < from) die(`The earlier run only has results for steps 0-${results.length - 1}; resume from ${results.length} at most`);
  }
  const srv = startServer();
  await srv.ready;
  let failed = false;
  for (let i = from; i < lines.length; i++) {
    const step = lines[i];
    const args = substitute(step.args || {}, results) as Json;
    const { isError, value } = await callTool(srv, step.tool, args);
    results[i] = value;
    console.log(`--- [${i}] ${step.tool} ${isError ? "ERROR" : "ok"}`);
    print(value);
    if (isError && !step.allowError) { failed = true; console.log(`(fix line ${i} and resume with: script <file> --from ${i})`); break; }
  }
  // the results so far, so a failed run can be resumed where it stopped
  if (stateFile) fs.writeFileSync(stateFile, JSON.stringify(results.slice(0, failed ? results.length - 1 : results.length)));
  srv.close();
  return failed ? 1 : 0;
}

const parseJson = (s: string | undefined, what: string): any => { if (!s) return {}; try { return JSON.parse(s); } catch { die(`${what} is not valid JSON: ${s}`); } };

// ---------- commands ----------
let code = 0;
if (FAKE) await startFakeBridge();

switch (cmd) {
  case "status": {
    if (!fs.existsSync(bridgeFile)) { print({ panel: "down", bridge_file: bridgeFile }); code = 1; break; }
    const { port, token } = bridgeInfo();
    try {
      const r = await fetch(`http://127.0.0.1:${port}/health`, { headers: { "x-ae-token": token }, signal: AbortSignal.timeout(3000) });
      print({ panel: r.status === 200 ? "up" : `http ${r.status}`, port, bridge_file: bridgeFile });
      code = r.status === 200 ? 0 : 1;
    } catch (e) {
      const err = e as { cause?: { code?: string }; message?: string };
      print({ panel: "unreachable", port, error: String(err.cause?.code || err.message) });
      code = 1;
    }
    break;
  }
  case "list": {
    const srv = startServer();
    await srv.ready;
    const tools = (await srv.request("tools/list")).tools;
    const resources = (await srv.request("resources/list")).resources.map((r: { uri: string }) => r.uri);
    const prompts = (await srv.request("prompts/list")).prompts.map((p: { name: string }) => p.name);
    print({ count: tools.length, tools: tools.map((t: { name: string }) => t.name), resources, prompts });
    srv.close();
    break;
  }
  case "describe": {
    if (!rest[0]) die("usage: describe <tool>");
    const srv = startServer();
    await srv.ready;
    const tool = (await srv.request("tools/list")).tools.find((t: { name: string }) => t.name === rest[0]);
    srv.close();
    if (!tool) die(`No tool named ${rest[0]} (see: list)`);
    print({ name: tool.name, description: tool.description, annotations: tool.annotations, inputSchema: tool.inputSchema });
    break;
  }
  case "seen": {
    const srv = startServer(rest[0] || "claude-code", null); // no AE_MCP_TOOLSETS: the server picks by client name
    const { instructions } = await srv.ready as { instructions: string };
    const tools = (await srv.request("tools/list")).tools;
    srv.close();
    print(instructions);
    print(`\n--- instructions: ${instructions.length} characters (Claude Code shows the first 4096) | tools listed: ${tools.length}, ${JSON.stringify(tools).length} characters`);
    print(tools.map((t: { name: string }) => t.name).join(" "));
    break;
  }
  case "call": {
    const [tool, json] = rest;
    if (!tool) die("usage: call <tool> [json-args]");
    const srv = startServer();
    await srv.ready;
    const { isError, value } = await callTool(srv, tool, parseJson(json, "args"));
    print(value);
    srv.close();
    code = isError ? 1 : 0;
    break;
  }
  case "script": {
    const file = rest[0] === "-" || !rest[0] ? null : rest[0];
    const src = file ? fs.readFileSync(file, "utf8") : fs.readFileSync(0, "utf8");
    const lines = src.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#")).map((l) => parseJson(l, "script line"));
    const fi = rest.indexOf("--from"), from = fi >= 0 ? parseInt(rest[fi + 1], 10) : 0;
    if (fi >= 0 && !(from >= 0)) die("usage: script <file> --from <step, 0-based>");
    code = await runScript(lines, file ? file + ".results.json" : null, from);
    break;
  }
  case "bridge": {
    const [command, json] = rest;
    if (!command) die("usage: bridge <host-command> [json-args]");
    const r = await rawBridge(command, parseJson(json, "args"));
    print(r);
    code = r.ok ? 0 : 1;
    break;
  }
  case "reload-host": {
    const host = path.join(ROOT, "panel", "host", "host.jsx").replace(/\\/g, "/");
    if (!fs.existsSync(host)) die(`${host} not found: run \`npm run build:host\` first`);
    // run_jsx is a host command; the AE_MCP_ALLOW_JSX gate lives in the MCP server, which this bypasses.
    // $.evalFile does NOT work: it evaluates in run_jsx's local scope and the global AEM stays the old one.
    // Read the file and assign the new closure to $.global.AEM explicitly.
    const jsx = [
      `var f = new File(${JSON.stringify(host)}); f.encoding = "UTF-8";`,
      `if (!f.open("r")) throw new Error("cannot open " + f.fsName);`,
      `var s = f.read(); f.close();`,
      `$.global.AEM = eval(s + "\\n;AEM");`,
      `"reloaded " + f.fsName + " (" + s.length + " chars)"`,
    ].join(" ");
    const r = await rawBridge("run_jsx", { code: jsx });
    print(r);
    code = r.ok ? 0 : 1;
    break;
  }
  case "smoke": {
    const steps = [
      { tool: "get_project" },
      { tool: "create_comp", args: { name: "ae-motion smoke", width: 640, height: 360, fps: 30, duration: 2, bg_color: [0.1, 0.1, 0.15] } },
      // a shape, not a solid: solids create a footage item that deleting the comp leaves behind
      { tool: "add_layer", args: { comp_id: "$1.id", kind: "shape", options: { name: "BG", shape: { type: "rect", size: [640, 360], fill: [0.12, 0.14, 0.2] } } } },
      { tool: "add_layer", args: { comp_id: "$1.id", kind: "shape", options: { name: "Box", shape: { type: "rect", size: [120, 120], fill: [1, 0.4, 0.2], roundness: 16 } } } },
      { tool: "set_keyframes", args: { layer_id: "$3.id", path: "position", keys: [{ t: 0, v: [100, 180], ease_out: "easy" }, { t: 1.5, v: [540, 180], ease_in: "easy" }] } },
      { tool: "get_comp", args: { comp_id: "$1.id" } },
      { tool: "preview_frame", args: { comp_id: "$1.id", time: 0.75 } },
      { tool: "delete_item", args: { item_id: "$1.id", force: true } },
    ];
    code = await runScript(steps, null);
    break;
  }
  default:
    die("usage: driver.ts [--fake] [--allow-jsx] status | list | describe <tool> | seen [client] | call <tool> [json] | script <file|-> | bridge <cmd> [json] | reload-host | smoke");
}

(fakeServer as http.Server | null)?.close(); // assigned inside startFakeBridge, which narrowing cannot see
process.exit(code);
