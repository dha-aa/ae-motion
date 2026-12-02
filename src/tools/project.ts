/** Project and composition tools. Host side: host/commands/project.jsx. */
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { AeToolError } from "../errors.js";
import { assertAllowed, toAe } from "../sandbox.js";
import { fromBridge, json, type ToolRegistry } from "./registry.js";
import { Color, FolderRef, id, InterpretShape } from "./schemas.js";

// Factories rather than shared instances: a zod schema reused within one object is emitted as a JSON Schema $ref.
const dimension = () => z.number().int().min(1).max(30000);
const fps = () => z.number().min(1).max(120);

/** Copy the saved project to snapshots/<name>_NNN[_note].aep next to it; the number counts up from the last copy. */
export function snapshot(proj: string, note?: string): { snapshot: string; snapshots: number } {
  const dir = path.join(path.dirname(proj), "snapshots");
  fs.mkdirSync(dir, { recursive: true });
  const ext = path.extname(proj), base = path.basename(proj, ext);
  const nums = fs.readdirSync(dir)
    .filter((f) => f.startsWith(base + "_"))
    .map((f) => Number(/^(\d+)/.exec(f.slice(base.length + 1))?.[1] ?? NaN))
    .filter((x) => Number.isFinite(x));
  const n = (nums.length ? Math.max(...nums) : 0) + 1;
  const slug = note ? "_" + note.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) : "";
  const dest = assertAllowed(path.join(dir, `${base}_${String(n).padStart(3, "0")}${slug}${ext}`));
  fs.copyFileSync(proj, dest);
  return { snapshot: dest, snapshots: nums.length + 1 };
}

export function registerProjectTools(r: ToolRegistry): void {
  r.tool(
    "save_project",
    "Save the project. With path it does Save As (.aep or .aepx, inside the allowed folders; pass overwrite to replace an existing file). Without path it saves in place, which needs a project that has been saved once. render_start needs a saved project. clean: true first removes footage no comp uses (removed_footage counts it). snapshot: true also keeps a numbered copy in snapshots/ next to the project (note labels it); open_project on that copy goes back to it exactly.",
    { path: z.string().optional().describe("Save As this .aep / .aepx (default: save in place)"), overwrite: z.boolean().optional().describe("Replace an existing file at path"), clean: z.boolean().optional().describe("First remove footage no comp uses"), snapshot: z.boolean().optional().describe("Also keep a numbered copy in snapshots/"), note: z.string().max(60).optional().describe("Label for the snapshot's file name") },
    async (a) => {
      const args: Record<string, unknown> = {};
      if (a.path !== undefined) {
        const target = assertAllowed(a.path);
        // the host can't create folders under UXP (no synchronous mkdir there), so the folder is made here
        if (/\.aepx?$/i.test(target)) fs.mkdirSync(path.dirname(target), { recursive: true });
        args.path = toAe(target);
      }
      if (a.overwrite !== undefined) args.overwrite = a.overwrite;
      if (a.clean !== undefined) args.clean = a.clean;
      const res = await r.deps.bridge.run("save_project", args);
      if (!res.ok || a.snapshot !== true) return fromBridge(res);
      const proj = (res.result as { project_path: string | null }).project_path;
      if (!proj || !fs.existsSync(proj)) throw new AeToolError("AE_ERROR", "The project was saved but its file was not found", "Save it with a path first");
      return json({ ...(res.result as object), ...snapshot(proj, a.note) });
    },
    { idempotent: false },
  );

  r.bridged(
    "open_project",
    "Open an After Effects project (.aep or .aepx, inside the allowed folders), or new: true for an empty one, replacing the open one. If the open project has unsaved changes it refuses, unless discard_unsaved is true (those changes are then lost; use save_project first to keep them). Returns the new project like get_project. Cannot be undone.",
    { path: z.string().optional().describe(".aep / .aepx file to open"), new: z.boolean().optional().describe("Start an empty project instead"), discard_unsaved: z.boolean().optional().describe("Drop the open project's unsaved changes") },
    { paths: ["path"] },
  );

  r.bridged("create_comp", "Create a composition and open it in the viewer.", {
    name: z.string().describe("Comp name"), width: dimension().describe("px"), height: dimension().describe("px"), fps: fps().describe("Frames per second"), duration: z.number().positive().describe("Seconds"), bg_color: Color.optional(),
  },
    { destructive: false });

  r.bridged(
    "set_comp",
    "Change comp settings; only the fields you pass change. work_area must fit inside the comp. motion_blur and frame_blending are the comp switches the layer switches need to render; shutter_angle default 180. guides adds layout guides (clear_guides removes the old ones first); the result lists them.",
    {
      comp_id: id("Comp"), name: z.string().optional().describe("Comp name"), width: dimension().optional().describe("px"), height: dimension().optional().describe("px"),
      fps: fps().optional().describe("Frames per second"), duration: z.number().positive().optional().describe("Seconds"), bg_color: Color.optional(), pixel_aspect: z.number().positive().optional().describe("Pixel aspect ratio (1 = square)"),
      work_area: z.strictObject({ start: z.number().min(0).optional(), duration: z.number().positive().optional() }).optional().describe("{start, duration} in seconds, inside the comp"),
      motion_blur: z.boolean().optional().describe("Comp motion blur switch (layers need theirs too)"), shutter_angle: z.number().min(0).max(720).optional().describe("Motion blur shutter angle, degrees (default 180)"), shutter_phase: z.number().min(-360).max(360).optional().describe("Motion blur shutter phase, degrees"), frame_blending: z.boolean().optional().describe("Comp frame blending switch (layers need theirs too)"),
      renderer: z.string().optional().describe("3D renderer name; an unknown one lists those installed"),
      guides: z.array(z.strictObject({ orientation: z.enum(["horizontal", "vertical"]).describe("horizontal: a line across, at a y; vertical: at an x"), position: z.number().describe("px from the top / left, or percent with unit"), unit: z.enum(["px", "percent"]).optional().describe("Default px") })).optional().describe("Guides to add"),
      clear_guides: z.boolean().optional().describe("Remove the comp's guides first"),
    },
    { idempotent: true },
  );

  r.bridged(
    "import_footage",
    "Import a file, or several (paths), into the project. as: sequence (path is its first frame), comp / comp_cropped (a layered PSD or Illustrator file as a comp of its layers). fps, loop and alpha set the footage's interpretation (set_item changes them later). folder files the imports. All files are checked before any is imported.",
    {
      path: z.string().optional().describe("File to import"), paths: z.array(z.string()).min(1).max(50).optional().describe("Several files (instead of path)"),
      as: z.enum(["footage", "sequence", "comp", "comp_cropped"]).optional().describe("footage (default), sequence (path = first frame), or a layered file as a comp"), ...InterpretShape, folder: FolderRef.optional(), name: z.string().optional().describe("Item name (default: the file name)"),
    },
    { paths: ["path", "paths"], destructive: false },
  );

  r.bridged(
    "set_item",
    "Change a project item (comp, footage or folder): name, comment, label (0-16), folder (null: top level); footage interpretation (fps, loop, alpha); file swaps the footage's file for every layer that uses it (sequence: file is a sequence's first frame); proxy sets a lighter stand-in file to work with (renders still use the original unless use_proxy).",
    {
      item_id: id("Item"), name: z.string().optional().describe("New name"), comment: z.string().optional().describe("Item comment"), label: z.number().int().min(0).max(16).optional().describe("Label color (0 none)"),
      folder: FolderRef.nullable().optional().describe("Folder id or top-level folder name; null: top level"), ...InterpretShape, file: z.string().optional().describe("New file for this footage (every layer using it changes)"), sequence: z.boolean().optional().describe("file is the first frame of an image sequence"),
      proxy: z.string().nullable().optional().describe("A smaller stand-in file to work with (null removes it)"), use_proxy: z.boolean().optional().describe("Work with the proxy (true) or the original (false)"),
    },
    { paths: ["file", "proxy"], idempotent: true },
  );

  r.bridged(
    "clean_project",
    "Tidy the project; each option runs only when passed, and the result counts what it changed. consolidate merges duplicate imports of the same file into one item; remove_unused deletes footage no comp uses; reduce_to keeps only these comps and what they use (everything else is deleted); replace_font swaps one font for another in every text layer.",
    {
      consolidate: z.boolean().optional().describe("Merge duplicate footage items"), remove_unused: z.boolean().optional().describe("Delete footage no comp uses"),
      reduce_to: z.array(id("Comp")).min(1).optional().describe("Keep only these comps and what they use"),
      replace_font: z.strictObject({ from: z.string().describe("PostScript name in use"), to: z.string().describe("PostScript name to use instead") }).optional().describe("Swap a font in every text layer"),
    },
    { idempotent: false },
  );

  r.bridged(
    "delete_item",
    "Delete a project item (comp, footage or folder) by id. Refuses items that are used in comps, and non-empty folders, unless force is true (force also deletes the layers that use the item).",
    { item_id: id("Item"), force: z.boolean().optional().describe("Also delete layers that use it, or a non-empty folder") },
    { idempotent: true },
  );
}
