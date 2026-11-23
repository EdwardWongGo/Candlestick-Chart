# -*- coding: utf-8 -*-
"""
涨跌榜 —— 按年 / 按月统计全市场区间涨跌幅，取涨幅与跌幅前 N 名

用途：看清"这段时间谁在涨、谁在跌"，与形态筛选互补。

计算口径（不做复权调整，直接用本地日线缓存的收盘价）：
    区间涨跌幅 = 区间内最后一个交易日收盘 / 区间开始前最后一个交易日收盘 − 1

- 年度 '2026'        → 基准日 = 2025 年最后一个交易日
- 半年 '2026H1'      → 基准日 = 2025 年最后一个交易日；'H2' 基准日 = 2026-06 最后一个交易日
- 季度 '2026Q3'      → 基准日 = 2026-06 最后一个交易日
- 月度 '2026-11'     → 基准日 = 2026-10 最后一个交易日
截止日统一为区间内最后一个有数据的交易日（当前季度/半年未走完时即为最新交易日）。

性能设计（月末索引）：
- 年度/月度区间永远落在「月末」边界，所以只需要每只股票的**月末收盘序列**。
  索引由 `KlineCache.set` 在写日线时同步生成（`data/rank/{code}.json`，单只约 85 条），
  涨跌榜读索引即可，**0.1~0.5 秒出结果**，不再每次扫 320MB 日线。
- 请求时按 mtime 做增量校验：日线比索引新时才重算那一只，因此每次点开都是最新数据。
- 索引缺失时（老缓存）回退为读 CSV 现算，并自动补写索引。
- 数据范围由索引实际内容给出（已回补到 2020 年：年度 2020~，月度 2019-10~）。

Author: HZQ
"""
from __future__ import annotations

import glob
import json
import os
import threading
import time
from typing import Dict, List, Optional, Tuple

import config
from .data.cache import KlineCache

# 路径跟随 config.DATA_DIR：源码态=项目 data/，打包态=%APPDATA%\A股形态筛选\data
_DAILY_DIR = os.path.join(config.DATA_DIR, "daily")
_RANK_DIR = os.path.join(config.DATA_DIR, "rank")

_cache: KlineCache = KlineCache()
_lock = threading.Lock()

# 内存索引：{code: [[月, 月末日期, 收盘, 当月交易日数], ...]}
_mem: Dict[str, Optional[dict]] = {"map": None}


# ----------------------------------------------------------------------
# 月末索引
# ----------------------------------------------------------------------
def _months_from_csv(code: str) -> List[list]:
    """从日线 CSV 现算月末序列（索引缺失/过期时的兜底）。"""
    p = os.path.join(_DAILY_DIR, f"{code}.csv")
    rows: List[list] = []
    cur = None
    try:
        with open(p, "r", encoding="utf-8") as f:
            f.readline()                     # 表头
            for line in f:
                parts = line.rstrip("\n").split(",")
                if len(parts) < 6:
                    continue
                dt = parts[0]
                try:
                    close = float(parts[4])
                except ValueError:
                    continue
                ym = dt[:7]
                if cur is None or cur[0] != ym:
                    cur = [ym, dt, close, 1]
                    rows.append(cur)
                else:
                    cur[1] = dt
                    cur[2] = close
                    cur[3] += 1
    except OSError:
        return []
    return rows


def _stat_mtime(path: str) -> float:
    try:
        return os.path.getmtime(path)
    except OSError:
        return 0.0


def _load_rank(code: str, min_mtime: float) -> Optional[List[list]]:
    p = os.path.join(_RANK_DIR, f"{code}.json")
    if _stat_mtime(p) < min_mtime:
        return None
    try:
        with open(p, "r", encoding="utf-8") as f:
            rows = json.load(f)
        return rows if isinstance(rows, list) else None
    except Exception:
        return None


def _index(force: bool = False) -> Dict[str, List[list]]:
    """取月末索引，按日线 mtime 增量校验；通常 0.1 秒内返回。"""
    with _lock:
        mapping: Dict[str, List[list]] = _mem["map"] or {}

        files: Dict[str, float] = {}
        try:
            with os.scandir(_DAILY_DIR) as it:
                for e in it:
                    if e.name.endswith(".csv"):
                        try:
                            files[e.name[:-4]] = e.stat().st_mtime
                        except OSError:
                            pass
        except OSError:
            return mapping

        todo = []
        for code, mt in files.items():
            if force or code not in mapping:
                todo.append(code)
                continue
            rp = os.path.join(_RANK_DIR, code + ".json")
            if _stat_mtime(rp) < mt:          # 日线比索引新 → 重算这一只
                todo.append(code)

        for code in [c for c in mapping if c not in files]:
            mapping.pop(code, None)

        if todo:
            for code in todo:
                rows = None if force else _load_rank(code, files[code])
                if rows is None:
                    rows = _months_from_csv(code)
                    if rows:
                        _cache.write_month_rows(code, rows)
                if rows:
                    mapping[code] = rows
                else:
                    mapping.pop(code, None)
            _mem["map"] = mapping
        elif _mem["map"] is None:
            _mem["map"] = mapping
        return mapping


def refresh(force: bool = False) -> dict:
    """主动刷新索引（供接口/脚本调用）。"""
    t0 = time.time()
    m = _index(force=force)
    return {"stocks": len(m), "elapsed": round(time.time() - t0, 2)}


# ----------------------------------------------------------------------
# 可用范围
# ----------------------------------------------------------------------
def _months_between(lo_month: str, hi_month: str) -> List[str]:
    """lo_month 的下一个月 到 hi_month 之间的月份列表（lo 月没有月初基准，不可算）。"""
    y, m = int(lo_month[:4]), int(lo_month[5:7])
    m += 1
    if m > 12:
        y, m = y + 1, 1
    out = []
    while f"{y:04d}-{m:02d}" <= hi_month:
        out.append(f"{y:04d}-{m:02d}")
        m += 1
        if m > 12:
            y, m = y + 1, 1
    return out


def available(force: bool = False) -> dict:
    """月索引能支撑的月份/年份列表（读索引，约 0.1 秒）。"""
    mapping = _index(force=force)
    if not mapping:
        return {"months": [], "years": [], "from": None, "to": None}
    lo = min(rows[0][1] for rows in mapping.values() if rows)
    hi = max(rows[-1][1] for rows in mapping.values() if rows)
    months = _months_between(lo[:7], hi[:7])
    min_month = lo[:7]                 # 有数据的最早月份
    hi_month = hi[:7]

    # 各周期可算的前提：区间开始前那个月必须有收盘价（作为基准）
    years, halves, quarters = [], [], []
    for y in range(int(lo[:4]), int(hi[:4]) + 1):
        if _prev_month(f"{y}-01") >= min_month:
            years.append(str(y))
        for h, start in (("H1", f"{y}-01"), ("H2", f"{y}-07")):
            if _prev_month(start) >= min_month and start <= hi_month:
                halves.append(f"{y}{h}")
        for q, start in (("Q1", f"{y}-01"), ("Q2", f"{y}-04"),
                         ("Q3", f"{y}-07"), ("Q4", f"{y}-10")):
            if _prev_month(start) >= min_month and start <= hi_month:
                quarters.append(f"{y}{q}")
    return {"months": months, "quarters": quarters, "halves": halves,
            "years": years, "from": lo, "to": hi}


_QUARTER_START = {"Q1": "01-01", "Q2": "04-01", "Q3": "07-01", "Q4": "10-01"}
_QUARTER_END = {"Q1": "03-31", "Q2": "06-30", "Q3": "09-30", "Q4": "12-31"}


def _window(period: str, key: str) -> Tuple[str, str]:
    """返回 (区间起, 区间止) 的日期前缀，用于切片比对。

    period: year '2026' / half '2026H1' / quarter '2026Q3' / month '2026-11'
    """
    if period == "year":
        return f"{key}-01-01", f"{key}-12-31"
    if period == "half":
        year, half = key[:4], key[4:]
        return (f"{year}-01-01", f"{year}-06-30") if half == "H1" \
            else (f"{year}-07-01", f"{year}-12-31")
    if period == "quarter":
        year, q = key[:4], key[4:]
        return f"{year}-{_QUARTER_START[q]}", f"{year}-{_QUARTER_END[q]}"
    return f"{key}-01", f"{key}-31"


def _prev_month(ym: str, n: int = 1) -> str:
    y, m = int(ym[:4]), int(ym[5:7])
    m -= n
    while m <= 0:
        y, m = y - 1, m + 12
    return f"{y:04d}-{m:02d}"


# ----------------------------------------------------------------------
# 榜单
# ----------------------------------------------------------------------
def _row_from_index(code: str, rows: List[list], lo: str, hi: str) -> Optional[dict]:
    """用月末序列算区间涨跌幅。lo/hi 是日期前缀（年/月边界）。"""
    lo_ym, hi_ym = lo[:7], hi[:7]
    end = None          # 区间内最后一个月的月末
    base = None         # 区间开始前最后一个月的月末
    n_bars = 0
    for ym, dt, close, n in rows:
        if ym > hi_ym:
            break
        end = (dt, close)
        if ym >= lo_ym:
            n_bars += n
    for ym, dt, close, n in rows:
        if ym >= lo_ym:
            break
        base = (dt, close)
    if end is None or base is None or base[1] <= 0 or end[0] < lo:
        return None
    return {
        "code": code,
        "pct": (end[1] / base[1] - 1) * 100,
        "base_dt": base[0],
        "base_close": base[1],
        "end_dt": end[0],
        "end_close": end[1],
        "n_bars": n_bars,
    }


def ranking(period: str = "month", key: str = "", limit: int = 20) -> dict:
    """区间涨跌幅榜。period='month'|'year'，key 形如 '2026-11' / '2026'。

    每次调用都会按文件 mtime 增量校验索引（无变动约 0.1 秒），
    所以点开就是最新数据，不存在"缓存了旧行情"的问题。
    """
    period = period if period in ("year", "half", "quarter", "month") else "month"
    limit = max(1, min(int(limit or 20), 100))
    info = available()
    pool = {"year": info["years"], "half": info["halves"],
            "quarter": info["quarters"], "month": info["months"]}[period]
    if not pool:
        return {"error": "本地日线数据不足，请先同步数据"}
    if key not in pool:
        key = pool[-1]                       # 默认最新区间

    mapping = _index()
    lo, hi = _window(period, key)
    rows: List[dict] = []
    for code, seq in mapping.items():
        r = _row_from_index(code, seq, lo, hi)
        if r:
            rows.append(r)
    if not rows:
        return {"error": "该区间没有可用数据", "period": period, "key": key}

    # 过滤长期停牌股：区间内交易日数不足全市场一半，其涨跌幅只是断档前后的价格差
    med = sorted(r["n_bars"] for r in rows)[len(rows) // 2]
    rows = [r for r in rows if r["n_bars"] >= max(3, med * 0.5)]

    try:
        from .data.universe import load_universe
        uni = load_universe()
        name_of = uni.name_of
    except Exception:
        name_of = lambda c: ""            # noqa: E731

    for r in rows:
        r["name"] = name_of(r["code"]) or ""
        r["market_zh"] = _market_zh(r["code"])

    up = sorted(rows, key=lambda r: -r["pct"])[:limit]
    down = sorted(rows, key=lambda r: r["pct"])[:limit]
    return {
        "period": period,
        "key": key,
        "pool": pool,
        "from": info["from"],
        "to": info["to"],
        "total": len(rows),
        "up": up,
        "down": down,
    }


def _market_zh(code: str) -> str:
    try:
        import config
        return config.MARKETS.get(config.classify_market(code), {}).get("zh", "")
    except Exception:
        return ""
