/* The index and camera live in index.html. Only a small ring of geometry stays
   resident. Depth and colour survive between batches until the view changes. */
function createPageRenderer() {
  const {size, run, revision} = index.paging;
  const layers = index.layers;
  const prefix = segPrefixOf();
  const capacity = 4;
  const pool = new Map();
  const stride = scene.stride;
  const aux = new Float32Array(size * 3); // z, layer height and join angle
  const runs = size / run;
  const overviewStart = i => Math.floor(i * (scene.segs - run) / (runs - 1));
  let epoch = 0, timer = 0, overview = null, inflight = null;
  let reported = false;
  const stats = window.__pages = {resident:0, bytes:0, drawn:0, requested:0, complete:false};

  function allocate() {
    function buffer(bytes) {
      const b = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, b);
      gl.bufferData(gl.ARRAY_BUFFER, bytes, gl.DYNAMIC_DRAW);
      stats.bytes += bytes;
      return b;
    }
    stats.resident++;
    return {segments:buffer(size * stride), extra:buffer(aux.byteLength)};
  }

  function upload(number, raw) {
    const n = number < 0 ? size : Math.min(size, scene.segs - number*size);
    if (raw.byteLength !== n * stride) throw Error("预览页不完整");
    const f = new Float32Array(raw), step = stride / 4;
    let layer = 0;
    // Page indices are global; the GPU sees compact local offsets.
    for (let i = 0; i < n; i++) {
      const pos = number < 0 ? overviewStart(Math.floor(i/run)) + i%run : number*size+i;
      while (layer+1 < layers.length && prefix[layer+1] <= pos) layer++;
      const j = i*step;
      let angle = 0;
      if (i && pos > prefix[layer] && (number >= 0 || i%run) &&
          Math.abs(f[j-step+2]-f[j]) < 1e-5 && Math.abs(f[j-step+3]-f[j+1]) < 1e-5) {
        const x = f[j]-f[j-step], y = f[j+1]-f[j-step+1];
        const dx = f[j+2]-f[j], dy = f[j+3]-f[j+1];
        angle = Math.atan2(x*dy-y*dx,x*dx+y*dy);
      }
      aux[3*i] = layers[layer].z;
      aux[3*i+1] = layerHeight(layer);
      aux[3*i+2] = angle;
    }
    let page;
    if (number === -1) page = overview = allocate();
    else {
      if (pool.size === capacity) {
        const oldest = pool.keys().next().value;
        page = pool.get(oldest);
        pool.delete(oldest);
      } else page = allocate();
      pool.set(number, page);
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, page.segments);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, new Uint8Array(raw));
    gl.bindBuffer(gl.ARRAY_BUFFER, page.extra);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, aux.subarray(0, n*3));
    return page;
  }

  function read(number) {
    if (inflight?.number === number) return inflight.promise;
    inflight?.controller.abort();
    const controller = new AbortController();
    const url = `/jobs/${jobId}/preview/page?number=${number}&revision=${revision}`;
    stats.requested++;
    const promise = fetch(url, {signal:controller.signal}).then(async r => {
      if (!r.ok) throw Error(r.status === 409 ? "预览已更新，请重新加载" : "读取走线失败 " + r.status);
      const raw = await r.arrayBuffer();
      if (!controller.signal.aborted) return upload(number,raw);
    }).finally(() => { if (inflight?.controller === controller) inflight = null; });
    inflight = {number, controller, promise};
    return promise;
  }

  function render(vp, proj, eye, h) {
    const id = ++epoch;
    clearTimeout(timer);
    window.__ready = stats.complete = false;
    const first = mode === "single" ? prefix[Math.max(0,cur-2)] : 0;
    const end = mode === "all" ? scene.segs : prefix[cur+1];
    const startPage = Math.floor(first/size), endPage = Math.ceil(end/size);
    const big = endPage-startPage > capacity;
    stats.drawn = 0;
    stats.target = end-first;
    const pending = [];
    const boxPath = !!progPage && !NO_BOX && !window.__forceNoBox;
    const metrics = window.__stats = {boxPath, tier:boxPath ? "paged" : "flat", verts:0, draws:0};

    function paint(page, lo, hi) {
      if (hi <= lo) return;
      scene.glbuf = page.segments;
      scene.zgl = page.extra;
      scene.ranges = [[lo*stride,hi*stride]];
      const batch = drawToolpaths(vp,proj,eye,h);
      metrics.verts += batch.verts;
      metrics.draws += batch.draws;
    }
    function fail(e) {
      if (id === epoch && e.name !== "AbortError")
        hintEl.textContent = e.message + "，移动视图重试";
    }
    function done() {
      stats.complete = window.__ready = true;
      if (diagnostics && !reported) {
        reported = true;
        showDiag();
        reportDiag();
      }
      hintEl.textContent = stats.target ? "" : "此层无挤出走线";
    }

    // Always redraw cached small views synchronously, even during a fast drag.
    for (let i = startPage; i < endPage; i++) {
      const lo = Math.max(first-i*size,0), hi = Math.min(end-i*size,size);
      if (!big && pool.has(i)) {
        paint(pool.get(i),lo,hi);
        stats.drawn += hi-lo;
      } else pending.push([i,lo,hi]);
    }
    if (!pending.length) return done();

    async function refine() {
      // Draw from top down, yielding between batches. Never enqueue all pages
      // at once: slow mobile GPUs must be allowed to drain the command queue.
      for (let k = pending.length-1; k >= 0; k--) {
        const [number,lo,hi] = pending[k];
        const page = pool.get(number) || await read(number);
        if (id !== epoch || !page) return;
        paint(page,lo,hi);
        stats.drawn += hi-lo;
        if (k) {
          hintEl.textContent = `细化走线 ${Math.floor(stats.drawn/stats.target*100)}%`;
          await new Promise(requestAnimationFrame);
          if (id !== epoch) return;
        }
      }
      done();
    }

    async function start() {
      if (big) {
        // Draw only samples belonging to this exact prefix/window. The same
        // depth test then fills in the full-resolution extrusion geometry.
        const sketch = overview || await read(-1);
        if (id !== epoch || !sketch) return;
        let lo = size, hi = 0;
        for (let i=0; i<runs; i++) {
          const a = overviewStart(i);
          if (a+run <= first || a >= end) continue;
          lo = Math.min(lo,i*run + Math.max(0,first-a));
          hi = Math.max(hi,i*run + Math.min(run,end-a));
        }
        paint(sketch,lo,hi);
        hintEl.textContent = "快速预览 · 正在细化";
        timer = setTimeout(() => refine().catch(fail), 140);
      } else {
        hintEl.textContent = "读取走线…";
        await refine();
      }
    }
    start().catch(fail);
  }

  render.suspend = () => {
    epoch++;
    clearTimeout(timer);
    inflight?.controller.abort();
    inflight = null;
    stats.complete = window.__ready = false;
  };
  cv.addEventListener("webglcontextlost", e => {
    e.preventDefault();
    render.suspend();
    hintEl.textContent = "正在恢复 3D 预览…";
  });
  cv.addEventListener("webglcontextrestored", () => location.reload());
  addEventListener("pagehide", e => {
    if (e.persisted) return;
    render.suspend();
    for (const p of [...pool.values(),overview]) if (p) {
      gl.deleteBuffer(p.segments);
      gl.deleteBuffer(p.extra);
    }
    pool.clear();
  });
  return render;
}
