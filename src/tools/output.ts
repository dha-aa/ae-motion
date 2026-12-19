/**
 * Preview and render tools. preview_frame renders one PNG through the bridge; render_* run aerender in the
 * background (src/render/manager.ts). Host side: host/commands/output.jsx (preview_frame, prepare_render).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { TIMEOUTS } from "../config.js";
import { contactSheet, shrinkPng } from "../render/image.js";
import { toAe } from "../sandbox.js";
import { errorResult, fromBridge, json, progressTo, type ToolRegistry } from "./registry.js";
import { id } from "./schemas.js";

const PREVIEW_DIR = path.join(os.tmpdir(), "ae-motion-mcp");

/** A PNG is complete once it ends with its IEND chunk (length 0, "IEND", CRC): the last 12 bytes. */
function pngComplete(p: string): boolean {
  let fd: number | undefined;
  try {
    fd = fs.openSync(p, "r");
    const size = fs.fstatSync(fd).size;
    if (size < 20) return false;
    const tail = Buffer.alloc(12);
    fs.readSync(fd, tail, 0, 12, size - 12);
    return tail.readUInt32BE(0) === 0 && tail.toString("latin1", 4, 8) === "IEND";
  } catch {
    return false;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/**
 * Wait until After Effects has finished writing the PNG: saveFrameToPng returns before the file is written (35-50 ms
 * later for a light frame, seconds for heavy 3D). Polled every 10 ms and done as soon as the IEND chunk is there.
 */
async function waitForFile(p: string, timeoutMs: number): Promise<boolean> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (pngComplete(p)) return true;
    await new Promise((r) => setTimeout(r, 10));
  }
  return false;
}

export function registerOutputTools(r: ToolRegistry): void {
  const { bridge, renders } = r.deps;

  r.tool(
    "preview_frame",
    "Render comp frames and return them as one image (several times are tiled left to right, top to bottom). Images cost tokens by size: keep the default size, and pass several times in one call rather than calling once per time. In an edit, scene / scenes name the precomp each frame shows.",
    {
      comp_id: id("Comp"),
      time: z.union([z.number().min(0), z.array(z.number().min(0)).min(1).max(9)]).describe("Seconds, or up to 9 times for a contact sheet"),
      size: z.number().int().min(64).max(4096).optional().describe("Longest edge of the returned image in px (default 768, or 1152 for several times)"),
    },
    async (a, extra) => {
      fs.mkdirSync(PREVIEW_DIR, { recursive: true });
      const times = Array.isArray(a.time) ? a.time : [a.time];
      const files: string[] = [];
      // the long side each frame needs in the returned image: the host renders no finer than that
      const edge = times.length === 1 ? (a.size ?? 768) : Math.ceil((a.size ?? 1152) / Math.ceil(Math.sqrt(times.length)));
      const scenes: (string | null)[] = [];
      // a contact sheet of heavy frames can take minutes: progress after each frame
      const progress = progressTo(extra, times.length);
      for (const t of times) {
        const out = path.join(PREVIEW_DIR, `preview_${a.comp_id}_${String(t).replace(".", "_")}_${Date.now()}.png`);
        const res = await bridge.run("preview_frame", { comp_id: a.comp_id, time: t, output_path: toAe(out), max_edge: edge }, TIMEOUTS.preview, extra?.mcpReq?.signal);
        if (!res.ok) return fromBridge(res);
        scenes.push((res.result as { scene?: string }).scene ?? null);
        if (!(await waitForFile(out, TIMEOUTS.previewFile))) {
          return errorResult({
            code: "AE_ERROR",
            message: `After Effects reported success but no PNG was written within ${TIMEOUTS.previewFile / 1000} seconds`,
            hint: "Heavy 3D scenes can take a while; try again, or preview a simpler time",
          });
        }
        files.push(out);
        await progress(files.length, `frame at ${t} s`);
      }
      const pngs = files.map((f) => fs.readFileSync(f));
      // the files on disk stay full size; only the copy sent to the model is shrunk
      const img = pngs.length === 1 ? shrinkPng(pngs[0], a.size ?? 768) : contactSheet(pngs, a.size ?? 1152);
      const info: Record<string, unknown> = pngs.length === 1 ? { path: files[0] } : { times, dir: PREVIEW_DIR };
      // in an edit (a comp of precomps), which scene each frame shows: "S09b Cairo Street" rather than a guess
      if (pngs.length === 1) { if (scenes[0]) info.scene = scenes[0]; }
      else if (scenes.some((s) => s)) info.scenes = scenes;
      return {
        content: [
          { type: "text", text: JSON.stringify(info) },
          { type: "image", data: img.toString("base64"), mimeType: "image/png" },
        ],
      };
    },
    { readOnly: true },
  );

  r.tool(
    "render_start",
    "Only when the user asks for a render. Save the project (saved once before) and start a background aerender job; poll render_status with the job_id. om_template / rs_template: output-module / render-settings template names (the output module picks the file extension). software: Mercury Software Only (fixes GPU failures). With ffmpeg the result is checked (black/frozen/silent spans, loudness; verify false skips); deliver: H.264 MP4 at loudness (-14 LUFS); audio_only: the mix. Renders the whole comp (not the work area); start / end (s) a part, draft: true a fast low-quality look at the motion.",
    {
      comp_id: id("Comp"), output_path: z.string().describe("File to write (the output module picks the extension)"), om_template: z.string().optional().describe("Output module template name"), rs_template: z.string().optional().describe("Render settings template name"), overwrite: z.boolean().optional().describe("Replace an existing file"), software: z.boolean().optional().describe("Mercury Software Only (avoids GPU failures)"),
      verify: z.boolean().optional().describe("Check the file with ffmpeg (default true)"), deliver: z.boolean().optional().describe("Also make an H.264 MP4 at loudness"), loudness: z.number().min(-40).max(-5).optional().describe("LUFS target for deliver (default -14)"), audio_only: z.boolean().optional().describe("Render only the audio mix"),
      start: z.number().min(0).optional().describe("Render from (s)"), end: z.number().positive().optional().describe("Render to (s)"), draft: z.boolean().optional().describe("Fast low-quality render"),
    },
    async (a) => json(await renders.start(a)),
  );

  r.tool(
    "render_status",
    "Get state (running|done|failed|canceled), percent, frames, eta_s, poll_after_s (wait that long), phase, check (issues in the file), errors + hint, log tail, file written.",
    { job_id: z.string().describe("From render_start") },
    async (a) => json(renders.status(a.job_id)),
    { readOnly: true },
  );

  r.tool("render_cancel", "Cancel a running render job.", { job_id: z.string().describe("From render_start") }, async (a) => json(renders.cancel(a.job_id)), { destructive: false, idempotent: true });
}
