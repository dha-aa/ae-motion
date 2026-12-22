/** Read-only inspection tools. Host side: host/commands/inspect.jsx. */
import { z } from "zod";
import { guideState } from "../guide.js";
import { knownUpdate } from "../update.js";
import { fromBridge, json, type ToolRegistry } from "./registry.js";
import { id, PropPath } from "./schemas.js";

export function registerInspectTools(r: ToolRegistry): void {
  const ro = { readOnly: true };

  r.tool(
    "get_project",
    "List project items with each comp's layers (id, name, kind, timing; layers_listed false where they are left out, on a comp of over 100 or a page with too many: use get_comp), the active comp id, AE version and project path. Filter by name (substring) or type; page with limit (200) / offset. If a newer ae-motion-mcp is known, an update field says how to update: tell the user.",
    {
      name: z.string().optional().describe("Only items whose name contains this"), type: z.enum(["comp", "footage", "folder"]).optional().describe("Only this item type"),
      limit: z.number().int().min(1).max(500).optional().describe("Most items per page (default 200)"), offset: z.number().int().min(0).optional().describe("Items to skip (next_offset of the previous page)"),
    },
    async (a) => {
      const res = await r.deps.bridge.run("get_project", a);
      if (!res.ok) return fromBridge(res);
      const update = knownUpdate();
      // until the model has read the guide, the first result it always asks for points to it
      const notes = { ...(update?.update_available ? { update } : {}), ...(guideState.read ? {} : { guide: "Not read yet: call guide for which tool does each job (with checked examples) before building" }) };
      return Object.keys(notes).length ? json({ ...(res.result as object), ...notes }) : fromBridge(res);
    },
    { ...ro, tooLargeHint: "Filter by name or type, or lower limit and page with offset" },
  );

  r.bridged(
    "get_comp",
    "Get composition settings and its layers, top first (id, name, kind, non-default in/out/start, parent, blend mode, flags). Big comps: filter by name (substring), kind or at (seconds: layers visible then), page with limit (default 150) / offset; kinds counts all layers.",
    {
      comp_id: id("Comp"), name: z.string().optional().describe("Only layers whose name contains this"), kind: z.enum(["text", "shape", "solid", "footage", "precomp", "null", "adjustment", "camera", "light", "mesh"]).optional().describe("Only layers of this kind"),
      at: z.number().min(0).optional().describe("Only layers visible at this time (s)"), limit: z.number().int().min(1).max(500).optional().describe("Most layers per page (default 150)"), offset: z.number().int().min(0).optional().describe("Layers to skip (next_offset of the previous page)"),
    },
    ro,
  );

  r.bridged(
    "get_layer",
    "Get a layer (or several: layer_ids): transform values, text, effects, expressions, marker count, masks, track matte, bounds (content: its layer-space box; comp: its place in the comp, null for 3D). What it has none of is left out. Values at `time` (default 0).",
    { layer_id: id("Layer").optional(), layer_ids: z.array(z.number().int()).min(1).optional().describe("Several layers at once (instead of layer_id)"), time: z.number().min(0).optional().describe("Read values at this time (s, default 0)") },
    { ...ro, tooLargeHint: "Pass fewer layer_ids" },
  );

  r.bridged(
    "list_properties",
    "Walk a layer's property tree and return names, match names, value types, values, keyframe counts and expressions. Use it to find property paths before set_property / set_keyframes.",
    { layer_id: id("Layer"), group_path: PropPath.optional(), depth: z.number().int().min(1).max(6).optional().describe("Levels to walk below the start (default 3)"), time: z.number().min(0).optional().describe("Read values at this time (s, default 0)"), all: z.boolean().optional().describe("Also markers, empty groups, unused layer styles, 3D options on 2D layers, full expressions") },
    { ...ro, tooLargeHint: "Pass group_path to list one group (e.g. [\"ADBE Transform Group\"]) and/or a smaller depth" },
  );

  r.bridged(
    "get_keyframes",
    "Read the keyframes of one property: time, value, in/out interpolation and temporal ease, plus any active expression; unanimated, its value. Returns every key that fits; next_offset when there are more (offset continues; limit caps a page). Use list_properties to find the path.",
    { layer_id: id("Layer"), path: PropPath, limit: z.number().int().min(1).optional().describe("Keys per page (default: as many as fit)"), offset: z.number().int().min(0).optional().describe("Keys to skip (next_offset of the previous page)") },
    { ...ro, tooLargeHint: "Pass a limit and page with offset" },
  );

  r.bridged(
    "find_effects",
    "Search installed effects by display name, match name or category. Page: limit (50) / offset; matched and next_offset when there are more.",
    { query: z.string().describe("Words to match in name, match name or category"), limit: z.number().int().min(1).max(200).optional().describe("Effects per page (default 50)"), offset: z.number().int().min(0).optional().describe("Effects to skip (next_offset of the previous page)") },
    { ...ro, tooLargeHint: "Narrow the query or lower limit" },
  );
}
