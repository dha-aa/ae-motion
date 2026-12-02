// UXP prelude for the host commands. scripts/build-host.ts puts it at the top of the closure in uxp/plugin/host.js,
// ahead of the same compiled host/ code that panel/host/host.jsx runs in ExtendScript, and gives that code what
// ExtendScript provided as globals, from Adobe's documented UXP API only (require("aftereffects"), fs, os).
// Differences found in After Effects (Beta) 27.1 are noted where they are handled (docs/future.md has the list).
var UXP_HOST = true;
var ae = require("aftereffects");
var app = ae.app;
var uxpFs = require("fs");

// Every class and enum the module exports (CompItem, TextLayer, BlendingMode, KeyframeInterpolationType...) as a
// global, which is where the host code looks for them. Names the prelude defines itself below stay closure-local.
(function () {
  var names = Object.getOwnPropertyNames(ae), i;
  for (i = 0; i < names.length; i++) {
    if (names[i] === "app" || names[i] === "constructor" || names[i] === "isValid") continue;
    if (typeof globalThis[names[i]] === "undefined") globalThis[names[i]] = ae[names[i]];
  }
})();

// KeyframeEase influence is 0-1 in the UXP constructor (new ae.KeyframeEase(0, 0.75) reads back 75) and 0-100 in
// ExtendScript; reading or setting .influence later is 0-100 in both.
var KeyframeEase = function (speed, influence) { return new ae.KeyframeEase(speed, influence / 100); };

// UXP's instanceof only matches the exact class: a text layer is a TextLayer but not an AVLayer or a Layer, which it
// is in ExtendScript. These two match the whole family, as the host code expects.
function aeFamily(classes) {
  var f = function () {};
  Object.defineProperty(f, Symbol.hasInstance, {
    value: function (x) {
      for (var i = 0; i < classes.length; i++) if (classes[i] && x instanceof classes[i]) return true;
      return false;
    },
  });
  return f;
}
var AVLayer = aeFamily([ae.AVLayer, ae.TextLayer, ae.ShapeLayer, ae.ThreeDModelLayer, ae.ParametricMeshLayer]);
var Layer = aeFamily([ae.Layer, ae.AVLayer, ae.TextLayer, ae.ShapeLayer, ae.CameraLayer, ae.LightLayer, ae.ThreeDModelLayer, ae.ParametricMeshLayer]);

// ExtendScript's File and Folder, as far as the host code uses them: new File(path).exists / .fsName / .parent and
// Folder.create. The UXP API takes and returns path strings (aeFile / filePath in host/core/util.ts). fs has no
// synchronous mkdir, so the server creates folders before it sends a path (preview_frame, save_project) and create()
// only reports whether the folder is there.
function uxpExists(p) { try { uxpFs.lstatSync(p); return true; } catch (e) { return false; } }
function uxpParent(p) { var s = String(p).replace(/[\\/]+$/, ""), i = Math.max(s.lastIndexOf("/"), s.lastIndexOf("\\")); return i > 0 ? s.slice(0, i) : s.slice(0, i + 1); }
function File(p) {
  if (!(this instanceof File)) return new File(p);
  this.fsName = String(p);
}
Object.defineProperty(File.prototype, "exists", { get: function () { return uxpExists(this.fsName); } });
Object.defineProperty(File.prototype, "parent", { get: function () { return new Folder(uxpParent(this.fsName)); } });
File.prototype.toString = function () { return this.fsName; };
function Folder(p) {
  if (!(this instanceof Folder)) return new Folder(p);
  this.fsName = String(p);
}
Object.defineProperty(Folder.prototype, "exists", { get: function () { return uxpExists(this.fsName); } });
Object.defineProperty(Folder.prototype, "parent", { get: function () { return new Folder(uxpParent(this.fsName)); } });
Folder.prototype.create = function () { return uxpExists(this.fsName); };
Folder.prototype.toString = function () { return this.fsName; };

// $.gc() frees ExtendScript memory (review_motion); UXP's engine collects garbage by itself.
var $ = { gc: function () {} };
