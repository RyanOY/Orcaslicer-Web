"""Page boundaries, legacy record conversion and cache revision handling."""
import io
import struct
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi import HTTPException

from app import main
from app.jobs import Job


class Pages(unittest.TestCase):
    def test_legacy_partial_layers(self):
        for version, stride in ((3, 17), (4, 18), (5, 20)):
            with self.subTest(version=version):
                rows = [struct.pack("<ffffBBH", i, i+1, i+2, i+3, i, i+10, i+300)
                        for i in range(6)]
                layers = [{"offset": 0, "count": 3}, {"offset": 3*stride, "count": 3}]
                src = io.BytesIO(b"".join(row[a:b] for group in [rows[:3], rows[3:]]
                                          for a,b in [(0,16),(16,17),(17,18),(18,20)]
                                          if b <= stride for row in group))
                index = {"version": version, "layers": layers}
                self.assertEqual(main._page_records(src, index, 2, 3),
                                 b"".join(r[:stride].ljust(20, b"\0") for r in rows[2:5]))

    def test_interleaved_page_offsets(self):
        for version, stride in ((6, 20), (7, 24)):
            with self.subTest(version=version):
                raw = bytes(range(5*stride))
                self.assertEqual(main._page_records(io.BytesIO(raw), {"version":version}, 2, 1),
                                 raw[2*stride:3*stride])

    def test_paging_and_revision(self):
        with tempfile.TemporaryDirectory() as root:
            path = Path(root) / "segments.bin"
            total = main.PREVIEW_PAGE + 11
            path.write_bytes(b"".join(struct.pack("<I16x", i) for i in range(total)))
            revision = str(path.stat().st_mtime_ns)
            job = Job("test", "sample", "", "", None, preview_status="ready", preview_bin=str(path))
            index = {"version": 6, "segment_count": total}
            with patch.object(main.manager, "get", return_value=job), \
                    patch.object(main, "_preview_index", return_value=index):
                last = main.preview_page("test", 1, revision)
                self.assertEqual(last.body, path.read_bytes()[-11*20:])
                sample = main.preview_page("test", -1, revision).body
                self.assertEqual(len(sample), main.PREVIEW_PAGE * 20)
                self.assertEqual(struct.unpack_from("<I", sample, -20)[0], total-1)
                for number, rev, code in ((-2,revision,416), (2,revision,416), (0,"stale",409)):
                    with self.assertRaises(HTTPException) as error:
                        main.preview_page("test", number, rev)
                    self.assertEqual(error.exception.status_code, code)
                job.preview_status = "pending"
                with self.assertRaises(HTTPException) as error:
                    main.preview_page("test", 0, revision)
                self.assertEqual(error.exception.status_code, 409)
