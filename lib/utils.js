// 通用工具：请求封装 / 数值格式化 / 市场代码处理

/** 判断是否为可重试的瞬时网络/限流错误 */
function isRetryableError(err) {
  const msg = String(err?.message || err || "");
  if (/^HTTP 4\d\d\b/.test(msg) && !/^HTTP 429\b/.test(msg)) return false;
  return true;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 带超时与可选退避重试的 JSON 请求 */
export async function fetchJSON(
  url,
  { timeout = 10000, headers = {}, retries = 0, retryDelay = 450 } = {}
) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeout);
    try {
      const res = await fetch(url, {
        signal: ctl.signal,
        headers: { Accept: "application/json", ...headers },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
      return await res.json();
    } catch (err) {
      lastErr = err?.name === "AbortError" ? new Error(`请求超时: ${url}`) : err;
      if (attempt < retries && isRetryableError(lastErr)) {
        const jitter = Math.floor(Math.random() * 200);
        await sleep(retryDelay * (attempt + 1) + jitter);
        continue;
      }
      throw lastErr;
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr;
}

/** 数字安全解析：NaN/undefined/null -> fallback */
export function num(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

/** 价格格式化：按小数位 */
export function fmtPrice(v, dec = 2) {
  return num(v).toFixed(dec);
}

/** 涨跌幅格式化：带符号百分比 */
export function fmtPct(v) {
  const n = num(v);
  const s = n > 0 ? "+" : "";
  return `${s}${n.toFixed(2)}%`;
}

/** 涨跌额格式化：带符号 */
export function fmtChg(v) {
  const n = num(v);
  const s = n > 0 ? "+" : "";
  return `${s}${n.toFixed(2)}`;
}

/** 成交额格式化：万 / 亿 */
export function fmtAmount(v) {
  const n = num(v);
  if (n >= 1e8) return `${(n / 1e8).toFixed(2)}亿`;
  if (n >= 1e4) return `${(n / 1e4).toFixed(0)}万`;
  return `${n}`;
}

/** 成交量(手) -> 万手 */
export function fmtVol(v) {
  const n = num(v);
  if (n >= 1e4) return `${(n / 1e4).toFixed(2)}万手`;
  return `${n}手`;
}

/** 防抖 */
export function debounce(fn, ms) {
  let t;
  return (...args) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...args), ms);
  };
}

/** 防抖带无意义参数判断可用 */
export function throttle(fn, ms) {
  let last = 0;
  return (...args) => {
    const now = Date.now();
    if (now - last >= ms) {
      last = now;
      fn(...args);
    }
  };
}

/** 东财 secid 归一化：1.600519 / 0.399001 / 105.AAPL */
export function normSecid(secid) {
  const s = String(secid || "");
  const m = s.match(/^(\d+)\.([A-Za-z0-9]+)$/);
  return m ? { market: m[1], code: m[2] } : null;
}

/** 东财市场 1 沪 / 0 深(含北交所) / 116 港 / 105 纳 / 106 纽 */
export function marketLabel(market) {
  const m = String(market);
  if (m === "1") return "SH";
  if (m === "0") return "SZ";
  if (m === "116") return "HK";
  if (m === "105" || m === "106" || m === "107") return "US";
  return m;
}

const TX_INDEX_MAP = {
  "100.HSI": "hkHSI",
  "100.NDX": "usNDX",
  "100.IXIC": "usIXIC",
  "100.DJIA": "usDJI",
  "100.SPX": "usINX",
};

/** 基于东财 secid 生成腾讯代码：sh600519 / sz300750 / bj430047 / hk00700 / usAAPL / hkHSI / usNDX */
export function secidToTx(secid) {
  if (TX_INDEX_MAP[secid]) return TX_INDEX_MAP[secid];
  const p = normSecid(secid);
  if (!p) return "";
  if (p.market === "1") return `sh${p.code}`;
  if (p.market === "0") {
    // 北交所个股在东财 market=0，代码以 4/8/92 开头（指数 399xxx 为深交所）
    const isBj = /^(4|8|92)/.test(p.code);
    return `${isBj ? "bj" : "sz"}${p.code}`;
  }
  if (p.market === "116") return `hk${p.code}`;
  if (p.market === "105" || p.market === "106" || p.market === "107") return `us${p.code}`;
  return "";
}

/** 时间 `showTime` -> HH:mm */
export function fmtTime(s) {
  const m = String(s || "").match(/(\d{2}):(\d{2})/);
  return m ? `${m[1]}:${m[2]}` : "";
}