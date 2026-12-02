/** Timeline editing and marker tools. Host side: host/commands/timeline.jsx. */
import { z } from "zod";
import { AeToolError } from "../errors.js";
import { findCuts, findFfmpeg } from "../render/check.js";
import { fromBridge, json, type ToolRegistry } from "./registry.js";
import { id, Label, LayerIds, Time } from "./schemas.js";

/** scene_source's answer: the layer's footage file and how it maps onto the comp. */
type SceneSource = { path: string; start: number; stretch: number; in: number; out: number; frame_duration: number };

/**
 * Cut times in comp seconds from cut times in file seconds: inside the layer (not at its ends), at least minShot
 * apart and from the ends, in order.
 */
export function compCuts(fileTimes: number[], s: SceneSource, minShot: number): number[] {
  const out: number[] = [];
  let last = s.in;
  for (const ft of [...fileTimes].sort((x, y) => x - y)) {
    const t = s.start + ft * s.stretch / 100;
    if (t - last < minShot - 1e-9 || s.out - t < minShot - 1e-9) continue;
    out.push(t);
    last = t;
  }
  return out;
}

const MarkerTarget = {
  layer_id: z.number().int().optional().describe("Layer id (omit for a comp marker)"),
  comp_id: z.number().int().optional().describe("Comp id (omit for a layer marker)"),
};

export function registerTimelineTools(r: ToolRegistry): void {
  r.bridged(
    "split_layer",
    "Split layers at a comp time, like Edit > Split Layer (Cmd/Ctrl+Shift+D). Each layer keeps its first part; a copy above it holds the second part. Times snap to whole frames unless snap is false. Fails if the time is outside any layer or a layer is locked, and then changes nothing.",
    { layer_ids: LayerIds, time: Time, snap: z.boolean().optional().describe("Snap the time to a whole frame (default true)") },
  );

  r.tool(
    "detect_scenes",
    "Find the hard cuts in a footage layer's video (scene detection on its file, the part the layer shows) and list them, add a layer marker at each (action markers: \"Scene 2\", ...) or split the layer into one layer per shot (action split). Cut times are comp seconds on whole frames. Needs ffmpeg.",
    {
      layer_id: id("Footage layer"), action: z.enum(["list", "markers", "split"]).optional().describe("list (default), markers or split"),
      sensitivity: z.number().min(1).max(100).optional().describe("Cut score threshold; lower finds softer cuts (default 10)"),
      min_shot: z.number().min(0).optional().describe("Shortest shot, s: cuts closer than this are dropped (default 0.5)"),
    },
    async (a, extra) => {
      const signal = extra?.mcpReq?.signal;
      const ffmpeg = findFfmpeg();
      if (!ffmpeg) throw new AeToolError("UNSUPPORTED", "detect_scenes needs ffmpeg", "Install ffmpeg (macOS: brew install ffmpeg; Windows: winget install ffmpeg), or set AE_MCP_FFMPEG to its path");
      const src = await r.deps.bridge.run("scene_source", { layer_id: a.layer_id }, undefined, signal);
      if (!src.ok) return fromBridge(src);
      const s = src.result as SceneSource;
      const from = (s.in - s.start) * 100 / s.stretch, to = (s.out - s.start) * 100 / s.stretch;
      const found = await findCuts(ffmpeg, s.path, Math.max(0, from), to, a.sensitivity ?? 10);
      if (!found) throw new AeToolError("AE_ERROR", `ffmpeg could not read ${s.path}`, "Check that the file plays; detect_scenes reads the footage file itself");
      const cuts = compCuts(found, s, a.min_shot ?? 0.5);
      if ((a.action ?? "list") === "list" || cuts.length === 0) {
        const fd = s.frame_duration;
        return json({ cuts: cuts.map((t) => Math.round(t / fd) * fd), shots: cuts.length + 1 });
      }
      return fromBridge(await r.deps.bridge.run("detect_scenes", { layer_id: a.layer_id, cuts, action: a.action }, undefined, signal));
    },
    { readOnly: false, destructive: false, idempotent: false },
  );

  r.bridged(
    "shift_layers",
    "Move layers in time, all by offset_seconds (positive = later). Keyframes and in/out points move with the layer. One after another: sequence_layers; keys only: stagger.",
    { layer_ids: LayerIds, offset_seconds: z.number().describe("Seconds to move by (positive = later)") },
  );

  r.bridged(
    "sequence_layers",
    "Place layers one after another in the given order (like Animation > Keyframe Assistant > Sequence Layers). overlap is the seconds each layer overlaps the previous one. start sets where the first layer begins (default: where it already is). audio_crossfade: each overlap fades the outgoing audio out and the next in (equal power), e.g. one music cue into the next.",
    {
      layer_ids: z.array(z.number().int()).min(2).describe("Layer ids in playback order, all from the same comp"),
      overlap: z.number().min(0).optional().describe("Seconds each layer overlaps the previous (default 0)"), start: z.number().optional().describe("Where the first layer begins (s; default: where it is)"), audio_crossfade: z.boolean().optional().describe("Crossfade audio across each overlap"),
    },
  );

  r.bridged(
    "delete_range",
    "Remove a time range: layers inside are deleted, crossing ones trimmed, spanning ones split. ripple (default true) closes the gap; false leaves it. layer_ids limits it (default all unlocked). shorten_comp shortens the comp when rippling. Times snap to frames; markers do not move.",
    {
      comp_id: id("Comp"), start: Time, end: Time, ripple: z.boolean().optional().describe("Close the gap (default true)"), layer_ids: z.array(z.number().int()).min(1).optional().describe("Only these layers (default: all unlocked)"),
      shorten_comp: z.boolean().optional().describe("Shorten the comp by the range when rippling"), move_markers: z.boolean().optional().describe("Also ripple comp markers: delete those inside the range, move later ones earlier (needs ripple)"),
    },
  );

  r.bridged(
    "insert_time",
    "Ripple insert (counterpart of delete_range): open a gap of duration seconds at `at`. Layers after it move later; layers spanning it are split and the second part moves. extend_comp (default true) lengthens the comp. layer_ids limits it (default all unlocked). move_markers also moves comp markers. Times snap to frames unless snap is false.",
    {
      comp_id: id("Comp"), at: Time, duration: z.number().positive().describe("Seconds of gap to open"), layer_ids: z.array(z.number().int()).min(1).optional().describe("Only these layers (default: all unlocked)"),
      extend_comp: z.boolean().optional().describe("Lengthen the comp by duration (default true)"), move_markers: z.boolean().optional().describe("Also move comp markers after at"), snap: z.boolean().optional().describe("Snap times to whole frames (default true)"),
    },
  );

  r.bridged(
    "trim_comp",
    "Trim a comp to its work area (to: work_area) or to the span of its layers (to: layers), like Composition > Trim Comp to Work Area: every layer (locked ones too) and the comp markers move so the range starts at 0, markers outside it are removed, and the duration and work area become the range.",
    { comp_id: id("Comp"), to: z.enum(["work_area", "layers"]).describe("Trim to the work area or to the span of the layers") },
    { idempotent: true },
  );

  r.bridged(
    "set_playhead",
    "Move a comp's current-time indicator (playhead) to a time in seconds. Snaps to a whole frame unless snap is false.",
    { comp_id: id("Comp"), time: Time, snap: z.boolean().optional().describe("Snap to a whole frame (default true)") },
    { destructive: false, idempotent: true },
  );

  r.bridged(
    "add_marker",
    "Add a marker to a layer (layer_id) or a comp (comp_id) at a time. Optional comment, duration in seconds, chapter, url and label color (0-16).",
    {
      ...MarkerTarget, time: Time, comment: z.string().optional().describe("Marker text"), duration: z.number().min(0).optional().describe("Seconds (0 = a point marker)"), chapter: z.string().optional().describe("Chapter name"),
      url: z.string().optional().describe("Web link"), label: Label.optional(),
    },
    { destructive: false },
  );

  r.bridged(
    "update_marker",
    "Change an existing marker on a layer (layer_id) or comp (comp_id), found by index (1-based, from list_markers) or time (within 0.05 s). Only the fields you pass change: comment, duration, chapter, url, label (0-16); to_time moves it.",
    {
      ...MarkerTarget, index: z.number().int().min(1).optional().describe("Marker number, 1-based (list_markers)"), time: Time.optional(), to_time: Time.optional(),
      comment: z.string().optional().describe("Marker text"), duration: z.number().min(0).optional().describe("Seconds"), chapter: z.string().optional().describe("Chapter name"), url: z.string().optional().describe("Web link"), label: Label.optional(),
    },
    { idempotent: true },
  );

  r.bridged(
    "align_to_markers",
    "Move layers so layer i starts (in point) on marker from_index + i, in the order given, e.g. to cut shots to beat markers. Uses the comp's markers, or a layer's markers with marker_layer_id (e.g. an audio layer). trim_to_next shortens each layer that runs past the next marker so it ends there. Keyframes move with their layers.",
    {
      layer_ids: z.array(z.number().int()).min(1).describe("Layer ids in order, all from the same comp"), marker_layer_id: z.number().int().optional().describe("Use this layer's markers (default: the comp's)"),
      from_index: z.number().int().min(1).optional().describe("First marker to use, 1-based (default 1)"), trim_to_next: z.boolean().optional().describe("End each layer at the next marker"),
    },
    { idempotent: true },
  );

  r.bridged(
    "list_markers",
    "List a layer's (layer_id) or comp's (comp_id) markers: index, time, and comment, duration, chapter, url, label when set. Page: limit (100) / offset.",
    { ...MarkerTarget, limit: z.number().int().min(1).max(500).optional().describe("Markers per page (default 100)"), offset: z.number().int().min(0).optional().describe("Markers to skip (next_offset of the previous page)") },
    { readOnly: true, tooLargeHint: "Lower limit and page with offset" },
  );

  r.bridged(
    "delete_marker",
    "Delete a layer's (layer_id) or comp's (comp_id) marker by index (1-based, from list_markers) or time (within 0.05 s).",
    { ...MarkerTarget, index: z.number().int().min(1).optional().describe("Marker number, 1-based (list_markers)"), time: Time.optional() },
  );
}
