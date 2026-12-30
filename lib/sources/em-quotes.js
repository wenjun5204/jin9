// 东财行情适配器：指数 / 个股批量 / 板块 / 板块成分股 / 涨跌分布 / 搜索 / 分时 / K线
import { fetchJSON, num, recentWeekdayDates, fmtDateCompact } from "../utils.js";

const PUSH2 = "https://push2.eastmoney.com/api/qt";
const PUSH_GUEST = "https://pushguest.eastmoney.com/api/qt";
const WEB_UT = "fa5fd1943c7b386f172d6893dbfba10b";
const WEB_EXTRA = `ut=${WEB_UT}&dect=1&wbp2u=%7C0%7C0%7C0%7Cweb`;

// 默认展示的 8 个核心指数/品种
export const INDEXES = [
  { secid: "1.000001", name: "上证指数", group: "A股" },
  { secid: "0.399001", name: "深证成指", group: "A股" },
  { secid: "0.399006", name: "创业板指", group: "A股" },
  { secid: "100.HSI", name: "恒生指数", group: "港股" },
  { secid: "100.NDX", name: "纳斯达克", group: "美股" },
  { secid: "101.GC00Y", name: "COMEX黄金", group: "商品" },
  { secid: "122.XAU", name: "伦敦金现", group: "商品" },
  { secid: "133.USDCNH", name: "离岸人民币", group: "外汇" },
];

// 全部可选预设指数/全球品种（供用户在设置中勾选增删）
export const PRESET_INDEXES = [
  ...INDEXES,
  { secid: "1.000688", name: "科创50", group: "A股" },
  { secid: "1.000300", name: "沪深300", group: "A股" },
  { secid: "1.000905", name: "中证500", group: "A股" },
  { secid: "1.000852", name: "中证1000", group: "A股" },
  { secid: "124.HSTECH", name: "恒生科技", group: "港股" },
  { secid: "100.SPX", name: "标普500", group: "美股" },
  { secid: "100.DJIA", name: "道琼斯", group: "美股" },
  { secid: "100.N225", name: "日经225", group: "亚太" },
  { secid: "102.CL00Y", name: "WTI原油", group: "商品" },
];

export const PRESET_INDEX_MAP = new Map(PRESET_INDEXES.map((i) => [i.secid, i]));
export const INDEX_SECIDS = INDEXES.map((i) => i.secid).join(",");

// 行情字段（fltt=2 时多为浮点）：f2最新 f3涨跌幅% f4涨跌额 f5成交量 f6成交额
// f12代码 f13市场 f14名称 f15最高 f16最低 f17今开 f18昨收
const QUOTE_FIELDS = "f2,f3,f4,f5,f6,f12,f13,f14,f15,f16,f17,f18";

function mapQuote(d) {
  const secid = `${d.f13}.${d.f12}`;
  return {
    secid,
    code: String(d.f12 || ""),
    market: String(d.f13 ?? ""),
    name: d.f14 || d.f58 || "",
    price: num(d.f2),
    chg: num(d.f4),
    pct: num(d.f3),
    volume: num(d.f5),
    amount: num(d.f6),
    high: num(d.f15),
    low: num(d.f16),
    open: num(d.f17),
    preClose: num(d.f18),
  };
}

/**
 * 东财批量行情（合并查询入口）：
 * 优先调用官网现用的 ulist/get（带 ut/dect/wbp2u），失败时自动回退 ulist.np/get。
 */
export async function fetchQuotesBatch(secids) {
  const unique = [...new Set((secids || []).filter(Boolean))];
  if (!unique.length) return [];
  const joined = unique.join(",");
  const pz = Math.max(20, unique.length);
  const primaryUrl = `${PUSH2}/ulist/get?fltt=2&invt=2&pn=1&np=1&pz=${pz}&secids=${joined}&fields=${QUOTE_FIELDS}&${WEB_EXTRA}`;
  const fallbackUrl = `${PUSH2}/ulist.np/get?fltt=2&invt=2&secids=${joined}&fields=${QUOTE_FIELDS}&${WEB_EXTRA}`;

  let json;
  try {
    json = await fetchJSON(primaryUrl, { retries: 1, retryDelay: 500 });
    if (!json?.data?.diff) throw new Error("ulist/get 返回空数据");
  } catch {
    json = await fetchJSON(fallbackUrl, { retries: 0 });
  }
  const diff = json?.data?.diff;
  const list = Array.isArray(diff) ? diff : diff ? [diff] : [];
  return list.map((d) => {
    const q = mapQuote(d);
    const known = PRESET_INDEX_MAP.get(q.secid);
    if (known) q.name = known.name;
    return q;
  });
}

/** 指数行情批量 */
export async function fetchIndexes(secids = INDEXES.map((i) => i.secid)) {
  return fetchQuotesBatch(secids);
}

/** 自选股批量行情 */
export async function fetchQuotes(secids) {
  if (!secids.length) return [];
  return fetchQuotesBatch(secids);
}

/**
 * 板块榜：dir = up(涨幅榜) | down(跌幅榜)，pz 条数
 */
export async function fetchSectors({ dir = "up", pz = 15 } = {}) {
  const fid = "f3";
  const po = dir === "down" ? 0 : 1;
  const fields = "f2,f3,f4,f12,f14,f128,f140,f141";
  const fs = encodeURIComponent("m:90+t:2+f:!50");
  const primaryUrl = `${PUSH2}/clist/get?pn=1&pz=${pz}&po=${po}&np=1&fltt=2&invt=2&fid=${fid}&fs=${fs}&fields=${fields}&${WEB_EXTRA}`;
  const guestUrl = `${PUSH_GUEST}/clist/get?timil=1&pn=1&pz=${pz}&po=${po}&np=1&fltt=2&invt=2&fid=${fid}&fs=${fs}&fields=${fields}&${WEB_EXTRA}`;

  let json;
  try {
    json = await fetchJSON(primaryUrl, { retries: 1, retryDelay: 500 });
    if (!json?.data?.diff) throw new Error("push2 clist/get 返回空数据");
  } catch {
    json = await fetchJSON(guestUrl, { retries: 0 });
  }
  const diff = json?.data?.diff;
  const list = Array.isArray(diff) ? diff : diff ? [diff] : [];
  return list.map((d) => ({
    code: String(d.f12 || ""),
    name: d.f14 || "",
    pct: num(d.f3),
    price: num(d.f2),
    leader: d.f128 || "",
    leaderSecid: d.f141 != null && d.f140 ? `${d.f141}.${d.f140}` : "",
  }));
}

/**
 * 板块成分股（按涨跌幅排序，默认前 10 只）
 */
export async function fetchSectorStocks(bkCode, { pz = 10, dir = "up" } = {}) {
  if (!bkCode) return [];
  const po = dir === "down" ? 0 : 1;
  const fs = encodeURIComponent(`b:${bkCode}+f:!50`);
  const fields = "f2,f3,f4,f6,f12,f13,f14";
  const primaryUrl = `${PUSH2}/clist/get?pn=1&pz=${pz}&po=${po}&np=1&fltt=2&invt=2&fid=f3&fs=${fs}&fields=${fields}&${WEB_EXTRA}`;
  const guestUrl = `${PUSH_GUEST}/clist/get?timil=1&pn=1&pz=${pz}&po=${po}&np=1&fltt=2&invt=2&fid=f3&fs=${fs}&fields=${fields}&${WEB_EXTRA}`;

  let json;
  try {
    json = await fetchJSON(primaryUrl, { retries: 1, retryDelay: 400 });
    if (!json?.data?.diff) throw new Error("板块成分股返回空");
  } catch {
    json = await fetchJSON(guestUrl, { retries: 0 });
  }
  const diff = json?.data?.diff;
  const list = Array.isArray(diff) ? diff : diff ? [diff] : [];
  return list.map((d) => ({
    secid: `${d.f13}.${d.f12}`,
    code: String(d.f12 || ""),
    market: String(d.f13 ?? ""),
    name: d.f14 || "",
    price: num(d.f2),
    pct: num(d.f3),
    chg: num(d.f4),
    amount: num(d.f6),
  }));
}

/**
 * 两市涨跌家数（getTopicZDFenBu 涨跌分布）
 */
export async function fetchBreadth() {
  const url =
    "https://push2ex.eastmoney.com/getTopicZDFenBu?ut=7eea3edcaed734bea9cbfc24409ed989&dpt=wz.ztzt";
  const json = await fetchJSON(url, { retries: 1 });
  const fenbu = json?.data?.fenbu || [];
  let up = 0, down = 0, flat = 0;
  for (const item of fenbu) {
    const [rawKey, count] = Object.entries(item)[0];
    const key = Number(rawKey);
    const n = num(count);
    if (key > 0) up += n;
    else if (key < 0) down += n;
    else flat += n;
  }
  return { up, down, flat, ts: Date.now() };
}

/**
 * 盘中资金面：涨停/炸板/跌停家数（push2ex 打板池）
 * 周末或盘前当日全 0 时，自动向前回溯最近一个有数据的交易日（最多回溯 5 个工作日）
 */
const POOL_UT = "7eea3edcaed734bea9cbfc24409ed989";
async function fetchPoolCount(kind, date) {
  const url =
    `https://push2ex.eastmoney.com/getTopic${kind}Pool?ut=${POOL_UT}&dpt=wz.ztzt&Pageindex=0&pagesize=1&sort=fbt%3Aasc&date=${date}`;
  const json = await fetchJSON(url, { retries: 1 });
  return num(json?.data?.tc);
}

async function fetchPoolCountsForDate(date) {
  const [limitUp, broken, limitDown] = await Promise.all([
    fetchPoolCount("ZT", date),
    fetchPoolCount("ZB", date),
    fetchPoolCount("DT", date),
  ]);
  return { limitUp, broken, limitDown };
}

/** 拉取涨跌停家数，支持非交易日/盘前自动回退上一交易日 */
export async function fetchPoolCounts({ fallbackRecent = true } = {}) {
  const todayStr = fmtDateCompact(new Date());
  const candidates = fallbackRecent ? recentWeekdayDates(new Date(), 5) : [todayStr];
  let lastResult = { limitUp: 0, broken: 0, limitDown: 0, date: candidates[0], isFallbackDate: false, ts: Date.now() };

  for (let i = 0; i < candidates.length; i++) {
    const dStr = candidates[i];
    const counts = await fetchPoolCountsForDate(dStr);
    const hasData = counts.limitUp + counts.broken + counts.limitDown > 0;
    if (hasData || i === candidates.length - 1) {
      return {
        ...counts,
        date: dStr,
        isFallbackDate: dStr !== todayStr,
        ts: Date.now(),
      };
    }
    lastResult = { ...counts, date: dStr, isFallbackDate: dStr !== todayStr, ts: Date.now() };
  }
  return lastResult;
}

/** 拉取完整盘中资金面 */
export async function fetchMarketFlow({ turnover } = {}) {
  const poolsPromise = fetchPoolCounts();
  let totalTurnover = num(turnover);
  if (!(totalTurnover > 0)) {
    const rows = await fetchQuotesBatch(["1.000001", "0.399106"]);
    totalTurnover = rows.reduce((s, row) => s + num(row.amount), 0);
  }
  const pools = await poolsPromise;
  return { turnover: totalTurnover, ...pools };
}

/**
 * 股票搜索 suggest：支持 代码/名称/拼音
 */
export async function searchStocks(keyword) {
  const kw = String(keyword || "").trim();
  if (!kw) return [];
  const url = `https://searchapi.eastmoney.com/api/suggest/get?input=${encodeURIComponent(
    kw
  )}&type=14&token=D43BF722C8E33BDC906FB84D85E326E8&count=8`;
  const json = await fetchJSON(url);
  const rows = json?.QuotationCodeTable?.Data || [];
  return rows.map((r) => ({
    secid: r.QuoteID || "",
    code: r.Code || "",
    name: r.Name || "",
    market: r.MktNum != null ? String(r.MktNum) : r.MarketType || "",
    typeName: r.SecurityTypeName || "",
    pinyin: r.PinYin || "",
  }));
}

/**
 * 分时走势 trends2：ndays=1 当日分时
 * 返回 { preClose, name, points: [{ time, price, avg, vol, amount }] }
 */
export async function fetchTrend(secid) {
  const fields1 = "f1,f2,f3,f4,f5,f6,f7,f8,f9,f10,f11,f12,f13";
  const fields2 = "f51,f52,f53,f54,f55,f56,f57,f58";
  const url = `https://push2his.eastmoney.com/api/qt/stock/trends2/get?secid=${secid}&fields1=${fields1}&fields2=${fields2}&ndays=1&iscr=0&${WEB_EXTRA}`;
  const json = await fetchJSON(url, { timeout: 15000, retries: 2, retryDelay: 450 });
  const d = json?.data;
  if (!d || !Array.isArray(d.trends)) return null;
  const points = d.trends.map((row) => {
    // "2026-11-04 09:30,open,price,high,low,vol,amount,avg"
    const [t, , price, , , vol, amount, avg] = row.split(",");
    return {
      time: (t || "").slice(11), // HH:mm
      price: num(price),
      avg: num(avg),
      vol: num(vol),
      amount: num(amount),
    };
  });
  return { name: d.name, preClose: num(d.prePrice), points };
}

/**
 * 区间日线（kline klt=101 前复权）：返回完整 OHLCV，支持折线图与蜡烛 K 线图
 * 返回 { name, points: [{ date, open, close, high, low, vol, amount, pct }] }
 */
export async function fetchKline(secid, days = 7) {
  const end = new Date();
  const start = new Date(end.getTime() - days * 864e5);
  const fmt = (d) =>
    `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}`;
  const fields2 = "f51,f52,f53,f54,f55,f56,f57,f58,f59,f60,f61"; // 日期,开,收,高,低,量,额,振幅,涨跌幅,涨跌额,换手
  const url = `https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=${secid}&fields1=f1,f2,f3,f4,f5,f6&fields2=${fields2}&klt=101&fqt=1&beg=${fmt(start)}&end=${fmt(end)}&${WEB_EXTRA}`;
  const json = await fetchJSON(url, { timeout: 15000, retries: 2, retryDelay: 450 });
  const d = json?.data;
  if (!d || !Array.isArray(d.klines)) return null;
  const points = d.klines.map((row) => {
    const [date, open, close, high, low, vol, amount, , pct] = row.split(",");
    return {
      date,
      open: num(open),
      close: num(close),
      high: num(high),
      low: num(low),
      vol: num(vol),
      amount: num(amount),
      pct: num(pct),
    };
  });
  return { name: d.name, points };
}
