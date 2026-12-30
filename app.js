// 前端主协调器：状态同步（chrome.storage.onChanged）、Tab 路由、SidePanel 切换、摸鱼模式与各视图装配
import { DEFAULT_SETTINGS, DEFAULT_ALERTS, DEFAULT_WATCHLIST, STORAGE_KEYS } from "./lib/storage.js";
import { createChartController } from "./ui/chart.js";
import { createQuotesView } from "./ui/quotes-view.js";
import { createSectorsView } from "./ui/sectors-view.js";
import { createNewsView } from "./ui/news-view.js";
import { createCalendarView } from "./ui/calendar-view.js";
import { createSettingsView } from "./ui/settings-view.js";

const $ = (sel) => document.querySelector(sel);

const state = {
  snapshot: null,
  settings: { ...DEFAULT_SETTINGS },
  watch: { ...DEFAULT_WATCHLIST },
  alerts: { ...DEFAULT_ALERTS },
  holdings: {},
};

let activeTab = "quotes";

// ---------- 图表控制器 ----------
const chart = createChartController({
  drawerEl: $("#trend-drawer"),
  nameEl: $("#trend-name"),
  infoEl: $("#trend-info"),
  canvasEl: $("#trend-canvas"),
  modeToggleEl: $("#trend-mode-btn"),
});

// ---------- 视图模块 ----------
function switchTab(tabName) {
  activeTab = tabName;
  document.querySelectorAll(".tab").forEach((b) =>
    b.classList.toggle("active", b.dataset.tab === tabName)
  );
  document.querySelectorAll(".panel").forEach((p) =>
    p.classList.toggle("hidden", p.id !== `panel-${tabName}`)
  );
  if (tabName === "calendar") calendarView.load();
  render();
}

function openTrendInQuotes(secid, name) {
  if (activeTab !== "quotes") switchTab("quotes");
  chart.open(secid, name);
}

const quotesView = createQuotesView({
  getState: () => state,
  onOpenTrend: (secid, name) => chart.open(secid, name),
  onSaveIndexOrder: async (indexOrder) => {
    await updateSettings({ indexOrder });
  },
  onAddWatch: async (secid, name) => {
    const res = await chrome.runtime.sendMessage({ type: "ADD_WATCH", secid, name });
    if (res?.ok && res.watch) state.watch = res.watch;
    render();
  },
  onRemoveWatch: async (secid) => {
    const res = await chrome.runtime.sendMessage({ type: "REMOVE_WATCH", secid });
    if (res?.ok && res.watch) state.watch = res.watch;
    render();
  },
  onReorderWatch: async (secids) => {
    const res = await chrome.runtime.sendMessage({ type: "REORDER_WATCH", secids });
    if (res?.ok && res.watch) state.watch = res.watch;
    render();
  },
  onSaveHolding: async (secid, holding) => {
    const next = { ...state.holdings };
    if (holding) next[secid] = holding;
    else delete next[secid];
    const res = await chrome.runtime.sendMessage({ type: "SAVE_HOLDINGS", holdings: next });
    if (res?.ok) state.holdings = res.holdings;
    render();
  },
  onSavePriceRule: async (secid, rule) => {
    const nextRules = { ...(state.alerts.priceRules || {}) };
    if (rule) nextRules[secid] = rule;
    else delete nextRules[secid];
    await saveAlerts({ ...state.alerts, priceRules: nextRules });
  },
});

const sectorsView = createSectorsView({
  getState: () => state,
  onOpenTrend: openTrendInQuotes,
  onAddWatch: async (secid, name) => {
    const res = await chrome.runtime.sendMessage({ type: "ADD_WATCH", secid, name });
    if (res?.ok && res.watch) state.watch = res.watch;
    render();
  },
});

const newsView = createNewsView({
  getState: () => state,
  onOpenTrend: openTrendInQuotes,
  onAddFromNews: async (secid, name) => {
    const res = await chrome.runtime.sendMessage({ type: "ADD_WATCH", secid, name });
    if (res?.ok && res.watch) state.watch = res.watch;
    switchTab("quotes");
  },
});

const calendarView = createCalendarView({
  getState: () => state,
  onToggleReminder: async (item) => {
    const list = [...(state.alerts.calReminders || [])];
    const idx = list.findIndex((r) => r.id === item.id);
    if (idx >= 0) list.splice(idx, 1);
    else list.push(item);
    await saveAlerts({ ...state.alerts, calReminders: list });
  },
});

const settingsView = createSettingsView({
  getState: () => state,
  onUpdateSettings: updateSettings,
  onSaveAlerts: saveAlerts,
  onImportConfig: async (jsonStr) => {
    const res = await chrome.runtime.sendMessage({ type: "IMPORT_CONFIG", bundle: jsonStr });
    if (!res?.ok) throw new Error(res?.error || "导入失败");
    await refreshNow();
  },
  onTestNotify: async () => {
    await chrome.runtime.sendMessage({ type: "TEST_NOTIFICATION" });
  },
});

// ---------- 状态修改与同步 ----------
async function updateSettings(patch) {
  const res = await chrome.runtime.sendMessage({ type: "SET_SETTINGS", settings: patch });
  if (res?.ok && res.settings) {
    state.settings = res.settings;
    applyThemeAndControls();
    render();
  }
}

async function saveAlerts(nextAlerts) {
  const res = await chrome.runtime.sendMessage({ type: "SAVE_ALERTS", alerts: nextAlerts });
  if (res?.ok && res.alerts) {
    state.alerts = res.alerts;
    render();
  }
}

function applyThemeAndControls() {
  const boss = Boolean(state.settings?.bossMode);
  document.documentElement.dataset.boss = boss ? "1" : "0";
  $("#boss-btn").classList.toggle("active", boss);
  $("#boss-btn").title = boss ? "退出摸鱼模式 (Ctrl/Cmd+Shift+B)" : "开启摸鱼/隐私模式 (Ctrl/Cmd+Shift+B)";

  // 刷新间隔下拉框回显（修复下次打开恢复 15s 的 Bug）
  const ms = String(state.settings?.refreshMs || 15000);
  const sel = $("#refresh-select");
  if ([...sel.options].some((o) => o.value === ms)) {
    sel.value = ms;
  }

  // 若图表已打开，按当前主题重绘配色
  if (chart.isOpen()) chart.redraw();
}

function showError(message) {
  $("#error-message").textContent = message;
  $("#error-banner").classList.remove("hidden");
}

function renderStatus() {
  const dot = $("#src-dot");
  const err = state.snapshot?.lastError;
  dot.className = "src-dot " + (err ? (err.includes("腾讯") ? "warn" : "err") : "ok");
  dot.title = err || "数据正常（东财）";
  if (err) showError(err);
  else $("#error-banner").classList.add("hidden");
}

function render() {
  renderStatus();
  if (activeTab === "quotes") quotesView.render();
  else if (activeTab === "sectors") sectorsView.render();
  else if (activeTab === "news") newsView.render();
  else if (activeTab === "calendar") calendarView.render();
  if (settingsView.isOpen()) settingsView.render();
}

// ---------- 初始化与顶栏事件 ----------
async function refreshNow() {
  const res = await chrome.runtime.sendMessage({ type: "REFRESH_NOW" });
  if (!res?.ok) throw new Error(res?.error || "刷新请求失败");
  if (res.snapshot) state.snapshot = res.snapshot;
  if (res.settings) state.settings = res.settings;
  if (res.watch) state.watch = res.watch;
  if (res.alerts) state.alerts = res.alerts;
  if (res.holdings) state.holdings = res.holdings;
  applyThemeAndControls();
  render();
}

function detectSidePanelMode() {
  // Chrome SidePanel 高度通常大于 Popup 上限 600px
  const isSide = window.innerHeight > 610 || window.location.search.includes("sidepanel=1");
  document.documentElement.classList.toggle("is-sidepanel", isSide);
  const btn = $("#sidepanel-btn");
  if (isSide || !chrome?.sidePanel?.open) {
    btn.classList.add("hidden");
  }
}

function bindTopbar() {
  document.querySelectorAll(".tab").forEach((btn) => {
    btn.addEventListener("click", () => switchTab(btn.dataset.tab));
  });

  $("#refresh-select").addEventListener("change", (e) => {
    const ms = Number(e.target.value);
    updateSettings({ refreshMs: ms, newsMs: ms });
  });

  $("#boss-btn").addEventListener("click", () => {
    updateSettings({ bossMode: !state.settings.bossMode });
  });

  $("#sidepanel-btn").addEventListener("click", async () => {
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (tab?.windowId != null) {
        await chrome.sidePanel.open({ windowId: tab.windowId });
        window.close();
      }
    } catch (err) {
      showError("无法打开侧边栏: " + (err?.message || err));
    }
  });

  $("#settings-btn").addEventListener("click", () => settingsView.open());

  $("#error-retry").addEventListener("click", async () => {
    const btn = $("#error-retry");
    btn.disabled = true;
    btn.textContent = "刷新中…";
    try {
      await refreshNow();
    } catch (e) {
      showError("刷新失败: " + (e?.message || e));
    } finally {
      btn.disabled = false;
      btn.textContent = "刷新重试";
    }
  });
}

/**
 * 监听 chrome.storage.onChanged：
 * - 修复原 SW c.postMessage 与 chrome.runtime.onMessage 不匹配的 Bug
 * - 统一驱动 Popup 与 SidePanel 实时同步快照、设置、自选、预警与持仓
 */
function bindStorageSync() {
  chrome.storage.onChanged.addListener((changes, areaName) => {
    let dirty = false;
    let themeDirty = false;

    if (areaName === "session" && changes[STORAGE_KEYS.SNAPSHOT]?.newValue) {
      state.snapshot = changes[STORAGE_KEYS.SNAPSHOT].newValue;
      dirty = true;
    }
    if ((areaName === "sync" || areaName === "local") && changes[STORAGE_KEYS.SETTINGS]?.newValue) {
      state.settings = { ...DEFAULT_SETTINGS, ...changes[STORAGE_KEYS.SETTINGS].newValue };
      dirty = true;
      themeDirty = true;
    }
    if ((areaName === "sync" || areaName === "local") && changes[STORAGE_KEYS.WATCH]?.newValue) {
      state.watch = changes[STORAGE_KEYS.WATCH].newValue;
      dirty = true;
    }
    if ((areaName === "sync" || areaName === "local") && changes[STORAGE_KEYS.ALERTS]?.newValue) {
      state.alerts = changes[STORAGE_KEYS.ALERTS].newValue;
      dirty = true;
    }
    if (areaName === "local" && changes[STORAGE_KEYS.HOLDINGS]?.newValue) {
      state.holdings = changes[STORAGE_KEYS.HOLDINGS].newValue;
      dirty = true;
    }

    if (themeDirty) applyThemeAndControls();
    if (dirty) render();
  });
}

async function init() {
  detectSidePanelMode();
  bindTopbar();
  bindStorageSync();
  await refreshNow();
}

init().catch((e) => {
  showError("初始化失败: " + (e?.message || e));
});
