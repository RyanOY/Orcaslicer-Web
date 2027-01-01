"""Offline tests. No calls to an actual printer or slicer."""
import base64
import json
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch

from app import bambu, gcode, project, project_process

REPORT = {"ams": {"ams": [{"id": "32", "tray": [
    {"id": "0", "tray_type": "PLA", "tray_color": "FF0000FF"},
    {"id": "1", "tray_type": "PLA", "cols": ["0000FFFF"]},
    {"id": "2", "tray_type": "PETG", "cols": ["800080FF"]},
]}]}}
CONFIG = {"url": "offline.invalid", "serial": "test", "type": "bambu", "access_code": "test"}
GCODE = """; filament_nozzle_map = 0,1,2
M83
; CHANGE_LAYER
; Z_HEIGHT: 0.2
G1 X1 Y1
G1 X2 Y1 E1 F1200
G1 X2 Y2 E1
; CHANGE_LAYER
; Z_HEIGHT: 0.4
T1
G1 X3 Y2 E1
G1 X3 Y3 E1
"""


def fixture(path):
    with zipfile.ZipFile(path, "w") as z:
        z.writestr("Metadata/project_settings.config", json.dumps({
            "filament_type": ["PLA", "PLA"], "filament_colour": ["#800080", "#0000FF"],
            "layer_height": "0.16", "wall_loops": "3", "sparse_infill_density": "22%",
            "enable_support": "1", "machine_start_gcode": "IGNORE", "nozzle_temperature": "999",
        }))
        z.writestr("3D/3dmodel.model", '<triangle paint_color="4"/>')
        z.writestr("Metadata/model_settings.config", '<config><object id="1"/>'
                   '<plate><metadata key="plater_id" value="1"/></plate>'
                   '<plate><metadata key="plater_id" value="2"/><model_instance>'
                   '<metadata key="object_id" value="1"/></model_instance></plate></config>')
        for i in (1, 2):
            z.writestr(f"Metadata/plate_{i}.png", base64.b64decode(
                "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII="))


class MakerWorld(unittest.TestCase):
    def test_process(self):
        src = project_process.extract({"layer_height": "0.35", "wall_loops": "5",
                                       "sparse_infill_density": "25%", "machine_start_gcode": "IGNORE"})
        self.assertEqual(src["skipped"], ["layer_height"])
        profile = {"layer_height": ".2"}
        project_process.apply(profile, src, True, {"wall_loops": 4})
        self.assertEqual(profile, {"layer_height": ".2", "wall_loops": "4", "sparse_infill_density": "25%"})
        for edits in ({"layer_height": "NaN"}, {"wall_loops": 1.2}, {"machine_start_gcode": ""}):
            with self.assertRaises(ValueError):
                project_process.apply({}, src, True, edits)
        self.assertEqual(project_process.apply({}, src, False, {}), {})

    def test_layer_formats(self):
        with tempfile.TemporaryDirectory() as tmp:
            src = Path(tmp) / "test.gcode"
            src.write_text(GCODE)
            streams = []
            for lite in (True, False):
                dest = Path(tmp) / "test.bin"
                idx = gcode.parse(src, dest, lightweight=lite)
                self.assertEqual(idx["segment_count"], 4)
                json.dumps(idx, allow_nan=False)
                self.assertEqual(idx["layers"][1]["offset"], idx["stride"] * 2)
                data = dest.read_bytes()
                streams.append([data[i:i+20] for i in range(0,len(data),idx["stride"])])
            self.assertEqual(*streams)

    def test_regions(self):
        meta = {"filaments": [{"index": 1}, {"index": 2}], "mixed_count": 0}
        slots = {1: 0, 2: 1}
        trays = {i: {"filament_type": ["PLA"], "filament_colour": [color]}
                 for i, color in enumerate(("#ff0000", "#0000ff"))}
        docs = {1: trays[0], 2: trays[1]}
        updated, mixes = project.regional_effects(meta, {
            "1": {"second": 1, "gradient": True, "ratio": .2, "end": .75}
        }, slots, docs, trays)
        built = project.build_project(updated, slots, docs, mixes)
        self.assertEqual(built["ams_mapping"], [-1,29,28])
        self.assertEqual(built["settings"]["filament_mixed_gradient_range"][0], "0.2000,0.7500")
        self.assertEqual(built["settings"]["filament_mixed_components"][0], "3,2")
        docs[3]["filament_type"] = ["PETG"]
        with self.assertRaises(project.ProjectError):
            project.build_project(updated, slots, docs, mixes)

    def test_source_and_prepared_file(self):
        from dataclasses import replace
        from app import models
        from app.config import load_settings
        with tempfile.TemporaryDirectory() as tmp:
            settings = replace(load_settings(),data_dir=Path(tmp))
            source = Path(tmp) / "source.3mf"
            fixture(source)
            with source.open("rb") as stream:
                uploaded = models.save_upload(settings,"测试.3mf",stream)
            self.assertTrue(uploaded["project"])
            meta = project.read_meta(settings,uploaded["file"])
            self.assertEqual([1,2], [p["id"] for p in meta["plates"]])
            self.assertFalse(meta["effect_supported"])
            self.assertEqual(meta["process"]["values"]["layer_height"], "0.16")
            self.assertNotIn("nozzle_temperature",meta["process"]["values"])
            self.assertTrue(project.thumbnail(source,2).startswith(b"\x89PNG"))
            prepared = Path(tmp)/"prepared.3mf"
            project.prepare_source(source,prepared,{"filament_colour":["#FF0000","#0000FF"]})
            with zipfile.ZipFile(prepared) as z:
                self.assertEqual(z.read("3D/3dmodel.model"),b'<triangle paint_color="4"/>')
                self.assertNotIn(b"IGNORE",z.read("Metadata/project_settings.config"))

    def test_mixed_recipe(self):
        meta = {"filaments": [{"index":1},{"index":2},
                {"index":3,"mixed":True,"components":[1,2],"ratios":[.5,.5]}]}
        docs = {i:{"filament_type":["PLA"]} for i in [1,2]}
        for slots, ratios in [({1:0,2:0},[.5,.5]), ({1:0,2:1},[0,1]),
                              ({1:0,2:1},[float("nan"),1]), ({1:0,2:1},[.5,.1])]:
            with self.assertRaises(project.ProjectError):
                project.build_project(meta,slots,docs,{3:{"ratios":ratios}})
        self.assertEqual(project.build_project(meta,{1:0,2:1},docs,{})["ams_mapping"],[28,29,-1])

    def test_start_guard(self):
        expected = bambu.ams_snapshot(REPORT,[0])
        with patch.dict(bambu._UPLOADS, {("offline.invalid","file"): "test"}), \
                patch.object(bambu, "_report", return_value=REPORT), patch.object(bambu, "_publish") as send:
            args = dict(ams_mapping=[28],ams_mapping2=[{"ams_id":32,"slot_id":0}],plate=2,expected_ams=expected)
            bambu.start(CONFIG,"file",**args)
            self.assertEqual(send.call_args.args[1]["print"]["param"], "Metadata/plate_2.gcode")
            expected["0"]["color"] = "#111111"
            with self.assertRaises(bambu.BambuError):
                bambu.start(CONFIG,"file",**args)
            send.assert_called_once()


if __name__ == "__main__":
    unittest.main()
