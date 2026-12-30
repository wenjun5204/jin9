// 统一存储层：按模块分 key 存储（规避 chrome.storage.sync 单 key 8KB 配额上限）
// 支持 sync 优先 + 自动降级 local + 向后兼容旧版存储结构 + 配置 JSON 导入导出

export const STORAGE_KEYS = {
  SNAPSHOT: "snapshot",          // session: 行情/快讯快照
  SW_STATE: "swState",           // session: 退避/节流/去重等 SW 易失状态持久化
  WATCH: "watchlist",            // sync/local: { secids: [], names: {} }
  SETTINGS: "settings",          // sync/local: 刷新、Badge、摸鱼、通知开关、自定义指数
  HOLDINGS: "holdings",          // local: 持仓数据（敏感财务数据仅存本地不云同步）{ [secid]: { cost, shares } }
  ALERTS: "alerts",              // sync/local: { priceRules: { [secid]: { above, below, pctMove } }, newsKeywords: [], calReminders: [] }
};

export const DEFAULT_WATCHLIST = {
  secids: ["1.600519", "0.300750", "0.002594", "1.601318"],
  names: {
    "1.600519": "贵州茅台",
    "0.300750": "宁德时代",
    "0.002594": "比亚迪",
    "1.601318": "中国平安",
  },
};

export const DEFAULT_INDEX_SECIDS = [
  "1.000001",
  "0.399001",
  "0.399006",
  "100.HSI",
  "100.NDX",
  "101.GC00Y",
  "122.XAU",
  "133.USDCNH",
];

export const DEFAULT_SETTINGS = {
  refreshMs: 15000,
  newsMs: 15000,
  indexOrder: [],
  enabledIndexes: DEFAULT_INDEX_SECIDS, // 用户自定义启用的顶部指数卡片
  badgeSecid: "1.000001",               // 工具栏 Badge 绑定的标的（空字符串表示关闭）
  bossMode: false,                      // 摸鱼/隐私模式（低饱和灰白 + 隐藏金额）
  notifyImportantNews: false,           // 重要快讯推送桌面通知
  notifyWatchNews: false,               // 自选股相关快讯推送通知
  notifyKeywordNews: false,             // 关键词命中快讯推送通知
  notifyPriceAlert: true,               // 价格/异动预警通知
  notifyCalendar: true,                 // 日历订阅提醒通知
};

export const DEFAULT_ALERTS = {
  priceRules: {},     // { [secid]: { above: number|null, below: number|null, pctMove: number|null } }
  newsKeywords: [],   // ["降准", "美联储", ...]
  calReminders: [],   // [{ id, date, time, country, name, kind }]
};

export const DEFAULT_SNAPSHOT = {
  indexes: [],
  watch: [],
  sectorsUp: [],
  sectorsDown: [],
  breadth: { up: 0, down: 0, flat: 0 },
  marketFlow: null,
  news: [],
  quotesTs: 0,
  newsTs: 0,
  lastError: null,
  lastErrorTs: 0,
  poolDate: "",
};

export const DEFAULT_SW_STATE = {
  emFailCount: 0,
  emBackoffUntil: 0,
  lastSectorsTs: 0,
  lastPoolTs: 0,
  lastPoolDate: "",
  notifiedMap: {}, // { ruleKey: timestamp } 冷却去重
};

/** 写入同步存储（优先 sync，失败自动降级 local） */
export async function syncSet(key, value) {
  try {
    await chrome.storage.sync.set({ [key]: value });
    return "sync";
  } catch (e) {
    console.warn(`[盯盘快讯] sync 写入 ${key} 失败(${e?.message})，降级本地存储`);
    await chrome.storage.local.set({ [key]: value });
    return "local";
  }
}

/** 读取同步存储（优先 sync，兼容旧版 local 数据） */
export async function syncGet(key, fallback) {
  const fromSync = await chrome.storage.sync.get(key).catch(() => ({}));
  if (fromSync && fromSync[key] !== undefined) return fromSync[key];
  const fromLocal = await chrome.storage.local.get(key).catch(() => ({}));
  if (fromLocal && fromLocal[key] !== undefined) return fromLocal[key];
  return typeof fallback === "function" ? fallback() : fallback;
}

export async function getWatchlist() {
  const w = await syncGet(STORAGE_KEYS.WATCH, null);
  if (!w || !Array.isArray(w.secids)) {
    return { secids: [...DEFAULT_WATCHLIST.secids], names: { ...DEFAULT_WATCHLIST.names } };
  }
  return { secids: w.secids, names: w.names || {} };
}

export async function setWatchlist(w) {
  return syncSet(STORAGE_KEYS.WATCH, { secids: w.secids || [], names: w.names || {} });
}

export async function getSettings() {
  const raw = await syncGet(STORAGE_KEYS.SETTINGS, null);
  const merged = { ...DEFAULT_SETTINGS, ...(raw || {}) };
  if (!Array.isArray(merged.enabledIndexes) || !merged.enabledIndexes.length) {
    merged.enabledIndexes = [...DEFAULT_INDEX_SECIDS];
  }
  if (!Array.isArray(merged.indexOrder)) {
    merged.indexOrder = [];
  }
  return merged;
}

export async function setSettings(patch) {
  const cur = await getSettings();
  const next = { ...cur, ...patch };
  await syncSet(STORAGE_KEYS.SETTINGS, next);
  return next;
}

/** 持仓仅存 local，避免财务数据上传云端 */
export async function getHoldings() {
  const res = await chrome.storage.local.get(STORAGE_KEYS.HOLDINGS).catch(() => ({}));
  return res?.[STORAGE_KEYS.HOLDINGS] || {};
}

export async function setHoldings(holdings) {
  await chrome.storage.local.set({ [STORAGE_KEYS.HOLDINGS]: holdings || {} });
  return holdings || {};
}

export async function getAlerts() {
  const raw = await syncGet(STORAGE_KEYS.ALERTS, null);
  return {
    priceRules: { ...(raw?.priceRules || {}) },
    newsKeywords: Array.isArray(raw?.newsKeywords) ? raw.newsKeywords : [],
    calReminders: Array.isArray(raw?.calReminders) ? raw.calReminders : [],
  };
}

export async function setAlerts(alerts) {
  const clean = {
    priceRules: alerts?.priceRules || {},
    newsKeywords: Array.isArray(alerts?.newsKeywords) ? alerts.newsKeywords : [],
    calReminders: Array.isArray(alerts?.calReminders) ? alerts.calReminders : [],
  };
  await syncSet(STORAGE_KEYS.ALERTS, clean);
  return clean;
}

export async function getSnapshot() {
  const res = await chrome.storage.session.get(STORAGE_KEYS.SNAPSHOT).catch(() => ({}));
  return res?.[STORAGE_KEYS.SNAPSHOT]
    ? { ...DEFAULT_SNAPSHOT, ...res[STORAGE_KEYS.SNAPSHOT] }
    : { ...DEFAULT_SNAPSHOT };
}

export async function saveSnapshot(snap) {
  await chrome.storage.session.set({ [STORAGE_KEYS.SNAPSHOT]: snap });
}

export async function getSwState() {
  const res = await chrome.storage.session.get(STORAGE_KEYS.SW_STATE).catch(() => ({}));
  return res?.[STORAGE_KEYS.SW_STATE]
    ? { ...DEFAULT_SW_STATE, ...res[STORAGE_KEYS.SW_STATE] }
    : { ...DEFAULT_SW_STATE };
}

export async function saveSwState(state) {
  await chrome.storage.session.set({ [STORAGE_KEYS.SW_STATE]: state });
}

/** 导出全部用户配置为可移植 JSON 对象 */
export function buildExportBundle({ watchlist, settings, alerts, holdings }) {
  return {
    schema: "jin9-config-v1",
    exportedAt: new Date().toISOString(),
    watchlist,
    settings,
    alerts,
    holdings,
  };
}

/** 校验并规范化导入配置 JSON */
export function parseImportBundle(raw) {
  const obj = typeof raw === "string" ? JSON.parse(raw) : raw;
  if (!obj || typeof obj !== "object") throw new Error("无效的配置文件格式");
  const out = {};
  if (obj.watchlist && Array.isArray(obj.watchlist.secids)) {
    out.watchlist = {
      secids: [...new Set(obj.watchlist.secids.map(String).filter(Boolean))],
      names: typeof obj.watchlist.names === "object" && obj.watchlist.names ? obj.watchlist.names : {},
    };
  }
  if (obj.settings && typeof obj.settings === "object") {
    out.settings = { ...DEFAULT_SETTINGS, ...obj.settings };
  }
  if (obj.alerts && typeof obj.alerts === "object") {
    out.alerts = {
      priceRules: typeof obj.alerts.priceRules === "object" && obj.alerts.priceRules ? obj.alerts.priceRules : {},
      newsKeywords: Array.isArray(obj.alerts.newsKeywords) ? obj.alerts.newsKeywords.map(String).filter(Boolean) : [],
      calReminders: Array.isArray(obj.alerts.calReminders) ? obj.alerts.calReminders : [],
    };
  }
  if (obj.holdings && typeof obj.holdings === "object") {
    out.holdings = obj.holdings;
  }
  if (!Object.keys(out).length) throw new Error("配置文件中未找到有效字段");
  return out;
}
