/**
 * Server identity and every environment variable the server reads, in one place.
 *
 * Variables are read on each call rather than cached, so a test (or a long-running server) sees the
 * current environment.
 */
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const pkg = createRequire(import.meta.url)("../package.json") as { name: string; version: string; repository?: { url?: string } };

export const SERVER_NAME: string = pkg.name;
export const SERVER_VERSION: string = pkg.version;
/** The folder the server was installed from (the git checkout scripts/update.ts updates). */
export const REPO_ROOT: string = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
/** "owner/name" of the GitHub repository, from package.json repository.url. */
export const REPO_SLUG: string = /github\.com[/:]([^/]+\/[^/.]+)/.exec(pkg.repository?.url ?? "")?.[1] ?? "dha-aa/ae-motion";

/** Its folder holds servers/<pid>.json (WsBridge), usage/ and update.json; the plugin reads ~/.ae-motion-mcp. Override: AE_MCP_BRIDGE_FILE (tests). */
export function bridgeFile(): string {
  return process.env.AE_MCP_BRIDGE_FILE || path.join(os.homedir(), ".ae-motion-mcp", "bridge.json");
}

/** Folders tools may read and write. AE_MCP_ALLOWED_DIRS (OS path delimiter separated), default the home folder. The temp folder is always added by the sandbox. */
export function allowedDirs(): string[] {
  const env = process.env.AE_MCP_ALLOWED_DIRS;
  return env ? env.split(path.delimiter).filter(Boolean) : [os.homedir()];
}

/** run_jsx is off unless AE_MCP_ALLOW_JSX=1. */
export function jsxEnabled(): boolean {
  return process.env.AE_MCP_ALLOW_JSX === "1";
}

/** The update check runs unless AE_MCP_UPDATE_CHECK=0. */
export function updateCheckEnabled(): boolean {
  return process.env.AE_MCP_UPDATE_CHECK !== "0";
}

/** Where version tags are listed (GitHub's tags API). AE_MCP_UPDATE_URL overrides it (tests, mirrors). */
export function updateTagsUrl(): string {
  return process.env.AE_MCP_UPDATE_URL || `https://api.github.com/repos/${REPO_SLUG}/tags?per_page=100`;
}

/** Explicit path to the aerender executable (AE_AERENDER), if set. */
export function aerenderOverride(): string | undefined {
  return process.env.AE_AERENDER || undefined;
}

/** Tool groups (src/tools/<group>.ts). */
export const TOOLSETS = ["inspect", "project", "layers", "timeline", "masks", "animate", "motion", "scene3d", "design", "output", "audio", "scripting", "meta"] as const;
export type Toolset = (typeof TOOLSETS)[number];
/** Groups that are always registered, whatever AE_MCP_TOOLSETS says. */
export const ALWAYS_ON: readonly Toolset[] = ["inspect", "meta"];

/** The groups "core" (the default) loads, besides ALWAYS_ON: what nearly every build uses. */
export const CORE: readonly Toolset[] = ["project", "layers", "animate", "motion", "output"];

/**
 * Which tool groups to register at startup (AE_MCP_TOOLSETS, comma separated; default: core, "all" for every group).
 * The tool list goes to the model on every request: core is 48 tools (47 and load_tools) instead of 82, about 8k tokens less each time.
 * The other groups are named in the instructions and load_tools, and a batch step that names one of their tools
 * loads its group first. inspect and meta are always on.
 */
/** Whether AE_MCP_TOOLSETS picks the groups (otherwise the client decides: Claude Code all, others core). */
export function toolsetsChosen(): boolean {
  return Boolean(process.env.AE_MCP_TOOLSETS?.trim());
}

export function enabledToolsets(): Set<Toolset> {
  const env = process.env.AE_MCP_TOOLSETS?.trim().toLowerCase() || "core";
  if (env === "all") return new Set(TOOLSETS);
  const out = new Set<Toolset>(ALWAYS_ON);
  for (const raw of env.split(",").map((s) => s.trim()).filter(Boolean)) {
    if (raw === "core") for (const g of CORE) out.add(g);
    else if (raw === "all") for (const g of TOOLSETS) out.add(g);
    else if ((TOOLSETS as readonly string[]).includes(raw)) out.add(raw as Toolset);
    else process.stderr.write(`ae-motion-mcp: unknown toolset "${raw}" in AE_MCP_TOOLSETS (known: core, ${TOOLSETS.join(", ")})\n`);
  }
  return out;
}

/** Largest tool response (text characters) returned to the client; bigger ones become an error with a hint (a mutating tool: a note that the call ran). */
export const CHARACTER_LIMIT = 25_000;

/** Bridge timeouts in milliseconds. */
export const TIMEOUTS = {
  /** Default for a bridged command. */
  command: 30_000,
  /** preview_frame: rendering one heavy frame can take a while. */
  preview: 60_000,
  /** How long preview_frame waits for After Effects to finish writing the PNG (heavy 3D frames with depth of field and motion blur took over 10 s). */
  previewFile: 45_000,
} as const;
