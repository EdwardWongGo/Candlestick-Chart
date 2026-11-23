# -*- coding: utf-8 -*-
"""
数据同步 —— 把服务器最新 K 线增量同步到本地缓存，并记录同步时间

同步策略（增量）：
- 本地已有缓存 → 仅拉取最近 N 根（SYNC_LOOKBACK），与本地最新日期对比后追加新 bar
- 本地无缓存 → 全量拉取 KLINE_OFFSET 根并落盘
- 同步完成后记录时间到 data/sync_meta.json，供界面展示「上次同步时间」

边界处理：
- 停牌股：增量拉取无新 bar，属正常，跳过不报错
- 单只失败：try/except 容错，不影响整体同步

Author: HZQ
"""
from __future__ import annotations

import json
import os
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from typing import Callable, List, Optional

import config
from .data.source import get_source
from .data.cache import KlineCache, dedupe_candles

# 项目根目录（sync.py 位于 app/ 下，上溯一级）
BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SYNC_META_PATH = os.path.join(BASE_DIR, "data", "sync_meta.json")

# 并发同步线程数（mootdx 为 TCP 短请求，8 并发约提速 2 倍）
_SYNC_WORKERS = 8

# 增量同步时拉取的最近 K 线根数（用于对比本地最新日期，追加新 bar）
# 必须覆盖「两次同步之间的最大合理间断」：原值 5 太小，2026 国庆假期（9/18 → 10/12，
# 中间 10 个交易日）后首次同步只拉到假期后的 5 根，中间 10 天永久丢失，导致缓存出现
# 日期断层 —— 形态识别把跨断层的 K 线当成「连续 N 根」，过期/破位形态被误判为命中。
# 30 根日线 ≈ 6 周，可覆盖长假 + 多日未开工具；若间断更长，下面的断层检测会改拉全量。
SYNC_LOOKBACK = 30

# 各时间级别同步时保留的最大根数（不能按 MIN_BARS 截断！）
# 背景：日线已回补到 2020 年（约 1750 根/只），旧实现写回 `merged[-MIN_BARS:]`
# 会把 1750 根截成 260 根，一次同步就抹掉两年多的历史，涨跌榜当场失效
# （2026-11-23 实测：一轮全市场同步后 4540 只被截回 260 根）。
_KEEP_MAX = {"daily": 2600, "weekly": 800, "monthly": 400}

# 复权口径一致性阈值：源返回的「同日期收盘价」与缓存相差超过该比例，判定两个源的
# 价格基准不同（如通达信不复权 vs 腾讯前复权），此时增量续接会把两套基准拼进同一
# 文件，跨除权日出现价格跳变 —— 必须改成全量覆盖。
PRICE_MISMATCH_TOL = 0.005      # 0.5%


def _price_mismatch(cached: List[Candle], latest: List[Candle]) -> Optional[float]:
    """比较缓存最后一根与源返回的同日期收盘价，返回相对差异；无法比较返回 None。

    同一交易所数据在不同源之间应当完全一致（差异为 0），出现差异只可能来自
    复权口径不同或数据修正。
    """
    if not cached or not latest:
        return None
    last = cached[-1]
    for b in latest:
        if b.dt == last.dt:
            if not last.close or not b.close:
                return None
            return abs(b.close - last.close) / abs(last.close)
    return None


# ---------------------------------------------------------------------------
# 同步时间元数据
# ---------------------------------------------------------------------------
def _load_meta() -> dict:
    if not os.path.exists(SYNC_META_PATH):
        return {}
    try:
        with open(SYNC_META_PATH, "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return {}


def _save_meta(meta: dict):
    os.makedirs(os.path.dirname(SYNC_META_PATH), exist_ok=True)
    with open(SYNC_META_PATH, "w", encoding="utf-8") as f:
        json.dump(meta, f, ensure_ascii=False, indent=2)


def get_sync_status() -> dict:
    """返回上次同步状态 {last_sync, synced_count, failed}。"""
    meta = _load_meta()
    return {
        "last_sync": meta.get("last_sync"),          # 上次同步时间字符串，无则为 None
        "synced_count": meta.get("synced_count", 0),
        "failed": meta.get("failed", 0),
    }


# ---------------------------------------------------------------------------
# 增量同步
# ---------------------------------------------------------------------------
def _set_unadj_marker(code: str, on: bool):
    """标记该股日线为不复权序列（供下次复权校验时沿用同一口径）。"""
    try:
        import os
        from .data.cache import KlineCache
        p = KlineCache()._path(code, "daily") + ".unadj"
        if on:
            with open(p, "w", encoding="utf-8") as f:
                f.write("unadj")
        elif os.path.exists(p):
            os.remove(p)
    except Exception:
        pass


def _unadj_marked(code: str) -> bool:
    """该股日线是否用不复权序列（高分红股前复权早期价精度崩坏时的替代方案）。"""
    try:
        import os
        from .data.cache import KlineCache
        return os.path.exists(KlineCache()._path(code, "daily") + ".unadj")
    except Exception:
        return False


def sync_incremental(codes: List[str], timeframes: List[str],
                     progress_cb: Optional[Callable[[int, int, str], None]] = None,
                     cancel_cb: Optional[Callable[[], bool]] = None,
                     server: Optional[list] = None,
                     source_kind: Optional[str] = None) -> dict:
    """把给定股票池的最新 K 线增量同步到本地缓存（多线程并发拉取）。

    codes:       股票代码列表
    timeframes:  需要同步的级别（daily/weekly/monthly）
    progress_cb: 进度回调 (done, total, msg)
    cancel_cb:   取消回调，返回 True 时中断（返回 cancelled=True，不抛异常）
    server:      自定义通达信服务器 [(host, port), ...]，None=自动选最快
    source_kind: 数据源预设键名（tdx_public/tencent_public/sina_public/custom…），
                 None=使用 config.DEFAULT_SERVER_PRESET

    返回 {synced, failed, empty, elapsed, last_sync, cancelled}
      synced: 实际写入新数据的任务数
      failed: 拉取异常的任务数
      empty:  数据源无返回（未写入）的任务数
    """
    source = get_source(kind=source_kind, server=server) if server else get_source(kind=source_kind)
    cache = KlineCache()
    t0 = time.time()

    total = len(codes) * len(timeframes)
    lock = threading.Lock()
    state = {"done": 0, "synced": 0, "repaired": 0, "failed": 0, "empty": 0,
             "cancelled": False}

    def _task(item):
        """单个 (code, tf) 的同步任务。返回 synced/skip/empty/failed。"""
        if state["cancelled"] or (cancel_cb and cancel_cb()):
            state["cancelled"] = True
            return None
        code, tf = item
        try:
            cached = cache.get(code, tf, ttl=None)   # 忽略 ttl 读原始缓存
            if cached:
                last_dt = cached[-1].dt
                latest = source.get_bars(code, tf, SYNC_LOOKBACK)
                # 数据源返回空 ≠ 已最新：可能是服务端拒绝/网络抖动。旧逻辑静默判 skip，
                # 结果 1882 只周线缓存停在 10-16 却报告「同步完成」，扫描用的仍是旧周期。
                if not latest:
                    latest = source.get_bars(code, tf, SYNC_LOOKBACK)
                if not latest:
                    return "empty"
                # 复权口径一致性：源返回的同日期收盘价与缓存对不上 → 两个源的价格基准不同，
                # 增量续接会把两套基准拼进同一文件（跨除权日价格跳变），改用全量覆盖重写
                mismatch = _price_mismatch(cached, latest)
                # 已标记为不复权序列的股票（高分红股前复权精度崩坏）跳过基准校验：
                # 它与源的 qfq 必然"不一致"，但这是有意为之，不需要每次重拉
                if (mismatch is not None and PRICE_MISMATCH_TOL < mismatch
                        and not _unadj_marked(code)):
                    # 日线缓存较深（已回补到 2020 年）时，一次 offset=300 的请求
                    # 修不回同样深度，会把 1750 根换成 300 根。这里按分页拉回同等深度；
                    # 高分红股用的是不复权序列（带 .unadj 标记），修复时保持同一口径。
                    if tf == "daily" and len(cached) >= 600:
                        try:
                            from .backfill import fetch_series
                            fq = "" if _unadj_marked(code) else "qfq"
                            deep, _c, _e, used = fetch_series(code, fq=fq)
                            if deep and len(deep) >= config.MIN_BARS.get(tf, 120):
                                cache.set(code, tf, deep)
                                _set_unadj_marker(code, used != "qfq")
                                return "repaired"
                        except Exception:
                            pass
                    full = source.get_bars(code, tf, config.KLINE_OFFSET)
                    min_bars = config.MIN_BARS.get(tf, 120)
                    # 长度保护：源给不出与现有缓存相当的根数时宁可不覆盖，
                    # 否则 260 根会被 30 根覆盖，MA250 直接算不出来（越修越少）
                    if full and len(full) >= min(len(cached), min_bars):
                        cache.set(code, tf, full[-max(_KEEP_MAX.get(tf, 260), min_bars):])
                        return "repaired"
                    return "empty"
                # 断层检测：若最近窗口的首根仍晚于缓存最后日期，说明「窗口没接上缓存尾」，
                # 只追加窗口内的 bar 会在中间留下永久空档 → 改拉全量，把缺口一并补齐
                if latest[0].dt > last_dt:
                    full = source.get_bars(code, tf, config.KLINE_OFFSET)
                    if full and full[0].dt <= last_dt:
                        latest = full
                new_bars = [b for b in latest if b.dt > last_dt]
                if new_bars:
                    # 周线/月线：同一周期只保留最新一根（未完成周期的 dt 会随拉取日变化，
                    # 直接追加会把同一周/月写成多根，导致 K 线图与形态识别错乱）
                    merged = dedupe_candles(cached + new_bars, tf)
                    # 保留全部历史（只做上限保护），不能按 MIN_BARS 截断
                    cache.set(code, tf, merged[-_KEEP_MAX.get(tf, 260):])
                    return "synced"
            else:
                bars = source.get_bars(code, tf, config.KLINE_OFFSET)
                if bars:
                    cache.set(code, tf, bars[-_KEEP_MAX.get(tf, 260):])
                    return "synced"
                return "empty"   # 数据源无返回（区别于“已最新”的 skip）
            return "skip"
        except Exception:
            return "failed"

    tasks = [(c, tf) for c in codes for tf in timeframes]
    with ThreadPoolExecutor(max_workers=_SYNC_WORKERS) as ex:
        for item, result in zip(tasks, ex.map(_task, tasks)):
            with lock:
                state["done"] += 1
                if result == "synced":
                    state["synced"] += 1
                elif result == "repaired":
                    state["synced"] += 1
                    state["repaired"] += 1
                elif result == "failed":
                    state["failed"] += 1
                elif result == "empty":
                    state["empty"] += 1
                done = state["done"]
            if progress_cb:
                progress_cb(done, total, f"同步 {item[0]} {item[1]}")
            if state["cancelled"]:
                break

    last_sync = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    if not state["cancelled"]:
        _save_meta({"last_sync": last_sync, "synced_count": state["synced"],
                    "repaired": state["repaired"],
                    "failed": state["failed"], "empty": state["empty"]})

    return {
        "synced": state["synced"],
        "repaired": state["repaired"],
        "failed": state["failed"],
        "empty": state["empty"],
        "elapsed": round(time.time() - t0, 2),
        "last_sync": last_sync,
        "cancelled": state["cancelled"],
    }
