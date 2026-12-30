// 高清 Canvas 趋势图引擎：Retina DPR 适配 + 分时/成交量 + 多日折线/蜡烛K线 + Hover 十字准线
import { fetchTrend, fetchKline } from "../lib/sources/em-quotes.js";
import { fetchTxTrend, fetchTxKline } from "../lib/sources/tx-quotes.js";
import { fmtPrice, fmtPct, fmtVol, priceDecimals } from "../lib/utils.js";

const RANGE_DAYS = { "7d": 10, "1m": 40, "6m": 200 };
const RANGE_LABELS = { "1d": "分时", "7d": "近7日", "1m": "近1月", "6m": "近半年" };

export function createChartController({ drawerEl, nameEl, infoEl, canvasEl, modeToggleEl, onClose }) {
  let secid = null;
  let name = "";
  let range = "1d";
  let klineMode = "line"; // line | candle
  let currentData = null; // { kind: 'trend'|'kline', data, label }
  let hoverIdx = -1;
  let loadSeq = 0;

  function isBossMode() {
    return document.documentElement.dataset.boss === "1";
  }

  function palette() {
    if (isBossMode()) {
      return {
        up: "#9aa5b5",
        down: "#687385",
        avg: "#808b9c",
        grid: "#1e2430",
        axis: "#788296",
        cross: "rgba(180,190,210,0.45)",
        fillUp: "rgba(154,165,181,0.16)",
        fillDown: "rgba(104,115,133,0.16)",
        volUp: "rgba(154,165,181,0.4)",
        volDown: "rgba(104,115,133,0.4)",
      };
    }
    return {
      up: "#e05252",
      down: "#2db673",
      avg: "#e8a33c",
      grid: "#232b3a",
      axis: "#8a93a6",
      cross: "rgba(232,163,60,0.55)",
      fillUp: "rgba(224,82,82,0.24)",
      fillDown: "rgba(45,182,115,0.24)",
      volUp: "rgba(224,82,82,0.5)",
      volDown: "rgba(45,182,115,0.5)",
    };
  }

  /** 按设备像素比调整 Canvas 物理分辨率，确保 Retina 屏锐利 */
  function setupCanvas() {
    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    const rect = canvasEl.getBoundingClientRect();
    const cssW = Math.max(280, Math.round(rect.width || 340));
    const cssH = 168;
    const targetW = Math.round(cssW * dpr);
    const targetH = Math.round(cssH * dpr);
    if (canvasEl.width !== targetW || canvasEl.height !== targetH) {
      canvasEl.width = targetW;
      canvasEl.height = targetH;
    }
    const ctx = canvasEl.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { ctx, W: cssW, H: cssH };
  }

  function renderDefaultInfo() {
    if (!currentData?.data?.points?.length) {
      infoEl.textContent = "";
      return;
    }
    const pts = currentData.data.points;
    const last = pts[pts.length - 1];
    const dec = priceDecimals(last.price ?? last.close, secid);
    if (currentData.kind === "trend") {
      const pre = currentData.data.preClose || last.price;
      const pct = pre ? ((last.price - pre) / pre) * 100 : 0;
      infoEl.textContent = `${last.time}  现 ${fmtPrice(last.price, dec)} (${fmtPct(pct)})  均 ${fmtPrice(last.avg, dec)}`;
    } else {
      const first = pts[0];
      const chgPct = first.close ? ((last.close - first.close) / first.close) * 100 : 0;
      infoEl.textContent = `${first.date} ~ ${last.date}  区间 ${fmtPct(chgPct)}`;
    }
  }

  function renderHoverInfo(idx) {
    const pts = currentData?.data?.points;
    if (!pts || idx < 0 || idx >= pts.length) {
      renderDefaultInfo();
      return;
    }
    const p = pts[idx];
    const dec = priceDecimals(p.price ?? p.close, secid);
    if (currentData.kind === "trend") {
      const pre = currentData.data.preClose || p.price;
      const pct = pre ? ((p.price - pre) / pre) * 100 : 0;
      const volText = p.vol > 0 ? `  量 ${fmtVol(p.vol)}` : "";
      infoEl.textContent = `${p.time}  价 ${fmtPrice(p.price, dec)} (${fmtPct(pct)})  均 ${fmtPrice(p.avg, dec)}${volText}`;
    } else {
      const volText = p.vol > 0 ? `  量 ${fmtVol(p.vol)}` : "";
      infoEl.textContent = `${p.date}  开 ${fmtPrice(p.open, dec)} 高 ${fmtPrice(p.high, dec)} 低 ${fmtPrice(p.low, dec)} 收 ${fmtPrice(p.close, dec)} (${fmtPct(p.pct)})${volText}`;
    }
  }

  function drawMessage(text) {
    const { ctx, W, H } = setupCanvas();
    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = palette().axis;
    ctx.font = "12px -apple-system, sans-serif";
    ctx.textAlign = "center";
    ctx.fillText(text, W / 2, H / 2);
    ctx.textAlign = "left";
  }

  function redraw() {
    if (!currentData) return;
    if (currentData.kind === "trend") {
      drawTrend(currentData.data);
    } else {
      drawKline(currentData.data);
    }
  }

  function drawTrend(data) {
    const { ctx, W, H } = setupCanvas();
    ctx.clearRect(0, 0, W, H);
    const pts = data?.points;
    if (!pts || !pts.length) {
      drawMessage("暂无分时数据");
      return;
    }
    const c = palette();
    const hasVol = pts.some((p) => p.vol > 0);
    const padL = 44, padR = 6, padT = 8, padB = 14;
    const priceH = hasVol ? Math.round((H - padT - padB) * 0.72) : H - padT - padB;
    const volTop = padT + priceH + 6;
    const volH = Math.max(0, H - padB - volTop);

    const pre = data.preClose || pts[0].price;
    const prices = pts.map((p) => p.price);
    const min = Math.min(...prices, pre);
    const max = Math.max(...prices, pre);
    const rangeVal = max - min || 1;
    const dec = priceDecimals(pre, secid);

    const x = (i) => padL + (i / Math.max(1, pts.length - 1)) * (W - padL - padR);
    const y = (v) => padT + (1 - (v - min) / rangeVal) * priceH;

    // 水平参考网格 + 左轴刻度
    ctx.strokeStyle = c.grid;
    ctx.lineWidth = 1;
    ctx.fillStyle = c.axis;
    ctx.font = "10px -apple-system, sans-serif";
    for (let g = 0; g <= 3; g++) {
      const v = min + (rangeVal * g) / 3;
      const yy = Math.round(y(v)) + 0.5;
      ctx.beginPath();
      ctx.moveTo(padL, yy);
      ctx.lineTo(W - padR, yy);
      ctx.stroke();
      ctx.fillText(fmtPrice(v, dec), 2, yy + 3);
    }

    // 昨收虚线
    const preY = Math.round(y(pre)) + 0.5;
    ctx.strokeStyle = c.axis;
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.moveTo(padL, preY);
    ctx.lineTo(W - padR, preY);
    ctx.stroke();
    ctx.setLineDash([]);

    // 价格主色与渐变填充
    const isUp = pts[pts.length - 1].price >= pre;
    const lineColor = isUp ? c.up : c.down;
    const grad = ctx.createLinearGradient(0, padT, 0, padT + priceH);
    grad.addColorStop(0, isUp ? c.fillUp : c.fillDown);
    grad.addColorStop(1, "rgba(0,0,0,0)");
    ctx.beginPath();
    pts.forEach((p, i) => (i === 0 ? ctx.moveTo(x(i), y(p.price)) : ctx.lineTo(x(i), y(p.price))));
    ctx.lineTo(x(pts.length - 1), padT + priceH);
    ctx.lineTo(x(0), padT + priceH);
    ctx.closePath();
    ctx.fillStyle = grad;
    ctx.fill();

    // 价格线
    ctx.strokeStyle = lineColor;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    pts.forEach((p, i) => (i === 0 ? ctx.moveTo(x(i), y(p.price)) : ctx.lineTo(x(i), y(p.price))));
    ctx.stroke();

    // 均价线
    if (pts.some((p) => p.avg > 0)) {
      ctx.strokeStyle = c.avg;
      ctx.lineWidth = 1;
      ctx.beginPath();
      pts.forEach((p, i) => (i === 0 ? ctx.moveTo(x(i), y(p.avg)) : ctx.lineTo(x(i), y(p.avg))));
      ctx.stroke();
    }

    // 成交量柱
    if (hasVol && volH > 8) {
      const maxVol = Math.max(...pts.map((p) => p.vol), 1);
      const barW = Math.max(1, (W - padL - padR) / pts.length - 0.5);
      pts.forEach((p, i) => {
        const prevPrice = i > 0 ? pts[i - 1].price : pre;
        const h = (p.vol / maxVol) * volH;
        ctx.fillStyle = p.price >= prevPrice ? c.volUp : c.volDown;
        ctx.fillRect(x(i) - barW / 2, volTop + volH - h, barW, h);
      });
    }

    // 底部首尾时刻
    ctx.fillStyle = c.axis;
    ctx.font = "9px -apple-system, sans-serif";
    ctx.fillText(pts[0].time, padL, H - 2);
    const endLabel = pts[pts.length - 1].time;
    ctx.fillText(endLabel, W - padR - ctx.measureText(endLabel).width, H - 2);

    // 十字准线
    if (hoverIdx >= 0 && hoverIdx < pts.length) {
      const hx = Math.round(x(hoverIdx)) + 0.5;
      const hy = Math.round(y(pts[hoverIdx].price)) + 0.5;
      drawCrosshair(ctx, hx, hy, padL, padT, W - padR, H - padB, c.cross, lineColor);
    }
  }

  function drawKline(data) {
    const { ctx, W, H } = setupCanvas();
    ctx.clearRect(0, 0, W, H);
    const pts = data?.points;
    if (!pts || pts.length < 2) {
      drawMessage("暂无区间行情数据");
      return;
    }
    const c = palette();
    const hasVol = pts.some((p) => p.vol > 0);
    const padL = 44, padR = 6, padT = 8, padB = 14;
    const priceH = hasVol ? Math.round((H - padT - padB) * 0.72) : H - padT - padB;
    const volTop = padT + priceH + 6;
    const volH = Math.max(0, H - padB - volTop);

    const useCandle = klineMode === "candle" && pts.some((p) => p.high > 0 && p.low > 0);
    const lows = useCandle ? pts.map((p) => p.low || p.close) : pts.map((p) => p.close);
    const highs = useCandle ? pts.map((p) => p.high || p.close) : pts.map((p) => p.close);
    const min = Math.min(...lows);
    const max = Math.max(...highs);
    const rangeVal = max - min || 1;
    const dec = priceDecimals(pts[pts.length - 1].close, secid);

    const step = (W - padL - padR) / Math.max(1, pts.length - 1);
    const x = (i) => padL + i * step;
    const y = (v) => padT + (1 - (v - min) / rangeVal) * priceH;

    // 网格
    ctx.strokeStyle = c.grid;
    ctx.lineWidth = 1;
    ctx.fillStyle = c.axis;
    ctx.font = "10px -apple-system, sans-serif";
    for (let g = 0; g <= 3; g++) {
      const v = min + (rangeVal * g) / 3;
      const yy = Math.round(y(v)) + 0.5;
      ctx.beginPath();
      ctx.moveTo(padL, yy);
      ctx.lineTo(W - padR, yy);
      ctx.stroke();
      ctx.fillText(fmtPrice(v, dec), 2, yy + 3);
    }

    const isUpPeriod = pts[pts.length - 1].close >= pts[0].close;
    const periodColor = isUpPeriod ? c.up : c.down;

    if (useCandle) {
      const candleW = Math.max(2, Math.min(8, step * 0.65));
      pts.forEach((p, i) => {
        const cx = x(i);
        const up = p.close >= p.open;
        const col = up ? c.up : c.down;
        ctx.strokeStyle = col;
        ctx.fillStyle = col;
        ctx.lineWidth = 1;
        // 影线
        ctx.beginPath();
        ctx.moveTo(cx, y(p.high));
        ctx.lineTo(cx, y(p.low));
        ctx.stroke();
        // 实体
        const top = y(Math.max(p.open, p.close));
        const bot = y(Math.min(p.open, p.close));
        ctx.fillRect(cx - candleW / 2, top, candleW, Math.max(1.5, bot - top));
      });
    } else {
      const grad = ctx.createLinearGradient(0, padT, 0, padT + priceH);
      grad.addColorStop(0, isUpPeriod ? c.fillUp : c.fillDown);
      grad.addColorStop(1, "rgba(0,0,0,0)");
      ctx.beginPath();
      pts.forEach((p, i) => (i === 0 ? ctx.moveTo(x(i), y(p.close)) : ctx.lineTo(x(i), y(p.close))));
      ctx.lineTo(x(pts.length - 1), padT + priceH);
      ctx.lineTo(x(0), padT + priceH);
      ctx.closePath();
      ctx.fillStyle = grad;
      ctx.fill();

      ctx.strokeStyle = periodColor;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      pts.forEach((p, i) => (i === 0 ? ctx.moveTo(x(i), y(p.close)) : ctx.lineTo(x(i), y(p.close))));
      ctx.stroke();
    }

    // 成交量柱
    if (hasVol && volH > 8) {
      const maxVol = Math.max(...pts.map((p) => p.vol), 1);
      const barW = Math.max(1.5, Math.min(7, step * 0.65));
      pts.forEach((p, i) => {
        const up = p.close >= (p.open || (i > 0 ? pts[i - 1].close : p.close));
        const h = (p.vol / maxVol) * volH;
        ctx.fillStyle = up ? c.volUp : c.volDown;
        ctx.fillRect(x(i) - barW / 2, volTop + volH - h, barW, h);
      });
    }

    // 首尾日期
    ctx.fillStyle = c.axis;
    ctx.font = "9px -apple-system, sans-serif";
    ctx.fillText(pts[0].date, padL, H - 2);
    const endDate = pts[pts.length - 1].date;
    ctx.fillText(endDate, W - padR - ctx.measureText(endDate).width, H - 2);

    // 十字准线
    if (hoverIdx >= 0 && hoverIdx < pts.length) {
      const hx = Math.round(x(hoverIdx)) + 0.5;
      const hy = Math.round(y(pts[hoverIdx].close)) + 0.5;
      const dotColor = useCandle ? (pts[hoverIdx].close >= pts[hoverIdx].open ? c.up : c.down) : periodColor;
      drawCrosshair(ctx, hx, hy, padL, padT, W - padR, H - padB, c.cross, dotColor);
    }
  }

  function drawCrosshair(ctx, hx, hy, left, top, right, bottom, lineColor, dotColor) {
    ctx.strokeStyle = lineColor;
    ctx.lineWidth = 1;
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.moveTo(hx, top);
    ctx.lineTo(hx, bottom);
    ctx.moveTo(left, hy);
    ctx.lineTo(right, hy);
    ctx.stroke();
    ctx.setLineDash([]);

    ctx.fillStyle = dotColor;
    ctx.beginPath();
    ctx.arc(hx, hy, 3, 0, Math.PI * 2);
    ctx.fill();
  }

  async function load() {
    if (!secid) return;
    const seq = ++loadSeq;
    hoverIdx = -1;
    modeToggleEl.classList.toggle("hidden", range === "1d");
    drawMessage("加载中…");
    infoEl.textContent = "";

    try {
      if (range === "1d") {
        let data = null;
        try {
          data = await fetchTrend(secid);
        } catch {
          data = await fetchTxTrend(secid);
        }
        if (!data) data = await fetchTxTrend(secid);
        if (seq !== loadSeq) return;
        currentData = { kind: "trend", data, label: RANGE_LABELS[range] };
      } else {
        const days = RANGE_DAYS[range] || 10;
        let data = null;
        try {
          data = await fetchKline(secid, days);
        } catch {
          data = await fetchTxKline(secid, days);
        }
        if (!data) data = await fetchTxKline(secid, days);
        if (seq !== loadSeq) return;
        currentData = { kind: "kline", data, label: RANGE_LABELS[range] };
      }
      renderDefaultInfo();
      redraw();
    } catch {
      if (seq !== loadSeq) return;
      currentData = null;
      drawMessage("数据加载失败");
    }
  }

  // Hover 十字准线事件
  canvasEl.addEventListener("mousemove", (e) => {
    const pts = currentData?.data?.points;
    if (!pts || !pts.length) return;
    const rect = canvasEl.getBoundingClientRect();
    const padL = 44, padR = 6;
    const relX = e.clientX - rect.left - padL;
    const usableW = Math.max(1, rect.width - padL - padR);
    const ratio = Math.max(0, Math.min(1, relX / usableW));
    const idx = Math.round(ratio * (pts.length - 1));
    if (idx !== hoverIdx) {
      hoverIdx = idx;
      renderHoverInfo(idx);
      redraw();
    }
  });

  canvasEl.addEventListener("mouseleave", () => {
    if (hoverIdx !== -1) {
      hoverIdx = -1;
      renderDefaultInfo();
      redraw();
    }
  });

  // 窗口/侧边栏缩放自适应重绘
  window.addEventListener("resize", () => {
    if (!drawerEl.classList.contains("hidden") && currentData) redraw();
  });

  // 绑定周期切换
  drawerEl.querySelectorAll(".seg-btn[data-range]").forEach((btn) => {
    btn.addEventListener("click", () => {
      drawerEl.querySelectorAll(".seg-btn[data-range]").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      range = btn.dataset.range;
      load();
    });
  });

  // 绑定折线 / K线切换
  modeToggleEl.addEventListener("click", () => {
    klineMode = klineMode === "line" ? "candle" : "line";
    modeToggleEl.textContent = klineMode === "line" ? "K线" : "折线";
    redraw();
  });

  // 绑定关闭
  drawerEl.querySelector("#trend-close")?.addEventListener("click", close);

  function open(targetSecid, targetName) {
    secid = targetSecid;
    name = targetName || targetSecid;
    nameEl.textContent = name;
    drawerEl.classList.remove("hidden");
    // 无论抽屉是否已打开，都立即重拉当前标的（修复切换标的图表不刷新的 Bug）
    load();
  }

  function close() {
    drawerEl.classList.add("hidden");
    secid = null;
    currentData = null;
    hoverIdx = -1;
    onClose?.();
  }

  return {
    open,
    close,
    redraw,
    isOpen: () => Boolean(secid && !drawerEl.classList.contains("hidden")),
  };
}
