// Packages the UXP plugin (uxp/plugin, with the generated host.js) as build/ae-motion-mcp.ccx and, with --install,
// installs it with Adobe's Unified Plugin Installer Agent (the documented command-line install of a .ccx; double-
// clicking the .ccx does the same through Creative Cloud). The CEP panel of ae-motion 2.x is left alone: After Effects
// 27.0 loads third-party UXP plugins only with its beta feature "UXP Plugins and 3rd Party Developer Tools" on (it is
// on in After Effects (Beta), off in the release), so the CEP panel stays until a release loads the plugin.
// The installers (install.sh / install.ps1) run it after the build.
//
//   node scripts/install-plugin.ts [--install]
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const PLUGIN_DIR = path.join(ROOT, "uxp", "plugin");
export const CCX = path.join(ROOT, "build", "ae-motion-mcp.ccx");

/** Every file under dir, as paths relative to it with forward slashes, sorted. */
function filesIn(dir: string, rel = ""): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.name.startsWith(".")) continue;
    if (e.isDirectory()) out.push(...filesIn(dir, r));
    else if (e.isFile()) out.push(r);
  }
  return out.sort();
}

/** A zip archive (deflate) of the files under dir: what a .ccx is, with manifest.json at its root. */
export function zipDir(dir: string): Buffer {
  const locals: Buffer[] = [], centrals: Buffer[] = [];
  let offset = 0;
  for (const rel of filesIn(dir)) {
    const data = fs.readFileSync(path.join(dir, rel));
    const packed = zlib.deflateRawSync(data);
    const name = Buffer.from(rel, "utf8");
    const crc = zlib.crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6); local.writeUInt16LE(8, 8);
    local.writeUInt32LE(0, 10); local.writeUInt32LE(crc, 14); local.writeUInt32LE(packed.length, 18); local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26); local.writeUInt16LE(0, 28);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10); central.writeUInt32LE(0, 12); central.writeUInt32LE(crc, 16); central.writeUInt32LE(packed.length, 20);
    central.writeUInt32LE(data.length, 24); central.writeUInt16LE(name.length, 28); central.writeUInt32LE(offset, 42);
    locals.push(local, name, packed);
    centrals.push(central, name);
    offset += local.length + name.length + packed.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(centrals.length / 2, 8); end.writeUInt16LE(centrals.length / 2, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

/** Adobe's Unified Plugin Installer Agent, where Creative Cloud installs it, or null. */
export function installerAgent(platform: string = process.platform): string | null {
  const p = platform === "darwin"
    ? "/Library/Application Support/Adobe/Adobe Desktop Common/RemoteComponents/UPI/UnifiedPluginInstallerAgent/UnifiedPluginInstallerAgent.app/Contents/MacOS/UnifiedPluginInstallerAgent"
    : platform === "win32"
      ? path.join(process.env["CommonProgramFiles"] || "C:\\Program Files\\Common Files", "Adobe", "Adobe Desktop Common", "RemoteComponents", "UPI", "UnifiedPluginInstallerAgent", "UnifiedPluginInstallerAgent.exe")
      : "";
  return p && fs.existsSync(p) ? p : null;
}

/** The CEP panel folder of ae-motion 2.x (the UXP plugin will replace it; it is not removed yet). */
export function cepPanelDir(platform: string = process.platform, home: string = os.homedir()): string | null {
  if (platform === "darwin") return path.join(home, "Library", "Application Support", "Adobe", "CEP", "extensions", "com.aemotion.mcp");
  if (platform === "win32") return path.join(process.env.APPDATA || path.join(home, "AppData", "Roaming"), "Adobe", "CEP", "extensions", "com.aemotion.mcp");
  return null;
}

function main(): number {
  if (!fs.existsSync(path.join(PLUGIN_DIR, "host.js"))) { console.error("uxp/plugin/host.js is missing: run `npm run build` first."); return 1; }
  const version = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, "manifest.json"), "utf8")).version;
  fs.mkdirSync(path.dirname(CCX), { recursive: true });
  fs.writeFileSync(CCX, zipDir(PLUGIN_DIR));
  console.log(`Packaged the After Effects plugin v${version}: ${path.relative(ROOT, CCX)}`);
  if (!process.argv.includes("--install")) return 0;

  const agent = installerAgent();
  if (!agent) {
    console.error(`Adobe's plugin installer was not found (it comes with the Creative Cloud app). Install the plugin by double-clicking ${CCX}.`);
    return 1;
  }
  const r = spawnSync(agent, ["--install", CCX], { encoding: "utf8" });
  const out = `${r.stdout ?? ""}${r.stderr ?? ""}`.trim();
  if (r.error || r.status !== 0) {
    console.error(`Adobe's plugin installer failed${r.status !== null ? ` (exit ${r.status})` : ""}: ${r.error?.message ?? out}`);
    console.error(`Install it by double-clicking ${CCX} instead.`);
    return 1;
  }
  if (out) console.log(out);
  console.log(`Installed the After Effects plugin v${version}.`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) process.exitCode = main();
