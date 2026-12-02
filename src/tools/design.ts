/**
 * Design tools: layout (align, distribute, anchor points), shapes, layer styles and text-to-shapes.
 * Host side: host/commands/design.jsx (geometry in host/core/layout.jsx).
 */
import { z } from "zod";
import type { ToolRegistry } from "./registry.js";
import { Anchor, id, LayerIds, PropPath, Pt, ShapeLayerSpec, Time, Value } from "./schemas.js";

export function registerDesignTools(r: ToolRegistry): void {
  r.bridged(
    "essential_graphics",
    "Make a comp a Motion Graphics template: add layer properties as Essential Graphics controls (add: layer_id, path, optional control name; source text, colors, checkboxes, sliders, positions, opacity and the like), and name the template. Every property is checked before any is added. Returns the template name and its controls in order.",
    {
      comp_id: id("Comp"),
      add: z.array(z.strictObject({ layer_id: id("Layer"), path: PropPath, name: z.string().min(1).optional().describe("Control name (default: After Effects' own)") })).min(1).optional().describe("Properties to add as controls"),
      name: z.string().min(1).optional().describe("Template name"),
    },
    { idempotent: false },
  );

  r.bridged(
    "align_layers",
    "Align and/or distribute 2D layers by their visible content, like the Align panel. to: comp (default), selection (box around the layers) or layer (to_layer_id). margin insets from the target's edges. distribute spaces centers evenly between the outermost two (3+ layers). Animated positions keep their motion. Bounds measured at time (default 0). 3D layers are refused. Returns the new bounds.",
    {
      layer_ids: LayerIds,
      align: z.enum(["left", "h_center", "right", "top", "v_center", "bottom", "center"]).optional().describe("Edge or center to line up"),
      to: z.enum(["comp", "selection", "layer"]).optional().describe("Align to the comp (default), the layers' box, or a layer"), to_layer_id: z.number().int().optional().describe("With to: layer"),
      distribute: z.enum(["horizontal", "vertical"]).optional().describe("Space centers evenly (3+ layers)"), margin: z.number().optional().describe("px in from the target's edges"), time: Time.optional(),
    },
    { idempotent: true },
  );

  r.bridged(
    "set_anchor",
    "Move a layer's anchor point onto its content (anchor: center by default, top_left and so on) or to point [x,y] in layer px. keep_position (default true) keeps it in place on screen. Refuses an animated anchor; 3D layers need zero X/Y rotation unless keep_position is false.",
    {
      layer_id: id("Layer"),
      anchor: Anchor.optional(),
      point: Pt.optional(), keep_position: z.boolean().optional().describe("Keep the layer in place on screen (default true)"), time: Time.optional().describe("When the content is measured (default 0)"),
    },
    { idempotent: true },
  );

  r.bridged(
    "add_shape",
    "Add a shape group to a shape layer, with fill and/or stroke. at top (default): above the others as group 1, earlier groups move down one; at bottom: below them, indexes kept. position is the offset inside the layer. Returns group_index and its path (plus a path shape's property for set_keyframes). Gradients cannot be set by script.",
    { layer_id: id("Shape layer"), shape: ShapeLayerSpec.describe("Shape, fill and stroke (as add_layer options.shape)"), at: z.enum(["top", "bottom"]).optional().describe("Group position (default top)") },
    { destructive: false },
  );

  r.bridged(
    "text_to_shapes",
    "Convert a text layer into a shape layer of letter outlines (Layer > Create > Create Shapes from Text): the new layer appears above and the text layer is turned off. Each character becomes a group whose paths can be animated with set_keyframes / add_shape_modifier. Opens the comp in the viewer and changes the layer selection.",
    { layer_id: id("Text layer") },
    { destructive: false },
  );

  r.bridged(
    "add_layer_style",
    "Turn on a layer style and set its params (names without the style prefix, e.g. distance, size, opacity, color). The response lists every param name; path + '<style>/<name>' is the property path for set_property / set_keyframes. enabled false turns it off (styles cannot be deleted). Opens the comp in the viewer and changes the selection.",
    {
      layer_id: id("Layer"),
      style: z.enum(["drop_shadow", "inner_shadow", "outer_glow", "inner_glow", "bevel_emboss", "satin", "color_overlay", "gradient_overlay", "stroke"]).describe("Layer style"),
      params: z.record(z.string(), Value).optional().describe("{param name without the style prefix: value}"), enabled: z.boolean().optional().describe("false turns the style off"),
    },
    { idempotent: true },
  );
}
