"""Run from slicer-node with PYTHONPATH=. and Playwright + Chromium installed."""
import os
import shutil
import tempfile
import threading
import time
from pathlib import Path
from unittest.mock import Mock

import uvicorn
from playwright.sync_api import sync_playwright

from test_makerworld import CONFIG, REPORT, GCODE, fixture


def run(folder):
    cli = folder / "AppRun"
    cli.write_text("""#!/usr/bin/env python3
import sys, json, zipfile
from pathlib import Path
if '--help' in sys.argv:
    print("Mock Orca")
    sys.exit()
assert '--export-3mf' in sys.argv and sys.argv[sys.argv.index('--slice')+1]=='2'
if '--arrange' not in sys.argv:
    Path("out/result.json").write_text('{"return_code":-50}')
    sys.exit(206)
assert sys.argv[sys.argv.index("--arrange")+1] == "1"
assert Path("out-before-rearrange/result.json").exists()
assert json.load(open("process.json"))["wall_loops"] == "4"
with zipfile.ZipFile("model.3mf") as model:
    settings = json.loads(model.read("Metadata/project_settings.config"))
    assert settings["filament_mixed_components"][0] == "3,2"
gcode = """ + repr(GCODE) + """
Path("out/plate_2.gcode").write_text(gcode)
Path("out/result.json").write_text('{"return_code":0}')
with zipfile.ZipFile('out/plate.3mf','w') as z:
    z.writestr('Metadata/plate_2.gcode',gcode)
    z.writestr('Metadata/slice_info.config','<config/>')
""")
    cli.chmod(0o755)
    os.environ.update(ORCA_BIN=str(cli), SLICER_DATA_DIR=str(folder), SLICER_MODEL_DIRS="",
                      SLICER_PROFILE_DIR=str(Path("profiles").resolve()), SLICER_PREVIEW="1")
    from app import main, bambu
    main.load_printer = lambda: CONFIG
    bambu._report = Mock(return_value=REPORT)
    bambu.upload = Mock(return_value={"path": "dummy"})
    bambu._publish = Mock()
    fixture(folder / "sample.3mf")
    server = uvicorn.Server(uvicorn.Config(main.app, host="127.0.0.1", port=0, log_level="error"))
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()
    try:
        for _ in range(50):
            if server.started:
                break
            time.sleep(.1)
        assert server.started
        port = server.servers[0].sockets[0].getsockname()[1]
        with sync_playwright() as pw:
            browser = pw.chromium.launch(executable_path=shutil.which("chromium"),
                                         args=["--enable-unsafe-swiftshader"])
            page = browser.new_page(viewport={"width": 360, "height": 800}, is_mobile=True,
                                    has_touch=True, device_scale_factor=2)
            page.set_default_timeout(10000)
            errors = []
            page.on("pageerror", lambda error: errors.append(str(error)))
            page.on("dialog", lambda dialog: dialog.dismiss())
            page.goto(f"http://127.0.0.1:{port}")
            page.wait_for_selector("#view-models.on")
            page.set_input_files("#upfile", folder / "sample.3mf")
            page.wait_for_selector("#project-panel:visible")
            assert page.locator("#project-plate").input_value() == "2"
            page.select_option("#project-plate", "1")
            page.select_option("#project-plate", "2")
            assert page.locator("[data-key=layer_height]").input_value() == "0.16"
            page.fill("[data-key=wall_loops]", "4")
            page.get_by_text("近似原色").first.click()
            for view in ("models", "preview", "print"):
                panel = page.locator("#view-" + view + ".on")
                panel.wait_for()
                assert panel.evaluate("n=>n.scrollWidth<=n.clientWidth")
                if view == "models":
                    page.click("#project-slice")
                if view == "preview":
                    frame = page.frame_locator("#pvframe")
                    frame.get_by_text("实际走线").wait_for()
                    assert "已请求重排" in page.locator("#pv-sum").inner_text()
                    frame.get_by_label("下一层").click()
                    frame.get_by_text("第 2 / 2 层").wait_for()
                    page.click("#btn-topprint")
            page.click("#btn-upload-start")
            bambu.upload.assert_not_called()
            page.click("#btn-upload-print")
            page.get_by_text("没有开始打印").wait_for()
            bambu.upload.assert_called_once()
            bambu._publish.assert_not_called()
            assert not errors, errors
            browser.close()
    finally:
        server.should_exit = True
        thread.join(5)


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as root:
        run(Path(root))
    print("Mobile project flow passed")
