# -*- coding: utf-8 -*-
"""
本地档案与可选 PIN 锁 —— 自用版「登录」的零成本实现

设计定位：
    原商业方案的账号体系（服务端 + Ed25519 票据 + 设备绑定）对「自己做着玩」
    完全没有价值，这里降级为纯本地能力：

    · 本地档案：昵称、收藏的筛选条件，存 %APPDATA%/A股形态筛选/profile.json
    · PIN 锁：可选（默认关闭），pbkdf2_hmac 加盐哈希，仅存哈希不存明文
      作用仅为「防止家人/同事乱点」，不提供任何真正的安全边界 —— 明确说明。

    不联网、不上传、不校验服务端，离线完全可用。

Author: HZQ
"""
from __future__ import annotations

import hashlib
import hmac
import json
import os
import secrets
import threading
import time

import config

PROFILE_FILE = os.path.join(config.USER_DATA_DIR, "profile.json")
_LOCK = threading.Lock()

_PBKDF2_ROUNDS = 120_000


def _default() -> dict:
    return {
        "nickname": "",
        "favorites": [],          # 收藏的筛选条件 [{name, params, created_at}]
        "pin_hash": "",           # pbkdf2 哈希（hex）
        "pin_salt": "",           # 随机盐（hex）
        "pin_enabled": False,     # 默认关闭
        "last_scan_params": None, # 最近一次筛选条件（便于恢复）
        "updated_at": "",
    }


def _load() -> dict:
    if not os.path.exists(PROFILE_FILE):
        return _default()
    try:
        with open(PROFILE_FILE, "r", encoding="utf-8") as f:
            data = json.load(f)
        base = _default()
        base.update(data or {})
        return base
    except Exception:
        return _default()


def _save(data: dict) -> None:
    os.makedirs(config.USER_DATA_DIR, exist_ok=True)
    data["updated_at"] = time.strftime("%Y-%m-%d %H:%M:%S")
    tmp = PROFILE_FILE + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
    os.replace(tmp, PROFILE_FILE)


# ---------------------------------------------------------------------------
# PIN 哈希
# ---------------------------------------------------------------------------
def _hash_pin(pin: str, salt: bytes) -> str:
    return hashlib.pbkdf2_hmac("sha256", str(pin).encode("utf-8"), salt, _PBKDF2_ROUNDS).hex()


# ---------------------------------------------------------------------------
# 对外接口
# ---------------------------------------------------------------------------
def get_profile() -> dict:
    """读取档案（永不返回哈希/盐）。"""
    with _LOCK:
        p = _load()
    return {
        "nickname": p.get("nickname", ""),
        "favorites": p.get("favorites", []),
        "pin_enabled": bool(p.get("pin_enabled", False)),
        "last_scan_params": p.get("last_scan_params"),
        "updated_at": p.get("updated_at", ""),
    }


def update_profile(*, nickname=None, favorites=None, last_scan_params=None) -> dict:
    """更新档案字段（只更新显式传入的字段）。"""
    with _LOCK:
        p = _load()
        if nickname is not None:
            p["nickname"] = str(nickname)[:50]
        if favorites is not None:
            p["favorites"] = favorites if isinstance(favorites, list) else []
        if last_scan_params is not None:
            p["last_scan_params"] = last_scan_params
        _save(p)
    return get_profile()


def set_pin(pin: str) -> dict:
    """设置 PIN 并启用锁。要求 4-12 位数字。"""
    pin = str(pin or "").strip()
    if not (pin.isdigit() and 4 <= len(pin) <= 12):
        return {"ok": False, "error": "PIN 需为 4-12 位数字"}
    with _LOCK:
        p = _load()
        salt = secrets.token_bytes(16)
        p["pin_salt"] = salt.hex()
        p["pin_hash"] = _hash_pin(pin, salt)
        p["pin_enabled"] = True
        _save(p)
    return {"ok": True, "message": "PIN 已设置并启用"}


def clear_pin() -> dict:
    """关闭 PIN 锁并清除凭据。"""
    with _LOCK:
        p = _load()
        p["pin_hash"] = ""
        p["pin_salt"] = ""
        p["pin_enabled"] = False
        _save(p)
    return {"ok": True, "message": "PIN 已关闭"}


def verify_pin(pin: str) -> dict:
    """校验 PIN。使用 hmac.compare_digest 防时序侧信道。"""
    with _LOCK:
        p = _load()
    if not p.get("pin_enabled") or not p.get("pin_hash") or not p.get("pin_salt"):
        return {"ok": True, "message": "未启用 PIN"}
    try:
        salt = bytes.fromhex(p["pin_salt"])
    except Exception:
        return {"ok": False, "error": "PIN 数据损坏，请关闭后重设"}
    expect = p["pin_hash"]
    actual = _hash_pin(str(pin or ""), salt)
    ok = hmac.compare_digest(actual, expect)
    return {"ok": ok, "message": "校验通过" if ok else "PIN 不正确"}


if __name__ == "__main__":
    print("profile file:", PROFILE_FILE)
    print(json.dumps(get_profile(), ensure_ascii=False, indent=2))
