/**
 * JavaScript for run_jsx that makes the running plugin use another build's host.js.
 *
 * run_jsx is a direct eval inside host.js, so the file's own module and require are in scope. The plugin keeps the
 * object host.js exported and calls its dispatch for every command (uxp/plugin/main.js), so changing that object's
 * dispatch is enough. globalThis keeps the object, because a host loaded this way sees its own module instead.
 */
export function hostSwap(file: string): string {
  return `(function () {
  var plugin = globalThis.__aeMotionHost || (globalThis.__aeMotionHost = module.exports), other = { exports: {} };
  new Function("module", "require", uxpFs.readFileSync(${JSON.stringify(file)}, { encoding: "utf-8" }))(other, require);
  if (typeof other.exports.dispatch !== "function") throw new Error("not a host.js");
  plugin.dispatch = other.exports.dispatch; plugin.version = other.exports.version;
  return "loaded " + plugin.version;
})()`;
}
