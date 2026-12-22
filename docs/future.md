# Future development

Changes coming from outside ae-motion that will need work, and what we know about them so far. Re-check the dates and the sources before planning around them.

## UXP replaces CEP

ae-motion's After Effects side is a CEP panel (`panel/`) that runs ExtendScript (`host/`, built to `panel/host/host.jsx`) through `evalScript`. Adobe is replacing CEP with UXP (Unified Extensibility Platform): one modern JavaScript engine that runs both the plugin UI and the app scripting, with async calls into the app's API and Spectrum UI instead of a full embedded browser. There is no Node.js inside UXP; plugins use UXP's own file, network and storage APIs.

### Status in After Effects (checked 2026-10-10)

- UXP for After Effects is in beta. Adobe's [After Effects UXP page](https://developer.adobe.com/after-effects/uxp/) has an API reference for the application, project items, layers, properties, file sources, fonts, import options and settings, and says more documentation and samples will follow during the beta.
- After Effects was the last flagship app in line (Premiere Pro, then Media Encoder, then After Effects), so its UXP API is the least mature.

| When | What happens in After Effects |
|---|---|
| November 2026 | Target for the public beta of UXP plugins |
| December 2028 | CEP disabled by default (users can turn it back on); no new CEP submissions to the Marketplace |
| December 2029 | CEP no longer included in new After Effects versions |

Adobe guarantees at least two years between After Effects' UXP public beta and CEP's removal. ExtendScript scripts are not affected by the transition. Source: [Adobe's migration timeline (September 2026)](https://blog.developer.adobe.com/en/publish/2026/09/investing-in-the-future-of-creative-cloud-extensibility-uxp-comes-to-our-flagship-applications).

### What we found (checked 2026-12-02)

Work on the move happens on the `uxp-migration` branch and is not released until the whole move is done. The goal is no dependence on CEP or ExtendScript: the UXP version uses only Adobe's documented UXP API (`require("aftereffects")`, the shared UXP modules and manifest permissions), never the private `dva*` modules Adobe's own plugins use. `uxp/probe/` holds a development-only probe plugin and its server (`node uxp/probe/server.ts`) that reports what After Effects' UXP API exposes to a third-party plugin.

- **API.** `require("aftereffects")` gives `app` and the same object model as ExtendScript (`app.project`, `items.addComp`, `layers.addSolid/addText/addShape/addNull/addCamera/addLight`, `precompose`, `Property.setValueAtTime/setTemporalEaseAtKey/setSpatialTangentsAtKey/setRovingAtKey`, `expression`, `PropertyGroup.addProperty`, `setTrackMatte`, `replaceSource`, `saveFrameToPng`, the render queue). Calls are synchronous. Every member is "Min Version 27.0". Not seen in the reference: `splitLayer`, a layer `marker` shortcut (use `property("ADBE Marker")`), `toComp`, Convert Audio to Keyframes (probably a menu command through `findMenuCommandId` / `executeCommand`).
- **Adobe's own bridge.** AE 27.0 bundles an "AE MCP Bridge" UXP plugin (`com.adobe.dva.ae.mcp`, in the app's `Contents/UXP/plugins`). Its manifest is a working reference: host `"app": "aftereffects"`, `manifestVersion` 6, `network.domains` `["ws://localhost:*", "http://localhost:*"]`. Its code builds `new ae.KeyframeEase(speed, influence)` and `new ae.MarkerValue(...)` from the module, waits on `comp.saveFrameToPng(t, path).wait()`, maps `/tmp/` to `/private/tmp/`, and runs ExtendScript through `require("uxp").dvaaescripting.evalScriptOnNativeES(source)`. Whether a third-party plugin can reach `dvaaescripting` is what the probe checks.
- **No server in UXP.** Only client networking (fetch, XHR, WebSocket client) behind the manifest's `network.domains`; no listen API. No launching processes (`shell.openPath` / `openExternal` only) and no hybrid (native) plugins in After Effects.
- **Loading plugins in development.** UXP Developer Tool 2.4.0 "Supports After Effects Beta v27.1+": it does not connect to the release AE 27.0 ("No applications are connected to the service"). Use After Effects (Beta) 27.1+, with Settings > Scripting & Expressions > Enable UXP Developer Mode (requires restart). Permissions are read when the plugin is loaded: after changing the manifest, Unload then Load (the Developer Tool's automatic reload on file changes keeps the old permissions).

### Checked live in After Effects (Beta) 27.1 through the probe

- **Bridge.** A WebSocket client to `ws://localhost:47613` connects with `network.domains: "all"`. A list with wildcard ports (`ws://localhost:*`, which Adobe's own plugin uses) gave "Permission denied to the url ... Manifest entry not found" for WebSocket, fetch and XHR alike; an explicit `ws://localhost:47613` list is still to be checked after a clean Unload/Load. `fs` reads and writes anywhere in the home folder with `localFileSystem: "fullAccess"`; `os.tmpdir` does not exist.
- **No ExtendScript.** `uxp.dvaaescripting` and `uxp.dvascripting` are undefined for a third-party plugin (manifest without `host.dependencies`; with them is still to be checked). `globalThis.app` is undefined: `app` only comes from `require("aftereffects")`. The module also has every class, constructor and enum (`ae.KeyframeEase`, `ae.Shape`, `ae.MarkerValue`, `ae.ImportOptions`, `ae.BlendingMode.SCREEN`...); enum values are the same numbers as in ExtendScript.
- **Same object model.** Worked unchanged: `items.addComp`, `addSolid`, match-name paths (`property("ADBE Transform Group").property("ADBE Position")`) and the `layer.transform.opacity` shortcut, `setValueAtTime` / `valueAtTime`, `setTemporalEaseAtKey`, expressions (`expressionError` ""), `addText` and writing a changed TextDocument back with `setValue`, `sourceRectAtTime`, shape layer contents through `addProperty`, effects by match name, masks with `ae.Shape`, layer markers (`property("ADBE Marker")`) and comp markers (`markerProperty`), parenting to a null, `blendingMode`, `threeDLayer`, `duplicate`, `precompose`, `layerByID` / `itemByID`, undo groups. `findMenuCommandId("Convert Audio to Keyframes")` returns 4218.
- **Also checked.** Import with `new ae.ImportOptions(path)` or `.file = path` then `project.importFile` (paths are strings; `FootageItem.file` reads back a string). Cameras and lights (`addCamera`, `ADBE Camera Zoom`, `lightType = ae.LightType.SPOT`, `activeCamera`). Spatial tangents and roving (`setSpatialTangentsAtKey`, `setRovingAtKey`, the roving key's time moves as in ExtendScript). Convert Audio to Keyframes: select the audio layer, `executeCommand(findMenuCommandId(...))` (returns undefined) adds "Audio Amplitude" with three sliders keyed per frame. Splitting by `duplicate` plus in/out points. Render queue: `renderQueue.items.add(comp)`, `outputModule(1).file = path` (the extension follows the template: .mov became .mp4), `templates` lists output-module and render-settings templates. `project.save(path)`. `sourcePointToComp` takes `[x, y]` on a 2D layer.
- **Different.** `KeyframeEase` influence is 0-1 in UXP (`new ae.KeyframeEase(0, 0.75)` reads back 75; ExtendScript takes 75). `comp.saveFrameToPng(t, path)` returns a DeferredCall: `.wait()` blocks until the PNG is written (about 0.1 s for 1920x1080) and it also has `onComplete` / `onError`.
- **Size of the port.** ExtendScript-only code in `host/`: about 20 `File` / `Folder` uses (output, project, audio, animate, util), 10 constructors, about 30 enum references, 49 `app.` references, 3 `executeCommand` calls and one `$.`. The rest is the shared object model.

### What a move to UXP would touch

- **The bridge.** Today the panel is the HTTP server and the MCP server connects to it (`src/bridge.ts`, `panel/main.js`). A UXP plugin can only make outgoing connections, so the direction flips: the MCP server listens on 127.0.0.1 and the plugin connects to it over WebSocket. The plugin must check the server knows the token before it runs anything (another local process could take the port first).
- **The host.** Every command in `host/` would be ported from ES3 ExtendScript to the UXP After Effects API. Since the object model matches and calls stay synchronous, most of `host/` (already TypeScript) should carry over with a new build target: modern JavaScript, `app` from `require("aftereffects")`, constructors and enums from the module instead of globals, paths as strings instead of `File`. The ES3 rules, the `host.jsx` build and the `evalScript` string round trip go away.
- **The quirks.** Every After Effects quirk in `CLAUDE.md` and `docs/development.md` was found in ExtendScript. Each needs re-checking under UXP, and the mocks in `test/` re-modelling to match.
- **The panel.** The status UI, token meter and Update button move to UXP's HTML/Spectrum UI, and the Update button can't run `scripts/update.ts` and the installer the way the CEP panel's Node can.
- **Mostly unchanged.** The MCP server in `src/`: tool definitions, schemas, sandboxing, `batch`, rendering through `aerender` and the ffmpeg checks.

### Progress on `uxp-migration`

- **Working end to end** in After Effects (Beta) 27.1: MCP server <- WebSocket (`WsBridge`, `src/bridge.ts`) <- UXP plugin (`uxp/plugin/`) -> host commands. The live tests pass, 35/35 (`node test/live/run.ts --yes`), the same suite 2.28.0 passed under CEP in AE 27.0.
- **One host source.** `uxp/plugin/host.js` is the same compiled `host/` code as `panel/host/host.jsx`, wrapped by `uxp/host-prelude.js` (classes and enums from the module, `KeyframeEase` influence, `instanceof` across the class family, `File` / `Folder` over `fs`). The UXP quirks are in `host/CLAUDE.md`.
- **Better than CEP:** `preview_frame` waits for the PNG in After Effects (`DeferredCall.wait()`); a TIMEOUT says exactly whether the command started (the plugin reports it) and a queued one is dropped; render_start picks the running Beta's aerender; errors carry a stack.
- **Worse, Adobe's gap:** the mesh material can't be reached (an empty proxy in 27.1's UXP API): meshes are made, but colour and material are not set, and `add_layer` says so.

### Done since

- CEP removed: `panel/`, `HttpBridge`, the JSON polyfill; the build writes only `uxp/plugin/host.js`. The mock tests run the UXP `host.js` (`test/load-host.ts`) and model UXP's behaviour; `test/uxp-bridge.test.ts` and `test/uxp-plugin.test.ts` test the bridge and the real plugin.
- Installers: `scripts/install-plugin.ts` packages `build/ae-motion-mcp.ccx` and installs it with Adobe's Unified Plugin Installer Agent (`--install`; `--remove "AE Motion MCP"` uninstalls). No scripting setting or `PlayerDebugMode`.
- Update button: the plugin asks a connected server, which runs `scripts/update.ts` (`runUpdate`).
- The run-ae-motion skill driver, the docs and the CHANGELOG describe the UXP setup.

### Checked in the release After Effects 27.0 (2026-12-02)

- Adobe's plugin installer (Unified Plugin Installer Agent) accepts the unsigned `build/ae-motion-mcp.ccx` and lists "AE Motion MCP" as enabled for After Effects 27.0.
- But After Effects 27.0 does not load it: third-party UXP plugins are a beta feature there, "UXP Plugins and 3rd Party Developer Tools" (`$$$/AE/BetaFeature/UXPPlugins`, "Enables third-party developers to build UXP plugins with the aid of the UXP Developer Tool and Ae Scripting DOM"). It is on in After Effects (Beta) and off in the release, which then has no Window > UXP Plugins menu. So the UXP version can't replace CEP for users until a regular release turns it on; `install-plugin.ts` no longer removes the CEP panel.

### Release plan

The UXP version ships as 3.0.0 with the stable After Effects 27.1 release (the plugin's minimum is 27.1.0). Until then `uxp-migration` is held: no merge, no tag. Daily use stays on `main` (CEP) in After Effects 2027; UXP work is tested in After Effects (Beta).

Done on the branch since: `host/` is modern JavaScript (ES2022, TypeScript 7 only; no `File` / `Folder` / `$`, no ES3 lint), and the docs describe the host rules (synchronous, documented UXP API only). Checked: the live tests pass 39/39 in After Effects (Beta) 27.1 on it (35 from 2.28.0 plus detect_scenes, text layout, Essential Graphics and guides, proxies and clean_project), and CI passes on Windows, Linux and macOS (`gh workflow run CI --ref uxp-migration`).

### Checked in After Effects (Beta) 27.2 (2026-12-18)

- The live tests pass 39/39 in After Effects (Beta) 27.2 (27.2x6), and the smoke preview is right: nothing broke from 27.1.
- Adobe's three gaps are unchanged. The mesh material group (`ADBE3D Para Mat Parade`) is still an empty `MaterialAssignmentPropertyGroup` proxy (no `property()`, no match name), so `add_layer` still adds its note. `doSceneEditDetection(SceneEditDetectionMode.MARKERS)` on a three-shot clip returns `[]` and adds no markers. `exportAsMotionGraphicsTemplate` returns false and leaves an empty folder named like the file.
- The stable After Effects 2027 is now 27.0.1; whether it loads third-party UXP plugins (a Window > UXP Plugins menu) is still to be checked.

### Carried over from `main` (2026-12-22)

- Everything on `main` up to 2.28.2 and the work after it: smaller `get_project` / `get_comp` replies, `set_camera` / `set_light` / `set_3d` that change nothing when they fail, part styling kept on new text, hints on every error, the faster `find_effects`, and the evaluation and compare scripts. Left out: the CEP panel's own files.
- Adapted here: new text also keeps paragraph styling (a UXP-only feature), the hint check reads the source itself (no TypeScript 5.9 on this branch), and `test/compare/run.ts` swaps `host.js` inside the plugin instead of loading ExtendScript.
- Checked in After Effects (Beta) 27.2 (27.2x9): the live tests pass 42/42, and `test/compare/run.ts` against the branch before the merge shows nothing newly failing, 22% fewer tokens over its calls and `find_effects` in 8 ms instead of 6.3 s.
- Found there: new text takes the first character's styling but the last paragraph's layout, so every paragraph is laid out again (`carryStyles`).

### Next steps

1. When After Effects 27.1 is out: install with `bash scripts/install.sh` (Adobe's installer accepts the `.ccx`), check the panel under Window > UXP Plugins connects, that everything works with "Allow Scripts to Write Files and Access Network" off, and run the live tests there. Then release 3.0.0 (bump `package.json` and `uxp/plugin/manifest.json`).
2. The Windows installer: CI runs the tests on Windows (`gh workflow run CI --ref uxp-migration`), but the installer itself has not been run on Windows.
3. Re-check Adobe's gaps in each new After Effects (Beta): the mesh material, `exportAsMotionGraphicsTemplate` (then `essential_graphics` could export a `.mogrt`) and `doSceneEditDetection` (`detect_scenes` uses ffmpeg meanwhile).

CEP keeps working on `main` meanwhile; leave a margin before December 2028, when users would otherwise have to turn CEP back on themselves.
