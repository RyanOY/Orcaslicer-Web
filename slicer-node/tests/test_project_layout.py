"""Exercise CLI argument selection and result handling without a printer."""
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

from app.config import load_settings
from app.slicer import SliceError, run_slice


class ProjectLayout(unittest.IsolatedAsyncioTestCase):
    async def attempt(self, codes, layout="auto", direct=True, missing=False):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        self.calls = []
        ov = {"__slice_plate": 2, "__arrange": {"auto": "", "preserve": "0", "rearrange": "1"}[layout]}
        if direct:
            ov["__project"] = {"file": "sample.3mf", "layout": layout}

        async def simulate(*args, **kwargs):
            self.assertEqual(args[args.index("--slice")+1], "2")
            out = Path(args[args.index("--outputdir")+1])
            self.assertFalse(any(out.iterdir()))
            self.calls.append(args[args.index("--arrange")+1] if "--arrange" in args else None)
            rc = codes[len(self.calls)-1]
            if rc is not None:
                (out / "result.json").write_text(json.dumps({"return_code": rc}))
            if not missing or rc:
                (out / "plate_2.gcode").write_text("; CHANGE_LAYER\n")
            (out / "plate_1.gcode").write_text("wrong plate")
            return AsyncMock(returncode=206 if rc is None else rc % 256)

        with patch("app.slicer.asyncio.create_subprocess_exec", side_effect=simulate):
            return await run_slice(load_settings(), root, root/"model.3mf",
                                   {"machine": {}, "process": {}}, ov, 30)

    async def test_auto_succeeds_first_try(self):
        summary, _, _ = await self.attempt([0])
        self.assertFalse(summary["rearranged"])
        self.assertEqual(self.calls, [None])

    async def test_retry_on_same_plate(self):
        for first in (-50, None):
            summary, output, _ = await self.attempt([first, 0])
            self.assertTrue(summary["rearranged"])
            self.assertEqual(output.name, "plate_2.gcode")
            self.assertEqual(self.calls, [None, "1"])

    async def test_never_use_stale_or_other_plate(self):
        with self.assertRaises(SliceError):
            await self.attempt([-50, 0], missing=True)
        self.assertEqual(self.calls, [None, "1"])

    async def test_empty_twice(self):
        with self.assertRaisesRegex(SliceError, "第 2 盘.*已尝试重排.*rc=-50"):
            await self.attempt([-50,-50])
        self.assertEqual(self.calls, [None, "1"])

    async def test_no_implicit_retries(self):
        for mode, direct, rc, expected in [
            ("preserve", True, -50, "0"), ("rearrange", True, -50, "1"),
            ("auto", False, -50, None), ("auto", True, -17, None),
        ]:
            with self.assertRaises(SliceError):
                await self.attempt([rc], mode, direct)
            self.assertEqual(self.calls, [expected])


if __name__ == "__main__":
    unittest.main()
