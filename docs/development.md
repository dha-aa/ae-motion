# Development

The rules every change must meet (and why) are in [CONTRIBUTING.md](../CONTRIBUTING.md); this file is the how-to.

## Setup and commands

```bash
npm install
npm run build        # clean, then build uxp/plugin/host.js (from host/) and dist/ (from src/)
npm test             # build, then run every test in test/ (no After Effects needed)
npm run typecheck    # TypeScript 7 over src/, scripts/ + test/ (tsconfig.tools.json) and host/ (tsconfig.host.json)
npm start            # run the server on stdio (normally your MCP client launches it)
```

| Script | Does |
|---|---|
| `build:host` | `scripts/host-args.ts` (generate `host/args.d.ts` from the tool schemas), TypeScript 7 compiles `host/` to ES2022 in `build/host/`, then `scripts/build-host.ts` wraps it with `uxp/host-prelude.js` into `uxp/plugin/host.js` |
| `build:server` | TypeScript 7 compiles `src/` into `dist/` |
| `clean` | remove `dist/` and `build/` |

What a change needs before you can see it in After Effects:

| You changed | Then |
|---|---|
| `src/` | `npm run build`, restart the MCP server from your client |
| `host/` or `uxp/` | `npm run build`; a plugin loaded with **Load & Watch** in the UXP Developer Tool reloads by itself. For `host/`, `node .claude/skills/run-ae-motion/driver.ts reload-host` builds and puts the new `host.js` into the running plugin, Watch or not. An installed plugin: re-run the installer and restart After Effects |

`uxp/plugin/host.js` is generated and gitignored. Edit the files in `host/` (and `uxp/host-prelude.js`), never the generated file.

**Loading the plugin while developing.** Install the UXP Developer Tool (Creative Cloud app, All apps) and After Effects (Beta) 27.1 or later: the Developer Tool connects to the Beta only. In the Beta, turn on Settings > Scripting & Expressions > Enable UXP Developer Mode and restart it. In the Developer Tool, **Add Plugin** > `uxp/plugin/manifest.json`, then **Load & Watch**. Watch reloads the plugin when its files change, but a changed `manifest.json` (permissions, ports) needs **Unload**, then **Load**: until then the old permissions stay ("Permission denied to the url ... Manifest entry not found"). `uxp/probe/` is a development-only plugin and server (`node uxp/probe/server.ts`) for trying UXP API calls live.

**While developing, install with `bash scripts/install.sh` (or `.\scripts\install.ps1`), never `node scripts/update.ts`
or the panel's Update button.** Those install the newest release: they check out its tag and leave your branch (they
refuse only when you have uncommitted changes), so After Effects would run the release instead of your code.

## Which files are TypeScript, and why

| Files | Language | Why |
|---|---|---|
| `src/` | TypeScript, compiled by `tsc` (TypeScript 7) to `dist/` | The published entry point (`bin`, MCP client configs) is `dist/index.js`; `tsc` also type-checks. |
| `test/`, `scripts/`, `.claude/skills/run-ae-motion/driver.ts` | TypeScript, run directly by Node | Node 22.18+ strips types at load time, so there is no build step. Only erasable syntax is allowed (no `enum`, `namespace` or `constructor(public x)`), imports use the `.ts` extension, and type-only imports use `import type`; `tsconfig.tools.json` enforces this and type-checks them (`npm run typecheck`). The mock-DOM tests (`test/mock-*.test.ts`) are `// @ts-nocheck`: their After Effects fakes are deliberately loose. |
| `host/**/*.ts` | TypeScript, type-checked by TypeScript 7 (`tsconfig.host.json`) and compiled to ES2022 (`tsconfig.host-emit.json`) to `build/host/` | Runs in the UXP plugin. Checked against the After Effects 22.0 DOM declarations (`types-for-adobe`), the ES2022 library and the server's own tool schemas (`host/args.d.ts`), then wrapped with `uxp/host-prelude.js` into one `uxp/plugin/host.js` by `scripts/build-host.ts`. See below. |
| `uxp/host-prelude.js`, `uxp/plugin/*.js` | JavaScript | Loaded by After Effects' UXP runtime as they are, without a build step (the prelude goes to the top of `host.js`). Only Adobe's documented UXP API. |

### Host TypeScript (`host/*.ts`)

- **Build:** `npm run build:host` compiles with `tsconfig.host-emit.json` (to `build/host/`, gitignored) and then runs `scripts/build-host.ts`, which takes the compiled `.js` for every `.ts` entry in `MODULES` (without the `"use strict"` TypeScript adds to each).
- **Types:** the After Effects 22.0 DOM declarations from `types-for-adobe` (the UXP API has the same object model), read with `noResolve` so their ExtendScript library (an ES3 JavaScript with `File`, `Folder` and `$`) stays out; the standard library is ES2022. APIs added later, and the few the declarations miss, are declared in `host/env.d.ts` (optional when newer, so the feature check is enforced: `setTrackMatte`, `app.fonts`, `FontCapsOption`, `trackMatteLayer`; plus `Project.dirty` and the prelude's `pathExists`).
- **Arguments:** every command is `C.<tool> = function (a: Args["<tool>"])`. `host/args.d.ts` is generated from the server's tool schemas (`scripts/host-args.ts`, run by `npm run build`; `test/static-checks.ts` fails when it is stale), so a renamed or retyped argument breaks the host's type check instead of silently reading `undefined`. Commands the server calls with other arguments (`preview_frame`'s `output_path`, `prepare_render`) are typed in `HostArgs` in `host/env.d.ts`.
- **Narrowing:** `has(o, k)` is a type guard and `need(a, names)` an assertion function, so after `if (has(a, "time"))` `a.time` is a number, and a typo in a field name is a compile error. A check TypeScript can't follow (a boolean computed earlier) takes a `!`.
- **Property trees:** what `property("ADBE ...")` returns depends on the match name, so `host/env.d.ts` makes it `any`; give the variable the type the path leads to when it matters (`resolvePath<PropertyGroup>(l, path)`, `Prop` = `Property<any>`). Layers, comps, items, keys and every helper's parameters are strictly typed. `getLayer` returns `AVLayer`, the kind nearly every command needs; code that may meet a camera or light checks `instanceof` or reads through `safe()`.
- **One global scope:** files are scripts (no imports or exports), all wrapped in the same closure, so every top-level name is shared across `host/` and with the After Effects declarations. Interfaces with a colliding name **merge silently** (a `Bounds` interface merged with ScriptUI's): prefix type names (`LayerBounds`, `Affine`).
- **Casts:** cast an operand (`(l as AVLayer).threeDLayer`, `it as Pt2s`), not a whole expression: TypeScript keeps parentheses around a cast expression, and the code should read the same compiled.
- The type definitions are not perfect: they omit `Error.message` (the declarations only list `description`).
- **UXP differences** are handled once, in `uxp/host-prelude.js`: `app`, the classes and the enums come from `require("aftereffects")`, `KeyframeEase` influence is 0-1 in its constructor, `instanceof` matches only the exact class, `pathExists` checks files. Paths go to After Effects as strings (`filePath` in `host/core/util.ts` reads them back); `fs` has no synchronous `mkdir`, so the server creates folders. The full list is in [host/CLAUDE.md](../host/CLAUDE.md).

## Adding a tool

A tool has two halves with the same name: a schema on the server and a command in After Effects. As an example, a `set_layer_color` tool:

1. **Server**: register it in the matching `src/tools/<group>.ts`:

   ```ts
   r.bridged(
     "set_layer_color",
     "Set a layer's label color (0-16).",
     { layer_id: id("Layer"), label: Label },
   );
   ```

   - Use the shared schemas from `src/tools/schemas.ts` (`id`, `Color`, `V3`, `PropPath`, `Time`, ...); they describe themselves.
   - Give every other argument a short `.describe()`: a few words on its unit, default and meaning (`npm test` fails on an argument without one).
   - Any argument that is a filesystem path must be listed in `{ paths: ["..."] }`, so it is sandboxed and slash-normalised. Never list anything that isn't a path.
   - Set the annotations in the options: `readOnly: true` if it changes nothing; otherwise it defaults to destructive and non-idempotent, so pass `destructive: false` for purely additive tools and `idempotent: true` when repeating the call changes nothing more. Add a `tooLargeHint` if the result can get big. `title` is derived from the name.
   - Nested `z.object`s need nothing special: the registry makes every object strict (unknown keys rejected).
   - Use `r.tool(...)` instead only when the server must do real work (see `src/tools/output.ts`).
   - Write the description for the model: what the tool does, units, defaults, and what it refuses.

2. **Host**: add `C.set_layer_color` to the matching `host/commands/<group>.ts`:

   ```ts
   C.set_layer_color = function (a: Args["set_layer_color"]) {
     need(a, ["layer_id", "label"]);
     var l = getLayer(a.layer_id);
     if (a.label < 0 || a.label > 16) fail("BAD_ARGS", "label must be 0 to 16");
     l.label = a.label;
     return layerInfo(l);
   };
   ```

   - `Args["set_layer_color"]` appears once `npm run build` regenerates `host/args.d.ts` from step 1's schema.
   - Synchronous, documented UXP API only ([Host rules](#host-rules)). Validate before you change anything.
   - Raise errors with `fail(code, message, hint)`; give a hint that tells the model what to do next.
   - Return plain JSON (copy After Effects arrays with `copyArr`).
   - A call that fails must change nothing. Check the arguments first; for what only After Effects can refuse, change through `put` / `putOr`, call `keepProp` before touching a property, and `dropOnFail` / `onFail` after creating something (`host/core/rollback.ts`). Add the failing call to `test/mock-rollback.test.ts`.
   - If the command changes nothing undoable, add it to `READONLY` in `host/dispatch.ts`.
   - A new host file must be added to `MODULES` in `scripts/build-host.ts`. Top-level names must be unique across `host/`; the build fails on a duplicate.

3. **Tests**: bump `EXPECTED_TOOLS` in `test/static-checks.ts`, add the tool to `TOOL_MAP` in `src/guide.ts` (one line: what it is for, and what not, if it is easy to mix up with another; a test fails until every tool is there), and add an example call to its area's topic, and add logic tests to `test/mock-host.test.ts` or `test/mock-camera.test.ts` when the command has real logic.

4. **Docs**: add the tool to the table in `docs/tools.md` and to its area in the README's tool table (`npm test` fails until the README lists exactly the server's tools).

5. **Verify in real After Effects.** The mocks only model behavior already seen in AE. Note anything surprising under [After Effects quirks](#after-effects-quirks).

`npm test` fails if the server's tool list and the host's commands drift apart.

## Host rules

`host/` is TypeScript compiled to ES2022 and run by the UXP plugin's JavaScript engine, so modern syntax and library methods are fine. What to keep in mind:

- **Synchronous:** the plugin calls `dispatch` and sends what it returns, so no `async` / `await` or promises in commands. After Effects' UXP API is synchronous too (`saveFrameToPng` returns a DeferredCall whose `wait()` blocks).
- **Documented API only:** `require("aftereffects")` (through the prelude's globals) and the shared UXP modules; never Adobe's private `dva*` modules.
- **Paths are strings:** pass them to After Effects as they are; `pathExists` checks one; folders are created by the server.
- **One scope:** all files share the closure, so top-level names are unique across `host/` and `uxp/host-prelude.js`.
- The code written for ExtendScript (ae-motion 2.x) still declares `var`s at the top of functions and avoids ES5+ methods in places; new code doesn't have to.

## After Effects quirks

After Effects has behaviours that only live testing finds (setting `inPoint` moves `outPoint`, `app.path` is a Folder,
`aerender` picks its own file extension, and about 40 more). The code relies on every one of them. They are listed
in one place, [host/CLAUDE.md](../host/CLAUDE.md): read it before changing `host/` or a mock, and add a quirk you find
there, with a mock that models it and a live check.

## Releasing

1. On a branch: bump the version in `package.json` **and** in `uxp/plugin/manifest.json` (`npm test` fails if they differ; the build stamps it into `host.js` as its `version`), then `npm install --package-lock-only`.
2. Turn `## Unreleased` in `CHANGELOG.md` into `## X.Y.Z — date`.
3. `npm run typecheck && npm test`, then commit, push and open a PR.
4. Wait for CI to pass on every runner (`gh pr checks <n> --watch`), then merge. Pull requests run Linux and Windows; macOS runs on `main` after the merge (`gh run list --branch main`), and must pass before the next step.
5. Tag the merged `main` and push the tag (`git tag vX.Y.Z && git push origin vX.Y.Z`), create the GitHub release with the changelog section as notes (`gh release create`), and reinstall locally (`bash scripts/install.sh`). The tag is what installed servers detect (GitHub's tags API, at most once a day per user).

Use semantic versioning: a breaking change (a removed or renamed tool or argument, a higher Node requirement) bumps the major version.

## Tests

`npm test` runs `test/run-all.ts`, which runs each file below and fails if any fails. Run one directly with `node test/<file>` after `npm run build`.

| File | Checks |
|---|---|
| `static-checks.ts` | `uxp/plugin/host.js` is up to date and parses; one version in `package.json`, the plugin manifest and `host.js`; every schema is a `z.strictObject` and every argument has a description; `tools/list` matches the host commands; `host/args.d.ts` matches the schemas; `EXPECTED_TOOLS` |
| `mock-host.test.ts` | (every `mock-*` file loads the UXP `host.js` through `test/load-host.ts`, the fake DOM standing in for `require("aftereffects")`) Layer, timeline (split, delete/insert time, align to markers, trim comp), comp, marker, item and replace-source commands against a fake After Effects DOM |
| `mock-camera.test.ts` | Camera maths, moves, rigs, shake, look-at, 3D layers, lights, linking and 3D views against a fake DOM; effect dropdowns and parameter errors |
| `mock-shapes.test.ts` | Path values from shape specs, the ellipse vertex order, get_keyframes round trips, comp motion blur |
| `mock-design.test.ts` | Bounds and alignment maths (rotation, scale, parents, animated and separated position), anchor points, layer switches, solids, precompose leave-attributes, layer style and shape validation |
| `mock-rollback.test.ts` | A failing call of each kind leaves the whole fake project as it was; options that would do nothing are refused; reversed layers; presets go on the named layer; times past the comp's end |
| `mock-keyframes.test.ts` | `edit_keyframes`, `copy_animation`, `stagger` fidelity, separate dimensions, auto-orient; the fake property models the ease-switches-to-bezier and roving re-time behaviors |
| `mock-audio.test.ts` | The audio tools (`beat_markers`, `audio_react`, `find_sound_cues`, `add_sfx`, the `volume` alias) against a fake Convert Audio to Keyframes fed by synthesized drum tracks with known beat times: beats within one frame at 80-174 BPM, loud/quiet passages, silence, tempo, muting and work-area restore, marker replacement, the expression |
| `mock-motion.test.ts` | The motion tools (`animate`, `text_reveal`, `transition`, `review_motion`) against a fake DOM whose properties evaluate the expressions the tools write: springs overshoot once and land exactly, bounces never pass rest, reveal units stagger in order and finish at the reported end, transition bars all cover at the cut, the iris covers the corners, and every review rule |
| `aerender-discovery.test.ts` | `findAerender` against fake install layouts |
| `preview-image.test.ts` | Shrinking preview PNGs and tiling contact sheets (`src/render/image.ts`) |
| `render-check.test.ts` | The after-render check and delivery (`src/render/check.ts`: black, frozen and silent spans, loudness) against real ffmpeg on synthetic clips; skipped when ffmpeg is missing |
| `server.test.ts` | The built server end to end over stdio, with a fake plugin (`test/fake-plugin.ts`) and a fake `aerender`: render lifecycle (failed start keeps old output, jobs stop on disconnect, the real output file is reported), `preview_frame` waiting, path sandboxing, the `run_jsx` gate. Skipped on Windows (uses a bash script); the `guide` tool (its map names exactly the registered tools, every example call passes its tool's schema, `get_project` points to it until read) |
| `uxp-bridge.test.ts` | `WsBridge` against fake plugins: the handshake (a wrong token gets nothing), TIMEOUT wording (dropped or still running), BRIDGE_DOWN, the servers file; the plugin's SHA-256 |
| `uxp-plugin.test.ts` | The real `uxp/plugin/main.js` in a vm with a fake UXP, against `WsBridge` in a child process: connecting, a server that can't prove the token, a timed-out command dropped before it starts, the Update button; and swapping in another build's `host.js` (`test/compare/host-swap.ts`) |
| `update-script.test.ts`, `register.test.ts`, `check-script.test.ts` | `scripts/update.ts` against throwaway git repos; `scripts/register.ts` (the installers' Claude Desktop / Claude Code registration) with a throwaway HOME and a fake `claude`; `scripts/check.ts` (the install check) with a fake plugin |
| `docs.test.ts` | Links and `#section` links in the Markdown, docs sections named in messages, every `AE_*` variable documented in `docs/setup.md` |

CI (`.github/workflows/ci.yml`) runs `npm run typecheck` and `npm test` on macOS, Linux and Windows with Node 22 and 24.

A green `npm test` doesn't prove a change works in real After Effects: the mocks only know the behavior already seen there.

## Live tests

`npm test` runs against mock After Effects objects written by hand, so it can pass while real After Effects behaves differently (a new AE version, a quirk modelled wrong). `test/live/run.ts` checks the same behaviours against a real After Effects through the built server: layer timing, frame snapping, split, track mattes, parenting, precompose, insert_time, markers, keyframe easing kept on a move, springs (overshoot and exact landing), expressions under `get_keyframes`, text, effects, masks and shapes, alignment by bounds, camera direction, 3D, the motion tools, previews, `batch` and the error format.

```bash
npm run build && node test/live/run.ts --yes            # replaces the open project with a new, unsaved one
node test/live/run.ts --yes --only spring               # checks whose name contains "spring"
```

Each check gets its own comp. CI can't run them (no After Effects), so run them before a release and after any change to `host/` or `uxp/`; when a mock gets a new quirk, add a live check for it. `scripts/mcp-client.ts` is the small stdio MCP client they use.

## Is a change better?

It depends on what changed:

- **A bug fix:** a test that fails on the old code and passes on the new one (`CONTRIBUTING.md`).
- **Smaller or faster replies:** `test/compare/run.ts`. It runs about 35 calls on an older version and on this checkout, in the running After Effects and on the same project, and prints each reply's tokens, its time, and what fails now but worked before (exit code 1). No model, no cost, about a minute.
- **Tool descriptions, instructions or the guide:** only a model can show it. Run the evaluation below on both versions, more than once.

```bash
npm run build && node test/compare/run.ts --yes              # against the newest UXP release, or the last commit while there is none; replaces the open project
node test/compare/run.ts --yes --from HEAD~3 --only text     # another tag, branch or commit; calls whose name contains "text"
```

Token counts are the same every time, so any change in them is real. Times vary, so only differences of at least 30% and 40 ms are marked. More tokens can be right (a reply that now saves a second call): "reply changed" marks what to read, and both replies are saved in the folder it prints. The older version is built once in the temp folder; the plugin is left with this checkout's build. Both versions must be UXP builds: a CEP release (2.x) is refused, because its host script can't run in the plugin. When a tool gets a new use worth watching, add a call to `calls()`.

## Evaluation with a model

The tests check that the tools work; `test/eval/run.ts` checks that a model can use them. It builds a small fixed project in the running After Effects (`test/eval/fixture.ts`, no footage files), then runs Claude Code headless (`claude -p`, with only ae-motion's tools) once per task, with Claude Opus 5.6 (`--model` picks another):

- `test/eval/questions.xml`: 10 read-only questions about the project, each with one exact answer.
- `test/eval/builds.ts`: 6 small jobs in plain words, checked from what is in After Effects afterwards (bounds, values over time, pixels), whichever tools were used.

```bash
npm run build && node test/eval/run.ts --yes                 # replaces the open project; uses your Claude plan or API key
node test/eval/run.ts --yes --only price                     # tasks whose name contains "price"
```

The report (`report.md` in the folder it prints, next to each task's full transcript) lists the calls, tool errors and what the model says slowed it down. That is usually worth more than the score: a task that passes after 30 calls, or the same complaint in several tasks, points at a tool to improve. Results vary a little from run to run, so look at more than one before concluding that a change helped. Not part of `npm test`. It is for changes to descriptions, instructions or the guide, and before a big release: its score is close to full, so it shows little about other changes.

When you change the fixture, check the answers again, and that each job's check fails on the untouched comp and passes on a correct solution.

## Verification status

Checked by hand on macOS with After Effects 26.3: every tool has been run against a real project, including real `aerender` renders with `render_status` and `render_cancel`, Save As and in-place saves, `import_footage` and `apply_preset`. The 3D camera, light and 3D layer tools were checked live: lens and depth-of-field setup, every move type (directions confirmed from rendered pixels), easing, rig create and remove with the animation preserved, shake, look-at, path, `set_3d` and `set_light` including materials, shadows and keyframes. Linking, the null options and all eleven 3D views were checked live too.

Blend modes and adjustment layers were checked from preview pixels in After Effects 26.3: red over blue gives red (NORMAL), magenta (ADD, SCREEN, DIFFERENCE) and black (MULTIPLY); an adjustment layer with Invert turns the red cyan and leaves the empty background alone, and with `adjustment: false` it is a plain white solid (inverted to black). `test/live/run.ts` keeps checking both. `run_jsx` is checked live: refused (FORBIDDEN) when disabled, and when enabled it returns numbers, strings, arrays and plain objects as JSON, an After Effects object as its name, and a thrown error or a script that does not parse as AE_ERROR. Not exercised yet: the Windows installer, and After Effects before 26.3 (the `set_text` `ranges` UNSUPPORTED path is mock-tested only).

The repository restructure (the server split into `src/tools/`, the host script split into `host/`) was verified with `npm test`, an unchanged `tools/list`, and a function-by-function comparison of the generated `host.jsx` with the previous hand-written one; a live smoke test on After Effects 26.3 (macOS) then passed: get_project, create_comp, shape/text/camera layers, set_keyframes with easing, add_property (text animator and property), set_text, preview_frame, get_camera, precompose and a NOT_FOUND lookup. render_start was not rerun after the restructure.

On the `uxp-migration` branch the whole live suite passes, 35/35, in After Effects (Beta) 27.1 through the UXP plugin (macOS), the same suite 2.28.0 passed under CEP in After Effects 27.0, and 43/43 in 27.2 after `main` was merged in on 2026-12-22. The install through Adobe's plugin installer and the release After Effects 27.0 are not checked yet.
