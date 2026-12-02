/**
 * The only way the server talks to After Effects.
 *
 * Tools depend on the {@link Bridge} interface, never on the transport, so the CEP/HTTP transport could be
 * replaced (for example by UXP) without touching the tool definitions.
 *
 * Wire protocol (see docs/architecture.md): POST http://127.0.0.1:<port>/cmd with header `x-ae-token` and body
 * `{cmd, args}`; the reply is a {@link BridgeResult}. Port and token come from the bridge file the panel writes.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import { bridgeFile, SERVER_VERSION, TIMEOUTS } from "./config.js";
import type { ToolErrorBody } from "./errors.js";

/** result: whatever the host command returned (parsed JSON); callers that read fields say what they expect. */
export type BridgeResult = { ok: true; result: unknown } | { ok: false; error: ToolErrorBody };

export interface Bridge {
  /** Run one host command. Never throws: transport failures come back as BRIDGE_DOWN / TIMEOUT results. */
  /** signal: the client cancelled the call. The request is closed, so a panel that drops closed requests never starts a queued command. */
  run(command: string, args: Record<string, unknown>, timeoutMs?: number, signal?: AbortSignal): Promise<BridgeResult>;
}

/**
 * The cancel signal of the tool call being handled (ToolRegistry.tool sets it), so every bridge call made while
 * handling it can be cancelled, including the ones server-side tools make themselves (get_project, run_jsx,
 * save_project, render_start's prepare_render), without passing the signal through each of them.
 */
export const callSignal = new AsyncLocalStorage<AbortSignal | undefined>();

const fail = (code: ToolErrorBody["code"], message: string, hint?: string): BridgeResult => ({ ok: false, error: { code, message, hint } });

type BridgeInfo = { port: number; token: string; drops?: boolean };
/** GET /health: what the panel is running. "silent": no answer within 2 s, which means After Effects is busy (the
 * panel can't answer while ExtendScript runs); "old": a panel from before busy / queued were reported. */
type Health = { busy?: { cmd: string; seconds: number }; queued: number } | "silent" | "old";

async function panelHealth(info: BridgeInfo): Promise<Health> {
  try {
    const r = await fetch(`http://127.0.0.1:${info.port}/health`, { headers: { "x-ae-token": info.token }, signal: AbortSignal.timeout(2000) });
    const j = (await r.json()) as { result?: { busy?: { cmd: string; seconds: number }; queued?: number } };
    return j.result && typeof j.result.queued === "number" ? { busy: j.result.busy, queued: j.result.queued } : "old";
  } catch (e) {
    return (e as Error)?.name === "TimeoutError" ? "silent" : "old";
  }
}

/**
 * A TIMEOUT that says what happened to the command, so the model knows whether retrying could run it twice.
 * A panel that writes `drops: true` in the bridge file drops a queued command once its request closes (the abort
 * just closed it). `earlier`: a command this server sent before this one that has not returned yet, which this one
 * was waiting behind (the panel runs commands one at a time).
 */
function timedOut(command: string, timeoutMs: number, info: BridgeInfo, health: Health, earlier: { cmd: string; seconds: number } | null): BridgeResult {
  const msg = `No response within ${timeoutMs / 1000}s`;
  const running = "It can't be stopped and will finish on its own (a heavy comp, or a dialog open in After Effects). Inspect state before retrying, or it may run twice";
  if (earlier) {
    return info.drops
      ? fail("TIMEOUT", `${msg}: ${command} was waiting behind ${earlier.cmd} (sent ${earlier.seconds} s ago), so it never started and was dropped`, "Nothing changed. Retry once After Effects is free; check it for an open dialog")
      : fail("TIMEOUT", `${msg}: ${command} is waiting behind ${earlier.cmd} and will still run when that finishes`, "Don't retry yet: inspect state once After Effects is free (an older panel; reopen it to get one that drops timed-out commands)");
  }
  if (health === "silent") return fail("TIMEOUT", `${msg}: After Effects is busy, probably still running ${command}`, running);
  if (health === "old") return fail("TIMEOUT", msg, "The command may still be running in After Effects; check the panel and inspect state before retrying");
  if (health.busy?.cmd === command) return fail("TIMEOUT", `${msg}: After Effects is still running ${command} (${health.busy.seconds} s)`, running);
  if (health.busy && info.drops) return fail("TIMEOUT", `${msg}: After Effects is busy with ${health.busy.cmd}; ${command} never started and was dropped`, "Nothing changed. Retry once After Effects is free; check it for an open dialog");
  return fail("TIMEOUT", `${msg}; After Effects is free again`, "The command probably finished just after the timeout: inspect state before retrying");
}

/** The client cancelled the call (sent: after the command went to the panel, which may already be running it). */
function cancelled(command: string, sent: boolean): BridgeResult {
  return sent
    ? fail("TIMEOUT", `${command} was cancelled by the client before After Effects replied`, "If it had already started it will still finish: inspect state before retrying")
    : fail("TIMEOUT", `${command} was cancelled by the client before it was sent`, "Nothing changed");
}

/** Talks to the CEP panel's localhost HTTP endpoint. The bridge file is re-read on every call, so a panel restart is picked up. */
export class HttpBridge implements Bridge {
  /** Commands sent and not answered yet, oldest first (for the TIMEOUT message). */
  private readonly inflight = new Map<number, { cmd: string; since: number }>();
  private seq = 0;

  async run(command: string, args: Record<string, unknown>, timeoutMs: number = TIMEOUTS.command, signal: AbortSignal | undefined = callSignal.getStore()): Promise<BridgeResult> {
    if (signal?.aborted) return cancelled(command, false);
    let info: BridgeInfo;
    try {
      info = JSON.parse(fs.readFileSync(bridgeFile(), "utf8"));
    } catch {
      return fail("BRIDGE_DOWN", "Bridge file not found", "In After Effects open Window > Extensions > AE Motion MCP and keep the panel open");
    }
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    const onCancel = () => ctl.abort();
    signal?.addEventListener("abort", onCancel, { once: true });
    const id = ++this.seq;
    this.inflight.set(id, { cmd: command, since: Date.now() });
    try {
      const r = await fetch(`http://127.0.0.1:${info.port}/cmd`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-ae-token": info.token },
        body: JSON.stringify({ cmd: command, args }),
        signal: ctl.signal,
      });
      if (r.status === 401) return fail("BRIDGE_DOWN", "Bridge rejected the token (stale bridge file)", "Close and reopen the AE Motion MCP panel");
      return (await r.json()) as BridgeResult;
    } catch (e: unknown) {
      const err = e as { name?: string; message?: string; cause?: { code?: string } } | null | undefined;
      if (err?.name === "AbortError") {
        if (signal?.aborted) return cancelled(command, true);
        const first = [...this.inflight].find(([k]) => k < id)?.[1];
        const earlier = first ? { cmd: first.cmd, seconds: Math.round((Date.now() - first.since) / 1000) } : null;
        this.inflight.delete(id);
        return timedOut(command, timeoutMs, info, earlier ? "old" : await panelHealth(info), earlier);
      }
      return fail("BRIDGE_DOWN", `Cannot reach the After Effects panel: ${err?.cause?.code ?? err?.message ?? String(e)}`, "Is After Effects open with the AE Motion MCP panel visible?");
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onCancel);
      this.inflight.delete(id);
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------
// UXP: the plugin in After Effects connects to this server (a UXP plugin can't listen; it can only make outgoing
// connections). Each server process listens on 127.0.0.1 (and ::1) at the first free port of UXP_PORTS and writes
// servers/<pid>.json (port, token) next to the bridge file; the plugin (uxp/plugin/main.js) reads that folder and
// connects to every server in it. Both sides prove they hold the token without sending it (a SHA-256 challenge each
// way), so another local process can neither drive After Effects through the plugin nor pose as it.
//
//   server -> plugin  {t:"hello", server, version, nonce}
//   plugin -> server  {t:"auth", proof: sha256(token ":plugin:" nonce), nonce, plugin:{version, ae_version, beta}}
//   server -> plugin  {t:"auth", proof: sha256(token ":server:" plugin nonce)}
//   server -> plugin  {t:"cmd", id, cmd, args}      plugin -> server {t:"started", id} then {t:"result", id, out}
//   server -> plugin  {t:"cancel", id}              (timeout or client cancel: a command that has not started is dropped)
// ---------------------------------------------------------------------------------------------------------------

/** The ports the plugin's manifest allows (uxp/plugin/manifest.json lists the same range). */
export const UXP_PORTS = { first: 47700, count: 20 } as const;
/** How long a call waits for the plugin to connect (it checks for new servers every second). */
const CONNECT_WAIT = 5000;

export type PluginInfo = { version?: string; ae_version?: string; beta?: boolean };
type Conn = { ws: WebSocket; ready: boolean; info: PluginInfo; since: number };
type Sent = { cmd: string; since: number; conn: Conn; started: boolean; done: (r: BridgeResult) => void };

const sha256 = (s: string): string => crypto.createHash("sha256").update(s, "utf8").digest("hex");
const sameHex = (a: unknown, b: string): boolean => typeof a === "string" && a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** The folder each server writes its servers/<pid>.json to. */
export function serversDir(): string {
  return path.join(path.dirname(bridgeFile()), "servers");
}

export class WsBridge implements Bridge {
  readonly token = crypto.randomBytes(24).toString("hex");
  port = 0;
  private readonly conns = new Set<Conn>();
  private readonly sent = new Map<number, Sent>();
  private readonly waiting = new Set<() => void>();
  private readonly listeners: http.Server[] = [];
  private seq = 0;
  private file: string | null = null;

  /** Listen and announce this server to the plugin. Resolves with the port. */
  async start(first: number = UXP_PORTS.first, count: number = UXP_PORTS.count): Promise<number> {
    for (let port = first; port < first + count; port++) {
      const v4 = await this.listen(port, "127.0.0.1");
      if (!v4) continue;
      this.port = port;
      // "localhost" may resolve to ::1 inside After Effects; a machine without IPv6 just skips it
      await this.listen(port, "::1");
      this.announce();
      return port;
    }
    throw new Error(`No free port in ${first}-${first + count - 1} for the After Effects plugin to connect to`);
  }

  private listen(port: number, host: string): Promise<boolean> {
    return new Promise((resolve) => {
      const srv = http.createServer((_req, res) => res.writeHead(404).end());
      srv.once("error", () => resolve(false));
      srv.listen(port, host, () => {
        const wss = new WebSocketServer({ server: srv, maxPayload: 64 * 1024 * 1024 });
        wss.on("connection", (ws) => this.accept(ws));
        this.listeners.push(srv);
        resolve(true);
      });
    });
  }

  /** Write servers/<pid>.json (owner-only) and remove files of servers that are gone. */
  private announce(): void {
    const dir = serversDir();
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    for (const name of fs.readdirSync(dir)) {
      const pid = Number(/^(\d+)\.json$/.exec(name)?.[1]);
      if (!pid || pid === process.pid) continue;
      try { process.kill(pid, 0); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ESRCH") fs.rmSync(path.join(dir, name), { force: true }); }
    }
    this.file = path.join(dir, `${process.pid}.json`);
    fs.writeFileSync(this.file, JSON.stringify({ port: this.port, token: this.token, pid: process.pid, version: SERVER_VERSION }), { mode: 0o600 });
  }

  /** Stop listening and remove this server's file. */
  close(): void {
    if (this.file) fs.rmSync(this.file, { force: true });
    this.file = null;
    for (const c of this.conns) c.ws.terminate();
    for (const s of this.listeners) s.close();
  }

  /** The plugin this server sends commands to: the most recently connected one. */
  get plugin(): PluginInfo | null {
    return this.current()?.info ?? null;
  }

  private current(): Conn | null {
    let best: Conn | null = null;
    for (const c of this.conns) if (c.ready && (!best || c.since > best.since)) best = c;
    return best;
  }

  private accept(ws: WebSocket): void {
    const conn: Conn = { ws, ready: false, info: {}, since: Date.now() };
    const nonce = crypto.randomBytes(16).toString("hex");
    const authTimer = setTimeout(() => ws.close(4001, "no auth"), 10_000);
    this.conns.add(conn);
    ws.send(JSON.stringify({ t: "hello", server: "ae-motion-mcp", version: SERVER_VERSION, nonce }));
    ws.on("message", (data) => {
      let m: { t?: string; id?: number; proof?: unknown; nonce?: unknown; plugin?: PluginInfo; out?: BridgeResult };
      try { m = JSON.parse(String(data)); } catch { return; }
      if (!conn.ready) {
        if (m.t !== "auth" || !sameHex(m.proof, sha256(`${this.token}:plugin:${nonce}`)) || typeof m.nonce !== "string") return void ws.close(4003, "bad auth");
        clearTimeout(authTimer);
        ws.send(JSON.stringify({ t: "auth", proof: sha256(`${this.token}:server:${m.nonce}`) }));
        conn.ready = true;
        conn.info = m.plugin ?? {};
        conn.since = Date.now();
        for (const w of this.waiting) w();
        return;
      }
      const s = typeof m.id === "number" ? this.sent.get(m.id) : undefined;
      if (!s || s.conn !== conn) return;
      if (m.t === "started") s.started = true;
      else if (m.t === "result" && m.out) s.done(m.out);
    });
    ws.on("close", () => {
      clearTimeout(authTimer);
      this.conns.delete(conn);
      for (const [id, s] of this.sent) {
        if (s.conn !== conn) continue;
        s.done(s.started
          ? fail("BRIDGE_DOWN", `After Effects disconnected while running ${s.cmd}`, "After Effects may have closed or crashed; reopen it and the AE Motion MCP panel, then inspect state before retrying")
          : fail("BRIDGE_DOWN", `After Effects disconnected before ${s.cmd} started`, "Nothing changed. Reopen the AE Motion MCP panel in After Effects and retry"));
        this.sent.delete(id);
      }
    });
    ws.on("error", () => {});
  }

  /** The connected plugin, waiting up to ms for one (the plugin looks for new servers every second). */
  private async connected(ms: number, signal?: AbortSignal): Promise<Conn | null> {
    const now = this.current();
    if (now || ms <= 0) return now;
    return new Promise((resolve) => {
      const done = () => { clearTimeout(timer); this.waiting.delete(done); signal?.removeEventListener("abort", done); resolve(this.current()); };
      const timer = setTimeout(done, ms);
      this.waiting.add(done);
      signal?.addEventListener("abort", done, { once: true });
    });
  }

  async run(command: string, args: Record<string, unknown>, timeoutMs: number = TIMEOUTS.command, signal: AbortSignal | undefined = callSignal.getStore()): Promise<BridgeResult> {
    if (signal?.aborted) return cancelled(command, false);
    const conn = await this.connected(CONNECT_WAIT, signal);
    if (signal?.aborted) return cancelled(command, false);
    if (!conn) return fail("BRIDGE_DOWN", "After Effects is not connected", "In After Effects open the AE Motion MCP panel (Window > UXP Plugins) and keep it open");
    const id = ++this.seq;
    return new Promise<BridgeResult>((resolve) => {
      const finish = (r: BridgeResult) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onCancel);
        this.sent.delete(id);
        resolve(r);
      };
      const stop = (why: "timeout" | "cancel") => {
        const s = this.sent.get(id);
        if (!s) return;
        conn.ws.send(JSON.stringify({ t: "cancel", id })); // the plugin drops it if it has not started
        const busy = [...this.sent.values()].find((o) => o !== s && o.started && o.conn === conn);
        const secs = Math.round((Date.now() - s.since) / 1000);
        if (why === "cancel") {
          finish(s.started
            ? fail("TIMEOUT", `${command} was cancelled by the client while After Effects was running it`, "It will still finish: inspect state before retrying")
            : fail("TIMEOUT", `${command} was cancelled by the client before it started`, "Nothing changed"));
        } else if (s.started) {
          finish(fail("TIMEOUT", `No response within ${timeoutMs / 1000}s: After Effects is still running ${command} (${secs} s)`, "It can't be stopped and will finish on its own (a heavy comp, or a dialog open in After Effects). Inspect state before retrying, or it may run twice"));
        } else {
          finish(fail("TIMEOUT", `No response within ${timeoutMs / 1000}s: ${command} never started${busy ? ` (After Effects was busy with ${busy.cmd})` : " (After Effects is busy, or a dialog is open)"} and was dropped`, "Nothing changed. Retry once After Effects is free; check it for an open dialog"));
        }
      };
      const onCancel = () => stop("cancel");
      const timer = setTimeout(() => stop("timeout"), timeoutMs);
      signal?.addEventListener("abort", onCancel, { once: true });
      this.sent.set(id, { cmd: command, since: Date.now(), conn, started: false, done: finish });
      try {
        conn.ws.send(JSON.stringify({ t: "cmd", id, cmd: command, args }));
      } catch (e) {
        finish(fail("BRIDGE_DOWN", `Cannot reach the After Effects plugin: ${(e as Error).message}`, "Reopen the AE Motion MCP panel in After Effects"));
      }
    });
  }
}
