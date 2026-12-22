// The fixed project the evaluation asks about: a small coffee launch film. Built through the server's own tools, with
// no footage files, so it is the same on every computer. The answers in questions.xml come from the values here.
import type { Client } from "../../scripts/mcp-client.ts";

type Json = Record<string, any>;
type Step = { tool: string; args: Json; as?: string };

/** Call a tool and return its result; throws on an error result. */
export async function must(c: Client, tool: string, args: Json = {}): Promise<any> {
  const r = await c.call(tool, args);
  if (r.isError) throw new Error(`${tool} failed: ${JSON.stringify(r.value)}`);
  return r.value;
}

const FPS = 24;
const WHITE = [1, 1, 1], AMBER = [1, 0.7, 0.2], NAVY = [0.05, 0.08, 0.16];
const BLUR = "ADBE Gaussian Blur 2";
const layer = (as: string, comp: string, kind: string, options: Json): Step => ({ tool: "add_layer", as, args: { comp_id: comp, kind, options } });
const text = (as: string, name: string, words: string, size: number, y: number, more: Json = {}): Step =>
  layer(as, "$comp.id", "text", { name, text: words, text_style: { size, color: WHITE, justification: "center" }, position: [960, y], ...more });
const shape = (as: string, name: string, type: string, size: number[], position: number[], fill = AMBER, more: Json = {}): Step =>
  layer(as, "$comp.id", "shape", { name, shape: { type, size, fill }, position, ...more });
const blur = (of: string): Step => ({ tool: "apply_effect", args: { layer_id: `$${of}.id`, match_name: BLUR, params: { Blurriness: 20 } } });
const link = (children: string[], parent: string): Step => ({ tool: "link_layers", args: { layer_ids: children.map((x) => `$${x}.id`), parent_id: `$${parent}.id` } });

// each scene: a 10 s comp with a background, then its own steps
const SCENES: Record<string, Step[]> = {
  "Harbour dawn": [
    shape("sun", "Sun", "ellipse", [260, 260], [960, 420]), blur("sun"),
    text("t1", "Line 1", "Before the city wakes", 120, 760), text("t2", "Line 2", "5:40 am", 64, 860),
  ],
  Roastery: [
    shape("drum", "Drum", "ellipse", [420, 420], [600, 540]), shape("steam", "Steam", "ellipse", [180, 400], [640, 260], WHITE), blur("steam"),
    { tool: "edit_effect", args: { layer_id: "$steam.id", effect_index: 1, action: "disable" } },
    shape("heat", "Heat haze", "rect", [500, 60], [600, 800]), blur("heat"),
    text("t1", "Line 1", "Sixteen minutes", 150, 480, { position: [1300, 480] }), text("t2", "Line 2", "at 205 degrees", 72, 600, { position: [1300, 600] }),
  ],
  Pour: [
    shape("cup", "Cup", "rect", [300, 260], [960, 760], WHITE), shape("glow", "Cup glow", "ellipse", [520, 520], [960, 760]), blur("glow"),
    shape("kettle", "Kettle", "rect", [220, 160], [1240, 360], [0.6, 0.6, 0.65]), shape("table", "Table", "rect", [1920, 160], [960, 1000], [0.3, 0.2, 0.15]),
    { tool: "set_keyframes", args: { layer_id: "$kettle.id", path: "rotation", keys: [{ t: 0.5, v: 0 }, { t: 1.5, v: -35 }, { t: 3.5, v: -35 }, { t: 4.2, v: 0 }] } },
    { tool: "set_expression", args: { layer_id: "$glow.id", path: "opacity", expression: 'Math.abs(thisComp.layer("Kettle").transform.rotation) * 2' } },
  ],
  Tasting: [text("t1", "Line 1", "Bright, then sweet", 120, 540), shape("s1", "Spoon", "rect", [500, 30], [960, 760], WHITE)],
  Offer: [
    text("head", "Headline", "Two bags for the price of one", 110, 420),
    { tool: "set_text", args: { layer_id: "$head.id", ranges: [{ match: "bags", color: AMBER }] } },
    shape("badge", "Price badge", "star", [300, 300], [960, 720]),
    { tool: "set_keyframes", args: { layer_id: "$badge.id", path: "rotation", keys: [{ t: 0, v: -20 }, { t: 0.5, v: 14 }, { t: 0.875, v: -4 }, { t: 1.25, v: 0 }] } },
  ],
  Map: [
    text("t1", "Street", "Harbour Road", 96, 420), text("t2", "Place", "Pier 9", 88, 560), text("t3", "Hours", "Open from six", 54, 680),
    text("old", "Old address", "12 Mill Lane", 140, 860), { tool: "set_layer", args: { layer_id: "$old.id", enabled: false } },
    layer("cam", "$comp.id", "camera", { name: "Map camera" }),
    { tool: "set_keyframes", args: { layer_id: "$cam.id", path: ["ADBE Camera Options Group", "ADBE Camera Zoom"], keys: [{ t: 0, v: 1000, interp: "linear" }, { t: 4, v: 2000, interp: "linear" }] } },
  ],
  "End card": [
    shape("ring", "Ring", "ellipse", [320, 320], [960, 400]), shape("dot", "Dot", "ellipse", [40, 40], [1100, 300], WHITE), shape("mark", "Mark", "star", [120, 120], [960, 400], WHITE),
    text("word", "Wordmark", "Pier Nine Coffee", 130, 680), text("tag", "Tagline", "Roasted by the water", 60, 780), shape("line", "Underline", "rect", [420, 6], [960, 820]),
    text("legal", "Legal", "While stocks last", 36, 1000), layer("rig", "$comp.id", "null", { name: "Logo rig", position: [960, 540] }),
    link(["ring", "mark", "word"], "rig"), link(["dot"], "ring"), link(["tag"], "word"), link(["line"], "tag"),
  ],
};
// the film's order differs from the order the scenes are listed in, and Tasting is left out
const CUT: [scene: string, start: number, end: number][] = [["Harbour dawn", 0, 5], ["Roastery", 5, 11], ["Map", 11, 16.5], ["Pour", 16.5, 21], ["Offer", 21, 28], ["End card", 28, 36]];
const MUSIC: [time: number, comment: string][] = [[4.5, "strings in"], [11.25, "lift"], [20.5, "drop"], [29, "outro"]];
const CAPTIONS = 180, OFF = 13; // switched off: near the bottom of the stack, past the first page of get_comp
const WORDS = ["The boats go out", "before the light", "and the ovens", "are already warm", "We roast small", "sixteen minutes", "never more", "Listen for the crack", "then let it rest"];

/** Replace the open project with the evaluation's; returns its comp ids by name. */
export async function buildFixture(c: Client): Promise<Record<string, number>> {
  await must(c, "open_project", { new: true, discard_unsaved: true });
  const ids: Record<string, number> = {};
  for (const [name, steps] of Object.entries(SCENES)) {
    const made = await must(c, "batch", {
      results: "all",
      steps: [
        { tool: "create_comp", as: "comp", args: { name, width: 1920, height: 1080, fps: FPS, duration: 10, bg_color: NAVY } },
        { tool: "set_item", args: { item_id: "$comp.id", folder: "Scenes" } }, layer("bg", "$comp.id", "solid", { name: "Background", color: NAVY }), ...steps,
      ],
    });
    ids[name] = made.results[0].id;
  }
  const film = await must(c, "create_comp", { name: "Launch film", width: 1920, height: 1080, fps: FPS, duration: 36 });
  ids["Launch film"] = film.id;
  await must(c, "batch", {
    results: "none",
    steps: [
      ...CUT.map(([scene, start, out]) => ({ tool: "add_layer", args: { comp_id: film.id, kind: "precomp", options: { item_id: ids[scene], start, out } } })),
      ...MUSIC.map(([time, comment]) => ({ tool: "add_marker", args: { comp_id: film.id, time, comment } })),
    ],
  });
  const caps = await must(c, "create_comp", { name: "Captions 9x16", width: 1080, height: 1920, fps: FPS, duration: 220 });
  ids["Captions 9x16"] = caps.id;
  let frame = 0;
  const steps: Step[] = [];
  for (let i = 0; i < CAPTIONS; i++) {
    const length = 18 + ((i * 7) % 23), at = frame / FPS;
    steps.push({ tool: "add_layer", args: { options: { name: `cap ${String(i + 1).padStart(3, "0")}`, text: i === OFF ? "The tide sets the clock" : WORDS[i % WORDS.length], in: at, out: (frame + length) / FPS } }, as: `c${i}` });
    if (i === OFF) steps.push({ tool: "set_layer", args: { layer_id: `$c${i}.id`, enabled: false } });
    frame += length;
  }
  for (let i = 0; i < steps.length; i += 50) {
    await must(c, "batch", { results: "none", steps: steps.slice(i, i + 50), defaults: { add_layer: { comp_id: caps.id, kind: "text", options: { text_style: { size: 84, color: WHITE, justification: "center" }, position: [540, 1200] } } } });
  }
  return ids;
}

/** Everything get_comp and get_layer say about the fixture's comps, to notice a run that changed them. */
export async function fingerprint(c: Client, ids: Record<string, number>): Promise<string> {
  const out: unknown[] = [];
  for (const id of Object.values(ids)) {
    let offset: number | undefined = 0;
    while (offset !== undefined) {
      const page: Json = await must(c, "get_comp", { comp_id: id, offset });
      delete page.time; // the playhead may move
      out.push(page);
      if (page.num_layers < 50) for (const l of page.layers) out.push(await must(c, "get_layer", { layer_id: l.id }));
      offset = page.next_offset;
    }
  }
  return JSON.stringify(out);
}
