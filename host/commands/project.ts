// Project and composition commands. (src/tools/project.ts)
// Paths arrive already sandboxed and slash-normalised by the server.

// Open a project file. Refuses to throw away unsaved changes unless discard_unsaved is true; then the current project
// is closed without saving first, so After Effects never shows a "save changes?" dialog (which would block the bridge).
C.open_project = function (a: Args["open_project"]) {
  var p = app.project, fresh = a["new"] === true;
  if (fresh === has(a, "path")) fail("BAD_ARGS", "Pass path to open a project, or new: true for an empty one");
  if (!fresh) {
    if (!/\.(aep|aepx)$/i.test(a.path!)) fail("BAD_ARGS", "Project path must end in .aep or .aepx");
    if (!pathExists(a.path!)) fail("NOT_FOUND", "Project file not found: " + a.path, "Check the path; paths must be inside the allowed folders (AE_MCP_ALLOWED_DIRS)");
  }
  if (p && p.dirty && a.discard_unsaved !== true) fail("BAD_ARGS", "The open project has unsaved changes", "Save them with save_project first, or pass discard_unsaved: true to throw them away");
  // closing first keeps After Effects from asking about unsaved changes in a dialog
  if (p && p.dirty) p.close(CloseOptions.DO_NOT_SAVE_CHANGES);
  // newProject() returns null when the open project is already a blank one (no items, never saved): it then is the
  // new project that was asked for (seen in AE 26.5 after a project was closed without saving)
  if (fresh) { if (!app.newProject() && !(app.project && !app.project.file && app.project.numItems === 0)) fail("AE_ERROR", "After Effects did not create a new project", "Check After Effects for an open dialog, then try again"); }
  else if (!app.open(a.path as any)) fail("AE_ERROR", "After Effects could not open " + a.path, "The file may be damaged or from a newer After Effects; try opening it by hand");
  return C.get_project();
};

C.save_project = function (a: Args["save_project"]) {
  // the server creates the folder of a Save As path (UXP's fs has no synchronous mkdir)
  var p = app.project, removed = 0, out: Obj;
  if (has(a, "path")) {
    if (!/\.aepx?$/i.test(a.path)) fail("BAD_ARGS", "Project path must end in .aep or .aepx");
    if (pathExists(a.path) && !a.overwrite) fail("EXISTS", "File already exists: " + a.path, "Pass overwrite: true or choose another path");
  } else if (!p.file) fail("BAD_ARGS", "Project has never been saved", "Pass a path to Save As");
  // footage no comp uses (imports never placed, sources left behind by replace_source); folders stay
  if (a.clean === true) removed = p.removeUnusedFootage();
  if (has(a, "path")) p.save(a.path as any); else p.save();
  out = { project_path: filePath(p.file) };
  if (a.clean === true) out.removed_footage = removed;
  return out;
};

C.create_comp = function (a: Args["create_comp"]) {
  need(a, ["name", "width", "height", "fps", "duration"]);
  var c = app.project.items.addComp(a.name, a.width, a.height, 1, a.duration, a.fps);
  if (a.bg_color) c.bgColor = [a.bg_color[0], a.bg_color[1], a.bg_color[2]];
  try { c.openInViewer(); } catch (e) {}
  return compInfo(c, false);
};

C.set_comp = function (a: Args["set_comp"]) {
  need(a, ["comp_id"]);
  var c = getComp(a.comp_id), wa = a.work_area, ws = 0, wd = 0, ri, known = false, dur = has(a, "duration") ? a.duration : c.duration, ows = c.workAreaStart, owd = c.workAreaDuration;
  if (wa) {
    ws = has(wa, "start") ? wa.start : ows;
    wd = has(wa, "duration") ? wa.duration : (has(wa, "start") ? Math.min(owd, dur - ws) : owd);
    if (ws < 0 || wd <= 0 || ws + wd > dur + EPS) fail("BAD_ARGS", "work_area must fit inside the comp (0 to " + dur + " s)", "Lengthen the comp (duration, in the same call) or shorten the work area");
  }
  if (a.clear_guides === true || a.guides) checkGuides(c, a);
  if (has(a, "renderer")) {
    for (ri = 0; ri < c.renderers.length; ri++) { if (c.renderers[ri] === a.renderer) known = true; }
    if (!known) fail("BAD_ARGS", "Unknown renderer: " + a.renderer, "Installed: " + c.renderers.join(", "));
    put(c, "renderer", a.renderer);
  }
  if (has(a, "name")) put(c, "name", a.name);
  if (has(a, "width")) put(c, "width", a.width);
  if (has(a, "height")) put(c, "height", a.height);
  if (has(a, "fps")) put(c, "frameRate", a.fps);
  if (has(a, "pixel_aspect")) put(c, "pixelAspect", a.pixel_aspect);
  if (a.bg_color) put(c, "bgColor", [a.bg_color[0], a.bg_color[1], a.bg_color[2]]);
  if (has(a, "duration") || wa) onFail(function () { setWorkArea(c, ows, owd); }); // runs after the old duration is back
  if (has(a, "duration")) put(c, "duration", a.duration);
  // the comp switch: layers with motion_blur (set_layer) only render blurred while this is on
  if (has(a, "motion_blur")) put(c, "motionBlur", a.motion_blur);
  if (has(a, "shutter_angle")) put(c, "shutterAngle", a.shutter_angle);
  if (has(a, "shutter_phase")) put(c, "shutterPhase", a.shutter_phase);
  // likewise the comp switch for layer frame blending (set_layer frame_blending)
  if (has(a, "frame_blending")) put(c, "frameBlending", a.frame_blending);
  if (wa) setWorkArea(c, ws, wd);
  if (a.clear_guides === true || a.guides) return compGuides(c, a, compInfo(c, false));
  return compInfo(c, false);
};

function checkGuides(c: any, a: Args["set_comp"]): void {
  var i, g;
  if (typeof c.addGuide !== "function") fail("UNSUPPORTED", "Guides are not scriptable in this After Effects version", "Update After Effects");
  for (i = 0; i < (a.guides || []).length; i++) {
    g = a.guides![i];
    if (g.unit === "percent" && (g.position < 0 || g.position > 100)) fail("BAD_ARGS", "guides[" + i + "]: a percent position is 0 to 100");
  }
}

// set_comp guides: clear_guides removes them all (from the last, as indexes shift), guides adds; out lists the comp's
// guides after the change.
function compGuides(c: any, a: Args["set_comp"], out: Obj): Obj {
  var i, g, list: Obj[] = [];
  if (a.clear_guides === true) { for (i = (c.guides ? c.guides.length : 0) - 1; i >= 0; i--) c.removeGuide(i); }
  for (i = 0; i < (a.guides || []).length; i++) {
    g = a.guides![i];
    // addGuide(orientation, pixels) takes 0 (horizontal) or 1 (vertical), not the GuideOrientationType values (those
    // only describe a guide read back); a plain options object is refused, so a percent becomes pixels of the comp
    c.addGuide(g.orientation === "horizontal" ? 0 : 1,
      g.unit === "percent" ? g.position / 100 * (g.orientation === "horizontal" ? c.height : c.width) : g.position);
  }
  for (i = 0; i < (c.guides ? c.guides.length : 0); i++) {
    g = c.getGuideAsObject(i);
    list.push({ orientation: g.orientationType === GuideOrientationType.HORIZONTAL ? "horizontal" : "vertical", position: g.position, unit: g.positionType === GuidePositionType.PERCENTAGE ? "percent" : "px" });
  }
  out.guides = list;
  return out;
}

// ----- footage interpretation and folders (import_footage, set_item) -----
// Verified in AE 26.3: image sequences import at 30 fps whatever they were rendered at; loop multiplies the duration;
// stills refuse loop and conformFrameRate (thrown, reported in skipped); a new folder lands in the root folder.

var ALPHA_MODES: { [name: string]: string } = { straight: "STRAIGHT", premultiplied: "PREMULTIPLIED", ignore: "IGNORE" };

type Interp = { fps?: number; loop?: number; alpha?: "straight" | "premultiplied" | "ignore" };

function hasInterp(a: Interp): boolean { return has(a, "fps") || has(a, "loop") || has(a, "alpha"); }

// Apply fps / loop / alpha to a footage item; what After Effects refuses goes into skipped as {id, field, reason}.
function interpret(it: _ItemClasses, a: Interp, skipped: Obj[]): void {
  var ms: any;
  function put(field: string, fn: () => void): void { try { fn(); } catch (e) { skipped.push({ id: it.id, field: field, reason: String((e as any).message || e) }); } }
  if (!hasInterp(a) || !(it instanceof FootageItem)) return;
  ms = it.mainSource;
  if (has(a, "fps")) put("fps", function () { ms.conformFrameRate = a.fps; });
  if (has(a, "loop")) put("loop", function () { ms.loop = a.loop; });
  if (has(a, "alpha")) put("alpha", function () {
    if (ms.hasAlpha !== true) throw new Error("The footage has no alpha channel");
    ms.alphaMode = (AlphaMode as any)[ALPHA_MODES[a.alpha!]];
  });
}

// A folder by id, or the top-level folder with that name (created when missing).
function folderFor(ref: number | string): FolderItem {
  var p = app.project, it, i, made: FolderItem;
  if (typeof ref === "number") {
    it = getItem(ref);
    if (!(it instanceof FolderItem)) fail("BAD_ARGS", "Item " + ref + " is not a folder", "Pass a folder id or a folder name");
    return it as FolderItem;
  }
  for (i = 1; i <= p.numItems; i++) { it = p.item(i); if (it instanceof FolderItem && it.name === ref && it.parentFolder === p.rootFolder) return it; }
  made = p.items.addFolder(ref);
  onFail(function () { made.remove(); });
  return made;
}

// Take an imported item out again if a later file of the same call fails.
function dropItemOnFail(it: _ItemClasses): void { onFail(function () { it.remove(); }); }

C.import_footage = function (a: Args["import_footage"]) {
  var list: string[] = [], opts: any[] = [], out: Obj[] = [], skipped: Obj[] = [], missing: string[] = [], i, io, it: any, type, folder: FolderItem | null = null, res: Obj, lf: any;
  if (has(a, "path") === has(a, "paths")) fail("BAD_ARGS", "Pass path or paths");
  if (has(a, "name") && has(a, "paths")) fail("BAD_ARGS", "name needs a single path", "Rename the others with set_item");
  if (hasInterp(a) && (a.as === "comp" || a.as === "comp_cropped")) fail("BAD_ARGS", "fps, loop and alpha are footage settings; a comp import has none", "Set them on the layers' footage items with set_item");
  list = has(a, "paths") ? a.paths : [a.path!];
  type = a.as === "comp" ? ImportAsType.COMP : (a.as === "comp_cropped" ? ImportAsType.COMP_CROPPED_LAYERS : ImportAsType.FOOTAGE);
  // check every file before importing any
  for (i = 0; i < list.length; i++) { if (!pathExists(list[i])) missing.push(list[i]); }
  if (missing.length) fail("NOT_FOUND", "File not found: " + missing.join(", "), "Check the path; paths must be inside the allowed folders (AE_MCP_ALLOWED_DIRS)");
  // After Effects finds a sequence by the frame number in the name; given an unnumbered file it took every image in
  // the folder as one sequence named after the folder (seen in AE 26.3)
  if (a.as === "sequence") {
    for (i = 0; i < list.length; i++) { if (!/[0-9]+\.[A-Za-z0-9]+$/.test(list[i])) fail("BAD_ARGS", "as: sequence needs a numbered frame (e.g. shot_0001.png): " + list[i], "Pass the first frame of the sequence, or leave out as to import a single image"); }
  }
  for (i = 0; i < list.length; i++) {
    io = new ImportOptions(list[i] as any);
    if (a.as === "sequence") io.sequence = true;
    if (!io.canImportAs(type)) fail("BAD_ARGS", "Cannot import " + list[i] + " as " + (a.as || "footage"), a.as === "comp" || a.as === "comp_cropped" ? "Only layered files (PSD, Illustrator) import as a comp" : "");
    io.importAs = type;
    opts.push(io);
  }
  if (has(a, "folder")) folder = folderFor(a.folder);
  for (i = 0; i < opts.length; i++) {
    it = app.project.importFile(opts[i]);
    dropItemOnFail(it);
    if (has(a, "name")) it.name = a.name;
    interpret(it, a, skipped);
    if (folder) {
      it.parentFolder = folder;
      // a layered import also adds a "<name> Layers" folder with one item per layer: it goes along
      lf = it instanceof CompItem && it.numLayers > 0 ? safe(function () { return ((it as CompItem).layer(1) as AVLayer).source.parentFolder; }) : null;
      if (lf && lf !== app.project.rootFolder && lf !== folder) lf.parentFolder = folder;
    }
    out.push(itemInfo(it));
  }
  res = has(a, "paths") ? { items: out } : out[0];
  if (skipped.length) res.skipped = skipped;
  // a layered still's comp takes After Effects' still-footage duration preference (it was 102.9 s), not anything in the file
  if (a.as === "comp" || a.as === "comp_cropped") res.note = "The comp's duration comes from After Effects' still-footage preference; set it with set_comp duration";
  return res;
};

C.set_item = function (a: Args["set_item"]) {
  need(a, ["item_id"]);
  var it = getItem(a.item_id), skipped: Obj[] = [], f: string | null = null, px: any = null, res: Obj, into: FolderItem | null = a.folder === null ? app.project.rootFolder : null, was: string | null, pwas: string | null = null;
  if (hasInterp(a) && !(it instanceof FootageItem)) fail("BAD_ARGS", "fps, loop and alpha are footage settings; item " + a.item_id + " is a " + itemType(it), "Use set_comp to change a comp's frame rate");
  if (has(a, "file")) {
    if (!(it instanceof FootageItem) || it.mainSource instanceof SolidSource) fail("BAD_ARGS", "file swaps a footage item's file; item " + a.item_id + " is not file footage", "Use replace_source to swap a layer's source for another item");
    if (!pathExists(a.file)) fail("NOT_FOUND", "File not found: " + a.file, "Check the path; paths must be inside the allowed folders (AE_MCP_ALLOWED_DIRS)");
    f = a.file;
  } else if (has(a, "sequence")) fail("BAD_ARGS", "sequence goes with file");
  if (has(a, "folder")) {
    if (a.folder === a.item_id || (typeof a.folder === "string" && it instanceof FolderItem && it.name === a.folder && it.parentFolder === app.project.rootFolder)) fail("BAD_ARGS", "A folder cannot go inside itself", "Pass another folder, or null for the top level");
    into = folderFor(a.folder);
  }
  if (has(a, "proxy") || a.proxy === null || has(a, "use_proxy")) {
    if (!(it instanceof FootageItem || it instanceof CompItem)) fail("BAD_ARGS", "Item " + a.item_id + " is a folder: proxies are for footage and comps");
    if (has(a, "proxy") && a.proxy !== null && !pathExists(a.proxy!)) fail("NOT_FOUND", "Proxy file not found: " + a.proxy, "Check the path; paths must be inside the allowed folders (AE_MCP_ALLOWED_DIRS)");
    px = it; pwas = filePath(safe(function () { return px.proxySource ? px.proxySource.file : null; }));
    if (a.use_proxy === true && !(a.proxy !== null && has(a, "proxy")) && (a.proxy === null || !px.proxySource)) fail("BAD_ARGS", "Item " + a.item_id + " has no proxy", "Pass proxy with a file first");
  }
  // every argument is checked: change the item (the file first, it brings its own name)
  if (f) {
    was = filePath((it as FootageItem).file);
    if (was) onFail(function () { (it as FootageItem).replace(was as any); });
    if (a.sequence === true) (it as FootageItem).replaceWithSequence(f as any, false); else (it as FootageItem).replace(f as any);
  }
  if (has(a, "name")) put(it, "name", a.name);
  if (has(a, "comment")) put(it, "comment", a.comment);
  if (has(a, "label")) put(it, "label", a.label);
  if (into) put(it, "parentFolder", into);
  interpret(it, a, skipped);
  if (px) {
    if (a.proxy === null || has(a, "proxy")) {
      onFail(function () { if (pwas) px.setProxy(pwas); else px.setProxyToNone(); });
      if (a.proxy === null) px.setProxyToNone(); else px.setProxy(a.proxy);
    }
    if (has(a, "use_proxy")) put(px, "useProxy", a.use_proxy === true);
  }
  res = itemInfo(it);
  if (has(a, "proxy") || a.proxy === null || has(a, "use_proxy")) { res.proxy = filePath(safe(function () { return (it as any).proxySource ? (it as any).proxySource.file : null; })); res.use_proxy = (it as any).useProxy === true; }
  if (has(a, "comment")) res.comment = it.comment;
  if (has(a, "label")) res.label = it.label;
  if (skipped.length) res.skipped = skipped;
  return res;
};

C.clean_project = function (a: Args["clean_project"]) {
  var p = app.project, out: Obj = {}, keep: any[] = [], i, before, from, to;
  if (a.consolidate !== true && a.remove_unused !== true && !a.reduce_to && !a.replace_font) fail("BAD_ARGS", "Pass at least one of consolidate, remove_unused, reduce_to, replace_font");
  // check everything before changing anything
  if (a.reduce_to) { for (i = 0; i < a.reduce_to.length; i++) keep.push(getComp(a.reduce_to[i])); }
  if (a.replace_font) {
    if (!app.fonts || typeof (p as any).replaceFont !== "function") fail("UNSUPPORTED", "Replacing fonts needs a newer After Effects", "Change each text layer with set_text font");
    from = app.fonts!.getFontsByPostScriptName(a.replace_font.from); to = app.fonts!.getFontsByPostScriptName(a.replace_font.to);
    if (!from || !from.length) fail("NOT_FOUND", "Font not found: " + a.replace_font.from, "Use the PostScript name get_text shows for the layers");
    if (!to || !to.length) fail("NOT_FOUND", "Font not installed: " + a.replace_font.to, "Use a PostScript name from find_fonts");
  }
  if (a.consolidate === true) out.consolidated = p.consolidateFootage();
  if (a.remove_unused === true) out.removed_unused = p.removeUnusedFootage();
  if (a.reduce_to) { before = p.numItems; (p as any).reduceProject(keep); out.reduced_removed = before - p.numItems; }
  if (a.replace_font) { (p as any).replaceFont(from![0], to![0]); out.font_replaced = { from: a.replace_font.from, to: a.replace_font.to }; }
  out.items = p.numItems;
  return out;
};

C.delete_item = function (a: Args["delete_item"]) {
  need(a, ["item_id"]);
  var it = getItem(a.item_id), info = itemInfo(it), used = 0;
  if (!a.force) {
    if (it instanceof FolderItem) { if (it.numItems > 0) fail("BAD_ARGS", "Folder is not empty (" + it.numItems + " items)", "Pass force: true to delete it with its contents"); }
    else { used = it.usedIn ? it.usedIn.length : 0; if (used > 0) fail("BAD_ARGS", "Item is used in " + used + " comp(s)", "Pass force: true to delete it and the layers that use it"); }
  }
  it.remove();
  return { deleted: info };
};
