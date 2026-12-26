# -*- coding: utf-8 -*-
"""
ST 与暴雷预警 —— 风险警示股识别 + 业绩「暴雷」信号 + 风险公告扫描

定位：形态筛选「剔除 ST」是一票否决，但用户往往还想知道「我关注的票有没有雷」。
本模块把散落在各处的风险信息聚合成一份可筛可查的风险清单：

1. ST 风险警示股（来源：本地股票池名称）
   - ST / *ST / 退市整理（名称含「退」）
   - 判雷：连续两年亏损、净资产为负、营收 < 1 亿、股价长期低于面值 1 元 → 退市风险

2. 暴雷信号（来源：东财公开报表，按报告期批量取数，本地缓存 12 小时）
   - 业绩预告「暴雷」：预亏 / 首亏 / 续亏 / 预减（同花顺、东财口径一致）
   - 业绩报表「续亏」：前三季度归母净利为负，且上年同期亦亏损 → 年报大概率续亏
   - 营收 < 1 亿元 + 净利润为负 → ST 新规下的组合财务类退市风险

3. 风险公告（来源：东财公告接口，按股票查询，覆盖近 120 天）
   - 立案调查 / 终止上市 / 风险警示 / 纪律处分 / 退市整理 / 谴责

缓存：
  data/risk_watch.json      风险清单（12 小时有效，可 ?refresh=1 强制刷新）
  data/risk_ann/<code>.json 单股公告缓存（12 小时）

说明：东财接口有风控，本模块复用 market_events 的串行节流（最小间隔 + 抖动）。

Author: HZQ
"""
from __future__ import annotations

import json
import os
import random
import re
import threading
import time
from datetime import datetime, timedelta
from typing import Dict, List, Optional

import config
from .data.source import get_quote_source
from .data.universe import load_universe

# ---------------------------------------------------------------------------
# 路径 / 常量
# ---------------------------------------------------------------------------
_CACHE_PATH = os.path.join(config.DATA_DIR, "risk_watch.json")
_ANN_DIR = os.path.join(config.DATA_DIR, "risk_ann")
_CACHE_TTL = 12 * 3600        # 风险清单缓存 12 小时
_ANN_TTL = 12 * 3600          # 单股公告缓存 12 小时
_ANN_LOOKBACK_DAYS = 120      # 风险公告回看天数

_UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
       "(KHTML, like Gecko) Chrome/117.0.0.0 Safari/537.36")
_DATACENTER = "https://datacenter-web.eastmoney.com/api/data/v1/get"
_ANN_URL = "https://np-anotice-stock.eastmoney.com/api/security/ann"

# 业绩预告「暴雷」类型（东财 PREDICT_TYPE）
_BAD_FORECAST_TYPES = ("预亏", "首亏", "续亏", "预减", "略减")

# 风险公告关键词 → 严重度（数字越大越严重）
_ANN_KEYWORDS = [
    ("终止上市", 100),
    ("退市风险警示", 95),
    ("立案", 90),
    ("立案调查", 90),
    ("退市整理", 88),
    ("风险警示", 80),
    ("纪律处分", 70),
    ("公开谴责", 65),
    ("通报批评", 55),
    ("监管函", 50),
    ("问询函", 40),
    ("关注函", 40),
    ("担保逾期", 45),
    ("债务逾期", 60),
    ("资金占用", 55),
    ("违规担保", 55),
    ("计提", 35),
]

_lock = threading.Lock()
_mem: Dict[str, dict] = {"data": None, "ts": 0.0}

# 本模块自己的请求节流（最小间隔 0.25s + 抖动，远低于东财限流阈值）
_MIN_INTERVAL = 0.25
_last_req = 0.0
_sess = None


def _session():
    """惰性创建 requests.Session（带 UA）。"""
    global _sess
    if _sess is None:
        import requests
        s = requests.Session()
        s.headers.update({"User-Agent": _UA})
        _sess = s
    return _sess


# ---------------------------------------------------------------------------
# 基础工具
# ---------------------------------------------------------------------------
def _now_str() -> str:
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def _parse_dt(s: str) -> Optional[datetime]:
    if not s:
        return None
    s = str(s).strip()[:10]
    try:
        return datetime.strptime(s, "%Y-%m-%d")
    except (ValueError, TypeError):
        return None


def _days_ago(s: str) -> int:
    d = _parse_dt(s)
    if not d:
        return 9999
    return max(0, (datetime.now() - d).days)


def _num(v, default=None):
    try:
        if v in (None, "", "-", "—"):
            return default
        return float(v)
    except (TypeError, ValueError):
        return default


def _http_get(url: str, params: dict, timeout: int = 20) -> dict:
    """东财统一请求。

    说明：本模块取数频率很低（一次构建十几~二十次请求，且结果缓存 12 小时），
    因此**不共用** market_events 的全局串行节流（那条 0.8s 队列在同步/其它模块
    并发时会堵到几十秒），只用本模块自己的最小间隔（0.25s）+ 抖动，
    仍远低于东财同 IP 限流阈值。
    """
    global _last_req
    wait = _MIN_INTERVAL - (time.time() - _last_req)  # noqa: F821

    if wait > 0:
        time.sleep(wait + random.uniform(0.05, 0.2))
    try:
        r = _session().get(url, params=params, timeout=timeout,
                           headers={"Referer": "https://data.eastmoney.com/"})
        return r.json()
    except Exception:
        return {}
    finally:
        _last_req = time.time()


# ---------------------------------------------------------------------------
# ST 判定
# ---------------------------------------------------------------------------
def st_type(code: str, name: str) -> str:
    """ST 类型：*ST / ST / 退市整理 / ''（非 ST）。"""
    n = (name or "").upper().replace(" ", "")
    if "退" in n:
        return "退市整理"
    if "*ST" in n or "ST*" in n:
        return "*ST"
    if "ST" in n:
        return "ST"
    return ""


def is_risk_stock(code: str, name: str) -> bool:
    return bool(st_type(code, name))


# ---------------------------------------------------------------------------
# 东财报表：业绩预告 / 业绩报表
# ---------------------------------------------------------------------------
def _latest_report_period() -> str:
    """当前应关注的报告期：按自然月推断最近一个已披露/即将披露的报告期。

    1~4 月 → 上年年报；5~8 月 → 当年一季报/中报；9~12 月 → 三季报。
    仅用于业绩报表批量取数的过滤条件，取不到会自动尝试上一个报告期。
    """
    now = datetime.now()
    y, m = now.year, now.month
    if m <= 4:
        return f"{y - 1}-12-31"
    if m <= 8:
        return f"{y}-03-31" if m <= 6 else f"{y}-06-30"
    return f"{y}-09-30"


def _annual_period(period: str) -> str:
    """报告期对应的年报口径：2026-09-30 → 2026-12-31（年报预告）。"""
    d = _parse_dt(period)
    if not d:
        return period
    return f"{d.year}-12-31"


def _prev_report_period(period: str) -> Optional[str]:
    """上一个报告期（如 2026-09-30 → 2026-06-30 → 2026-03-31 → 2025-12-31）。"""
    d = _parse_dt(period)
    if not d:
        return None
    chain = ["03-31", "06-30", "09-30", "12-31"]
    y, md = d.year, d.strftime("%m-%d")
    if md not in chain:
        return None
    i = chain.index(md)
    if i == 0:
        return f"{y - 1}-12-31"
    return f"{y}-{chain[i - 1]}"


def _lico_page(period: str, page: int, page_size: int = 500) -> dict:
    """业绩报表（RPT_LICO_FN_CPD）单页：全市场、指定报告期。"""
    flt = f"(REPORTDATE='{period}')(SECURITY_TYPE_CODE=\"058001001\")"
    return _http_get(_DATACENTER, {
        "reportName": "RPT_LICO_FN_CPD",
        "columns": "SECURITY_CODE,SECURITY_NAME_ABBR,REPORTDATE,PARENT_NETPROFIT,"
                   "YSTZ,SJLTZ,NOTICE_DATE,BASIC_EPS,TOTAL_OPERATE_INCOME",
        "pageSize": page_size, "pageNumber": page,
        "sortColumns": "SECURITY_CODE", "sortTypes": "1",
        "filter": flt,
    })


def _row_to_perf(x: dict, period: str) -> Optional[tuple]:
    """业绩报表行 → (code, {...})；非 A 股代码返回 None。"""
    code = str(x.get("SECURITY_CODE") or "").zfill(6)
    if not code.isdigit() or config.classify_market(code) == "other":
        return None
    return code, {
        "netprofit": _num(x.get("PARENT_NETPROFIT")),
        "revenue_yoy": _num(x.get("YSTZ")),
        "profit_yoy": _num(x.get("SJLTZ")),
        "notice_date": (x.get("NOTICE_DATE") or "")[:10],
        "period": period,
    }


def _fetch_page(period: str, page: int) -> dict:
    """业绩报表单页：先走节流通道，失败直接裸连兜底（节流通道在队列拥塞时会等很久）。"""
    d = _lico_page(period, page)
    if (d.get("result") or {}).get("data"):
        return d
    # 兜底：独立 session 直连（仍带 UA/Referer），只用于节流通道无响应的极端场景
    try:
        import requests as _rq
        r = _rq.get(_DATACENTER, params={
            "reportName": "RPT_LICO_FN_CPD",
            "columns": "SECURITY_CODE,SECURITY_NAME_ABBR,REPORTDATE,PARENT_NETPROFIT,"
                       "YSTZ,SJLTZ,NOTICE_DATE,BASIC_EPS,TOTAL_OPERATE_INCOME",
            "pageSize": 500, "pageNumber": page,
            "sortColumns": "SECURITY_CODE", "sortTypes": "1",
            "filter": f"(REPORTDATE='{period}')(SECURITY_TYPE_CODE=\"058001001\")",
        }, headers={"User-Agent": _UA,
                    "Referer": "https://data.eastmoney.com/"}, timeout=25)
        return r.json()
    except Exception:
        return {}


def _fetch_performance(period: str, max_pages: int = 12) -> Dict[str, dict]:
    """全市场业绩报表（指定报告期）：{code: {...}}。

    每页 500 条、约 12 页，走节流通道约 10~15 秒；结果进内存/磁盘缓存。
    """
    out: Dict[str, dict] = {}
    first = _fetch_page(period, 1)
    res = first.get("result") or {}
    pages = int(res.get("pages") or 0)
    for x in res.get("data") or []:
        r = _row_to_perf(x, period)
        if r:
            out[r[0]] = r[1]
    for pg in range(2, min(pages, max_pages) + 1):
        nxt = _fetch_page(period, pg)
        for x in (nxt.get("result") or {}).get("data") or []:
            r = _row_to_perf(x, period)
            if r:
                out[r[0]] = r[1]
    return out


def _forecast_page(period: str, page: int, page_size: int = 500) -> dict:
    """业绩预告（RPT_PUBLIC_OP_NEWPREDICT）单页：全市场、指定报告期。"""
    return _http_get(_DATACENTER, {
        "reportName": "RPT_PUBLIC_OP_NEWPREDICT",
        "columns": "SECURITY_CODE,SECURITY_NAME_ABBR,NOTICE_DATE,REPORT_DATE,"
                   "PREDICT_TYPE,PREDICT_FINANCE,PREDICT_CONTENT,"
                   "ADD_AMP_LOWER,ADD_AMP_UPPER",
        "pageSize": page_size, "pageNumber": page,
        "filter": f"(REPORT_DATE='{period}')",
    })


def _fetch_forecasts(period: str, max_pages: int = 6) -> Dict[str, dict]:
    """全市场业绩预告（指定报告期）：{code: 最新一条预告}。"""
    out: Dict[str, dict] = {}
    for pg in range(1, max_pages + 1):
        d = _forecast_page(period, pg)
        res = d.get("result") or {}
        rows = res.get("data") or []
        for x in rows:
            code = str(x.get("SECURITY_CODE") or "").zfill(6)
            if not code.isdigit() or config.classify_market(code) == "other":
                continue
            notice = (x.get("NOTICE_DATE") or "")[:10]
            cur = out.get(code)
            if cur and cur.get("notice_date", "") >= notice:
                continue
            out[code] = {
                "notice_date": notice,
                "type": x.get("PREDICT_TYPE") or "",
                "finance": x.get("PREDICT_FINANCE") or "",
                "content": (x.get("PREDICT_CONTENT") or "")[:200],
                "amp_lower": _num(x.get("ADD_AMP_LOWER")),
                "amp_upper": _num(x.get("ADD_AMP_UPPER")),
                "period": period,
            }
        if not res.get("pages") or pg >= int(res.get("pages")):
            break
    return out


# ---------------------------------------------------------------------------
# 风险公告（按股票查询）
# ---------------------------------------------------------------------------
def _ann_cache_path(code: str) -> str:
    return os.path.join(_ANN_DIR, f"{code}.json")


def _fetch_announcements(code: str, days: int = _ANN_LOOKBACK_DAYS) -> List[dict]:
    """单只股票近期公告（带 12 小时缓存），只保留命中风险关键词的条目。"""
    p = _ann_cache_path(code)
    try:
        if os.path.exists(p) and time.time() - os.path.getmtime(p) < _ANN_TTL:
            with open(p, "r", encoding="utf-8") as f:
                return json.load(f)
    except Exception:
        pass

    d = _http_get(_ANN_URL, {
        "sr": -1, "page_size": 30, "page_index": 1,
        "ann_type": "A", "client_source": "web", "stock_list": code,
    }, timeout=15)
    rows = (d.get("data") or {}).get("list") or []
    cutoff = datetime.now() - timedelta(days=days)
    hits: List[dict] = []
    for x in rows:
        title = x.get("title") or x.get("title_ch") or ""
        date = (x.get("notice_date") or "")[:10]
        dt = _parse_dt(date)
        if not dt or dt < cutoff:
            continue
        sev, kw = _ann_severity(title)
        if sev <= 0:
            continue
        hits.append({
            "date": date,
            "title": title[:120],
            "keyword": kw,
            "severity": sev,
            "code": x.get("art_code") or "",
        })
    hits.sort(key=lambda z: (z["severity"], z["date"]), reverse=True)
    try:
        os.makedirs(_ANN_DIR, exist_ok=True)
        with open(p, "w", encoding="utf-8") as f:
            json.dump(hits, f, ensure_ascii=False)
    except Exception:
        pass
    return hits


def _ann_severity(title: str) -> tuple:
    """标题命中风险关键词 → (严重度, 关键词)；未命中返回 (0, '')。"""
    t = title or ""
    for kw, sev in _ANN_KEYWORDS:
        if kw in t:
            return sev, kw
    return 0, ""


def _ann_scan_recent(pages: int = 8, page_size: int = 100) -> Dict[str, List[dict]]:
    """全市场近期公告一次扫描（最近约 800 条公告，约 2 秒），按代码分组返回风险命中。

    相比「按股票逐只查询」（数千只股票 × 1 次请求），全市场公告列表只需几页，
    是构建风险清单时唯一适合的取公告方式。命中结果按代码落盘缓存。
    """
    by_code: Dict[str, List[dict]] = {}
    cutoff = datetime.now() - timedelta(days=_ANN_LOOKBACK_DAYS)
    seen = set()
    for pg in range(1, pages + 1):
        d = _http_get(_ANN_URL, {
            "sr": -1, "page_size": page_size, "page_index": pg,
            "ann_type": "A", "client_source": "web",
        }, timeout=15)
        rows = (d.get("data") or {}).get("list") or []
        if not rows:
            break
        for x in rows:
            title = x.get("title") or x.get("title_ch") or ""
            date = (x.get("notice_date") or "")[:10]
            dt = _parse_dt(date)
            if not dt or dt < cutoff:
                continue
            sev, kw = _ann_severity(title)
            if sev <= 0:
                continue
            for c in (x.get("codes") or []):
                code = str(c.get("stock_code") or "").zfill(6)
                if not code.isdigit() or config.classify_market(code) == "other":
                    continue
                key = (code, title[:60])
                if key in seen:
                    continue
                seen.add(key)
                by_code.setdefault(code, []).append({
                    "date": date, "title": title[:120],
                    "keyword": kw, "severity": sev,
                    "code": x.get("art_code") or "",
                })
    for code, items in by_code.items():
        items.sort(key=lambda z: (z["severity"], z["date"]), reverse=True)
        # 缓存到单股文件，供单股风险查询复用
        try:
            os.makedirs(_ANN_DIR, exist_ok=True)
            with open(_ann_cache_path(code), "w", encoding="utf-8") as f:
                json.dump(items, f, ensure_ascii=False)
        except Exception:
            pass
    return by_code


def _apply_announcements(stocks: List[dict]) -> None:
    """给清单里的股票写入风险公告（全市场一次扫描，不逐只请求）。"""
    try:
        ann_map = _ann_scan_recent()
    except Exception:
        ann_map = {}
    for s in stocks:
        anns = ann_map.get(s.get("code", ""), [])
        s["ann"] = anns
        s["ann_level"] = max([a["severity"] for a in anns], default=0)
        s["ann_count"] = len(anns)


# ---------------------------------------------------------------------------
# 风险清单构建
# ---------------------------------------------------------------------------
def _build(force: bool = False) -> dict:
    """构建风险清单（ST 股 + 暴雷 + 风险公告）。"""
    with _lock:
        now = time.time()
        if not force and _mem["data"] is not None and now - _mem["ts"] < _CACHE_TTL:
            return _mem["data"]

        # 磁盘缓存（跨进程复用）
        if not force:
            try:
                if os.path.exists(_CACHE_PATH) and now - os.path.getmtime(_CACHE_PATH) < _CACHE_TTL:
                    with open(_CACHE_PATH, "r", encoding="utf-8") as f:
                        cached = json.load(f)
                    if isinstance(cached, dict) and cached.get("stocks"):
                        _mem["data"], _mem["ts"] = cached, now
                        return cached
            except Exception:
                pass

        data = _build_fresh()
        _mem["data"], _mem["ts"] = data, time.time()
        _index_stocks(data)
        try:
            os.makedirs(os.path.dirname(_CACHE_PATH), exist_ok=True)
            with open(_CACHE_PATH, "w", encoding="utf-8") as f:
                json.dump(data, f, ensure_ascii=False)
        except Exception:
            pass
        return data


def _build_fresh() -> dict:
    """真正去拉数据构建清单（全量，约 10~20 秒）。"""
    u = load_universe()
    names = dict(u._names or {})
    codes = list(u.codes)

    # ---- 业绩报表：本期 + 上期（用于判断续亏）----
    period = _latest_report_period()
    perf = _fetch_performance(period)
    prev_period = _prev_report_period(period)
    prev_perf = _fetch_performance(prev_period) if prev_period else {}
    if not perf and prev_period:
        # 本期无数据（报告期未开始披露）时回退上一期
        period = prev_period
        perf, prev_period = prev_perf, _prev_report_period(period)
        prev_perf = _fetch_performance(prev_period) if prev_period else {}

    # ---- 业绩预告：以「年报预告」为最新口径（覆盖预亏/首亏/预减等），
    #      该股没有年报预告时回落到本期预告（三季报预告等）----
    fc: Dict[str, dict] = {}
    for code, f in _fetch_forecasts(period).items():
        fc[code] = f
    if period[5:7] != "12":
        for code, f in _fetch_forecasts(_annual_period(period)).items():
            fc[code] = f

    stocks: List[dict] = []
    # 预取全市场近期公告一次（约 2 秒），用于给命中股票补风险公告
    try:
        ann_map = _ann_scan_recent()
    except Exception:
        ann_map = {}
    for code in codes:
        name = names.get(code, "")
        stt = st_type(code, name)
        p = perf.get(code) or {}
        pp = prev_perf.get(code) or {}
        f = fc.get(code) or {}

        reasons: List[dict] = []
        severity = 0

        # ① ST 名称本身
        if stt:
            reasons.append({"tag": stt, "level": 60 if stt == "ST" else 90,
                            "text": f"名称带 {stt}（风险警示）"})

        np_now = p.get("netprofit")
        np_prev = pp.get("netprofit")

        # ② 业绩预告暴雷（首亏/续亏/预亏 = 亏；预减 = 减；扭亏/减亏 不算雷）
        ftype = f.get("type") or ""
        _BAD_LOSS = ("预亏", "首亏", "续亏")
        if ftype in _BAD_LOSS or ftype in ("预减", "略减"):
            lv = 85 if ftype in _BAD_LOSS else 70
            reasons.append({
                "tag": "业绩预亏" if ftype in _BAD_LOSS else "业绩预减",
                "level": lv,
                "text": f"{str(f.get('period', period))[:4]} 年报业绩预告「{ftype}」"
                        f"{'：' + f['content'] if f.get('content') else ''}"[:120],
            })

        # ③ 续亏：本期亏损且上期也亏损 → 年报大概率续亏
        if np_now is not None and np_now < 0 and np_prev is not None and np_prev < 0:
            reasons.append({"tag": "连续亏损", "level": 80,
                            "text": f"最近两期归母净利均为负（{np_prev/1e8:.2f} 亿 → {np_now/1e8:.2f} 亿）"})
        elif np_now is not None and np_now < 0:
            reasons.append({"tag": "本期亏损", "level": 65,
                            "text": f"最近一期归母净利 {np_now/1e8:.2f} 亿元"})

        # ④ 组合财务指标：营收 < 1 亿且净利为负 → ST 新规退市风险
        rev_yoy = p.get("revenue_yoy")
        if rev_yoy is not None and rev_yoy < -50 and np_now is not None and np_now < 0:
            reasons.append({"tag": "营收腰斩", "level": 70,
                            "text": f"最近一期营收同比 {rev_yoy:.1f}% 且净利润为负"})

        # ⑤ 股价接近面值（1 元退市风险）
        try:
            from .data.cache import KlineCache
            bars = KlineCache().get(code, "daily", ttl=None, tail=2)
            if bars and bars[-1].close and bars[-1].close < 1.5:
                reasons.append({"tag": "面值退市风险", "level": 75,
                                "text": f"最新收盘价 {bars[-1].close:.2f} 元，逼近 1 元面值"})
        except Exception:
            pass

        if not reasons:
            continue

        severity = max(r["level"] for r in reasons)
        anns = ann_map.get(code, [])
        stocks.append({
            "code": code,
            "name": name,
            "market": config.classify_market(code),
            "st_type": stt,
            "severity": severity,
            "reasons": reasons,
            "netprofit": np_now,
            "profit_yoy": p.get("profit_yoy"),
            "revenue_yoy": p.get("revenue_yoy"),
            "report_period": p.get("period") or period,
            "forecast_type": ftype,
            "forecast_content": f.get("content") or "",
            "ann": anns,
            "ann_level": max([a["severity"] for a in anns], default=0),
            "ann_count": len(anns),
        })

    stocks.sort(key=lambda s: (-s["severity"], s["code"]))
    return {
        "ts": _now_str(),
        "report_period": period,
        "total": len(stocks),
        "stocks": stocks,
    }


# ---------------------------------------------------------------------------
# 对外接口
# ---------------------------------------------------------------------------
def _attach_quotes(stocks: List[dict], limit: int = 400) -> None:
    """给清单前 limit 只股票补充最新价 / 涨跌幅 / 市值（批量快照，失败忽略）。"""
    if not stocks:
        return
    codes = [s["code"] for s in stocks[:limit]]
    try:
        quotes = get_quote_source().batch_quotes(codes)
    except Exception:
        quotes = {}
    for s in stocks:
        q = quotes.get(s["code"]) or {}
        s["price"] = q.get("price") or None
        s["change_pct"] = q.get("change_pct")
        s["market_cap"] = q.get("market_cap")
        s["name"] = s.get("name") or q.get("name", "")


def get_risk_overview(force: bool = False, with_quotes: bool = True) -> dict:
    """ST 与暴雷预警总览（清单 + 统计）。"""
    data = _build(force=force)
    stocks = data.get("stocks") or []
    if with_quotes:
        _attach_quotes(stocks)

    st_cnt = sum(1 for s in stocks if s.get("st_type"))
    loss_cnt = sum(1 for s in stocks if any(
        r.get("tag") in ("业绩预亏", "业绩预减", "连续亏损", "本期亏损") for r in s.get("reasons", [])))
    ann_cnt = sum(1 for s in stocks if s.get("ann_level", 0) > 0)

    # 按严重度分档（0-100 → 高/中/低）
    def tier(s):
        sev = s.get("severity", 0)
        if sev >= 90:
            return "high"
        if sev >= 70:
            return "mid"
        return "low"

    for s in stocks:
        s["tier"] = tier(s)

    high = sum(1 for s in stocks if s.get("tier") == "high")
    mid = sum(1 for s in stocks if s.get("tier") == "mid")
    low = sum(1 for s in stocks if s.get("tier") == "low")

    # 关键词汇总（风险公告）
    ann_kw: Dict[str, int] = {}
    for s in stocks:
        for a in s.get("ann", []):
            kw = a.get("keyword") or ""
            if kw:
                ann_kw[kw] = ann_kw.get(kw, 0) + 1

    # 标签汇总（ST / 业务暴雷 / 公告类目）
    tag_cnt: Dict[str, int] = {}
    for s in stocks:
        for r in s.get("reasons", []):
            tag = r.get("tag") or ""
            if tag:
                tag_cnt[tag] = tag_cnt.get(tag, 0) + 1

    return {
        "ts": data.get("ts"),
        "report_period": data.get("report_period"),
        "total": len(stocks),
        "stats": {
            "st": st_cnt,
            "loss": loss_cnt,
            "ann": ann_cnt,
            "high": high,
            "mid": mid,
            "low": low,
        },
        "tags": sorted([{"tag": k, "count": v} for k, v in tag_cnt.items()],
                       key=lambda x: -x["count"]),
        "ann_keywords": sorted(
            [{"kw": k, "count": v} for k, v in ann_kw.items()],
            key=lambda x: -x["count"]),
        "stocks": stocks,
    }


_idx: Dict[str, dict] = {"map": None, "ts": 0.0}


def _index_stocks(data: dict) -> Dict[str, dict]:
    """把清单转成 {code: stock} 索引（供单股查询，避免每次线性扫描 1500+ 条）。"""
    m = {s["code"]: s for s in (data.get("stocks") or []) if s.get("code")}
    _idx["map"], _idx["ts"] = m, time.time()
    return m


def _cached_index() -> Optional[Dict[str, dict]]:
    """取已构建清单的索引（只读内存/磁盘缓存，不触发构建）。无缓存返回 None。"""
    now = time.time()
    if _idx["map"] is not None and now - _idx["ts"] < _CACHE_TTL:
        return _idx["map"]
    if _mem["data"] is not None and now - _mem["ts"] < _CACHE_TTL:
        return _index_stocks(_mem["data"])
    try:
        if os.path.exists(_CACHE_PATH) and now - os.path.getmtime(_CACHE_PATH) < _CACHE_TTL:
            with open(_CACHE_PATH, "r", encoding="utf-8") as f:
                cached = json.load(f)
            if isinstance(cached, dict) and cached.get("stocks"):
                _mem["data"], _mem["ts"] = cached, now
                return _index_stocks(cached)
    except Exception:
        pass
    return None


def _single_from_ann(code: str) -> dict:
    """清单未命中时的兜底：单股公告查询 + 名称 ST 判断（12 小时缓存，最多 30 条）。"""
    try:
        anns = _fetch_announcements(code)
    except Exception:
        anns = []
    if not anns:
        return {}
    name = ""
    try:
        # 优先用本地股票池名称；池里没有该代码（如退市/停牌）时向腾讯快照兜底
        u = load_universe()
        name = (u._names or {}).get(code, "")
        if not name:
            try:
                name = (get_quote_source().get_quote(code) or {}).get("name", "") or ""
            except Exception:
                name = ""
    except Exception:
        pass
    stt = st_type(code, name)
    top = max(a["severity"] for a in anns)
    reasons = []
    if stt:
        reasons.append({"tag": stt, "level": 60 if stt == "ST" else 90,
                        "text": f"名称带 {stt}（风险警示）"})
    reasons += [{"tag": a["keyword"], "level": a["severity"], "text": a["title"]}
                for a in anns]
    sev = max([r["level"] for r in reasons], default=top)
    return {
        "code": code,
        "name": name,
        "severity": sev,
        "tier": "high" if sev >= 90 else ("mid" if sev >= 70 else "low"),
        "st_type": stt,
        "reasons": reasons,
        "ann": anns,
        "ann_level": top,
        "ann_count": len(anns),
    }


def get_stock_risk(code: str) -> dict:
    """单只股票风险提示（供 K 线弹窗 / 筛选结果悬停展示）。"""
    code = str(code).zfill(6)
    try:
        data = _build()
        hit = _index_stocks(data).get(code)
        if hit:
            return {"has_risk": True, "code": code, "risk": hit}
    except Exception:
        pass
    risk = _single_from_ann(code)
    if risk:
        return {"has_risk": True, "code": code, "risk": risk}
    return {"has_risk": False, "code": code}
