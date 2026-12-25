// Service Worker：数据中枢
// 职责：alarms 保活 + 定时拉取行情/快讯 -> 增量合并 -> 写入 storage.session -> 广播给 popup
// 抗限流设计：
//  1) 指数 + 自选 + 深证综指成交额合并为 1 次东财 ulist/get 请求，大幅降低 push2 连接数
//  2) 板块榜降频拉取且与核心行情隔离（单接口失败保留上一帧缓存，不整轮报错）
//  3) 东财 push2 断连/限流时指数退避，同时自动用腾讯 qt.gtimg.cn 无缝兜底（指数 + 自选 + 成交额）
//  4) 弹窗关闭或非交易时段自动降频，避免后台空转打满 IP 额度
import * as emQ from "../lib/sources/em-quotes.js";
import * as emN from "../lib/sources/em-news.js";
import * as tx from "../lib/sources/tx-quotes.js";

const CACHE_KEY = "snapshot";
const WATCH_KEY = "watchlist"; // 自选股（跨会话持久）
const SETTINGS_KEY = "settings";

const TURNOVER_SECIDS = ["1.000001", "0.399106"];
const INDEX_SECID_LIST = emQ.INDEXES.map((i) => i.secid);

// 默认配置
const DEFAULTS = {
  refreshMs: 15000, // 行情刷新间隔（弹窗打开时）
  newsMs: 15000, // 快讯刷新间隔
};

// 行情源退避与并发控制状态
let emFailCount = 0;
let emBackoffUntil = 0;
let lastSectorsTs = 0;
let quotesInFlight = false;
let newsInFlight = false;

// 高频定时器（SW 存活期间有效）；alarms 仅作保活心跳
let quoteTimer = null;
let newsTimer = null;

// ---------- 生命周期 ----------
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", async () => {
  try {
    await self.clients.claim();
    const settings = await getSettings();
    await ensureAlarms(settings).catch(() => {});
    startTimers(settings);
    await Promise.allSettled([pollQuotes({ force: true }), pollNews()]);
  } catch (err) {
    console.warn("[盯盘快讯] 激活流程异常: ", err?.message);
  }
});

// ---------- 定时与调度 ----------
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== "heartbeat") return;
  getSettings().then((settings) => {
    startTimers(settings);
    Promise.allSettled([pollQuotes(), pollNews()]);
  });
});

async function ensureAlarms() {
  await chrome.alarms.create("heartbeat", {
    periodInMinutes: 0.5,
  });
}

function startTimers(settings) {
  stopTimers();
  const qms = Math.max(5000, Number(settings.refreshMs) || 15000);
  const nms = Math.max(5000, Number(settings.newsMs) || 15000);
  quoteTimer = setInterval(() => pollQuotes(), qms);
  newsTimer = setInterval(() => pollNews(), nms);
}

function stopTimers() {
  if (quoteTimer) clearInterval(quoteTimer);
  if (newsTimer) clearInterval(newsTimer);
  quoteTimer = null;
  newsTimer = null;
}

/** A 股交易时段判断（周一至周五 09:15-11:35 / 12:55-15:10） */
function isCnTradingHours(now = new Date()) {
  const day = now.getDay();
  if (day === 0 || day === 6) return false;
  const mins = now.getHours() * 60 + now.getMinutes();
  return (mins >= 9 * 60 + 15 && mins <= 11 * 60 + 35) || (mins >= 12 * 60 + 55 && mins <= 15 * 60 + 10);
}

async function hasOpenPopup() {
  const clients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  return clients.length > 0;
}

// ---------- 行情拉取（合并请求 + 单源隔离 + 腾讯全量兜底） ----------

function mergeByOrder(secids, freshMap, prevList) {
  const prevMap = new Map((prevList || []).map((item) => [item.secid, item]));
  const out = [];
  for (const s of secids) {
    const row = freshMap.get(s) || prevMap.get(s);
    if (row) out.push(row);
  }
  return out;
}

function calcTurnover(quoteMap) {
  let total = 0;
  for (const s of TURNOVER_SECIDS) {
    const q = quoteMap.get(s);
    if (q && q.amount > 0) total += q.amount;
  }
  return total;
}

async function pollQuotes({ force = false } = {}) {
  if (quotesInFlight) return;

  const prevSnap = await getSnapshot();
  const now = Date.now();

  // 非强制刷新且弹窗未打开时，按交易时段降频，避免后台空转触发东财限流
  if (!force) {
    const popupOpen = await hasOpenPopup();
    if (!popupOpen && prevSnap.quotesTs > 0) {
      const minInterval = isCnTradingHours() ? 60_000 : 300_000;
      if (now - prevSnap.quotesTs < minInterval) return;
    }
  } else {
    // 手动刷新 / 刚打开弹窗：清掉退避窗口，立即探测东财是否恢复
    emBackoffUntil = 0;
  }

  quotesInFlight = true;
  try {
    const watch = await getWatchlist();
    const batchSecids = [...new Set([...INDEX_SECID_LIST, ...watch.secids, ...TURNOVER_SECIDS])];

    // 1) 核心行情（指数 + 自选 + 两市成交额）：合并为 1 次东财请求；限流/失败即无缝切腾讯
    let quoteRows = null;
    let usedTxFallback = false;
    let emCoreErr = null;

    const skipEmDueToBackoff = !force && now < emBackoffUntil;
    if (!skipEmDueToBackoff) {
      try {
        const rows = await emQ.fetchQuotesBatch(batchSecids);
        if (rows.length > 0) {
          quoteRows = rows;
          emFailCount = 0;
          emBackoffUntil = 0;
        } else {
          throw new Error("东财行情返回为空");
        }
      } catch (err) {
        emCoreErr = err;
        emFailCount++;
        // 指数退避：30s -> 60s -> 120s -> 上限 180s
        const backoffMs = Math.min(180_000, 30_000 * Math.pow(2, Math.min(emFailCount - 1, 3)));
        emBackoffUntil = Date.now() + backoffMs;
      }
    }

    if (!quoteRows) {
      try {
        const txRows = await tx.fetchTxQuotes(batchSecids);
        if (txRows.length > 0) {
          quoteRows = txRows;
          usedTxFallback = true;
        } else {
          throw new Error("腾讯兜底返回为空");
        }
      } catch (txErr) {
        markQuotesError(emCoreErr || txErr);
        return;
      }
    }

    const quoteMap = new Map(quoteRows.map((q) => [q.secid, q]));
    const indexes = mergeByOrder(INDEX_SECID_LIST, quoteMap, prevSnap.indexes);
    const watchQuotes = mergeByOrder(watch.secids, quoteMap, prevSnap.watch);
    const turnover = calcTurnover(quoteMap);

    // 2) 涨跌分布 / 涨跌停池（push2ex 独立且稳定）+ 板块榜（按需降频 + 单源隔离）
    const needSectors =
      !usedTxFallback &&
      Date.now() >= emBackoffUntil &&
      (force || !prevSnap.sectorsUp?.length || !prevSnap.sectorsDown?.length || now - lastSectorsTs >= 30_000);

    const [breadthRes, poolsRes, sectorsUpRes, sectorsDownRes] = await Promise.allSettled([
      emQ.fetchBreadth(),
      emQ.fetchPoolCounts(),
      needSectors ? emQ.fetchSectors({ dir: "up", pz: 15 }) : Promise.resolve(null),
      needSectors ? emQ.fetchSectors({ dir: "down", pz: 15 }) : Promise.resolve(null),
    ]);

    const patch = {
      indexes,
      watch: watchQuotes,
      quotesTs: Date.now(),
      lastError: usedTxFallback ? "东财行情限流，已自动切换腾讯数据源" : null,
      lastErrorTs: usedTxFallback ? Date.now() : 0,
    };

    if (breadthRes.status === "fulfilled" && breadthRes.value) {
      patch.breadth = breadthRes.value;
    }

    const pools = poolsRes.status === "fulfilled" ? poolsRes.value : null;
    if (pools || turnover > 0) {
      const prevFlow = prevSnap.marketFlow || {};
      patch.marketFlow = {
        turnover: turnover > 0 ? turnover : prevFlow.turnover || 0,
        limitUp: pools ? pools.limitUp : prevFlow.limitUp || 0,
        limitDown: pools ? pools.limitDown : prevFlow.limitDown || 0,
        broken: pools ? pools.broken : prevFlow.broken || 0,
        ts: Date.now(),
      };
    }

    let sectorsUpdated = false;
    if (sectorsUpRes.status === "fulfilled" && Array.isArray(sectorsUpRes.value) && sectorsUpRes.value.length) {
      patch.sectorsUp = sectorsUpRes.value;
      sectorsUpdated = true;
    }
    if (sectorsDownRes.status === "fulfilled" && Array.isArray(sectorsDownRes.value) && sectorsDownRes.value.length) {
      patch.sectorsDown = sectorsDownRes.value;
      sectorsUpdated = true;
    }
    if (sectorsUpdated) lastSectorsTs = Date.now();

    await updateSnapshot(patch);
    broadcast();
  } catch (err) {
    markQuotesError(err);
  } finally {
    quotesInFlight = false;
  }
}

async function markQuotesError(err) {
  const msg = `行情获取失败: ${err?.message || err}`;
  await updateSnapshot({ lastError: msg, lastErrorTs: Date.now() });
  broadcast();
}

// ---------- 快讯拉取（增量） ----------

async function pollNews() {
  if (newsInFlight) return;
  newsInFlight = true;
  try {
    const snapshot = await getSnapshot();
    const { list } = await emN.fetchNews({ size: 20 });
    if (!list.length) {
      broadcast();
      return;
    }
    const existing = snapshot.news || [];
    const seen = new Set(existing.map((n) => n.id));
    const added = list.filter((n) => !seen.has(n.id));
    await updateSnapshot({
      news: [...added, ...existing].slice(0, 100),
      newsTs: Date.now(),
    });
    broadcast(added.length ? { added: added.length } : undefined);
  } catch (err) {
    // 快讯失败静默退避，不打断 UI
  } finally {
    newsInFlight = false;
  }
}

// ---------- 快照读写 ----------

let snapshotChain = Promise.resolve();
function updateSnapshot(patch) {
  const task = snapshotChain.then(async () => {
    const snap = await getSnapshot();
    Object.assign(snap, patch);
    await saveSnapshot(snap);
    return snap;
  });
  snapshotChain = task.catch(() => null);
  return task;
}

async function getSnapshot() {
  const { [CACHE_KEY]: snap } = await chrome.storage.session.get(CACHE_KEY);
  return (
    snap || {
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
    }
  );
}

async function saveSnapshot(snap) {
  await chrome.storage.session.set({ [CACHE_KEY]: snap });
}

// ---------- 消息处理 ----------

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    switch (msg?.type) {
      case "GET_SNAPSHOT":
        return { ok: true, snapshot: await getSnapshot(), settings: await getSettings() };
      case "REFRESH_NOW": {
        const cached = await getSnapshot();
        const settings = await getSettings();
        await ensureAlarms(settings).catch(() => {});
        startTimers(settings);
        updateSnapshot({ lastError: null, lastErrorTs: 0 });
        Promise.allSettled([pollQuotes({ force: true }), pollNews()]);
        return { ok: true, snapshot: cached, settings };
      }
      case "GET_WATCH":
        return { ok: true, watch: await getWatchlist() };
      case "ADD_WATCH": {
        const w = await getWatchlist();
        if (!w.secids.includes(msg.secid)) {
          w.secids.push(msg.secid);
          w.names[msg.secid] = msg.name || "";
          await setWatchlist(w);
          pollQuotes({ force: true });
        }
        return { ok: true, watch: w };
      }
      case "REMOVE_WATCH": {
        const w = await getWatchlist();
        w.secids = w.secids.filter((s) => s !== msg.secid);
        delete w.names[msg.secid];
        await setWatchlist(w);
        pollQuotes({ force: true });
        return { ok: true, watch: w };
      }
      case "GET_SETTINGS":
        return { ok: true, settings: await getSettings() };
      case "SET_SETTINGS": {
        const cur = await getSettings();
        const next = { ...cur, ...msg.settings };
        await storageSet(SETTINGS_KEY, next);
        await ensureAlarms(next).catch(() => {});
        startTimers(next);
        return { ok: true, settings: next };
      }
      default:
        return { ok: false, error: "unknown type" };
    }
  })()
    .then((res) => sendResponse(res))
    .catch((err) => sendResponse({ ok: false, error: err.message }));
  return true;
});

// ---------- 自选 / 设置 ----------

async function storageSet(key, value) {
  try {
    await chrome.storage.sync.set({ [key]: value });
    return "sync";
  } catch (e) {
    console.warn(`[盯盘快讯] sync 写入失败(${e?.message})，降级本地存储`);
    await chrome.storage.local.set({ [key]: value });
    return "local";
  }
}

async function getWatchlist() {
  const fromSync = await chrome.storage.sync.get(WATCH_KEY).catch(() => ({}));
  const fromLocal = await chrome.storage.local.get(WATCH_KEY);
  const w = fromSync[WATCH_KEY] ?? fromLocal[WATCH_KEY];
  return (
    w || {
      secids: ["1.600519", "0.300750", "0.002594", "1.601318"],
      names: {
        "1.600519": "贵州茅台",
        "0.300750": "宁德时代",
        "0.002594": "比亚迪",
        "1.601318": "中国平安",
      },
    }
  );
}

async function setWatchlist(w) {
  await storageSet(WATCH_KEY, w);
}

async function getSettings() {
  const fromSync = await chrome.storage.sync.get(SETTINGS_KEY).catch(() => ({}));
  const fromLocal = await chrome.storage.local.get(SETTINGS_KEY);
  const s = fromSync[SETTINGS_KEY] ?? fromLocal[SETTINGS_KEY];
  return s || DEFAULTS;
}

// ---------- 广播 ----------

async function broadcast(extra) {
  const clients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  const snapshot = await getSnapshot();
  for (const c of clients) {
    c.postMessage({ type: "DATA_UPDATE", snapshot, ...(extra || {}), ts: Date.now() });
  }
}
