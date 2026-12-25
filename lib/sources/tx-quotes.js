// 腾讯行情兜底适配器（东财 push2 限流或断连时自动接管）
// 接口：qt.gtimg.cn/q=sh600519,sz300750,sh000001,hkHSI,usNDX（返回 GBK 编码文本）
import { num, secidToTx, normSecid } from "../utils.js";
import { INDEXES } from "./em-quotes.js";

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

/**
 * 批量拉取行情（腾讯），secids 形如 ["1.000001","1.600519","0.300750","100.HSI","100.NDX","116.00700","105.AAPL"]
 * 返回结构严格对齐东财 mapQuote，并保留原始东财 secid。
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
  const out = [];
  // 逐行 v_sh600519="...";
  const re = /v_(\w+)="([^"]+)";/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const varName = m[1];
    const fields = m[2].split("~");
    if (fields.length < 35) continue;

    const mappedSecid = codeToSecid.get(varName.toLowerCase());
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

    const known = INDEXES.find((i) => i.secid === secid);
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

/** 腾讯指数兜底（覆盖 A 股三大指数 + 恒生指数 + 纳斯达克） */
export async function fetchTxIndexes() {
  return fetchTxQuotes(INDEXES.map((i) => i.secid));
}

/** 腾讯两市总成交额兜底（上证指数 + 深证综指，单位：元） */
export async function fetchTxTurnover() {
  const rows = await fetchTxQuotes(["1.000001", "0.399106"]);
  return rows.reduce((s, r) => s + num(r.amount), 0);
}

export function isTxAvailable() {
  return true;
}
