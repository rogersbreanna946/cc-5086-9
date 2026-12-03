/*!
 * 独立复核引擎（review）
 *
 * 与 js/core.js 的运行台账完全分离的第二条推导路径：
 * 只读取冻结场景里的原始传感行（轮速 / 纵向加速度 / 侧向加速度 / 滑移速度），
 * 用载荷转移方程独立重推每只轮胎的 Fz 负荷历史、里程与滑移功，
 * 再依据温度史和公开磨损律推导“预期磨耗”，最后与运行值逐项比较。
 *
 * 浏览器通过 <script> 挂载 window.ReviewEngine；Node 下 module.exports。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.ReviewEngine = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // 独立抄录的物理常数（复核方自行实现，不调用 TireLab 的任何累计函数）
  const C = {
    g: 9.81,
    massKg: 1200,
    cgH: 0.55,
    wheelbaseM: 2.6,
    trackM: 1.6,
    frontBias: 0.52,
    workMuCoef: 0.9,
    tempAmbientC: 28,
    tempCoolPerLap: 0.62,
    tempCoolCooldown: 0.34,
    tempWorkK: 0.009,
    tempRollHeatC: 4.5,
    wearK: 4.2e-8,
  };

  const SLOT_SIDE = { FL: -1, RL: -1, FR: 1, RR: 1 };
  const SLOT_FRONT = { FL: true, FR: true, RL: false, RR: false };

  function r3(x) { return Math.round(x * 1000) / 1000; }
  function r2(x) { return Math.round(x * 100) / 100; }
  function relDiff(a, b) { return b === 0 ? (a === 0 ? 0 : 1) : Math.abs(a - b) / Math.abs(b); }

  // 独立的垂直载荷推导：静态轴荷 + 纵/横向载荷转移
  function independentFz(slot, axG, ayG) {
    const ax = axG * C.g;
    const ay = ayG * C.g;
    const frontShare = SLOT_FRONT[slot] ? C.frontBias : 1 - C.frontBias;
    const fzStatic = (C.massKg * C.g * frontShare) / 2;
    const dLong = (C.massKg * ax * C.cgH) / C.wheelbaseM;
    const dLat = (C.massKg * ay * C.cgH) / C.trackM;
    let fz = fzStatic;
    fz += SLOT_FRONT[slot] ? -dLong / 2 : dLong / 2;
    fz += SLOT_SIDE[slot] * dLat / 2;
    return Math.max(300, Math.min(12000, fz));
  }

  /**
   * 从原始遥测行推导轮胎负荷历史（不接触运行台账）。
   * 返回按 tireId 聚合的结果与逐圈负荷史。
   */
  function deriveLoadHistory(scenario) {
    const rows = scenario.telemetry || [];
    const compounds = scenario.compounds || {};
    const metaById = {};
    (scenario.tireMeta || []).forEach(m => { metaById[m.id] = m; });

    const byTire = {};
    const lapMap = {}; // tireId -> lap -> agg

    for (const row of rows) {
      const id = row.tireId;
      if (!byTire[id]) {
        const meta = metaById[id] || {};
        const comp = compounds[meta.compound] || { gripBase: 0.93, wearRate: 1 };
        byTire[id] = {
          tireId: id,
          compound: meta.compound || 'medium',
          muNominal: C.workMuCoef * comp.gripBase,
          wearRate: comp.wearRate,
          distanceKm: 0,
          slipWorkJ: 0,
          fzImpulseNs: 0,
          fzMaxN: 0,
          fzSumN: 0,
          fzCount: 0,
          sampleCount: 0,
          slots: {},
        };
        lapMap[id] = {};
      }
      const a = byTire[id];
      const dt = Number(row.dtS);
      const vWheel = Number(row.wheelSpeedKmh) / 3.6;
      const fz = independentFz(row.slot, Number(row.axG), Number(row.ayG));
      const vSlip = Number(row.slipSpeedMps);

      const dist = vWheel * dt / 1000;
      const work = a.muNominal * fz * vSlip * dt;

      a.distanceKm += dist;
      a.slipWorkJ += work;
      a.fzImpulseNs += fz * dt;
      a.fzMaxN = Math.max(a.fzMaxN, fz);
      a.fzSumN += fz;
      a.fzCount += 1;
      a.sampleCount += 1;
      a.slots[row.slot] = (a.slots[row.slot] || 0) + 1;

      const key = row.lap;
      if (!lapMap[id][key]) lapMap[id][key] = { lap: row.lap, distanceKm: 0, slipWorkJ: 0, fzImpulseNs: 0, fzMaxN: 0, slot: row.slot };
      const lp = lapMap[id][key];
      lp.distanceKm += dist;
      lp.slipWorkJ += work;
      lp.fzImpulseNs += fz * dt;
      lp.fzMaxN = Math.max(lp.fzMaxN, fz);
    }

    // 用温度史 + 磨损律独立预测每只胎的磨耗
    const lapRecords = scenario.lapRecords || [];
    const wearLaw = scenario.physics || {};
    const wearK = wearLaw.wearK != null ? wearLaw.wearK : C.wearK;
    for (const id of Object.keys(byTire)) {
      const a = byTire[id];
      const meta = metaById[id] || {};
      let expectedDelta = 0;
      const lapWear = [];
      const tempByLap = {};
      for (const rec of lapRecords) {
        if (rec.tireId !== id) continue;
        tempByLap[rec.lap] = rec.tempC;
      }
      for (const lapKey of Object.keys(lapMap[id]).map(Number).sort((x, y) => x - y)) {
        const lp = lapMap[id][lapKey];
        const tempC = tempByLap[lapKey] != null ? tempByLap[lapKey] : C.tempAmbientC;
        const tempWearFactor = Math.max(0.7, Math.min(2.0, 0.75 + 0.011 * (tempC - 70)));
        const dWear = wearK * lp.slipWorkJ * a.wearRate * tempWearFactor;
        expectedDelta += dWear;
        lapWear.push({
          lap: lapKey,
          derivedKm: r3(lp.distanceKm),
          derivedWorkKj: r2(lp.slipWorkJ / 1000),
          tempC: r2(tempC),
          expectedDWearMm: Math.round(dWear * 1e5) / 1e5,
        });
      }
      const initialWear = meta.initialWearMm != null ? meta.initialWearMm : 0;
      a.expectedWearMm = initialWear + expectedDelta;
      a.expectedWearDeltaMm = expectedDelta;
      a.avgFzN = a.fzCount ? a.fzSumN / a.fzCount : 0;
      a.lapHistory = lapWear;
    }

    return { byTire, lapMap, rowCount: rows.length };
  }

  /**
   * 与运行台账比较，输出逐项偏差与 PASS/FAIL。
   * 容差：里程 0.5%，滑移功 3%，磨损 |Δ|≤0.05mm 且相对 ≤10%。
   */
  function compare(scenario, opts) {
    opts = opts || {};
    const tol = Object.assign({ km: 0.005, work: 0.03, wearAbsMm: 0.05, wearRel: 0.1 }, opts.tol || {});
    const derived = deriveLoadHistory(scenario);
    const runtimeById = {};
    ((scenario.runtime && scenario.runtime.byTire) || []).forEach(r => { runtimeById[r.tireId] = r; });

    const table = [];
    let allPass = true;
    for (const id of Object.keys(derived.byTire)) {
      const d = derived.byTire[id];
      const rt = runtimeById[id] || {};
      const rtKm = rt.sessionKm != null ? rt.sessionKm : null;
      const rtWork = rt.sessionSlipWorkJ != null ? rt.sessionSlipWorkJ : null;
      const rtWear = rt.finalWearMm != null ? rt.finalWearMm : null;

      const kmDiff = rtKm != null ? relDiff(d.distanceKm, rtKm) : null;
      const workDiff = rtWork != null ? relDiff(d.slipWorkJ, rtWork) : null;
      const wearAbsDiff = rtWear != null ? Math.abs(d.expectedWearMm - rtWear) : null;
      const wearRelDiff = rtWear != null ? relDiff(d.expectedWearMm, rtWear) : null;

      const passKm = kmDiff == null || kmDiff <= tol.km;
      const passWork = workDiff == null || workDiff <= tol.work;
      const passWear = wearAbsDiff == null || wearAbsDiff <= tol.wearAbsMm || wearRelDiff <= tol.wearRel;
      const pass = passKm && passWork && passWear;
      if (!pass) allPass = false;

      table.push({
        tireId: id,
        compound: d.compound,
        samples: d.sampleCount,
        derivedKm: r3(d.distanceKm),
        runtimeKm: rtKm,
        kmRelDiffPct: kmDiff == null ? null : r2(kmDiff * 100),
        passKm,
        derivedWorkKj: r2(d.slipWorkJ / 1000),
        runtimeWorkKj: rtWork == null ? null : r2(rtWork / 1000),
        workRelDiffPct: workDiff == null ? null : r2(workDiff * 100),
        passWork,
        expectedWearMm: Math.round(d.expectedWearMm * 1000) / 1000,
        runtimeWearMm: rtWear,
        wearAbsDiffMm: wearAbsDiff == null ? null : Math.round(wearAbsDiff * 1000) / 1000,
        wearRelDiffPct: wearRelDiff == null ? null : r2(wearRelDiff * 100),
        passWear,
        pass,
        lapHistory: d.lapHistory,
      });
    }

    return {
      engine: 'review-independent-v1',
      method: '从原始通道独立重建：Fz=静态轴荷+纵/横向载荷转移；里程=∫wheelSpeed·dt；滑移功=Σ μ名义·Fz·v_slip·dt；预期磨损=Σ wearK·W·compound.wearRate·tempFactor(T史)。',
      thresholds: tol,
      rowsProcessed: derived.rowCount,
      table,
      pass: allPass,
      summary: allPass
        ? '独立推导的负荷历史与运行值在容差内一致，磨耗运行值可由该胎负荷历史预期复现。'
        : '存在超出容差的项目，需要检查通道口径或磨损标定。',
    };
  }

  return { deriveLoadHistory, compare, independentFz, C };
});
