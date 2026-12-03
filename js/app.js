/*!
 * 轮胎磨耗身份实验室 —— 图形界面控制器（原生 JS，零依赖）
 * 依赖：js/core.js (window.TireLab)、js/review.js (window.ReviewEngine)、js/charts.js (window.Charts)
 */
(function () {
  'use strict';
  const TL = window.TireLab;
  const Review = window.ReviewEngine;
  const Charts = window.Charts;
  const Forensics = window.Forensics || null;
  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));

  const SLOT_COLORS = { FL: '#38bdf8', FR: '#a78bfa', RL: '#34d399', RR: '#fbbf24' };
  const SLOT_SHORT = { FL: '左前', FR: '右前', RL: '左后', RR: '右后' };

  // ------------------------------------------------------------- 状态
  const sessions = {};                 // scenarioId -> 会话（各实验页共享同一局面）
  const mainSel = {};                  // scenarioId -> 选中 tireId
  const reviewResults = {};            // scenarioId -> Review.compare 结果（主台目标用）
  let activeScenario = 'mixed';
  let repView = 'identity';
  let reviewScenario = null;
  let reviewResult = null;
  let statusText = '待开始';
  let statusCls = '';

  const player = { timer: null, sid: null, pending: null, opts: null };

  function getSession(id) {
    if (!sessions[id]) {
      sessions[id] = TL.createSession(id);
      mainSel[id] = sessions[id].def.tires[0].id;
    }
    return sessions[id];
  }
  function mainSession() { return getSession(activeScenario); }
  function selectedMainId() { return mainSel[activeScenario] || mainSession().def.tires[0].id; }
  function setMainSelected(id) { mainSel[activeScenario] = id; renderAll(); }

  const fmt = (x, n) => (x == null || isNaN(x) ? '—' : Number(x).toFixed(n == null ? 1 : n));
  function workLabel(kj) {
    if (kj == null) return '—';
    return kj >= 1000 ? (kj / 1000).toFixed(1) + ' MJ' : Math.round(kj) + ' kJ';
  }
  function compoundPill(compound) {
    const c = TL.COMPOUNDS[compound];
    return `<span class="pill ${compound}">${c.name}</span>`;
  }
  function esc(s) {
    return String(s).replace(/[&<>"]/g, m => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[m]));
  }
  function logMsg(s, msg, kind) {
    s.log.push({ lap: s.lapNo, t: msg, kind: kind || 'info' });
    if (s.log.length > 200) s.log.shift();
  }
  function anchorView(p) {
    return {
      lap: p.lap, source: p.source, tempC: p.tempC, gripPct: p.gripPct,
      revPts: Number((p.lossReversible * 100).toFixed(2)),
      irrPts: Number((p.lossIrreversible * 100).toFixed(2)),
      revShare: p.revShare, irrShare: p.irrShare,
    };
  }

  // ------------------------------------------------------------- 播放循环
  function stopPlay() {
    if (player.timer) clearTimeout(player.timer);
    player.timer = null; player.sid = null; player.pending = null; player.opts = null;
  }
  function setStatus(text, cls) { statusText = text; statusCls = cls || ''; }

  function startInfinite() {
    const sid = activeScenario;
    const s = getSession(sid);
    if (player.timer) { stopPlay(); setStatus('已暂停', 'paused'); renderAll(); return; }
    stopPlay();
    player.sid = sid; player.pending = null; player.opts = null;
    setStatus('运行中（逐圈推进）…', 'running');
    const tick = () => {
      const cur = sessions[sid];
      if (cur.lapNo >= cur.def.maxLaps) {
        stopPlay(); setStatus('已到达胎组最大圈数 ' + cur.def.maxLaps + '，自动暂停'); renderAll(); return;
      }
      TL.runLap(cur, player.opts || {});
      renderAll();
      player.timer = setTimeout(tick, Number($('#speed-select').value));
    };
    tick();
    renderAll();
  }

  function runAnimated(sid, n, opts, doneText, allowOverMax) {
    stopPlay();
    const s = getSession(sid);
    player.sid = sid; player.pending = n; player.opts = opts || null;
    setStatus('运行中（' + n + ' 圈操作）…', 'running');
    const tick = () => {
      const cur = sessions[sid];
      if (!allowOverMax && cur.lapNo >= cur.def.maxLaps) { stopPlay(); setStatus('已到达最大圈数', 'paused'); renderAll(); return; }
      TL.runLap(cur, player.opts || null);
      if (player.pending != null) player.pending -= 1;
      renderAll();
      if (player.pending === 0) {
        stopPlay(); setStatus(doneText || '本次操作完成'); renderAll(); return;
      }
      player.timer = setTimeout(tick, Number($('#speed-select').value));
    };
    tick();
    renderAll();
  }

  // ------------------------------------------------------------- 标签页
  function switchTab(tabId) {
    $$('.tab').forEach(b => b.classList.toggle('active', b.dataset.tab === tabId));
    $$('.tab-panel').forEach(p => p.classList.toggle('active', p.id === 'tab-' + tabId));
    renderAll();
  }

  // ------------------------------------------------------------- 主台：控制状态
  function renderControl() {
    const s = mainSession();
    $('#scenario-select').value = activeScenario;
    $$('#line-select button').forEach(b => b.classList.toggle('active', b.dataset.line === s.lineId));
    $('#line-hint').textContent = TL.LINES[s.lineId].desc;
    $('#lap-now').textContent = s.lapNo;
    $('#lap-max').textContent = s.def.maxLaps;
    const rs = $('#run-status');
    rs.textContent = statusText;
    rs.className = statusCls;
    $('#btn-play').textContent = player.timer ? '⏸ 暂停运行' : '▶ 开始 / 继续试车';
  }

  // ------------------------------------------------------------- 车辆 SVG
  function renderCar(s) {
    const selected = selectedMainId();
    const summary = TL.loadHistorySummary(s);
    let wheels = '';
    const pos = {
      FL: { cx: 104, cy: 128 }, FR: { cx: 296, cy: 128 },
      RL: { cx: 104, cy: 432 }, RR: { cx: 296, cy: 432 },
    };
    for (const slot of TL.SLOTS) {
      const id = s.mount[slot];
      const t = s.tires[id];
      const c = TL.COMPOUNDS[t.compound];
      const p = pos[slot];
      const h = summary[id];
      const isSel = id === selected;
      wheels += `
        <g class="wheel-g ${isSel ? 'selected' : ''}" data-slot="${slot}">
          <text class="slot-tag" x="${p.cx}" y="${p.cy - 58}">${TL.SLOT_NAMES[slot]} ${slot}</text>
          <rect class="wheel-body" x="${p.cx - 23}" y="${p.cy - 48}" width="46" height="96" rx="13"
                fill="${c.color}" fill-opacity="0.82" stroke="${isSel ? '#e0f2fe' : '#0b0f16'}" stroke-width="${isSel ? 2.5 : 2}"/>
          <g stroke="rgba(11,15,22,0.55)" stroke-width="2">
            <line x1="${p.cx - 18}" y1="${p.cy - 26}" x2="${p.cx + 18}" y2="${p.cy - 26}"/>
            <line x1="${p.cx - 18}" y1="${p.cy - 8}" x2="${p.cx + 18}" y2="${p.cy - 8}"/>
            <line x1="${p.cx - 18}" y1="${p.cy + 10}" x2="${p.cx + 18}" y2="${p.cy + 10}"/>
            <line x1="${p.cx - 18}" y1="${p.cy + 28}" x2="${p.cx + 18}" y2="${p.cy + 28}"/>
          </g>
          <text class="wheel-label" x="${p.cx}" y="${p.cy - 2}">${esc(id)}</text>
          <text class="wheel-sub" x="${p.cx}" y="${p.cy + 16}">${Math.round(h.tempC)}°C</text>
          <text class="wheel-sub" x="${p.cx}" y="${p.cy + 62}" fill="${h.wearMm >= TL.PHYS.wearLimitMm ? '#f87171' : '#aebccf'}">${h.wearMm.toFixed(2)} mm</text>
        </g>`;
    }
    $('#car-diagram').innerHTML = `
      <svg viewBox="0 0 400 560" role="img" aria-label="车辆俯视与四轮轮胎身份">
        <rect class="car-body" x="130" y="44" width="140" height="472" rx="42"/>
        <path class="car-cabin" d="M152 196 Q200 176 248 196 L256 300 Q200 318 144 300 Z"/>
        <line x1="200" y1="184" x2="200" y2="312" stroke="#3b4c63" stroke-width="1.5"/>
        <rect x="150" y="330" width="100" height="26" rx="8" fill="#223044" stroke="#3b4c63" stroke-width="1.2"/>
        <text x="200" y="347" text-anchor="middle" font-size="11" fill="#7d8da1" font-family="system-ui">混合试车车</text>
        ${wheels}
      </svg>`;
    $('#compound-legend').innerHTML = Object.values(TL.COMPOUNDS).map(c =>
      `<span><i class="dot" style="background:${c.color}"></i>${c.name}（${c.desc}）</span>`).join('');
    $('#mount-tag').textContent = '挂载：' + TL.SLOTS.map(sl => sl + '→' + s.mount[sl]).join('  ');
  }

  // ------------------------------------------------------------- 台账表
  function renderTable(s) {
    const summary = TL.loadHistorySummary(s);
    const selected = selectedMainId();
    const tbody = $('#tire-table tbody');
    tbody.innerHTML = TL.SLOTS.map(slot => {
      const id = s.mount[slot];
      const t = s.tires[id];
      const h = summary[id];
      const wearCls = h.wearMm >= TL.PHYS.wearLimitMm ? 'wear-hot' : '';
      return `<tr data-id="${id}" class="${id === selected ? 'selected' : ''}">
        <td><span class="t-id">${esc(id)}</span><span class="t-label">${esc(t.label)}</span></td>
        <td>${compoundPill(t.compound)}</td>
        <td><span class="num">${TL.SLOT_NAMES[slot]}</span><span class="sub">${slot}</span></td>
        <td><span class="num">${h.sessionKm.toFixed(1)}</span><span class="sub">终身 ${h.ageKm.toFixed(0)} km</span></td>
        <td><span class="num">${h.sessionSlipWorkKj.toFixed(0)}</span><span class="sub">${(h.sessionSlipWorkKj / 1000).toFixed(1)} MJ</span></td>
        <td class="num ${wearCls}">${h.wearMm.toFixed(2)}</td>
        <td class="num">${Math.round(h.tempC)}</span><span class="sub">峰 ${h.tempMaxC}</span></td>
        <td><span class="num" style="color:${gripColor(h.currentGripPct)}">${h.currentGripPct}</span></td>
      </tr>`;
    }).join('');
    $$('#tire-table tbody tr').forEach(tr => tr.addEventListener('click', () => setMainSelected(tr.dataset.id)));
  }
  function gripColor(pct) { return pct >= 75 ? '#34d399' : pct >= 55 ? '#fbbf24' : '#f87171'; }

  // ------------------------------------------------------------- 选中胎详情
  function renderDetail(s) {
    const id = selectedMainId();
    const t = s.tires[id];
    const h = TL.loadHistorySummary(s)[id];
    const comp = TL.COMPOUNDS[t.compound];
    const hist = TL.tireLapHistory(s, id);
    $('#detail-tire-id').textContent = id + ' · ' + t.rfid;

    let revPts, irrPts, revShare, irrShare;
    const last = hist[hist.length - 1];
    if (last) {
      revPts = last.lossReversible * 100; irrPts = last.lossIrreversible * 100;
      revShare = last.revShare; irrShare = last.irrShare;
    } else {
      const d = TL.gripDecomp(comp, t.tempC, t.wearMm);
      revPts = d.lossReversible * 100; irrPts = d.lossIrreversible * 100;
      const tot = d.lossReversible + d.lossIrreversible || 1;
      revShare = d.lossReversible / tot; irrShare = d.lossIrreversible / tot;
    }
    const totPts = revPts + irrPts;
    const revW = totPts ? (revPts / totPts * 100) : 50;
    const irrW = totPts ? (irrPts / totPts * 100) : 50;

    $('#tire-detail').innerHTML = `
      <div class="metric"><div class="m-label">轮胎身份 / RFID</div><div class="m-value" style="font-size:13px">${esc(id)}</div><div class="sub">${esc(t.rfid)} · 当前 ${TL.SLOT_NAMES[h.mountedSlot]} ${h.mountedSlot}</div></div>
      <div class="metric"><div class="m-label">化合物 / 最佳温度</div><div class="m-value" style="color:${comp.color}">${comp.name}</div><div class="sub">Topt ${comp.tOptC}°C · 磨损率 ×${comp.wearRate}</div></div>
      <div class="metric"><div class="m-label">使用里程（随身份累计）</div><div class="m-value">${h.ageKm.toFixed(0)} <span class="m-unit">km 终身</span></div><div class="sub">本会话 +${h.sessionKm.toFixed(1)} km</div></div>
      <div class="metric"><div class="m-label">累计滑移功（随身份累计）</div><div class="m-value">${h.lifetimeSlipWorkMj.toFixed(1)} <span class="m-unit">MJ 终身</span></div><div class="sub">本会话 ${h.sessionSlipWorkKj.toFixed(0)} kJ</div></div>
      <div class="metric"><div class="m-label">永久磨损（不可逆）</div><div class="m-value" style="color:${h.wearMm >= TL.PHYS.wearLimitMm ? '#f87171' : '#e6edf3'}">${h.wearMm.toFixed(2)} <span class="m-unit">mm</span></div><div class="sub">本会话 +${h.sessionWearDeltaMm.toFixed(3)} mm / 限界 ${TL.PHYS.wearLimitMm} mm</div></div>
      <div class="metric"><div class="m-label">当前温度 / 峰值</div><div class="m-value">${Math.round(h.tempC)} <span class="m-unit">°C</span></div><div class="sub">圈峰值 ${h.tempMaxC}°C</div></div>
      <div class="metric"><div class="m-label">平均 / 峰值垂直载荷 Fz</div><div class="m-value" style="font-size:14px">${h.avgFzN.toFixed(0)} / ${h.maxFzN.toFixed(0)} <span class="m-unit">N</span></div><div class="sub">载荷冲量 ${h.fzImpulseKnS.toFixed(0)} kN·s</div></div>
      <div class="metric"><div class="m-label">当前抓地指数（传感读数）</div><div class="m-value" style="color:${gripColor(h.currentGripPct)}">${h.currentGripPct}</div><div class="sub">名义基准 ${(comp.gripBase * 100).toFixed(0)}</div></div>
      <div class="split-bar">
        <div class="sb-title"><span>最近一圈传感缺口分解（温度史裁决）</span><span>总缺口 ${totPts.toFixed(1)} 指数点</span></div>
        <div class="split-track">
          <i style="width:${revW}%;background:#22d3ee" title="可逆热衰减"></i>
          <i style="width:${irrW}%;background:#ff7a59" title="不可逆磨损"></i>
        </div>
        <div class="split-legend">
          <span><i class="dot" style="background:#22d3ee"></i> 可逆（热衰减，冷却恢复）<b style="color:#67e8f9"> ${revPts.toFixed(1)} pt · ${(revShare * 100).toFixed(0)}%</b></span>
          <span><i class="dot" style="background:#ff7a59"></i> 不可逆（永久磨损）<b style="color:#fdba74"> ${irrPts.toFixed(1)} pt · ${(irrShare * 100).toFixed(0)}%</b></span>
        </div>
      </div>`;

    // 逐圈滑移功负荷柱
    const cv = $('#chart-loadhist');
    if (hist.length) {
      Charts.groupedBar(cv, hist.map(r => ({
        label: 'L' + r.lap,
        bars: [{ name: '滑移功 kJ', value: r.slipWorkJ / 1000, color: comp.color }],
      })), {
        valueLabels: true, valueFmt: v => v.toFixed(0), yFmt: v => v.toFixed(0),
        legend: false, yTicks: 3,
      });
    } else {
      Charts.lineChart(cv, [], { legend: false });
    }
  }

  // ------------------------------------------------------------- 主图
  function lapAxis(s) {
    const n = Math.max(1, s.lapNo);
    return { xMin: 1, xMax: n, xLabels: Array.from({ length: s.lapNo }, (_, i) => 'L' + (i + 1)) };
  }

  function renderMainCharts(s) {
    const ids = Object.keys(s.tires);
    const axis = lapAxis(s);

    Charts.lineChart($('#chart-temp'), ids.map(id => {
      const t = s.tires[id];
      const sel = id === selectedMainId();
      return {
        name: id, color: TL.COMPOUNDS[t.compound].color,
        width: sel ? 3 : 1.6,
        points: TL.tireLapHistory(s, id).map(r => ({ x: r.lap, y: r.tempC })),
      };
    }), Object.assign({ yMin: 20, yMax: 130, yLabel: '°C', markers: false }, axis));

    const selId = selectedMainId();
    const hist = TL.tireLapHistory(s, selId);
    Charts.stackedBar($('#chart-decomp'), hist.map(r => ({
      label: 'L' + r.lap,
      segments: [
        { value: r.lossReversible, color: '#22d3ee', name: '可逆' },
        { value: r.lossIrreversible, color: '#ff7a59', name: '不可逆' },
      ],
    })), {
      yFmt: v => (v * 100).toFixed(0), yTicks: 4,
      legendSeries: [
        { name: '可逆损失（温度）', color: '#22d3ee' },
        { name: '不可逆损失（磨损）', color: '#ff7a59' },
      ],
    });

    const summary = TL.loadHistorySummary(s);
    Charts.groupedBar($('#chart-accum'), ids.map(id => ({
      label: id,
      bars: [
        { name: '使用里程 km', value: summary[id].sessionKm, color: '#4da3ff' },
        { name: '滑移功 MJ', value: summary[id].sessionSlipWorkKj / 1000, color: '#ffc857' },
      ],
    })), {
      valueLabels: true, valueFmt: v => v.toFixed(1), yFmt: v => v.toFixed(0), yTicks: 4,
      legendSeries: [
        { name: '使用里程 km', color: '#4da3ff' },
        { name: '累计滑移功 MJ', color: '#ffc857' },
      ],
    });
  }

  // ------------------------------------------------------------- 目标卡
  function renderObjective(s) {
    const res = reviewResults[activeScenario] || null;
    const obj = TL.objectiveStatus(s, res);
    $('#score-num').textContent = obj.score;
    $('#score-ring').style.setProperty('--score', obj.score);
    $('#obj-list').innerHTML = obj.reqs.map(r => `
      <li class="obj-item ${r.progress >= 0.999 ? 'done' : ''}">
        <div class="obj-item-top">
          <span class="obj-check">✓</span>
          <span class="obj-name">${r.name}</span>
          <span class="obj-val">${r.value}${r.unit ? ' ' + r.unit : ''} / ${r.target}${r.unit ? ' ' + r.unit : ''}</span>
        </div>
        <div class="obj-bar"><i style="width:${(r.progress * 100).toFixed(0)}%"></i></div>
      </li>`).join('');
    const state = $('#obj-review-state');
    if (res && res.pass) { state.textContent = '复核：独立推导一致 ✓'; state.className = 'review-mini ok'; }
    else if (res) { state.textContent = '复核：存在偏差 ✗'; state.className = 'review-mini bad'; }
    else { state.textContent = '复核：未运行'; state.className = 'review-mini'; }
    $('#obj-situation').textContent = '得分 ' + obj.score + ' / 100 —— ' + obj.situation;
    $('#obj-explain').innerHTML = obj.explanations.map(e =>
      `<div class="ex-line"><b>${esc(e.tireId)}</b>（${e.compound} @${TL.SLOT_NAMES[e.slot]}）：${esc(e.sentence)}</div>`
    ).join('');
  }

  // ------------------------------------------------------------- 日志
  function renderLog(s) {
    const box = $('#event-log');
    box.innerHTML = s.log.slice(-80).map(l =>
      `<div class="log-line kind-${l.kind}"><span class="lap-tag">L${l.lap}</span><span>${esc(l.t)}</span></div>`).join('');
    box.scrollTop = box.scrollHeight;
  }

  // ------------------------------------------------------------- 实验一
  function renderHot() {
    const s = getSession('hot');
    $('#hot-steps').innerHTML = [
      ['载入局面', true], ['① 热胎换到后轴', !!s.flags.swapped], ['② 4 冷却圈', s.lapNo >= 4],
    ].map(([label, done]) => `<span class="step-chip ${done ? 'done' : ''}">${done ? '✓ ' : ''}${label}</span>`).join('');

    const adj = TL.adjudicateThermal(s, 'T-MH');
    const banner = $('#hot-verdict');
    if (s.lapNo > 0) {
      banner.className = 'verdict-banner ok';
      banner.classList.remove('hidden');
      banner.innerHTML = `<span class="v-icon">⚖️</span><div><b>${esc(adj.verdictZh)}</b>
        <span class="v-sub">温度回落 ${adj.tempDropC}°C；实测抓地回升 ${adj.observedRecoveryPts} 点，其中温度史解释可逆恢复 ${adj.thermalSwingPts} 点、同期新增永久磨损 ${adj.wearDriftPts} 点；可逆恢复比例 ${(adj.reversibleRecoveryRatio * 100).toFixed(0)}%。身份核对：${adj.identity.match ? '通过（RFID + 挂载轨迹一致）' : '未通过'}。</span></div>`;
    } else {
      banner.className = 'verdict-banner info';
      banner.classList.remove('hidden');
      banner.innerHTML = `<span class="v-icon">🌡️</span><div><b>局面已载入：</b>T-MH 109°C 热圈读数 vs T-MC 46°C，磨损仅差约 0.12 mm。
        <span class="v-sub">点击「① 将热胎换到后轴」再「② 跑 4 冷却圈」，或直接「一键完整演示」。</span></div>`;
    }

    const labels = ['换位前', ...Array.from({ length: s.lapNo }, (_, i) => 'L' + (i + 1))];
    Charts.lineChart($('#chart-hot-temp'), [
      { name: 'T-MH 热胎', color: '#ff5d5d', width: 2.6, markers: true, points: adj.series.map(p => ({ x: p.lap, y: p.tempC })) },
      { name: 'T-MC 磨损相近对照', color: '#94a3b8', dashed: true, width: 1.8, markers: true, points: TL.thermalSeries(s, 'T-MC').map(p => ({ x: p.lap, y: p.tempC })) },
    ], { xMin: 0, xMax: Math.max(1, s.lapNo), xLabels: labels, yMin: 20, yMax: 120, yLabel: '°C' });

    Charts.stackedBar($('#chart-hot-split'), adj.series.map(p => ({
      label: p.lap === 0 ? '换位前' : 'L' + p.lap,
      segments: [
        { value: p.lossReversible, color: '#22d3ee', name: '可逆' },
        { value: p.lossIrreversible, color: '#ff7a59', name: '不可逆' },
      ],
    })), {
      yFmt: v => (v * 100).toFixed(0), yTicks: 4,
      legendSeries: [{ name: '可逆损失（温度史）', color: '#22d3ee' }, { name: '不可逆损失（磨损）', color: '#ff7a59' }],
    });

    const idc = adj.identity;
    const ready = !!adj.ready;
    const hotA = ready ? adj.hotAnchor : anchorView(adj.series[0]);
    const coolA = ready ? adj.coolAnchor : anchorView(adj.series[adj.series.length - 1]);
    const verdictText = ready ? esc(adj.verdictZh) : '等待跑圈：执行换位并完成冷却圈后，此处由温度史给出裁决。';
    const adjudicationRows = ready ? `
        <div class="ev-row"><span class="k">裁决</span><span class="v" style="text-align:right;max-width:62%">${verdictText}</span></div>
        <div class="ev-row"><span class="k">热锚点</span><span class="v">${hotA.source === 'pre-run-sensor' ? '换位前传感' : 'L' + hotA.lap} · ${hotA.tempC}°C · 抓地 ${hotA.gripPct}</span></div>
        <div class="ev-row"><span class="k">热锚点分解</span><span class="v">可逆 ${hotA.revPts}pt（${(hotA.revShare * 100).toFixed(0)}%）/ 不可逆 ${hotA.irrPts}pt</span></div>
        <div class="ev-row"><span class="k">冷却锚点</span><span class="v">L${coolA.lap} · ${coolA.tempC}°C · 抓地 ${coolA.gripPct}</span></div>
        <div class="ev-row"><span class="k">冷却后分解</span><span class="v">可逆 ${coolA.revPts}pt（${(coolA.revShare * 100).toFixed(0)}%）/ 不可逆 ${coolA.irrPts}pt（${(coolA.irrShare * 100).toFixed(0)}%）</span></div>
        <div class="ev-row"><span class="k">温度回落 / 可逆恢复比例</span><span class="v">${adj.tempDropC}°C / ${(adj.reversibleRecoveryRatio * 100).toFixed(0)}%</span></div>
        <div class="ev-row"><span class="k">实测回升恒等式</span><span class="v">回升 ${adj.observedRecoveryPts}pt = 可逆摆动 ${adj.thermalSwingPts} − 新增磨损 ${adj.wearDriftPts}</span></div>
        <div class="ev-row"><span class="k">分解恒等校验</span><span class="v">${adj.decompositionIdentityOk ? '<span class="badge-ok">缺口=两项之和 ✓</span>' : '<span class="badge-bad">✗</span>'}</span></div>`
      : `
        <div class="ev-row"><span class="k">裁决状态</span><span class="v">${verdictText}</span></div>
        <div class="ev-row"><span class="k">当前热锚点（载入传感）</span><span class="v">${hotA.tempC}°C · 抓地 ${hotA.gripPct}% · 可逆 ${hotA.revPts}pt / 不可逆 ${hotA.irrPts}pt</span></div>
        <p class="muted" style="font-size:12px;margin:8px 0 0">先点「① 将热胎换到后轴」，再点「② 跑 4 冷却圈」；图表与裁决卡将逐圈更新。</p>`;
    $('#hot-evidence').innerHTML = `
      <div class="ev-card">
        <h3>① 轮胎身份核对</h3>
        <div class="ev-row"><span class="k">被测轮胎</span><span class="v">T-MH（${esc(s.tires['T-MH'].label)}）</span></div>
        <div class="ev-row"><span class="k">RFID</span><span class="v">${idc.rfid} ${idc.rfidOk ? '<span class="badge-ok">✓</span>' : '<span class="badge-bad">✗</span>'}</span></div>
        <div class="ev-row"><span class="k">遥测出现轮位</span><span class="v">${idc.slotsUsed.map(sl => TL.SLOT_NAMES[sl] + ' ' + sl).join('、') || '尚未产生遥测（0 圈）'}</span></div>
        <div class="ev-row"><span class="k">逐圈挂载轨迹</span><span class="v">${idc.traceOk ? '<span class="badge-ok">一致 ✓</span>' : '<span class="badge-bad">不一致 ✗</span>'}</span></div>
        <div class="ev-row"><span class="k">当前挂载</span><span class="v">${TL.SLOT_NAMES[idc.mountNow]} ${idc.mountNow}</span></div>
        <div class="ev-row"><span class="k">身份裁决</span><span class="v">${idc.match ? '<span class="badge-ok">读数身份 = 台账身份</span>' : '<span class="muted">等待遥测</span>'}</span></div>
      </div>
      <div class="ev-card">
        <h3>② 温度史裁决</h3>
        ${adjudicationRows}
      </div>
      <div class="ev-card">
        <h3>③ 为什么必须由温度史裁决</h3>
        <div class="ev-row"><span class="k">T-MH 初始磨损</span><span class="v">${s.baseline.tires['T-MH'].wearMm.toFixed(2)} mm（${s.baseline.tires['T-MH'].tempC}°C）</span></div>
        <div class="ev-row"><span class="k">T-MC 初始磨损</span><span class="v">${s.baseline.tires['T-MC'].wearMm.toFixed(2)} mm（${s.baseline.tires['T-MC'].tempC}°C）</span></div>
        <div class="ev-row"><span class="k">磨损差 / 温度差</span><span class="v">${Math.abs(s.baseline.tires['T-MH'].wearMm - s.baseline.tires['T-MC'].wearMm).toFixed(2)} mm / ${s.baseline.tires['T-MH'].tempC - s.baseline.tires['T-MC'].tempC}°C</span></div>
        <p class="muted" style="font-size:12px;margin:8px 0 0">两只胎永久磨损表现相近，但热胎读数的大缺口随温度回落而恢复（可逆）；冷却后仍残留的缺口才与磨损台账（不可逆）对应。</p>
      </div>`;
  }

  // ------------------------------------------------------------- 实验二
  function renderAsym() {
    const s = getSession('asym');
    const rep = TL.asymmetryReport(s);
    const banner = $('#asym-verdict');
    if (s.lapNo > 0) {
      banner.className = 'verdict-banner ' + (rep.identityMigration ? 'ok' : 'warn');
      banner.classList.remove('hidden');
      const asym = rep.byIdentity.filter(r => r.asymBias > 1.5);
      banner.innerHTML = `<span class="v-icon">${rep.identityMigration ? '✅' : '❓'}</span><div><b>${esc(rep.labelZh)}（${rep.label}）</b>
        <span class="v-sub">${esc(rep.conclusion)} 不对称胎重肩增量：${asym.map(r => `${r.tireId} +${r.heavyDeltaMm}mm（轻肩 +${r.lightDeltaMm}mm）`).join('；')}。人工标注见 samples/tire_wear_sample.json。</span></div>`;
    } else {
      banner.className = 'verdict-banner info';
      banner.classList.remove('hidden');
      banner.innerHTML = `<span class="v-icon">🔄</span><div><b>局面已载入：</b>T-W1 @左前、T-W2 @右前，均带标记重肩 A（偏置 2.8）。
        <span class="v-sub">点击「① 执行左右互换」后「② 复测 6 圈」，或「一键完整演示」。</span></div>`;
    }

    Charts.groupedBar($('#chart-asym-shoulders'), rep.byIdentity.map(r => ({
      label: r.tireId,
      bars: [
        { name: '标记重肩 Δmm', value: r.heavyDeltaMm, color: '#ff5d5d' },
        { name: '轻肩 Δmm', value: r.lightDeltaMm, color: '#4da3ff' },
      ],
    })), {
      valueLabels: true, valueFmt: v => v.toFixed(2), yFmt: v => v.toFixed(2), yTicks: 4,
      legendSeries: [
        { name: '标记重肩增量（身份）', color: '#ff5d5d' },
        { name: '轻肩增量', color: '#4da3ff' },
      ],
    });

    $('#asym-map').innerHTML = rep.byIdentity.map(r => {
      const t = s.tires[r.tireId];
      const base = s.baseline.tires[r.tireId];
      const heavyKey = t.heavyShoulder;
      const hAfter = t.shoulders[heavyKey], lAfter = t.shoulders[heavyKey === 'A' ? 'B' : 'A'];
      const tot = hAfter + lAfter || 1;
      const hPct = hAfter / tot * 100;
      const c = TL.COMPOUNDS[t.compound].color;
      return `<div class="asym-tire">
        <div class="at-head"><i class="dot" style="background:${c}"></i>${r.tireId} <span class="muted" style="font-weight:400;font-size:11px">${esc(r.label)}</span></div>
        <div class="at-flow">${TL.SLOT_NAMES[r.slotBefore]} ${r.slotBefore} → <b style="color:#bae6fd">${TL.SLOT_NAMES[r.slotAfter]} ${r.slotAfter}</b> · RFID ${esc(t.rfid)}</div>
        <div class="shoulder-mini"><i style="width:${hPct}%;background:#ff5d5d"></i><i style="width:${100 - hPct}%;background:#4da3ff"></i></div>
        <div class="shoulder-labels">
          <span>标记重肩 ${heavyKey}: ${base.shoulders[heavyKey].toFixed(2)}→${hAfter.toFixed(3)} mm（Δ${r.heavyDeltaMm}）</span>
          <span>轻肩: →${lAfter.toFixed(3)} mm（Δ${r.lightDeltaMm}）</span>
        </div>
      </div>`;
    }).join('');

    $('#asym-table').innerHTML = `
      <div class="table-wrap" style="margin-bottom:14px">
        <h3 style="font-size:13px;color:#bae6fd;margin:2px 0 8px">按轮胎身份记账（磨损随身份迁移的证据）</h3>
        <table><thead><tr><th>轮胎</th><th>RFID</th><th>初始轮位</th><th>互换后轮位</th><th>标记重肩</th><th>重肩前→后 mm</th><th>Δ重肩 mm</th><th>Δ轻肩 mm</th><th>身份绑定</th></tr></thead>
        <tbody>${rep.byIdentity.map(r => `<tr>
          <td><span class="t-id">${r.tireId}</span></td><td class="mono" style="font-size:11px">${r.rfid}</td>
          <td>${TL.SLOT_NAMES[r.slotBefore]} ${r.slotBefore}</td><td>${TL.SLOT_NAMES[r.slotAfter]} ${r.slotAfter}</td>
          <td>肩 ${r.heavyShoulder}（偏置 ${r.asymBias}）</td>
          <td class="num">${r.heavyBeforeMm.toFixed(2)} → ${r.heavyAfterMm.toFixed(3)}</td>
          <td class="num" style="color:#ff9d9d;font-weight:700">+${r.heavyDeltaMm}</td>
          <td class="num" style="color:#9cc8ff">+${r.lightDeltaMm}</td>
          <td>${r.identityBound ? '<span class="badge-ok">跟随身份 ✓</span>' : '<span class="muted">均匀对照</span>'}</td>
        </tr>`).join('')}</tbody></table>
      </div>
      <div class="table-wrap">
        <h3 style="font-size:13px;color:#bae6fd;margin:2px 0 8px">按轮位的朴素归因（轮位本身不持有磨损历史）</h3>
        <table><thead><tr><th>轮位</th><th>当前挂载轮胎</th><th>本会话该轮位磨耗 mm</th><th>本会话该轮位里程 km</th></tr></thead>
        <tbody>${rep.bySlot.map(r => `<tr>
          <td>${r.slotName} ${r.slot}</td><td class="mono">${r.tireId}</td>
          <td class="num">${r.sessionWearMm.toFixed(3)}</td><td class="num">${r.sessionKm.toFixed(1)}</td>
        </tr>`).join('')}</tbody></table>
      </div>`;
  }

  // ------------------------------------------------------------- 实验三
  function renderReplace() {
    const s = getSession('replace');
    const rep = TL.replacementReport(s);
    const banner = $('#rep-verdict');
    if (s.flags.replaced) {
      banner.className = 'verdict-banner ' + (rep.allPass ? 'ok' : 'warn');
      banner.classList.remove('hidden');
      banner.innerHTML = `<span class="v-icon">${rep.allPass ? '🛞' : '⚠️'}</span><div><b>${rep.allPass ? '复核通过：复测里程跟着轮胎身份走，不跟轮位' : '存在未通过的迁移核对项'}</b>
        <span class="v-sub">T-RFU 终身里程 ${rep.used.baselineAgeKm} → ${rep.used.finalAgeKm} km（复测 +${rep.used.sessionKm}，跨 FR 2 圈 + RL 8 圈）；T-RLN 从 0 累计到 ${rep.new.finalAgeKm} km。</span></div>`;
    } else {
      banner.className = 'verdict-banner info';
      banner.classList.remove('hidden');
      banner.innerHTML = `<span class="v-icon">🧭</span><div><b>替换局面就绪：</b>旧右前 T-RFU（1240 km）在 FR，全新左后 T-RLN（0 km）在 RL。
        <span class="v-sub">按 ①基线 2 圈 → ②替换 → ③复测 8 圈 操作，或一键完整演示；切换下方视角可对比身份曲线与轮位曲线。</span></div>`;
    }

    $('#rep-summary').innerHTML = `
      <div class="metric"><div class="m-label">旧右前胎 ${rep.used.tireId}（替换后挂左后）</div>
        <div class="m-value" style="font-size:15px">${rep.used.baselineAgeKm} → ${rep.used.finalAgeKm} <span class="m-unit">km</span></div>
        <div class="sub">复测 +${rep.used.sessionKm} km · 轮位圈数 ${Object.entries(rep.used.slotLaps).map(([k, v]) => k + ':' + v).join(' / ')}</div></div>
      <div class="metric"><div class="m-label">全新左后胎 ${rep.new.tireId}（替换后移挂右前）</div>
        <div class="m-value" style="font-size:15px">${rep.new.baselineAgeKm} → ${rep.new.finalAgeKm} <span class="m-unit">km</span></div>
        <div class="sub">复测 +${rep.new.sessionKm} km · 轮位圈数 ${Object.entries(rep.new.slotLaps).map(([k, v]) => k + ':' + v).join(' / ')}</div></div>`;

    $('#rep-checks').innerHTML = rep.checks.map(c => {
      const pending = !c.ok && !s.flags.replaced && c.id === 'post-swap-slot-identity';
      const icon = c.ok ? '<span class="check-icon ok">✓</span>'
        : pending ? '<span class="check-icon pending">…</span>'
          : '<span class="check-icon bad">✗</span>';
      return `<li>${icon}<span>${esc(c.text)}${pending ? ' <span class="muted">（执行替换后判定）</span>' : ''}</span></li>`;
    }).join('');

    const swapLine = rep.swapLap != null ? [{ x: rep.swapLap, label: '替换圈 L' + rep.swapLap, color: '#fbbf24' }] : [];
    if (repView === 'identity') {
      $('#rep-chart-title').textContent = '累计里程：按轮胎身份（T-RFU 跨 FR→RL 连续，无断点）';
      Charts.lineChart($('#chart-rep-mileage'), Object.keys(s.tires).map(id => ({
        name: id, color: TL.COMPOUNDS[s.tires[id].compound].color, width: id === 'T-RFU' ? 3.2 : 2,
        points: rep.identityCum[id].map(p => ({ x: p.lap, y: p.km })),
      })), { xMin: 1, xMax: Math.max(1, s.lapNo), xLabels: Array.from({ length: s.lapNo }, (_, i) => 'L' + (i + 1)), vLines: swapLine, yLabel: 'km' });
    } else {
      $('#rep-chart-title').textContent = '累计里程：按轮位（替换后 RL/FR 的胎身份已改变，轮位曲线不回答“谁的里程”）';
      Charts.lineChart($('#chart-rep-mileage'), TL.SLOTS.map(slot => ({
        name: TL.SLOT_NAMES[slot] + ' ' + slot, color: SLOT_COLORS[slot], width: 2.2,
        points: rep.slotCum[slot].map(p => ({ x: p.lap, y: p.km })),
      })), { xMin: 1, xMax: Math.max(1, s.lapNo), xLabels: Array.from({ length: s.lapNo }, (_, i) => 'L' + (i + 1)), vLines: swapLine, yLabel: 'km' });
    }
  }

  // ------------------------------------------------------------- 复核台
  function loadReviewScenario(scenario) {
    reviewScenario = scenario;
    reviewResult = Review.compare(scenario);
    renderReview();
  }

  function renderReview() {
    const tbody = $('#rev-tbody');
    const summary = $('#rev-summary');
    const method = $('#rev-method');
    if (!reviewScenario || !reviewResult) {
      tbody.innerHTML = '<tr><td colspan="9" class="muted" style="text-align:center;padding:28px">载入练习场景后显示复核结果</td></tr>';
      summary.textContent = '未运行';
      summary.className = 'card-tag';
      return;
    }
    const r = reviewResult;
    summary.textContent = r.pass ? `PASS · ${r.rowsProcessed} 行通道` : 'FAIL · 存在超差项';
    summary.className = 'card-tag ' + (r.pass ? 'badge-ok' : 'badge-bad');
    method.innerHTML = `<b style="color:#bae6fd">独立推导方法（${r.engine}）：</b>${esc(r.method)}<br>
      <span class="muted">容差：里程 ≤ ${(r.thresholds.km * 100).toFixed(1)}%，滑移功 ≤ ${(r.thresholds.work * 100).toFixed(0)}%，磨损 |Δ| ≤ ${r.thresholds.wearAbsMm} mm 或相对 ≤ ${(r.thresholds.wearRel * 100).toFixed(0)}%。场景：${esc(reviewScenario.scenarioName)}（seed ${reviewScenario.seed}）。</span>`;

    tbody.innerHTML = r.table.map(t => `
      <tr>
        <td><span class="t-id">${t.tireId}</span><div class="sub">${t.compound}</div></td>
        <td class="num">${t.samples}</td>
        <td class="num">${t.derivedKm.toFixed(3)} / ${t.runtimeKm.toFixed(3)}</td>
        <td>${diffBadge(t.kmRelDiffPct, t.passKm, '%')}</td>
        <td class="num">${t.derivedWorkKj.toFixed(1)} / ${t.runtimeWorkKj.toFixed(1)}</td>
        <td>${diffBadge(t.workRelDiffPct, t.passWork, '%')}</td>
        <td class="num">${t.expectedWearMm.toFixed(3)} / ${t.runtimeWearMm.toFixed(3)}</td>
        <td>${diffBadge(t.wearAbsDiffMm, t.passWear, 'mm', t.wearRelDiffPct)}</td>
        <td>${t.pass ? '<span class="badge-ok">PASS</span>' : '<span class="badge-bad">FAIL</span>'}</td>
      </tr>`).join('');

    $('#rev-lap-detail').innerHTML = r.table.map(t => `
      <details>
        <summary>${t.tireId} 逐圈独立推导（里程 km / 滑移功 kJ / 温度 °C / 预期磨损 mm）</summary>
        <table><thead><tr><th>圈</th><th>推导里程</th><th>推导滑移功</th><th>温度史</th><th>预期增量磨损</th></tr></thead>
        <tbody>${t.lapHistory.map(l => `<tr><td>L${l.lap}</td><td class="num">${l.derivedKm}</td><td class="num">${l.derivedWorkKj}</td><td class="num">${l.tempC}</td><td class="num">${l.expectedDWearMm}</td></tr>`).join('')}</tbody></table>
      </details>`).join('');
  }
  function diffBadge(value, ok, unit, extra) {
    if (value == null) return '<span class="diff ok">—</span>';
    const text = unit === 'mm' ? `${value} mm${extra != null ? ' / ' + extra + '%' : ''}` : `${value}${unit}`;
    return `<span class="diff ${ok ? 'ok' : 'bad'}">${text}</span>`;
  }

  // ------------------------------------------------------------- 维修追查页
  let forensicReport = null;
  let mainDiagOn = false;

  function fgMaintenance() {
    if (window.TIRE_LAB_MAINTENANCE_RECORDS) return window.TIRE_LAB_MAINTENANCE_RECORDS;
    return Forensics ? Forensics.DEFAULT_MAINTENANCE : null;
  }
  function fgOptions() {
    const diag = $('#fg-chk-diag');
    const therm = $('#fg-chk-thermal');
    return { withTrace: diag ? diag.checked !== false : true, thermalPrimary: therm ? therm.checked !== false : true };
  }

  function runForensics() {
    if (!Forensics) {
      $('#fg-status').textContent = 'js/diagnostics.js 未加载：请确认 index.html 中脚本引用顺序。';
      return null;
    }
    $('#fg-status').textContent = '追查运行中：重放 10 圈脚本、三种缓存策略、热关断对照与回归…';
    forensicReport = Forensics.runInvestigation(window.TireLab, Object.assign({ maintenance: fgMaintenance() }, fgOptions()));
    renderForensics();
    const okCount = forensicReport.checks.filter(c => c.ok).length;
    $('#fg-status').textContent = '已完成：' + okCount + '/' + forensicReport.checks.length +
      ' 项核对通过（确定性结果；复跑工具 node tools/investigate.js，工件 reports/）。';
    return forensicReport;
  }

  function exportLedger() {
    if (!forensicReport) runForensics();
    if (!forensicReport) return;
    const text = JSON.stringify(forensicReport.ledger, null, 2);
    try {
      const blob = new Blob([text], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'wear_ledger_mixed_' + forensicReport.inputScript.seed + '.json';
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (err) {
      $('#fg-status').textContent = '当前环境不支持浏览器下载；账本已由复跑工具写出到 reports/wear_ledger_mixed.json。';
    }
  }

  function fgMountTable(mount) {
    return '<table class="fg-mount-table"><tbody>' + TL.SLOTS.map(sl =>
      `<tr><td>${TL.SLOT_NAMES[sl]} ${sl}</td><td><span class="t-id">${esc(mount[sl])}</span></td></tr>`).join('') +
      '</tbody></table>';
  }

  function fgTrackBars(diff, maxIdx, title, colorClass) {
    const max = Math.max.apply(null, diff.concat([0]));
    const rows = diff.map((v, i) => {
      const pct = max > 0 ? Math.max(2, v / max * 100) : 0;
      const isMax = i === maxIdx;
      return `<div class="fg-track-row ${isMax ? 'is-max' : ''}">
        <span class="fg-track-label">seg ${i} · ${i * 200}-${(i + 1) * 200}m</span>
        <span class="fg-track-bar"><i style="width:${pct.toFixed(1)}%"></i></span>
        <span class="fg-track-val">${v.toFixed(4)}</span>
      </div>`;
    }).join('');
    return `<div class="fg-track-group ${colorClass || ''}"><h4>${esc(title)}${maxIdx >= 0 ? '（最大：seg ' + maxIdx + '）' : ''}</h4>${rows}</div>`;
  }

  function renderForensics() {
    const R = forensicReport;
    if (!R) {
      const v0 = $('#fg-verdict');
      v0.className = 'verdict-banner info';
      v0.classList.remove('hidden');
      v0.innerHTML = '<span class="v-icon">🔍</span><div><b>维修追查工作台</b>' +
        '<span class="v-sub">点击「一键完整追查」：串联维修交接记录、RFID 轮胎标识与求值缓存，复现混合组 FR⇄RL 交换两轮后「旧磨损重新出现」，并给出账本、热分离、探针等价、轮位数据交换与赛道定位证据。</span></div>';
      ['fg-checks', 'fg-handoff', 'fg-first-anomaly', 'fg-cache-table', 'fg-thermal', 'fg-probe-off',
        'fg-trace', 'fg-axle-audit', 'fg-track-max', 'fg-track-bars', 'fg-regression', 'fg-ledger']
        .forEach(id => { const el = $('#' + id); if (el) el.innerHTML = ''; });
      Charts.lineChart($('#fg-cache-chart'), [], { legend: false });
      return;
    }
    const m = R.maintenance;
    const rec = m.record;

    // 总横幅 + 核对清单
    const verdict = $('#fg-verdict');
    verdict.className = 'verdict-banner ' + (R.allPass ? 'ok' : 'warn');
    verdict.classList.remove('hidden');
    verdict.innerHTML = `<span class="v-icon">${R.allPass ? '🛠️' : '⚠️'}</span><div>
      <b>${R.allPass ? '根因确认：求值缓存按轮位键、换位后未失效/未随身份迁移 → 旧磨损在新轮位重现' : '追查存在未通过核对项'}</b>
      <span class="v-sub">证据链：维修记录 <code>${esc(rec.maintenanceId)}</code>（${esc(rec.title)}）· RFID 双签 · 缓存键三策略对照 · 按胎号磨耗史裁决</span>
      <span class="v-sub">${esc(R.rootCause.phenomenon)}</span>
      <span class="v-sub">修复：${esc(R.rootCause.fix)}</span></div>`;
    $('#fg-checks').innerHTML = R.checks.map(c => `
      <li class="fg-check ${c.ok ? 'ok' : 'bad'}">
        <span class="check-icon ${c.ok ? 'ok' : 'bad'}">${c.ok ? '✓' : '✗'}</span>
        <span><b>${esc(c.id)}</b> — ${esc(c.text)}</span>
      </li>`).join('');

    // ① 交接链 + 反查 + 范围 + RFID
    $('#fg-handoff').innerHTML = `
      <div class="fg-record">
        <div class="fg-rec-title">${esc(rec.maintenanceId)} · ${esc(rec.title)}</div>
        <div class="fg-mountflow">
          <div class="fg-mount"><h4>交换前（第 ${rec.effectiveAfterLap} 圈末）</h4>${fgMountTable(rec.beforeMount)}</div>
          <div class="fg-swap-arrow">FR ⇄ RL<small>第 ${rec.atLap} 圈完成后生效</small></div>
          <div class="fg-mount"><h4>交换后</h4>${fgMountTable(rec.afterMount)}</div>
        </div>
        <div class="fg-rfid">${Object.keys(rec.handoff).map(sl => {
          const h = rec.handoff[sl];
          return `<div class="ev-row"><span class="k">交接到 ${TL.SLOT_NAMES[sl]} ${sl}</span>
            <span class="v">${esc(h.incomingTireId)} · <code>${esc(h.rfid)}</code> · ${h.compound} · 交接基线 ${h.baselineWearMm} mm</span></div>`;
        }).join('')}</div>
        <div class="fg-scope ${m.scope.applicable ? 'ok' : 'warn'}">
          <b>从维修交接反查错误轮位的适用范围：</b>${esc(m.scope.scopeNote)}
          <div style="margin-top:6px">
            <span class="badge ${m.scope.applicable ? 'badge-ok' : 'badge-bad'}">mode=${esc(m.scope.mode)} · 对齐动作 ${m.scope.covered.length} 条 · 缺记录动作 ${m.scope.missingRecords.length} 条</span>
            ${m.rfid.ok ? ' <span class="badge-ok">RFID 标识一致性 ✓（' + Object.keys(m.rfid.rfidById).length + ' 只胎）</span>'
              : ' <span class="badge-bad">RFID 冲突 ' + m.rfid.conflicts.length + ' 项</span>'}
          </div>
        </div>
        <div class="fg-reverse">${esc(R.handoffReverse.diagnosis)}</div>
      </div>`;

    // ② 首个异常
    const a = R.cacheIncident.faulty.firstAnomaly;
    const kv = (k, v, cls) => `<tr><td class="k">${k}</td><td class="v ${cls || ''}">${v}</td></tr>`;
    $('#fg-first-anomaly').innerHTML = `
      <div class="fg-anomaly-mark">
        <div class="fa-loc">📍 第一个异常位置：${esc(a.location)}</div>
        <table class="fg-kv">
          ${kv('圈次 / 轮位', 'L' + a.lap + ' · ' + TL.SLOT_NAMES[a.slot] + ' ' + a.slot)}
          ${kv('缓存键', '<code>' + esc(a.key) + '</code>')}
          ${kv('缓存条目旧身份', esc(a.cachedTireId) + '（累计 ' + a.staleWearMm + ' mm）')}
          ${kv('当前轮位真实身份', esc(a.currentTireId) + '（' + esc(R.ledger.tires[a.currentTireId].rfid) + '）')}
          ${kv('缓存报告磨损', a.reportedWearMm + ' mm')}
          ${kv('按胎号重建权威值', a.referenceWearMm + ' mm')}
          ${kv('误差（旧磨损污染）', '+' + a.errorMm + ' mm', 'err-bad')}
          ${kv('跨身份基线差', a.crossIdentityGapMm + ' mm')}
        </table>
        <p class="muted" style="font-size:12px;margin:8px 0 0;line-height:1.7">
          探针在同一位置链接了 L5/FR 的 20 条分段事件（驾驶输入 v/ax/ay/κ → Fz、滑移率、滑移功样本）与 L5 圈记录，
          并在最终负荷历史中给出 T-H1 的真实负荷；处理顺序 SLOTS=FL,FR,RL,RR 使 <b>FR/L5</b> 成为时间序上的第一个异常。
        </p>
      </div>`;

    // ③ 缓存对照图 + 表
    const f = R.cacheIncident.faulty;
    const fx = R.cacheIncident.fixedIdentity;
    Charts.lineChart($('#fg-cache-chart'), [
      { name: 'slot键缓存·FR报告（错误）', color: '#f87171', width: 2.8, points: f.series.FR.map(p => ({ x: p.lap, y: p.reported })) },
      { name: '权威台账·FR(T-H1)', color: '#34d399', dashed: true, width: 2, points: f.series.FR.map(p => ({ x: p.lap, y: p.reference })) },
      { name: 'slot键缓存·RL报告（错误）', color: '#fbbf24', width: 2.8, points: f.series.RL.map(p => ({ x: p.lap, y: p.reported })) },
      { name: '权威台账·RL(T-S2)', color: '#38bdf8', dashed: true, width: 2, points: f.series.RL.map(p => ({ x: p.lap, y: p.reference })) },
    ], {
      xMin: 1, xMax: 10, xLabels: Array.from({ length: 10 }, (_, i) => 'L' + (i + 1)),
      yLabel: '累计磨损 mm',
      vLines: [{ x: 4, label: 'L4 后 FR⇄RL', color: '#fbbf24' }],
    });
    const statRow = (name, keyBy, st, maxErr, fe, first) => `
      <tr>
        <td><b>${name}</b><div class="sub">${esc(keyBy)}</div></td>
        <td>${first ? '<span class="badge-bad">L' + first.lap + ' ' + first.slot + ' ' + first.cachedTireId + '→' + first.currentTireId + '</span>' : '<span class="badge-ok">无陈旧命中</span>'}</td>
        <td class="num ${maxErr < 1e-3 ? 'err-ok' : 'err-bad'}">${maxErr} mm</td>
        <td class="num">${st.hits}/${st.misses}/${st.staleReads}${st.invalidations ? ' / 失效' + st.invalidations : ''}</td>
        <td class="num ${fe.FR && fe.FR.errorMm > 0.5 ? 'err-bad' : 'err-ok'}">${fe.FR ? fe.FR.errorMm : '—'}</td>
        <td class="num ${fe.RL && fe.RL.errorMm < -0.5 ? 'err-bad' : 'err-ok'}">${fe.RL ? fe.RL.errorMm : '—'}</td>
      </tr>`;
    $('#fg-cache-table').innerHTML = `<div class="table-wrap">
      <table class="review-table">
        <thead><tr><th>求值缓存策略</th><th>首个异常</th><th>逐圈最大绝对误差</th><th>命中/未命中/陈旧读</th><th>L10 FR 误差</th><th>L10 RL 误差</th></tr></thead>
        <tbody>
          ${statRow('遗留实现：按轮位 slot 键，换位不失效', 'keyBy=slot', f.cacheStats, f.maxAbsErrMm, f.finalErrors, f.firstAnomaly)}
          ${statRow('修复 A：按轮胎身份 tireId 键', 'keyBy=tireId', fx.cacheStats, fx.maxAbsErrMm, fx.finalErrors, fx.firstAnomaly)}
          ${statRow('修复 B：slot 键 + 换位失效 + 权威史重建', 'keyBy=slot + invalidate', R.cacheIncident.fixedInvalidate.cacheStats, R.cacheIncident.fixedInvalidate.maxAbsErrMm, R.cacheIncident.fixedInvalidate.finalErrors || { FR: { errorMm: 0 }, RL: { errorMm: 0 } }, null)}
        </tbody>
      </table></div>`;

    // ④ 热分离
    const ts = R.thermalSeparation;
    $('#fg-thermal').innerHTML = `
      <div class="fg-kv-grid">
        <div class="metric"><div class="m-label">热模型开 · 首异常跨身份污染</div>
          <div class="m-value" style="color:#fca5a5">${ts.faultyOnThermal.crossIdentityGapMm} <span class="m-unit">mm</span></div>
          <div class="sub">L5/FR · 最大误差 ${ts.faultyOnThermal.maxAbsErrMm}</div></div>
        <div class="metric"><div class="m-label">热模型关 · 同位置污染</div>
          <div class="m-value" style="color:#fca5a5">${ts.faultyThermalOff.crossIdentityGapMm} <span class="m-unit">mm</span></div>
          <div class="sub">温度冻结 / 温度因子 1.0 · 最大误差 ${ts.faultyThermalOff.maxAbsErrMm}</div></div>
        <div class="metric"><div class="m-label">温度调制漂移 / 位置一致</div>
          <div class="m-value" style="color:#6ee7b7">${ts.gapDriftMm} <span class="m-unit">mm</span></div>
          <div class="sub">首异常同 L5/FR 同身份：${ts.sameFirstLocation ? '是 ✓' : '否 ✗'}</div></div>
      </div>
      <p class="fg-conclusion">${esc(ts.conclusion)}</p>`;

    // ⑤ 探针等价 + 链路样例
    const pe = R.probeOffEquivalence;
    $('#fg-probe-off').innerHTML = `<div class="fg-eq ${pe.equal ? 'ok' : 'bad'}">
      禁用探针（不挂载 Tracer）后用同一脚本重跑：${pe.equal
        ? '<b>lapRecords、telemetry、四只胎身份累计与肩磨全部逐位一致</b> —— 诊断记录是纯观察者，开关不改变轮胎负荷历史与修复结果。'
        : '存在 ' + pe.diffs.length + ' 项数值差异：' + esc(JSON.stringify(pe.diffs.slice(0, 3)))}</div>`;
    const trace = R.trace;
    const sampleSeg = trace.events.find(e => e.kind === 'segment' && e.lap === 5 && e.slot === 'FR' && e.seg === 0);
    const finalEvt = trace.events.find(e => e.kind === 'final-history');
    $('#fg-trace').innerHTML = `
      <div class="fg-trace-meta">诊断链路事件：<b>${trace.counts.segment}</b> 条分段（驾驶输入 + 关键中间量）· <b>${trace.counts.lap}</b> 条圈记录 · <b>${trace.counts.final}</b> 条最终负荷历史；
      首个标记异常：${trace.firstAnomaly ? esc(trace.firstAnomaly.location) : '无'}。</div>
      <details><summary>样例：L5 / FR / seg0 输入 → 关键中间量（探针事件）</summary>
      <pre class="cmd-box">${esc(JSON.stringify(sampleSeg || {}, null, 2))}</pre></details>
      <details><summary>最终轮胎负荷历史（与本次输入对应的四胎 Fz/滑移功/磨损/温度）</summary>
      <pre class="cmd-box">${esc(JSON.stringify(finalEvt ? finalEvt.loadHistory : [], null, 2))}</pre></details>`;

    // ⑥ 前后轮数据交换审计
    const al = R.axleSwapAudit;
    const ci = R.axleChainAudit.incident;
    const cc = R.axleChainAudit.clean;
    const firstLaw = al.first;
    $('#fg-axle-audit').innerHTML = `
      <div class="fg-flag-first">🧭 <b>磨损律口径首个不合理区间：</b>${esc(firstLaw.location)}
        <br>目的轮位登记胎 <b>${firstLaw.registeredTireId}</b>（${firstLaw.registeredCompound}，磨损率 ×${firstLaw.wearRate}）保留自身负荷（滑移功 ${firstLaw.ownWorkKj} kJ、${firstLaw.ownTempC}°C、温度因子 ${firstLaw.tempFactor}），
        预期增量 <b>${firstLaw.expectedDWearMm} mm</b>；交换进来的 ${TL.SLOT_NAMES[firstLaw.sourceSlot]} ${firstLaw.sourceSlot} 数据（${firstLaw.swappedFromTireId}）增量 <b>${firstLaw.swappedDWearMm} mm</b>；
        比值 <b style="color:#f87171">${firstLaw.ratio}</b> 超出合理带 [0.55, 1.8] —— ${esc(firstLaw.reason)}。共 ${al.flagCount}/${al.totalIntervals} 个区间被标记（前后轴化合物/负荷系统性不同，数据接反后首区间即暴露）。
      </div>
      <div class="fg-chain-note"><b>台账链口径</b>（把轮位字段按 ${esc(JSON.stringify(al.swapMap))} 重排后串联累计读数）：
        事故运行首个标志 = ${ci.first ? '<b style="color:#fca5a5">' + esc(ci.first.location) + '</b>（Δ=' + ci.first.deltaMm + ' mm，' + ci.first.prevTireId + '→' + ci.first.nextTireId + '，' + esc(ci.first.reason) + '）' : '无'}；
        干净 8 圈同映射对照标志数 = <b>${cc.flags.length}</b>（整条身份流随映射移动，内部不断点）。</div>
      <div class="table-wrap fg-scroll">
        <table class="review-table">
          <thead><tr><th>口径</th><th>轮位</th><th>区间</th><th>来源数据</th><th>登记胎/化合物</th><th>预期 dWear</th><th>交换 dWear</th><th>比值</th><th>判定</th></tr></thead>
          <tbody>
            ${al.flags.slice(0, 12).map(x => `<tr>
              <td>磨损律</td><td>${TL.SLOT_NAMES[x.slot]} ${x.slot}</td><td>${x.interval}</td>
              <td>${TL.SLOT_NAMES[x.sourceSlot]} ${x.sourceSlot} · ${x.swappedFromTireId}</td>
              <td>${x.registeredTireId} · ${x.registeredCompound}</td>
              <td class="num">${x.expectedDWearMm}</td><td class="num">${x.swappedDWearMm}</td>
              <td class="num"><span class="diff bad">${x.ratio}</span></td>
              <td><span class="badge-bad">不合理</span></td></tr>`).join('')}
            ${ci.flags.map(x => `<tr>
              <td>台账链</td><td>${TL.SLOT_NAMES[x.slot]} ${x.slot}</td><td>${x.interval}</td>
              <td>—</td><td>${x.prevTireId} → ${x.nextTireId}</td>
              <td class="num">—</td><td class="num">Δ ${x.deltaMm}</td><td class="num">—</td>
              <td><span class="badge-bad">${x.reason}</span></td></tr>`).join('')}
          </tbody>
        </table>
      </div>`;

    // ⑦ 赛道定位
    const th = R.trackChange.thermal;
    const tc = R.trackChange.cache;
    $('#fg-track-max').innerHTML = `同一条驾驶输入（seed ${R.inputScript.seed} · ${R.inputScript.lineId} 线 · ${R.inputScript.totalLaps} 圈）下：
      热模型开 vs 关的逐分段磨耗结果变化最大在 <b>seg ${th.maxSegment.seg}（${th.maxSegment.positionLabel}）Δ=${th.maxSegment.deltaMm} mm</b>；
      缓存错位（slot 键 vs tireId 键）沿赛道影响足迹最大在 <b>seg ${tc.maxSegment.seg}（${tc.maxSegment.positionLabel}）Δ=${tc.maxSegment.deltaMm} mm</b>。`;
    $('#fg-track-bars').innerHTML =
      fgTrackBars(th.perSegDiffMm, th.maxSegment.seg, '热模型开/关 · 逐分段 |Δ磨耗|（mm）') +
      fgTrackBars(tc.perSegDiffMm, tc.maxSegment.seg, '缓存错位污染按维修后分段磨耗占比分摊（mm）');

    // ⑧ 不对称回归
    const ag = R.regression.asym;
    $('#fg-regression').innerHTML = `
      <div class="verdict-banner ${ag.identityMigration ? 'ok' : 'warn'}" style="margin-bottom:12px">
        <span class="v-icon">🧪</span><div><b>${esc(ag.label)}（${esc(ag.labelZh || '')}）</b>
        <span class="v-sub">${esc(ag.conclusion)}</span></div></div>
      <div class="table-wrap">
        <table class="review-table">
          <thead><tr><th>轮胎身份 / RFID</th><th>互换路径</th><th>标记重肩</th><th>重肩 Δ mm</th><th>轻肩 Δ mm</th><th>身份绑定</th></tr></thead>
          <tbody>${ag.asymTires.map(t => `<tr>
            <td><span class="t-id">${t.tireId}</span><div class="sub mono">${esc(t.rfid)}</div></td>
            <td>${TL.SLOT_NAMES[t.slotBefore]} ${t.slotBefore} → ${TL.SLOT_NAMES[t.slotAfter]} ${t.slotAfter}</td>
            <td>肩 ${t.heavyShoulder}（偏置 ${t.asymBias}）</td>
            <td class="num" style="color:#ff9d9d;font-weight:700">+${t.heavyDeltaMm}</td>
            <td class="num" style="color:#9cc8ff">+${t.lightDeltaMm}</td>
            <td>${t.identityBound ? '<span class="badge-ok">磨损随身份迁移 ✓</span>' : '<span class="badge-bad">未绑定</span>'}</td>
          </tr>`).join('')}</tbody>
        </table>
      </div>`;

    // ⑨ 随胎账本
    $('#fg-ledger').innerHTML = Object.keys(R.ledger.tires).map(id => {
      const t = R.ledger.tires[id];
      const trail = R.ledger.tireMountTrail.find(x => x.tireId === id);
      const trailStr = trail.trail.map(p => `L${p.lap}:${p.slot}`).join(' → ');
      const rows = t.entries.map(e => `<tr>
        <td>L${e.lap}</td><td>${TL.SLOT_NAMES[e.slot]} ${e.slot}</td><td class="num">${e.distKm.toFixed(2)}</td>
        <td class="num">${(e.slipWorkJ / 1000).toFixed(1)}</td><td class="num">${e.tempC.toFixed(1)}</td>
        <td class="num">${e.wearBeforeMm.toFixed(4)} → ${e.wearAfterMm.toFixed(4)}</td>
        <td class="num">+${e.dWearMm.toFixed(5)}</td>
        <td class="num">${e.shoulderAmm.toFixed(3)} / ${e.shoulderBmm.toFixed(3)}</td></tr>`).join('');
      return `<div class="fg-ledger-tire">
        <div class="fg-ledger-head">
          <span class="t-id">${t.tireId}</span>
          <span class="mono" style="font-size:11px;color:var(--muted)">${esc(t.rfid)}</span>
          ${compoundPill(t.compound)}
          <span class="muted">初始 ${TL.SLOT_NAMES[t.initial.slot]} ${t.initial.slot} · 磨损 ${t.initial.wearMm} mm</span>
          <span>→ 最终 ${TL.SLOT_NAMES[t.final.slot]} ${t.final.slot} · <b style="color:#e6edf3">${t.final.wearMm} mm</b></span>
          <span class="muted">本会话 +${t.totals.sessionWearDeltaMm} mm / ${t.totals.sessionSlipWorkJ} kJ</span>
        </div>
        <div class="fg-slot-trail">挂载轨迹（轮位随时间变化，账本主键始终是 tireId）：<b>${esc(trailStr)}</b></div>
        <details><summary>逐圈账本条目（${t.entries.length} 条）</summary>
          <div class="table-wrap"><table class="review-table">
            <thead><tr><th>圈</th><th>当时轮位</th><th>里程 km</th><th>滑移功 kJ</th><th>温度 °C</th><th>磨损前→后 mm</th><th>增量 mm</th><th>肩 A/B mm</th></tr></thead>
            <tbody>${rows}</tbody></table></div>
        </details>
      </div>`;
    }).join('');
  }

  // 主台诊断开关：把 Tracer 挂到当前主会话（纯观察，core 仅在 tracer 存在时发事件）
  function syncMainDiag() {
    const chk = $('#chk-main-diag');
    mainDiagOn = !!(chk && chk.checked);
    const s = mainSession();
    const chip = $('#main-diag-state');
    if (mainDiagOn && Forensics) {
      if (!s.tracer || s.tracer.runId !== 'main-trace-' + activeScenario) {
        s.tracer = Forensics.createTracer({ enabled: true, runId: 'main-trace-' + activeScenario });
      }
      s.diagEnabled = true;
      if (chip) chip.textContent = '探针：开 · 已记录 ' + s.tracer.counts.segment + ' 分段 / ' + s.tracer.counts.lap + ' 圈事件';
    } else {
      s.tracer = null;
      s.diagEnabled = false;
      if (chip) chip.textContent = '探针：关（诊断不参与记账）';
    }
  }

  // ------------------------------------------------------------- 总渲染
  function renderAll() {
    renderControl();
    const s = mainSession();
    renderCar(s);
    renderTable(s);
    renderDetail(s);
    renderMainCharts(s);
    renderObjective(s);
    renderLog(s);
    renderHot();
    renderAsym();
    renderReplace();
    renderReview();
    renderForensics();
  }

  // ------------------------------------------------------------- 事件绑定
  function init() {
    // 胎组下拉
    const sel = $('#scenario-select');
    sel.innerHTML = Object.values(TL.SCENARIO_DEFS).map(d =>
      `<option value="${d.id}">${d.name}${d.entry ? '（默认入口）' : ''}</option>`).join('');
    sel.value = activeScenario;
    sel.addEventListener('change', () => {
      stopPlay(); setStatus('已切换胎组，待开始', 'paused');
      activeScenario = sel.value;
      if (!mainSel[activeScenario]) mainSel[activeScenario] = getSession(activeScenario).def.tires[0].id;
      syncMainDiag();
      renderAll();
    });

    // 标签页
    $$('.tab').forEach(b => b.addEventListener('click', () => switchTab(b.dataset.tab)));

    // 驾驶线
    $$('#line-select button').forEach(b => b.addEventListener('click', () => {
      TL.setLine(mainSession(), b.dataset.line);
      renderAll();
    }));

    // 主控制
    $('#btn-play').addEventListener('click', startInfinite);
    $('#btn-pause').addEventListener('click', () => { stopPlay(); setStatus('已暂停', 'paused'); renderAll(); });
    $('#btn-step').addEventListener('click', () => {
      stopPlay();
      const s = mainSession();
      if (s.lapNo < s.def.maxLaps) { TL.runLap(s); setStatus('单圈推进 L' + s.lapNo); }
      renderAll();
    });
    $('#btn-reset').addEventListener('click', () => {
      stopPlay();
      sessions[activeScenario] = TL.createSession(activeScenario);
      mainSel[activeScenario] = sessions[activeScenario].def.tires[0].id;
      delete reviewResults[activeScenario];
      syncMainDiag();
      setStatus('已复位，可重新开始', 'paused');
      renderAll();
    });
    $('#btn-clear-log').addEventListener('click', () => { $('#event-log').innerHTML = ''; });

    // 换位按钮（主台）
    $$('[data-rotate]').forEach(b => b.addEventListener('click', () => {
      TL.rotate(mainSession(), b.dataset.rotate);
      renderAll();
    }));
    $('#btn-cool-laps').addEventListener('click', () => {
      runAnimated(activeScenario, 3, { cooling: true, lineId: 'conservative' }, '3 个冷却圈完成：查看温度史与可逆恢复', true);
    });

    // 车辆图点选
    $('#car-diagram').addEventListener('click', e => {
      const g = e.target.closest('.wheel-g');
      if (!g) return;
      const id = mainSession().mount[g.dataset.slot];
      setMainSelected(id);
    });

    // 目标复核
    $('#btn-obj-review').addEventListener('click', () => {
      const res = Review.compare(TL.freezeScenario(mainSession()));
      reviewResults[activeScenario] = res;
      renderObjective(mainSession());
      const state = $('#obj-review-state');
      state.textContent = res.pass ? '复核：独立推导一致 ✓（偏差在容差内）' : '复核：存在超差项 ✗';
      state.className = 'review-mini ' + (res.pass ? 'ok' : 'bad');
    });

    // 实验一
    $('#hot-btn-load').addEventListener('click', () => { sessions.hot = TL.createSession('hot'); setStatus(''); renderAll(); });
    $('#hot-btn-swap').addEventListener('click', () => {
      const s = getSession('hot');
      if (s.flags.swapped) logMsg(s, 'T-MH 已在后轴；如需重新演示请点「载入局面」。');
      else TL.moveHotTireToRear(s);
      renderAll();
    });
    $('#hot-btn-run').addEventListener('click', () => {
      const s = getSession('hot');
      if (s.lapNo < s.def.maxLaps) TL.runLaps(s, Math.min(4, s.def.maxLaps - s.lapNo), { cooling: true });
      renderAll();
    });
    $('#hot-btn-all').addEventListener('click', () => {
      sessions.hot = TL.createSession('hot');
      TL.moveHotTireToRear(sessions.hot);
      TL.runLaps(sessions.hot, 4, { cooling: true });
      switchTab('hot'); renderAll();
    });

    // 实验二
    $('#asym-btn-load').addEventListener('click', () => { sessions.asym = TL.createSession('asym'); renderAll(); });
    $('#asym-btn-swap').addEventListener('click', () => {
      const s = getSession('asym');
      if (s.flags.rotationKind === 'lr') { logMsg(s, '左右互换已执行；如需重来请点「载入局面」。'); }
      else TL.rotate(s, 'lr');
      renderAll();
    });
    $('#asym-btn-run').addEventListener('click', () => {
      const s = getSession('asym');
      if (s.lapNo < s.def.maxLaps) TL.runLaps(s, Math.min(6, s.def.maxLaps - s.lapNo));
      renderAll();
    });
    $('#asym-btn-all').addEventListener('click', () => {
      sessions.asym = TL.createSession('asym');
      TL.rotate(sessions.asym, 'lr');
      TL.runLaps(sessions.asym, 6);
      switchTab('asym'); renderAll();
    });

    // 实验三
    $('#rep-btn-load').addEventListener('click', () => { sessions.replace = TL.createSession('replace'); renderAll(); });
    $('#rep-btn-base').addEventListener('click', () => {
      const s = getSession('replace');
      TL.runLaps(s, Math.min(2, s.def.baselineLaps - s.lapNo));
      s.flags.baselineDone = true;
      renderAll();
    });
    $('#rep-btn-swap').addEventListener('click', () => {
      const s = getSession('replace');
      if (s.flags.replaced) { logMsg(s, '替换已执行；如需重来请点「载入局面」。'); }
      else TL.performIdentityReplace(s);
      renderAll();
    });
    $('#rep-btn-run').addEventListener('click', () => {
      const s = getSession('replace');
      const already = s.lapNo;
      TL.runLaps(s, Math.max(0, Math.min(8, s.def.retestLaps + 2 - already)));
      s.flags.retestDone = true;
      renderAll();
    });
    $('#rep-btn-all').addEventListener('click', () => {
      sessions.replace = TL.createSession('replace');
      TL.runLaps(sessions.replace, 2);
      sessions.replace.flags.baselineDone = true;
      TL.performIdentityReplace(sessions.replace);
      TL.runLaps(sessions.replace, 8);
      sessions.replace.flags.retestDone = true;
      switchTab('replace'); renderAll();
    });
    $$('#rep-view button').forEach(b => b.addEventListener('click', () => {
      repView = b.dataset.view;
      $$('#rep-view button').forEach(x => x.classList.toggle('active', x === b));
      renderReplace();
    }));

    // 复核台
    $('#rev-btn-load').addEventListener('click', () => {
      if (window.TIRE_LAB_PRACTICE_SCENARIO) {
        loadReviewScenario(window.TIRE_LAB_PRACTICE_SCENARIO);
      } else {
        $('#rev-method').innerHTML = '<span class="badge-bad">未找到内置练习数据 data/practice_scenario.js，请先运行 node tools/generate_data.js，或导入场景 JSON。</span>';
      }
    });
    $('#rev-btn-run').addEventListener('click', () => {
      if (reviewScenario) loadReviewScenario(reviewScenario);
      else $('#rev-btn-load').click();
    });
    $('#rev-file').addEventListener('change', e => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        try { loadReviewScenario(JSON.parse(String(reader.result))); }
        catch (err) { $('#rev-method').innerHTML = '<span class="badge-bad">JSON 解析失败：' + esc(err.message) + '</span>'; }
      };
      reader.readAsText(file);
    });

    // 维修追查页
    $('#fg-btn-run').addEventListener('click', () => { runForensics(); });
    $('#fg-btn-replay').addEventListener('click', () => {
      const R = runForensics();
      if (R) {
        const box = $('#fg-handoff');
        box.classList.remove('fg-flash');
        void box.offsetWidth;
        box.classList.add('fg-flash');
      }
    });
    $('#fg-btn-regression').addEventListener('click', () => {
      const R = runForensics();
      if (R) {
        const box = $('#fg-regression');
        box.classList.remove('fg-flash');
        void box.offsetWidth;
        box.classList.add('fg-flash');
      }
    });
    $('#fg-btn-export').addEventListener('click', exportLedger);
    $('#chk-main-diag').addEventListener('change', syncMainDiag);

    // 窗口尺寸变化重绘
    let resizeTimer = null;
    window.addEventListener('resize', () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(renderAll, 180); });

    // 首帧前自动完成一次完整追查，打开「维修追查」页即见结论
    runForensics();
    renderAll();
    // 打开即进入混合软硬胎试车组并自动开始，满足“打开就能开始”
    setTimeout(() => { if (!player.timer) startInfinite(); }, 600);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
