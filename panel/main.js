// AE Motion MCP panel (CEP, Node enabled): localhost HTTP bridge (token-protected) -> serial queue -> ExtendScript.
//
//   POST /cmd   {cmd, args}  -> AEM.dispatch(...) in panel/host/host.jsx -> {ok, result} | {ok:false, error}
//   GET /health              -> {ok:true, result:{panel, busy?:{cmd, seconds}, queued}}
// Every request needs the x-ae-token header. Port and token are written to the bridge file, which the MCP
// server reads on every call. See docs/architecture.md ("Wire protocol").
// Commands run one at a time. A queued command whose caller has gone (the MCP server timed out and closed the request)
// is dropped instead of run late; one already running can't be stopped and finishes. The bridge file says so
// (drops: true), so the server's TIMEOUT error can tell the model which of the two happened. /health reports what is
// running, but only between commands: while ExtendScript runs, this panel can't answer at all.
//
// Updates: the MCP server checks for new releases (at most daily) and caches the answer in update.json next to the
// bridge file; this panel only reads that file (no network) and shows a line when a newer version exists. Its Update
// button runs scripts/update.ts (checks out the newest release tag, then runs the installer) in the repo named by
// install.json (written by the installer next to the bridge file), then loads the new host script and restarts the panel.
//
// Tokens: the MCP server estimates what it adds to the model's context (tool results, images, tool definitions) and
// writes usage/<pid>.json next to the bridge file (src/usage.ts); this panel reads those files every 2 s.
(function () {
  var http = require("http");
  var childProcess = require("child_process");
  var fs = require("fs");
  var os = require("os");
  var path = require("path");
  var crypto = require("crypto");

  var cep = window.__adobe_cep__;
  var token = crypto.randomBytes(24).toString("hex");
  var bridgeFile = process.env.AE_MCP_BRIDGE_FILE || path.join(os.homedir(), ".ae-motion-mcp", "bridge.json");
  var stats = { count: 0, dropped: 0 };
  var chain = Promise.resolve();
  var running = null, queued = 0; // running: {cmd, since} while After Effects runs a command

  function $(id) { return document.getElementById(id); }
  function setStatus(text, ok) { var s = $("status"); s.textContent = text; s.className = ok ? "ok" : "bad"; }

  function evalHost(cmd, args) {
    return new Promise(function (resolve) {
      var payload = JSON.stringify({ cmd: cmd, args: args || {} });
      var literal = JSON.stringify(payload).replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
      cep.evalScript("AEM.dispatch(" + literal + ")", function (res) { resolve(res); });
    });
  }

  // Let pending socket events run first (setImmediate comes after the I/O poll), so a caller that hung up while the
  // previous command ran is seen as gone before its command would start.
  function afterIO() { return new Promise(function (r) { (typeof setImmediate === "function" ? setImmediate : setTimeout)(r, 0); }); }

  function enqueue(fn) {
    var p = chain.then(fn);
    chain = p.catch(function () {});
    return p;
  }

  var server = http.createServer(function (req, res) {
    function send(code, obj) {
      res.writeHead(code, { "content-type": "application/json" });
      res.end(JSON.stringify(obj));
    }
    if (req.headers["x-ae-token"] !== token) return send(401, { ok: false, error: { code: "FORBIDDEN", message: "bad token" } });
    if (req.method === "GET" && req.url === "/health") {
      return send(200, { ok: true, result: { panel: "ae-motion-mcp", busy: running ? { cmd: running.cmd, seconds: Math.round((Date.now() - running.since) / 1000) } : undefined, queued: queued } });
    }
    if (req.method !== "POST" || req.url !== "/cmd") return send(404, { ok: false, error: { code: "BAD_ARGS", message: "not found" } });

    var body = "", gone = false;
    res.on("close", function () { if (!res.finished) gone = true; }); // the caller gave up (timed out)
    req.on("data", function (c) { body += c; if (body.length > 5e6) req.destroy(); });
    req.on("end", function () {
      var msg;
      try { msg = JSON.parse(body); } catch (e) { return send(400, { ok: false, error: { code: "BAD_ARGS", message: "invalid JSON" } }); }
      queued++;
      enqueue(function () {
        return afterIO().then(function () {
          queued--;
          if (gone) { stats.dropped++; return null; } // nobody waits for it: don't run it late, out of the model's sight
          running = { cmd: msg.cmd, since: Date.now() };
          $("last").textContent = msg.cmd + " (running)";
          return evalHost(msg.cmd, msg.args).then(function (r) { running = null; return r; });
        });
      }).then(function (r) {
        var out;
        if (r === null) { $("err").textContent = "dropped " + stats.dropped + " timed-out command(s) before they ran"; return; }
        try { out = JSON.parse(r); } catch (e) { out = { ok: false, error: { code: "AE_ERROR", message: "Host returned: " + String(r) } }; }
        stats.count++;
        $("count").textContent = stats.count;
        $("last").textContent = msg.cmd;
        $("err").textContent = out.ok ? "-" : out.error.code + ": " + out.error.message;
        send(200, out);
      });
    });
  });

  function writeBridge(port) {
    var dir = path.dirname(bridgeFile);
    try { fs.mkdirSync(dir); } catch (e) {}
    // drops: this panel drops a queued command whose request closed (HttpBridge's TIMEOUT message relies on it)
    fs.writeFileSync(bridgeFile, JSON.stringify({ port: port, token: token, pid: process.pid, drops: true }), { mode: 384 });
  }

  function listen(port, tries) {
    var onErr = function (e) {
      if (e.code === "EADDRINUSE" && tries > 0) listen(port + 1, tries - 1);
      else setStatus("Error: " + e.message, false);
    };
    server.once("error", onErr);
    server.listen(port, "127.0.0.1", function () {
      server.removeListener("error", onErr);
      try { writeBridge(port); setStatus("127.0.0.1:" + port, true); }
      catch (e) { setStatus("Cannot write bridge file: " + e.message, false); }
    });
  }

  // ----- Update button -----
  var panelDir = (function () {
    var p = decodeURIComponent(window.location.pathname);
    if (/^\/[A-Za-z]:/.test(p)) p = p.slice(1); // Windows: /C:/... -> C:/...
    return path.dirname(p);
  })();
  var updating = false, armed = null;

  // install.json sits next to the bridge file: the panel folder is signed, so the installer writes nothing into it.
  // Older installs wrote it into the panel folder, which keeps working until their next update.
  function readInstall() {
    var dirs = [path.dirname(bridgeFile), panelDir], i;
    for (i = 0; i < dirs.length; i++) {
      try { return JSON.parse(fs.readFileSync(path.join(dirs[i], "install.json"), "utf8").replace(/^\uFEFF/, "")); } catch (e) {}
    }
    return null;
  }
  function showLog(text, ok) {
    var el = $("update-log");
    el.style.display = "";
    el.className = ok === false ? "bad" : "";
    el.textContent = text.split("\n").filter(function (l) { return l.trim(); }).slice(-8).join("\n");
  }

  // Load the freshly installed host script, close the bridge and reload the panel (main.js and index.html).
  function restartPanel() {
    var host = path.join(panelDir, "host", "host.jsx");
    cep.evalScript("$.evalFile(" + JSON.stringify(host) + ")", function () {
      var done = false, go = function () { if (!done) { done = true; window.location.reload(); } };
      try { server.close(go); } catch (e) {}
      setTimeout(go, 1500); // close waits for open connections; do not wait forever
    });
  }

  function runUpdate() {
    var inst = readInstall(), win = process.platform === "win32", cmd, args, child, out = "";
    if (!inst || !inst.repo || !fs.existsSync(inst.repo)) {
      return showLog("Cannot find the ae-motion folder: re-run the installer once from it (scripts/install.sh or install.ps1) to enable this button.", false);
    }
    if (!fs.existsSync(path.join(inst.repo, "scripts", "update.ts"))) {
      return showLog("This ae-motion folder has no scripts/update.ts: update by hand (docs/setup.md, Updating).", false);
    }
    // the newest release tag, never unreleased work on main; then the installer (scripts/update.ts)
    cmd = "node";
    args = [path.join("scripts", "update.ts")];
    updating = true;
    $("update-btn").disabled = true;
    showLog("Updating to the newest release, then installing... (about a minute)");
    var env = {}, k;
    for (k in process.env) env[k] = process.env[k];
    if (inst.path) env.PATH = inst.path + (win ? ";" : ":") + (env.PATH || "");
    try {
      child = childProcess.spawn(cmd, args, { cwd: inst.repo, env: env });
    } catch (e) {
      updating = false; $("update-btn").disabled = false;
      return showLog("Could not start the update: " + e.message, false);
    }
    child.stdout.on("data", function (d) { out += d; showLog(out); });
    child.stderr.on("data", function (d) { out += d; showLog(out); });
    child.on("error", function (e) { out += "\n" + e.message; });
    child.on("close", function (code) {
      updating = false;
      $("update-btn").disabled = false;
      if (code !== 0) return showLog(out + "\nUpdate failed (exit " + code + "). Fix the error above, or update by hand (docs/setup.md, Updating).", false);
      try { window.localStorage.setItem("aem-updated", "1"); } catch (e) {}
      showLog("Installed. Restarting the panel...");
      setTimeout(restartPanel, 800);
    });
  }

  // Two clicks: the first arms the button for a few seconds, so a stray click does not start an install.
  function onUpdateClick() {
    if (updating) return;
    var b = $("update-btn");
    if (!armed) {
      b.textContent = "Click again to confirm";
      armed = setTimeout(function () { armed = null; b.textContent = b.getAttribute("data-label"); }, 4000);
      return;
    }
    clearTimeout(armed); armed = null;
    b.textContent = b.getAttribute("data-label");
    runUpdate();
  }
  function setButton(label) { var b = $("update-btn"); b.setAttribute("data-label", label); if (!armed && !updating) b.textContent = label; }
  $("update-btn").addEventListener("click", onUpdateClick);
  try {
    if (window.localStorage.getItem("aem-updated")) {
      window.localStorage.removeItem("aem-updated");
      showLog("Updated. Restart your AI client (Claude Code / Claude Desktop) so it uses the new MCP server.");
    }
  } catch (e) {}

  // "2.10.0" > "2.9.1"
  function newer(a, b) {
    var x = String(a).split("."), y = String(b).split("."), i;
    for (i = 0; i < 3; i++) { if ((+x[i] || 0) !== (+y[i] || 0)) return (+x[i] || 0) > (+y[i] || 0); }
    return false;
  }
  var version = null;
  function checkUpdate() {
    var info = null, row = $("update-row");
    if (!version) return;
    try { info = JSON.parse(fs.readFileSync(path.join(path.dirname(bridgeFile), "update.json"), "utf8")); } catch (e) {}
    if (info && info.latest && newer(info.latest, version)) {
      $("update").textContent = "v" + info.latest + " available";
      setButton("Update to v" + info.latest);
      row.style.display = "";
    } else {
      row.style.display = "none";
      setButton("Reinstall");
    }
  }
  // Token meter: each MCP server process writes usage/<pid>.json next to the bridge file (src/usage.ts); this shows
  // the most recently active session, today's total and the costliest tools. Estimates of what ae-motion sends.
  var usageDir = path.join(path.dirname(bridgeFile), "usage");
  function kTok(n) { return n >= 100000 ? Math.round(n / 1000) + "k" : (n >= 1000 ? (n / 1000).toFixed(1) + "k" : String(n)); }
  // This session: the most recently active MCP server that has made tool calls (servers that never made one, such as
  // tests and helper scripts, are left out), and the size of the tool definitions it sends with every request.
  function readUsage() {
    var files = [], cur = null, i, u;
    try { files = fs.readdirSync(usageDir); } catch (e) { return; }
    for (i = 0; i < files.length; i++) {
      if (!/\.json$/.test(files[i])) continue;
      try { u = JSON.parse(fs.readFileSync(path.join(usageDir, files[i]), "utf8")); } catch (e) { continue; }
      if (u.calls && (!cur || u.updated > cur.updated)) cur = u;
    }
    $("tok-session").textContent = cur ? "~" + kTok((cur.result_text_tokens || 0) + (cur.image_tokens || 0)) : "-";
    $("tok-defs").textContent = cur && cur.definitions_tokens ? "~" + kTok(cur.definitions_tokens) + " / request" : "-";
  }
  readUsage();
  setInterval(readUsage, 2000);

  cep.evalScript("AEM.version", function (v) {
    version = v && v !== "undefined" && v.indexOf("Error") === -1 ? v : null;
    $("version").textContent = version ? "v" + version : "unknown (old host script)";
    checkUpdate();
  });
  setInterval(checkUpdate, 5 * 60 * 1000);

  window.addEventListener("unload", function () {
    try {
      var cur = JSON.parse(fs.readFileSync(bridgeFile, "utf8"));
      if (cur.token === token) fs.unlinkSync(bridgeFile);
    } catch (e) {}
  });

  listen(47670, 20);
})();
