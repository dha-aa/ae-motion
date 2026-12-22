# Architecture

## Overview

Three processes cooperate. The MCP server never touches After Effects directly; the UXP plugin in After Effects connects to it over a local WebSocket (a UXP plugin can't accept connections), and the server sends named commands over that connection. The plugin runs them through After Effects' UXP API.

```
┌────────────┐  stdio   ┌──────────────────────┐  WebSocket 127.0.0.1  ┌───────────────────────┐   call   ┌──────────────────────┐
│ MCP client │ ───────▶ │ MCP server (Node)    │ ◀──────────────────── │ UXP plugin            │ ───────▶ │ host commands        │
│ Claude …   │ ◀─────── │ src/  → dist/        │ ────────────────────▶ │ uxp/plugin/main.js    │ ◀─────── │ uxp/plugin/host.js   │
└────────────┘          └──────────────────────┘  token proved both    └───────────────────────┘   JSON   └──────────────────────┘
                          validates (zod), sandboxes paths,  ways        serial queue: one command          runs the command in one
                          runs aerender and the preview wait            at a time                          undo group, returns JSON
```

| Piece | Source | Runs in | Job |
|---|---|---|---|
| MCP server | `src/` (TypeScript, built to `dist/`) | Node 22.18+, launched by the MCP client | Tool schemas, validation, path sandbox, the bridge (`WsBridge`), render jobs, preview wait, updates |
| UXP plugin | `uxp/plugin/main.js`, `index.html`, `manifest.json` | After Effects' UXP runtime (27.1+) | Connects to every server, proves the token, serial command queue, status UI, token meter, Update button |
| Host commands | `host/` plus `uxp/host-prelude.js`, built to `uxp/plugin/host.js` | the plugin, through `require("aftereffects")` | The actual After Effects DOM work |

## Repository layout

```
src/                        MCP server (TypeScript)
  index.ts                  entry point: stdio transport, shutdown hooks
  server.ts                 createServer(): wires tools, resources, prompts to a bridge
  config.ts                 server name/version and every environment variable
  errors.ts                 ErrorCode, AeToolError, error normalisation
  bridge.ts                 Bridge interface + WsBridge (the UXP plugin connects to it)
  sandbox.ts                path allowlist for tool arguments
  resources.ts              ae://project, ae://selection
  guide.ts                  what the guide tool serves: tool map, topics, design rules
  prompts.ts                server instructions, motion-guide
  tools/
    registry.ts             ToolRegistry: tool() / bridged() helpers, result helpers
    schemas.ts              shared zod schemas (ids, colors, vectors, property paths)
    index.ts                registerAllTools()
    inspect.ts project.ts layers.ts timeline.ts masks.ts animate.ts scene3d.ts design.ts output.ts scripting.ts
  render/
    aerender.ts             find aerender; find the file it actually wrote
    manager.ts              RenderManager: background aerender jobs

host/                       TypeScript compiled to ES2022, one closure once built (with uxp/host-prelude.js)
  args.d.ts                 GENERATED: each command's argument types, from the server's tool schemas
  env.d.ts                  declarations: the command table, newer AE APIs, HostArgs
  core/                     shared helpers: util, lookup, describe, keys, rollback, shapes, timing, vector, scene3d, layout
  commands/                 C.<command> implementations, one file per tool group (mirrors src/tools/)
  dispatch.ts               dispatch(): parse, undo group, run, serialise errors

uxp/
  host-prelude.js           what ExtendScript provided as globals, from require("aftereffects") (top of host.js)
  plugin/                   the UXP plugin that gets installed into After Effects
    manifest.json           manifest v5: After Effects 27.1+, WebSocket to localhost 47700-47719, file access
    index.html, main.js     status UI, the bridge client, the command queue, the Update button
    sha256.js               SHA-256 for the handshake (UXP has no crypto.subtle)
    host.js                 GENERATED from uxp/host-prelude.js and host/ by scripts/build-host.ts (gitignored)
  probe/                    development only: a plugin that reports what the UXP API exposes

scripts/
  build-host.ts             wraps the compiled host/ in the UXP prelude: uxp/plugin/host.js (run by Node directly)
  host-args.ts              writes host/args.d.ts from tools/list
  install-plugin.ts         packages uxp/plugin as build/ae-motion-mcp.ccx, installs it with Adobe's plugin installer
  install.sh, install.ps1   build, check, install the plugin, register the server

test/                       runs without After Effects (see docs/development.md)
docs/                       this documentation
```

Each tool group has a matching pair: `src/tools/<group>.ts` declares the tools, `host/commands/<group>.ts` implements the commands with the same names.

## Request lifecycle

Take `set_keyframes`:

1. The client calls the tool over stdio. The MCP SDK validates the arguments against the zod schema in `src/tools/animate.ts`.
2. The registry has made every input schema strict (`deepStrict`), so unknown keys at any depth are rejected here. `ToolRegistry.bridged` then sandboxes any declared path arguments (`src/sandbox.ts`) and calls `bridge.run("set_keyframes", args)`.
3. `WsBridge` sends `{t: "cmd", id, cmd, args}` to the connected plugin (it waits up to 5 s for one to connect).
4. `uxp/plugin/main.js` queues the command behind any in-flight one (commands from every connected server share the queue), so After Effects runs exactly one command at a time. Before running it, the plugin tells the server it started.
5. The plugin calls `host.dispatch('<json>')` (`uxp/plugin/host.js`).
6. `dispatch` (in `host/dispatch.ts`) parses the JSON, opens an undo group unless the command is read-only, runs `C.set_keyframes(args)`, closes the undo group, and returns `{"ok":true,"result":...}` or `{"ok":false,"error":{...}}` as a string.
7. The plugin sends `{t: "result", id, out}`; the server returns it to the client as compact JSON text, with `isError` set on failure. Results over `CHARACTER_LIMIT` (25,000 characters, `src/config.ts`) are replaced by an error carrying the tool's `tooLargeHint`.

Tools with server-side logic use `ToolRegistry.tool` instead: `preview_frame` (bridge call, then waits for the PNG to finish writing), `render_start` / `render_status` / `render_cancel` (`src/render/`), and `run_jsx` (gated by `AE_MCP_ALLOW_JSX`).

## Wire protocol

**Servers folder** (`~/.ae-motion-mcp/servers/`, next to the bridge file `AE_MCP_BRIDGE_FILE` names): each MCP server listens on `127.0.0.1` and `::1` at the first free port from 47700 to 47719 (the plugin's manifest allows exactly those) and writes `<pid>.json`, mode 0600, removed when it exits (files of dead processes are removed by the next server):

```json
{ "port": 47700, "token": "<48 hex chars>", "pid": 12345, "version": "3.0.0" }
```

The plugin reads the folder every second and connects to `ws://localhost:<port>` for every server in it.

**Messages** (JSON text frames):

| From | Message | Meaning |
|---|---|---|
| server | `{t: "hello", server, version, nonce}` | sent on connect |
| plugin | `{t: "auth", proof, nonce, plugin: {version, ae_version, beta}}` | `proof = sha256(token + ":plugin:" + server nonce)`; a wrong proof closes the connection (4003) |
| server | `{t: "auth", proof}` | `sha256(token + ":server:" + plugin nonce)`; the plugin closes a server that gets it wrong and never runs its commands |
| server | `{t: "cmd", id, cmd, args}` | run a host command |
| plugin | `{t: "started", id}`, then `{t: "result", id, out}` | `out` is `{"ok": true, "result": ...}` or `{"ok": false, "error": {"code", "message", "hint"}}` |
| server | `{t: "cancel", id}` | timeout or client cancel: the plugin drops the command if it has not started |
| plugin | `{t: "update"}` | the Update button; the server answers `{t: "update-log", text}` lines and `{t: "update-done", code}` |

**Host commands** are every `C.<name>` in `host/commands/`. All bridged tools map 1:1 to a command of the same name. Three commands are not tools: `get_selection` (backs the `ae://selection` resource), `prepare_render` (saves the project and returns `project_path`, `comp_name`, `total_frames`, `aerender_dir`, `ae_beta` for `render_start`) and `review_text` (run before `review_motion`).

## Undo and failure semantics

- Each mutating command is wrapped in `app.beginUndoGroup("MCP: <cmd>")` / `endUndoGroup()`, so one tool call is one undo step. The read-only list is `READONLY` in `host/dispatch.ts`.
- Commands validate what they can before changing anything. What only After Effects can refuse is put back: a command changes attributes with `put`, properties after `keepProp`, and new layers or folders after `dropOnFail` / `onFail` (`host/core/rollback.ts`), and `host/dispatch.ts` runs those in reverse when the command throws, inside the same undo group. A failed call changes nothing.
- Errors raised with `fail(code, message, hint)` in the host keep their code. After Effects' own refusals become `AE_ERROR` with a hint for the common ones (`AE_HINTS` in `host/dispatch.ts`); anything else is an `AE_ERROR` with the first frame of its stack in the hint (a line of `uxp/plugin/host.js`; the `// ---- host/<file> ----` banners map it back to a source file).
- Transport problems never throw in the server: `WsBridge` returns `BRIDGE_DOWN` (no plugin connected within 5 s, or it disconnected during the call: the message says whether the command had started) or `TIMEOUT` (default 30 s). On a timeout or a client cancel the server sends `cancel`, and the plugin drops the command if it has not started (it yields to the event loop between commands, so a cancel that arrived while another command ran is seen first): a command that timed out while waiting never runs late. One already running can't be stopped and finishes. Since the plugin reports `started`, the error says exactly which of the two happened.

## Security model

- The server listens only on `127.0.0.1` / `::1`. Its random token lives in a file only the user can read and is never sent: both sides prove they hold it (a SHA-256 challenge each way), so another local program can neither drive After Effects through the plugin nor pose as it.
- Path arguments are resolved (following symlinks of the existing part) and must sit inside `AE_MCP_ALLOWED_DIRS` (default: home) or the temp folder. Only arguments a tool declares in `paths` are treated as paths. Everything else, such as effect match names, is forwarded unchanged.
- `run_jsx` evaluates arbitrary JavaScript against the UXP API (the manifest's `allowCodeGenerationFromStrings`) and is refused by the server unless `AE_MCP_ALLOW_JSX=1`.

## Rendering

`render_start` (`src/render/manager.ts`):

1. Sandboxes `output_path`; refuses an existing file without `overwrite`, and refuses a directory.
2. Calls the host's `prepare_render`, which saves the project (it must have been saved once) and reports the project path, comp name, frame count and whether After Effects (Beta) is the one running (UXP has no `app.path`, so the install folder is null).
3. Locates `aerender` (`src/render/aerender.ts`): `AE_AERENDER`, then the reported folder if any, then the standard install locations (newest release first, the Beta first when it runs).
4. Only now deletes the old output, then spawns `aerender -project … -comp … -output …` (plus `-RStemplate` / `-OMtemplate`).
5. Parses `PROGRESS: … (<frame>)` lines for percent and keeps a 40-line log.

Jobs are tracked in memory, finished jobs are pruned to the 30 most recent, and running jobs are killed when the server shuts down (`SIGINT`, `SIGTERM`, `SIGHUP`, or stdin closing). Because the output module picks the extension, `render_status` looks for the file actually written when the requested one is missing.

## Swapping the transport

Tools depend only on the `Bridge` interface in `src/bridge.ts`:

```ts
interface Bridge {
  run(command: string, args: Record<string, unknown>, timeoutMs?: number, signal?: AbortSignal): Promise<BridgeResult>;
}
```

`WsBridge` is the one in use; another transport needs a new `Bridge` passed to `createServer()` in `src/index.ts`, plus a way to call the host's `dispatch` on the After Effects side. No tool definitions change. ae-motion 2.x used a CEP panel with an HTTP bridge (`HttpBridge`); [future.md](future.md) has the move to UXP.
