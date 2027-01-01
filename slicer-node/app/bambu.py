"""Bambu Lab 局域网打印后端：FTPS 上传 + MQTT 开始打印/状态查询。

协议（打印机需开 LAN Only + Developer Mode）：
- FTPS 隐式 TLS，端口 990，用户 bblp，密码 = 打印机访问码（8 位 LAN Access Code）
- MQTT over TLS，端口 8883，同样的账号；命令发 device/<serial>/request，
  状态收 device/<serial>/report

只做三件事：探活、上传（包成 3mf，内含 Metadata/plate_1.gcode）、开始打印。
和 Moonraker 一样，**不会**自动开始打印 —— 必须前端显式 start=true。
"""
from __future__ import annotations

import ftplib
import hashlib
import io
import json
import socket
import ssl
import threading
import time
import uuid
import zipfile
from pathlib import Path
from typing import Any

from .printer import PrinterError

try:  # paho-mqtt 2.x 用 CallbackAPIVersion，1.x 兼容下面
    from paho.mqtt import client as mqtt
except ImportError:  # pragma: no cover
    mqtt = None  # type: ignore


class BambuError(PrinterError):
    pass


_CLIENTS: dict[tuple, dict[str, Any]] = {}
_UPLOADS: dict[tuple[str, str], str] = {}
_LOCK = threading.Lock()


def _host(cfg: dict) -> str:
    h = str(cfg.get("url") or "").strip()
    for p in ("http://", "https://", "ftps://", "ftp://"):
        if h.startswith(p):
            h = h[len(p):]
    return h.strip("/")


def _serial(cfg: dict) -> str:
    return str(cfg.get("serial") or "").strip()


def _code(cfg: dict) -> str:
    return str(cfg.get("access_code") or "").strip()


def _need(cfg: dict) -> None:
    if not _host(cfg):
        raise BambuError("还没配置打印机地址")
    if not _serial(cfg):
        raise BambuError("还没配置打印机序列号")
    if not _code(cfg):
        raise BambuError("还没配置打印机访问码")


# ------------------------------------------------------------------ FTPS


class _ImplicitFTP_TLS(ftplib.FTP_TLS):
    """拓竹 990 是隐式 FTPS，且数据连接要求复用控制连接的 TLS session。"""

    def connect(self, host: str = "", port: int = 0, timeout: float = -999,
                source_address=None):  # type: ignore[override]
        if host:
            self.host = host
        if port > 0:
            self.port = port
        self.sock = socket.create_connection(
            (self.host, self.port),
            timeout if timeout != -999 else None,
            source_address,
        )
        self.af = self.sock.family
        self.ctx = ssl.create_default_context()
        self.ctx.check_hostname = False
        self.ctx.verify_mode = ssl.CERT_NONE
        self.sock = self.ctx.wrap_socket(self.sock, server_hostname=self.host)
        self.file = self.sock.makefile("r", encoding=self.encoding)
        self.welcome = self.getresp()
        return self.welcome

    def ntransfercmd(self, cmd, rest=None):
        conn, size = ftplib.FTP.ntransfercmd(self, cmd, rest)
        if self._prot_p:
            conn = self.ctx.wrap_socket(
                conn, server_hostname=self.host, session=self.sock.session)
        return conn, size


def _ftp(cfg: dict) -> _ImplicitFTP_TLS:
    f = _ImplicitFTP_TLS()
    try:
        f.connect(_host(cfg), int(cfg.get("ftp_port") or 990), timeout=15)
        f.login("bblp", _code(cfg))
        f.prot_p()
    except (OSError, ssl.SSLError, ftplib.Error) as e:
        try:
            f.close()
        except Exception:
            pass
        raise BambuError("连不上打印机 FTPS（%s:990）：%s" % (_host(cfg), e)) from e
    return f


def _remote_name(name: str) -> str:
    """拓竹约定：上传的切片文件命名为 <name>.gcode.3mf。"""
    n = name or "print.gcode"
    low = n.lower()
    if low.endswith(".gcode.3mf"):
        return n
    if low.endswith(".gcode"):
        return n + ".3mf"
    if low.endswith(".3mf"):
        return n[:-4] + ".gcode.3mf"
    return n + ".gcode.3mf"


def _patch_model_id(raw: bytes, model_id: str | None) -> bytes:
    """OrcaSlicer CLI 用 --load-settings 切出的 3mf，slice_info 里 printer_model_id 是空的。
    拓竹固件（尤其 H3C）会校验它，这里补成机器型号（如 N10）。"""
    if not model_id or raw[:2] != b"PK":
        return raw
    try:
        zin = zipfile.ZipFile(io.BytesIO(raw))
        names = zin.namelist()
        if "Metadata/slice_info.config" not in names:
            return raw
        out = io.BytesIO()
        with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as zout:
            for item in zin.infolist():
                data = zin.read(item.filename)
                if item.filename == "Metadata/slice_info.config":
                    data = data.replace(
                        b'<metadata key="printer_model_id" value=""/>',
                        ('<metadata key="printer_model_id" value="%s"/>' % model_id).encode())
                zout.writestr(item, data)
        return out.getvalue()
    except (zipfile.BadZipFile, OSError):
        return raw


def upload(cfg: dict, gcode: Path, filename: str | None = None,
           model_id: str | None = None) -> dict[str, Any]:
    """把 gcode 包成 3mf（Metadata/plate_1.gcode）再 FTPS 上传到打印机根目录。
    如果 gcode 本身就是一个切片 3mf（OrcaSlicer --export-3mf），就原样上传。"""
    _need(cfg)
    raw = Path(gcode).read_bytes()
    remote = _remote_name(filename or Path(gcode).name)
    if raw[:2] == b"PK":  # 已经是 3mf/zip，原样传（必要时补机器型号）
        data = _patch_model_id(raw, model_id)
    else:
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
            z.writestr("Metadata/plate_1.gcode", raw)
        data = buf.getvalue()
    f = _ftp(cfg)
    try:
        f.storbinary("STOR " + remote, io.BytesIO(data), blocksize=16384)
    except (OSError, ftplib.Error, ssl.SSLError) as e:
        raise BambuError("上传到打印机失败：%s" % e) from e
    finally:
        try:
            f.quit()
        except Exception:
            pass
    md5 = hashlib.md5(data).hexdigest().upper()
    _UPLOADS[(_host(cfg), remote)] = md5
    return {"ok": True, "path": remote, "size": len(data), "md5": md5}


# ------------------------------------------------------------------ MQTT


def _client_state(cfg: dict) -> dict[str, Any]:
    if mqtt is None:
        raise BambuError("缺少 paho-mqtt 依赖（需要在容器里安装）")
    _need(cfg)
    key = (_host(cfg), _serial(cfg), _code(cfg))
    with _LOCK:
        st = _CLIENTS.get(key)
        if st and st["client"].is_connected():
            return st
        try:
            c = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2,
                            client_id="orcaweb-" + uuid.uuid4().hex[:10])
        except AttributeError:
            c = mqtt.Client(client_id="orcaweb-" + uuid.uuid4().hex[:10])
        c.username_pw_set("bblp", _code(cfg))
        c.tls_set(cert_reqs=ssl.CERT_NONE)
        c.tls_insecure_set(True)
        st = {"client": c, "report": {}, "lock": threading.Lock(), "at": 0.0}
        topic = "device/%s/report" % _serial(cfg)

        def on_connect(cl, u, flags, rc, props=None):
            cl.subscribe(topic)

        def on_message(cl, u, msg):
            try:
                d = json.loads(msg.payload)
            except Exception:
                return
            if isinstance(d.get("print"), dict):
                with st["lock"]:
                    st["report"].update(d["print"])
                    st["at"] = time.time()

        c.on_connect = on_connect
        c.on_message = on_message
        c.reconnect_delay_set(min_delay=1, max_delay=30)
        try:
            c.connect(_host(cfg), int(cfg.get("mqtt_port") or 8883), keepalive=30)
        except (OSError, ssl.SSLError) as e:
            raise BambuError("连不上打印机 MQTT（%s:8883）：%s" % (_host(cfg), e)) from e
        c.loop_start()
        _CLIENTS[key] = st
        return st


def _report(cfg: dict, timeout: float = 8.0) -> dict[str, Any]:
    st = _client_state(cfg)
    end = time.time() + timeout
    while time.time() < end:
        with st["lock"]:
            if st["report"] and time.time() - st["at"] < 30:
                return dict(st["report"])
        time.sleep(0.2)
    raise BambuError("打印机没有上报状态（超时）")


def _ams_info(p: dict[str, Any]) -> dict[str, Any] | None:
    """从 MQTT 报告解析 AMS 3H（id=32）9 个槽位的耗材信息。"""
    ams = p.get("ams")
    if not isinstance(ams, dict):
        return None
    slots: list[dict[str, Any]] = []
    for u in ams.get("ams") or []:
        if str(u.get("id")) != "32":
            continue
        for tr in u.get("tray") or []:
            try:
                idx = int(tr.get("id"))
            except (TypeError, ValueError):
                continue
            cols = tr.get("cols") or []
            color = None
            if not cols and tr.get("tray_color"):
                cols = [tr["tray_color"]]
            if cols and isinstance(cols[0], str) and len(cols[0]) >= 6:
                color = "#" + cols[0][:6]
            remain = tr.get("remain")
            try:
                remain = int(remain)
            except (TypeError, ValueError):
                remain = None
            material = tr.get("tray_type") or ""
            slots.append({
                "index": idx,
                "material": material,
                "sub": tr.get("tray_sub_brands") or "",
                "color": color,
                "remain": remain,
                "info": tr.get("tray_info_idx") or "",
                "nozzle_min": tr.get("nozzle_temp_min"),
                "nozzle_max": tr.get("nozzle_temp_max"),
                "empty": not material,
            })
    if not slots:
        return None
    slots.sort(key=lambda x: x["index"])
    return {"enabled": True, "unit": 32, "slots": slots}


def ams_snapshot(report, slots):
    trays = {s["index"]: s for s in (_ams_info(report) or {}).get("slots", [])}
    result = {}
    for key in slots:
        tray = trays.get(int(key))
        if not tray or tray["empty"]:
            raise BambuError(f"AMS {key} 号槽没有耗材")
        result[str(key)] = {k: tray.get(k) or "" for k in ("material", "color", "info", "sub")}
    return result


def _publish(cfg: dict, payload: dict, timeout: float = 8.0) -> bool:
    st = _client_state(cfg)
    c = st["client"]
    end = time.time() + timeout
    while not c.is_connected() and time.time() < end:
        time.sleep(0.1)
    if not c.is_connected():
        raise BambuError("MQTT 未连接")
    info = c.publish("device/%s/request" % _serial(cfg), json.dumps(payload), qos=1)
    try:
        info.wait_for_publish(timeout=timeout)
    except (RuntimeError, ValueError) as e:
        raise BambuError("MQTT 发送超时：%s" % e) from e
    return True


def start(cfg: dict, remote_path: str, subtask: str | None = None,
          ams_slot: int | None = None,
          ams_mapping: list[int] | None = None,
          ams_mapping2: list[dict[str, int]] | None = None,
          plate: int = 1, expected_ams: dict | None = None) -> dict[str, Any]:
    """发 project_file 命令开始打印刚上传的 3mf。

    ams_mapping/ams_mapping2 非空时按 project filament 全量发送（混合槽 -1 /
    {255,255}），用于 Direct-3MF 多色/叠色项目；否则走原来的单槽逻辑。
    """
    _need(cfg)
    md5 = _UPLOADS.get((_host(cfg), remote_path))
    if not md5:
        raise BambuError("没有上传记录，无法开始打印（先上传文件）")
    name = subtask or Path(remote_path).stem
    seq = str(int(time.time() * 1000))
    # H3C 的 AMS 3H 是 id=32 的九槽单元，映射编码和普通 AMS 不同：
    # 槽位 N 的 ams_mapping = 28 + (N-1)，且要带 ams_mapping2={ams_id:32,slot_id:N-1}。
    slot = int(ams_slot) if ams_slot is not None else int(cfg.get("ams_slot", 0) or 0)
    is_3h = False
    rep: dict[str, Any] = {}
    try:
        rep = _report(cfg, timeout=6.0)
        ams = rep.get("ams")
        units = ams.get("ams") if isinstance(ams, dict) else []
        is_3h = any(str(u.get("id")) == "32" for u in (units or []))
    except BambuError:
        pass
    full_map = bool(ams_mapping)
    if full_map and not cfg.get("use_ams", True):
        raise BambuError("项目依赖 AMS，请先启用 AMS")
    if full_map and str(rep.get("gcode_state", "")).upper() in ("RUNNING", "PAUSE", "PREPARE"):
        raise BambuError("打印机已有任务，已取消启动")
    if full_map and not is_3h:
        raise BambuError("未确认 AMS 3H 状态，已取消启动")
    if expected_ams and ams_snapshot(rep, expected_ams) != expected_ams:
        raise BambuError("耗材与切片时不同，已取消启动，请重新匹配并切片")
    if full_map and is_3h and (not ams_mapping2 or len(ams_mapping2) != len(ams_mapping)):
        raise BambuError("AMS 映射长度与 ams_mapping2 不一致")
    if is_3h:
        info = _ams_info(rep) or {}
        if full_map:
            for v in ams_mapping:
                if int(v) < 0:
                    continue
                s = int(v) - 28
                if s < 0 or s > 8:
                    raise BambuError("AMS 3H 映射里有非法槽位：%s" % v)
                tray = next((x for x in info.get("slots") or [] if x["index"] == s), None)
                if tray is None or tray.get("empty"):
                    raise BambuError("AMS 3H 的 %d 号打印头没有耗材" % s)
        else:
            tray = next((s for s in info.get("slots") or [] if s["index"] == slot), None)
            if slot < 0 or slot > 8:
                raise BambuError("AMS 3H 槽位必须在 0-8 之间")
            if tray is None or tray.get("empty"):
                raise BambuError("AMS 3H 的 %d 号打印头没有耗材，请换一个槽位" % slot)
    payload = {
        "print": {
            "sequence_id": seq,
            "command": "project_file",
            "param": "Metadata/plate_%d.gcode" % max(1, int(plate or 1)),
            "project_id": "0",
            "profile_id": "0",
            "task_id": "0",
            "subtask_id": "0",
            "subtask_name": name,
            "file": remote_path,
            "url": "ftp:///" + remote_path,
            "md5": md5,
            "bed_type": "textured_plate",
            "bed_leveling": True,
            "flow_cali": False,
            "vibration_cali": False,
            "layer_inspect": False,
            "timelapse": False,
            "use_ams": bool(cfg.get("use_ams", True)),
            "ams_mapping": (list(ams_mapping) if full_map else [28 + slot if is_3h else slot]),
        }
    }
    if is_3h:
        payload["print"]["ams_mapping2"] = (
            list(ams_mapping2) if full_map else [{"ams_id": 32, "slot_id": slot}])
    _publish(cfg, payload)
    return {"ok": True, "published": True, "subtask": name}


def action(cfg: dict, name: str) -> dict[str, Any]:
    name = (name or "").lower()
    cmd = {"pause": "pause", "resume": "resume",
           "cancel": "stop", "stop": "stop"}.get(name)
    if not cmd:
        raise BambuError("拓竹打印机不支持这个动作：%s" % name)
    _publish(cfg, {"print": {"command": cmd, "sequence_id": str(int(time.time() * 1000))}})
    return {"ok": True, "command": cmd}


# ------------------------------------------------------------------ 状态

_STATE_MAP = {
    "IDLE": "ready",
    "PREPARE": "startup",
    "SLICING": "startup",
    "RUNNING": "printing",
    "PAUSE": "paused",
    "FINISH": "complete",
    "FAILED": "error",
    "UNKNOWN": "ready",
}


def _num(v, default=0.0) -> float:
    try:
        return float(v)
    except (TypeError, ValueError):
        return default


_STAGE_TEXT = {
    77: "AMS 准备中",
    82: "等待温度均衡",
}
_HMS_TEXT = {
    "0502-4014": "切片文件不完整（请重新切片，并确认 AMS 槽位/耗材映射与切片一致）",
}


def _hms_code(value: Any) -> str:
    try:
        n = int(value)
    except (TypeError, ValueError):
        return ""
    if n <= 0:
        return ""
    return "%04X-%04X" % ((n >> 16) & 0xFFFF, n & 0xFFFF)


def live(cfg: dict) -> dict[str, Any]:
    p = _report(cfg)
    gs = str(p.get("gcode_state") or "IDLE")
    state = _STATE_MAP.get(gs, "ready")
    stage = p.get("stg_cur")
    stage_text = ""
    try:
        stage_text = _STAGE_TEXT.get(int(stage), "")
    except (TypeError, ValueError):
        pass
    err = ""
    if state == "error":
        parts: list[str] = []
        pe = _hms_code(p.get("print_error"))
        if pe:
            msg = _HMS_TEXT.get(pe, "")
            parts.append("HMS " + pe + ("：" + msg if msg else ""))
        fr = _hms_code(p.get("fail_reason"))
        if fr and fr != pe:
            parts.append("fail_reason " + fr)
        if not parts:
            parts.append("无错误码")
        err = "打印失败（" + "；".join(parts) + "）"
    elif stage_text:
        err = stage_text
    return {
        "ok": True,
        "state": state,
        "state_message": err,
        "filename": p.get("subtask_name") or p.get("gcode_file") or "",
        "progress": _num(p.get("mc_percent")),
        "print_duration": 0,
        "total_duration": 0,
        "filament_used_mm": 0.0,
        "layer": {"current": p.get("layer_num"), "total": p.get("total_layer_num")},
        "extruders": [{
            "name": "nozzle",
            "temp": round(_num(p.get("nozzle_temper")), 1),
            "target": round(_num(p.get("nozzle_target_temper")), 1),
        }],
        "bed": {
            "temp": round(_num(p.get("bed_temper")), 1),
            "target": round(_num(p.get("bed_target_temper")), 1),
        },
        "chamber": {
            "name": "chamber",
            "temp": round(_num(p.get("chamber_temper")), 1),
            "target": 0.0,
        } if p.get("chamber_temper") is not None else None,
        "position": [0.0, 0.0, 0.0],
        "homed_axes": "",
        "speed_factor": round(_num(p.get("spd_mag"), 100.0), 1),
        "extrude_factor": 100.0,
        "fan": 0.0,
        "bambu": {
            "gcode_state": gs,
            "remaining_min": p.get("mc_remaining_time"),
            "fail_reason": p.get("fail_reason"),
            "print_error": p.get("print_error"),
            "sdcard": p.get("sdcard"),
        },
        "stage": stage,
        "stage_text": stage_text,
        "print_error": p.get("print_error"),
        "print_error_code": _hms_code(p.get("print_error")),
        "ams": _ams_info(p),
    }


def ping(cfg: dict) -> dict[str, Any]:
    p = _report(cfg, timeout=8.0)
    return {
        "ok": True,
        "state": str(p.get("gcode_state") or "IDLE"),
        "nozzle": round(_num(p.get("nozzle_temper")), 1),
        "bed": round(_num(p.get("bed_temper")), 1),
        "software": str(p.get("ver") or p.get("sw_ver") or ""),
        "serial": _serial(cfg),
        "name": p.get("subtask_name") or "",
    }


def history(cfg: dict, limit: int = 10) -> list[dict[str, Any]]:
    return []


def unsupported(feature: str) -> None:
    raise BambuError("拓竹打印机暂不支持「%s」（需要 Moonraker/Klipper 才有的接口）" % feature)
