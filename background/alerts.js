// 预警与通知引擎（纯逻辑评估函数与 Chrome 通知派发分离，便于单元测试）
import { fmtPrice, fmtPct, priceDecimals } from "../lib/utils.js";

const PRICE_COOLDOWN_MS = 30 * 60 * 1000; // 同条价格/异动规则 30 分钟内不重复轰炸
const NEWS_COOLDOWN_MS = 24 * 60 * 60 * 1000;

/** 清理过期去重记录，防止 session 体积增长 */
export function pruneNotifiedMap(map, now = Date.now()) {
  const out = {};
  for (const [k, ts] of Object.entries(map || {})) {
    if (now - ts < NEWS_COOLDOWN_MS) out[k] = ts;
  }
  return out;
}

/**
 * 评估价格与盘中异动预警
 * @param {Array} quotes 行情数组
 * @param {Object} priceRules { [secid]: { above, below, pctMove } }
 * @param {Object} notifiedMap { [key]: ts }（会被写入新 key）
 * @returns {Array<{ id, title, message, url? }>}
 */
export function evaluatePriceAlerts(quotes, priceRules, notifiedMap = {}, now = Date.now()) {
  const events = [];
  if (!priceRules || !Object.keys(priceRules).length) return events;

  for (const q of quotes || []) {
    const rule = priceRules[q.secid];
    if (!rule || !(q.price > 0)) continue;
    const dec = priceDecimals(q.price, q.secid);

    if (rule.above != null && rule.above > 0 && q.price >= rule.above) {
      const key = `price:above:${q.secid}:${rule.above}`;
      if (!notifiedMap[key] || now - notifiedMap[key] >= PRICE_COOLDOWN_MS) {
        notifiedMap[key] = now;
        events.push({
          id: `${key}:${now}`,
          title: `📈 涨破预警 · ${q.name || q.code}`,
          message: `现价 ${fmtPrice(q.price, dec)}（${fmtPct(q.pct)}），已达到目标上限 ${rule.above}`,
        });
      }
    }

    if (rule.below != null && rule.below > 0 && q.price <= rule.below) {
      const key = `price:below:${q.secid}:${rule.below}`;
      if (!notifiedMap[key] || now - notifiedMap[key] >= PRICE_COOLDOWN_MS) {
        notifiedMap[key] = now;
        events.push({
          id: `${key}:${now}`,
          title: `📉 跌破预警 · ${q.name || q.code}`,
          message: `现价 ${fmtPrice(q.price, dec)}（${fmtPct(q.pct)}），已触及目标下限 ${rule.below}`,
        });
      }
    }

    if (rule.pctMove != null && rule.pctMove > 0 && Math.abs(q.pct) >= rule.pctMove) {
      const dir = q.pct >= 0 ? "up" : "down";
      const key = `price:pct:${q.secid}:${dir}:${rule.pctMove}`;
      if (!notifiedMap[key] || now - notifiedMap[key] >= PRICE_COOLDOWN_MS) {
        notifiedMap[key] = now;
        events.push({
          id: `${key}:${now}`,
          title: `${q.pct >= 0 ? "🚀 盘中拉升" : "⚠️ 盘中跳水"} · ${q.name || q.code}`,
          message: `现价 ${fmtPrice(q.price, dec)}，当日涨跌幅 ${fmtPct(q.pct)}（阈值 ±${rule.pctMove}%）`,
        });
      }
    }
  }
  return events;
}

/**
 * 评估新增快讯通知（重要快讯 / 自选相关 / 关键词订阅）
 */
export function evaluateNewsAlerts(
  addedNews,
  { settings = {}, watchSecids = [], newsKeywords = [] } = {},
  notifiedMap = {},
  now = Date.now()
) {
  const events = [];
  if (!addedNews?.length) return events;

  const watchSet = new Set(watchSecids);
  const kws = (newsKeywords || []).map((k) => String(k).trim()).filter(Boolean);
  const anyEnabled =
    settings.notifyImportantNews ||
    (settings.notifyWatchNews && watchSet.size > 0) ||
    (settings.notifyKeywordNews && kws.length > 0);
  if (!anyEnabled) return events;

  // 单轮最多推送 3 条，避免刚启动拉到批量快讯时刷屏
  for (const n of addedNews.slice(0, 5)) {
    if (events.length >= 3) break;
    const key = `news:${n.id}`;
    if (notifiedMap[key]) continue;

    const reasons = [];
    if (settings.notifyImportantNews && n.color > 0) {
      reasons.push("重要快讯");
    }
    if (settings.notifyWatchNews && (n.stocks || []).some((s) => watchSet.has(s.secid))) {
      reasons.push("自选相关");
    }
    if (settings.notifyKeywordNews && kws.length) {
      const text = `${n.title || ""} ${n.summary || ""}`;
      const hit = kws.find((k) => text.includes(k));
      if (hit) reasons.push(`关键词「${hit}」`);
    }

    if (reasons.length) {
      notifiedMap[key] = now;
      events.push({
        id: `news:${n.id}`,
        title: `⚡ ${reasons.join(" · ")}`,
        message: n.title || n.summary || "",
        url: n.url || "",
      });
    }
  }
  return events;
}

/**
 * 评估日历倒计时提醒（提前 5 分钟提醒）
 * @param {Array} reminders [{ id, date: 'YYYY-MM-DD', time: 'HH:mm', country, name }]
 */
export function evaluateCalendarAlerts(reminders, now = Date.now(), notifiedMap = {}) {
  const events = [];
  if (!Array.isArray(reminders) || !reminders.length) return events;

  for (const r of reminders) {
    if (!r?.date || !r?.time || r.time === "--:--") continue;
    const m = String(r.time).match(/^(\d{2}):(\d{2})$/);
    if (!m) continue;
    const [y, mo, d] = String(r.date).split("-").map(Number);
    const targetTs = new Date(y, mo - 1, d, Number(m[1]), Number(m[2]), 0).getTime();
    if (!Number.isFinite(targetTs)) continue;

    const diffMs = targetTs - now;
    // 距公布 0~5 分钟（以及刚过 1 分钟内）触发倒计时通知
    if (diffMs <= 5 * 60 * 1000 && diffMs >= -60 * 1000) {
      const key = `cal:pre:${r.id}`;
      if (!notifiedMap[key]) {
        notifiedMap[key] = now;
        const minsLeft = Math.max(0, Math.ceil(diffMs / 60000));
        events.push({
          id: `${key}:${now}`,
          title: `⏰ 财经日历提醒 · ${r.country || "全球"}`,
          message:
            minsLeft > 0
              ? `${minsLeft} 分钟后（${r.time}）公布：${r.name}`
              : `即将公布（${r.time}）：${r.name}`,
        });
      }
    }
  }
  return events;
}

/** 通过 chrome.notifications 派发通知，记录通知 ID -> URL 映射支持点击外跳 */
export async function dispatchNotifications(events, urlMap) {
  if (!events?.length || !chrome?.notifications?.create) return;
  for (const ev of events) {
    const nid = `jin9_${ev.id}_${Math.random().toString(36).slice(2, 6)}`;
    if (ev.url && urlMap) urlMap.set(nid, ev.url);
    try {
      await chrome.notifications.create(nid, {
        type: "basic",
        iconUrl: chrome.runtime.getURL("icons/icon128.png"),
        title: ev.title,
        message: String(ev.message || "").slice(0, 200),
        priority: 1,
      });
    } catch (err) {
      console.warn("[盯盘快讯] 通知发送失败:", err?.message);
    }
  }
}
