// Development-only server for the UXP probe plugin (uxp/probe/main.js).
//   node uxp/probe/server.ts
// Writes a fresh token to uxp/probe/token.txt (the plugin reads it from its own folder), accepts the plugin's
// WebSocket connection on 127.0.0.1:47613, saves its report to uxp/probe/report.json and relays code:
//   curl -s -H "x-token: $(cat uxp/probe/token.txt)" --data-binary @snippet.js http://127.0.0.1:47613/eval
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { writeFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import path from "node:path";

const PORT = 47613;
const dir = path.dirname(new URL(import.meta.url).pathname);
const token = randomBytes(24).toString("hex");
writeFileSync(path.join(dir, "token.txt"), token + "\n", { mode: 0o600 });

let plugin: Duplex | null = null;
let nextId = 1;
const pending = new Map<number, (v: unknown) => void>();

function frame(text: string): Buffer {
  const payload = Buffer.from(text, "utf8");
  const n = payload.length;
  let header: Buffer;
  if (n < 126) header = Buffer.from([0x81, n]);
  else if (n < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(n, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(n), 2);
  }
  return Buffer.concat([header, payload]);
}

function onMessage(text: string): void {
  let msg: { type?: string; id?: number; report?: unknown };
  try {
    msg = JSON.parse(text);
  } catch {
    return;
  }
  if (msg.type === "report") {
    writeFileSync(path.join(dir, "report.json"), JSON.stringify(msg.report, null, 2));
    console.log("report saved to uxp/probe/report.json");
  } else if (msg.type === "result" && typeof msg.id === "number") {
    pending.get(msg.id)?.(msg);
    pending.delete(msg.id);
  }
}

function attach(socket: Duplex): void {
  let buf = Buffer.alloc(0);
  let parts: Buffer[] = [];
  socket.on("data", (chunk: Buffer) => {
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      if (buf.length < 2) return;
      const fin = (buf[0] & 0x80) !== 0;
      const op = buf[0] & 0x0f;
      const masked = (buf[1] & 0x80) !== 0;
      let len = buf[1] & 0x7f;
      let off = 2;
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        len = Number(buf.readBigUInt64BE(2));
        off = 10;
      }
      const maskOff = off;
      if (masked) off += 4;
      if (buf.length < off + len) return;
      const data = Buffer.from(buf.subarray(off, off + len));
      if (masked) for (let i = 0; i < len; i++) data[i] ^= buf[maskOff + (i % 4)];
      buf = buf.subarray(off + len);
      if (op === 0x8) {
        socket.end(Buffer.from([0x88, 0]));
        return;
      }
      if (op === 0x9) {
        socket.write(Buffer.concat([Buffer.from([0x8a, data.length]), data]));
        continue;
      }
      if (op === 0x1 || op === 0x0) {
        parts.push(data);
        if (fin) {
          onMessage(Buffer.concat(parts).toString("utf8"));
          parts = [];
        }
      }
    }
  });
  socket.on("close", () => {
    if (plugin === socket) plugin = null;
    console.log("plugin disconnected");
  });
  socket.on("error", () => {});
}

function upgrade(req: IncomingMessage, socket: Duplex): void {
  const key = req.headers["sec-websocket-key"];
  if (typeof key !== "string") return void socket.destroy();
  const accept = createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
  socket.write(
    "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
  );
  plugin?.destroy();
  plugin = socket;
  attach(socket);
  socket.write(frame(JSON.stringify({ type: "hello", token })));
  console.log("plugin connected, origin:", req.headers.origin ?? "(none)");
}

function tokenOk(req: IncomingMessage): boolean {
  const got = Buffer.from(String(req.headers["x-token"] ?? ""));
  const want = Buffer.from(token);
  return got.length === want.length && timingSafeEqual(got, want);
}

const server = createServer((req, res) => {
  if (req.method !== "POST" || req.url !== "/eval" || !tokenOk(req)) {
    res.writeHead(404).end();
    return;
  }
  let body = "";
  req.on("data", (c: Buffer) => (body += c.toString("utf8")));
  req.on("end", () => {
    if (!plugin) {
      res.writeHead(503, { "content-type": "application/json" }).end('{"error":"plugin not connected"}');
      return;
    }
    const id = nextId++;
    const timer = setTimeout(() => {
      pending.delete(id);
      res.writeHead(504, { "content-type": "application/json" }).end('{"error":"timeout"}');
    }, 120_000);
    pending.set(id, (v) => {
      clearTimeout(timer);
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(v, null, 2));
    });
    plugin.write(frame(JSON.stringify({ type: "eval", id, code: body })));
  });
});
server.on("upgrade", upgrade);
server.listen(PORT, "127.0.0.1", () => console.log(`probe server on 127.0.0.1:${PORT}`));
// "localhost" can resolve to ::1 inside After Effects: listen there too.
const server6 = createServer((req, res) => server.emit("request", req, res));
server6.on("upgrade", upgrade);
server6.on("error", (e) => console.log("no IPv6 listener:", e.message));
server6.listen(PORT, "::1", () => console.log(`probe server on [::1]:${PORT}`));
