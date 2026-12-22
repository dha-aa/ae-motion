/**
 * 3D tools: cameras (setup, moves, shake, rigs), 3D layers, lights and the viewer's 3D view.
 * Host side: host/commands/scene3d.jsx (helpers in host/core/scene3d.jsx and host/core/vector.jsx).
 */
import { z } from "zod";
import type { ToolRegistry } from "./registry.js";
import { Color, id, LightType, Rot3, Time, V3 } from "./schemas.js";

const Xform = {
  position: V3.optional(),
  point_of_interest: V3.optional().describe("What it aims at (two-node), [x,y,z]"),
  orientation: V3.optional().describe("Orientation in degrees [x,y,z]"),
  rotation: Rot3.optional(),
};

const Material = z.strictObject({
  casts_shadows: z.enum(["off", "on", "only"]).optional(), accepts_shadows: z.boolean().optional(), accepts_lights: z.boolean().optional(),
  light_transmission: z.number().optional(), ambient: z.number().optional(), diffuse: z.number().optional(), specular_intensity: z.number().optional(),
  specular_shininess: z.number().optional(), metal: z.number().optional(), reflection_intensity: z.number().optional(), reflection_sharpness: z.number().optional(),
  reflection_rolloff: z.number().optional(), transparency: z.number().optional(), transparency_rolloff: z.number().optional(), index_of_refraction: z.number().optional(),
});

export function registerScene3dTools(r: ToolRegistry): void {
  r.bridged(
    "get_camera",
    "Read a camera: lens (zoom px, focal length mm on a 36 mm film width, horizontal and vertical field of view), depth of field, focus distance, aperture, blur level, iris (while depth of field is on), position, point of interest, orientation, rotation, whether it is two-node, and driven_by: what drives a property that is not static (keyframes, rig, shake, look-at or an expression). time defaults to 0.",
    { layer_id: id("Camera layer"), time: Time.optional() },
    { readOnly: true },
  );

  r.bridged(
    "set_camera",
    "Set up a camera; static values, or keyframes when time is given. Lens: one of zoom (px), focal_length (mm, 36 mm film) or fov (horizontal degrees). Focus: focus_distance (px) or focus_on_layer_id. two_node switches point-of-interest / one-node. look_at_layer_id aims it (follow keeps it aimed with an expression). Returns get_camera's result. For animated moves use camera_move.",
    {
      layer_id: id("Camera layer"), name: z.string().optional().describe("Layer name"), two_node: z.boolean().optional().describe("Two-node camera (with a point of interest)"),
      zoom: z.number().positive().optional().describe("Lens zoom px"), focal_length: z.number().positive().optional().describe("Lens mm (36 mm film)"), fov: z.number().gt(0).lt(180).optional().describe("Horizontal field of view, degrees"),
      depth_of_field: z.boolean().optional().describe("Depth of field on/off"), focus_distance: z.number().min(0).optional().describe("Focus distance px"), focus_on_layer_id: z.number().int().optional().describe("Focus on this layer"),
      aperture: z.number().min(0).optional().describe("Aperture px (larger: more blur)"), blur_level: z.number().min(0).optional().describe("Depth of field blur %"),
      iris_shape: z.number().int().min(1).optional().describe("Iris Shape menu item, 1-based"), iris_rotation: z.number().optional().describe("Degrees"), iris_roundness: z.number().optional().describe("%"), iris_aspect_ratio: z.number().optional().describe("Iris aspect ratio"),
      iris_diffraction_fringe: z.number().optional().describe("Iris diffraction fringe"), highlight_gain: z.number().optional().describe("Bokeh highlight gain"), highlight_threshold: z.number().optional().describe("Bokeh highlight threshold"), highlight_saturation: z.number().optional().describe("Bokeh highlight saturation"),
      ...Xform, look_at_layer_id: z.number().int().optional().describe("Aim the camera at this layer"), follow: z.boolean().optional().describe("Keep aiming at it (expression)"), time: Time.optional(),
    },
    { idempotent: true },
  );

  r.bridged(
    "camera_move",
    "Animate a camera with editable keys from its value at start. dolly: distance px toward the target (or factor). truck/pedestal: px right/up, with the target. crane: px up, target stays. pan/tilt: degrees right/up. roll: degrees. orbit: degrees around the target (+ vertical_degrees). zoom: to_zoom, factor, to_focal_length or to_fov. rack_focus: to_focus_distance or to_layer_id (turns depth of field on). path: waypoints at absolute times. combine: add to existing animation instead of replacing keys in range. Position/target moves need a two-node camera; rigs get their controls keyed.",
    {
      layer_id: id("Camera layer"),
      type: z.enum(["dolly", "truck", "pedestal", "crane", "pan", "tilt", "roll", "orbit", "zoom", "rack_focus", "path"]).describe("Kind of move"),
      start: Time.optional(), duration: z.number().positive().optional().describe("Seconds"), easing: z.enum(["linear", "ease_in", "ease_out", "ease_in_out"]).optional().describe("Default ease_in_out"), combine: z.boolean().optional().describe("Add to the animation already there instead of replacing keys in range"),
      spatial: z.enum(["smooth", "linear"]).optional().describe("Path between keys: smooth (default, can overshoot) or linear"),
      distance: z.number().optional().describe("px (dolly, truck, pedestal, crane)"), factor: z.number().positive().optional().describe("Multiplier (dolly distance, zoom)"), degrees: z.number().optional().describe("pan, tilt, roll, orbit"), vertical_degrees: z.number().optional().describe("orbit: also up / down"),
      target: V3.optional(), step_degrees: z.number().min(1).max(45).optional().describe("Degrees between keyframes for orbit, pan and tilt (default 5)"),
      to_zoom: z.number().positive().optional().describe("zoom: end zoom px"), to_focal_length: z.number().positive().optional().describe("zoom: end focal length mm"), to_fov: z.number().gt(0).lt(180).optional().describe("zoom: end field of view, degrees"),
      to_focus_distance: z.number().min(0).optional().describe("rack_focus: end focus distance px"), to_layer_id: z.number().int().optional().describe("rack_focus: end focused on this layer"), enable_dof: z.boolean().optional().describe("Turn depth of field on"),
      waypoints: z.array(z.strictObject({ t: Time, position: V3.optional(), point_of_interest: V3.optional() })).min(2).optional().describe("path: [{t, position, point_of_interest}] at absolute times"),
    },
  );

  r.bridged(
    "camera_shake",
    "Add handheld shake (wiggle expressions, works over keyframes). amount in px, rotation_amount in degrees, frequency per second, octaves adds detail, include_depth shakes z, seed changes the pattern. remove true takes every shake off (or target's only).",
    {
      layer_id: id("Camera layer"), target: z.enum(["position", "point_of_interest", "rotation", "all"]).optional().describe("What shakes (default position; all with remove)"), amount: z.number().min(0).optional().describe("px (default 10)"),
      rotation_amount: z.number().min(0).optional().describe("Degrees (default 0.3)"), frequency: z.number().positive().optional().describe("Shakes per second (default 2)"), octaves: z.number().int().min(1).max(8).optional().describe("Detail layers (default 2)"),
      include_depth: z.boolean().optional().describe("Shake z too"), seed: z.number().int().optional().describe("Pattern number (default 1)"), remove: z.boolean().optional().describe("Take the shake off"),
    },
    { idempotent: true },
  );

  r.bridged(
    "camera_rig",
    "create: add two 3D null controls (camera position and target) that drive a two-node camera by expressions; its keys move onto them. Animate the controls (camera_move does) or parent layers to them; do not rename them. remove: put the animation back on the camera (delete_controls false keeps the nulls).",
    { layer_id: id("Camera layer"), action: z.enum(["create", "remove"]).describe("create the control nulls, or remove them"), delete_controls: z.boolean().optional().describe("remove: delete the nulls too (default true)") },
  );

  r.bridged(
    "set_3d",
    "Make a layer 3D and set its transform (scale in percent, rotation/orientation in degrees) and material; static, or keyframes when time is given. Any field turns 3D on unless three_d is false. Not for cameras/lights (set_camera, set_light).",
    {
      layer_id: id("Layer"), three_d: z.boolean().optional().describe("false turns 3D off"), position: V3.optional(), z: z.number().optional().describe("Depth only (keeps x/y and keys)"), anchor: V3.optional(), scale: V3.optional().describe("%"), orientation: V3.optional().describe("degrees"),
      rotation: Rot3.optional(), material: Material.optional().describe("Material options: shadows, light transmission, specular, reflection, transparency"), time: Time.optional(),
    },
    { idempotent: true },
  );

  r.bridged(
    "set_light",
    "Edit a light; static, or keyframes when time is given. intensity in percent; cone_angle/cone_feather for spot lights. Returns the light's settings.",
    {
      layer_id: id("Light layer"), name: z.string().optional().describe("Layer name"), light_type: LightType.optional(), intensity: z.number().min(0).optional().describe("%"),
      color: Color.optional(), cone_angle: z.number().min(0).max(180).optional().describe("Spot cone degrees"), cone_feather: z.number().min(0).max(100).optional().describe("Spot cone feather %"),
      falloff: z.enum(["none", "smooth", "inverse_square_clamped"]).optional().describe("Light falloff"), falloff_radius: z.number().min(0).optional().describe("Falloff start px"), falloff_distance: z.number().min(0).optional().describe("Falloff distance px"),
      casts_shadows: z.boolean().optional().describe("Cast shadows"), shadow_darkness: z.number().min(0).max(100).optional().describe("%"), shadow_diffusion: z.number().min(0).optional().describe("Shadow softness px"),
      ...Xform, time: Time.optional(),
    },
    { idempotent: true },
  );

  r.bridged(
    "set_3d_view",
    "Switch the comp viewer's 3D view (editor only: previews and renders use the active camera). comp_id opens that comp first. Runs a menu command, so it cannot be undone.",
    {
      view: z.enum(["active_camera", "default", "front", "left", "top", "back", "right", "bottom", "custom_1", "custom_2", "custom_3"]).describe("3D view to show"),
      comp_id: id("Comp").optional(),
    },
    { destructive: false, idempotent: true },
  );
}
