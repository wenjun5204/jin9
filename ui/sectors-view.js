// 板块 Tab 视图：涨跌幅榜 + 点击板块下钻成分股 Top10 + 点击领涨/成分股看分时或加自选
import { fetchSectorStocks } from "../lib/sources/em-quotes.js";
import { escapeHtml, fmtPrice, fmtPct, fmtAmount } from "../lib/utils.js";

const STOCKS_CACHE_TTL = 60_000;

export function createSectorsView({ getState, onOpenTrend, onAddWatch }) {
  const panelEl = document.querySelector("#panel-sectors");
  const listEl = document.querySelector("#sector-list");

  let sectorDir = "up";
  let expandedCode = null; // 当前展开的板块代码
  const stocksCache = new Map(); // bkCode -> { ts, list, loading, error }

  panelEl.querySelectorAll(".seg-btn[data-dir]").forEach((btn) => {
    btn.addEventListener("click", () => {
      panelEl.querySelectorAll(".seg-btn[data-dir]").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      sectorDir = btn.dataset.dir;
      expandedCode = null;
      render();
    });
  });

  listEl.addEventListener("click", async (e) => {
    // 一键加自选
    const addBtn = e.target.closest(".sec-add-btn");
    if (addBtn) {
      e.stopPropagation();
      await onAddWatch(addBtn.dataset.secid, addBtn.dataset.name);
      addBtn.textContent = "已加";
      addBtn.disabled = true;
      return;
    }
    // 点击领涨股或成分股 -> 跳行情看分时
    const stockClick = e.target.closest(".sector-leader-link, .sec-stock-row");
    if (stockClick && stockClick.dataset.secid) {
      e.stopPropagation();
      onOpenTrend(stockClick.dataset.secid, stockClick.dataset.name);
      return;
    }
    // 点击板块行 -> 展开/收起成分股 Top10
    const row = e.target.closest(".sector-row");
    if (!row) return;
    const code = row.dataset.code;
    if (!code) return;
    if (expandedCode === code) {
      expandedCode = null;
      render();
      return;
    }
    expandedCode = code;
    const cached = stocksCache.get(code);
    if (!cached || Date.now() - cached.ts > STOCKS_CACHE_TTL) {
      stocksCache.set(code, { ts: 0, list: [], loading: true, error: null });
      render();
      try {
        const list = await fetchSectorStocks(code, { pz: 10, dir: sectorDir });
        stocksCache.set(code, { ts: Date.now(), list, loading: false, error: null });
      } catch (err) {
        stocksCache.set(code, { ts: 0, list: [], loading: false, error: err?.message || "加载失败" });
      }
    }
    render();
  });

  function renderSubStocks(code) {
    const entry = stocksCache.get(code);
    if (!entry || entry.loading) {
      return '<div class="sec-stocks-box"><div class="sec-stocks-tip">加载成分股…</div></div>';
    }
    if (entry.error) {
      return `<div class="sec-stocks-box"><div class="sec-stocks-tip">${escapeHtml(entry.error)}</div></div>`;
    }
    if (!entry.list.length) {
      return '<div class="sec-stocks-box"><div class="sec-stocks-tip">暂无成分股数据</div></div>';
    }
    const watchSet = new Set(getState().watch?.secids || []);
    return `<div class="sec-stocks-box">${entry.list
      .map((st) => {
        const cls = st.pct > 0 ? "up" : st.pct < 0 ? "down" : "flat";
        const added = watchSet.has(st.secid);
        return `<div class="sec-stock-row" data-secid="${escapeHtml(st.secid)}" data-name="${escapeHtml(st.name)}">
          <div class="ss-main">
            <span class="ss-name">${escapeHtml(st.name)}</span>
            <span class="ss-code">${escapeHtml(st.code)} · ${fmtAmount(st.amount)}</span>
          </div>
          <div class="ss-price">
            <span class="ss-num ${cls}">${fmtPrice(st.price)}</span>
            <span class="ss-pct ${cls}">${fmtPct(st.pct)}</span>
          </div>
          <button class="sec-add-btn" data-secid="${escapeHtml(st.secid)}" data-name="${escapeHtml(st.name)}" ${added ? "disabled" : ""}>${added ? "已加" : "+自选"}</button>
        </div>`;
      })
      .join("")}</div>`;
  }

  function render() {
    const { snapshot } = getState();
    const rows = (sectorDir === "down" ? snapshot?.sectorsDown : snapshot?.sectorsUp) || [];
    const leaderLabel = sectorDir === "down" ? "领跌" : "领涨";

    if (!rows.length) {
      listEl.innerHTML = '<div class="empty-tip">暂无板块数据</div>';
      return;
    }

    listEl.innerHTML = rows
      .map((s) => {
        const cls = s.pct > 0 ? "up" : s.pct < 0 ? "down" : "flat";
        const expanded = expandedCode === s.code;
        const leaderHtml = s.leader
          ? s.leaderSecid
            ? `<a class="sector-leader-link" data-secid="${escapeHtml(s.leaderSecid)}" data-name="${escapeHtml(s.leader)}" title="点击看分时">${escapeHtml(s.leader)}</a>`
            : escapeHtml(s.leader)
          : "-";

        return `<div class="sector-group${expanded ? " expanded" : ""}">
          <div class="sector-row" data-code="${escapeHtml(s.code)}">
            <div>
              <div class="sector-name">${escapeHtml(s.name)} <span class="sec-chev">${expanded ? "▾" : "▸"}</span></div>
              <div class="sector-leader">${leaderLabel}: ${leaderHtml}</div>
            </div>
            <div class="sector-pct ${cls}">${fmtPct(s.pct)}</div>
          </div>
          ${expanded ? renderSubStocks(s.code) : ""}
        </div>`;
      })
      .join("");
  }

  return { render };
}
