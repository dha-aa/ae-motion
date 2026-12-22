// Node normally resolves symlinks in import.meta.filename, but preserves them in argv[1].
import fs from "node:fs";

export function isMain(meta: ImportMeta): boolean {
  if (typeof meta.main === "boolean") return meta.main;
  // Some supported Node versions predate import.meta.main.
  const entry = process.argv[1];
  return !!entry && fs.existsSync(entry) && fs.realpathSync(entry) === fs.realpathSync(meta.filename);
}
