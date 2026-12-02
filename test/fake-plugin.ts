// A fake UXP plugin for tests, doing what uxp/plugin/main.js does: connect to every MCP server listed in
// <dir>/servers/*.json, prove the token and check the server's proof (SHA-256 challenge each way), then run commands
// with `handle`. handle returning null holds a command (never started, as if waiting in the plugin's queue); a cancel
// for a held command calls onDropped.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { WebSocket } from "ws";

export type Out = { ok: true; result: unknown } | { ok: false; error: { code: string; message: string; hint?: string } };
export type FakePlugin = { close(): void };

export function startFakePlugin(dir: string, handle: (cmd: string, args: any) => Out | null, onDropped: () => void = () => {}): FakePlugin {
  const sha = (t: string): string => crypto.createHash("sha256").update(t, "utf8").digest("hex");
  const conns = new Map<string, WebSocket>();
  const timer = setInterval(() => {
    let names: string[] = [];
    try { names = fs.readdirSync(path.join(dir, "servers")); } catch { return; }
    for (const n of names) {
      let s: { port: number; token: string };
      try { s = JSON.parse(fs.readFileSync(path.join(dir, "servers", n), "utf8")); } catch { continue; }
      const key = `${s.port}:${s.token}`;
      if (conns.has(key)) continue;
      const ws = new WebSocket(`ws://localhost:${s.port}`);
      conns.set(key, ws);
      const nonce = crypto.randomBytes(16).toString("hex"), held = new Set<number>();
      let ready = false;
      ws.on("message", (d) => {
        const m = JSON.parse(String(d));
        if (!ready) {
          if (m.t === "hello") ws.send(JSON.stringify({ t: "auth", proof: sha(`${s.token}:plugin:${m.nonce}`), nonce, plugin: { version: "test" } }));
          else if (m.t === "auth" && m.proof === sha(`${s.token}:server:${nonce}`)) ready = true;
          else ws.close();
          return;
        }
        if (m.t === "cmd") {
          const out = handle(m.cmd, m.args);
          if (out === null) { held.add(m.id); return; }
          ws.send(JSON.stringify({ t: "started", id: m.id }));
          ws.send(JSON.stringify({ t: "result", id: m.id, out }));
        } else if (m.t === "cancel" && held.delete(m.id)) onDropped();
      });
      ws.on("close", () => conns.delete(key));
      ws.on("error", () => {});
    }
  }, 50);
  return {
    close() {
      clearInterval(timer);
      for (const ws of conns.values()) ws.terminate();
    },
  };
}
