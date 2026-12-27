# -*- coding: utf-8 -*-
"""
Flask Web 服务 —— REST API + 静态前端托管

端点：
  GET  /api/health                     健康检查
  GET  /api/meta                       形态库 + 时间级别 + 市场板块元信息
  POST /api/scan                       提交扫描任务（返回 job_id）
  GET  /api/scan/status/<job_id>       轮询任务进度与结果
  GET  /api/kline/<code>?tf=daily      K 线 + 均线 + 命中形态（图上高亮用）
  POST /api/import                     导入股票代码（TXT/CSV 文本），校验并返回成功/失败数
  GET  /api/selftest                   形态引擎自检（测试入口）
  POST /api/export                     导出 CSV（传 job_id 或 results）
  GET  /                               前端页面

Author: HZQ
"""
from __future__ import annotations

import csv
import io
import os
import threading
from datetime import datetime

from flask import Flask, jsonify, request, send_file, send_from_directory

import config
from .patterns import all_patterns
from .indicators import compute_ma
from .data.source import (get_source, get_quote_source, get_minute_data,
                          get_full_bars, get_full_fq,
                          reset_tdx_circuit, tdx_circuit_open, tdx_circuit_remaining)
from .data.cache import KlineCache
from .data.universe import parse_codes
from .jobs import JobManager
from .selftest import run_selftest
from .sync import get_sync_status, sync_incremental
from .history import list_history, load_history, delete_history, remove_rows as history_remove_rows_core
from .market_events import (
    get_limit_board, get_lan_board, get_ladder, get_limit_picture,
    get_action_analysis,
    get_dragon_tiger, get_dragon_tiger_seats, latest_trade_date,
    get_institution_board, get_hot_money_board,
    get_hotspots, get_news,
    get_dt_ladder, get_daily_news, get_dragon_tiger_history,
    get_seal_rate, get_opened,
)
from .market_overview import get_market_overview, get_index_kline
from .etf_industry import (
    EtfIndustryError,
    get_overview as get_etf_industry_overview,
    get_category_chart as get_etf_industry_chart,
)


BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
WEB_DIR = os.path.join(BASE_DIR, "web")

app = Flask(__name__, static_folder=WEB_DIR, static_url_path="/static")
app.config["JSON_AS_ASCII"] = False

_jobs = JobManager()
_cache = KlineCache()


# 静态资源（页面/JS/CSS）禁用缓存，避免浏览器缓存旧版前端导致功能不一致
@app.after_request
def _no_cache_static(resp):
    path = request.path or ""
    if path == "/" or path.endswith((".html", ".js", ".css")):
        resp.headers["Cache-Control"] = "no-cache, no-store, must-revalidate"
        resp.headers["Pragma"] = "no-cache"
    return resp


# ---------------------------------------------------------------------------
# 元信息
# ---------------------------------------------------------------------------
@app.route("/api/health")
def health():
    return jsonify({"status": "ok", "data_source": config.DATA_SOURCE})


@app.route("/api/meta")
def meta():
    patterns = []
    for p in all_patterns():
        patterns.append({
            "key": p.key,
            "name_zh": p.name_zh,
            "name_en": p.name_en,
            "direction": p.direction,
            "candles": p.candles,
            "desc": p.desc,
            "sample": p.sample,        # 示例 K 线（tooltip 示意图），[{o,h,l,c}, ...]
            "params": p.params,        # 参数化形态的参数定义（如 {"N": {...}}），None 表示无参数
            "no_verify": p.no_verify,  # True 表示不提供「验证」子选项
        })
    timeframes = [
        {"key": k, "zh": v["zh"], "weight": v["weight"], "desc": v["desc"]}
        for k, v in config.TIMEFRAMES.items()
    ]
    markets = [
        {"key": k, "zh": v["zh"]} for k, v in config.MARKETS.items()
    ]
    return jsonify({
        "patterns": patterns,
        "timeframes": timeframes,
        "markets": markets,
        "ma250_period": config.MA250_PERIOD,
        "resonance_min_levels": config.RESONANCE_MIN_LEVELS,
        "server_presets": [
            {"key": p["key"], "zh": p["zh"], "source": p["source"],
             "desc": p["desc"], "kind": p["kind"]}
            for p in config.SERVER_PRESETS
        ],
        "default_server_preset": config.DEFAULT_SERVER_PRESET,
        "sync_timeframes": config.SYNC_TIMEFRAMES,
    })


# ---------------------------------------------------------------------------
# 文件导入（股票代码）
# ---------------------------------------------------------------------------
@app.route("/api/import", methods=["POST"])
def import_codes():
    body = request.get_json(silent=True) or {}
    text = body.get("text", "")
    valid, invalid = parse_codes(text)

    # 批量解析名称
    names = {}
    if valid:
        try:
            names = get_quote_source().batch_quotes(valid)
        except Exception:
            names = {}

    # 按市场分组统计
    market_dist = {}
    for c in valid:
        m = config.classify_market(c)
        market_dist[m] = market_dist.get(m, 0) + 1

    return jsonify({
        "total": len(valid) + len(invalid),
        "valid_count": len(valid),
        "invalid_count": len(invalid),
        "valid_codes": valid,
        "invalid_entries": invalid[:50],        # 失败样例最多返回 50 个
        "names": names,                         # {code: {name, price, change_pct}}
        "market_dist": market_dist,
    })


# ---------------------------------------------------------------------------
# 形态引擎自检（测试入口）
# ---------------------------------------------------------------------------
@app.route("/api/selftest")
def selftest():
    return jsonify(run_selftest())


# ---------------------------------------------------------------------------
# 市场事件：涨停板 / 跌停板 / 烂板 / 连板天梯 / 龙虎榜
# ---------------------------------------------------------------------------
@app.route("/api/board/<kind>")
def board(kind):
    date = request.args.get("date") or None
    if kind == "zt":
        return jsonify(get_limit_board("up", date))
    if kind == "dt":
        return jsonify(get_limit_board("down", date))
    if kind == "lan":
        return jsonify(get_lan_board(date))
    if kind == "picture":
        return jsonify(get_limit_picture(date))
    return jsonify({"error": "未知板块类型"}), 400


@app.route("/api/action-analysis")
def action_analysis():
    date = request.args.get("date") or None
    return jsonify(get_action_analysis(date))


@app.route("/api/ladder")
def ladder():
    date = request.args.get("date") or None
    return jsonify(get_ladder(date))


@app.route("/api/ladder-down")
def ladder_down():
    return jsonify(get_dt_ladder())


@app.route("/api/news/daily")
def daily_news():
    return jsonify(get_daily_news())


@app.route("/api/seal-rate/<direction>")
def seal_rate(direction):
    """封板率（今日/昨日）：direction=up 涨停 / down 跌停。"""
    if direction not in ("up", "down"):
        return jsonify({"error": "未知方向"}), 400
    return jsonify(get_seal_rate(direction))


@app.route("/api/opened/<direction>")
def opened(direction):
    """涨停/跌停打开（今日/昨日）。"""
    if direction not in ("up", "down"):
        return jsonify({"error": "未知方向"}), 400
    return jsonify(get_opened(direction))


@app.route("/api/market/overview")
def market_overview():
    """市场分析：指数行情（今日/昨日成交量、成交额）+ 资金流向。"""
    return jsonify(get_market_overview())


@app.route("/api/market/kline")
def market_kline():
    """指数 K 线（日/周/月 + 成交量），供前端 ECharts 渲染。"""
    symbol = request.args.get("symbol") or "sh000001"
    tf = request.args.get("tf") or "day"
    count = request.args.get("count", 120, type=int)
    if tf not in ("day", "week", "month"):
        tf = "day"
    count = min(max(count, 30), 500)
    try:
        return jsonify(get_index_kline(symbol, tf, count))
    except Exception as e:
        return jsonify({"error": str(e), "symbol": symbol, "tf": tf, "kline": [], "volume": []}), 500


@app.route("/api/etf-industry/overview")
def etf_industry_overview():
    """细分行业 ETF 动向：大类汇总、近一周 TOP5、冷热度与成分 ETF。"""
    force = request.args.get("refresh", "").lower() in ("1", "true", "yes")
    try:
        return jsonify(get_etf_industry_overview(force=force))
    except EtfIndustryError as e:
        return jsonify({"ok": False, "error": str(e)}), 502


@app.route("/api/etf-industry/category/<path:cid>")
def etf_industry_category(cid):
    """单个 ETF 行业大类的份额序列与近一周归一化序列。"""
    try:
        return jsonify(get_etf_industry_chart(cid))
    except KeyError:
        return jsonify({"ok": False, "error": "未知的 ETF 行业大类"}), 404
    except EtfIndustryError as e:
        return jsonify({"ok": False, "error": str(e)}), 502


@app.route("/api/dragon-tiger/history/<code>")
def dragon_tiger_history(code):
    days = request.args.get("days", 365, type=int)
    return jsonify(get_dragon_tiger_history(code, days))


@app.route("/api/dragon-tiger")
def dragon_tiger():
    date = request.args.get("date") or None
    return jsonify(get_dragon_tiger(date))


@app.route("/api/dragon-tiger/board/<kind>")
def dragon_tiger_board(kind):
    """机构榜 / 游资榜：kind = institution | hotmoney"""
    date = request.args.get("date") or None
    if kind == "institution":
        return jsonify(get_institution_board(date))
    if kind == "hotmoney":
        return jsonify(get_hot_money_board(date))
    return jsonify({"error": f"未知榜单类型：{kind}"}), 400


@app.route("/api/dragon-tiger/<code>")
def dragon_tiger_seats(code):
    date = request.args.get("date") or None
    return jsonify(get_dragon_tiger_seats(code, date))


@app.route("/api/latest-trade-date")
def latest_date():
    return jsonify({"date": latest_trade_date()})


@app.route("/api/hotspot")
def hotspot():
    date = request.args.get("date") or None
    return jsonify(get_hotspots(date))


@app.route("/api/news")
def news():
    limit = request.args.get("limit", 100, type=int)
    return jsonify(get_news(limit))


# ---------------------------------------------------------------------------
# 扫描
# ---------------------------------------------------------------------------
@app.route("/api/scan", methods=["POST"])
def scan():
    params = request.get_json(silent=True) or {}
    job_id = _jobs.submit(params)
    _jobs.cleanup()
    return jsonify({"job_id": job_id})


@app.route("/api/scan/status/<job_id>")
def scan_status(job_id):
    return jsonify(_jobs.status(job_id))


@app.route("/api/scan/cancel/<job_id>", methods=["POST"])
def scan_cancel(job_id):
    ok = _jobs.cancel(job_id)
    return jsonify({"cancelled": ok})


@app.route("/api/scan/last")
def scan_last():
    """返回最近一次成功筛选结果（供前端切换功能后快速恢复，无需重算）。"""
    last = _jobs.last()
    if last is None:
        return jsonify({"has_result": False})
    return jsonify({
        "has_result": True,
        "params": last["params"],
        "result": last["result"],
        "ts": last["ts"],
    })


def _latest_data_date() -> str:
    """本地日线缓存里最新的交易日（抽样末行读取，避免全量扫描 5000 个 CSV）。

    取 data/daily 下若干 CSV 的末行 dt 的最大值；约读 30 个文件，耗时 ~1ms。
    """
    try:
        d = os.path.join(config.DATA_DIR, "daily")
        if not os.path.isdir(d):
            return ""
        names = [n for n in os.listdir(d) if n.endswith(".csv")]
        if not names:
            return ""
        # 等距抽样（避免只挑到停牌股/新股，覆盖头中尾）
        if len(names) > 30:
            step = max(1, len(names) // 30)
            names = names[::step][:30]
        latest = ""
        for n in names:
            p = os.path.join(d, n)
            try:
                with open(p, "rb") as f:
                    f.seek(0, os.SEEK_END)
                    size = f.tell()
                    # 末尾 ~200 字节足够覆盖最后一两行（单行约 40 字节）
                    f.seek(max(0, size - 200))
                    tail = f.read().decode("utf-8", errors="ignore")
                for line in reversed(tail.strip().splitlines()):
                    dt = line.split(",", 1)[0].strip()
                    if len(dt) == 10 and dt[4] == "-" and dt[7] == "-":
                        if dt > latest:
                            latest = dt
                        break
            except Exception:
                continue
        return latest
    except Exception:
        return ""


@app.route("/api/sync/status")
def sync_status():
    """返回上次数据同步时间、同步统计、本地缓存状态与进行中的同步进度。"""
    st = get_sync_status()
    # 本地缓存文件数（供「本地数据」来源判断是否可用/置灰）
    cache_files = 0
    try:
        data_dir = config.DATA_DIR
        if os.path.isdir(data_dir):
            for tf in ("daily", "weekly", "monthly"):
                d = os.path.join(data_dir, tf)
                if os.path.isdir(d):
                    cache_files += len([f for f in os.listdir(d) if f.endswith(".csv")])
    except Exception:
        pass
    st["cache_files"] = cache_files
    # 数据最新交易日：让操作者一眼判断数据是否过期（如今天 12-26，数据只到 12-25 → 提示）
    st["data_date"] = _latest_data_date()
    st["progress"] = {
        "active": _SYNC_STATE["active"],
        "done": _SYNC_STATE["done"],
        "total": _SYNC_STATE["total"],
        "msg": _SYNC_STATE["msg"],
        "synced": _SYNC_STATE["synced"],
        "repaired": _SYNC_STATE.get("repaired", 0),
        "failed": _SYNC_STATE["failed"],
        "empty": _SYNC_STATE["empty"],
        "error": _SYNC_STATE["error"],
        # 通达信 K 线接口熔断状态：true 表示已降级到腾讯兜底
        "tdx_degraded": tdx_circuit_open(),
        "tdx_retry_in": tdx_circuit_remaining(),
    }
    return jsonify(st)


# 全局同步取消事件：POST /api/cancel-sync 置位，sync_incremental 的 cancel_cb 检查后中断
_SYNC_CANCEL = threading.Event()

# 同步进行状态（供前端轮询进度条）
_SYNC_STATE = {
    "active": False, "done": 0, "total": 0, "msg": "",
    "synced": 0, "repaired": 0, "failed": 0, "empty": 0,
    "last_sync": None, "error": None,
}
_SYNC_STATE_LOCK = threading.Lock()


def _update_sync_state(**kw):
    with _SYNC_STATE_LOCK:
        _SYNC_STATE.update(kw)


@app.route("/api/cancel-sync", methods=["POST"])
def cancel_sync():
    """中断当前进行中的数据同步（返回后同步接口尽快以 cancelled=true 结束）。"""
    _SYNC_CANCEL.set()
    return jsonify({"ok": True})


@app.route("/api/sync", methods=["POST"])
def sync_now():
    """手动触发一次数据同步（默认同步本地全市场股票池，可指定数据服务器）。
    时间级别默认取 config.SYNC_TIMEFRAMES（日/周/月三级别），可由请求体覆盖。

    body.server 取值：
      - 数据服务器预设键名（如 tdx_public / tencent_public / sina_public）
      - 自定义地址 "host:port"（通达信内网/专线行情源）
      - 空 → 使用 config.DEFAULT_SERVER_PRESET
    """
    _SYNC_CANCEL.clear()   # 每次同步开始前重置取消标志
    reset_tdx_circuit()    # 每次手动同步前也重置熔断，给通达信一次重试机会
    body = request.get_json(silent=True) or {}
    codes = body.get("codes") or None
    timeframes = body.get("timeframes") or config.SYNC_TIMEFRAMES
    server_sel = body.get("server")

    # 解析数据服务器：预设键名 → source_kind；"host:port" → 自定义通达信
    source_kind = None
    custom_server = None
    if server_sel:
        preset = next((p for p in config.SERVER_PRESETS if p["key"] == server_sel), None)
        if preset and preset["kind"] != "custom":
            source_kind = preset["kind"]
        elif ":" in str(server_sel):
            try:
                host, port = str(server_sel).rsplit(":", 1)
                custom_server = [(host.strip(), int(port))]
            except Exception:
                custom_server = None
        # custom 预设未带地址时回退默认源

    if codes:
        from .data.universe import Universe
        u = Universe().from_list(codes)
        codes = u.codes
    else:
        from .data.universe import load_universe
        try:
            codes = load_universe().codes
        except Exception as e:
            return jsonify({
                "error": f"获取股票池失败（请确认网络可访问行情服务器）：{e}",
                "synced": 0, "failed": 0, "empty": 0,
            }), 500
    if not codes:
        return jsonify({"error": "股票池为空，无法同步", "synced": 0, "failed": 0, "empty": 0}), 400

    # 已在同步则拒绝重复提交
    if _SYNC_STATE["active"]:
        return jsonify({"error": "已有同步任务进行中，请等待完成或先取消"}), 409

    total_units = len(codes) * len(timeframes)
    _update_sync_state(active=True, done=0, total=total_units, msg="准备中…",
                       synced=0, repaired=0, failed=0, empty=0,
                       last_sync=None, error=None)

    def _run():
        try:
            def cb(done, total, msg):
                _update_sync_state(done=done, total=total or total_units, msg=msg)
            result = sync_incremental(codes, timeframes, progress_cb=cb,
                                      server=custom_server, source_kind=source_kind,
                                      cancel_cb=lambda: _SYNC_CANCEL.is_set())
            _update_sync_state(
                synced=result.get("synced", 0),
                repaired=result.get("repaired", 0),
                failed=result.get("failed", 0),
                empty=result.get("empty", 0), last_sync=result.get("last_sync"),
            )
        except Exception as e:
            _update_sync_state(error=str(e))
        finally:
            _update_sync_state(active=False, msg="")

    threading.Thread(target=_run, daemon=True).start()
    return jsonify({"started": True, "total": total_units})


# ---------------------------------------------------------------------------
# ST 与暴雷预警（风险警示股 / 业绩暴雷 / 风险公告）
# ---------------------------------------------------------------------------
@app.route("/api/risk/overview")
def api_risk_overview():
    """ST 与暴雷预警总览。?refresh=1 忽略缓存重建（约 20 秒）。"""
    force = request.args.get("refresh", "").lower() in ("1", "true", "yes")
    try:
        from .risk_watch import get_risk_overview
        return jsonify(get_risk_overview(force=force))
    except Exception as e:
        return jsonify({"error": str(e), "stocks": [], "stats": {}}), 500


@app.route("/api/risk/stock/<code>")
def api_risk_stock(code):
    """单只股票风险提示（供 K 线弹窗使用）。"""
    try:
        from .risk_watch import get_stock_risk
        return jsonify(get_stock_risk(code))
    except Exception as e:
        return jsonify({"error": str(e), "has_risk": False, "code": code}), 500


@app.route("/api/risk/refresh", methods=["POST"])
def api_risk_refresh():
    """强制重建风险清单（?refresh=1 同效）。"""
    try:
        from .risk_watch import get_risk_overview
        d = get_risk_overview(force=True)
        return jsonify({"ok": True, "total": d.get("total", 0), "ts": d.get("ts")})
    except Exception as e:
        return jsonify({"ok": False, "error": str(e)}), 500


# ---------------------------------------------------------------------------
# 涨跌榜（年度 / 月度区间涨跌幅）
# ---------------------------------------------------------------------------
@app.route("/api/ranking")
def api_ranking():
    """区间涨跌幅榜。参数：period=year|month，key=2026 或 2026-11，limit=20。"""
    period = request.args.get("period", "month")
    key = request.args.get("key", "")
    try:
        limit = int(request.args.get("limit", 20))
    except (TypeError, ValueError):
        limit = 20
    try:
        from .ranking import ranking as _ranking
        return jsonify(_ranking(period, key, limit))
    except Exception as e:
        return jsonify({"error": str(e)}), 500


# ---------------------------------------------------------------------------
# 个股概念（题材板块）
# ---------------------------------------------------------------------------
@app.route("/api/concepts")
def api_concepts():
    """返回指定股票的概念标签 {map: {code: [概念]}, info: {cached, stocks}}。

    首次调用会全量构建（约 531 个概念板块的反向索引，15 秒左右），
    之后走 7 天本地缓存，立即返回。
    """
    raw = request.args.get("codes") or ""
    codes = [c.strip() for c in raw.split(",") if c.strip()]
    try:
        from .concepts import concepts_of, cache_info
        return jsonify({"map": concepts_of(codes) if codes else {}, "info": cache_info()})
    except Exception as e:
        return jsonify({"map": {}, "error": str(e)}), 500


@app.route("/api/concepts/rebuild", methods=["POST"])
def api_concepts_rebuild():
    """强制重建概念索引（数据源更新后可手动刷新）。"""
    try:
        from .concepts import get_concept_map, cache_info
        m = get_concept_map(force=True)
        return jsonify({"ok": True, "stocks": len(m), "info": cache_info()})
    except Exception as e:
        return jsonify({"ok": False, "error": str(e)}), 500


# ---------------------------------------------------------------------------
# 个股研报
# ---------------------------------------------------------------------------
@app.route("/api/report/search")
def report_search():
    """按股票名称或代码模糊搜索（用于研报查询的股票选择）。"""
    kw = request.args.get("kw", "").strip()
    if not kw:
        return jsonify({"results": []})
    try:
        from .reports import search_stocks
        return jsonify({"kw": kw, "results": search_stocks(kw, limit=10)})
    except Exception as e:
        return jsonify({"error": str(e), "results": []}), 500


@app.route("/api/report/<code>")
def stock_reports(code):
    """获取个股最近一年研报列表。"""
    code = str(code).strip().zfill(6)
    if not code.isdigit() or len(code) != 6:
        return jsonify({"error": "股票代码格式错误（需 6 位数字）"}), 400
    try:
        from .reports import fetch_reports
        reports = fetch_reports(code)
        name = ""
        try:
            q = get_quote_source().get_quote(code)
            name = q.get("name", "")
        except Exception:
            pass
        return jsonify({
            "code": code, "name": name,
            "days": 365, "count": len(reports),
            "reports": reports,
        })
    except Exception as e:
        return jsonify({"error": f"研报获取失败：{e}", "reports": []}), 500


# ---------------------------------------------------------------------------
# 历史筛选结果
# ---------------------------------------------------------------------------
@app.route("/api/history")
def history_list():
    return jsonify({"history": list_history()})


@app.route("/api/history/batch", methods=["POST"])
def history_batch_delete():
    """批量删除历史筛选结果。body: {ids: [hid, ...]}。"""
    body = request.get_json(silent=True) or {}
    ids = body.get("ids") or []
    deleted = 0
    for hid in ids:
        if delete_history(hid):
            deleted += 1
    return jsonify({"deleted": deleted, "requested": len(ids)})


@app.route("/api/history/<hid>", methods=["GET", "DELETE"])
def history_item(hid):
    if request.method == "DELETE":
        return jsonify({"deleted": delete_history(hid)})
    rec = load_history(hid)
    if rec is None:
        return jsonify({"error": "历史记录不存在"}), 404
    return jsonify(rec)


@app.route("/api/history/<hid>/rows", methods=["DELETE"])
def history_delete_rows(hid):
    """从某条历史记录的结果中删除指定个股行。body: {rows: [{code, timeframe}]}。"""
    body = request.get_json(silent=True) or {}
    rows = body.get("rows") or []
    if not rows:
        return jsonify({"error": "未指定要删除的行"}), 400
    res = history_remove_rows_core(hid, rows)
    if res is None:
        return jsonify({"error": "历史记录不存在"}), 404
    return jsonify(res)


# ---------------------------------------------------------------------------
# K 线数据（图上高亮）
# ---------------------------------------------------------------------------
@app.route("/api/kline/<code>")
def kline(code):
    tf = request.args.get("tf", "daily")
    full = request.args.get("full") in ("1", "true", "yes")
    date = request.args.get("date")   # 分时专用：指定历史日期（YYYY-MM-DD）

    # 日内分时：走腾讯分时接口（独立结构，非蜡烛图）
    if tf == "minute":
        return _kline_minute(code, date)

    if tf not in config.TIMEFRAMES:
        return jsonify({"error": "未知级别"}), 400

    fallback = False
    if full:
        # 全量历史：日线分段拉全（独立缓存），周/月线由日线聚合
        try:
            bars = get_full_bars(code, tf)
        except Exception:
            bars = None
        if not bars:
            # 全量拉取失败（如数据源被 WAF 拦截）→ 回退筛选缓存，保证仍可看图
            bars = _cache.get(code, tf, ttl=None)
            fallback = bool(bars)
    else:
        # K 线历史是追加式的，忽略 ttl 直接用本地缓存（避免缓存过期后重复拉取）
        bars = _cache.get(code, tf, ttl=None)
        if bars is None:
            try:
                bars = get_source().get_bars(code, tf, config.KLINE_OFFSET)
            except Exception:
                bars = None
            if bars:
                try:
                    _cache.set(code, tf, bars)   # 写缓存失败不影响返回（文件锁等）
                except Exception:
                    pass

    if not bars:
        return jsonify({"error": f"{code} 无 K 线数据"}), 404

    # 均线：5 / 10 / 15 / 20 / 120 / 250 日
    ma5 = compute_ma(bars, 5)
    ma10 = compute_ma(bars, 10)
    ma15 = compute_ma(bars, 15)
    ma20 = compute_ma(bars, 20)
    ma120 = compute_ma(bars, 120)
    ma250 = compute_ma(bars, 250)

    candles = []
    for i, c in enumerate(bars):
        candles.append({
            "dt": c.dt, "open": c.open, "high": c.high,
            "low": c.low, "close": c.close, "volume": c.volume,
            "ma5": _round(ma5[i]), "ma10": _round(ma10[i]),
            "ma15": _round(ma15[i]), "ma20": _round(ma20[i]),
            "ma120": _round(ma120[i]), "ma250": _round(ma250[i]),
        })

    # 行情快照（中文 13 项字段：开/收/高/低/市值/流通值/动态市盈/换手/内盘/外盘/振幅/均价/成交额）
    quote = {}
    try:
        quote = get_quote_source().get_quote(code)
    except Exception:
        quote = {}

    matches = []   # 已移除「命中形态」检测：部分股票形态检测异常会导致 K 线接口失败
    return jsonify({
        "code": code,
        "timeframe": tf,
        "timeframe_zh": config.TIMEFRAMES[tf]["zh"],
        "name": quote.get("name", ""),
        "quote": quote,
        "fq": get_full_fq(code) if full else "qfq",   # hfq：价格轴为后复权价
        "fallback": fallback,   # true：全量拉取失败，已回退筛选缓存
        "candles": candles,
        "matches": matches,
    })


def _kline_minute(code, date=None):
    """分时数据（1 分钟） + 行情快照。date 指定时返回该日历史分时（最近 5 个交易日）。"""
    quote = {}
    try:
        quote = get_quote_source().get_quote(code)
    except Exception:
        quote = {}
    md = get_minute_data(code, date)
    return jsonify({
        "code": code,
        "timeframe": "minute",
        "timeframe_zh": "分时",
        "date": date,
        "name": quote.get("name", ""),
        "quote": quote,
        "minutes": md.get("minutes", []),
        "error": md.get("error"),
    })


# ---------------------------------------------------------------------------
# CSV 导出
# ---------------------------------------------------------------------------
@app.route("/api/export", methods=["POST"])
def export_csv():
    body = request.get_json(silent=True) or {}
    job_id = body.get("job_id")
    results = body.get("results")

    if job_id:
        status = _jobs.status(job_id)
        if status.get("result"):
            results = status["result"].get("results", [])
        else:
            return jsonify({"error": "任务结果不可用"}), 400

    if not results:
        return jsonify({"error": "无结果可导出"}), 400

    fieldnames = [
        "股票代码", "股票名称", "市场板块", "所属级别", "形态名称", "形态英文",
        "信号强度", "放量倍数", "现价",
        "年内涨幅%", "近一月涨停次数", "多级别共振",
    ]
    buf = io.StringIO()
    writer = csv.writer(buf)
    writer.writerow(fieldnames)
    for r in results:
        writer.writerow([
            r.get("code"), r.get("name"), r.get("market_zh"),
            r.get("timeframe_zh"),
            r.get("pattern_zh"), r.get("pattern_en"),
            r.get("strength"), r.get("volume_ratio"), r.get("close"),
            r.get("ytd_change"), r.get("limit_1y"),
            "是" if r.get("resonance") else "否",
        ])

    data = buf.getvalue()
    stock_count = len({r.get("code") for r in results if r.get("code")})
    fname = f"A股蜡烛图形态筛选_{stock_count}只_{datetime.now().strftime('%Y%m%d_%H%M%S')}.csv"
    mem = io.BytesIO()
    mem.write("\ufeff".encode("utf-8"))   # BOM，保证 Excel 正确识别 UTF-8
    mem.write(data.encode("utf-8"))
    mem.seek(0)
    return send_file(
        mem, mimetype="text/csv", as_attachment=True,
        download_name=fname,
    )


@app.route("/api/export/ebk", methods=["POST"])
def export_ebk():
    """导出 EBK 格式（通达信自选股板块文件，供通达信软件导入）。"""
    body = request.get_json(silent=True) or {}
    results = body.get("results") or []

    # 去重保序（一条结果对应一只股票，多形态/多级别时只保留一个代码）
    codes: List[str] = []
    seen = set()
    for r in results:
        code = r.get("code")
        if code and code not in seen:
            seen.add(code)
            codes.append(code)

    if not codes:
        return jsonify({"error": "无结果可导出"}), 400

    from .data.universe import to_ebk_code
    lines = [to_ebk_code(c) for c in codes]
    lines = [ln for ln in lines if ln]
    content = "\r\n".join(lines) + "\r\n"
    # 文件名带上导出只数，方便与导入后的自选股数量核对
    fname = f"A股筛选_{len(lines)}只_{datetime.now().strftime('%Y%m%d_%H%M%S')}.EBK"
    mem = io.BytesIO()
    mem.write(content.encode("utf-8"))   # 纯数字内容，UTF-8/ASCII 兼容
    mem.seek(0)
    return send_file(
        mem, mimetype="application/octet-stream", as_attachment=True,
        download_name=fname,
    )


# ---------------------------------------------------------------------------
# 静态页面
# ---------------------------------------------------------------------------
@app.route("/")
def index():
    return send_from_directory(WEB_DIR, "index.html")


def _round(x):
    return round(x, 2) if x is not None else None


def create_app():
    return app


if __name__ == "__main__":
    app.run(host="127.0.0.1", port=8000, debug=False, threaded=True)
