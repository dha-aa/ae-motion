// Checks an ae-motion install and names the step still missing. Without --ae: the built server starts and lists its
// tools (the installers run this, so a broken build fails the install instead of the first tool call). With --ae, also
// After Effects: the UXP plugin connects to the server and answers (get_project).
//
//   node scripts/check.ts [--ae]
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { startClient } from "./mcp-client.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function main(): Promise<number> {
  const version = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).version;
  let client;
  try {
    client = await startClient();
    console.log(`Server: starts and lists ${(await client.tools()).length} tools (v${version}).`);
  } catch (e) {
    console.error(`Server: does not start (${(e as Error).message}). Re-run the installer and read its build output.`);
    client?.close();
    return 1;
  }
  if (!process.argv.includes("--ae")) { client.close(); return 0; }

  const r = await client.call("get_project", { limit: 1 });
  client.close();
  if (r.isError) {
    const err = r.value?.error ?? {};
    console.log(`Panel: not reachable (${err.message ?? r.value}). ${err.hint ?? ""}`.trim());
    return 1;
  }
  console.log(`Panel: connected to After Effects ${r.value.ae_version}, project ${r.value.project_path ?? "(unsaved)"}.`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) process.exitCode = await main();
