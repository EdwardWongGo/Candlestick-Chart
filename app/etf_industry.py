# -*- coding: utf-8 -*-
"""
细分行业 ETF 动向 —— 数据层

数据来自公开看板 BRFG/etf-tracker 的「行业站」：
  https://brfg.github.io/etf-tracker/行业站/

该看板由上交所 / 深交所披露的 ETF 份额整理而成。本模块只负责把公开页面
中的汇总表、冷热度统计、成分 ETF 与图表分片解析为统一 JSON，并做本地缓存；
不重新计算份额，也不修改原始口径。

缓存策略：
  - 原始看板每个交易日更新两次，这里本地缓存 6 小时；
  - 支持 refresh=1 强制拉取；
  - 拉取失败时保留上一次成功的磁盘缓存，并向前端标记 stale。
"""
from __future__ import annotations

import json
import logging
import os
import re
import threading
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime
from html.parser import HTMLParser
from urllib.parse import quote

import requests
from requests.adapters import HTTPAdapter
from urllib3.util.retry import Retry

import config

logger = logging.getLogger(__name__)

SOURCE_URL = (
    "https://brfg.github.io/etf-tracker/"
    "%E8%A1%8C%E4%B8%9A%E7%AB%99/"
)
SOURCE_REPO_URL = "https://github.com/BRFG/etf-tracker"
CACHE_FILE = os.path.join(config.DATA_DIR, "etf_industry.json")
CACHE_VERSION = 1
CACHE_TTL_SECONDS = 6 * 3600

_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/117.0.0.0 Safari/537.36"
)

_session = requests.Session()
_session.trust_env = False  # 直连 GitHub Pages，避免失效系统代理干扰
_session.headers.update({
    "User-Agent": _UA,
    "Accept": "*/*",
    "Referer": SOURCE_URL,
})
_retry = Retry(
    total=3,
    connect=3,
    read=3,
    status=3,
    backoff_factor=0.7,
    status_forcelist=(429, 500, 502, 503, 504),
    allowed_methods=frozenset({"GET"}),
    raise_on_status=False,
)
_adapter = HTTPAdapter(max_retries=_retry, pool_connections=16, pool_maxsize=16)
_session.mount("https://", _adapter)
_session.mount("http://", _adapter)

_lock = threading.RLock()
_memory = None  # {"cache_version": 1, "fetched_ts": float, "data": dict}


class EtfIndustryError(RuntimeError):
    """行业 ETF 数据暂时不可用（无缓存且拉取失败）。"""


# ---------------------------------------------------------------------------
# HTML 表格解析
# ---------------------------------------------------------------------------
class _TableParser(HTMLParser):
    """提取页面里每个 <table> 的表头与单元格文本。"""

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.tables = []
        self._table = None
        self._row = None
        self._cell = None
        self._cell_tag = None

    def handle_starttag(self, tag, attrs):
        tag = tag.lower()
        if tag == "table":
            self._table = {
                "class": dict(attrs).get("class", ""),
                "headers": [],
                "rows": [],
            }
            self._row = None
            self._cell = None
            return
        if self._table is None:
            return
        if tag == "tr":
            self._row = []
        elif tag in ("td", "th") and self._row is not None:
            self._cell = []
            self._cell_tag = tag
        elif tag == "br" and self._cell is not None:
            self._cell.append(" ")

    def handle_data(self, data):
        if self._cell is not None:
            self._cell.append(data)

    def handle_endtag(self, tag):
        tag = tag.lower()
        if tag in ("td", "th") and self._cell is not None:
            text = re.sub(r"\s+", " ", "".join(self._cell)).strip()
            if self._row is not None:
                self._row.append((self._cell_tag, text))
            self._cell = None
            self._cell_tag = None
        elif tag == "tr" and self._row is not None:
            if self._table is not None and self._row:
                if all(kind == "th" for kind, _ in self._row):
                    self._table["headers"] = [text for _, text in self._row]
                else:
                    self._table["rows"].append([text for _, text in self._row])
            self._row = None
        elif tag == "table" and self._table is not None:
            self.tables.append(self._table)
            self._table = None
            self._row = None
            self._cell = None
            self._cell_tag = None


def _collect_tables(html: str) -> list[dict]:
    parser = _TableParser()
    parser.feed(html)
    parser.close()
    return parser.tables


def _find_table(tables: list[dict], headers: list[str]) -> dict | None:
    for table in tables:
        if table.get("headers") == headers:
            return table
    return None


def _strip_html(text: str) -> str:
    return re.sub(r"\s+", " ", re.sub(r"<[^>]+>", "", text or "")).strip()


def _to_float(text):
    if text is None:
        return None
    value = (
        str(text)
        .strip()
        .replace(",", "")
        .replace("%", "")
        .replace("+", "")
    )
    if value in ("", "—", "-", "–", "N/A", "None"):
        return None
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


def _to_int(text):
    value = _to_float(text)
    return int(value) if value is not None else None


# ---------------------------------------------------------------------------
# 页面与图表分片解析
# ---------------------------------------------------------------------------
def _parse_page(html: str) -> dict:
    """解析看板主页：口径元信息、分类标签、汇总表、Top5、成分 ETF。"""
    sub_match = re.search(r'<div class="sub">(.*?)</div>', html, re.S)
    sub_text = _strip_html(sub_match.group(1)) if sub_match else ""

    meta = {
        "start_date": None,
        "end_date": None,
        "trade_days": None,
        "week_start": None,
        "week_end": None,
        "week_days": None,
        "etf_count": None,
        "sh_count": None,
        "sz_count": None,
        "category_count": None,
        "subcategory_count": None,
    }
    m = re.search(
        r"数据区间\s*(\d{4}-\d{2}-\d{2})\s*[~～]\s*(\d{4}-\d{2}-\d{2}).*?(\d+)\s*个交易日",
        sub_text,
    )
    if m:
        meta.update(start_date=m.group(1), end_date=m.group(2), trade_days=int(m.group(3)))
    m = re.search(
        r"近一周区间\s*(\d{4}-\d{2}-\d{2})\s*[~～]\s*(\d{4}-\d{2}-\d{2}).*?(\d+)\s*个收盘日",
        sub_text,
    )
    if m:
        meta.update(week_start=m.group(1), week_end=m.group(2), week_days=int(m.group(3)))
    m = re.search(r"标的\s*(\d+)\s*只.*?沪\s*(\d+)\s*/\s*深\s*(\d+)", sub_text)
    if m:
        meta.update(
            etf_count=int(m.group(1)),
            sh_count=int(m.group(2)),
            sz_count=int(m.group(3)),
        )
    m = re.search(r"(\d+)\s*大类\s*/\s*(\d+)\s*子类", sub_text)
    if m:
        meta.update(category_count=int(m.group(1)), subcategory_count=int(m.group(2)))

    title_match = re.search(r"<h1[^>]*>(.*?)</h1>", html, re.S)
    title = _strip_html(title_match.group(1)) if title_match else "细分行业ETF动向追踪"
    notice_match = re.search(r'<div class="notice">(.*?)</div>', html, re.S)
    disclaimer = _strip_html(notice_match.group(1)) if notice_match else ""

    # 分类标签
    tabs = []
    for m in re.finditer(
        r'<button[^>]*data-cid="([^"]+)"[^>]*>(.*?)</button>', html, re.S
    ):
        cid = m.group(1).strip()
        label = _strip_html(m.group(2))
        tabs.append({"id": cid, "label": label})
    if not tabs:
        raise EtfIndustryError("看板页面结构异常：未找到分类标签")
    by_label = {t["label"]: t["id"] for t in tabs}

    # ETFS：内嵌 JSON（键=子类，值=成分 ETF 列表，按最新份额从大到小）
    marker = "var ETFS="
    marker_at = html.find(marker)
    if marker_at < 0:
        raise EtfIndustryError("看板页面结构异常：未找到成分 ETF 数据")
    etfs, _ = json.JSONDecoder().raw_decode(html, marker_at + len(marker))
    if not isinstance(etfs, dict):
        raise EtfIndustryError("看板页面结构异常：成分 ETF 数据格式错误")

    tables = _collect_tables(html)

    # 各大类份额表
    cat_table = _find_table(
        tables, ["大类", "当前总份额", "区间首日份额", "变动比例"]
    )
    category_summary = []
    if cat_table:
        for row in cat_table["rows"]:
            if len(row) < 4:
                continue
            label = row[0].strip()
            cid = by_label.get(label)
            if cid is None:
                short = re.sub(r"^\d+\.\s*", "", label)
                cid = next(
                    (t["id"] for t in tabs if t["id"].split("_", 1)[-1] == short),
                    None,
                )
            category_summary.append({
                "id": cid,
                "label": label,
                "current": _to_float(row[1]),
                "start": _to_float(row[2]),
                "change_pct": _to_float(row[3]),
            })

    def _parse_rank(header_second: str, amount_header: str) -> list[dict]:
        table = _find_table(tables, ["子类", header_second, "变动%", "分位"])
        result = []
        if not table:
            return result
        for row in table["rows"]:
            if len(row) < 4:
                continue
            result.append({
                "name": row[0].strip(),
                "amount": _to_float(row[1]),          # 亿份，增加为正、减少为负
                "change_pct": _to_float(row[2]),     # 百分比数值，例如 3.77
                "percentile": _to_float(row[3]),
                "_amount_header": amount_header,
            })
        return result

    top_gainers = _parse_rank("增加量", "增加量")
    top_losers = _parse_rank("减少量", "减少量")
    for item in top_gainers + top_losers:
        item.pop("_amount_header", None)

    return {
        "title": title,
        "disclaimer": disclaimer,
        "meta": meta,
        "tabs": tabs,
        "category_summary": category_summary,
        "top_gainers": top_gainers,
        "top_losers": top_losers,
        "etfs": etfs,
        "meta_text": sub_text,
    }


_VAR_RE = re.compile(r"\bvar\s+([A-Za-z_$][\w$]*)\s*=\s*")
_SUB_OBJECT_RE = re.compile(r"\b(c[123])\s*:\s*\{([^{}]*)\}")
_REF_RE = r"\b{key}\s*:\s*([A-Za-z_$][\w$]*)"
_COLOR_RE = re.compile(r"^#[0-9a-fA-F]{3,8}$")


def _parse_chart_chunk(text: str) -> dict:
    """解析看板的图表分片（紧凑 IIFE，内部都是 JSON 字面量）。

    分片结构：
      (function(){
        var D0=[日期...]; var S0=[{name,color,values}...];
        var D1=[近一周日期...]; var S1=[...]; var ST={子类统计...};
        window.CHARTS_DATA[...]={c1:{...,dates:D0,series:S0},c3:{...,dates:D1,series:S1},stats:ST};
      })();
    不执行 JavaScript，只解析其中的 JSON 值，避免引入 Node 依赖。
    """
    decoder = json.JSONDecoder()
    env = {}
    for m in _VAR_RE.finditer(text):
        try:
            value, _ = decoder.raw_decode(text, m.end())
        except json.JSONDecodeError:
            continue
        env[m.group(1)] = value

    marker = "window.CHARTS_DATA"
    assign_at = text.rfind(marker)
    if assign_at < 0:
        raise EtfIndustryError("图表分片格式异常：未找到 CHARTS_DATA")
    eq_at = text.find("=", assign_at + len(marker))
    if eq_at < 0:
        raise EtfIndustryError("图表分片格式异常：未找到数据赋值")
    body = text[eq_at + 1:].strip()
    if not body.startswith("{"):
        raise EtfIndustryError("图表分片格式异常：数据体不是对象")

    def _ref(block: str, key: str):
        m = re.search(_REF_RE.format(key=key), block)
        if not m:
            return None
        return env.get(m.group(1))

    blocks = {key: block for key, block in _SUB_OBJECT_RE.findall(body)}
    if "c1" not in blocks or "c3" not in blocks:
        raise EtfIndustryError("图表分片格式异常：缺少必要的图表定义")

    def _series(raw):
        out = []
        for item in raw or []:
            if not isinstance(item, dict):
                continue
            values = item.get("values")
            if not isinstance(values, list):
                continue
            color = str(item.get("color", ""))
            if not _COLOR_RE.match(color):
                color = "#4c8dff"
            out.append({
                "name": str(item.get("name", "")),
                "color": color,
                "values": values,
            })
        return out

    raw_dates = _ref(blocks["c1"], "dates")
    raw_series = _series(_ref(blocks["c1"], "series"))
    week_dates = _ref(blocks["c3"], "dates")
    week_series = _series(_ref(blocks["c3"], "series"))
    stats = _ref(body, "stats")

    if not isinstance(raw_dates, list) or not raw_dates:
        raise EtfIndustryError("图表分片格式异常：缺少历史日期")
    if not raw_series:
        raise EtfIndustryError("图表分片格式异常：缺少份额序列")
    if not isinstance(stats, dict) or not stats:
        raise EtfIndustryError("图表分片格式异常：缺少统计指标")
    if not isinstance(week_dates, list):
        week_dates = []

    return {
        "dates": raw_dates,
        "series": raw_series,
        "week_dates": week_dates,
        "week_series": week_series,
        "stats_raw": stats,
    }


def _norm_period(raw) -> dict:
    if not isinstance(raw, dict):
        return {"chg": None, "pct": None, "n": None}
    return {"chg": raw.get("chg"), "pct": raw.get("pct"), "n": raw.get("n")}


def _norm_stats(raw: dict) -> list[dict]:
    out = []
    for name, item in raw.items():
        if not isinstance(item, dict):
            continue
        out.append({
            "name": str(name),
            "cur": item.get("cur"),
            "etf_count": item.get("etf_count"),
            "w6": _norm_period(item.get("w6")),
            "w60": _norm_period(item.get("w60")),
            "w250": _norm_period(item.get("w250")),
        })
    return out


# ---------------------------------------------------------------------------
# 网络抓取
# ---------------------------------------------------------------------------
def _get_text(url: str) -> str:
    resp = _session.get(url, timeout=(6, 22))
    if resp.status_code != 200:
        raise EtfIndustryError(f"数据源返回 HTTP {resp.status_code}")
    resp.encoding = "utf-8"
    text = resp.text
    if not text or len(text) < 64:
        raise EtfIndustryError("数据源返回内容为空")
    return text


def _fetch_chunk(cid: str) -> dict:
    url = SOURCE_URL + "charts/" + quote(cid, safe="") + ".js"
    return _parse_chart_chunk(_get_text(url))


def _fetch_dataset() -> dict:
    """从原始看板拉取主页与全部 12 个分类图表分片，并归一化为 dict。"""
    html = _get_text(SOURCE_URL)
    parsed = _parse_page(html)
    cids = [t["id"] for t in parsed["tabs"]]

    chunks = {}
    with ThreadPoolExecutor(max_workers=min(6, len(cids))) as pool:
        futures = {pool.submit(_fetch_chunk, cid): cid for cid in cids}
        for future in as_completed(futures):
            cid = futures[future]
            chunks[cid] = future.result()  # 任一分片失败都中止本次刷新，保留旧缓存

    summary_by_id = {
        item["id"]: item for item in parsed["category_summary"] if item.get("id")
    }
    categories = []
    charts = {}
    sub_to_category = {}
    all_stats_count = 0
    for tab in parsed["tabs"]:
        cid = tab["id"]
        chunk = chunks[cid]
        stats = _norm_stats(chunk["stats_raw"])
        all_stats_count += len(stats)
        for stat in stats:
            sub_to_category[stat["name"]] = cid
        m = re.match(r"(\d+)[_\.](.+)", cid)
        order = int(m.group(1)) if m else None
        short_name = m.group(2) if m else tab["label"]
        summary = summary_by_id.get(cid)
        categories.append({
            "id": cid,
            "label": tab["label"],
            "name": short_name,
            "order": order,
            "color": chunk["series"][0]["color"],
            "stats": stats,
            "summary": {
                "current": summary.get("current") if summary else None,
                "start": summary.get("start") if summary else None,
                "change_pct": summary.get("change_pct") if summary else None,
            },
        })
        charts[cid] = {
            "dates": chunk["dates"],
            "series": chunk["series"],
            "week_dates": chunk["week_dates"],
            "week_series": chunk["week_series"],
        }

    # 给 Top5 补上所属大类，便于前端点击后切换
    for item in parsed["top_gainers"] + parsed["top_losers"]:
        item["category_id"] = sub_to_category.get(item["name"])

    meta = dict(parsed["meta"])
    first = chunks[cids[0]]
    if not meta.get("start_date") and first["dates"]:
        meta["start_date"] = first["dates"][0]
    if not meta.get("end_date") and first["dates"]:
        meta["end_date"] = first["dates"][-1]
    if not meta.get("trade_days"):
        meta["trade_days"] = len(first["dates"])
    if not meta.get("week_start") and first["week_dates"]:
        meta["week_start"] = first["week_dates"][0]
    if not meta.get("week_end") and first["week_dates"]:
        meta["week_end"] = first["week_dates"][-1]
    if not meta.get("week_days"):
        meta["week_days"] = len(first["week_dates"])
    if not meta.get("category_count"):
        meta["category_count"] = len(categories)
    if not meta.get("subcategory_count"):
        meta["subcategory_count"] = all_stats_count
    if not meta.get("etf_count"):
        meta["etf_count"] = sum(len(v) for v in parsed["etfs"].values() if isinstance(v, list))

    return {
        "title": parsed["title"],
        "disclaimer": parsed["disclaimer"],
        "meta": meta,
        "meta_text": parsed["meta_text"],
        "source_url": SOURCE_URL,
        "source_repo_url": SOURCE_REPO_URL,
        "fetched_at": datetime.now().astimezone().isoformat(timespec="seconds"),
        "category_summary": parsed["category_summary"],
        "top_gainers": parsed["top_gainers"],
        "top_losers": parsed["top_losers"],
        "categories": categories,
        "etfs": parsed["etfs"],
        "charts": charts,
    }


# ---------------------------------------------------------------------------
# 缓存与对外读取
# ---------------------------------------------------------------------------
def _load_disk():
    try:
        with open(CACHE_FILE, "r", encoding="utf-8") as fh:
            entry = json.load(fh)
        if (
            isinstance(entry, dict)
            and entry.get("cache_version") == CACHE_VERSION
            and isinstance(entry.get("data"), dict)
        ):
            return entry
    except (OSError, ValueError):
        pass
    return None


def _save_disk(entry: dict) -> None:
    try:
        os.makedirs(os.path.dirname(CACHE_FILE), exist_ok=True)
        tmp = CACHE_FILE + ".tmp"
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump(entry, fh, ensure_ascii=False, separators=(",", ":"))
        os.replace(tmp, CACHE_FILE)
    except OSError as exc:
        # 缓存写盘失败不影响本次返回；下次重新拉取即可
        logger.warning("保存 ETF 行业缓存失败：%s", exc)


def _decorate(entry: dict, stale: bool, warning: str | None) -> dict:
    data = dict(entry["data"])
    data["stale"] = stale
    data["warning"] = warning
    try:
        age = max(0, int(time.time() - float(entry.get("fetched_ts") or 0)))
    except (TypeError, ValueError):
        age = None
    data["cache_age_seconds"] = age
    return data


def _get_dataset(force: bool = False) -> dict:
    global _memory
    with _lock:
        if _memory is None:
            _memory = _load_disk()

        if _memory is not None and not force:
            try:
                age = time.time() - float(_memory.get("fetched_ts") or 0)
            except (TypeError, ValueError):
                age = CACHE_TTL_SECONDS + 1
            if 0 <= age < CACHE_TTL_SECONDS:
                return _decorate(_memory, False, None)

        error = None
        try:
            data = _fetch_dataset()
            entry = {
                "cache_version": CACHE_VERSION,
                "fetched_ts": time.time(),
                "data": data,
            }
            _memory = entry
            _save_disk(entry)
            return _decorate(entry, False, None)
        except Exception as exc:  # 网络 / 上游格式变化：有旧缓存就降级展示
            error = exc
            logger.warning("拉取 ETF 行业看板失败：%s", exc)

        if _memory is not None and isinstance(_memory.get("data"), dict):
            fallback_at = _memory.get("data", {}).get("fetched_at") or "未知时间"
            warning = (
                f"最新数据获取失败，当前展示 {fallback_at} 的本地缓存"
                f"（{error}）。可稍后点击「刷新数据」重试。"
            )
            return _decorate(_memory, True, warning)

        raise EtfIndustryError(f"无法获取 ETF 行业数据：{error}")


def get_overview(force: bool = False) -> dict:
    """汇总 + 分类冷热度 + 成分 ETF，不含逐日图表（减小首屏体积）。"""
    data = _get_dataset(force=force)
    return {
        "ok": True,
        "title": data["title"],
        "disclaimer": data["disclaimer"],
        "meta": data["meta"],
        "source_url": data["source_url"],
        "source_repo_url": data["source_repo_url"],
        "fetched_at": data["fetched_at"],
        "cache_age_seconds": data.get("cache_age_seconds"),
        "stale": data.get("stale", False),
        "warning": data.get("warning"),
        "category_summary": data["category_summary"],
        "top_gainers": data["top_gainers"],
        "top_losers": data["top_losers"],
        "categories": data["categories"],
        "etfs": data["etfs"],
    }


def get_category_chart(cid: str, force: bool = False) -> dict:
    """单个大类的三张图所需数据（原始份额序列 + 近一周归一化序列）。"""
    data = _get_dataset(force=force)
    chart = data.get("charts", {}).get(cid)
    if chart is None:
        raise KeyError(cid)
    return {
        "ok": True,
        "id": cid,
        "fetched_at": data["fetched_at"],
        "stale": data.get("stale", False),
        **chart,
    }
