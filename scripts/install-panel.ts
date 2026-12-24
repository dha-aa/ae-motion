// Installs the CEP panel into the extensions folder, signed, and writes install.json for the panel's Update button.
// The installers (install.sh / install.ps1) run this after the build: node scripts/install-panel.ts <extensions folder>
//
// Why signed: CEP loads an unsigned panel only when PlayerDebugMode is on, and After Effects can ignore
// that setting (issue #69: "Signature verification failed"). A self-signed signature is enough: CEP checks that the
// files match the signature, not who signed them. So this signs the panel on this computer, at install time, with a
// certificate made for this install and deleted afterwards. Nothing secret is kept or shipped.
//
// How: Adobe's ZXPSignCmd (downloaded once from Adobe-CEP/CEP-Resources, checked against a pinned SHA-256, cached in
// ~/.ae-motion-mcp/zxpsign/) makes the certificate, signs a copy of panel/ into a .zxp, and the .zxp (a zip) is unpacked
// into the extensions folder and verified there. If any step fails (no network, macOS without Rosetta, ...) the panel is
// copied unsigned as before, and PlayerDebugMode (still set by the installers) keeps it working where AE honours it.
// AE_MCP_SIGN_PANEL=0 skips signing; AE_MCP_ZXPSIGNCMD uses a ZXPSignCmd you already have.
//
// install.json (repo folder and a PATH that finds git, node and npm) lives next to the bridge file, not in the panel
// folder: it differs per computer, and any file changed after signing breaks the signature.
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isMain } from "./is-main.ts";

export interface ToolSpec { url: string; sha256: string; file: string }

const BASE = "https://raw.githubusercontent.com/Adobe-CEP/CEP-Resources/master/ZXPSignCMD/4.1.3/";
/** ZXPSignCmd 4.1.3 per platform; the hashes pin the exact files, so a changed download is refused. */
export const ZXPSIGNCMD: Partial<Record<NodeJS.Platform, ToolSpec>> = {
  win32: { url: BASE + "x64/ZXPSignCmd.exe", sha256: "ffc2223167225ce61d024eb463fc5ad1a1be16133f99ef334a646f7311916c98", file: "ZXPSignCmd.exe" },
  darwin: { url: BASE + "macOS/ZXPSignCmd", sha256: "bc773fae0b97416fc7a462e7dadcc00270428a9913480c9b78b5606ff1cfb095", file: "ZXPSignCmd" },
};

/** Where install.json and the ZXPSignCmd cache go: the bridge file's folder (default ~/.ae-motion-mcp). */
export function stateDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.AE_MCP_BRIDGE_FILE ? path.dirname(env.AE_MCP_BRIDGE_FILE) : path.join(os.homedir(), ".ae-motion-mcp");
}

export interface Deps {
  /** Runs a program in cwd; throws with its output on a non-zero exit. */
  run: (file: string, args: string[], cwd: string) => string;
  /** Unpacks a .zxp (zip) into an existing empty folder. */
  extract: (zxp: string, dest: string) => void;
  fetch: (url: string) => Promise<Uint8Array>;
  log: (line: string) => void;
}

const defaultDeps: Deps = {
  run: (file, args, cwd) => execFileSync(file, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 120000 }),
  extract: (zxp, dest) => {
    // Windows 10+ ships bsdtar as System32\tar.exe, which reads zip (a Git Bash tar on PATH would not); macOS has ditto.
    if (process.platform === "win32") execFileSync(path.join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe"), ["-xf", zxp, "-C", dest], { stdio: "pipe" });
    else execFileSync("/usr/bin/ditto", ["-x", "-k", zxp, dest], { stdio: "pipe" });
  },
  fetch: async (url) => {
    const res = await fetch(url, { signal: AbortSignal.timeout(60000) });
    if (!res.ok) throw new Error(`download failed: HTTP ${res.status} for ${url}`);
    return new Uint8Array(await res.arrayBuffer());
  },
  log: (line) => console.log(line),
};

const sha256 = (data: Uint8Array): string => crypto.createHash("sha256").update(data).digest("hex");

/** ZXPSignCmd: AE_MCP_ZXPSIGNCMD, else the cached download (re-checked), else downloaded now and checked. */
export async function findSigner(spec: ToolSpec | null, cacheDir: string, env: NodeJS.ProcessEnv, deps: Pick<Deps, "fetch">): Promise<string> {
  if (env.AE_MCP_ZXPSIGNCMD) {
    if (!fs.existsSync(env.AE_MCP_ZXPSIGNCMD)) throw new Error(`AE_MCP_ZXPSIGNCMD does not exist: ${env.AE_MCP_ZXPSIGNCMD}`);
    return env.AE_MCP_ZXPSIGNCMD;
  }
  if (!spec) throw new Error(`no ZXPSignCmd for ${process.platform}`);
  const file = path.join(cacheDir, spec.file);
  if (fs.existsSync(file) && sha256(fs.readFileSync(file)) === spec.sha256) return file;
  const data = await deps.fetch(spec.url);
  const got = sha256(data);
  if (got !== spec.sha256) throw new Error(`ZXPSignCmd download does not match the pinned SHA-256 (got ${got})`);
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.writeFileSync(file, data, { mode: 0o755 });
  return file;
}

/** Signs the source and extracts the result into a private staging directory. */
export async function installSigned(src: string, dest: string, signerSpec: ToolSpec | null, env: NodeJS.ProcessEnv, deps: Deps): Promise<void> {
  const signer = await findSigner(signerSpec, path.join(stateDir(env), "zxpsign"), env, deps);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ae-motion-sign-"));
  try {
    const stage = path.join(tmp, "com.aemotion.mcp");
    // dereference: a symlink inside a signed package fails verification on the user's side (Adobe's 2024 known issue)
    fs.cpSync(src, stage, { recursive: true, dereference: true });
    const cert = path.join(tmp, "cert.p12"), zxp = path.join(tmp, "panel.zxp");
    const password = crypto.randomBytes(18).toString("hex");
    // run in the temp folder: ZXPSignCmd (OpenSSL) leaves a .rnd file in its working folder
    deps.run(signer, ["-selfSignedCert", "US", "NA", "ae-motion", "ae-motion panel (this computer)", password, cert, "-validityDays", "3650"], tmp);
    deps.run(signer, ["-sign", stage, zxp, cert, password], tmp);
    fs.mkdirSync(dest);
    try { deps.extract(zxp, dest); }
    catch (cause) { throw new Error("Could not extract the signed panel: " + String(cause), { cause }); }
    checkPanel(dest);
    deps.run(signer, ["-verify", dest], tmp);
  } finally {
    // the certificate is single-use: CEP checks the files against the signature, not the signer
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

export interface Result { signed: boolean; reason?: string }

function checkPanel(dir: string): void {
  for (const file of ["CSXS/manifest.xml", "index.html", "main.js", "host/host.jsx"]) {
    const target = path.join(dir, file);
    const stat = fs.statSync(target, { throwIfNoEntry: false });
    if (!stat?.isFile() || !stat.size) throw new Error("Missing or empty panel file: " + target);
  }
}

function renameWithRetry(from: string, to: string): void {
  if (process.platform !== "win32") return fs.renameSync(from, to);
  // Antivirus can briefly lock newly extracted files. Keep the swap synchronous and retry for at most 750 ms.
  const wait = new Int32Array(new SharedArrayBuffer(4));
  for (let delay = 50; ; delay *= 2) {
    try { return fs.renameSync(from, to); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (delay > 400 || (code !== "EPERM" && code !== "EACCES" && code !== "EBUSY")) throw error;
      Atomics.wait(wait, 0, 0, delay);
    }
  }
}

function cleanStaging(dir: string, log: Deps["log"]): void {
  try { fs.rmSync(dir, { recursive: true, force: true }); }
  catch (error) { log(`Warning: could not remove installer staging folder ${dir}: ${error}`); }
}

/** Installs src (the built panel/) into dest, signed when possible, and writes install.json for repo. */
export async function installPanel(src: string, dest: string, repo: string, env: NodeJS.ProcessEnv = process.env, deps: Deps = defaultDeps, signerSpec: ToolSpec | null = ZXPSIGNCMD[process.platform] ?? null): Promise<Result> {
  checkPanel(src);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  // Same filesystem as dest, so promotion and rollback are directory renames.
  const work = fs.mkdtempSync(path.join(path.dirname(dest), ".ae-motion-install-"));
  const candidate = path.join(work, "candidate"), previous = path.join(work, "previous");
  let result: Result;
  try {
    if (env.AE_MCP_SIGN_PANEL === "0") result = { signed: false, reason: "AE_MCP_SIGN_PANEL=0" };
    else {
      try {
        await installSigned(src, candidate, signerSpec, env, deps);
        result = { signed: true };
      } catch (e) {
        result = { signed: false, reason: String((e as { stderr?: string }).stderr || (e as Error).message || e).trim().split("\n")[0] };
      }
    }
    if (!result.signed) {
      fs.rmSync(candidate, { recursive: true, force: true });
      fs.cpSync(src, candidate, { recursive: true, dereference: true });
    }
    checkPanel(candidate);
    const state = stateDir(env);
    fs.mkdirSync(state, { recursive: true });
    const metadata = fs.mkdtempSync(path.join(state, ".install-"));
    try {
      const record = path.join(metadata, "install.json");
      fs.writeFileSync(record, JSON.stringify({ repo, path: env.PATH || "" }));
      if (fs.lstatSync(dest, { throwIfNoEntry: false })) renameWithRetry(dest, previous);
      let promoted = false;
      try {
        renameWithRetry(candidate, dest);
        promoted = true;
        checkPanel(dest);
        renameWithRetry(record, path.join(state, "install.json"));
      } catch (error) {
        if (promoted) renameWithRetry(dest, candidate);
        if (fs.lstatSync(previous, { throwIfNoEntry: false })) renameWithRetry(previous, dest);
        throw error;
      }
    } finally {
      cleanStaging(metadata, deps.log);
    }
  } catch (error) {
    // Never discard the old installation if the OS also refused rollback.
    if (fs.lstatSync(previous, { throwIfNoEntry: false })) {
      throw new Error("Installation failed; previous panel retained at " + previous, { cause: error });
    }
    cleanStaging(work, deps.log);
    throw error;
  }
  cleanStaging(work, deps.log);
  if (result.signed) deps.log("Panel installed and signed (self-signed on this computer).");
  else deps.log(`Panel installed unsigned (${result.reason}). It loads only where After Effects honours PlayerDebugMode, which the installer turns on; see docs/setup.md, Troubleshooting.`);
  return result;
}

async function main(): Promise<number> {
  const dest = process.argv[2];
  if (!dest) { console.error("usage: node scripts/install-panel.ts <extensions folder>/com.aemotion.mcp"); return 2; }
  const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  await installPanel(path.join(repo, "panel"), path.resolve(dest), repo);
  return 0;
}

if (isMain(import.meta)) process.exit(await main());
