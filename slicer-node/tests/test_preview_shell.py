"""Geometry and resource bounds of the drag-only preview mesh."""
import io
import struct
import tempfile
import unittest
from pathlib import Path

from app import preview_shell as shell


def square(a, b):
    return [(a,a,b,a), (b,a,b,b), (b,b,a,b), (a,b,a,a)]


class RotationShell(unittest.TestCase):
    def test_separate_parts_hole_and_support(self):
        lines = square(0,16) + square(4,12) + square(20,25) + square(27,31)
        source = io.BytesIO(b"".join(struct.pack("<4f4x", *s) for s in lines))
        layer = dict(offset=0, count=16, ranges={"0":[0,12], "9":[12,4]})
        rows = shell._raster(source, layer, 20, 0,0,1,1,32,32)
        self.assertTrue(rows[2] & (1<<2))
        self.assertFalse(rows[8] & (1<<8))
        self.assertFalse(rows[18])
        self.assertTrue(rows[22] & (1<<22))
        self.assertFalse(rows[29])

    def test_versions_and_placement(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "segments.bin"
            results = []
            for version, stride in ((5,16), (6,20), (7,24)):
                path.write_bytes(b"prefix" + b"".join(struct.pack("<4f", *s).ljust(stride,b"\0")
                                                     for s in square(10,30)))
                layers = [dict(z=i*.2, offset=6, count=4) for i in range(1,101)]
                index = dict(version=version, layers=layers, bbox=[10,10,.2,30,30,20])
                data = shell.build(path, index)
                self.assertEqual(struct.unpack_from("<6f", data), (10,10,0,20,20,20))
                self.assertGreater(len(data),24)
                self.assertLessEqual(len(data)-24, shell.MAX_TRIANGLES*18)
                self.assertEqual((len(data)-24)%18, 0)
                results.append(data)
            self.assertEqual(results[0],results[1])
            self.assertEqual(results[1],results[2])

    def test_empty_and_support_only(self):
        for layers in ([], [dict(z=.2,count=5,ranges={"9":[0,5]})]):
            self.assertEqual(shell.build(None, dict(layers=layers,bbox=[1]*6)), b"")
