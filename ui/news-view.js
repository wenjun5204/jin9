// 快讯 Tab 视图：保持展开态 + 精准 NEW 闪烁 + 关联股名/涨跌幅反查 + 关键词搜索 + 自选过滤 + 历史分页加载
import { fetchNews, matchNewsFilter } from "../lib/sources/em-news.js";
import { fetchQuotesBatch } from "../lib/sources/em-quotes.js";
import { fetchTxQuotes } from "../lib/sources/tx-quotes.js";
import { escapeHtml, fmtTime, fmtPct, debounce } from "../lib/utils.js";

const QUOTE_CACHE_TTL = 60_000;

export function createNewsView({ getState, onAddFromNews, onOpenTrend }) {
  const panelEl = document.querySelector("#panel-news");
  const listEl = document.querySelector("#news-list");
  const badgeEl = document.querySelector("#new-badge");
  const loadMoreBtn = document.querySelector("#news-load-more");
  const endEl = document.querySelector("#news-end");
  const searchEl = document.querySelector("#news-search");

  let filter = "all";
  let keyword = "";
  let olderNews = []; // 通过分页游标追加的更早历史快讯
  let loadingMore = false;
  let reachedEnd = false;

  const expandedIds = new Set();
  const knownIds = new Set(); // 已见过 ID 集合，用于准确识别新到达条目
  let initializedSeen = false;
  const freshFlashIds = new Set();

  // 关联股票名称与涨跌幅缓存：secid -> { name, pct, ts }
  const stockInfoCache = new Map();
  let stockLookupInFlight = false;

  // ---------- 过滤与搜索 ----------
  panelEl.querySelectorAll(".filter-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      panelEl.querySelectorAll(".filter-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      filter = btn.dataset.filter;
      render();
    });
  });

  searchEl.addEventListener(
    "input",
    debounce(() => {
      keyword = searchEl.value.trim();
      render();
    }, 180)
  );

  // ---------- 列表点击交互 ----------
  listEl.addEventListener("click", (e) => {
    const addTag = e.target.closest(".stock-tag-add");
    if (addTag) {
      e.stopPropagation();
      onAddFromNews(addTag.dataset.secid, addTag.dataset.name);
      return;
    }
    const tag = e.target.closest(".stock-tag");
    if (tag) {
      e.stopPropagation();
      onOpenTrend(tag.dataset.secid, tag.dataset.name);
      return;
    }
    const link = e.target.closest(".news-link");
    if (link) {
      e.stopPropagation();
      if (link.dataset.url) chrome.tabs.create({ url: link.dataset.url });
      return;
    }
    const item = e.target.closest(".news-item");
    if (item) {
      const id = item.dataset.id;
      if (expandedIds.has(id)) {
        expandedIds.delete(id);
        item.classList.remove("expanded");
      } else {
        expandedIds.add(id);
        item.classList.add("expanded");
      }
    }
  });

  // ---------- 历史分页加载 ----------
  async function loadMoreNews() {
    if (loadingMore || reachedEnd) return;
    const all = mergedNews();
    if (!all.length) return;
    const last = all[all.length - 1];
    const cursor = last.sortEnd || last.realSort;
    if (!cursor) {
      reachedEnd = true;
      updateFooter();
      return;
    }

    loadingMore = true;
    loadMoreBtn.textContent = "加载更早快讯…";
    loadMoreBtn.disabled = true;
    try {
      const { list } = await fetchNews({ before: cursor, size: 25 });
      const existingSet = new Set(all.map((n) => n.id));
      const freshOld = list.filter((n) => !existingSet.has(n.id));
      if (!freshOld.length) {
        reachedEnd = true;
      } else {
        freshOld.forEach((n) => knownIds.add(n.id));
        olderNews = [...olderNews, ...freshOld];
      }
      render();
    } catch {
      loadMoreBtn.textContent = "加载失败，点击重试";
    } finally {
      loadingMore = false;
      loadMoreBtn.disabled = false;
      updateFooter();
    }
  }

  loadMoreBtn.addEventListener("click", loadMoreNews);

  panelEl.addEventListener("scroll", () => {
    if (
      !loadingMore &&
      !reachedEnd &&
      panelEl.scrollTop + panelEl.clientHeight >= panelEl.scrollHeight - 40
    ) {
      loadMoreNews();
    }
  });

  // ---------- 关联股票名称/涨跌幅异步补全 ----------
  async function hydrateStockTags(items) {
    if (stockLookupInFlight) return;
    const now = Date.now();
    const { snapshot } = getState();

    // 先从现有快照里免费复用（零网络开销）
    for (const q of [...(snapshot?.indexes || []), ...(snapshot?.watch || [])]) {
      if (q?.secid) stockInfoCache.set(q.secid, { name: q.name, pct: q.pct, ts: now });
    }

    const need = [];
    for (const n of items.slice(0, 30)) {
      for (const s of n.stocks || []) {
        if (!s.secid || s.isBoard) continue;
        const cached = stockInfoCache.get(s.secid);
        if (!cached || now - cached.ts > QUOTE_CACHE_TTL) {
          if (!need.includes(s.secid)) need.push(s.secid);
        }
      }
      if (need.length >= 25) break;
    }
    if (!need.length) return;

    stockLookupInFlight = true;
    try {
      let rows = [];
      try {
        rows = await fetchQuotesBatch(need);
      } catch {
        rows = await fetchTxQuotes(need).catch(() => []);
      }
      const ts = Date.now();
      for (const r of rows) {
        stockInfoCache.set(r.secid, { name: r.name, pct: r.pct, ts });
      }
      // 对于接口没返回的标记短时占位，避免死循环请求
      for (const s of need) {
        if (!stockInfoCache.has(s)) stockInfoCache.set(s, { name: "", pct: null, ts });
      }
      renderListOnly();
    } finally {
      stockLookupInFlight = false;
    }
  }

  function mergedNews() {
    const { snapshot } = getState();
    const base = snapshot?.news || [];
    if (!olderNews.length) return base;
    const seen = new Set(base.map((n) => n.id));
    return [...base, ...olderNews.filter((n) => !seen.has(n.id))];
  }

  function updateFooter() {
    if (reachedEnd) {
      loadMoreBtn.classList.add("hidden");
      endEl.classList.remove("hidden");
    } else {
      loadMoreBtn.classList.remove("hidden");
      if (!loadingMore) loadMoreBtn.textContent = "加载更早快讯";
      endEl.classList.add("hidden");
    }
  }

  function renderNewsItem(n) {
    const imp = n.color > 0;
    const expanded = expandedIds.has(n.id);
    const isFresh = freshFlashIds.has(n.id);

    const stocks = (n.stocks || [])
      .map((s) => {
        const info = stockInfoCache.get(s.secid);
        const label = info?.name || s.code;
        const pctHtml =
          info && info.pct != null
            ? ` <i class="${info.pct > 0 ? "up" : info.pct < 0 ? "down" : "flat"}">${fmtPct(info.pct)}</i>`
            : "";
        return `<span class="stock-tag" data-secid="${escapeHtml(s.secid)}" data-name="${escapeHtml(label)}" title="点击看分时">${escapeHtml(label)}${pctHtml}<button class="stock-tag-add" data-secid="${escapeHtml(s.secid)}" data-name="${escapeHtml(label)}" title="加入自选">＋</button></span>`;
      })
      .join("");

    return `<div class="news-item${imp ? " imp" : ""}${expanded ? " expanded" : ""}${isFresh ? " new" : ""}" data-id="${escapeHtml(n.id)}">
      <div class="news-meta">
        <span>${escapeHtml(fmtTime(n.showTime))}</span>
        ${imp ? '<span class="imp-tag">★ 重要</span>' : ""}
        <span>评论 ${n.comments || 0}</span>
      </div>
      <div class="news-title">${escapeHtml(n.title)}</div>
      ${n.summary ? `<div class="news-summary">${escapeHtml(n.summary)}</div>` : ""}
      ${stocks ? `<div class="news-stocks">${stocks}</div>` : ""}
      ${n.url ? `<div class="news-foot"><a class="news-link" data-url="${escapeHtml(n.url)}">阅读全文 ↗</a></div>` : ""}
    </div>`;
  }

  function filteredItems() {
    const { watch } = getState();
    const watchSet = new Set(watch?.secids || []);
    return mergedNews().filter((n) => matchNewsFilter(n, filter, { watchSet, keyword }));
  }

  function renderListOnly() {
    const items = filteredItems();
    if (!items.length) {
      listEl.innerHTML = `<div class="empty-tip">${
        keyword ? "未搜索到匹配快讯" : filter === "watch" ? "暂无自选股相关快讯" : "暂无快讯"
      }</div>`;
    } else {
      listEl.innerHTML = items.map(renderNewsItem).join("");
    }
    updateFooter();
  }

  function render() {
    const all = mergedNews();
    if (!initializedSeen) {
      all.forEach((n) => knownIds.add(n.id));
      initializedSeen = true;
    } else {
      let newlyAdded = 0;
      freshFlashIds.clear();
      for (const n of all) {
        if (!knownIds.has(n.id)) {
          knownIds.add(n.id);
          freshFlashIds.add(n.id);
          newlyAdded++;
        }
      }
      if (newlyAdded > 0 && panelEl.scrollTop > 40) {
        badgeEl.innerHTML = `<button type="button">⬆ 有 ${newlyAdded} 条新快讯</button>`;
        badgeEl.classList.remove("hidden");
        badgeEl.querySelector("button").onclick = () => {
          panelEl.scrollTop = 0;
          badgeEl.classList.add("hidden");
        };
      }
    }

    renderListOnly();
    hydrateStockTags(filteredItems());
  }

  return { render };
}
