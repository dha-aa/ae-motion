// Static checks (run after `npm run build`):
//  1. panel/host/host.jsx is up to date with host/ and parses.
//  2. host/ sources use only ES3 syntax (ExtendScript has no ES5+ syntax or array/string helpers).
//  3. The server's tools/list matches the host commands: every bridged tool has a C.<name> and vice versa, and
//     host/args.d.ts (the commands' argument types) is generated from its current schemas.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn, execFileSync } from "node:child_process";
import type { Tool } from "@modelcontextprotocol/server";
import { buildHost, emittedPath, HOST_OUT, HOST_SOURCES } from "../scripts/build-host.ts";
import { ARGS_OUT, argsFile, SERVER_ONLY, writeIfChanged } from "../scripts/host-args.ts";
import { Ajv2020 } from "ajv/dist/2020.js";
import ts from "typescript-es5";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");


const EXPECTED_TOOLS = 79; // update when adding or removing a tool

const SERVER_ONLY_TOOLS = SERVER_ONLY; // implemented in the server, no host command (scripts/host-args.ts)
const HOST_ONLY_COMMANDS = new Set(["get_selection", "prepare_render", "review_text"]); // used by a resource / render_start / review_motion, not tools

let bad = 0;
const report = (ok: boolean, msg: string): void => { console.log((ok ? "PASS  " : "FAIL  ") + msg); if (!ok) bad++; };

// 1. built file is current and parses
const host = fs.readFileSync(HOST_OUT, "utf8");
report(host === buildHost(), "panel/host/host.jsx is up to date with host/ (run `npm run build`)");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "ae-motion-static-"));
const checkFile = path.join(TMP, "host_check.js");
fs.writeFileSync(checkFile, host);
try { execFileSync(process.execPath, ["--check", checkFile]); report(true, "host.jsx parses"); } catch (e) { report(false, "host.jsx syntax: " + (e instanceof Error ? e.message : String(e))); }
fs.rmSync(TMP, { recursive: true, force: true });

// 1a. every object schema in src/ rejects unknown keys (a typo like `colour` must fail, not be dropped silently)
const plainObjects: string[] = [];
for (const f of fs.readdirSync(path.join(ROOT, "src"), { recursive: true }) as string[]) {
  if (!f.endsWith(".ts")) continue;
  // over the whole file, not line by line: "z" and ".object(" on two lines hid add_layer's options from this check
  const text = fs.readFileSync(path.join(ROOT, "src", f), "utf8");
  for (const m of text.matchAll(/\bz\s*\.\s*(object|looseObject)\(/g)) plainObjects.push(`src/${f}:${text.slice(0, m.index).split("\n").length}`);
}
report(!plainObjects.length, "schemas use z.strictObject, never z.object" + (plainObjects.length ? ": " + plainObjects.join(", ") : ""));

// 1a2. an error that is not about a wrong value says what to do next: a BAD_ARGS message can list the valid values
// itself, but "expression failed" or "not found" alone leaves the model stuck
const hintless: string[] = [];
for (const dir of ["host", "src"]) for (const f of fs.readdirSync(path.join(ROOT, dir), { recursive: true }) as string[]) {
  if (!f.endsWith(".ts") || f.endsWith(".d.ts")) continue;
  const src = ts.createSourceFile(f, fs.readFileSync(path.join(ROOT, dir, f), "utf8"), ts.ScriptTarget.Latest, true);
  const visit = (n: ts.Node): void => {
    if ((ts.isCallExpression(n) || ts.isNewExpression(n)) && /^(fail|AeToolError)$/.test(n.expression.getText(src))) {
      const [code, , hint] = n.arguments ?? [];
      if (code && ts.isStringLiteral(code) && /^(AE_ERROR|UNSUPPORTED|NOT_FOUND)$/.test(code.text) && !hint) hintless.push(`${dir}/${f}:${src.getLineAndCharacterOfPosition(n.getStart(src)).line + 1}`);
    }
    ts.forEachChild(n, visit);
  };
  visit(src);
}
report(!hintless.length, "every AE_ERROR, UNSUPPORTED and NOT_FOUND error has a hint" + (hintless.length ? ": " + hintless.join(", ") : ""));

// 1b. one version everywhere: package.json, the panel manifest and the host stamp
const pkgVersion: string = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).version;
const manifest = fs.readFileSync(path.join(ROOT, "panel", "CSXS", "manifest.xml"), "utf8");
const manifestVersions = [...manifest.matchAll(/(?:ExtensionBundleVersion|Extension Id="[^"]+" Version)="([^"]+)"/g)].map((m) => m[1]);
report(manifestVersions.length === 2 && manifestVersions.every((v) => v === pkgVersion), `panel manifest versions match package.json ${pkgVersion} (found ${manifestVersions.join(", ")})`);
report(host.includes(`version: ${JSON.stringify(pkgVersion)}`), `host.jsx is stamped with version ${pkgVersion}`);

// 2. ES3 lint, per emitted file (host/*.jsx as written, host/*.ts as compiled by tsc into build/host/)
const banned: [RegExp, string][] = [
  [/=>/, "arrow function"], [/\blet\s/, "let"], [/\bconst\s/, "const"], [/`/, "template literal"],
  [/\.(forEach|map|filter|reduce|some|every)\(/, "ES5 array method"],
  [/Object\.keys|Array\.isArray|\.trim\(\)|\.includes\(|\.startsWith\(|\.endsWith\(|\.padStart\(|\.repeat\(/, "ES5+/ES6 helper"],
  [/\.\.\./, "spread"], [/[\u2028\u2029]/, "raw line/paragraph separator (use \\u2028 / \\u2029)"],
  // ES3 reserves Java's words: a variable named one of them stops After Effects loading host.jsx at all
  [/(?:\bvar\s+|,\s*|\(\s*)(?:abstract|boolean|byte|char|double|final|float|goto|int|long|native|short|synchronized|throws|transient|volatile)\s*(?:=|,|;|\))/, "ES3 reserved word as a name"],
];
let lintHits = 0;
const indexOfUses: string[] = [];
for (const rel of HOST_SOURCES) {
  const file = path.relative(ROOT, emittedPath(rel));
  fs.readFileSync(emittedPath(rel), "utf8").split("\n").forEach((ln, i) => {
    for (const [re, what] of banned) if (re.test(ln)) { console.log(`      ${file}:${i + 1}: ${what}: ${ln.trim().slice(0, 100)}`); lintHits++; }
    if (/\.indexOf\(/.test(ln)) indexOfUses.push(`${file}:${i + 1}: ${ln.trim().slice(0, 100)}`);
  });
}
report(lintHits === 0, `ES3 lint (${lintHits} hits)`);
// Array.prototype.indexOf is missing in ExtendScript; list every use so string-only use can be confirmed by eye.
console.log("      indexOf uses (must all be on strings):");
for (const u of indexOfUses) console.log("        " + u);

// 3. tool/command cross-check via a real tools/list
const srv = spawn(process.execPath, [path.join(ROOT, "dist", "index.js")], { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, AE_MCP_UPDATE_CHECK: "0", AE_MCP_TOOLSETS: "all" } });
let out = "";
srv.stdout.on("data", (d) => (out += d));
const send = (o: object): boolean => srv.stdin.write(JSON.stringify(o) + "\n");
send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "t", version: "0" } } });
send({ jsonrpc: "2.0", method: "notifications/initialized" });
send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
await new Promise((r) => setTimeout(r, 1500));
srv.stdin.end();
const msgs = out.split("\n").filter(Boolean).map((l) => JSON.parse(l));
const tools: Tool[] = msgs.find((m: { id?: number }) => m.id === 2).result.tools;
const instructions: string = msgs.find((m: { id?: number }) => m.id === 1).result.instructions ?? "";
report(/run_jsx is a last resort/.test(instructions), "server instructions tell clients run_jsx is a last resort");
report(/^LAST RESORT/.test(tools.find((t) => t.name === "run_jsx")?.description ?? ""), "run_jsx's description starts with LAST RESORT");
const names = tools.map((t) => t.name);
report(names.length === EXPECTED_TOOLS, `tools/list returns ${names.length} tools (expected ${EXPECTED_TOOLS})`);
const cmds = new Set([...host.matchAll(/C\.(\w+) = function/g)].map((m) => m[1]));
const missing = names.filter((n) => !SERVER_ONLY_TOOLS.has(n) && !cmds.has(n));
report(missing.length === 0, `every bridged tool has a host command${missing.length ? " (missing: " + missing.join(", ") + ")" : ""}`);
const extra = [...cmds].filter((c) => !names.includes(c) && !HOST_ONLY_COMMANDS.has(c));
report(extra.length === 0, `no host commands without a tool${extra.length ? " (" + extra.join(", ") + ")" : ""}`);
const badSchema = tools.filter((t) => !t.inputSchema || t.inputSchema.type !== "object").map((t) => t.name);
report(badSchema.length === 0, "all tools have object input schemas");
const ANNOTATIONS: string[] = ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"];
const unannotated = tools.filter((t) => !t.title || !t.annotations || ANNOTATIONS.some((k) => typeof (t.annotations as Record<string, unknown>)[k] !== "boolean")).map((t) => t.name);
report(unannotated.length === 0, `every tool has a title and all four annotations${unannotated.length ? " (" + unannotated.join(", ") + ")" : ""}`);
// every argument says what it is (a short .describe(), or one from a shared schema in src/tools/schemas.ts)
const undescribed = tools.flatMap((t) => Object.entries((t.inputSchema.properties ?? {}) as Record<string, { description?: string }>).filter(([, s]) => !s.description).map(([k]) => `${t.name}.${k}`));
report(undescribed.length === 0, `every tool argument has a description${undescribed.length ? " (" + undescribed.join(", ") + ")" : ""}`);
const loose = tools.filter((t) => t.inputSchema.additionalProperties !== false).map((t) => t.name);
report(loose.length === 0, `every input schema rejects unknown keys${loose.length ? " (" + loose.join(", ") + ")" : ""}`);
// the host's argument types (host/args.d.ts) are generated from these schemas: a stale file type-checks the host
// against arguments the server no longer sends
report(fs.readFileSync(ARGS_OUT, "utf8").replace(/\r\n/g, "\n") === argsFile(tools as Parameters<typeof argsFile>[0], SERVER_ONLY), "host/args.d.ts matches the tool schemas (run `npm run build`)");
// the build leaves a CRLF checkout of args.d.ts alone when only line endings differ (git would list it as changed and
// scripts/update.ts would refuse to update); a real change is still written
{
  const f = path.join(os.tmpdir(), `ae-motion-args-${process.pid}.d.ts`);
  fs.writeFileSync(f, "a\r\nb\r\n");
  const kept = !writeIfChanged(f, "a\nb\n") && fs.readFileSync(f, "utf8") === "a\r\nb\r\n";
  const changed = writeIfChanged(f, "a\nc\n") && fs.readFileSync(f, "utf8") === "a\nc\n";
  fs.rmSync(f, { force: true });
  report(kept && changed, "the build rewrites host/args.d.ts only when its content changes, not for CRLF line endings");
}
const listSize = JSON.stringify(tools).length;
console.log(`      tools/list is ${listSize} chars (no hard limit; printed so growth stays visible)`);
// Clients read the schemas as JSON Schema 2020-12 (there is no $schema header), and the Claude API refuses a tool
// whose schema does not compile: it did for add_layer / set_layer / set_text in 2.1.0-2.4.0 (draft-07 tuple `items`).
const ajv = new Ajv2020({ strict: true, strictTypes: false, allowUnionTypes: true });
const invalid = tools.flatMap((t) => { try { ajv.compile(t.inputSchema); return []; } catch (e) { return [`${t.name}: ${(e as Error).message}`]; } });
report(invalid.length === 0, `every input schema compiles as JSON Schema 2020-12 (strict)${invalid.length ? "\n      " + invalid.join("\n      ") : ""}`);
const withDialect = tools.filter((t) => "$schema" in t.inputSchema).map((t) => t.name);
report(withDialect.length === 0, `no input schema carries a $schema header${withDialect.length ? " (" + withDialect.join(", ") + ")" : ""}`);
console.log("      tools: " + names.join(", "));
process.exit(bad ? 1 : 0);
