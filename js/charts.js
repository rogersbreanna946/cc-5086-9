/*!
 * 极简 Canvas 图表（零依赖）：折线 / 分组柱 / 堆叠柱 / 水平条。
 * 所有函数按 canvas 当前 clientWidth/Height 自适应并处理 devicePixelRatio。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Charts = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const COLORS = {
    grid: 'rgba(148,163,184,0.14)',
    axis: 'rgba(148,163,184,0.55)',
    text: '#9aa7b8',
    textStrong: '#dbe4ee',
  };

  function setup(canvas) {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = canvas.clientWidth || canvas.parentElement.clientWidth || 320;
    const h = canvas.clientHeight || canvas.parentElement.clientHeight || 200;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    return { ctx, w, h };
  }

  function niceBounds(min, max, pad) {
    if (!isFinite(min) || !isFinite(max)) { min = 0; max = 1; }
    if (min === max) { min -= 1; max += 1; }
    const p = (max - min) * (pad == null ? 0.08 : pad);
    return { min: min - p, max: max + p };
  }

  function drawAxes(ctx, m, W, H, b, xTicks, yTicks, opts) {
    opts = opts || {};
    ctx.font = '10px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.textBaseline = 'middle';
    // 横向网格 + Y 刻度
    for (let i = 0; i <= yTicks; i++) {
      const y = m.t + (H - m.t - m.b) * (1 - i / yTicks);
      const val = b.min + (b.max - b.min) * (i / yTicks);
      ctx.strokeStyle = COLORS.grid;
      ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(m.l, y); ctx.lineTo(W - m.r, y); ctx.stroke();
      ctx.fillStyle = COLORS.text;
      ctx.textAlign = 'right';
      ctx.fillText(opts.yFmt ? opts.yFmt(val) : String(Math.round(val * 100) / 100), m.l - 6, y);
    }
    // X 刻度
    if (xTicks && xTicks.labels) {
      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';
      const n = xTicks.labels.length;
      const maxIdx = Math.max(1, n - 1);
      for (let i = 0; i < n; i++) {
        if (n > 12 && i % Math.ceil(n / 8) !== 0 && i !== n - 1) continue;
        const x = m.l + (W - m.l - m.r) * (i / maxIdx);
        ctx.fillStyle = COLORS.text;
        ctx.fillText(String(xTicks.labels[i]), x, H - m.b + 6);
      }
    }
    ctx.strokeStyle = COLORS.axis;
    ctx.beginPath();
    ctx.moveTo(m.l, m.t); ctx.lineTo(m.l, H - m.b); ctx.lineTo(W - m.r, H - m.b);
    ctx.stroke();
    if (opts.yLabel) {
      ctx.save();
      ctx.translate(12, m.t + (H - m.t - m.b) / 2);
      ctx.rotate(-Math.PI / 2);
      ctx.fillStyle = COLORS.text;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.font = '10px system-ui, sans-serif';
      ctx.fillText(opts.yLabel, 0, 0);
      ctx.restore();
    }
  }

  /**
   * 折线图
   * series: [{ name, color, points: [{x,y}] 或 [y...], dashed, area }]
   * opts: { xLabels:[], yMin,yMax, yFmt, yLabel, legend:true, markers, h }
   */
  function lineChart(canvas, series, opts) {
    opts = opts || {};
    const { ctx, w: W, h: H } = setup(canvas);
    const m = { l: opts.marginL != null ? opts.marginL : 46, r: 14, t: opts.title ? 22 : 10, b: 26 };
    let allY = [];
    let xCount = 0;
    const norm = series.map(s => {
      const pts = (s.points || []).map((p, i) => (Array.isArray(p) ? { x: p[0], y: p[1] } : { x: p.x != null ? p.x : i, y: p.y }));
      xCount = Math.max(xCount, pts.length);
      allY = allY.concat(pts.map(p => p.y));
      return { s, pts };
    });
    let b;
    if (opts.yMin != null && opts.yMax != null) b = { min: opts.yMin, max: opts.yMax };
    else b = niceBounds(Math.min.apply(null, allY.concat([0])), Math.max.apply(null, allY.concat([1])), 0.1);
    const xMin = opts.xMin != null ? opts.xMin : 0;
    const xMax = opts.xMax != null ? opts.xMax : Math.max(1, xCount - 1);
    const X = x => m.l + (W - m.l - m.r) * ((x - xMin) / Math.max(1e-9, xMax - xMin));
    const Y = y => m.t + (H - m.t - m.b) * (1 - (y - b.min) / (b.max - b.min));

    if (opts.title) {
      ctx.fillStyle = COLORS.textStrong;
      ctx.font = '600 12px system-ui, sans-serif';
      ctx.textAlign = 'left'; ctx.textBaseline = 'top';
      ctx.fillText(opts.title, m.l, 4);
    }
    drawAxes(ctx, m, W, H, b, { labels: opts.xLabels }, opts.yTicks || 4, opts);

    // 竖向事件标记（如换位圈）
    if (opts.vLines) {
      for (const vl of opts.vLines) {
        const x = X(vl.x);
        ctx.strokeStyle = vl.color || 'rgba(251,191,36,0.8)';
        ctx.lineWidth = 1.4;
        ctx.setLineDash([5, 4]);
        ctx.beginPath(); ctx.moveTo(x, m.t); ctx.lineTo(x, H - m.b); ctx.stroke();
        ctx.setLineDash([]);
        if (vl.label) {
          ctx.fillStyle = vl.color || '#fbbf24';
          ctx.font = '600 10px system-ui, sans-serif';
          ctx.textAlign = 'center'; ctx.textBaseline = 'top';
          ctx.fillText(vl.label, x, m.t + 2);
        }
      }
    }

    for (const { s, pts } of norm) {
      if (!pts.length) continue;
      if (s.area) {
        ctx.beginPath();
        pts.forEach((p, i) => { const x = X(p.x), y = Y(p.y); i ? ctx.lineTo(x, y) : ctx.moveTo(x, y); });
        ctx.lineTo(X(pts[pts.length - 1].x), Y(b.min));
        ctx.lineTo(X(pts[0].x), Y(b.min));
        ctx.closePath();
        ctx.fillStyle = s.color + '22';
        ctx.fill();
      }
      ctx.beginPath();
      pts.forEach((p, i) => { const x = X(p.x), y = Y(p.y); i ? ctx.lineTo(x, y) : ctx.moveTo(x, y); });
      ctx.strokeStyle = s.color;
      ctx.lineWidth = s.width || 2;
      ctx.setLineDash(s.dashed ? [5, 4] : []);
      ctx.lineJoin = 'round'; ctx.lineCap = 'round';
      ctx.stroke();
      ctx.setLineDash([]);
      if (opts.markers) {
        for (const p of pts) {
          ctx.beginPath(); ctx.arc(X(p.x), Y(p.y), 2.6, 0, Math.PI * 2);
          ctx.fillStyle = s.color; ctx.fill();
        }
      }
      const last = pts[pts.length - 1];
      if (opts.endLabels) {
        ctx.fillStyle = s.color;
        ctx.font = '600 10px ui-monospace, monospace';
        ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
        ctx.fillText(opts.endFmt ? opts.endFmt(last.y) : String(Math.round(last.y * 100) / 100), X(last.x) + 5, Y(last.y));
      }
    }
    if (opts.legend !== false) drawLegend(ctx, W, m, series, opts.legendPos);
  }

  function drawLegend(ctx, W, m, series, pos) {
    ctx.font = '10px system-ui, sans-serif';
    let x = m.l;
    const y = pos === 'bottom' ? 0 : 0;
    ctx.textBaseline = 'middle';
    const items = series.filter(s => s.name);
    if (!items.length) return;
    // 顶部右侧图例
    let totalW = 0;
    const widths = items.map(s => { const w = ctx.measureText(s.name).width + 22; totalW += w + 10; return w; });
    let lx = W - m.r - totalW + 10;
    if (lx < m.l) lx = m.l;
    const ly = 12;
    items.forEach((s, i) => {
      ctx.fillStyle = s.color;
      ctx.fillRect(lx, ly - 4, 12, 3);
      ctx.fillStyle = COLORS.textStrong;
      ctx.textAlign = 'left';
      ctx.fillText(s.name, lx + 16, ly);
      lx += widths[i] + 10;
    });
  }

  /**
   * 分组柱状图：groups: [{ label, bars: [{name,value,color}] }]
   * 每个 group 内多根柱。
   */
  function groupedBar(canvas, groups, opts) {
    opts = opts || {};
    const { ctx, w: W, h: H } = setup(canvas);
    const m = { l: opts.marginL != null ? opts.marginL : 46, r: 14, t: opts.title ? 24 : 12, b: 34 };
    const vals = [];
    groups.forEach(g => g.bars.forEach(b => vals.push(b.value)));
    const b = niceBounds(0, Math.max.apply(null, vals.concat([1])), 0.12);
    const Y = y => m.t + (H - m.t - m.b) * (1 - (y - b.min) / (b.max - b.min));
    if (opts.title) {
      ctx.fillStyle = COLORS.textStrong; ctx.font = '600 12px system-ui';
      ctx.textAlign = 'left'; ctx.textBaseline = 'top'; ctx.fillText(opts.title, m.l, 4);
    }
    drawAxes(ctx, m, W, H, b, { labels: groups.map(g => g.label) }, opts.yTicks || 4, opts);

    const gw = (W - m.l - m.r) / Math.max(1, groups.length);
    const barGap = 3;
    groups.forEach((g, gi) => {
      const n = g.bars.length;
      const inner = gw * 0.62;
      const bw = Math.max(4, (inner - (n - 1) * barGap) / n);
      const x0 = m.l + gw * gi + (gw - inner) / 2;
      g.bars.forEach((bar, bi) => {
        const x = x0 + bi * (bw + barGap);
        const y = Y(bar.value);
        ctx.fillStyle = bar.color || '#4da3ff';
        ctx.beginPath();
        const rr = Math.min(3, bw / 2);
        ctx.roundRect ? ctx.roundRect(x, y, bw, Math.max(0, Y(b.min) - y), [rr, rr, 0, 0]) : ctx.rect(x, y, bw, Y(b.min) - y);
        ctx.fill();
        if (opts.valueLabels) {
          ctx.fillStyle = COLORS.textStrong; ctx.font = '9px ui-monospace';
          ctx.textAlign = 'center'; ctx.textBaseline = 'bottom';
          ctx.fillText(opts.valueFmt ? opts.valueFmt(bar.value) : String(Math.round(bar.value * 100) / 100), x + bw / 2, y - 2);
        }
      });
    });
    if (opts.legend !== false) drawLegend(ctx, W, m, (opts.legendSeries || []).map(s => ({ name: s.name, color: s.color })));
  }

  /**
   * 堆叠柱：groups: [{ label, segments: [{value,color,name}] }]
   */
  function stackedBar(canvas, groups, opts) {
    opts = opts || {};
    const { ctx, w: W, h: H } = setup(canvas);
    const m = { l: opts.marginL != null ? opts.marginL : 46, r: 14, t: opts.title ? 24 : 12, b: 34 };
    const totals = groups.map(g => g.segments.reduce((a, s) => a + s.value, 0));
    const b = niceBounds(0, Math.max.apply(null, totals.concat([1])), 0.1);
    const Y = y => m.t + (H - m.t - m.b) * (1 - (y - b.min) / (b.max - b.min));
    if (opts.title) {
      ctx.fillStyle = COLORS.textStrong; ctx.font = '600 12px system-ui';
      ctx.textAlign = 'left'; ctx.textBaseline = 'top'; ctx.fillText(opts.title, m.l, 4);
    }
    drawAxes(ctx, m, W, H, b, { labels: groups.map(g => g.label) }, opts.yTicks || 4, opts);
    const gw = (W - m.l - m.r) / Math.max(1, groups.length);
    const bw = Math.min(34, gw * 0.5);
    groups.forEach((g, gi) => {
      const x = m.l + gw * gi + (gw - bw) / 2;
      let acc = 0;
      g.segments.forEach(seg => {
        const yTop = Y(acc + seg.value);
        const yBot = Y(acc);
        ctx.fillStyle = seg.color;
        ctx.fillRect(x, yTop, bw, Math.max(0, yBot - yTop));
        acc += seg.value;
      });
      if (opts.totalLabels) {
        ctx.fillStyle = COLORS.textStrong; ctx.font = '9px ui-monospace';
        ctx.textAlign = 'center'; ctx.textBaseline = 'bottom';
        ctx.fillText(opts.valueFmt ? opts.valueFmt(totals[gi]) : String(Math.round(totals[gi] * 100) / 100), x + bw / 2, Y(totals[gi]) - 2);
      }
    });
    if (opts.legend !== false && opts.legendSeries) drawLegend(ctx, W, m, opts.legendSeries);
  }

  /** 水平条形（用于负荷占比等） */
  function hBars(canvas, rows, opts) {
    opts = opts || {};
    const { ctx, w: W, h: H } = setup(canvas);
    const m = { l: opts.marginL != null ? opts.marginL : 92, r: 46, t: 8, b: 8 };
    const max = Math.max.apply(null, rows.map(r => r.value).concat([1]));
    const rh = (H - m.t - m.b) / rows.length;
    ctx.font = '10px system-ui';
    rows.forEach((r, i) => {
      const y = m.t + i * rh + rh * 0.18;
      const bh = rh * 0.64;
      ctx.fillStyle = 'rgba(148,163,184,0.12)';
      ctx.fillRect(m.l, y, W - m.l - m.r, bh);
      const wv = (W - m.l - m.r) * (r.value / max);
      ctx.fillStyle = r.color || '#4da3ff';
      ctx.beginPath();
      if (ctx.roundRect) { ctx.roundRect(m.l, y, wv, bh, 3); ctx.fill(); } else ctx.fillRect(m.l, y, wv, bh);
      ctx.fillStyle = COLORS.text; ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
      ctx.fillText(r.label, m.l - 6, y + bh / 2);
      ctx.fillStyle = COLORS.textStrong; ctx.textAlign = 'left';
      ctx.fillText(opts.fmt ? opts.fmt(r.value) : String(Math.round(r.value * 100) / 100), m.l + wv + 6, y + bh / 2);
    });
  }

  return { lineChart, groupedBar, stackedBar, hBars, setup };
});
