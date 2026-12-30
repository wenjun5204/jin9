// 无网络纯逻辑单元测试（Node 内置 assert，零依赖）
import assert from "node:assert/strict";
import {
  escapeHtml,
  fmtAmount,
  fmtPnl,
  priceDecimals,
  secidToTx,
  recentWeekdayDates,
} from "../lib/utils.js";
import { parseTxResponse } from "../lib/sources/tx-quotes.js";
import { matchNewsFilter } from "../lib/sources/em-news.js";
import { matchCalRegion, isHighImpactCal } from "../lib/sources/em-calendar.js";
import { buildExportBundle, parseImportBundle } from "../lib/storage.js";
import {
  evaluatePriceAlerts,
  evaluateNewsAlerts,
  evaluateCalendarAlerts,
  pruneNotifiedMap,
} from "../background/alerts.js";

let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`✅ ${name}`);
  } catch (err) {
    console.error(`❌ ${name}:`, err.message);
    process.exitCode = 1;
  }
}

test("escapeHtml 防 XSS 转义", () => {
  assert.equal(
    escapeHtml(`<script>alert("x"&'y')</script>`),
    "&lt;script&gt;alert(&quot;x&quot;&amp;&#39;y&#39;)&lt;/script&gt;"
  );
  assert.equal(escapeHtml(null), "");
});

test("数值格式化与小数位自动判断", () => {
  assert.equal(fmtAmount(1.25e12), "1.25万亿");
  assert.equal(fmtAmount(3.45e8), "3.45亿");
  assert.equal(fmtPnl(12500), "+1.25万");
  assert.equal(fmtPnl(-350.5), "-350.50");
  assert.equal(priceDecimals(6.66, "133.USDCNH"), 4);
  assert.equal(priceDecimals(1568, "1.600519"), 2);
});

test("secidToTx 全品种映射（含北交所/黄金/原油/外汇）", () => {
  assert.equal(secidToTx("1.600519"), "sh600519");
  assert.equal(secidToTx("0.300750"), "sz300750");
  assert.equal(secidToTx("0.920001"), "bj920001");
  assert.equal(secidToTx("116.00700"), "hk00700");
  assert.equal(secidToTx("105.AAPL"), "usAAPL");
  assert.equal(secidToTx("101.GC00Y"), "hf_GC");
  assert.equal(secidToTx("122.XAU"), "hf_XAU");
  assert.equal(secidToTx("102.CL00Y"), "hf_CL");
  assert.equal(secidToTx("133.USDCNH"), "whUSDCNY");
});

test("recentWeekdayDates 跳过周六日回溯最近交易候选日", () => {
  // 2026-12-27 是周日 -> 最近工作日应从 2026-12-25(周五) 往前排
  const sunday = new Date(2026, 11, 27);
  const dates = recentWeekdayDates(sunday, 3);
  assert.deepEqual(dates, ["20261225", "20261224", "20261223"]);
});

test("parseTxResponse 兼容解析腾讯贵金属 hf_* 与外汇 wh*", () => {
  const sample = `
v_hf_GC="3539.49,-0.69,3539.40,3539.70,3583.00,3537.10,20:49:06,3564.20,3558.70,0,2,1,2026-12-30,纽约黄金";
v_hf_XAU="3529.67,-0.38,3529.67,3529.87,3572.87,3526.55,20:48:00,3543.09,3546.57,0,0,0,2026-12-30,伦敦金";
v_whUSDCNY="310~美元人民币~USDCNY~6.6620~0~20261230204905~6.6708~6.6660~6.6665~6.6620~6.6620~6.6622~-0.0088~-0.13~-0.63";
`;
  const map = new Map([
    ["hf_gc", "101.GC00Y"],
    ["hf_xau", "122.XAU"],
    ["whusdcny", "133.USDCNH"],
  ]);
  const rows = parseTxResponse(sample, map);
  assert.equal(rows.length, 3);
  const gc = rows.find((r) => r.secid === "101.GC00Y");
  assert.equal(gc.name, "COMEX黄金");
  assert.equal(gc.price, 3539.49);
  assert.equal(gc.pct, -0.69);
  const fx = rows.find((r) => r.secid === "133.USDCNH");
  assert.equal(fx.name, "离岸人民币");
  assert.equal(fx.price, 6.662);
  assert.equal(fx.pct, -0.13);
});

test("matchNewsFilter 支持自选股过滤与关键词搜索", () => {
  const item = {
    title: "央行宣布降准 0.5 个百分点",
    summary: "释放长期流动性",
    color: 1,
    stocks: [{ secid: "1.600519", code: "600519", isBoard: false }],
  };
  const watchSet = new Set(["1.600519"]);
  assert.equal(matchNewsFilter(item, "important"), true);
  assert.equal(matchNewsFilter(item, "watch", { watchSet }), true);
  assert.equal(matchNewsFilter(item, "watch", { watchSet: new Set(["0.300750"]) }), false);
  assert.equal(matchNewsFilter(item, "all", { keyword: "降准" }), true);
  assert.equal(matchNewsFilter(item, "all", { keyword: "美联储" }), false);
});

test("matchCalRegion 与 isHighImpactCal 筛选日历", () => {
  const usCpi = { country: "美国", name: "美国11月未季调CPI年率" };
  const nzRow = { country: "新西兰", name: "新西兰某小众指标" };
  assert.equal(isHighImpactCal(usCpi), true);
  assert.equal(matchCalRegion(usCpi, "core"), true);
  assert.equal(matchCalRegion(usCpi, "us"), true);
  assert.equal(matchCalRegion(usCpi, "cn"), false);
  assert.equal(matchCalRegion(nzRow, "core"), false);
});

test("evaluatePriceAlerts 触发条件与 30 分钟冷却去重", () => {
  const quotes = [{ secid: "1.600519", name: "贵州茅台", code: "600519", price: 1610, pct: 3.5 }];
  const rules = { "1.600519": { above: 1600, below: 1400, pctMove: 3 } };
  const notified = {};
  const t0 = 1_700_000_000_000;

  const ev1 = evaluatePriceAlerts(quotes, rules, notified, t0);
  assert.equal(ev1.length, 2); // 涨破 + 异动均命中

  // 10 分钟后仍在冷却期，不重复触发
  const ev2 = evaluatePriceAlerts(quotes, rules, notified, t0 + 10 * 60_000);
  assert.equal(ev2.length, 0);

  // 31 分钟后冷却结束，允许再次触发
  const ev3 = evaluatePriceAlerts(quotes, rules, notified, t0 + 31 * 60_000);
  assert.equal(ev3.length, 2);
});

test("evaluateNewsAlerts 重要/自选/关键词匹配与去重", () => {
  const added = [
    { id: "n1", title: "美联储释放降息信号", summary: "", color: 0, stocks: [], url: "https://example.com/1" },
    { id: "n2", title: "贵州茅台发布公告", summary: "", color: 1, stocks: [{ secid: "1.600519" }], url: "" },
  ];
  const notified = {};
  const ev1 = evaluateNewsAlerts(
    added,
    {
      settings: { notifyImportantNews: true, notifyWatchNews: true, notifyKeywordNews: true },
      watchSecids: ["1.600519"],
      newsKeywords: ["美联储"],
    },
    notified,
    1000
  );
  assert.equal(ev1.length, 2);
  assert.match(ev1[0].title, /美联储/);
  assert.match(ev1[1].title, /重要快讯/);
  assert.match(ev1[1].title, /自选相关/);

  // 再次评估同一批快讯不再重复推送
  const ev2 = evaluateNewsAlerts(
    added,
    {
      settings: { notifyImportantNews: true, notifyWatchNews: true, notifyKeywordNews: true },
      watchSecids: ["1.600519"],
      newsKeywords: ["美联储"],
    },
    notified,
    2000
  );
  assert.equal(ev2.length, 0);
});

test("evaluateCalendarAlerts 提前 5 分钟提醒窗口与去重", () => {
  const reminders = [
    { id: "c1", date: "2026-12-30", time: "21:30", country: "美国", name: "美国当周初请失业金人数" },
  ];
  const notified = {};
  // 21:20 距离 10 分钟 -> 不触发
  const tEarly = new Date(2026, 11, 30, 21, 20, 0).getTime();
  assert.equal(evaluateCalendarAlerts(reminders, tEarly, notified).length, 0);

  // 21:26 距离 4 分钟 -> 触发
  const tHit = new Date(2026, 11, 30, 21, 26, 0).getTime();
  const ev = evaluateCalendarAlerts(reminders, tHit, notified);
  assert.equal(ev.length, 1);
  assert.match(ev[0].message, /4 分钟后/);

  // 21:28 已通知过 -> 不重复触发
  const tDup = new Date(2026, 11, 30, 21, 28, 0).getTime();
  assert.equal(evaluateCalendarAlerts(reminders, tDup, notified).length, 0);
});

test("pruneNotifiedMap 清理超 24 小时旧记录", () => {
  const now = 100_000_000;
  const res = pruneNotifiedMap({ fresh: now - 1000, stale: now - 90_000_000 }, now);
  assert.deepEqual(Object.keys(res), ["fresh"]);
});

test("配置导入导出序列化与校验", () => {
  const bundle = buildExportBundle({
    watchlist: { secids: ["1.600519"], names: { "1.600519": "贵州茅台" } },
    settings: { refreshMs: 5000, bossMode: true },
    alerts: { priceRules: { "1.600519": { above: 1600 } }, newsKeywords: ["降准"], calReminders: [] },
    holdings: { "1.600519": { cost: 1500, shares: 100 } },
  });
  const parsed = parseImportBundle(JSON.stringify(bundle));
  assert.deepEqual(parsed.watchlist.secids, ["1.600519"]);
  assert.equal(parsed.settings.bossMode, true);
  assert.equal(parsed.holdings["1.600519"].shares, 100);
  assert.throws(() => parseImportBundle("{}"), /未找到有效字段/);
});

console.log(`\n共通过 ${passed} 项单元测试`);
