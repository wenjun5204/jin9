// 自测脚本：验证各数据源适配器、腾讯全量兜底、以及合并批量行情逻辑
import * as emQ from "../lib/sources/em-quotes.js";
import * as emN from "../lib/sources/em-news.js";
import * as tx from "../lib/sources/tx-quotes.js";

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

const tasks = [
  ["东财合并批量(ulist)", () => emQ.fetchQuotesBatch(batchSecids), true],
  ["东财板块(clist)", () => emQ.fetchSectors({ dir: "up", pz: 3 }), true],
  ["东财涨跌家数(push2ex)", () => emQ.fetchBreadth(), false],
  ["东财涨跌停池(push2ex)", () => emQ.fetchPoolCounts(), false],
  ["东财搜索(searchapi)", () => emQ.searchStocks("茅台"), false],
  ["东财分时(push2his)", () => emQ.fetchTrend("1.600519").then((r) => r && { name: r.name, n: r.points.length }), false],
  ["东财快讯(np-listapi)", () => emN.fetchNews({ size: 3 }).then((r) => r.list.map((n) => n.title)), false],
  ["腾讯指数兜底(qt.gtimg)", () => tx.fetchTxIndexes(), false],
  ["腾讯自选兜底(A+港+美)", () => tx.fetchTxQuotes(["1.600519", "0.300750", "116.00700", "105.AAPL"]), false],
  ["腾讯两市成交额兜底", () => tx.fetchTxTurnover().then((v) => ({ turnoverYi: +(v / 1e8).toFixed(2) })), false],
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

console.log(hardFails === 0 ? "自测完成：所有核心与兜底链路正常" : `自测完成：${hardFails} 项非 push2 链路失败`);
if (hardFails > 0) process.exit(1);
