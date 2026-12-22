/** Layer tools: add, edit, link, delete, duplicate, reorder, precompose. Host side: host/commands/layers.jsx. */
import { z } from "zod";
import type { ToolRegistry } from "./registry.js";
import { Anchor, Color, id, Label, LayerIds, LightType, ShapeLayerSpec, Size, TextStyleRef, V3 } from "./schemas.js";

export function registerLayerTools(r: ToolRegistry): void {
  r.bridged(
    "add_layer",
    "Add a layer. item_id: footage/precomp source. center: camera/light. color: solid, light, mesh. position with 3 values turns 3D on. box_size: box text; text_style as set_text. anchor moves the anchor onto the content (as set_anchor) before position, so position places e.g. the text's center. shape: a shape layer's first shape (as add_shape). mesh: a 3D primitive, centred on position (After Effects 26.3+; moves the comp to the renderer that draws meshes, reported as renderer_changed; list_properties has its size, bevel and slices). fit_to (shape): a rect that keeps fitting that layer's content + padding (a highlight behind text). fit: scale to cover or fit inside the comp frame. Timing: in/out are comp times; source_in is the source time shown at in (no start maths); stretch in percent (200 = half speed, negative reverses in place); duration counts from in. An option the kind does not use is an error.",
    {
      comp_id: id("Comp"),
      kind: z.enum(["solid", "text", "shape", "null", "adjustment", "footage", "precomp", "camera", "light", "mesh"]).describe("Layer kind"),
      options: z
        .strictObject({
          name: z.string().optional(), color: Color.optional(), size: z.array(z.number()).length(2).optional(), duration: z.number().positive().optional(),
          text: z.string().optional(), item_id: z.number().int().optional(), center: z.array(z.number()).min(2).max(3).optional(), light_type: LightType.optional(),
          start: z.number().optional(), in: z.number().optional(), out: z.number().optional(), position: V3.optional(), three_d: z.boolean().optional(),
          box_size: Size.optional(), text_style: TextStyleRef.optional(), anchor: Anchor.optional(), shape: ShapeLayerSpec.optional(),
          fit_to: z.strictObject({ layer_id: z.number().int(), padding: z.union([z.number(), z.array(z.number()).length(2)]).optional() }).optional(),
          fit: z.enum(["cover", "contain"]).optional(), source_in: z.number().min(0).optional(),
          stretch: z.number().refine((n) => n !== 0, "stretch cannot be 0").optional(),
          mesh: z.strictObject({
            type: z.enum(["cube", "sphere", "plane", "cylinder", "cone", "torus"]).optional(),
            roughness: z.number().min(0).max(100).optional(), metallic: z.number().min(0).max(100).optional(),
            emission: Color.optional(), emission_intensity: z.number().min(0).max(100).optional(),
          }).optional(),
        })
        .default({}).describe("name, timing, position and the kind's settings (see the tool description)"),
    },
    { destructive: false },
  );

  r.bridged(
    "set_layer",
    "Edit a layer; only the fields you pass change. stretch: percent (200 = half speed, negative reverses in place). parent_id null unparents. blend_mode: e.g. ADD, SCREEN. motion_blur / frame_blending need the switch in set_comp too. separate_dimensions: x_position / y_position / z_position. auto_orient path: along the motion path. collapse: continuously rasterize. guide: not rendered. sampling bicubic: sharper scaled images. solid_color / solid_size change the solid item (every layer using it). audio_fade: seconds of equal-power fade from the in point / to the out point (volume keys; works under duck_music).",
    {
      layer_id: id("Layer"), name: z.string().optional().describe("Layer name"), start: z.number().optional().describe("Start time (s): moves the layer, in and out with it"), in: z.number().optional().describe("In point (s, comp time)"), out: z.number().optional().describe("Out point (s, comp time)"),
      parent_id: z.number().int().nullable().optional().describe("Parent layer id; null unparents"), blend_mode: z.string().optional().describe("Blend mode, e.g. NORMAL, ADD, SCREEN, MULTIPLY"), enabled: z.boolean().optional().describe("Video switch (visible)"),
      stretch: z.number().refine((n) => n !== 0, "stretch cannot be 0").optional().describe("Time stretch % (200 = half speed, negative reverses)"), three_d: z.boolean().optional().describe("3D layer switch"), shy: z.boolean().optional().describe("Shy switch"), solo: z.boolean().optional().describe("Solo switch"),
      locked: z.boolean().optional().describe("Lock switch"), label: Label.optional(), motion_blur: z.boolean().optional().describe("Layer motion blur switch (needs the comp's)"), time_remap: z.boolean().optional().describe("Time remapping on/off"),
      separate_dimensions: z.boolean().optional().describe("Split position into x_position / y_position / z_position"), auto_orient: z.enum(["path", "off"]).optional().describe("path: rotate along the motion path"),
      frame_blending: z.enum(["off", "frame_mix", "pixel_motion"]).optional().describe("Layer frame blending (needs the comp's)"), quality: z.enum(["best", "draft", "wireframe"]).optional().describe("Render quality"), sampling: z.enum(["bilinear", "bicubic"]).optional().describe("Scaling resample (bicubic: sharper)"), collapse: z.boolean().optional().describe("Collapse transformations / continuously rasterize"),
      guide: z.boolean().optional().describe("Guide layer (not rendered)"), adjustment: z.boolean().optional().describe("Adjustment layer switch"), effects: z.boolean().optional().describe("Effects switch"), audio: z.boolean().optional().describe("Audio switch"), preserve_transparency: z.boolean().optional().describe("Draw only where layers below are opaque"),
      solid_color: Color.optional(), solid_size: Size.optional(),
      audio_fade: z.strictObject({ in: z.number().min(0).optional(), out: z.number().min(0).optional() }).optional().describe("{in, out}: seconds of equal-power fade at the in / out point"),
    },
    { idempotent: true },
  );

  r.bridged(
    "link_layers",
    "Parent layer_ids to parent_id (null unlinks), or to a new_null created at their average position (3D if any of them is), stacked above them. jump true keeps each child's own transform values (it can visibly move). Self-links, cycles, locked layers or mixed comps are refused before anything changes.",
    {
      layer_ids: LayerIds, parent_id: z.number().int().nullable().optional().describe("Parent layer id; null unlinks"),
      new_null: z.strictObject({ name: z.string().optional(), position: V3.optional(), three_d: z.boolean().optional() }).optional().describe("Parent to a new null instead: {name, position, three_d}"), jump: z.boolean().optional().describe("Keep each child's own values (it may move on screen)"),
    },
  );

  r.bridged(
    "replace_source",
    "Swap the footage, comp or solid a layer shows for another project item (like Alt/Option-dragging onto it), keeping the layer's timing, keyframes, masks and effects. fix_expressions (default true) updates expressions that referred to the old source. Works on footage, precomp, solid and null layers.",
    { layer_id: id("Layer"), item_id: id("Footage or comp item"), fix_expressions: z.boolean().optional().describe("Update expressions that named the old source (default true)") },
    { idempotent: true },
  );

  r.bridged("delete_layer", "Delete a layer. Returns the deleted layer's id, index and name.", { layer_id: id("Layer") }, { idempotent: true });

  r.bridged(
    "duplicate_layer",
    "Duplicate a layer (the copy sits above the original). count makes several copies; offset_seconds shifts copy N later in time by N * offset_seconds.",
    { layer_id: id("Layer"), count: z.number().int().min(1).max(50).optional().describe("Copies to make (default 1)"), name: z.string().optional().describe("Name of the copy"), offset_seconds: z.number().optional().describe("Copy N starts N times this much later") },
    { destructive: false },
  );

  r.bridged(
    "reorder_layer",
    "Change a layer's stacking order. Pass exactly one of: to, index (1 = top), before_layer_id, after_layer_id. Before means above in the stack.",
    {
      layer_id: id("Layer"), to: z.enum(["top", "bottom", "up", "down"]).optional().describe("Move to the top / bottom, or one step up / down"), index: z.number().int().min(1).optional().describe("New stack position (1 = top)"),
      before_layer_id: z.number().int().optional().describe("Place directly above this layer"), after_layer_id: z.number().int().optional().describe("Place directly below this layer"),
    },
  );

  r.bridged(
    "precompose",
    "Precompose layers from the same comp into a new comp. move_attributes (default true) moves their transforms, effects and masks into the new comp; false (\"leave all attributes\", one footage, solid or precomp layer only) keeps them on the layer in the current comp.",
    { layer_ids: LayerIds, name: z.string().describe("New comp name"), move_attributes: z.boolean().optional().describe("Move transforms, effects and masks into the new comp (default true)") },
  );
}
