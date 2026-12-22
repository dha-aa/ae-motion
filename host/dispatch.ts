// Entry point called by the UXP plugin: dispatch(json) where json is '{"cmd": name, "args": {}}'; returns a JSON string.

// Commands that change nothing undoable, so they skip the undo group.
var READONLY: { [command: string]: number } = {
  get_project: 1, get_selection: 1, get_comp: 1, get_layer: 1, list_properties: 1, get_keyframes: 1, find_effects: 1,
  get_text: 1, find_fonts: 1, find_sound_cues: 1, review_motion: 1, review_text: 1, get_camera: 1, list_markers: 1, preview_frame: 1, prepare_render: 1, set_playhead: 1, save_project: 1,
  scene_source: 1, open_project: 1 // switches projects: an undo group around it would belong to the closed one
};

// After Effects' own error texts (English), as what to do about them. Any other gets a general hint: the line of the
// generated script it came from says nothing to a caller.
var AE_HINTS: [RegExp, string][] = [
  [/layer is locked/i, "Unlock it with set_layer locked: false (and lock it again in the same call or after)"],
  [/property or a parent property is hidden/i, "Another setting hides it: a separated position takes x_position / y_position / z_position, a light needs its falloff or type, a camera or light has no scale or opacity"],
  [/solo flag can not be set/i, "Turn the layer on first: set_layer enabled: true"],
  [/parent of a layer cannot be itself/i, "Pick a parent that is not this layer or one parented to it (get_comp shows parent_id)"],
  [/out of range|not an array|does not have|value array/i, "get_keyframes and list_properties show the property's value: pass one of the same form and range"],
  [/can not legally be added/i, "A comp cannot contain itself, directly or inside another comp"],
  [/could not read from source|unsupported (file )?type|not supported/i, "After Effects cannot read this file: convert it (video: H.264 or ProRes; images: PNG or JPEG; sound: WAV or AIFF)"]
];

function aeHint(msg: string): string {
  var i;
  for (i = 0; i < AE_HINTS.length; i++) if (AE_HINTS[i][0].test(msg)) return AE_HINTS[i][1];
  return "Nothing was changed. get_layer or list_properties shows what this layer has";
}

// Every mutating command runs inside one undo group, so a call is one undo step. One that fails puts back what it
// had changed (host/core/rollback.ts), inside the same group.
function dispatch(s: string): string {
  var out, msg, fn, ro;
  try {
    msg = JSON.parse(s);
    fn = C[msg.cmd];
    if (!fn) fail("BAD_ARGS", "Unknown command: " + msg.cmd);
    ro = READONLY[msg.cmd] === 1;
    if (!ro) app.beginUndoGroup("MCP: " + msg.cmd);
    ROLLBACK = [];
    try { out = { ok: true, result: fn(msg.args || {}) }; } catch (e1) { rollBack(); throw e1; } finally { if (!ro) app.endUndoGroup(); }
  } catch (e: any) {
    if (e && e.aem) out = { ok: false, error: { code: e.code, message: e.message, hint: e.hint } };
    else {
      msg = String(e && e.message ? e.message : e);
      // a mistake in our own code (not After Effects refusing something: "After Effects error: ...", "After Effects (Beta) error: ...") keeps its line: it is for a bug report
      out = { ok: false, error: { code: "AE_ERROR", message: msg, hint: /^After Effects/.test(msg) ? aeHint(msg) : where(e) } };
    }
  }
  return JSON.stringify(out);
}

// Where an unexpected error came from: the first frame of its stack (in uxp/plugin/host.js).
function where(e: any): string {
  var frames;
  if (e && typeof e.stack === "string") { frames = e.stack.split("\n"); return frames.length > 1 ? "At " + frames[1].replace(/^\s+/, "") : ""; }
  return "";
}
