// Service Worker：数据中枢
// 职责：alarms 保活 + 定时拉取行情/快讯 -> 增量合并 -> 写入 storage.session（触发前端 storage.onChanged 实时刷新）
//       -> 更新扩展图标 Badge -> 评估价格/异动/快讯/日历预警并发送桌面通知
import * as emQ from "../lib/sources/em-quotes.js";
import * as emN from "../lib/sources/em-news.js";
import * as tx from "../lib/sources/tx-quotes.js";
import * as store from "../lib/storage.js";
import { isCnTradingHours, fmtPct } from "../lib/utils.js";
import {
  pruneNotifiedMap,
  evaluatePriceAlerts,
  evaluateNewsAlerts,
  evaluateCalendarAlerts,
  dispatchNotifications,
} from "./alerts.js";

const TURNOVER_SECIDS = ["1.000001", "0.399106"];

// 单实例并发互斥（防重入；易失退避/去重状态持久化在 storage.session 的 swState）
let quotesInFlight = false;
let newsInFlight = false;
let quoteTimer = null;
let newsTimer = null;
const notificationUrlMap = new Map();

// ---------- 生命周期 ----------
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", async () => {
  try {
    await self.clients.claim();
    const settings = await store.getSettings();
    await ensureAlarms().catch(() => {});
    startTimers(settings);
    await Promise.allSettled([pollQuotes({ force: true }), pollNews({ force: true })]);
  } catch (err) {
    console.warn("[盯盘快讯] 激活流程异常:", err?.message);
  }
});

chrome.runtime.onStartup?.addListener(async () => {
  const settings = await store.getSettings();
  await ensureAlarms().catch(() => {});
  startTimers(settings);
  Promise.allSettled([pollQuotes({ force: true }), pollNews()]);
});

// ---------- 定时与调度 ----------
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== "heartbeat") return;
  store.getSettings().then((settings) => {
    startTimers(settings);
    Promise.allSettled([pollQuotes(), pollNews(), checkCalendarReminders(settings)]);
  });
});

async function ensureAlarms() {
  await chrome.alarms.create("heartbeat", { periodInMinutes: 0.5 });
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

/** 检测是否有打开的扩展页面（Popup 或 SidePanel） */
async function hasOpenUi() {
  const clients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  return clients.length > 0;
}

// ---------- 快捷键 & 通知点击 ----------
chrome.commands?.onCommand?.addListener(async (command) => {
  if (command === "toggle-boss-mode") {
    const cur = await store.getSettings();
    const next = await store.setSettings({ bossMode: !cur.bossMode });
    const snap = await store.getSnapshot();
    await updateBadge(snap, next);
  }
});

chrome.notifications?.onClicked?.addListener((nid) => {
  const url = notificationUrlMap.get(nid);
  if (url) {
    chrome.tabs.create({ url });
    notificationUrlMap.delete(nid);
  }
  chrome.notifications.clear(nid).catch(() => {});
});

// ---------- 工具栏 Badge ----------
async function updateBadge(snapshot, settings) {
  if (!chrome?.action?.setBadgeText) return;
  const targetSecid = settings?.badgeSecid;
  if (!targetSecid) {
    await chrome.action.setBadgeText({ text: "" });
    return;
  }
  const all = [...(snapshot?.indexes || []), ...(snapshot?.watch || [])];
  const item = all.find((q) => q.secid === targetSecid);
  if (!item || !(item.price > 0)) {
    await chrome.action.setBadgeText({ text: "" });
    return;
  }
  const pct = Number(item.pct) || 0;
  // Chrome Badge 宽度最多约 4~5 字符：如 "+1.2" / "-0.8" / "+10%"
  const abs = Math.abs(pct);
  const sign = pct > 0 ? "+" : pct < 0 ? "-" : "";
  const text = abs >= 10 ? `${sign}${abs.toFixed(0)}%` : `${sign}${abs.toFixed(1)}%`;

  let bg = "#5a6577";
  if (settings?.bossMode) {
    bg = "#47505e"; // 摸鱼模式低调灰底
  } else if (pct > 0) {
    bg = "#d63d3d";
  } else if (pct < 0) {
    bg = "#1e965b";
  }

  await Promise.allSettled([
    chrome.action.setBadgeText({ text }),
    chrome.action.setBadgeBackgroundColor({ color: bg }),
    chrome.action.setBadgeTextColor?.({ color: "#ffffff" }),
    chrome.action.setTitle({
      title: `盯盘快讯 · ${item.name || item.code} ${item.price} (${fmtPct(pct)})`,
    }),
  ]);
}

// ---------- 行情拉取（合并请求 + 单源隔离 + 腾讯全量兜底 + SW 状态持久化） ----------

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

  const [prevSnap, settings, swState, watch, alerts] = await Promise.all([
    store.getSnapshot(),
    store.getSettings(),
    store.getSwState(),
    store.getWatchlist(),
    store.getAlerts(),
  ]);
  const now = Date.now();

  const hasPriceAlerts =
    settings.notifyPriceAlert && Object.keys(alerts.priceRules || {}).length > 0;
  const hasBadge = Boolean(settings.badgeSecid);

  // 非强制刷新且 UI 未打开时，按交易时段降频（若开了预警/Badge 在交易时段保持 30s 刷新）
  if (!force) {
    const uiOpen = await hasOpenUi();
    if (!uiOpen && prevSnap.quotesTs > 0) {
      const trading = isCnTradingHours();
      const minInterval = trading
        ? hasPriceAlerts || hasBadge
          ? 30_000
          : 60_000
        : 300_000;
      if (now - prevSnap.quotesTs < minInterval) return;
    }
  } else {
    swState.emBackoffUntil = 0;
  }

  quotesInFlight = true;
  try {
    const enabledIndexes = settings.enabledIndexes?.length
      ? settings.enabledIndexes
      : store.DEFAULT_INDEX_SECIDS;
    const extraSecids = settings.badgeSecid ? [settings.badgeSecid] : [];
    const batchSecids = [
      ...new Set([...enabledIndexes, ...watch.secids, ...TURNOVER_SECIDS, ...extraSecids]),
    ];

    // 1) 核心行情：东财合并批量，失败/退避无缝切换腾讯全量兜底
    let quoteRows = null;
    let usedTxFallback = false;
    let emCoreErr = null;

    const skipEmDueToBackoff = !force && now < (swState.emBackoffUntil || 0);
    if (!skipEmDueToBackoff) {
      try {
        const rows = await emQ.fetchQuotesBatch(batchSecids);
        if (rows.length > 0) {
          quoteRows = rows;
          swState.emFailCount = 0;
          swState.emBackoffUntil = 0;
        } else {
          throw new Error("东财行情返回为空");
        }
      } catch (err) {
        emCoreErr = err;
        swState.emFailCount = (swState.emFailCount || 0) + 1;
        const backoffMs = Math.min(
          180_000,
          30_000 * Math.pow(2, Math.min(swState.emFailCount - 1, 3))
        );
        swState.emBackoffUntil = Date.now() + backoffMs;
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
        await store.saveSwState(swState);
        await markQuotesError(emCoreErr || txErr);
        return;
      }
    }

    const quoteMap = new Map(quoteRows.map((q) => [q.secid, q]));
    const indexes = mergeByOrder(enabledIndexes, quoteMap, prevSnap.indexes);
    const watchQuotes = mergeByOrder(watch.secids, quoteMap, prevSnap.watch);
    const turnover = calcTurnover(quoteMap);

    // 2) 涨跌分布 + 涨跌停池（低频）+ 板块榜（降频单源隔离）
    const needSectors =
      !usedTxFallback &&
      Date.now() >= (swState.emBackoffUntil || 0) &&
      (force ||
        !prevSnap.sectorsUp?.length ||
        !prevSnap.sectorsDown?.length ||
        now - (swState.lastSectorsTs || 0) >= 30_000);

    const needPools =
      force || !prevSnap.marketFlow?.limitUp && now - (swState.lastPoolTs || 0) >= 60_000 || now - (swState.lastPoolTs || 0) >= 30_000;

    const [breadthRes, poolsRes, sectorsUpRes, sectorsDownRes] = await Promise.allSettled([
      emQ.fetchBreadth(),
      needPools ? emQ.fetchPoolCounts({ fallbackRecent: true }) : Promise.resolve(null),
      needSectors ? emQ.fetchSectors({ dir: "up", pz: 15 }) : Promise.resolve(null),
      needSectors ? emQ.fetchSectors({ dir: "down", pz: 15 }) : Promise.resolve(null),
    ]);

    const patch = {
      indexes,
      watch: watchQuotes,
      watchNames: watch.names,
      quotesTs: Date.now(),
      lastError: usedTxFallback ? "东财行情限流，已自动切换腾讯数据源" : null,
      lastErrorTs: usedTxFallback ? Date.now() : 0,
    };

    if (breadthRes.status === "fulfilled" && breadthRes.value) {
      patch.breadth = breadthRes.value;
    }

    const pools = poolsRes.status === "fulfilled" ? poolsRes.value : null;
    if (pools) swState.lastPoolTs = Date.now();
    if (pools || turnover > 0) {
      const prevFlow = prevSnap.marketFlow || {};
      patch.marketFlow = {
        turnover: turnover > 0 ? turnover : prevFlow.turnover || 0,
        limitUp: pools ? pools.limitUp : prevFlow.limitUp || 0,
        limitDown: pools ? pools.limitDown : prevFlow.limitDown || 0,
        broken: pools ? pools.broken : prevFlow.broken || 0,
        poolDate: pools ? pools.date : prevFlow.poolDate || "",
        isFallbackDate: pools ? pools.isFallbackDate : Boolean(prevFlow.isFallbackDate),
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
    if (sectorsUpdated) swState.lastSectorsTs = Date.now();

    // 3) 评估价格与异动预警
    if (settings.notifyPriceAlert) {
      swState.notifiedMap = pruneNotifiedMap(swState.notifiedMap, now);
      const alertEvents = evaluatePriceAlerts(
        [...indexes, ...watchQuotes],
        alerts.priceRules,
        swState.notifiedMap,
        now
      );
      if (alertEvents.length) {
        dispatchNotifications(alertEvents, notificationUrlMap);
      }
    }

    await store.saveSwState(swState);
    const updatedSnap = await updateSnapshot(patch);
    await updateBadge(updatedSnap, settings);
  } catch (err) {
    await markQuotesError(err);
  } finally {
    quotesInFlight = false;
  }
}

async function markQuotesError(err) {
  const msg = `行情获取失败: ${err?.message || err}`;
  await updateSnapshot({ lastError: msg, lastErrorTs: Date.now() });
}

// ---------- 快讯拉取（增量 + 后台降频 + 提醒通知） ----------

async function pollNews({ force = false } = {}) {
  if (newsInFlight) return;

  const [snapshot, settings, watch, alerts, swState] = await Promise.all([
    store.getSnapshot(),
    store.getSettings(),
    store.getWatchlist(),
    store.getAlerts(),
    store.getSwState(),
  ]);
  const now = Date.now();

  const wantsNewsNotify =
    settings.notifyImportantNews ||
    settings.notifyWatchNews ||
    (settings.notifyKeywordNews && (alerts.newsKeywords || []).length > 0);

  if (!force) {
    const uiOpen = await hasOpenUi();
    if (!uiOpen && snapshot.newsTs > 0) {
      const trading = isCnTradingHours();
      const minInterval = wantsNewsNotify ? 30_000 : trading ? 60_000 : 300_000;
      if (now - snapshot.newsTs < minInterval) return;
    }
  }

  newsInFlight = true;
  try {
    const { list } = await emN.fetchNews({ size: 25 });
    if (!list.length) return;

    const existing = snapshot.news || [];
    const seen = new Set(existing.map((n) => n.id));
    const added = list.filter((n) => !seen.has(n.id));
    const isInitialFill = existing.length === 0;

    // 保留最近 120 条缓存；更早历史由前端按游标按需翻页加载
    await updateSnapshot({
      news: [...added, ...existing].slice(0, 120),
      newsTs: Date.now(),
    });

    // 首次启动冷填充不推送历史快讯通知，避免刷屏
    if (!isInitialFill && added.length && wantsNewsNotify) {
      swState.notifiedMap = pruneNotifiedMap(swState.notifiedMap, now);
      const events = evaluateNewsAlerts(
        added,
        {
          settings,
          watchSecids: watch.secids,
          newsKeywords: alerts.newsKeywords,
        },
        swState.notifiedMap,
        now
      );
      if (events.length) {
        await store.saveSwState(swState);
        dispatchNotifications(events, notificationUrlMap);
      }
    }
  } catch {
    // 快讯失败静默退避，不打断 UI
  } finally {
    newsInFlight = false;
  }
}

// ---------- 日历倒计时检查 ----------
async function checkCalendarReminders(settings) {
  if (!settings?.notifyCalendar) return;
  const [alerts, swState] = await Promise.all([store.getAlerts(), store.getSwState()]);
  if (!alerts.calReminders?.length) return;
  const now = Date.now();
  swState.notifiedMap = pruneNotifiedMap(swState.notifiedMap, now);
  const events = evaluateCalendarAlerts(alerts.calReminders, now, swState.notifiedMap);
  if (events.length) {
    await store.saveSwState(swState);
    dispatchNotifications(events, notificationUrlMap);
  }
}

// ---------- 串行快照写入（直接触发 chrome.storage.onChanged 广播给所有 UI 客户端） ----------

let snapshotChain = Promise.resolve();
function updateSnapshot(patch) {
  const task = snapshotChain.then(async () => {
    const snap = await store.getSnapshot();
    Object.assign(snap, patch);
    await store.saveSnapshot(snap);
    return snap;
  });
  snapshotChain = task.catch(() => null);
  return task;
}

// ---------- 消息处理 ----------

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    switch (msg?.type) {
      case "GET_STATE": {
        const [snapshot, settings, watch, alerts, holdings] = await Promise.all([
          store.getSnapshot(),
          store.getSettings(),
          store.getWatchlist(),
          store.getAlerts(),
          store.getHoldings(),
        ]);
        return { ok: true, snapshot, settings, watch, alerts, holdings };
      }
      case "GET_SNAPSHOT":
        return { ok: true, snapshot: await store.getSnapshot(), settings: await store.getSettings() };
      case "REFRESH_NOW": {
        const [cached, settings, watch, alerts, holdings] = await Promise.all([
          store.getSnapshot(),
          store.getSettings(),
          store.getWatchlist(),
          store.getAlerts(),
          store.getHoldings(),
        ]);
        await ensureAlarms().catch(() => {});
        startTimers(settings);
        updateSnapshot({ lastError: null, lastErrorTs: 0 });
        Promise.allSettled([
          pollQuotes({ force: true }),
          pollNews({ force: true }),
          checkCalendarReminders(settings),
        ]);
        return { ok: true, snapshot: cached, settings, watch, alerts, holdings };
      }
      case "GET_WATCH":
        return { ok: true, watch: await store.getWatchlist() };
      case "ADD_WATCH": {
        const w = await store.getWatchlist();
        if (!w.secids.includes(msg.secid)) {
          w.secids.push(msg.secid);
          w.names[msg.secid] = msg.name || "";
          await store.setWatchlist(w);
          pollQuotes({ force: true });
        }
        return { ok: true, watch: w };
      }
      case "REMOVE_WATCH": {
        const w = await store.getWatchlist();
        w.secids = w.secids.filter((s) => s !== msg.secid);
        delete w.names[msg.secid];
        await store.setWatchlist(w);
        // 同步从当前快照移除，界面立刻反馈
        const snap = await store.getSnapshot();
        await updateSnapshot({ watch: (snap.watch || []).filter((q) => q.secid !== msg.secid) });
        pollQuotes({ force: true });
        return { ok: true, watch: w };
      }
      case "REORDER_WATCH": {
        const w = await store.getWatchlist();
        const validSet = new Set(w.secids);
        const ordered = (msg.secids || []).filter((s) => validSet.has(s));
        const tail = w.secids.filter((s) => !ordered.includes(s));
        w.secids = [...ordered, ...tail];
        await store.setWatchlist(w);
        const snap = await store.getSnapshot();
        const map = new Map((snap.watch || []).map((q) => [q.secid, q]));
        await updateSnapshot({ watch: w.secids.map((s) => map.get(s)).filter(Boolean) });
        return { ok: true, watch: w };
      }
      case "GET_SETTINGS":
        return { ok: true, settings: await store.getSettings() };
      case "SET_SETTINGS": {
        const prev = await store.getSettings();
        const next = await store.setSettings(msg.settings || {});
        await ensureAlarms().catch(() => {});
        startTimers(next);
        const snap = await store.getSnapshot();
        await updateBadge(snap, next);
        // 如果启用的指数列表或 Badge 标的变了，立即重拉一次行情
        if (
          JSON.stringify(prev.enabledIndexes) !== JSON.stringify(next.enabledIndexes) ||
          prev.badgeSecid !== next.badgeSecid
        ) {
          pollQuotes({ force: true });
        }
        return { ok: true, settings: next };
      }
      case "SAVE_HOLDINGS": {
        const saved = await store.setHoldings(msg.holdings || {});
        return { ok: true, holdings: saved };
      }
      case "SAVE_ALERTS": {
        const saved = await store.setAlerts(msg.alerts || {});
        return { ok: true, alerts: saved };
      }
      case "IMPORT_CONFIG": {
        const parsed = store.parseImportBundle(msg.bundle);
        if (parsed.watchlist) await store.setWatchlist(parsed.watchlist);
        if (parsed.settings) {
          await store.setSettings(parsed.settings);
          startTimers(parsed.settings);
        }
        if (parsed.alerts) await store.setAlerts(parsed.alerts);
        if (parsed.holdings) await store.setHoldings(parsed.holdings);
        pollQuotes({ force: true });
        return { ok: true };
      }
      case "TEST_NOTIFICATION": {
        await dispatchNotifications(
          [
            {
              id: `test_${Date.now()}`,
              title: "盯盘快讯 · 通知测试",
              message: "桌面通知已就绪，触发价格预警、快讯关键词或日历倒计时将在此提醒。",
            },
          ],
          notificationUrlMap
        );
        return { ok: true };
      }
      default:
        return { ok: false, error: "unknown type" };
    }
  })()
    .then((res) => sendResponse(res))
    .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
  return true;
});
