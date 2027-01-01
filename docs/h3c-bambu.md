# H3C / Bambu Lab、直接 3MF 与颜色效果（v0.12.0）

这份文档记录 0.12.0 新增的 H3C（拓竹局域网协议）打印、直接 3MF 项目、
AMS 9 槽和摆盘颜色效果耗材。H3C 固件和拓竹 LAN 协议高度接近，所以两者共用
`app/bambu.py` 的上传/打印代码；但**颜色效果、直接项目叠色和 H3C 多色 3MF 目前只支持 H3C 机型**。

## 1. 和 Voron 流程的区别

| 项目 | Voron / Moonraker | H3C / Bambu Lab |
| --- | --- | --- |
| 切片程序 | 容器内 `/opt/orca/bin/orca-slicer`（默认 2.4.2） | 挂载 `/opt/orca-h3c/AppRun`（2.6.0-dev，带 H3C 支持） |
| 上传 | Moonraker HTTP | 隐式 FTPS（990） |
| 开始打印 | Moonraker `/printer/print/start` | MQTT over TLS（8883） |
| 切片产物 | `plate_1.gcode` | 需要带 slice_info 的 `plate.3mf`；CLI 用 `--export-3mf plate.3mf` |
| 多色 | `--load-filaments` 多个 filament | H3C AMS 9 槽；普通多色暂未打通，颜色效果/直接 3MF 走 AMS 映射 |
| 访问安全 | API key（可选） | 局域网访问码；只存 `/data/printers.json`，接口返回 `***` |

## 2. 前置条件

1. 打印机打开 **LAN Only** 和 **Developer Mode**（拓竹/H3C 的局域网控制都要求）。
2. 准备一个带 H3C 支持的 OrcaSlicer 2.6.0-dev 解包目录。仓库不包含这个二进制。
   当前 compose 示例：

   ```yaml
   volumes:
     - ../../orca-h3c/squashfs-root:/opt/orca-h3c:ro
   environment:
     ORCA_BIN: "/opt/orca-h3c/AppRun"
   ```

   没有 H3C 目录时，默认的 `make appimage` 仍然只能下载 2.4.2，H3C 相关机型无法正确切片；
   普通 Voron 流程不受影响。

3. Python 依赖里已加入 `paho-mqtt>=2.0,<3`（`requirements.txt`）。
4. 安装内置 H3C profile（会随镜像/代码复制）：
   - 机器：`profiles/machine/h3c-0.4.json`
   - 工艺：`profiles/process/h3c-020-standard.json`
   - 耗材：`profiles/filament/h3c-*.json`，包括常见 PLA/PETG/ABS/ASA/TPU 和
     `h3c-ams-*` 的 AMS 预设。

## 3. 打印机配置

页面「打印机」里填写，或直接调接口：

```bash
curl -X PUT http://<nas>:8039/printer \
  -H 'Content-Type: application/json' \
  -d '{
    "type": "bambu",
    "name": "H3C",
    "url": "192.168.1.50",
    "serial": "打印机序列号",
    "access_code": "8 位 LAN 访问码",
    "ftp_port": 990,
    "mqtt_port": 8883,
    "ams_slot": 0
  }'
```

- `type` 必须是 `bambu`，否则 `/printer/test`、`/jobs/{id}/print` 不会走 FTPS/MQTT。
- `serial` 和 `access_code` 必填；`access_code` 是敏感信息，`GET /printer` 返回时会打码。
- `ams_slot` 是默认槽位，范围 0..8；切片任务带 `ams:<n>` 时以任务为准。
- `POST /printer/test` 会通过 MQTT 读一次状态来确认连通性。

## 4. 直接 3MF 项目

普通「切片」流程会把 3MF 拆成部件再拼盘，这会丢掉 3D 涂色、混合耗材槽和 H3C 盘布局。
带预涂色 / 混色的 3MF 走“直接项目”：

- `GET /models/{name}/project`：读原文件的盘、耗材、涂色/混色元数据，不改原文件。
- `POST /project/slice`：只替换 project 内的耗材和叠色设置，几何、`3D/`、paint、盘布局保持原样。

```json
{
  "file": "painted.3mf",
  "machine": "h3c-0.4",
  "process": "h3c-020-standard",
  "plate": 1,
  "plan": {
    "base": {"1": 0, "2": 1},
    "mixes": [
      {"index": 3, "components": [1, 2], "ratios": [0.6, 0.4], "gradient": false}
    ],
    "effect": {"mode": "gradient", "extra": [2], "gradient_start": 0.01, "gradient_end": 0.99}
  }
}
```

约束：

- 当前只支持 **H3C 机型 + `printer.type=bambu`**，因为 project 里的 filament index
  需要映射到真实 AMS 槽位。
- 需要能连上打印机读取 AMS 实时槽位；否则直接报错，不会猜颜色。
- 原始 3MF 的几何/涂色不重建；替换的是 `Metadata/project_settings.config` 与
  H3C 需要的 filament/喷头映射。
- 多色切片结果必须带热端映射；打印时使用项目保存的 `ams_mapping`，
  不再走“单色任务默认槽位”的旧路径。

## 5. 摆盘页颜色效果耗材

在摆盘页的耗材列表里点“新增耗材”，选择 **混色 / 渐变色**，再从现有 AMS 9 个槽位里选
2 或 3 个作为组件。前端会用 `effect:<id>` 作为虚拟耗材 token，配置保存在
`state.plate.effects`，随 `/plate/slice` 的 `effects` 一起发到后端。

```json
{
  "filaments": ["effect:1720000000000"],
  "effects": {
    "effect:1720000000000": {
      "mode": "gradient",
      "components": [0, 1],
      "ratios": [0.6, 0.4],
      "gradient_start": 0.01,
      "gradient_end": 0.99
    }
  }
}
```

- **混色**：按比例组成虚拟耗材，比例写进 project 的 `filament_mixed_*`。
- **渐变**：两个组件各占 50%，权重随打印高度在 `gradient_start`/`gradient_end`（1%~99%）之间变化。
- 组件来自 AMS 实时槽位：槽位不可用或无耗材时会拒绝切片。
- 一个任务可以带多个 `effect:` 虚拟耗材；它们只对 H3C 机型生效。
- 这是“切片结果里的组合色”：H3C 固件最终如何消耗/换料取决于它自己的
  mixed-filament 支持；预览页显示的是按层高的合成色，不等于实拍颜色。

## 6. 预览

H3C 的 gcode 用 `; CHANGE_LAYER`、`; Z_HEIGHT:` 和 `; FEATURE:` 标记，
`app/gcode.py` 已按这个格式解析，预览二进制格式为 v7。

`GET /jobs/{id}/preview` 比旧版多两个字段：

- `tool_colors`：每个挤出机/槽位的实际颜色，来自 `filament_*.json`。
- `effect`：颜色效果描述：`mode`、`tools`、`colors`、`ratios`、`gradient_start`、
  `gradient_end`。

viewer 的着色列表里有：

- **挤出机**：显示 AMS 实际颜色（不再是一项橙色）。
- **颜色效果**：混色按比例、渐变按真实层高 z 计算组件权重后合成：
  `w = start + (end - start) * clamp((z - z0) / (z1 - z0))`。
  层 z 范围取 `index.layers`，不使用 3MF 的 bbox（H3C 文件 bbox z 可能异常）。
- 普通任务没有 `effect` 时，选择器里不会强制出现“颜色效果”。

## 7. 打印安全

- `POST /jobs/{id}/print` 默认**只上传**，不开始打印；只有 `start=true` 才下发开始命令。
- H3C 打印要求 H3C 机型任务 + `type=bambu` 配置，两者不匹配会直接 409。
- 普通 H3C 多色任务没有 AMS 映射时会拒绝开始打印；请用颜色效果或直接 3MF 项目。
- 这不是 H3C 官方 LAN API 的完整实现；固件升级后协议/字段可能变化。首次使用建议先只上传，
  在打印机上确认文件再手动开始。

## 8. 已知限制与验证范围

- 颜色效果、直接项目叠色只支持 H3C；没有 H3C 打印机时只能验证切片和预览数据。
- H3C 实机多色混色/渐变的物理效果尚未做完整实打印验证；预览是合成色。
- 2.6.0-dev H3C 二进制不随仓库分发，来源和解包位置需自行准备。
- AMS 9 槽映射依赖实时 MQTT 状态；打印机离线/睡眠时颜色效果切片会失败。
- 已完成的验证：H3C 2.6.0-dev 切片、`plate.3mf` 导出、机内 AMS 颜色读取、
  `tool_colors`/`effect` 接口、viewer 的混色/渐变显示；没有由本仓库自动开始过实际打印。
