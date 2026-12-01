# -*- coding: utf-8 -*-
"""
停止后台服务 —— 找到监听 8000/8001 的服务进程并结束

由「启动筛选工具.bat」在启动前自动调用（先停再启动），也可手动运行：
    python stop_service.py               # 静默停止，输出结果
    python stop_service.py --if-running  # 仅在检测到服务时打印（启动器用）

退出码：0 = 已停止/本来就没在跑，1 = 停止失败

Author: HZQ
"""
from __future__ import annotations

import os
import socket
import subprocess
import sys
import time

PORTS = (8000, 8001)
ROUNDS = 3            # taskkill → 复核 → 残留强杀，最多 3 轮
ROUND_WAIT = 0.8      # 每轮之间等端口释放


def _port_open(port: int) -> bool:
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    s.settimeout(0.4)
    try:
        return s.connect_ex(("127.0.0.1", port)) == 0
    except OSError:
        return False
    finally:
        s.close()


def _listening_pids() -> dict:
    """{pid: [port, ...]} —— 解析 netstat 的 LISTENING 行（只看本项目端口）。"""
    try:
        out = subprocess.run(["netstat", "-ano"], capture_output=True, text=True,
                             encoding="gbk", errors="ignore",
                             creationflags=_NO_WINDOW()).stdout
    except Exception:
        return {}
    found: dict = {}
    for line in out.splitlines():
        parts = line.split()
        if len(parts) < 5 or parts[0].upper() != "TCP":
            continue
        if parts[3].upper() != "LISTENING":
            continue
        local, pid = parts[1], parts[4]
        if not pid.isdigit() or pid == "0":
            continue
        for p in PORTS:
            if local.endswith(f":{p}"):
                found.setdefault(pid, []).append(p)
    return found


def _runpy_pids() -> set:
    """按命令行匹配 run.py / desktop_app，兜底清理没监听成功的残留进程。"""
    try:
        ps = ("Get-CimInstance Win32_Process "
              "| Where-Object { $_.CommandLine -match 'run\\.py|desktop_app\\.py' "
              "-and $_.ProcessId -ne $PID } "
              "| ForEach-Object { $_.ProcessId }")
        out = subprocess.run(["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass",
                              "-Command", ps], capture_output=True, text=True,
                             encoding="utf-8", errors="ignore", timeout=25,
                             creationflags=_NO_WINDOW()).stdout
    except Exception:
        return set()
    return {ln.strip() for ln in out.splitlines() if ln.strip().isdigit()}


def _NO_WINDOW() -> int:
    """避免每次调外部程序都闪一个黑框（Windows 专用常量）。"""
    return 0x08000000 if os.name == "nt" else 0


def _alive(pid: str) -> bool:
    try:
        r = subprocess.run(["tasklist", "/FI", f"PID eq {pid}", "/NH"],
                           capture_output=True, text=True, encoding="gbk",
                           errors="ignore", creationflags=_NO_WINDOW())
        return pid in (r.stdout or "")
    except Exception:
        return False


def _kill(pid: str) -> None:
    """先温和 taskkill（无 /F），再强杀 /F，最后 taskkill /T 连子进程。"""
    for args in (["taskkill", "/PID", pid],
                 ["taskkill", "/F", "/PID", pid],
                 ["taskkill", "/F", "/T", "/PID", pid]):
        try:
            subprocess.run(args, capture_output=True, timeout=15,
                           creationflags=_NO_WINDOW())
        except Exception:
            pass
        if not _alive(pid):
            return
        time.sleep(0.2)


def stop(quiet: bool = False) -> int:
    """停止服务。返回 0 = 成功（含本来没跑），1 = 失败。"""
    act = (lambda *a: None) if quiet else print
    stopped: list = []

    for _ in range(ROUNDS):
        targets = _listening_pids()

        # 兜底：端口列表为空时，再按命令行扫一遍残留 run.py 进程
        if not targets and not stopped:
            extra = _runpy_pids()
            targets = {pid: [] for pid in extra}

        if not targets:
            break

        for pid, ports in targets.items():
            label = f"端口 {'/'.join(map(str, ports))}" if ports else "进程"
            act(f"[停止] {label}，PID {pid}")
            _kill(pid)
            stopped.append(pid)

        time.sleep(ROUND_WAIT)

    left = [p for p in PORTS if _port_open(p)]
    if left:
        act(f"[失败] 端口 {left} 仍在监听（可能被其他程序占用，请手动排查）")
        return 1

    if _listening_pids():
        act("[失败] 仍有服务进程存活")
        return 1

    if stopped:
        act(f"[完成] 已停止 {len(stopped)} 个服务进程，端口已释放")
    else:
        act("[提示] 当前没有运行中的服务")
    return 0


def main() -> int:
    quiet = "--quiet" in sys.argv or "--if-running" in sys.argv
    return stop(quiet=quiet)


if __name__ == "__main__":
    sys.exit(main())
