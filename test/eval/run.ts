// Evaluation: can a model that has only ae-motion's tools answer questions about a project and do small jobs in it?
// Runs Claude Code headless (`claude -p`, so it uses your Claude plan or API key) once per task against real After
// Effects, and writes a report with each task's result, tool calls, tool errors and the model's comments on the tools.
//
//   npm run build && node test/eval/run.ts --yes [--model claude-opus-5-6] [--only word] [--out folder] [--setup]
//
// Replaces the project open in After Effects with a new, unsaved one. Not part of `npm test`.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SERVER, startClient } from "../../scripts/mcp-client.ts";
import { BUILDS } from "./builds.ts";
import { buildFixture, fingerprint } from "./fixture.ts";

type Json = Record<string, any>;
type Task = { name: string; ask: string; grade: (answer: string) => Promise<string[]> };
type Run = { answer: string; feedback: string; calls: string[]; errors: string[]; seconds: number; cost: number; failure: string };

const argv = process.argv.slice(2);
const option = (name: string): string | undefined => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
if (!argv.includes("--yes")) {
  console.error("The evaluation replaces the project open in After Effects with a new, unsaved one, and uses your Claude plan. Save your work, then run with --yes.");
  process.exit(2);
}
const model = option("--model") ?? "claude-opus-5-6", only = option("--only");
const out = path.resolve(option("--out") ?? path.join(os.tmpdir(), "ae-motion-eval"));
const AT_ONCE = 4, TASK_MS = 240_000, TASK_USD = "1";
fs.mkdirSync(out, { recursive: true });

const RULES = `Do the task with the ae-motion tools, without asking questions. Then end your reply with:
<feedback>What in the tools (names, arguments, results, errors) slowed you down or misled you, in one or two sentences; "none" if nothing did</feedback>
<response>Only the answer itself, in the form asked for: a name, word or number, never a sentence; for a job in the project: done, or what is missing</response>`;
// never needed here, and they would leave the project, the disk or the machine changed for the other tasks
const NOT_ALLOWED = ["render_start", "open_project", "save_project", "delete_item", "run_jsx"].map((t) => `mcp__ae-motion__${t}`);

const tag = (text: string, name: string): string => [...text.matchAll(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`, "g"))].at(-1)?.[1].trim() ?? "";
const plain = (s: string): string => s.trim().replace(/^["'“”]+|["'“”.]+$/g, "").toLowerCase();

const config = path.join(out, "mcp.json"), cwd = fs.mkdtempSync(path.join(os.tmpdir(), "ae-motion-eval-cwd-")); // an empty folder: no CLAUDE.md to read
fs.writeFileSync(config, JSON.stringify({ mcpServers: { "ae-motion": { command: process.execPath, args: [SERVER], env: { AE_MCP_UPDATE_CHECK: "0" } } } }));

function ask(task: Task): Promise<Run> {
  return new Promise((resolve) => {
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const k of ["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT"]) delete env[k]; // so it also runs from inside Claude Code
    const started = Date.now(), run: Run = { answer: "", feedback: "", calls: [], errors: [], seconds: 0, cost: 0, failure: "" };
    const p = spawn("claude", ["-p", task.ask, "--model", model, "--append-system-prompt", RULES, "--strict-mcp-config", "--mcp-config", config, "--tools", "ToolSearch", "--setting-sources", "",
      "--no-session-persistence", "--allowedTools", "mcp__ae-motion", "--disallowedTools", ...NOT_ALLOWED, "--max-budget-usd", TASK_USD, "--output-format", "stream-json", "--verbose"], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let text = "", err = "";
    const timer = setTimeout(() => { run.failure = `no answer within ${TASK_MS / 1000} s`; p.kill(); }, TASK_MS);
    p.stdout.on("data", (d) => { text += d; });
    p.stderr.on("data", (d) => { err += d; });
    p.on("error", (e) => { run.failure = `claude did not start: ${e.message}`; });
    p.on("close", () => {
      clearTimeout(timer);
      fs.writeFileSync(path.join(out, `${task.name}.jsonl`), text);
      const names = new Map<string, string>();
      for (const line of text.split("\n")) {
        let m: Json;
        try { m = JSON.parse(line); } catch { continue; }
        if (m.type === "result") {
          run.answer = tag(String(m.result ?? ""), "response"); run.feedback = tag(String(m.result ?? ""), "feedback"); run.cost = m.total_cost_usd ?? 0;
          if (m.is_error) run.failure ||= String(m.result ?? m.subtype);
        }
        for (const b of Array.isArray(m.message?.content) ? m.message.content : []) {
          if (b.type === "tool_use" && b.name !== "ToolSearch") { const n = String(b.name).replace("mcp__ae-motion__", ""); names.set(b.id, n); run.calls.push(n); }
          if (b.type === "tool_result" && b.is_error && names.has(b.tool_use_id)) run.errors.push(`${names.get(b.tool_use_id)}: ${JSON.stringify(b.content).slice(0, 500)}`);
        }
      }
      run.seconds = (Date.now() - started) / 1000;
      // a finished job without the closing tag is still judged by what is in the project; a question then has no answer
      if (!text.includes('"type":"result"')) run.failure ||= err.trim().slice(0, 300) || "claude ended without a result";
      resolve(run);
    });
  });
}

const c = await startClient();
const ids = await buildFixture(c), before = await fingerprint(c, ids);
const xml = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "questions.xml"), "utf8");
const questions: Task[] = [...xml.matchAll(/<question>([\s\S]*?)<\/question>\s*<answer>([\s\S]*?)<\/answer>/g)].map(([, q, a], i) => ({
  name: `question-${i + 1}`, ask: q.trim(), grade: async (got) => (plain(got) === plain(a) ? [] : [`answered ${JSON.stringify(got)}, expected ${JSON.stringify(a.trim())}`]),
}));
const wanted = (t: { name: string; ask: string }): boolean => !only || t.name.includes(only);

const rows: { task: Task; run: Run; bad: string[] }[] = [];
async function runAll(tasks: Task[]): Promise<void> {
  const queue = [...tasks];
  await Promise.all(Array.from({ length: AT_ONCE }, async () => {
    for (let task = queue.shift(); task; task = queue.shift()) {
      const run = await ask(task), bad = run.failure ? [run.failure] : [];
      try { bad.push(...await task.grade(run.answer)); } catch (e) { bad.push(`could not be checked: ${(e as Error).message}`); }
      rows.push({ task, run, bad });
      console.log(`${bad.length ? "FAIL" : "PASS"}  ${task.name}  (${run.calls.length} calls, ${run.errors.length} errors, ${run.seconds.toFixed(0)} s)${bad.length ? "  " + bad.join("; ") : ""}`);
    }
  }));
}

if (argv.includes("--setup")) { console.log("Built the evaluation's project; nothing was asked."); c.close(); process.exit(0); }
// the questions first: the build jobs add comps to the project
await runAll(questions.filter(wanted));
const builds: Task[] = [];
for (const b of BUILDS) if (wanted(b)) { const s = await b.setup(c); builds.push({ name: b.name, ask: b.ask, grade: () => b.check(c, s) }); }
await runAll(builds);
const untouched = (await fingerprint(c, ids)) === before;
console.log(`${untouched ? "PASS" : "FAIL"}  comps no task was about are unchanged`);
c.close();
fs.rmSync(cwd, { recursive: true, force: true });

const order = [...questions, ...builds].map((t) => t.name);
rows.sort((a, b) => order.indexOf(a.task.name) - order.indexOf(b.task.name));
const passed = rows.filter((r) => !r.bad.length).length, sum = (f: (r: Run) => number): number => rows.reduce((n, r) => n + f(r.run), 0);
const summary = `${passed} of ${rows.length} passed with ${model}; ${sum((r) => r.calls.length)} tool calls, ${sum((r) => r.errors.length)} tool errors, $${sum((r) => r.cost).toFixed(2)} of usage`;
fs.writeFileSync(path.join(out, "report.md"), [
  "# ae-motion evaluation", "", `${summary}. Comps no task was about: ${untouched ? "unchanged" : "CHANGED"}.`, "",
  "| Task | Result | Calls | Errors | Seconds |", "|---|---|---|---|---|",
  ...rows.map(({ task, run, bad }) => `| ${task.name} | ${bad.length ? "FAIL" : "pass"} | ${run.calls.length} | ${run.errors.length} | ${run.seconds.toFixed(0)} |`),
  ...rows.flatMap(({ task, run, bad }) => ["", `## ${task.name}: ${bad.length ? "FAIL" : "pass"}`, "", task.ask, "", ...bad.map((b) => `- Wrong: ${b}`), `- Answer: ${run.answer || "(none)"}`, `- Calls: ${run.calls.join(", ")}`, ...run.errors.map((e) => `- Tool error: ${e}`), `- Feedback: ${run.feedback || "(none)"}`]), "",
].join("\n"));
console.log(`\n${summary}\nReport: ${path.join(out, "report.md")}`);
process.exit(passed === rows.length && untouched ? 0 : 1);
