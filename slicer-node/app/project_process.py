"""Portable MakerWorld process values for the H3C 0.4 mm profile."""
import math

# No temperatures, tool motion, scripts or machine identifiers from the download.
EDITABLE = {
    "layer_height": ("层高 (mm)", .08, .28, False),
    "wall_loops": ("墙层数", 1, 100, True),
    "sparse_infill_density": ("填充 (%)", 0, 100, False),
    "top_shell_layers": ("顶层", 0, 100, True),
    "bottom_shell_layers": ("底层", 0, 100, True),
    "enable_support": ("支撑", 0, 1, True),
}
BOUNDS = {
    **EDITABLE,
    "initial_layer_print_height": ("首层", .08, .28, False),
    "support_threshold_angle": ("支撑角度", 0, 90, False),
    "brim_width": ("裙边", 0, 50, False),
    "brim_object_gap": ("裙边间距", 0, 5, False),
    "raft_layers": ("底筏", 0, 20, True),
    "infill_direction": ("填充方向", -360, 360, False),
    "skirt_loops": ("裙圈", 0, 100, True),
    **{k: (k, 0, 10, False) for k in (
        "top_shell_thickness", "bottom_shell_thickness", "support_top_z_distance",
        "support_bottom_z_distance", "support_object_xy_distance", "support_interface_spacing")},
    **{k: (k, 0, 1, True) for k in (
        "support_on_build_plate_only", "detect_thin_wall", "infill_combination",
        "only_one_wall_top", "spiral_mode", "reduce_crossing_wall")},
}
CHOICES = {
    "sparse_infill_pattern": {"grid", "gyroid", "cubic", "line", "rectilinear", "honeycomb",
                              "triangles", "adaptivecubic", "supportcubic", "concentric", "crosshatch"},
    "support_type": {"normal(auto)", "normal(manual)", "tree(auto)", "tree(manual)"},
    "wall_generator": {"classic", "arachne"},
    "seam_position": {"nearest", "aligned", "back", "random"},
    "ironing_type": {"no ironing", "top", "topmost", "all solid"},
}


def checked(key, raw):
    if key in CHOICES:
        if str(raw) not in CHOICES[key]:
            raise ValueError(key)
        return str(raw)
    label, lo, hi, integer = BOUNDS[key]
    if isinstance(raw, bool):
        raw = int(raw)
    if key == "sparse_infill_density" and isinstance(raw, str):
        raw = raw.removesuffix("%")
    try:
        value = float(raw)
    except (TypeError, ValueError, OverflowError):
        raise ValueError(f"{label} 需要数字") from None
    if not math.isfinite(value) or not lo <= value <= hi or (integer and not value.is_integer()):
        raise ValueError(f"{label} 需要在 {lo} 至 {hi} 之间" + ("的整数" if integer else ""))
    return f"{value:g}" + ("%" if key == "sparse_infill_density" else "")


def extract(settings):
    values, skipped = {}, []
    for key in sorted((BOUNDS.keys() | CHOICES.keys()) & settings.keys()):
        try:
            values[key] = checked(key, settings[key])
        except ValueError:
            skipped.append(key)
    return {"values": values, "skipped": skipped, "name": str(settings.get("print_settings_id") or "")}


def apply(profile, source, use_source, edits):
    if not isinstance(edits, dict) or edits.keys() - EDITABLE.keys():
        raise ValueError("不支持的工艺调整")
    if use_source:
        profile.update(source["values"])
    for key, raw in edits.items():
        profile[key] = checked(key, raw)
    return {key: profile[key] for key in EDITABLE if key in profile}
