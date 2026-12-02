// scripts/check.ts (run by the installers, and with --ae at the end of INSTALL.md) must say which part is missing:
// the server or the panel (the UXP plugin; a fake one from test/fake-plugin.ts). Needs the built server (npm run build).
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startFakePlugin } from "./fake-plugin.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = path.join(ROOT, "scripts", "check.ts");
const results: [name: string, pass: boolean, msg?: string][] = [];
const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const t = async (name: string, fn: () => void | Promise<void>): Promise<void> => { try { await fn(); results.push([name, true]); } catch (e) { results.push([name, false, errText(e)]); } };
const eq = (a: unknown, b: unknown, what: string): void => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${what}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); };

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ae-motion-check-")));
const run = (args: string[], env: Record<string, string>): Promise<{ status: number | null; out: string }> => new Promise((resolve) => {
  const p = spawn(process.execPath, [SCRIPT, ...args], { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  p.stdout.on("data", (d) => { out += d; });
  p.stderr.on("data", (d) => { out += d; });
  p.on("close", (status) => resolve({ status, out }));
});
const envFor = (bridge: string): Record<string, string> => ({ AE_MCP_BRIDGE_FILE: bridge });

await t("without --ae: checks only that the server starts", async () => {
  const r = await run([], envFor(path.join(tmp, "plain", "bridge.json")));
  eq(r.status, 0, "exit code\n" + r.out);
  if (!/^Server: starts and lists \d+ tools \(v\d+\.\d+\.\d+\)\.$/m.test(r.out)) throw new Error(r.out);
  if (/Panel:/.test(r.out)) throw new Error("checked After Effects without --ae:\n" + r.out);
});

await t("--ae names the panel that is not open", async () => {
  const r = await run(["--ae"], envFor(path.join(tmp, "off", "bridge.json")));
  eq(r.status, 1, "exit code\n" + r.out);
  if (!/Panel: not reachable \(After Effects is not connected\)\. In After Effects open the AE Motion MCP panel \(Window > UXP Plugins\)/.test(r.out)) throw new Error("panel:\n" + r.out);
});

await t("--ae passes with the panel answering", async () => {
  const dir = path.join(tmp, "on"); // the server announces itself in servers/ next to the bridge file
  const plugin = startFakePlugin(dir, (cmd) => cmd === "get_project" ? { ok: true, result: { ae_version: "27.1x63", project_path: "/p/show.aep", items: [] } } : { ok: false, error: { code: "BAD_ARGS", message: "unexpected " + cmd } });
  try {
    const r = await run(["--ae"], envFor(path.join(dir, "bridge.json")));
    eq(r.status, 0, "exit code\n" + r.out);
    if (!/Panel: connected to After Effects 27\.1x63, project \/p\/show\.aep\./.test(r.out)) throw new Error("panel:\n" + r.out);
  } finally { plugin.close(); }
});

fs.rmSync(tmp, { recursive: true, force: true });
let failed = 0;
for (const [name, pass, msg] of results) { console.log((pass ? "PASS  " : "FAIL  ") + name + (msg ? "\n      " + msg : "")); if (!pass) failed++; }
process.exit(failed ? 1 : 0);
