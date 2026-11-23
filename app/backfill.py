# -*- coding: utf-8 -*-
"""
日线历史回补 —— 把全市场日线缓存补到 2020 年之前（支撑 2020 年起的年度涨跌榜）

背景：
- 筛选缓存 `data/daily/{code}.csv` 原来只有 260 根（约 13 个月），
  涨跌榜只能算最近一年多；
- 要算 2020 年年度涨跌幅，基准日是 2019 年最后一个交易日，
  所以实际需要回补到 2019-09 附近（留 3 个月冗余）。

做法（腾讯日线，前复权，与现有缓存同源同基准）：
- 每页 800 根，按日期区间往前翻，最多 3 页（约 2400 根，覆盖 2016 年起，
  回补后裁到 2019-09-01 之后，约 1750 根）；
- 整只股票用「刚拉到的完整前复权序列」覆盖写缓存，避免新旧基准拼接；
  新股不足一页即到上市首日，按实际根数写入；
- 断点续跑：`data/backfill_state.json` 记录已完成代码，重跑自动跳过；
- 分批执行（`--limit N`），每批结束打印统计，便于观察进度与随时停手。

请求量估算：5217 只 × 3 页 ≈ 1.56 万次请求，全局限流 40 次/秒，
8 线程下约 7~10 分钟。已批准的批量动作，仍走 `_throttle()` 保护。

Author: HZQ
"""
from __future__ import annotations

import glob
import json
import os
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta
from typing import Dict, List, Optional, Tuple

import config
from .data.cache import KlineCache
from .data.source import _fetch_tencent_daily, _throttle

# 路径跟随 config.DATA_DIR（源码态=项目 data/，打包态=%APPDATA%）
_DAILY_DIR = os.path.join(config.DATA_DIR, "daily")
_STATE_PATH = os.path.join(config.DATA_DIR, "backfill_state.json")

START = "2019-09-01"        # 回补起点（2020 年度基准日 = 2019-12-31，前置 3 个月冗余）
PAGE = 800                  # 腾讯单页最多 800 根（覆盖更多会截断）
MAX_PAGES = 3               # 3 页 ≈ 2400 根，足够覆盖 2019-09
WORKERS = 8
MIN_KEEP = 600              # 至少保留 600 根（新股按实际上市天数）

_cache = KlineCache()
_state_lock = threading.Lock()


# ----------------------------------------------------------------------
# 状态
# ----------------------------------------------------------------------
def load_state() -> dict:
    try:
        with open(_STATE_PATH, "r", encoding="utf-8") as f:
            d = json.load(f)
        if isinstance(d, dict):
            d.setdefault("done", {})
            return d
    except Exception:
        pass
    return {"done": {}, "updated": None}


def save_state(state: dict):
    try:
        os.makedirs(os.path.dirname(_STATE_PATH), exist_ok=True)
        state["updated"] = time.strftime("%Y-%m-%d %H:%M:%S")
        with open(_STATE_PATH, "w", encoding="utf-8") as f:
            json.dump(state, f, ensure_ascii=False)
    except Exception:
        pass


def all_codes() -> List[str]:
    return sorted(os.path.basename(p)[:-4] for p in glob.glob(os.path.join(_DAILY_DIR, "*.csv")))


def _first_dt(code: str) -> str:
    """缓存文件里第一根 K 线的日期（只看前两行，5000 只约 0.2 秒）。"""
    p = os.path.join(_DAILY_DIR, f"{code}.csv")
    try:
        with open(p, "r", encoding="utf-8") as f:
            f.readline()                      # 表头
            line = f.readline()
        return line.split(",", 1)[0].strip() if line else ""
    except OSError:
        return ""


def _needs(code: str, done: dict) -> bool:
    """该股是否需要回补：按缓存真实起点判断，不信任历史 state。

    必要性：同步曾把 1750 根截成 260 根（已修），此时 state 仍写着 ok，
    只看 state 会漏掉这些股票。
    """
    fd = _first_dt(code)
    if not fd:
        return False
    if fd <= "2020-02-01":                    # 已覆盖 2020 年初
        return False
    v = str(done.get(code) or "")
    # 新股/次新股：起点本来就在 2020 之后，只要与上次写回的起点一致就算完成
    if v.startswith(("ok:", "short:")) and v.split(":", 1)[1] == fd:
        return False
    return True


def pending(limit: Optional[int] = None) -> List[str]:
    """还没补到 2020 年的股票（按文件真实起点判断，含失败重试）。"""
    done = (load_state().get("done") or {})
    out = []
    for code in all_codes():
        if not _needs(code, done):
            continue
        out.append(code)
        if limit and len(out) >= limit:
            break
    return out


# ----------------------------------------------------------------------
# 单只
# ----------------------------------------------------------------------
def _prev_day(dt: str) -> str:
    return (datetime.strptime(dt, "%Y-%m-%d") - timedelta(days=1)).strftime("%Y-%m-%d")


def _has_bad_jump(bars: List, thresh: float = 45.0) -> bool:
    """是否存在不可能的单日跳变（A 股涨跌停 20~30%，超过 45% 只能是数据问题）。

    高分红股的前复权早期价会被压到几毛钱，而腾讯只保留两位小数，
    单日就出现几十甚至上千个百分点的假跳变（平煤 601666 / 神华 601088 等）。
    """
    if len(bars) < 10:
        return False
    for i in range(4, len(bars)):
        prev = bars[i - 1].close
        if prev <= 0:
            return True
        if abs(bars[i].close / prev - 1) * 100 > thresh:
            return True
    return False


def _fetch_series_raw(code: str, start: str, max_pages: int,
                      fq: str) -> Tuple[List, bool]:
    """按 fq 分页拉取（不做自动降级，供 fetch_series 复用）。"""
    by_dt: Dict[str, object] = {}
    end = None
    complete = False
    for _ in range(max_pages):
        batch = _fetch_tencent_daily(code, end=end, count=PAGE, fq=fq)
        if not batch:
            break                      # 已到上市首日，或接口偶发空返回
        for c in batch:
            by_dt[c.dt] = c
        if len(batch) < PAGE:
            complete = True            # 不足一页 → 已到上市首日
            break
        earliest = min(by_dt)
        if earliest <= start:
            complete = True
            break
        end = _prev_day(earliest)
    if not by_dt:
        return [], False
    return [by_dt[k] for k in sorted(by_dt)], complete


def fetch_series(code: str, start: str = START, max_pages: int = MAX_PAGES,
                 fq: str = "qfq", auto_unadj: bool = True) -> Tuple[List, bool, str, str]:
    """拉取从 start 至今的日线。

    返回 (candles, complete, err, fq_used)：
    - complete=True 表示已经拉到上市首日或早于 start，数据是完整的；
    - err 非空表示网络/接口失败，调用方应记失败而不是写半截数据；
    - fq_used 为实际使用的复权口径（"qfq" 或 ""）。auto_unadj=True 时，
      前复权序列若存在不可能的单日跳变（高分红股精度崩坏），自动改用不复权重拉。
    """
    bars, complete = _fetch_series_raw(code, start, max_pages, fq)
    if not bars:
        return [], False, "empty", fq
    used = fq
    if fq == "qfq" and auto_unadj and _has_bad_jump(bars):
        alt, alt_complete = _fetch_series_raw(code, start, max_pages, "")
        if alt and not _has_bad_jump(alt):
            bars, complete, used = alt, alt_complete, ""
    # 裁到 start 之后，但保证至少 MIN_KEEP 根（新股保留全部）
    if len(bars) > MIN_KEEP:
        bars = [b for b in bars if b.dt >= start] or bars[-MIN_KEEP:]
    return bars, complete, "", used


def backfill_one(code: str, start: str = START,
                 fq: str = "qfq") -> Tuple[str, str, int, str]:
    """补一只；返回 (code, status, rows, detail)。status: ok/failed/short。"""
    try:
        bars, complete, err, used = fetch_series(code, start=start, fq=fq)
    except Exception as e:                     # noqa: BLE001
        return code, "failed", 0, f"{type(e).__name__}: {e}"[:120]
    if err:
        return code, "failed", 0, err
    if not bars or len(bars) < 30:
        return code, "short", len(bars), "数据过少"
    try:
        _cache.set(code, "daily", bars)
        # 复权口径标记：不复权序列（高分红股前复权早期价精度崩坏时的替代）
        marker = os.path.join(_DAILY_DIR, code + ".csv.unadj")
        if used != "qfq":
            with open(marker, "w", encoding="utf-8") as f:
                f.write(used or "unadj")
        elif os.path.exists(marker):
            os.remove(marker)
    except Exception as e:                     # noqa: BLE001
        return code, "failed", 0, f"write: {type(e).__name__}"
    return code, "ok", len(bars), "complete" if complete else "paged"


# ----------------------------------------------------------------------
# 批量
# ----------------------------------------------------------------------
def run(limit: Optional[int] = None, workers: int = WORKERS,
        start: str = START, verbose: bool = True) -> dict:
    codes = pending(limit)
    if not codes:
        return {"total": 0, "ok": 0, "failed": 0, "short": 0, "elapsed": 0.0,
                "msg": "没有待补股票"}

    state = load_state()
    done = state.setdefault("done", {})
    t0 = time.time()
    ok = failed = short = 0
    rows_sum = 0
    errors: List[str] = []
    done_cnt = 0
    lock = threading.Lock()

    def _work(code):
        nonlocal ok, failed, short, rows_sum, done_cnt
        code, status, rows, detail = backfill_one(code, start=start)
        with lock:
            done_cnt += 1
            if status == "ok":
                ok += 1
                rows_sum += rows
                done[code] = f"ok:{_first_dt(code)}"
            elif status == "short":
                short += 1
                done[code] = f"short:{_first_dt(code)}"   # 确实是数据太少，不重复重试
            else:
                failed += 1
                errors.append(f"{code} {detail}")
                # 失败的留在待办里，下次重试
            if verbose and done_cnt % 200 == 0:
                el = time.time() - t0
                print(f"  [{done_cnt}/{len(codes)}] ok={ok} fail={failed} short={short} "
                      f"{el:.0f}s ({done_cnt / el:.1f} 只/s)", flush=True)

    with ThreadPoolExecutor(max_workers=workers) as ex:
        list(ex.map(_work, codes))

    # 每批落盘状态（中断也不会丢已完成记录）
    save_state(state)
    el = time.time() - t0
    return {
        "total": len(codes), "ok": ok, "failed": failed, "short": short,
        "avg_rows": round(rows_sum / ok, 0) if ok else 0,
        "elapsed": round(el, 1), "speed": round(len(codes) / el, 1) if el else 0,
        "errors": errors[:10],
        "left": len(pending()),
    }


def _main(argv: List[str]) -> int:
    limit = None
    workers = WORKERS
    for i, a in enumerate(argv):
        if a == "--limit" and i + 1 < len(argv):
            limit = int(argv[i + 1])
        elif a == "--workers" and i + 1 < len(argv):
            workers = int(argv[i + 1])
    left = len(pending())
    print(f"待补 {left} 只（起点 {START}，每只最多 {MAX_PAGES} 页 × {PAGE} 根，"
          f"{workers} 线程）", flush=True)
    r = run(limit=limit, workers=workers)
    print(json.dumps(r, ensure_ascii=False), flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(_main(sys.argv[1:]))
