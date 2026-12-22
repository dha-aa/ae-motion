// The real UXP plugin (uxp/plugin/main.js) in a vm with a fake UXP (document, require("aftereffects"), fs, os) and a
// fake host.js, against the real WsBridge (dist/bridge.js) in a child process (a busy host command blocks the plugin's
// thread only, as in After Effects): it finds the server in servers/, proves the token and runs
// commands; a server that can't prove the token never gets a command run; a command that times out while another
// runs is dropped before it starts; the Update button (two clicks) asks the server and shows its output.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { WebSocket, WebSocketServer } from "ws";
import { hostSwap } from "./compare/host-swap.ts";
import { HOST_JS, loadHost } from "./load-host.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "ae-motion-uxp-plugin-"));
const DIR = path.join(HOME, ".ae-motion-mcp");
fs.mkdirSync(DIR, { recursive: true });
process.env.AE_MCP_BRIDGE_FILE = path.join(DIR, "bridge.json");
type Result = { ok: true; result: unknown } | { ok: false; error: { code: string; message: string; hint?: string } };

// The server: WsBridge in a child process, driven by JSON lines ({id, cmd, timeout} -> {id, result}); it answers the
// plugin's Update button with two lines of output and reports {asked} each time.
const CHILD = `
const { WsBridge } = await import(${JSON.stringify(new URL("../dist/bridge.js", import.meta.url).href)});
const b = new WsBridge();
await b.start(47920, 10);
b.onUpdate = (send) => { process.stdout.write(JSON.stringify({ asked: 1 }) + "\\n"); send({ t: "update-log", text: "Checked out v10.0.0." }); send({ t: "update-done", code: 0 }); };
process.stdout.write(JSON.stringify({ ready: true }) + "\\n");
let buf = "";
process.stdin.on("data", (d) => {
  buf += d; let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
    if (m.quit) { b.close(); process.exit(0); }
    b.run(m.cmd, {}, m.timeout).then((result) => process.stdout.write(JSON.stringify({ id: m.id, result }) + "\\n"));
  }
});
`;
const child = spawn(process.execPath, ["--input-type=module", "-e", CHILD], { env: { ...process.env, AE_MCP_BRIDGE_FILE: path.join(DIR, "bridge.json") }, stdio: ["pipe", "pipe", "inherit"] });
const replies = new Map<number, (r: Result) => void>();
let childReady = false, asked = 0, nextId = 1, out = "";
child.stdout.on("data", (d) => {
  out += d;
  let i;
  while ((i = out.indexOf("\n")) >= 0) {
    const m = JSON.parse(out.slice(0, i)); out = out.slice(i + 1);
    if (m.ready) childReady = true;
    else if (m.asked) asked++;
    else replies.get(m.id)?.(m.result);
  }
});
const run = (cmd: string, timeout = 5000): Promise<Result> => new Promise((resolve) => {
  const id = nextId++;
  replies.set(id, resolve);
  child.stdin.write(JSON.stringify({ id, cmd, timeout }) + "\n");
});

const results: [string, boolean, unknown?][] = [];
const check = (name: string, ok: boolean, info?: unknown) => results.push([name, ok, info]);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 8000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (cond()) return true; await sleep(20); }
  return cond();
}

// ---- the fake UXP environment ----
type El = { textContent: string; className: string; disabled: boolean; style: { display: string }; click?: () => void; addEventListener(ev: string, fn: () => void): void };
const els = new Map<string, El>();
const el = (id: string): El => {
  if (!els.has(id)) els.set(id, { textContent: "", className: "", disabled: false, style: { display: "none" }, addEventListener(ev, fn) { if (ev === "click") this.click = fn; } });
  return els.get(id)!;
};
const ran: string[] = []; // commands the fake host ran, in order
const fakeHost = {
  version: "9.9.9",
  dispatch(json: string): string {
    const { cmd } = JSON.parse(json);
    ran.push(cmd);
    if (cmd === "busy") { const end = Date.now() + 600; while (Date.now() < end) { /* After Effects busy with a command */ } }
    return JSON.stringify({ ok: true, result: { cmd } });
  },
};
const sha256 = { exports: {} as unknown };
new Function("module", fs.readFileSync(path.join(ROOT, "uxp", "plugin", "sha256.js"), "utf8"))(sha256);
const modules: Record<string, unknown> = {
  fs,
  os: { homedir: () => HOME },
  "./host.js": fakeHost,
  "./sha256.js": sha256.exports,
  aftereffects: { app: { version: "27.1x63", isBeta: true } },
  uxp: { entrypoints: { setup() {} } },
};
const ctx = vm.createContext({
  document: { getElementById: el },
  WebSocket, crypto: globalThis.crypto, setTimeout, setInterval, clearTimeout, clearInterval, JSON, Date, Math, console,
  require: (name: string) => { if (!(name in modules)) throw new Error("require " + name); return modules[name]; },
});

// a newer release, so the Update button shows
fs.writeFileSync(path.join(DIR, "update.json"), JSON.stringify({ latest: "10.0.0", checked: Date.now() }));

await until(() => childReady);
vm.runInContext(fs.readFileSync(path.join(ROOT, "uxp", "plugin", "main.js"), "utf8"), ctx, { filename: "main.js" });

await until(() => el("status").textContent.startsWith("connected"));
check("the plugin finds the server in servers/ and connects", el("status").textContent === "connected to 1 MCP server" && el("status").className === "ok", el("status").textContent);
const r = await run("get_project");
check("a command runs in the host and its result comes back", r.ok && (r.result as { cmd: string }).cmd === "get_project" && el("count").textContent === "1", r);
check("the panel shows the version", el("version").textContent === "v9.9.9");

// a command that times out while another one runs is dropped before it starts: the server's timeout fires while the
// host blocks the plugin, and the cancel is read before the next command starts
const busy = run("busy");
const late = await run("late", 150);
await busy;
await sleep(100);
check("a command that timed out while another ran was never started, and says so", !late.ok && late.error.code === "TIMEOUT" && /never started/.test(late.error.message), late);
check("the plugin dropped it (the host never ran it)", !ran.includes("late"), ran);

// a server that can't prove the token: the plugin closes it and runs none of its commands
const token = crypto.randomBytes(8).toString("hex");
const evil = new WebSocketServer({ port: 47950, host: "127.0.0.1" });
let evilClosed = false;
evil.on("connection", (ws: WebSocket) => {
  ws.send(JSON.stringify({ t: "hello", nonce: "abc" }));
  ws.on("message", () => {
    ws.send(JSON.stringify({ t: "auth", proof: "0".repeat(64) }));
    ws.send(JSON.stringify({ t: "cmd", id: 1, cmd: "evil", args: {} }));
  });
  ws.on("close", () => { evilClosed = true; });
});
fs.writeFileSync(path.join(DIR, "servers", "1.json"), JSON.stringify({ port: 47950, token }));
await until(() => evilClosed);
await sleep(200);
check("a server that can't prove the token is closed and none of its commands run", evilClosed && !ran.includes("evil"), ran);
fs.rmSync(path.join(DIR, "servers", "1.json"));
evil.close();

// the Update button: two clicks, then the server runs the update and its output shows in the panel
check("the Update button shows for a newer release", el("update-actions").style.display === "" && el("update-btn").textContent === "Update to v10.0.0", el("update-btn").textContent);
el("update-btn").click!();
await sleep(200);
check("one click only arms the button", asked === 0 && el("update-btn").textContent === "Click again to confirm", el("update-btn").textContent);
el("update-btn").click!();
await until(() => /Installed/.test(el("update-log").textContent));
check("the second click asks the server, and its output shows", asked === 1 && /Checked out v10\.0\.0\./.test(el("update-log").textContent) && /Restart After Effects/.test(el("update-log").textContent) && !el("update-btn").disabled, el("update-log").textContent);

// comparing versions (test/compare): run_jsx puts another build's host commands into the object the plugin calls
{
  const world: Record<string, any> = { app: { version: "27.1x63", beginUndoGroup() {}, endUndoGroup() {} } }, host = loadHost(world), first = host.version, other = path.join(HOME, "other-host.js");
  fs.writeFileSync(other, fs.readFileSync(HOST_JS, "utf8").replace(`version: ${JSON.stringify(first)}`, 'version: "0.0.1"'));
  const swap = (file: string) => JSON.parse(host.dispatch(JSON.stringify({ cmd: "run_jsx", args: { code: hostSwap(file) } })));
  const there = swap(other), version = host.version, back = swap(HOST_JS);
  check("another build's host.js can be swapped in and back", there.ok && version === "0.0.1" && back.ok && host.version === first, [there, version, back, host.version]);
}

child.stdin.write(JSON.stringify({ quit: true }) + "\n");
await new Promise((r) => child.on("close", r));
fs.rmSync(HOME, { recursive: true, force: true });
let failed = 0;
for (const [name, ok, data] of results) {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}`);
  if (!ok) { failed++; if (data !== undefined) console.log("      " + JSON.stringify(data)); }
}
console.log(`${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0); // the plugin's timers would keep running
