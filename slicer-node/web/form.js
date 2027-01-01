// schema 驱动的表单：一份配置里几百个参数，靠 /schema 的元数据自动选控件。
// 用它的地方有两处：配置编辑页、切片页的「参数覆盖」。

const UNIT_FIX = { "mm/s²": "mm/s²", "%": "%" };
let dlSeq = 0;

function attachValueList(wrap, inp, key, def) {
  const vals = def.vals || [];
  if (!vals.length) return;
  const dl = el("datalist");
  dl.id = "dl-" + String(key).replace(/[^a-zA-Z0-9_-]/g, "_") + "-" + (++dlSeq);
  const labels = def.vlbl_zh || def.vlbl || [];
  vals.forEach((v, i) => {
    const o = el("option");
    o.value = v;
    o.label = labels[i] || v;
    dl.append(o);
  });
  inp.setAttribute("list", dl.id);
  wrap.append(dl);
}

export function isSimple(def) {
  const m = def.mode || "simple";
  return m === "simple" || m === "beginner";
}

// ---------------------------------------------------------------- Bambu Studio 式工艺布局
// Orca 的参数 schema 只有 Quality/Strength/Speed/Support/Others 这类一级分类，
// 没有 Bambu Studio 里的二级小节；这里按参数族补一层逻辑分组，页面再按
// 质量/强度/速度/支撑/其他做顶部标签页。
const BAMBU_TABS = [
  { id: "quality", title: "质量" },
  { id: "strength", title: "强度" },
  { id: "speed", title: "速度" },
  { id: "support", title: "支撑" },
  { id: "others", title: "其他" },
];

const BAMBU_SECTION_ORDER = {
  quality: ["层高与线宽", "接缝", "熨烫", "墙生成", "精度与补偿", "表面处理", "悬垂", "其他"],
  strength: ["墙", "顶层/底层", "填充", "桥接", "其他"],
  speed: ["速度", "加速度", "Jerk/缓冲", "冷却", "其他"],
  support: ["树状支撑", "Brim", "支撑", "裙边与底垫", "其他"],
  others: ["擦料塔", "流量", "换料/回抽", "G-code / 输出", "多材料/互锁", "打印床", "其他"],
};

const BAMBU_SECTION_RULES = {
  quality: [
    ["层高与线宽", /(^|_)(layer_height|line_width)(_|$)|^initial_layer_print_height$/],
    ["接缝", /seam/],
    ["熨烫", /ironing/],
    ["墙生成", /wall_generator|wall_transition|wall_direction|wall_distribution|only_one_wall|precise_outer_wall|scarf|wipe_|reduce_crossing_wall/],
    ["精度与补偿", /precision|compensation|elefant|slice_closing|resolution|arc_fitting|wall_sequence|wall_maximum|overhang_reverse|smoothing|polygon|rachis|gap_fill|top_surface_expansion|bottom_surface_expansion|min_bead|min_feature|min_length|hole_to_polyhole|small_area|precise_z_height|filter_out_gap_fill/],
    ["表面处理", /fuzzy_skin|spiral_mode/],
    ["悬垂", /overhang/],
    ["其他", /.*/],
  ],
  strength: [
    ["墙", /(^|_)(wall|wall_loops|thin_wall|only_one_wall|fill_multiline)(_|$)/],
    ["顶层/底层", /top_shell|bottom_shell|top_surface|bottom_surface|shell/],
    ["填充", /infill|fill_|gyroid|lateral_lattice|internal_solid|sparse_infill|lightning|mmu_segmented_region/],
    ["桥接", /bridge/],
    ["其他", /.*/],
  ],
  speed: [
    ["速度", /speed|volumetric_speed|junction_deviation|small_perimeter_threshold/],
    ["加速度", /acceleration|accel/],
    ["Jerk/缓冲", /jerk|scv|square_corner/],
    ["冷却", /cooling|fan_|slow_down_for_curled/],
    ["其他", /.*/],
  ],
  support: [
    ["树状支撑", /tree_support/],
    ["Brim", /brim/],
    ["支撑", /support|max_bridge_length/],
    ["裙边与底垫", /skirt|draft_shield|raft_|pad_/],
    ["其他", /.*/],
  ],
  others: [
    ["擦料塔", /prime_tower|wipe_tower|purge_|flush_|tower/],
    ["流量", /flow_ratio|flowrate|flow_rate|extrusion_rate_smoothing|max_volumetric_extrusion_rate_slope|calib_flowrate|set_other_flow_ratios/],
    ["G-code / 输出", /gcode|post_process|filename_format|notes|label_objects/],
    ["换料/回抽", /filament_|change_filament|toolchange|retract|ramming|loading_speed|unloading_speed|wipe|ooze_prevention/],
    ["多材料/互锁", /interlocking|mmu_|single_extruder_multi_material|print_extruder|prime_volume|preheat_|standby_temperature|wiping_volumes|timelapse|print_order|print_sequence|exclude_object|enable_wrapping_detection/],
    ["打印床", /curr_bed_type|bed_|plate_/],
    ["其他", /.*/],
  ],
};

function bambuProcessTab(key, meta) {
  if (/^(tree_support|brim_|pad_)/.test(key)) return "support";
  if (/^(prime_tower|wipe_tower)/.test(key)) return "others";
  const cat = String((meta && (meta.cat_zh || meta.cat)) || "");
  if (/支撑|support/i.test(cat)) return "support";
  if (/强度|strength/i.test(cat)) return "strength";
  if (/质量|quality|层和墙/i.test(cat)) {
    // 桥接填充属于强度；schema 里 bridge_flow 被归到质量，这里按参数族纠正。
    if (/bridge/.test(key)) return "strength";
    return "quality";
  }
  if (/速度|speed/i.test(cat)) return "speed";
  if (/speed|acceleration|junction_deviation|volumetric_extrusion_rate_slope|small_perimeter_threshold|slowdown_for_curled_perimeters/.test(key)) return "speed";
  if (/skirt|draft_shield|raft_|pad_/.test(key)) return "support";
  if (/fuzzy_skin|spiral_mode|resolution|enable_arc_fitting|precise_outer_wall|precise_z_height|wall_|only_one_wall|min_bead_width|min_feature_size|min_length|hole_to_polyhole|small_area/.test(key)) return "quality";
  return "others";
}

function bambuProcessSection(tabId, key) {
  for (const [title, re] of (BAMBU_SECTION_RULES[tabId] || [])) {
    if (re.test(key)) return title;
  }
  return "其他";
}

/**
 * 将一组 process 参数 key 按 Bambu Studio 的质量/强度/速度/支撑/其他分层。
 * @param {object} params  key -> schema 元数据
 * @param {string[]} keys  按 schema 顺序排列的参数名
 * @returns {{tabs:{id:string,title:string}[], groups:{cat:string,keys:string[],tab:string,tabTitle:string}[]}}
 */
export function buildBambuProcessLayout(params, keys) {
  const tabMaps = new Map();
  for (const k of keys) {
    const meta = params[k] || {};
    const tabId = bambuProcessTab(k, meta);
    const section = bambuProcessSection(tabId, k);
    if (!tabMaps.has(tabId)) tabMaps.set(tabId, new Map());
    const secMap = tabMaps.get(tabId);
    if (!secMap.has(section)) secMap.set(section, []);
    secMap.get(section).push(k);
  }
  const tabs = [];
  const groups = [];
  for (const t of BAMBU_TABS) {
    const secMap = tabMaps.get(t.id);
    if (!secMap || !secMap.size) continue;
    const order = BAMBU_SECTION_ORDER[t.id] || [];
    const titles = [
      ...order.filter((s) => secMap.has(s)),
      ...[...secMap.keys()].filter((s) => !order.includes(s)),
    ];
    if (!titles.length) continue;
    tabs.push(t);
    for (const title of titles) {
      for (const k of secMap.get(title)) {
        let g = groups.find((x) => x.tab === t.id && x.cat === title);
        if (!g) {
          g = { cat: title, keys: [], tab: t.id, tabTitle: t.title };
          groups.push(g);
        }
        g.keys.push(k);
      }
    }
  }
  return { tabs, groups };
}

// Orca 的 preset 里布尔存成字符串（"0"/"1"），而 Boolean("0") === true。
// 不解析就会把所有「关闭」的开关都渲染成勾选 + 开——用户以为开了，实际没开。
export function asBool(v) {
  if (v == null) return false;
  if (typeof v === "boolean") return v;
  if (typeof v === "number") return v !== 0;
  const s = String(v).trim().toLowerCase();
  return !(s === "" || s === "0" || s === "false" || s === "no" || s === "off" || s === "none");
}

// Orca 的向量型参数在 preset JSON 里经常被写成标量字符串（SimplyPrint 导出尤其多）：
// 比如 nozzle_temperature 存成 "210"、default_filament_colour 存成 "#00AE42"、
// filament_ramming_parameters 存成 "120 100 6.6 ..."。渲染前统一摊平成数组，
// 否则 `.join` 会 TypeError 直接打断整个表单。
function toArr(value) {
  if (value == null) return [];
  if (Array.isArray(value)) return value;
  if (typeof value === "string") {
    const s = value.trim();
    if (s === "") return [];
    return s.split(/[\s,]+/).filter(Boolean);
  }
  return [value];
}

function el(tag, cls, txt) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (txt != null) e.textContent = txt;
  return e;
}

function labelOf(def, key) {
  return def.zh || def.label || key;
}

function controlFor(key, def, value, onSet) {
  const t = def.t || "string";
  const vals = def.vals || [];
  const vlbl = def.vlbl_zh || def.vlbl || [];

  if (t === "bool") {
    const wrap = el("div", "ctl");
    const cb = el("input");
    cb.type = "checkbox";
    cb.checked = asBool(value);
    cb.onchange = () => onSet(cb.checked);
    wrap.append(cb, el("span", "hint", cb.checked ? "开" : "关"));
    cb.addEventListener("change", () => { wrap.lastChild.textContent = cb.checked ? "开" : "关"; });
    return wrap;
  }

  if (t === "enum" && vals.length) {
    const wrap = el("div", "ctl");
    const sel = el("select");
    vals.forEach((v, i) => {
      const o = el("option", null, vlbl[i] || v);
      o.value = v;
      sel.append(o);
    });
    sel.value = String(value ?? vals[0]);
    sel.onchange = () => onSet(sel.value);
    wrap.append(sel);
    return wrap;
  }

  if (t === "int" || t === "float" || t === "percent") {
    const wrap = el("div", "ctl");
    const inp = el("input");
    inp.type = "number";
    inp.step = t === "int" ? "1" : (def.step || "0.01");
    if (def.min != null) inp.min = def.min;
    if (def.max != null) inp.max = def.max;
    inp.value = value ?? "";
    inp.onchange = () => {
      const raw = inp.value.trim();
      if (raw === "") return onSet(undefined);
      onSet(t === "int" ? parseInt(raw, 10) : parseFloat(raw));
    };
    attachValueList(wrap, inp, key, def);
    wrap.append(inp);
    const unit = def.unit || (t === "percent" ? "%" : "");
    if (unit) wrap.append(el("span", "unit", unit));
    return wrap;
  }

  if (t === "float_or_percent") {
    const wrap = el("div", "ctl");
    const inp = el("input");
    inp.value = value ?? "";
    inp.placeholder = "数值或 50%";
    inp.onchange = () => {
      const raw = inp.value.trim();
      if (raw === "") return onSet(undefined);
      onSet(/%$/.test(raw) ? raw : parseFloat(raw));
    };
    attachValueList(wrap, inp, key, def);
    wrap.append(inp, el("span", "unit", def.unit || "mm / %"));
    return wrap;
  }

  // percents 是「向量百分比」（Orca 里按挤出机存成 ["100%", "98%"]），但耗材级的
  // 收缩率一个耗材只有一个值，用逗号 textarea 填实在太难用了 —— 单值时给数字输入框。
  // 回写时保持原形态：原来是数组还数组，原来是标量字符串还标量字符串。
  if (t === "percents") {
    const arr = toArr(value);
    if (arr.length <= 1) {
      const wrap = el("div", "ctl");
      const inp = el("input");
      inp.type = "number";
      inp.step = def.step || "0.1";
      if (def.min != null) inp.min = def.min;
      if (def.max != null) inp.max = def.max;
      inp.value = arr.length ? String(arr[0]).replace(/%/g, "").trim()
        : (def.def != null ? String(def.def) : "");
      inp.onchange = () => {
        const raw = inp.value.trim();
        if (raw === "") return onSet(undefined);
        const n = parseFloat(raw);
        if (!Number.isFinite(n)) return;
        const p = String(n) + "%";
        onSet(Array.isArray(value) ? [p] : (typeof value === "string" ? p : [p]));
      };
      wrap.append(inp, el("span", "unit", def.unit || "%"));
      if (def.min != null || def.max != null) {
        wrap.append(el("span", "hint", `${def.min ?? ""}~${def.max ?? ""}，100 = 不补偿`));
      }
      return wrap;
    }
  }

  if (t === "strings" || t === "enums" || t === "ints" || t === "floats"
      || t === "bools" || t === "points" || t === "percents" || t === "points3") {
    const arr = toArr(value);
    const ta = el("textarea");
    ta.rows = Math.min(6, Math.max(2, arr.length || 1));
    if (t === "points" || t === "points3") {
      ta.value = arr.map(p => Array.isArray(p) ? p.join(",") : p).join("\n");
      ta.placeholder = "每行一个点：x,y";
    } else if (t === "floats" || t === "ints" || t === "percents") {
      ta.value = arr.join(", ");
      ta.placeholder = "逗号分隔（多挤出机按顺序）";
    } else if (t === "bools") {
      ta.value = arr.map(v => (v && v !== "0" && v !== "false" && v !== 0) ? 1 : 0).join(", ");
    } else {
      ta.value = arr.join("\n");
    }
    ta.onchange = () => {
      const raw = ta.value.trim();
      if (!raw) return onSet(undefined);
      if (t === "points" || t === "points3") {
        onSet(raw.split("\n").map(l => l.split(/[\s,]+/).filter(Boolean).map(Number)));
      } else if (t === "strings" || t === "enums") {
        onSet(raw.split("\n").map(s => s.trim()).filter(Boolean));
      } else if (t === "bools") {
        onSet(raw.split(/[\s,]+/).filter(Boolean).map(v => v !== "0" && v !== "false"));
      } else if (t === "ints") {
        onSet(raw.split(/[\s,]+/).filter(Boolean).map(v => parseInt(v, 10)));
      } else if (t === "percents") {
        onSet(raw.split(/[\s,]+/).filter(Boolean).map(v => v.endsWith("%") ? v : String(v) + "%"));
      } else {
        onSet(raw.split(/[\s,]+/).filter(Boolean).map(Number));
      }
    };
    return ta;
  }

  // string / 未知类型
  const isGcode = /gcode|_g$/.test(key) || (typeof value === "string" && value.includes("\n"));
  if (isGcode) {
    const ta = el("textarea");
    ta.rows = 4;
    ta.value = value ?? "";
    ta.onchange = () => onSet(ta.value === "" ? undefined : ta.value);
    return ta;
  }
  const wrap = el("div", "ctl");
  const inp = el("input");
  inp.value = value ?? "";
  inp.onchange = () => onSet(inp.value === "" ? undefined : inp.value);
  wrap.append(inp);
  if (def.unit) wrap.append(el("span", "unit", def.unit));
  return wrap;
}

/**
 * @param container 目标容器
 * @param data      {groups:[{cat,keys}], params:{key:def}}
 * @param doc       当前值对象（会被就地修改）
 * @param opts      {mode, search, onEdit(key, value)}
 */
export function renderForm(container, data, doc, opts) {
  const mode = opts.mode || "simple";
  const q = (opts.search || "").trim().toLowerCase();
  const tabs = opts.tabs || [];
  const tabbed = tabs.length > 0 && !q;
  container.textContent = "";
  let shown = 0;

  let bar = null;
  let bodies = null;
  const visibleByTab = new Map();
  if (tabbed) {
    bar = el("div", "form-tabs");
    container.append(bar);
    bodies = new Map();
    for (const t of tabs) {
      const b = el("button", "form-tab", t.title);
      b.type = "button";
      b.dataset.tab = t.id;
      bar.append(b);
      const body = el("div", "tab-body");
      body.dataset.tab = t.id;
      body.style.display = "none";
      container.append(body);
      bodies.set(t.id, body);
      visibleByTab.set(t.id, 0);
    }
  }

  for (const g of data.groups || []) {
    const keys = g.keys.filter(k => {
      const d = data.params[k] || {};
      if (d.t === "meta" && !(opts.showMeta)) return false;
      if (mode === "simple" && !isSimple(d)) return false;
      if (!q) return true;
      const hay = (k + " " + (d.zh || "") + " " + (d.label || "") + " " + (d.tip_zh || d.tip || "")).toLowerCase();
      return hay.includes(q);
    });
    if (!keys.length) continue;

    const sec = el("section", "grp" + ((q || tabbed || shown < 2) ? " open" : ""));
    const h = el("h3");
    const title = q && g.tabTitle ? `${g.tabTitle} · ${g.cat}` : g.cat;
    h.append(el("span", null, title), el("span", "n", keys.length + " 项"));
    h.onclick = () => sec.classList.toggle("open");
    const body = el("div", "body");

    for (const k of keys) {
      const def = data.params[k] || {};
      const row = el("div", "field");
      const lbl = el("div", "lbl");
      const b = el("b", null, labelOf(def, k));
      lbl.append(b, el("code", null, k));
      const box = el("div");
      const ctl = controlFor(k, def, doc[k], (v) => {
        if (v === undefined) delete doc[k];
        else doc[k] = v;
        row.classList.add("changed");
        opts.onEdit && opts.onEdit(k, v);
      });
      box.append(ctl);
      const tip = def.tip_zh || def.tip;
      if (tip) box.append(el("div", "tip clip", tip));
      row.append(lbl, box);
      body.append(row);
      shown++;
    }
    sec.append(h, body);
    const target = (tabbed && g.tab && bodies && bodies.get(g.tab)) || container;
    target.append(sec);
    if (tabbed && g.tab) visibleByTab.set(g.tab, (visibleByTab.get(g.tab) || 0) + keys.length);
  }

  if (!shown) {
    container.append(el("div", "hint", q ? "没匹配到参数" : "这个视图下没有可改的参数，切到「全部」看看"));
  }

  if (tabbed && bar && bodies) {
    // 空标签（当前模式下没有任何参数）不显示；保留上次停留的标签。
    let active = tabs.find(t => t.id === container.dataset.formTab && visibleByTab.get(t.id) > 0);
    if (!active) active = tabs.find(t => visibleByTab.get(t.id) > 0);
    if (active) {
      container.dataset.formTab = active.id;
      for (const t of tabs) {
        const btn = bar.querySelector(`button[data-tab="${t.id}"]`);
        if (!visibleByTab.get(t.id)) {
          if (btn) btn.style.display = "none";
          const bd = bodies.get(t.id);
          if (bd) bd.style.display = "none";
          continue;
        }
        if (btn) btn.classList.toggle("on", t.id === active.id);
        const bd = bodies.get(t.id);
        if (bd) bd.style.display = t.id === active.id ? "" : "none";
      }
      bar.querySelectorAll("button").forEach(btn => {
        btn.onclick = () => {
          const id = btn.dataset.tab;
          container.dataset.formTab = id;
          bar.querySelectorAll("button").forEach(x => x.classList.toggle("on", x === btn));
          for (const t of tabs) {
            const bd = bodies.get(t.id);
            if (bd) bd.style.display = t.id === id ? "" : "none";
          }
        };
      });
    } else {
      bar.style.display = "none";
    }
  }
  return shown;
}
