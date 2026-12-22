/**
 * Animation and styling tools: properties, keyframes, expressions, effects, presets, text and shape modifiers.
 * Host side: host/commands/animate.jsx and host/commands/text.jsx.
 */
import { z } from "zod";
import type { ToolRegistry } from "./registry.js";
import { Ease, id, LayerIds, PropPath, Size, TextRange, TextStyleShape, Value, ValueOrShape } from "./schemas.js";

// spring / bounce: the segment to the next key is a spring (an expression on linear keys)
const Interp = z.enum(["linear", "bezier", "hold", "spring", "bounce"]);

export function registerAnimateTools(r: ToolRegistry): void {
  r.bridged(
    "set_property",
    "Set a static value, or a value at `time` (creates/updates a keyframe). Animated properties need `time`. Use set_text for text. layer_ids sets the same property on many layers in one call (all checked first).",
    { layer_id: id("Layer").optional(), layer_ids: LayerIds.optional(), path: PropPath, value: ValueOrShape, time: z.number().min(0).optional().describe("Set a keyframe at this time (s); needed when the property is animated") },
    { idempotent: true },
  );

  r.bridged(
    "set_keyframes",
    "Replace all keys on a property (merge: keep keys at other times; replaced: old keys removed). Path properties (ADBE Mask Shape, ADBE Vector Shape) take a shape spec as v; keep the vertex count the same across keys for clean morphs. interp spring/bounce springs the segment to the next key (works on any property). Fails if another expression is active. Returns the keys as set.",
    {
      layer_id: id("Layer"), path: PropPath,
      keys: z.array(z.strictObject({ t: z.number().min(0), v: ValueOrShape, interp: Interp.optional(), ease_in: Ease.optional(), ease_out: Ease.optional() })).min(1).describe("Keys in time order: {t, v, interp, ease_in, ease_out}"),
      merge: z.boolean().optional().describe("Keep existing keys at other times"),
    },
    { idempotent: true },
  );

  r.bridged(
    "edit_keyframes",
    "Edit single keys on one property, in order, leaving the others. Address a key by t (within half a frame) or index (1-based). set creates a key at t (v or the current value) or updates one; spatial_in/out are motion-path tangents relative to the key. move keeps every setting. Returns the edited keys (get_keyframes lists all).",
    {
      layer_id: id("Layer"), path: PropPath,
      edits: z.array(z.strictObject({
        action: z.enum(["set", "move", "delete"]),
        t: z.number().min(0).optional().describe("Key time in seconds (set creates a key here if none exists)"),
        index: z.number().int().min(1).optional().describe("1-based key index from get_keyframes (instead of t)"),
        to: z.number().min(0).optional().describe("move: new time in seconds"),
        v: ValueOrShape.optional(), interp: Interp.optional(), ease_in: Ease.optional(), ease_out: Ease.optional(),
        spatial_in: z.array(z.number()).min(2).max(3).optional().describe("Incoming motion-path tangent [x,y(,z)], relative to the key (turns auto_bezier off)"),
        spatial_out: z.array(z.number()).min(2).max(3).optional().describe("Outgoing motion-path tangent [x,y(,z)], relative to the key"),
        auto_bezier: z.boolean().optional(), continuous: z.boolean().optional(),
        roving: z.boolean().optional().describe("Let the key's time float for an even speed (not the first or last key)"),
      })).min(1).describe("Edits applied in order, each addressing a key by t or index"),
    },
  );

  r.bridged(
    "copy_animation",
    "Copy a property's keys (with easing and tangents) or static value, plus any expression, to other layers, replacing their keys. to_path targets another property of the same type. offset_seconds shifts the keys; the i-th target also gets i * stagger_seconds.",
    {
      from_layer_id: id("Source layer"), path: PropPath, to_layer_ids: LayerIds, to_path: PropPath.optional(),
      offset_seconds: z.number().optional().describe("Shift the copied keys by this much"), stagger_seconds: z.number().optional().describe("Target i also shifts by i times this"),
    },
  );

  r.bridged(
    "add_property",
    "Add a property or group that set_property cannot reach until it exists. Text animator: group_path ['ADBE Text Properties','ADBE Text Animators'], match_name 'ADBE Text Animator'; then add properties under returned path + 'ADBE Text Animator Properties' (e.g. ADBE Text Opacity, ADBE Text Position 3D, ADBE Text Fill Color) and a selector under returned path + 'ADBE Text Selectors' (ADBE Text Selector). Returns the new property path.",
    { layer_id: id("Layer"), match_name: z.string().describe("Match name of the property or group to add"), group_path: PropPath.optional() },
    { destructive: false },
  );

  r.bridged(
    "set_expression",
    "Set an expression on a property (empty string clears it), on one layer or the same property of many (layer_ids: send a shared expression once). Returns whether After Effects accepted the syntax.",
    { layer_id: id("Layer").optional(), layer_ids: LayerIds.optional(), path: PropPath, expression: z.string().describe("Expression code; empty string clears it") },
    { idempotent: true },
  );

  r.bridged(
    "apply_effect",
    "Add an effect by match name (see find_effects) and set parameters by name, match name or 1-based index. If any parameter fails the effect is removed.",
    { layer_id: id("Layer"), match_name: z.string().describe("Effect match name (find_effects)"), name: z.string().optional().describe("Name for this effect instance"), params: z.record(z.string(), Value).optional().describe("{parameter name, match name or 1-based index: value}") },
    { destructive: false },
  );

  r.bridged(
    "edit_effect",
    "Remove, enable or disable an effect on a layer by its 1-based index (see get_layer for the list), or set: change params as in apply_effect (all checked first).",
    { layer_id: id("Layer"), effect_index: z.number().int().min(1).describe("1-based, as get_layer lists effects"), action: z.enum(["remove", "enable", "disable", "set"]).describe("What to do with the effect"), params: z.record(z.string(), Value).optional().describe("For set: {parameter: value} as in apply_effect") },
    // not idempotent: remove is by index, so a second call removes the next effect
  );

  r.bridged(
    "apply_preset",
    "Apply an .ffx animation preset to a layer; returns the effects it added. Path must be inside the allowed folders.",
    { layer_id: id("Layer"), ffx_path: z.string().describe(".ffx preset file") },
    { paths: ["ffx_path"] },
  );

  r.bridged(
    "set_text",
    "Set text and styling on a whole text layer; only the fields you pass change, read back in the result (skipped: what After Effects refused). font: PostScript name (find_fonts). leading turns auto leading off; stroke_color turns the stroke on; horizontal/vertical_scale in percent. box_size resizes box text (point text cannot become box text: add_layer options.box_size). time sets a keyframe. ranges style part of the text after the whole-layer fields (AE 24.3+): match (every occurrence of a string) or start/end (character indexes from 0, end exclusive, default the end). New text keeps the part styling, word for word (the result's ranges show it), unless you pass ranges: then only those apply.",
    {
      layer_id: id("Layer"), time: z.number().min(0).optional().describe("Set a Source Text keyframe at this time (s)"), text: z.string().optional().describe("New text (part styling is carried over)"), ...TextStyleShape,
      box_size: Size.optional(), ranges: z.array(TextRange).min(1).optional().describe("Style part of the text: match, start/end or paragraph, plus style fields (paragraph fields restyle the paragraphs it touches)"),
    },
    { idempotent: true },
  );

  r.bridged(
    "find_fonts",
    "Search the installed fonts by family, style or PostScript name (e.g. \"montserrat\", \"bold italic\"); returns PostScript names for set_text font. Page: limit (30) / offset; next_offset when there are more. Needs After Effects 24.0+.",
    { query: z.string().optional().describe("Words that must all match (default: list every font)"), limit: z.number().int().min(1).max(200).default(30).describe("Fonts per page"), offset: z.number().int().min(0).optional().describe("Fonts to skip (next_offset of the previous page)") },
    { readOnly: true, tooLargeHint: "Narrow the query, or lower limit and page with offset" },
  );

  r.bridged(
    "get_text",
    "Read a text layer's content and styling (font, size, colors, stroke, leading, tracking, scale, caps, indents, justification, box size), at `time` (default: now). The layer fields are the first character's; ranges lists parts styled differently (fields that differ from them).",
    { layer_id: id("Layer"), time: z.number().min(0).optional().describe("Read the text at this time (s; default: now)") },
    { readOnly: true },
  );

  r.bridged(
    "stagger",
    "Offset existing keyframes of one property across layers: layer i is shifted by i * offset_seconds. Every key setting (easing, motion-path tangents) is kept. Moves keys, not layers (whole layers: shift_layers / sequence_layers).",
    { layer_ids: z.array(z.number().int()).min(2).describe("Layers in order; layer i shifts by i times offset_seconds"), path: PropPath, offset_seconds: z.number().describe("Seconds between neighbouring layers"), order: z.enum(["forward", "reverse"]).optional().describe("reverse: the last layer moves first") },
  );

  r.bridged(
    "add_shape_modifier",
    "Add trim_paths, repeater or round_corners to a shape group (group_index, default 1). params maps property names or match names to values. Returns the modifier's path and property names for set_keyframes.",
    { layer_id: id("Layer"), modifier: z.enum(["trim_paths", "repeater", "round_corners"]).describe("Modifier to add"), group_index: z.number().int().min(1).optional().describe("Shape group, 1-based (default 1)"), params: z.record(z.string(), Value).optional().describe("{property name or match name: value}") },
    { destructive: false },
  );
}
