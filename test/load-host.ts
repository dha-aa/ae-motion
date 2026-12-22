// Loads the host commands the UXP plugin runs (uxp/plugin/host.js: uxp/host-prelude.js plus the compiled host/) into a
// vm context of fake After Effects globals, as the mock tests' fake DOM. The UXP host reads app, the classes and the
// enums from require("aftereffects"): the context's own globals stand in for that module, and a fake fs answers the
// prelude's File / Folder (a path exists unless exists(path) says otherwise; by default, unless it contains "missing").
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

export const HOST_JS = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "uxp", "plugin", "host.js");
const SRC = fs.readFileSync(HOST_JS, "utf8");

export type Host = { dispatch(json: string): string; version: string };

/** Runs host.js in ctx (made a vm context if it is not one yet) and returns its { dispatch, version }; also ctx.AEM. */
export function loadHost(ctx: Record<string, any>, exists: (p: string) => boolean = (p) => !/missing/.test(p)): Host {
  const fakeFs = {
    lstatSync(p: string) {
      if (!exists(String(p))) throw Object.assign(new Error("ENOENT: " + p), { code: "ENOENT" });
      return { isFile: () => true, isDirectory: () => false };
    },
    readFileSync: (p: string) => fs.readFileSync(p, "utf8"), // test/compare/host-swap.ts reads another build's host.js
  };
  const mod = { exports: {} as Host };
  ctx.module = mod;
  ctx.require = (name: string) => {
    if (name === "aftereffects") return ctx;
    if (name === "fs") return fakeFs;
    throw new Error("require(" + name + ") in the mock host");
  };
  if (!vm.isContext(ctx)) vm.createContext(ctx);
  vm.runInContext(SRC, ctx, { filename: HOST_JS });
  ctx.AEM = mod.exports;
  return mod.exports;
}
