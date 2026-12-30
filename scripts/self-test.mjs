// 自测脚本：验证各数据源适配器、板块成分股、OHLCV K线、快讯分页、日历与腾讯全量兜底
import * as emQ from "../lib/sources/em-quotes.js";
import * as emN from "../lib/sources/em-news.js";
import * as emC from "../lib/sources/em-calendar.js";
import * as tx from "../lib/sources/tx-quotes.js";
import { fmtDateISO } from "../lib/utils.js";

function ok(label, val) {
  console.log(`✅ ${label}:`, JSON.stringify(val).slice(0, 220));
}
function warn(label, err) {
  console.log(`⚠️ ${label}（可能触发东财 push2 限流）:`, err?.message || err);
}
function bad(label, err) {
  console.log(`❌ ${label}:`, err?.message || err);
}

const batchSecids = [...emQ.INDEXES.map((i) => i.secid), "1.600519", "0.300750", "0.399106"];
const today = fmtDateISO(new Date());

let firstBkCode = "BK0475"; // 银行板块作保底

const tasks = [
  ["东财合并批量(ulist)", () => emQ.fetchQuotesBatch(batchSecids), true],
  [
    "东财板块(clist)",
    async () => {
      const list = await emQ.fetchSectors({ dir: "up", pz: 3 });
      if (list[0]?.code) firstBkCode = list[0].code;
      return list;
    },
    true,
  ],
  ["东财板块成分股(clist)", () => emQ.fetchSectorStocks(firstBkCode, { pz: 3 }), true],
  ["东财涨跌家数(push2ex)", () => emQ.fetchBreadth(), false],
  ["东财涨跌停池(push2ex含回溯)", () => emQ.fetchPoolCounts({ fallbackRecent: true }), false],
  ["东财搜索(searchapi)", () => emQ.searchStocks("茅台"), false],
  [
    "东财分时(push2his)",
    () => emQ.fetchTrend("1.600519").then((r) => r && { name: r.name, n: r.points.length }),
    true,
  ],
  [
    "东财OHLCV日线(push2his)",
    () => emQ.fetchKline("1.600519", 15).then((r) => r && { name: r.name, n: r.points.length, last: r.points.at(-1) }),
    true,
  ],
  [
    "腾讯分时兜底(ifzq)",
    () => tx.fetchTxTrend("1.600519").then((r) => r && { name: r.name, n: r.points.length }),
    false,
  ],
  [
    "腾讯OHLCV日线兜底(ifzq)",
    () => tx.fetchTxKline("1.600519", 15).then((r) => r && { name: r.name, n: r.points.length, last: r.points.at(-1) }),
    false,
  ],
  [
    "东财快讯+分页游标(np-listapi)",
    async () => {
      const p1 = await emN.fetchNews({ size: 3 });
      const p2 = await emN.fetchNews({ before: p1.sortEnd, size: 3 });
      return { page1: p1.list.map((n) => n.showTime), page2: p2.list.map((n) => n.showTime) };
    },
    false,
  ],
  [
    "东财财经日历+打新(datacenter)",
    () =>
      emC.fetchCalendarDay(today).then((r) => ({
        date: today,
        econ: r.econ.length,
        events: r.events.length,
        ipo: r.ipo.length,
        failed: r.failed,
      })),
    false,
  ],
  [
    "腾讯全量兜底(指数+黄金+外汇)",
    () =>
      tx
        .fetchTxQuotes(["1.000001", "100.HSI", "100.NDX", "101.GC00Y", "122.XAU", "133.USDCNH"])
        .then((rows) => rows.map((r) => `${r.name}:${r.price}(${r.pct}%)`)),
    false,
  ],
  [
    "腾讯自选兜底(A+港+美)",
    () => tx.fetchTxQuotes(["1.600519", "0.300750", "116.00700", "105.AAPL"]),
    false,
  ],
  [
    "腾讯两市成交额兜底",
    () => tx.fetchTxTurnover().then((v) => ({ turnoverYi: +(v / 1e8).toFixed(2) })),
    false,
  ],
];

let hardFails = 0;
for (const [label, fn, isPush2] of tasks) {
  try {
    const r = await fn();
    ok(label, r);
  } catch (err) {
    if (isPush2) {
      warn(label, err);
    } else {
      bad(label, err);
      hardFails++;
    }
  }
}

console.log(
  hardFails === 0
    ? "\n自测完成：所有核心与兜底链路正常"
    : `\n自测完成：${hardFails} 项非 push2 链路失败`
);
if (hardFails > 0) process.exit(1);
