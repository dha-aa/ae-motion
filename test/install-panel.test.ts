// scripts/install-panel.ts with a throwaway HOME and a fake ZXPSignCmd: the panel installed signed, the fallback to an
// unsigned copy when any signing step fails, install.json next to the bridge file (never in the signed panel folder),
// the pinned-hash download and its cache. No network: the download is faked too.
import { spawnSync } from "node:child_process";
import { mock } from "node:test";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { installPanel, findSigner, stateDir, type Deps, type ToolSpec } from "../scripts/install-panel.ts";

const results: [name: string, pass: boolean, msg?: string][] = [];
const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const t = async (name: string, fn: () => Promise<void> | void): Promise<void> => { try { await fn(); results.push([name, true]); } catch (e) { results.push([name, false, errText(e)]); } };
const eq = (a: unknown, b: unknown, what: string): void => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${what}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); };

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ae-motion-install-panel-")));
const src = path.join(tmp, "repo", "panel");
fs.mkdirSync(path.join(src, "CSXS"), { recursive: true });
fs.mkdirSync(path.join(src, "host"));
fs.writeFileSync(path.join(src, "CSXS", "manifest.xml"), "<ExtensionManifest/>");
fs.writeFileSync(path.join(src, "index.html"), "<html/>");
fs.writeFileSync(path.join(src, "main.js"), "// panel");
fs.writeFileSync(path.join(src, "host", "host.jsx"), "// built host");
const dest = path.join(tmp, "extensions", "com.aemotion.mcp");
const state = path.join(tmp, "state");
const signer = path.join(tmp, "ZXPSignCmd");
fs.writeFileSync(signer, "fake");
const env = (extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({ AE_MCP_BRIDGE_FILE: path.join(state, "bridge.json"), AE_MCP_ZXPSIGNCMD: signer, PATH: "/opt/fake/bin", ...extra });
const files = (dir: string): string[] => fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((d) => d.isFile()).map((d) => path.relative(dir, path.join(d.parentPath, d.name)).split(path.sep).join("/")).sort();

/** A fake ZXPSignCmd: -sign writes a "zxp" naming the staged folder, extract copies it and adds the signature files. */
function fakeDeps(failOn?: string): Deps & { calls: string[][]; logs: string[] } {
  const calls: string[][] = [], logs: string[] = [];
  return {
    calls, logs,
    run: (file, args, cwd) => {
      calls.push([file, ...args]);
      if (!cwd.includes("ae-motion-sign-")) throw new Error("signer not run in its temp folder: " + cwd);
      if (args[0] === failOn) throw Object.assign(new Error("Command failed"), { stderr: `${failOn} failed: bad things\nsecond line` });
      if (args[0] === "-selfSignedCert") fs.writeFileSync(args[6], "cert");
      if (args[0] === "-sign") fs.writeFileSync(args[2], JSON.stringify({ stage: args[1] }));
      return "ok";
    },
    extract: (zxp, to) => {
      fs.cpSync(JSON.parse(fs.readFileSync(zxp, "utf8")).stage, to, { recursive: true });
      fs.mkdirSync(path.join(to, "META-INF"));
      fs.writeFileSync(path.join(to, "META-INF", "signatures.xml"), "<sig/>");
      fs.writeFileSync(path.join(to, "mimetype"), "application/vnd.adobe.air-ucf-package+zip");
    },
    fetch: async () => { throw new Error("no network in tests"); },
    log: (line) => { logs.push(line); },
  };
}

await t("installs the panel signed, verifies it in place and keeps no certificate", async () => {
  fs.mkdirSync(dest, { recursive: true });
  fs.writeFileSync(path.join(dest, "stale.txt"), "from an older install");
  const deps = fakeDeps();
  const r = await installPanel(src, dest, path.join(tmp, "repo"), env(), deps);
  eq(r, { signed: true }, "result");
  eq(files(dest), ["CSXS/manifest.xml", "META-INF/signatures.xml", "host/host.jsx", "index.html", "main.js", "mimetype"], "installed files");
  eq(deps.calls.map((c) => c[1]), ["-selfSignedCert", "-sign", "-verify"], "signer steps");
  eq(path.dirname(path.dirname(deps.calls[2][2])), path.dirname(dest), "verified on the destination filesystem");
  const pw = deps.calls[0][6];
  eq([deps.calls[1][5], pw.length >= 32], [pw, true], "random password, same for cert and sign");
  if (deps.logs.join("\n").includes(pw)) throw new Error("password logged");
  if (fs.existsSync(path.dirname(deps.calls[0][7]))) throw new Error("temp folder with the certificate left behind");
  if (!/signed/.test(deps.logs[0])) throw new Error(deps.logs[0]);
});

await t("install.json goes next to the bridge file, never into the signed panel folder", () => {
  eq(JSON.parse(fs.readFileSync(path.join(state, "install.json"), "utf8")), { repo: path.join(tmp, "repo"), path: "/opt/fake/bin" }, "install.json");
  eq(fs.existsSync(path.join(dest, "install.json")), false, "not in the panel folder");
  eq(stateDir({}), path.join(os.homedir(), ".ae-motion-mcp"), "default state folder");
});

for (const step of ["-selfSignedCert", "-sign", "-verify"]) {
  await t(`a failing ${step} falls back to an unsigned copy and says why`, async () => {
    const deps = fakeDeps(step);
    const r = await installPanel(src, dest, path.join(tmp, "repo"), env(), deps);
    eq(r, { signed: false, reason: `${step} failed: bad things` }, "result (first line of the tool's error)");
    eq(files(dest), ["CSXS/manifest.xml", "host/host.jsx", "index.html", "main.js"], "unsigned copy, nothing half-signed left");
    if (!/unsigned[\s\S]*PlayerDebugMode/.test(deps.logs[0])) throw new Error(deps.logs[0]);
  });
}

await t("AE_MCP_SIGN_PANEL=0 copies unsigned without running the signer", async () => {
  const deps = fakeDeps();
  const r = await installPanel(src, dest, path.join(tmp, "repo"), env({ AE_MCP_SIGN_PANEL: "0" }), deps);
  eq([r, deps.calls.length], [{ signed: false, reason: "AE_MCP_SIGN_PANEL=0" }, 0], "skipped");
  eq(files(dest), ["CSXS/manifest.xml", "host/host.jsx", "index.html", "main.js"], "unsigned copy");
});

await t("a missing AE_MCP_ZXPSIGNCMD falls back to unsigned", async () => {
  const r = await installPanel(src, dest, path.join(tmp, "repo"), env({ AE_MCP_ZXPSIGNCMD: path.join(tmp, "nope") }), fakeDeps());
  eq(r.signed, false, "unsigned");
  if (!/AE_MCP_ZXPSIGNCMD does not exist/.test(r.reason ?? "")) throw new Error(String(r.reason));
});

await t("the download is checked against the pinned SHA-256 and cached", async () => {
  const good = new TextEncoder().encode("the real ZXPSignCmd");
  const spec: ToolSpec = { url: "https://example.invalid/ZXPSignCmd", sha256: crypto.createHash("sha256").update(good).digest("hex"), file: "ZXPSignCmd" };
  const cache = path.join(tmp, "cache");
  let fetched = 0;
  const bad = { fetch: async () => { fetched++; return new TextEncoder().encode("something else"); } };
  let err = "";
  try { await findSigner(spec, cache, {}, bad); } catch (e) { err = errText(e); }
  if (!/does not match the pinned SHA-256/.test(err)) throw new Error("wrong file accepted: " + err);
  eq(fs.existsSync(path.join(cache, "ZXPSignCmd")), false, "wrong file not cached");
  const ok = { fetch: async () => { fetched++; return good; } };
  const file = await findSigner(spec, cache, {}, ok);
  eq([file, fs.readFileSync(file, "utf8")], [path.join(cache, "ZXPSignCmd"), "the real ZXPSignCmd"], "cached");
  if (process.platform !== "win32" && (fs.statSync(file).mode & 0o111) === 0) throw new Error("cached tool not executable");
  await findSigner(spec, cache, {}, ok);
  eq(fetched, 2, "second call uses the cache");
  fs.writeFileSync(file, "tampered");
  await findSigner(spec, cache, {}, ok);
  eq([fetched, fs.readFileSync(file, "utf8")], [3, "the real ZXPSignCmd"], "a changed cached file is downloaded again");
});

await t("no ZXPSignCmd for this platform falls back to unsigned", async () => {
  const deps = fakeDeps();
  const e = env(); delete e.AE_MCP_ZXPSIGNCMD;
  const r = await installPanel(src, dest, path.join(tmp, "repo"), e, deps, null);
  eq([r.signed, deps.calls.length], [false, 0], "unsigned, signer never run");
  if (!/no ZXPSignCmd for/.test(r.reason ?? "")) throw new Error(String(r.reason));
});

await t("physical and linked CLI paths install a complete panel and reject an incomplete build", () => {
  const repo = path.dirname(src);
  const scripts = path.join(repo, "scripts");
  fs.mkdirSync(scripts);
  for (const file of ["install-panel.ts", "is-main.ts"]) {
    fs.copyFileSync(new URL("../scripts/" + file, import.meta.url), path.join(scripts, file));
  }
  const link = path.join(tmp, "linked checkout");
  fs.symlinkSync(repo, link, "junction");
  for (const checkout of [repo, link]) {
    const target = fs.mkdtempSync(path.join(tmp, "cli-"));
    const run = () => spawnSync(process.execPath, [path.join(checkout, "scripts", "install-panel.ts"), target], {
      env: { ...process.env, ...env({ AE_MCP_SIGN_PANEL: "0" }) }, encoding: "utf8",
    });
    const ok = run();
    eq(ok.status, 0, ok.stderr);
    eq(files(target), files(src), "installed payload");
    fs.truncateSync(path.join(src, "main.js"));
    const failed = run();
    eq(failed.status, 1, failed.stderr);
    eq(fs.readFileSync(path.join(target, "main.js"), "utf8"), "// panel", "prior installation preserved");
    fs.writeFileSync(path.join(src, "main.js"), "// panel");
  }
});

for (const failure of ["truncated extraction", "promotion", "metadata replacement"]) {
  await t(failure + " preserves the previous panel and installation record", async () => {
    const root = fs.mkdtempSync(path.join(tmp, "rollback-"));
    const installed = path.join(root, "panel"), record = path.join(root, "install.json");
    fs.cpSync(src, installed, { recursive: true });
    fs.writeFileSync(path.join(installed, "main.js"), "old panel");
    fs.writeFileSync(record, "old record");
    const deps = fakeDeps();
    const extract = deps.extract;
    deps.extract = (zxp, to) => {
      extract(zxp, to);
      if (failure === "truncated extraction") fs.unlinkSync(path.join(to, "index.html"));
    };
    const rename = fs.renameSync;
    const spy = mock.method(fs, "renameSync", (from: string, to: string) => {
      if (failure === "promotion" && path.basename(from) === "candidate" && to === installed) throw new Error(failure);
      if (failure === "metadata replacement" && to === record) throw new Error(failure);
      rename(from, to);
    });
    let message = "";
    try { await installPanel(src, installed, tmp, env({ AE_MCP_BRIDGE_FILE: path.join(root, "bridge.json") }), deps); }
    catch (e) { message = errText(e); }
    finally { spy.mock.restore(); }
    if (failure === "truncated extraction") eq(message.endsWith(path.join("candidate", "index.html")), true, message);
    else eq(message, failure, "failure surfaced");
    eq(files(installed), files(src), "all previous files survive");
    for (const file of files(src)) {
      const expected = file === "main.js" ? "old panel" : fs.readFileSync(path.join(src, file), "utf8");
      eq(fs.readFileSync(path.join(installed, file), "utf8"), expected, file);
    }
    eq(fs.readFileSync(record, "utf8"), "old record", "previous record");
    eq(fs.readdirSync(root).sort(), ["install.json", "panel"], "staging cleaned up");
  });
}

fs.rmSync(tmp, { recursive: true, force: true });
let failed = 0;
for (const [name, pass, msg] of results) { console.log((pass ? "PASS  " : "FAIL  ") + name + (msg ? "\n      " + msg : "")); if (!pass) failed++; }
process.exit(failed ? 1 : 0);
