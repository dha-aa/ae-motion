// WsBridge (src/bridge.ts), the server side of the UXP bridge, against fake plugins: the handshake (a wrong token never
// gets a command), what a TIMEOUT says (dropped before it started, or still running), BRIDGE_DOWN with no plugin or a
// disconnect, and the servers/<pid>.json file (owner-only, removed on close, stale files of dead servers cleaned up).
// Also checks the plugin's SHA-256 (uxp/plugin/sha256.js; UXP has no crypto.subtle) against Node's.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { WebSocket } from "ws";

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "ae-motion-uxp-bridge-"));
process.env.AE_MCP_BRIDGE_FILE = path.join(DIR, "bridge.json");
type Result = { ok: true; result: unknown } | { ok: false; error: { code: string; message: string; hint?: string } };
type Bridge = { token: string; start(first?: number, count?: number): Promise<number>; close(): void; run(cmd: string, args: Record<string, unknown>, timeoutMs?: number, signal?: AbortSignal): Promise<Result> };
const { WsBridge, serversDir } = (await import(new URL("../dist/bridge.js", import.meta.url).href)) as { WsBridge: new () => Bridge; serversDir(): string };

const results: [string, boolean, unknown?][] = [];
const check = (name: string, ok: boolean, info?: unknown) => results.push([name, ok, info]);
const sha = (t: string): string => crypto.createHash("sha256").update(t, "utf8").digest("hex");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 5000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (cond()) return true; await sleep(10); }
  return cond();
}

type Fake = { ws: WebSocket; ready: () => boolean; closed: () => number | null; cmds: { id: number; cmd: string }[]; cancels: number[] };
/** A fake plugin. token: what it proves with; answer(cmd) decides what it does with each command. */
function fakePlugin(port: number, token: string, answer: (m: { id: number; cmd: string }, ws: WebSocket) => void = () => {}): Fake {
  const ws = new WebSocket(`ws://localhost:${port}`);
  const nonce = crypto.randomBytes(16).toString("hex");
  const f: Fake = { ws, ready: () => ready, closed: () => code, cmds: [], cancels: [] };
  let ready = false, code: number | null = null;
  ws.on("message", (d) => {
    const m = JSON.parse(String(d));
    if (!ready) {
      if (m.t === "hello") ws.send(JSON.stringify({ t: "auth", proof: sha(`${token}:plugin:${m.nonce}`), nonce, plugin: { version: "t" } }));
      else if (m.t === "auth" && m.proof === sha(`${token}:server:${nonce}`)) ready = true;
      return;
    }
    if (m.t === "cmd") { f.cmds.push(m); answer(m, ws); }
    if (m.t === "cancel") f.cancels.push(m.id);
  });
  ws.on("close", (c) => { code = c; });
  ws.on("error", () => {});
  return f;
}

// a stale file of a server that is gone is removed when another one starts
fs.mkdirSync(serversDir(), { recursive: true });
const stale = path.join(serversDir(), "999999.json");
fs.writeFileSync(stale, JSON.stringify({ port: 1, token: "x" }));

const b = new WsBridge();
const port = await b.start(47900, 20);
const file = path.join(serversDir(), `${process.pid}.json`);
const info = JSON.parse(fs.readFileSync(file, "utf8"));
check("start writes servers/<pid>.json with the port and token", info.port === port && info.token === b.token, info);
// Windows has no Unix file modes: the file is in the user's profile folder, which only that user can read
if (process.platform !== "win32") check("the servers file is owner-only", (fs.statSync(file).mode & 0o077) === 0, (fs.statSync(file).mode & 0o777).toString(8));
check("a stale servers file of a dead process is removed", !fs.existsSync(stale));

// no plugin: BRIDGE_DOWN after the connect wait
const t0 = Date.now();
const down = await b.run("get_project", {}, 1000);
check("with no plugin a call is BRIDGE_DOWN with a hint", !down.ok && down.error.code === "BRIDGE_DOWN" && !!down.error.hint && Date.now() - t0 >= 4000, down);

// a plugin that can't prove the token is closed and never gets a command
const wrong = fakePlugin(port, "not-the-token");
await until(() => wrong.closed() !== null);
check("a plugin with the wrong token is closed (4003)", wrong.closed() === 4003, wrong.closed());

// the real handshake, then a command answered
const ok = fakePlugin(port, b.token, (m, ws) => {
  if (m.cmd === "echo") { ws.send(JSON.stringify({ t: "started", id: m.id })); ws.send(JSON.stringify({ t: "result", id: m.id, out: { ok: true, result: { echoed: true } } })); }
  if (m.cmd === "slow") ws.send(JSON.stringify({ t: "started", id: m.id })); // started, never finishes
  // "queued": never started
});
await until(ok.ready);
check("the plugin and the server prove the token to each other", ok.ready());
const echo = await b.run("echo", {});
check("a command runs and its result comes back", echo.ok && (echo.result as { echoed: boolean }).echoed === true, echo);
check("the wrong plugin never received a command", wrong.cmds.length === 0);

const queued = await b.run("queued", {}, 300);
check("a timed-out command that never started is dropped, and says so", !queued.ok && queued.error.code === "TIMEOUT" && /never started/.test(queued.error.message) && /Nothing changed/.test(queued.error.hint ?? ""), queued);
await until(() => ok.cancels.length > 0);
check("the plugin is told to drop it", ok.cancels.length === 1, ok.cancels);

const slow = await b.run("slow", {}, 300);
check("a timed-out command that started is still running, and says so", !slow.ok && slow.error.code === "TIMEOUT" && /still running slow/.test(slow.error.message), slow);

const ctl = new AbortController();
const cancelled = b.run("queued", {}, 5000, ctl.signal);
await until(() => ok.cmds.filter((c) => c.cmd === "queued").length === 2);
ctl.abort();
const c = await cancelled;
check("a client cancel before the start: nothing changed", !c.ok && c.error.code === "TIMEOUT" && /before it started/.test(c.error.message), c);

// a disconnect while a command runs
const mid = b.run("slow", {}, 5000);
await until(() => ok.cmds.filter((x) => x.cmd === "slow").length === 2);
await sleep(50); // the "started" message arrives first
ok.ws.terminate();
const m = await mid;
check("a disconnect during a command is BRIDGE_DOWN that says it was running", !m.ok && m.error.code === "BRIDGE_DOWN" && /while running slow/.test(m.error.message), m);

b.close();
check("close removes the servers file", !fs.existsSync(file));

// the plugin's SHA-256 (UXP has no crypto.subtle) against Node's
const mod = { exports: {} as unknown };
new Function("module", fs.readFileSync(new URL("../uxp/plugin/sha256.js", import.meta.url), "utf8"))(mod);
const pluginSha = mod.exports as (s: string) => string;
const samples = ["", "abc", "x".repeat(1000), "token:plugin:0123abcd", "héllo ✓ 😀", crypto.randomBytes(40).toString("hex")];
check("uxp/plugin/sha256.js matches Node's SHA-256", samples.every((s) => pluginSha(s) === sha(s)));

fs.rmSync(DIR, { recursive: true, force: true });
let failed = 0;
for (const [name, okk, data] of results) {
  console.log(`${okk ? "PASS" : "FAIL"}  ${name}`);
  if (!okk) { failed++; if (data !== undefined) console.log("      " + JSON.stringify(data)); }
}
console.log(`${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
