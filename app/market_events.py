# -*- coding: utf-8 -*-
"""
市场事件数据层 —— 涨停板 / 跌停板 / 烂板 / 连板天梯 / 龙虎榜

数据源：
- 东财 push2ex 涨跌停池（getTopicZTPool）：涨停时间、连板数、炸板次数、封单额、行业
- 同花顺 getharden：涨停原因（题材归因，人工运营 tags）
- 东财 datacenter：龙虎榜（全市场 + 个股席位明细）

说明：东财系接口有风控，本模块内置串行节流（最小间隔 + 随机抖动）避免高频被封。

Author: HZQ
"""
from __future__ import annotations

import random
import time
from datetime import datetime, timedelta
from typing import List

import requests

import config
from . import limit_analysis as la
from .data.source import get_source, get_quote_source
from .data.cache import KlineCache
from .data.universe import load_universe

UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
      "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/117.0.0.0 Safari/537.36")
EM_UT = "7eea3edcaed734bea9cbfc24409ed989"
EM_MIN_INTERVAL = 0.8          # 东财请求最小间隔（秒）
DATACENTER_URL = "https://datacenter-web.eastmoney.com/api/data/v1/get"

_cache = KlineCache()
_source = None

_session = requests.Session()
_session.headers.update({"User-Agent": UA})
_em_last = [0.0]


def _em_get(url: str, params: dict, timeout: int = 15, headers: dict = None):
    """东财统一请求入口：节流 + session 复用。"""
    wait = EM_MIN_INTERVAL - (time.time() - _em_last[0])
    if wait > 0:
        time.sleep(wait + random.uniform(0.1, 0.4))
    try:
        return _session.get(url, params=params, headers=headers, timeout=timeout)
    finally:
        _em_last[0] = time.time()


# ---------------------------------------------------------------------------
# 工具
# ---------------------------------------------------------------------------
def _fmt_time(v) -> str:
    """92500 -> '09:25:00'；93004 -> '09:30:04'。"""
    if v in (None, "", "-"):
        return "-"
    try:
        s = str(int(v)).zfill(6)
        return f"{s[:2]}:{s[2:4]}:{s[4:6]}"
    except (ValueError, TypeError):
        return "-"


def _market_zh(code: str) -> str:
    m = config.classify_market(code)
    return config.MARKETS.get(m, {}).get("zh", "")


def _today_str() -> str:
    return datetime.now().strftime("%Y-%m-%d")


def _to_yyyymmdd(d: str) -> str:
    """'2026-08-14' -> '20260814'"""
    return d.replace("-", "")


def _yyyymmdd_to_dashed(d: str) -> str:
    """'20260814' -> '2026-08-14'"""
    return f"{d[:4]}-{d[4:6]}-{d[6:8]}"


# 最近交易日缓存：{探测日历日: 结果}，同一天内多次调用复用，避免重复探测东财
_trade_date_cache: dict = {}


def latest_trade_date(max_back: int = 5) -> str:
    """自动探测最近一个有涨停池数据的交易日（用响应 qdate 校准，跳过周末/节假日）。

    按「当天」缓存：一天内多个功能（涨停/跌停/龙虎榜/连板…）共享一次探测结果，
    避免每次都发起最多 max_back 次东财请求导致页面长时间「加载中」。
    """
    today = datetime.now().strftime("%Y-%m-%d")
    if today in _trade_date_cache:
        return _trade_date_cache[today]
    d = datetime.now()
    result = today
    for _ in range(max_back):
        ds = d.strftime("%Y-%m-%d")
        _, qdate = _fetch_limit_pool("wz.ztzt", _to_yyyymmdd(ds))
        if qdate:
            result = _yyyymmdd_to_dashed(qdate)
            break
        d -= timedelta(days=1)
    _trade_date_cache[today] = result
    return result


def _prev_trade_date(date_dashed: str, max_back: int = 10) -> str:
    """返回 date_dashed 之前最近的一个交易日。

    注意：东财涨跌停池的 `qdate` 对历史日期请求会始终返回「最新交易日」，
    只有 `pool` 是请求日期的数据，故这里用「pool 非空」判断该日是否有交易。
    """
    d = datetime.strptime(date_dashed, "%Y-%m-%d")
    for _ in range(max_back):
        d -= timedelta(days=1)
        pool, _ = _fetch_limit_pool("wz.ztzt", _to_yyyymmdd(d.strftime("%Y-%m-%d")))
        if pool:
            return d.strftime("%Y-%m-%d")
    return date_dashed


# ---------------------------------------------------------------------------
# 东财涨跌停池
# ---------------------------------------------------------------------------
def _fetch_limit_pool(dpt: str, date_yyyymmdd: str):
    """拉取涨跌停池，返回 (pool, qdate)。

    qdate 为实际交易日（东财对非交易日会返回最近交易日的数据，用 qdate 校准）。
    """
    params = {
        "ut": EM_UT, "dpt": dpt, "Pageindex": "0", "pagesize": "500",
        "sort": "fbt:asc", "date": date_yyyymmdd,
    }
    try:
        r = _em_get("https://push2ex.eastmoney.com/getTopicZTPool", params)
        d = r.json()
        data = d.get("data") or {}
        return data.get("pool") or [], str(data.get("qdate", "") or "")
    except Exception:
        return [], ""


# ---------------------------------------------------------------------------
# 涨跌停池与涨停原因缓存
#   涨停板 / 连板天梯 / 涨停简图 / 异动解析 / 封板率 / 打开 六个接口共用同一份池子，
#   原先每次调用都重新请求东财（0.3~1.2 秒，且 0.8 秒串行节流会把请求推到 1 秒以上），
#   切一次 Tab 就要重下 17KB。TTL 15 秒：既能吸收来回切换，又不至于把盘中变化的
#   涨停家数、封单额冻太久。
# ---------------------------------------------------------------------------
_POOL_TTL = 15.0
_reason_ttl = 15.0


def _pool_cached(dpt: str, ymd: str):
    key = ("pool", dpt, ymd)
    ent = _board_cache.get(key)
    if ent and time.time() - ent[0] < _POOL_TTL:
        return ent[1]
    val = _fetch_limit_pool(dpt, ymd)
    _board_cache[key] = (time.time(), val)
    return val


def _reason_cached(date_dashed: str) -> dict:
    key = ("reason", date_dashed)
    ent = _board_cache.get(key)
    if ent and time.time() - ent[0] < _reason_ttl:
        return ent[1]
    val = fetch_reasons(date_dashed)
    _board_cache[key] = (time.time(), val)
    return val


def _pool_to_stocks(pool: List[dict], reason_map: dict) -> List[dict]:
    """把原始 pool 转成前端友好字段，并合并涨停原因。"""
    stocks = []
    for s in pool:
        code = str(s.get("c", "")).zfill(6)
        stocks.append({
            "code": code,
            "name": s.get("n", ""),
            "price": s.get("p", 0),
            "change_pct": round(float(s.get("zdp", 0) or 0), 2),
            "first_time": _fmt_time(s.get("fbt")),        # 首次封板/上板时间
            "last_time": _fmt_time(s.get("lbt")),         # 最后封板时间
            "boards": int(s.get("lbc", 0) or 0),          # 连板数
            "break_count": int(s.get("zbc", 0) or 0),     # 炸板/开板次数
            "fund": round(float(s.get("fund", 0) or 0) / 10000, 1),   # 封单额(万)
            "amount": round(float(s.get("amount", 0) or 0) / 10000, 1),  # 成交额(万)
            "turnover": round(float(s.get("hs", 0) or 0), 2),  # 换手率
            "float_mcap": round(float(s.get("ltsz", 0) or 0) / 100000000, 1),  # 流通市值(亿)
            "industry": s.get("hybk", ""),
            "reason": reason_map.get(code, ""),
            "market_zh": _market_zh(code),
        })
    return stocks


def fetch_reasons(date_dashed: str) -> dict:
    """同花顺涨停原因 → {code: reason}。"""
    url = (f"http://zx.10jqka.com.cn/event/api/getharden/"
           f"date/{date_dashed}/orderby/date/orderway/desc/charset/GBK/")
    try:
        r = requests.get(url, headers={"User-Agent": UA}, timeout=10)
        d = r.json()
        if d.get("errocode", 0) != 0:
            return {}
        result = {}
        for row in (d.get("data") or []):
            code = str(row.get("code", "")).zfill(6)
            result[code] = row.get("reason", "")
        return result
    except Exception:
        return {}


# ---------------------------------------------------------------------------
# 各功能接口
# ---------------------------------------------------------------------------
def get_limit_board(direction: str, date_dashed: str = None) -> dict:
    """涨停板(direction='up') / 跌停板(direction='down')。"""
    date_dashed = date_dashed or latest_trade_date()
    ymd = _to_yyyymmdd(date_dashed)
    dpt = "wz.ztzt" if direction == "up" else "wz.dtzt"
    pool, qdate = _pool_cached(dpt, ymd)
    actual = _yyyymmdd_to_dashed(qdate) if qdate else date_dashed
    reason_map = _reason_cached(actual) if direction == "up" else {}
    stocks = _pool_to_stocks(pool, reason_map)
    # 涨停板附加 一年/半年/一月涨停次数（本地日线推导）。
    # 该统计依赖通达信本地 K 线，失败时不应影响涨停板主数据，降级为 None。
    if direction == "up":
        try:
            stocks = _add_limit_stats(stocks)
        except Exception:
            for s in stocks:
                s["limit_1y"] = s["limit_6m"] = s["limit_1m"] = None
    return {
        "date": actual,
        "direction": direction,
        "count": len(stocks),
        "stocks": stocks,
    }


def get_lan_board(date_dashed: str = None) -> dict:
    """烂板：涨停池中炸板(开板)过的股票（zbc>0），含首次上板时间与炸板次数。"""
    date_dashed = date_dashed or latest_trade_date()
    ymd = _to_yyyymmdd(date_dashed)
    pool, qdate = _pool_cached("wz.ztzt", ymd)
    actual = _yyyymmdd_to_dashed(qdate) if qdate else date_dashed
    reason_map = _reason_cached(actual)
    # 烂板 = 炸板次数 > 0（最终仍封板）
    broken = [s for s in pool if (s.get("zbc") or 0) > 0]
    stocks = _pool_to_stocks(broken, reason_map)
    for s in stocks:
        s["sealed"] = True          # 涨停池里的都是最终封板的
    return {
        "date": actual,
        "count": len(stocks),
        "stocks": stocks,
    }


def get_ladder(date_dashed: str = None) -> dict:
    """连板天梯：按连板数分组（首板/2板/3板/…N板），每组仅保留核心字段。"""
    date_dashed = date_dashed or latest_trade_date()
    ymd = _to_yyyymmdd(date_dashed)
    pool, qdate = _pool_cached("wz.ztzt", ymd)
    actual = _yyyymmdd_to_dashed(qdate) if qdate else date_dashed
    reason_map = _reason_cached(actual)
    stocks = _pool_to_stocks(pool, reason_map)

    # 按连板数分组，每组仅保留 代码/名称/连板数/所属题材
    groups = {}
    for s in stocks:
        b = s["boards"] if s["boards"] >= 2 else 1
        key = b if b >= 2 else 1
        label = f"{b}连板" if b >= 2 else "首板"
        groups.setdefault(key, {"boards": b, "label": label, "stocks": []})
        groups[key]["stocks"].append({
            "code": s["code"], "name": s["name"], "boards": s["boards"],
            "theme": _first_theme(s.get("reason", "")),
        })

    ladder = sorted(groups.values(), key=lambda g: -g["boards"])
    return {
        "date": actual,
        "total": len(stocks),
        "ladder": ladder,
        "height": max((g["boards"] for g in ladder), default=1),
    }


def _first_theme(reason: str) -> str:
    """从涨停原因取第一个题材 tag 作为「所属题材」。"""
    if not reason:
        return ""
    tags = [t.strip() for t in reason.split("+") if t.strip()]
    return tags[0] if tags else ""


def get_limit_picture(date_dashed: str = None) -> dict:
    """涨停简图：按题材（行业）聚类分组的涨停复盘表 + 底部统计。

    形似韭研公社「涨停简图」：把当日涨停股按题材板块分组，每组列出
    板数/代码/名称/涨停时间/流通市值/成交额/涨停关键词，底部附统计行。
    """
    date_dashed = date_dashed or latest_trade_date()
    ymd = _to_yyyymmdd(date_dashed)
    pool, qdate = _pool_cached("wz.ztzt", ymd)
    actual = _yyyymmdd_to_dashed(qdate) if qdate else date_dashed
    reason_map = _reason_cached(actual)
    stocks = _pool_to_stocks(pool, reason_map)

    # 按题材（东财行业）聚类；行业为空时用涨停原因首词兜底，仍空归「其他」
    groups: dict = {}
    for s in stocks:
        theme = (s.get("industry") or "").strip() or _first_theme(s.get("reason", "")) or "其他"
        groups.setdefault(theme, []).append(s)

    picture = []
    for theme, items in groups.items():
        # 组内：连板数降序，同连板按首次封板时间升序（高标在前、早封板在前）
        items.sort(key=lambda x: (-(x.get("boards") or 0), x.get("first_time") or "99:99:99"))
        picture.append({"theme": theme, "count": len(items), "stocks": items})
    # 组间：按股票数降序（主线板块在前）
    picture.sort(key=lambda g: -g["count"])

    total = len(stocks)
    ladder_count = sum(1 for s in stocks if (s.get("boards") or 0) >= 2)
    broken_count = sum(1 for s in stocks if (s.get("break_count") or 0) > 0)

    return {
        "date": actual,
        "total": total,
        "picture": picture,
        "stats": {
            "limit_up": total,
            "ladder": ladder_count,
            "broken": broken_count,
        },
    }


# 本地日线推导的涨跌停结果缓存：{(方向, 日期) -> (时间戳, dict)}
# 全市场扫描一次约 2~3 秒（tail=6 只解析末尾几根），按日缓存 60 秒：
# 足够吸收切 Tab / 刷新，又不至于把盘中新增的跌停冻太久。
_LOCAL_LIMIT_TTL = 60.0
_local_limit_cache: dict = {}


def scan_local_limits(direction: str = "down", date_dashed: str = None) -> dict:
    """用本地日线推导指定交易日的涨/跌停股，并附带真实连板数。

    背景：东财跌停池（dpt=wz.dtzt）当前返回 `rc:206 / data:null`，
    接口已不再对外供数，异动解析里的「跌停家数」因此恒为 0。
    项目本来就有本地日线（已同步到当日），用它推导更可靠，也不受接口变动影响。

    与东财池的差异：
    - 连板数由本地日线「连续涨/跌停」回溯得出，口径与 `limit_analysis` 一致
      （即连续 N 天涨跌停 = N 板），比东财 lbc 更直观；
    - 无「首次封板时间」，因此无法判定一字板，只返回成分股与家数。

    返回：{date, direction, count, stocks[{code,name,close,change_pct,boards,market_zh}]}
    当日本地日线未更新（如盘前）时返回 count=0 且 `stale=True`，调用方自行降级。
    """
    date_dashed = date_dashed or latest_trade_date()
    ck = (direction, date_dashed)
    ent = _local_limit_cache.get(ck)
    if ent and time.time() - ent[0] < _LOCAL_LIMIT_TTL:
        return ent[1]

    universe = load_universe()
    codes = universe.codes
    names = dict(universe._names)
    if not names:
        names = _universe_names(codes)

    is_limit = la.is_limit_up if direction == "up" else la.is_limit_down
    boards_fn = la.limit_up_boards if direction == "up" else la.limit_down_boards

    stocks = []
    for code in codes:
        # 只要末尾若干根：判定当日涨跌停 + 回溯连板（最长 6 板足够覆盖情绪指标）
        bars = _cache.get(code, "daily", ttl=None, tail=8)
        if not bars or len(bars) < 2:
            continue
        idx = len(bars) - 1
        if bars[idx].dt != date_dashed:
            continue                      # 该股当日无 K 线（停牌/本地未更新）
        name = names.get(code, "") or code
        last, prev = bars[idx], bars[idx - 1]
        if prev.close <= 0 or not is_limit(last, prev.close, code, name):
            continue
        # 连板数：用整段 bar 回溯（tail 已含足够历史）
        boards = boards_fn(bars, code, name) or 1
        stocks.append({
            "code": code, "name": name,
            "close": round(last.close, 2),
            "change_pct": round((last.close - prev.close) / prev.close * 100, 2),
            "boards": boards,
            "market_zh": _market_zh(code),
        })

    stocks.sort(key=lambda s: (s["change_pct"] if direction == "down"
                               else -s["change_pct"]))
    result = {
        "date": date_dashed,
        "direction": direction,
        "count": len(stocks),
        "stocks": stocks,
        # 家数为 0 且本地确实没跑到当日 K 线时，标记数据过期（盘前/未同步）
        "stale": not stocks,
    }
    if len(_local_limit_cache) > 200:
        _local_limit_cache.clear()
    _local_limit_cache[ck] = (time.time(), result)
    return result


def get_action_analysis(date_dashed: str = None) -> dict:
    """异动解析：情绪指标 + 一字板 + 连板梯队断层（形似韭研公社「异动解析」）。

    情绪指标 = 涨停/跌停家数、连板最高高度、炸板回封；
    晋级率 = 今日 N 连板数 ÷ 昨日 (N-1) 连板数；
    一字板 = 集合竞价即封板（fbt=09:25:00）且全天无炸板（zbc=0）；
    连板家数 = 2 板及以上家数；跌停连板 = 跌停中 2 连跌及以上家数。

    跌停数据不再取东财跌停池（该接口已返回空），改由本地日线推导。
    """
    from collections import Counter, defaultdict

    today = date_dashed or latest_trade_date()
    ymd = _to_yyyymmdd(today)

    up_pool, up_qdate = _pool_cached("wz.ztzt", ymd)
    actual = _yyyymmdd_to_dashed(up_qdate) if up_qdate else today
    reason_map = _reason_cached(actual)
    up_stocks = _pool_to_stocks(up_pool, reason_map)

    # 跌停：东财池已失效，改用本地日线推导（含真实连跌数）
    dt_local = scan_local_limits("down", actual)
    down_stocks = dt_local["stocks"]
    limit_down_boards = sum(1 for s in down_stocks if (s.get("boards") or 0) >= 2)

    limit_up = len(up_stocks)
    limit_down = len(down_stocks)
    # 连板家数：2 板及以上（不含首板）
    limit_up_boards = sum(1 for s in up_stocks if (s.get("boards") or 0) >= 2)
    max_boards = max((s["boards"] for s in up_stocks), default=0)
    # 炸板回封：涨停池内炸板次数 > 0 的股票（曾开板又封回）。
    # 注：东财炸板池 wz.zbzt 近期返回空，故「炸板未封」无法可靠统计，这里以「炸板回封」近似炸板活跃度。
    broken = sum(1 for s in up_stocks if (s["break_count"] or 0) > 0)

    def cnt(stocks, b):
        return sum(1 for s in stocks if (s["boards"] or 0) == b)

    # 晋级率：今日 N 连板 / 昨日 (N-1) 连板
    yesterday = _prev_trade_date(actual)
    y_pool, _ = _pool_cached("wz.ztzt", _to_yyyymmdd(yesterday))
    y_stocks = _pool_to_stocks(y_pool, {})
    promotion = []
    for b in range(2, 7):
        base = cnt(y_stocks, b - 1)
        today_cnt = cnt(up_stocks, b)
        promotion.append({
            "from": b - 1, "to": b,
            "today": today_cnt, "yesterday": base,
            "rate": round(today_cnt / base * 100, 1) if base else None,
        })

    # 一字板：集合竞价即封板且全天无炸板。
    # 跌停改用本地日线推导，没有首封时间/炸板次数，无法判定一字板 → 跌停一字板置空。
    one_word_up = [s for s in up_stocks if s["first_time"] == "09:25:00" and (s["break_count"] or 0) == 0]
    one_word_down: List[dict] = []

    # 题材热点：复用同一份涨停池 + 涨停原因，按题材聚合（原「题材热点」页已并入这里）
    tag_count = Counter()
    tag_stocks = defaultdict(list)
    for s in up_stocks:
        for t in [x.strip() for x in (s.get("reason") or "").split("+") if x.strip()]:
            tag_count[t] += 1
            tag_stocks[t].append({
                "code": s["code"], "name": s["name"],
                "change_pct": s["change_pct"], "boards": s["boards"],
                "first_time": s["first_time"], "market_zh": s["market_zh"],
            })
    themes = []
    for tag, n in tag_count.most_common():
        if n < 2:              # 入选门槛：单题材当日 >= 2 只涨停股
            break
        themes.append({"name": tag, "count": n, "stocks": tag_stocks[tag][:12]})

    # 连板梯队（含断层）
    ladder_gap = []
    for b in sorted({s["boards"] for s in up_stocks if (s["boards"] or 0) >= 1}, reverse=True):
        ladder_gap.append({"boards": b, "count": cnt(up_stocks, b)})

    # 分板数分组：首板 / 2板 / 3板 / … N板（每组的完整股票清单，供前端「点个股看该板全部 K 线」）
    group_map: dict = {}
    for s in up_stocks:
        b = s["boards"] if (s["boards"] or 0) >= 1 else 1
        group_map.setdefault(b, []).append({
            "code": s["code"], "name": s["name"],
            "boards": s["boards"], "change_pct": s["change_pct"],
            "first_time": s["first_time"], "reason": s.get("reason", ""),
            "market_zh": s["market_zh"],
        })
    board_groups = []
    for b in sorted(group_map.keys(), reverse=True):
        items = group_map[b]
        # 组内按首次封板时间升序（早封板在前）
        items.sort(key=lambda x: x.get("first_time") or "99:99:99")
        board_groups.append({
            "boards": b,
            "label": f"{b}板" if b >= 2 else "首板",
            "count": len(items),
            "stocks": items,
        })

    return {
        "date": actual,
        "yesterday": yesterday,
        "sentiment": {
            "limit_up": limit_up,
            "limit_down": limit_down,
            "limit_up_boards": limit_up_boards,       # 连板家数（2 板及以上）
            "limit_down_boards": limit_down_boards,   # 跌停连板家数（2 连跌及以上）
            "max_boards": max_boards,
            "broken": broken,
            # 跌停家数来源标记：local=本地日线推导；none=当日无本地数据（盘前/未同步）
            "limit_down_source": "none" if dt_local.get("stale") else "local",
        },
        "down_stocks": down_stocks[:60],             # 跌停明细（连跌数降序，供前端展开）
        "promotion": promotion,
        "one_word": {"up": one_word_up, "down": one_word_down},
        "ladder_gap": ladder_gap,
        "board_groups": board_groups,                # 分板数分组（首板/2板/…/N板，含个股清单）
        "themes": themes,
    }


# ---------------------------------------------------------------------------
# 龙虎榜
# ---------------------------------------------------------------------------
def _em_datacenter(report_name: str, filter_str: str, page_size: int = 500,
                   sort_columns: str = "", sort_types: str = "-1") -> List[dict]:
    params = {
        "reportName": report_name, "columns": "ALL",
        "filter": filter_str, "pageNumber": "1", "pageSize": str(page_size),
        "sortColumns": sort_columns, "sortTypes": sort_types,
        "source": "WEB", "client": "WEB",
    }
    r = _em_get(DATACENTER_URL, params)
    try:
        d = r.json()
    except Exception:
        return []
    return (d.get("result") or {}).get("data") or []


def last_completed_trade_date(max_back: int = 15) -> str:
    """最近一个「已收盘」交易日（以龙虎榜盘后发布数据为准）。

    与 latest_trade_date 的区别：盘中时 latest_trade_date 会返回「今天」，
    但龙虎榜等盘后数据当天尚未发布，需回退到上一个已收盘交易日。
    """
    d = datetime.now()
    for _ in range(max_back):
        ds = d.strftime("%Y-%m-%d")
        data = _em_datacenter(
            "RPT_DAILYBILLBOARD_DETAILSNEW",
            filter_str=f"(TRADE_DATE>='{ds}')(TRADE_DATE<='{ds}')",
            page_size=1,
            sort_columns="TRADE_DATE", sort_types="-1",
        )
        if data:
            return str(data[0].get("TRADE_DATE", ""))[:10] or ds
        d -= timedelta(days=1)
    # 兜底：返回最近一个自然日
    return datetime.now().strftime("%Y-%m-%d")


def get_dragon_tiger(date_dashed: str = None) -> dict:
    """全市场龙虎榜（当日上榜股票 + 上榜原因 + 买卖净额 + 换手）。"""
    # 龙虎榜盘后发布：未指定日期时用「最近已收盘交易日」，避免盘中查当天为空
    date_dashed = date_dashed or last_completed_trade_date()
    data = _em_datacenter(
        "RPT_DAILYBILLBOARD_DETAILSNEW",
        filter_str=f"(TRADE_DATE>='{date_dashed}')(TRADE_DATE<='{date_dashed}')",
        page_size=500,
        sort_columns="BILLBOARD_NET_AMT", sort_types="-1",
    )
    if not data:
        return {"date": date_dashed, "count": 0, "stocks": [],
                "note": "无数据（非交易日或盘后未更新）"}

    actual_date = str(data[0].get("TRADE_DATE", ""))[:10] if data else date_dashed
    stocks = []
    for row in data:
        code = str(row.get("SECURITY_CODE", "")).zfill(6)
        stocks.append({
            "code": code,
            "name": row.get("SECURITY_NAME_ABBR", ""),
            "reason": row.get("EXPLANATION", ""),
            "close": row.get("CLOSE_PRICE") or 0,
            "change_pct": round(float(row.get("CHANGE_RATE") or 0), 2),
            "net_buy_wan": round((row.get("BILLBOARD_NET_AMT") or 0) / 10000, 1),
            "buy_wan": round((row.get("BILLBOARD_BUY_AMT") or 0) / 10000, 1),
            "sell_wan": round((row.get("BILLBOARD_SELL_AMT") or 0) / 10000, 1),
            "turnover_pct": round(float(row.get("TURNOVERRATE") or 0), 2),
            "market_zh": _market_zh(code),
        })
    # 年上榜次数：一次批量查询近一年全部上榜记录，本地统计各股出现次数
    try:
        counts = _count_year_listings()
        for s in stocks:
            s["year_count"] = counts.get(s["code"], 0)
    except Exception:
        for s in stocks:
            s["year_count"] = 0
    return {"date": actual_date, "count": len(stocks), "stocks": stocks}


def _count_year_listings() -> dict:
    """统计近一年每只股票上榜次数（一次查询，避免逐股请求）。"""
    from datetime import date as _date
    start = (datetime.now() - timedelta(days=365)).strftime("%Y-%m-%d")
    end = datetime.now().strftime("%Y-%m-%d")
    data = _em_datacenter(
        "RPT_DAILYBILLBOARD_DETAILSNEW",
        filter_str=f"(TRADE_DATE>='{start}')(TRADE_DATE<='{end}')",
        page_size=2000,
    )
    from collections import Counter
    cnt: Counter = Counter()
    for row in data:
        c = str(row.get("SECURITY_CODE", "")).zfill(6)
        cnt[c] += 1
    return dict(cnt)


# ---------------------------------------------------------------------------
# 机构榜 / 游资榜（把龙虎榜按资金性质拆开看）
# ---------------------------------------------------------------------------
_ORG_SEAT_CODE = "0"                        # 机构专用席位代码
_PASS_KEYWORDS = ("沪股通", "深股通", "港股通", "陆股通")

# 榜单缓存：盘后数据当天不再变化，来回切子页不必重复请求东财
_board_cache: dict = {}
_BOARD_TTL = 600


def _board_cached(key, builder):
    ent = _board_cache.get(key)
    if ent and time.time() - ent[0] < _BOARD_TTL:
        return ent[1]
    val = builder()
    _board_cache[key] = (time.time(), val)
    return val


def _is_hot_money_seat(seat_code, seat_name: str) -> bool:
    """游资席位 = 剔除「机构专用」与沪深股通后的营业部席位。"""
    if str(seat_code) == _ORG_SEAT_CODE:
        return False
    name = str(seat_name or "")
    return not any(k in name for k in _PASS_KEYWORDS)


def get_institution_board(date_dashed: str = None) -> dict:
    """机构榜：当日机构专用席位的买卖统计，按机构净买入额排序。

    数据源 RPT_ORGANIZATION_TRADE_DETAILS 已按「股票 × 当日」聚合过机构席位，
    BUY_TIMES / SELL_TIMES 是买入 / 卖出的机构家数。
    """
    d = date_dashed or last_completed_trade_date()

    def _build():
        data = _em_datacenter(
            "RPT_ORGANIZATION_TRADE_DETAILS",
            filter_str=f"(TRADE_DATE='{d}')",
            page_size=500, sort_columns="NET_BUY_AMT", sort_types="-1",
        )
        if not data:
            return {"date": d, "count": 0, "stocks": [],
                    "note": "无数据（非交易日或盘后未更新）"}
        stocks = []
        seen = set()          # 同一只票可能带多条上榜原因，避免重复计入
        for row in data:
            code = str(row.get("SECURITY_CODE", "")).zfill(6)
            if code in seen:
                continue
            seen.add(code)
            stocks.append({
                "code": code,
                "name": row.get("SECURITY_NAME_ABBR", ""),
                "market_zh": _market_zh(code),
                "close": row.get("CLOSE_PRICE") or 0,
                "change_pct": round(float(row.get("CHANGE_RATE") or 0), 2),
                "buy_wan": round((row.get("BUY_AMT") or 0) / 10000, 1),
                "sell_wan": round((row.get("SELL_AMT") or 0) / 10000, 1),
                "net_wan": round((row.get("NET_BUY_AMT") or 0) / 10000, 1),
                "buy_times": int(row.get("BUY_TIMES") or 0),
                "sell_times": int(row.get("SELL_TIMES") or 0),
                "turnover_pct": round(float(row.get("TURNOVERRATE") or 0), 2),
                "amount_wan": round((row.get("ACCUM_AMOUNT") or 0) / 10000, 0),
                "reason": row.get("EXPLANATION", ""),
            })
        return {"date": str(data[0].get("TRADE_DATE", ""))[:10] or d,
                "count": len(stocks), "stocks": stocks}

    return _board_cached(("inst", d), _build)


def get_hot_money_board(date_dashed: str = None, top_seats: int = 3) -> dict:
    """游资榜：当日营业部席位（剔除机构专用 / 沪深股通）按个股汇总的净买入排名。

    游资没有官方标签，业内按「席位性质」划分：机构专用席位 = 机构，其余营业部席位 = 游资。
    买入额取买入席位表的 BUY，卖出额取卖出席位表的 SELL，两者相减得游资净买入。
    """
    d = date_dashed or last_completed_trade_date()

    def _build():
        buy_rows = _em_datacenter(
            "RPT_BILLBOARD_DAILYDETAILSBUY",
            filter_str=f"(TRADE_DATE='{d}')", page_size=1500,
        )
        sell_rows = _em_datacenter(
            "RPT_BILLBOARD_DAILYDETAILSSELL",
            filter_str=f"(TRADE_DATE='{d}')", page_size=1500,
        )
        if not buy_rows and not sell_rows:
            return {"date": d, "count": 0, "stocks": [],
                    "note": "无数据（非交易日或盘后未更新）"}

        agg: dict = {}

        def _slot(code: str) -> dict:
            return agg.setdefault(code, {
                "code": code, "buy": 0.0, "sell": 0.0, "seats": {},
                "change_pct": 0.0, "close": 0.0,
            })

        for row in buy_rows:
            if not _is_hot_money_seat(row.get("OPERATEDEPT_CODE"), row.get("OPERATEDEPT_NAME")):
                continue
            a = _slot(str(row.get("SECURITY_CODE", "")).zfill(6))
            amt = float(row.get("BUY") or 0)
            a["buy"] += amt
            if amt > 0:
                # 同一营业部可能有多个交易单元，按名称合并
                seat = str(row.get("OPERATEDEPT_NAME", "")) or "（未标注席位）"
                a["seats"][seat] = a["seats"].get(seat, 0.0) + amt
            if row.get("CHANGE_RATE") is not None:
                a["change_pct"] = round(float(row.get("CHANGE_RATE") or 0), 2)
            a["close"] = row.get("CLOSE_PRICE") or a["close"]

        for row in sell_rows:
            if not _is_hot_money_seat(row.get("OPERATEDEPT_CODE"), row.get("OPERATEDEPT_NAME")):
                continue
            a = _slot(str(row.get("SECURITY_CODE", "")).zfill(6))
            a["sell"] += float(row.get("SELL") or 0)
            if not a["close"] and row.get("CLOSE_PRICE"):
                a["close"] = row["CLOSE_PRICE"]
            if not a["change_pct"] and row.get("CHANGE_RATE") is not None:
                a["change_pct"] = round(float(row.get("CHANGE_RATE") or 0), 2)

        universe = load_universe()
        stocks = []
        for a in agg.values():
            seats = sorted(a["seats"].items(), key=lambda kv: -kv[1])[:top_seats]
            stocks.append({
                "code": a["code"],
                "name": universe.name_of(a["code"]),
                "market_zh": _market_zh(a["code"]),
                "close": a["close"],
                "change_pct": a["change_pct"],
                "buy_wan": round(a["buy"] / 10000, 1),
                "sell_wan": round(a["sell"] / 10000, 1),
                "net_wan": round((a["buy"] - a["sell"]) / 10000, 1),
                "seat_count": len(a["seats"]),
                "top_seats": [{"name": n, "buy_wan": round(v / 10000, 1)} for n, v in seats],
            })
        stocks.sort(key=lambda s: -s["net_wan"])
        stocks = stocks[:150]
        return {"date": d, "count": len(stocks), "stocks": stocks}

    return _board_cached(("hot", d, top_seats), _build)


def get_dragon_tiger_seats(code: str, date_dashed: str = None) -> dict:
    """个股龙虎榜席位明细（买卖 TOP5 + 机构动向）。"""
    date_dashed = date_dashed or _today_str()
    code = str(code).zfill(6)

    buy_data = _em_datacenter(
        "RPT_BILLBOARD_DAILYDETAILSBUY",
        filter_str=f"(TRADE_DATE='{date_dashed}')(SECURITY_CODE=\"{code}\")",
        page_size=10, sort_columns="BUY", sort_types="-1",
    )
    sell_data = _em_datacenter(
        "RPT_BILLBOARD_DAILYDETAILSSELL",
        filter_str=f"(TRADE_DATE='{date_dashed}')(SECURITY_CODE=\"{code}\")",
        page_size=10, sort_columns="SELL", sort_types="-1",
    )

    def _seat(row):
        return {
            "name": row.get("OPERATEDEPT_NAME", ""),
            "buy_wan": round((row.get("BUY") or 0) / 10000, 1),
            "sell_wan": round((row.get("SELL") or 0) / 10000, 1),
            "net_wan": round((row.get("NET") or 0) / 10000, 1),
        }

    institution = {"buy_wan": 0.0, "sell_wan": 0.0, "net_wan": 0.0}
    for row in buy_data + sell_data:
        if str(row.get("OPERATEDEPT_CODE", "")) == "0":   # 机构专用席位
            institution["buy_wan"] += (row.get("BUY") or 0) / 10000
            institution["sell_wan"] += (row.get("SELL") or 0) / 10000
    institution = {k: round(v, 1) for k, v in institution.items()}
    institution["net_wan"] = round(institution["buy_wan"] - institution["sell_wan"], 1)

    return {
        "code": code,
        "date": date_dashed,
        "buy_seats": [_seat(r) for r in buy_data[:5]],
        "sell_seats": [_seat(r) for r in sell_data[:5]],
        "institution": institution,
    }


def get_dragon_tiger_history(code: str, days: int = 365) -> dict:
    """个股近 N 天龙虎榜上榜明细（按日期倒序）。"""
    from datetime import date as _date
    code = str(code).zfill(6)
    end = datetime.now().strftime("%Y-%m-%d")
    start = (datetime.now() - timedelta(days=days)).strftime("%Y-%m-%d")
    data = _em_datacenter(
        "RPT_DAILYBILLBOARD_DETAILSNEW",
        filter_str=f"(TRADE_DATE>='{start}')(TRADE_DATE<='{end}')(SECURITY_CODE=\"{code}\")",
        page_size=100, sort_columns="TRADE_DATE", sort_types="-1",
    )
    records = []
    for row in data:
        records.append({
            "date": str(row.get("TRADE_DATE", ""))[:10],
            "reason": row.get("EXPLANATION", ""),
            "net_buy_wan": round((row.get("BILLBOARD_NET_AMT") or 0) / 10000, 1),
            "change_pct": round(float(row.get("CHANGE_RATE") or 0), 2),
            "turnover_pct": round(float(row.get("TURNOVERRATE") or 0), 2),
        })
    return {"code": code, "count": len(records), "records": records}


# ---------------------------------------------------------------------------
# 题材热点（新闻催化 + 热门股票）
# ---------------------------------------------------------------------------
def get_hotspots(date_dashed: str = None) -> dict:
    """每日题材热点：聚合涨停原因，统计题材词频，输出题材热度榜 + 各题材热门股票。"""
    from collections import Counter, defaultdict

    zt = get_limit_board("up", date_dashed)
    tag_count = Counter()
    tag_stocks = defaultdict(list)
    for s in zt["stocks"]:
        reason = s.get("reason") or ""
        tags = [t.strip() for t in reason.split("+") if t.strip()]
        for t in tags:
            tag_count[t] += 1
            tag_stocks[t].append({
                "code": s["code"], "name": s["name"],
                "change_pct": s["change_pct"], "boards": s["boards"],
                "first_time": s["first_time"], "market_zh": s["market_zh"],
            })

    themes = []
    for tag, n in tag_count.most_common():
        if n < 2:          # 入选门槛：单题材当日 >= 2 只涨停股
            break
        themes.append({"name": tag, "count": n, "stocks": tag_stocks[tag][:12]})
    return {"date": zt["date"], "total": zt["count"], "themes": themes}


# ---------------------------------------------------------------------------
# 热点新闻（7x24 全球资讯）
# ---------------------------------------------------------------------------
def get_news(limit: int = 100) -> dict:
    """东财全球资讯（7x24 快讯），返回 {news: [{title, summary, time, stocks}]}。"""
    import uuid
    url = "https://np-weblist.eastmoney.com/comm/web/getFastNewsList"
    params = {
        "client": "web", "biz": "web_724", "fastColumn": "102",
        "sortEnd": "", "pageSize": str(limit),
        "req_trace": str(uuid.uuid4()),
    }
    headers = {"Referer": "https://kuaixun.eastmoney.com/"}
    try:
        r = _em_get(url, params, headers=headers, timeout=10)
        d = r.json()
    except Exception:
        return {"news": []}

    news = []
    for item in (d.get("data") or {}).get("fastNewsList", []):
        # 解析关联股票 stockList，如 ["0.300750"(深), "1.600519"(沪)]；其他市场前缀跳过
        stocks = []
        for s in (item.get("stockList") or []):
            parts = str(s).split(".")
            if len(parts) == 2 and parts[0] in ("0", "1"):
                code = parts[1].zfill(6)
                if code[:6].isdigit() and config.classify_market(code) != "other":
                    stocks.append(code)
        news.append({
            "title": item.get("title", ""),
            "summary": (item.get("summary", "") or "")[:300],
            "time": item.get("showTime", ""),
            "stocks": stocks,
        })
    return {"news": news}


# ---------------------------------------------------------------------------
# 本地日线推导：跌停连板 / 未封板 / 涨停次数 / 周末新闻
# ---------------------------------------------------------------------------
def _get_source():
    global _source
    if _source is None:
        _source = get_source()
    return _source


def _get_daily_bars(code: str):
    """获取某股票日线（优先缓存，忽略过期：K 线追加式，旧缓存也可用于涨停次数推导）。

    缓存命中（无论新旧）直接返回，避免涨停板/跌停连板逐只触发网络拉取导致页面长时间加载。
    """
    bars = _cache.get(code, "daily", ttl=None)
    if bars is None:
        bars = _get_source().get_bars(code, "daily", config.KLINE_OFFSET)
        if bars:
            bars = bars[-config.MIN_BARS["daily"]:]
            _cache.set(code, "daily", bars)
    return bars


def _universe_names(codes: List[str]) -> dict:
    """批量补齐名称（用于 ST 识别与展示）。"""
    try:
        quotes = get_quote_source().batch_quotes(codes)
        return {c: q.get("name", "") for c, q in quotes.items()}
    except Exception:
        return {}


# 单只股票的涨停次数缓存：{code: (算出来的日期, (1y, 6m, 1m))}
# 统计只依赖「截至今日收盘」的日线，同一天内不会变；盘中新涨停也不会改变历史次数。
# 命中后 65 只的统计从 ~0.5 秒（65 次读盘）降到 ~0。
_limit_stat_cache: dict = {}


def _add_limit_stats(stocks: List[dict]) -> List[dict]:
    """给涨停板股票附加 一年/半年/一月涨停次数（本地日线推导）。

    当本地 K 线源不可用时（连续多只取不到 K 线）快速熔断，避免逐只重复超时等待。

    北交所 920 号段（2024 年起的新代码）本地缓存与通达信都取不到，
    逐只去拉要白等一次网络往返（实测 0.3~2 秒/只），这里直接跳过标记为 None。
    """
    today = datetime.now().strftime("%Y-%m-%d")
    empty_streak = 0
    for s in stocks:
        code = s["code"]
        if empty_streak >= 3 or str(code).startswith("920"):
            s["limit_1y"] = s["limit_6m"] = s["limit_1m"] = None
            continue
        ent = _limit_stat_cache.get(code)
        if ent and ent[0] == today:
            s["limit_1y"], s["limit_6m"], s["limit_1m"] = ent[1]
            continue
        bars = _get_daily_bars(code)
        name = s.get("name", "")
        if bars and len(bars) >= 2:
            empty_streak = 0
            v1y = la.count_limit_up(bars, code, name, days=245)
            v6m = la.count_limit_up(bars, code, name, days=122)
            v1m = la.count_limit_up(bars, code, name, days=21)
            s["limit_1y"], s["limit_6m"], s["limit_1m"] = v1y, v6m, v1m
            # 缓存上限保护：只留当天算过的，避免长时间运行后无限增长
            if len(_limit_stat_cache) > 8000:
                _limit_stat_cache.clear()
            _limit_stat_cache[code] = (today, (v1y, v6m, v1m))
        else:
            empty_streak += 1
            s["limit_1y"] = s["limit_6m"] = s["limit_1m"] = None
    return stocks


def get_dt_ladder(date_dashed: str = None) -> dict:
    """跌停连板：扫描本地股票池，推导连续跌停连板数，按高度分组。"""
    universe = load_universe()
    codes = universe.codes
    names = dict(universe._names)
    if not names:
        names = _universe_names(codes)

    results = []
    for code in codes:
        bars = _get_daily_bars(code)
        if not bars or len(bars) < 2:
            continue
        name = names.get(code, "") or code
        boards = la.limit_down_boards(bars, code, name)
        if boards >= 1:
            results.append({"code": code, "name": name, "boards": boards})

    groups = {}
    for r in results:
        b = r["boards"]
        key = b if b >= 2 else 1
        label = f"{b}连跌" if b >= 2 else "首跌"
        groups.setdefault(key, {"boards": b, "label": label, "stocks": []})
        groups[key]["stocks"].append(r)
    ladder = sorted(groups.values(), key=lambda g: -g["boards"])
    return {
        "date": date_dashed or latest_trade_date(),
        "total": len(results),
        "ladder": ladder,
        "height": max((g["boards"] for g in ladder), default=0),
    }



def get_unsealed(direction: str = "up", date_dashed: str = None) -> dict:
    """涨停打开/未封板：扫描本地股票池，推导指定交易日触板未封（涨停/跌停）的股票。

    date_dashed 为空时取最新交易日；指定日期时在本地日线中定位该日 bar 与其前一 bar。
    """
    target = date_dashed or latest_trade_date()
    key = f"{direction}:{target}"
    if key in _unsealed_cache:
        return _unsealed_cache[key]
    universe = load_universe()
    codes = universe.codes
    names = dict(universe._names)
    if not names:
        names = _universe_names(codes)

    results = []
    for code in codes:
        # 未封板只看最近两根，按 tail 读（整只 1750 根全量解析要 9ms/只，
        # 全市场 5214 只就是 36 秒，这是页面卡顿的主因）
        bars = _cache.get(code, "daily", ttl=None, tail=3)
        if not bars or len(bars) < 2:
            bars = _get_daily_bars(code)
        if not bars or len(bars) < 2:
            continue
        # 定位目标日期索引（默认取最新一根）
        if date_dashed:
            idx = None
            for i in range(len(bars) - 1, -1, -1):
                if bars[i].dt == date_dashed:
                    idx = i
                    break
            if idx is None or idx < 1:
                continue
        else:
            idx = len(bars) - 1
        name = names.get(code, "") or code
        last, prev = bars[idx], bars[idx - 1]
        hit = (la.is_unsealed_up(last, prev.close, code, name) if direction == "up"
               else la.is_unsealed_down(last, prev.close, code, name))
        if hit:
            results.append({
                "code": code, "name": name,
                "close": round(last.close, 2),
                "change_pct": round((last.close - prev.close) / prev.close * 100, 2)
                if prev.close else 0.0,
                "market_zh": _market_zh(code),
            })
    results.sort(key=lambda r: -r["change_pct"])
    result = {
        "date": target,
        "direction": direction,
        "count": len(results),
        "stocks": results,
    }
    # 按「方向:日期」缓存：未封板推导需全市场扫描（约 30s），同一天内封板率/涨停打开等共享结果
    _unsealed_cache[key] = result
    return result


# 未封板结果缓存：{direction:date -> dict}（全市场扫描昂贵，按日缓存避免重复计算）
_unsealed_cache: dict = {}


def get_seal_rate(direction: str = "up") -> dict:
    """封板率（仅今日）= 封板(涨停/跌停) ÷ (封板 + 打开)。"""
    today = latest_trade_date()
    item = {"date": today, "board_count": 0, "opened_count": 0, "seal_rate": None}
    if today:
        try:
            board = get_limit_board(direction, today)
            opened = get_unsealed(direction, today)
            b = board.get("count", 0)
            o = opened.get("count", 0)
            total = b + o
            item["board_count"] = b
            item["opened_count"] = o
            item["seal_rate"] = round(b / total * 100, 1) if total else None
        except Exception:
            pass
    return {"today": item}


def get_opened(direction: str = "up") -> dict:
    """涨停/跌停打开（仅今日）：盘中触及涨跌停但收盘未封住的股票列表。"""
    today = latest_trade_date()
    item = {"date": today, "count": 0, "stocks": []}
    if today:
        try:
            d = get_unsealed(direction, today)
            item = {"date": d.get("date"), "count": d.get("count", 0),
                    "stocks": d.get("stocks", [])}
        except Exception:
            pass
    return {"today": item}


def _sina_news_all(day_start: datetime, day_end: datetime, max_pages: int = 25) -> List[dict]:
    """新浪财经 7x24 快讯翻页拉取 [day_start, day_end] 窗口内的全部新闻。

    新浪快讯单页上限 100 条、按时间倒序，逐页翻取直到越过窗口起点。
    条目 ext.stocks 含结构化关联股票（market=cn），用于「★重点」标记。
    """
    import json
    import re
    ua = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
          "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/117.0.0.0 Safari/537.36")
    items: List[dict] = []
    seen = set()
    for page in range(1, max_pages + 1):
        try:
            r = requests.get(
                "https://zhibo.sina.com.cn/api/zhibo/feed",
                params={"page": page, "page_size": 100, "zhibo_id": 152, "tag_id": 0},
                headers={"User-Agent": ua, "Referer": "https://finance.sina.com.cn/"}, timeout=10,
            )
            lst = ((r.json().get("result") or {}).get("data") or {})
            lst = (lst.get("feed") or {}).get("list") or []
        except Exception:
            break
        if not lst:
            break
        reached_start = True   # 本页是否有早于窗口起点的条目（决定是否继续翻页）
        for it in lst:
            try:
                t = datetime.strptime(str(it.get("create_time", ""))[:19], "%Y-%m-%d %H:%M:%S")
            except (ValueError, TypeError):
                continue
            if t > day_end:
                continue
            if t < day_start:
                reached_start = False
                continue
            nid = it.get("id")
            if nid in seen:
                continue
            seen.add(nid)
            stocks = []
            try:
                ext = json.loads(it.get("ext") or "{}")
                for s in (ext.get("stocks") or []):
                    sym = str(s.get("symbol") or "")
                    if s.get("market") == "cn" and re.fullmatch(r"(sz|sh|bj)\d{6}", sym):
                        code = sym[2:]
                        if config.classify_market(code) != "other":
                            stocks.append(code)
            except Exception:
                pass
            items.append({
                "title": (it.get("rich_text") or "").strip(),
                "summary": "",
                "time": str(it.get("create_time", ""))[:19],
                "stocks": stocks,
            })
        if not reached_start:
            break
    return items


def get_daily_news(limit: int = 500) -> dict:
    """每日新闻：展示最近交易日「全天」的新闻（00:00 至 23:59），覆盖盘前/盘中/盘后全部时段。

    数据源：新浪财经 7x24 快讯（翻页拉取全天，ext.stocks 做重点标记）；
    新浪不可用时回退东财快讯（仅最近约 200 条）。
    """
    trade_date = latest_trade_date()
    day_start = datetime.strptime(trade_date + " 00:00:00", "%Y-%m-%d %H:%M:%S")
    day_end = datetime.strptime(trade_date + " 23:59:59", "%Y-%m-%d %H:%M:%S")
    try:
        all_news = _sina_news_all(day_start, day_end)
    except Exception:
        all_news = []
    if not all_news:
        all_news = get_news(limit).get("news", [])   # 兜底：东财快讯
    filtered = []
    for n in all_news:
        try:
            t = datetime.strptime(n["time"], "%Y-%m-%d %H:%M:%S")
        except (ValueError, TypeError):
            continue
        if day_start <= t <= day_end:
            n["important"] = bool(n.get("stocks"))   # 带关联股票 = 重点
            filtered.append(n)
    # 重点新闻优先（稳定排序：组内保持新浪返回的时间倒序，即最新在前）
    filtered.sort(key=lambda n: not n["important"])
    return {
        "date": trade_date,
        "day_start": day_start.strftime("%Y-%m-%d %H:%M"),
        "day_end": day_end.strftime("%Y-%m-%d %H:%M"),
        "count": len(filtered),
        "news": filtered,
    }
