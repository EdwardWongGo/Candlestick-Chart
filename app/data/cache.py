# -*- coding: utf-8 -*-
"""
K 线本地缓存 —— 减少重复拉取，支撑日终批量扫描

缓存策略：
- 每只股票 × 每个时间级别 → 一个 CSV 文件（data/{tf}/{code}.csv）
- 日线：缓存当日数据，扫描时若当天已缓存则直接读（日终批量场景一天只拉一次）
- 周线/月线：缓存最新一根日期，若未变化则读缓存
- 提供 ttl 参数控制有效期

Author: HZQ
"""
from __future__ import annotations

import csv
import json
import os
import time
from datetime import datetime
from typing import List, Optional

from ..models import Candle
import config


def _period_key(dt: str, timeframe: str) -> str:
    """把 K 线日期归一到所属周期（用于识别未完成周期的重复根）。"""
    if timeframe == "monthly":
        return dt[:7]   # YYYY-MM
    if timeframe == "weekly":
        try:
            d = datetime.strptime(dt[:10], "%Y-%m-%d")
            y, w, _ = d.isocalendar()
            return f"{y}-W{w:02d}"
        except (ValueError, TypeError):
            return dt
    return dt


def dedupe_candles(candles: List[Candle], timeframe: str) -> List[Candle]:
    """按周期去重：周线/月线同一周期只保留最后一根（最新未完成周期覆盖旧的）。

    背景：mootdx 对「当前未完成」的周线/月线，其 dt 会随拉取日变化
    （如 2026-09 的月线可能先后是 09-11 / 09-18 / 09-30）。增量同步若按
    dt 直接追加，会把同一周期写成多根，导致 K 线图与形态识别错乱。
    """
    if timeframe not in ("weekly", "monthly") or not candles:
        return candles
    seen = {}
    for c in candles:
        seen[_period_key(c.dt, timeframe)] = c   # 后出现的（更新的）覆盖前面的
    return sorted(seen.values(), key=lambda c: c.dt)


class KlineCache:
    # 缓存根目录：data/（结构为 data/{timeframe}/{code}.csv）
    # 说明：早期为 output/cache/{VERSION}/ 版本化目录，现统一迁移到 data/ 目录
    # root 语义：留空 → config.DATA_DIR；相对路径 → 相对 DATA_DIR 解析；
    #            绝对路径 → 原样使用。
    #   这样打包后（USER_DATA_DIR 指向 %APPDATA%）缓存自动落到用户可写目录，
    #   而不依赖进程 cwd，避免双击 exe 时路径错位。
    def __init__(self, root: str = ""):
        if not root:
            self.root = config.DATA_DIR
        elif os.path.isabs(root):
            self.root = root
        else:
            self.root = os.path.join(config.DATA_DIR, root)

    def _path(self, code: str, timeframe: str) -> str:
        return os.path.join(self.root, timeframe, f"{code}.csv")

    def _meta_path(self, code: str, timeframe: str) -> str:
        return os.path.join(self.root, timeframe, f"{code}.meta")

    # ------------------------------------------------------------------
    def get(self, code: str, timeframe: str, ttl: int = 3600,
            tail: Optional[int] = None) -> Optional[List[Candle]]:
        """读取缓存；ttl 秒内有效返回数据，否则 None。ttl=None 时忽略有效期（供同步增量读取）。

        tail: 只解析最后 N 行（升序尾段）。日线缓存回补到 2020 年后单文件约 1750 行，
        筛选只需最近几百根，按行截断后再解析可省掉约 3/4 的 float 解析开销。
        """
        p = self._path(code, timeframe)
        mp = self._meta_path(code, timeframe)
        if not os.path.exists(p):
            return None
        # ttl 校验（None = 永不判过期）
        if ttl is not None:
            try:
                mtime = os.path.getmtime(p)
                if time.time() - mtime > ttl:
                    return None
            except OSError:
                pass

        # 只解析需要的尾段：tail 模式下直接从文件末尾 seek，不读整只 1750 行
        # （全市场扫描要读上万次，整读 + splitlines 占了大头）
        candles: List[Candle] = []
        for line in self._read_rows(p, tail):
            parts = line.split(",")
            if len(parts) < 6:
                continue
            try:
                candles.append(Candle(
                    dt=parts[0],
                    open=float(parts[1]), high=float(parts[2]),
                    low=float(parts[3]), close=float(parts[4]),
                    volume=float(parts[5]),
                ))
            except ValueError:
                continue
        # 周线/月线按周期去重（防历史脏数据：同一周期被写成多根）
        candles = dedupe_candles(candles, timeframe)
        return candles if candles else None

    def _read_rows(self, path: str, tail: Optional[int] = None) -> List[str]:
        """读 CSV 的数据行（去掉表头）。tail 时从文件末尾 seek，只取最后 N 行。

        单行约 40~60 字节（日期 10 + 5 个数字），按 48 字节/行估算并留余量；
        首行可能被截断，直接丢弃。
        """
        try:
            size = os.path.getsize(path)
        except OSError:
            return []
        if tail and tail > 0 and size > tail * 64 + 512:
            approx = tail * 64 + 512
            lines = []
            while True:
                try:
                    with open(path, "rb") as f:
                        f.seek(size - approx)
                        chunk = f.read().decode("utf-8", "ignore")
                except OSError:
                    return []
                lines = chunk.splitlines()
                # 首行可能被截断；从末尾读时它本来就没有表头，必须丢掉
                lines = lines[1:] if approx < size else lines
                if len(lines) >= tail or approx >= size:
                    break
                approx = min(size, approx * 2)      # 行比预估的长，扩大窗口重读
            return lines[-tail:]
        try:
            with open(path, "r", encoding="utf-8") as f:
                lines = f.read().splitlines()
        except OSError:
            return []
        return lines[1:] if lines else []

    def set(self, code: str, timeframe: str, candles: List[Candle]):
        """写入缓存（周线/月线写入前按周期去重）。

        日线同时更新月末索引 `data/rank/{code}.json`（涨跌榜用）：
        所有写缓存的路径（同步、回补、扫描补拉）都经过这里，索引因此始终与 K 线同步，
        涨跌榜不必每次重扫 320MB 日线，点开即出结果。
        """
        if not candles:
            return
        candles = dedupe_candles(candles, timeframe)
        os.makedirs(os.path.dirname(self._path(code, timeframe)), exist_ok=True)
        with open(self._path(code, timeframe), "w", newline="", encoding="utf-8") as f:
            w = csv.writer(f)
            w.writerow(["dt", "open", "high", "low", "close", "volume"])
            for c in candles:
                w.writerow([c.dt, c.open, c.high, c.low, c.close, c.volume])
        if timeframe == "daily":
            self.write_month_index(code, candles)

    # ------------------------------------------------------------------
    # 月末索引：涨跌榜只关心每月最后一个交易日的收盘，单只约 85 条
    # ------------------------------------------------------------------
    def rank_path(self, code: str) -> str:
        return os.path.join(self.root, "rank", f"{code}.json")

    def write_month_index(self, code: str, candles: List[Candle]):
        """由日线 K 线生成月末索引并落盘。"""
        rows = []
        cur = None
        for c in candles:
            ym = c.dt[:7]
            if cur is None or cur[0] != ym:
                cur = [ym, c.dt, c.close, 1]
                rows.append(cur)
            else:
                cur[1] = c.dt
                cur[2] = c.close
                cur[3] += 1
        self.write_month_rows(code, rows)

    def write_month_rows(self, code: str, rows: List[list]):
        """直接写入月末索引 [[月, 月末日期, 收盘, 当月交易日数], ...]。"""
        if not rows:
            return
        try:
            p = self.rank_path(code)
            os.makedirs(os.path.dirname(p), exist_ok=True)
            tmp = p + ".tmp"
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(rows, f, separators=(",", ":"))
            os.replace(tmp, p)
        except Exception:
            pass

    def is_fresh(self, code: str, timeframe: str, ttl: int = 3600) -> bool:
        """是否命中有效缓存。"""
        p = self._path(code, timeframe)
        if not os.path.exists(p):
            return False
        return (time.time() - os.path.getmtime(p)) <= ttl
