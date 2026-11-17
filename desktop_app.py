# -*- coding: utf-8 -*-
"""
桌面应用入口 —— 把 Flask 本地服务装进原生窗口

设计要点：
1. 单实例：Windows 命名互斥体，第二次启动直接退出（避免多开抢端口）
2. 端口自适应：优先 8000，被占用则自动找一个空闲端口，窗口 URL 用实际端口
3. Flask 跑在守护线程，pywebview 承载 UI；窗口关闭 → 进程退出
4. 源码态与打包态共用同一入口（run.py 保留给无 GUI 的场景）

Author: HZQ
"""
from __future__ import annotations

import ctypes
import os
import socket
import sys
import threading
import time

# 保证项目根在 sys.path（打包后由 PyInstaller 处理，此处兼容源码直跑）
_ROOT = os.path.dirname(os.path.abspath(__file__))
if _ROOT not in sys.path:
    sys.path.insert(0, _ROOT)

import config  # noqa: E402

APP_TITLE = "A股蜡烛图形态筛选"
MUTEX_NAME = "Local\\ASharePatternScreener_SingleInstance"


# ---------------------------------------------------------------------------
# 单实例
# ---------------------------------------------------------------------------
def _ensure_single_instance() -> bool:
    """返回 True 表示本进程是唯一实例；False 表示已有实例在运行。"""
    if sys.platform != "win32":
        return True
    kernel32 = ctypes.windll.kernel32
    kernel32.CreateMutexW(None, False, MUTEX_NAME)
    # 183 = ERROR_ALREADY_EXISTS
    return kernel32.GetLastError() != 183


# ---------------------------------------------------------------------------
# 端口
# ---------------------------------------------------------------------------
def _port_in_use(port: int, host: str = "127.0.0.1") -> bool:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.settimeout(0.5)
        return s.connect_ex((host, port)) == 0


def _pick_port(preferred: int = 8000) -> int:
    if not _port_in_use(preferred):
        return preferred
    for p in range(8010, 8060):
        if not _port_in_use(p):
            return p
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


# ---------------------------------------------------------------------------
# 服务线程
# ---------------------------------------------------------------------------
def _serve(port: int) -> None:
    from app.server import app
    app.run(host="127.0.0.1", port=port, debug=False, threaded=True, use_reloader=False)


def _no_webview_hint() -> None:
    msg = (
        "无法创建窗口：系统缺少 Microsoft Edge WebView2 Runtime。\n\n"
        "请安装后重试：\n"
        "  https://developer.microsoft.com/microsoft-edge/webview2/\n\n"
        "若已安装，请尝试以管理员身份运行一次。"
    )
    try:
        ctypes.windll.user32.MessageBoxW(None, msg, APP_TITLE, 0x10)
    except Exception:
        print(msg)


def main() -> int:
    if not _ensure_single_instance():
        return 0

    # 首次启动准备用户数据目录（打包后为 %APPDATA%\A股形态筛选）
    for d in (config.DATA_DIR, config.OUTPUT_DIR):
        try:
            os.makedirs(d, exist_ok=True)
        except Exception:
            pass

    port = _pick_port()
    t = threading.Thread(target=_serve, args=(port,), daemon=True)
    t.start()

    # 等待服务就绪再开窗，避免白屏
    url = f"http://127.0.0.1:{port}"
    for _ in range(60):
        if _port_in_use(port):
            break
        time.sleep(0.2)

    try:
        import webview
    except Exception:
        print("缺少 pywebview，请先执行： pip install pywebview")
        return 2

    try:
        window = webview.create_window(
            APP_TITLE,
            url,
            width=1480,
            height=920,
            min_size=(1180, 700),
            text_select=True,
        )
    except Exception as e:
        print(f"创建窗口失败: {e}")
        _no_webview_hint()
        return 3

    try:
        webview.start()
    except Exception as e:
        print(f"窗口运行失败: {e}")
        _no_webview_hint()
        return 3
    return 0


if __name__ == "__main__":
    sys.exit(main())
