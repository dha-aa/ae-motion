#!/usr/bin/env node
/**
 * Entry point: runs the AE Motion MCP server on stdio (normally launched by the MCP client).
 *
 *   MCP client --stdio--> this server <--WebSocket 127.0.0.1 + token-- UXP plugin in AE --> host commands
 *
 * See docs/architecture.md.
 */
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { WsBridge } from "./bridge.js";
import { createServer } from "./server.js";
import { checkForUpdates, runUpdate } from "./update.js";
import { usage } from "./usage.js";

const bridge = new WsBridge();
try {
  await bridge.start();
} catch (e) {
  // every bridged call then answers BRIDGE_DOWN; the server itself (guide, check_for_updates) still works
  process.stderr.write(`ae-motion: ${(e as Error).message}\n`);
}
// the plugin's Update button: this server runs scripts/update.ts and streams its output back to the panel
bridge.onUpdate = (send) => {
  void runUpdate((text) => send({ t: "update-log", text })).then((code) => send({ t: "update-done", code }));
};
const { server, renders } = createServer(bridge);

// Stop running aerender jobs when the client disconnects or the server is terminated.
let shuttingDown = false;
const shutdown = () => {
  if (shuttingDown) return;
  shuttingDown = true;
  renders.dispose();
  bridge.close(); // removes servers/<pid>.json, so the plugin stops reconnecting
  usage.flush(); // the last burst of calls, before the panel's meter loses this session
};
const shutdownAndExit = () => {
  shutdown();
  process.exit(0);
};
process.on("exit", shutdown);
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(sig, shutdownAndExit);
process.stdin.on("end", shutdownAndExit);

await server.connect(new StdioServerTransport());

// Look for a newer version in the background (at most once a day, cached; never blocks or fails a tool).
void checkForUpdates();
