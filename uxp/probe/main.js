// ae-motion UXP probe (development only, never shipped).
// Connects to uxp/probe/server.ts over WebSocket, sends a report of what the After Effects UXP API exposes to a
// third-party plugin, then runs JavaScript the server sends (after the server proves it knows the token in
// token.txt, which server.ts writes into this folder).
const uxp = require("uxp");
const fs = require("fs");
let ae = null;
let aeError = null;
try {
  ae = require("aftereffects");
} catch (e) {
  aeError = String(e);
}

const PORT = 47613;
const URLS = ["ws://localhost:" + PORT, "ws://127.0.0.1:" + PORT];

// Status lines also go to ~/.ae-motion-mcp/uxp-probe.log so they can be read without looking at the panel.
function status(text) {
  const el = document.getElementById("status");
  if (el) el.textContent = text;
  try {
    const dir = require("os").homedir() + "/.ae-motion-mcp";
    try {
      fs.mkdirSync(dir);
    } catch (e) {
      // exists
    }
    const file = dir + "/uxp-probe.log";
    let prev = "";
    try {
      prev = String(fs.readFileSync(file, { encoding: "utf-8" }));
    } catch (e) {
      // first line
    }
    fs.writeFileSync(file, prev + new Date().toISOString() + " " + text + "\n", { encoding: "utf-8" });
  } catch (e) {
    // no file access: the panel still shows it
  }
}

function readToken() {
  try {
    return String(fs.readFileSync("plugin:/token.txt", { encoding: "utf-8" })).trim();
  } catch (e) {
    return null;
  }
}

function keysOf(o) {
  if (o === null || o === undefined) return null;
  try {
    const seen = new Set();
    let p = o;
    for (let d = 0; p && p !== Object.prototype && d < 5; d++) {
      for (const k of Object.getOwnPropertyNames(p)) seen.add(k);
      p = Object.getPrototypeOf(p);
    }
    return Array.from(seen).sort();
  } catch (e) {
    return "ERR " + e;
  }
}

function describe(v, depth) {
  if (depth === undefined) depth = 3;
  if (v === null || v === undefined) return v === null ? null : "[undefined]";
  const t = typeof v;
  if (t === "number" || t === "string" || t === "boolean") return v;
  if (t === "function") return "[function " + (v.name || "") + "]";
  if (Array.isArray(v)) return depth <= 0 ? "[array " + v.length + "]" : v.slice(0, 100).map((x) => describe(x, depth - 1));
  if (t === "object") {
    const ctor = v.constructor && v.constructor.name;
    if (ctor && ctor !== "Object") return { __class: ctor, keys: depth <= 0 ? undefined : keysOf(v) };
    if (depth <= 0) return "[object]";
    const out = {};
    for (const k of Object.keys(v).slice(0, 200)) {
      try {
        out[k] = describe(v[k], depth - 1);
      } catch (e) {
        out[k] = "ERR " + e;
      }
    }
    return out;
  }
  return String(v);
}

function attempt(fn) {
  try {
    return { ok: true, value: describe(fn(), 3) };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}

function probe() {
  const os = require("os");
  const r = {};
  r.uxpKeys = keysOf(uxp);
  r.versions = attempt(() => uxp.versions);
  r.host = attempt(() => ({ name: uxp.host.name, version: uxp.host.version, uiLocale: uxp.host.uiLocale }));
  r.aeRequireError = aeError;
  r.aeKeys = keysOf(ae);
  r.appVersion = attempt(() => ae.app.version);
  r.project = attempt(() => ({ file: ae.app.project.file, numItems: ae.app.project.numItems }));
  r.globalApp = typeof globalThis.app;
  r.dvaaescripting = keysOf(uxp.dvaaescripting);
  r.dvascripting = keysOf(uxp.dvascripting);
  r.evalNative = attempt(() => uxp.dvaaescripting.evalScriptOnNativeES("app.version + ' / ' + (1 + 1)"));
  r.keyframeEase = attempt(() => {
    const k = new ae.KeyframeEase(0, 33);
    return { speed: k.speed, influence: k.influence };
  });
  r.markerValue = attempt(() => {
    const m = new ae.MarkerValue("hi");
    return { comment: m.comment, duration: m.duration };
  });
  r.shape = attempt(() => {
    const s = new ae.Shape();
    s.vertices = [[0, 0], [10, 0], [10, 10]];
    s.closed = true;
    return { vertices: s.vertices, closed: s.closed };
  });
  r.importOptions = attempt(() => keysOf(new ae.ImportOptions()));
  r.enumSamples = attempt(() => ({
    BlendingMode: keysOf(ae.BlendingMode),
    KeyframeInterpolationType: keysOf(ae.KeyframeInterpolationType),
    TrackMatteType: keysOf(ae.TrackMatteType),
  }));
  r.homedir = attempt(() => os.homedir());
  r.readHome = attempt(() => fs.readdirSync(os.homedir()).length);
  r.readBridgeDir = attempt(() => fs.readdirSync(os.homedir() + "/.ae-motion-mcp"));
  r.writeTemp = attempt(() => {
    const p = os.tmpdir() + "/ae-motion-uxp-probe.txt";
    fs.writeFileSync(p, "ok", { encoding: "utf-8" });
    return p;
  });
  r.findMenuConvertAudio = attempt(() => ae.app.findMenuCommandId("Convert Audio to Keyframes"));
  r.localFileSystem = keysOf(uxp.storage && uxp.storage.localFileSystem);
  r.shell = keysOf(uxp.shell);
  return r;
}

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

async function run(code) {
  const t0 = Date.now();
  try {
    const fn = new AsyncFunction("ae", "app", "uxp", "require", "describe", "keysOf", code);
    const v = await fn(ae, ae && ae.app, uxp, require, describe, keysOf);
    return { ok: true, value: describe(v, 4), ms: Date.now() - t0 };
  } catch (e) {
    return { ok: false, error: String((e && e.stack) || e), ms: Date.now() - t0 };
  }
}

function connect(attemptNo) {
  const token = readToken();
  if (!token) {
    status("no token.txt in the plugin folder: start server.ts first");
    setTimeout(() => connect(attemptNo), 3000);
    return;
  }
  const url = URLS[attemptNo % URLS.length];
  status("connecting " + url);
  let ws;
  try {
    ws = new WebSocket(url);
  } catch (e) {
    status("WebSocket threw for " + url + ": " + ((e && e.message) || e));
    setTimeout(() => connect(attemptNo + 1), 2000);
    return;
  }
  let authed = false;
  const send = (obj) => ws.send(JSON.stringify(obj));
  ws.onopen = () => status("open " + url + ", waiting for hello");
  ws.onmessage = async (ev) => {
    let msg;
    try {
      msg = JSON.parse(ev.data);
    } catch (e) {
      return;
    }
    if (!authed) {
      if (msg.type === "hello" && msg.token === token) {
        authed = true;
        status("connected " + url);
        send({ type: "report", report: probe() });
      } else {
        ws.close();
      }
      return;
    }
    if (msg.type === "eval") {
      const res = await run(String(msg.code));
      send(Object.assign({ type: "result", id: msg.id }, res));
    }
  };
  ws.onerror = (e) => status("error on " + url + ": " + ((e && e.message) || (e && e.type) || e));
  ws.onclose = () => {
    status("closed " + url + "; retrying");
    setTimeout(() => connect(attemptNo + 1), 2000);
  };
}

try {
  uxp.entrypoints.setup({ panels: { probePanel: { show() {} } } });
} catch (e) {
  // setup can only run once per load; ignore on reload
}
try {
  const m = JSON.parse(String(fs.readFileSync("plugin:/manifest.json", { encoding: "utf-8" })));
  status("loaded; manifest v" + m.manifestVersion + " network " + JSON.stringify(m.requiredPermissions && m.requiredPermissions.network));
} catch (e) {
  status("loaded; manifest unreadable: " + e);
}
function diagnose() {
  try {
    status("uxp versions " + JSON.stringify(uxp.versions) + " host " + uxp.host.name + " " + uxp.host.version);
  } catch (e) {
    status("versions: " + e);
  }
  try {
    const pm = uxp.pluginManager;
    status("pluginManager keys " + JSON.stringify(keysOf(pm)));
    const plugins = Array.from(pm.plugins || []);
    const me = plugins.find((p) => p.id === "com.aemotion.uxpprobe");
    status("self " + (me ? JSON.stringify({ keys: keysOf(me), manifest: me.manifest && me.manifest.requiredPermissions }) : "not listed"));
  } catch (e) {
    status("pluginManager: " + e);
  }
  for (const url of ["http://127.0.0.1:47613/ping", "http://localhost:47613/ping"]) {
    try {
      fetch(url).then(
        (r) => status("fetch " + url + " -> " + r.status),
        (e) => status("fetch " + url + " rejected: " + ((e && e.message) || e)),
      );
    } catch (e) {
      status("fetch " + url + " threw: " + ((e && e.message) || e));
    }
  }
  try {
    const x = new XMLHttpRequest();
    x.onload = () => status("xhr -> " + x.status);
    x.onerror = (e) => status("xhr error " + ((e && e.type) || e));
    x.open("GET", "http://127.0.0.1:47613/ping");
    x.send();
  } catch (e) {
    status("xhr threw: " + ((e && e.message) || e));
  }
}
diagnose();
setTimeout(() => connect(0), 3000);
