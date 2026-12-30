// 东财财经日历适配器：国外经济数据（前值/公布值）+ 事件/数据发布时间表 + 新股打新
import { fetchJSON } from "../utils.js";

const DC = "https://datacenter-web.eastmoney.com/api/data/v1/get";

// 经济数据报表的市场后缀（CH 的 PUBLISH_DATE 覆盖差，中国数据走 FECALENDAR）
const ECON_MARKETS = ["USANEW", "EURONEW", "GER", "JPAN", "BRITAIN", "CA", "AUSTRALIA"];

// 核心宏观地区判断（中美欧）
const CORE_RE = /(中国|美国|欧元区|欧盟|德国|法国|英国)/;
const CN_RE = /(中国|香港|台湾|北京|上海|深圳)/;
const US_RE = /(美国|美联储|华盛顿|纽约)/;
const HIGH_IMPACT_RE = /(CPI|PPI|GDP|非农|利率|议息|PMI|失业率|零售销售|初请|PCE|贸易帐|LPR|MLF|降准|降息|原油库存|央行)/i;

function fmtDate(d) {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function nextDateStr(dateStr) {
  const [y, m, d] = dateStr.split("-").map(Number);
  return fmtDate(new Date(y, m - 1, d + 1));
}

/** 'HH:mm'；无具体时刻（00:00）显示 '--:--' */
function timeOf(dateStr) {
  const t = String(dateStr || "").slice(11, 16);
  return t === "00:00" || !t ? "--:--" : t;
}

function byTime(a, b) {
  const na = a.time === "--:--" ? 1 : 0;
  const nb = b.time === "--:--" ? 1 : 0;
  if (na !== nb) return na - nb;
  return a.time < b.time ? -1 : a.time > b.time ? 1 : 0;
}

/** 为日历条目生成稳定 ID（用于订阅倒计时提醒去重） */
export function calItemId(dateStr, time, country, name) {
  return `${dateStr}|${time}|${country || ""}|${String(name || "").slice(0, 48)}`;
}

/** 判断日历条目是否属于核心高关注度指标/事件 */
export function isHighImpactCal(row) {
  return HIGH_IMPACT_RE.test(`${row?.name || ""} ${row?.content || ""}`);
}

/** 按地区/核心度过滤日历条目：all | core | cn | us */
export function matchCalRegion(row, region = "all") {
  if (!region || region === "all") return true;
  const target = `${row?.country || ""} ${row?.name || ""}`;
  if (region === "core") return CORE_RE.test(target) || isHighImpactCal(row);
  if (region === "cn") return CN_RE.test(target);
  if (region === "us") return US_RE.test(target);
  return true;
}

/**
 * 国外经济数据（多市场并行，单个市场失败不阻塞）。
 */
export async function fetchEconomicValues(dateStr) {
  const filter = encodeURIComponent(
    `(PUBLISH_DATE>='${dateStr}')(PUBLISH_DATE<'${nextDateStr(dateStr)}')`
  );
  const tasks = ECON_MARKETS.map((mkt) =>
    fetchJSON(
      `${DC}?reportName=RPT_ECONOMICVALUE_${mkt}&columns=ALL&pageSize=100&sortColumns=PUBLISH_DATE&sortTypes=1&source=WEB&filter=${filter}`,
      { timeout: 10000 }
    )
  );
  const results = await Promise.allSettled(tasks);
  const rows = [];
  for (const r of results) {
    if (r.status !== "fulfilled") continue;
    for (const d of r.value?.result?.data || []) {
      const value = d.VALUE;
      const time = timeOf(d.PUBLISH_DATE);
      const country = d.COUNTRY || "";
      const name = d.INDICATOR_NAME || "";
      rows.push({
        id: calItemId(dateStr, time, country, name),
        date: dateStr,
        kind: "econ",
        time,
        country,
        name,
        pre: d.PRE_VALUE,
        value,
        published: value != null && value !== "",
        important: HIGH_IMPACT_RE.test(name),
      });
    }
  }
  return rows.sort(byTime);
}

/**
 * 财经事件 + 数据发布预告（含中国）。
 */
export async function fetchCalendarEvents(dateStr) {
  const filter = encodeURIComponent(
    `(START_DATE>='${dateStr}')(START_DATE<'${nextDateStr(dateStr)}')`
  );
  const json = await fetchJSON(
    `${DC}?reportName=RPT_CPH_FECALENDAR&columns=ALL&pageSize=200&sortColumns=START_DATE&sortTypes=1&filter=${filter}`,
    { timeout: 10000 }
  );
  const rows = (json?.result?.data || []).map((d) => {
    const time = timeOf(d.START_DATE);
    const country = d.CITY || "";
    const name = String(d.FE_NAME || "").replace(/[(（]报告期[:：][^)）]*[)）]/g, "").trim();
    return {
      id: calItemId(dateStr, time, country, name),
      date: dateStr,
      kind: d.STD_TYPE_CODE === "2" ? "data" : "event",
      time,
      country,
      name,
      content: d.CONTENT || "",
      important: HIGH_IMPACT_RE.test(name),
    };
  });
  return rows.sort(byTime);
}

/**
 * 当日新股申购名单（东财新股中心 RPTA_APP_IPOAPPLY）。
 */
export async function fetchIpoDay(dateStr) {
  const filter = encodeURIComponent(
    `(APPLY_DATE>='${dateStr}')(APPLY_DATE<'${nextDateStr(dateStr)}')`
  );
  const json = await fetchJSON(
    `${DC}?reportName=RPTA_APP_IPOAPPLY&columns=SECURITY_NAME_ABBR,APPLY_CODE,ISSUE_PRICE,PREDICT_ISSUE_PRICE,AFTER_ISSUE_PE,PREDICT_ISSUE_PE,INDUSTRY_PE,INDUSTRY_NAME,MARKET,TOP_APPLY_MARKETCAP&pageSize=20&sortColumns=APPLY_DATE&sortTypes=1&source=WEB&client=PC&filter=${filter}`,
    { timeout: 10000 }
  );
  return (json?.result?.data || []).map((d) => ({
    name: d.SECURITY_NAME_ABBR || "",
    applyCode: String(d.APPLY_CODE || ""),
    price: d.ISSUE_PRICE ?? d.PREDICT_ISSUE_PRICE,
    pe: d.AFTER_ISSUE_PE ?? d.PREDICT_ISSUE_PE,
    industryPe: d.INDUSTRY_PE,
    market: d.MARKET || "",
    topCap: d.TOP_APPLY_MARKET_CAP ?? d.TOP_APPLY_MARKETCAP,
  }));
}

/** 合并拉取某一天的日历：{ econ: [...], events: [...], ipo: [...] } */
export async function fetchCalendarDay(dateStr) {
  const [econ, events, ipo] = await Promise.allSettled([
    fetchEconomicValues(dateStr),
    fetchCalendarEvents(dateStr),
    fetchIpoDay(dateStr),
  ]);
  return {
    econ: econ.status === "fulfilled" ? econ.value : [],
    events: events.status === "fulfilled" ? events.value : [],
    ipo: ipo.status === "fulfilled" ? ipo.value : [],
    failed:
      econ.status !== "fulfilled" && events.status !== "fulfilled" ? "日历数据源请求失败" : null,
  };
}
