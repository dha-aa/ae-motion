// Preview frames, render preparation and the run_jsx escape hatch. (src/tools/output.ts, src/tools/scripting.ts)

// The server waits for the PNG afterwards: saveFrameToPng can return before the file is fully written.
C.preview_frame = function (a: HostArgs["preview_frame"]) {
  need(a, ["comp_id", "time", "output_path"]);
  // the server creates the output folder (UXP's fs has no synchronous mkdir)
  var comp = getComp(a.comp_id), rf, want, raise, out: Obj, scene, dc: any, at: number;
  if (typeof comp.saveFrameToPng !== "function") fail("UNSUPPORTED", "comp.saveFrameToPng is not available in this After Effects version", "Update After Effects");
  // the comp's end is not a frame: show the last one (a time further on would come back blank or as that frame)
  if (a.time > comp.duration + EPS) fail("BAD_ARGS", "time " + a.time + " s is past the comp's end (" + comp.duration + " s)", "Pass times from 0 to " + comp.duration);
  at = Math.min(a.time, comp.duration - comp.frameDuration);
  try { comp.openInViewer(); } catch (e) {}
  // saveFrameToPng renders at the comp's resolution factor, which After Effects itself lowers on heavy comps (text
  // then looks broken once scaled up). Only then is the factor raised, to the coarsest one (up to 1/4) that still
  // renders at least max_edge px on the long side, so nothing is upscaled. A comp at a finer factor (full resolution,
  // the usual case) is rendered as it is and shrunk by the server. Lowering the factor to render faster was 3-8 times
  // quicker, but setting the factor and setting it back are two undo steps (an undo group does not hold them, and
  // undoing them by script is unsafe: After Effects can run an Undo late, after the next edit), so every previewed
  // frame pushed two steps and the next Undo changed the resolution instead of taking back the last edit (verified in
  // AE 26.5). The factor is read when the call is made, so it can be put back right away.
  want = a.max_edge ? Math.max(1, Math.min(4, Math.floor(Math.max(comp.width, comp.height) / a.max_edge))) : 1;
  rf = safe(function () { return comp.resolutionFactor; });
  raise = !!rf && (rf[0] > want || rf[1] > want);
  if (raise) comp.resolutionFactor = [Math.min(rf![0], want), Math.min(rf![1], want)];
  // a DeferredCall: wait() returns once the PNG is written (the server still checks the file is complete)
  try { dc = comp.saveFrameToPng(at, a.output_path as any); if (dc && typeof dc.wait === "function") dc.wait(); } finally { if (raise) comp.resolutionFactor = rf!; }
  out = { path: a.output_path, exists: pathExists(a.output_path) };
  scene = sceneAt(comp, at);
  if (scene) out.scene = scene;
  return out;
};

// The scene a time shows in an edit: the name of the top enabled precomp layer playing then that fills the frame with
// normal blending (null when none), so a preview of a master comp says which scene comp to change. Smaller or blended
// precomps are overlays, not scenes.
function sceneAt(comp: CompItem, t: number): string | null {
  var i, l, s;
  for (i = 1; i <= comp.numLayers; i++) {
    l = comp.layer(i) as AVLayer; s = l.source as CompItem;
    if (l.enabled && s instanceof CompItem && t >= inOf(l) - 1e-6 && t < outOf(l) - 1e-6 && l.blendingMode === BlendingMode.NORMAL && s.width >= comp.width && s.height >= comp.height) return l.name;
  }
  return null;
}

// The first GPU renderer this machine offers (Metal, CUDA or OpenCL), or the current one if there is none.
function gpuRenderer(): GpuAccelType {
  var ts = safe(function () { return app.availableGPUAccelTypes as unknown as GpuAccelType[]; }) || [], i;
  for (i = 0; i < ts.length; i++) { if (ts[i] !== GpuAccelType.SOFTWARE) return ts[i]; }
  return app.project.gpuAccelType;
}

// Called by render_start (not a tool): save the project and report what aerender needs.
// Refuse a template name this After Effects does not have, and list the ones it has: aerender only logs an error for
// it and exits 0. The names come from a render queue item, taken out again.
function checkTemplates(comp: CompItem, om?: string, rs?: string): void {
  var q = app.project.renderQueue.items.add(comp), oms: string[] = [], rss: string[] = [];
  try { oms = copyArr(q.outputModule(1).templates); rss = copyArr(q.templates); } finally { q.remove(); }
  if (om) checkTemplate("output module (om_template)", om, oms);
  if (rs) checkTemplate("render settings (rs_template)", rs, rss);
}

function checkTemplate(what: string, name: string, all: string[]): void {
  var shown: string[] = [], i;
  for (i = 0; i < all.length; i++) { if (all[i] === name) return; if (all[i].indexOf("_HIDDEN") !== 0) shown.push(all[i]); }
  if (shown.length) fail("NOT_FOUND", "No " + what + " template named " + name, "Installed: " + shown.join(", "));
}

C.prepare_render = function (a: HostArgs["prepare_render"]) {
  need(a, ["comp_id"]);
  var comp = getComp(a.comp_id);
  if (!app.project.file) fail("BAD_ARGS", "Project has never been saved", "save_project with a path saves it");
  if (has(a, "om_template") || has(a, "rs_template")) checkTemplates(comp, a.om_template, a.rs_template);
  // aerender reads the renderer from the saved project: software avoids GPU out-of-memory failures (black frames)
  if (has(a, "software")) app.project.gpuAccelType = a.software ? GpuAccelType.SOFTWARE : gpuRenderer();
  app.project.save();
  return {
    project_path: filePath(app.project.file), comp_name: comp.name,
    total_frames: Math.round(comp.duration * comp.frameRate), ae_beta: safe(function () { return (app as any).isBeta === true; }) === true, // UXP has no app.path: the server finds aerender
    frame_rate: comp.frameRate, display_start_frame: Math.round(comp.displayStartTime * comp.frameRate),
    software: app.project.gpuAccelType === GpuAccelType.SOFTWARE
  };
};

// The server refuses this unless AE_MCP_ALLOW_JSX=1.
C.run_jsx = function (a: Args["run_jsx"]) {
  need(a, ["code"]);
  var r = eval(a.code);
  if (r === undefined) r = null;
  if (typeof r === "object" && r !== null && !(r instanceof Array) && r.constructor !== Object) r = String(r);
  return { result: r };
};
