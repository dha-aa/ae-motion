// Ambient declarations for the host scripts (types only; nothing is emitted).


/** The command table, created by the wrapper in scripts/build-host.ts: C.<name>(args) for every bridged tool. */
declare var C: { [command: string]: (a?: any) => any };


/** A property or group reached by a path of match names: what it is depends on the path, so call sites cast. */
type PropNode = Property<any> | PropertyGroup | MaskPropertyGroup | Layer;
/** A property value as JSON carries it: number, string, boolean or a number array. */
type Json = number | string | boolean | null | Json[] | { [key: string]: Json };

/** uxp/host-prelude.js: whether a file or folder exists (UXP's fs). */
declare function pathExists(path: string): boolean;



// What property() returns depends on the match name or index (a property, a group, a mask...), which the declarations
// can't know, so it is "any" here (this overload comes first) and call sites use the result as what the path leads to.
// Layers, comps, items, keys and every helper's parameters stay strictly typed.
interface PropertyBase { property(nameOrIndex: string | number): any }

/** Commands the server calls with other arguments than the tool's, or that are not tools (args.d.ts has the rest). */
interface HostArgs {
  /** max_edge: the long side the returned image needs, in px (the render may be coarser than full resolution). */
  preview_frame: { comp_id: number; time: number; output_path: string; max_edge?: number };
  prepare_render: { comp_id: number; software?: boolean; om_template?: string; rs_template?: string };
  /** review_motion's TextDocument reads (small text, old reveals' lengths), run by the server before it in a call of its own. */
  review_text: { comp_id: number; min_text?: number };
  /** reveal_units: review_text's text lengths by layer id, for reveals from before 2.8.2 (no unit count of their own). */
  review_motion: Args["review_motion"] & { reveal_units?: { [layerId: string]: number } };
  /** detect_scenes' first step: the layer whose footage file the server scans. */
  scene_source: { layer_id: number };
  /** cuts: comp seconds the server found; action markers or split (list stays on the server). */
  detect_scenes: { layer_id: number; cuts: number[]; action: "markers" | "split" };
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

// After Effects 26.5+ guides (set_comp guides; addGuide takes a GuideOptions object).
declare var GuideOrientationType: { HORIZONTAL: number; VERTICAL: number };
declare var GuidePositionType: { PIXEL: number; PERCENTAGE: number };
