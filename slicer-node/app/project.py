"""Direct 3MF project support (pre-coloured / mixed-colour files).

The normal plate flow rebuilds meshes and therefore drops per-triangle paint and
mixed-filament slots.  Files such as Bambu Studio 3MFs must be sliced from their
original geometry: this module reads their filament/plate metadata and can write a
copy with replaced project settings while keeping 3D/ and paint untouched.
"""
from __future__ import annotations

import json
import shutil
import math
from . import project_process
import re
import zipfile
from pathlib import Path
from typing import Any
import xml.etree.ElementTree as ET

from . import models

_META_CACHE: dict[str, tuple[int, int, dict[str, Any]]] = {}

_PLATE_MAP_KEYS = ("filament_map_mode", "filament_maps", "filament_volume_maps",
                   "filament_nozzle_maps", "filament_volume_map")


class ProjectError(Exception):
    pass


def _local(tag: str) -> str:
    return tag.split("}", 1)[-1]


def _parse_float_list(raw: Any) -> list[float]:
    if isinstance(raw, (list, tuple)):
        vals = raw
    else:
        vals = str(raw or "").replace(";", ",").split(",")
    out: list[float] = []
    for v in vals:
        try:
            out.append(float(v))
        except (TypeError, ValueError):
            pass
    return out


def _parse_int_list(raw: Any) -> list[int]:
    if isinstance(raw, (list, tuple)):
        vals = raw
    else:
        vals = str(raw or "").replace(";", ",").split(",")
    out: list[int] = []
    for v in vals:
        try:
            out.append(int(float(v)))
        except (TypeError, ValueError):
            pass
    return out


def _bool_at(vals: Any, i: int) -> bool:
    if not isinstance(vals, (list, tuple)) or i >= len(vals):
        return False
    v = str(vals[i]).strip().lower()
    return v in ("1", "true", "yes", "on")


def _str_at(vals: Any, i: int, whole: bool = False) -> str:
    if isinstance(vals, (list, tuple)):
        if whole:
            return ",".join(str(x) for x in vals if str(x) != "")
        return str(vals[i]) if i < len(vals) else ""
    return str(vals or "")


def _meta_name(prefix: str, i: int) -> str:
    return "%s %d" % (prefix, i + 1)


def read_meta(settings, name: str) -> dict[str, Any]:
    path = models.path_of(settings, name)
    st = path.stat()
    key = str(path)
    hit = _META_CACHE.get(key)
    if hit and hit[0] == st.st_size and hit[1] == st.st_mtime_ns:
        return hit[2]
    try:
        zf = zipfile.ZipFile(path)
    except zipfile.BadZipFile as e:
        raise ProjectError("3MF 不是 zip: %s" % e) from e
    with zf:
        data = _metadata(zf, path)
    data["revision"] = f"{st.st_size}-{st.st_mtime_ns}"
    if len(_META_CACHE) >= 64:
        _META_CACHE.pop(next(iter(_META_CACHE)), None)
    _META_CACHE[key] = (st.st_size, st.st_mtime_ns, data)
    return data


def thumbnail(path, plate):
    with zipfile.ZipFile(path) as archive:
        for stem in ("plate_", "top_", "plate_no_light_"):
            name = f"Metadata/{stem}{plate}.png"
            if name in archive.namelist() and archive.getinfo(name).file_size <= 4_194_304:
                png = archive.read(name)
                if (png.startswith(b"\x89PNG\r\n\x1a\n") and len(png) >= 24
                        and max(int.from_bytes(png[i:i+4], "big") for i in (16, 20)) <= 2048):
                    return png
    raise ProjectError("此盘没有缩略图")


def _metadata(zf, path):
    names = zf.namelist()
    try:
        ps = json.loads(zf.read("Metadata/project_settings.config"))
    except (KeyError, OSError, ValueError) as e:
        raise ProjectError("3MF 里没有可读的 project_settings.config：%s" % e) from e
    if not isinstance(ps, dict):
        raise ProjectError("project_settings.config 不是对象")
    colours = ps.get("filament_colour") or ps.get("filament_colour_type") or []
    count = len(colours) if isinstance(colours, (list, tuple)) else 0
    if not count:
        # fall back to filament_settings_id if colour array is missing
        fs = ps.get("filament_settings_id") or []
        count = len(fs) if isinstance(fs, (list, tuple)) else 0
    if not count:
        raise ProjectError("3MF 里没有 filament 定义")

    is_mixed = ps.get("filament_is_mixed") or []
    components = ps.get("filament_mixed_components") or []
    ratios = ps.get("filament_mixed_sublayer_ratios") or []
    gradients = ps.get("filament_mixed_gradient") or []
    gradients_range = ps.get("filament_mixed_gradient_range") or []
    per_part = ps.get("filament_mixed_gradient_per_part") or []
    gradients_curve = ps.get("filament_mixed_gradient_curve") or []
    types = ps.get("filament_type") or []

    filaments: list[dict[str, Any]] = []
    for i in range(count):
        mixed = _bool_at(is_mixed, i)
        comps = _parse_int_list(components[i]) if isinstance(components, (list, tuple)) and i < len(components) else []
        rats = _parse_float_list(ratios[i]) if isinstance(ratios, (list, tuple)) and i < len(ratios) else []
        grad = _bool_at(gradients, i)
        gr = _parse_float_list(gradients_range[i]) if isinstance(gradients_range, (list, tuple)) and i < len(gradients_range) else []
        curve = gradients_curve[i] if isinstance(gradients_curve, (list, tuple)) and i < len(gradients_curve) else ""
        filaments.append({
            "index": i + 1,
            "name": _meta_name("颜色", i),
            "color": _str_at(colours, i) or "#808080",
            "type": _str_at(types, i) or "",
            "mixed": mixed,
            "components": comps,
            "ratios": rats,
            "gradient": grad and mixed and len(comps) == 2,
            "gradient_start": gr[0] if len(gr) >= 1 else 0.1,
            "gradient_end": gr[1] if len(gr) >= 2 else 0.9,
            "gradient_curve": str(curve or ""),
            "per_part": _bool_at(per_part, i),
        })

    # plates/objects from model_settings.config
    objects: list[dict[str, Any]] = []
    plates: list[dict[str, Any]] = []
    used_extruders: set[int] = set()
    ms_name = next((n for n in names if n.lower().endswith("model_settings.config")), None)
    if ms_name:
        try:
            root = ET.fromstring(zf.read(ms_name))
            for el in root.iter():
                el.tag = _local(el.tag)
            for obj in root.findall("object"):
                oid = obj.get("id") or ""
                meta = {}
                for md in obj.findall("metadata"):
                    meta[md.get("key") or ""] = md.get("value") or ""
                try:
                    ext = int(float(meta.get("extruder") or 1))
                except (TypeError, ValueError):
                    ext = 1
                parts = obj.findall("part")
                geometry_parts = [p for p in parts if str(p.get("subtype") or "normal_part") != "modifier_part"]
                if geometry_parts:
                    for part in geometry_parts:
                        pmeta = {}
                        for md in part.findall("metadata"):
                            pmeta[md.get("key") or ""] = md.get("value") or ""
                        raw = str(pmeta.get("extruder") or "").strip()
                        if raw in ("", "0"):
                            pext = ext
                        else:
                            try:
                                pext = int(float(raw))
                            except (TypeError, ValueError):
                                pext = ext
                        if pext > 0:
                            used_extruders.add(pext)
                else:
                    used_extruders.add(ext)
                objects.append({
                    "id": oid,
                    "name": meta.get("name") or ("对象 %s" % oid),
                    "extruder": ext,
                })
            obj_by_id = {o["id"]: o for o in objects}
            for pl in root.findall("plate"):
                pmeta = {}
                for md in pl.findall("metadata"):
                    pmeta[md.get("key") or ""] = md.get("value") or ""
                try:
                    pid = int(float(pmeta.get("plater_id") or len(plates) + 1))
                except (TypeError, ValueError):
                    pid = len(plates) + 1
                inst = []
                for mi in pl.findall("model_instance"):
                    mmeta = {}
                    for md in mi.findall("metadata"):
                        mmeta[md.get("key") or ""] = md.get("value") or ""
                    oid = mmeta.get("object_id") or ""
                    o = obj_by_id.get(oid)
                    if o:
                        inst.append({"id": o["id"], "name": o["name"],
                                     "extruder": o["extruder"]})
                plates.append({
                    "id": pid,
                    "name": pmeta.get("plater_name") or ("盘 %d" % pid),
                    "objects": inst,
                })
        except ET.ParseError:
            pass

    # paint count: a presence/count flag for the UI; scan compressed object streams
    paint = 0
    for n in names:
        if not n.lower().endswith(".model"):
            continue
        with zf.open(n) as fh:
            while True:
                chunk = fh.read(1024 * 1024)
                if not chunk:
                    break
                paint += chunk.count(b"paint_color=")

    bases = [f for f in filaments if not f["mixed"]]
    mixes = [f for f in filaments if f["mixed"]]
    used_sorted = sorted(used_extruders)
    base_indexes = {int(f["index"]) for f in bases}
    effect_supported = (
        paint == 0
        and len(used_sorted) == 1
        and not mixes
        and used_sorted[0] in base_indexes
    )
    data = {
        "file": path.name,
        "filament_count": count,
        "base_count": len(bases),
        "mixed_count": len(mixes),
        "used_extruders": used_sorted,
        "effect_supported": effect_supported,
        "paint_count": paint,
        "filament_ids": list(ps.get("filament_ids") or []) if isinstance(ps.get("filament_ids"), (list, tuple)) else [],
        "printer_model": str(ps.get("printer_model") or ""),
        "printer_settings_id": str(ps.get("printer_settings_id") or ""),
        "filaments": filaments,
        "objects": objects,
        "plates": plates,
        "has_mixed": bool(mixes),
        "source": "bambu-project" if ps.get("printer_model") else "project",
    }
    data["process"] = project_process.extract(ps)
    return data


def _strip_plate_mapping(xml_text: str) -> str:
    # remove only plate-level filament map metadata; objects/instances remain intact
    for key in _PLATE_MAP_KEYS:
        xml_text = re.sub(r'\s*<metadata\s+key="%s"[^>]*/>' % re.escape(key), '', xml_text)
    return xml_text


def _remap_model_extruders(xml_text: str, virtual_index: int) -> str:
    """Rewrite model_settings extruder references to a synthetic mixed filament.

    This is only used for unpainted single-colour projects: there is no
    per-triangle paint to remap, only the object/part default extruder.
    """
    try:
        root = ET.fromstring(xml_text)
    except ET.ParseError as e:
        raise ProjectError("model_settings.config 解析失败：%s" % e) from e
    for el in root.iter():
        if _local(el.tag) != "object":
            continue
        obj_md = None
        for md in el.findall("metadata"):
            if md.get("key") == "extruder":
                obj_md = md
                break
        if obj_md is None:
            obj_md = ET.SubElement(el, "metadata", {"key": "extruder", "value": str(virtual_index)})
        else:
            obj_md.set("value", str(virtual_index))
        for part in el.findall("part"):
            if str(part.get("subtype") or "normal_part") == "modifier_part":
                continue
            for md in part.findall("metadata"):
                if md.get("key") == "extruder":
                    md.set("value", str(virtual_index))
    body = ET.tostring(root, encoding="unicode")
    return '<?xml version="1.0" encoding="UTF-8"?>\n' + body


def prepare_source(path: Path, dest: Path, project_settings: dict[str, Any],
                   extruder_remap: int | None = None) -> None:
    """Copy a source 3MF, replacing print settings and dropping plate-level maps.

    Geometry, plate thumbnails and all paint attributes remain byte-for-byte
    untouched.  For unpainted single-colour projects, ``extruder_remap`` also
    points the model at a synthesized mixed filament slot.
    """
    with zipfile.ZipFile(path) as zf, zipfile.ZipFile(dest, "w", zipfile.ZIP_DEFLATED) as out:
        for item in zf.infolist():
            name = item.filename
            low = name.lower()
            if low == "metadata/project_settings.config":
                continue
            if low.startswith("metadata/process_settings"):
                continue
            if low == "metadata/slice_info.config":
                continue
            if low.endswith((".gcode", ".gcode.md5", "custom_gcode_per_layer.xml")):
                continue
            if not low.endswith("model_settings.config"):
                with zf.open(item) as src, out.open(item.filename, "w") as dst:
                    shutil.copyfileobj(src, dst, 1024 * 1024)
                continue
            text = _strip_plate_mapping(zf.read(name).decode("utf-8", "replace"))
            if extruder_remap is not None:
                text = _remap_model_extruders(text, int(extruder_remap))
            out.writestr(item, text.encode("utf-8"))
        out.writestr("Metadata/project_settings.config",
                     json.dumps(project_settings, ensure_ascii=False, indent=4))


def hex_to_rgb(colour: str) -> tuple[int, int, int]:
    s = str(colour or "").strip().lstrip("#")
    if len(s) < 6:
        return (128, 128, 128)
    try:
        return (int(s[0:2], 16), int(s[2:4], 16), int(s[4:6], 16))
    except ValueError:
        return (128, 128, 128)


def blend_hex(colours: list[str], weights: list[float]) -> str:
    """Approximate sRGB blend used for preview; physical colour mixing can differ."""
    total = sum(w for w in weights if w > 0) or 1.0
    rgb = [0.0, 0.0, 0.0]
    for c, w in zip(colours, weights):
        if w <= 0:
            continue
        r, g, b = hex_to_rgb(c)
        rgb[0] += r * w / total
        rgb[1] += g * w / total
        rgb[2] += b * w / total
    return "#%02X%02X%02X" % tuple(max(0, min(255, int(round(x)))) for x in rgb)


def _first_str(v: Any, default: str = "") -> str:
    if isinstance(v, (list, tuple)):
        return str(v[0]) if v else default
    return str(v) if v is not None else default


def _doc_type(doc: dict[str, Any]) -> str:
    return _first_str(doc.get("filament_type"), "").strip()


def _doc_colour(doc: dict[str, Any]) -> str:
    return _first_str(doc.get("filament_colour"), "#808080")


def _normalise_ratio(raw: list[float], n: int) -> list[float]:
    vals = [max(0.0, float(x)) for x in raw][:n]
    while len(vals) < n:
        vals.append(0.0)
    s = sum(vals)
    if s <= 0:
        raise ProjectError("叠色比例合计必须大于 0")
    return [x / s for x in vals]


def build_project(meta: dict[str, Any], base_map: dict[int, int],
                  base_docs: dict[int, dict[str, Any]],
                  mix_map: dict[int, dict[str, Any]]) -> dict[str, Any]:
    """Validate a colour plan and return project settings / docs / print mapping.

    base_map:  {1-based physical project-filament index: AMS slot 0..8}
    mix_map:   {1-based mixed project-filament index: {components, ratios,
                                                       gradient, gradient_start, gradient_end}}
    """
    filas = meta.get("filaments") or []
    base_ids = {int(f["index"]) for f in filas if not f.get("mixed")}
    mixed_ids = {int(f["index"]) for f in filas if f.get("mixed")}
    for i in sorted(base_ids):
        if i not in base_map:
            raise ProjectError("基础色 %d 还没有映射 AMS 槽位" % i)
        if i not in base_docs:
            raise ProjectError("基础色 %d 映射的 AMS 槽位没有可用的耗材配置" % i)
    for i in base_ids:
        try:
            slot = int(base_map[i])
        except (TypeError, ValueError):
            raise ProjectError("基础色 %d 的 AMS 槽位不是数字" % i) from None
        if slot < 0 or slot > 8:
            raise ProjectError("AMS 槽位必须在 0-8 之间")
        base_map[i] = slot

    n = len(filas)
    out_docs: list[dict[str, Any]] = []
    colours: list[str] = []
    types: list[str] = []
    ids: list[str] = []
    names: list[str] = []
    is_mixed_arr: list[str] = []
    comp_arr: list[str] = []
    ratio_arr: list[str] = []
    grad_arr: list[str] = []
    grad_range_arr: list[str] = []
    grad_curve_arr: list[str] = []
    grad_per_part_arr: list[str] = []
    for f in filas:
        idx = int(f["index"])
        if not f.get("mixed"):
            doc = dict(base_docs[idx])
            out_docs.append(doc)
            colours.append(_doc_colour(doc))
            types.append(_doc_type(doc))
            ids.append(_first_str(doc.get("filament_id"), "F%d" % idx))
            names.append(_first_str(doc.get("name"), "基础 %d" % idx))
            is_mixed_arr.append("0")
            comp_arr.append("")
            ratio_arr.append("")
            grad_arr.append("0")
            grad_range_arr.append("")
            grad_curve_arr.append("")
            grad_per_part_arr.append("0")
            continue

        # mixed slot
        m = mix_map.get(idx) or {}
        comps = [int(x) for x in (m.get("components") or f.get("components") or [])]
        if len(comps) < 2 or len(comps) > 3:
            raise ProjectError("叠色 %d 必须选 2 或 3 个基础色" % idx)
        if len(set(comps)) != len(comps):
            raise ProjectError("叠色 %d 的组件不能重复" % idx)
        for c in comps:
            if c not in base_ids:
                raise ProjectError("叠色 %d 的组件 %s 不是物理基础色" % (idx, c))
        if len({base_map[c] for c in comps}) != len(comps):
            raise ProjectError("叠色组件必须使用不同的 AMS 槽")
        comp_docs = [base_docs[c] for c in comps]
        mats = [_doc_type(d).upper() for d in comp_docs]
        if len(set(mats)) > 1:
            raise ProjectError("叠色 %d 的组件材料不一致：%s" % (idx, " / ".join(mats)))
        gradient = bool(m.get("gradient", f.get("gradient", False)))
        if gradient and len(comps) != 2:
            raise ProjectError("Z 渐变只支持 2 个组件的叠色（叠色 %d）" % idx)
        if gradient:
            try:
                gs = float(m.get("gradient_start", f.get("gradient_start", 0.1)))
                ge = float(m.get("gradient_end", f.get("gradient_end", 0.9)))
            except (TypeError, ValueError):
                raise ProjectError("叠色 %d 的渐变起止比例不是数字" % idx) from None
            if not (0 < gs < 1 and 0 < ge < 1):
                raise ProjectError("叠色 %d 的渐变起止比例必须在 0~100%% 之间（不含端点）" % idx)
            # the engine validates the ratio array even in gradient mode, although it
            # uses the gradient curve for the actual per-layer split.
            ratios = [0.5, 0.5]
        else:
            raw_ratios = m.get("ratios") or f.get("ratios") or []
            if len(raw_ratios) != len(comps) or any(not math.isfinite(float(x)) or float(x) <= 0 for x in raw_ratios):
                raise ProjectError("叠色比例必须为正数，且数量与组件一致")
            ratios = _normalise_ratio(list(raw_ratios), len(comps))
            if abs(sum(float(x) for x in (m.get("ratios") or raw_ratios)) - 1.0) > 0.02:
                raise ProjectError("叠色 %d 的比例合计必须为 100%%" % idx)
            gs = ge = 0.0
        comp_colours = [_doc_colour(base_docs[c]) for c in comps]
        if gradient:
            mix_colour = blend_hex(comp_colours, [0.5, 0.5])
        else:
            mix_colour = blend_hex(comp_colours, ratios)
        first_doc = dict(base_docs[comps[0]])
        # keep the first component's preset (as Bambu Studio's CLI remap path does),
        # but give the virtual slot its blended display colour.
        first_doc["filament_colour"] = [mix_colour]
        first_doc["filament_type"] = [_doc_type(base_docs[comps[0]])]
        out_docs.append(first_doc)
        colours.append(mix_colour)
        types.append(_doc_type(base_docs[comps[0]]))
        ids.append(_first_str(base_docs[comps[0]].get("filament_id"), "F%d" % idx))
        names.append(_first_str(first_doc.get("name"), "叠色 %d" % idx))
        is_mixed_arr.append("1")
        comp_arr.append(",".join(str(c) for c in comps))
        ratio_arr.append(",".join("%.4f" % r for r in ratios))
        grad_arr.append("1" if gradient else "0")
        grad_range_arr.append(("%.4f,%.4f" % (gs, ge)) if gradient else "")
        unchanged = (gradient and comps == f.get("components") and
                     gs == f.get("gradient_start") and ge == f.get("gradient_end"))
        grad_curve_arr.append(f.get("gradient_curve", "") if unchanged else "")
        grad_per_part_arr.append("1" if gradient and f.get("per_part") else "0")

    settings: dict[str, Any] = {
        "filament_settings_id": names,
        "filament_colour": colours,
        "filament_type": types,
        "filament_ids": ids,
        "filament_is_mixed": is_mixed_arr,
        "filament_mixed_components": comp_arr,
        "filament_mixed_sublayer_ratios": ratio_arr,
        "filament_mixed_gradient": grad_arr,
        "filament_mixed_gradient_range": grad_range_arr,
        "filament_mixed_gradient_curve": grad_curve_arr,
        "filament_mixed_gradient_per_part": grad_per_part_arr,
        "enable_mixed_color_sublayer": "1",
        "filament_map_mode": "Nozzle Manual",
        "single_extruder_multi_material": "1",
    }
    # Print command mapping: one entry per project filament; mixed slots are -1.
    ams_mapping: list[int] = []
    ams_mapping2: list[dict[str, int]] = []
    for f in filas:
        idx = int(f["index"])
        if f.get("mixed"):
            ams_mapping.append(-1)
            ams_mapping2.append({"ams_id": 255, "slot_id": 255})
        else:
            slot = int(base_map[idx])
            ams_mapping.append(28 + slot)
            ams_mapping2.append({"ams_id": 32, "slot_id": slot})
    return {
        "settings": settings,
        "docs": out_docs,
        "ams_mapping": ams_mapping,
        "ams_mapping2": ams_mapping2,
        "colours": dict(zip([int(f["index"]) for f in filas], colours)),
        "types": dict(zip([int(f["index"]) for f in filas], types)),
        "names": dict(zip([int(f["index"]) for f in filas], names)),
    }


def regional_effects(meta, effects, slots, docs, trays):
    """Keep painted indices stable. Reuse physical channels and append missing ones."""
    if not isinstance(effects, dict) or meta["mixed_count"]:
        raise ProjectError("已有叠色的项目请直接编辑原配方")
    rows = [dict(f) for f in meta["filaments"]]
    physical = {slot: i for i, slot in slots.items() if str(i) not in effects}
    mixes = {}
    for key, effect in effects.items():
        idx = int(key)
        if idx not in slots or not isinstance(effect, dict) or str(idx) != key:
            raise ProjectError("区域颜色编号错误")
        first = slots.pop(idx)
        docs.pop(idx)
        second = int(effect["second"])
        if first == second or second not in trays:
            raise ProjectError("区域配色需要两个不同的槽")
        components = []
        for slot in (first, second):
            if slot not in physical:
                number = len(rows) + 1
                physical[slot] = number
                rows.append({"index": number, "mixed": False})
                slots[number], docs[number] = slot, trays[slot]
            components.append(physical[slot])
        ratio = float(effect["ratio"])
        if not 0 < ratio < 1:
            raise ProjectError("混色比例必须在 0 和 1 之间")
        rows[idx - 1]["mixed"] = True
        mixes[idx] = {"components": components, "ratios": [ratio, 1-ratio],
                      "gradient": effect.get("gradient") is True,
                      "gradient_start": ratio, "gradient_end": effect.get("end", .9)}
    return {**meta, "filaments": rows, "filament_count": len(rows),
            "base_count": len(slots),
            "mixed_count": len(mixes)}, mixes
