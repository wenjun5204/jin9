// 财经日历 Tab 视图：昨/今/明 + 自定义日期选择 + 地区/核心度过滤 + 打新 + 倒计时提醒订阅 + 关联快讯
import { fetchCalendarDay, matchCalRegion } from "../lib/sources/em-calendar.js";
import { escapeHtml, fmtTime, fmtAmount, fmtDateISO } from "../lib/utils.js";

const CAL_TAIL_RE =
  /(?:发表讲话|发表声明|讲话|答记者问|问答环节|主持一场活动[^，。]*|举行例行新闻发布会|举行新闻发布会|新闻发布会|发布会|公布利率决议|议息会议|利率决议|公布财报|财报|会议纪要|介绍当前外交政策相关议题)[，。]*$/;
const CAL_ROLE_RE = /(?:总统|主席|行长|总裁|管委|执委|首席经济学家|发言人|外长|财长)/;

function calKeywords(name) {
  const raw = String(name || "");
  const out = new Set();
  const entity = raw.replace(CAL_TAIL_RE, "").trim();
  if (entity.length >= 2 && entity !== raw) out.add(entity);
  const m = raw.match(CAL_ROLE_RE);
  if (m) {
    const person = raw.slice(raw.indexOf(m[0]) + m[0].length).replace(CAL_TAIL_RE, "").trim();
    if (person.length >= 2) out.add(person);
  }
  return [...out];
}

function fmtCalValue(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return String(v);
  if (Math.abs(n) >= 1e6) return fmtAmount(n);
  return String(v);
}

export function createCalendarView({ getState, onToggleReminder }) {
  const panelEl = document.querySelector("#panel-calendar");
  const listEl = document.querySelector("#calendar-list");
  const ipoBlockEl = document.querySelector("#ipo-block");
  const ipoCountEl = document.querySelector("#ipo-count");
  const ipoListEl = document.querySelector("#ipo-list");
  const datePickerEl = document.querySelector("#cal-date-picker");
  const regionSelectEl = document.querySelector("#cal-region-select");

  let selectedDate = fmtDateISO(new Date()); // YYYY-MM-DD
  let quickMode = "today"; // yesterday | today | tomorrow | custom
  let calFilter = "all"; // all | data | event
  let calRegion = "all"; // all | core | cn | us
  const calCache = new Map();
  const expandedIds = new Set();

  datePickerEl.value = selectedDate;

  function offsetDate(delta) {
    const d = new Date();
    d.setDate(d.getDate() + delta);
    return fmtDateISO(d);
  }

  // 快捷日期切换
  panelEl.querySelectorAll(".seg-btn[data-caldate]").forEach((btn) => {
    btn.addEventListener("click", () => {
      panelEl.querySelectorAll(".seg-btn[data-caldate]").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      quickMode = btn.dataset.caldate;
      selectedDate =
        quickMode === "yesterday" ? offsetDate(-1) : quickMode === "tomorrow" ? offsetDate(1) : offsetDate(0);
      datePickerEl.value = selectedDate;
      load();
    });
  });

  // 自定义日期选择器
  datePickerEl.addEventListener("change", () => {
    if (!datePickerEl.value) return;
    selectedDate = datePickerEl.value;
    quickMode = "custom";
    panelEl.querySelectorAll(".seg-btn[data-caldate]").forEach((b) => b.classList.remove("active"));
    load();
  });

  // 类型过滤
  panelEl.querySelectorAll(".seg-btn[data-calfilter]").forEach((btn) => {
    btn.addEventListener("click", () => {
      panelEl.querySelectorAll(".seg-btn[data-calfilter]").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      calFilter = btn.dataset.calfilter;
      render();
    });
  });

  // 地区/核心过滤
  regionSelectEl.addEventListener("change", () => {
    calRegion = regionSelectEl.value;
    render();
  });

  // 列表交互：外跳 / 订阅倒计时提醒 / 展开详情
  listEl.addEventListener("click", async (e) => {
    const bell = e.target.closest(".cal-bell");
    if (bell) {
      e.stopPropagation();
      const id = bell.dataset.id;
      const day = calCache.get(selectedDate);
      const item = [...(day?.econ || []), ...(day?.events || [])].find((x) => x.id === id);
      if (item) {
        await onToggleReminder({
          id: item.id,
          date: item.date || selectedDate,
          time: item.time,
          country: item.country,
          name: item.name,
          kind: item.kind,
        });
      }
      return;
    }
    const link = e.target.closest(".cal-rel, .cal-search");
    if (link) {
      e.stopPropagation();
      if (link.dataset.url) chrome.tabs.create({ url: link.dataset.url });
      return;
    }
    const row = e.target.closest(".cal-event");
    if (row) {
      const id = row.dataset.id;
      if (expandedIds.has(id)) {
        expandedIds.delete(id);
        row.classList.remove("expanded");
      } else {
        expandedIds.add(id);
        row.classList.add("expanded");
      }
    }
  });

  function findRelatedNews(name) {
    const kws = calKeywords(name);
    const news = getState().snapshot?.news || [];
    if (!kws.length || !news.length) return [];
    return news.filter((n) => kws.some((k) => (n.title || "").includes(k))).slice(0, 3);
  }

  function renderIpoRow(r) {
    const price = r.price != null ? `${fmtCalValue(r.price)}元` : "发行价待定";
    const pe =
      r.pe != null
        ? r.industryPe != null
          ? `PE ${r.pe} / 行业 ${r.industryPe}`
          : `PE ${r.pe}`
        : "";
    const cap = r.topCap != null ? `顶格需配 ${Math.round(Number(r.topCap))}万` : "";
    const sub = [`申购 ${r.applyCode || "--"}`, r.market, cap].filter(Boolean).join(" · ");
    return `<div class="ipo-row">
      <div class="ipo-main">
        <div class="ipo-name">${escapeHtml(r.name)}</div>
        <div class="ipo-sub">${escapeHtml(sub)}</div>
      </div>
      <div class="cal-values">
        <div class="ipo-price">${escapeHtml(price)}</div>
        ${pe ? `<div class="ipo-pe">${escapeHtml(pe)}</div>` : ""}
      </div>
    </div>`;
  }

  function renderCalDetail(r) {
    const bits = [];
    if (r.content) bits.push(escapeHtml(r.content));
    const related = findRelatedNews(r.name);
    if (related.length) {
      bits.push(
        '<div class="cal-rel-head">相关快讯</div>' +
          related
            .map(
              (n) =>
                `<div class="cal-rel" data-url="${escapeHtml(n.url || "")}"><span class="cal-rel-time">${escapeHtml(fmtTime(n.showTime))}</span>${escapeHtml(n.title)}</div>`
            )
            .join("")
      );
    }
    const searchUrl = `https://so.eastmoney.com/news/s?keyword=${encodeURIComponent(r.name)}`;
    bits.push(`<a class="cal-search" data-url="${escapeHtml(searchUrl)}">搜索相关新闻 ↗</a>`);
    return `<div class="cal-summary">${bits.join("")}</div>`;
  }

  function renderCalRow(r, reminderSet) {
    const country = r.country ? `<span class="cal-country">${escapeHtml(r.country)}</span>` : "";
    const impDot = r.important ? '<span class="cal-imp" title="高关注宏观事件">★</span>' : "";
    const canRemind = r.time && r.time !== "--:--" && !r.published;
    const reminded = reminderSet.has(r.id);
    const bellBtn = canRemind
      ? `<button class="cal-bell${reminded ? " active" : ""}" data-id="${escapeHtml(r.id)}" title="${reminded ? "取消倒计时提醒" : "提前5分钟桌面提醒"}">${reminded ? "🔔" : "🔕"}</button>`
      : "";

    if (r.kind === "econ") {
      const val = r.published ? fmtCalValue(r.value) : "待公布";
      return `<div class="cal-row${r.important ? " imp" : ""}">
        <span class="cal-time">${escapeHtml(r.time)}</span>
        ${country}
        <div class="cal-main"><div class="cal-name">${impDot}${escapeHtml(r.name)}</div></div>
        <div class="cal-values">
          <div class="cal-val${r.published ? " pub" : ""}">${escapeHtml(val)}</div>
          <div class="cal-pre">前值 ${r.pre != null ? escapeHtml(fmtCalValue(r.pre)) : "--"}</div>
        </div>
        ${bellBtn}
      </div>`;
    }

    const expanded = expandedIds.has(r.id);
    if (r.kind === "data") {
      return `<div class="cal-row cal-event${r.important ? " imp" : ""}${expanded ? " expanded" : ""}" data-id="${escapeHtml(r.id)}">
        <span class="cal-time">${escapeHtml(r.time)}</span>
        ${country}
        <div class="cal-main">
          <div class="cal-name">${impDot}${escapeHtml(r.name)}</div>
          ${renderCalDetail(r)}
        </div>
        <div class="cal-values"><div class="cal-val tag">预告</div><span class="cal-chev">▸</span></div>
        ${bellBtn}
      </div>`;
    }
    return `<div class="cal-row cal-event${r.important ? " imp" : ""}${expanded ? " expanded" : ""}" data-id="${escapeHtml(r.id)}">
      <span class="cal-time">${escapeHtml(r.time)}</span>
      ${country}
      <div class="cal-main">
        <div class="cal-name">${impDot}${escapeHtml(r.name)}</div>
        ${renderCalDetail(r)}
      </div>
      <div class="cal-values"><span class="cal-chev">▸</span></div>
      ${bellBtn}
    </div>`;
  }

  async function load() {
    const key = selectedDate;
    const cached = calCache.get(key);
    const fresh = cached && Date.now() - cached.ts < 10 * 60 * 1000;
    if (!fresh) {
      listEl.innerHTML = '<div class="cal-empty">加载中…</div>';
      try {
        const day = await fetchCalendarDay(key);
        calCache.set(key, { ...day, ts: Date.now() });
      } catch (err) {
        listEl.innerHTML = `<div class="cal-empty">日历加载失败: ${escapeHtml(err?.message || err)}</div>`;
        return;
      }
    }
    render();
  }

  function render() {
    const day = calCache.get(selectedDate);
    if (!day) return;

    const reminders = getState().alerts?.calReminders || [];
    const reminderSet = new Set(reminders.map((r) => r.id));

    const econRows = calFilter === "event" ? [] : day.econ.filter((r) => matchCalRegion(r, calRegion));
    const evtRows = day.events
      .filter((e) =>
        calFilter === "data" ? e.kind === "data" : calFilter === "event" ? e.kind === "event" : true
      )
      .filter((e) => matchCalRegion(e, calRegion));

    const rows = [...econRows, ...evtRows].sort((a, b) => {
      const na = a.time === "--:--" ? 1 : 0;
      const nb = b.time === "--:--" ? 1 : 0;
      if (na !== nb) return na - nb;
      return a.time < b.time ? -1 : a.time > b.time ? 1 : 0;
    });

    const label =
      quickMode === "yesterday"
        ? "昨日"
        : quickMode === "today"
        ? "今日"
        : quickMode === "tomorrow"
        ? "明日"
        : selectedDate;

    // 打新
    const ipo = day.ipo || [];
    if (calFilter !== "event" && ipo.length) {
      ipoBlockEl.classList.remove("hidden");
      ipoCountEl.textContent = `${label}可申购 ${ipo.length} 只`;
      ipoListEl.innerHTML = ipo.map(renderIpoRow).join("");
    } else {
      ipoBlockEl.classList.add("hidden");
    }

    if (!rows.length) {
      listEl.innerHTML = `<div class="cal-empty">${escapeHtml(day.failed || "当前筛选下暂无财经日历条目")}</div>`;
      return;
    }

    const pubCount = econRows.filter((e) => e.published).length;
    const countLine = `<div class="cal-count">${escapeHtml(label)} · 带值数据 ${econRows.length} 条（已公布 ${pubCount}）· 事件/预告 ${evtRows.length} 条</div>`;
    listEl.innerHTML = countLine + rows.map((r) => renderCalRow(r, reminderSet)).join("");
  }

  return { load, render };
}
