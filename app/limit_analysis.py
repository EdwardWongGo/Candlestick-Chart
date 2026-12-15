# -*- coding: utf-8 -*-
"""
本地日线推导模块 —— 涨停/跌停/未封板/连板/涨停次数

背景：东财涨停池只保留约 10 个交易日历史，跌停池/炸板池近期返回空，
因此「历史统计」类指标（涨停次数、跌停连板、未封板）统一基于本地日线 K 线推导。

涨跌幅限制（2025-06 沪深交易所新规后）：
- 主板（含 ST/*ST）：10%     ← 新规前 ST 为 5%，2025-06 起统一放宽至 10%
- 科创板 / 创业板（含 ST）：20%
- 北交所：30%
- 上市首日无限制（次新 5 日内不纳入统计，由调用方控制）

Author: HZQ
"""
from __future__ import annotations

from datetime import datetime
from typing import List, Optional

import config
from .models import Candle

# 主板风险警示股涨跌幅放宽到 10% 的生效日（沪深交易所 2025-06 新规）
ST_MAIN_REFORM_DATE = "2025-06-27"


def limit_pct(code: str, name: str = "", date: str = "") -> float:
    """涨跌幅限制比例。

    date 为交易日（'YYYY-MM-DD'）：主板 ST 在 ST_MAIN_REFORM_DATE 之前是 5%，
    之后与普通股一致为 10%。不传 date 时按最新规则（10%）计算。
    """
    m = config.classify_market(code)
    if m in ("kcb", "cyb"):
        return 0.20          # 科创/创业：ST 与普通股均为 20%
    if m == "bj":
        return 0.30          # 北交所 30%
    if "ST" in (name or "").upper():
        # 主板 ST：2025-06-27 前 5%，之后 10%
        if date and date < ST_MAIN_REFORM_DATE:
            return 0.05
        return 0.10
    return 0.10


def _limit_price(prev_close: float, code: str, name: str, direction: str,
                 date: str = "") -> float:
    pct = limit_pct(code, name, date)
    if direction == "up":
        return round(prev_close * (1 + pct), 2)
    return round(prev_close * (1 - pct), 2)


def is_limit_up(c: Candle, prev_close: float, code: str, name: str = "") -> bool:
    """涨停判定：收盘价 >= 涨停价（含舍入容差）。按 K 线自身日期判定规则。"""
    if prev_close <= 0:
        return False
    return round(c.close, 2) >= _limit_price(prev_close, code, name, "up", c.dt) - 0.005


def is_limit_down(c: Candle, prev_close: float, code: str, name: str = "") -> bool:
    """跌停判定：收盘价 <= 跌停价（含舍入容差）。按 K 线自身日期判定规则。"""
    if prev_close <= 0:
        return False
    return round(c.close, 2) <= _limit_price(prev_close, code, name, "down", c.dt) + 0.005


def is_unsealed_up(c: Candle, prev_close: float, code: str, name: str = "") -> bool:
    """未封板涨停：当日最高触及涨停价，但收盘未封住。"""
    if prev_close <= 0:
        return False
    lp = _limit_price(prev_close, code, name, "up", c.dt)
    return round(c.high, 2) >= lp - 0.005 and round(c.close, 2) < lp - 0.005


def is_unsealed_down(c: Candle, prev_close: float, code: str, name: str = "") -> bool:
    """未封板跌停：当日最低触及跌停价，但收盘未封住。"""
    if prev_close <= 0:
        return False
    lp = _limit_price(prev_close, code, name, "down", c.dt)
    return round(c.low, 2) <= lp + 0.005 and round(c.close, 2) > lp + 0.005


def count_limit_up(candles: List[Candle], code: str, name: str = "", days: int = None) -> int:
    """近 days 根 K 线的涨停次数（days=None 统计全部）。

    涨跌幅限制按「代码+板块」算，与日期无关的（非主板 ST）只算一次；
    主板 ST 在 2025-06-27 前后限制不同（5% → 10%），逐根按日期取规则，
    用两个预计算值切换，避免每根都重新判断板块。
    """
    n = len(candles)
    if n < 2:
        return 0
    is_st = ("ST" in (name or "").upper()
             and config.classify_market(code) not in ("kcb", "cyb", "bj"))
    start = max(1, n - days) if days else 1
    # 非 ST / 非主板 ST：单一比例，循环外算一次
    pct = limit_pct(code, name)
    cnt = 0
    for i in range(start, n):
        pc = candles[i - 1].close
        if pc <= 0:
            continue
        if is_st:
            p = 0.05 if candles[i].dt < ST_MAIN_REFORM_DATE else 0.10
        else:
            p = pct
        if round(candles[i].close, 2) >= round(pc * (1 + p), 2) - 0.005:
            cnt += 1
    return cnt


def limit_up_boards(candles: List[Candle], code: str, name: str = "") -> int:
    """最近连续涨停连板数（最新一根须为涨停，往前连续计数）。"""
    n = len(candles)
    if n < 2:
        return 0
    if not is_limit_up(candles[-1], candles[-2].close, code, name):
        return 0
    boards = 1
    for i in range(n - 2, 0, -1):
        if is_limit_up(candles[i], candles[i - 1].close, code, name):
            boards += 1
        else:
            break
    return boards


def limit_down_boards(candles: List[Candle], code: str, name: str = "") -> int:
    """最近连续跌停连板数（最新一根须为跌停，往前连续计数）。"""
    n = len(candles)
    if n < 2:
        return 0
    if not is_limit_down(candles[-1], candles[-2].close, code, name):
        return 0
    boards = 1
    for i in range(n - 2, 0, -1):
        if is_limit_down(candles[i], candles[i - 1].close, code, name):
            boards += 1
        else:
            break
    return boards
