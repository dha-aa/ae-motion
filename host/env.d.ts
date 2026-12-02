// Ambient declarations for the host scripts (types only; nothing is emitted).

/** TypeScript utility type the After Effects declarations use; noLib leaves it out. */
type Extract<T, U> = T extends U ? T : never;
type NonNullable<T> = T extends null | undefined ? never : T;

/** The command table, created by the wrapper in scripts/build-host.ts: C.<name>(args) for every bridged tool. */
declare var C: { [command: string]: (a?: any) => any };

/** Array-like values After Effects returns (property values, collections); the ES3 library has no ArrayLike. */
interface ArrayLike<T> { readonly length: number; readonly [n: number]: T }

/** A property or group reached by a path of match names: what it is depends on the path, so call sites cast. */
type PropNode = Property<any> | PropertyGroup | MaskPropertyGroup | Layer;
/** A property value as JSON carries it: number, string, boolean or a number array. */
type Json = number | string | boolean | null | Json[] | { [key: string]: Json };

/** Set (true) by the UXP prelude (uxp/host-prelude.js); undeclared in ExtendScript. aeFile / filePath use it. */
declare var UXP_HOST: boolean | undefined;

// Missing from the After Effects 22.0 declarations (types-for-adobe), present in After Effects (not in UXP).
interface Application { /** The After Effects install folder. */ path: Folder | undefined }

/** JSON: native in UXP (the ES3 library types used for host/ have none). */
declare var JSON: { parse(text: string): any; stringify(value: any, replacer?: any, space?: string | number): string };

// What property() returns depends on the match name or index (a property, a group, a mask...), which the declarations
// can't know, so it is "any" here (this overload comes first) and call sites use the result as what the path leads to.
// Layers, comps, items, keys and every helper's parameters stay strictly typed.
interface PropertyBase { property(nameOrIndex: string | number): any }

/** Commands the server calls with other arguments than the tool's, or that are not tools (args.d.ts has the rest). */
interface HostArgs {
  /** max_edge: the long side the returned image needs, in px (the render may be coarser than full resolution). */
  preview_frame: { comp_id: number; time: number; output_path: string; max_edge?: number };
  prepare_render: { comp_id: number; software?: boolean };
  /** review_motion's TextDocument reads (small text, old reveals' lengths), run by the server before it in a call of its own. */
  review_text: { comp_id: number; min_text?: number };
  /** reveal_units: review_text's text lengths by layer id, for reveals from before 2.8.2 (no unit count of their own). */
  review_motion: Args["review_motion"] & { reveal_units?: { [layerId: string]: number } };
}

// Members the After Effects 22.0 declarations lack: newer APIs (feature-checked before use) and undocumented ones.
interface AVLayer {
  /** After Effects 23.0+. */ setTrackMatte?(trackMatteLayer: AVLayer | null, trackMatteType: TrackMatteType): void;
  /** After Effects 23.0+ (read through safe()). */ readonly trackMatteLayer: AVLayer | null;
}
interface Project { /** The project has unsaved changes. */ dirty: boolean }

// After Effects 26.3+ parametric meshes (feature-checked with typeof before use: older versions have no such globals).
declare var ParametricMeshType: { CUBE: number; SPHERE: number; PLANE: number; CYLINDER: number; CONE: number; TORUS: number };
declare class ParametricMeshLayer extends AVLayer { readonly parametricMeshType: number }
interface LayerCollection { addParametricMesh?(name: string, meshType: number): ParametricMeshLayer }

// After Effects 24.0+ text and font APIs (feature-checked before use).
declare var FontCapsOption: { FONT_NORMAL_CAPS: number; FONT_SMALL_CAPS: number; FONT_ALL_CAPS: number };
/** Member names differ between versions (text.ts baseEnum looks them up). */
declare var FontBaselineOption: { [name: string]: number };
interface FontObject { familyName: string; styleName: string; postScriptName: string }
interface Application { fonts?: { allFonts: FontObject[][]; getFontsByPostScriptName(name: string): FontObject[] | undefined } }
