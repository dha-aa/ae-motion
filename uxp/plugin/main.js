// AE Motion MCP, the UXP plugin in After Effects: connects to the MCP servers, runs their commands one at a time.
//
// A UXP plugin can't listen for connections, so the MCP server listens and this plugin connects (src/bridge.ts,
// WsBridge). Each server writes ~/.ae-motion-mcp/servers/<pid>.json with its port and token; this plugin checks that
// folder every second and connects to every server in it (Claude Code and Claude Desktop each run one). Both sides
// prove they hold the token without sending it (SHA-256 challenge), and no command runs before the server has.
//
// Commands from all servers share one queue and run one at a time through host.js (the host commands, built by
// scripts/build-host.ts from host/). Before each command the plugin tells the server it started, and it yields to the
// event loop between commands, so a cancel that arrives while another command runs drops a queued one: the server's
// TIMEOUT error then says exactly whether the command ran.
//
// The panel shows the bridge state, the token meter (usage/<pid>.json, written by the servers) and an update line
// (update.json, written by the servers' daily check). Its Update button asks a connected server to run the update (a
// UXP plugin can't start processes): scripts/update.ts, the newest release tag and then the installer, whose output
// comes back line by line. Only Adobe's documented UXP API is used.
const fs = require("fs");
const os = require("os");
const host = require("./host.js");
const sha256 = require("./sha256.js");
const ae = require("aftereffects");

const DIR = os.homedir() + "/.ae-motion-mcp";
const SERVERS = DIR + "/servers";
const conns = new Map(); // "<port>:<token>" -> { ws, port, ready, nonce, retryAt, fails }
const queue = []; // { conn, id, cmd, args, cancelled }
let running = null; // { cmd, since } while a command runs
const stats = { count: 0, dropped: 0 };

function $(id) { return document.getElementById(id); }
function text(id, s) { const el = $(id); if (el) el.textContent = s; }
function randomHex(n) {
  const a = new Uint8Array(n);
  crypto.getRandomValues(a);
  return Array.from(a, (b) => (b < 16 ? "0" : "") + b.toString(16)).join("");
}
function readJson(path) {
  try { return JSON.parse(String(fs.readFileSync(path, { encoding: "utf-8" }))); } catch (e) { return null; }
}
function listDir(path) {
  try { return fs.readdirSync(path); } catch (e) { return []; }
}

function showStatus() {
  const ready = Array.from(conns.values()).filter((c) => c.ready).length;
  const el = $("status");
  if (!el) return;
  el.textContent = ready ? "connected to " + ready + " MCP server" + (ready > 1 ? "s" : "") : "waiting for the MCP server";
  el.className = ready ? "ok" : "bad";
}

// ----- connections -----

function scan() {
  const seen = new Set();
  for (const name of listDir(SERVERS)) {
    if (!/^\d+\.json$/.test(name)) continue;
    const s = readJson(SERVERS + "/" + name);
    if (!s || typeof s.port !== "number" || typeof s.token !== "string") continue;
    const key = s.port + ":" + s.token;
    seen.add(key);
    const c = conns.get(key);
    if (!c) connect(key, s.port, s.token, 0);
    else if (!c.ws && Date.now() >= c.retryAt) connect(key, s.port, s.token, c.fails);
  }
  // a server that removed its file has stopped: forget it
  for (const [key, c] of conns) {
    if (seen.has(key)) continue;
    if (c.ws) try { c.ws.close(); } catch (e) {}
    conns.delete(key);
  }
  showStatus();
}

function connect(key, port, token, fails) {
  const c = { ws: null, port, ready: false, nonce: randomHex(16), retryAt: 0, fails };
  conns.set(key, c);
  let ws;
  try {
    ws = new WebSocket("ws://localhost:" + port);
  } catch (e) {
    c.fails++;
    c.retryAt = Date.now() + Math.min(10000, 1000 * c.fails);
    text("err", "cannot connect to port " + port + ": " + ((e && e.message) || e));
    return;
  }
  c.ws = ws;
  const send = (obj) => { try { ws.send(JSON.stringify(obj)); } catch (e) {} };
  ws.onmessage = (ev) => {
    let m;
    try { m = JSON.parse(ev.data); } catch (e) { return; }
    if (!c.ready) {
      if (m.t === "hello" && typeof m.nonce === "string") {
        send({ t: "auth", proof: sha256(token + ":plugin:" + m.nonce), nonce: c.nonce, plugin: { version: host.version, ae_version: ae.app.version, beta: ae.app.isBeta === true } });
      } else if (m.t === "auth" && m.proof === sha256(token + ":server:" + c.nonce)) {
        c.ready = true;
        c.fails = 0;
        showStatus();
      } else {
        ws.close(); // not our server: no command from it ever runs
      }
      return;
    }
    if (m.t === "cmd" && typeof m.id === "number") {
      queue.push({ conn: c, id: m.id, cmd: String(m.cmd), args: m.args || {}, cancelled: false });
      pump();
    } else if (m.t === "cancel") {
      for (const q of queue) if (q.conn === c && q.id === m.id) q.cancelled = true;
    } else if (m.t === "update-log") {
      showLog(String(m.text));
    } else if (m.t === "update-done") {
      updating = false;
      if (m.text) showLog(String(m.text));
      if (m.code === 0) showLog("Installed. Restart After Effects and your AI client (Claude Code / Claude Desktop) to use the new version.");
      else showLog("Update failed (exit " + m.code + "). Fix the error above, or update by hand (docs/setup.md, Updating).", true);
      const b = $("update-btn");
      if (b) b.disabled = false;
    }
  };
  ws.onclose = () => {
    c.ws = null;
    c.ready = false;
    c.fails++;
    c.retryAt = Date.now() + Math.min(10000, 1000 * c.fails);
    for (const q of queue) if (q.conn === c) q.cancelled = true;
    showStatus();
  };
  ws.onerror = () => {};
}

// ----- the command queue -----

function pump() {
  if (running) return;
  let q;
  while ((q = queue.shift()) && q.cancelled) stats.dropped++;
  if (!q) return;
  running = { cmd: q.cmd, since: Date.now() };
  text("last", q.cmd + " (running)");
  try { q.conn.ws.send(JSON.stringify({ t: "started", id: q.id })); } catch (e) {}
  // let the "started" message go out before After Effects is busy with the command
  setTimeout(() => {
    let out;
    try {
      out = host.dispatch(JSON.stringify({ cmd: q.cmd, args: q.args }));
    } catch (e) {
      out = JSON.stringify({ ok: false, error: { code: "AE_ERROR", message: String((e && e.message) || e), hint: "" } });
    }
    try { if (q.conn.ws) q.conn.ws.send('{"t":"result","id":' + q.id + ',"out":' + out + "}"); } catch (e) {}
    stats.count++;
    text("count", String(stats.count));
    text("last", q.cmd);
    try {
      const r = JSON.parse(out);
      text("err", r.ok ? "-" : r.error.code + ": " + r.error.message);
    } catch (e) {}
    if (stats.dropped) text("err", "dropped " + stats.dropped + " timed-out command(s) before they ran");
    running = null;
    // yield between commands so cancels for queued ones are seen first
    setTimeout(pump, 0);
  }, 0);
}

// ----- token meter and update line -----

function kTok(n) { return n >= 100000 ? Math.round(n / 1000) + "k" : n >= 1000 ? (n / 1000).toFixed(1) + "k" : String(n); }
function readUsage() {
  let cur = null;
  for (const name of listDir(DIR + "/usage")) {
    if (!/\.json$/.test(name)) continue;
    const u = readJson(DIR + "/usage/" + name);
    if (u && u.calls && (!cur || u.updated > cur.updated)) cur = u;
  }
  text("tok-session", cur ? "~" + kTok((cur.result_text_tokens || 0) + (cur.image_tokens || 0)) : "-");
  text("tok-defs", cur && cur.definitions_tokens ? "~" + kTok(cur.definitions_tokens) + " / request" : "-");
}
function newer(a, b) {
  const x = String(a).split("."), y = String(b).split(".");
  for (let i = 0; i < 3; i++) if ((+x[i] || 0) !== (+y[i] || 0)) return (+x[i] || 0) > (+y[i] || 0);
  return false;
}
function checkUpdate() {
  const info = readJson(DIR + "/update.json"), row = $("update-row"), actions = $("update-actions");
  if (!row || !actions) return;
  if (info && info.latest && newer(info.latest, host.version)) {
    text("update", "v" + info.latest + " available");
    if (!armed && !updating) text("update-btn", "Update to v" + info.latest);
    row.style.display = "";
    actions.style.display = "";
  } else {
    row.style.display = "none";
    if (!updating) actions.style.display = "none";
  }
}

// ----- Update button: two clicks (the first arms it for a few seconds), then a connected server runs the update -----

let updating = false, armed = null, logLines = [];
function showLog(line, bad) {
  const el = $("update-log");
  if (!el) return;
  logLines.push(line);
  logLines = logLines.slice(-8);
  el.style.display = "";
  el.className = bad ? "bad" : "";
  el.textContent = logLines.join("\n");
}
function newestServer() {
  let best = null;
  for (const c of conns.values()) if (c.ready && c.ws && (!best || c.port > best.port)) best = c;
  return best;
}
function onUpdateClick() {
  const b = $("update-btn");
  if (updating || !b) return;
  if (!armed) {
    const label = b.textContent;
    b.textContent = "Click again to confirm";
    armed = setTimeout(() => { armed = null; b.textContent = label; }, 4000);
    return;
  }
  clearTimeout(armed);
  armed = null;
  const c = newestServer();
  if (!c) { showLog("No MCP server is connected: start your AI client, or run node scripts/update.ts in the ae-motion folder.", true); checkUpdate(); return; }
  updating = true;
  b.disabled = true;
  logLines = [];
  try { c.ws.send(JSON.stringify({ t: "update" })); } catch (e) { updating = false; b.disabled = false; showLog("Could not ask the server: " + e, true); }
}

try {
  require("uxp").entrypoints.setup({ panels: { aeMotionPanel: { show() {} } } });
} catch (e) {
  // already set up (a reload in the UXP Developer Tool)
}
text("version", "v" + host.version);
if ($("update-btn")) $("update-btn").addEventListener("click", onUpdateClick);
showStatus();
scan();
setInterval(scan, 1000);
readUsage();
setInterval(readUsage, 2000);
checkUpdate();
setInterval(checkUpdate, 5 * 60 * 1000);
