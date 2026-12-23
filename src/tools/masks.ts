/** Mask and track matte tools. Host side: host/commands/masks.ts. */
import { z } from "zod";
import type { ToolRegistry } from "./registry.js";
import { id, Pt, ShapeSpec } from "./schemas.js";

export function registerMaskTools(r: ToolRegistry): void {
  r.bridged(
    "add_mask",
    "Add a mask. rect/ellipse use position and size in layer px (default full layer). feather in px (feather_xy for x and y). Returns the mask's path; animate ADBE Mask Shape / Feather / Opacity / Offset under it with set_keyframes.",
    {
      layer_id: id("Layer"), shape: ShapeSpec.describe("rect / ellipse / polygon / path, in layer px"), mode: z.enum(["add", "subtract", "intersect", "lighten", "darken", "difference", "none"]).optional().describe("Mask mode (default add)"),
      inverted: z.boolean().optional().describe("Invert the mask"), feather: z.number().min(0).optional().describe("Feather px"), feather_xy: Pt.optional(), opacity: z.number().min(0).max(100).optional().describe("Mask opacity %"),
      expansion: z.number().optional().describe("Grow (+) or shrink (-) px"), name: z.string().optional().describe("Mask name"),
    },
    { destructive: false },
  );

  r.bridged(
    "set_track_matte",
    "Use one layer as the track matte of another. matte_layer_id is the matte layer, or null to remove the matte. type defaults to alpha.",
    {
      layer_id: id("Layer"), matte_layer_id: z.number().int().nullable().describe("Matte layer id, or null to remove the matte"),
      type: z.enum(["alpha", "alpha_inverted", "luma", "luma_inverted"]).optional().describe("Matte type (default alpha)"),
    },
    { idempotent: true },
  );
}
