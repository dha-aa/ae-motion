# Changing ae-motion: the rules

These rules are strict. Each one exists because breaking it once cost a broken release, a crashed After Effects, a
red CI run or a lost afternoon. The incident is noted under each rule; do not relax a rule without a better fix for
that incident. How-to material (setup, adding a tool step by step) is in
[docs/development.md](docs/development.md), the After Effects quirks in [host/CLAUDE.md](host/CLAUDE.md); this file
is what must be true before a change ships.

**Before anything else:** read `CLAUDE.md`, `host/CLAUDE.md` (the After Effects quirks), the "ExtendScript rules"
section of `docs/development.md`, and the code you are changing. Search for an existing tool or option before adding one.

## New here? Start here

```bash
git clone https://github.com/dha-aa/ae-motion.git && cd ae-motion
npm install
npm test            # builds, then runs every test; no After Effects needed
```

1. Read `CLAUDE.md` (what the pieces are and where they live) and skim the rules below.
2. To try your change in After Effects: `bash scripts/install.sh` (Windows: `.\scripts\install.ps1`), then reopen the
   AE Motion MCP panel. Not `node scripts/update.ts`: it switches you to the newest release
   ([docs/development.md](docs/development.md#setup-and-commands)).
3. Work on a branch, and open a pull request that says what changed, why, and what you checked in After Effects. Not
   sure an idea fits? Open an issue first: section 1 says what gets built.

---

## 1. Design: what to build

1. **General tools, not use-case tools.** A new capability is an option on an existing tool or one general tool,
   never a tool per scenario (no `add_chart`, `count_up`, `make_intro`). Ask: does this work for cases nobody
   mentioned yet?
2. **Ask before building anything large or visual-taste-heavy** (a new tool group, a character system, a style).
   Show a plan or one sample first. *Incident: a character rig and a clothing system were built, rebuilt three times
   for quality, then removed.*
3. **Keep tool definitions clear and lean.** There is no size limit (`npm test` prints the size). Never repeat in a
   description what the schema already says (enums, ranges), and prefer one option on an existing tool over a new
   tool. Every argument has a short `.describe()` (a few words: unit, default, meaning; shared types in
   `src/tools/schemas.ts` describe themselves); the static check fails on one without.
4. **Results leave out defaults and stay short.** Return ids and what changed, not full objects. Over 25k characters
   becomes an error with a hint (a mutating tool: a short note that the call ran, its result left out), so big lists need filters or paging (`limit` / `offset` / `next_offset`).
5. **Destructive behaviour must be visible in the result.** If a call replaces or removes existing data, the result
   says how much (`replaced`, `removed`, `deleted`). *Incident: `set_keyframes` silently replaced a whole animation.*
6. **Remove features cleanly.** Taking something out means the tool, its registration, schema, tests, docs, changelog
   lines and `EXPECTED_TOOLS` all go back. Keep generally useful fixes found along the way, as separate
   changelog entries.

## 2. Host code (`host/`)

1. **ES3 output.** `host/` was written for ExtendScript (an ES3 engine) and is still TypeScript compiled to ES5 syntax to those rules, although the UXP plugin runs it as modern JavaScript (moving it to modern JavaScript is a later step on `uxp-migration`). `const` / `let` / arrows /
   template strings are lowered and fine; spread, destructuring, `for...of`, classes and async need helpers and are
   not. ES5+ library methods are type errors (the ES3 library types). The lint in `npm test` checks the compiled
   output: no `Array.prototype.indexOf`, no `...` or backticks even in comments (comments are copied into the built host).
   Commands take `a: Args["<tool>"]` (generated, never edit `host/args.d.ts`); type parameters, don't reach for `any`
   except for property trees (`property()` results).
2. **No Java reserved words as names**: `long`, `int`, `char`, `byte`, `short`, `float`, `double`, `final`, `native`,
   `goto`, `boolean`, `abstract`, `volatile`, `transient`, `synchronized`, `throws`. *Incident: a variable named
   `long` made After Effects refuse the whole `host.jsx`; the old code kept running and every test of the new code
   "failed" for no visible reason.*
3. **Test flags with `=== true`, never by truthiness.** ExtendScript objects inherit `watch`, `unwatch` and `toSource`
   from `Object.prototype`, so `if (o.watch)` is always true. *Incident: every character got a watch.*
4. **Read-only commands never add layers, effects or expressions**, not even temporarily. Compute in ExtendScript.
   *Incident: a "read-only" review check added a probe layer with expressions to a 211-layer 3D comp and crashed
   After Effects.*
5. **Every mutating command is one undo group** (`host/dispatch.ts`); read-only commands are listed in `READONLY`.
6. **Errors are `fail(code, message, hint)`** with a code from the list in `CLAUDE.md` and a hint that says what to do
   next. TypeScript throws `AeToolError` the same way. Schema failures are rewritten into the same format by
   `toolInputErrors`; do not let any other error format reach the model.
7. **Every path argument is listed in the tool's `paths`** (sandbox + slash normalising), and nothing that is not a
   path.
8. **Set values the way After Effects actually behaves**, and check the result when the order matters (work area,
   `inPoint`, roving keys, `moveTo`). *Incident: the work area was set start-first, AE moved the end instead, and
   every audio analysis heard silence; tests passed because the mock did not model it.*
9. **Expressions we write are marked on line 1** (`// ae-motion <kind>`) so tools can recognise and rebuild them.
10. **Edit host files with exact, reviewed edits.** No regex or loop-driven rewrites across a file without reading
    the diff before building. *Incident: an automated clean-up spliced a file into nested duplicate copies.*

## 3. Server code (TypeScript, `src/`)

1. **Register through `ToolRegistry`** (`bridged` / `tool`) so every tool gets strict schemas, annotations, size
   capping, the token meter and the error format. Set `readOnly`, `destructive`, `idempotent` and `openWorld`
   truthfully (`openWorld: true` only for tools that reach the network).
2. **Nothing writes to stdout** (it is the protocol stream). Use stderr.
3. **Background work reports progress and failure honestly.** A job is `done` only after its output is checked to
   exist; errors a child process only logs are collected and fail the job. *Incidents: aerender exited 0 after a GPU
   failure (black frames, no audio) and reported success; aerender exited before its file was on disk and the next
   step failed.*
4. **Wait for conditions, never for a fixed time**: poll until a file exists and stops growing, or until a status
   says so, with a timeout.

## 4. Tests

1. **Every behaviour change gets a test** in the matching file (`test/mock-*.test.ts` for host commands,
   `test/server.test.ts` for server behaviour, `test/render-check.test.ts` for ffmpeg checks). A bug fix gets a test
   that fails without the fix.
2. **Mocks model the After Effects quirk you hit.** When live AE behaves differently from a mock, fix the mock first
   (so the test fails), then the code. Add the quirk to `host/CLAUDE.md`.
3. **No fixed sleeps in tests.** Poll for the condition with a generous timeout, and make failing checks print the
   values they saw. *Incident: a test that waited a fixed 1.6 s passed on a laptop and failed on CI runners.*
4. **`npm test` and `npm run typecheck` must both pass locally before every commit.**
5. **A green `npm test` does not prove a host change works.** See section 5.

## 5. Verify in real After Effects (any change to `host/` or `uxp/`)

1. With the plugin loaded by **Load & Watch** in the UXP Developer Tool (After Effects (Beta), docs/development.md),
   `node .claude/skills/run-ae-motion/driver.ts reload-host`, and **check it printed `"reloaded"` with the plugin**. If it
   did not, After Effects is still running the old code. A change to `uxp/plugin/manifest.json` needs Unload, then
   Load in the UXP Developer Tool.
2. Exercise the change with the driver (`call` or `script`), including its error paths.
3. Run the live tests: `node test/live/run.ts --yes` (replaces the open project). They check the behaviours the mocks
   model against real After Effects; a mock that no longer matches shows up here and nowhere else. When you add a
   quirk to a mock, add a live check for it too.
4. For anything visual, look at it: `preview_frame` at the key times (several in one call), and `review_motion` for
   motion. For renders, read `render_status`'s `check`.
5. Note in the PR what was verified live and what was not.

## 6. Documentation

Update in the same change: `docs/tools.md` (tool reference, new tools), `CLAUDE.md`
(layout, rules), `host/CLAUDE.md` (After Effects quirks), `docs/development.md` (how-to) and a `CHANGELOG.md` entry under `## Unreleased`
(Added / Changed / Fixed, written for users: what changed and why it matters).

Install and setup docs have one job each; put a change in the one it belongs to:

- `README.md`: for people, in plain words. What it is, how it works, what you need, how to install (with Claude or by
  hand) and the step in After Effects, then at the end the tool table (what you can ask for, by area) and how to
  contribute. No settings, error codes or troubleshooting.
  Change it only when what a user does to install changes.
- `INSTALL.md`: the same install for AI agents, step by step, with every command and what to check. Change it with
  any change to the installers, `scripts/update.ts`, `scripts/check.ts` or the requirements.
- `docs/setup.md`: everything else about setup. A new environment variable goes in its Configuration table, a new
  error or common problem in Troubleshooting, anything the installer changes on the computer in What the installer
  does.

`test/docs.test.ts` fails on a broken link or `#section` link in these files, and on an environment variable the code
reads but `docs/setup.md` doesn't document.

## 7. Shipping

**Contributors** (and their agents) do steps 1 and 3 and stop at the pull request: never bump the version, tag or
release. The maintainer merges (step 4) and releases (steps 2 and 5).

1. Work on a branch, never on `main`.
2. Release (maintainer): bump the version in `package.json` and `uxp/plugin/manifest.json`, turn `## Unreleased`
   into `## X.Y.Z — date`, then `npm install --package-lock-only`, `npm run typecheck`, `npm test`, and the live tests
   (`node test/live/run.ts --yes`) when After Effects is available.
3. Commit with the attribution line, push, open a PR whose description says what changed, why, and how it was
   tested (including live checks).
4. **Merge only when CI is green on every runner** (`gh pr checks <n> --watch`). *Incident: 2.11.1 was merged
   without waiting and `main` went red.* Pull requests run Linux and Windows; macOS runs on `main` after the merge
   (GitHub's macOS runners are often short of capacity and held pull requests up for 15 minutes and more).
5. Release (maintainer): only once CI on `main`, macOS included, is green (`gh run list --branch main`), tag `vX.Y.Z` on the merged `main`, push the tag, create the GitHub release with the changelog section as notes,
   then reinstall locally (`bash scripts/install.sh`).
6. Semantic versioning: removing or renaming a tool or argument is a major bump; new tools or options are minor;
   fixes are patch.

---

### Pre-merge checklist

- [ ] General design, no use-case tool; asked first if large
- [ ] ES3 clean, no reserved-word names, flags tested `=== true`, read-only stays read-only
- [ ] Errors in the standard format with hints; paths sandboxed; destructive results report what they removed
- [ ] Tests added (fail without the change); no fixed sleeps; `npm test` + `npm run typecheck` pass
- [ ] Host change reloaded (`reload-host` printed the plugin) and verified live; `test/live/run.ts` passes; visual changes previewed
- [ ] Docs and `CHANGELOG.md` updated
- [ ] CI green on every runner before merge; macOS green on `main` before tag + release
