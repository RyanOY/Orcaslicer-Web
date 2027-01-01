"""Run with PYTHONPATH=. python tests/ui_preview_pages.py (Playwright + Chromium)."""
import json
import os
import shutil
import struct
import tempfile
import threading
import time
from pathlib import Path
from unittest.mock import Mock

import uvicorn
from playwright.sync_api import sync_playwright

from test_makerworld import CONFIG, REPORT, GCODE, fixture


def count_paths(frame):
    # Check visible orange geometry, excluding the neutral grid and red axis.
    return frame.evaluate("""() => {
        const pixels = new Uint8Array(cv.width*cv.height*4);
        gl.readPixels(0,0,cv.width,cv.height,gl.RGBA,gl.UNSIGNED_BYTE,pixels);
        let count = 0;
        for (let i=0; i<pixels.length; i+=4)
            if (pixels[i]>pixels[i+1]+20 && pixels[i+1]>pixels[i+2]+10) count++;
        return count;
    }""")


def check_orbit(frame):
    frame.wait_for_function("typeof drawShell==='function'")
    # Drive real pointer handlers, then sample the canvas on the next frame,
    # before the idle timer can switch back to full toolpaths.
    stats = frame.evaluate("""async () => {
        window.touch = (type,x,id=41) => cv.dispatchEvent(new PointerEvent(type, {
            pointerId:id, clientX:x, clientY:180, pointerType:"touch", buttons:1
        }));
        const before = __pages.requested;
        touch("pointerdown",120);
        for (const x of [140,155,184]) {
            touch("pointermove",x);
            await new Promise(requestAnimationFrame);
            if (__stats.tier!=="shell" || __pages.requested!==before) throw Error("orbit fallback");
        }
        const pixels = new Uint8Array(cv.width*cv.height*4);
        gl.readPixels(0,0,cv.width,cv.height,gl.RGBA,gl.UNSIGNED_BYTE,pixels);
        let blue = 0;
        for (let i=0;i<pixels.length;i+=4)
            if (pixels[i+2] > pixels[i]+22) blue++;
        for (let y=0; y<cv.height; y++) {
            for (const x of [0,cv.width-1]) {
                const i = 4*(y*cv.width+x);
                if (pixels[i+2] > pixels[i]+22) throw Error("clipped portrait shell");
            }
        }
        return {...__stats, blue, error:gl.getError()};
    }""")
    print("Rotation", stats)
    assert stats["error"] == 0 and stats["blue"] > 300
    assert 0 < stats["triangles"] <= 24576
    # Holding still restores the exact layer before the finger lifts.
    frame.wait_for_function("!rotating && __pages.complete && __stats.tier==='paged'")
    assert frame.evaluate("cur===608 && mode==='single' && __pages.drawn===3072")
    assert count_paths(frame) > 100
    for stop in ("pointerup", "pointercancel", "lostpointercapture"):
        frame.evaluate("""async stop=>{
            touch('pointerdown',184);
            touch('pointermove',134);
            await new Promise(requestAnimationFrame);
            if (__stats.tier !== 'shell') throw Error("no rotation shell");
            touch(stop,134);
            if (rotating) throw Error("stuck in shell");
        }""", stop)
        frame.wait_for_function("__stats.tier==='paged' && __pages.complete")
    frame.evaluate("""async () => {
        touch("pointerdown",80);
        touch("pointermove",110);
        touch("pointerdown",200,42);
        touch("pointermove",240,42);
        await new Promise(requestAnimationFrame);
        if (rotating || __stats.tier==='shell') throw Error("shell during zoom");
        touch("pointerup",240,42);
        touch("pointerup",110);
    }""")


def run(folder):
    os.environ.update(SLICER_DATA_DIR=str(folder), SLICER_MODEL_DIRS="",
                      SLICER_PROFILE_DIR=str(Path("profiles").resolve()))
    from app import main, bambu, gcode
    from app.jobs import Job
    main.load_printer = lambda: CONFIG
    bambu._report = Mock(return_value={**REPORT, "gcode_state": "FAILED"})
    (folder / "models").mkdir(exist_ok=True)
    fixture(folder / "models/sample.3mf")
    source, binary, meta = [folder / s for s in ("a.gcode", "a.bin", "index.json")]
    source.write_text(GCODE)
    idx = gcode.parse(source, binary, lightweight=True)
    # A 25+ MiB v6 job, deliberately ending with a partial page.
    count, height = 1024, 1281
    line = b"".join(struct.pack("<ffffBBH", i % 32 * 4, i // 32 * 4,
                               i % 32 * 4 + 4, i // 32 * 4, 0, 40, 0) for i in range(count))
    with binary.open("wb") as out:
        for i in range(height):
            out.write(line)
    idx.update(layers=[dict(z=(i+1)*.1, count=count, offset=i*len(line)) for i in range(height)],
               layer_count=height, segment_count=count*height, bin_bytes=binary.stat().st_size,
               bbox=[0, 0, 0, 128, 124, height*.1])
    meta.write_text(json.dumps(idx))
    job = main.manager.jobs["big"] = Job("big", "sample.3mf", "h3c-0.4", "h3c-020-standard",
        "ams:0", status="done", work_dir=str(folder), gcode_path=str(source), preview_index=str(meta),
        preview_bin=str(binary), preview_status="pending", summary={"preview":{"bin_bytes":idx["bin_bytes"]}})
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
            errors, requests = [], []
            page.on("pageerror", lambda error: errors.append(str(error)))
            page.on("dialog", lambda d: (errors.append(d.message), d.dismiss()))
            page.on("request", lambda r: requests.append(r.url))
            page.on("console", lambda msg: print(msg.text[:500]) if msg.type in ("error","warning") else None)
            page.goto(f"http://127.0.0.1:{port}")
            button = page.locator(".proj-btn").first
            button.wait_for()
            assert button.inner_text() == "项目打印"
            assert button.evaluate("n=>getComputedStyle(n).color!==getComputedStyle(n).backgroundColor")
            page.click('nav button[data-step="preview"]')
            page.locator("#pv-sum", has_text="预览生成中").wait_for()
            page.locator("#btn-topprint").evaluate("""n=>{
                window.flashes=0;
                new MutationObserver(changes=>flashes+=changes.length).observe(n,{attributeFilter:['disabled']})
            }""")
            page.wait_for_timeout(2650)
            assert page.evaluate("flashes") == 0
            job.preview_status = "ready"
            pane = page.frame_locator("#pvframe")
            pane.get_by_text("实际走线").wait_for()
            pane.get_by_label("下一层").click()
            pane.get_by_text("第 2 /").wait_for()
            page.click("#pv-mode")
            pane.locator("#bLayer", has_text="2 / 1281").wait_for()
            frame = page.locator("#pvframe").element_handle().content_frame()
            frame.wait_for_function("window.__pages?.complete")
            assert frame.evaluate("!!progPage && !window.__forceNoBox")
            assert frame.evaluate("gl.getError()") == 0
            assert frame.evaluate("__pages.drawn===2048 && __pages.requested===1")
            assert count_paths(frame) > 100
            frame.evaluate("document.getElementById('btneng').click()")
            frame.wait_for_function("__stats.tier==='flat' && __pages.complete")
            assert count_paths(frame) > 100 and frame.evaluate("gl.getError()") == 0
            frame.evaluate("document.getElementById('btneng').click()")
            frame.wait_for_function("__stats.boxPath && __pages.complete")
            frame.evaluate("setLayer(608)")
            frame.wait_for_function("__pages.complete && __pages.drawn===3072")
            check_orbit(frame)
            frame.evaluate("document.querySelector('[data-mode=all]').click()")
            frame.wait_for_function("!__pages.complete && __pages.drawn > 0")
            frame.evaluate("""async () => {
                touch('pointerdown',100);
                touch('pointermove',170);
                await new Promise(requestAnimationFrame);
                if (__stats.tier!=='shell' || __pages.complete) throw Error("did not suspend refinement");
                touch('pointerup',170);
            }""")
            frame.evaluate("document.querySelector('[data-mode=single]').click(); setLayer(0)")
            frame.wait_for_function("__pages.complete && __pages.drawn===1024")
            frame.evaluate("document.querySelector('[data-mode=all]').click()")
            frame.wait_for_function("__pages.complete && __pages.drawn===index.segment_count", timeout=180000)
            stats = frame.evaluate("__pages")
            print(stats)
            assert stats["bytes"] <= 5 * 1024 * 1024 and stats["resident"] <= 5
            assert frame.evaluate("gl.getError()") == 0
            assert count_paths(frame) > 1000
            assert not any("/preview/bin" in u for u in requests)
            page.click("#pv-mode")
            pane.get_by_text("第 1 /").wait_for()
            page.click("#btn-topprint")
            page.click("#btn-pr-test")
            page.locator("#pr-state", has_text="连接成功").wait_for()
            assert page.inner_text("#pr-state .connected") == "✓ 连接成功"
            assert "打印任务失败" in page.inner_text("#pr-state")
            page.route("**/printer/test", lambda r: r.fulfill(json={"ok":False,"detail":"离线"}))
            page.click("#btn-pr-test")
            page.locator("#pr-state", has_text="连接失败").wait_for()
            assert "✓" not in page.inner_text("#pr-state")
            # A single dense v7 layer straddles pages in both 2D and 3D.
            data = folder / "dense.bin"
            dense = folder / "dense.json"
            n = 33000
            record = struct.pack("<ffffBBHHH", 0, 0, 4, 0, 0, 40, 0, 120, 10)
            data.write_bytes(record * (n+1))
            idx.update(version=7, stride=24, layer_count=2, segment_count=n+1,
                       layers=[dict(z=.1, count=1, offset=0), dict(z=.2, count=n, offset=24)],
                       bin_bytes=data.stat().st_size)
            dense.write_text(json.dumps(idx))
            main.manager.jobs["dense"] = Job("dense", "sample.3mf", job.machine, job.process,
                job.filament, status="done", preview_status="ready", work_dir=str(folder),
                preview_index=str(dense), preview_bin=str(data))
            base = f"http://127.0.0.1:{port}/viewer/"
            page.goto(base + "layers.html?job=dense&layer=1")
            page.get_by_text("实际走线").wait_for()
            assert not any("/dense/preview/1" in u for u in requests)
            page.goto(base + "?job=dense&layer=1")
            page.wait_for_function("window.__pages?.complete && __pages.drawn===33001")
            assert page.evaluate("scene.hasVact && gl.getError()===0")
            assert not errors, errors
            browser.close()
    finally:
        server.should_exit = True
        thread.join(5)


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as root:
        run(Path(root))
    print("Mobile paged preview passed")
