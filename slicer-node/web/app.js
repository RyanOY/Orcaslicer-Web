import { renderForm, asBool, buildBambuProcessLayout } from "./form.js?v=20261227p";
import { createPlate3D, PALETTE } from "./plate3d.js?v=20261227p";

const $ = (s) => document.querySelector(s);
const LS = "orcaweb.v1";

const state = {
  health: null,
  models: [],
  profiles: { machine: [], process: [], filament: [] },
  plate: { objects: [], machine: "", process: "", filaments: [], bed: null, effects: {} },
  overrides: {},
  // 热床板类型：Orca 里热床温度不是「直接给一个数」，而是按 curr_bed_type 去耗材配置里
  // 取对应那一栏（cool/hot/textured/eng/supertack_plate_temp）。默认 Cool Plate = 35℃，
  // 这就是「设了 48℃ 却切出 35℃」的根因。
  bedType: "Cool Plate",
  filManual: {},   // 用户手选的耗材槽：别被料盘绑定覆盖回去
  rotAxis: "z",    // 「旋转」作用的轴：x / y / z（工具栏 X/Y/Z 分段按钮）
  sliceDoc: null,
  sliceData: null,
  slotShrink: null,   // 每个耗材槽的收缩率（loadSliceSchema 里填，摘要要显示）
  sel: -1,
  job: null,
  cfg: { kind: "machine", name: null, data: null, doc: null, dirty: false, mode: "simple" },
  mode: "simple",
  view: "models",
};

// ---------------------------------------------------------------- 小工具

function el(tag, cls, txt) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (txt != null) e.textContent = txt;
  return e;
}

// #cfg-empty 一开始住在 #cfg-body 里，但 renderForm 会清空 #cfg-body（顺带把它删掉），
// 之后再 openProfile/deleteCfg 就会拿到 null。这里保证它需要时一定存在。
function cfgEmpty() {
  let e = $("#cfg-empty");
  if (!e) {
    e = el("div", "cfg-empty");
    e.id = "cfg-empty";
    e.textContent = "从左边选一份配置开始编辑";
    $("#cfg-body").append(e);
  }
  return e;
}

let toastTimer = 0;
function toast(msg, isErr) {
  const t = $("#toast");
  t.textContent = msg;
  t.className = "toast on" + (isErr ? " err" : "");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.className = "toast"; }, isErr ? 5200 : 2600);
}

async function api(path, { method = "GET", body, form } = {}) {
  // 兜底：带了 body 但没写 method 的调用，一律按 POST 处理（GET 不能带 body）。
  if (method === "GET" && (body !== undefined || form)) method = "POST";
  const opt = { method, headers: {} };
  if (form) opt.body = form;
  else if (body !== undefined) {
    opt.body = JSON.stringify(body);
    opt.headers["Content-Type"] = "application/json";
  }
  const r = await fetch(path, opt);
  const text = await r.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
  if (!r.ok) {
    const detail = (data && (data.detail || data.raw)) || r.statusText;
    throw new Error(typeof detail === "string" ? detail : JSON.stringify(detail));
  }
  return data;
}

function fmtBytes(n) {
  if (!n) return "0 B";
  if (n > 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + " MB";
  if (n > 1024) return (n / 1024).toFixed(0) + " KB";
  return n + " B";
}

function fmtTime(sec) {
  if (!sec && sec !== 0) return "—";
  const s = Math.round(sec);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  if (h) return `${h}小时${m}分`;
  if (m) return `${m}分${s % 60}秒`;
  return `${s}秒`;
}

function save() {
  try {
    localStorage.setItem(LS, JSON.stringify({
      plate: state.plate, overrides: state.overrides, jobId: state.job?.id || null,
      bedType: state.bedType, filManual: state.filManual,
    }));
  } catch { /* 存不下就算了 */ }
}

function restore() {
  try {
    const raw = JSON.parse(localStorage.getItem(LS) || "{}");
    if (raw.plate) {
      state.plate = { ...state.plate, ...raw.plate };
      state.plate.objects = (state.plate.objects || []).filter(o => o && o.file);
      state.plate.effects = state.plate.effects || {};
    }
    if (raw.overrides) state.overrides = raw.overrides;
    if (raw.bedType) state.bedType = raw.bedType;
    if (raw.filManual) state.filManual = raw.filManual;
    if (raw.jobId) state.job = { id: raw.jobId, status: "unknown" };
  } catch { /* ignore */ }
}

// ---------------------------------------------------------------- 路由

let plateAmsTimer = 0;
let plateAmsBusy = false;
function startPlateAmsWatch() {
  stopPlateAmsWatch();
  plateAmsTimer = setInterval(pollPlateAms, 7000);
  pollPlateAms();
}
function stopPlateAmsWatch() {
  if (plateAmsTimer) clearInterval(plateAmsTimer);
  plateAmsTimer = 0;
}
async function pollPlateAms() {
  if (state.view !== "plate" || !isH3cMachine() || plateAmsBusy) return;
  plateAmsBusy = true;
  try {
    const slots = await refreshAms();
    const sig = amsSigOf(slots);
    if (sig !== state.amsSig) {
      state.amsSig = sig;
      clearAmsDocs();
      invalidateSliceSchema();
      normalizeH3cFilaments();
      renderFilaments();
      renderObjs();
    }
  } finally {
    plateAmsBusy = false;
  }
}

const STEPS = ["models", "plate", "slice", "preview", "print", "spool", "config"];

function go(step) {
  if (state.view === "preview" && step !== "preview") {
    $("#pvframe").src = "about:blank";
    previewMode = null;
  }
  state.view = step;
  STEPS.forEach(s => {
    document.querySelector(`#view-${s}`)?.classList.toggle("on", s === step);
    document.querySelector(`nav.steps button[data-step="${s}"]`)?.classList.toggle("on", s === step);
  });
  if (step === "print") startLive();
  else stopLive();
  if (step !== "preview" && previewTimer) { clearTimeout(previewTimer); previewTimer = 0; }
  if (step === "plate") startPlateAmsWatch();
  else stopPlateAmsWatch();
  if (step === "spool") renderSpool();
  if (step === "plate") {
    // 切过来的这一帧布局可能还没结算（画布 clientWidth 为 0），首帧会画不出来，
    // 所以立刻画一次、下一帧再画一次、150ms 兜底再画一次。
    renderObjs();       // 从打印页改了 AMS 槽后回来，模型色要同步
    plate.refresh();
    requestAnimationFrame(() => plate.refresh());
    setTimeout(() => { if (state.view === "plate") plate.refresh(); }, 150);
  }
  if (step === "slice") renderSlice();
  if (step === "preview") renderPreview();
  if (step === "print") renderPrint();
  if (step === "config") renderCfgList();
  document.querySelectorAll("nav.steps button").forEach(b => {
    const i = STEPS.indexOf(b.dataset.step), j = STEPS.indexOf(step);
    b.classList.toggle("done", i >= 0 && j >= 0 && i < j);
  });
}

// ---------------------------------------------------------------- 模型库

async function loadHealth() {
  try {
    const h = await api("/health");
    state.health = h;
    $("#health").textContent = `${h.orca || "orca?"} · 队列 ${h.queue.running}/${h.queue.concurrency}`;
  } catch (e) {
    $("#health").textContent = "服务未连接";
  }
}

async function loadModels() {
  const r = await api("/models");
  state.models = r.models || [];
  $("#models-path").textContent = r.dir || "";
  $("#model-dir").textContent = (r.dir || "") + (r.extra_dirs?.length ? "  +" + r.extra_dirs.join(" ") : "");
  renderModels();
  // 3MF 优先用文件内盘图，只有用户选择自由摆盘时才加载完整网格。
  const missing = state.models.filter(m => !m.hull && !/\.3mf$/i.test(m.file));
  for (const m of missing.slice(0, 24)) {
    try {
      const info = await api(`/models/${encodeURIComponent(m.file)}/info`);
      Object.assign(m, info);
      renderModels();
    } catch { /* 解析不了的就不画轮廓 */ }
  }
}

function drawSilhouette(cv, m) {
  const dpr = Math.min(window.devicePixelRatio || 1,1.5);
  const r = cv.getBoundingClientRect();
  cv.width = Math.max(1, Math.round((r.width || 180) * dpr));
  cv.height = Math.max(1, Math.round((r.height || 74) * dpr));
  const ctx = cv.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const w = cv.width / dpr, h = cv.height / dpr;
  ctx.clearRect(0, 0, w, h);
  const hull = m.hull || [];
  if (!hull.length) return;
  const xs = hull.map(p => p[0]), ys = hull.map(p => p[1]);
  const x0 = Math.min(...xs), x1 = Math.max(...xs);
  const y0 = Math.min(...ys), y1 = Math.max(...ys);
  const s = Math.min((w - 16) / Math.max(1e-6, x1 - x0), (h - 14) / Math.max(1e-6, y1 - y0));
  const ox = (w - (x1 - x0) * s) / 2, oy = (h - (y1 - y0) * s) / 2;
  ctx.beginPath();
  hull.forEach(([x, y], i) => {
    const px = ox + (x - x0) * s, py = h - (oy + (y - y0) * s);
    if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
  });
  ctx.closePath();
  ctx.fillStyle = "rgba(255,125,56,.22)";
  ctx.strokeStyle = "rgba(255,125,56,.9)";
  ctx.lineWidth = 1.2;
  ctx.fill();
  ctx.stroke();
}

function renderModels() {
  const box = $("#models");
  box.textContent = "";
  $("#models-empty").style.display = state.models.length ? "none" : "block";
  for (const m of state.models) {
    const card = el("div", "mcard");
    card.dataset.file = m.file;
    const nm = el("div", "nm", m.file);
    nm.title = m.file;
    const cv = document.createElement("canvas");
    const meta = el("div", "meta");
    meta.append(
      el("span", null, m.w ? `${m.w}×${m.d}×${m.h} mm` : fmtBytes(m.size)),
      el("span", null, m.tris ? `${(m.tris / 1000).toFixed(1)}k 面` : ""),
    );
    const parts = (m.parts && m.parts.length) ? m.parts : null;
    const isProject3mf = /\.3mf$/i.test(m.file);
    const acts = el("div", "acts");
    // three buttons + the long "（N 个部件）" label used to overflow the card row;
    // keep the label short when the 叠色 button is present.
    const add = el("button", "primary",
      parts ? (isProject3mf ? "＋ 摆盘" : `＋ 摆盘（${parts.length} 个部件）`) : "＋ 摆盘");
    add.onclick = (e) => { e.stopPropagation(); addToPlate(m.file); };
    const del = el("button", "ghost danger", "删除");
    del.onclick = async (e) => {
      e.stopPropagation();
      if (!confirm(`删除 ${m.file}？`)) return;
      try { await api(`/models/${encodeURIComponent(m.file)}`, { method: "DELETE" }); loadModels(); }
      catch (err) { toast(err.message, true); }
    };
    if (isProject3mf) {
      add.className = "ghost";
      add.textContent = "摆盘";
      const pj = el("button", "primary proj-btn", "项目打印");
      pj.title = "读取已涂色/混合色 3MF 的颜色并做叠色匹配（不改涂色）";
      pj.onclick = (e) => { e.stopPropagation(); openProjectEditor(m.file); };
      acts.append(pj, add, del);
    } else {
      acts.append(add, del);
    }
    card.append(nm, cv, meta, acts);
    card.onclick = () => isProject3mf ? openProjectEditor(m.file) : addToPlate(m.file);
    box.append(card);
    if (isProject3mf) {
      const image = el("img","project-thumb");
      image.loading = "lazy";
      image.alt = "3MF";
      image.onerror = () => { image.replaceWith(cv); drawSilhouette(cv,m); };
      image.src = `/models/${encodeURIComponent(m.file)}/thumbnail/1?v=${m.mtime}`;
      cv.replaceWith(image);
    } else drawSilhouette(cv, m);

    // 多部件 3MF：列出每个部件，可单独加入摆盘
    if (parts) {
      const plist = el("div", "parts");
      parts.forEach(p => {
        const row = el("div", "part-row");
        const pnm = el("div", "pnm", p.name);
        pnm.title = p.name;
        const psz = el("span", "psz", `${p.w}×${p.d}×${p.h}mm · ${(p.tris / 1000).toFixed(1)}k`);
        const pb = el("button", "ghost", "＋");
        pb.title = "只加入这个部件";
        pb.onclick = (e) => { e.stopPropagation(); addToPlate(m.file, p.id); };
        row.append(pnm, psz, pb);
        plist.append(row);
      });
      card.append(plist);
    }
  }
}

// ---------------------------------------------------------------- 摆盘

const plate = createPlate3D($("#bed"), {});
window.__plate = plate;   // 排障入口：控制台里 __plate.debug() 看画布/网格状态
plate.api.onSelect = (i) => { state.sel = i; renderObjs(); };
plate.api.onChange = () => { renderObjs(); checkPlate(); save(); commit(); };
plate.api.onLayFace = (i) => {
  const o = state.plate.objects[i];
  if (o) toast("已把该面旋转到朝下贴床（RX/RY/RZ 已更新，清零即可复位）");
};

function bedOf() {
  return state.plate.bed || { w: 200, d: 200, x0: 0, y0: 0, circular: false, h: 0, extruders: 1, mmu: false };
}

// 新对象默认落在哪个工具头：MMU 机器上应该是「真装了料盘的那个槽」。
// 一直用 T1 的话，哪怕料盘挂在 T4、T4 也选了 JAYO，切出来用的还是 T1 的配置（35℃ 热床）。
function defaultExtruder() {
  const slots = (state.spools && state.spools.slots) || [];
  const ace = state.prLive && state.prLive.ace;
  const cur = ace && ace.enabled ? ace.current : null;
  if (typeof cur === "number" && slots[cur] && slots[cur].spool && slots[cur].spool.filament) return cur + 1;
  const i = slots.findIndex(s => s && s.spool && s.spool.filament);
  return i >= 0 ? i + 1 : 1;
}

async function addToPlate(file, part) {
  let info;
  try {
    info = await api(`/models/${encodeURIComponent(file)}/info`);
  } catch (e) { toast("读模型失败：" + e.message, true); return; }
  const bed = bedOf();
  const parts = (info.parts && info.parts.length) ? info.parts : null;

  const push = (p) => {
    state.plate.objects.push({
      uid: Math.random().toString(36).slice(2, 8),
      file,
      part: p ? String(p.id) : "",
      name: p ? p.name : file.replace(/\.(stl|3mf|obj)$/i, ""),
      x: (bed.x0 || 0) + bed.w / 2, y: (bed.y0 || 0) + bed.d / 2, z: 0,
      rot: 0, rx: 0, ry: 0, rz: 0, scale: 1, extruder: defaultExtruder(),
      hull: p ? p.hull : info.hull,
      bbox: p ? p.bbox : info.bbox,
      w: p ? p.w : info.w, d: p ? p.d : info.d, h: p ? p.h : info.h,
    });
  };

  if (part) {
    const p = parts && parts.find(x => String(x.id) === String(part));
    if (!p) return toast("找不到该部件", true);
    push(p);
    toast(`已加入 ${p.name}`);
  } else if (parts) {
    // 86 部件模型一次全加，3D 摆盘会向服务端请求 86 份整模型网格，
    // 既慢又占内存；大模型请在卡片下方逐部件点「＋」添加。
    if (parts.length > 24) {
      const model = state.models.find(m=>m.file === file);
      if (model) {
        Object.assign(model,info);
        renderModels();
      }
      toast(`${file} 有 ${parts.length} 个部件；一次全加会加载过多网格。请用下方每个部件右侧的「＋」逐个添加`, true);
      return;
    }
    parts.forEach(push);
    toast(`已加入 ${file} 的 ${parts.length} 个部件`);
  } else {
    push(null);
    toast(`已加入 ${file}`);
  }
  autoArrange(false);
  save();
  // 加入后直接跳到摆盘页：留在模型库只弹个 toast，很容易以为「点了没反应」
  go("plate");
  syncPlate();
}

// 摆盘页的“颜色效果耗材”：一个 token "effect:<id>"，配置存 state.plate.effects。
function plateEffectToken(id) { return "effect:" + id; }
function plateEffectOf(token) {
  const s = String(token || "");
  if (!s.startsWith("effect:")) return null;
  const effects = (state.plate && state.plate.effects) || {};
  return effects[s.slice(7)] || null;
}
function plateEffectModeLabel(eff) {
  return !eff ? "" : (eff.mode === "gradient" ? "渐变色" : "混色");
}
function plateEffectName(eff) {
  return eff ? (eff.mode === "gradient" ? "渐变色耗材" : "混色耗材") : "颜色效果";
}
function plateEffectColors(eff) {
  const out = [];
  for (const slot of (eff && eff.components) || []) {
    const s = (state.amsSlots || []).find(x => Number(x.index) === Number(slot));
    out.push((s && s.color) || "#808080");
  }
  return out;
}
function plateEffectGradientColor(eff, t) {
  const cols = plateEffectColors(eff);
  if (cols.length < 2) return cols[0] || "#808080";
  const a = Number(eff.gradient_start), b = Number(eff.gradient_end);
  const r1 = Math.max(0, Math.min(1, a + (b - a) * t));
  return projectBlend([cols[0], cols[1]], [r1, 1 - r1]);
}
function plateEffectFinalCss(eff) {
  if (!eff) return "#808080";
  if (eff.mode === "gradient") {
    return `linear-gradient(to top, ${plateEffectGradientColor(eff, 0)}, ${plateEffectGradientColor(eff, 1)})`;
  }
  const cols = plateEffectColors(eff);
  const ratios = (eff.ratios || []).slice(0, cols.length);
  return cols.length ? projectBlend(cols, ratios.length === cols.length ? ratios : cols.map(() => 1)) : "#808080";
}
function plateEffectApproxColor(eff) {
  if (!eff) return null;
  if (eff.mode === "gradient") return plateEffectGradientColor(eff, 0.5);
  const cols = plateEffectColors(eff);
  const ratios = (eff.ratios || []).slice(0, cols.length);
  return cols.length ? projectBlend(cols, ratios.length === cols.length ? ratios : cols.map(() => 1)) : null;
}
function plateEffectComponentText(eff) {
  if (!eff) return "";
  return (eff.components || []).map(s => `AMS ${s}`).join(" + ");
}
function plateEffectErrors(eff) {
  const errs = [];
  if (!eff) return ["缺少颜色效果配置"];
  const mode = eff.mode === "gradient" ? "gradient" : "mix";
  const comps = (eff.components || []).map(Number);
  if (comps.some(c => !Number.isInteger(c) || c < 0 || c > 8)) errs.push("AMS 槽位不合法");
  if (new Set(comps).size !== comps.length) errs.push("颜色不能重复选择同一个 AMS 槽");
  if (mode === "gradient") {
    if (comps.length !== 2) errs.push("渐变色必须正好选择 2 个 AMS 颜色");
  } else if (comps.length < 2 || comps.length > 3) {
    errs.push("混色必须选择 2 或 3 个 AMS 颜色");
  }
  const mats = new Set();
  for (const c of comps) {
    const s = (state.amsSlots || []).find(x => Number(x.index) === c);
    if (!s || s.empty) { errs.push(`AMS ${c} 号槽不可用`); continue; }
    mats.add(projectNormMat(s.material));
  }
  if (mats.size > 1) errs.push("混色/渐变要求所有颜色是同一种材料");
  if (mode === "mix") {
    const rs = (eff.ratios || []).map(Number);
    if (rs.length !== comps.length) errs.push("混色比例数量不对");
    else {
      const sum = rs.reduce((a, b) => a + Math.max(0, b || 0), 0);
      if (Math.abs(sum - 1) > 0.02) errs.push(`混色比例合计需 100%（当前 ${Math.round(sum * 100)}%）`);
      if (rs.some(r => !(r > 0))) errs.push("混色比例必须大于 0");
    }
  }
  if (mode === "gradient") {
    const a = Number(eff.gradient_start), b = Number(eff.gradient_end);
    if (!(a > 0 && a < 1 && b > 0 && b < 1)) errs.push("渐变底部/顶部占比需在 1%~99%");
  }
  return errs;
}
function plateEffectAvailable() {
  return (state.amsSlots || []).filter(s => s && !s.empty);
}
function plateEffectDefaultComponents(eff) {
  const avail = plateEffectAvailable();
  if (!avail.length) return [];
  const used = [];
  const first = avail[0];
  used.push(Number(first.index));
  const second = avail.find(s => Number(s.index) !== Number(first.index)
    && projectMatLike(projectNormMat(s.material), projectNormMat(first.material)))
    || avail.find(s => Number(s.index) !== Number(first.index));
  if (second) used.push(Number(second.index));
  if (eff && eff.mode !== "gradient" && used.length === 2) {
    // 新增混色默认 2 色；第 3 色由用户主动添加
  }
  return used;
}

let plateEffectDraft = null;
let plateEffectEditToken = null;

function plateEffectEnsureDraft(eff) {
  if (!eff) return;
  const avail = plateEffectAvailable();
  const limit = eff.mode === "gradient" ? 2 : 3;
  let comps = (eff.components || []).map(Number)
    .filter(c => avail.some(s => Number(s.index) === c));
  comps = [...new Set(comps)].slice(0, limit);
  while (comps.length < 2) {
    const s = avail.find(x => !comps.includes(Number(x.index)));
    if (!s) break;
    comps.push(Number(s.index));
  }
  if (eff.mode === "gradient") comps = comps.slice(0, 2);
  eff.components = comps;
  if (eff.mode === "gradient") {
    eff.ratios = [0.5, 0.5];
  } else {
    const n = comps.length;
    const rs = (eff.ratios || []).map(Number);
    const sum = rs.reduce((a, b) => a + b, 0);
    if (rs.length !== n || rs.some(r => !(r > 0)) || Math.abs(sum - 1) > 0.02) {
      eff.ratios = n === 2 ? [0.5, 0.5] : (n === 3 ? [0.5, 0.3, 0.2] : [1]);
    }
  }
  if (!(Number(eff.gradient_start) > 0 && Number(eff.gradient_start) < 1)) eff.gradient_start = 0.1;
  if (!(Number(eff.gradient_end) > 0 && Number(eff.gradient_end) < 1)) eff.gradient_end = 0.9;
}
function plateEffectNewDraft() {
  const e = { mode: "mix", components: [], ratios: [], gradient_start: 0.1, gradient_end: 0.9 };
  plateEffectEnsureDraft(e);
  return e;
}
function openPlateEffectEditor(token) {
  if (!isH3cMachine()) return;
  const existing = token ? plateEffectOf(token) : null;
  plateEffectEditToken = token || null;
  plateEffectDraft = existing ? JSON.parse(JSON.stringify(existing)) : plateEffectNewDraft();
  plateEffectEnsureDraft(plateEffectDraft);
  const modal = $("#effect-modal");
  if (modal) modal.classList.add("on");
  renderPlateEffectEditor();
}
function closePlateEffectEditor() {
  const modal = $("#effect-modal");
  if (modal) modal.classList.remove("on");
  plateEffectDraft = null;
  plateEffectEditToken = null;
}
function plateEffectFillSelect(sel, current, idx) {
  sel.textContent = "";
  const blocked = new Set((plateEffectDraft.components || []).filter((_, j) => j !== idx).map(Number));
  const avail = plateEffectAvailable().filter(s => !blocked.has(Number(s.index)));
  if (current == null || !avail.some(s => Number(s.index) === Number(current))) {
    const o = el("option", null, current == null ? "— 选择 AMS 槽位 —" : `${current} 号（当前不可用）`);
    o.value = current == null ? "" : String(current);
    o.disabled = true;
    sel.append(o);
  }
  for (const s of avail) {
    const o = el("option", null, `${s.index} 号 · ${amsMatLabel(s)}` +
      (s.remain != null ? ` · 剩 ${s.remain}%` : "") + ` · ${s.color || ""}`);
    o.value = String(s.index);
    sel.append(o);
  }
  sel.value = current == null ? "" : String(current);
  sel.onchange = () => {
    plateEffectDraft.components[idx] = Number(sel.value);
    plateEffectEnsureDraft(plateEffectDraft);
    renderPlateEffectEditor();
  };
}
function plateEffectSetRatioDraft(i, pct) {
  const e = plateEffectDraft;
  if (!e) return;
  const n = (e.ratios || []).length;
  const v = Math.max(0.01, Math.min(0.99, (Number(pct) || 0) / 100));
  if (n === 2) {
    e.ratios = i === 0 ? [v, 1 - v] : [1 - v, v];
  } else if (n === 3) {
    const others = [0, 1, 2].filter(j => j !== i);
    const rest = 1 - v;
    const oldSum = others.reduce((s, j) => s + (Number(e.ratios[j]) || 0), 0);
    const weights = others.map(j => oldSum > 0 ? (Number(e.ratios[j]) || 0) / oldSum : 1 / others.length);
    const next = [...e.ratios];
    next[i] = v;
    others.forEach((j, k) => { next[j] = rest * weights[k]; });
    const clamped = next.map(x => Math.max(0.01, x));
    const sum = clamped.reduce((a, b) => a + b, 0);
    e.ratios = clamped.map(x => x / sum);
  }
  plateEffectEnsureDraft(e);
  renderPlateEffectEditor();
}
function plateEffectSetGradientDraft(which, pct) {
  const e = plateEffectDraft;
  if (!e) return;
  const v = Math.max(0.01, Math.min(0.99, (Number(pct) || 0) / 100));
  if (which === "start") e.gradient_start = v; else e.gradient_end = v;
  plateEffectEnsureDraft(e);
  renderPlateEffectEditor();
}
function plateEffectEditErrorText() {
  const es = plateEffectErrors(plateEffectDraft);
  return es.join("；");
}
function plateEffectSyncEditor() {
  const card = $("#effect-modal-content");
  const e = plateEffectDraft;
  if (!card || !e) return;
  const preview = card.querySelector("[data-pe-preview]");
  if (preview) preview.style.background = plateEffectFinalCss(e);
  const summary = card.querySelector("[data-pe-summary]");
  if (summary) {
    const cols = plateEffectColors(e);
    if (e.mode === "mix") {
      const rs = (e.ratios || []).slice(0, cols.length);
      summary.textContent = `≈ ${projectBlend(cols, rs.length === cols.length ? rs : cols.map(() => 1))}`;
    } else {
      summary.textContent = `底 ≈ ${plateEffectGradientColor(e, 0)} → 顶 ≈ ${plateEffectGradientColor(e, 1)}`;
    }
  }
  const err = card.querySelector("[data-pe-error]");
  if (err) {
    const es = plateEffectErrors(e);
    err.textContent = es.join("；");
    err.className = "hint eff-error" + (es.length ? " proj-warn" : "");
  }
  const save = card.querySelector("[data-pe-save]");
  if (save) save.disabled = plateEffectErrors(e).length > 0;
  if (e.mode === "mix") {
    const cols = plateEffectColors(e);
    const segs = [...card.querySelectorAll("[data-pe-seg]")];
    let cum = 0;
    segs.forEach((seg, i) => {
      const r = Number((e.ratios || [])[i] || 0);
      seg.style.left = (cum * 100) + "%";
      seg.style.width = (r * 100) + "%";
      seg.style.background = cols[i] || "#808080";
      cum += r;
    });
    let acc = 0;
    [...card.querySelectorAll("[data-pe-handle]")].forEach((h, i) => {
      acc += Number((e.ratios || [])[i] || 0);
      h.style.left = (acc * 100) + "%";
    });
    card.querySelectorAll("[data-pe-ratio]").forEach(inp => {
      if (document.activeElement === inp) return;
      const i = Number(inp.dataset.peRatio);
      inp.value = String(Math.round(Number((e.ratios || [])[i] || 0) * 100));
    });
  }
  if (e.mode === "gradient") {
    const cols = plateEffectColors(e);
    const map = card.querySelector("[data-pe-grad-map]");
    if (map) map.style.background = cols.length >= 2
      ? `linear-gradient(to right, ${cols[1]}, ${cols[0]})` : (cols[0] || "#808080");
    card.querySelectorAll("[data-pe-grad-handle]").forEach(h => {
      const w = h.dataset.peGradHandle;
      const v = w === "start" ? e.gradient_start : e.gradient_end;
      h.style.left = (Math.max(0, Math.min(1, Number(v) || 0)) * 100) + "%";
    });
    card.querySelectorAll("[data-pe-grad-val]").forEach(inp => {
      if (document.activeElement === inp) return;
      const w = inp.dataset.peGradVal;
      const v = w === "start" ? e.gradient_start : e.gradient_end;
      inp.value = String(Math.round(Number(v || 0) * 100));
    });
  }
}
function plateEffectAddComponent() {
  const e = plateEffectDraft;
  if (!e || e.mode !== "mix" || e.components.length >= 3) return;
  const s = plateEffectAvailable().find(x => !e.components.includes(Number(x.index)));
  if (!s) { toast("没有更多可用的 AMS 槽位", true); return; }
  e.components.push(Number(s.index));
  plateEffectEnsureDraft(e);
  renderPlateEffectEditor();
}
function plateEffectRemoveThird() {
  const e = plateEffectDraft;
  if (!e || e.mode !== "mix" || e.components.length < 3) return;
  e.components = e.components.slice(0, 2);
  plateEffectEnsureDraft(e);
  renderPlateEffectEditor();
}
function renderPlateEffectEditor() {
  const box = $("#effect-modal-content");
  if (!box || !plateEffectDraft) return;
  const e = plateEffectDraft;
  plateEffectEnsureDraft(e);
  box.textContent = "";
  const head = el("div", "eff-modal-head");
  head.append(el("b", null, plateEffectEditToken ? "编辑颜色效果耗材" : "新增颜色效果耗材"));
  const close = el("button", "ghost", "×");
  close.onclick = closePlateEffectEditor;
  head.append(el("div", "spacer"), close);
  box.append(head);
  const modes = el("div", "seg eff-modal-tabs");
  [["mix", "混色"], ["gradient", "渐变色"]].forEach(([id, label]) => {
    const b = el("button", e.mode === id ? "on" : "", label);
    b.type = "button";
    b.onclick = () => {
      e.mode = id;
      if (id === "gradient") e.components = e.components.slice(0, 2);
      plateEffectEnsureDraft(e);
      renderPlateEffectEditor();
    };
    modes.append(b);
  });
  box.append(modes);
  const pv = el("div", "eff-preview-box");
  const preview = el("div", "eff-preview");
  preview.dataset.pePreview = "";
  const pvText = el("div", "eff-preview-text");
  pvText.append(el("b", null, "最终生效颜色"), el("span", "hint", "近似预览"));
  const summary = el("div", "hint eff-summary");
  summary.dataset.peSummary = "";
  pvText.append(summary);
  pv.append(preview, pvText);
  box.append(pv);
  box.append(el("div", "hint", `从已有 AMS 3H 槽位中选择 ${e.mode === "gradient" ? "2" : "2 或 3"} 种耗材；所有颜色必须同材料。`));

  const rows = el("div", "eff-colors");
  e.components.forEach((slot, i) => {
    const row = el("div", "eff-color-row");
    const s = (state.amsSlots || []).find(x => Number(x.index) === Number(slot));
    const sw = el("i", "proj-swatch");
    sw.style.background = (s && s.color) || "#808080";
    const label = el("span", "nm", `色 ${i + 1}`);
    const sel = document.createElement("select");
    plateEffectFillSelect(sel, slot, i);
    row.append(sw, label, sel);
    if (e.mode === "mix") {
      const inp = document.createElement("input");
      inp.type = "number"; inp.min = "1"; inp.max = "99"; inp.step = "1";
      inp.className = "eff-ratio";
      inp.dataset.peRatio = String(i);
      inp.value = String(Math.round(Number((e.ratios || [])[i] || 0) * 100));
      inp.onchange = () => plateEffectSetRatioDraft(i, inp.value);
      row.append(inp, el("span", "hint", "%"));
    }
    if (e.mode === "mix" && i === 2) {
      const rm = el("button", "ghost", "去掉第3色");
      rm.type = "button";
      rm.onclick = plateEffectRemoveThird;
      row.append(rm);
    }
    rows.append(row);
  });
  if (e.mode === "mix" && e.components.length < 3) {
    const add = el("button", "ghost", e.components.length < 2 ? "＋ 加颜色" : "＋ 加第3色");
    add.type = "button";
    add.onclick = plateEffectAddComponent;
    rows.append(add);
  }
  box.append(rows);

  if (e.mode === "mix") {
    const wrap = el("div", "eff-map-wrap");
    const track = el("div", "eff-track");
    const n = Math.max(1, (e.ratios || []).length);
    for (let i = 0; i < n; i++) {
      const seg = el("i", "eff-seg");
      seg.dataset.peSeg = String(i);
      track.append(seg);
    }
    for (let i = 0; i < n - 1; i++) {
      const h = el("span", "eff-handle");
      h.dataset.peHandle = String(i);
      h.title = "拖动调整混色比例";
      track.append(h);
      projectBindEffectDrag(h, track, (x) => {
        projectEffectSetMixBoundary(e, i, x);
        plateEffectSyncEditor();
      }, null);
    }
    wrap.append(track, el("div", "hint", "拖动色段分界点调整比例；也可以输入精确百分比"));
    box.append(wrap);
  } else {
    const wrap = el("div", "eff-map-wrap");
    const track = el("div", "eff-track eff-grad-track");
    track.dataset.peGradMap = "";
    const colors = plateEffectColors(e);
    track.style.background = colors.length >= 2
      ? `linear-gradient(to right, ${colors[1]}, ${colors[0]})` : (colors[0] || "#808080");
    for (const [id, label] of [["start", "底部"], ["end", "顶部"]]) {
      const h = el("span", "eff-handle");
      h.dataset.peGradHandle = id;
      h.title = "拖动调整" + label + "第一色占比";
      track.append(h);
      projectBindEffectDrag(h, track, (x) => {
        const v = Math.max(0.01, Math.min(0.99, x));
        if (id === "start") e.gradient_start = v; else e.gradient_end = v;
        plateEffectSyncEditor();
      }, null);
    }
    wrap.append(track, el("div", "hint", "横轴 = 第 1 色占比（左 0% → 右 100%）；拖动两个标记点调整底部/顶部"));
    const vals = el("div", "eff-color-row eff-grad-vals");
    vals.append(el("span", "hint", "底部第1色"));
    const a = document.createElement("input");
    a.type = "number"; a.min = "1"; a.max = "99"; a.step = "1"; a.className = "eff-ratio";
    a.dataset.peGradVal = "start";
    a.value = String(Math.round((Number(e.gradient_start) || 0.1) * 100));
    a.onchange = () => plateEffectSetGradientDraft("start", a.value);
    vals.append(a, el("span", "hint", "% · 顶部第1色"));
    const b = document.createElement("input");
    b.type = "number"; b.min = "1"; b.max = "99"; b.step = "1"; b.className = "eff-ratio";
    b.dataset.peGradVal = "end";
    b.value = String(Math.round((Number(e.gradient_end) || 0.9) * 100));
    b.onchange = () => plateEffectSetGradientDraft("end", b.value);
    vals.append(b, el("span", "hint", "%"));
    wrap.append(vals);
    box.append(wrap);
  }
  const err = el("div", "hint eff-error");
  err.dataset.peError = "";
  box.append(err);
  const foot = el("div", "eff-save-row");
  const cancel = el("button", "ghost", "取消");
  cancel.type = "button";
  cancel.onclick = closePlateEffectEditor;
  const save = el("button", "primary", "保存颜色效果");
  save.type = "button";
  save.dataset.peSave = "";
  save.onclick = savePlateEffect;
  foot.append(cancel, save);
  box.append(foot);
  plateEffectSyncEditor();
}
function savePlateEffect() {
  const e = plateEffectDraft;
  if (!e) return;
  const errs = plateEffectErrors(e);
  if (errs.length) { toast("颜色效果还没配好：" + errs[0], true); return; }
  const meta = state.plate;
  const objs = meta.objects || [];
  if (!plateEffectEditToken) {
    if (meta.filaments.some(t => String(t || "").startsWith("effect:"))) {
      toast("当前摆盘已有一个颜色效果耗材", true);
      return;
    }
    const used = new Set(objs.map(o => Number(o.extruder || 1)));
    if (objs.length && used.size > 1) {
      toast("颜色效果耗材目前仅支持单色摆盘", true);
      return;
    }
  }
  const editing = !!plateEffectEditToken;
  const id = plateEffectEditToken ? plateEffectEditToken.slice(7) : "e" + Date.now().toString(36);
  const token = plateEffectEditToken || plateEffectToken(id);
  meta.effects = meta.effects || {};
  meta.effects[id] = JSON.parse(JSON.stringify(e));
  if (!plateEffectEditToken) {
    meta.filaments.push(token);
    const idx = meta.filaments.length;
    // 单色摆盘：新增后整个模型自动使用这个颜色效果耗材。
    if (objs.length) objs.forEach(o => { o.extruder = idx; });
  }
  closePlateEffectEditor();
  renderFilaments();
  syncPlate();
  void renderBedType();
  invalidateSliceSchema();
  save();
  toast(editing ? "已保存颜色效果" : "已新增颜色效果耗材");
}
function removePlateEffect(token) {
  const list = state.plate.filaments || [];
  const idx = list.indexOf(token);
  if (idx < 0) return;
  const effectNo = idx + 1;
  const id = String(token).slice(7);
  list.splice(idx, 1);
  if (state.plate.effects) delete state.plate.effects[id];
  (state.plate.objects || []).forEach(o => {
    const t = Number(o.extruder || 1);
    if (t === effectNo) o.extruder = 1;
    else if (t > effectNo) o.extruder = t - 1;
  });
  if (plateEffectEditToken === token) closePlateEffectEditor();
  renderFilaments();
  syncPlate();
  void renderBedType();
  invalidateSliceSchema();
  save();
  toast("已删除颜色效果耗材");
}

function filamentDisplayName(f) {
  const s = String(f || "");
  if (s.startsWith("effect:")) {
    const eff = plateEffectOf(s);
    return eff ? plateEffectName(eff) : "颜色效果";
  }
  if (s.startsWith("ams:")) {
    const s2 = (state.amsSlots || []).find(x => x.index === Number(s.slice(4)));
    return s2 ? `${s2.index} 号 ${amsMatLabel(s2)}` : `AMS ${Number(s.slice(4))} 号`;
  }
  return s;
}
function filamentDisplayColor(f) {
  const s = String(f || "");
  if (s.startsWith("effect:")) return plateEffectApproxColor(plateEffectOf(s));
  if (s.startsWith("ams:")) {
    const s2 = (state.amsSlots || []).find(x => x.index === Number(s.slice(4)));
    return s2 && s2.color;
  }
  return null;
}

// 摆盘 3D 的模型颜色：跟着当前每个槽位实际选的耗材走，而不是固定用橙色 PALETTE。
function plateFilamentColors() {
  return (state.plate.filaments || []).map(f => filamentDisplayColor(f) || null);
}

function renderObjs() {
  const box = $("#objs");
  // 先同步 3D 颜色，再重建对象列表（列表里的色块/交换按钮也依赖这里）
  plate.setColors(plateFilamentColors());
  box.textContent = "";
  const objs = state.plate.objects;
  $("#objcount").textContent = objs.length ? `${objs.length} 个` : "";
  $("#objs-empty").style.display = objs.length ? "none" : "block";
  const nFil = toolCount();
  objs.forEach((o, i) => {
    const d = el("div", "obj" + (i === state.sel ? " sel" : ""));
    const top = el("div", "top");
    const sw = el("i", "swatch");
    sw.style.background = filamentDisplayColor(state.plate.filaments[(o.extruder || 1) - 1])
      || PALETTE[((o.extruder || 1) - 1) % PALETTE.length];
    const nm = el("div", "nm", o.name || o.file.replace(/\.(stl|3mf|obj)$/i, ""));
    nm.title = o.part ? `${o.file} · ${o.name}` : o.file;
    const sel = el("select");
    sel.style.width = "auto";
    sel.style.maxWidth = "128px";
    sel.style.minWidth = "64px";
    for (let k = 1; k <= Math.max(nFil, o.extruder || 1); k++) {
      const fil = state.plate.filaments[k - 1];
      const opt = el("option", null, "T" + k + (fil ? " · " + filamentDisplayName(fil) : ""));
      opt.value = String(k);
      sel.append(opt);
    }
    sel.value = String(o.extruder || 1);
    sel.onchange = () => { o.extruder = parseInt(sel.value, 10); plate.redraw(); renderObjs(); checkPlate(); save(); commit(); };
    const del = el("button", "ghost danger", "×");
    del.style.padding = "0 6px";
    del.onclick = () => { state.plate.objects.splice(i, 1); state.sel = -1; syncPlate(); save(); };
    top.append(sw, nm, sel, del);
    d.append(top);

    const nums = el("div", "nums");
    const mk = (label, key, step) => {
      const cell = el("div");
      const lb = el("label", null, label);
      const inp = document.createElement("input");
      inp.type = "number";
      inp.step = step;
      inp.value = o[key];
      inp.onchange = () => {
        const v = parseFloat(inp.value);
        if (!Number.isFinite(v)) return;
        o[key] = v;
        plate.redraw();
        if (key !== "z") checkPlate();
        save();
        commit();
      };
      cell.append(lb, inp);
      return cell;
    };
    // 三轴旋转：o.rx/o.ry/o.rz 就是权威状态，填多少就是多少（不会因为欧拉分解漂移）
    const ang = plate.anglesOf(i);
    const mkAng = (label, axis, step) => {
      const cell = el("div");
      const lb = el("label", null, label);
      const inp = document.createElement("input");
      inp.type = "number";
      inp.step = step;
      inp.value = fmtDeg(ang[axis]);
      inp.onchange = () => {
        const v = parseFloat(inp.value);
        if (!Number.isFinite(v)) return;
        const e = plate.anglesOf(i);
        e[axis] = v;
        const got = plate.setAngles(i, e);
        if (got) for (const k of ["rx", "ry", "rz"]) {
          const f = d.querySelector(`input[data-ang="${k}"]`);
          if (f && document.activeElement !== f) f.value = fmtDeg(got[k]);
        }
        checkPlate();
        save();
        commit();
      };
      inp.dataset.ang = axis;
      cell.append(lb, inp);
      return cell;
    };
    nums.append(mk("X", "x", 0.5), mk("Y", "y", 0.5), mk("缩放", "scale", 0.05),
      mkAng("RX°", "rx", 15), mkAng("RY°", "ry", 15), mkAng("RZ°", "rz", 15));
    d.append(nums);
    // 点卡片空白处才选中；点下拉框/数字输入/按钮时不能冒泡到卡片再触发 renderObjs()，
    // 否则会把正在交互的控件整个重建掉，导致下拉打不开、输入框聚不了焦。
    d.onclick = (e) => {
      const t = e.target;
      if (t && t.closest && t.closest("select, input, button, label")) return;
      state.sel = i; plate.select(i); renderObjs();
    };
    box.append(d);
  });
}

// ---------------------------------------------------------------- 热床板类型

// 值必须是 Orca 认识的字符串，否则会被静默退回 Cool Plate（实测 "Hot Plate" /
// "Smooth PEI Plate" 都不认）。zh 只是给人看的中文名。
const BED_TYPES = [
  { v: "Cool Plate", zh: "低温板 Cool", k: "cool_plate_temp" },
  { v: "High Temp Plate", zh: "高温板/光滑PEI", k: "hot_plate_temp" },
  { v: "Textured PEI Plate", zh: "纹理PEI", k: "textured_plate_temp" },
  { v: "Engineering Plate", zh: "工程板", k: "eng_plate_temp" },
  { v: "Supertack Plate", zh: "超粘板", k: "supertack_plate_temp" },
];

const filDocCache = {};
const bedTempCache = {};   // bedType → 本次选中的最高温度

async function filamentDoc(name) {
  if (!name) return null;
  if (name in filDocCache) return filDocCache[name];
  try {
    const r = await api(`/profiles/filament/${encodeURIComponent(name)}`);
    filDocCache[name] = (r && r.doc) || null;   // 接口返回 {name,kind,source,doc}
  } catch { filDocCache[name] = null; }
  return filDocCache[name];
}

// 「90%」/["90%"]/90 → 90；取不到就当 100（不补偿）
function pctNum(v) {
  if (Array.isArray(v)) v = v[0];
  if (v == null) return 100;
  const n = parseFloat(String(v).replace("%", ""));
  return Number.isFinite(n) && n > 0 ? n : 100;
}

// 槽位耗材 / 工艺 / 机器换了：切片页的元数据（含各槽收缩率）作废，下次进切片页重取。
function invalidateSliceSchema() {
  state.sliceData = null;
  state.sliceDoc = null;
  state.slotShrink = null;
  if (state.view === "slice") void renderSlice();
}

function tempOf(doc, key) {
  if (!doc) return null;
  const v = doc[key];
  const a = Array.isArray(v) ? v : [v];
  const n = parseFloat(a[0]);
  return Number.isFinite(n) ? n : null;
}

async function bedTempFor(type) {
  const bt = BED_TYPES.find(b => b.v === type) || BED_TYPES[1];
  const names = (state.plate.filaments || []).filter(Boolean).slice(0, 8);
  const temps = [];
  for (const n of names) temps.push(tempOf(await filamentDoc(n), bt.k));
  const ok = temps.filter(t => t != null && t > 0);
  return ok.length ? Math.max(...ok) : null;
}

async function renderBedType() {
  const sel = $("#sel-bedtype");
  if (!sel) return;
  const cur = BED_TYPES.some(b => b.v === state.bedType) ? state.bedType : "Cool Plate";
  sel.textContent = "";
  for (const b of BED_TYPES) {
    const t = await bedTempFor(b.v);
    bedTempCache[b.v] = t;
    const o = el("option", null, `${b.zh}${t != null ? " · " + t + "℃" : ""}`);
    o.value = b.v;
    sel.append(o);
  }
  sel.value = cur;
  state.bedType = cur;
  const t = bedTempCache[cur];
  const hint = $("#bedtype-hint");
  if (hint) hint.textContent = `本次热床 ${t != null ? t + "℃" : "按耗材配置"}`;
}

function isH3cMachine() {
  return /h3c/i.test(state.plate.machine || "");
}

// 从打印机实时拿 AMS 3H 的 9 个槽位
async function refreshAms() {
  try {
    const live = await api("/printer/live");
    state.prLive = live || state.prLive;
    state.amsSlots = (live && live.ams && live.ams.slots) || [];
  } catch (e) {
    state.amsSlots = state.amsSlots || [];
  }
  return state.amsSlots;
}

function clearAmsDocs() {
  Object.keys(filDocCache).forEach(k => { if (k.startsWith("ams:")) delete filDocCache[k]; });
}

function amsSigOf(slots) {
  return (slots || []).map(s => [s.index, s.material, s.sub, s.color, s.remain, s.info].join("|")).join(";");
}

function defaultAmsSlot() {
  const slots = state.amsSlots || [];
  if (!slots.length) return null;
  const pref = Number(state.amsSlot);
  const order = [Number.isFinite(pref) ? pref : 0, ...slots.map(s => s.index)];
  for (const idx of order) {
    const s = slots.find(x => x.index === idx);
    if (s && !s.empty) return s.index;
  }
  return null;
}

// H3C：把摆盘的耗材槽统一成 AMS 3H 的槽位（'ams:N'），旧 profile 名换掉。
// 颜色效果 token（effect:<id>）必须保留；基础色固定在 0 号槽，效果槽排在其后。
function normalizeH3cFilaments() {
  const list = state.plate.filaments;
  const slots = state.amsSlots || [];
  if (!slots.length) return;
  const effects = list.filter(t => String(t || "").startsWith("effect:"));
  const baseTok = list.find(t => t && !String(t).startsWith("effect:")) || "";
  const def = defaultAmsSlot();
  let base = "";
  if (String(baseTok).startsWith("ams:")) {
    const s = slots.find(x => "ams:" + x.index === String(baseTok));
    base = (s && !s.empty) ? String(baseTok) : (def != null ? "ams:" + def : "");
  } else {
    base = def != null ? "ams:" + def : "";
  }
  list.splice(0, list.length, base, ...effects);
}
// 从 H3C 切到别的机器：颜色效果不再是有效耗材，清理 token 并把对象退回 T1。
function stripPlateEffects() {
  const list = state.plate.filaments || [];
  const effects = list.filter(t => String(t || "").startsWith("effect:"));
  if (!effects.length) return false;
  const baseIndex = list.findIndex(t => t && !String(t || "").startsWith("effect:"));
  const target = baseIndex >= 0 ? baseIndex + 1 : 1;
  const kept = list.filter(t => !String(t || "").startsWith("effect:"));
  (state.plate.objects || []).forEach(o => {
    const idx = Number(o.extruder || 1);
    const old = list[idx - 1];
    if (old && String(old).startsWith("effect:")) {
      o.extruder = target;
    } else if (kept.length) {
      // 保留的槽在列表里的新位置
      const j = list.indexOf(old);
      if (j >= 0) o.extruder = Math.max(1, kept.indexOf(old) + 1);
    }
  });
  state.plate.filaments.splice(0, state.plate.filaments.length, ...kept);
  state.plate.effects = {};
  return true;
}

// 料盘挂着的耗材自动带进切片槽位（用户手选过的槽不动）
function syncFilamentsFromSpools() {
  if (isH3cMachine()) return false;
  const slots = (state.spools && state.spools.slots) || [];
  const list = state.plate.filaments || [];
  let changed = false;
  for (let i = 0; i < list.length; i++) {
    const sp = slots[i] && slots[i].spool;
    if (!sp || !sp.filament || state.filManual[i]) continue;
    if (list[i] !== sp.filament) { list[i] = sp.filament; changed = true; }
  }
  return changed;
}

function renderFilaments() {
  const box = $("#filaments");
  box.textContent = "";
  const list = state.plate.filaments;
  if (!list.length) list.push("");
  const useAms = isH3cMachine();
  const ams = useAms ? (state.amsSlots || []) : [];
  const amsMode = useAms && ams.length > 0;
  list.forEach((name, i) => {
    const row = el("div", "row");
    row.style.marginBottom = "4px";
    if (useAms && String(name).startsWith("effect:")) {
      const eff = plateEffectOf(name);
      const sw = el("i", "swatch");
      sw.style.background = plateEffectFinalCss(eff);
      sw.title = eff ? `最终效果（近似） · ${plateEffectComponentText(eff)}` : "颜色效果缺失";
      const tag = el("span", "hint", `T${i + 1} · ${plateEffectModeLabel(eff) || "颜色效果"}`);
      const nm = el("span", null, plateEffectName(eff));
      const desc = el("span", "hint", eff ? plateEffectComponentText(eff) : "配置缺失");
      const spacer = el("div", "spacer");
      const edit = el("button", "ghost", "编辑");
      edit.type = "button";
      edit.onclick = () => openPlateEffectEditor(name);
      const del = el("button", "ghost danger", "×");
      del.title = "删除颜色效果耗材";
      del.onclick = () => removePlateEffect(name);
      row.append(sw, tag, nm, desc, spacer, edit, del);
      box.append(row);
      return;
    }
    const amsEntry = (amsMode && String(name).startsWith("ams:"))
      ? ams.find(s => "ams:" + s.index === name) : null;
    const sw = el("i", "swatch");
    sw.style.background = (amsEntry && amsEntry.color) || PALETTE[i % PALETTE.length];
    const sel = el("select");
    if (useAms && ams.length) {
      ams.forEach(s => {
        const label = s.empty
          ? `${s.index} 号 · 空`
          : `${s.index} 号 · ${amsMatLabel(s)}` + (s.remain != null ? ` · 剩 ${s.remain}%` : "");
        const o = el("option", null, label);
        o.value = "ams:" + s.index;
        if (s.empty) o.disabled = true;
        sel.append(o);
      });
      if (name && !ams.some(s => "ams:" + s.index === name)) {
        const o = el("option", null, `${name}（未同步）`);
        o.value = name;
        o.disabled = true;
        sel.append(o);
      }
      if (!name) {
        const o = el("option", null, "（AMS 没有可用耗材）");
        o.value = "";
        o.disabled = true;
        sel.append(o);
      }
      sel.value = name || "";
    } else {
      const none = el("option", null, useAms ? "（AMS 未同步，暂用普通耗材）" : "（不指定）");
      none.value = "";
      sel.append(none);
      state.profiles.filament.forEach(p => {
        const o = el("option", null, p.name);
        o.value = p.name;
        sel.append(o);
      });
      sel.value = name || "";
    }
    sel.onchange = () => {
      list[i] = sel.value;
      state.filManual[i] = true;   // 手选过了，料盘绑定不再覆盖
      if (String(sel.value).startsWith("ams:")) {
        const idx = Number(sel.value.slice(4)) || 0;
        state.amsSlot = idx;
        const s = ams.find(x => x.index === idx);
        if (s && s.color) sw.style.background = s.color;
        api("/printer", { method: "PUT", body: { ams_slot: idx } }).catch(() => {});
      }
      updateCheck();
      renderObjs();                // 3D 模型/对象色块要立刻跟着新槽位颜色变
      void renderBedType();        // 换耗材 = 换热床温度
      invalidateSliceSchema();     // 收缩率/温度跟着换了，覆盖面板与摘要要重取
      save();
    };
    const del = el("button", "ghost", "×");
    del.style.padding = "0 6px";
    del.onclick = () => { list.splice(i, 1); if (!list.length) list.push(""); renderFilaments(); renderObjs(); updateCheck(); invalidateSliceSchema(); save(); };
    const tag = el("span", "hint", "T" + (i + 1));
    tag.title = `喷嘴 ${nozzleOf(i)} mm`;
    const slots = (state.spools && state.spools.slots) || [];
    const sp = slots[i] && slots[i].spool;
    if (useAms) {
      const s = ams.find(x => "ams:" + x.index === String(name));
      if (s) {
        tag.textContent = s.empty ? `T${i + 1} · 空` : `T${i + 1} · 剩${s.remain != null ? s.remain + "%" : "?"}`;
        tag.title = s.empty ? "AMS 槽位空" : `${amsMatLabel(s)} · ${s.color || ""}`;
        tag.style.color = (!s.empty && s.remain != null && s.remain < 15) ? "var(--warn)" : "";
      }
    } else if (sp) {
      tag.textContent = `T${i + 1} · 剩${Number(sp.remaining_m).toFixed(0)}m`;
      tag.title = `${sp.name} · 剩 ${sp.remaining_m} / ${sp.total_m} m`;
      tag.style.color = sp.remaining_m < sp.total_m * 0.15 ? "var(--warn)" : "";
    }
    const nz = el("span", "tag", nozzleOf(i) + "mm");
    nz.style.flex = "none";
    if (useAms) row.append(sw, tag, sel, nz);
    else row.append(sw, tag, sel, nz, del);
    box.append(row);
  });
  if (!useAms) {
    const add = el("button", "ghost", "＋ 加耗材");
    add.style.width = "100%";
    add.onclick = () => {
      if (list.length >= 8) return toast("最多 8 个耗材槽", true);
      list.push(state.profiles.filament[0]?.name || "");
      renderFilaments();
      renderObjs();
      updateCheck();
    };
    box.append(add);
  } else {
    const hasEffect = list.some(t => String(t || "").startsWith("effect:"));
    const add = el("button", "ghost", "＋ 新增耗材");
    add.style.width = "100%";
    add.disabled = hasEffect || !amsMode;
    add.title = hasEffect ? "当前摆盘已有一个颜色效果耗材，可直接编辑" :
      (!amsMode ? "AMS 未同步，无法新增颜色效果耗材" : "新增混色/渐变色耗材（从 AMS 槽位选择）");
    add.onclick = () => {
      if (hasEffect) return toast("当前摆盘已有一个颜色效果耗材，可直接编辑", true);
      openPlateEffectEditor(null);
    };
    box.append(add);
  }

  const bed = bedOf();
  const multi = state.plate.filaments.length > 1;
  const used = new Set(state.plate.objects.map(o => o.extruder || 1));
  let hint = "";
  if (useAms) {
    hint = amsMode
      ? `H3C / AMS 3H：候选耗材来自打印机实时同步（${ams.length} 槽）；当前模型使用所选槽位的耗材，可新增混色/渐变色耗材。`
      : "H3C：AMS 未同步，暂用普通耗材配置（检查打印机连接后刷新）。";
    if (list.some(t => String(t || "").startsWith("effect:"))) {
      hint += " 已添加颜色效果耗材：编辑其中的 AMS 组合即可改变整个单色模型的颜色。";
    }
    if (amsMode) {
      list.forEach((fn, i) => {
        if (String(fn || "").startsWith("effect:")) return;
        const s = ams.find(x => "ams:" + x.index === String(fn));
        if (fn && (!s || s.empty)) hint += ` ⚠ T${i + 1} 选的 AMS 槽位不可用`;
      });
    }
  } else {
    if (multi && !bed.mmu && (bed.extruders || 1) < 2) {
      hint = "⚠ 这台机器是单挤出机（没开 MMU），多耗材可能切不了。";
    } else if (bed.mmu) {
      hint = `单挤出机 + MMU：${state.plate.filaments.length} 个槽位，靠换料实现多色。`;
    } else if ((bed.extruders || 1) > 1) {
      hint = `${bed.extruders} 个独立工具头，每个槽位对应一个喷头。`;
    }
  }
  const over = [...used].filter(t => t > state.plate.filaments.length);
  if (over.length) hint += ` ⚠ 有对象指定了 T${over.join("/T")}，但没有对应的耗材槽。`;
  // 料盘上挂的耗材和槽位选的对不上时说出来（H3C 的槽位是 AMS 槽，不适用）
  if (!useAms) {
    const slotsAll = (state.spools && state.spools.slots) || [];
    const bad = [];
    list.forEach((fn, i) => {
      const sp = slotsAll[i] && slotsAll[i].spool;
      if (sp && sp.filament && fn && sp.filament !== fn) bad.push(`T${i} 料盘是 ${sp.filament}，槽位选了 ${fn}`);
    });
    if (bad.length) hint += ` ⚠ ${bad.join("；")}`;
  }
  $("#mmu-hint").textContent = hint;
  void renderBedType();
}

// ---------------------------------------------------------------- 撤销 / 重做
// 摆盘是「编辑器」，误删/误拖/误缩都得能退回去。用整盘快照（对象数组很小）。
const undoStack = [];
const redoStack = [];
const HIST_MAX = 120;
let histSnap = null;   // 上一个已提交的快照（JSON 串）

function _snap() {
  return JSON.stringify({ o: state.plate.objects, sel: state.sel });
}

function _applySnap(s) {
  const d = JSON.parse(s);
  state.plate.objects = d.o || [];
  state.sel = (typeof d.sel === "number" && d.sel >= 0 && d.sel < state.plate.objects.length) ? d.sel : -1;
  plate.setObjects(state.plate.objects, state.sel);
  renderObjs();
  updateCheck();
  save();
}

// 任何改动摆盘的操作做完后调用：与上一快照不同才入栈，并清空重做栈。
function commit() {
  const s = _snap();
  if (s === histSnap) return;
  if (histSnap !== null) {
    undoStack.push(histSnap);
    if (undoStack.length > HIST_MAX) undoStack.shift();
  }
  histSnap = s;
  redoStack.length = 0;
  updateUndoBtns();
}

// 加载/切机器后重置基线：此时的对象算「初始状态」，不可撤销到更早。
function resetHistory() {
  undoStack.length = 0;
  redoStack.length = 0;
  histSnap = _snap();
  updateUndoBtns();
}

function undo() {
  if (!undoStack.length) return;
  redoStack.push(_snap());
  const s = undoStack.pop();
  _applySnap(s);
  histSnap = s;
  updateUndoBtns();
  toast("已撤销");
}

function redo() {
  if (!redoStack.length) return;
  undoStack.push(_snap());
  const s = redoStack.pop();
  _applySnap(s);
  histSnap = s;
  updateUndoBtns();
  toast("已重做");
}

function updateUndoBtns() {
  const u = $("#btn-undo"), r = $("#btn-redo");
  if (u) u.disabled = !undoStack.length;
  if (r) r.disabled = !redoStack.length;
}

function syncPlate() {
  plate.setObjects(state.plate.objects, state.sel);
  renderObjs();
  updateCheck();
  save();
  commit();
}

async function autoArrange(notify = true) {
  if (!state.plate.objects.length) return;
  const bed = bedOf();
  try {
    const r = await api("/plate/arrange", {
      method: "POST",
      body: {
        bed: { w: bed.w, d: bed.d, margin: 3 },
        objects: state.plate.objects.map(o => ({
          file: o.file, part: o.part, rot: o.rot, scale: o.scale, m: o.m,
          extruder: o.extruder || 1,
        })),
        filaments: state.plate.filaments,   // 收缩率会放大模型，排布按放大后的占地
        overrides: state.overrides,
      },
    });
    r.objects.forEach((p, i) => {
      if (state.plate.objects[i]) {
        state.plate.objects[i].x = p.x;
        state.plate.objects[i].y = p.y;
      }
    });
    syncPlate();
    if (notify) toast("已自动摆盘");
  } catch (e) { toast(e.message, true); }
}

let checkTimer = 0;
let fitSeq = 0;
function updateCheck() {
  clearTimeout(checkTimer);
  checkTimer = setTimeout(checkPlate, 250);
}

// 放不下时给一个出口：求最大统一缩放，让所有对象都进热床且不重叠。
async function updateFitHint(warns) {
  const box = $("#plate-fit");
  if (!box) return;
  box.textContent = "";
  if (!warns.length) return;
  const seq = ++fitSeq;
  const bed = bedOf();
  const snapshot = state.plate.objects.map(o => ({
    file: o.file, part: o.part, name: o.name, x: o.x, y: o.y,
    rot: o.rot, scale: o.scale, m: o.m, extruder: o.extruder || 1,
  }));
  try {
    // 带上耗材/覆盖：收缩率会把模型放大，缩放比例得按放大后的占地算
    const f = await api("/plate/fit", {
      method: "POST",
      body: {
        bed: { w: bed.w, d: bed.d, margin: 3 },
        objects: snapshot,
        filaments: state.plate.filaments,
        overrides: state.overrides,
      },
    });
    if (seq !== fitSeq) return;   // 期间又有新的检查，丢弃过期结果
    if (f.all_fit && f.factor < 0.999) {
      const pct = (f.factor * 100).toFixed(1);
      const btn = el("button", "primary", `缩放到 ${pct}% 全部放下`);
      btn.style.width = "100%";
      btn.onclick = () => applyFit(f);
      const hint = el("div", "hint", "统一缩放后所有对象都能进热床、不重叠（会改变打印尺寸）");
      hint.style.marginTop = "4px";
      box.append(btn, hint);
    } else if (!f.all_fit) {
      box.append(el("div", "hint", "⚠ 即使缩到最小也放不下，请减少对象或换更大热床"));
    } else {
      box.append(el("div", "hint", "尺寸都放得下，点「自动摆盘」重新排布即可"));
    }
  } catch { /* fit 失败不影响主流程 */ }
}

function applyFit(f) {
  if (f.objects.length !== state.plate.objects.length) return;
  state.plate.objects.forEach((o, i) => {
    o.scale = +(o.scale * f.factor).toFixed(4);
    o.x = f.objects[i].x;
    o.y = f.objects[i].y;
  });
  syncPlate();
  toast(`已缩放到 ${(f.factor * 100).toFixed(1)}%，全部放下`);
}

async function checkPlate() {
  const bed = bedOf();
  if (!state.plate.objects.length) {
    $("#plate-warns").textContent = "";
    $("#plate-ok").textContent = "还没有对象";
    const fb = $("#plate-fit"); if (fb) fb.textContent = "";
    fitSeq++;
    return;
  }
  try {
    const r = await api("/plate/check", {
      method: "POST",
      body: {
        bed,
        objects: state.plate.objects.map(o => ({
          file: o.file, part: o.part, name: o.name, x: o.x, y: o.y, rot: o.rot, scale: o.scale, m: o.m,
          extruder: o.extruder || 1,
        })),
        filaments: state.plate.filaments,   // 收缩率补偿要算进边界检查
        overrides: state.overrides,
      },
    });
    const warns = r.warnings || [];
    // 对象用的工具头和「真装了料盘的槽」对不上时提醒：耗材配置（含热床温度）会按空槽的走。
    const slots = (state.spools && state.spools.slots) || [];
    const loaded = slots.map((s, i) => (s && s.spool && s.spool.filament) ? i + 1 : 0).filter(Boolean);
    const usedT = [...new Set(state.plate.objects.map(o => o.extruder || 1))];
    const dry = usedT.filter(t => !loaded.includes(t) && state.plate.filaments[t - 1]);
    if (loaded.length && dry.length) {
      warns.push(`对象用的是 T${dry.join("/T")}，但料盘装在 T${loaded.join("/T")}，切片会用 T${dry[0]} 的耗材配置（热床温度也可能不对）`);
    }
    // 收缩率补偿会放大模型（填 90% 就是放大 11%），切片页的覆盖优先于 profile。
    // 服务端已经按放大后的尺寸做边界检查了，这里只把「这次尺寸会被改」说清楚。
    for (const t of usedT) {
      const fd = await filamentDoc(state.plate.filaments[t - 1]);
      if (!fd) continue;
      const xy = pctNum(state.overrides.filament_shrink ?? fd.filament_shrink);
      const z = pctNum(state.overrides.filament_shrinkage_compensation_z
                       ?? fd.filament_shrinkage_compensation_z);
      if (Math.abs(xy - 100) > 1e-6) {
        warns.push(`T${t} 收缩率 XY ${xy}%：切片尺寸会放大到 ${(100 / xy * 100).toFixed(1)}%（检查已按放大后算）`);
      }
      if (Math.abs(z - 100) > 1e-6) {
        warns.push(`T${t} 收缩率 Z ${z}%：高度会放大到 ${(100 / z * 100).toFixed(1)}%，层数和打印时间都会跟着变`);
      }
    }
    const w = $("#plate-warns");
    w.textContent = "";
    warns.forEach(t => w.append(el("div", null, "⚠ " + t)));
    $("#plate-ok").textContent = warns.length ? "" : "✓ 没有发现问题";
    $("#bedstat").textContent = `${bed.w}×${bed.d}mm · ${state.plate.objects.length} 个对象`;
    updateFitHint(warns);
  } catch (e) {
    $("#plate-ok").textContent = "";
    $("#plate-warns").textContent = "检查失败：" + e.message;
    const fb = $("#plate-fit"); if (fb) fb.textContent = "";
    fitSeq++;
  }
}

// ---------------------------------------------------------------- 配置选择

function machineDocFor(name) {
  return (state.profiles.machine || []).find(m => m.name === name) || null;
}
function processCompatible(p, m) {
  if (!m) return true;
  const compat = p.compatible || [];
  if (!compat.length) return true;          // 没有兼容元数据的自定义 profile：保守保留
  const wanted = [m.display_name, m.printer_model, m.name].filter(Boolean);
  return wanted.some(x => compat.includes(x));
}
function processCandidates() {
  const m = machineDocFor(state.plate.machine);
  return (state.profiles.process || []).filter(p => processCompatible(p, m));
}
function pickProcessName() {
  const m = machineDocFor(state.plate.machine);
  const all = state.profiles.process || [];
  const candidates = all.filter(p => processCompatible(p, m));
  const cur = all.find(p => p.name === state.plate.process);
  if (cur && candidates.some(p => p.name === cur.name)) return cur.name;
  const def = m && m.default_print_profile ? m.default_print_profile : "";
  let pool = candidates.filter(p => (p.display_name || p.name) === def);
  if (!pool.length) pool = candidates;
  if (!pool.length) return state.plate.process || (all[0]?.name || "");
  // 同一显示名（比如同名 @Voron 工艺）有用户自定义版时优先用户版
  pool.sort((a, b) => (b.source === "user") - (a.source === "user"));
  return pool[0].name;
}
function renderProcessSelect() {
  const sel = $("#sel-process");
  if (!sel) return;
  const candidates = processCandidates();
  const show = candidates.length ? candidates : (state.profiles.process || []);
  sel.textContent = "";
  show.forEach(p => {
    const o = el("option", null, (p.display_name || p.name) + (p.source === "user" ? " *" : ""));
    o.value = p.name;
    sel.append(o);
  });
  const name = pickProcessName();
  if (!show.some(p => p.name === name)) {
    const o = el("option", null, state.plate.process || name || "（没有兼容工艺）");
    o.value = name || state.plate.process || "";
    sel.append(o);
  }
  sel.value = name || "";
  if (name) state.plate.process = name;
}

async function loadProfiles() {
  Object.keys(filDocCache).forEach(k => delete filDocCache[k]);
  state.profiles = await api("/profiles");
  const fill = (sel, list, cur) => {
    sel.textContent = "";
    list.forEach(p => {
      const o = el("option", null, p.name + (p.source === "user" ? " *" : ""));
      o.value = p.name;
      sel.append(o);
    });
    if (cur && list.some(p => p.name === cur)) sel.value = cur;
  };
  fill($("#sel-machine"), state.profiles.machine, state.plate.machine);
  if (!state.plate.machine) state.plate.machine = state.profiles.machine[0]?.name || "";
  $("#sel-machine").value = state.plate.machine;
  renderProcessSelect();
  renderFilaments();
  await loadBed();
}

async function loadBed() {
  if (!state.plate.machine) return;
  try {
    const bed = await api(`/profiles/machine/${encodeURIComponent(state.plate.machine)}/bed`);
    state.plate.bed = bed;
    plate.setBed(bed);
    // 机器有 N 个工具头就先把 N 个耗材槽摆出来（MMU 机器 extruders=1，用户可再加）
    let need = Math.max(1, Math.min(8, bed.extruders || 1));
    if (bed.mmu) {
      // MMU（ACE 4 槽）：槽位要按 MMU 的槽数铺开，不能只铺 1 个，
      // 否则挂在 T3 的料盘根本不进切片槽位（耗材/温度全都不对）。
      if (state.aceSlots == null) {
        try {
          const live = await api("/printer/live");
          state.aceSlots = (live?.ace?.slots || []).length;
          state.prLive = live;
        } catch { state.aceSlots = 0; }
      }
      const usedSlots = ((state.spools && state.spools.slots) || []).filter(s => s && s.spool).length;
      need = Math.max(need, Math.min(8, state.aceSlots || Math.max(4, usedSlots)));
    }
    const list = state.plate.filaments;
    while (list.length < need) list.push("");
    if (!list.length) list.push("");
    if (isH3cMachine()) {
      if (state.amsSlot == null) {
        try {
          const p = await api("/printer");
          state.amsSlot = Number(p.ams_slot ?? 0) || 0;
        } catch (e) { /* ignore */ }
      }
      await refreshAms();
      state.amsSig = amsSigOf(state.amsSlots);
      clearAmsDocs();
      normalizeH3cFilaments();
    } else {
      // 从 H3C 切回别的机器：AMS 槽位 token 已经没意义，颜色效果也清掉
      if (stripPlateEffects()) {
        const kept = state.plate.filaments;
        kept.forEach((v, i) => { if (String(v).startsWith("ams:")) kept[i] = ""; });
      } else {
        list.forEach((v, i) => { if (String(v).startsWith("ams:")) list[i] = ""; });
      }
      // 默认耗材要真的填上：空槽会让 Orca 用「无耗材」切，预览/摆盘都容易看着像没生效。
      // 优先用料盘上绑定的切片配置，其次用第一份耗材配置。
      const slots = (state.spools && state.spools.slots) || [];
      const fallback = state.profiles.filament[0]?.name || "";
      for (let i = 0; i < list.length; i++) {
        if (list[i]) continue;
        const bound = slots[i]?.spool?.filament;
        list[i] = bound || fallback;
      }
      // 已存下来的旧值（比如以前的 generic-pla）也要让位给料盘绑定，否则「料盘挂了 JAYO，
      // 切出来还是 Generic PLA」。
      syncFilamentsFromSpools();
    }
    plate.setObjects(state.plate.objects, state.sel);
    renderFilaments();
    renderObjs();
    checkPlate();
  } catch (e) { toast("读机器参数失败：" + e.message, true); }
}

function toolCount() {
  return Math.max(1, state.plate.filaments.length, bedOf().extruders || 1);
}

function nozzleOf(slot) {
  const nz = bedOf().nozzles || [];
  return nz[Math.min(slot, nz.length - 1)] ?? "0.4";
}

// ---------------------------------------------------------------- 切片

function renderSliceSummary() {
  const box = $("#slice-summary");
  box.textContent = "";
  const bed = bedOf();
  const tools = state.plate.filaments
    .map((f, i) => f ? `T${i + 1} ${filamentDisplayName(f)}` : null).filter(Boolean);
  const ovKeys = Object.keys(state.overrides);
  const zh = (k) => {
    const d = state.sliceData?.params?.[k];
    if (!d) return k;
    const name = d.zh || d.label || k;
    return d.cat_zh ? `${d.cat_zh}/${name}` : name;
  };
  const ovText = ovKeys.length
    ? `${ovKeys.length} 项 · ${ovKeys.slice(0, 5).map(zh).join("、")}${ovKeys.length > 5 ? "…" : ""}`
    : "—";
  const rows = [
    ["机器", state.plate.machine || "—"],
    ["工艺", state.plate.process || "—"],
    ["耗材", tools.join(" · ") || "—"],
    ["对象", state.plate.objects.length + " 个"],
    ["热床", `${bed.w}×${bed.d}mm`],
    ["热床板", `${state.bedType}${bedTempCache[state.bedType] != null ? " · " + bedTempCache[state.bedType] + "℃" : ""}`],
  ];
  // 收缩补偿会实打实改尺寸（100/90 = 放大 11%），切片前得让人看到「现在是多少」。
  const shrink = (state.slotShrink || []).map((s, i) => {
    if (!s) return null;
    const xyOn = Math.abs(s.xy - 100) > 1e-6;
    const zOn = Math.abs(s.z - 100) > 1e-6;
    if (!xyOn && !zOn) return null;
    const parts = [];
    if (xyOn) parts.push(`XY ${s.xy}% → ×${(100 / s.xy).toFixed(3)}`);
    if (zOn) parts.push(`Z ${s.z}% → ×${(100 / s.z).toFixed(3)}`);
    return `T${i + 1} ${parts.join(" · ")}`;
  }).filter(Boolean);
  if (shrink.length) rows.push(["收缩补偿", shrink.join("；")]);
  rows.push(["覆盖", ovText]);
  rows.forEach(([k, v]) => {
    box.append(el("div", "k", k), el("div", null, v));
  });

  // 护栏：支撑类参数改了但「开启支撑」仍是关——Orca 不会生成任何支撑，
  // 这类静默失效看起来就像切片器没听参数（实际是总开关没开）。
  const doc = state.sliceData ? { ...state.sliceData.doc, ...state.overrides } : null;
  if (doc && !asBool(doc.enable_support) && ovKeys.some(k => k.startsWith("support_"))) {
    const w = el("div", "warn",
      "支撑总开关「开启支撑」(enable_support) 是关，support_* 参数不会产生任何支撑。");
    box.append(w);
  }
}

// 切片页「参数覆盖」的元数据：合并 工艺 + 每个耗材 + 机器 三份 schema。
// 只加载工艺 profile 的话，耗材级参数（收缩率、温度、回抽……）在覆盖面板里
// 根本不存在 —— 搜「收缩」什么都搜不到，而后端 overrides 一直是按 key 路由的，
// 缺的只是元数据。合并顺序：工艺先（组顺序以它为准），耗材、机器补在后面。
async function loadSliceSchema() {
  const get = (kind, name) => name
    ? api(`/profiles/${kind}/${encodeURIComponent(name)}`).catch(() => null)
    : Promise.resolve(null);
  const [mach, proc, fullSchema, ...slots] = await Promise.all([
    get("machine", state.plate.machine),
    get("process", state.plate.process),
    api("/schema").catch(() => null),
    ...state.plate.filaments.map(n => get("filament", n)),
  ]);
  const docs = [proc, ...slots, mach].filter(Boolean);
  if (!docs.length) throw new Error("读取配置失败");

  const params = {};
  const groups = new Map();
  const doc = {};
  const scopeGroups = {
    process: new Map(),
    filament: new Map(),
    machine: new Map(),
  };
  const addScopeGroups = (scope, d) => {
    if (!d) return;
    for (const g of d.groups || []) {
      const arr = scopeGroups[scope].get(g.cat) || [];
      for (const k of g.keys || []) if (!arr.includes(k)) arr.push(k);
      scopeGroups[scope].set(g.cat, arr);
    }
  };
  for (const d of docs) {
    for (const [k, v] of Object.entries(d.params || {})) if (!(k in params)) params[k] = v;
    for (const g of d.groups || []) {
      const arr = groups.get(g.cat) || [];
      for (const k of g.keys || []) if (!arr.includes(k)) arr.push(k);
      groups.set(g.cat, arr);
    }
    Object.assign(doc, d.doc || {});
  }
  addScopeGroups("process", proc);
  for (const d of slots) addScopeGroups("filament", d);
  addScopeGroups("machine", mach);
  // 参数覆盖要能看到 Orca 的完整工艺参数，而不仅是当前 process profile
  // 里恰好出现的 key。否则 brim_type / brim_flow_ratio 这类默认值没写进
  // profile 的选项在页面里根本搜不到。
  if (fullSchema && fullSchema.params) {
    for (const [k, meta] of Object.entries(fullSchema.params)) {
      if (!(meta && (meta.kinds || []).includes("process"))) continue;
      if (!(k in params)) params[k] = meta;
      const cat = meta.cat_zh || meta.cat || "其他";
      const arr = groups.get(cat) || [];
      if (!arr.includes(k)) arr.push(k);
      groups.set(cat, arr);
      if (!(k in doc) && meta.def !== undefined) doc[k] = meta.def;
    }
  }
  // Bambu Studio 式顶部标签：质量/强度/速度/支撑/其他，再加本页特有的
  // 耗材/机器两个范围；工艺参数使用完整 process schema，不只限于 profile 里
  // 出现过的 key。
  const processSeen = new Set();
  const processKeys = [];
  const addProcessKey = (k) => {
    if (processSeen.has(k)) return;
    const meta = params[k] || (fullSchema && fullSchema.params || {})[k] || {};
    if (meta.t && meta.t !== "meta" && (meta.kinds || []).includes("process")) {
      processSeen.add(k);
      processKeys.push(k);
    }
  };
  if (fullSchema) {
    for (const k of fullSchema.order || []) addProcessKey(k);
    for (const [k, meta] of Object.entries(fullSchema.params || {})) {
      if (meta && (meta.kinds || []).includes("process")) addProcessKey(k);
    }
  }
  for (const g of (proc && proc.groups) || []) {
    for (const k of g.keys || []) {
      const meta = params[k] || {};
      if (meta.kinds && meta.kinds.includes("process")) addProcessKey(k);
    }
  }
  const layout = buildBambuProcessLayout(params, processKeys);
  const tabs = [...layout.tabs];
  const tabGroups = [...layout.groups];
  for (const [scope, title] of [["filament", "耗材"], ["machine", "机器"]]) {
    const m = scopeGroups[scope];
    if (!m || !m.size) continue;
    tabs.push({ id: scope, title });
    for (const [cat, keys] of m) {
      tabGroups.push({ cat, keys, tab: scope, tabTitle: title });
    }
  }
  state.sliceData = {
    params,
    groups: tabGroups,
    tabs,
    doc,
  };
  state.sliceDoc = { ...doc };
  // 每个槽自己的收缩率（100 之外才值得显示）
  state.slotShrink = slots.map((d, i) => {
    const f = (d && d.doc) || {};
    return {
      name: state.plate.filaments[i],
      xy: pctNum(f.filament_shrink),
      z: pctNum(f.filament_shrinkage_compensation_z),
    };
  });
}

async function renderSlice() {
  renderSliceSummary();
  if (!state.sliceData) {
    try {
      await loadSliceSchema();
      renderSliceSummary();   // 参数元数据到位后重画（覆盖项要用中文名 + 支撑护栏）
    } catch (e) { toast(e.message, true); }
  }
  paintOverrides();
}

function paintOverrides() {
  const box = $("#ov-form");
  if (!state.sliceData) { box.textContent = ""; return; }
  const doc = { ...state.sliceData.doc, ...state.overrides };
  renderForm(box, state.sliceData, doc, {
    mode: state.mode,
    search: $("#ov-search").value,
    tabs: state.sliceData.tabs,
    onEdit: (k, v) => {
      state.overrides[k] = doc[k];
      renderSliceSummary();
      save();
    },
  });
}

async function startSlice() {
  if (!state.plate.objects.length) return toast("摆盘是空的", true);
  const bed = bedOf();
  const effects = {};
  for (const token of state.plate.filaments || []) {
    if (String(token || "").startsWith("effect:")) {
      const eff = plateEffectOf(token);
      if (!eff) return toast("颜色效果耗材配置缺失，请重新编辑", true);
      const errs = plateEffectErrors(eff);
      if (errs.length) return toast("颜色效果耗材未配好：" + errs[0], true);
      effects[token] = {
        mode: eff.mode,
        components: (eff.components || []).slice(),
        ratios: (eff.ratios || []).slice(),
        gradient_start: Number(eff.gradient_start),
        gradient_end: Number(eff.gradient_end),
      };
    }
  }
  const payload = {
    machine: state.plate.machine,
    process: state.plate.process,
    filaments: state.plate.filaments.filter(Boolean),
    effects,
    // 热床温度由 curr_bed_type 决定（Orca 默认 Cool Plate=35℃），必须显式带上
    overrides: { ...state.overrides, curr_bed_type: state.bedType || "Cool Plate" },
    objects: state.plate.objects.map(o => ({
      file: o.file, part: o.part, name: o.name, x: o.x, y: o.y, z: o.z || 0,
      rot: o.rot, scale: o.scale, extruder: o.extruder || 1, m: o.m,
    })),
  };
  void bed;
  const btn = $("#btn-slice");
  btn.disabled = true;
  setStatus("提交中…", "");
  try {
    const r = await api("/plate/slice", { method: "POST", body: payload });
    state.job = { id: r.job_id, status: r.status };
    save();
    setStatus("排队中", "run");
    pollJob(r.job_id);
  } catch (e) {
    setStatus("失败", "err");
    toast(e.message, true);
    btn.disabled = false;
  }
}

function setStatus(text, cls) {
  const b = $("#slice-status");
  b.textContent = text;
  b.className = "badge" + (cls ? " " + cls : "");
}

let pollTimer = 0;
let previewTimer = 0;
async function pollJob(id) {
  clearTimeout(pollTimer);
  try {
    const job = await api(`/jobs/${id}`);
    state.job = job;
    const st = job.status;
    const done = st === "done", fail = st === "failed";
    setStatus({ queued: "排队中", running: "切片中", done: "完成", failed: "失败" }[st] || st,
      done ? "ok" : fail ? "err" : "run");
    $("#slice-bar").style.width = done ? "100%" : st === "running" ? "55%" : st === "queued" ? "12%" : "0";
    $("#slice-time").textContent = job.duration ? fmtTime(job.duration) : "";
    if (done) {
      $("#btn-slice").disabled = false;
      const s = job.summary || {};
      $("#slice-time").textContent = `${s.layers || "?"} 层 · ${fmtTime(s.sliced_time || job.duration)} · ${fmtBytes(s.gcode_bytes)}`;
      toast("切片完成");
      await loadHealth();
      go("preview");
      return;
    }
    if (fail) {
      $("#btn-slice").disabled = false;
      $("#slice-time").textContent = "";
      toast("切片失败：" + (job.error || "") + sliceFailHint(job.error || ""), true);
      showLog(id);
      return;
    }
  } catch (e) {
    setStatus("查询失败", "err");
  }
  pollTimer = setTimeout(() => pollJob(id), 1200);
}

// Orca 2.4.2 的引擎在「把模型立到接近垂直（实测 88°~90°）」的某些姿态下会抛出
// 通用错误 "found slicing or export error for partplate 1"，同一份网格用 Orca 自带
// transform、甚至纯 STL 输入复现，把角度微调 1° 或打开支撑就能过——所以这里给个提示，
// 别让人以为是摆盘/切片参数写错了。
function sliceFailHint(err) {
  if (/slicing or export error|Failed slicing the model/i.test(err))
    return "（若刚把模型绕 X/Y 转到接近立起来 88°~90°，这是 Orca 引擎的已知误报："
      + "把该角度微调 1°，或打开支撑再切一次）";
  return "";
}

async function showLog(id) {
  const pre = $("#slice-log");
  pre.style.display = "block";
  try {
    const r = await api(`/jobs/${id}/log`);
    pre.textContent = (r.log || "(空)").slice(-6000);
    pre.scrollTop = pre.scrollHeight;
  } catch (e) { pre.textContent = e.message; }
}

// ---------------------------------------------------------------- 预览

async function loadRecentJobs() {
  const sel = $("#pv-jobs");
  let jobs = [];
  try {
    const r = await api("/jobs?limit=20");
    jobs = (r.jobs || []).filter(j => j.status === "done");
  } catch { /* 服务不稳时不影响预览 */ }
  const cur = state.job?.id || jobs[0]?.id;
  if (!jobs.length) { sel.style.display = "none"; return jobs; }
  sel.textContent = "";
  jobs.forEach(j => {
    const s = j.summary || {};
    const o = el("option", null,
      `${j.id.slice(0, 6)} · ${j.model_name} · ${s.layers || "?"}层`);
    o.value = j.id;
    sel.append(o);
  });
  if (cur) sel.value = cur;
  sel.style.display = "";
  return jobs;
}

async function rebuildPreview() {
  const id = state.job?.id;
  if (!id) return;
  const b = $("#btn-pv-build");
  if (b) b.disabled = true;
  $("#pv-sum").textContent = "正在生成预览…";
  try {
    await api(`/jobs/${id}/preview`, { method: "POST" });
    state.job = await api(`/jobs/${id}`);
    await renderPreview();
  } catch (e) {
    $("#pv-sum").textContent = "预览生成失败：" + e.message;
    if (b) b.disabled = false;
  }
}

let previewRequest = 0;
let previewMode = null;
function showJobPreview(job, layer = "") {
  const lite = previewMode ?? (matchMedia("(max-width:780px)").matches ||
    /Android/i.test(navigator.userAgent) || job.summary?.preview?.bin_bytes > 24*1024*1024);
  $("#pv-mode").textContent = lite ? "切到 3D" : "逐层模式";
  $("#pv-mode").onclick = () => {
    previewMode = !lite;
    showJobPreview(job, $("#pvframe").contentDocument?.documentElement.dataset.layer ?? layer);
  };
  $("#pvframe").src = `/viewer/${lite ? "layers.html" : ""}?job=${job.id}&layer=${layer}&t=${Date.now()}`;
}

async function renderPreview(skipJobList) {
  const request = ++previewRequest;
  if (!skipJobList) {
    $("#pv-mode").hidden = true;
    $("#btn-topprint").disabled = true;
  }
  clearTimeout(previewTimer);
  previewTimer = 0;
  if (!skipJobList) await loadRecentJobs();
  if (state.view !== "preview" || request !== previewRequest) return;
  if (!state.job?.id) {
    const sel = $("#pv-jobs");
    if (sel.value) {
      try { state.job = await api(`/jobs/${sel.value}`); } catch { /* ignore */ }
    }
  }
  const id = state.job?.id;
  if (!id) {
    $("#pv-job").textContent = "还没有任务";
    $("#pvframe").src = "about:blank";
    return;
  }
  $("#pv-job").textContent = id;
  // 预览状态可能在切片完成后再由后台补充，必须每次取最新 job，避免停在旧的
  // preview_status=off/pending 上。
  try {
    const job = await api(`/jobs/${id}`);
    if (state.view !== "preview" || request !== previewRequest || state.job?.id !== id) return;
    state.job = job;
  } catch (err) {
    if (request !== previewRequest || state.view !== "preview") return;
    $("#btn-topprint").disabled = true;
    $("#pv-sum").textContent = err.message;
    $("#pvframe").src = "about:blank";
    return;
  }
  const s = state.job.summary || {};
  const sendButton = $("#btn-topprint");
  const disabled = state.job.status !== "done";
  if (sendButton.disabled !== disabled) sendButton.disabled = disabled;
  const project = state.job.overrides?.__project;
  $("#pv-sum").textContent = [
    project?.plate ? `盘 ${project.plate}` : "",
    s.rearranged ? "已请求重排，请核对位置和数量" : "",
    s.layers ? `${s.layers} 层` : "",
    s.sliced_time ? fmtTime(s.sliced_time) : "",
    s.gcode_bytes ? fmtBytes(s.gcode_bytes) : "",
    s.preview?.segments ? `${(s.preview.segments / 1000).toFixed(0)}k 段` : "",
  ].filter(Boolean).join(" · ");
  const frame = $("#pvframe");
  const ready = !!(state.job.preview_url) && state.job.preview_status === "ready";
  const buildBtn = $("#btn-pv-build");
  if (buildBtn) {
    buildBtn.style.display = ready ? "none" : "";
    buildBtn.disabled = state.job.preview_status === "pending";
    buildBtn.textContent = state.job.preview_status === "pending" ? "预览生成中…" : "生成预览";
  }
  if (!ready) {
    if (frame.getAttribute("src") !== "about:blank") frame.src = "about:blank";
    if (state.job.preview_status === "pending") {
      $("#pv-sum").textContent += " · 预览生成中…";
    } else if (s.preview_error) {
      $("#pv-sum").textContent += " · " + s.preview_error;
    } else {
      $("#pv-sum").textContent += " · 还没有预览";
    }
  } else {
    // 加时间戳：重建预览/重新切片后不要让旧的 viewer 文档/预览索引命中缓存
    $("#pv-mode").hidden = false;
    showJobPreview(state.job);
  }
  // 切片完成与逐层预览的生成是两步：背景预览还在解析时先自动轮询，
  // 否则“预览生成中…”会一直停住，用户只能手动刷新。
  if (state.job.status === "queued" || state.job.status === "running" || state.job.preview_status === "pending") {
    previewTimer = setTimeout(() => {
      if (state.view !== "preview") return;
      renderPreview(true);
    }, 1200);
  }
  /* 「独立打开」：飞牛OS 等内嵌 WebView 里，iframe 内的 WebGL 画布
     可能渲染正确但合不上屏（画布能 readPixels 到内容，屏幕却是空的）。
     在独立窗口/新标签里打开可以绕开 iframe 合成路径。 */
  const openBtn = $("#btn-pv-open");
  if (openBtn) openBtn.style.display = ready ? "" : "none";
  if (openBtn && !openBtn._bound) {
    openBtn._bound = true;
    openBtn.addEventListener("click", () => {
      const j = (state.job && state.job.id) || state.jobId;
      const layer = $("#pvframe").contentDocument?.documentElement.dataset.layer ?? "";
      if (j) window.open(`/viewer/?job=${j}&layer=${layer}&t=${Date.now()}`, "_blank");
    });
  }
  const g = $("#pv-gcode");
  if (s.gcode_bytes) { g.href = `/jobs/${id}/gcode`; g.style.display = "inline"; }
  else g.style.display = "none";
}

// ---------------------------------------------------------------- 直接项目 / 叠色匹配

const PROJECT_LS = "orcaweb.project.v1";
let projectState = null;
let projectPollTimer = 0;

function projectBaseFilaments(meta) {
  return ((meta && meta.filaments) || []).filter(f => !f.mixed);
}
function projectMixedFilaments(meta) {
  return ((meta && meta.filaments) || []).filter(f => f.mixed);
}
function projectAmsAvailable() {
  return (state.amsSlots || []).filter(s => s && !s.empty);
}
function projectSlotByIndex(idx) {
  return (state.amsSlots || []).find(s => Number(s.index) === Number(idx));
}
function projectNormMat(v) {
  return String(v || "").toUpperCase().replace(/[\s_\-]/g, "");
}
function projectMatLike(a, b) {
  if (!a || !b) return false;
  return a === b || a.startsWith(b) || b.startsWith(a);
}
function projectHexRgb(hex) {
  const s = String(hex || "").replace("#", "");
  if (s.length < 6) return [128, 128, 128];
  return [parseInt(s.slice(0, 2), 16) || 0, parseInt(s.slice(2, 4), 16) || 0, parseInt(s.slice(4, 6), 16) || 0];
}
function projectRgbHex(rgb) {
  return "#" + rgb.map(x => Math.max(0, Math.min(255, Math.round(x))).toString(16).padStart(2, "0")).join("").toUpperCase();
}
function projectBlend(colours, weights) {
  let total = 0;
  const acc = [0, 0, 0];
  for (let i = 0; i < colours.length; i++) {
    const w = Math.max(0, Number(weights[i]) || 0);
    total += w;
    const c = projectHexRgb(colours[i]);
    acc[0] += c[0] * w; acc[1] += c[1] * w; acc[2] += c[2] * w;
  }
  if (total <= 0) return "#808080";
  return projectRgbHex(acc.map(x => x / total));
}
// ---------------------------------------------------------------- 单色模型颜色效果
// 未涂色且只实际使用一个基础色的 3MF，可以整个模型使用一个合成的虚拟混色槽：
//   mode=mix      固定比例混色（2 或 3 色）
//   mode=gradient 两色沿模型高度渐变
// 第一色永远是模型实际使用的源基础色（沿用基础色卡片的 AMS 映射），
// 其余颜色追加为合成物理色，再追加一个虚拟混色槽并重定向模型 extruder。
function projectEffectSupported(meta) {
  if (!meta) return false;
  if (meta.effect_supported === true) return true;
  if (meta.effect_supported === false) return false;
  return Number(meta.paint_count || 0) === 0
    && Number(meta.mixed_count || 0) === 0
    && Array.isArray(meta.used_extruders) && meta.used_extruders.length === 1;
}
function projectUsedExtruder(meta) {
  const u = meta && meta.used_extruders;
  return Array.isArray(u) && u.length === 1 ? Number(u[0]) : null;
}
function projectEffectBlank() {
  return { mode: "none", extra: [], ratios: [], gradient_start: 0.1, gradient_end: 0.9 };
}
function projectEffectDefault(meta, stored) {
  const e = projectEffectBlank();
  if (!projectEffectSupported(meta) || !stored || typeof stored !== "object") return e;
  e.mode = ["none", "mix", "gradient"].includes(stored.mode) ? stored.mode : "none";
  e.extra = (Array.isArray(stored.extra) ? stored.extra : [])
    .map(Number).filter(n => Number.isInteger(n) && n >= 0 && n <= 8);
  e.ratios = (Array.isArray(stored.ratios) ? stored.ratios : [])
    .map(Number).filter(n => Number.isFinite(n));
  e.gradient_start = Number.isFinite(Number(stored.gradient_start)) ? Number(stored.gradient_start) : 0.1;
  e.gradient_end = Number.isFinite(Number(stored.gradient_end)) ? Number(stored.gradient_end) : 0.9;
  return e;
}
function projectEffectPickExtra(effect, baseSlot) {
  const used = projectUsedExtruder(projectState.meta);
  const base = used == null ? null : projectBaseSlot(used);
  const baseMat = base ? projectNormMat(base.material) : "";
  const blocked = new Set((effect.extra || []).map(Number));
  if (baseSlot != null) blocked.add(Number(baseSlot));
  const avail = projectAmsAvailable().filter(s => !blocked.has(Number(s.index)));
  const same = avail.filter(s => projectMatLike(projectNormMat(s.material), baseMat));
  const pool = same.length ? same : avail;
  return pool.length ? Number(pool[0].index) : null;
}
function projectEffectEnsure(effect, meta) {
  const meta2 = meta || (projectState && projectState.meta);
  if (!effect) return;
  if (!projectEffectSupported(meta2)) { effect.mode = "none"; return; }
  if (effect.mode === "none") return;
  const used = projectUsedExtruder(meta2);
  const base = used == null ? null : projectBaseSlot(used);
  const baseSlot = base ? Number(base.index) : null;
  const limit = effect.mode === "gradient" ? 1 : 2;
  effect.extra = (effect.extra || []).map(Number)
    .filter(n => {
      if (!Number.isInteger(n) || n < 0 || n > 8 || n === baseSlot) return false;
      const s = projectSlotByIndex(n);
      return !!(s && !s.empty);
    });
  effect.extra = [...new Set(effect.extra)].slice(0, limit);
  // 补到至少 1 个额外色；优先同材料、未被占用且不是基础色槽位的 AMS 槽。
  while (effect.extra.length < 1) {
    const s = projectEffectPickExtra(effect, baseSlot);
    if (s == null || effect.extra.includes(s)) break;
    effect.extra.push(s);
  }
  if (effect.mode === "gradient") {
    effect.extra = effect.extra.slice(0, 1);
    effect.ratios = [0.5, 0.5];
  } else {
    const n = 1 + effect.extra.length;
    const sum = (effect.ratios || []).reduce((a, b) => a + Number(b || 0), 0);
    const ok = Array.isArray(effect.ratios) && effect.ratios.length === n
      && (effect.ratios || []).every(r => Number(r) > 0)
      && Math.abs(sum - 1) <= 0.02;
    if (!ok) effect.ratios = n === 2 ? [0.5, 0.5] : (n === 3 ? [0.5, 0.3, 0.2] : [1]);
  }
  if (!(Number(effect.gradient_start) > 0 && Number(effect.gradient_start) < 1)) effect.gradient_start = 0.1;
  if (!(Number(effect.gradient_end) > 0 && Number(effect.gradient_end) < 1)) effect.gradient_end = 0.9;
}
function projectEffectColors(effect) {
  const meta = projectState.meta;
  const used = projectUsedExtruder(meta);
  const out = [];
  if (used != null) out.push(projectBaseColor(used));
  for (const slot of (effect.extra || [])) {
    const s = projectSlotByIndex(slot);
    out.push((s && s.color) || "#808080");
  }
  return out;
}
function projectEffectGradientColor(effect, t) {
  const cols = projectEffectColors(effect);
  if (cols.length < 2) return cols[0] || "#808080";
  const a = Number(effect.gradient_start), b = Number(effect.gradient_end);
  const r1 = Math.max(0, Math.min(1, a + (b - a) * t));
  return projectBlend([cols[0], cols[1]], [r1, 1 - r1]);
}
function projectEffectFinalStyle(effect) {
  if (effect.mode === "gradient") {
    return `linear-gradient(to top, ${projectEffectGradientColor(effect, 0)}, ${projectEffectGradientColor(effect, 1)})`;
  }
  if (effect.mode === "mix") {
    const cols = projectEffectColors(effect);
    const ratios = (effect.ratios || []).slice(0, cols.length);
    return projectBlend(cols, ratios.length === cols.length ? ratios : cols.map(() => 1));
  }
  const cols = projectEffectColors(effect);
  return cols[0] || "#808080";
}
function projectEffectErrors(effect) {
  const errs = [];
  const meta = projectState && projectState.meta;
  if (!effect || effect.mode === "none") return errs;
  if (!projectEffectSupported(meta)) { errs.push("当前 3MF 不支持单色颜色效果"); return errs; }
  const used = projectUsedExtruder(meta);
  if (used == null) { errs.push("找不到模型实际使用的颜色"); return errs; }
  const base = projectBaseSlot(used);
  if (!base) { errs.push(`实际使用的基础色 ${used} 尚未映射 AMS`); return errs; }
  const extras = (effect.extra || []).map(Number);
  const want = effect.mode === "gradient" ? 1 : null;
  if (effect.mode === "gradient" && extras.length !== want) errs.push("渐变必须正好选择 2 种颜色");
  if (effect.mode === "mix" && (extras.length < 1 || extras.length > 2)) errs.push("混色必须选择 2 或 3 种颜色");
  if (new Set(extras).size !== extras.length) errs.push("额外颜色不能重复");
  if (extras.some(s => s === Number(base.index))) errs.push("额外颜色不能和基础色使用同一个 AMS 槽位");
  const mats = new Set();
  const slots = [base];
  for (const s of extras) {
    const slot = projectSlotByIndex(s);
    if (!slot || slot.empty) { errs.push(`AMS ${s} 号槽不可用`); continue; }
    mats.add(projectNormMat(slot.material));
    slots.push(slot);
  }
  if (mats.size > 1) errs.push("所有颜色必须是同一种材料");
  if (effect.mode === "mix") {
    const rs = (effect.ratios || []).map(Number);
    if (rs.length !== 1 + extras.length) errs.push("混色比例数量不对");
    else {
      const sum = rs.reduce((a, b) => a + Math.max(0, b || 0), 0);
      if (Math.abs(sum - 1) > 0.02) errs.push(`混色比例合计需 100%（当前 ${Math.round(sum * 100)}%）`);
      if (rs.some(r => !(r > 0))) errs.push("混色比例必须大于 0");
    }
  }
  if (effect.mode === "gradient") {
    const a = Number(effect.gradient_start), b = Number(effect.gradient_end);
    if (!(a > 0 && a < 1 && b > 0 && b < 1)) errs.push("渐变底部/顶部占比需在 1%~99%");
  }
  return errs;
}
function amsIdentity() {
  return Object.fromEntries(projectAmsAvailable().map(s => [s.index, {
    material:s.material || "", color:s.color || "", info:s.info || "", sub:s.sub || ""
  }]));
}

function projectLayout() {
  const {file, meta, plate} = projectState;
  const objects = meta.plates.find(p => p.id === plate)?.objects || [];
  const img = $("#project-image");
  img.hidden = true;
  img.onload = () => { img.hidden = false; };
  img.onerror = () => { $("#project-plate-hint").textContent = "原文件未附盘图"; };
  img.src = `/models/${encodeURIComponent(file)}/thumbnail/${plate}?v=${meta.revision}`;
  $("#project-plate-hint").textContent = `原盘 ${plate} · H3C 0.4 mm`;
  $("#project-objects").textContent = objects.slice(0,5).map(o=>o.name).join(" · ")
    + (objects.length > 5 ? ` 等 ${objects.length} 个对象` : "");
  const hints = {
    auto: "先使用切片器默认布局。找不到可打印对象时，只对当前盘重排重试一次。",
    preserve: "保持文件坐标，越界时停止切片。",
    rearrange: "图为原盘，重排后请核对位置和数量。"
  };
  $("#project-layout-note").textContent = hints[$("#project-arrange").value];
}

function projectControls() {
  const {process, defaults, controls} = projectState.meta;
  const useFile = $("#project-source").value === "file";
  const source = useFile ? process.values : {};
  const box = $("#project-controls");
  box.replaceChildren();
  $("#project-import").textContent = (useFile
    ? `${process.name || "原文件"} · 导入 ${Object.keys(source).length} 项。` +
      (process.skipped.length ? "超范围或不支持，沿用本机值：" + process.skipped.join("、") + "。" : "")
    : "使用本机预设。") + "机型和温度由 H3C 与 AMS 决定。对象独立设置可能覆盖全局值。";
  for (const [key,[title,min,max,integer]] of Object.entries(controls)) {
    const label = el("label", null, title + (key in source ? " · 文件" : " · 本机"));
    const toggle = key === "enable_support";
    const input = el(toggle ? "select" : "input");
    if (toggle) input.append(new Option("关闭","0"),new Option("开启","1"));
    else Object.assign(input,{type:"number", min, max, step:integer ? "1" : "any",
      required:true, inputMode:integer ? "numeric" : "decimal"});
    input.value = String(source[key] ?? defaults[key]).replace("%","");
    input.dataset.key = key;
    input.dataset.original = input.value;
    label.append(input);
    box.append(label);
  }
}

// Search two compatible physical colours in 5% steps. A suggestion is opt-in.
function nearestMix(f, first) {
  const target = projectHexRgb(f.color);
  const distance = color => projectHexRgb(color).reduce((sum,v,i)=>sum+(target[i]-v)**2,0);
  let best = null, score = distance(first.color);
  for (const other of projectAmsAvailable()) {
    if (first.index === other.index || !other.color || first.material !== other.material) continue;
    for (let i=1;i<20;i++) {
      const color = projectBlend([first.color,other.color],[i,20-i]);
      const d = distance(color);
      if (d < score) {
        best = {second:other.index,ratio:i/20,gradient:false,end:.9};
        score = d;
      }
    }
  }
  return best;
}

function regionControls(card,f,first) {
  const {regions,meta,plan} = projectState;
  if (!first || meta.mixed_count) return;
  const suggestion = first.color && nearestMix(f,first);
  const single = projectEffectSupported(meta);
  if (single && projectUsedExtruder(meta) !== f.index) return;
  if (suggestion) {
    const b = el("button",null,`近似原色 · 加入 AMS ${suggestion.second} × ${Math.round(100-suggestion.ratio*100)}%`);
    b.onclick = () => {
      if (single) plan.effect = {...projectEffectBlank(),mode:"mix",extra:[suggestion.second],
        ratios:[suggestion.ratio,1-suggestion.ratio]};
      else regions[f.index] = suggestion;
      projectSave();
      renderProjectBody();
      projectUpdateLegend();
    };
    card.append(b);
  }
  if (single) return;
  const others = projectAmsAvailable().filter(s => s.index !== first.index && first.material === s.material);
  if (!others.length) return;
  const r = regions[f.index];
  const row = el("div","proj-row");
  const mode = el("select");
  mode.setAttribute("aria-label","区域配色");
  mode.append(new Option("实色","solid"),new Option("混色","mix"),new Option("高度渐变","gradient"));
  mode.value = !r ? "solid" : r.gradient ? "gradient" : "mix";
  mode.onchange = () => {
    if (mode.value === "solid") delete regions[f.index];
    else regions[f.index] = {second:r?.second ?? others[0].index,
      ratio:mode.value==="mix" ? .5 : .1,gradient:mode.value==="gradient",end:.9};
    projectSave();
    renderProjectBody();
    projectUpdateLegend();
  };
  row.append(mode);
  card.append(row);
  if (!r) return;
  const sel = el("select");
  sel.setAttribute("aria-label","第二色");
  for (const s of others) sel.append(new Option(`AMS ${s.index} · ${s.color}`,s.index));
  sel.value = r.second;
  sel.onchange = () => { r.second = Number(sel.value); projectSave(); renderProjectBody(); projectUpdateLegend(); };
  row.append(sel);
  const bar = el("div","proj-grad");
  const blend = a => projectBlend([first.color,projectSlotByIndex(r.second)?.color],[a,1-a]);
  function paint() {
    bar.style.background = r.gradient ? `linear-gradient(to right,${blend(r.ratio)},${blend(r.end)})` : blend(r.ratio);
  }
  for (const key of r.gradient ? ["ratio","end"] : ["ratio"]) {
    const line = el("div","proj-row");
    const input = el("input");
    Object.assign(input,{type:"range",min:1,max:99,value:Math.round(r[key]*100)});
    const label = el("label");
    input.oninput = () => {
      r[key] = Number(input.value)/100;
      label.textContent = (r.gradient ? key==="end" ? "顶部" : "底部" : "") + ` AMS ${first.index} 占 ${input.value}%`;
      paint();
    };
    input.onchange = projectSave;
    input.oninput();
    line.append(label,input);
    card.append(line);
  }
  card.append(bar);
}

function projectAutoBases(meta) {
  const slots = projectAmsAvailable();
  const used = new Set();
  const out = [];
  // Reserve exact matches before assigning an approximate colour to a scarce slot.
  const bases = projectBaseFilaments(meta);
  const exact = f => slots.some(s => s.color && s.color.toUpperCase() === f.color.toUpperCase()
    && projectNormMat(s.material) === projectNormMat(f.type));
  for (const f of [...bases].sort((a,b)=>Number(exact(b))-Number(exact(a)))) {
    const same = slots.filter(s => !f.type || projectNormMat(f.type) === projectNormMat(s.material));
    const unused = same.filter(s => !used.has(Number(s.index)));
    const pool = unused.length ? unused : same;
    let best = null, bestD = Infinity;
    const want = projectHexRgb(f.color);
    for (const s of pool) {
      const got = projectHexRgb(s.color);
      const d = !s.color ? 1e6 : (want[0] - got[0]) ** 2 + (want[1] - got[1]) ** 2 + (want[2] - got[2]) ** 2;
      if (d < bestD) { bestD = d; best = s; }
    }
    if (best) {
      used.add(Number(best.index));
      out.push({ index: f.index, ams: Number(best.index) });
    } else {
      out.push({ index: f.index, ams: null });
    }
  }
  return out.sort((a,b)=>a.index-b.index);
}
function projectPadMix(f) {
  const components = (f.components || []).slice(0, 3);
  const ratios = (f.ratios || []).slice(0, 3);
  while (components.length < 3) components.push(0);
  while (ratios.length < 3) ratios.push(0);
  return {
    index: f.index,
    components,
    ratios,
    gradient: !!f.gradient,
    gradient_start: Number.isFinite(Number(f.gradient_start)) ? Number(f.gradient_start) : 0.1,
    gradient_end: Number.isFinite(Number(f.gradient_end)) ? Number(f.gradient_end) : 0.9,
  };
}
function projectDefaultPlan(meta, stored) {
  const bases = projectBaseFilaments(meta);
  const storedBase = new Map(((stored && stored.base) || []).map(b => [Number(b.index), b.ams]));
  const storedOk = bases.length > 0 && bases.every(f => {
    const s = projectSlotByIndex(storedBase.get(Number(f.index)));
    return storedBase.get(Number(f.index)) != null && s && !s.empty;
  });
  const base = storedOk
    ? bases.map(f => ({ index: f.index, ams: Number(storedBase.get(Number(f.index))) }))
    : projectAutoBases(meta);
  const storedMix = new Map(((stored && stored.mixes) || []).map(m => [Number(m.index), m]));
  const mixes = projectMixedFilaments(meta).map(f => {
    const s = storedMix.get(Number(f.index));
    if (s && Array.isArray(s.components) && s.components.length) {
      const components = s.components.slice(0, 3).map(Number);
      const ratios = Array.isArray(s.ratios) ? s.ratios.slice(0, 3).map(Number) : [];
      while (components.length < 3) components.push(0);
      while (ratios.length < 3) ratios.push(0);
      const gc = components.filter(Number).length;
      return {
        index: f.index, components, ratios,
        gradient: !!s.gradient && gc === 2,
        gradient_start: Number.isFinite(Number(s.gradient_start)) ? Number(s.gradient_start) : 0.1,
        gradient_end: Number.isFinite(Number(s.gradient_end)) ? Number(s.gradient_end) : 0.9,
      };
    }
    return projectPadMix(f);
  });
  return {
    base, mixes,
    effect: projectEffectDefault(meta, stored && stored.effect),
    plate: Number(stored && stored.plate) || 0,
  };
}
function projectSave() {
  if (!projectState) return;
  try {
    const all = JSON.parse(localStorage.getItem(PROJECT_LS) || "{}");
    all[projectState.file] = {
      revision: projectState.meta.revision,
      ams: projectState.ams,
      regions: projectState.regions,
      plate: projectState.plate,
      base: projectState.plan.base.map(b => ({ index: b.index, ams: b.ams })),
      mixes: projectState.plan.mixes.map(m => ({
        index: m.index,
        components: m.components.slice(),
        ratios: m.ratios.slice(),
        gradient: !!m.gradient,
        gradient_start: m.gradient_start,
        gradient_end: m.gradient_end,
      })),
      effect: {
        mode: (projectState.plan.effect && projectState.plan.effect.mode) || "none",
        extra: (projectState.plan.effect && projectState.plan.effect.extra || []).slice(),
        ratios: (projectState.plan.effect && projectState.plan.effect.ratios || []).slice(),
        gradient_start: projectState.plan.effect ? projectState.plan.effect.gradient_start : 0.1,
        gradient_end: projectState.plan.effect ? projectState.plan.effect.gradient_end : 0.9,
      },
    };
    localStorage.setItem(PROJECT_LS, JSON.stringify(all));
  } catch { /* ignore */ }
}
function projectPlanForServer() {
  if (!projectState) return null;
  const base = projectState.plan.base.map(b => ({ index: b.index, ams: b.ams }));
  const mixes = projectState.plan.mixes.map(m => {
    const components = [], ratios = [];
    m.components.forEach((c, i) => {
      if (Number(c) > 0) { components.push(Number(c)); ratios.push(Number(m.ratios[i]) || 0); }
    });
    return {
      index: m.index, components, ratios,
      gradient: !!m.gradient,
      gradient_start: Number(m.gradient_start),
      gradient_end: Number(m.gradient_end),
    };
  });
  const e = projectState.plan.effect;
  const plan = { base, mixes, regions:projectState.regions, plate: projectState.plate };
  if (e && e.mode && e.mode !== "none") {
    plan.effect = {
      mode: e.mode,
      extra: (e.extra || []).slice(),
      ratios: (e.ratios || []).slice(),
      gradient_start: Number(e.gradient_start),
      gradient_end: Number(e.gradient_end),
    };
  }
  return plan;
}
function projectBaseSlot(modelIndex) {
  if (!projectState) return null;
  const b = projectState.plan.base.find(x => Number(x.index) === Number(modelIndex));
  if (!b || b.ams == null) return null;
  const s = projectSlotByIndex(b.ams);
  return s && !s.empty ? s : null;
}
function projectBaseColor(modelIndex) {
  const f = (projectState.meta.filaments || []).find(x => Number(x.index) === Number(modelIndex));
  const s = projectBaseSlot(modelIndex);
  return (s && s.color) || (f && f.color) || "#808080";
}
function projectMixEntries(mix) {
  const out = [];
  for (let i = 0; i < 3; i++) {
    const c = Number(mix.components[i]) || 0;
    if (c > 0) out.push({ i, c, r: Number(mix.ratios[i]) || 0 });
  }
  return out;
}
function projectMixColor(mix, t) {
  const entries = projectMixEntries(mix);
  if (entries.length < 2) return "#808080";
  let weights;
  if (mix.gradient && entries.length === 2) {
    const a = Math.max(0, Math.min(1, Number(mix.gradient_start) || 0));
    const b = Math.max(0, Math.min(1, Number(mix.gradient_end) || 1));
    const r1 = a + (b - a) * (t == null ? 0.5 : t);
    weights = [r1, 1 - r1];
  } else {
    const sum = entries.reduce((acc, e) => acc + Math.max(0, e.r), 0);
    weights = sum > 0 ? entries.map(e => Math.max(0, e.r) / sum)
      : entries.map(() => 1 / entries.length);
  }
  return projectBlend(entries.map(e => projectBaseColor(e.c)), weights);
}
function projectMixStyle(mix) {
  if (mix.gradient && projectMixEntries(mix).length === 2) {
    // bottom layer uses gradient_start, top layer gradient_end
    return `linear-gradient(to top, ${projectMixColor(mix, 0)}, ${projectMixColor(mix, 1)})`;
  }
  return projectMixColor(mix, 0.5);
}
function projectMixErrors(mix) {
  const errs = [];
  const entries = projectMixEntries(mix);
  const count = entries.length;
  if (count < 2 || count > 3) errs.push("必须选 2 或 3 个基础色");
  if (new Set(entries.map(e => e.c)).size !== count) errs.push("组件不能重复");
  entries.forEach(e => {
    if (!(projectState.meta.filaments || []).some(f => Number(f.index) === Number(e.c) && !f.mixed)) {
      errs.push(`组件 ${e.c} 不是基础色`);
    }
  });
  if (mix.gradient) {
    if (count !== 2) errs.push("Z 渐变只支持 2 个组件");
    const a = Number(mix.gradient_start), b = Number(mix.gradient_end);
    if (!(a > 0 && a < 1 && b > 0 && b < 1)) errs.push("渐变起点/终点需在 1%~99%");
  } else {
    const sum = entries.reduce((acc, e) => acc + Math.max(0, e.r), 0);
    if (Math.abs(sum - 1) > 0.02) errs.push(`比例合计需 100%（当前 ${Math.round(sum * 100)}%）`);
  }
  const mats = new Set();
  let missing = false;
  for (const e of entries) {
    const s = projectBaseSlot(e.c);
    if (!s) { missing = true; continue; }
    mats.add(projectNormMat(s.material));
  }
  if (!missing && new Set(entries.map(e=>projectBaseSlot(e.c).index)).size !== count)
    errs.push("组件不能使用同一个 AMS 槽");
  if (!mix.gradient && entries.some(e=>!(e.r>0))) errs.push("混色比例必须大于 0");
  if (missing) errs.push("组件里有基础色未映射 AMS");
  if (mats.size > 1) errs.push("组件材料不一致（混合要求同材料）");
  return errs;
}
function projectSetMsg(text, err) {
  const n = $("#project-msg");
  if (!n) return;
  n.textContent = text || "";
  n.className = "hint" + (err ? " proj-warn" : "");
}
function projectUpdateLegend() {
  const box = $("#project-legend");
  if (!box || !projectState) return;
  box.textContent = "";
  for (const b of projectState.plan.base) {
    const f = (projectState.meta.filaments || []).find(x => Number(x.index) === Number(b.index));
    const s = projectBaseSlot(b.index);
    const chip = el("span", "proj-chip");
    const sw = el("i", "proj-swatch");
    sw.style.background = (s && s.color) || (f && f.color) || "#808080";
    const recipe = projectState.regions[b.index];
    chip.append(sw, el("span", null,
      `基础 ${b.index}${s ? " → AMS " + s.index : " → 未映射"}` +
      (recipe ? " + " + recipe.second + (recipe.gradient ? " 渐变" : " 混色") : "")));
    box.append(chip);
  }
  const eff = projectState.plan.effect;
  if (projectEffectSupported(projectState.meta) && eff && eff.mode !== "none") {
    const chip = el("span", "proj-chip");
    const sw = el("i", "proj-swatch");
    sw.style.background = projectEffectFinalStyle(eff);
    chip.append(sw, el("span", null,
      eff.mode === "gradient" ? "颜色效果 · 渐变" : "颜色效果 · 混色"));
    box.append(chip);
  }
}
function projectUpdateMixCard(card, mix) {
  const sw = card.querySelector(".proj-mix-preview");
  if (sw) sw.style.background = projectMixStyle(mix);
  const grad = card.querySelector(".proj-grad");
  if (grad) {
    grad.style.display = mix.gradient ? "block" : "none";
    grad.style.background = projectMixStyle(mix);
  }
  const txt = card.querySelector(".proj-mix-text");
  if (txt) {
    const entries = projectMixEntries(mix);
    if (!entries.length) txt.textContent = "—";
    else if (mix.gradient && entries.length === 2) txt.textContent =
      `≈ 底 ${projectMixColor(mix, 0)} → 顶 ${projectMixColor(mix, 1)}（近似）`;
    else txt.textContent = `≈ ${projectMixColor(mix, 0.5)}（近似）`;
  }
  const warn = card.querySelector(".proj-mix-warn");
  if (warn) {
    const errs = projectMixErrors(mix);
    warn.textContent = errs.join("；");
    warn.className = "hint" + (errs.length ? " proj-warn" : "");
  }
}
function projectBaseOptions(sel, current) {
  sel.textContent = "";
  const blank = el("option", null, "— 不用第3色 —");
  blank.value = "0";
  if (current === 0) sel.append(blank);
  for (const f of projectBaseFilaments(projectState.meta)) {
    const o = el("option", null,
      `基础 ${f.index} · ${f.type || "?"} · ${f.color}` +
      (() => { const s = projectBaseSlot(f.index); return s ? ` → AMS ${s.index} ${s.color}` : "（未映射）"; })());
    o.value = String(f.index);
    sel.append(o);
  }
  sel.value = String(current || 0);
}
function projectEffectSetMode(mode) {
  const e = projectState && projectState.plan.effect;
  if (!e) return;
  e.mode = mode;
  if (mode === "gradient") e.extra = (e.extra || []).slice(0, 1);
  projectEffectEnsure(e, projectState.meta);
  projectSave();
  renderProjectBody();
  projectUpdateLegend();
}
function projectEffectSetExtra(i, slot) {
  const e = projectState && projectState.plan.effect;
  if (!e) return;
  e.extra[i] = Number(slot);
  projectEffectEnsure(e, projectState.meta);
  projectSave();
  renderProjectBody();
  projectUpdateLegend();
}
function projectEffectAddThird() {
  const e = projectState && projectState.plan.effect;
  if (!e || e.mode !== "mix" || e.extra.length >= 2) return;
  const used = projectUsedExtruder(projectState.meta);
  const base = used == null ? null : projectBaseSlot(used);
  const s = projectEffectPickExtra(e, base ? Number(base.index) : null);
  if (s == null) { toast("没有可用的 AMS 槽位加第 3 色", true); return; }
  e.extra.push(s);
  projectEffectEnsure(e, projectState.meta);
  projectSave();
  renderProjectBody();
  projectUpdateLegend();
}
function projectEffectRemoveThird() {
  const e = projectState && projectState.plan.effect;
  if (!e || e.extra.length < 2) return;
  e.extra = e.extra.slice(0, 1);
  projectEffectEnsure(e, projectState.meta);
  projectSave();
  renderProjectBody();
  projectUpdateLegend();
}
function projectEffectSetRatio(i, pct) {
  const e = projectState && projectState.plan.effect;
  if (!e) return;
  const n = (e.ratios || []).length;
  const v = Math.max(0.01, Math.min(0.99, (Number(pct) || 0) / 100));
  if (n === 2) {
    e.ratios = i === 0 ? [v, 1 - v] : [1 - v, v];
  } else if (n === 3) {
    const others = [0, 1, 2].filter(j => j !== i);
    const rest = 1 - v;
    const oldSum = others.reduce((s, j) => s + (Number(e.ratios[j]) || 0), 0);
    const weights = others.map(j => oldSum > 0 ? (Number(e.ratios[j]) || 0) / oldSum : 1 / others.length);
    const next = [...e.ratios];
    next[i] = v;
    others.forEach((j, k) => { next[j] = rest * weights[k]; });
    const clamped = next.map(x => Math.max(0.01, x));
    const sum = clamped.reduce((a, b) => a + b, 0);
    e.ratios = clamped.map(x => x / sum);
  }
  projectEffectEnsure(e, projectState.meta);
  projectSave();
  renderProjectBody();
  projectUpdateLegend();
}
function projectEffectSetGradient(which, pct) {
  const e = projectState && projectState.plan.effect;
  if (!e) return;
  const v = Math.max(0.01, Math.min(0.99, (Number(pct) || 0) / 100));
  if (which === "start") e.gradient_start = v; else e.gradient_end = v;
  projectEffectEnsure(e, projectState.meta);
  projectSave();
  renderProjectBody();
  projectUpdateLegend();
}
function projectEffectMixColor(effect) {
  const cols = projectEffectColors(effect);
  const ratios = (effect.ratios || []).slice(0, cols.length);
  return projectBlend(cols, ratios.length === cols.length ? ratios : cols.map(() => 1));
}
function projectBindEffectDrag(handle, track, onMove, onEnd) {
  handle.addEventListener("pointerdown", (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    const rect = track.getBoundingClientRect();
    if (!rect.width) return;
    const move = (e) => {
      const x = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
      onMove(x);
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      if (onEnd) onEnd();
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  });
}
function projectEffectSetMixBoundary(effect, boundary, x) {
  const min = 0.01;
  if ((effect.ratios || []).length === 2) {
    const a = Math.max(min, Math.min(1 - min, x));
    effect.ratios = [a, 1 - a];
    return;
  }
  if ((effect.ratios || []).length === 3) {
    let b0 = effect.ratios[0];
    let b1 = effect.ratios[0] + effect.ratios[1];
    if (boundary === 0) {
      b0 = Math.max(min, Math.min(b1 - min, x));
    } else {
      b1 = Math.max(b0 + min, Math.min(1 - min, x));
    }
    effect.ratios = [b0, b1 - b0, 1 - b1];
  }
}
function projectEffectSync(card, effect, opts) {
  opts = opts || {};
  const cols = projectEffectColors(effect);
  const preview = card.querySelector("[data-eff-preview]");
  if (preview) preview.style.background = projectEffectFinalStyle(effect);
  const summary = card.querySelector("[data-eff-summary]");
  if (summary) {
    if (effect.mode === "mix") summary.textContent = `≈ ${projectEffectMixColor(effect)}`;
    else if (effect.mode === "gradient") {
      summary.textContent = `底 ≈ ${projectEffectGradientColor(effect, 0)} → 顶 ≈ ${projectEffectGradientColor(effect, 1)}`;
    } else summary.textContent = cols[0] ? `基础色 ${cols[0]}` : "未映射颜色";
  }
  const err = card.querySelector("[data-eff-error]");
  if (err) {
    const es = projectEffectErrors(effect);
    err.textContent = es.join("；");
    err.className = "hint eff-error" + (es.length ? " proj-warn" : "");
  }
  if (effect.mode === "mix") {
    const segs = [...card.querySelectorAll("[data-eff-seg]")];
    let cum = 0;
    segs.forEach((seg, i) => {
      const r = Number(effect.ratios[i] || 0);
      seg.style.left = (cum * 100) + "%";
      seg.style.width = (r * 100) + "%";
      seg.style.background = cols[i] || "#808080";
      cum += r;
    });
    const handles = [...card.querySelectorAll("[data-eff-handle]")];
    let acc = 0;
    handles.forEach((h, i) => {
      acc += Number(effect.ratios[i] || 0);
      h.style.left = (acc * 100) + "%";
    });
    card.querySelectorAll("[data-eff-ratio]").forEach(inp => {
      if (document.activeElement === inp) return;
      const i = Number(inp.dataset.effRatio);
      inp.value = String(Math.round(Number(effect.ratios[i] || 0) * 100));
    });
  }
  if (effect.mode === "gradient") {
    const map = card.querySelector("[data-eff-grad-map]");
    if (map) map.style.background = cols.length >= 2
      ? `linear-gradient(to right, ${cols[1]}, ${cols[0]})` : (cols[0] || "#808080");
    card.querySelectorAll("[data-eff-grad-handle]").forEach(h => {
      const w = h.dataset.effGradHandle;
      const v = w === "start" ? effect.gradient_start : effect.gradient_end;
      h.style.left = (Math.max(0, Math.min(1, Number(v) || 0)) * 100) + "%";
      h.title = w === "start" ? "拖动调整底部第一色占比" : "拖动调整顶部第一色占比";
    });
    card.querySelectorAll("[data-eff-grad-val]").forEach(inp => {
      if (document.activeElement === inp) return;
      const w = inp.dataset.effGradVal;
      const v = w === "start" ? effect.gradient_start : effect.gradient_end;
      inp.value = String(Math.round(Number(v || 0) * 100));
    });
  }
}
function projectEffectFillExtraSelect(sel, current, effect, idx) {
  sel.textContent = "";
  const used = projectUsedExtruder(projectState.meta);
  const base = used == null ? null : projectBaseSlot(used);
  const blocked = new Set();
  if (base) blocked.add(Number(base.index));
  (effect.extra || []).forEach((s, j) => { if (j !== idx) blocked.add(Number(s)); });
  const opts = projectAmsAvailable().filter(s => !blocked.has(Number(s.index)));
  if (!opts.some(s => Number(s.index) === Number(current))) {
    const o = el("option", null, current == null ? "— 无可用的 AMS 槽 —" : `${current} 号（当前不可用）`);
    o.value = current == null ? "" : String(current);
    o.disabled = true;
    sel.append(o);
  }
  for (const s of opts) {
    const o = el("option", null,
      `${s.index} 号 · ${amsMatLabel(s)}` + (s.remain != null ? ` · 剩 ${s.remain}%` : "") + ` · ${s.color || ""}`);
    o.value = String(s.index);
    sel.append(o);
  }
  sel.value = current == null ? "" : String(current);
}
function projectRenderEffect() {
  const meta = projectState.meta;
  const effect = projectState.plan.effect;
  projectEffectEnsure(effect, meta);
  const used = projectUsedExtruder(meta);
  const base = used == null ? null : projectBaseSlot(used);
  const card = el("div", "proj-card proj-effect");
  const head = el("div", "proj-card-head");
  head.append(el("span", "nm", "颜色效果"), el("span", "idx", "单色未涂色模型"));
  const modes = el("div", "seg eff-modes");
  [["none", "单色"], ["mix", "混色"], ["gradient", "渐变色"]].forEach(([id, label]) => {
    const b = el("button", effect.mode === id ? "on" : "", label);
    b.type = "button";
    b.dataset.effMode = id;
    b.onclick = () => projectEffectSetMode(id);
    modes.append(b);
  });
  head.append(modes);
  card.append(head);

  const pv = el("div", "eff-preview-box");
  const preview = el("div", "eff-preview");
  preview.dataset.effPreview = "";
  const pvText = el("div", "eff-preview-text");
  pvText.append(el("b", null, "最终生效颜色"), el("span", "hint", "近似预览"));
  const summary = el("div", "hint eff-summary");
  summary.dataset.effSummary = "";
  pvText.append(summary);
  pv.append(preview, pvText);
  card.append(pv);

  const rows = el("div", "eff-colors");
  const addColorRow = (idx, theColor, label) => {
    const row = el("div", "eff-color-row");
    const sw = el("i", "proj-swatch");
    sw.style.background = theColor || "#808080";
    row.append(sw, el("span", "nm", label));
    if (idx === 0) {
      row.append(el("span", "hint", base ? `→ AMS ${base.index}` : "→ 未映射"));
    } else {
      const sel = document.createElement("select");
      projectEffectFillExtraSelect(sel, effect.extra[idx - 1], effect, idx - 1);
      sel.onchange = () => projectEffectSetExtra(idx - 1, sel.value);
      row.append(sel);
      if (effect.mode === "mix" && idx === 2) {
        const rm = el("button", "ghost", "去掉第3色");
        rm.type = "button";
        rm.onclick = () => projectEffectRemoveThird();
        row.append(rm);
      }
    }
    if (effect.mode === "mix") {
      const inp = document.createElement("input");
      inp.type = "number";
      inp.min = "1"; inp.max = "99"; inp.step = "1";
      inp.className = "eff-ratio";
      inp.dataset.effRatio = String(idx);
      inp.value = String(Math.round(Number(effect.ratios[idx] || 0) * 100));
      inp.onchange = () => projectEffectSetRatio(idx, inp.value);
      row.append(inp, el("span", "hint", "%"));
    }
    rows.append(row);
  };
  const baseColor = used == null ? "#808080" : projectBaseColor(used);
  addColorRow(0, baseColor, `色1 · 基础 ${used == null ? "?" : used}`);
  if (effect.mode !== "none") {
    effect.extra.forEach((slot, i) => {
      const s = projectSlotByIndex(slot);
      addColorRow(i + 1, (s && s.color) || "#808080", `色${i + 2}`);
    });
  }
  if (effect.mode === "mix" && effect.extra.length === 1) {
    const add = el("button", "ghost", "＋ 加第 3 色");
    add.type = "button";
    add.onclick = () => projectEffectAddThird();
    rows.append(add);
  }
  card.append(rows);

  if (effect.mode === "mix") {
    const wrap = el("div", "eff-map-wrap");
    const track = el("div", "eff-track");
    const n = Math.max(1, (effect.ratios || []).length);
    for (let i = 0; i < n; i++) {
      const seg = el("i", "eff-seg");
      seg.dataset.effSeg = String(i);
      track.append(seg);
    }
    for (let i = 0; i < n - 1; i++) {
      const h = el("span", "eff-handle");
      h.dataset.effHandle = String(i);
      h.title = "拖动调整混色比例";
      track.append(h);
      projectBindEffectDrag(h, track, (x) => {
        projectEffectSetMixBoundary(effect, i, x);
        projectEffectSync(card, effect, { drag: true });
      }, () => { projectSave(); projectUpdateLegend(); });
    }
    wrap.append(track, el("div", "hint", "拖动色段分界点调整比例；右侧百分比可精确输入"));
    card.append(wrap);
  } else if (effect.mode === "gradient") {
    const wrap = el("div", "eff-map-wrap");
    const track = el("div", "eff-track eff-grad-track");
    track.dataset.effGradMap = "";
    const colors = projectEffectColors(effect);
    track.style.background = colors.length >= 2
      ? `linear-gradient(to right, ${colors[1]}, ${colors[0]})` : (colors[0] || "#808080");
    for (const [id, label] of [["start", "底部"], ["end", "顶部"]]) {
      const h = el("span", "eff-handle");
      h.dataset.effGradHandle = id;
      h.title = "拖动调整" + label + "第一色占比";
      track.append(h);
      projectBindEffectDrag(h, track, (x) => {
        const v = Math.max(0.01, Math.min(0.99, x));
        if (id === "start") effect.gradient_start = v; else effect.gradient_end = v;
        projectEffectSync(card, effect, { drag: true });
      }, () => { projectSave(); projectUpdateLegend(); });
    }
    wrap.append(track, el("div", "hint", "横轴 = 第一色占比（左 0% → 右 100%）；拖动两个标记点调整底部/顶部"));
    const vals = el("div", "eff-color-row eff-grad-vals");
    vals.append(el("span", "hint", "底部第1色"));
    const a = document.createElement("input");
    a.type = "number"; a.min = "1"; a.max = "99"; a.step = "1"; a.className = "eff-ratio";
    a.dataset.effGradVal = "start";
    a.value = String(Math.round((Number(effect.gradient_start) || 0.1) * 100));
    a.onchange = () => projectEffectSetGradient("start", a.value);
    vals.append(a, el("span", "hint", "% · 顶部第1色"));
    const b = document.createElement("input");
    b.type = "number"; b.min = "1"; b.max = "99"; b.step = "1"; b.className = "eff-ratio";
    b.dataset.effGradVal = "end";
    b.value = String(Math.round((Number(effect.gradient_end) || 0.9) * 100));
    b.onchange = () => projectEffectSetGradient("end", b.value);
    vals.append(b, el("span", "hint", "%"));
    wrap.append(vals);
    card.append(wrap);
  }

  const err = el("div", "hint eff-error");
  err.dataset.effError = "";
  card.append(err);
  card.append(el("div", "hint",
    effect.mode === "mix"
      ? "混色会为整个模型新建一个虚拟混色槽，按比例逐层混合；最终效果为近似预览。"
      : effect.mode === "gradient"
        ? "渐变只支持两色，沿模型高度变化；底部/顶部表示第一色的占比，最终效果为近似预览。"
        : "当前保持单色。选择「混色」或「渐变色」后，整个模型使用颜色效果。"));
  projectEffectSync(card, effect);
  return card;
}

function renderProjectBody() {
  const box = $("#project-body");
  if (!box || !projectState) return;
  box.textContent = "";
  const meta = projectState.meta;
  const plan = projectState.plan;

  const grid = el("div", "proj-grid");

  const baseCol = el("div", "proj-col");
  baseCol.append(el("h4", null, `基础色（${projectBaseFilaments(meta).length}）`));
  const baseStack = el("div", "proj-stack");
  for (const f of projectBaseFilaments(meta)) {
    const b = plan.base.find(x => Number(x.index) === Number(f.index)) || { index: f.index, ams: null };
    const card = el("div", "proj-card");
    const head = el("div", "proj-card-head");
    const sw = el("i", "proj-swatch");
    sw.style.background = projectBaseColor(f.index);
    head.append(sw, el("span", "nm", `基础 ${f.index}`),
      el("span", "idx", `模型槽 #${f.index} · 原色 ${f.color || "?"}`));
    if (projectEffectSupported(meta) && projectUsedExtruder(meta) === Number(f.index)) {
      head.append(el("span", "badge ok", "模型实际使用"));
    }
    const row = el("div", "proj-row");
    row.append(el("label", null, "AMS"));
    const sel = document.createElement("select");
    sel.append(el("option", null, "— 未映射 —"));
    sel.options[0].value = "";
    for (const s of projectAmsAvailable()) {
      const o = el("option", null, `${s.index} 号 · ${amsMatLabel(s)} · 剩 ${s.remain == null ? "?" : s.remain}% · ${s.color || ""}`);
      o.value = String(s.index);
      sel.append(o);
    }
    sel.value = b.ams == null ? "" : String(b.ams);
    row.append(sel);
    const mappedSlot = b.ams == null ? null : projectSlotByIndex(b.ams);
    const info = el("div", "hint",
      b.ams == null ? "还没映射 AMS；叠色组件引用它时会报错" :
        `来源 ${f.color} / ${f.type || "?"} → AMS ${b.ams} ${projectBaseColor(f.index)}` +
        (mappedSlot && mappedSlot.remain != null && Number(mappedSlot.remain) === 0 ? " · ⚠ 剩余 0%" : ""));
    sel.onchange = () => {
      delete projectState.regions[f.index];
      b.ams = sel.value === "" ? null : Number(sel.value);
      // 基础色换了 AMS 槽后，颜色效果的额外色不能撞槽。
      projectEffectEnsure(projectState.plan.effect, meta);
      projectSave();
      renderProjectBody();
      projectUpdateLegend();
    };
    const original = el("i","proj-swatch");
    original.style.background = f.color;
    head.append(original);
    if (mappedSlot && plan.base.some(other=>other !== b && other.ams === b.ams)) {
      info.textContent += " · 多个原色共用此槽";
      info.style.color = "var(--warn)";
    }
    card.append(head, row, info);
    regionControls(card,f,mappedSlot);
    baseStack.append(card);
  }
  baseCol.append(baseStack);

  const mixCol = el("div", "proj-col");
  mixCol.append(el("h4", null, `叠色（${projectMixedFilaments(meta).length}）`));
  const mixStack = el("div", "proj-stack");
  for (const f of projectMixedFilaments(meta)) {
    const mix = plan.mixes.find(x => Number(x.index) === Number(f.index)) || projectPadMix(f);
    const card = el("div", "proj-card proj-mix");
    const head = el("div", "proj-card-head");
    const sw = el("i", "proj-swatch lg proj-mix-preview");
    const tgt = el("i", "proj-swatch");
    tgt.style.background = f.color || "#808080";
    tgt.title = "模型原色";
    head.append(sw, el("span", "nm", `叠色 ${f.index}`),
      el("span", "idx", `模型槽 #${f.index} · 原色`), tgt);
    card.append(head);
    const entries = projectMixEntries(mix);
    for (let i = 0; i < 3; i++) {
      if (mix.gradient && i === 2) continue;
      const row = el("div", "proj-row");
      row.append(el("label", null, `色${i + 1}`));
      const sel = document.createElement("select");
      projectBaseOptions(sel, Number(mix.components[i]) || 0);
      if (!mix.gradient && i === 2) {
        // ensure the optional third option is always available even for a 2-colour source
        const cur = Number(mix.components[i]) || 0;
        if (![...sel.options].some(o => Number(o.value) === cur)) {
          const o = el("option", null, "— 不用第3色 —"); o.value = "0"; sel.append(o);
        }
      }
      row.append(sel);
      if (!mix.gradient && Number(mix.components[i]) > 0) {
        const inp = document.createElement("input");
        inp.type = "number"; inp.min = "0"; inp.max = "100"; inp.step = "1";
        inp.value = String(Math.round((Number(mix.ratios[i]) || 0) * 100));
        inp.oninput = () => {
          mix.ratios[i] = Math.max(0, Math.min(100, Number(inp.value) || 0)) / 100;
          projectSave();
          projectUpdateMixCard(card, mix);
        };
        row.append(inp, el("span", null, "%"));
      }
      sel.onchange = () => {
        const val = Number(sel.value) || 0;
        const old = Number(mix.components[i]) || 0;
        mix.components[i] = val;
        if (!val) mix.ratios[i] = 0;
        if (i === 2 && val > 0 && !old) {
          const sum = (Number(mix.ratios[0]) || 0) + (Number(mix.ratios[1]) || 0);
          mix.ratios[2] = Math.max(0, 1 - sum);
        }
        if (val === 0) mix.ratios[i] = 0;
        projectSave();
        renderProjectBody();
      };
      card.append(row);
    }
    const gradRow = el("div", "proj-row");
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.checked = !!mix.gradient;
    cb.disabled = entries.length !== 2;
    cb.onchange = () => {
      mix.gradient = cb.checked;
      if (mix.gradient) {
        // only 2 components can be active
        mix.components[2] = 0; mix.ratios[2] = 0;
      }
      projectSave();
      renderProjectBody();
    };
    gradRow.append(cb, el("label", null, "Z 渐变（仅 2 色）"));
    if (entries.length !== 2) gradRow.append(el("span", "hint", "先选好 2 个组件"));
    card.append(gradRow);
    if (mix.gradient) {
      const grow = el("div", "proj-row");
      grow.append(el("label", null, "起点 %"));
      const a = document.createElement("input");
      a.type = "number"; a.min = "1"; a.max = "99"; a.step = "1";
      a.value = String(Math.round((Number(mix.gradient_start) || 0) * 100));
      a.oninput = () => {
        mix.gradient_start = Math.max(0.01, Math.min(0.99, (Number(a.value) || 1) / 100));
        projectSave();
        projectUpdateMixCard(card, mix);
      };
      grow.append(a, el("label", null, "终点 %"));
      const b = document.createElement("input");
      b.type = "number"; b.min = "1"; b.max = "99"; b.step = "1";
      b.value = String(Math.round((Number(mix.gradient_end) || 0) * 100));
      b.oninput = () => {
        mix.gradient_end = Math.max(0.01, Math.min(0.99, (Number(b.value) || 1) / 100));
        projectSave();
        projectUpdateMixCard(card, mix);
      };
      grow.append(b);
      card.append(grow);
      card.append(el("div", "hint", "沿物体高度渐变；起点/终点是第一色的占比（近似预览）"));
      const strip = el("div", "proj-grad");
      card.append(strip);
    }
    card.append(el("div", "hint proj-mix-text"));
    card.append(el("div", "hint proj-mix-warn"));
    projectUpdateMixCard(card, mix);
    mixStack.append(card);
  }
  mixCol.append(mixStack);
  grid.append(baseCol);
  // 单色颜色效果已经占用了整个“叠色”语义；源文件没有 preselected 叠色槽，
  // 不要再显示一个空的“叠色（0）”列。
  if (projectMixedFilaments(meta).length) grid.append(mixCol);
  box.append(grid);
  if (projectEffectSupported(meta)) box.append(projectRenderEffect());
}

function projectRenderPanel() {
  if (!projectState) return;
  const meta = projectState.meta;
  $("#project-panel").hidden = false;
  $("#project-title").textContent = `H3C · ${projectState.file}`;
  $("#project-sub").textContent =
    `${meta.base_count || 0} 基础色 + ${meta.mixed_count || 0} 叠色 · ` +
    `${(meta.paint_count || 0).toLocaleString()} 条涂色 · ${(meta.plates || []).length} 个盘` +
    (projectEffectSupported(meta) ? " · 单色未涂色：可加混色/渐变效果" : "");
  const warns = [];

  if (state.prType && state.prType !== "bambu") warns.push("打印机类型不是拓竹，无法使用 AMS");
  if (!projectAmsAvailable().length) warns.push("读不到 AMS 槽位：请确认打印机在线并有耗材");
  if (meta.plates && meta.plates.length > 1) {
    warns.push("这个项目有多个盘：每次切片只处理上面选的「盘」；可逐盘切片");
  }
  $("#project-warn").textContent = warns.join("；");
  const psel = $("#project-plate");
  psel.textContent = "";
  const plates = (meta.plates && meta.plates.length) ? meta.plates : [{ id: 1, name: "盘 1", objects: [] }];
  for (const p of plates) {
    const o = el("option", null, `${p.id} · ${p.name}（${(p.objects || []).length} 对象）`);
    o.value = String(p.id);
    psel.append(o);
  }
  if (!plates.some(p => Number(p.id) === Number(projectState.plate))) {
    projectState.plate = Number(plates[0].id);
  }
  psel.value = String(projectState.plate);
  $("#project-arrange").value = "auto";
  $("#project-source").value = "file";
  projectLayout();
  projectControls();
  renderProjectBody();
  projectUpdateLegend();
  projectSetMsg("");
}

let projectRequest = 0;
async function openProjectEditor(file) {
  const request = ++projectRequest;
  try {
    if (!state.profiles.machine || !state.profiles.machine.length) await loadProfiles();
    try { const p = await api("/printer"); state.prType = p.type || state.prType || "moonraker"; } catch { /* ignore */ }
    toast("正在读取打印盘和 AMS…");
    const [meta, live] = await Promise.all([api(`/models/${encodeURIComponent(file)}/project`),
      api("/printer/live").catch(()=>null)]);
    if (request !== projectRequest || state.view !== "models") return;
    state.amsSlots = live?.ams?.slots || [];
    let stored = null;
    try {
      const all = JSON.parse(localStorage.getItem(PROJECT_LS) || "{}");
      stored = all[file] || null;
      if (stored?.revision !== meta.revision || JSON.stringify(stored?.ams) !== JSON.stringify(amsIdentity())) stored = null;
    } catch { /* ignore */ }
    const plan = projectDefaultPlan(meta, stored);
    const plates = (meta.plates && meta.plates.length) ? meta.plates : [{ id: 1 }];
    const plate = Number(stored?.plate) ||
      Number(plates.find(p=>p.objects?.length)?.id ?? plates[0].id);
    projectState = { file, meta, plan, plate, regions:stored?.regions || {}, ams:amsIdentity() };
    projectEffectEnsure(projectState.plan.effect, meta);
    projectRenderPanel();
    projectSave();
    $("#view-models").scrollTop = 0;
  } catch (e) {
    toast("打开项目失败：" + e.message + "。纯几何文件请点摆盘", true);
  }
}

function projectResetMixes() {
  if (!projectState) return;
  projectState.regions = {};
  for (const f of projectMixedFilaments(projectState.meta)) {
    const cur = projectState.plan.mixes.find(m => Number(m.index) === Number(f.index));
    if (cur) Object.assign(cur, projectPadMix(f));
  }
  if (projectState.plan.effect) {
    projectState.plan.effect = projectEffectBlank();
    projectEffectEnsure(projectState.plan.effect, projectState.meta);
  }
  projectSave();
  renderProjectBody();
  projectUpdateLegend();
}

async function projectAutoMap() {
  const current = projectState;
  if (!current) return;
  const live = await api("/printer/live").catch(()=>null);
  if (current !== projectState) return;
  state.amsSlots = live?.ams?.slots || [];
  $("#project-warn").textContent = projectAmsAvailable().length ? "" : "AMS 未连接，请检查打印机";
  current.ams = amsIdentity();
  current.regions = {};
  current.plan.effect = projectEffectBlank();
  projectState.plan.base = projectAutoBases(projectState.meta);
  projectEffectEnsure(projectState.plan.effect, projectState.meta);
  projectSave();
  renderProjectBody();
  projectUpdateLegend();
}

function projectValidateAll() {
  const errs = [];
  if (!projectState) return ["没有打开项目"];

  if (state.prType && state.prType !== "bambu") errs.push("当前打印机类型不是拓竹");
  if (!projectAmsAvailable().length) errs.push("读不到 AMS 槽位");
  for (const b of projectState.plan.base) {
    if (b.ams == null) { errs.push(`基础 ${b.index} 未映射 AMS`); continue; }
    const s = projectSlotByIndex(b.ams);
    if (!s || s.empty) errs.push(`基础 ${b.index} 映射的 AMS ${b.ams} 号槽不存在或为空`);
  }
  for (const mix of projectState.plan.mixes) {
    const me = projectMixErrors(mix);
    if (me.length) errs.push(`叠色 ${mix.index}：${me.join("；")}`);
  }
  const ee = projectEffectErrors(projectState.plan.effect);
  if (ee.length) errs.push(`颜色效果：${ee.join("；")}`);
  return errs;
}

async function projectSlice() {
  if (!projectState) return;
  const errs = projectValidateAll();
  if (errs.length) {
    const text = errs.slice(0, 6).join("；") + (errs.length > 6 ? `；另有 ${errs.length - 6} 项` : "");
    projectSetMsg(text, true);
    toast("先处理颜色问题", true);
    return;
  }
  const edits = {};
  for (const input of document.querySelectorAll("#project-controls [data-key]")) {
    if (!input.reportValidity()) return;
    if (input.value !== input.dataset.original) edits[input.dataset.key] = input.value;
  }
  if (JSON.stringify(amsIdentity()) !== JSON.stringify(projectState.ams)) {
    projectSetMsg("AMS 已变化，请刷新并匹配",true);
    return;
  }
  const changes = projectBaseFilaments(projectState.meta).filter(f => f.type &&
    projectNormMat(f.type) !== projectNormMat(projectBaseSlot(f.index)?.material));
  if (changes.length && !confirm("以下基础色将更换材料：" + changes.map(f =>
    `#${f.index} ${f.type} → ${projectBaseSlot(f.index).material}`).join("、") + "。确认继续？")) return;
  const btn = $("#project-slice");
  btn.disabled = true;
  $("#project-fields").disabled = $("#project-close").disabled = true;
  projectSetMsg("提交切片…");
  state.job = null;
  try {
    const body = {
      file: projectState.file, revision:projectState.meta.revision, ams:projectState.ams,
      machine:"h3c-0.4", process:"h3c-020-standard", edits,
      layout:$("#project-arrange").value, use_source:$("#project-source").value === "file",
      plate: projectState.plate,
      plan: projectPlanForServer(),
    };
    const r = await api("/project/slice", { method: "POST", body });
    state.job = { id: r.job_id, status: r.status };
    save();
    projectPollJob(r.job_id);
  } catch (e) {
    btn.disabled = $("#project-fields").disabled = $("#project-close").disabled = false;
    projectSetMsg(e.message, true);
    toast(e.message, true);
  }
}

async function projectPollJob(id, failures = 0) {
  clearTimeout(projectPollTimer);
  try {
    const job = await api(`/jobs/${id}`);
    if (state.job?.id !== id) {
      $("#project-slice").disabled = $("#project-fields").disabled = $("#project-close").disabled = false;
      projectSetMsg("已切换任务，可在预览页查看完成的项目");
      return;
    }
    state.job = job;
    const st = job.status;
    if (st === "done") {
      $("#project-slice").disabled = $("#project-fields").disabled = $("#project-close").disabled = false;
      projectSetMsg("切片完成，请核对预览");
      toast("切片完成");
      save();
      if (state.view === "models") go("preview");
      else toast("项目切片完成");
      return;
    }
    if (st === "failed") {
      $("#project-slice").disabled = $("#project-fields").disabled = $("#project-close").disabled = false;
      const msg = state.job.error || "切片失败";
      projectSetMsg(String(msg).slice(0, 600), true);
      toast("切片失败", true);
      return;
    }
    failures = 0;
    projectSetMsg(st === "running" ? "切片中…（大模型可能 1~2 分钟）" : "排队中…");
  } catch (e) {
    if (++failures >= 5) {
      $("#project-slice").disabled = $("#project-fields").disabled = $("#project-close").disabled = false;
      projectSetMsg("连接中断，请在预览页核对最近任务后再重试",true);
      return;
    }
    projectSetMsg("查询任务失败：" + e.message, true);
  }
  projectPollTimer = setTimeout(() => projectPollJob(id, failures), 1500);
}

// ---------------------------------------------------------------- 打印机

async function renderPrint() {
  $("#btn-upload-start").disabled = $("#btn-upload-print").disabled = true;
  $("#print-result").textContent = "";
  await loadPrinterConfig();
  if (state.job && state.job.id && (state.job.status !== "done" || state.job.filament == null)) {
    try { state.job = await api(`/jobs/${state.job.id}`); } catch (e) { /* ignore */ }
  }
  const jfAll = String((state.job && state.job.filament) || "");
  const jf = jfAll.split(",")[0].trim();
  const projJob = !!(state.job && state.job.overrides && state.job.overrides.__project);
  state.amsLocked = projJob || jfAll.split(",").some(x => x.trim().startsWith("ams:"));
  if (jf.startsWith("ams:")) {
    const idx = Number(jf.slice(4));
    if (Number.isFinite(idx)) state.amsSlot = Math.max(0, Math.min(8, idx));
  }
  renderJobCard();
  if (projJob && state.view === "print") $("#send-task").scrollIntoView({block:"start"});
  pollLive();
}

async function loadPrinterConfig() {
  try {
    const p = await api("/printer");
    $("#pr-type").value = p.type || "moonraker";
    $("#pr-url").value = p.url || "";
    $("#pr-key").value = p.api_key === "***" ? "" : (p.api_key || "");
    $("#pr-key").placeholder = p.api_key === "***" ? "已保存（留空不改）" : "没设就留空";
    $("#pr-serial").value = p.serial || "";
    $("#pr-code").value = p.access_code === "***" ? "" : (p.access_code || "");
    $("#pr-code").placeholder = p.access_code === "***" ? "已保存（留空不改）" : "拓竹 LAN Access Code";
    $("#pr-name").value = p.name || "";
    state.amsSlot = Number(p.ams_slot ?? 0) || 0;
    state.prType = p.type || "moonraker";
    tempSig = "";                      // 打印机类型变了，温度卡片要按新类型重建
    togglePrinterFields();
    applyPrinterUi();
  } catch (e) { /* ignore */ }
}

// Bambu 不支持手动控温/移动/G-code/归零/固件重启/急停，别给手机用户留一堆点了就报错的按钮。
function applyPrinterUi() {
  const bambu = state.prType === "bambu";
  ["#sec-jog", "#card-jog", "#sec-gcode", "#card-gcode"].forEach(sel => {
    const n = $(sel);
    if (n) n.style.display = bambu ? "none" : "";
  });
  document.querySelectorAll("#view-print [data-act]").forEach(b => {
    const act = b.dataset.act || "";
    const ok = !bambu || ["pause", "resume", "cancel"].includes(act);
    b.style.display = ok ? "" : "none";
  });
}

function togglePrinterFields() {
  const bambu = ($("#pr-type").value || "moonraker") === "bambu";
  $("#pr-row-key").style.display = bambu ? "none" : "";
  $("#pr-row-serial").style.display = bambu ? "" : "none";
  $("#pr-row-code").style.display = bambu ? "" : "none";
}

function renderJobCard() {
  const job = state.job;
  const box = $("#print-summary");
  box.textContent = "";
  const ok = job && job.status === "done";
  $("#print-none").style.display = ok ? "none" : "block";
  $("#btn-upload-print").disabled = !ok;
  $("#btn-upload-start").disabled = !ok;
  if (!ok) return;
  const s = job.summary || {};
  const filLabel = String(job.filament || "").split(",").filter(Boolean)
    .map(filamentDisplayName).join(" · ") || "—";
  const rows = [
    ["任务", job.id],
    ["机器", job.machine || "—"],
    ["工艺", job.process || "—"],
    ["耗材", filLabel],
    ["模型", job.model_name],
    ["层数", (s.layers || "?") + " 层"],
    ["预计耗时", fmtTime(s.sliced_time || 0)],
    ["gcode", fmtBytes(s.gcode_bytes || 0)],
  ];
  const plateNo = Number((job.overrides || {}).__slice_plate || 0);
  const project = job.overrides?.__project;
  if (project?.ams) {
    const v = project.process_values;
    rows.splice(3,0,["参数",`${project.source_count} 项源工艺 · ${v.layer_height} mm · ${v.wall_loops} 墙 · 填充 ${v.sparse_infill_density} · ${v.enable_support==="1"?"有":"无"}支撑`],
      ["映射",project.ams_mapping.map((slot,i)=>`#${i+1} → ${slot<0 ? "叠色" : "AMS "+(slot-28)}`).join(" · ")]);
    for (const [slot, tray] of Object.entries(project.ams))
      rows.push(["AMS "+slot, [tray.material,tray.sub,tray.color].filter(Boolean).join(" ")]);
  }
  if (s.warning_message) rows.push(["切片警告",String(s.warning_message)]);
  if (s.rearranged) rows.push(["摆盘", "已请求重排，请核对预览中的位置和数量"]);
  if (plateNo) rows.splice(4, 0, ["盘", String(plateNo)]);
  rows.forEach(([k, v]) => box.append(el("div", "k", k), el("div", null, v)));
  const jobH3c = /h3c/i.test(job.machine || "");
  const prBambu = state.prType === "bambu";
  if ((jobH3c && !prBambu) || (!jobH3c && prBambu)) {
    box.append(el("div", "k", "提醒"),
      el("div", "warn", `任务是为 ${job.machine || "?"} 切的，当前打印机配置是 ${prBambu ? "拓竹" : "Klipper"}；直接发送会被拦截。`));
  }
  // 顺带估一下用量、看看料够不够（顺手把料盘账本用起来）
  const need = el("div", "k", "用量");
  const val = el("div", null, "估算中…");
  box.append(need, val);
  api(`/jobs/${job.id}/usage`).then(u => {
    const parts = Object.entries(u.slots || {}).map(([t, s]) => {
      if (project?.ams) {
        const slot = project.ams_mapping[Number(t)];
        return (slot >= 28 ? "AMS " + (slot-28) : "T" + t) + " " + s.m.toFixed(2) + " m";
      }
      const short = s.spool && s.remaining_m != null && s.remaining_m < s.m;
      return `T${Number(t) + 1} ${s.m.toFixed(2)} m`
        + (s.spool ? `（${s.spool}${short ? " ⚠不够" : ""}）` : "（没装料盘）");
    });
    val.textContent = `共 ${u.total_m.toFixed(2)} m · ` + (parts.join(" · ") || "单色");
    val.style.color = parts.some(p => p.includes("⚠")) ? "var(--warn)" : "";
  }).catch(() => { val.textContent = "—"; });
}

async function savePrinter() {
  const body = {
    type: $("#pr-type").value,
    url: $("#pr-url").value.trim(),
    name: $("#pr-name").value.trim(),
    serial: $("#pr-serial").value.trim(),
  };
  const key = $("#pr-key").value.trim();
  if (key) body.api_key = key;
  const code = $("#pr-code").value.trim();
  if (code) body.access_code = code;
  try {
    await api("/printer", { method: "PUT", body });
    toast("已保存");
    renderPrint();
  } catch (e) { toast(e.message, true); }
}

async function testPrinter() {
  const result = $("#pr-state");
  const button = $("#btn-pr-test");
  button.disabled = true;
  result.textContent = "连接中…";
  try {
    const r = await api("/printer/test", { method: "POST" });
    if (r.ok !== true) throw new Error(r.detail || r.message || "打印机没有确认连接");
    const task = String(r.print_state || r.state || "");
    const states = {
      FAILED:"打印任务失败", FINISH:"打印已完成", RUNNING:"打印中",
      IDLE:"空闲", PAUSE:"打印已暂停", PREPARE:"准备打印", SLICING:"切片中",
    };
    const status = states[task.toUpperCase()] || STATE_ZH[task.toLowerCase()] || task;
    const details = [status, r.nozzle != null && `喷嘴 ${r.nozzle}℃`,
      r.bed != null && `热床 ${r.bed}℃`, r.software].filter(Boolean).join(" · ");
    result.replaceChildren(el("strong", "connected", "✓ 连接成功"), details);
  } catch (e) {
    result.replaceChildren(el("strong", "offline", "✗ 连接失败"), " · " + e.message);
  } finally {
    button.disabled = false;
  }
}

async function sendToPrinter(start) {
  const job = state.job;
  if (!job || job.status !== "done") return;
  const project = job.overrides?.__project;
  const selection = project?.plate ? `第 ${project.plate} 盘 · AMS ${Object.keys(project.ams || {}).join("、")}` : "";
  if (start && !confirm(`确认在打印机上开始打印「${job.model_name}」${selection}？\n这会立刻加热并动起来。`)) return;
  const btns = [$("#btn-upload-print"), $("#btn-upload-start")];
  btns.forEach(b => (b.disabled = true));
  $("#print-result").textContent = start ? "上传并启动…" : "上传中…";
  const body = { start };
  if (start && !project) body.ams_slot = Number(state.amsSlot || 0);
  try {
    const r = await api(`/jobs/${job.id}/print`, { method: "POST", body });
    $("#print-result").textContent = start
      ? `✓ 已发送启动指令，请核对打印机状态：${r.uploaded?.path}`
      : `✓ 已上传到打印机：${r.uploaded?.path}（没有开始打印）`;
    toast(start ? "已发送启动指令" : "文件已上传");
  } catch (e) {
    $("#print-result").textContent = "✗ " + e.message;
    toast(e.message, true);
  } finally {
    btns.forEach(b => (b.disabled = false));
  }
}

// ---------------------------------------------------------------- 实时状态 / 控制

let liveTimer = 0;
let liveBusy = false;
let tempSig = "";

const STATE_ZH = {
  ready: "就绪", standby: "待机", printing: "打印中", paused: "已暂停",
  complete: "已完成", cancelled: "已取消", error: "错误", shutdown: "停机",
  startup: "启动中",
};

function startLive() {
  stopLive();
  pollLive();
  liveTimer = setInterval(pollLive, 2000);
}
function stopLive() {
  if (liveTimer) clearInterval(liveTimer);
  liveTimer = 0;
}

async function pollLive() {
  if (liveBusy || state.view !== "print") return;
  if ($("#pl-auto") && !$("#pl-auto").checked) return;
  liveBusy = true;
  try {
    paintLive(await api("/printer/live"));
  } catch (e) {
    const b = $("#pl-state");
    b.className = "badge err";
    b.textContent = "离线";
    $("#pl-msg").textContent = e.message;
  } finally {
    liveBusy = false;
  }
}

function paintLive(d) {
  state.prLive = d;
  // 打印刚结束（完成/取消/报错）→ 自动和 Moonraker 对账，把用量记到料盘上
  const prev = state.lastPrintState;
  if (prev && (prev === "printing" || prev === "paused") &&
      ["complete", "cancelled", "error", "shutdown", "standby", "ready"].includes(d.state)) {
    syncSpools(true);
  }
  state.lastPrintState = d.state;
  const badge = $("#pl-state");
  badge.textContent = STATE_ZH[d.state] || d.state || "?";
  const bad = d.state === "error" || d.state === "shutdown" || d.state === "cancelled";
  badge.className = "badge " + (bad ? "err" : (d.state === "printing" || d.state === "paused" ? "run" : "ok"));
  $("#pl-msg").textContent = d.state_message || "";

  $("#pl-file").textContent = d.filename || "— 没在打印 —";
  $("#pl-percent").textContent = (d.progress || 0).toFixed(1) + "%";
  $("#pl-bar").style.width = Math.max(0, Math.min(100, d.progress || 0)) + "%";
  $("#pl-elapsed").textContent = fmtTime(d.print_duration || 0);
  const cur = d.layer && d.layer.current, tot = d.layer && d.layer.total;
  $("#pl-layer").textContent = (cur != null && tot) ? `${cur} / ${tot}` : "—";
  $("#pl-eta").textContent = (() => {
    const p = d.progress || 0;
    // Klipper 不给剩余时间，用「已用时间 / 已完成比例」推一个，2% 以下噪声太大就不显示
    if (d.state === "printing" && p > 2 && d.print_duration > 60) {
      return "剩 " + fmtTime(Math.max(0, d.print_duration * (100 - p) / p));
    }
    return d.state === "paused" ? "已暂停" : "—";
  })();
  $("#pl-filament").textContent = d.filament_used_mm ? (d.filament_used_mm / 1000).toFixed(2) + " m" : "—";
  $("#pl-factor").textContent = `${Math.round(d.speed_factor)}% / ${Math.round(d.extrude_factor)}%`;
  $("#pl-pos").textContent = (d.position || []).map(v => Number(v).toFixed(1)).join(" / ");
  $("#jog-hint").textContent = d.homed_axes
    ? `已归零：${d.homed_axes.split("").join(" ")}`
    : "还没归零 —— XY 移动前先点「归零 XY」。";
  paintTemps(d);
  paintAms(d);
}

let amsSigma = "";
function amsMatLabel(s) {
  const m = s.material || "", sub = s.sub || "";
  if (!sub || sub === m) return m;
  return sub.startsWith(m) ? sub : (m + " " + sub);
}

function paintAms(d) {
  const ams = d && d.ams;
  const box = $("#ams-slots");
  const live = $("#ams-live");
  const row = $("#print-ams-row");
  const sel = $("#print-ams-slot");
  const heading = $("#sec-ams");
  if (!box) return;
  if (state.prType && state.prType !== "bambu") {
    if (heading) heading.style.display = "none";
    box.textContent = "";
    if (row) row.style.display = "none";
    amsSigma = "";
    return;
  }
  if (heading) heading.style.display = "";
  if (!ams || !ams.slots || !ams.slots.length) {
    if (live) live.textContent = d ? "未检测到 AMS 3H" : "";
    box.textContent = "";
    if (row) row.style.display = "none";
    amsSigma = "";
    return;
  }
  if (live) live.textContent = `AMS 3H 在线 · ${ams.slots.length} 个槽位`;
  if (row) row.style.display = state.job?.overrides?.__project ? "none" : "";
  const sig = ams.slots.map(s => [s.index, s.material, s.sub, s.color, s.remain, s.nozzle_min, s.nozzle_max].join("|")).join(";");
  if (sig !== amsSigma) {
    amsSigma = sig;
    box.textContent = "";
    ams.slots.forEach(s => {
      const card = el("div", "slotcard");
      card.dataset.idx = String(s.index);
      card.style.cursor = "pointer";
      card.title = "点这里选择用这个热端的耗材打印";
      const head = el("div", "row");
      head.append(el("b", null, `${s.index} 号打印头`));
      head.append(el("span", "badge " + (s.empty ? "" : "ok"), s.empty ? "空" : "有料"));
      const sw = el("i", "swatch");
      sw.style.background = s.color || "#444";
      head.append(sw);
      head.append(el("div", "spacer"));
      head.append(el("span", "hint", s.empty ? "—" : amsMatLabel(s)));
      card.append(head);
      const detail = s.empty
        ? "没装耗材"
        : `剩 ${s.remain != null ? s.remain + "%" : "?"}`
          + (s.nozzle_min != null && s.nozzle_max != null ? ` · ${s.nozzle_min}–${s.nozzle_max}℃` : "");
      card.append(el("div", "hint", detail));
      card.onclick = () => {
        if (!sel) return;
        if (state.amsLocked) { toast("AMS 槽位由切片时的选择决定；要改请回摆盘重新切片", true); return; }
        sel.value = String(s.index);
        sel.dispatchEvent(new Event("change"));
      };
      box.append(card);
    });
    if (sel) {
      sel.textContent = "";
      ams.slots.forEach(s => {
        const txt = s.empty
          ? `${s.index} 号打印头 · 空`
          : `${s.index} 号打印头 · ${amsMatLabel(s)}`
            + (s.remain != null ? ` · 剩 ${s.remain}%` : "");
        const o = el("option", null, txt);
        o.value = String(s.index);
        if (s.empty) o.disabled = true;
        sel.append(o);
      });
    }
  }
  if (sel) {
    const want = String(state.amsSlot ?? 0);
    sel.value = [...sel.options].some(o => o.value === want) ? want : (sel.options[0] ? sel.options[0].value : want);
    sel.disabled = !!state.amsLocked;
    sel.title = state.amsLocked ? "AMS 槽位由切片时的选择决定；要改请回摆盘重新切片" : "";
    state.amsSlot = parseInt(sel.value, 10) || 0;
  }
  box.querySelectorAll(".slotcard").forEach(c =>
    c.classList.toggle("cur", Number(c.dataset.idx) === Number(state.amsSlot)));
}

function paintTemps(d) {
  const cards = [];
  (d.extruders || []).forEach((e, i) => cards.push({
    key: "e" + i, label: i === 0 ? "喷嘴" : "喷嘴 T" + i,
    temp: e.temp, target: e.target,
  }));
  if (d.bed) cards.push({ key: "bed", label: "热床", temp: d.bed.temp, target: d.bed.target });
  if (d.chamber) cards.push({ key: "chamber", label: "腔体 / ACE", temp: d.chamber.temp, target: d.chamber.target });

  const sig = cards.map(c => c.key).join(",") + "|" + (state.prType || "");
  const box = $("#pl-temps");
  if (sig !== tempSig) {
    tempSig = sig;
    box.textContent = "";
    cards.forEach(c => {
      const card = el("div", "tcard");
      card.dataset.key = c.key;
      card.append(el("div", "tl", c.label));
      const big = el("div", "tbig");
      big.append(el("b", null, "—"), el("span", "hint", "℃"));
      card.append(big);
      if (state.prType !== "bambu") {
        const row = el("div", "row");
        const inp = document.createElement("input");
        inp.type = "number";
        inp.step = "5";
        inp.min = "0";
        inp.className = "tset";
        inp.value = String(Math.round(c.target || 0));
        const setBtn = el("button", "ghost", "设定");
        setBtn.onclick = () => setTempsFromInputs();
        const off = el("button", "ghost", "关闭");
        off.onclick = () => { inp.value = "0"; setTempsFromInputs(); };
        row.append(inp, setBtn, off);
        card.append(row);
      }
      box.append(card);
    });
  }
  cards.forEach(c => {
    const card = box.querySelector(`.tcard[data-key="${c.key}"]`);
    if (!card) return;
    const b = card.querySelector(".tbig b");
    if (b) b.textContent = Number(c.temp || 0).toFixed(1);
    const inp = card.querySelector("input.tset");
    if (inp && document.activeElement !== inp) inp.value = String(Math.round(c.target || 0));
    card.classList.toggle("hot", Number(c.temp || 0) > 45);
  });
}

async function setTempsFromInputs() {
  const extruders = [];
  let bed = null;
  document.querySelectorAll("#pl-temps .tcard").forEach(c => {
    const v = parseFloat(c.querySelector("input.tset")?.value || "0") || 0;
    if (c.dataset.key === "bed") bed = v;
    else if (/^e\d+$/.test(c.dataset.key)) extruders[parseInt(c.dataset.key.slice(1), 10)] = v;
  });
  try {
    await api("/printer/temps", { method: "POST", body: { bed, extruders } });
    toast("温度已设定");
    setTimeout(pollLive, 500);
  } catch (e) { toast(e.message, true); }
}

async function jog(axis, sign) {
  const step = parseFloat($("#jog-step").value) || 10;
  const feed = parseFloat($("#jog-feed").value) || 3000;
  // 挤出量跟步长无关，固定小幅，免得一按就是几十毫米
  const delta = axis === "E" ? sign * 5 : sign * step;
  try {
    await api("/printer/jog", { method: "POST", body: { axis, delta, feedrate: feed } });
    if (axis === "E") toast(`${sign > 0 ? "挤出" : "回抽"} 5 mm`);
  } catch (e) { toast(e.message, true); }
  setTimeout(pollLive, 400);
}

const ACT_ZH = {
  home: "归零", home_xy: "归零 XY", pause: "暂停", resume: "继续",
  cancel: "取消打印", firmware_restart: "固件重启", emergency_stop: "急停",
};

async function printerAction(name) {
  if (name === "cancel" && !confirm("取消当前打印？打印头会移到停靠位。")) return;
  if (name === "emergency_stop" && !confirm("急停会立刻切断电机使能，确认？")) return;
  if (name === "firmware_restart" && !confirm("重启 Klipper 固件？当前打印会中断。")) return;
  try {
    await api("/printer/action", { method: "POST", body: { action: name } });
    toast("已发送：" + (ACT_ZH[name] || name));
  } catch (e) { toast(e.message, true); }
  setTimeout(pollLive, 800);
}

function gcodeLog(text, cls) {
  const box = $("#gcode-log");
  const line = el("div", cls, text);
  box.append(line);
  while (box.childElementCount > 200) box.firstElementChild.remove();
  box.scrollTop = box.scrollHeight;
}

async function sendGcode() {
  const script = $("#gcode-in").value.trim();
  if (!script) return;
  const hint = $("#gcode-hint");
  hint.textContent = "发送中…";
  gcodeLog("> " + script.replace(/\n/g, " · "), "gl-send");
  try {
    await api("/printer/gcode", { method: "POST", body: { script } });
    hint.textContent = "已发送";
    gcodeLog("✓ ok", "gl-ok");
  } catch (e) {
    hint.textContent = "失败";
    gcodeLog("✗ " + e.message, "gl-err");
  }
  setTimeout(pollLive, 500);
}

// ---------------------------------------------------------------- 耗材 / 料盘

const SLOT_MAX = 8;

async function renderSpool() {
  let st;
  try {
    st = await api("/spools");
  } catch (e) { toast(e.message, true); return; }
  state.spools = st;
  // 换了料盘绑定 → 摆盘页的槽位跟着变（手动选过的槽不动）
  if (syncFilamentsFromSpools()) { save(); renderFilaments(); }
  let live = null;
  try { live = await api("/printer/live"); } catch (e) { live = null; }
  state.prLive = live || state.prLive;

  const total = st.total_m || 0;
  $("#spool-total").textContent = st.spools.length
    ? `${st.spools.length} 卷 · 剩余 ${total.toFixed(1)} m` : "";
  if (live && live.ams && live.ams.enabled) {
    $("#mmu-live").textContent = `AMS 3H 在线 · ${live.ams.slots.length} 个槽位`;
  } else if (live && live.ace && live.ace.enabled) {
    const dr = live.ace.dryer;
    $("#mmu-live").textContent = `ACE 在线 · 当前槽 T${live.ace.current ?? "?"}`
      + ` · 箱温 ${live.ace.temp ?? "?"}℃ / 湿度 ${live.ace.humidity ?? "?"}%`
      + (dr && dr.status === "drying" ? ` · 烘干中，剩 ${Math.round((dr.remain_s || 0) / 60)} 分` : "");
  } else {
    $("#mmu-live").textContent = live ? "没检测到 MMU（ACE）" : "打印机离线";
  }
  renderSlots(st, live);
  renderSpoolList(st);
  renderSpoolRecords(st);
}

function renderSlots(st, live) {
  const box = $("#slots");
  box.textContent = "";
  const aceSlots = (live && live.ace && live.ace.slots) || [];
  const amsSlots = (live && live.ams && live.ams.slots) || [];
  const used = (st.slots || []).filter(s => s.spool).map(s => s.slot);
  const n = Math.max(
    aceSlots.length,
    amsSlots.length,
    used.length ? Math.max(...used) + 1 : 0,
    bedOf().extruders || 1,
    1,
  );
  for (let i = 0; i < Math.min(n, 16); i++) {
    const spool = (st.slots[i] && st.slots[i].spool) || null;
    const ace = aceSlots.find(s => s.index === i);
    const ams = amsSlots.find(s => s.index === i);
    const card = el("div", "slotcard" + (live && live.ace && live.ace.current === i ? " cur" : ""));
    const head = el("div", "row");
    head.append(el("b", null, ams ? (i + " 号") : ("T" + i)));
    if (ams) {
      const b = el("span", "badge " + (ams.empty ? "" : "ok"), ams.empty ? "空" : "有料");
      head.append(b);
    } else if (ace) {
      const b = el("span", "badge " + (ace.status === "ready" ? "ok" : ""), ace.status === "ready" ? "有料" : "空");
      head.append(b);
    }
    const sw = el("i", "swatch");
    sw.style.background = (ams && ams.color) || (spool && spool.color) || (ace && ace.color) || "#444";
    head.append(sw);
    head.append(el("div", "spacer"));
    head.append(el("span", "hint", ams
      ? (ams.empty ? "" : amsMatLabel(ams))
      : (spool ? spool.material || "" : "")));
    card.append(head);
    if (ams) {
      card.append(el("div", "hint", ams.empty
        ? "AMS 槽位空"
        : `剩 ${ams.remain != null ? ams.remain + "%" : "?"}`
          + (ams.nozzle_min != null && ams.nozzle_max != null ? ` · ${ams.nozzle_min}–${ams.nozzle_max}℃` : "")));
    }

    const sel = el("select");
    const none = el("option", null, "（空槽）");
    none.value = "";
    sel.append(none);
    (st.spools || []).forEach(s => {
      const o = el("option", null, s.name + (s.slot != null && s.slot !== i ? ` (T${s.slot})` : ""));
      o.value = s.id;
      sel.append(o);
    });
    sel.value = spool ? spool.id : "";
    sel.onchange = async () => {
      try {
        if (!sel.value) {
          if (spool) await api(`/spools/${spool.id}/assign`, { method: "POST", body: { slot: null } });
        } else {
          await api(`/spools/${sel.value}/assign`, { method: "POST", body: { slot: i } });
        }
        renderSpool();
      } catch (e) { toast(e.message, true); renderSpool(); }
    };
    card.append(sel);

    if (spool) {
      const pct = spool.total_m > 0 ? Math.max(0, Math.min(100, (spool.remaining_m / spool.total_m) * 100)) : 0;
      const bar = el("div", "bar" + (pct < 15 ? " low" : ""));
      const fill = el("i");
      fill.style.width = pct + "%";
      bar.append(fill);
      card.append(bar);
      card.append(el("div", "hint", `剩 ${Number(spool.remaining_m).toFixed(1)} / ${spool.total_m} m · ${spool.name}`));
    } else {
      card.append(el("div", "hint", "没装料盘（切片仍可用，但不会记账）"));
    }
    box.append(card);
  }
}

function renderSpoolList(st) {
  const box = $("#spools");
  box.textContent = "";
  $("#spools-empty").style.display = st.spools.length ? "none" : "block";
  st.spools.forEach(s => {
    const row = el("div", "spoolrow");
    const sw = el("i", "swatch");
    sw.style.background = s.color || "#666";
    const nm = el("div", "nm");
    nm.append(el("b", null, s.name), el("span", "hint", [s.material, s.vendor].filter(Boolean).join(" · ")));
    const pct = s.total_m > 0 ? Math.max(0, Math.min(100, (s.remaining_m / s.total_m) * 100)) : 0;
    const mid = el("div", "mid");
    const bar = el("div", "bar" + (pct < 15 ? " low" : ""));
    const fill = el("i");
    fill.style.width = pct + "%";
    bar.append(fill);
    mid.append(bar, el("div", "hint", `剩 ${Number(s.remaining_m).toFixed(1)} / ${s.total_m} m`));
    const slot = el("select");
    const none = el("option", null, "未装");
    none.value = "";
    slot.append(none);
    for (let i = 0; i < SLOT_MAX; i++) {
      const o = el("option", null, "T" + i);
      o.value = String(i);
      slot.append(o);
    }
    slot.value = s.slot == null ? "" : String(s.slot);
    slot.onchange = async () => {
      try {
        await api(`/spools/${s.id}/assign`, {
          method: "POST",
          body: { slot: slot.value === "" ? null : parseInt(slot.value, 10) },
        });
        renderSpool();
      } catch (e) { toast(e.message, true); }
    };
    const edit = el("button", "ghost", "编辑");
    edit.onclick = () => openSpoolModal(s);
    const acts = el("div", "acts");
    acts.append(slot, edit);
    row.append(sw, nm, mid, acts);
    box.append(row);
  });
}

function fmtWhen(ts) {
  return (ts || "").replace("T", " ");
}

function renderSpoolRecords(st) {
  const box = $("#spool-records");
  box.textContent = "";
  const recs = st.records || [];
  if (!recs.length) {
    box.append(el("div", "hint", "还没有打印记录。打印结束后点「与打印机对账」，会从 Moonraker 历史里补记账。"));
    return;
  }
  recs.forEach(r => {
    const row = el("div", "rec");
    const head = el("div", "row");
    head.append(el("b", null, r.filename || "(未知文件)"));
    head.append(el("div", "spacer"));
    head.append(el("span", "hint", fmtWhen(r.time)));
    row.append(head);
    const detail = (r.deduct || []).map(d =>
      `${d.name || d.spool} (T${d.slot}) −${Number(d.m).toFixed(2)} m → ${Number(d.after_m).toFixed(1)} m`
    ).join(" · ");
    row.append(el("div", "hint",
      `用量 ${Number(r.total_m).toFixed(2)} m` + (r.job_id ? ` · 任务 ${r.job_id}` : "") + (detail ? ` · ${detail}` : " · 没有装料盘，没扣减")));
    box.append(row);
  });
}

let editingSpool = null;

function openSpoolModal(spool, preset) {
  editingSpool = spool || null;
  const p = preset || {};
  $("#spool-modal").classList.add("on");
  $("#spool-modal-title").textContent = spool ? "编辑料盘" : "新建料盘";
  $("#btn-spool-del").style.display = spool ? "inline-block" : "none";

  const slotSel = $("#sp-slot");
  slotSel.textContent = "";
  const none = el("option", null, "未装");
  none.value = "";
  slotSel.append(none);
  for (let i = 0; i < SLOT_MAX; i++) {
    const o = el("option", null, "T" + i);
    o.value = String(i);
    slotSel.append(o);
  }
  slotSel.value = spool && spool.slot != null ? String(spool.slot) : "";

  const filSel = $("#sp-filament");
  filSel.textContent = "";
  const noFil = el("option", null, "（不绑定）");
  noFil.value = "";
  filSel.append(noFil);
  (state.profiles.filament || []).forEach(f => {
    const o = el("option", null, f.name);
    o.value = f.name;
    filSel.append(o);
  });
  filSel.value = (spool && spool.filament) || p.filament || "";

  $("#sp-name").value = (spool && spool.name) || p.name || "";
  $("#sp-material").value = (spool && spool.material) || p.material || "PLA";
  $("#sp-vendor").value = (spool && spool.vendor) || p.vendor || "";
  $("#sp-color").value = ((spool && spool.color) || p.color || "#e8e8e8").slice(0, 7);
  $("#sp-total").value = (spool && spool.total_m) || 330;
  $("#sp-remaining").value = spool ? spool.remaining_m : 330;
  $("#sp-diameter").value = (spool && spool.diameter) || 1.75;
  $("#sp-note").value = (spool && spool.note) || "";
}

function closeSpoolModal() {
  $("#spool-modal").classList.remove("on");
  editingSpool = null;
}

async function saveSpool() {
  const body = {
    name: $("#sp-name").value.trim(),
    material: $("#sp-material").value.trim(),
    vendor: $("#sp-vendor").value.trim(),
    color: $("#sp-color").value,
    total_m: parseFloat($("#sp-total").value) || 0,
    remaining_m: parseFloat($("#sp-remaining").value) || 0,
    diameter: parseFloat($("#sp-diameter").value) || 1.75,
    filament: $("#sp-filament").value,
    note: $("#sp-note").value.trim(),
    slot: $("#sp-slot").value === "" ? null : parseInt($("#sp-slot").value, 10),
  };
  if (!body.name) return toast("给料盘起个名字", true);
  try {
    if (editingSpool) await api(`/spools/${editingSpool.id}`, { method: "PUT", body });
    else await api("/spools", { method: "POST", body });
    closeSpoolModal();
    toast("已保存");
    renderSpool();
  } catch (e) { toast(e.message, true); }
}

async function deleteSpool() {
  if (!editingSpool) return;
  if (!confirm(`删除料盘「${editingSpool.name}」？历史记录会保留。`)) return;
  try {
    await api(`/spools/${editingSpool.id}`, { method: "DELETE" });
    closeSpoolModal();
    toast("已删除");
    renderSpool();
  } catch (e) { toast(e.message, true); }
}

async function syncSpools(silent) {
  if (!silent) $("#btn-spool-sync").disabled = true;
  try {
    const r = await api("/spools/sync", { method: "POST", body: {} });
    if (r.count) toast(`已记 ${r.count} 次打印用量，料盘剩余已更新`);
    else if (!silent) toast("没有新的打印记录");
    if (r.count) {
      try { state.spools = await api("/spools"); } catch { /* ignore */ }
      if (state.view === "spool") renderSpool();
      if (state.view === "plate") renderFilaments();
    }
  } catch (e) {
    if (!silent) toast(e.message, true);
  } finally {
    if (!silent) $("#btn-spool-sync").disabled = false;
  }
}

// ---------------------------------------------------------------- 配置编辑

async function renderCfgList() {
  document.querySelectorAll("#cfg-tabs button").forEach(b =>
    b.classList.toggle("on", b.dataset.kind === state.cfg.kind));
  if (!state.profiles.machine) await loadProfiles();
  const box = $("#cfg-items");
  box.textContent = "";
  const list = state.profiles[state.cfg.kind] || [];
  if (!list.length) box.append(el("div", "hint", "（空）"));
  list.forEach(p => {
    const it = el("div", "item" + (p.name === state.cfg.name ? " on" : ""));
    it.append(el("div", "nm", p.name));
    if (p.source === "user") it.append(el("span", "tag user", "改过"));
    else it.append(el("span", "tag", "自带"));
    it.onclick = () => openProfile(state.cfg.kind, p.name);
    box.append(it);
  });
}

async function openProfile(kind, name) {
  if (state.cfg.dirty && !confirm("当前有未保存的修改，放弃？")) return;
  try {
    const d = await api(`/profiles/${kind}/${encodeURIComponent(name)}`);
    state.cfg = { kind, name, data: d, doc: { ...d.doc }, dirty: false, mode: state.cfg.mode };
    $("#cfg-head").style.display = "flex";
    cfgEmpty().style.display = "none";
    $("#cfg-title").textContent = name;
    $("#cfg-source").textContent = d.source === "user" ? "用户配置" : "自带（保存后另存为用户配置）";
    $("#btn-cfg-save").disabled = true;
    document.querySelectorAll("#cfg-mode button").forEach(b =>
      b.classList.toggle("on", b.dataset.mode === state.cfg.mode));
    paintCfg();
    renderCfgList();
  } catch (e) { toast(e.message, true); }
}

function paintCfg() {
  const box = $("#cfg-body");
  if (!state.cfg.data) return;
  const cov = state.cfg.data.coverage || {};
  $("#cfg-title").textContent = state.cfg.name;
  let data = state.cfg.data;
  let tabs = null;
  if (state.cfg.kind === "process") {
    const keys = [];
    const seen = new Set();
    for (const g of data.groups || []) for (const k of g.keys || []) {
      if (!seen.has(k)) { seen.add(k); keys.push(k); }
    }
    if (keys.length) {
      const layout = buildBambuProcessLayout(data.params, keys);
      data = { ...data, groups: layout.groups };
      tabs = layout.tabs;
    }
  }
  renderForm(box, data, state.cfg.doc, {
    mode: state.cfg.mode,
    search: $("#cfg-search").value,
    tabs,
    showMeta: false,
    onEdit: () => {
      state.cfg.dirty = true;
      $("#btn-cfg-save").disabled = false;
      $("#cfg-title").textContent = state.cfg.name + " *";
    },
  });
  const head = el("div", "hint");
  head.style.marginBottom = "8px";
  head.textContent = `共 ${cov.total ?? "?"} 个参数，有说明 ${cov.with_tip ?? 0} 个，有可选值 ${cov.with_vals ?? 0} 个`;
  box.prepend(head);
}

async function saveCfg() {
  const { kind, name, doc } = state.cfg;
  try {
    const r = await api(`/profiles/${kind}/${encodeURIComponent(name)}`,
      { method: "PUT", body: { doc } });
    toast("已保存" + (r.warnings?.length ? "：" + r.warnings.join("；") : ""));
    state.cfg.dirty = false;
    $("#btn-cfg-save").disabled = true;
    $("#cfg-title").textContent = name;
    await loadProfiles();
    renderCfgList();
    state.cfg.source = "user";
    $("#cfg-source").textContent = "用户配置";
    invalidateSliceSchema();   // 收缩率/温度改了，切片页的摘要与覆盖面板要重取
  } catch (e) { toast(e.message, true); }
}

async function cloneCfg() {
  const to = prompt("另存为新名字：", state.cfg.name + "-副本");
  if (!to) return;
  try {
    await api(`/profiles/${state.cfg.kind}/${encodeURIComponent(state.cfg.name)}/clone`,
      { method: "POST", body: { to } });
    await loadProfiles();
    renderCfgList();
    openProfile(state.cfg.kind, to);
    toast("已另存为 " + to);
  } catch (e) { toast(e.message, true); }
}

async function deleteCfg() {
  if (!confirm(`删除用户配置 ${state.cfg.name}？`)) return;
  try {
    await api(`/profiles/${state.cfg.kind}/${encodeURIComponent(state.cfg.name)}`, { method: "DELETE" });
    state.cfg.name = null;
    state.cfg.data = null;
    state.cfg.dirty = false;
    $("#cfg-head").style.display = "none";
    $("#cfg-body").textContent = "";
    cfgEmpty().style.display = "flex";
    await loadProfiles();
    renderCfgList();
    toast("已删除");
  } catch (e) { toast(e.message, true); }
}

function exportCfg() {
  const url = `/profiles/${state.cfg.kind}/${encodeURIComponent(state.cfg.name)}/export`;
  const a = document.createElement("a");
  a.href = url;
  a.download = `${state.cfg.kind}-${state.cfg.name}.json`;
  a.click();
}

async function importCfg(file) {
  const fd = new FormData();
  fd.append("file", file);
  try {
    const r = await api(`/profiles/${state.cfg.kind}/import`, { method: "POST", form: fd });
    await loadProfiles();
    renderCfgList();
    openProfile(state.cfg.kind, r.name);
    toast(`已导入 ${r.name}（${Object.keys(r.params || {}).length} 个参数）`);
  } catch (e) { toast(e.message, true); }
}

// ---------------------------------------------------------------- 绑定

function bind() {
  document.querySelectorAll("nav.steps button, [data-step]").forEach(b => {
    if (b.tagName === "BUTTON" && b.dataset.step) b.onclick = () => {
      if (!$("#project-panel").hidden && ["plate","slice"].includes(b.dataset.step)) {
        go("models");
        $(b.dataset.step === "plate" ? "#project-plate" : "#project-source").scrollIntoView();
      } else go(b.dataset.step);
    };
  });

  $("#btn-upload").onclick = () => $("#upfile").click();
  $("#upfile").onchange = async (e) => {
    const files = [...e.target.files];
    for (const f of files) {
      const fd = new FormData();
      fd.append("file", f);
      try {
        const r = await api("/models", { method: "POST", form: fd });
        toast(`已上传 ${r.file}`);
        if (files.length === 1 && r.project) openProjectEditor(r.file);
      } catch (err) { toast(`${f.name}: ${err.message}`, true); }
    }
    e.target.value = "";
    loadModels();
  };
  $("#btn-refresh-models").onclick = () => loadModels();

  $("#btn-undo").onclick = () => undo();
  $("#btn-redo").onclick = () => redo();
  document.addEventListener("keydown", (e) => {
    const t = e.target;
    const typing = t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable);
    if (typing || state.view !== "plate") return;   // 输入框里走浏览器原生撤销
    if (!(e.ctrlKey || e.metaKey)) return;
    const k = (e.key || "").toLowerCase();
    if (k === "z" && !e.shiftKey) { e.preventDefault(); undo(); }
    else if ((k === "z" && e.shiftKey) || k === "y") { e.preventDefault(); redo(); }
  });
  $("#btn-arrange").onclick = () => autoArrange();
  $("#btn-center").onclick = () => {
    if (state.sel < 0) return toast("先选一个对象", true);
    const bed = bedOf();
    const o = state.plate.objects[state.sel];
    o.x = (bed.x0 || 0) + bed.w / 2;
    o.y = (bed.y0 || 0) + bed.d / 2;
    syncPlate();
  };
  // 旋转轴：X/Y 把模型立起来/翻过去，Z 是原来的转盘方向。Shift+点 = 90°。
  const rotStep = (sign) => (e) => rotate(sign * (e.shiftKey ? 90 : 15));
  $("#btn-rot-l").onclick = rotStep(-1);
  $("#btn-rot-r").onclick = rotStep(1);
  document.querySelectorAll("#axseg button").forEach(b => {
    b.onclick = () => {
      state.rotAxis = b.dataset.axis;
      plate.setRotAxis(state.rotAxis);
      document.querySelectorAll("#axseg button").forEach(x => x.classList.toggle("on", x === b));
    };
  });
  $("#btn-dup").onclick = () => {
    if (state.sel < 0) return toast("先选一个对象", true);
    const o = { ...state.plate.objects[state.sel], uid: Math.random().toString(36).slice(2, 8) };
    o.x += 10;
    o.y += 10;
    state.plate.objects.push(o);
    syncPlate();
  };
  $("#btn-del").onclick = () => {
    if (state.sel < 0) return toast("先选一个对象", true);
    state.plate.objects.splice(state.sel, 1);
    state.sel = -1;
    syncPlate();
  };
  $("#btn-clear").onclick = () => {
    if (!state.plate.objects.length) return;
    if (!confirm("清空摆盘？")) return;
    state.plate.objects = [];
    state.sel = -1;
    syncPlate();
  };
  document.querySelectorAll("#tmodes button").forEach(b => {
    b.onclick = () => {
      document.querySelectorAll("#tmodes button").forEach(x => x.classList.toggle("on", x === b));
      plate.setTransformMode(b.dataset.tmode);
      $("#layhint").classList.remove("on");
    };
  });
  $("#btn-layface").onclick = () => {
    if (!plate.beginLayFace()) return toast("先在画布上选中一个对象", true);
    toast("点击模型的某个面，该面将旋转到朝下贴床");
  };
  $("#btn-resetview").onclick = () => plate.resetView();
  plate.api.onMode = (m) => {
    $("#layhint").classList.toggle("on", m === "layface");
    if (m !== "layface") {
      document.querySelectorAll("#tmodes button").forEach(x => x.classList.toggle("on", x.dataset.tmode === m));
    }
  };

  $("#sel-machine").onchange = async () => {
    state.plate.machine = $("#sel-machine").value;
    renderProcessSelect();       // 换机器 → 自动挑兼容工艺（保留当前兼容的那一个）
    invalidateSliceSchema();
    await loadBed();
    save();
  };
  $("#sel-process").onchange = () => {
    state.plate.process = $("#sel-process").value;
    state.sliceData = null;
    state.sliceDoc = null;
    state.overrides = {};
    save();
  };
  $("#btn-toslice").onclick = () => go("slice");
  $("#sel-bedtype").onchange = () => {
    state.bedType = $("#sel-bedtype").value;
    const t = bedTempCache[state.bedType];
    $("#bedtype-hint").textContent = `本次热床 ${t != null ? t + "℃" : "按耗材配置"}`;
    save();
    renderSliceSummary();
  };

  $("#ov-search").oninput = () => paintOverrides();
  document.querySelectorAll("#ov-mode button").forEach(b => {
    b.onclick = () => {
      state.mode = b.dataset.mode;
      document.querySelectorAll("#ov-mode button").forEach(x => x.classList.toggle("on", x === b));
      paintOverrides();
    };
  });
  $("#btn-ov-clear").onclick = () => {
    state.overrides = {};
    paintOverrides();
    renderSliceSummary();
    save();
    toast("已清空覆盖");
  };
  $("#btn-slice").onclick = () => startSlice();
  $("#btn-tolog").onclick = () => (state.job?.id ? showLog(state.job.id) : toast("还没有任务", true));

  $("#btn-pv-build").onclick = () => rebuildPreview();
  $("#btn-pv-reload").onclick = () => {
    $("#pvframe").src = "about:blank";
    setTimeout(renderPreview, 60);
  };
  $("#pv-jobs").onchange = async (e) => {
    const id = e.target.value;
    previewMode = null;
    ++previewRequest;
    clearTimeout(previewTimer);
    $("#pvframe").src = "about:blank";
    $("#btn-topprint").disabled = true;
    try {
      const job = await api(`/jobs/${id}`);
      if (e.target.value !== id || state.view !== "preview") return;
      state.job = job;
      save();
      renderPreview();
    } catch (err) { toast(err.message, true); }
  };
  $("#btn-topprint").onclick = () => {
    go("print");
    $("#send-task").scrollIntoView({block:"start"});
  };

  $("#btn-pr-save").onclick = () => savePrinter();
  $("#pr-type").onchange = () => togglePrinterFields();
  $("#btn-pr-test").onclick = () => testPrinter();
  $("#btn-upload-print").onclick = () => sendToPrinter(false);
  $("#btn-upload-start").onclick = () => sendToPrinter(true);
  $("#print-ams-slot").onchange = (e) => {
    state.amsSlot = parseInt(e.target.value, 10) || 0;
    paintAms(state.prLive || {});
    if (isH3cMachine() && state.plate.filaments
        && String(state.plate.filaments[0] || "").startsWith("ams:")) {
      state.plate.filaments[0] = "ams:" + state.amsSlot;
      renderObjs();
      save();
    }
    api("/printer", { method: "PUT", body: { ams_slot: state.amsSlot } }).catch(() => {});
  };

  // 打印控制
  document.querySelectorAll("[data-jog]").forEach(b => {
    b.onclick = () => {
      const [axis, sign] = b.dataset.jog.split(",");
      jog(axis, sign === "+" ? 1 : -1);
    };
  });
  document.querySelectorAll("[data-act]").forEach(b => {
    b.onclick = () => printerAction(b.dataset.act);
  });
  $("#btn-pl-refresh").onclick = () => pollLive();
  $("#pl-auto").onchange = () => { if ($("#pl-auto").checked) startLive(); else stopLive(); };
  $("#btn-gcode-send").onclick = () => sendGcode();
  $("#gcode-in").addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === "Enter") { e.preventDefault(); sendGcode(); }
  });
  $("#btn-gcode-clear").onclick = () => { $("#gcode-log").textContent = ""; };

  // 直接项目 / 叠色编辑器
  $("#project-source").onchange = projectControls;
  $("#project-arrange").onchange = projectLayout;
  $("#project-close").onclick = () => { ++projectRequest; $("#project-panel").hidden = true; };
  $("#project-slice").onclick = () => projectSlice();
  $("#project-reset").onclick = () => projectResetMixes();
  $("#project-automap").onclick = () => projectAutoMap();
  $("#project-plate").onchange = (e) => {
    if (!projectState) return;
    projectState.plate = parseInt(e.target.value, 10) || 1;
    projectLayout();
    projectSave();
  };

  // 耗材 / 料盘
  $("#btn-spool-new").onclick = () => openSpoolModal(null);
  $("#btn-spool-cancel").onclick = () => closeSpoolModal();
  $("#btn-spool-save").onclick = () => saveSpool();
  $("#btn-spool-del").onclick = () => deleteSpool();
  $("#btn-spool-sync").onclick = () => syncSpools();
  $("#spool-modal").onclick = (e) => { if (e.target === $("#spool-modal")) closeSpoolModal(); };
  $("#effect-modal").onclick = (e) => { if (e.target === $("#effect-modal")) closePlateEffectEditor(); };

  document.querySelectorAll("#cfg-tabs button").forEach(b => {
    b.onclick = () => {
      state.cfg.kind = b.dataset.kind;
      renderCfgList();
    };
  });
  $("#cfg-search").oninput = () => paintCfg();
  document.querySelectorAll("#cfg-mode button").forEach(b => {
    b.onclick = () => {
      state.cfg.mode = b.dataset.mode;
      document.querySelectorAll("#cfg-mode button").forEach(x => x.classList.toggle("on", x === b));
      paintCfg();
    };
  });
  $("#btn-cfg-save").onclick = () => saveCfg();
  $("#btn-cfg-clone").onclick = () => cloneCfg();
  $("#btn-cfg-export").onclick = () => exportCfg();
  $("#btn-cfg-delete").onclick = () => deleteCfg();
  $("#btn-cfg-import").onclick = () => $("#cfg-import-file").click();
  $("#cfg-import-file").onchange = (e) => {
    if (e.target.files[0]) importCfg(e.target.files[0]);
    e.target.value = "";
  };

  window.addEventListener("beforeunload", (e) => {
    if (state.cfg.dirty) { e.preventDefault(); e.returnValue = ""; }
  });
}

// 角度显示：-0 / 179.99999 这种取整到 0.1°，免得输入框里一长串小数
function fmtDeg(v) {
  if (!Number.isFinite(v)) return "0";
  const r = Math.round(v * 10) / 10;
  return String(Object.is(r, -0) ? 0 : r);
}

// 绕当前选中的轴（X/Y/Z）增量旋转
function rotate(deg) {
  if (state.sel < 0) return toast("先选一个对象", true);
  plate.rotateAxis(state.sel, state.rotAxis || "z", deg);
  syncPlate();
}

// ---------------------------------------------------------------- 启动

async function boot() {
  bind();
  restore();
  await loadHealth();
  try { state.spools = await api("/spools"); } catch { /* 没连上就继续 */ }
  await loadProfiles();
  await loadModels();
  plate.setObjects(state.plate.objects, state.sel);
  renderObjs();
  checkPlate();
  resetHistory();
  go("models");
  if (state.job?.id) {
    try {
      state.job = await api(`/jobs/${state.job.id}`);
    } catch {
      // 任务被删了（或产物已清理）：别每轮启动都去请求一个 404
      state.job = null;
      save();
    }
  }
  setInterval(loadHealth, 20000);
}

boot().catch(e => toast("启动失败：" + e.message, true));
