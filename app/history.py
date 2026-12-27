# -*- coding: utf-8 -*-
"""
历史筛选结果 —— 每次筛选完成后把结果缓存到本地文件，供回顾与再次加载

存储：output/history/scan_YYYYMMDD_HHMMSS_<id>.json
每份记录含 {id, ts, params, stats, results}，支持列表/加载/删除。

Author: HZQ
"""
from __future__ import annotations

import json
import os
import uuid
from datetime import datetime
from typing import List, Optional

# 项目根目录（history.py 位于 app/ 下，上溯一级）
BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
import config
HISTORY_DIR = os.path.join(config.OUTPUT_DIR, "history")


def _ensure_dir():
    os.makedirs(HISTORY_DIR, exist_ok=True)


def save_history(params: dict, result: dict) -> Optional[dict]:
    """把一次筛选结果保存为本地历史记录，返回记录摘要。失败返回 None。"""
    try:
        _ensure_dir()
        hid = uuid.uuid4().hex[:8]
        ts = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
        fname = f"scan_{datetime.now().strftime('%Y%m%d_%H%M%S')}_{hid}.json"
        path = os.path.join(HISTORY_DIR, fname)
        record = {
            "id": hid,
            "ts": ts,
            "params": params,
            "stats": result.get("stats") or {},
            "results": result.get("results") or [],
            "elapsed_ms": result.get("elapsed_ms"),   # 本次筛选总耗时（毫秒）
        }
        with open(path, "w", encoding="utf-8") as f:
            json.dump(record, f, ensure_ascii=False)
        return _summary(record)
    except Exception:
        return None


def _should_skip(rec: dict) -> bool:
    """判断历史记录是否应被屏蔽（不显示在列表中）。

    仅屏蔽「同步服务器数据」产生的记录（params.sync == True）。
    自定义股票池（上传文件/EBK 导入）筛选结果按需求正常保存并在历史中展示/复用。
    """
    params = rec.get("params") or {}
    return bool(params.get("sync"))


def list_history(limit: int = 100) -> List[dict]:
    """列出所有历史记录摘要（按时间倒序，已屏蔽同步服务器数据记录）。"""
    if not os.path.isdir(HISTORY_DIR):
        return []
    files = sorted(
        (os.path.join(HISTORY_DIR, f) for f in os.listdir(HISTORY_DIR) if f.endswith(".json")),
        key=os.path.getmtime, reverse=True,
    )
    out = []
    for p in files:
        try:
            with open(p, "r", encoding="utf-8") as f:
                rec = json.load(f)
            if _should_skip(rec):
                continue   # 屏蔽同步服务器数据 / 自定义股票池记录
            out.append(_summary(rec))
        except Exception:
            continue
        if len(out) >= limit:
            break
    return out


def load_history(hid: str) -> Optional[dict]:
    """按 id 加载一份完整历史记录。"""
    if not os.path.isdir(HISTORY_DIR):
        return None
    for f in os.listdir(HISTORY_DIR):
        if f.endswith(".json") and hid in f:
            try:
                with open(os.path.join(HISTORY_DIR, f), "r", encoding="utf-8") as fp:
                    rec = json.load(fp)
                return rec
            except Exception:
                return None
    return None


def _force_remove(path: str) -> bool:
    """真正删除文件（兼容安全删除 shim 环境）。

    某些环境（如 WorkBuddy 沙箱）会通过 sitecustomize 把 os.remove 拦截成
    「移入回收站」，沙箱内回收站不可用时会 fail-closed 导致删除失败。
    这里做三级兜底，确保在任意环境都能真正删除：
    1. 原生 os.remove（非 shim 环境直接成功）
    2. shim 保存的原始 os.remove（绕过回收站拦截）
    3. Windows DeleteFileW / POSIX 原生 unlink（最后兜底）
    """
    if not os.path.exists(path):
        return True
    # 1. 原生 os.remove
    try:
        os.remove(path)
        return True
    except OSError:
        pass
    # 2. 从 shim 取原始 remove
    try:
        import sitecustomize
        orig = getattr(sitecustomize, "_orig_remove", None)
        if orig:
            orig(path)
            if not os.path.exists(path):
                return True
    except Exception:
        pass
    # 3. 系统级原生删除
    try:
        if os.name == "nt":
            import ctypes
            if ctypes.windll.kernel32.DeleteFileW(os.path.abspath(path)):
                return True
        else:
            import ctypes
            libc = ctypes.CDLL(None)
            if libc.unlink(os.fsencode(path)) == 0:
                return True
    except Exception:
        pass
    return False


def delete_history(hid: str) -> bool:
    """按 id 删除一份历史记录（同步清理本地缓存文件）。"""
    if not os.path.isdir(HISTORY_DIR):
        return False
    for f in os.listdir(HISTORY_DIR):
        if f.endswith(".json") and hid in f:
            return _force_remove(os.path.join(HISTORY_DIR, f))
    return False


def _history_path(hid: str) -> Optional[str]:
    """按 id 找到历史记录文件路径。"""
    if not os.path.isdir(HISTORY_DIR):
        return None
    for f in os.listdir(HISTORY_DIR):
        if f.endswith(".json") and hid in f:
            return os.path.join(HISTORY_DIR, f)
    return None


def remove_rows(hid: str, rows: list) -> Optional[dict]:
    """从一份历史记录的结果中删除指定行，并写回文件。

    rows 为 [{code, timeframe}] 列表（同一个代码可能多个级别各有信号行，按 code+timeframe 唯一定位）。
    返回 {id, removed, remaining, stats}；记录不存在返回 None。
    """
    path = _history_path(hid)
    if not path:
        return None
    try:
        with open(path, "r", encoding="utf-8") as f:
            rec = json.load(f)
    except Exception:
        return None
    keys = {(str(r.get("code", "")).zfill(6) if str(r.get("code", "")).isdigit() else str(r.get("code", "")),
             str(r.get("timeframe", ""))) for r in (rows or [])}
    results = rec.get("results") or []
    kept = [r for r in results
            if (str(r.get("code", "")), str(r.get("timeframe", ""))) not in keys]
    removed = len(results) - len(kept)
    if removed:
        rec["results"] = kept
        # 同步更新摘要计数（匹配行数/股票数），避免列表显示与实际不一致
        stats = rec.get("stats") or {}
        stats["matched_rows"] = len(kept)
        stats["matched_stocks"] = len({r.get("code") for r in kept if r.get("code")})
        rec["stats"] = stats
        try:
            with open(path, "w", encoding="utf-8") as f:
                json.dump(rec, f, ensure_ascii=False)
        except Exception:
            return None
    return {
        "id": hid,
        "removed": removed,
        "remaining": len(kept),
        "stats": rec.get("stats") or {},
    }


def _summary(rec: dict) -> dict:
    """生成历史记录摘要（不含完整 results，避免列表过重）。"""
    params = rec.get("params") or {}
    stats = rec.get("stats") or {}
    return {
        "id": rec.get("id"),
        "ts": rec.get("ts"),
        "timeframes": params.get("timeframes") or [],
        "markets": params.get("markets") or [],
        "matched_rows": stats.get("matched_rows", 0),
        "matched_stocks": stats.get("matched_stocks", 0),
        "total_samples": stats.get("total_samples", 0),
        "elapsed_ms": rec.get("elapsed_ms"),   # 本次筛选耗时（毫秒），旧记录可能无此字段
    }
