// Masks and track mattes. (src/tools/masks.ts)

C.add_mask = function (a: Args["add_mask"]) {
  need(a, ["layer_id", "shape"]);
  var l = getLayer(a.layer_id), masks = l.property("ADBE Mask Parade"), m, shp, mode;
  if (!masks) fail("BAD_ARGS", "Layer does not support masks", "Masks go on solid, footage, text, shape and precomp layers (not cameras or lights)");
  shp = shapeFromSpec(a.shape, l.width || l.containingComp.width, l.height || l.containingComp.height);
  if (has(a, "mode")) { mode = MASKMODES[a.mode]; if (!mode) fail("BAD_ARGS", "Unknown mask mode: " + a.mode); }
  m = masks.addProperty("ADBE Mask Atom");
  m.property("ADBE Mask Shape").setValue(shp);
  if (mode) m.maskMode = (MaskMode as any)[mode];
  if (has(a, "inverted")) m.inverted = a.inverted;
  if (has(a, "feather_xy")) m.property("ADBE Mask Feather").setValue(a.feather_xy);
  else if (has(a, "feather")) m.property("ADBE Mask Feather").setValue([a.feather, a.feather]);
  if (has(a, "opacity")) m.property("ADBE Mask Opacity").setValue(a.opacity);
  if (has(a, "expansion")) m.property("ADBE Mask Offset").setValue(a.expansion);
  if (a.name) m.name = a.name;
  return { mask_index: m.propertyIndex, name: m.name, path: ["ADBE Mask Parade", m.propertyIndex] };
};

// Using a layer as a matte hides it (its enabled flag becomes false), as in the timeline UI.
C.set_track_matte = function (a: Args["set_track_matte"]) {
  need(a, ["layer_id"]);
  var l = getLayer(a.layer_id), comp = l.containingComp, mt = a.type || "alpha", tm = MATTES[mt], matte;
  if (!tm) fail("BAD_ARGS", "type must be alpha, alpha_inverted, luma or luma_inverted");
  if (!has(a, "matte_layer_id")) {
    l.trackMatteType = TrackMatteType.NO_TRACK_MATTE;
    return { layer: layerRef(l), matte_layer_id: null };
  }
  matte = getLayer(a.matte_layer_id);
  if (matte.containingComp.id !== comp.id) fail("BAD_ARGS", "Matte layer is in a different comp", "Use a matte layer from the same comp (get_comp lists them)");
  if (matte.id === l.id) fail("BAD_ARGS", "A layer cannot be its own matte", "Pass another layer, or null to remove the matte");
  if (typeof l.setTrackMatte === "function") {
    l.setTrackMatte(matte, (TrackMatteType as any)[tm]); // After Effects 23+
  } else {
    // older versions use the layer directly above as the matte
    if (l.index === 1 || comp.layer(l.index - 1).id !== matte.id) fail("UNSUPPORTED", "This After Effects version needs the matte layer directly above the target layer", "Use reorder_layer to place the matte directly above it, then retry");
    l.trackMatteType = (TrackMatteType as any)[tm];
  }
  const out: Obj = { layer: layerRef(l), matte_layer_id: matte.id, type: mt };
  if ((l as AVLayer).threeDLayer && hasLayerStyles(l)) out.warning = STYLED_3D_NOTE;
  return out;
};
