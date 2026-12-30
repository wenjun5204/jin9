// 行情 Tab 视图：指数拖拽排序 + 情绪条/资金面 + 自选股拖拽排序/持仓盈亏/价格预警 + 搜索
import { searchStocks } from "../lib/sources/em-quotes.js";
import {
  escapeHtml,
  fmtPrice,
  fmtPct,
  fmtAmount,
  fmtPnl,
  priceDecimals,
  debounce,
} from "../lib/utils.js";

export function createQuotesView({
  getState,
  onOpenTrend,
  onSaveIndexOrder,
  onAddWatch,
  onRemoveWatch,
  onReorderWatch,
  onSaveHolding,
  onSavePriceRule,
}) {
  const indexRowEl = document.querySelector("#index-row");
  const breadthBarEl = document.querySelector("#breadth-bar");
  const breadthLabelsEl = document.querySelector("#breadth-labels");
  const marketFlowEl = document.querySelector("#market-flow");
  const watchListEl = document.querySelector("#watch-list");
  const watchSummaryEl = document.querySelector("#watch-pnl-summary");
  const searchBoxEl = document.querySelector("#search-box");
  const searchInputEl = document.querySelector("#search-input");
  const searchResultEl = document.querySelector("#search-result");
  const editModalEl = document.querySelector("#stock-edit-modal");

  let dragIndexSecid = null;
  let dragIndexStart = [];
  let dragWatchSecid = null;
  let dragWatchStart = [];
  let editingSecid = null;

  // ---------- 通用拖拽辅助 ----------
  function getDragAfterHorizontal(container, selector, x) {
    const items = [...container.querySelectorAll(`${selector}:not(.dragging)`)];
    let closest = null;
    let closestOffset = -Infinity;
    for (const child of items) {
      const box = child.getBoundingClientRect();
      const offset = x - box.left - box.width / 2;
      if (offset < 0 && offset > closestOffset) {
        closestOffset = offset;
        closest = child;
      }
    }
    return closest;
  }

  function getDragAfterVertical(container, selector, y) {
    const items = [...container.querySelectorAll(`${selector}:not(.dragging)`)];
    let closest = null;
    let closestOffset = -Infinity;
    for (const child of items) {
      const box = child.getBoundingClientRect();
      const offset = y - box.top - box.height / 2;
      if (offset < 0 && offset > closestOffset) {
        closestOffset = offset;
        closest = child;
      }
    }
    return closest;
  }

  // ---------- 指数拖拽 ----------
  indexRowEl.addEventListener("dragstart", (e) => {
    const card = e.target.closest(".index-card");
    if (!card) return;
    dragIndexSecid = card.dataset.secid;
    dragIndexStart = [...indexRowEl.querySelectorAll(".index-card")].map((c) => c.dataset.secid);
    card.classList.add("dragging");
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/plain", dragIndexSecid);
  });

  indexRowEl.addEventListener("dragover", (e) => {
    if (!dragIndexSecid) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    const dragging = indexRowEl.querySelector(".index-card.dragging");
    if (!dragging) return;
    const rect = indexRowEl.getBoundingClientRect();
    if (e.clientX < rect.left + 30) indexRowEl.scrollLeft -= 10;
    else if (e.clientX > rect.right - 30) indexRowEl.scrollLeft += 10;
    const after = getDragAfterHorizontal(indexRowEl, ".index-card", e.clientX);
    if (!after) indexRowEl.appendChild(dragging);
    else if (after !== dragging) indexRowEl.insertBefore(dragging, after);
  });

  indexRowEl.addEventListener("dragend", () => {
    const card = indexRowEl.querySelector(".index-card.dragging");
    card?.classList.remove("dragging");
    if (dragIndexSecid) {
      const newOrder = [...indexRowEl.querySelectorAll(".index-card")].map((c) => c.dataset.secid);
      if (newOrder.join() !== dragIndexStart.join()) {
        onSaveIndexOrder(newOrder);
      }
    }
    dragIndexSecid = null;
    renderIndexes();
  });

  indexRowEl.addEventListener("click", (e) => {
    const card = e.target.closest(".index-card");
    if (card) onOpenTrend(card.dataset.secid, card.dataset.name);
  });

  // ---------- 自选股拖拽 ----------
  watchListEl.addEventListener("dragstart", (e) => {
    const row = e.target.closest(".quote-row");
    if (!row) return;
    dragWatchSecid = row.dataset.secid;
    dragWatchStart = [...watchListEl.querySelectorAll(".quote-row")].map((r) => r.dataset.secid);
    row.classList.add("dragging");
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/plain", dragWatchSecid);
  });

  watchListEl.addEventListener("dragover", (e) => {
    if (!dragWatchSecid) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    const dragging = watchListEl.querySelector(".quote-row.dragging");
    if (!dragging) return;
    const after = getDragAfterVertical(watchListEl, ".quote-row", e.clientY);
    if (!after) watchListEl.appendChild(dragging);
    else if (after !== dragging) watchListEl.insertBefore(dragging, after);
  });

  watchListEl.addEventListener("dragend", () => {
    const row = watchListEl.querySelector(".quote-row.dragging");
    row?.classList.remove("dragging");
    if (dragWatchSecid) {
      const newOrder = [...watchListEl.querySelectorAll(".quote-row")].map((r) => r.dataset.secid);
      if (newOrder.join() !== dragWatchStart.join()) {
        onReorderWatch(newOrder);
      }
    }
    dragWatchSecid = null;
    renderWatch();
  });

  // ---------- 自选点击 / 编辑 / 删除 ----------
  watchListEl.addEventListener("click", (e) => {
    const del = e.target.closest(".q-del");
    if (del) {
      onRemoveWatch(del.dataset.secid);
      return;
    }
    const edit = e.target.closest(".q-edit");
    if (edit) {
      openEditModal(edit.dataset.secid, edit.dataset.name);
      return;
    }
    const row = e.target.closest(".quote-row");
    if (row) onOpenTrend(row.dataset.secid, row.dataset.name);
  });

  // ---------- 搜索添加自选 ----------
  document.querySelector("#add-watch-btn").addEventListener("click", () => {
    searchBoxEl.classList.toggle("hidden");
    searchInputEl.value = "";
    searchResultEl.innerHTML = "";
    if (!searchBoxEl.classList.contains("hidden")) searchInputEl.focus();
  });

  searchInputEl.addEventListener(
    "input",
    debounce(async () => {
      const kw = searchInputEl.value.trim();
      if (!kw) {
        searchResultEl.innerHTML = "";
        return;
      }
      try {
        const items = await searchStocks(kw);
        searchResultEl.innerHTML = items.length
          ? items
              .map(
                (i) =>
                  `<div class="search-item" data-secid="${escapeHtml(i.secid)}" data-name="${escapeHtml(i.name)}">
                    <span class="si-name">${escapeHtml(i.name)}</span>
                    <span class="si-code">${escapeHtml(i.code)} ${escapeHtml(i.typeName || "")}</span>
                  </div>`
              )
              .join("")
          : '<div class="search-empty">未找到匹配标的</div>';
      } catch {
        searchResultEl.innerHTML = '<div class="search-empty">搜索失败，请重试</div>';
      }
    }, 250)
  );

  searchResultEl.addEventListener("click", async (e) => {
    const item = e.target.closest(".search-item");
    if (!item) return;
    await onAddWatch(item.dataset.secid, item.dataset.name);
    searchBoxEl.classList.add("hidden");
    searchResultEl.innerHTML = "";
  });

  // ---------- 预警 & 持仓编辑弹层 ----------
  function openEditModal(secid, name) {
    editingSecid = secid;
    const { holdings, alerts } = getState();
    const h = holdings?.[secid] || {};
    const r = alerts?.priceRules?.[secid] || {};

    editModalEl.querySelector("#edit-stock-title").textContent = `${name} · 预警与持仓`;
    editModalEl.querySelector("#edit-above").value = r.above ?? "";
    editModalEl.querySelector("#edit-below").value = r.below ?? "";
    editModalEl.querySelector("#edit-pct").value = r.pctMove ?? "";
    editModalEl.querySelector("#edit-cost").value = h.cost ?? "";
    editModalEl.querySelector("#edit-shares").value = h.shares ?? "";
    editModalEl.classList.remove("hidden");
  }

  function closeEditModal() {
    editModalEl.classList.add("hidden");
    editingSecid = null;
  }

  editModalEl.querySelector("#edit-cancel").addEventListener("click", closeEditModal);
  editModalEl.addEventListener("click", (e) => {
    if (e.target === editModalEl) closeEditModal();
  });

  editModalEl.querySelector("#edit-clear").addEventListener("click", async () => {
    if (!editingSecid) return;
    await onSavePriceRule(editingSecid, null);
    await onSaveHolding(editingSecid, null);
    closeEditModal();
  });

  editModalEl.querySelector("#edit-save").addEventListener("click", async () => {
    if (!editingSecid) return;
    const parseOpt = (sel) => {
      const v = editModalEl.querySelector(sel).value.trim();
      if (!v) return null;
      const n = Number(v);
      return Number.isFinite(n) && n > 0 ? n : null;
    };
    const above = parseOpt("#edit-above");
    const below = parseOpt("#edit-below");
    const pctMove = parseOpt("#edit-pct");
    const cost = parseOpt("#edit-cost");
    const shares = parseOpt("#edit-shares");

    const rule = above || below || pctMove ? { above, below, pctMove } : null;
    const holding = cost && shares ? { cost, shares } : null;
    await onSavePriceRule(editingSecid, rule);
    await onSaveHolding(editingSecid, holding);
    closeEditModal();
  });

  // ---------- 渲染 ----------
  function orderedIndexes() {
    const { snapshot, settings } = getState();
    const rows = [...(snapshot?.indexes || [])];
    const order = settings?.indexOrder || [];
    if (!order.length) return rows;
    const rank = new Map(order.map((s, i) => [s, i]));
    const tail = order.length;
    return rows.sort((a, b) => (rank.get(a.secid) ?? tail) - (rank.get(b.secid) ?? tail));
  }

  function renderIndexes() {
    if (dragIndexSecid) return;
    const rows = orderedIndexes();
    indexRowEl.innerHTML = rows
      .map((i) => {
        const cls = i.pct > 0 ? "up" : i.pct < 0 ? "down" : "flat";
        const dec = priceDecimals(i.price, i.secid);
        return `<div class="index-card" draggable="true" data-secid="${escapeHtml(i.secid)}" data-name="${escapeHtml(i.name)}" title="点击看分时 · 拖拽可排序">
          <div class="index-name">${escapeHtml(i.name)}</div>
          <div class="index-price ${cls}">${fmtPrice(i.price, dec)}</div>
          <div class="index-pct ${cls}">${fmtPct(i.pct)}</div>
        </div>`;
      })
      .join("");
  }

  function renderBreadth() {
    const { snapshot } = getState();
    const b = snapshot?.breadth || { up: 0, down: 0, flat: 0 };
    const total = b.up + b.down + b.flat || 1;
    breadthBarEl.innerHTML = `
      <div class="u" style="width:${(b.up / total) * 100}%"></div>
      <div class="f" style="width:${(b.flat / total) * 100}%"></div>
      <div class="d" style="width:${(b.down / total) * 100}%"></div>`;
    breadthLabelsEl.innerHTML = `
      <span class="up">涨 ${b.up}</span>
      <span class="flat">平 ${b.flat}</span>
      <span class="down">跌 ${b.down}</span>`;
  }

  function renderMarketFlow() {
    const { snapshot } = getState();
    const f = snapshot?.marketFlow;
    if (!f || !f.turnover) {
      marketFlowEl.innerHTML = "&nbsp;";
      return;
    }
    const turnover = fmtAmount(f.turnover);
    const dateTag =
      f.isFallbackDate && f.poolDate
        ? ` <span class="pool-date" title="非交易时段，展示最近交易日数据">(${f.poolDate.slice(4, 6)}/${f.poolDate.slice(6, 8)})</span>`
        : "";
    marketFlowEl.innerHTML = `
      <span>两市成交 <b>${turnover}</b></span>
      <span><i class="up">涨停 ${f.limitUp}</i> · 炸板 ${f.broken} · <i class="down">跌停 ${f.limitDown}</i>${dateTag}</span>`;
  }

  function renderWatch() {
    if (dragWatchSecid) return;
    const { snapshot, settings, holdings, alerts } = getState();
    const rows = snapshot?.watch || [];
    const names = snapshot?.watchNames || {};
    const boss = Boolean(settings?.bossMode);
    const rules = alerts?.priceRules || {};

    let totalPnl = 0;
    let dayPnl = 0;
    let hasAnyHolding = false;

    const html = rows.length
      ? rows
          .map((q) => {
            const cls = q.pct > 0 ? "up" : q.pct < 0 ? "down" : "flat";
            const nm = q.name || names[q.secid] || q.code;
            const dec = priceDecimals(q.price, q.secid);
            const h = holdings?.[q.secid];
            const hasRule = Boolean(rules[q.secid]);

            let pnlHtml = "";
            if (h && h.cost > 0 && h.shares > 0 && q.price > 0) {
              hasAnyHolding = true;
              const holdPnl = (q.price - h.cost) * h.shares;
              const todayPnl = (q.chg || 0) * h.shares;
              totalPnl += holdPnl;
              dayPnl += todayPnl;
              if (!boss) {
                const holdCls = holdPnl > 0 ? "up" : holdPnl < 0 ? "down" : "flat";
                pnlHtml = `<span class="q-pnl ${holdCls}" title="持仓 ${h.shares}股 @ ${h.cost}">盈亏 ${fmtPnl(holdPnl)}</span>`;
              }
            }

            return `<div class="quote-row" draggable="true" data-secid="${escapeHtml(q.secid)}" data-name="${escapeHtml(nm)}" title="点击看分时 · 拖拽可排序">
              <div class="q-main">
                <div class="q-name">${escapeHtml(nm)}</div>
                <div class="q-sub">${escapeHtml(q.code)} · ${fmtAmount(q.amount)} ${pnlHtml}</div>
              </div>
              <div class="q-price">
                <div class="num ${cls}">${fmtPrice(q.price, dec)}</div>
                <div class="pct ${cls}">${fmtPct(q.pct)}</div>
              </div>
              <button class="q-edit${hasRule ? " active" : ""}" data-secid="${escapeHtml(q.secid)}" data-name="${escapeHtml(nm)}" title="设置预警与持仓">🔔</button>
              <button class="q-del" data-secid="${escapeHtml(q.secid)}" title="删除自选">✕</button>
            </div>`;
          })
          .join("")
      : '<div class="empty-tip">暂无自选，点击右上角 ＋ 添加</div>';

    watchListEl.innerHTML = html;

    if (hasAnyHolding && !boss) {
      const tCls = totalPnl > 0 ? "up" : totalPnl < 0 ? "down" : "flat";
      const dCls = dayPnl > 0 ? "up" : dayPnl < 0 ? "down" : "flat";
      watchSummaryEl.innerHTML = `<span>持仓总盈亏 <b class="${tCls}">${fmtPnl(totalPnl)}</b></span><span>今日 <b class="${dCls}">${fmtPnl(dayPnl)}</b></span>`;
      watchSummaryEl.classList.remove("hidden");
    } else {
      watchSummaryEl.classList.add("hidden");
    }
  }

  function render() {
    renderIndexes();
    renderBreadth();
    renderMarketFlow();
    renderWatch();
  }

  return { render };
}
