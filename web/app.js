// A股蜡烛图形态筛选工具 —— 前端逻辑
// Author: HZQ
const API = {
  meta: '/api/meta',
  scan: '/api/scan',
  scanStatus: (id) => `/api/scan/status/${id}`,
  scanCancel: (id) => `/api/scan/cancel/${id}`,
  scanLast: '/api/scan/last',
  syncStatus: '/api/sync/status',
  sync: '/api/sync',
  cancelSync: '/api/cancel-sync',
  history: '/api/history',
  historyItem: (id) => `/api/history/${id}`,
  kline: (code, tf, date) => `/api/kline/${code}?tf=${tf}${date ? '&date=' + encodeURIComponent(date) : ''}&full=1`,   // full=1：日/周/月返回全量；date：该日分时
  report: (code) => `/api/report/${code}`,
  reportSearch: (kw) => `/api/report/search?kw=${kw}`,
  import: '/api/import',
  selftest: '/api/selftest',
  export: '/api/export',
  exportEbk: '/api/export/ebk',
  board: (kind, date) => `/api/board/${kind}${date ? '?date=' + date : ''}`,
  actionAnalysis: (date) => `/api/action-analysis${date ? '?date=' + date : ''}`,
  ladder: (date) => `/api/ladder${date ? '?date=' + date : ''}`,
  dragonTiger: (date) => `/api/dragon-tiger${date ? '?date=' + date : ''}`,
  dragonTigerBoard: (kind, date) => `/api/dragon-tiger/board/${kind}${date ? '?date=' + date : ''}`,
  dragonTigerSeats: (code, date) => `/api/dragon-tiger/${code}${date ? '?date=' + date : ''}`,
  dragonTigerHistory: (code, days = 180) => `/api/dragon-tiger/history/${code}?days=${days}`,
  latestDate: '/api/latest-trade-date',
  concepts: (codes) => `/api/concepts?codes=${encodeURIComponent(codes)}`,
  ranking: (period, key, limit = 20) =>
    `/api/ranking?period=${period}&key=${encodeURIComponent(key || '')}&limit=${limit}`,
  news: '/api/news',
  dailyNews: '/api/news/daily',
  sealRate: (dir) => `/api/seal-rate/${dir}`,
  opened: (dir) => `/api/opened/${dir}`,
  marketOverview: '/api/market/overview',
  marketKline: (symbol, tf) => `/api/market/kline?symbol=${symbol}&tf=${tf}&count=160`,
  etfIndustryOverview: (refresh = false) => `/api/etf-industry/overview${refresh ? '?refresh=1' : ''}`,
  etfIndustryCategory: (cid) => `/api/etf-industry/category/${encodeURIComponent(cid)}`,
  // ST 与暴雷预警
  riskOverview: (refresh = false) => `/api/risk/overview${refresh ? '?refresh=1' : ''}`,
  riskStock: (code) => `/api/risk/stock/${encodeURIComponent(code)}`,
};

// A股配色：涨=红，跌=绿

// fetch 带超时（默认 25s），避免接口异常时界面一直「加载中」
async function fetchTimeout(url, options = {}, ms = 25000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, { ...options, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}
const C_UP = '#f23645';
const C_DOWN = '#26a69a';
const C_ACCENT = '#4c8dff';
const C_RESONANCE = '#f5a623';
const C_TEXT = '#e6ebf2';
const C_DIM = '#8b96a8';

const state = {
  meta: null,
  results: [],
  scanStats: null,
  scanElapsedMs: null,  // 本次筛选总耗时（毫秒）
  viewingHistory: null,  // 当前查看的历史记录 {id, ts}，null=非历史视图
  lockedPatterns: new Set(),     // 选中历史结果后锁定的形态 key（置灰 + 禁改）
  lockedVerify: new Set(),       // 锁定形态中勾选「验证」的 key
  lockedPatternParams: {},       // 锁定参数化形态的运行时参数 {key: {N}}
  marketIdx: 'sh000001', // 市场分析：当前指数
  marketTf: 'day',       // 市场分析：日/周/月
  marketChart: null,     // 市场分析 K 线图实例
  eventCache: {},        // 事件数据缓存：{tab:sub:date -> data}（涨停/连板/题材）
  customCodes: [],       // 导入的自定义股票代码
  importNames: {},       // 导入代码的名称
  historyPool: null,     // 选中历史结果后的二次筛选股票池（仅限该批股票，null=全市场）
  dataSource: 'local',   // 数据来源：local(本地) / server(服务器) / upload(上传文件)
  serverHistory: [],     // 服务器地址历史记录
  serverSyncing: false,  // 服务器同步中
  jobId: null,
  pollTimer: null,
  scanning: false,       // 是否正在扫描
  scanStartTime: null,   // 扫描开始时间戳（用于 ETA 估算）
  lastParams: null,      // 最近一次成功扫描的参数（用于「重新加载」）
  sortKey: 'latest_change_pct',   // 默认按最新涨跌幅排序
  sortDesc: true,
  resonanceOnly: false,
  groupByStock: false,   // 按股票分组：同股多级别折叠为一行，点击展开明细
  page: 1,
  pageSize: 15,   // 结果分页默认每页条数（15/30/50/100/200 可调）
  klineChart: null,
  klineCode: null,       // 当前 K 线弹窗查看的股票代码
  klineTf: 'daily',      // 当前 K 线弹窗级别（minute/daily/weekly/monthly）
  klineDate: null,       // 分时级别下查看的历史日期（null=当日）
  klineList: [],         // K 线弹窗侧栏：当前筛选结果去重后的股票列表（上一只/下一只用）
  klineListOverride: null,  // 临时覆盖侧栏列表（如「异动解析」点某个板数的个股 → 只列出该板全部股票）
  klineListLabel: null,     // 覆盖态下侧栏标题（如「首板」「3板」）
  actionDtOpen: false,      // 异动解析「跌停股」是否展开（默认折叠）
  eventTab: null,        // 当前市场事件模块
  eventData: null,       // 当前模块数据
  riskData: null,        // ST 预警：最近一次加载的清单
  riskLoaded: false,     // ST 预警：是否已加载过（切 Tab 回来不重复请求）
  riskTab: 'all',        // ST 预警：当前分栏 all/st/forecast/ann
  riskTag: 'all',        // ST 预警：当前标签筛选
  riskKw: '',            // ST 预警：搜索关键词
  riskHideSt: false,     // ST 预警：勾选后排除名称带 ST / *ST 的股票
  riskForce: false,      // ST 预警：是否忽略缓存强制刷新
};

// ===================== 初始化 =====================
document.addEventListener('DOMContentLoaded', async () => {
  bindEvents();
  initSidebarCollapse();
  try {
    const r = await fetch(API.meta);
    state.meta = await r.json();
    renderTimeframes();
    renderMarkets();
    renderPatterns();
    initEventDate();
    restoreCachedResult();   // 恢复最近一次筛选结果（无需重新计算）
    initSyncStatus();        // 显示上次数据同步时间
    initDataSource();        // 数据来源选择器（本地/服务器/上传）
    resumeSyncIfActive();    // 刷新页面后若同步仍在进行，恢复进度条并继续轮询
    loadHistory();           // 加载历史筛选结果栏
  } catch (e) {
    console.error('加载元信息失败', e);
  }
});

function bindEvents() {
  document.getElementById('scanBtn').addEventListener('click', () => startScan());
  document.getElementById('stopBtn').addEventListener('click', stopScan);
  document.getElementById('scanBannerStop').addEventListener('click', stopScan);
  document.getElementById('reloadBtn').addEventListener('click', reloadScan);
  document.getElementById('clearResultBtn').addEventListener('click', clearResult);
  document.getElementById('exportBtn').addEventListener('click', exportCSV);
  document.getElementById('exportEbkBtn').addEventListener('click', exportEBK);
  const ztEbkBtn = document.getElementById('ztExportEbk');
  if (ztEbkBtn) ztEbkBtn.addEventListener('click', exportZtEbk);
  document.getElementById('reportBtn').addEventListener('click', generateReport);
  document.getElementById('selftestBtn').addEventListener('click', runSelftest);
  document.getElementById('patternSelectAll').addEventListener('click', () => setAllPatterns(true));
  document.getElementById('patternClearAll').addEventListener('click', () => setAllPatterns(false));
  document.getElementById('resonanceOnly').addEventListener('change', (e) => {
    state.resonanceOnly = e.target.checked;
    state.page = 1;
    renderResults();
  });
  document.getElementById('groupByStock').addEventListener('change', (e) => {
    state.groupByStock = e.target.checked;
    state.page = 1;
    renderResults();
  });
  // 个股研报查询
  document.getElementById('reportQueryBtn').addEventListener('click', queryReport);
  document.getElementById('reportCode').addEventListener('keydown', (e) => { if (e.key === 'Enter') queryReport(); });
  // 输入时实时搜索名称候选（防抖 350ms；纯数字不触发，等回车按代码查）
  let reportSearchTimer = null;
  document.getElementById('reportCode').addEventListener('input', (e) => {
    clearTimeout(reportSearchTimer);
    const v = e.target.value.trim();
    if (!v || /^\d{1,6}$/.test(v)) { hideReportCand(); return; }
    reportSearchTimer = setTimeout(async () => {
      try {
        const r = await fetchTimeout(API.reportSearch(encodeURIComponent(v)), {}, 10000);
        const d = await r.json();
        const results = d.results || [];
        if (results.length > 1) showReportCand(results);
        else hideReportCand();
      } catch (err) { hideReportCand(); }
    }, 350);
  });
  document.addEventListener('click', (e) => {
    if (!e.target.closest('.report-search-wrap')) hideReportCand();
  });
  // 结果表所有列点击排序
  document.querySelectorAll('th.sortable').forEach((th) => {
    // 统一补排序箭头占位（原先只有「信号强度」列带 span，其他列缺）
    if (!th.querySelector('.sort-arrow')) {
      const s = document.createElement('span');
      s.className = 'sort-arrow';
      th.appendChild(s);
    }
    th.addEventListener('click', () => {
      const key = th.dataset.key;
      if (state.sortKey === key) {
        state.sortDesc = !state.sortDesc;   // 同列点击切换升降序
      } else {
        state.sortKey = key;
        state.sortDesc = true;              // 新列默认降序
      }
      state.page = 1;
      renderResults();
    });
  });
  // 分页
  document.getElementById('prevPage').addEventListener('click', () => { state.page--; renderResults(); });
  document.getElementById('nextPage').addEventListener('click', () => { state.page++; renderResults(); });
  document.getElementById('pageSize').addEventListener('change', (e) => {
    state.pageSize = parseInt(e.target.value, 10);
    state.page = 1;
    renderResults();
  });
  // 数据来源切换
  document.getElementById('dataSource').addEventListener('change', onDataSourceChange);
  document.getElementById('serverConnect').addEventListener('click', onServerConnect);
  document.getElementById('serverCancel').addEventListener('click', onServerCancel);
  // 文件导入
  document.getElementById('importBtn').addEventListener('click', () => document.getElementById('importFile').click());
  document.getElementById('importFile').addEventListener('change', onImportFile);
  document.getElementById('clearImportBtn').addEventListener('click', clearImport);
  // 弹窗
  document.getElementById('closeModal').addEventListener('click', closeModal);
  document.getElementById('modalBackdrop').addEventListener('click', closeModal);
  // K 线：上一只 / 下一只 / 全屏
  document.getElementById('klinePrev').addEventListener('click', () => klineStep(-1));
  document.getElementById('klineNext').addEventListener('click', () => klineStep(1));
  document.getElementById('klineFullBtn').addEventListener('click', toggleKlineFullscreen);
  // K 线级别切换（分时 / 日线 / 周线 / 月线）
  document.querySelectorAll('#klineTfSwitch .tf-btn').forEach((b) => {
    b.addEventListener('click', () => {
      if (!state.klineCode) return;
      openKline(state.klineCode, b.dataset.tf);
    });
  });
  document.getElementById('closeSelftest').addEventListener('click', closeSelftest);
  document.getElementById('selftestBackdrop').addEventListener('click', closeSelftest);
  document.getElementById('closeSeat').addEventListener('click', closeSeat);
  document.getElementById('seatBackdrop').addEventListener('click', closeSeat);
  document.addEventListener('keydown', (e) => {
    const klineModal = document.getElementById('klineModal');
    const klineOpen = klineModal && !klineModal.classList.contains('hidden');
    if (e.key === 'Escape') {
      // 全屏时先退出全屏，再按一次才关闭弹窗
      if (klineOpen && klineModal.classList.contains('kline-full')) {
        toggleKlineFullscreen();
      } else {
        closeModal(); closeSelftest(); closeSeat();
      }
      return;
    }
    const typing = /^(INPUT|TEXTAREA|SELECT)$/.test((e.target && e.target.tagName) || '');
    if (klineOpen && !typing) {
      if (e.key === 'ArrowLeft') { e.preventDefault(); klineStep(-1); }
      else if (e.key === 'ArrowRight') { e.preventDefault(); klineStep(1); }
      else if (e.key === 'f' || e.key === 'F') { e.preventDefault(); toggleKlineFullscreen(); }
    }
  });
  window.addEventListener('resize', () => { if (state.klineChart) state.klineChart.resize(); });
  // 顶层功能切换
  document.querySelectorAll('#mainTabs .tab').forEach((t) => {
    t.addEventListener('click', () => switchTab(t.dataset.tab));
  });
  document.getElementById('eventRefresh').addEventListener('click', () => loadEvent(state.eventTab));
  document.getElementById('eventDate').addEventListener('change', () => loadEvent(state.eventTab));
  document.getElementById('sidebarToggle').addEventListener('click', toggleSidebar);
}

// ===================== 渲染筛选控件 =====================
function renderTimeframes() {
  const box = document.getElementById('timeframeChips');
  box.innerHTML = '';
  state.meta.timeframes.forEach((tf) => {
    const chip = document.createElement('div');
    chip.className = 'chip active';        // 默认全选（日/周/月）
    chip.dataset.key = tf.key;
    chip.textContent = tf.zh;
    chip.addEventListener('click', () => {
      if (chip.classList.contains('locked')) return;  // 历史结果锁定的条件不可切换
      // 至少保留一个级别：取消最后一个时不生效
      if (chip.classList.contains('active')
          && box.querySelectorAll('.chip.active').length <= 1) {
        denyChip(chip, '至少要选一个时间级别');
        return;
      }
      chip.classList.toggle('active');
    });
    box.appendChild(chip);
  });
}

// 不允许取消最后一个选项时给个短暂反馈，而不是静默无反应
function denyChip(chip, msg) {
  chip.classList.remove('chip-flash');
  void chip.offsetWidth;          // 重启动画
  chip.classList.add('chip-flash');
  chip.title = msg;
  setTimeout(() => chip.classList.remove('chip-flash'), 400);
}

function renderMarkets() {
  const box = document.getElementById('marketChips');
  box.innerHTML = '';
  (state.meta.markets || []).forEach((m) => {
    const chip = document.createElement('div');
    chip.className = 'chip active';   // 默认全选（等价于不限板块）
    chip.dataset.key = m.key;
    chip.textContent = m.zh;
    chip.addEventListener('click', () => {
      if (chip.classList.contains('locked')) return;  // 历史结果锁定的条件不可切换
      // 至少保留一个板块
      if (chip.classList.contains('active')
          && box.querySelectorAll('.chip.active').length <= 1) {
        denyChip(chip, '至少要选一个市场板块');
        return;
      }
      chip.classList.toggle('active');
    });
    box.appendChild(chip);
  });
}

function renderPatterns() {
  const box = document.getElementById('patternList');
  box.innerHTML = '';
  const groups = [
    { key: 'bullish', zh: '看涨形态' },
    { key: 'bearish', zh: '看跌形态' },
    { key: 'neutral', zh: '中性/双向' },
  ];
  groups.forEach((g) => {
    const patterns = state.meta.patterns.filter((p) => p.direction === g.key);
    // 看涨形态：把「阳包阴」「看涨吞没」「启明星」置顶，方便日常选择（其余保持原顺序）
    if (g.key === 'bullish') {
      const pin = ['bullish_engulfing', 'bullish_engulfing_reversal', 'morning_star'];
      patterns.sort((a, b) => {
        const ia = pin.indexOf(a.key), ib = pin.indexOf(b.key);
        if (ia === -1 && ib === -1) return 0;
        if (ia === -1) return 1;
        if (ib === -1) return -1;
        return ia - ib;
      });
    }
    if (!patterns.length) return;
    const gwrap = document.createElement('div');
    gwrap.className = 'pattern-group';
    gwrap.dataset.dir = g.key;
    const title = document.createElement('div');
    title.className = 'pattern-group-title';
    title.innerHTML = `<span>${g.zh}</span><span class="link group-toggle" data-group="${g.key}">全选/清空</span>`;
    gwrap.appendChild(title);
    patterns.forEach((p) => {
      const item = document.createElement('div');
      item.className = 'pattern-item';
      // 参数化形态：N 输入框；无验证子选项（no_verify）：不显示任何子选项；其余：验证勾选
      let paramCtrl = '';
      if (p.params && p.params.N) {
        const spec = p.params.N;
        const label = spec.label || 'N';
        paramCtrl = `<label class="pat-param" title="${label}，取值 ${spec.min}-${spec.max}">
            <span class="plabel">${label}</span>
            <input type="number" class="pat-n" data-key="${p.key}" min="${spec.min}" max="${spec.max}" step="1" value="${spec.default}">
          </label>`;
      } else if (!p.no_verify) {
        paramCtrl = `<label class="pat-verify" title="勾选后追加 1 天验证日，仅保留通过验证的形态">
            <input type="checkbox" class="verify-on" data-key="${p.key}"> 验证
          </label>`;
      }
      item.innerHTML = `
        <label class="pat-main">
          <input type="checkbox" data-key="${p.key}">
          <span class="pname">${p.name_zh} <span class="pdir" style="color:${C_DIM}">${p.name_en}</span></span>
        </label>
        ${paramCtrl}`;
      // 勾选状态变化 → 同步该项的验证子选项（一对一联动）
      const mainCb = item.querySelector('.pat-main input[data-key]');
      if (mainCb) mainCb.addEventListener('change', () => syncVerifyForItem(item));
      // 悬停显示形态解释半透明框
      item.addEventListener('mouseenter', (e) => showPatternTip(p, e));
      item.addEventListener('mousemove', (e) => movePatternTip(e));
      item.addEventListener('mouseleave', hidePatternTip);
      gwrap.appendChild(item);
    });
    box.appendChild(gwrap);
  });
  // 分组「全选/清空」切换
  box.querySelectorAll('.group-toggle').forEach((t) => {
    t.addEventListener('click', () => toggleGroup(t.dataset.group));
  });
  // 初始化：形态默认全部未勾选 → 其验证子选项一律置灰
  syncAllVerify();
  // 看涨/看跌形态单选互斥
  setupPatternDirToggle();
  // 若已处于「历史结果锁定形态」状态（重渲染后），立即恢复锁定
  if (state.lockedPatterns && state.lockedPatterns.size) applyPatternLock();
}

// ---------------------------------------------------------------------------
// 形态 ↔ 验证 一对一联动
// 每个形态项最多拥有一个「验证」子选项（.verify-on），两者严格按 data-key 配对。
// 规则：
//   1. 形态未勾选 → 验证立即清空选中并置灰（disabled），不可勾选
//   2. 形态已勾选 → 验证解除置灰，变为可勾选
//   3. 取消勾选形态 → 验证清空并重新置灰；再次勾选形态时，验证保持未选中
//      （不记忆上次选择，验证状态始终由当前勾选操作决定，避免"幽灵选中"）
//   4. 任一形态的操作只影响自身验证项，不波及其他形态
//   5. 历史锁定项（形态被强制勾选且 disabled）由 applyPatternLock 单独控制，此处跳过
// ---------------------------------------------------------------------------
const VERIFY_TIP_ON = '勾选后追加 1 天验证日，仅保留通过验证的形态';
const VERIFY_TIP_OFF = '请先勾选该形态，才能启用验证';

function syncVerifyForItem(item) {
  const main = item.querySelector('.pat-main input[data-key]');
  const verify = item.querySelector('.verify-on[data-key]');
  if (!main || !verify) return;          // 无验证子选项（参数化 / no_verify 形态）
  if (main.disabled) return;             // 历史锁定项：保留 applyPatternLock 设置的状态
  const label = item.querySelector('.pat-verify');
  if (main.checked) {
    verify.disabled = false;
    if (label) { label.classList.remove('is-disabled'); label.title = VERIFY_TIP_ON; }
  } else {
    verify.checked = false;              // 取消勾选形态 → 立即清空验证
    verify.disabled = true;
    if (label) { label.classList.add('is-disabled'); label.title = VERIFY_TIP_OFF; }
  }
}

// 全量同步：初始化、批量操作、方向互斥、锁定/解锁后统一刷新，保证状态始终一致
function syncAllVerify() {
  document.querySelectorAll('#patternList .pattern-item').forEach(syncVerifyForItem);
}

function dirZh(d) { return d === 'bullish' ? '看涨' : (d === 'bearish' ? '看跌' : '中性'); }

// 形态悬停提示（半透明框，解释形态含义）
let _patternTipEl = null;
function _ensurePatternTip() {
  if (!_patternTipEl) {
    _patternTipEl = document.createElement('div');
    _patternTipEl.className = 'pattern-tip';
    document.body.appendChild(_patternTipEl);
  }
  return _patternTipEl;
}
function _positionPatternTip(e) {
  const tip = _patternTipEl;
  if (!tip) return;
  const pad = 14;
  let x = e.clientX + pad;
  let y = e.clientY + pad;
  const r = tip.getBoundingClientRect();
  if (x + r.width > window.innerWidth - 8) x = e.clientX - r.width - pad;
  if (y + r.height > window.innerHeight - 8) y = e.clientY - r.height - pad;
  tip.style.left = Math.max(8, x) + 'px';
  tip.style.top = Math.max(8, y) + 'px';
}
function showPatternTip(p, e) {
  const tip = _ensurePatternTip();
  const dir = dirZh(p.direction);
  const dirColor = p.direction === 'bullish' ? C_UP : (p.direction === 'bearish' ? C_DOWN : C_ACCENT);
  const sampleSvg = renderPatternSampleSvg(p.sample);
  // 参数化形态（如十字星数量）显示可配置范围，其余显示固定根数
  const candleText = (p.params && p.params.N)
    ? `${p.params.N.min}-${p.params.N.max} 根（可配置）`
    : `${p.candles} 根`;
  tip.innerHTML = `
    <div class="pt-head"><b>${p.name_zh}</b><span style="color:${C_DIM}">${p.name_en}</span><span style="color:${dirColor}">${dir}</span></div>
    ${sampleSvg ? `<div class="pt-sample-wrap">${sampleSvg}</div>` : ''}
    <div class="pt-body">${p.desc || ''}</div>
    <div class="pt-foot">${candleText} K 线形态</div>`;
  tip.classList.add('show');
  _positionPatternTip(e);
}

// 根据示例 K 线数据绘制蜡烛图 SVG（阳线红、阴线绿，含影线与实体）
function renderPatternSampleSvg(sample) {
  if (!sample || !sample.length) return '';
  const W = 132, H = 62;
  const n = sample.length;
  const gap = W / n;
  const bodyW = Math.min(15, gap * 0.55);
  let lo = Infinity, hi = -Infinity;
  sample.forEach((k) => { lo = Math.min(lo, k.l); hi = Math.max(hi, k.h); });
  const range = (hi - lo) || 1;
  const pad = range * 0.12;
  lo -= pad; hi += pad;
  const y = (p) => H - ((p - lo) / (hi - lo)) * H;
  let inner = '';
  sample.forEach((k, i) => {
    const cx = gap * i + gap / 2;
    const up = k.c >= k.o;
    const color = up ? C_UP : C_DOWN;
    const yO = y(k.o), yC = y(k.c), yH = y(k.h), yL = y(k.l);
    inner += `<line x1="${cx}" y1="${yH}" x2="${cx}" y2="${yL}" stroke="${color}" stroke-width="1.2"/>`;
    const top = Math.min(yO, yC);
    const hh = Math.max(1, Math.abs(yO - yC));
    inner += `<rect x="${cx - bodyW / 2}" y="${top}" width="${bodyW}" height="${hh}" fill="${color}"/>`;
  });
  return `<svg class="pt-sample" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}">${inner}</svg>`;
}
function movePatternTip(e) {
  if (_patternTipEl && _patternTipEl.classList.contains('show')) _positionPatternTip(e);
}
function hidePatternTip() {
  if (_patternTipEl) _patternTipEl.classList.remove('show');
}

// 看涨/看跌形态单选互斥：选一个方向自动隐藏另一个方向（中性组始终显示）。
// 若有锁定形态（来自历史结果），则按锁定形态方向强制互斥：锁定看涨隐藏看跌、锁定看跌隐藏看涨。
let _updateDirectionExclusion = null;

// 计算锁定形态的「方向」：bullish/bearish/both/none（用于方向互斥）
function lockedPatternsDir() {
  const keys = [...(state.lockedPatterns || [])];
  if (!keys.length) return 'none';
  const meta = (state.meta && state.meta.patterns) || [];
  let hasBull = false, hasBear = false;
  keys.forEach((k) => {
    const p = meta.find((x) => x.key === k);
    if (!p) return;
    if (p.direction === 'bullish') hasBull = true;
    if (p.direction === 'bearish') hasBear = true;
  });
  if (hasBull && hasBear) return 'both';
  if (hasBull) return 'bullish';
  if (hasBear) return 'bearish';
  return 'none';
}

// 将历史结果中已选中的形态锁定（置灰 + 禁改），子选项（验证/N）一并冻结，再应用方向互斥
function applyPatternLock() {
  document.querySelectorAll('#patternList .pattern-item').forEach((item) => {
    const cb = item.querySelector('.pat-main input[data-key]');
    if (!cb) return;
    const key = cb.dataset.key;
    // 历史里选过的形态才允许操作；没选过的置灰（二次筛选只能在原范围内调整）
    const allowed = (state.lockedPatterns || new Set()).has(key);
    if (allowed) cb.checked = true;      // 反映历史勾选状态
    cb.disabled = !allowed;
    item.classList.toggle('locked', !allowed);
    const verify = item.querySelector('.verify-on[data-key]');
    if (verify) {
      verify.disabled = !allowed;
      if (allowed) verify.checked = (state.lockedVerify || new Set()).has(key);
    }
    const n = item.querySelector('.pat-n[data-key]');
    if (n) {
      n.disabled = !allowed;
      if (allowed && state.lockedPatternParams && state.lockedPatternParams[key]) {
        n.value = state.lockedPatternParams[key].N;
      }
    }
  });
  // 非锁定项按当前勾选状态刷新验证项（锁定项因 main.disabled 被 syncVerifyForItem 跳过）
  syncAllVerify();
  if (_updateDirectionExclusion) _updateDirectionExclusion();
}

// 解除形态锁定：恢复可编辑（保留勾选状态），重新启用方向单选
function unlockPatterns() {
  state.lockedPatterns = new Set();
  state.lockedVerify = new Set();
  state.lockedPatternParams = {};
  document.querySelectorAll('#patternList .pattern-item.locked').forEach((item) => {
    item.classList.remove('locked');
    item.querySelectorAll('input').forEach((inp) => { inp.disabled = false; });
  });
  // 解锁后按当前形态勾选状态恢复各验证项的可用性（未勾选的仍保持置灰）
  syncAllVerify();
  if (_updateDirectionExclusion) _updateDirectionExclusion();
}

// 历史结果只读：把该次筛选的全部条件回填到界面并置灰（时间级别/板块/形态/各数值）
// 形态部分由 applyPatternLock 处理，这里负责 chips 与数值/开关类条件
const LOCK_NUM_FIELDS = [
  ['volume_min', 'volumeMin'], ['price_min', 'priceMin'], ['price_max', 'priceMax'],
  ['change_min', 'changeMin'], ['change_max', 'changeMax'],
  ['market_cap_min', 'marketCapMin'], ['market_cap_max', 'marketCapMax'],
  ['float_mcap_min', 'floatMcapMin'], ['float_mcap_max', 'floatMcapMax'],
  ['limit_up_count_min', 'limitUpCountMin'],
];
const LOCK_BOOL_FIELDS = [
  ['above_ma250', 'aboveMa250'], ['exclude_st', 'excludeSt'],
  ['exclude_dt_today', 'excludeDtToday'],
];

function lockAllParams(hp) {
  hp = hp || {};
  // 时间级别：历史选了哪些就点亮哪些，并全部锁死
  const tfBox = document.getElementById('timeframeChips');
  if (tfBox) {
    const want = new Set(Array.isArray(hp.timeframes) ? hp.timeframes : []);
    tfBox.querySelectorAll('.chip').forEach((chip) => {
      if (!want.size) return;   // 历史无记录 → 不限制
      const allowed = want.has(chip.dataset.key);
      chip.classList.toggle('active', allowed);
      chip.classList.toggle('locked', !allowed);   // 只锁没选过的
    });
  }
  // 市场板块：历史为 null/空 = 不限 → 视为全选
  const mkBox = document.getElementById('marketChips');
  if (mkBox) {
    const want = new Set(Array.isArray(hp.markets) ? hp.markets : []);
    mkBox.querySelectorAll('.chip').forEach((chip) => {
      const allowed = want.size ? want.has(chip.dataset.key) : true;   // 历史为「不限」= 全部可选
      chip.classList.toggle('active', allowed);
      chip.classList.toggle('locked', !allowed);
    });
  }
  // 数值条件：回填 + 禁用
  LOCK_NUM_FIELDS.forEach(([k, id]) => {
    const el = document.getElementById(id);
    if (!el) return;
    const hasVal = hp[k] !== null && hp[k] !== undefined && hp[k] !== '';
    el.value = hasVal ? hp[k] : '';
    el.disabled = hasVal;      // 只有原来生效的条件才锁定，空条件留给人追加
  });
  // 开关类条件
  LOCK_BOOL_FIELDS.forEach(([k, id]) => {
    const el = document.getElementById(id);
    if (!el) return;
    const on = !!hp[k];
    el.checked = on;
    el.disabled = on;          // 原来勾上的锁住，没勾的允许追加
  });
  document.body.classList.add('params-locked');
}

// 解除只读：所有条件恢复可编辑（数值保留，方便在此基础上微调）
function unlockAllParams() {
  document.querySelectorAll('#timeframeChips .chip.locked, #marketChips .chip.locked')
    .forEach((chip) => chip.classList.remove('locked'));
  LOCK_NUM_FIELDS.forEach(([, id]) => {
    const el = document.getElementById(id);
    if (el) el.disabled = false;
  });
  LOCK_BOOL_FIELDS.forEach(([, id]) => {
    const el = document.getElementById(id);
    if (el) el.disabled = false;
  });
  document.body.classList.remove('params-locked');
  unlockPatterns();
}

// 点「返回」/清空结果时，把筛选条件恢复成默认状态（而不是保留上一次的选择）
function resetFilterParams() {
  // 时间级别、市场板块：默认全选
  document.querySelectorAll('#timeframeChips .chip, #marketChips .chip').forEach((chip) => {
    chip.classList.add('active');
    chip.classList.remove('locked');
  });
  // 形态：全部取消勾选、解除置灰
  document.querySelectorAll('#patternList .pattern-item').forEach((item) => {
    item.classList.remove('locked');
    const cb = item.querySelector('.pat-main input');
    if (cb) { cb.checked = false; cb.disabled = false; }
    const verify = item.querySelector('.verify-on');
    if (verify) { verify.checked = false; verify.disabled = false; }
    const n = item.querySelector('.pat-n');
    if (n) { n.disabled = false; }
  });
  // 数值条件：清空
  LOCK_NUM_FIELDS.forEach(([, id]) => {
    const el = document.getElementById(id);
    if (el) { el.value = ''; el.disabled = false; }
  });
  // 开关类：回到默认（剔除ST默认勾，年线默认不勾）
  const st = document.getElementById('excludeSt');
  if (st) { st.checked = true; st.disabled = false; }
  const ma = document.getElementById('aboveMa250');
  if (ma) { ma.checked = false; ma.disabled = false; }
  const dt = document.getElementById('excludeDtToday');
  if (dt) { dt.checked = false; dt.disabled = false; }
  document.body.classList.remove('params-locked');
  if (typeof syncAllVerify === 'function') syncAllVerify();
}

function setupPatternDirToggle() {
  const bullGroup = document.querySelector('.pattern-group[data-dir="bullish"]');
  const bearGroup = document.querySelector('.pattern-group[data-dir="bearish"]');

  const update = () => {
    const lockDir = lockedPatternsDir();
    const radios = document.querySelectorAll('input[name="patternDir"]');
    let showBull, showBear;
    if (lockDir === 'bullish') { showBull = true; showBear = false; }
    else if (lockDir === 'bearish') { showBull = false; showBear = true; }
    else if (lockDir === 'both') { showBull = true; showBear = true; }
    else {
      const val = radios.length ? (document.querySelector('input[name="patternDir"]:checked')?.value || 'bullish') : 'bullish';
      showBull = val === 'bullish';
      showBear = val === 'bearish';
    }
    // 锁定单向时：方向单选禁用并同步到锁定方向（不可切到相反方向）
    const forced = lockDir === 'bullish' || lockDir === 'bearish';
    radios.forEach((r) => {
      r.disabled = forced;
      if (forced) r.checked = (r.value === lockDir);
    });
    bullGroup && bullGroup.classList.toggle('hidden-group', !showBull);
    bearGroup && bearGroup.classList.toggle('hidden-group', !showBear);
    // 清空隐藏组的勾选（锁定项除外，避免丢失锁定选择）
    if (!showBear) bearGroup && bearGroup.querySelectorAll('.pat-main input').forEach((cb) => { if (!cb.disabled) cb.checked = false; });
    if (!showBull) bullGroup && bullGroup.querySelectorAll('.pat-main input').forEach((cb) => { if (!cb.disabled) cb.checked = false; });
    // 隐藏组被清空勾选 → 其验证子选项同步清空并置灰
    syncAllVerify();
  };
  _updateDirectionExclusion = update;
  document.querySelectorAll('input[name="patternDir"]').forEach((r) => r.addEventListener('change', update));
  update();   // 初始化即应用一次互斥（默认「看涨」隐藏看跌组）
}

function setAllPatterns(checked) {
  // 单选模式下只操作「当前显示方向组」的形态（隐藏组不参与）；锁定（disabled）项跳过，保持不可修改
  document.querySelectorAll('#patternList .pattern-group:not(.hidden-group) .pat-main input[type=checkbox]').forEach((cb) => { if (!cb.disabled) cb.checked = checked; });
  syncAllVerify();   // 批量勾选/清空后统一刷新验证项（未勾选形态的验证自动清空+置灰）
}

function toggleGroup(direction) {
  const gw = document.querySelector(`.pattern-group[data-dir="${direction}"]`);
  if (!gw) return;
  const cbs = [...gw.querySelectorAll('.pat-main input[type=checkbox]')].filter((cb) => !cb.disabled);
  if (!cbs.length) return;
  const allChecked = cbs.every((cb) => cb.checked);
  cbs.forEach((cb) => { cb.checked = !allChecked; });   // 全选→清空，否则→全选
  syncAllVerify();   // 分组批量切换后统一刷新验证项（未勾选形态的验证自动清空+置灰）
}

// ===================== 文件导入 =====================
async function onImportFile(e) {
  const file = e.target.files[0];
  if (!file) return;
  const text = await file.text();
  document.getElementById('importBtn').textContent = '解析中…';
  try {
    const r = await fetch(API.import, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text }),
    });
    const data = await r.json();
    const newCodes = data.valid_codes || [];
    const newNames = data.names || {};
    // 替换 / 合并当前筛选范围
    const mode = document.querySelector('input[name="uploadMode"]:checked')?.value || 'replace';
    if (mode === 'merge' && state.customCodes.length) {
      const merged = [...state.customCodes];
      const seen = new Set(merged);
      for (const c of newCodes) {
        if (!seen.has(c)) { merged.push(c); seen.add(c); }
      }
      state.customCodes = merged;
      state.importNames = { ...state.importNames, ...newNames };
    } else {
      state.customCodes = newCodes;
      state.importNames = newNames;
    }
    showImportResult(data, file.name, mode, newCodes.length);
    // 上传后仅在结果栏展示已上传股票列表（代码+名称两列），不自动筛选
    renderUploadedList();
  } catch (err) {
    console.error(err);
    alert('导入失败');
  } finally {
    document.getElementById('importBtn').textContent = '📄 选择股票列表文件';
    e.target.value = '';
  }
}

// 结果栏展示已上传的股票列表（仅「代码」「股票名」两列）
function renderUploadedList() {
  const codes = state.customCodes || [];
  const names = state.importNames || {};
  const table = document.getElementById('resultTable');
  const empty = document.getElementById('emptyState');
  const tbody = document.getElementById('resultBody');

  // 清空筛选结果状态，切换为「上传列表」视图
  state.results = [];
  state.scanStats = null;
  state.lastParams = null;
  state.viewingHistory = null;
  document.getElementById('stats').textContent =
    `📁 已上传 ${codes.length} 只股票（仅展示列表，请设置条件后点击「开始筛选」）`;

  // 上传列表视图：只显示「代码」「股票名」两列
  setTableColumns('upload');

  if (!codes.length) {
    empty.classList.remove('hidden');
    table.classList.add('hidden');
    updateResultButtons();
    return;
  }
  empty.classList.add('hidden');
  table.classList.remove('hidden');
  tbody.innerHTML = codes.map((c) => `
    <tr data-code="${c}">
      <td class="cell-code">${c}</td>
      <td>${names[c] || '—'}</td>
    </tr>`).join('');
  updateResultButtons();
}

// 切换结果表列显示：full=完整列，upload=仅「代码」「股票名」两列
function setTableColumns(mode) {
  document.querySelectorAll('#resultTable thead th[data-key]').forEach((th) => {
    const isKey = th.dataset.key === 'code' || th.dataset.key === 'name';
    th.classList.toggle('hidden', mode === 'upload' && !isKey);
  });
  // 「删除」列：上传模式也隐藏（那里展示的是上传的代码列表，不是筛选结果）
  const thDel = document.getElementById('thDel');
  if (thDel) thDel.classList.toggle('hidden', mode === 'upload');
}

function showImportResult(data, fname, mode, addedCount) {
  const box = document.getElementById('importResult');
  box.classList.remove('hidden');
  const dist = Object.entries(data.market_dist || {})
    .map(([k, v]) => `${marketZh(k)} ${v}`).join(' · ');
  const bad = (data.invalid_entries || []).join('、');
  const modeText = mode === 'merge' ? `已合并 ${addedCount} 个（当前共 ${state.customCodes.length} 个）` : `已替换（共 ${state.customCodes.length} 个）`;
  box.innerHTML = `
    <div>文件「${fname}」：成功 <span class="ok">${data.valid_count}</span> 个，
      失败 <span class="bad">${data.invalid_count}</span> 个</div>
    ${dist ? `<div class="detail">分布：${dist}</div>` : ''}
    ${bad ? `<div class="detail">无效项：${bad}${data.invalid_count > 50 ? '…' : ''}</div>` : ''}
    <div class="detail" style="color:var(--accent)">${modeText}，结果栏已展示上传列表，请设置筛选条件后点击「开始筛选」</div>`;
}

function clearImport() {
  state.customCodes = [];
  state.importNames = {};
  document.getElementById('importResult').classList.add('hidden');
}

// ===================== 收集参数 =====================
function collectPatternParams() {
  // 收集参数化形态（如十字星数量）的 N 参数，未勾选形态或非法值不纳入
  const out = {};
  document.querySelectorAll('#patternList .pat-n[data-key]').forEach((inp) => {
    const key = inp.dataset.key;
    const mainCb = document.querySelector(`#patternList .pat-main input[data-key="${key}"]`);
    if (mainCb && !mainCb.checked) return;   // 未勾选该形态则跳过
    let v = parseInt(inp.value, 10);
    const lo = parseInt(inp.min, 10);
    const hi = parseInt(inp.max, 10);
    if (isNaN(v)) v = isNaN(lo) ? 1 : lo;    // 输入为空时回落到下界（默认值）
    if (!isNaN(lo)) v = Math.max(lo, v);
    if (!isNaN(hi)) v = Math.min(hi, v);
    out[key] = { N: v };
  });
  return Object.keys(out).length ? out : null;
}

function collectParams() {
  const timeframes = [...document.querySelectorAll('#timeframeChips .chip.active')].map((c) => c.dataset.key);
  const markets = [...document.querySelectorAll('#marketChips .chip.active')].map((c) => c.dataset.key);
  const patterns = [...document.querySelectorAll('#patternList .pat-main input:checked')].map((cb) => cb.dataset.key);
  // 验证项需同时满足：未被置灰（或属历史锁定项）+ 所属形态处于勾选状态
  const verifyPatterns = [...document.querySelectorAll('#patternList .verify-on:checked')]
    .filter((cb) => {
      const item = cb.closest('.pattern-item');
      if (item && item.classList.contains('locked')) return true;  // 历史锁定项：沿用其记录的验证值
      if (cb.disabled) return false;                               // 置灰项一律不提交
      const main = document.querySelector(`#patternList .pat-main input[data-key="${cb.dataset.key}"]`);
      return !!main && main.checked;
    })
    .map((cb) => cb.dataset.key);

  const num = (id) => { const v = document.getElementById(id).value; return v === '' ? null : parseFloat(v); };

  const params = {
    timeframes: timeframes.length ? timeframes : ['daily'],
    markets: markets.length ? markets : null,       // 空 = 不限
    patterns: patterns.length ? patterns : null,
    verify_patterns: verifyPatterns.length ? verifyPatterns : null,   // 需要验证的形态
    above_ma250: document.getElementById('aboveMa250').checked,
    sync: false,   // 「同步服务器数据」选项已移除，筛选仅基于本地缓存（服务器同步由「数据来源→服务器」连接触发）
    // 筛选使用的 K 线数据源：与「数据来源 → 数据服务器」下拉共用。
    // 只影响「本地缓存里没有、需要现拉」的股票；缓存命中的股票直接读本地文件，与源无关。
    source: (() => {
      const sel = document.getElementById('serverPreset');
      if (!sel) return null;
      const cur = ((state.meta && state.meta.server_presets) || []).find((p) => p.key === sel.value);
      return (cur && cur.kind === 'custom') ? null : sel.value;   // 自定义服务器需填地址，筛选暂不启用
    })(),
    limit_up_count_min: num('limitUpCountMin'),
    volume_min: num('volumeMin'),
    price_min: num('priceMin'),
    price_max: num('priceMax'),
    change_min: num('changeMin'),
    change_max: num('changeMax'),
    market_cap_min: num('marketCapMin'),
    market_cap_max: num('marketCapMax'),
    float_mcap_min: num('floatMcapMin'),
    float_mcap_max: num('floatMcapMax'),
    exclude_st: document.getElementById('excludeSt').checked,
    exclude_dt_today: document.getElementById('excludeDtToday').checked,
    // 参数化形态的运行时参数（如十字星数量），未设置则为 null
    pattern_params: collectPatternParams(),
    // 股票池优先级：历史结果池（二次筛选限定范围）> 上传文件池 > 全市场（null）
    custom_codes: (state.historyPool && state.historyPool.length)
      ? state.historyPool
      : ((state.dataSource === 'upload' && state.customCodes.length) ? state.customCodes : null),
    sort_by: state.sortKey,
  };
  return params;
}

// ===================== 扫描 =====================
function setScanning(scanning) {
  state.scanning = scanning;
  const sidebar = document.querySelector('.sidebar');
  sidebar.classList.toggle('scanning', scanning);
  // 筛选期间禁用结果栏交互，结束后恢复
  const content = document.querySelector('.content');
  if (content) content.classList.toggle('scanning', scanning);
  document.getElementById('scanBtn').classList.toggle('hidden', scanning);
  document.getElementById('stopBtn').classList.toggle('hidden', !scanning);
}

function formatDuration(sec) {
  sec = Math.max(0, Math.round(sec));
  if (sec < 60) return `${sec} 秒`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return s ? `${m} 分 ${s} 秒` : `${m} 分钟`;
}

function formatMs(ms) {
  if (ms == null) return '';
  if (ms < 1000) return `${ms} 毫秒`;
  if (ms < 60000) return `${(ms / 1000).toFixed(2)} 秒（${ms} 毫秒）`;
  return `${formatDuration(ms / 1000)}（${ms} 毫秒）`;
}

async function startScan(params) {
  // 仅当传入的是带 timeframes 数组的有效参数对象时复用，否则从界面重新收集
  // （防御：点击事件监听若误传 Event 对象，也会回退到 collectParams）
  const p = (params && Array.isArray(params.timeframes)) ? params : collectParams();
  if (!p.timeframes || !p.timeframes.length) { alert('请至少选择一个时间级别'); return; }
  if (!p.patterns || !p.patterns.length) { alert('请至少选择一个蜡烛图形态'); return; }
  if (state.scanning) return;   // 防止重复提交

  setScanning(true);
  state.scanStartTime = Date.now();
  state.lastParams = p;   // 记录本次参数，供「重新加载」复用
  // 记录本次扫描的输入股票池：二次筛选沿用同一范围（null=全市场）
  state.historyPool = (Array.isArray(p.custom_codes) && p.custom_codes.length) ? p.custom_codes : null;
  // 扫描开始时清空结果区，避免上一份结果（含历史视图「返回」按钮）残留误导；
  // 扫描完成后由 finishScan → renderResults 重新渲染结果与分页
  state.results = [];
  state.scanStats = null;
  state.scanElapsedMs = null;
  state.viewingHistory = null;
  document.getElementById('stats').textContent = '⏳ 扫描中…';
  document.getElementById('pageInfo').textContent = '—';
  document.getElementById('pageNumbers').innerHTML = '';
  document.getElementById('prevPage').disabled = true;
  document.getElementById('nextPage').disabled = true;
  const emptyState = document.getElementById('emptyState');
  const resultTable = document.getElementById('resultTable');
  if (emptyState && resultTable) {
    emptyState.classList.remove('hidden');
    resultTable.classList.add('hidden');
    document.getElementById('resultBody').innerHTML = '';
  }
  showProgress(true, 0, '提交任务…');

  try {
    const r = await fetch(API.scan, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(p),
    });
    const data = await r.json();
    state.jobId = data.job_id;
    pollStatus();
  } catch (e) {
    console.error(e);
    setScanning(false);
    showProgress(false);
    alert('提交筛选任务失败');
  }
}

function stopScan() {
  if (!state.jobId) return;
  document.getElementById('stopBtn').disabled = true;
  document.getElementById('stopBtn').textContent = '停止中…';
  fetch(API.scanCancel(state.jobId), { method: 'POST' }).catch(() => {});
}

function pollStatus() {
  state.pollTimer = setInterval(async () => {
    try {
      const r = await fetch(API.scanStatus(state.jobId));
      const s = await r.json();
      // 进度 + 预估剩余时间
      let eta = '';
      if (s.progress > 0 && state.scanStartTime) {
        const elapsed = (Date.now() - state.scanStartTime) / 1000;
        const remaining = elapsed / s.progress * (100 - s.progress);
        eta = ` · 预计剩余 ${formatDuration(remaining)}`;
      }
      showProgress(true, s.progress, s.message + eta);

      if (s.status === 'done') {
        clearInterval(state.pollTimer);
        state.results = s.result.results || [];
        state.scanStats = s.result.stats || null;
        state.page = 1;
        finishScan(s.result);
      } else if (s.status === 'error') {
        clearInterval(state.pollTimer);
        finishScan(null, s.error || s.message, s.errlog);
      } else if (s.status === 'cancelled') {
        clearInterval(state.pollTimer);
        finishScan(null, '已停止筛选');
      }
    } catch (e) {
      clearInterval(state.pollTimer);
      finishScan(null, '轮询失败');
    }
  }, 800);
}

function finishScan(result, error, errlog) {
  setScanning(false);
  document.getElementById('stopBtn').disabled = false;
  document.getElementById('stopBtn').textContent = '⏹ 停止筛选';
  showProgress(false);
  if (error) {
    let msg = error;
    if (errlog) msg += `\n\n错误日志已保存：\n${errlog}`;
    alert(msg);
    return;
  }
  // 先记录耗时，再渲染结果：renderStats 内部一次性生成统计 + 耗时 + 「返回」按钮并绑定事件，
  // 避免在此处二次重写 innerHTML 导致「返回」按钮的事件监听器丢失（点击无反应）
  state.scanElapsedMs = (result && result.elapsed_ms != null) ? result.elapsed_ms : null;
  renderResults();
  state.viewingHistory = null;
  updateResultButtons();
  // 筛选完成后刷新同步时间与历史结果栏，并确保切回筛选结果视图（分页栏可见）
  initSyncStatus();
  loadHistory();
  switchTab('screener');
}

function showProgress(show, pct, text) {
  // 侧边栏进度条
  document.getElementById('progressWrap').classList.toggle('hidden', !show);
  document.getElementById('progressFill').style.width = (pct || 0) + '%';
  document.getElementById('progressText').textContent = text || '';
  // 结果区顶部醒目进度横幅
  const banner = document.getElementById('scanBanner');
  if (banner) {
    banner.classList.toggle('hidden', !show);
    document.getElementById('scanBannerFill').style.width = (pct || 0) + '%';
    document.getElementById('scanBannerPct').textContent = (pct || 0) + '%';
    document.getElementById('scanBannerMsg').textContent = text || '';
  }
}

// 用最近一次成功的参数重新执行筛选（主动刷新数据）
function reloadScan() {
  if (!state.lastParams) return;
  startScan(state.lastParams);
}

// 清空当前结果，回到「暂无结果」空状态（从历史视图返回）
function clearResult() {
  state.results = [];
  state.scanStats = null;
  state.viewingHistory = null;
  state.historyPool = null;    // 离开历史视图 → 二次筛选池清除，回到全市场
  state.page = 1;
  unlockAllParams();           // 先解除历史锁定
  resetFilterParams();         // 再把筛选条件恢复默认（全选级别/板块、清空形态与数值）
  setDataSourceVisible(true);  // 离开历史视图，恢复显示「数据来源」选择项
  document.querySelectorAll('.history-item.selected').forEach((el) => el.classList.remove('selected'));
  renderResults();
  updateResultButtons();
}

// 显示/隐藏「数据来源」面板（历史数据视图下隐藏，避免误操作）
function setDataSourceVisible(visible) {
  const panel = document.getElementById('dataSourcePanel');
  if (panel) panel.classList.toggle('hidden', !visible);
}

// 统一更新结果区按钮可用状态
function updateResultButtons() {
  const has = state.results.length > 0;
  document.getElementById('clearResultBtn').disabled = !has;
  document.getElementById('reloadBtn').disabled = !state.lastParams;
  document.getElementById('exportBtn').disabled = !has;
  document.getElementById('exportEbkBtn').disabled = !has;
  document.getElementById('reportBtn').disabled = !has;
}

// 恢复最近一次成功结果（页面加载 / 切回时快速显示，无需重新计算）
async function restoreCachedResult() {
  try {
    const r = await fetch(API.scanLast);
    const d = await r.json();
    if (d.has_result && d.result) {
      state.results = d.result.results || [];
      state.scanStats = d.result.stats || null;
      state.lastParams = d.params || null;
      state.viewingHistory = null;
      renderResults();
      updateResultButtons();
    }
  } catch (e) { /* 忽略：无缓存或服务未就绪 */ }
}

// ===================== 数据同步状态 & 历史筛选结果 =====================
async function initSyncStatus() {
  // 「同步服务器数据」选项已移除，上次同步时间改由数据来源面板展示
  refreshLocalStatus();
}

// 刷新页面时，若后端仍有同步任务在跑，恢复进度条并继续轮询
// （否则按 F5 后同步进度会消失，用户不知道同步还在进行）
async function resumeSyncIfActive() {
  try {
    const s = await (await fetchTimeout(API.syncStatus, {}, 15000)).json();
    const p = (s && s.progress) || {};
    if (!p.active) return;
    state.serverSyncing = true;
    setSyncControls(true);
    // 进度条 #serverProgress 在 #srcServer 面板内，而该面板仅在数据来源=「服务器」时显示。
    // 刷新后 dataSource 回到默认 local，面板被 hidden → 光去掉 progress 的 hidden 也看不见。
    // 这里把数据来源切到「服务器」并显示服务器面板（不走 onDataSourceChange，避免清空结果状态）。
    const dsSel = document.getElementById('dataSource');
    if (dsSel && dsSel.value !== 'server') {
      dsSel.value = 'server';
      state.dataSource = 'server';
    }
    const localPanel = document.getElementById('srcLocal');
    const uploadPanel = document.getElementById('srcUpload');
    const serverPanel = document.getElementById('srcServer');
    if (localPanel) localPanel.classList.add('hidden');
    if (uploadPanel) uploadPanel.classList.add('hidden');
    if (serverPanel) serverPanel.classList.remove('hidden');
    const statusEl = document.getElementById('serverStatus');
    const progressEl = document.getElementById('serverProgress');
    const progressFill = document.getElementById('serverProgressFill');
    const progressText = document.getElementById('serverProgressText');
    statusEl.textContent = '同步中…';
    statusEl.className = 'src-status';
    progressEl.classList.remove('hidden');
    if (p.total > 0 && p.done >= 0) {
      progressFill.style.width = Math.min(100, Math.round((p.done / p.total) * 100)) + '%';
      progressText.textContent = `同步中 ${Math.round((p.done / p.total) * 100)}%（${p.done}/${p.total}）${p.msg ? ' · ' + p.msg : ''}`;
    }
    try {
      await pollSyncProgress(statusEl, progressFill, progressText);
    } finally {
      state.serverSyncing = false;
      setSyncControls(false);
      progressEl.classList.add('hidden');
    }
  } catch (e) { /* 忽略，不影响页面初始化 */ }
}

// ===================== 数据来源选择器（本地 / 服务器 / 上传） =====================
function initDataSource() {
  refreshLocalStatus();   // 刷新上次同步时间 + 缓存空检测
  renderServerPresets();  // 渲染「数据服务器」下拉（来源/场景说明）
}

function renderServerPresets() {
  const sel = document.getElementById('serverPreset');
  const presets = (state.meta && state.meta.server_presets) || [];
  if (!sel || !presets.length) return;
  sel.innerHTML = presets.map((p) => `<option value="${p.key}">${p.zh}</option>`).join('');
  const def = (state.meta && state.meta.default_server_preset) || (presets[0] && presets[0].key);
  sel.value = def || presets[0].key;
  sel.addEventListener('change', onServerPresetChange);
  onServerPresetChange();   // 立即刷新说明与自定义地址行
}

function onServerPresetChange() {
  const sel = document.getElementById('serverPreset');
  const presets = (state.meta && state.meta.server_presets) || [];
  const cur = presets.find((p) => p.key === sel.value);
  const descEl = document.getElementById('serverPresetDesc');
  const addrRow = document.getElementById('serverAddrRow');
  if (descEl) descEl.textContent = cur
    ? `来源：${cur.source}。${cur.desc}此选择同时作用于筛选：本地缓存缺失的 K 线按此源补拉。`
    : '';
  if (addrRow) addrRow.classList.toggle('hidden', !(cur && cur.kind === 'custom'));
}

async function refreshLocalStatus() {
  try {
    const r = await fetch(API.syncStatus);
    const d = await r.json();
    const el = document.getElementById('srcSyncTime');
    if (el) {
      const files = d.cache_files ?? 0;
      const dataDate = d.data_date || '';
      // 数据最新交易日 vs 今天：差 1 个交易日以上 → 提醒可能需要更新
      let dateTxt = dataDate ? dataDate : '未知';
      if (dataDate) {
        const today = new Date();
        const ymd = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
        if (dataDate < ymd) {
          // 只对工作日提醒（周末数据本来就停在周五）
          const dow = today.getDay();
          if (dow !== 0 && dow !== 6) dateTxt = `<span class="stale-date">${dataDate}</span>`;
        }
      }
      el.innerHTML = `数据更新于：<b>${dateTxt}</b> · 上次同步：${d.last_sync || '尚未同步'} · 本地缓存 ${files} 个文件`;
    }
    // 本地缓存为空 → 「本地数据」选项置灰禁用
    const localOpt = document.querySelector('#dataSource option[value="local"]');
    if (localOpt) localOpt.disabled = !(d.cache_files > 0);
  } catch (e) { /* 忽略 */ }
}

function onDataSourceChange() {
  const val = document.getElementById('dataSource').value;
  state.dataSource = val;
  document.getElementById('srcLocal').classList.toggle('hidden', val !== 'local');
  document.getElementById('srcServer').classList.toggle('hidden', val !== 'server');
  document.getElementById('srcUpload').classList.toggle('hidden', val !== 'upload');
  // 切换到「本地数据/服务器」时必须清空上传的股票池与结果状态：
  // 确保后续筛选基于完整数据集从零开始，绝不沿用或叠加上传文件的筛选范围/结果
  if (val !== 'upload') {
    if ((state.customCodes || []).length) {
      state.customCodes = [];
      state.importNames = {};
    }
    state.results = [];
    state.scanStats = null;
    state.lastParams = null;
    state.viewingHistory = null;
    state.historyPool = null;   // 切换数据来源 → 清除历史二次筛选池
    document.getElementById('stats').textContent = '尚未扫描';
    setTableColumns('full');
    const table = document.getElementById('resultTable');
    const empty = document.getElementById('emptyState');
    if (table && empty) {
      empty.classList.remove('hidden');
      table.classList.add('hidden');
      document.getElementById('resultBody').innerHTML = '';
    }
    updateResultButtons();
  }
}

/**
 * 同步期间锁定/恢复相关控件：
 *  - 锁定：禁止「开始筛选」；禁止「数据来源」「数据服务器」下拉与自定义地址输入；
 *           禁止「连接」按钮与「同步级别」复选框；显示「⏹ 中断」按钮。
 *  - 恢复：全部还原为可操作，隐藏中断按钮。
 */
function setSyncControls(locking) {
  const ids = ['scanBtn', 'dataSource', 'serverPreset', 'serverAddr',
               'syncLvDaily', 'syncLvWeekly', 'syncLvMonthly'];
  for (const id of ids) {
    const el = document.getElementById(id);
    if (el) el.disabled = locking;
  }
  // 「同步级别」的 label 加禁用类（不依赖 :has()，兼容性好）
  document.querySelectorAll('.sync-lv').forEach((lb) => {
    lb.classList.toggle('is-disabled', locking);
  });
  const cancelBtn = document.getElementById('serverCancel');
  if (cancelBtn) {
    cancelBtn.classList.toggle('hidden', !locking);
    if (!locking) { cancelBtn.disabled = false; cancelBtn.textContent = '⏹ 中断'; }
  }
  const connectBtn = document.getElementById('serverConnect');
  if (connectBtn) connectBtn.disabled = locking;
}

async function onServerConnect() {
  if (state.serverSyncing) return;
  // 数据服务器：预设键名；自定义选项填了地址则提交地址（host:port）
  const preset = document.getElementById('serverPreset').value;
  const addr = document.getElementById('serverAddr').value.trim();
  const server = (preset === 'custom' && addr) ? addr : preset;
  state.serverSyncing = true;
  setSyncControls(true);   // 锁定「开始筛选」+ 来源/服务器下拉，显示中断按钮
  const statusEl = document.getElementById('serverStatus');
  const progressEl = document.getElementById('serverProgress');
  const progressFill = document.getElementById('serverProgressFill');
  const progressText = document.getElementById('serverProgressText');
  const btn = document.getElementById('serverConnect');
  statusEl.textContent = '连接中…';
  statusEl.className = 'src-status';
  progressEl.classList.remove('hidden');
  progressFill.style.width = '0%';
  progressText.textContent = '连接服务器…';
  btn.disabled = true;

  try {
    // 同步级别：默认日/周/月全选（界面「同步级别」勾选可配置）；
    // 一个都没勾选时回退到默认三级别，保证本地数据完整。
    const tfs = [];
    for (const [key, id] of [['daily', 'syncLvDaily'], ['weekly', 'syncLvWeekly'], ['monthly', 'syncLvMonthly']]) {
      const el = document.getElementById(id);
      if (el && el.checked) tfs.push(key);
    }
    const timeframes = tfs.length ? tfs : ['daily', 'weekly', 'monthly'];
    const r = await fetchTimeout(API.sync, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ server, timeframes }),
    }, 30000);
    const d = await r.json();
    if (d.error) {
      statusEl.textContent = `❌ 连接失败：${d.error}`;
      statusEl.className = 'src-status src-fail';
    } else {
      // 后端已改为后台同步：轮询 /api/sync/status 实时展示进度
      await pollSyncProgress(statusEl, progressFill, progressText);
    }
  } catch (e) {
    statusEl.textContent = e && e.name === 'AbortError' ? '❌ 连接超时，请检查网络' : '❌ 连接失败，请检查网络或稍后重试';
    statusEl.className = 'src-status src-fail';
  } finally {
    state.serverSyncing = false;
    setSyncControls(false);   // 恢复全部控件：筛选按钮可用、下拉可切换、隐藏中断按钮
    progressEl.classList.add('hidden');
  }
}

// 轮询同步进度（最长 10 分钟），完成后展示结果
async function pollSyncProgress(statusEl, progressFill, progressText) {
  for (let i = 0; i < 750; i++) {
    await new Promise((r) => setTimeout(r, 800));
    let s;
    try {
      s = await (await fetchTimeout(API.syncStatus, {}, 15000)).json();
    } catch (e) { continue; }
    const p = s.progress || {};
    if (p.total > 0 && p.done >= 0) {
      const pct = Math.min(100, Math.round((p.done / p.total) * 100));
      progressFill.style.width = pct + '%';
      progressText.textContent = `同步中 ${pct}%（${p.done}/${p.total}）${p.msg ? ' · ' + p.msg : ''}`;
    }
    if (!p.active) {
      if (p.error) {
        statusEl.textContent = `❌ 同步失败：${p.error}`;
        statusEl.className = 'src-status src-fail';
      } else if (p.cancelled) {
        statusEl.textContent = '⏹ 已中断同步，本地数据未更新';
        statusEl.className = 'src-status src-fail';
      } else {
        const { synced = 0, failed = 0, empty = 0 } = p;
        if (synced > 0) {
          statusEl.textContent = `✅ 同步完成：${synced} 项写入本地，请点击「开始筛选」`;
          statusEl.className = 'src-status src-ok';
        } else if (empty > 0) {
          statusEl.textContent = `⚠️ 同步完成，但 ${empty} 项未获取到数据（数据源无返回）。可切换「数据服务器」后重试`;
          statusEl.className = 'src-status src-fail';
        } else if (failed > 0) {
          statusEl.textContent = `⚠️ 同步完成：${failed} 项失败`;
          statusEl.className = 'src-status src-fail';
        } else {
          statusEl.textContent = 'ℹ️ 本地数据已是最新，无需更新';
          statusEl.className = 'src-status src-ok';
        }
      }
      // 同步完成后刷新同步时间，筛选由用户点击「开始筛选」触发
      await refreshLocalStatus();
      return;
    }
  }
  statusEl.textContent = '❌ 同步超时，请查看日志后重试';
  statusEl.className = 'src-status src-fail';
}

async function onServerCancel() {
  if (!state.serverSyncing) return;
  const cancelBtn = document.getElementById('serverCancel');
  if (cancelBtn) { cancelBtn.disabled = true; cancelBtn.textContent = '正在中断…'; }
  try {
    await fetch(API.cancelSync, { method: 'POST' });
  } catch (e) { /* 即使通知失败，同步接口也会因超时/网络自行结束 */ }
  // 不在此处复位状态：等待 onServerConnect 收到 cancelled 结果后统一恢复控件
}

async function loadHistory() {
  try {
    const r = await fetch(API.history);
    const d = await r.json();
    const list = d.history || [];
    const box = document.getElementById('historyList');
    const batchBox = document.getElementById('historyBatch');
    const checkAll = document.getElementById('historyCheckAll');

    if (!list.length) {
      box.innerHTML = '<span class="history-empty">暂无历史结果</span>';
      batchBox.style.display = 'none';
      checkAll.checked = false;
      return;
    }
    batchBox.style.display = 'flex';
    box.innerHTML = list.map((h) => {
      const tf = (h.timeframes || []).map(lvTf).join('/') || '—';
      const mk = (h.markets || []).map(marketZh).join('/') || '全部市场';
      const cost = h.elapsed_ms != null ? `<span class="hi-cost">⏱ ${formatMs(h.elapsed_ms)}</span>` : '';
      const selected = (state.viewingHistory && state.viewingHistory.id === h.id) ? ' selected' : '';
      return `<div class="history-item${selected}" data-id="${h.id}" title="点击加载该结果">
        <input type="checkbox" class="hi-check" data-id="${h.id}">
        <span class="hi-time">${h.ts}</span>
        <span class="hi-meta">${tf} · ${mk} · 命中 <b>${h.matched_rows}</b> 条</span>
        ${cost}
        <span class="hi-del" data-del="${h.id}" title="删除">✕</span>
      </div>`;
    }).join('');

    // 点击加载历史结果（点 checkbox 或删除按钮时不触发）
    box.querySelectorAll('.history-item').forEach((el) => {
      el.addEventListener('click', (e) => {
        if (e.target.classList.contains('hi-check') || e.target.dataset.del) return;
        loadHistoryItem(el.dataset.id);
      });
    });
    // 单条删除（先确认再删）
    box.querySelectorAll('.hi-del').forEach((el) => {
      el.addEventListener('click', async (e) => {
        e.stopPropagation();
        if (!confirm('确定要删除该记录吗？')) return;
        const r = await fetch(API.historyItem(el.dataset.del), { method: 'DELETE' });
        const d = await r.json().catch(() => ({}));
        if (d.deleted === false) { alert('删除失败，请重试'); }
        resetIfDeletedViewing([el.dataset.del]);   // 删除当前查看的记录则清空结果区
        loadHistory();
      });
    });
    // 全选
    checkAll.onchange = () => {
      box.querySelectorAll('.hi-check').forEach((cb) => { cb.checked = checkAll.checked; });
    };
    // 批量删除（先确认再删）
    document.getElementById('historyBatchDel').onclick = async () => {
      const ids = [...box.querySelectorAll('.hi-check:checked')].map((cb) => cb.dataset.id);
      if (!ids.length) { alert('请先勾选要删除的记录'); return; }
      if (!confirm(`确定要删除选中的 ${ids.length} 条记录吗？`)) return;
      const r = await fetch(API.history + '/batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids }),
      });
      const d = await r.json().catch(() => ({}));
      if (d.deleted !== ids.length) { alert(`删除完成：${d.deleted}/${ids.length} 条`); }
      checkAll.checked = false;
      resetIfDeletedViewing(ids);   // 批量删除含当前查看记录则清空结果区
      loadHistory();
    };
  } catch (e) { /* 忽略 */ }
}

// 删除历史记录后，若删除了当前正在查看的记录，则清空结果区并恢复初始状态
function resetIfDeletedViewing(ids) {
  if (state.viewingHistory && ids.includes(state.viewingHistory.id)) {
    clearResult();
  }
}

async function loadHistoryItem(id) {
  try {
    const r = await fetch(API.historyItem(id));
    const d = await r.json();
    if (d.error) { alert(d.error); return; }
    state.results = d.results || [];
    state.scanStats = d.stats || null;
    state.lastParams = d.params || null;
    state.viewingHistory = { id, ts: d.ts };
    // 选中历史结果 → 二次筛选的股票池限定为这批股票的代码（去重）
    state.historyPool = [...new Set((d.results || []).map((r) => r.code).filter(Boolean))];
    state.page = 1;
    // 历史数据视图：隐藏「数据来源」选择项，避免误操作
    setDataSourceVisible(false);
    // 锁定该历史结果中已选中的形态（置灰 + 禁改），并按锁定方向做看涨/看跌互斥
    const hp = d.params || {};
    state.lockedPatterns = new Set(Array.isArray(hp.patterns) ? hp.patterns : []);
    state.lockedVerify = new Set(Array.isArray(hp.verify_patterns) ? hp.verify_patterns : []);
    state.lockedPatternParams = (hp.pattern_params && typeof hp.pattern_params === 'object') ? hp.pattern_params : {};
    applyPatternLock();
    lockAllParams(hp);   // 时间级别/板块/放量/价格/市值/年线/ST 一并回填并置灰
    // 高亮选中的历史记录项（标识当前操作对象）
    document.querySelectorAll('.history-item').forEach((el) => {
      el.classList.toggle('selected', el.dataset.id === id);
    });
    // 历史数据视图：加载结果展示（形态已按上方锁定，其余条件保持用户当前选择）
    renderResults();
    updateResultButtons();
    // 统计栏提示当前查看的是历史结果
    const statsEl = document.getElementById('stats');
    if (statsEl) {
      statsEl.innerHTML = `📜 已加载历史结果 <b>${d.ts || ''}</b> · 命中 <b>${state.results.length}</b> 条 · 二次筛选仅限这 <b>${state.historyPool.length}</b> 只股票　<a href="#" id="backToEmpty" style="color:var(--accent)">返回</a>`;
      document.getElementById('backToEmpty').addEventListener('click', (e) => { e.preventDefault(); clearResult(); });
    }
    // 切回形态筛选页（若当前在其它 Tab）
    switchTab('screener');
  } catch (e) {
    alert('加载历史结果失败');
  }
}


// ===================== 结果渲染（含分页/统计） =====================
// 市值格式化（亿元）：0/未知显示 —
function fmtCap(v) {
  const n = Number(v);
  return (isFinite(n) && n > 0) ? n.toFixed(0) + '亿' : '—';
}

function renderResults() {
  setTableColumns('full');   // 筛选结果视图：恢复完整表头列
  let list = [...state.results];
  if (state.resonanceOnly) list = list.filter((r) => r.resonance);

  // 排序（所有列通用）
  const SORT_FIELD = {
    code: (r) => r.code,
    name: (r) => r.name,
    market: (r) => r.market_zh || '',
    timeframe: (r) => r.timeframe,
    pattern: (r) => r.pattern_zh,
    strength: (r) => r.strength,
    latest_change_pct: (r) => r.latest_change_pct ?? 0,
    tf_change_pct: (r) => r.tf_change_pct ?? 0,
    month_change_pct: (r) => r.month_change_pct ?? 0,
    volume_ratio_prev: (r) => r.volume_ratio_prev ?? r.volume_ratio,
    close: (r) => r.close,
    market_cap: (r) => r.market_cap || 0,
    float_mcap: (r) => r.float_mcap || 0,
    ytd_change: (r) => r.ytd_change || 0,
    limit_1y: (r) => r.limit_1y || 0,
    resonance: (r) => (r.resonance ? 1 : 0),
  };
  const get = SORT_FIELD[state.sortKey] || SORT_FIELD.latest_change_pct;
  list.sort((a, b) => {
    const va = get(a), vb = get(b);
    if (typeof va === 'number' && typeof vb === 'number') {
      return state.sortDesc ? vb - va : va - vb;
    }
    const sa = String(va), sb = String(vb);
    return state.sortDesc ? sb.localeCompare(sa) : sa.localeCompare(sb);
  });

  // 当前排序后的完整列表（供 K 线详情侧栏、上一只/下一只保持同一顺序）
  state.sortedResults = list;

  // 按股票分组模式：同股多级别折叠为一行（级别聚合），点击展开各级别明细
  if (state.groupByStock) {
    renderGroupedResults(list, get);
    return;
  }

  // 更新表头排序箭头
  document.querySelectorAll('th.sortable').forEach((th) => {
    const arrow = th.querySelector('.sort-arrow');
    if (th.dataset.key === state.sortKey) {
      th.classList.add('sorted');
      if (arrow) arrow.textContent = state.sortDesc ? '▾' : '▴';
    } else {
      th.classList.remove('sorted');
      if (arrow) arrow.textContent = '';
    }
  });

  renderStats();

  // 分页
  const total = list.length;
  const totalPages = Math.max(1, Math.ceil(total / state.pageSize));
  if (state.page > totalPages) state.page = totalPages;
  const start = (state.page - 1) * state.pageSize;
  const pageList = list.slice(start, start + state.pageSize);

  const tbody = document.getElementById('resultBody');
  const emptyState = document.getElementById('emptyState');
  const table = document.getElementById('resultTable');
  if (!total) {
    // 空结果状态：显示「暂无结果」提示界面，隐藏表格
    emptyState.classList.remove('hidden');
    table.classList.add('hidden');
    tbody.innerHTML = '';
    updatePagination(0, 1, 1);
    return;
  }

  emptyState.classList.add('hidden');
  table.classList.remove('hidden');

  const delCell = state.viewingHistory
    ? `<td class="cell-del"><span class="row-del" title="从历史结果中删除">✕</span></td>`
    : '<td class="cell-del"></td>';
  tbody.innerHTML = pageList.map((r) => {
    const ytdCls = (r.ytd_change || 0) >= 0 ? 'num-up' : 'num-down';
    const ytd = r.ytd_change != null ? `${r.ytd_change >= 0 ? '+' : ''}${r.ytd_change}%` : '—';
    const resonanceTag = r.resonance
      ? `<span class="tag tag-resonance">共振·${r.resonance_levels.map(lvTf).join('/')}</span>`
      : '<span style="color:var(--text-faint)">—</span>';
    return `<tr data-code="${r.code}" data-tf="${r.timeframe}">
      <td class="cell-code">${r.code}</td>
      <td>${r.name}</td>
      <td><span class="tag tag-tf">${r.market_zh || '—'}</span></td>
      <td><span class="tag tag-tf">${r.timeframe_zh}</span></td>
      <td>${r.pattern_zh}</td>
      <td class="${(r.latest_change_pct ?? 0) >= 0 ? 'num-up' : 'num-down'}">${(r.latest_change_pct >= 0 ? '+' : '')}${(r.latest_change_pct ?? 0).toFixed(2)}%</td>
      <td class="${(r.tf_change_pct ?? 0) >= 0 ? 'num-up' : 'num-down'}">${(r.tf_change_pct >= 0 ? '+' : '')}${(r.tf_change_pct ?? 0).toFixed(2)}%</td>
      <td class="${(r.month_change_pct ?? 0) >= 0 ? 'num-up' : 'num-down'}">${(r.month_change_pct >= 0 ? '+' : '')}${(r.month_change_pct ?? 0).toFixed(2)}%</td>
      <td>${(r.volume_ratio_prev ?? r.volume_ratio)}×</td>
      <td>${r.close.toFixed(2)}</td>
      <td>${fmtCap(r.market_cap)}</td>
      <td>${fmtCap(r.float_mcap)}</td>
      <td class="${ytdCls}">${ytd}</td>
      <td>${r.limit_1y || 0}</td>
      <td>${resonanceTag}</td>
      ${delCell}
    </tr>`;
  }).join('');

  tbody.querySelectorAll('tr[data-code]').forEach((tr) => {
    tr.addEventListener('click', () => openKline(tr.dataset.code, tr.dataset.tf));
  });
  if (state.viewingHistory) bindRowDelete(tbody);

  updatePagination(total, state.page, totalPages);
}

// 历史结果里「删除某行」：调后端把该行从历史记录 JSON 移除，成功后从 state.results 去掉并重绘
async function deleteHistoryRows(rows) {
  if (!state.viewingHistory || !rows || !rows.length) return;
  const hid = state.viewingHistory.id;
  try {
    const r = await fetch(`/api/history/${encodeURIComponent(hid)}/rows`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rows }),
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) { alert(d.error || '删除失败，请重试'); return; }
    // 从内存结果里也移除（按 code+timeframe 匹配）
    const keys = new Set(rows.map((x) => `${x.code}|${x.timeframe}`));
    state.results = state.results.filter((x) => !keys.has(`${x.code}|${x.timeframe}`));
    // 同步二次筛选股票池 + 统计计数（供后续排序/分页重绘时显示正确数字）
    state.historyPool = [...new Set(state.results.map((x) => x.code).filter(Boolean))];
    if (state.scanStats) {
      state.scanStats.matched_rows = state.results.length;
      state.scanStats.matched_stocks = state.historyPool.length;
    }
    if (!state.results.length) { clearResult(); return; }
    renderResults();
    updateResultButtons();
    // 恢复「历史结果」提示行（renderResults 里 renderStats 可能已改写 #stats）
    const statsEl = document.getElementById('stats');
    if (statsEl) statsEl.innerHTML = `📜 已加载历史结果 <b>${state.viewingHistory.ts || ''}</b> · 命中 <b>${state.results.length}</b> 条 · 二次筛选仅限这 <b>${state.historyPool.length}</b> 只股票　<a href="#" id="backToEmpty" style="color:var(--accent)">返回</a>`;
    const back = document.getElementById('backToEmpty');
    if (back) back.addEventListener('click', (e) => { e.preventDefault(); clearResult(); });
    loadHistory();   // 刷新历史列表里的「命中 N 条」
  } catch (e) {
    alert('删除失败，请检查网络');
  }
}

// 给结果表里的 .row-del 按钮绑定删除（历史结果视图下）
function bindRowDelete(tbody) {
  tbody.querySelectorAll('.row-del').forEach((el) => {
    el.addEventListener('click', (e) => {
      e.stopPropagation();
      const tr = el.closest('tr');
      if (!tr) return;
      const code = tr.dataset.code || '';
      const tf = tr.dataset.tf || '';
      if (!confirm(`确定从历史结果中删除 ${code} ${tr.dataset.name || ''} 吗？`)) return;
      if (tr.classList.contains('group-head')) {
        // 分组汇总行：删该股票的所有级别结果行
        const rows = (state.results || [])
          .filter((x) => x.code === code)
          .map((x) => ({ code: x.code, timeframe: x.timeframe }));
        deleteHistoryRows(rows);
      } else {
        deleteHistoryRows([{ code, timeframe: tf }]);
      }
    });
  });
}

// 按股票分组渲染：同股多级别折叠为一行（级别/形态聚合），点击汇总行展开各级别明细
function renderGroupedResults(list, get) {
  // 更新表头排序箭头（与普通模式一致）
  document.querySelectorAll('th.sortable').forEach((th) => {
    const arrow = th.querySelector('.sort-arrow');
    if (th.dataset.key === state.sortKey) {
      th.classList.add('sorted');
      if (arrow) arrow.textContent = state.sortDesc ? '▾' : '▴';
    } else {
      th.classList.remove('sorted');
      if (arrow) arrow.textContent = '';
    }
  });
  renderStats();

  // 按 code 分组
  const groups = new Map();
  for (const r of list) {
    if (!groups.has(r.code)) groups.set(r.code, []);
    groups.get(r.code).push(r);
  }
  const groupArr = [...groups.values()];
  // 组排序：用组内「最强行」的值参与当前排序
  const bestOf = (rows) => rows.reduce((x, y) => ((y.latest_change_pct ?? 0) > (x.latest_change_pct ?? 0) ? y : x), rows[0]);
  groupArr.sort((a, b) => {
    const va = get(bestOf(a)), vb = get(bestOf(b));
    if (typeof va === 'number' && typeof vb === 'number') {
      return state.sortDesc ? vb - va : va - vb;
    }
    const sa = String(va), sb = String(vb);
    return state.sortDesc ? sb.localeCompare(sa) : sa.localeCompare(sb);
  });
  // 分组模式下的展示顺序 = 组的顺序 + 组内级别顺序，K 线侧栏按这个顺序排
  state.sortedResults = groupArr.flat();

  // 分页（按组数）
  const total = groupArr.length;
  const totalPages = Math.max(1, Math.ceil(total / state.pageSize));
  if (state.page > totalPages) state.page = totalPages;
  const start = (state.page - 1) * state.pageSize;
  const pageGroups = groupArr.slice(start, start + state.pageSize);

  const tbody = document.getElementById('resultBody');
  const emptyState = document.getElementById('emptyState');
  const table = document.getElementById('resultTable');
  if (!total) {
    emptyState.classList.remove('hidden');
    table.classList.add('hidden');
    tbody.innerHTML = '';
    updatePagination(0, 1, 1);
    return;
  }
  emptyState.classList.add('hidden');
  table.classList.remove('hidden');

  const TF_ORDER = { 日线: 0, 周线: 1, 月线: 2 };
  const fmtYtd = (v) => (v != null ? `${v >= 0 ? '+' : ''}${v}%` : '—');
  const ytdCls = (v) => ((v || 0) >= 0 ? 'num-up' : 'num-down');
  const resoTag = (r) => r.resonance
    ? '<span class="tag tag-resonance">共振</span>'
    : '<span style="color:var(--text-faint)">—</span>';

  const rowsHtml = pageGroups.map((rows) => {
    const best = bestOf(rows);
    const tfsZh = [...new Set(rows.map((r) => r.timeframe_zh))]
      .sort((a, b) => (TF_ORDER[a] ?? 9) - (TF_ORDER[b] ?? 9))
      .map((z) => z.replace('线', '')).join('');
    const patterns = [...new Set(rows.map((r) => r.pattern_zh).filter(Boolean))].join('、');
    const maxVol = Math.max(...rows.map((r) => (r.volume_ratio_prev ?? r.volume_ratio)));
    const delCell = state.viewingHistory
      ? '<td class="cell-del"><span class="row-del" title="从历史结果中删除该级别">✕</span></td>'
      : '<td class="cell-del"></td>';
    const delGroup = state.viewingHistory
      ? '<td class="cell-del"><span class="row-del" title="从历史结果中删除该股票全部级别">✕</span></td>'
      : '<td class="cell-del"></td>';
    // 明细行（默认隐藏）
    const detailRows = rows.map((r) => `
      <tr class="group-detail hidden" data-code="${r.code}" data-tf="${r.timeframe}" data-name="${r.name}" title="点击查看该级别K线">
        <td class="cell-code">${r.code}</td><td>${r.name}</td>
        <td><span class="tag tag-tf">${r.market_zh || '—'}</span></td>
        <td><span class="tag tag-tf">${r.timeframe_zh}</span></td>
        <td>${r.pattern_zh}</td><td class="${(r.latest_change_pct ?? 0) >= 0 ? 'num-up' : 'num-down'}">${(r.latest_change_pct >= 0 ? '+' : '')}${(r.latest_change_pct ?? 0).toFixed(2)}%</td><td class="${(r.tf_change_pct ?? 0) >= 0 ? 'num-up' : 'num-down'}">${(r.tf_change_pct >= 0 ? '+' : '')}${(r.tf_change_pct ?? 0).toFixed(2)}%</td><td class="${(r.month_change_pct ?? 0) >= 0 ? 'num-up' : 'num-down'}">${(r.month_change_pct >= 0 ? '+' : '')}${(r.month_change_pct ?? 0).toFixed(2)}%</td>
        <td>${(r.volume_ratio_prev ?? r.volume_ratio)}×</td><td>${r.close.toFixed(2)}</td>
        <td>${fmtCap(r.market_cap)}</td><td>${fmtCap(r.float_mcap)}</td>
        <td class="${ytdCls(r.ytd_change)}">${fmtYtd(r.ytd_change)}</td>
        <td>${r.limit_1y || 0}</td><td>${resoTag(r)}</td>
        ${delCell}
      </tr>`).join('');
    // 汇总行
    return `<tr class="group-head clickable" data-code="${best.code}" data-name="${best.name}" title="点击展开/收起该股各级别明细">
      <td class="cell-code">${best.code}</td><td>${best.name}</td>
      <td><span class="tag tag-tf">${best.market_zh || '—'}</span></td>
      <td><span class="tag tag-tf tag-group">${tfsZh}</span></td>
      <td>${patterns}</td><td class="${(best.latest_change_pct ?? 0) >= 0 ? 'num-up' : 'num-down'}">${(best.latest_change_pct >= 0 ? '+' : '')}${(best.latest_change_pct ?? 0).toFixed(2)}%</td><td class="${(best.tf_change_pct ?? 0) >= 0 ? 'num-up' : 'num-down'}">${(best.tf_change_pct >= 0 ? '+' : '')}${(best.tf_change_pct ?? 0).toFixed(2)}%</td><td class="${(best.month_change_pct ?? 0) >= 0 ? 'num-up' : 'num-down'}">${(best.month_change_pct >= 0 ? '+' : '')}${(best.month_change_pct ?? 0).toFixed(2)}%</td>
      <td>${maxVol}×</td><td>${best.close.toFixed(2)}</td>
      <td>${fmtCap(best.market_cap)}</td><td>${fmtCap(best.float_mcap)}</td>
      <td class="${ytdCls(best.ytd_change)}">${fmtYtd(best.ytd_change)}</td>
      <td>${best.limit_1y || 0}</td><td>${resoTag(best)}</td>
      ${delGroup}
    </tr>${detailRows}`;
  }).join('');

  tbody.innerHTML = rowsHtml;
  // 汇总行点击展开/收起明细
  tbody.querySelectorAll('tr.group-head').forEach((tr) => {
    tr.addEventListener('click', (e) => {
      e.stopPropagation();
      tr.classList.toggle('expanded');
      let sib = tr.nextElementSibling;
      while (sib && sib.classList.contains('group-detail')) {
        sib.classList.toggle('hidden');
        sib = sib.nextElementSibling;
      }
    });
  });
  // 明细行点击打开对应级别 K 线
  tbody.querySelectorAll('tr.group-detail[data-code]').forEach((tr) => {
    tr.addEventListener('click', (e) => {
      e.stopPropagation();
      openKline(tr.dataset.code, tr.dataset.tf);
    });
  });
  if (state.viewingHistory) bindRowDelete(tbody);
  updatePagination(total, state.page, totalPages);
}

function renderStats() {
  const st = state.scanStats;
  if (!st) { document.getElementById('stats').innerHTML = '尚未扫描'; return; }
  const upCount = state.results.filter((r) => r.direction === 'bullish').length;
  const downCount = state.results.filter((r) => r.direction === 'bearish').length;
  const resonanceCount = state.results.filter((r) => r.resonance).length;

  const dist = Object.entries(st.market_dist || {})
    .map(([k, v]) => `${marketZh(k)}${v}`).join(' · ');

  let html = `总样本 <b>${st.total_samples}</b> 只 · 符合条件 <b>${st.matched_rows}</b> 条（<b>${st.matched_stocks}</b> 只）`;
  if (st.ma250_above != null) html += ` · 年线上 <b style="color:${C_DOWN}">${st.ma250_above}</b> 只`;
  html += ` · 看涨 ${upCount} / 看跌 ${downCount} · 共振 <b style="color:${C_RESONANCE}">${resonanceCount}</b>`;
  // 本次筛选总耗时（精确到毫秒）
  if (state.scanElapsedMs != null) html += `　·　⏱ 耗时 <b>${formatMs(state.scanElapsedMs)}</b>`;
  // 样本分布放入 title 悬浮提示（单行显示，避免长文本撑高统计栏把分页栏挤出视口）
  const title = dist ? `样本分布：${dist}` : '';
  // 筛选结果视图也提供「返回」按钮（与历史结果视图一致，无箭头），点击清空结果回到空态
  const backLink = `<a href="#" id="backToEmpty" style="color:var(--accent);margin-left:12px">返回</a>`;
  document.getElementById('stats').innerHTML = `<span${title ? ` title="${title}"` : ''}>${html}</span>${backLink}`;
  document.getElementById('backToEmpty').addEventListener('click', (e) => { e.preventDefault(); clearResult(); });
}

function updatePagination(total, page, totalPages) {
  // 分组模式下 total 是「股票只数」（同股多级别折叠成一行），不是信号条数，
  // 直接写「共 N 条」会让人误以为可以按级别相加 —— 明确标出单位与原始条数
  const grouped = state.groupByStock;
  const label = grouped
    ? `共 ${total} 只（${(state.results || []).length} 条信号）`
    : `共 ${total} 条`;
  document.getElementById('pageInfo').textContent = `${label} · 第 ${page}/${totalPages} 页`;
  document.getElementById('prevPage').disabled = page <= 1;
  document.getElementById('nextPage').disabled = page >= totalPages;
  // 数字页码导航（含省略号）
  const nav = document.getElementById('pageNumbers');
  if (!nav) return;
  nav.innerHTML = buildPageNav(page, totalPages);
  nav.querySelectorAll('.page-btn').forEach((b) => {
    b.addEventListener('click', () => {
      state.page = parseInt(b.dataset.page, 10);
      renderResults();
    });
  });
}

// 生成页码按钮（1 … 当前页附近 … 末页）
function buildPageNav(page, totalPages) {
  if (totalPages <= 1) return '';
  const pages = [];
  const push = (p) => { if (p >= 1 && p <= totalPages && !pages.includes(p)) pages.push(p); };
  push(1);
  push(totalPages);
  for (let p = page - 2; p <= page + 2; p++) push(p);
  pages.sort((a, b) => a - b);
  let html = '';
  let prev = 0;
  for (const p of pages) {
    if (prev && p - prev > 1) html += '<span class="page-ellipsis">…</span>';
    html += `<button class="page-btn ${p === page ? 'active' : ''}" data-page="${p}">${p}</button>`;
    prev = p;
  }
  return html;
}

function marketZh(k) {
  const m = (state.meta?.markets || []).find((x) => x.key === k);
  return m ? m.zh : k;
}

function lvTf(k) {
  const m = { daily: '日', weekly: '周', monthly: '月' };
  return m[k] || k;
}

// ===================== 形态引擎自检 =====================
async function runSelftest() {
  document.getElementById('selftestBtn').textContent = '自检中…';
  try {
    const r = await fetch(API.selftest);
    const d = await r.json();
    renderSelftest(d);
  } catch (e) {
    console.error(e);
    alert('自检失败');
  } finally {
    document.getElementById('selftestBtn').textContent = '🧪 形态引擎自检';
  }
}

function renderSelftest(d) {
  const body = document.getElementById('selftestBody');
  const cases = (d.cases || []).map((c) => `
    <div class="selftest-case ${c.passed ? 'pass' : 'fail'}">
      <span class="icon">${c.passed ? '✓' : '✗'}</span>
      <span>${c.name}</span>
      <span class="actual">命中 ${c.actual.join('、') || '无'}</span>
    </div>`).join('');
  body.innerHTML = `
    <div class="selftest-summary">
      <div class="selftest-card"><div class="num">${d.total}</div><div class="lbl">用例总数</div></div>
      <div class="selftest-card pass"><div class="num">${d.passed}</div><div class="lbl">通过</div></div>
      <div class="selftest-card ${d.failed ? 'fail' : ''}"><div class="num">${d.failed}</div><div class="lbl">失败</div></div>
      <div class="selftest-card"><div class="num">${(d.patterns || []).length}</div><div class="lbl">形态库</div></div>
    </div>
    ${cases}`;
  document.getElementById('selftestModal').classList.remove('hidden');
}

function closeSelftest() {
  document.getElementById('selftestModal').classList.add('hidden');
}

// ===================== 顶层功能切换 & 市场事件 =====================
const EVENT_TITLES = { zt: '涨停板', ladder: '连板天梯', lhb: '龙虎榜', news: '每日新闻', market: '市场分析', ranking: '涨跌榜' };
const SUB_TABS = {
  zt: [
    { key: 'board', zh: '封板涨停' },
    { key: 'opened', zh: '涨停打开' },
    { key: 'picture', zh: '涨停简图' },
    { key: 'action', zh: '异动解析' },
  ],
  ladder: [{ key: 'up', zh: '涨停连板' }],
  lhb: [
    { key: 'all', zh: '全部上榜' },
    { key: 'institution', zh: '机构榜' },
    { key: 'hotmoney', zh: '游资榜' },
  ],
};

function switchTab(tab) {
  state.eventTab = tab;
  state.eventSub = null;
  document.querySelectorAll('#mainTabs .tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === tab));
  const isScreener = tab === 'screener';
  const isReport = tab === 'report';
  const isEtfIndustry = tab === 'etf';
  const isRisk = tab === 'risk';
  document.getElementById('panel-screener').classList.toggle('active', isScreener);
  document.getElementById('panel-report').classList.toggle('active', isReport);
  document.getElementById('panel-etf').classList.toggle('active', isEtfIndustry);
  document.getElementById('panel-risk').classList.toggle('active', isRisk);
  document.getElementById('eventPanel').classList.toggle('hidden', isScreener || isReport || isEtfIndustry || isRisk);
  if (isReport) {
    // 已有代码自动查询，否则聚焦输入框
    const inp = document.getElementById('reportCode');
    if (inp.value.trim()) queryReport();
    else inp.focus();
  } else if (isEtfIndustry) {
    etfIndustryEnter();
  } else if (isRisk) {
    riskEnter();
  } else if (!isScreener) {
    loadEvent(tab);
  }
}

function renderSubTabs(tab) {
  const box = document.getElementById('eventSubTabs');
  const subs = SUB_TABS[tab];
  if (!subs) { box.classList.add('hidden'); box.innerHTML = ''; return; }
  box.classList.remove('hidden');
  if (state.eventSub === null) state.eventSub = subs[0].key;
  box.innerHTML = subs.map((s) =>
    `<div class="tab ${state.eventSub === s.key ? 'active' : ''}" data-sub="${s.key}">${s.zh}</div>`).join('');
  box.querySelectorAll('.tab').forEach((t) => {
    t.addEventListener('click', () => { state.eventSub = t.dataset.sub; loadEvent(tab); });
  });
}

async function initEventDate() {
  try {
    const r = await fetch(API.latestDate);
    const d = await r.json();
    if (d.date) document.getElementById('eventDate').value = d.date;
  } catch (e) { /* 忽略 */ }
}

function toggleSidebar() {
  const layout = document.querySelector('.layout');
  if (!layout) return;
  const collapsed = layout.classList.toggle('sidebar-collapsed');
  const btn = document.getElementById('sidebarToggle');
  if (btn) btn.textContent = collapsed ? '⏵ 展开筛选栏' : '⏴ 收起筛选栏';
  try { localStorage.setItem('candle_sidebar_collapsed', collapsed ? '1' : '0'); } catch (e) { /* 忽略 */ }
}

function initSidebarCollapse() {
  // 恢复上次折叠状态（折叠时侧栏隐藏，主体自适应占满）
  try {
    if (localStorage.getItem('candle_sidebar_collapsed') === '1') {
      document.querySelector('.layout').classList.add('sidebar-collapsed');
      const btn = document.getElementById('sidebarToggle');
      if (btn) btn.textContent = '⏵ 展开筛选栏';
    }
  } catch (e) { /* 忽略 */ }
}

async function loadEvent(tab) {
  document.getElementById('eventTitle').textContent = EVENT_TITLES[tab] || '';
  // 涨跌榜不需要交易日选择器，单独渲染工具条
  const dateBox = document.getElementById('eventDate');
  if (dateBox) dateBox.style.display = (tab === 'ranking') ? 'none' : '';
  if (tab === 'ranking') {
    const sub = document.getElementById('eventSubTabs');
    if (sub) { sub.classList.add('hidden'); sub.innerHTML = ''; }
    loadRanking();
    return;
  }
  // 涨停板导出按钮只在「涨停板 → 封板涨停」显示
  const ztBtn = document.getElementById('ztExportEbk');
  if (ztBtn) ztBtn.classList.add('hidden');
  renderSubTabs(tab);
  const date = document.getElementById('eventDate').value || '';
  document.getElementById('eventStats').textContent = '加载中…';
  document.getElementById('eventContent').innerHTML = '';
  const sub = state.eventSub;
  // 缓存机制：涨停/连板 按「tab+子页+日期」缓存，再次选择相同日期直接读缓存（避免重复请求）
  const cacheable = ['zt', 'ladder'].includes(tab);
  const cacheKey = `${tab}:${sub}:${date || 'today'}`;
  if (cacheable && state.eventCache && state.eventCache[cacheKey]) {
    renderEventData(tab, sub, state.eventCache[cacheKey]);
    return;
  }
  // 涨停「打开（未封板）」需全市场扫描本地日线，提示耗时较长
  if (tab === 'zt' && sub === 'opened') {
    document.getElementById('eventStats').textContent = '正在扫描全市场本地数据推导未封板，约需 1 分钟，请稍候…';
  }
  try {
    // 涨停：标题旁内联展示今日封板率统计（随行情实时更新）
    // 注意：串行 await 会在这一个请求上多等一轮 RTT（连板天梯没有这一项，所以显得慢）
    if (tab === 'zt') {
      const sealP = fetchTimeout(API.sealRate('up'))
        .then((r) => r.json())
        .catch(() => { clearTitleSealRate(); return null; });
      const sealData = await sealP;
      if (sealData) renderTitleSealRate('up', sealData);
    } else {
      clearTitleSealRate();
    }
    let data;
    if (tab === 'zt') {
      if (sub === 'opened') {
        data = await (await fetchTimeout(API.opened('up'), {}, 90000)).json();   // 全市场扫描，放宽超时
      } else if (sub === 'picture') {
        data = await (await fetchTimeout(API.board('picture', date))).json();
      } else if (sub === 'action') {
        data = await (await fetchTimeout(API.actionAnalysis(date))).json();
      } else {
        data = await (await fetchTimeout(API.board('zt', date))).json();
      }
    } else if (tab === 'ladder') {
      data = await (await fetchTimeout(API.ladder(date))).json();
    } else if (tab === 'lhb') {
      data = (sub === 'institution' || sub === 'hotmoney')
        ? await (await fetchTimeout(API.dragonTigerBoard(sub, date))).json()
        : await (await fetchTimeout(API.dragonTiger(date))).json();
    } else if (tab === 'news') {
      data = await (await fetchTimeout(API.dailyNews)).json();
    } else if (tab === 'market') {
      data = await (await fetchTimeout(API.marketOverview)).json();
    } else {
      return;
    }
    // 每次加载新数据（切页/切日期/刷新）都把「跌停股」折叠回默认状态
    state.actionDtOpen = false;
    renderEventData(tab, sub, data);
    if (cacheable) {
      if (!state.eventCache) state.eventCache = {};
      state.eventCache[cacheKey] = data;
    }
  } catch (e) {
    console.error(e);
    // 明确错误/空状态 + 重新加载按钮（超时/失败后可一键重试）
    const msg = (e && e.name === 'AbortError') ? '⏱ 加载超时，请稍后重试' : '⚠️ 加载失败，请检查网络';
    document.getElementById('eventStats').innerHTML =
      `${msg} <button class="ghost-btn" id="eventReloadBtn" style="margin-left:8px">🔄 重新加载</button>`;
    document.getElementById('eventContent').innerHTML =
      `<div class="event-empty" style="padding:60px;text-align:center;color:var(--text-faint)">${msg}</div>`;
    const rb = document.getElementById('eventReloadBtn');
    if (rb) rb.addEventListener('click', () => loadEvent(tab));
  }
}

// 统一渲染事件数据（供 loadEvent 直连调用与缓存命中复用）
// ---------------------------------------------------------------------------
// 涨跌榜：按年 / 按月统计全市场区间涨跌幅，涨跌各取前 20
// ---------------------------------------------------------------------------
state.rankingPeriod = state.rankingPeriod || 'year';
state.rankingKey = state.rankingKey || '';

async function loadRanking() {
  const statsEl = document.getElementById('eventStats');
  const box = document.getElementById('eventContent');
  statsEl.textContent = '正在统计全市场区间涨跌幅…';
  box.innerHTML = '';
  try {
    const r = await fetchTimeout(API.ranking(state.rankingPeriod, state.rankingKey), {}, 120000);
    const d = await r.json();
    if (d.error) {
      statsEl.textContent = d.error;
      return;
    }
    // 后端会把不在可用范围里的 key 纠正为最新区间，这里回写保持一致
    state.rankingKey = d.key;
    state.rankingPool = d.pool || [];
    renderRanking(d);
  } catch (e) {
    statsEl.textContent = `加载失败：${e.message || e}`;
  }
}

function rankingTable(rows, up) {
  if (!rows || !rows.length) return '<div class="rk-empty">无数据</div>';
  const head = `<tr><th>#</th><th>代码</th><th>名称</th><th>板块</th><th>区间涨跌幅</th>
    <th>期初（收盘）</th><th>期末（收盘）</th></tr>`;
  const body = rows.map((x, i) => `
    <tr class="clickable" data-code="${x.code}" data-side="${up ? 'up' : 'down'}">
      <td>${i + 1}</td>
      <td class="cell-code">${x.code}</td>
      <td>${x.name || '—'}</td>
      <td><span class="tag tag-tf">${x.market_zh || '—'}</span></td>
      <td class="${up ? 'num-up' : 'num-down'}">${x.pct >= 0 ? '+' : ''}${x.pct.toFixed(2)}%</td>
      <td>${x.base_close.toFixed(2)}<span class="rk-dt">${x.base_dt.slice(5)}</span></td>
      <td>${x.end_close.toFixed(2)}<span class="rk-dt">${x.end_dt.slice(5)}</span></td>
    </tr>`).join('');
  return `<table class="event-table rk-table"><thead>${head}</thead><tbody>${body}</tbody></table>`;
}

// 周期键 → 中文标签：2026 / 2026H1 / 2026Q3 / 2026-11
function rkLabel(period, key) {
  if (period === 'year') return `${key} 年`;
  if (period === 'half') return `${key.slice(0, 4)} 年${key.slice(4) === 'H1' ? '上半年' : '下半年'}`;
  if (period === 'quarter') return `${key.slice(0, 4)} 年 ${key.slice(4)}`;
  return key;
}

function renderRanking(d) {
  const statsEl = document.getElementById('eventStats');
  const box = document.getElementById('eventContent');
  const label = rkLabel(d.period, d.key);
  const pool = d.pool || [];
  const opts = pool.slice().reverse().map((k) =>
    `<option value="${k}"${k === d.key ? ' selected' : ''}>${rkLabel(d.period, k)}</option>`).join('');
  statsEl.innerHTML = `<b>${label}</b> · 覆盖 <b>${d.total}</b> 只 · 本地数据范围 ${d.from} ~ ${d.to}`;

  const segs = [['year', '年度'], ['half', '半年'], ['quarter', '季度'], ['month', '月度']];
  const segHtml = segs.map(([p, zh]) =>
    `<button class="rk-btn ${d.period === p ? 'active' : ''}" data-p="${p}">${zh}</button>`).join('');
  box.innerHTML = `
    <div class="rk-bar">
      <div class="rk-seg">${segHtml}</div>
      <select id="rkSelect" class="rk-select">${opts}</select>
      <span class="rk-hint">点击行可看 K 线 · 按本地前复权收盘价计算（高分红股用不复权），含停牌/退市整理股</span>
    </div>
    <div class="rk-tables">
      <div class="rk-col">
        <div class="rk-col-title num-up">涨幅前 20</div>
        ${rankingTable(d.up, true)}
      </div>
      <div class="rk-col">
        <div class="rk-col-title num-down">跌幅前 20</div>
        ${rankingTable(d.down, false)}
      </div>
    </div>`;

  box.querySelectorAll('.rk-btn').forEach((b) => {
    b.addEventListener('click', () => {
      const p = b.dataset.p;
      if (p === state.rankingPeriod) return;
      state.rankingPeriod = p;
      state.rankingKey = '';        // 交由后端取该周期的最新区间
      loadRanking();
    });
  });
  const sel = document.getElementById('rkSelect');
  if (sel) sel.addEventListener('change', () => { state.rankingKey = sel.value; loadRanking(); });
  box.querySelectorAll('tr.clickable').forEach((tr) => {
    tr.addEventListener('click', () => openRankingKline(tr.dataset.code, tr.dataset.side, d));
  });
}

// 涨跌榜点击个股：侧栏列出「同一张榜单」（涨幅前 20 或 跌幅前 20），
// 这样弹窗顶部的 ‹ / ›（及 ← → 键）就在该榜单内上下切换
function openRankingKline(code, side, d) {
  if (typeof openKline !== 'function') return;
  const rows = side === 'up' ? (d && d.up) : (d && d.down);
  const base = rows && rows.length ? rows : null;
  const group = base ? {
    list: base.map((x) => ({ code: x.code, name: x.name || '',
                             change_pct: (typeof x.pct === 'number' ? x.pct : null) })),
    label: side === 'up' ? '涨幅前 20' : '跌幅前 20',
  } : null;
  openKline(code, 'daily', null, group);
}

function renderEventData(tab, sub, data) {
  if (tab === 'zt') {
    if (sub === 'opened') renderOpened(data);
    else if (sub === 'picture') renderPicture(data);
    else if (sub === 'action') renderActionAnalysis(data);
    else renderBoard(data);
  } else if (tab === 'ladder') {
    renderLadder(data);
  } else if (tab === 'lhb') {
    if (sub === 'institution') renderInstitutionBoard(data);
    else if (sub === 'hotmoney') renderHotMoneyBoard(data);
    else renderDragonTiger(data);
  } else if (tab === 'news') {
    renderDailyNews(data);
  } else if (tab === 'market') {
    renderMarket(data);
  }
}

// 涨停板排序状态（除代码/名称/原因外全字段可排）
let btSortKey = null, btSortDesc = true;

function renderBoard(d) {
  const stocks = d.stocks || [];
  // 连板家数（2 板及以上）：与「异动解析」的情绪指标同口径，避免两处数字对不上
  const boards2 = stocks.filter((s) => (s.boards || 0) >= 2).length;
  document.getElementById('eventStats').innerHTML =
    `<b>${d.date}</b> · 共 <b>${d.count}</b> 只 · 连板 <b>${boards2}</b> 只`
    + `（点击列头排序，除代码/名称/原因外均可）`;
  // 供「导出 EBK」使用：当天涨停股全量（排序只影响展示，导出用原始列表）
  state.ztStocks = d.stocks || [];
  state.ztDate = d.date || '';
  const btn = document.getElementById('ztExportEbk');
  if (btn) {
    btn.classList.toggle('hidden', !state.ztStocks.length);
    btn.textContent = `📦 导出 EBK（${state.ztStocks.length}）`;
  }
  renderBoardTable('zt', d);
}

function renderBoardTable(kind, d) {
  const isUp = true;          // 只剩涨停板（跌停板已移除）
  const hasLimitCount = isUp;
  const stocks = [...(d.stocks || [])];
  // 排序字段映射：数值→数值，时间→字符串（HH:MM:SS 字符串序=时间序），文本→拼音
  const fieldMap = {
    market_zh: (s) => s.market_zh || '',
    change_pct: (s) => s.change_pct,
    first_time: (s) => s.first_time || '',
    last_time: (s) => s.last_time || '',
    boards: (s) => s.boards || 0,
    break_count: (s) => s.break_count || 0,
    fund: (s) => s.fund || 0,
    amount: (s) => s.amount || 0,
    seal_ratio: (s) => (s.fund != null && s.amount) ? s.fund / s.amount : 0,
    turnover: (s) => s.turnover || 0,
    limit_1y: (s) => (s.limit_1y == null ? -1 : s.limit_1y),
    limit_6m: (s) => (s.limit_6m == null ? -1 : s.limit_6m),
    limit_1m: (s) => (s.limit_1m == null ? -1 : s.limit_1m),
    industry: (s) => s.industry || '',
  };
  if (btSortKey && fieldMap[btSortKey]) {
    const f = fieldMap[btSortKey];
    stocks.sort((a, b) => {
      const va = f(a), vb = f(b);
      if (typeof va === 'number' && typeof vb === 'number') {
        return btSortDesc ? vb - va : va - vb;
      }
      const sa = String(va), sb = String(vb);
      return btSortDesc ? sb.localeCompare(sa, 'zh') : sa.localeCompare(sb, 'zh');
    });
  }
  const arrow = (k) => (btSortKey === k ? (btSortDesc ? ' ▾' : ' ▴') : '');
  const th = (k, zh) => `<th class="lhb-sortable" data-key="${k}">${zh}${arrow(k)}</th>`;

  const rows = stocks.map((s) => {
    const reason = s.reason ? `<td class="reason-cell">${s.reason}</td>` : '<td style="color:var(--text-faint)">—</td>';
    const boardTag = s.boards >= 2 ? `<span class="tag tag-up">${s.boards}连板</span>` : (s.boards === 1 ? '首板' : '—');
    const breakTag = s.break_count > 0 ? `<span style="color:var(--resonance)">${s.break_count}次</span>` : '0';
    const limitCols = hasLimitCount ? `<td>${s.limit_1y ?? '—'}</td><td>${s.limit_6m ?? '—'}</td><td>${s.limit_1m ?? '—'}</td>` : '';
    const sealRatio = (s.fund != null && s.amount) ? (s.fund / s.amount).toFixed(2) : '—';
    const chgCls = isUp ? 'num-up' : 'num-down';
    const chgSign = isUp ? '+' : '';
    return `<tr class="clickable" data-code="${s.code}">
      <td class="cell-code">${s.code}</td><td>${s.name}</td><td>${s.market_zh}</td>
      <td class="${chgCls}">${chgSign}${s.change_pct}%</td>
      <td>${s.first_time}</td><td>${s.last_time || '—'}</td><td>${boardTag}</td>
      <td>${breakTag}</td><td>${s.fund}万</td><td>${s.amount != null ? s.amount : '—'}</td>
      <td>${sealRatio}</td><td>${s.turnover}%</td>${limitCols}
      <td>${s.industry || '—'}</td>${reason}</tr>`;
  }).join('');
  const limitHead = hasLimitCount ? '<th>年涨停</th><th>半年</th><th>月</th>' : '';
  const header =
    `<th>代码</th><th>名称</th>${th('market_zh', '板块')}${th('change_pct', '涨跌幅')}` +
    `${th('first_time', isUp ? '首次封板' : '首次跌停')}${th('last_time', isUp ? '最后封板' : '最后跌停')}` +
    `${th('boards', '连板')}${th('break_count', '炸板次数')}${th('fund', '封单额')}${th('amount', '成交额')}` +
    `${th('seal_ratio', '封成比')}${th('turnover', '换手')}${limitHead}${th('industry', '行业')}<th>涨停原因</th>`;
  const colCount = hasLimitCount ? 17 : 14;
  const empty = `<tr><td colspan="${colCount}" style="text-align:center;color:var(--text-faint);padding:40px">当日无数据</td></tr>`;
  document.getElementById('eventContent').innerHTML =
    `<div class="table-scroll"><table class="event-table"><thead><tr>${header}</tr></thead><tbody>${rows || empty}</tbody></table></div>`;
  // 表头点击排序（升/降序切换）
  document.querySelectorAll('#eventContent .lhb-sortable').forEach((thEl) => {
    thEl.addEventListener('click', () => {
      const k = thEl.dataset.key;
      if (btSortKey === k) btSortDesc = !btSortDesc;
      else { btSortKey = k; btSortDesc = true; }
      renderBoardTable(kind, d);
    });
  });
  document.querySelectorAll('#eventContent tr[data-code]').forEach((tr) => {
    tr.addEventListener('click', () => openKline(tr.dataset.code, 'daily'));
  });
}

// 涨停简图：按题材（行业）聚类分组的涨停复盘表（形似韭研公社涨停简图）
function renderPicture(d) {
  const st = d.stats || {};
  document.getElementById('eventStats').innerHTML =
    `<b>${d.date}</b> · 涨停 <b style="color:${C_UP}">${st.limit_up ?? d.total ?? 0}</b> 家 · ` +
    `连板 <b>${st.ladder ?? 0}</b> 家 · 炸板 <b>${st.broken ?? 0}</b> 家`;

  const groups = d.picture || [];
  if (!groups.length) {
    document.getElementById('eventContent').innerHTML =
      `<div class="event-empty" style="padding:60px;text-align:center;color:var(--text-faint)">当日无涨停数据</div>`;
    return;
  }

  const themeRows = groups.map((g) => {
    const rows = (g.stocks || []).map((s) => {
      const boardTag = (s.boards >= 2)
        ? `<span class="tag tag-up">${s.boards}板</span>`
        : '<span style="color:var(--text-faint)">首板</span>';
      const mcap = (s.float_mcap != null) ? Number(s.float_mcap).toFixed(1) : '—';
      const amt = (s.amount != null) ? (Number(s.amount) / 10000).toFixed(1) : '—';  // 万 → 亿
      const kw = s.reason || s.industry || '—';
      return `<tr class="clickable" data-code="${s.code}">
        <td>${boardTag}</td>
        <td class="cell-code">${s.code}</td>
        <td>${s.name}</td>
        <td>${s.first_time || '—'}</td>
        <td>${mcap}</td>
        <td>${amt}</td>
        <td class="reason-cell">${kw}</td>
      </tr>`;
    }).join('');
    return `<tr class="pic-theme"><td colspan="7"><b>${g.theme}</b> <span style="color:var(--text-dim)">× ${g.count}</span></td></tr>${rows}`;
  }).join('');

  const header = `<th>板数</th><th>代码</th><th>名称</th><th>涨停时间</th><th>流通市值(亿)</th><th>成交额(亿)</th><th>涨停关键词</th>`;
  document.getElementById('eventContent').innerHTML =
    `<div class="table-scroll"><table class="event-table"><thead><tr>${header}</tr></thead><tbody>${themeRows}</tbody></table></div>`;

  document.querySelectorAll('#eventContent tr[data-code]').forEach((tr) => {
    tr.addEventListener('click', () => openKline(tr.dataset.code, 'daily'));
  });
}

// 异动解析：情绪指标 + 晋级率 + 一字板 + 连板梯队断层（形似韭研公社「异动解析」）
function renderActionAnalysis(d) {
  const s = d.sentiment || {};
  document.getElementById('eventStats').innerHTML =
    `<b>${d.date}</b> · 异动解析（晋级率对比昨日 <b>${d.yesterday || '—'}</b>）`;

  const cards = [
    { label: '涨停', value: s.limit_up ?? '—', color: C_UP },
    { label: '连板家数', value: s.limit_up_boards ?? '—', color: C_RESONANCE,
      tip: '2 板及以上（不含首板）' },
    { label: '跌停', value: s.limit_down ?? '—', color: C_DOWN,
      tip: s.limit_down_source === 'none' ? '本地日线无当日数据（盘前/未同步）' : '本地日线推导' },
    { label: '跌停连板', value: s.limit_down_boards ?? '—', color: C_DOWN,
      tip: '2 连跌及以上' },
    { label: '最高连板', value: (s.max_boards ? s.max_boards + '板' : '—'), color: C_UP },
    { label: '炸板回封', value: (s.broken ?? '—'), color: C_RESONANCE },
  ];
  const cardHtml = cards.map((c) => `
    <div class="action-card"${c.tip ? ` title="${c.tip}"` : ''}>
      <div class="action-num" style="color:${c.color || 'var(--text)'}">${c.value}</div>
      <div class="action-lbl">${c.label}</div>
    </div>`).join('');

  const promo = (d.promotion || []).map((p) => {
    const rate = (p.rate != null) ? p.rate + '%' : '—';
    const hot = (p.rate != null && p.rate >= 50) ? ` style="color:${C_UP}"` : '';
    return `<span class="action-promo"><b>${p.from}进${p.to}</b> <span${hot}>${rate}</span> <span style="color:var(--text-faint)">(${p.today}/${p.yesterday})</span></span>`;
  }).join('');

  const ladder = (d.ladder_gap || []).map((g) =>
    `<span class="action-ladder"><b>${g.boards}板</b><span style="color:var(--text-dim)">×${g.count}</span></span>`).join(' <span style="color:var(--text-faint)">→</span> ');

  const ow = d.one_word || {};
  const upRows = (ow.up || []).map((s) => {
    const tag = s.boards >= 2 ? `<span class="tag tag-up">${s.boards}板</span>` : '<span style="color:var(--text-faint)">首板</span>';
    return `<tr class="clickable" data-code="${s.code}">
      <td class="cell-code">${s.code}</td><td>${s.name}</td><td>${tag}</td>
      <td>${s.float_mcap != null ? Number(s.float_mcap).toFixed(1) : '—'}</td>
      <td class="reason-cell">${s.reason || s.industry || '—'}</td></tr>`;
  }).join('');
  // 跌停明细：改用后端本地日线推导结果（含真实连跌数），替代原「跌停一字板」
  const ds = d.down_stocks || [];
  const downRows = ds.map((s) => {
    const tag = s.boards >= 2
      ? `<span class="tag tag-down">${s.boards}连跌</span>`
      : '<span style="color:var(--text-faint)">首日</span>';
    return `<tr class="clickable" data-code="${s.code}">
      <td class="cell-code">${s.code}</td><td>${s.name}</td><td>${tag}</td>
      <td style="color:${C_DOWN}">${s.change_pct != null ? s.change_pct.toFixed(2) + '%' : '—'}</td>
      <td>${s.close != null ? s.close.toFixed(2) : '—'}</td></tr>`;
  }).join('');

  const owHead = `<th>代码</th><th>名称</th><th>板数</th><th>流通市值(亿)</th><th>关键词</th>`;
  const dtHead = `<th>代码</th><th>名称</th><th>连跌</th><th>涨跌幅</th><th>收盘</th>`;
  const upTable = upRows
    ? `<div class="table-scroll"><table class="event-table"><thead><tr>${owHead}</tr></thead><tbody>${upRows}</tbody></table></div>`
    : '<div style="color:var(--text-faint);padding:8px 0">无</div>';
  const downTable = downRows
    ? `<div class="table-scroll"><table class="event-table"><thead><tr>${dtHead}</tr></thead><tbody>${downRows}</tbody></table></div>`
    : `<div style="color:var(--text-faint);padding:8px 0">${
        s.limit_down_source === 'none' ? '本地日线无当日数据（盘前或未同步）' : '当日无跌停'}</div>`;

  // 分板数分组：首板 / 2板 / 3板 / … N板（点击个股 → 侧栏只列该板全部股票）
  const boardGroups = (d.board_groups || []).map((g) => {
    const chips = (g.stocks || []).map((st) => `
      <span class="board-stock" data-code="${st.code}" data-boards="${g.boards}"
            title="${st.code} ${st.first_time}封板${st.reason ? ' · ' + st.reason : ''}">
        ${st.name}<em>${st.boards >= 2 ? st.boards + '板' : ''}</em>
      </span>`).join('');
    return `<div class="board-group">
      <div class="board-head">
        <span class="board-badge">${g.label}</span>
        <span class="board-count">${g.count} 只</span>
      </div>
      <div class="board-stocks">${chips}</div>
    </div>`;
  }).join('');

  // 跌停股折叠状态：默认折叠（记住本次会话里用户展开过的状态，刷新前有效）
  const dtOpen = !!(state.actionDtOpen);

  // 题材热点（原「题材热点」页已并入此处，数据来自同一份涨停池 + 涨停原因）
  const themeHtml = (d.themes || []).map((t) => {
    const chips = t.stocks.map((s) => `
      <span class="hot-stock" data-code="${s.code}" title="${s.first_time}封板">
        ${s.name}<em>${s.boards >= 2 ? s.boards + '板' : ''}</em>
      </span>`).join('');
    return `<div class="theme-group">
      <div class="theme-head">
        <span class="theme-name">${t.name}</span>
        <span class="theme-count">${t.count} 只</span>
      </div>
      <div class="theme-stocks">${chips}</div>
    </div>`;
  }).join('');

  document.getElementById('eventContent').innerHTML = `
    <div class="action-wrap">
      <div class="action-cards">${cardHtml}</div>
      <div class="action-section">
        <div class="action-sec-title">连板晋级率</div>
        <div class="action-promos">${promo || '<span style="color:var(--text-faint)">无数据</span>'}</div>
      </div>
      <div class="action-section">
        <div class="action-sec-title">连板梯队</div>
        <div class="action-ladders">${ladder || '<span style="color:var(--text-faint)">无连板</span>'}</div>
      </div>
      <div class="action-section">
        <div class="action-sec-title">题材热点（${(d.themes || []).length} 个题材，按涨停家数排序）</div>
        <div class="action-themes">${themeHtml || '<span style="color:var(--text-faint)">无题材聚合</span>'}</div>
      </div>
      <div class="action-section">
        <div class="action-sec-title">一字涨停（${(ow.up || []).length} 只）</div>
        ${upTable}
      </div>
      <div class="action-section">
        <div class="action-sec-title">分板数（${(d.board_groups || []).length} 组，点击个股可看该板全部 K 线）</div>
        <div class="board-groups">${boardGroups || '<span style="color:var(--text-faint)">无涨停</span>'}</div>
      </div>
      <div class="action-section">
        <div class="action-sec-title action-toggle" id="actionDtToggle">
          <span class="toggle-arrow">${dtOpen ? '▾' : '▸'}</span>
          跌停股（${(d.down_stocks || []).length} 只，本地日线推导）
        </div>
        <div class="action-dt-body${dtOpen ? '' : ' hidden'}">${downTable}</div>
      </div>
    </div>`;

  // 跌停股折叠/展开（默认折叠）：只切当前 DOM 的显示，不重绘整块（避免丢滚动位置/其它状态）
  const dtToggle = document.getElementById('actionDtToggle');
  if (dtToggle) {
    dtToggle.addEventListener('click', () => {
      const body = dtToggle.parentElement.querySelector('.action-dt-body');
      const arrow = dtToggle.querySelector('.toggle-arrow');
      if (!body) return;
      const willOpen = body.classList.contains('hidden');
      body.classList.toggle('hidden', !willOpen);
      if (arrow) arrow.textContent = willOpen ? '▾' : '▸';
      state.actionDtOpen = willOpen;   // 记住本会话展开状态（切走再回来时沿用）
    });
  }

  // 可点击元素：一字板表格行 + 题材热点里的个股标签 + 分板数卡片里的个股
  // 分板数卡片点击时要带「该板全部股票」，让 K 线侧栏列出这一组的股票
  document.querySelectorAll('#eventContent tr[data-code], #eventContent .hot-stock[data-code]')
    .forEach((el) => {
      el.addEventListener('click', () => openKline(el.dataset.code, 'daily'));
    });
  const groupMap = {};
  (d.board_groups || []).forEach((g) => {
    groupMap[g.boards] = g;
  });
  document.querySelectorAll('#eventContent .board-stock[data-code]').forEach((el) => {
    el.addEventListener('click', () => {
      const g = groupMap[Number(el.dataset.boards)] || groupMap[el.dataset.boards];
      if (g) {
        openKline(el.dataset.code, 'daily', null, {
          list: g.stocks.map((s) => ({
            code: s.code, name: s.name, change_pct: s.change_pct,
          })),
          label: g.label,
        });
      } else {
        openKline(el.dataset.code, 'daily');
      }
    });
  });
}

function renderLadder(d) {
  const color = C_UP;
  document.getElementById('eventStats').innerHTML =
    `<b>${d.date}</b> · 涨停连板 <b>${d.total}</b> 只 · 最高 <b style="color:${color}">${d.height}连板</b>`;
  const html = (d.ladder || []).map((g) => {
    const cards = g.stocks.map((s) => `
      <div class="ladder-stock" data-code="${s.code}">
        <span class="ls-name">${s.name}</span>
        <span class="ls-sub">${s.code} · ${s.boards}板${s.theme ? ' · ' + s.theme : ''}</span>
      </div>`).join('');
    return `<div class="ladder-group">
      <div class="ladder-head"><span class="ladder-badge" style="color:${color};border-color:${color}">${g.label}</span><span style="color:var(--text-dim)">${g.stocks.length} 只</span></div>
      <div class="ladder-stocks">${cards}</div>
    </div>`;
  }).join('');
  document.getElementById('eventContent').innerHTML = html || '<div style="padding:40px;color:var(--text-faint);text-align:center">当日无数据</div>';
  document.querySelectorAll('#eventContent .ladder-stock[data-code]').forEach((el) => {
    el.addEventListener('click', () => openKline(el.dataset.code, 'daily'));
  });
}

// 龙虎榜排序状态（涨跌幅/净买额/买入/卖出/换手）
let lhbSortKey = null, lhbSortDesc = true;

function renderDragonTiger(d) {
  if (d.note) {
    document.getElementById('eventStats').textContent = d.note;
    document.getElementById('eventContent').innerHTML = '';
    return;
  }
  document.getElementById('eventStats').innerHTML = `<b>${d.date}</b> · 共 <b>${d.count}</b> 条上榜记录（点击表头排序）`;
  renderLhbTable(d);
}

function renderLhbTable(d) {
  const stocks = [...(d.stocks || [])];
  // 排序
  if (lhbSortKey) {
    const fieldMap = {
      change_pct: (s) => s.change_pct,
      net_buy_wan: (s) => s.net_buy_wan,
      buy_wan: (s) => s.buy_wan,
      sell_wan: (s) => s.sell_wan,
      turnover_pct: (s) => s.turnover_pct,
      year_count: (s) => s.year_count || 0,
    };
    const f = fieldMap[lhbSortKey] || (() => 0);
    stocks.sort((a, b) => (lhbSortDesc ? f(b) - f(a) : f(a) - f(b)));
  }
  const arrow = (k) => (lhbSortKey === k ? (lhbSortDesc ? ' ▾' : ' ▴') : '');
  const th = (k, zh) => `<th class="lhb-sortable" data-key="${k}">${zh}${arrow(k)}</th>`;
  const rows = stocks.map((s) => {
    const netCls = s.net_buy_wan >= 0 ? 'num-up' : 'num-down';
    return `<tr class="clickable" data-code="${s.code}">
      <td class="cell-code">${s.code}</td><td>${s.name}</td><td>${s.market_zh}</td>
      <td class="${s.change_pct >= 0 ? 'num-up' : 'num-down'}">${s.change_pct >= 0 ? '+' : ''}${s.change_pct}%</td>
      <td>${s.close.toFixed(2)}</td>
      <td class="${netCls}">${s.net_buy_wan >= 0 ? '+' : ''}${s.net_buy_wan}万</td>
      <td>${s.buy_wan}万</td><td>${s.sell_wan}万</td><td>${s.turnover_pct}%</td>
      <td><b>${s.year_count ?? 0}</b> 次</td>
      <td class="reason-cell">${s.reason}</td></tr>`;
  }).join('');
  const empty = '<tr><td colspan="11" style="text-align:center;color:var(--text-faint);padding:40px">当日无数据</td></tr>';
  document.getElementById('eventContent').innerHTML =
    `<table class="event-table"><thead><tr><th>代码</th><th>名称</th><th>板块</th>
      ${th('change_pct', '涨跌幅')}<th>收盘</th>
      ${th('net_buy_wan', '净买额')}${th('buy_wan', '买入')}${th('sell_wan', '卖出')}${th('turnover_pct', '换手')}
      ${th('year_count', '年上榜')}
      <th>上榜原因</th></tr></thead><tbody>${rows || empty}</tbody></table>`;
  // 表头点击排序（升/降序切换）
  document.querySelectorAll('#eventContent .lhb-sortable').forEach((thEl) => {
    thEl.addEventListener('click', () => {
      const k = thEl.dataset.key;
      if (lhbSortKey === k) lhbSortDesc = !lhbSortDesc;
      else { lhbSortKey = k; lhbSortDesc = true; }
      renderLhbTable(d);
    });
  });
  document.querySelectorAll('#eventContent tr[data-code]').forEach((tr) => {
    tr.addEventListener('click', () => openSeat(tr.dataset.code));
  });
}

// ===================== 机构榜 / 游资榜 =====================
// 龙虎榜按资金性质拆分：机构专用席位 = 机构，其余营业部席位 = 游资
let ibSortKey = null, ibSortDesc = true;
let hmSortKey = null, hmSortDesc = true;

function _boardSorted(list, key, desc, fieldMap) {
  if (!key) return [...list];
  const f = fieldMap[key] || (() => 0);
  return [...list].sort((a, b) => (desc ? f(b) - f(a) : f(a) - f(b)));
}

function _boardHeader(key, desc, curKey, label) {
  const arrow = curKey === key ? (desc ? ' ▾' : ' ▴') : '';
  return `<th class="lhb-sortable" data-key="${key}">${label}${arrow}</th>`;
}

function _bindBoardSort(selector, curKey, desc, handler) {
  document.querySelectorAll(selector).forEach((el) => {
    el.addEventListener('click', () => {
      const k = el.dataset.key;
      handler(k);
    });
  });
}

function renderInstitutionBoard(d) {
  const stats = document.getElementById('eventStats');
  if (d.note) { stats.textContent = d.note; document.getElementById('eventContent').innerHTML = ''; return; }
  stats.innerHTML = `<b>${d.date}</b> · 共 <b>${d.count}</b> 只 · 按机构净买入排序（仅统计龙虎榜披露的机构专用席位）`;
  renderInstitutionTable(d);
}

function renderInstitutionTable(d) {
  const fieldMap = {
    change_pct: (s) => s.change_pct,
    buy_wan: (s) => s.buy_wan,
    sell_wan: (s) => s.sell_wan,
    net_wan: (s) => s.net_wan,
    buy_times: (s) => s.buy_times,
    turnover_pct: (s) => s.turnover_pct,
  };
  const list = _boardSorted(d.stocks || [], ibSortKey, ibSortDesc, fieldMap);
  const rows = list.map((s) => {
    const netCls = s.net_wan >= 0 ? 'num-up' : 'num-down';
    return `<tr class="clickable" data-code="${s.code}">
      <td class="cell-code">${s.code}</td><td>${s.name}</td><td>${s.market_zh}</td>
      <td class="${s.change_pct >= 0 ? 'num-up' : 'num-down'}">${s.change_pct >= 0 ? '+' : ''}${s.change_pct}%</td>
      <td class="num-up">${s.buy_wan}万</td>
      <td class="num-down">${s.sell_wan}万</td>
      <td class="${netCls}"><b>${s.net_wan >= 0 ? '+' : ''}${s.net_wan}万</b></td>
      <td>${s.buy_times} / ${s.sell_times}</td>
      <td>${s.turnover_pct}%</td>
      <td class="reason-cell">${s.reason}</td></tr>`;
  }).join('');
  const empty = '<tr><td colspan="10" style="text-align:center;color:var(--text-faint);padding:40px">当日无机构上榜</td></tr>';
  document.getElementById('eventContent').innerHTML =
    `<table class="event-table"><thead><tr><th>代码</th><th>名称</th><th>板块</th>
      ${_boardHeader('change_pct', ibSortDesc, ibSortKey, '涨跌幅')}
      ${_boardHeader('buy_wan', ibSortDesc, ibSortKey, '机构买入')}
      ${_boardHeader('sell_wan', ibSortDesc, ibSortKey, '机构卖出')}
      ${_boardHeader('net_wan', ibSortDesc, ibSortKey, '机构净买')}
      ${_boardHeader('buy_times', ibSortDesc, ibSortKey, '机构买/卖家数')}
      ${_boardHeader('turnover_pct', ibSortDesc, ibSortKey, '换手')}
      <th>上榜原因</th></tr></thead><tbody>${rows || empty}</tbody></table>`;
  _bindBoardSort('#eventContent .lhb-sortable', ibSortKey, ibSortDesc, (k) => {
    if (ibSortKey === k) ibSortDesc = !ibSortDesc;
    else { ibSortKey = k; ibSortDesc = true; }
    renderInstitutionTable(d);
  });
  document.querySelectorAll('#eventContent tr[data-code]').forEach((tr) => {
    tr.addEventListener('click', () => openSeat(tr.dataset.code));
  });
}

function renderHotMoneyBoard(d) {
  const stats = document.getElementById('eventStats');
  if (d.note) { stats.textContent = d.note; document.getElementById('eventContent').innerHTML = ''; return; }
  stats.innerHTML = `<b>${d.date}</b> · 共 <b>${d.count}</b> 只 · 按游资净买入排序（营业部席位口径，已剔除机构专用/沪深股通）`;
  renderHotMoneyTable(d);
}

function renderHotMoneyTable(d) {
  const fieldMap = {
    change_pct: (s) => s.change_pct,
    buy_wan: (s) => s.buy_wan,
    sell_wan: (s) => s.sell_wan,
    net_wan: (s) => s.net_wan,
    seat_count: (s) => s.seat_count,
  };
  const list = _boardSorted(d.stocks || [], hmSortKey, hmSortDesc, fieldMap);
  const rows = list.map((s) => {
    const netCls = s.net_wan >= 0 ? 'num-up' : 'num-down';
    const seats = (s.top_seats || [])
      .map((x) => `<span title="${x.name}">${shortSeatName(x.name)} <b>${x.buy_wan}万</b></span>`)
      .join('<br>');
    return `<tr class="clickable" data-code="${s.code}">
      <td class="cell-code">${s.code}</td><td>${s.name}</td><td>${s.market_zh}</td>
      <td class="${s.change_pct >= 0 ? 'num-up' : 'num-down'}">${s.change_pct >= 0 ? '+' : ''}${s.change_pct}%</td>
      <td class="num-up">${s.buy_wan}万</td>
      <td class="num-down">${s.sell_wan}万</td>
      <td class="${netCls}"><b>${s.net_wan >= 0 ? '+' : ''}${s.net_wan}万</b></td>
      <td>${s.seat_count}</td>
      <td class="seat-cell">${seats || '—'}</td></tr>`;
  }).join('');
  const empty = '<tr><td colspan="9" style="text-align:center;color:var(--text-faint);padding:40px">当日无游资上榜</td></tr>';
  document.getElementById('eventContent').innerHTML =
    `<table class="event-table"><thead><tr><th>代码</th><th>名称</th><th>板块</th>
      ${_boardHeader('change_pct', hmSortDesc, hmSortKey, '涨跌幅')}
      ${_boardHeader('buy_wan', hmSortDesc, hmSortKey, '游资买入')}
      ${_boardHeader('sell_wan', hmSortDesc, hmSortKey, '游资卖出')}
      ${_boardHeader('net_wan', hmSortDesc, hmSortKey, '游资净买')}
      ${_boardHeader('seat_count', hmSortDesc, hmSortKey, '席位数')}
      <th>主要买入席位（买入额）</th></tr></thead><tbody>${rows || empty}</tbody></table>`;
  _bindBoardSort('#eventContent .lhb-sortable', hmSortKey, hmSortDesc, (k) => {
    if (hmSortKey === k) hmSortDesc = !hmSortDesc;
    else { hmSortKey = k; hmSortDesc = true; }
    renderHotMoneyTable(d);
  });
  document.querySelectorAll('#eventContent tr[data-code]').forEach((tr) => {
    tr.addEventListener('click', () => openSeat(tr.dataset.code));
  });
}

// 营业部全名太长（XX证券股份有限公司XX营业部），列表里压缩成「XX证券·XX路」
function shortSeatName(name) {
  if (!name) return '';
  let s = name
    .replace(/股份有限公司|有限责任公司|有限公司/g, '')
    .replace(/证券营业部|营业部|分公司|交易单元/g, '')
    .replace(/\(.*?\)/g, '')
    .trim();
  return s.length > 16 ? s.slice(0, 16) + '…' : s;
}

async function openSeat(code) {  const date = document.getElementById('eventDate').value || '';
  state.seatCode = code;
  document.getElementById('seatTitle').textContent = `${code} · 龙虎榜详情`;
  document.getElementById('seatBody').innerHTML = '<div style="padding:20px;color:var(--text-dim)">加载中…</div>';
  document.getElementById('seatModal').classList.remove('hidden');
  let historyAsc = false;
  try {
    const [d, h] = await Promise.all([
      (await fetch(API.dragonTigerSeats(code, date))).json(),
      (await fetch(API.dragonTigerHistory(code, 180))).json(),   // 最近 6 个月上榜明细
    ]);
    const seatRow = (s) => `<tr><td>${s.name}</td><td class="num-up">${s.buy_wan}万</td><td class="num-down">${s.sell_wan}万</td><td>${s.net_wan}万</td></tr>`;
    const buyRows = (d.buy_seats || []).map(seatRow).join('');
    const sellRows = (d.sell_seats || []).map(seatRow).join('');
    const inst = d.institution || {};

    const renderHistory = () => {
      const recs = [...(h.records || [])].sort((a, b) => historyAsc ? a.date.localeCompare(b.date) : b.date.localeCompare(a.date));
      const recRows = recs.map((r) => {
        const netCls = r.net_buy_wan >= 0 ? 'num-up' : 'num-down';
        return `<tr class="clickable hist-row" data-date="${r.date}" title="点击查看该日席位明细">
          <td>${r.date}</td><td class="${r.change_pct >= 0 ? 'num-up' : 'num-down'}">${r.change_pct >= 0 ? '+' : ''}${r.change_pct}%</td><td class="${netCls}">${r.net_buy_wan >= 0 ? '+' : ''}${r.net_buy_wan}万</td><td>${r.turnover_pct}%</td><td class="reason-cell">${r.reason}</td></tr>`;
      }).join('');
      return recRows || '<tr><td colspan="5" style="color:var(--text-faint)">近6个月无上榜记录</td></tr>';
    };

    document.getElementById('seatBody').innerHTML = `
      <div class="seat-section">
        <div class="inst-card">
          <span>机构净买入：<b class="${inst.net_wan >= 0 ? 'num-up' : 'num-down'}">${inst.net_wan >= 0 ? '+' : ''}${inst.net_wan}万</b></span>
          <span>机构买入 ${inst.buy_wan}万</span>
          <span>机构卖出 ${inst.sell_wan}万</span>
        </div>
      </div>
      <div class="seat-section"><h4>买入席位 TOP5</h4>
        <table class="seat-table"><thead><tr><th>营业部</th><th>买入</th><th>卖出</th><th>净额</th></tr></thead><tbody>${buyRows || '<tr><td colspan="4" style="color:var(--text-faint)">无数据</td></tr>'}</tbody></table>
      </div>
      <div class="seat-section"><h4>卖出席位 TOP5</h4>
        <table class="seat-table"><thead><tr><th>营业部</th><th>买入</th><th>卖出</th><th>净额</th></tr></thead><tbody>${sellRows || '<tr><td colspan="4" style="color:var(--text-faint)">无数据</td></tr>'}</tbody></table>
      </div>
      <div class="seat-section">
        <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:8px">
          <h4 style="margin:0">近6个月上榜明细（${h.count} 次）· 点击某天查看当日席位</h4>
          <button class="ghost-btn" id="historySortBtn">日期${historyAsc ? '升序 ↑' : '降序 ↓'}</button>
        </div>
        <table class="seat-table"><thead><tr><th>日期</th><th>涨跌幅</th><th>净买额</th><th>换手</th><th>上榜原因</th></tr></thead><tbody id="historyBody">${renderHistory()}</tbody></table>
      </div>
      <div class="seat-section" id="seatDateDetail"></div>`;
    document.getElementById('historySortBtn').addEventListener('click', () => {
      historyAsc = !historyAsc;
      document.getElementById('historySortBtn').textContent = `日期${historyAsc ? '升序 ↑' : '降序 ↓'}`;
      document.getElementById('historyBody').innerHTML = renderHistory();
      bindHistoryRows();
    });
    bindHistoryRows();
  } catch (e) {
    document.getElementById('seatBody').innerHTML = '<div style="padding:20px;color:var(--up)">加载失败</div>';
  }
}

// 近6个月上榜明细行点击 → 加载并展示该日期的席位明细
function bindHistoryRows() {
  const code = state.seatCode;
  document.querySelectorAll('#historyBody tr.hist-row').forEach((tr) => {
    tr.addEventListener('click', async (e) => {
      e.stopPropagation();
      const d2 = tr.dataset.date;
      document.querySelectorAll('#historyBody tr.hist-row').forEach((x) => x.classList.remove('hist-selected'));
      tr.classList.add('hist-selected');
      const detailEl = document.getElementById('seatDateDetail');
      if (!detailEl) return;
      detailEl.innerHTML = `<div style="padding:14px;color:var(--text-dim)">正在加载 ${d2} 席位明细…</div>`;
      try {
        const dd = await (await fetchTimeout(API.dragonTigerSeats(code, d2), {}, 25000)).json();
        const seatRow2 = (s) => `<tr><td>${s.name}</td><td class="num-up">${s.buy_wan}万</td><td class="num-down">${s.sell_wan}万</td><td>${s.net_wan}万</td></tr>`;
        const inst2 = dd.institution || {};
        detailEl.innerHTML = `
          <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;margin-bottom:8px">
            <h4 style="margin:0">📅 ${d2} 席位明细</h4>
            <span class="inst-card" style="padding:6px 12px">
              机构净买入：<b class="${inst2.net_wan >= 0 ? 'num-up' : 'num-down'}">${inst2.net_wan >= 0 ? '+' : ''}${inst2.net_wan}万</b>
              买入 ${inst2.buy_wan}万 ／ 卖出 ${inst2.sell_wan}万
            </span>
          </div>
          <div style="display:flex;gap:16px;flex-wrap:wrap">
            <div style="flex:1;min-width:280px"><h5>买入席位 TOP5</h5>
              <table class="seat-table"><thead><tr><th>营业部</th><th>买入</th><th>卖出</th><th>净额</th></tr></thead><tbody>${(dd.buy_seats || []).map(seatRow2).join('') || '<tr><td colspan="4" style="color:var(--text-faint)">无数据</td></tr>'}</tbody></table>
            </div>
            <div style="flex:1;min-width:280px"><h5>卖出席位 TOP5</h5>
              <table class="seat-table"><thead><tr><th>营业部</th><th>买入</th><th>卖出</th><th>净额</th></tr></thead><tbody>${(dd.sell_seats || []).map(seatRow2).join('') || '<tr><td colspan="4" style="color:var(--text-faint)">无数据</td></tr>'}</tbody></table>
            </div>
          </div>`;
      } catch (e2) {
        detailEl.innerHTML = `<div style="padding:14px;color:var(--down)">${d2} 明细加载失败，请稍后重试</div>`;
      }
    });
  });
}

// ===================== 个股研报 =====================
async function queryReport() {
  const val = document.getElementById('reportCode').value.trim();
  if (!val) { alert('请输入股票名称或 6 位代码，如：贵州茅台 / 600519'); return; }
  const meta = document.getElementById('reportMeta');
  const list = document.getElementById('reportList');
  // 6 位纯数字 → 直接按代码查询
  if (/^\d{6}$/.test(val)) {
    hideReportCand();
    return queryReportByCode(val);
  }
  // 名称/模糊 → 先搜索匹配股票
  meta.textContent = `正在搜索「${val}」…`;
  list.innerHTML = '';
  try {
    const r = await fetchTimeout(API.reportSearch(encodeURIComponent(val)), {}, 15000);
    const d = await r.json();
    const results = d.results || [];
    if (!results.length) {
      meta.innerHTML = '<span style="color:var(--text-dim)">未找到与「' + val + '」匹配的股票，请检查名称或代码</span>';
      return;
    }
    if (results.length === 1) {
      document.getElementById('reportCode').value = results[0].code;
      hideReportCand();
      return queryReportByCode(results[0].code, results[0].name);
    }
    showReportCand(results);   // 多个匹配 → 候选列表供选择
    meta.textContent = `找到 ${results.length} 只匹配股票，请选择：`;
  } catch (e) {
    meta.textContent = '❌ 搜索失败，请检查网络后重试';
  }
}

async function queryReportByCode(code, name) {
  const meta = document.getElementById('reportMeta');
  const list = document.getElementById('reportList');
  meta.textContent = `正在查询 ${code} 的研报…`;
  list.innerHTML = '';
  try {
    const r = await fetchTimeout(API.report(code), {}, 30000);
    const d = await r.json();
    if (d.error) { meta.textContent = `❌ ${d.error}`; return; }
    meta.innerHTML = d.count > 0
      ? `📑 <b>${d.name || name || d.code}</b>（${d.code}）最近一年研报 <b>${d.count}</b> 篇，点击条目可展开详情`
      : `📑 <b>${d.name || name || d.code}</b>（${d.code}）最近一年暂无研报`;
    renderReportList(list, d.reports || []);
  } catch (e) {
    meta.textContent = (e && e.name === 'AbortError') ? '❌ 查询超时，请稍后重试' : '❌ 查询失败，请检查网络后重试';
  }
}

// 名称搜索候选：显示匹配股票列表
function showReportCand(results) {
  const box = document.getElementById('reportCand');
  if (!box) return;
  box.innerHTML = results.map((r) =>
    `<div class="report-cand" data-code="${r.code}">${r.code}　${r.name || ''}</div>`).join('');
  box.classList.remove('hidden');
  box.querySelectorAll('.report-cand').forEach((c) => {
    c.addEventListener('click', () => {
      document.getElementById('reportCode').value = c.dataset.code;
      hideReportCand();
      queryReportByCode(c.dataset.code);
    });
  });
}

function hideReportCand() {
  const box = document.getElementById('reportCand');
  if (box) { box.classList.add('hidden'); box.innerHTML = ''; }
}

function renderReportList(container, reports) {
  if (!reports.length) {
    container.innerHTML = '<div class="report-empty">📭 最近一年没有研报记录<br><span style="font-size:12px;color:var(--text-faint)">可尝试搜索其他股票</span></div>';
    return;
  }
  container.innerHTML = reports.map((r) => `
    <div class="report-item" title="点击展开详情">
      <div class="report-head">
        <span class="report-date">${r.date}</span>
        <span class="report-rating">${r.rating || '—'}${r.rating_change && r.rating_change !== '-' ? `<em class="rating-change">（${r.rating_change}）</em>` : ''}</span>
      </div>
      <div class="report-title">${r.title}</div>
      <div class="report-foot">
        <span>🏢 ${r.org || '—'}</span>
        ${r.author ? `<span>👤 ${r.author}</span>` : ''}
        ${r.industry ? `<span>📂 ${r.industry}</span>` : ''}
        ${r.pdf_url ? `<a href="${r.pdf_url}" target="_blank" rel="noopener" class="report-pdf">📄 查看 PDF</a>` : ''}
      </div>
      <div class="report-detail hidden">
        ${r.target_price != null
          ? `<div class="rd-row">🎯 目标价：<b class="num-up">${r.target_price}</b>${r.target_low != null ? `<span class="rd-sub">（区间 ${r.target_low} ~ ${r.target_price}）</span>` : ''}</div>` : ''}
        ${r.eps_this != null
          ? `<div class="rd-row">📈 EPS 预测：今年 <b>${r.eps_this}</b>${r.eps_next != null ? ` ／ 明年 <b>${r.eps_next}</b>` : ''}${r.eps_next2 != null ? ` ／ 后年 <b>${r.eps_next2}</b>` : ''}</div>` : ''}
        ${r.stock_name ? `<div class="rd-row">🏷 标的：${r.stock_name}</div>` : ''}
      </div>
    </div>`).join('');
  // 点击条目展开/收起详情
  container.querySelectorAll('.report-item').forEach((item) => {
    item.addEventListener('click', (e) => {
      if (e.target.closest('a')) return;
      const dt = item.querySelector('.report-detail');
      if (dt) dt.classList.toggle('hidden');
    });
  });
}

function closeSeat() {
  document.getElementById('seatModal').classList.add('hidden');
}

// ===================== 热点新闻 =====================
function renderDailyNews(d, keepKw) {
  const kw = (keepKw || '').trim();
  document.getElementById('eventStats').innerHTML =
    `每日新闻 <b>${d.date}</b>（全天 00:00~23:59）· 共 <b>${d.count}</b> 条（★ 为重点）` +
    (kw ? ` · 🔍 筛选「<b>${kw}</b>」命中 <b>${filterNewsCount(d, kw)}</b> 条` : '');
  // 首次渲染：搜索框 + 列表容器；之后输入只更新列表（不重建输入框，保持焦点，支持完整关键词）
  if (!document.getElementById('newsList')) {
    document.getElementById('eventContent').innerHTML = `
      <div class="news-search-bar">
        <input type="text" id="newsSearch" placeholder="🔍 输入关键字过滤新闻（标题/摘要/股票代码，支持中英文/数字混合）…" autocomplete="off">
      </div>
      <div id="newsList"></div>`;
    document.getElementById('newsSearch').addEventListener('input', (e) => renderNewsList(d, e.target.value));
  } else {
    document.getElementById('newsSearch').value = kw;
  }
  renderNewsList(d, kw);
}

function filterNewsCount(d, kw) {
  return filterNews(d, kw).length;
}

function filterNews(d, kw) {
  const all = d.news || [];
  if (!kw) return all;
  return all.filter((n) =>
    (n.title || '').includes(kw) ||
    (n.summary || '').includes(kw) ||
    (n.stocks || []).some((c) => c.includes(kw)));
}

function renderNewsList(d, kw) {
  const news = filterNews(d, kw);

  // 按时间段归并：盘前 / 盘中 / 盘后
  const bucket = (time) => {
    const hm = (time || '').slice(11, 16);   // "HH:MM"
    if (hm < '09:30') return 'pre';          // 盘前
    if (hm <= '15:00') return 'intraday';    // 盘中（含午间）
    return 'post';                           // 盘后
  };
  const GROUPS = [
    { key: 'pre', zh: '盘前（00:00–09:29）' },
    { key: 'intraday', zh: '盘中（09:30–15:00）' },
    { key: 'post', zh: '盘后（15:00–23:59）' },
  ];
  const grouped = { pre: [], intraday: [], post: [] };
  news.forEach((n) => grouped[bucket(n.time)] && grouped[bucket(n.time)].push(n));

  const itemHtml = (n) => {
    const star = n.important ? '<span style="color:var(--resonance)">★</span>' : '<span style="color:var(--text-faint)">·</span>';
    const stockTags = (n.stocks || []).map((c) => `<span class="tag tag-tf news-stock" data-code="${c}">${c}</span>`).join('');
    return `<div class="news-item">
      <div class="news-time">${star} ${n.time}</div>
      <div class="news-body">
        <div class="news-title">${n.title}</div>
        ${n.summary ? `<div class="news-summary">${n.summary}</div>` : ''}
        ${stockTags ? `<div class="news-stocks">${stockTags}</div>` : ''}
      </div>
    </div>`;
  };
  const html = GROUPS.map((g) => {
    const list = grouped[g.key] || [];
    if (!list.length) return '';
    return `<div class="news-group">
      <div class="news-group-head">${g.zh} · ${list.length} 条</div>
      ${list.map(itemHtml).join('')}
    </div>`;
  }).join('');

  const listEl = document.getElementById('newsList');
  if (listEl) {
    listEl.innerHTML = html || '<div style="padding:40px;color:var(--text-faint);text-align:center">' + (kw ? '没有匹配「' + kw + '」的新闻' : '暂无当日新闻') + '</div>';
  }
  document.querySelectorAll('#newsList .news-stock[data-code]').forEach((el) => {
    el.addEventListener('click', (e) => { e.stopPropagation(); openKline(el.dataset.code, 'daily'); });
  });
}

// ===================== 涨停 封板率（标题旁内联）/ 打开 =====================
function renderTitleSealRate(dir, d) {
  const el = document.getElementById('eventTitleStats');
  if (!el) return;
  const kw = '涨停';
  const fmt = (s) => {
    const t = s || {};
    return `今日${kw}数${t.board_count ?? 0}，${kw}打开${t.opened_count ?? 0}，封板率${t.seal_rate != null ? t.seal_rate + '%' : '—'}`;
  };
  const today = d.today || {};
  el.innerHTML =
    `<div class="ts-line">${fmt(today)}</div>`
    + `<div class="ts-formula">封板率=封板${kw}数÷(封板${kw}数+${kw}打开数)，随行情实时更新</div>`;
}

function clearTitleSealRate() {
  const el = document.getElementById('eventTitleStats');
  if (el) el.innerHTML = '';
}

function renderOpened(d) {
  const kw = '涨停打开';
  const rowsOf = (s) => (s && s.stocks || []).map((r) => {
    const chgCls = r.change_pct >= 0 ? 'num-up' : 'num-down';
    return `<tr class="clickable" data-code="${r.code}">
      <td class="cell-code">${r.code}</td><td>${r.name}</td><td>${r.market_zh}</td>
      <td class="${chgCls}">${r.change_pct >= 0 ? '+' : ''}${r.change_pct}%</td><td>${r.close}</td></tr>`;
  }).join('');
  const section = (label, s) => {
    const rows = rowsOf(s);
    const empty = '<tr><td colspan="5" style="text-align:center;color:var(--text-faint);padding:30px">当日无' + kw + '</td></tr>';
    return `<div class="opened-section">
      <div class="opened-head">${label}${kw} · <b>${s ? s.date : ''}</b>（${s ? s.count : 0} 只）</div>
      <table class="event-table"><thead><tr><th>代码</th><th>名称</th><th>板块</th><th>涨跌幅</th><th>收盘价</th></tr></thead><tbody>${rows || empty}</tbody></table>
    </div>`;
  };
  document.getElementById('eventStats').innerHTML = `${kw} = 盘中触及涨停但收盘未封住`;
  document.getElementById('eventContent').innerHTML = section('今日', d.today);
  document.querySelectorAll('#eventContent tr[data-code]').forEach((tr) => {
    tr.addEventListener('click', () => openKline(tr.dataset.code, 'daily'));
  });
}

// ===================== 市场分析 =====================
function renderMarket(d) {
  const fmtWan = (v) => (v == null ? '—' : (v >= 1e4 ? (v / 1e4).toFixed(2) + '亿' : v.toFixed(0) + '万'));
  const fmtHand = (v) => (v == null ? '—' : (v >= 1e4 ? (v / 1e4).toFixed(2) + '亿手' : v.toFixed(0) + '手'));
  const fmtYuan = (v) => (v == null ? '—' : (v >= 1e8 ? (v / 1e8).toFixed(2) + '亿' : (v / 1e4).toFixed(0) + '万'));
  const cards = (d.indices || []).map((ix) => {
    const up = ix.change_pct >= 0;
    const cls = up ? 'num-up' : 'num-down';
    const sign = up ? '+' : '';
    const volChg = (ix.volume_today != null && ix.volume_yesterday)
      ? ((ix.volume_today - ix.volume_yesterday) / ix.volume_yesterday * 100) : null;
    return `<div class="idx-card">
      <div class="idx-head"><span class="idx-name">${ix.name}</span><span class="idx-code">${ix.code}</span></div>
      <div class="idx-price ${cls}">${ix.price.toFixed(2)}</div>
      <div class="idx-chg ${cls}">${sign}${ix.change.toFixed(2)}　${sign}${ix.change_pct.toFixed(2)}%</div>
      <div class="idx-meta">
        <div><span>今开</span><b>${ix.open.toFixed(2)}</b></div>
        <div><span>最高</span><b>${ix.high.toFixed(2)}</b></div>
        <div><span>最低</span><b>${ix.low.toFixed(2)}</b></div>
        <div><span>昨收</span><b>${ix.pre_close.toFixed(2)}</b></div>
        <div><span>成交量(今)</span><b>${fmtHand(ix.volume_today)}</b></div>
        <div><span>成交量(昨)</span><b>${fmtHand(ix.volume_yesterday)}</b></div>
        <div><span>量比</span><b class="${volChg != null && volChg > 0 ? 'num-up' : 'num-down'}">${volChg != null ? (volChg > 0 ? '+' : '') + volChg.toFixed(1) + '%' : '—'}</b></div>
        <div><span>成交额</span><b>${fmtWan(ix.amount_today_wan)}</b></div>
      </div>
    </div>`;
  }).join('');
  document.getElementById('eventStats').innerHTML = `更新于 ${d.updated || '—'}`;
  document.getElementById('eventContent').innerHTML = `
    <div class="market-kline">
      <div class="kline-toolbar">
        <div class="kline-idx-chips" id="klineIdxChips">
          ${INDEXES.map(([sym, nm]) =>
            `<span class="kline-chip ${sym === state.marketIdx ? 'active' : ''}" data-sym="${sym}">${nm}</span>`).join('')}
        </div>
        <div class="kline-tf-switch">
          ${['day', 'week', 'month'].map((tf) =>
            `<button class="tf-btn ${tf === state.marketTf ? 'active' : ''}" data-tf="${tf}">${{ day: '日K', week: '周K', month: '月K' }[tf]}</button>`).join('')}
        </div>
      </div>
      <div class="kline-chart" id="indexKlineChart">加载中…</div>
      <div class="kline-legend-hint">MA5 / MA10 / MA20 / MA120 / MA250 均线 · ▲▼ 三角标记为跳空缺口</div>
    </div>
    <div class="idx-grid">${cards || '<div style="padding:40px;color:var(--text-faint);text-align:center">暂无指数数据</div>'}</div>`;
  // K 线图：指数选择 + 级别切换 + 渲染
  bindKlineToolbar();
  renderIndexKline(state.marketIdx, state.marketTf);
}

// 关注指数（与后端 _INDICES 一致）
const INDEXES = [
  ['sh000001', '上证指数'], ['sz399001', '深证成指'], ['sz399006', '创业板指'],
  ['sh000688', '科创50'], ['bj899050', '北证50'], ['sh000300', '沪深300'],
  ['sh000016', '上证50'], ['sh000852', '中证1000'],
];

function bindKlineToolbar() {
  document.querySelectorAll('#klineIdxChips .kline-chip').forEach((c) => {
    c.addEventListener('click', () => {
      state.marketIdx = c.dataset.sym;
      document.querySelectorAll('#klineIdxChips .kline-chip').forEach((x) => x.classList.toggle('active', x === c));
      renderIndexKline(state.marketIdx, state.marketTf);
    });
  });
  document.querySelectorAll('.kline-tf-switch .tf-btn').forEach((b) => {
    b.addEventListener('click', () => {
      state.marketTf = b.dataset.tf;
      document.querySelectorAll('.kline-tf-switch .tf-btn').forEach((x) => x.classList.toggle('active', x === b));
      renderIndexKline(state.marketIdx, state.marketTf);
    });
  });
}

// 指数 K 线图（日/周/月 + 成交量）
async function renderIndexKline(symbol, tf) {
  const el = document.getElementById('indexKlineChart');
  if (!el) return;
  el.style.height = '440px';
  el.innerHTML = '<div class="kline-empty">加载中…</div>';
  try {
    const r = await fetchTimeout(API.marketKline(symbol, tf), {}, 20000);
    const d = await r.json();
    if (d.error || !d.kline || !d.kline.length) {
      const tfZh = { day: '日', week: '周', month: '月' }[tf] || '';
      el.innerHTML = `<div class="kline-empty">暂无 ${d.name || symbol} 的${tfZh}K 数据</div>`;
      return;
    }
    drawIndexKline(el, d);
  } catch (e) {
    el.innerHTML = '<div class="kline-empty">⏱ 加载失败或超时，请稍后重试</div>';
  }
}

function drawIndexKline(el, d) {
  if (!window.echarts) { el.innerHTML = '<div class="kline-empty">图表组件加载失败</div>'; return; }
  if (state.marketChart) { state.marketChart.dispose(); state.marketChart = null; }
  const chart = echarts.init(el);
  state.marketChart = chart;
  // 后端 kline: [date, open, close, high, low]
  const dates = d.kline.map((k) => k[0]);
  const kdata = d.kline.map((k) => [k[1], k[2], k[4], k[3]]);   // candlestick: [open, close, low, high]
  const vols = d.volume.map((v) => ({
    value: v[1],
    itemStyle: { color: v[2] >= 0 ? '#f23645' : '#26a69a' },   // 涨红跌绿（A股）
  }));
  // 均线 MA5/10/20/120/250（收盘价 k[2]）
  const calcMA = (n) => dates.map((dt, i) => {
    if (i < n - 1) return null;
    let s = 0;
    for (let j = i - n + 1; j <= i; j++) s += d.kline[j][2];
    return +(s / n).toFixed(2);
  });
  // 跳空缺口：向上跳空（今低>昨高）红色▲；向下跳空（今高<昨低）绿色▼
  const gapPoints = [];
  for (let i = 1; i < d.kline.length; i++) {
    const prev = d.kline[i - 1], cur = d.kline[i];
    if (cur[4] > prev[3]) {
      gapPoints.push({ coord: [cur[0], cur[4]], symbol: 'triangle', symbolRotate: 0, symbolSize: 9, itemStyle: { color: '#f23645' } });
    } else if (cur[3] < prev[4]) {
      gapPoints.push({ coord: [cur[0], cur[3]], symbol: 'triangle', symbolRotate: 180, symbolSize: 9, itemStyle: { color: '#26a69a' } });
    }
  }
  chart.setOption({
    animation: false,
    backgroundColor: 'transparent',
    tooltip: {
      trigger: 'axis', axisPointer: { type: 'cross' },
      backgroundColor: '#1f2430', borderColor: '#333', textStyle: { color: '#ddd', fontSize: 12 },
      formatter: (ps) => {
        const i = ps[0].dataIndex;
        const k = d.kline[i];
        const v = d.volume[i];
        const cls = (c) => (c >= 0 ? '#f23645' : '#26a69a');
        const chg = ((k[2] - k[1]) / k[1] * 100).toFixed(2);
        return `<b>${k[0]}</b><br/>开 ${k[1].toFixed(2)}　收 ${k[2].toFixed(2)}<br/>
          高 ${k[3].toFixed(2)}　低 ${k[4].toFixed(2)}<br/>
          涨跌 <span style="color:${cls(k[2] - k[1])}">${k[2] >= k[1] ? '+' : ''}${chg}%</span><br/>
          成交量 ${v ? (v[1] / 1e8).toFixed(2) + '亿手' : '—'}`;
      },
    },
    legend: { data: [d.name, 'MA5', 'MA10', 'MA20', 'MA120', 'MA250'], textStyle: { color: '#999', fontSize: 11 }, top: 0 },
    axisPointer: { link: [{ xAxisIndex: 'all' }], label: { backgroundColor: '#777' } },
    grid: [
      { left: 64, right: 24, top: 30, height: '54%' },
      { left: 64, right: 24, top: '69%', height: '15%' },
    ],
    xAxis: [
      { type: 'category', data: dates, gridIndex: 0, boundaryGap: true,
        axisLine: { lineStyle: { color: '#3a3f4b' } }, axisLabel: { color: '#999', fontSize: 11 } },
      { type: 'category', data: dates, gridIndex: 1, axisLabel: { show: false },
        axisLine: { lineStyle: { color: '#3a3f4b' } } },
    ],
    yAxis: [
      { scale: true, gridIndex: 0, splitLine: { lineStyle: { color: '#262b36' } },
        axisLabel: { color: '#999', fontSize: 11 } },
      { gridIndex: 1, splitNumber: 2, axisLabel: { show: false }, splitLine: { show: false } },
    ],
    dataZoom: [
      { type: 'inside', xAxisIndex: [0, 1], start: 30, end: 100 },
      { type: 'slider', xAxisIndex: [0, 1], top: '90%', height: 14,
        start: 30, end: 100, borderColor: '#333', backgroundColor: '#1a1f2b',
        fillerColor: 'rgba(59,130,246,.15)', textStyle: { color: '#999', fontSize: 10 } },
    ],
    series: [
      {
        name: d.name, type: 'candlestick', data: kdata,
        itemStyle: { color: '#f23645', color0: '#26a69a', borderColor: '#f23645', borderColor0: '#26a69a' },
        markPoint: { data: gapPoints, label: { show: false } },
      },
      { name: 'MA5', type: 'line', data: calcMA(5), smooth: true, showSymbol: false, lineStyle: { width: 1, color: '#f5a623' } },
      { name: 'MA10', type: 'line', data: calcMA(10), smooth: true, showSymbol: false, lineStyle: { width: 1, color: '#4c8dff' } },
      { name: 'MA20', type: 'line', data: calcMA(20), smooth: true, showSymbol: false, lineStyle: { width: 1, color: '#b06ce0' } },
      { name: 'MA120', type: 'line', data: calcMA(120), smooth: true, showSymbol: false, lineStyle: { width: 1, color: '#26a69a' } },
      { name: 'MA250', type: 'line', data: calcMA(250), smooth: true, showSymbol: false, lineStyle: { width: 1.5, color: '#f23645' } },
      { name: '成交量', type: 'bar', xAxisIndex: 1, yAxisIndex: 1, data: vols, barWidth: '60%' },
    ],
  });
  const onResize = () => { if (state.marketChart) state.marketChart.resize(); };
  window.removeEventListener('resize', onResize);
  window.addEventListener('resize', onResize);
}

// ===================== 市场分析报告 =====================

// ===================== 报告统计与图表（纯 SVG，无外部依赖，离线可看）=====================
const REPORT_COLORS = ['#f23645', '#e8833a', '#d4a72c', '#4a9e5c', '#26a69a',
  '#2f7ed8', '#5b6bd4', '#8e5bd4', '#c04a9e', '#7a8794'];

// 汇总筛选结果：行业/形态/级别分布、涨跌与量能概况
function reportStats() {
  const rows = state.results || [];
  const stockMap = new Map();
  const indMap = new Map();
  const patMap = new Map();
  const tfMap = { '日线': 0, '周线': 0, '月线': 0 };
  let chgSum = 0, chgCnt = 0, volSum = 0, volCnt = 0, up = 0, down = 0;

  for (const r of rows) {
    if (!r || !r.code) continue;
    if (!stockMap.has(r.code)) stockMap.set(r.code, []);
    stockMap.get(r.code).push(r);

    const ind = r.industry || '未分类';
    indMap.set(ind, (indMap.get(ind) || 0) + 1);
    patMap.set(r.pattern_zh, (patMap.get(r.pattern_zh) || 0) + 1);
    if (tfMap[r.timeframe_zh] !== undefined) tfMap[r.timeframe_zh] += 1;

    if (typeof r.latest_change_pct === 'number') {
      chgSum += r.latest_change_pct; chgCnt += 1;
      if (r.latest_change_pct >= 0) up += 1; else down += 1;
    }
    const v = (r.volume_ratio_prev !== undefined && r.volume_ratio_prev !== null)
      ? r.volume_ratio_prev : r.volume_ratio;
    if (typeof v === 'number') { volSum += v; volCnt += 1; }
  }

  const industries = [...indMap.entries()].map(([name, value]) => ({ name, value }))
    .sort((a, b) => b.value - a.value);
  const patterns = [...patMap.entries()].map(([name, value]) => ({ name, value }))
    .sort((a, b) => b.value - a.value);
  const resonance = [...stockMap.values()].filter((g) => g.some((r) => r.resonance)).length;

  return {
    total: rows.length,
    stocks: stockMap.size,
    industries, patterns, tfMap, resonance,
    avgChg: chgCnt ? chgSum / chgCnt : 0,
    avgVol: volCnt ? volSum / volCnt : 0,
    up, down,
    upRatio: chgCnt ? up / chgCnt : 0,
    topInd: industries[0] || null,
    topIndRatio: industries.length && rows.length ? industries[0].value / rows.length : 0,
  };
}

// 树状图：面积 = 信号条数。二分切分（交替横竖），块越大代表该行业信号越多
function svgTreemap(items, W, H, maxCells = 12) {
  // 只画 Top N，不聚合「其他」—— 长尾聚起来往往占掉 80%+ 面积，
  // 真正靠前的题材会被压成细条看不见（用户反馈过这个问题）
  const top = items.slice(0, maxCells);
  if (!top.length) return '';
  const total = top.reduce((s, i) => s + i.value, 0) || 1;
  const rects = [];
  const layout = (arr, x, y, w, h, vertical) => {
    if (!arr.length) return;
    if (arr.length === 1) { rects.push({ ...arr[0], x, y, w, h }); return; }
    const sum = arr.reduce((s, i) => s + i.value, 0) || 1;
    let acc = 0, idx = 1;
    for (let i = 0; i < arr.length; i++) {
      acc += arr[i].value;
      if (acc >= sum / 2) { idx = i + 1; break; }
    }
    idx = Math.min(Math.max(idx, 1), arr.length - 1);
    const a = arr.slice(0, idx), b = arr.slice(idx);
    const ratio = a.reduce((s, i) => s + i.value, 0) / sum;
    if (vertical) {
      layout(a, x, y, w * ratio, h, !vertical);
      layout(b, x + w * ratio, y, w * (1 - ratio), h, !vertical);
    } else {
      layout(a, x, y, w, h * ratio, !vertical);
      layout(b, x, y + h * ratio, w, h * (1 - ratio), !vertical);
    }
  };
  layout(top, 0, 0, W, H, W >= H);

  const cells = rects.map((r, i) => {
    const color = r.other ? '#b8bcc4' : REPORT_COLORS[i % REPORT_COLORS.length];
    const pct = (r.value / total * 100).toFixed(1);
    const showLabel = r.w > 62 && r.h > 30;
    const showPct = r.w > 62 && r.h > 46;
    return `<g><title>${r.name}：${r.value} 条（${pct}%）</title>`
      + `<rect x="${r.x}" y="${r.y}" width="${Math.max(0, r.w - 2)}" height="${Math.max(0, r.h - 2)}" rx="3" fill="${color}" opacity="0.93"/>`
      + (showLabel ? `<text x="${r.x + 7}" y="${r.y + 17}" font-size="11.5" fill="#fff" font-weight="600">${r.name}</text>` : '')
      + (showPct ? `<text x="${r.x + 7}" y="${r.y + 32}" font-size="10.5" fill="#fff" opacity="0.88">${r.value} 条 · ${pct}%</text>` : '')
      + `</g>`;
  }).join('');

  return `<svg viewBox="0 0 ${W} ${H}" width="100%" style="max-width:${W}px;height:auto;display:block;border-radius:6px">${cells}</svg>`;
}

// 环形占比图：Top 8 行业 + 其他
function svgDonut(items, size = 190, maxSlices = 8) {
  // 同上：只展示 Top N，不把长尾塞成「其他」，否则整块占比失真
  const top = items.slice(0, maxSlices);
  if (!top.length) return '';
  const total = top.reduce((s, i) => s + i.value, 0) || 1;
  const R = 68, SW = 26, cx = size / 2, cy = size / 2;
  const circ = 2 * Math.PI * R;
  let offset = 0;
  const arcs = top.map((it, i) => {
    const len = it.value / total * circ;
    const color = it.other ? '#b8bcc4' : REPORT_COLORS[i % REPORT_COLORS.length];
    const seg = `<circle cx="${cx}" cy="${cy}" r="${R}" fill="none" stroke="${color}" stroke-width="${SW}"
      stroke-dasharray="${len} ${circ - len}" stroke-dashoffset="${-offset}"
      transform="rotate(-90 ${cx} ${cy})"><title>${it.name}：${it.value} 条</title></circle>`;
    offset += len;
    return seg;
  }).join('');
  const legend = top.map((it, i) => {
    const color = it.other ? '#b8bcc4' : REPORT_COLORS[i % REPORT_COLORS.length];
    return `<div style="display:flex;align-items:center;gap:6px;font-size:12px;margin:4px 0">
      <span style="width:10px;height:10px;border-radius:2px;background:${color};flex:0 0 auto"></span>
      <span style="min-width:86px">${it.name}</span>
      <span style="color:#888">${it.value} 条 · ${(it.value / total * 100).toFixed(1)}%</span></div>`;
  }).join('');
  return `<div style="display:flex;gap:22px;align-items:center;flex-wrap:wrap">
    <svg viewBox="0 0 ${size} ${size}" width="${size}" height="${size}" style="flex:0 0 auto">
      ${arcs}
      <text x="${cx}" y="${cy - 2}" text-anchor="middle" font-size="21" font-weight="700" fill="#1a1a1a">${total}</text>
      <text x="${cx}" y="${cy + 15}" text-anchor="middle" font-size="11" fill="#8a8f99">条信号</text>
    </svg>
    <div>${legend}</div></div>`;
}

// 横向柱状图：长度按最大值归一化（看得清相对高低），占比按全量算（反映真实份额）
// 横向柱状图：长度按最大值归一化，占比按全量算（真实份额）
// maxRows<=0 列全部；kind 用于区分行业/题材的成员数据（点击展开时按 kind+name 取）
function svgBars(items, maxRows = 10, labelWidth = 96, showPct = false, detailFn = null, kind = '') {
  const top = maxRows > 0 ? items.slice(0, maxRows) : items;
  if (!top.length) return '';
  const max = Math.max(...top.map((i) => i.value)) || 1;
  const totalAll = items.reduce((s, i) => s + i.value, 0) || 1;
  return top.map((it, i) => {
    const w = Math.max(1.5, (it.value / max) * 100);
    const pct = showPct
      ? ` <span class="b-pct">${(it.value / totalAll * 100).toFixed(1)}%</span>` : '';
    const color = REPORT_COLORS[i % REPORT_COLORS.length];
    const inner = `<span class="b-label" style="width:${labelWidth}px">${i + 1}. ${it.name}</span>
      <span class="b-track"><span class="b-fill" style="width:${w}%;background:${color}"></span></span>
      <span class="b-val">${it.value} 条${pct}</span>`;
    if (!detailFn) return `<div class="bar-row">${inner}</div>`;
    return `<details class="bar-item" data-kind="${kind}" data-name="${it.name}">
      <summary>${inner}<span class="bar-caret">▸</span></summary>
      <div class="m-slot"></div>
    </details>`;
  }).join('');
}

// 把结果按「行业」或「概念」分组 → { 名称: [信号行] }，用于柱状图点击展开
function groupMembers(rows, keyFn) {
  const m = new Map();
  for (const r of rows) {
    for (const k of (keyFn(r) || [])) {
      if (!k) continue;
      if (!m.has(k)) m.set(k, []);
      m.get(k).push(r);
    }
  }
  return m;
}

// 成员数据压成紧凑数组 [代码, 名称, 级别, 形态, 涨跌幅]，由报告里的 JS 按需渲染，
// 比预渲染 HTML 省 4/5 体积（500+ 题材全展开会有上万行）
function memberData(map) {
  const out = {};
  for (const [name, list] of map) {
    out[name] = (list || []).map((r) => [
      r.code, r.name || '', r.timeframe_zh || '', r.pattern_zh || '',
      Math.round((r.latest_change_pct ?? 0) * 100) / 100,
    ]);
  }
  return out;
}

// 基于统计给出结论（规则生成，不做预测，只做结构解读）
function reportAdvice(s) {
  const out = [];
  if (s.topInd) {
    const pct = (s.topIndRatio * 100).toFixed(1);
    if (s.topIndRatio >= 0.2) {
      out.push(`<b>板块效应明显</b>：信号最集中在「${s.topInd.name}」，占 ${pct}%（${s.topInd.value} 条）。同行业多股同时出形态，通常是板块层面的资金推动，优先在这个方向里挑级别高、位置低的标的，比分散选股更有效率。`);
    } else {
      out.push(`<b>分布偏分散</b>：最大行业「${s.topInd.name}」只占 ${pct}%（${s.topInd.value} 条），更像个股行情而非板块行情，按个股结构选，不要按行业押注。`);
    }
  }
  const resRatio = s.stocks ? s.resonance / s.stocks : 0;
  if (s.resonance === 0) {
    out.push(`<b>没有共振</b>：全部是单级别信号，级别之间没有相互确认，假信号概率偏高，建议等下一根 K 线确认方向后再动。`);
  } else if (resRatio >= 0.25) {
    out.push(`<b>共振比例较高</b>：${s.resonance} 只股票在多个级别同时出信号（占 ${(resRatio * 100).toFixed(0)}%），说明这些标的的趋势一致性较强，持续性通常优于单级别信号，可优先关注。`);
  } else {
    out.push(`<b>共振偏少</b>：只有 ${s.resonance} 只（${(resRatio * 100).toFixed(0)}%）多级别共振，其余是单级别信号，切换级别看时注意假信号。`);
  }
  const dir = s.upRatio >= 0.6 ? '整体偏多头，可留意形态突破后的续涨'
    : (s.upRatio <= 0.4 ? '偏空信号居多，不宜追高，优先考虑规避'
      : '多空相对均衡，方向要结合大盘和个股位置判断');
  out.push(`<b>方向与涨幅</b>：看涨 ${s.up} 条 / 看跌 ${s.down} 条，平均最新涨跌幅 ${s.avgChg >= 0 ? '+' : ''}${s.avgChg.toFixed(2)}%。${dir}。`);
  if (s.avgVol >= 2) {
    out.push(`<b>量能配合较好</b>：平均较前量 ${s.avgVol.toFixed(2)} 倍，信号当天普遍明显放量，形态的有效性相对更高。`);
  } else if (s.avgVol < 1.2) {
    out.push(`<b>量能不足</b>：平均较前量只有 ${s.avgVol.toFixed(2)} 倍，多数信号没有得到放量确认，需要警惕诱多或诱空。`);
  }
  return out;
}

// 概念（题材）统计：一只股票常属多个概念，按「信号条数 × 概念标签」计数，
// 所以各项占比合计会超过 100%，这是多标签数据的正常表现
function conceptStats(conceptMap) {
  const rows = state.results || [];
  const cnt = new Map();
  let covered = 0;
  for (const r of rows) {
    const list = (conceptMap && conceptMap[r.code]) || [];
    if (list.length) covered += 1;
    for (const c of list) cnt.set(c, (cnt.get(c) || 0) + 1);
  }
  const items = [...cnt.entries()].map(([name, value]) => ({ name, value }))
    .sort((a, b) => b.value - a.value);
  return { items, covered, total: rows.length, tags: items.length };
}

// ===================== 生成筛选报告 =====================
async function generateReport() {
  if (!state.results.length) return;
  const btn = document.getElementById('reportBtn');
  const btnText = btn ? btn.textContent : '';
  const setBusy = (txt) => { if (btn) { btn.disabled = true; btn.textContent = txt; } };
  const clearBusy = () => { if (btn) { btn.disabled = false; btn.textContent = btnText; } };
  setBusy('⏳ 准备中…');

  // 概念数据：首次全量构建约 15 秒（531 个概念板块），之后读 7 天缓存秒回
  const allCodes = [...new Set(state.results.map((r) => r.code).filter(Boolean))];
  let conceptMap = {};
  let conceptInfo = null;
  try {
    setBusy('⏳ 加载概念数据…');
    const cr = await fetchTimeout(API.concepts(allCodes.join(',')), {}, 120000);
    const cd = await cr.json();
    conceptMap = cd.map || {};
    conceptInfo = cd.info || null;
  } catch (e) {
    conceptMap = {};   // 概念拉取失败不影响报告主体
  }
  setBusy('⏳ 生成报告…');

  const st = state.scanStats || {};
  const stat = reportStats();
  const results = [...state.results].sort((a, b) => (b.latest_change_pct ?? 0) - (a.latest_change_pct ?? 0));
  const all = results;
  const resonanceStocks = [...new Set(state.results.filter((r) => r.resonance).map((r) => r.code + ' ' + r.name))];
  const upCount = state.results.filter((r) => r.direction === 'bullish').length;
  const downCount = state.results.filter((r) => r.direction === 'bearish').length;
  const now = new Date().toLocaleString('zh-CN');

  const cStat = conceptStats(conceptMap);
  // 行业 / 题材 → 成员信号，供柱状图点击展开
  const indMembers = groupMembers(all, (r) => [r.industry || '未分类']);
  const conMembers = groupMembers(all, (r) => conceptMap[r.code] || []);
  const memberJson = JSON.stringify({
    ind: memberData(indMembers),
    con: memberData(conMembers),
  }).replace(/</g, '\\u003c');
  const industryBars = svgBars(stat.industries, 0, 120, true, () => '', 'ind');
  const conceptBars = svgBars(cStat.items, 0, 120, true, () => '', 'con');
  const barsHtml = svgBars(stat.patterns, 10, 96, false);
  const advice = reportAdvice(stat);
  const tfLine = Object.entries(stat.tfMap).filter(([, v]) => v > 0)
    .map(([k, v]) => `${k} ${v} 条`).join(' · ');

  // 表格单元格带 data-v（排序用的原始值），表头点击即可重排
  const rows = all.map((r) => {
    const chg = r.latest_change_pct ?? 0;
    const tfChg = r.tf_change_pct ?? 0;
    const vol = r.volume_ratio_prev ?? r.volume_ratio ?? 0;
    return `<tr>
      <td data-v="${r.code}">${r.code}</td>
      <td data-v="${r.name || ''}">${r.name}</td>
      <td data-v="${r.market_zh || ''}">${r.market_zh}</td>
      <td data-v="${r.timeframe || ''}">${r.timeframe_zh}</td>
      <td data-v="${r.pattern_zh || ''}">${r.pattern_zh}</td>
      <td data-v="${r.industry || ''}">${r.industry || '—'}</td>
      <td data-v="${chg}" class="${chg >= 0 ? 'up' : 'down'}">${chg >= 0 ? '+' : ''}${chg.toFixed(2)}%</td>
      <td data-v="${tfChg}" class="${tfChg >= 0 ? 'up' : 'down'}">${tfChg >= 0 ? '+' : ''}${tfChg.toFixed(2)}%</td>
      <td data-v="${vol}">${vol}×</td>
      <td data-v="${r.resonance ? 1 : 0}">${r.resonance ? '✓' : ''}</td>
    </tr>`;
  }).join('');

  const html = `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8">
  <title>A股蜡烛图形态筛选报告</title>
  <style>
    body{font-family:'PingFang SC','Microsoft YaHei',sans-serif;max-width:1020px;margin:0 auto;padding:26px;color:#1a1a1a;background:#fff;line-height:1.6}
    h1{font-size:22px;border-bottom:3px solid #f23645;padding-bottom:10px;margin-bottom:6px}
    h2{font-size:16px;margin:26px 0 12px;padding-left:9px;border-left:3px solid #f23645}
    .meta{color:#8a8f99;font-size:13px;margin-bottom:14px}
    .summary{display:flex;gap:12px;flex-wrap:wrap;margin:18px 0}
    .card{flex:1;min-width:112px;background:#f7f8fa;border:1px solid #e8eaed;border-radius:8px;padding:13px;text-align:center}
    .card .num{font-size:23px;font-weight:700;color:#f23645;line-height:1.2}
    .card .lbl{font-size:12px;color:#7a8794;margin-top:4px}
    .chart-box{border:1px solid #eceef1;border-radius:8px;padding:14px;margin:10px 0}
    .advice{margin:0;padding-left:20px}
    .advice li{margin:9px 0;font-size:13.5px;color:#33383f}
    .advice b{color:#1a1a1a}
    table{width:100%;border-collapse:collapse;font-size:12.5px;margin-top:12px}
    th{background:#f7f8fa;text-align:left;padding:8px 9px;border-bottom:2px solid #e8eaed;position:sticky;top:0}
    td{padding:6px 9px;border-bottom:1px solid #f2f3f5}
    tr:hover td{background:#fafbfc}
    .up{color:#f23645} .down{color:#26a69a}
    .disclaimer{margin-top:26px;padding:12px;background:#fff8f0;border:1px solid #fde8c8;border-radius:6px;color:#8a6d3b;font-size:12px}
    .tag{display:inline-block;padding:2px 8px;border-radius:4px;font-size:12px;background:#f0f1f3;margin:3px 4px 3px 0}
    .grid2{display:flex;gap:16px;flex-wrap:wrap;align-items:flex-start}
    .grid2>div{flex:1;min-width:300px}
    .chart-note{font-size:12px;color:#8a8f99;margin-top:8px}
    /* 可折叠区块（全部信号表） */
    .sec>summary{list-style:none;cursor:pointer}
    .sec>summary::-webkit-details-marker{display:none}
    .sec>summary:hover h2{color:#f23645}
    .sec-caret{display:inline-block;margin-left:6px;font-size:11px;color:#b0b6bd;transition:transform .15s}
    .sec:not([open]) .sec-caret{transform:rotate(-90deg)}
    .sec table{margin-top:4px}
    /* 表头可排序 */
    #sigTable th{user-select:none;white-space:nowrap}
    #sigTable th:hover{background:#f0f1f4;color:#f23645}
    #sigTable th[data-dir="asc"]::after{content:' ↑';color:#f23645}
    #sigTable th[data-dir="desc"]::after{content:' ↓';color:#f23645}
    /* 可点击展开的柱状图行 */
    .bar-item summary::-webkit-details-marker{display:none}
    .bar-item summary:hover span{filter:brightness(.97)}
    .bar-caret{width:12px;flex:0 0 auto;color:#b0b6bd;font-size:10px;transition:transform .15s}
    .bar-item[open] .bar-caret{transform:rotate(90deg)}
    .m-box{max-height:260px;overflow:auto;margin:2px 0 10px 0;padding:6px 10px;background:#fafbfc;border:1px solid #eceef1;border-radius:6px}
    .m-row{display:flex;align-items:center;gap:10px;font-size:12px;padding:4px 0;border-bottom:1px dashed #f0f1f3}
    .m-row:last-child{border-bottom:0}
    .m-code{width:56px;flex:0 0 auto;color:#7a8794}
    .m-name{width:96px;flex:0 0 auto;color:#1a1a1a}
    .m-tf{flex:1;color:#8a8f99}
    .m-empty{font-size:12px;color:#a0a6ad;padding:6px 10px}
    /* 行业/题材列表：搜索框 + 滚动区（全部列出，不再只给 Top N） */
    .q-input{width:100%;box-sizing:border-box;padding:7px 10px;margin-bottom:9px;font-size:12.5px;
      border:1px solid #dfe2e7;border-radius:6px;outline:none;font-family:inherit;color:#1a1a1a;background:#fff}
    .q-input:focus{border-color:#f23645;box-shadow:0 0 0 2px rgba(242,54,69,.1)}
    .q-input::placeholder{color:#a8aeb6}
    .bars-scroll{max-height:430px;overflow:auto;padding-right:4px}
    .bar-row,.bar-item>summary{display:flex;align-items:center;gap:8px;font-size:12px;margin:5px 0}
    .bar-item>summary{cursor:pointer;list-style:none;border-radius:4px;padding:1px 2px}
    .bar-item>summary:hover{background:#fafbfc}
    .b-label{flex:0 0 auto;text-align:right;color:#33383f;overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
    .b-track{flex:1;background:#f2f3f5;border-radius:3px;height:17px;position:relative}
    .b-fill{display:block;height:100%;border-radius:3px}
    .b-val{width:62px;flex:0 0 auto;color:#7a8794}
    .b-pct{color:#a0a6ad;font-size:11px}
  </style></head><body>
  <h1>🕯 A股蜡烛图形态筛选报告</h1>
  <div class="meta">生成时间：${now}　|　级别分布：${tfLine || '—'}　|　过滤条件：${state.results.length} 条信号</div>

  <div class="summary">
    <div class="card"><div class="num">${st.total_samples ?? '—'}</div><div class="lbl">总样本数</div></div>
    <div class="card"><div class="num">${stat.stocks}</div><div class="lbl">命中股票</div></div>
    <div class="card"><div class="num">${stat.total}</div><div class="lbl">信号条数</div></div>
    <div class="card"><div class="num">${stat.resonance}</div><div class="lbl">共振股票</div></div>
    <div class="card"><div class="num" style="color:#f23645">${upCount}</div><div class="lbl">看涨信号</div></div>
    <div class="card"><div class="num" style="color:#26a69a">${downCount}</div><div class="lbl">看跌信号</div></div>
  </div>

  <h2>概念题材分布（共 ${cStat.tags} 个题材，点击行展开个股）</h2>
  <div class="chart-box">
    <input class="q-input" id="qConcept" placeholder="搜索题材：如 太空算力 / AI短剧 / 机器人">
    <div class="bars-scroll" id="barsConcept">${conceptBars || '<div style="color:#8a8f99">暂无概念数据</div>'}</div>
    <div class="chart-note">一只股票常同时属于多个概念，各项计数会重复统计，合计超过 100% 属正常。
    覆盖情况：${cStat.covered} / ${cStat.total} 条信号匹配到概念。
    数据源：东财概念板块 + 通达信概念板块 + 自定义题材（data/themes.json）。</div>
  </div>

  <h2>行业分布（共 ${stat.industries.length} 个行业，点击行展开个股）</h2>
  <div class="chart-box">
    <input class="q-input" id="qIndustry" placeholder="搜索行业">
    <div class="bars-scroll" id="barsIndustry">${industryBars || '<div style="color:#8a8f99">无行业数据（可能是本次结果未包含行业字段，重新筛选一次即可）</div>'}</div>
  </div>

  <h2>形态分布 · Top 10</h2>
  <div class="chart-box">${barsHtml || '—'}</div>

  <h2>结论与操作建议</h2>
  <ul class="advice">${advice.map((a) => `<li>${a}</li>`).join('')}</ul>

  <details class="sec" open>
    <summary><h2>全部信号（${all.length} 条 · 默认按涨跌幅降序 · 点击表头可重排，点击此行可折叠）<span class="sec-caret">▾</span></h2></summary>
    <table id="sigTable"><thead><tr>
      <th data-key="code" data-type="text">代码</th>
      <th data-key="name" data-type="text">名称</th>
      <th data-key="market" data-type="text">板块</th>
      <th data-key="tf" data-type="text">级别</th>
      <th data-key="pattern" data-type="text">形态</th>
      <th data-key="industry" data-type="text">行业</th>
      <th data-key="chg" data-type="num">涨跌幅</th>
      <th data-key="tf_chg" data-type="num">级别涨跌幅</th>
      <th data-key="vol" data-type="num">较前量</th>
      <th data-key="resonance" data-type="num">共振</th>
    </tr></thead><tbody id="sigBody">${rows}</tbody></table>
  </details>
  ${resonanceStocks.length ? `<h2>跨级别共振股票（${resonanceStocks.length} 只）</h2><div>${resonanceStocks.map((s) => `<span class="tag">${s}</span>`).join('')}</div>` : ''}
  <div class="disclaimer">本报告由 A股量化分析工具自动生成，仅用于技术形态学习与研究，不构成任何投资建议。形态信号只是概率线索，实际交易请结合大盘环境、个股基本面与仓位管理。股市有风险，投资需谨慎。</div>
  <script>
  var MEM = ${memberJson};
  (function () {
    // 行业/题材行的个股明细：点开才渲染（500+ 题材全预渲染会有上万行、2MB 体积）
    function renderMem(kind, name) {
      var arr = ((MEM[kind] || {})[name]) || [];
      if (!arr.length) return '<div class="m-empty">暂无明细</div>';
      var h = '';
      for (var i = 0; i < arr.length; i++) {
        var x = arr[i], chg = x[4] || 0;
        h += '<div class="m-row"><span class="m-code">' + x[0] + '</span>'
          + '<span class="m-name">' + (x[1] || '') + '</span>'
          + '<span class="m-tf">' + (x[2] || '') + ' · ' + (x[3] || '') + '</span>'
          + '<span class="' + (chg >= 0 ? 'up' : 'down') + '">'
          + (chg >= 0 ? '+' : '') + chg.toFixed(2) + '%</span></div>';
      }
      return '<div class="m-box">' + h + '</div>';
    }
    function fillItem(el) {
      if (!el.open) return;
      var slot = el.querySelector('.m-slot');
      if (!slot || slot.getAttribute('data-done')) return;
      slot.innerHTML = renderMem(el.getAttribute('data-kind'), el.getAttribute('data-name'));
      slot.setAttribute('data-done', '1');
    }
    document.addEventListener('toggle', function (e) {
      var d = e.target;
      if (d && d.classList && d.classList.contains('bar-item')) fillItem(d);
    }, true);
    document.addEventListener('click', function (e) {
      var el = e.target;
      while (el && el.nodeType === 1 && el !== document.body) {
        if (el.classList && el.classList.contains('bar-item')) {
          setTimeout(function () { fillItem(el); }, 0);
          return;
        }
        el = el.parentNode;
      }
    });

    var table = document.getElementById('sigTable');
    var tb = document.getElementById('sigBody');
    if (!table || !tb) return;
    var ths = Array.prototype.slice.call(table.querySelectorAll('th'));
    ths.forEach(function (th, idx) {
      th.style.cursor = 'pointer';
      th.title = '点击按此列排序，再点切换升降序';
      th.addEventListener('click', function () {
        var type = th.getAttribute('data-type') || 'text';
        var dir = th.getAttribute('data-dir') === 'desc' ? 'asc' : 'desc';
        ths.forEach(function (t) { t.removeAttribute('data-dir'); });
        th.setAttribute('data-dir', dir);
        var sign = dir === 'desc' ? -1 : 1;
        var rows = Array.prototype.slice.call(tb.rows);
        rows.sort(function (a, b) {
          var va = a.cells[idx].getAttribute('data-v') || '';
          var vb = b.cells[idx].getAttribute('data-v') || '';
          if (type === 'num') {
            var na = parseFloat(va), nb = parseFloat(vb);
            if (isNaN(na)) na = -Infinity;
            if (isNaN(nb)) nb = -Infinity;
            return (na - nb) * sign;
          }
          return String(va).localeCompare(String(vb), 'zh') * sign;
        });
        rows.forEach(function (r) { tb.appendChild(r); });
      });
    });

    // 行业 / 题材搜索：本地过滤列表行（报告离线可用，全部数据已在页面里）
    function bindBarsSearch(inputId, boxId) {
      var inp = document.getElementById(inputId);
      var box = document.getElementById(boxId);
      if (!inp || !box) return;
      inp.addEventListener('input', function () {
        var kw = this.value.trim().toLowerCase();
        var items = box.querySelectorAll('.bar-item');
        Array.prototype.forEach.call(items, function (el) {
          var first = el.querySelector('summary span');
          var txt = ((first && first.textContent) || '').toLowerCase();
          var hit = !kw || txt.indexOf(kw) >= 0;
          el.style.display = hit ? '' : 'none';
          if (!hit) el.removeAttribute('open');
        });
      });
    }
    bindBarsSearch('qConcept', 'barsConcept');
    bindBarsSearch('qIndustry', 'barsIndustry');
  })();
  <\/script>
  </body></html>`;

  clearBusy();
  const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  window.open(url, '_blank');
  URL.revokeObjectURL(url);
}

// ===================== K线详情 =====================
const KLINE_TF_ZH = { minute: '分时', daily: '日线', weekly: '周线', monthly: '月线' };

// 当前筛选结果 → 去重股票列表（供侧栏与上一只/下一只使用）
function klineStockList() {
  const seen = new Set();
  const out = [];
  // 用一级界面当前排序后的列表（分组模式为组的顺序），保证侧栏与主表一致
  const src = (state.sortedResults && state.sortedResults.length)
    ? state.sortedResults
    : (state.results || []);
  for (const r of src) {
    if (!r || !r.code || seen.has(r.code)) continue;
    seen.add(r.code);
    out.push({
      code: r.code,
      name: r.name || '',
      change_pct: (r.latest_change_pct !== undefined && r.latest_change_pct !== null)
        ? r.latest_change_pct : r.change_pct,
    });
  }
  return out;
}

// 右侧栏：筛选结果股票列表，点击切换 K 线
// 注：外部（如异动解析的分板数卡片）可临时注入一组股票列表，打开 K 线时侧栏就显示那组
function renderKlineSidebar() {
  const box = document.getElementById('klineSidebar');
  if (!box) return;
  const list = (state.klineListOverride && state.klineListOverride.length)
    ? state.klineListOverride
    : klineStockList();
  state.klineList = list;
  if (!list.length) {
    box.classList.add('hidden-side');
    box.innerHTML = '';
    return;
  }
  box.classList.remove('hidden-side');
  const items = list.map((s) => {
    const pct = (typeof s.change_pct === 'number') ? s.change_pct : null;
    const up = (pct || 0) >= 0;
    const color = pct == null ? 'var(--text-dim)' : (up ? 'var(--up)' : 'var(--down)');
    const chg = pct == null ? '' : `${up ? '+' : ''}${pct}%`;
    return `<div class="ks-item" data-code="${s.code}" title="${s.name || ''} ${s.code}">
      <span class="ks-name">${s.name || s.code}</span>
      <span class="ks-code">${s.code}</span>
      <span class="ks-chg" style="color:${color}">${chg}</span>
    </div>`;
  }).join('');
  const headLabel = state.klineListLabel || '筛选结果';
  box.innerHTML = `<div class="ks-head">${headLabel} <b>${list.length}</b> 只</div><div class="ks-list">${items}</div>`;
  box.querySelectorAll('.ks-item[data-code]').forEach((el) => {
    el.addEventListener('click', () => {
      // 在分组 override 态（如「首板」）下点侧栏个股，也要保留该分组，否则侧栏会退回筛选结果
      const ov = state.klineListOverride;
      const g = (ov && ov.length)
        ? { list: ov, label: state.klineListLabel } : null;
      openKline(el.dataset.code, state.klineTf, null, g);
    });
  });
}

// 高亮侧栏当前股票，并滚动到可见区域
function syncKlineSidebarActive() {
  const box = document.getElementById('klineSidebar');
  if (!box) return;
  box.querySelectorAll('.ks-item').forEach((el) => {
    const active = el.dataset.code === state.klineCode;
    el.classList.toggle('active', active);
    if (active) el.scrollIntoView({ block: 'nearest' });
  });
}

// 上一只/下一只按钮可用状态（列表为空或只有一只时禁用）
function updateKlineNav() {
  const prev = document.getElementById('klinePrev');
  const next = document.getElementById('klineNext');
  const ok = (state.klineList || []).length > 1;
  if (prev) prev.disabled = !ok;
  if (next) next.disabled = !ok;
}

// 上一只 / 下一只（循环切换，保持当前级别）
function klineStep(delta) {
  const ov = state.klineListOverride;
  const list = (ov && ov.length) ? ov : (state.klineList || []);
  if (list.length < 2) return;
  let idx = list.findIndex((s) => s.code === state.klineCode);
  if (idx < 0) idx = 0;
  const next = (idx + delta + list.length) % list.length;
  // 若当前侧栏是「分板数」分组（override 态），切换时保留该分组，否则回落到筛选结果
  const group = (ov && ov.length) ? { list: ov, label: state.klineListLabel } : null;
  openKline(list[next].code, state.klineTf, state.klineDate, group);
}

// 全屏切换（占满视口，Esc 退出）
function toggleKlineFullscreen() {
  const modal = document.getElementById('klineModal');
  if (!modal || modal.classList.contains('hidden')) return;
  const on = modal.classList.toggle('kline-full');
  const btn = document.getElementById('klineFullBtn');
  if (btn) {
    btn.textContent = on ? '⤢' : '⛶';
    btn.title = on ? '退出全屏（Esc）' : '全屏（F）';
  }
  // 布局变化后让 ECharts 重新适配容器尺寸
  setTimeout(() => { if (state.klineChart) state.klineChart.resize(); }, 60);
}

// 请求序号：快速切换股票时，丢弃过期响应，避免旧图覆盖新图
let _klineSeq = 0;

// group: 可选 {list: [{code,name,change_pct}], label: '首板'} —— 打开后侧栏只显示这组股票
//        （异动解析的「分板数」卡片用），不传时用默认的筛选结果列表。
async function openKline(code, tf, date, group) {
  const seq = ++_klineSeq;
  const modal = document.getElementById('klineModal');
  modal.classList.remove('hidden');
  state.klineCode = code;
  state.klineTf = tf || 'daily';
  state.klineDate = date || null;
  state.klineListOverride = (group && group.list && group.list.length) ? group.list : null;
  state.klineListLabel = (group && group.label) || null;
  document.querySelectorAll('#klineTfSwitch .tf-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.tf === state.klineTf);
  });
  // 侧栏 + 导航（当前结果去重后的股票池）
  renderKlineSidebar();
  syncKlineSidebarActive();
  updateKlineNav();
  const tfZh = KLINE_TF_ZH[state.klineTf] || state.klineTf;
  const titleBase = date ? `${code} · ${tfZh} ${date}` : `${code} · ${tfZh}`;
  document.getElementById('modalTitle').textContent = `${titleBase} · 加载中…`;
  document.getElementById('modalLegend').innerHTML = '';
  document.getElementById('klineQuote').innerHTML = '';
  // 切换级别前销毁旧图表实例，避免 setOption 合并残留上一级别的 series
  if (state.klineChart) { state.klineChart.dispose(); state.klineChart = null; }
  document.getElementById('klineChart').innerHTML = '';

  try {
    const r = await fetch(API.kline(code, state.klineTf, date));
    const data = await r.json();
    if (seq !== _klineSeq) return;   // 已有更新的切换，丢弃本次结果
    if (data.error) {
      alert(data.error);
      // 历史分时不可用：退回日线视图，避免直接关闭弹窗
      if (date) { openKline(code, 'daily'); return; }
      closeModal();
      return;
    }
    if (data.name) {
      document.getElementById('modalTitle').textContent = date
        ? `${data.name} ${code} · ${tfZh} ${date}`
        : `${data.name} ${code} · ${tfZh}`;
    }
    renderKline(data);
  } catch (e) {
    console.error(e);
  }
}

function closeModal() {
  const modal = document.getElementById('klineModal');
  modal.classList.add('hidden');
  modal.classList.remove('kline-full');   // 关闭时同步退出全屏状态
  const btn = document.getElementById('klineFullBtn');
  if (btn) { btn.textContent = '⛶'; btn.title = '全屏（F）'; }
  if (state.klineChart) { state.klineChart.dispose(); state.klineChart = null; }
  state.klineCode = null;
  state.klineDate = null;
  state.klineListOverride = null;   // 退出后恢复默认的「筛选结果」侧栏
  state.klineListLabel = null;
}

function renderKline(data) {
  renderQuotePanel(data.quote || {});
  if (data.timeframe === 'minute') {
    renderMinuteChart(data);
  } else {
    renderCandleChart(data);
  }
}



// 行情面板：13 项中文字段（开/收/高/低/市值/流通值/动态市盈/换手/内盘/外盘/振幅/均价/成交额）
function renderQuotePanel(q) {
  const box = document.getElementById('klineQuote');
  if (!box) return;
  const up = (q.change_pct || 0) >= 0;
  const color = up ? C_UP : C_DOWN;
  const chg = (q.change_pct != null) ? `${up ? '+' : ''}${q.change_pct}%` : '';
  const fmt = (v) => (v == null || v === '' || isNaN(v)) ? '—' : v;

  const items = [
    { k: '开盘价', v: q.open, u: '' },
    { k: '收盘价', v: q.price, u: '' },
    { k: '最高价', v: q.high, u: '' },
    { k: '最低价', v: q.low, u: '' },
    { k: '市值', v: q.market_cap, u: '亿' },
    { k: '流通值', v: q.float_mcap, u: '亿' },
    { k: '动态市盈', v: q.dynamic_pe, u: '' },
    { k: '换手', v: q.turnover, u: '%' },
    { k: '内盘', v: q.inner_disc, u: '手' },
    { k: '外盘', v: q.outer_disc, u: '手' },
    { k: '振幅', v: q.amplitude, u: '%' },
    { k: '均价', v: q.avg_price, u: '' },
    { k: '成交额', v: q.amount, u: '万' },
  ];
  const cells = items.map((it) =>
    `<div class="kq-item"><span class="kq-k">${it.k}</span><span class="kq-v">${fmt(it.v)}<i class="kq-u">${it.u}</i></span></div>`
  ).join('');

  box.innerHTML = `
    <div class="kq-head">
      <span class="kq-price" style="color:${color}">${fmt(q.price)}</span>
      <span class="kq-chg" style="color:${color}">${chg}</span>
    </div>
    <div class="kq-grid">${cells}</div>`;
}

// 日内分时图：价格线 + 均价线 + 分钟成交量
function renderMinuteChart(data) {
  const statEl = document.getElementById('klineRangeStat');
  if (statEl) statEl.classList.add('hidden');   // 分时图不显示区间统计
  const mins = data.minutes || [];
  if (!mins.length) {
    document.getElementById('klineChart').innerHTML = '<div class="kline-empty">暂无分时数据</div>';
    return;
  }
  const times = mins.map((m) => m.t);
  const prices = mins.map((m) => m.price);
  const avgs = mins.map((m) => m.avg);
  const vols = mins.map((m) => ({ value: m.volume, itemStyle: { color: C_DIM, opacity: 0.55 } }));

  document.getElementById('modalLegend').innerHTML =
    '<span style="color:var(--text-faint);font-size:12px">价格 / 均价 · 分钟成交量</span>';

  const chart = echarts.init(document.getElementById('klineChart'), 'dark');
  state.klineChart = chart;
  const option = {
    backgroundColor: 'transparent',
    animation: false,
    tooltip: { trigger: 'axis', axisPointer: { type: 'cross' }, backgroundColor: '#1c2330', borderColor: '#2a3444', textStyle: { color: C_TEXT } },
    grid: [
      { left: 60, right: 20, top: 20, height: '62%' },
      { left: 60, right: 20, top: '80%', height: '13%' },
    ],
    xAxis: [
      { type: 'category', data: times, boundaryGap: false, axisLine: { lineStyle: { color: '#2a3444' } }, axisLabel: { color: C_DIM }, splitLine: { show: false } },
      { type: 'category', gridIndex: 1, data: times, boundaryGap: false, axisLine: { lineStyle: { color: '#2a3444' } }, axisLabel: { show: false }, splitLine: { show: false } },
    ],
    yAxis: [
      { scale: true, axisLabel: { color: C_DIM }, splitLine: { lineStyle: { color: 'rgba(42,52,68,.5)' } } },
      { gridIndex: 1, scale: true, axisLabel: { show: false }, splitLine: { show: false } },
    ],
    dataZoom: [{ type: 'inside', xAxisIndex: [0, 1], start: 0, end: 100 }],
    series: [
      { name: '价格', type: 'line', data: prices, showSymbol: false, lineStyle: { width: 1.2, color: C_ACCENT }, areaStyle: { color: hexToRgba(C_ACCENT, 0.08) } },
      { name: '均价', type: 'line', data: avgs, showSymbol: false, lineStyle: { width: 1, color: C_RESONANCE } },
      { name: '成交量', type: 'bar', xAxisIndex: 1, yAxisIndex: 1, data: vols },
    ],
  };
  chart.setOption(option);
}

// 日/周/月蜡烛图 + 均线 + 成交量
function renderCandleChart(data) {
  // 后复权数据（老股累计分红导致前复权出现负价 → 后端整只切 hfq）：
  // 价格轴按「最新收盘 = 真实报价」线性缩放，图上显示实际价；图例仍标注「后复权」。
  let candles = data.candles;
  let hfqScale = 1;
  if (data.fq === 'hfq' && candles.length) {
    const q = data.quote || {};
    const lastClose = candles[candles.length - 1].close;
    if (q.price > 0 && lastClose > 0 && Math.abs(q.price / lastClose - 1) > 1e-6) {
      hfqScale = q.price / lastClose;
      const mul = (v) => (v == null ? v : +(v * hfqScale).toFixed(4));
      candles = candles.map((c) => ({
        ...c,
        open: mul(c.open), high: mul(c.high), low: mul(c.low), close: mul(c.close),
        ma5: mul(c.ma5), ma10: mul(c.ma10), ma15: mul(c.ma15), ma20: mul(c.ma20),
        ma120: mul(c.ma120), ma250: mul(c.ma250),
      }));
    }
  }
  const dates = candles.map((c) => c.dt);
  // 全量历史默认聚焦最近 250 根，拖动底部缩放条可查看全部
  const zoomStart = dates.length > 250 ? ((dates.length - 250) / dates.length) * 100 : 0;
  const ohlc = candles.map((c) => [c.open, c.close, c.low, c.high]);
  const vols = candles.map((c) => ({
    value: c.volume,
    itemStyle: { color: c.close >= c.open ? C_UP : C_DOWN, opacity: 0.75 },
  }));

  const ma = (k) => candles.map((c) => c[k]);

  const fqText = data.fq === 'hfq'
    ? `<span class="kfq-badge" title="该股前复权早期价为负（累计分红超过股价），数据为后复权口径；价格轴已按最新价 ${hfqScale !== 1 && data.quote ? data.quote.price : ''} 等比折算为实际价，形态与后复权完全一致">后复权 · 价格已按最新价折算为实际价</span>`
    : '';
  const fbText = data.fallback ? ' · 全量数据暂不可用，显示最近缓存' : '';
  document.getElementById('modalLegend').innerHTML =
    `<span style="color:var(--text-faint);font-size:12px">MA5/10/15/20/120/250 均线${fbText}</span>${fqText}`;

  const chart = echarts.init(document.getElementById('klineChart'), 'dark');
  state.klineChart = chart;

  const option = {
    backgroundColor: 'transparent',
    animation: false,
    tooltip: {
      trigger: 'axis',
      axisPointer: { type: 'cross' },
      backgroundColor: '#1c2330',
      borderColor: '#2a3444',
      textStyle: { color: C_TEXT },
      formatter: (ps) => {
        if (!ps || !ps.length) return '';
        const idx = ps[0].dataIndex;
        const c = candles[idx];
        if (!c) return '';
        const prev = idx > 0 ? candles[idx - 1].close : c.open;
        const pct = prev ? (c.close - prev) / prev * 100 : 0;
        const amp = prev ? (c.high - c.low) / prev * 100 : 0;   // 振幅：(最高-最低)/前收
        const up = pct >= 0;
        const color = up ? C_UP : C_DOWN;
        const tfZh = state.klineTf === 'weekly' ? '周' : state.klineTf === 'monthly' ? '月' : '日';
        const vol = c.volume >= 1e8 ? (c.volume / 1e8).toFixed(2) + '亿手'
                  : c.volume >= 1e4 ? (c.volume / 1e4).toFixed(1) + '万手'
                  : Math.round(c.volume) + '手';
        return `<div style="font-size:12px;line-height:1.75;min-width:150px">
          <div style="font-weight:600;margin-bottom:3px">${c.dt}</div>
          <div>开盘 <b>${c.open.toFixed(2)}</b>　收盘 <b style="color:${color}">${c.close.toFixed(2)}</b></div>
          <div>最高 <b>${c.high.toFixed(2)}</b>　最低 <b>${c.low.toFixed(2)}</b></div>
          <div>${tfZh}涨幅 <b style="color:${color}">${up ? '+' : ''}${pct.toFixed(2)}%</b></div>
          <div>${tfZh}振幅 <b>${amp.toFixed(2)}%</b></div>
          <div style="color:#8b96a8">成交量 ${vol}</div>
        </div>`;
      },
    },
    legend: {
      data: ['K线', 'MA5', 'MA10', 'MA15', 'MA20', 'MA120', 'MA250'],
      textStyle: { color: C_DIM },
      top: 4,
    },
    grid: [
      { left: 60, right: 20, top: 30, height: '58%' },
      { left: 60, right: 20, top: '74%', height: '16%' },
    ],
    xAxis: [
      { type: 'category', data: dates, boundaryGap: true, axisLine: { lineStyle: { color: '#2a3444' } }, axisLabel: { color: C_DIM }, splitLine: { show: false } },
      { type: 'category', gridIndex: 1, data: dates, boundaryGap: true, axisLine: { lineStyle: { color: '#2a3444' } }, axisLabel: { show: false }, splitLine: { show: false } },
    ],
    yAxis: [
      { scale: true, axisLabel: { color: C_DIM }, splitLine: { lineStyle: { color: 'rgba(42,52,68,.5)' } } },
      { gridIndex: 1, scale: true, axisLabel: { color: C_DIM, show: false }, splitLine: { show: false } },
    ],
    dataZoom: [
      { type: 'inside', xAxisIndex: [0, 1], start: zoomStart, end: 100 },
      { type: 'slider', xAxisIndex: [0, 1], bottom: 0, height: 18, start: zoomStart, end: 100 },
    ],
    series: [
      {
        name: 'K线', type: 'candlestick', data: ohlc,
        itemStyle: { color: C_UP, color0: C_DOWN, borderColor: C_UP, borderColor0: C_DOWN },
      },
      { name: 'MA5', type: 'line', data: ma('ma5'), smooth: true, showSymbol: false, lineStyle: { width: 1, color: '#f5a623' } },
      { name: 'MA10', type: 'line', data: ma('ma10'), smooth: true, showSymbol: false, lineStyle: { width: 1, color: '#4c8dff' } },
      { name: 'MA15', type: 'line', data: ma('ma15'), smooth: true, showSymbol: false, lineStyle: { width: 1, color: '#ff7b4c' } },
      { name: 'MA20', type: 'line', data: ma('ma20'), smooth: true, showSymbol: false, lineStyle: { width: 1, color: '#b06ce0' } },
      { name: 'MA120', type: 'line', data: ma('ma120'), smooth: true, showSymbol: false, lineStyle: { width: 1, color: '#26a69a' } },
      { name: 'MA250', type: 'line', data: ma('ma250'), smooth: true, showSymbol: false, lineStyle: { width: 1.5, color: '#f23645' } },
      { name: '成交量', type: 'bar', xAxisIndex: 1, yAxisIndex: 1, data: vols },
    ],
  };
  chart.setOption(option);
  bindKlineRangeStat(chart, candles);
  // 双击某根 K 线 → 查看该日（周/月线为该周期最后交易日）的日内分时
  chart.on('dblclick', (params) => {
    const date = params && params.name;
    if (!date || !state.klineCode) return;
    openKline(state.klineCode, 'minute', date);
  });
}

// 区间统计：拖动缩放条选择区间时，实时计算涨跌幅与振幅
function bindKlineRangeStat(chart, candles) {
  const el = document.getElementById('klineRangeStat');
  if (!el) return;
  const update = () => {
    if (!candles || !candles.length) { el.classList.add('hidden'); return; }
    const opt = chart.getOption();
    const dz = (opt.dataZoom && opt.dataZoom[0]) || { start: 0, end: 100 };
    const n = candles.length;
    const s = Math.max(0, Math.floor((dz.start || 0) / 100 * n));
    const e = Math.min(n - 1, Math.ceil((dz.end == null ? 100 : dz.end) / 100 * n) - 1);
    if (e <= s) { el.classList.add('hidden'); return; }
    let hi = -Infinity, lo = Infinity;
    for (let k = s; k <= e; k++) {
      if (candles[k].high > hi) hi = candles[k].high;
      if (candles[k].low < lo) lo = candles[k].low;
    }
    const base = candles[s].open;
    const last = candles[e].close;
    const pct = base ? (last - base) / base * 100 : 0;
    const amp = base ? (hi - lo) / base * 100 : 0;
    const up = pct >= 0;
    const color = up ? C_UP : C_DOWN;
    el.classList.remove('hidden');
    el.innerHTML = `<div style="color:var(--text-dim)">区间 ${candles[s].dt} ~ ${candles[e].dt}（${e - s + 1} 根）</div>
      <div>涨跌 <b style="color:${color}">${up ? '+' : ''}${pct.toFixed(2)}%</b>　振幅 <b>${amp.toFixed(2)}%</b></div>`;
  };
  // 拖动时用 rAF 节流，避免每帧都 getOption
  let raf = 0;
  const schedule = () => {
    if (raf) return;
    raf = requestAnimationFrame(() => { raf = 0; update(); });
  };
  chart.off('dataZoom');
  chart.on('dataZoom', schedule);
  update();
}

function hexToRgba(hex, alpha) {
  const h = hex.replace('#', '');
  const r = parseInt(h.substring(0, 2), 16);
  const g = parseInt(h.substring(2, 4), 16);
  const b = parseInt(h.substring(4, 6), 16);
  return `rgba(${r},${g},${b},${alpha})`;
}

// ===================== 导出 =====================
async function exportCSV() {
  if (!state.results.length) return;
  try {
    const r = await fetch(API.export, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ results: state.results }),
    });
    if (!r.ok) { alert('导出失败'); return; }
    const blob = await r.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const disp = r.headers.get('Content-Disposition') || '';
    let fname = 'scan_results.csv';
    const m1 = disp.match(/filename\*=UTF-8''([^;]+)/i);
    if (m1) { fname = decodeURIComponent(m1[1]); }
    else {
      const m2 = disp.match(/filename="?([^";]+)/i);
      if (m2) fname = m2[1];
    }
    a.href = url;
    a.download = fname;
    a.click();
    URL.revokeObjectURL(url);
  } catch (e) {
    console.error(e);
    alert('导出失败');
  }
}

// 通用：把后端返回的文件响应触发下载（文件名优先取 Content-Disposition 的 UTF-8 形式）
async function downloadResponse(r, fallbackName) {
  const blob = await r.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  const disp = r.headers.get('Content-Disposition') || '';
  let fname = fallbackName;
  const m1 = disp.match(/filename\*=UTF-8''([^;]+)/i);
  if (m1) { fname = decodeURIComponent(m1[1]); }
  else {
    const m2 = disp.match(/filename="?([^";]+)/i);
    if (m2) fname = m2[1];
  }
  a.href = url;
  a.download = fname;
  a.click();
  URL.revokeObjectURL(url);
}

// 导出 EBK（通达信自选股板块，去重保序）
async function exportEBK() {
  if (!state.results.length) return;
  try {
    const r = await fetch(API.exportEbk, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ results: state.results }),
    });
    if (!r.ok) { const d = await r.json().catch(() => ({})); alert(d.error || '导出失败'); return; }
    await downloadResponse(r, 'scan_results.EBK');
  } catch (e) {
    console.error(e);
    alert('导出 EBK 失败');
  }
}

// 导出当日涨停板全部股票为 EBK（涨停板页专用按钮）
async function exportZtEbk() {
  const list = state.ztStocks || [];
  if (!list.length) { alert('当前没有涨停股可导出'); return; }
  const btn = document.getElementById('ztExportEbk');
  const old = btn ? btn.textContent : '';
  if (btn) { btn.disabled = true; btn.textContent = '⏳ 导出中…'; }
  try {
    const r = await fetch(API.exportEbk, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ results: list }),
    });
    if (!r.ok) { const d = await r.json().catch(() => ({})); alert(d.error || '导出失败'); return; }
    await downloadResponse(r, 'zt_board.EBK');
  } catch (e) {
    console.error(e);
    alert('导出 EBK 失败');
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = old || '📦 导出 EBK'; }
  }
}

function escHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}


// ===========================================================================
// 细分行业 ETF 动向（数据由公开看板 BRFG/etf-tracker 行业站整理）
// ===========================================================================
state.etfIndustry = state.etfIndustry || {
  overview: null,
  charts: {},           // cid -> {dates, series, week_dates, week_series}
  instances: {},        // raw / norm / week -> ECharts 实例
  category: null,
  range: 0,             // 0=全部，1/3/5=年
  focusSub: null,
  loading: false,
  restored: false,
  chartLoading: null,
  chartError: null,
  loadSeq: 0,
  chartSeq: 0,
};

function etfIsNum(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function etfColor(color, fallback = '#4c8dff') {
  return (typeof color === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(color)) ? color : fallback;
}

function etfSigned(v, digits = 2, suffix = '') {
  if (!etfIsNum(v)) return '—';
  return (v > 0 ? '+' : '') + v.toFixed(digits) + suffix;
}

function etfRateClass(v) {
  if (!etfIsNum(v) || v === 0) return 'etf-muted';
  return v > 0 ? 'num-up' : 'num-down';
}

function etfHeatColor(pct) {
  if (pct >= 80) return '#f23645';
  if (pct >= 60) return '#f5a623';
  if (pct >= 40) return '#4c8dff';
  if (pct >= 20) return '#4bb8c8';
  return '#26a69a';
}

function etfFmtNum(v, percent) {
  if (!etfIsNum(v)) return '—';
  if (v === 0) return '0' + (percent ? '%' : '');
  const a = Math.abs(v);
  let text;
  if (a >= 10000) text = (v / 10000).toFixed(1) + '万';
  else if (a >= 100) text = v.toFixed(0);
  else text = v.toFixed(1);
  return text + (percent ? '%' : '');
}

function etfNiceRange(lo, hi) {
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) return { min: null, max: null };
  let span = hi - lo;
  if (span <= 0) span = Math.abs(hi) || 1;
  const raw = span / 4;
  let step = Math.pow(10, Math.floor(Math.log10(raw)));
  const m = raw / step;
  if (m >= 5) step *= 5;
  else if (m >= 2) step *= 2;
  return {
    min: +(Math.floor(lo / step) * step).toFixed(6),
    max: +(Math.ceil(hi / step) * step).toFixed(6),
  };
}

function etfFmtTooltip(v) {
  if (!etfIsNum(v)) return '—';
  return v.toLocaleString('zh-CN', { minimumFractionDigits: 1, maximumFractionDigits: 2 });
}

function etfErrText(e) {
  if (e && e.name === 'AbortError') return '加载超时，请稍后重试';
  return (e && e.message) ? e.message : String(e || '未知错误');
}

function etfMetricCell(block) {
  if (!block || !etfIsNum(block.chg)) {
    return '<td><span class="etf-muted">—</span></td>';
  }
  const rateText = etfSigned(block.chg * 100, 2, '%');
  let heat = '<span class="etf-heat-wrap"><span class="etf-heat"></span><span class="etf-heat-num etf-muted">—</span></span>';
  if (etfIsNum(block.pct)) {
    const pct = Math.max(0, Math.min(100, block.pct));
    const color = etfHeatColor(pct);
    heat = `<span class="etf-heat-wrap" title="历史分位 ${pct.toFixed(1)}%（0%=历史最冷，100%=历史最热）">`
      + `<span class="etf-heat"><i style="width:${pct.toFixed(1)}%;background:${color}"></i></span>`
      + `<span class="etf-heat-num" style="color:${color}">${pct.toFixed(1)}</span></span>`;
  }
  return `<td><div class="etf-metric"><span class="etf-metric-rate ${etfRateClass(block.chg)}">${rateText}</span>${heat}</div></td>`;
}

function etfTopRows(items) {
  const ind = state.etfIndustry;
  const cats = (ind.overview && ind.overview.categories) || [];
  if (!Array.isArray(items) || !items.length) return '<div class="etf-empty">暂无数据</div>';
  return '<div class="etf-rank-list">' + items.map((item, idx) => {
    const cat = cats.find((c) => c.id === item.category_id);
    const catName = cat ? cat.name : '';
    const pctText = etfIsNum(item.change_pct) ? etfSigned(item.change_pct, 2, '%') : '—';
    const pctLabel = etfIsNum(item.percentile) ? item.percentile.toFixed(1) : '—';
    return `<div class="etf-rank-row" role="button" tabindex="0" data-cat="${escHtml(item.category_id || '')}" data-sub="${escHtml(item.name || '')}" title="点击查看 ${escHtml(cat ? cat.label : '')} · ${escHtml(item.name || '')}">
      <span class="etf-rank-no">${idx + 1}</span>
      <div class="etf-rank-main">
        <div class="etf-rank-name">${escHtml(item.name || '—')}${catName ? `<span class="etf-rank-cat">${escHtml(catName)}</span>` : ''}</div>
        <div class="etf-rank-sub">变动率 <span class="${etfRateClass(item.change_pct)}">${pctText}</span> · 历史分位 ${pctLabel}</div>
      </div>
      <div class="etf-rank-val ${etfRateClass(item.amount)}"><b>${etfSigned(item.amount, 1)}</b><small>亿份</small></div>
    </div>`;
  }).join('') + '</div>';
}

function etfBindTopRows(container) {
  if (!container) return;
  container.querySelectorAll('.etf-rank-row').forEach((row) => {
    const activate = () => {
      if (!row.dataset.cat) return;
      etfSelectCategory(row.dataset.cat, { sub: row.dataset.sub || null, scroll: true });
    };
    row.addEventListener('click', activate);
    row.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); activate(); }
    });
  });
}

function etfShowWarning(message) {
  const el = document.getElementById('etfWarning');
  if (!el) return;
  if (message) {
    el.textContent = '⚠ ' + message;
    el.classList.remove('hidden');
  } else {
    el.textContent = '';
    el.classList.add('hidden');
  }
}

function etfRenderOverview() {
  const ind = state.etfIndustry;
  const d = ind.overview;
  if (!d) return;
  const m = d.meta || {};
  const kpis = [
    {
      cls: '',
      label: '最新份额日',
      value: escHtml(m.end_date || '—'),
      sub: `数据始于 ${escHtml(m.start_date || '—')} · 共 ${escHtml(String(m.trade_days ?? '—'))} 个交易日`,
    },
    {
      cls: 'etf-kpi-week',
      label: '近一周区间',
      value: `${escHtml(String(m.week_days ?? '—'))} <small>个收盘日</small>`,
      sub: `${escHtml(m.week_start || '—')} → ${escHtml(m.week_end || '—')}`,
    },
    {
      cls: 'etf-kpi-hot',
      label: '覆盖 ETF 标的',
      value: `${escHtml(String(m.etf_count ?? '—'))} <small>只</small>`,
      sub: `沪市 ${escHtml(String(m.sh_count ?? '—'))} 只 · 深市 ${escHtml(String(m.sz_count ?? '—'))} 只`,
    },
    {
      cls: 'etf-kpi-count',
      label: '细分行业覆盖',
      value: `${escHtml(String(m.category_count ?? '—'))} <small>大类</small> · ${escHtml(String(m.subcategory_count ?? '—'))} <small>子类</small>`,
      sub: '按份额变化率历史分位衡量冷热度',
    },
  ];
  document.getElementById('etfKpis').innerHTML = kpis.map((k) =>
    `<div class="etf-kpi ${k.cls}"><div class="etf-kpi-label">${k.label}</div><div class="etf-kpi-value">${k.value}</div><div class="etf-kpi-sub">${k.sub}</div></div>`
  ).join('');

  document.getElementById('etfNotice').innerHTML =
    `<b>口径提示</b><span>${escHtml(d.disclaimer || '数据由交易所公开接口抓取，仅反映 ETF 份额状况；份额变动 ≠ 资金净流入，请谨慎参考。')}</span>`;
  document.getElementById('etfSummaryNote').textContent =
    `区间 = 近一周 ${m.week_days ?? '—'} 个收盘日（${m.week_start || '—'} → ${m.week_end || '—'}），即 ${Math.max(0, Number(m.week_days || 1) - 1)} 个交易日变动。分位 = 该子类本周变化率在其自身全部历史同口径变化率中的百分位。`;

  const cats = d.categories || [];
  const rows = (d.category_summary || []).map((item) => {
    const cat = cats.find((c) => c.id === item.id);
    const color = etfColor(cat && cat.color, '#4c8dff');
    const selected = item.id && item.id === ind.category;
    const cls = etfRateClass(item.change_pct);
    return `<tr data-cat="${escHtml(item.id || '')}" class="${selected ? 'etf-row-selected' : ''}" title="点击查看 ${escHtml(item.label || '')}">
      <td><span class="etf-summary-name"><i class="etf-rank-dot" style="background:${color}"></i>${escHtml(item.label || '—')}</span></td>
      <td>${etfIsNum(item.current) ? item.current.toFixed(1) : '—'}</td>
      <td>${etfIsNum(item.start) ? item.start.toFixed(1) : '—'}</td>
      <td><span class="etf-rate ${cls}">${etfSigned(item.change_pct, 2, '%')}</span></td>
    </tr>`;
  }).join('');
  const table = document.getElementById('etfCategoryTable');
  table.innerHTML = `<thead><tr>
      <th>大类</th>
      <th>当前总份额<span class="etf-th-sub">亿份</span></th>
      <th>区间首日份额<span class="etf-th-sub">亿份</span></th>
      <th>区间变动比例<span class="etf-th-sub">最近一周</span></th>
    </tr></thead><tbody>${rows || '<tr><td colspan="4" class="etf-empty">暂无汇总数据</td></tr>'}</tbody>`;
  table.querySelectorAll('tbody tr[data-cat]').forEach((tr) => {
    tr.addEventListener('click', () => {
      if (tr.dataset.cat) etfSelectCategory(tr.dataset.cat, { scroll: true });
    });
  });

  const upBox = document.getElementById('etfTopUp');
  const downBox = document.getElementById('etfTopDown');
  upBox.innerHTML = etfTopRows(d.top_gainers);
  downBox.innerHTML = etfTopRows(d.top_losers);
  etfBindTopRows(upBox);
  etfBindTopRows(downBox);

  etfShowWarning(d.warning || '');
  document.getElementById('etfFetchedAt').textContent =
    `本地拉取时间：${d.fetched_at || '—'}${d.stale ? '（来自本地缓存）' : ''} · 数据由公开看板定时更新，本工具不做二次计算`;
  document.getElementById('etfSubline').textContent =
    `数据区间 ${m.start_date || '—'} ~ ${m.end_date || '—'} · 交易所披露 ETF 份额（亿份）· ${m.category_count ?? '—'} 大类行业冷热度与资金动向参考`;
  const sourceLink = document.getElementById('etfSourceLink');
  if (sourceLink && d.source_url) sourceLink.href = d.source_url;
}

function etfCurrentCategory() {
  const ind = state.etfIndustry;
  const d = ind.overview;
  if (!d || !Array.isArray(d.categories)) return null;
  return d.categories.find((c) => c.id === ind.category) || null;
}

function etfRenderCategoryDetail() {
  const ind = state.etfIndustry;
  const cat = etfCurrentCategory();
  if (!cat) return;
  const d = ind.overview;
  document.getElementById('etfCategoryTitle').textContent = cat.label;
  const current = etfIsNum(cat.summary && cat.summary.current)
    ? cat.summary.current
    : (cat.stats || []).reduce((sum, s) => sum + (etfIsNum(s.cur) ? s.cur : 0), 0);
  const etfTotal = (cat.stats || []).reduce((sum, s) => sum + (etfIsNum(s.etf_count) ? s.etf_count : 0), 0);
  const change = cat.summary ? cat.summary.change_pct : null;
  document.getElementById('etfCategorySubtitle').textContent =
    `当前合计 ${current.toFixed(1)} 亿份 · 近一周 ${etfSigned(change, 2, '%')} · ${(cat.stats || []).length} 个子类 / ${etfTotal} 只成分标的`;

  const tabs = document.getElementById('etfCategoryTabs');
  tabs.innerHTML = (d.categories || []).map((c) =>
    `<button type="button" class="etf-cat-tab ${c.id === ind.category ? 'active' : ''}" data-cat="${escHtml(c.id)}" aria-pressed="${c.id === ind.category}">${escHtml(c.label)}</button>`
  ).join('');
  tabs.querySelectorAll('button').forEach((btn) => {
    btn.addEventListener('click', () => etfSelectCategory(btn.dataset.cat));
  });

  const stats = cat.stats || [];
  const body = stats.map((s) => {
    const focus = s.name === ind.focusSub ? ' etf-row-focus' : '';
    return `<tr class="${focus.trim()}" data-sub="${escHtml(s.name)}">
      <td><span class="etf-summary-name">${escHtml(s.name)}</span></td>
      <td>${etfIsNum(s.cur) ? s.cur.toFixed(1) : '—'}</td>
      <td>${etfIsNum(s.etf_count) ? escHtml(String(s.etf_count)) : '—'}</td>
      ${etfMetricCell(s.w6)}
      ${etfMetricCell(s.w60)}
      ${etfMetricCell(s.w250)}
    </tr>`;
  }).join('');
  document.getElementById('etfStatsTable').innerHTML = `<thead><tr>
      <th>子类</th>
      <th>当前份额<span class="etf-th-sub">亿份</span></th>
      <th>成分<span class="etf-th-sub">只数</span></th>
      <th>近一周<span class="etf-th-sub">变化率 / 历史分位</span></th>
      <th>近3月<span class="etf-th-sub">变化率 / 历史分位</span></th>
      <th>近1年<span class="etf-th-sub">变化率 / 历史分位</span></th>
    </tr></thead><tbody>${body || '<tr><td colspan="6" class="etf-empty">该大类暂无子类数据</td></tr>'}</tbody>`;
}

function etfMarkCategorySelection() {
  const ind = state.etfIndustry;
  document.querySelectorAll('#etfCategoryTable tbody tr[data-cat]').forEach((tr) => {
    tr.classList.toggle('etf-row-selected', tr.dataset.cat === ind.category);
  });
}

function etfSetChartMode(mode) {
  const loading = document.getElementById('etfChartLoading');
  const error = document.getElementById('etfChartError');
  const charts = document.getElementById('etfCharts');
  if (!loading || !error || !charts) return;
  loading.classList.toggle('hidden', mode !== 'loading');
  error.classList.toggle('hidden', mode !== 'error');
  charts.classList.toggle('hidden', mode !== 'ready');
}

function etfDisposeCharts() {
  const ind = state.etfIndustry;
  Object.keys(ind.instances || {}).forEach((key) => {
    const chart = ind.instances[key];
    try { if (chart && !chart.isDisposed()) chart.dispose(); } catch (e) { /* 忽略 */ }
  });
  ind.instances = {};
}

function etfConstituentsHtml(name) {
  const ind = state.etfIndustry;
  const map = (ind.overview && ind.overview.etfs) || {};
  const arr = Array.isArray(map[name]) ? map[name].filter((e) => e && typeof e === 'object') : [];
  let html = `<div class="etf-tip-name">${escHtml(name || '')}${arr.length ? ` · ${arr.length} 只` : ''}</div>`;
  if (!arr.length) return html;
  html += '<div class="etf-tip-note">按最新份额从大到小</div>';
  if (arr.some((e) => e.x)) {
    html += '<div class="etf-tip-warn">† 已无最新日数据（退市/清盘），按最后可得日回退</div>';
  }
  html += arr.map((e, i) =>
    `<div class="etf-tip-row"><span class="etf-tip-rank">${i + 1}.</span> <span class="etf-tip-code">${escHtml(e.code || '')}</span> ${escHtml(e.name || '')}<span class="etf-tip-ex">（${escHtml(e.ex || '')}）</span>${e.x ? ' <span class="etf-tip-stale">†</span>' : ''}</div>`
  ).join('');
  return html;
}

function etfLegendOption(narrow) {
  return {
    type: 'scroll',
    top: 6,
    left: 8,
    right: narrow ? 10 : 140,
    itemWidth: 14,
    itemHeight: 8,
    itemGap: 12,
    icon: 'roundRect',
    textStyle: { color: '#aab4c3', fontSize: 11 },
    pageIconSize: 10,
    pageIconColor: '#8fb3f8',
    pageIconInactiveColor: '#4b5565',
    pageTextStyle: { color: '#8b96a8' },
    tooltip: {
      show: true,
      confine: true,
      enterable: true,
      hideDelay: 400,
      backgroundColor: 'rgba(16,22,33,.97)',
      borderColor: '#35435b',
      borderWidth: 1,
      padding: [9, 11],
      textStyle: { color: '#e6ebf2', fontSize: 12 },
      extraCssText: 'max-height:360px;max-width:430px;overflow:auto;overscroll-behavior:contain;white-space:normal;box-shadow:0 8px 24px rgba(0,0,0,.35);border-radius:8px;line-height:1.55;',
      formatter: function (p) { return etfConstituentsHtml((p && (p.name || p.value)) || ''); },
    },
  };
}

function etfAxisTooltip(percent) {
  return {
    trigger: 'axis',
    confine: true,
    enterable: true,
    hideDelay: 350,
    backgroundColor: 'rgba(16,22,33,.97)',
    borderColor: '#35435b',
    borderWidth: 1,
    padding: [9, 11],
    textStyle: { color: '#e6ebf2', fontSize: 12 },
    extraCssText: 'max-height:360px;max-width:430px;overflow:auto;overscroll-behavior:contain;white-space:normal;box-shadow:0 8px 24px rgba(0,0,0,.35);border-radius:8px;line-height:1.55;',
    axisPointer: { type: 'line', lineStyle: { color: 'rgba(139,150,168,.42)', type: 'dashed' } },
    formatter: function (params) {
      if (!Array.isArray(params) || !params.length) return '';
      const title = params[0].axisValueLabel || params[0].axisValue || '';
      const rows = params
        .filter((p) => p && p.value !== null && p.value !== undefined && p.value !== '-' && Number.isFinite(Number(p.value)))
        .slice()
        .sort((a, b) => Number(b.value) - Number(a.value))
        .map((p) => {
          const value = Number(p.value);
          const text = percent ? value.toFixed(1) + '%' : etfFmtTooltip(value) + ' 亿份';
          return `<div class="etf-tip-line"><span>${p.marker || ''} ${escHtml(p.seriesName || '')}</span><b>${text}</b></div>`;
        }).join('');
      return `<div class="etf-tip-name">${escHtml(title)}</div>${rows}`;
    },
  };
}

function etfBaseChartOption(narrow) {
  return {
    backgroundColor: 'transparent',
    animation: false,
    textStyle: { fontFamily: '"Microsoft YaHei", "PingFang SC", "Segoe UI", sans-serif' },
    legend: etfLegendOption(narrow),
  };
}

function etfEndLabel(seriesName, color, percent) {
  return {
    show: true,
    formatter: function (p) { return seriesName + ' ' + etfFmtNum(p.value, percent); },
    color: color,
    fontWeight: 600,
    fontSize: 10.5,
    backgroundColor: 'rgba(22,27,38,.9)',
    padding: [2, 4],
    borderRadius: 3,
    overflow: 'break',
  };
}

function etfDateZoom(dates) {
  return [
    { type: 'inside' },
    {
      type: 'slider',
      height: 18,
      bottom: 12,
      showDetail: true,
      borderColor: '#2a3444',
      backgroundColor: '#111722',
      fillerColor: 'rgba(76,141,255,.16)',
      handleStyle: { color: '#4c8dff', borderColor: '#4c8dff' },
      textStyle: { color: '#8b96a8', fontSize: 10 },
      labelFormatter: function (v) { const d = dates[Math.round(v)]; return d ? d.slice(0, 7) : ''; },
    },
  ];
}

function etfSliceStart(dates, range) {
  if (!range || !dates.length) return 0;
  const last = dates[dates.length - 1];
  const cut = (parseInt(last.slice(0, 4), 10) - range) + last.slice(4);
  for (let i = 0; i < dates.length; i++) if (dates[i] >= cut) return i;
  return 0;
}

function etfRatesFromFirstPositive(values) {
  let base = null;
  for (let i = 0; i < values.length; i++) {
    if (etfIsNum(values[i]) && values[i] > 0) { base = values[i]; break; }
  }
  if (!base) return values.map(() => null);
  return values.map((v) => (etfIsNum(v) && v > 0) ? Math.round(v / base * 1000) / 10 : null);
}

function etfRenderRawChart(el, chartData, narrow) {
  const ind = state.etfIndustry;
  const start = etfSliceStart(chartData.dates, ind.range);
  const dates = chartData.dates.slice(start);
  const series = (chartData.series || []).map((s) => ({
    name: s.name, color: etfColor(s.color), values: s.values.slice(start),
  }));
  const chart = echarts.init(el);
  ind.instances.raw = chart;
  chart.setOption({
    ...etfBaseChartOption(narrow),
    tooltip: etfAxisTooltip(false),
    grid: { left: narrow ? 50 : 68, right: narrow ? 18 : 172, top: 62, bottom: 76 },
    xAxis: {
      type: 'category', data: dates, boundaryGap: false,
      axisLine: { lineStyle: { color: '#2a3444' } }, axisTick: { show: false },
      axisLabel: { color: '#7c8799', fontSize: 10, hideOverlap: true },
    },
    yAxis: {
      type: 'value', scale: true,
      axisLine: { show: false }, axisTick: { show: false },
      splitLine: { lineStyle: { color: 'rgba(42,52,68,.55)', type: 'dashed' } },
      axisLabel: { color: '#7c8799', fontSize: 10, formatter: (v) => etfFmtNum(v, false) },
    },
    dataZoom: etfDateZoom(dates),
    series: series.map((s) => ({
      name: s.name, type: 'line', data: s.values,
      showSymbol: false, symbol: 'circle', symbolSize: 5, sampling: 'lttb',
      lineStyle: { width: 2, opacity: .9 }, itemStyle: { color: s.color }, color: s.color,
      emphasis: { focus: 'series' },
      endLabel: narrow ? { show: false } : etfEndLabel(s.name, s.color, false),
      labelLayout: { hideOverlap: true },
    })),
  });
}

function etfRenderNormChart(el, chartData, narrow) {
  const ind = state.etfIndustry;
  const start = etfSliceStart(chartData.dates, ind.range);
  const dates = chartData.dates.slice(start);
  const series = (chartData.series || []).map((s) => {
    const values = s.values.slice(start);
    return { name: s.name, color: etfColor(s.color), values: etfRatesFromFirstPositive(values) };
  });
  let mn = Infinity;
  let mx = -Infinity;
  let positiveCount = 0;
  series.forEach((s) => s.values.forEach((v) => {
    if (etfIsNum(v) && v > 0) { mn = Math.min(mn, v); mx = Math.max(mx, v); positiveCount++; }
  }));
  const useLog = positiveCount > 10 && Number.isFinite(mn) && mn > 0 && mx / mn > 50;
  let logMin = null;
  let logMax = null;
  let linearMin = null;
  let linearMax = null;
  if (useLog) {
    logMin = Math.pow(10, Math.floor(Math.log10(mn)));
    const vv = mx * 1.15;
    const e10 = Math.floor(Math.log10(vv));
    const mm = vv / Math.pow(10, e10);
    logMax = (mm <= 1 ? 1 : mm <= 2 ? 2 : mm <= 5 ? 5 : 10) * Math.pow(10, e10);
  } else if (Number.isFinite(mn) && Number.isFinite(mx)) {
    const rawLo = Math.min(mn, 100);
    let lo = rawLo;
    let hi = Math.max(mx, 100);
    if (hi === lo) { hi = lo + Math.abs(lo || 1) * 0.02; lo -= Math.abs(lo || 1) * 0.02; }
    const pad = (hi - lo) * 0.08;
    const nice = etfNiceRange(rawLo >= 0 ? Math.max(0, lo - pad) : lo - pad, hi + pad);
    linearMin = nice.min;
    linearMax = nice.max;
  }
  const chart = echarts.init(el);
  ind.instances.norm = chart;
  chart.setOption({
    ...etfBaseChartOption(narrow),
    tooltip: etfAxisTooltip(true),
    grid: { left: narrow ? 54 : 72, right: narrow ? 18 : 172, top: 62, bottom: 76 },
    xAxis: {
      type: 'category', data: dates, boundaryGap: false,
      axisLine: { lineStyle: { color: '#2a3444' } }, axisTick: { show: false },
      axisLabel: { color: '#7c8799', fontSize: 10, hideOverlap: true },
    },
    yAxis: useLog ? {
      type: 'log', min: logMin, max: logMax,
      axisLine: { show: false }, axisTick: { show: false },
      splitLine: { lineStyle: { color: 'rgba(42,52,68,.55)', type: 'dashed' } },
      axisLabel: { color: '#7c8799', fontSize: 10, formatter: (v) => etfFmtNum(v, true) },
    } : {
      type: 'value', min: linearMin, max: linearMax,
      axisLine: { show: false }, axisTick: { show: false },
      splitLine: { lineStyle: { color: 'rgba(42,52,68,.55)', type: 'dashed' } },
      axisLabel: { color: '#7c8799', fontSize: 10, formatter: (v) => etfFmtNum(v, true) },
    },
    dataZoom: etfDateZoom(dates),
    series: series.map((s, idx) => {
      const item = {
        name: s.name, type: 'line', data: s.values,
        showSymbol: false, symbol: 'circle', symbolSize: 5, sampling: 'lttb',
        lineStyle: { width: 2.1, opacity: .9 }, itemStyle: { color: s.color }, color: s.color,
        emphasis: { focus: 'series' },
        endLabel: narrow ? { show: false } : etfEndLabel(s.name, s.color, true),
        labelLayout: { hideOverlap: true },
      };
      if (!useLog) item.areaStyle = { color: s.color, opacity: .08, origin: 100 };
      if (idx === 0) {
        item.markLine = {
          silent: true, symbol: 'none',
          lineStyle: { color: '#8b96a8', type: 'dashed', width: 1.1, opacity: .62 },
          label: { show: false }, data: [{ yAxis: 100 }],
        };
      }
      return item;
    }),
  });
}

function etfRenderWeekChart(el, chartData, narrow) {
  const ind = state.etfIndustry;
  const dates = chartData.week_dates || [];
  const series = (chartData.week_series || []).map((s) => ({
    name: s.name, color: etfColor(s.color), values: s.values || [],
  }));
  let dev = 0;
  series.forEach((s) => s.values.forEach((v) => {
    if (etfIsNum(v)) dev = Math.max(dev, Math.abs(v - 100));
  }));
  const lim = dev <= 2.5 ? 2.5 : Math.ceil(dev * 10) / 10 * 1.15;
  const chart = echarts.init(el);
  ind.instances.week = chart;
  chart.setOption({
    ...etfBaseChartOption(narrow),
    tooltip: etfAxisTooltip(true),
    grid: { left: narrow ? 50 : 64, right: narrow ? 18 : 172, top: 62, bottom: 38 },
    xAxis: {
      type: 'category', data: dates, boundaryGap: false,
      axisLine: { lineStyle: { color: '#2a3444' } }, axisTick: { show: false },
      axisLabel: { color: '#7c8799', fontSize: 10 },
    },
    yAxis: {
      type: 'value', min: 100 - lim, max: 100 + lim, splitNumber: 4,
      axisLine: { show: false }, axisTick: { show: false },
      splitLine: { lineStyle: { color: 'rgba(42,52,68,.55)', type: 'dashed' } },
      axisLabel: { color: '#7c8799', fontSize: 10, formatter: (v) => Number(v).toFixed(1) + '%' },
    },
    series: series.map((s, idx) => {
      const item = {
        name: s.name, type: 'line', data: s.values,
        showSymbol: true, symbol: 'circle', symbolSize: 5,
        lineStyle: { width: 2.1, opacity: .9 }, itemStyle: { color: s.color }, color: s.color,
        emphasis: { focus: 'series' },
        areaStyle: { color: s.color, opacity: .10, origin: 100 },
        endLabel: narrow ? { show: false } : etfEndLabel(s.name, s.color, true),
        labelLayout: { moveOverlap: 'shiftY', hideOverlap: false },
      };
      if (idx === 0) {
        item.markLine = {
          silent: true, symbol: 'none',
          lineStyle: { color: '#8b96a8', type: 'dashed', width: 1.1, opacity: .62 },
          label: { show: false }, data: [{ yAxis: 100 }],
        };
      }
      return item;
    }),
  });
}

function etfRenderCharts() {
  const ind = state.etfIndustry;
  const cid = ind.category;
  const chartData = cid ? ind.charts[cid] : null;
  if (!chartData) return;
  etfDisposeCharts();
  const rawEl = document.getElementById('etfChartRaw');
  const normEl = document.getElementById('etfChartNorm');
  const weekEl = document.getElementById('etfChartWeek');
  const narrow = rawEl.clientWidth > 0 && rawEl.clientWidth < 680;
  try {
    etfRenderRawChart(rawEl, chartData, narrow);
    etfRenderNormChart(normEl, chartData, narrow);
    etfRenderWeekChart(weekEl, chartData, narrow);
  } catch (e) {
    console.error('ETF 行业图表渲染失败', e);
    document.getElementById('etfChartErrorText').textContent = '图表渲染失败：' + etfErrText(e);
    etfSetChartMode('error');
  }
}

function etfResizeCharts() {
  const panel = document.getElementById('panel-etf');
  if (!panel || !panel.classList.contains('active')) return;
  Object.keys(state.etfIndustry.instances || {}).forEach((key) => {
    const chart = state.etfIndustry.instances[key];
    try { if (chart && !chart.isDisposed()) chart.resize(); } catch (e) { /* 忽略 */ }
  });
}

function etfLoadChartsFor(cid, force = false) {
  const ind = state.etfIndustry;
  if (!cid) return;
  const seq = ++ind.chartSeq;
  if (force) delete ind.charts[cid];
  const cached = ind.charts[cid];
  if (cached) {
    ind.chartLoading = null;
    ind.chartError = null;
    etfSetChartMode('ready');
    etfRenderCharts();
    return;
  }

  ind.chartLoading = cid;
  ind.chartError = null;
  etfDisposeCharts();
  etfSetChartMode('loading');

  (async () => {
    try {
      const r = await fetchTimeout(API.etfIndustryCategory(cid), {}, 35000);
      let d;
      try { d = await r.json(); } catch (e) { throw new Error('服务返回了无法解析的数据'); }
      if (!r.ok || !d.ok) throw new Error(d.error || `请求失败（HTTP ${r.status}）`);
      if (!Array.isArray(d.dates) || !Array.isArray(d.series)) throw new Error('图表数据格式不完整');
      if (seq !== ind.chartSeq || ind.category !== cid) return;
      ind.charts[cid] = d;
      ind.chartLoading = null;
      etfSetChartMode('ready');
      etfRenderCharts();
    } catch (e) {
      if (seq !== ind.chartSeq || ind.category !== cid) return;
      ind.chartLoading = null;
      ind.chartError = etfErrText(e);
      document.getElementById('etfChartErrorText').textContent = '图表加载失败：' + ind.chartError;
      etfSetChartMode('error');
    }
  })();
}

function etfSelectCategory(cid, opts = {}) {
  const ind = state.etfIndustry;
  const d = ind.overview;
  if (!d || !Array.isArray(d.categories)) return;
  if (!d.categories.some((c) => c.id === cid)) return;
  ind.category = cid;
  ind.focusSub = opts.sub || null;
  try { localStorage.setItem('candle_etf_category', cid); } catch (e) { /* 忽略 */ }
  etfMarkCategorySelection();
  etfRenderCategoryDetail();
  if (opts.scroll) {
    const detail = document.getElementById('etfDetail');
    if (detail) detail.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
  etfLoadChartsFor(cid);
}

function etfSetRange(range) {
  const ind = state.etfIndustry;
  ind.range = range;
  try { localStorage.setItem('candle_etf_range', String(range)); } catch (e) { /* 忽略 */ }
  document.querySelectorAll('#etfRangeTabs button').forEach((b) => {
    b.classList.toggle('active', Number(b.dataset.range) === range);
  });
  if (ind.category && ind.charts[ind.category]) etfRenderCharts();
}

async function etfLoadIndustry(force = false) {
  const ind = state.etfIndustry;
  if (ind.loading) return;
  ind.loading = true;
  const seq = ++ind.loadSeq;
  const refreshBtn = document.getElementById('etfRefreshBtn');
  const hadOverview = !!ind.overview;
  if (refreshBtn) {
    refreshBtn.disabled = true;
    refreshBtn.textContent = force ? '⏳ 同步中…' : '⏳ 加载中…';
  }
  if (!hadOverview) {
    document.getElementById('etfLoading').classList.remove('hidden');
    document.getElementById('etfError').classList.add('hidden');
    document.getElementById('etfContent').classList.add('hidden');
  }
  try {
    const r = await fetchTimeout(API.etfIndustryOverview(force), {}, force ? 45000 : 35000);
    let d;
    try { d = await r.json(); } catch (e) { throw new Error('服务返回了无法解析的数据'); }
    if (!r.ok || !d.ok) throw new Error(d.error || `请求失败（HTTP ${r.status}）`);
    if (seq !== ind.loadSeq) return;
    ind.overview = d;
    etfDisposeCharts();
    ind.charts = {};
    ind.chartSeq++;
    ind.chartLoading = null;
    ind.chartError = null;

    if (!ind.restored) {
      ind.restored = true;
      try {
        const savedRange = Number(localStorage.getItem('candle_etf_range'));
        if ([0, 1, 3, 5].includes(savedRange)) ind.range = savedRange;
      } catch (e) { /* 忽略 */ }
    }
    const categories = Array.isArray(d.categories) ? d.categories : [];
    if (!ind.category || !categories.some((c) => c.id === ind.category)) {
      let savedCat = null;
      try { savedCat = localStorage.getItem('candle_etf_category'); } catch (e) { /* 忽略 */ }
      ind.category = categories.some((c) => c.id === savedCat)
        ? savedCat
        : (categories[0] ? categories[0].id : null);
    }
    document.querySelectorAll('#etfRangeTabs button').forEach((b) => {
      b.classList.toggle('active', Number(b.dataset.range) === ind.range);
    });

    document.getElementById('etfLoading').classList.add('hidden');
    document.getElementById('etfError').classList.add('hidden');
    document.getElementById('etfContent').classList.remove('hidden');
    etfRenderOverview();
    if (ind.category) {
      etfSelectCategory(ind.category);
    } else {
      etfSetChartMode('error');
      document.getElementById('etfChartErrorText').textContent = '数据源没有返回行业分类';
    }
  } catch (e) {
    if (seq !== ind.loadSeq) return;
    const message = etfErrText(e);
    if (hadOverview && ind.overview) {
      etfShowWarning(`刷新失败：${message}。当前仍展示上次成功加载的数据。`);
    } else {
      document.getElementById('etfLoading').classList.add('hidden');
      document.getElementById('etfError').classList.remove('hidden');
      document.getElementById('etfContent').classList.add('hidden');
      document.getElementById('etfErrorText').textContent = message;
    }
  } finally {
    if (seq === ind.loadSeq) {
      ind.loading = false;
      if (refreshBtn) {
        refreshBtn.disabled = false;
        refreshBtn.textContent = '🔄 刷新数据';
      }
    }
  }
}

function etfIndustryEnter() {
  const ind = state.etfIndustry;
  if (!ind.overview && !ind.loading) {
    etfLoadIndustry(false);
  } else {
    requestAnimationFrame(() => {
      if (ind.category && ind.charts[ind.category] && !ind.chartError) {
        if (!Object.keys(ind.instances || {}).length) etfRenderCharts();
        else etfResizeCharts();
      } else {
        etfResizeCharts();
      }
    });
  }
}

function bindEtfIndustryUI() {
  if (bindEtfIndustryUI.bound) return;
  bindEtfIndustryUI.bound = true;
  const refreshBtn = document.getElementById('etfRefreshBtn');
  const retryBtn = document.getElementById('etfRetryBtn');
  const chartRetryBtn = document.getElementById('etfChartRetryBtn');
  if (refreshBtn) refreshBtn.addEventListener('click', () => etfLoadIndustry(true));
  if (retryBtn) retryBtn.addEventListener('click', () => etfLoadIndustry(false));
  if (chartRetryBtn) chartRetryBtn.addEventListener('click', () => etfLoadChartsFor(state.etfIndustry.category, true));
  document.querySelectorAll('#etfRangeTabs button').forEach((b) => {
    b.addEventListener('click', () => etfSetRange(Number(b.dataset.range)));
  });
  let resizeTimer = null;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(etfResizeCharts, 140);
  });
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', bindEtfIndustryUI);
} else {
  bindEtfIndustryUI();
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', bindRiskUI);
} else {
  bindRiskUI();
}

// ===================== ST 与暴雷预警 =====================
function riskErrText(e) {
  return (e && (e.message || e)) || '未知错误';
}

function riskEnter() {
  if (!state.riskLoaded) {
    loadRisk(false);
  } else {
    renderRisk();
  }
}

async function loadRisk(force) {
  const loading = document.getElementById('riskLoading');
  const errorBox = document.getElementById('riskError');
  const content = document.getElementById('riskContent');
  const btn = document.getElementById('riskRefreshBtn');
  if (btn) { btn.disabled = true; btn.textContent = force ? '⏳ 重建中…' : '⏳ 加载中…'; }
  if (!state.riskLoaded) {
    loading.classList.remove('hidden');
    errorBox.classList.add('hidden');
    content.classList.add('hidden');
  }
  try {
    const r = await fetchTimeout(API.riskOverview(force), {}, force ? 120000 : 120000);
    const d = await r.json();
    if (!r.ok || d.error) throw new Error(d.error || `请求失败（HTTP ${r.status}）`);
    state.riskData = d;
    state.riskLoaded = true;
    loading.classList.add('hidden');
    errorBox.classList.add('hidden');
    content.classList.remove('hidden');
    renderRisk();
  } catch (e) {
    loading.classList.add('hidden');
    errorBox.classList.remove('hidden');
    document.getElementById('riskErrorText').textContent = riskErrText(e);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '🔄 刷新数据'; }
  }
}

// 分栏定义：all 全部 / st 仅 ST / forecast 业绩暴雷 / ann 风险公告
const RISK_TABS = [
  { key: 'all', zh: '全部风险' },
  { key: 'st', zh: 'ST / *ST' },
  { key: 'forecast', zh: '业绩暴雷' },
  { key: 'ann', zh: '风险公告' },
];

function riskTabMatch(s, key) {
  if (key === 'all') return true;
  if (key === 'st') return !!s.st_type;
  if (key === 'forecast') return (s.reasons || []).some((r) => ['业绩预亏', '业绩预减', '连续亏损', '本期亏损', '营收腰斩'].includes(r.tag));
  if (key === 'ann') return (s.ann_level || 0) > 0;
  return true;
}

function riskTagMatch(s, tag) {
  if (!tag || tag === 'all') return true;
  if (tag === 'ST') return !!s.st_type;
  if (tag === '公告') return (s.ann_level || 0) > 0;
  return (s.reasons || []).some((r) => r.tag === tag);
}

function riskFilteredStocks() {
  const d = state.riskData || {};
  const kw = (state.riskKw || '').trim().toLowerCase();
  const list = d.stocks || [];
  return list.filter((s) => {
    if (state.riskHideSt && s.st_type) return false;
    if (!riskTabMatch(s, state.riskTab)) return false;
    if (!riskTagMatch(s, state.riskTag)) return false;
    if (kw) {
      const hay = `${s.code} ${s.name} ${(s.reasons || []).map((r) => r.tag + r.text).join(' ')}`.toLowerCase();
      if (!hay.includes(kw)) return false;
    }
    return true;
  });
}

// 公告链接（东财公告正文页）：art_code → data.eastmoney.com/notices/detail/<art_code>.html
function riskAnnHtml(a) {
  const title = escHtml(a.title || '');
  if (a.code) {
    return `<a class="risk-ann-link" href="https://data.eastmoney.com/notices/detail/${encodeURIComponent(a.code)}.html" target="_blank" rel="noopener noreferrer">${title}</a>`;
  }
  return title;
}

function riskTagClass(tag) {
  if (tag === 'ST' || tag === '*ST' || tag === '退市整理') return 'st';
  if (['业绩预亏', '业绩预减', '连续亏损', '本期亏损', '营收腰斩', '面值退市风险'].includes(tag)) return 'loss';
  if (['终止上市', '立案', '立案调查', '退市整理', '退市风险警示', '风险警示', '纪律处分', '公开谴责', '通报批评', '监管函', '问询函', '关注函', '担保逾期', '债务逾期', '资金占用', '违规担保'].includes(tag)) return 'ann';
  return 'other';
}

function riskRenderKpis(d) {
  const st = d.stats || {};
  const box = document.getElementById('riskKpis');
  const items = [
    { label: '高危股（≥90）', value: st.high || 0, cls: 'high', sub: '*ST / 退市风险警示 / 终止上市' },
    { label: '中危股（70~89）', value: st.mid || 0, cls: 'mid', sub: '连续亏损 / 续亏' },
    { label: '中低危（<70）', value: st.low || 0, cls: '', sub: '单期亏损 / 营收腰斩' },
    { label: 'ST / *ST 总数', value: st.st || 0, cls: 'st', sub: '名称带 ST 风险警示' },
    { label: '风险公告命中', value: st.ann || 0, cls: 'ann', sub: '近 120 天公告关键词' },
  ];
  box.innerHTML = items.map((it) => `
    <div class="risk-kpi ${it.cls}">
      <div class="risk-kpi-label">${it.label}</div>
      <div class="risk-kpi-value">${it.value}</div>
      <div class="risk-kpi-sub">${it.sub}</div>
    </div>`).join('');
}

function riskRenderTabs(d) {
  const st = d.stats || {};
  const total = d.total || 0;
  const cnt = { all: total, st: st.st || 0, forecast: st.loss || 0, ann: st.ann || 0 };
  const box = document.getElementById('riskTabs');
  box.innerHTML = RISK_TABS.map((t) => `
    <div class="risk-tab ${state.riskTab === t.key ? 'active' : ''}" data-key="${t.key}">
      ${t.zh}<span class="cnt">${cnt[t.key] || 0}</span>
    </div>`).join('');
  box.querySelectorAll('.risk-tab').forEach((el) => {
    el.addEventListener('click', () => {
      state.riskTab = el.dataset.key;
      renderRisk();
    });
  });
}

function riskRenderTags(d) {
  const box = document.getElementById('riskTags');
  if (!box) return;
  const tags = d.tags || [];
  box.innerHTML = `<span class="risk-chip ${state.riskTag === 'all' ? 'active' : ''}" data-tag="all">全部</span>` +
    tags.map((t) => `<span class="risk-chip ${state.riskTag === t.tag ? 'active' : ''}" data-tag="${t.tag}">${t.tag} ${t.count}</span>`).join('');
  box.querySelectorAll('.risk-chip').forEach((el) => {
    el.addEventListener('click', () => {
      state.riskTag = el.dataset.tag;
      renderRisk();
    });
  });
}

function riskRenderTable(list) {
  const box = document.getElementById('riskTable');
  document.getElementById('riskCount').textContent = `共 ${list.length} 只`;
  if (!list.length) {
    box.innerHTML = '<tr><td colspan="7"><div class="risk-empty">没有符合条件的风险股票</div></td></tr>';
    return;
  }
  const rows = list.map((s) => {
    const pct = s.change_pct;
    const pctHtml = (pct === null || pct === undefined)
      ? '<span style="color:var(--text-faint)">—</span>'
      : `<span style="color:${pct >= 0 ? 'var(--up)' : 'var(--down)'}">${pct >= 0 ? '+' : ''}${Number(pct).toFixed(2)}%</span>`;
    const reasons = (s.reasons || []).map((r) =>
      `<span class="risk-tag ${riskTagClass(r.tag)}">${r.tag}</span>`).join('');
    const reasonText = (s.reasons || []).map((r) => r.text).filter(Boolean).join('；');
    const anns = (s.ann || []).slice(0, 2).map((a) =>
      `<div><span class="date">${a.date ? a.date.slice(5) : ''}</span><b>${a.keyword}</b> ${riskAnnHtml(a)}</div>`).join('');
    const annMore = (s.ann || []).length > 2
      ? `<span class="risk-sub">另有 ${(s.ann || []).length - 2} 条公告</span>` : '';
    const profit = (s.netprofit === null || s.netprofit === undefined)
      ? '—'
      : `${(Number(s.netprofit) / 1e8).toFixed(2)} 亿`;
    const profitYoy = (s.profit_yoy === null || s.profit_yoy === undefined) ? ''
      : `<span class="risk-sub">同比 ${Number(s.profit_yoy).toFixed(1)}%</span>`;
    return `<tr data-code="${s.code}">
      <td><span class="risk-code">${s.code}</span></td>
      <td><span class="risk-name ${s.st_type ? 'st' : ''}">${s.name || '—'}</span></td>
      <td><span class="risk-sev ${s.tier}">${s.severity}</span></td>
      <td>${reasons}<div class="risk-reason">${reasonText || '—'}</div></td>
      <td>${profit}${profitYoy}</td>
      <td>${pctHtml}</td>
      <td><div class="risk-ann">${anns || '<span style="color:var(--text-faint)">—</span>'}</div>${annMore}</td>
    </tr>`;
  }).join('');
  box.innerHTML = `<thead>
      <tr>
        <th style="width:78px">代码</th>
        <th style="width:120px">名称</th>
        <th style="width:64px">严重度</th>
        <th>风险标签 / 说明</th>
        <th style="width:110px">最近一期净利</th>
        <th style="width:82px">涨跌幅</th>
        <th style="width:360px">风险公告</th>
      </tr>
    </thead><tbody>${rows}</tbody>`;
  box.querySelectorAll('tbody tr').forEach((tr) => {
    tr.addEventListener('click', () => {
      if (typeof openKline !== 'function') return;
      // 侧栏只列当前筛选后的风险股，便于上一只/下一只连续查看
      const group = { list: list.map((s) => ({ code: s.code, name: s.name, change_pct: s.change_pct })), label: '风险清单' };
      openKline(tr.dataset.code, 'daily', null, group);
    });
  });
}

function renderRisk() {
  const d = state.riskData;
  if (!d) return;
  document.getElementById('riskSubline').textContent =
    `风险警示股 + 业绩暴雷 + 风险公告 · 报告期 ${d.report_period || '—'} · 更新于 ${d.ts || '—'}`;
  riskRenderKpis(d);
  riskRenderTabs(d);
  riskRenderTags(d);
  const list = riskFilteredStocks();
  riskRenderTable(list);
}

function bindRiskUI() {
  if (bindRiskUI.bound) return;
  bindRiskUI.bound = true;
  const refreshBtn = document.getElementById('riskRefreshBtn');
  const retryBtn = document.getElementById('riskRetryBtn');
  const search = document.getElementById('riskSearch');
  if (refreshBtn) refreshBtn.addEventListener('click', () => loadRisk(true));
  if (retryBtn) retryBtn.addEventListener('click', () => loadRisk(false));
  if (search) {
    let t = null;
    search.addEventListener('input', () => {
      clearTimeout(t);
      t = setTimeout(() => {
        state.riskKw = search.value || '';
        if (state.riskLoaded) renderRisk();
      }, 180);
    });
  }
  const hideSt = document.getElementById('riskHideSt');
  if (hideSt) {
    hideSt.checked = !!state.riskHideSt;
    hideSt.addEventListener('change', () => {
      state.riskHideSt = hideSt.checked;
      if (state.riskLoaded) renderRisk();
    });
  }
}
