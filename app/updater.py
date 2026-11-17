# -*- coding: utf-8 -*-
"""
自更新检查 —— 零成本方案

设计约束（个人自用，不花钱）：
    · 不自建服务器、不买域名 —— 复用已有的 GitHub 仓库作为更新源
    · 两个更新源互为备份：
        A. raw.githubusercontent.com 上的 version.json  —— 轻量、无 API 限流、带结构化说明
        B. GitHub Releases API                        —— 能拿到真实安装包直链
    · 任何网络失败都必须静默降级：查不到新版本 ≠ 报错，绝不阻塞正常使用
    · 只做「检查 + 提示」，不做自动下载替换 —— 替换涉及运行中 exe 被占用的问题，
      手动解压覆盖更稳（详见 docs/落地实施清单.md）

Author: HZQ
"""
from __future__ import annotations

import json
import os
import re
import threading
import time

import requests

import config

GITHUB_OWNER = "EdwardWongGo"
GITHUB_REPO = "Candlestick-Chart"
RAW_BASE = f"https://raw.githubusercontent.com/{GITHUB_OWNER}/{GITHUB_REPO}/master"
API_BASE = f"https://api.github.com/repos/{GITHUB_OWNER}/{GITHUB_REPO}"

# 网络超时（秒）—— 自用场景宁可不查也不要卡住界面
TIMEOUT = 6

# 最近一次检查结果缓存，避免重复请求
_cache: dict = {"at": 0.0, "result": None}
_CACHE_TTL = 300  # 5 分钟内不重复联网


# ---------------------------------------------------------------------------
# 版本号解析与比较
# ---------------------------------------------------------------------------
def parse_version(v) -> tuple:
    """把 'v1.2.3' / '1.2.3' / '1.2' 解析成可比较的元组 (1, 2, 3)。"""
    if not v:
        return (0,)
    nums = re.findall(r"\d+", str(v))
    if not nums:
        return (0,)
    return tuple(int(n) for n in nums[:4])


def is_newer(remote: str, local: str) -> bool:
    """remote 是否比 local 新。无法解析时保守返回 False（不打扰用户）。"""
    r, l = parse_version(remote), parse_version(local)
    if not r or not l:
        return False
    # 补齐长度后逐段比较
    n = max(len(r), len(l))
    r = r + (0,) * (n - len(r))
    l = l + (0,) * (n - len(l))
    return r > l


# ---------------------------------------------------------------------------
# 联网检查
# ---------------------------------------------------------------------------
def _pick_asset(assets: list) -> str:
    """从 Release 的附件里挑一个安装包直链（优先 .exe，其次 .zip）。"""
    if not assets:
        return ""
    for suffix in (".exe", ".zip"):
        for a in assets:
            name = (a.get("name") or "").lower()
            if name.endswith(suffix):
                return a.get("browser_download_url") or ""
    return ""


def _check_via_raw(timeout: int) -> dict | None:
    """源 A：拉仓库里的 version.json。"""
    url = f"{RAW_BASE}/version.json"
    try:
        resp = requests.get(url, timeout=timeout)
        if resp.status_code != 200:
            return None
        data = resp.json()
    except Exception:
        return None
    latest = str(data.get("version") or "").strip()
    if not latest:
        return None
    return {
        "latest": latest,
        "notes": data.get("notes") or "",
        "released_at": data.get("released_at") or "",
        "download": data.get("download") or f"https://github.com/{GITHUB_OWNER}/{GITHUB_REPO}/releases/latest",
        "changelog": data.get("changelog") or "",
        "source": "version.json",
    }


def _check_via_api(timeout: int) -> dict | None:
    """源 B：GitHub Releases API，能拿到安装包直链。"""
    url = f"{API_BASE}/releases/latest"
    try:
        resp = requests.get(url, timeout=timeout, headers={"Accept": "application/vnd.github+json"})
        if resp.status_code != 200:
            return None
        data = resp.json()
    except Exception:
        return None
    tag = str(data.get("tag_name") or "").strip()
    if not tag:
        return None
    asset = _pick_asset(data.get("assets") or [])
    return {
        "latest": tag,
        "notes": data.get("body") or "",
        "released_at": str(data.get("published_at") or "")[:10],
        "download": asset or data.get("html_url") or f"https://github.com/{GITHUB_OWNER}/{GITHUB_REPO}/releases/latest",
        "changelog": data.get("html_url") or "",
        "source": "GitHub Releases",
    }


def check_update(force: bool = False, timeout: int = TIMEOUT) -> dict:
    """
    检查是否有新版本。

    返回结构（失败也返回字典，绝不抛异常）：
        {
          "ok": bool,            # 是否成功查到远端版本信息
          "has_update": bool,    # 是否确有新版本
          "current": str,        # 本地版本
          "latest": str,         # 远端版本
          "notes": str,          # 更新说明
          "download": str,       # 下载地址
          "source": str,         # 数据来源
          "error": str           # 失败原因（ok=False 时有值）
        }
    """
    now = time.time()
    if not force and _cache["result"] is not None and now - _cache["at"] < _CACHE_TTL:
        return _cache["result"]

    current = config.VERSION
    remote = _check_via_raw(timeout) or _check_via_api(timeout)

    if not remote:
        result = {
            "ok": False,
            "has_update": False,
            "current": current,
            "latest": "",
            "notes": "",
            "download": "",
            "source": "",
            "error": "无法连接更新源（网络不通或仓库未公开）",
        }
    else:
        latest = remote["latest"]
        result = {
            "ok": True,
            "has_update": is_newer(latest, current),
            "current": current,
            "latest": latest,
            "notes": remote.get("notes") or "",
            "released_at": remote.get("released_at") or "",
            "download": remote.get("download") or "",
            "changelog": remote.get("changelog") or "",
            "source": remote.get("source") or "",
            "error": "",
        }

    _cache["at"] = now
    _cache["result"] = result
    return result


def check_update_async(on_done=None) -> threading.Thread:
    """后台线程检查更新 —— 启动时调用，不阻塞界面加载。"""
    def _run():
        try:
            res = check_update()
        except Exception as e:  # 兜底：绝不让更新检查影响主流程
            res = {"ok": False, "has_update": False, "current": config.VERSION,
                   "latest": "", "notes": "", "download": "", "source": "",
                   "error": str(e)}
        if on_done:
            try:
                on_done(res)
            except Exception:
                pass
    t = threading.Thread(target=_run, daemon=True)
    t.start()
    return t


# ---------------------------------------------------------------------------
# 本地版本信息（供界面「关于」展示）
# ---------------------------------------------------------------------------
def local_info() -> dict:
    return {
        "version": config.VERSION,
        "frozen": bool(getattr(__import__("sys"), "frozen", False)),
        "install_dir": config.APP_ROOT,
        "data_dir": config.USER_DATA_DIR,
        "check_url": f"{RAW_BASE}/version.json",
    }


if __name__ == "__main__":
    print(json.dumps(check_update(force=True), ensure_ascii=False, indent=2))
