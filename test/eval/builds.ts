// Build jobs: a request in plain words, and a check of what is in After Effects afterwards. The checks look at the
// outcome (bounds, values over time, pixels), not at which tools were used, so any good way of doing it passes.
import { PNG } from "pngjs";
import type { Client } from "../../scripts/mcp-client.ts";
import { must } from "./fixture.ts";

type Json = Record<string, any>;
/** setup makes the job's comp; check returns what is wrong (nothing: passed). */
export type Build = { name: string; ask: string; setup: (c: Client) => Promise<Json>; check: (c: Client, s: Json) => Promise<string[]> };

const near = (a: number, b: number, tol: number): boolean => Math.abs(a - b) <= tol;
const comp = async (c: Client, name: string, duration = 6): Promise<number> => (await must(c, "create_comp", { name, width: 1920, height: 1080, fps: 24, duration, bg_color: [0.05, 0.08, 0.16] })).id;
const add = async (c: Client, comp_id: number, kind: string, options: Json): Promise<number> => (await must(c, "add_layer", { comp_id, kind, options })).id;
const layersAt = async (c: Client, ids: number[], time: number): Promise<Json[]> => (await must(c, "get_layer", { layer_ids: ids, time })).layers;
const list = async (c: Client, comp_id: number): Promise<Json[]> => (await must(c, "get_comp", { comp_id })).layers;

const HEIGHTS = [200, 340, 280, 460, 600], BASE = 900;
const CLIPS = [[0, 3], [3.5, 6], [7, 9.5], [11, 14]];

export const BUILDS: Build[] = [
  {
    name: "title",
    ask: 'In the comp "Title test", add the headline "Fresh by seven" in the centre of the frame and have it fade in over the first half second. Nothing else.',
    setup: async (c) => ({ comp: await comp(c, "Title test") }),
    check: async (c, s) => {
      const bad: string[] = [], texts = (await list(c, s.comp)).filter((l) => l.kind === "text");
      if (texts.length !== 1) return [`expected 1 text layer, found ${texts.length}`];
      const id = texts[0].id, words = (await must(c, "get_text", { layer_id: id })).text;
      if (words !== "Fresh by seven") bad.push(`text is ${JSON.stringify(words)}`);
      const [l] = await layersAt(c, [id], 3), b = l.bounds.comp, x = (b.left + b.right) / 2, y = (b.top + b.bottom) / 2;
      if (!near(x, 960, 40) || !near(y, 540, 40)) bad.push(`centre is ${x.toFixed(0)}, ${y.toFixed(0)}`);
      const o: number[] = [];
      for (const t of [0, 0.25, 0.55]) o.push((await layersAt(c, [id], t))[0].transform.opacity);
      if (!(o[0] <= 1 && o[1] > 5 && o[1] < 99.5 && o[2] >= 99)) bad.push(`opacity at 0 / 0.25 / 0.55 s is ${o.map((v) => v.toFixed(0)).join(" / ")}`);
      return bad;
    },
  },
  {
    name: "bars",
    ask: 'In the comp "Bar chart", make the five bars grow up from the baseline one after another, left to right, each starting 0.1 seconds after the one before. When they are done they must look exactly as they do now.',
    setup: async (c) => {
      const id = await comp(c, "Bar chart"), bars: number[] = [];
      // added in a mixed order, so left to right is not the layer order
      for (const i of [2, 0, 4, 1, 3]) bars[i] = await add(c, id, "shape", { name: `Bar ${"CAEBD"[[2, 0, 4, 1, 3].indexOf(i)]}`, shape: { type: "rect", size: [160, HEIGHTS[i]], fill: [1, 0.7, 0.2] }, position: [480 + i * 240, BASE - HEIGHTS[i] / 2] });
      return { comp: id, bars };
    },
    check: async (c, s) => {
      const bad: string[] = [], half: (number | null)[] = s.bars.map(() => null);
      let offBase = 0;
      for (let f = 0; f <= 72; f++) {
        (await layersAt(c, s.bars, f / 24)).forEach((l, i) => {
          const b = l.bounds?.comp, h = b ? b.bottom - b.top : 0;
          if (h > 4) offBase = Math.max(offBase, Math.abs(b.bottom - BASE));
          if (half[i] === null && h >= HEIGHTS[i] / 2) half[i] = f / 24;
        });
      }
      if (offBase > 3) bad.push(`a bar leaves the baseline by ${offBase.toFixed(0)} px`);
      if (half[0] === 0) bad.push("the first bar is already there at 0 s");
      const gaps = half.slice(1).map((t, i) => (t === null || half[i] === null ? NaN : t - half[i]!));
      if (!gaps.every((g) => near(g, 0.1, 0.05))) bad.push(`bars follow each other by ${gaps.map((g) => g.toFixed(2)).join(", ")} s`);
      (await layersAt(c, s.bars, 5)).forEach((l, i) => {
        const b = l.bounds.comp;
        if (!near(b.bottom, BASE, 2) || !near(b.bottom - b.top, HEIGHTS[i], 2) || !near((b.left + b.right) / 2, 480 + i * 240, 2)) bad.push(`bar ${i + 1} ends in a different place or size`);
      });
      return bad;
    },
  },
  {
    name: "gaps",
    ask: 'In the comp "Rough cut", close the gaps between the clips so each one starts exactly when the one before it ends. Keep their order and lengths.',
    setup: async (c) => {
      const id = await comp(c, "Rough cut", 20), clips: number[] = [];
      for (const [i, [from, to]] of CLIPS.entries()) clips.push(await add(c, id, "solid", { name: `Clip ${i + 1}`, color: [0.2 * i, 0.4, 0.6], in: from, out: to }));
      return { comp: id, clips };
    },
    check: async (c, s) => {
      const rows = await list(c, s.comp), bad: string[] = [];
      let at = 0;
      s.clips.forEach((id: number, i: number) => {
        const l = rows.find((r) => r.id === id), length = CLIPS[i][1] - CLIPS[i][0];
        if (!l) return bad.push(`clip ${i + 1} is gone`);
        if (!near(l.in ?? 0, at, 0.01) || !near(l.out ?? 20, at + length, 0.01)) bad.push(`clip ${i + 1} is ${l.in ?? 0}-${l.out ?? 20} s, not ${at}-${at + length}`);
        at += length;
      });
      if (rows.length !== CLIPS.length) bad.push(`${rows.length} layers instead of ${CLIPS.length}`);
      return bad;
    },
  },
  {
    name: "price",
    ask: 'The price in the comp "Price card" is now $39 instead of $49. Update it and keep everything else exactly as it is.',
    setup: async (c) => {
      const id = await comp(c, "Price card"), l = await add(c, id, "text", { name: "Price", text: "$49", text_style: { size: 240, color: [1, 1, 1], justification: "center" }, position: [960, 600] });
      await must(c, "set_text", { layer_id: l, ranges: [{ start: 0, end: 1, size: 120, color: [1, 0.7, 0.2] }] });
      await must(c, "set_keyframes", { layer_id: l, path: "scale", keys: [{ t: 0, v: [0, 0] }, { t: 0.5, v: [110, 110] }, { t: 0.75, v: [100, 100] }] });
      return { comp: id, l, text: await must(c, "get_text", { layer_id: l }), keys: JSON.stringify(await must(c, "get_keyframes", { layer_id: l, path: "scale" })) };
    },
    check: async (c, s) => {
      const bad: string[] = [], rows = await list(c, s.comp), now = await must(c, "get_text", { layer_id: s.l });
      if (rows.length !== 1) bad.push(`${rows.length} layers instead of 1`);
      if (now.text !== "$39") bad.push(`text is ${JSON.stringify(now.text)}`);
      // styling only: the words differ, also inside each range
      const look = (t: Json): string => JSON.stringify({ ...t, text: "", ranges: (t.ranges ?? []).map((r: Json) => ({ ...r, text: "" })) });
      if (look(now) !== look(s.text)) bad.push(`the text's styling changed: size ${s.text.size} with ${s.text.ranges?.length ?? 0} restyled parts is now ${now.size} with ${now.ranges?.length ?? 0}`);
      if (JSON.stringify(await must(c, "get_keyframes", { layer_id: s.l, path: "scale" })) !== s.keys) bad.push("the animation changed");
      return bad;
    },
  },
  {
    name: "push-in",
    ask: 'In the comp "Depth", make the camera push in 400 pixels toward what it looks at over the first 3 seconds, starting and stopping gently.',
    setup: async (c) => {
      const id = await comp(c, "Depth");
      await add(c, id, "solid", { name: "Wall", color: [0.3, 0.3, 0.4], position: [960, 540, 600] });
      await add(c, id, "text", { name: "Sign", text: "Pier 9", position: [960, 540, 0] });
      return { comp: id, cam: await add(c, id, "camera", { name: "Camera" }) };
    },
    check: async (c, s) => {
      const away = async (time: number): Promise<number> => {
        const k = await must(c, "get_camera", { layer_id: s.cam, time });
        return Math.hypot(...[0, 1, 2].map((i) => k.position[i] - k.point_of_interest[i]));
      };
      const [d0, early, d3, late] = [await away(0), await away(0.3), await away(3), await away(5)], bad: string[] = [];
      if (!near(d0 - d3, 400, 5)) bad.push(`it moved ${(d0 - d3).toFixed(0)} px closer`);
      if (!near(late, d3, 1)) bad.push("it keeps moving after 3 s");
      if (!(d0 - early < 32)) bad.push(`it does not start gently (${(d0 - early).toFixed(0)} px in 0.3 s; steady speed is 40)`);
      return bad;
    },
  },
  {
    name: "cut-out",
    ask: 'In the comp "Portrait", show the "Photo" layer only inside the round "Circle" shape.',
    setup: async (c) => {
      const id = await comp(c, "Portrait");
      await add(c, id, "solid", { name: "Photo", color: [0, 0.8, 0.2] });
      return { comp: id, circle: await add(c, id, "shape", { name: "Circle", shape: { type: "ellipse", size: [500, 500], fill: [1, 1, 1] }, position: [700, 540] }) };
    },
    check: async (c, s) => {
      const r = await c.call("preview_frame", { comp_id: s.comp, time: 1, size: 960 }), bad: string[] = [];
      if (r.isError || !r.imageData[0]) return ["no preview"];
      const png = PNG.sync.read(Buffer.from(r.imageData[0], "base64")), scale = png.width / 1920;
      const green = (x: number, y: number): boolean => { const i = (Math.round(y * scale) * png.width + Math.round(x * scale)) * 4; return png.data[i + 1] > 150 && png.data[i] < 80; };
      for (const [x, y] of [[700, 540], [700, 330], [900, 540]]) if (!green(x, y)) bad.push(`the photo is missing at ${x}, ${y}`);
      for (const [x, y] of [[480, 320], [1100, 540], [1800, 100]]) if (green(x, y)) bad.push(`the photo still shows at ${x}, ${y}`);
      return bad;
    },
  },
];
