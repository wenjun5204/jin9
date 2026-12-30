// 腾讯行情兜底适配器（东财 push2 限流或断连时自动接管）
// 支持三类腾讯行情响应：
//  1) A股/港股/美股/指数：v_sh600519="...~..."（~ 分隔，35+ 字段）
//  2) 国际商品期货/贵金属：v_hf_GC="price,pct,bid,ask,high,low,time,preClose,open,...,name"（逗号分隔）
//  3) 外汇：v_whUSDCNY="310~名称~代码~price~...~preClose~open~high~low~...~chg~pct~..."（~ 分隔）
import { fetchJSON, num, secidToTx, normSecid } from "../utils.js";
import { INDEXES, PRESET_INDEX_MAP } from "./em-quotes.js";

const TX_URL = "https://qt.gtimg.cn/q=";

/** 取原始字节并解码为 GBK（腾讯返回 GBK，须显式解码避免中文乱码） */
async function fetchTextGBK(url, { timeout = 10000 } = {}) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeout);
  try {
    const res = await fetch(url, { signal: ctl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
    const buf = await res.arrayBuffer();
    return new TextDecoder("gbk").decode(buf);
  } finally {
    clearTimeout(timer);
  }
}

/** 解析腾讯国际商品/贵金属行（v_hf_GC / v_hf_XAU / v_hf_CL） */
function parseHfLine(varName, body, mappedSecid) {
  const fields = body.split(",");
  if (fields.length < 10) return null;
  const parsed = normSecid(mappedSecid);
  const code = parsed ? parsed.code : varName.replace(/^hf_/i, "");
  const market = parsed ? parsed.market : "101";
  const secid = mappedSecid || `${market}.${code}`;
  const price = num(fields[0]);
  const preClose = num(fields[7]);
  const chg = preClose ? price - preClose : 0;
  const pct = fields[1] !== "" && fields[1] != null
    ? num(fields[1])
    : preClose
    ? ((price - preClose) / preClose) * 100
    : 0;
  const known = PRESET_INDEX_MAP.get(secid);
  return {
    secid,
    code,
    market,
    name: known ? known.name : fields[13] || code,
    price,
    chg,
    pct,
    volume: num(fields[9]),
    amount: 0,
    high: num(fields[4]),
    low: num(fields[5]),
    open: num(fields[8]),
    preClose,
  };
}

/** 解析腾讯外汇行（v_whUSDCNY） */
function parseWhLine(varName, body, mappedSecid) {
  const fields = body.split("~");
  if (fields.length < 14) return null;
  const parsed = normSecid(mappedSecid);
  const code = parsed ? parsed.code : fields[2] || varName.replace(/^wh/i, "");
  const market = parsed ? parsed.market : "133";
  const secid = mappedSecid || `${market}.${code}`;
  const price = num(fields[3]);
  const preClose = num(fields[6]);
  const chg = fields[12] !== "" && fields[12] != null ? num(fields[12]) : price - preClose;
  const pct = fields[13] !== "" && fields[13] != null
    ? num(fields[13])
    : preClose
    ? ((price - preClose) / preClose) * 100
    : 0;
  const known = PRESET_INDEX_MAP.get(secid);
  return {
    secid,
    code,
    market,
    name: known ? known.name : fields[1] || code,
    price,
    chg,
    pct,
    volume: 0,
    amount: 0,
    high: num(fields[8]),
    low: num(fields[9]),
    open: num(fields[7]),
    preClose,
  };
}

/** 纯函数：解析腾讯 qt.gtimg.cn 返回文本 */
export function parseTxResponse(text, codeToSecid = new Map()) {
  const out = [];
  const re = /v_(\w+)="([^"]+)";/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const varName = m[1];
    const body = m[2];
    const mappedSecid = codeToSecid.get(varName.toLowerCase());

    if (varName.startsWith("hf_")) {
      const row = parseHfLine(varName, body, mappedSecid);
      if (row && row.price > 0) out.push(row);
      continue;
    }

    if (varName.startsWith("wh")) {
      const row = parseWhLine(varName, body, mappedSecid);
      if (row && row.price > 0) out.push(row);
      continue;
    }

    const fields = body.split("~");
    if (fields.length < 35) continue;

    const parsed = normSecid(mappedSecid);
    const market = parsed
      ? parsed.market
      : varName.startsWith("sh")
      ? "1"
      : varName.startsWith("sz") || varName.startsWith("bj")
      ? "0"
      : varName.startsWith("hk")
      ? "116"
      : "105";
    const code = parsed ? parsed.code : String(fields[2] || "").replace(/^\./, "");
    const secid = mappedSecid || `${market}.${code}`;

    // 腾讯字段：1名称 2代码 3现价 4昨收 5今开 6成交量 31涨跌额 32涨跌幅% 33最高 34最低 37成交额
    const price = num(fields[3]);
    const preClose = num(fields[4]);
    const chg = fields[31] !== "" && fields[31] != null ? num(fields[31]) : price - preClose;
    const pct =
      fields[32] !== "" && fields[32] != null
        ? num(fields[32])
        : preClose
        ? ((price - preClose) / preClose) * 100
        : 0;
    // A 股（sh/sz/bj）fields[37] 单位为万元，换算为元与东财 f6 对齐
    const isCn = varName.startsWith("sh") || varName.startsWith("sz") || varName.startsWith("bj");
    const rawAmt = num(fields[37]);
    const amount = isCn ? rawAmt * 1e4 : rawAmt;

    const known = PRESET_INDEX_MAP.get(secid);
    out.push({
      secid,
      code,
      market,
      name: known ? known.name : fields[1] || "",
      price,
      chg,
      pct,
      volume: num(fields[6]),
      amount,
      high: num(fields[33]),
      low: num(fields[34]),
      open: num(fields[5]),
      preClose,
    });
  }
  return out;
}

/**
 * 批量拉取行情（腾讯），返回结构严格对齐东财 mapQuote，并保留原始东财 secid。
 */
export async function fetchTxQuotes(secids) {
  const codeToSecid = new Map();
  const codes = [];
  for (const s of secids) {
    const txCode = secidToTx(s);
    if (!txCode) continue;
    const key = txCode.toLowerCase();
    if (codeToSecid.has(key)) continue;
    codeToSecid.set(key, s);
    codes.push(txCode);
  }
  if (!codes.length) return [];

  const text = await fetchTextGBK(`${TX_URL}${codes.join(",")}`);
  return parseTxResponse(text, codeToSecid);
}

/** 腾讯指数兜底（全量覆盖 A/港/美 + 黄金 + 原油 + 外汇） */
export async function fetchTxIndexes(secids = INDEXES.map((i) => i.secid)) {
  return fetchTxQuotes(secids);
}

/** 腾讯两市总成交额兜底（上证指数 + 深证综指，单位：元） */
export async function fetchTxTurnover() {
  const rows = await fetchTxQuotes(["1.000001", "0.399106"]);
  return rows.reduce((s, r) => s + num(r.amount), 0);
}

/**
 * 腾讯分时走势兜底（东财 push2his 限流时自动接管）
 * 返回格式严格对齐 em-quotes.fetchTrend: { name, preClose, points: [{ time, price, avg, vol, amount }] }
 */
export async function fetchTxTrend(secid) {
  const txCode = secidToTx(secid);
  if (!txCode || txCode.startsWith("hf_") || txCode.startsWith("wh")) return null;
  const url = `https://web.ifzq.gtimg.cn/appstock/app/minute/query?code=${encodeURIComponent(txCode)}`;
  const json = await fetchJSON(url, { timeout: 12000 });
  const node = json?.data?.[txCode];
  const rawList = node?.data?.data;
  if (!Array.isArray(rawList) || !rawList.length) return null;

  const qt = node?.qt?.[txCode] || [];
  const name = qt[1] || secid;
  const preClose = num(qt[4]);
  let prevCumVol = 0;
  let prevCumAmt = 0;

  const points = rawList.map((line) => {
    const [hhmm, pStr, volStr, amtStr] = String(line).split(" ");
    const price = num(pStr);
    const cumVol = num(volStr);
    const cumAmt = num(amtStr);
    const vol = Math.max(0, cumVol - prevCumVol);
    const amount = Math.max(0, cumAmt - prevCumAmt);
    prevCumVol = cumVol;
    prevCumAmt = cumAmt;
    const avg = cumVol > 0 && cumAmt > 0 ? cumAmt / (cumVol * 100) : price;
    return {
      time: hhmm && hhmm.length === 4 ? `${hhmm.slice(0, 2)}:${hhmm.slice(2)}` : hhmm || "",
      price,
      avg: avg > 0 && avg < price * 10 && avg > price * 0.1 ? avg : price,
      vol,
      amount,
    };
  });
  return { name, preClose, points };
}

/**
 * 腾讯前复权日线 K 线兜底（东财 push2his 限流时自动接管）
 * 返回格式严格对齐 em-quotes.fetchKline: { name, points: [{ date, open, close, high, low, vol, amount, pct }] }
 */
export async function fetchTxKline(secid, days = 10) {
  const txCode = secidToTx(secid);
  if (!txCode || txCode.startsWith("hf_") || txCode.startsWith("wh")) return null;
  const count = Math.max(5, Math.min(260, Math.round(days * 0.75) + 5));
  const url = `https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=${encodeURIComponent(txCode)},day,,,${count},qfq`;
  const json = await fetchJSON(url, { timeout: 12000 });
  const node = json?.data?.[txCode];
  const rawList = node?.qfqday || node?.day;
  if (!Array.isArray(rawList) || !rawList.length) return null;

  const qt = node?.qt?.[txCode] || [];
  const name = qt[1] || secid;
  const points = rawList.map((row, idx) => {
    const [date, open, close, high, low, vol] = row;
    const c = num(close);
    const prevClose = idx > 0 ? num(rawList[idx - 1][2]) : num(open);
    const pct = prevClose ? ((c - prevClose) / prevClose) * 100 : 0;
    return {
      date: String(date || ""),
      open: num(open),
      close: c,
      high: num(high),
      low: num(low),
      vol: num(vol),
      amount: 0,
      pct,
    };
  });
  return { name, points };
}

export function isTxAvailable() {
  return true;
}
