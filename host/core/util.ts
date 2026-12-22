// Small helpers used everywhere: errors, argument checks, arrays, time snapping.

var EPS = 1e-6;

// Throw a structured error; dispatch() turns it into {ok:false, error:{code,message,hint}}.
// code is one of NOT_FOUND, BAD_ARGS, AE_ERROR, UNSUPPORTED, EXISTS (see src/errors.ts).
function fail(code: string, message: string, hint?: string): never { throw { aem: true, code: code, message: message, hint: hint || "" }; }

/** T with the fields K present (not undefined or null): what has() and need() prove. */
type With<T, K extends keyof T> = T & { [P in K]-?: NonNullable<T[P]> };

// A type guard, so if (has(a, "time")) lets the code use a.time as a number; k must be one of o's fields.
function has<T, K extends keyof T>(o: T, k: K): o is With<T, K> { return o[k] !== undefined && o[k] !== null; }

function need<T, K extends keyof T & string>(a: T, names: K[]): asserts a is With<T, K> {
  for (var i = 0; i < names.length; i++) if (!has(a, names[i])) fail("BAD_ARGS", "Missing argument: " + names[i], "This call needs " + names.join(", "));
}

// Run fn and return its result, or undefined if it throws (for optional DOM reads that differ between versions).
function safe<T>(fn: () => T): T | undefined { try { return fn(); } catch (e) { return undefined; } }

// A file After Effects returned (project.file, FootageItem.file: path strings in UXP, "" for none) as a path or null.
// Paths go to After Effects as strings; pathExists (uxp/host-prelude.js) checks a file or folder on disk.
function filePath(f: unknown): string | null { return typeof f === "string" && f ? f : null; }

// After Effects returns array-like values; copy them into plain arrays so they serialize.
function copyArr<T>(v: ArrayLike<T>): T[] { var o: T[] = [], i; for (i = 0; i < v.length; i++) o.push(v[i]); return o; }

// Colors arrive as [r,g,b] (0-1); After Effects color properties want [r,g,b,a].
function rgba(c: number[]): number[] { return c.length === 3 ? [c[0], c[1], c[2], 1] : c; }

// Snap a time to the nearest whole frame of comp.
function snapT(comp: CompItem, t: number): number { var fd = comp.frameDuration; return Math.round(t / fd) * fd; }

