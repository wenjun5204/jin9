// 设置抽屉视图：Badge 绑定、自定义顶部指数、预警与通知中心、摸鱼模式、配置 JSON 导入导出
import { PRESET_INDEXES } from "../lib/sources/em-quotes.js";
import { DEFAULT_INDEX_SECIDS, buildExportBundle } from "../lib/storage.js";
import { escapeHtml } from "../lib/utils.js";

export function createSettingsView({
  getState,
  onUpdateSettings,
  onSaveAlerts,
  onImportConfig,
  onTestNotify,
}) {
  const drawerEl = document.querySelector("#settings-drawer");
  const badgeSelectEl = document.querySelector("#set-badge-select");
  const bossCheckEl = document.querySelector("#set-boss-mode");
  const indexGridEl = document.querySelector("#set-index-grid");
  const notifyPriceEl = document.querySelector("#set-notify-price");
  const notifyImpEl = document.querySelector("#set-notify-imp");
  const notifyWatchEl = document.querySelector("#set-notify-watch");
  const notifyKwEl = document.querySelector("#set-notify-kw");
  const notifyCalEl = document.querySelector("#set-notify-cal");
  const keywordsInputEl = document.querySelector("#set-news-keywords");
  const activeAlertsEl = document.querySelector("#set-active-alerts");
  const importFileEl = document.querySelector("#set-import-file");
  const statusEl = document.querySelector("#set-status-msg");

  function flashStatus(msg) {
    statusEl.textContent = msg;
    statusEl.classList.remove("hidden");
    setTimeout(() => statusEl.classList.add("hidden"), 2500);
  }

  function open() {
    render();
    drawerEl.classList.remove("hidden");
  }

  function close() {
    drawerEl.classList.add("hidden");
  }

  drawerEl.querySelector("#settings-close").addEventListener("click", close);

  // Badge 绑定变更
  badgeSelectEl.addEventListener("change", () => {
    onUpdateSettings({ badgeSecid: badgeSelectEl.value });
  });

  // 摸鱼模式
  bossCheckEl.addEventListener("change", () => {
    onUpdateSettings({ bossMode: bossCheckEl.checked });
  });

  // 通知开关
  const bindToggle = (el, key) => {
    el.addEventListener("change", () => onUpdateSettings({ [key]: el.checked }));
  };
  bindToggle(notifyPriceEl, "notifyPriceAlert");
  bindToggle(notifyImpEl, "notifyImportantNews");
  bindToggle(notifyWatchEl, "notifyWatchNews");
  bindToggle(notifyKwEl, "notifyKeywordNews");
  bindToggle(notifyCalEl, "notifyCalendar");

  // 关键词保存
  drawerEl.querySelector("#set-save-keywords").addEventListener("click", async () => {
    const raw = keywordsInputEl.value;
    const kws = [
      ...new Set(
        raw
          .split(/[,，、\s]+/)
          .map((s) => s.trim())
          .filter(Boolean)
      ),
    ];
    const alerts = { ...getState().alerts, newsKeywords: kws };
    await onSaveAlerts(alerts);
    flashStatus(`已保存 ${kws.length} 个快讯关键词`);
  });

  // 指数勾选变更
  indexGridEl.addEventListener("change", () => {
    const checked = [...indexGridEl.querySelectorAll("input[type=checkbox]:checked")].map((i) => i.value);
    if (!checked.length) {
      flashStatus("至少保留 1 个顶部指数");
      render();
      return;
    }
    onUpdateSettings({ enabledIndexes: checked });
  });

  // 恢复默认指数
  drawerEl.querySelector("#set-reset-indexes").addEventListener("click", () => {
    onUpdateSettings({ enabledIndexes: [...DEFAULT_INDEX_SECIDS], indexOrder: [] });
    flashStatus("已恢复默认 8 个指数");
  });

  // 测试通知
  drawerEl.querySelector("#set-test-notify").addEventListener("click", async () => {
    await onTestNotify();
    flashStatus("已发送测试通知");
  });

  // 删除单条预警/日历提醒
  activeAlertsEl.addEventListener("click", async (e) => {
    const delPrice = e.target.closest(".del-price-rule");
    if (delPrice) {
      const secid = delPrice.dataset.secid;
      const alerts = getState().alerts;
      const nextRules = { ...(alerts.priceRules || {}) };
      delete nextRules[secid];
      await onSaveAlerts({ ...alerts, priceRules: nextRules });
      render();
      return;
    }
    const delCal = e.target.closest(".del-cal-rem");
    if (delCal) {
      const id = delCal.dataset.id;
      const alerts = getState().alerts;
      const nextCal = (alerts.calReminders || []).filter((r) => r.id !== id);
      await onSaveAlerts({ ...alerts, calReminders: nextCal });
      render();
    }
  });

  // 导出配置 JSON
  drawerEl.querySelector("#set-export-btn").addEventListener("click", () => {
    const { watch, settings, alerts, holdings } = getState();
    const bundle = buildExportBundle({ watchlist: watch, settings, alerts, holdings });
    const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `jin9-config-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    flashStatus("配置已导出");
  });

  // 导入配置 JSON
  drawerEl.querySelector("#set-import-btn").addEventListener("click", () => {
    importFileEl.value = "";
    importFileEl.click();
  });

  importFileEl.addEventListener("change", async () => {
    const file = importFileEl.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      await onImportConfig(text);
      flashStatus("配置导入成功");
      render();
    } catch (err) {
      flashStatus(`导入失败: ${err?.message || err}`);
    }
  });

  function render() {
    const { settings, watch, alerts, snapshot } = getState();

    // 1) Badge 绑定下拉
    const enabledSet = new Set(settings.enabledIndexes || DEFAULT_INDEX_SECIDS);
    const options = [
      `<option value="">关闭角标</option>`,
      ...PRESET_INDEXES.filter((i) => enabledSet.has(i.secid)).map(
        (i) => `<option value="${escapeHtml(i.secid)}">[指数] ${escapeHtml(i.name)}</option>`
      ),
      ...(watch?.secids || []).map((s) => {
        const nm =
          watch.names?.[s] ||
          (snapshot?.watch || []).find((q) => q.secid === s)?.name ||
          s;
        return `<option value="${escapeHtml(s)}">[自选] ${escapeHtml(nm)}</option>`;
      }),
    ];
    badgeSelectEl.innerHTML = options.join("");
    badgeSelectEl.value = settings.badgeSecid || "";

    // 2) 开关回显
    bossCheckEl.checked = Boolean(settings.bossMode);
    notifyPriceEl.checked = Boolean(settings.notifyPriceAlert);
    notifyImpEl.checked = Boolean(settings.notifyImportantNews);
    notifyWatchEl.checked = Boolean(settings.notifyWatchNews);
    notifyKwEl.checked = Boolean(settings.notifyKeywordNews);
    notifyCalEl.checked = Boolean(settings.notifyCalendar);
    keywordsInputEl.value = (alerts?.newsKeywords || []).join(", ");

    // 3) 指数卡片管理网格
    indexGridEl.innerHTML = PRESET_INDEXES.map(
      (idx) => `<label class="idx-chip">
        <input type="checkbox" value="${escapeHtml(idx.secid)}" ${enabledSet.has(idx.secid) ? "checked" : ""} />
        <span>${escapeHtml(idx.name)}</span>
      </label>`
    ).join("");

    // 4) 已配置预警列表
    const ruleEntries = Object.entries(alerts?.priceRules || {});
    const calEntries = alerts?.calReminders || [];
    const bits = [];
    for (const [secid, r] of ruleEntries) {
      const nm =
        watch?.names?.[secid] ||
        (snapshot?.watch || []).find((q) => q.secid === secid)?.name ||
        secid;
      const conds = [
        r.above ? `≥${r.above}` : "",
        r.below ? `≤${r.below}` : "",
        r.pctMove ? `±${r.pctMove}%` : "",
      ]
        .filter(Boolean)
        .join(" / ");
      bits.push(`<div class="alert-item">
        <span>${escapeHtml(nm)}：${escapeHtml(conds)}</span>
        <button class="mini-del del-price-rule" data-secid="${escapeHtml(secid)}">移除</button>
      </div>`);
    }
    for (const c of calEntries) {
      bits.push(`<div class="alert-item">
        <span>📅 ${escapeHtml(c.date)} ${escapeHtml(c.time)} ${escapeHtml(c.name)}</span>
        <button class="mini-del del-cal-rem" data-id="${escapeHtml(c.id)}">移除</button>
      </div>`);
    }
    activeAlertsEl.innerHTML = bits.length
      ? bits.join("")
      : '<div class="set-hint">暂无价格预警或日历提醒（可在行情行/日历行点 🔔 添加）</div>';
  }

  return {
    open,
    close,
    render,
    isOpen: () => !drawerEl.classList.contains("hidden"),
  };
}
