/*!
 * 轮胎磨耗身份实验室 —— 维修追查 / 诊断取证模块（零依赖，浏览器 / Node 通用）
 *
 * 对应追查链：
 *   维修记录（交接单 + RFID）── 轮胎标识（tireId）── 求值缓存（EvalCache）
 *     → 以按胎号重建的磨耗史为参照，反查错误轮位及其适用范围
 *     → 保存随轮胎身份走的磨耗账本，并回放一次交换两轮（FR↔RL）的维修
 *     → 关闭热模型重测，分离“缓存错位”与“短时温度影响”
 *     → 可开关诊断记录：输入 / 关键中间量 / 最终负荷历史全链路并标出首个异常
 *     → 交换前后轮数据后定位首个不合理磨耗区间
 *     → 探针禁用后复核负荷历史仍给出修复结果
 *     → 同一条驾驶输入重跑，沿赛道定位结果变化最大的分段
 *     → 左右互换不对称胎回归：磨损随轮胎身份迁移
 *
 * 本模块不修改 js/core.js 的权威记账；core 的 runLap 只在 session.tracer 存在时
 * 发出探针事件，探针关闭 / 不挂载时数值路径与原来逐位一致。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Forensics = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const SLOTS = ['FL', 'FR', 'RL', 'RR'];
  const SLOT_NAMES = { FL: '左前', FR: '右前', RL: '左后', RR: '右后' };
  // 前后轴数据对调映射：同侧前↔后（FL↔RL、FR↔RR）
  const AXLE_SWAP_MAP = { FL: 'RL', RL: 'FL', FR: 'RR', RR: 'FR' };

  function round(x, n) {
    const p = Math.pow(10, n || 0);
    return Math.round(x * p) / p;
  }
  function deepClone(o) { return JSON.parse(JSON.stringify(o)); }

  // 内置维修交接记录（与 data/maintenance_records.json 同源；file:// 直开且未加载
  // data/maintenance_records.js 时作为兜底）
  const DEFAULT_MAINTENANCE = {
    format: 'tire-maintenance-log/1',
    scenarioId: 'mixed',
    scenarioName: '混合软硬胎试车组',
    seed: 20261203,
    records: [
      {
        maintenanceId: 'MIX-MNT-20261203-01',
        kind: 'swap-two-wheels',
        title: '混合组第 4 圈后交换两轮：右前软胎 S2 ⇄ 左后硬胎 H1',
        atLap: 4,
        effectiveAfterLap: 4,
        slots: ['FR', 'RL'],
        beforeMount: { FL: 'T-S1', FR: 'T-S2', RL: 'T-H1', RR: 'T-H2' },
        afterMount: { FL: 'T-S1', FR: 'T-H1', RL: 'T-S2', RR: 'T-H2' },
        handoff: {
          FR: { incomingTireId: 'T-H1', rfid: 'RFID-HARD-H1', compound: 'hard', fromSlot: 'RL', baselineWearMm: 0.12 },
          RL: { incomingTireId: 'T-S2', rfid: 'RFID-SOFT-S2', compound: 'soft', fromSlot: 'FR', baselineWearMm: 1.18 },
        },
        reason: '追查演练操作：混合软硬胎试车组第 4 圈后仅交换两轮（FR↔RL），复现换胎后旧磨损重新出现并核对求值缓存键。',
        technician: 'solo-manager',
        recordSource: 'maintenance-handoff-sheet',
        rfidVerified: true,
      },
    ],
  };

  // ---------------------------------------------------------------- 可开关诊断探针

  /**
   * 诊断记录器。enabled=false 时 emit 为廉价空操作；探针是纯观察者，不参与任何累计。
   * 事件分三类并以 lap/seg/slot/tireId 互相链接：
   *   segment：驾驶输入 + 关键中间量（Fz/滑移/功样本）
   *   lap    ：圈末权威记录（温度/磨损/肩磨/抓地分解）
   *   final-history：最终轮胎负荷历史汇总
   */
  function createTracer(opts) {
    opts = opts || {};
    const tr = {
      runId: opts.runId || 'diagnostic-run',
      enabled: opts.enabled !== false,
      events: [],
      anomalies: [],
      firstAnomaly: null,
      counts: { segment: 0, lap: 0, final: 0 },
      emit(kind, payload) {
        if (!this.enabled) return;
        const rec = Object.assign({ seq: this.events.length + 1, kind }, payload || {});
        if (kind === 'segment') this.counts.segment += 1;
        else if (kind === 'lap') {
          this.counts.lap += 1;
          // 探针自带的单调性检查：权威磨耗只应不减
          if (payload && payload.wearAfterMm < payload.wearBeforeMm - 1e-6) {
            this.markAnomaly({
              kind: 'wear_decrease', lap: payload.lap, slot: payload.slot, tireId: payload.tireId,
              location: 'L' + payload.lap + ' · ' + SLOT_NAMES[payload.slot] + ' ' + payload.slot,
              detail: '圈末磨损读数倒退：' + payload.wearBeforeMm + ' -> ' + payload.wearAfterMm + ' mm',
            });
          }
        } else if (kind === 'final-history') this.counts.final += 1;
        this.events.push(rec);
      },
      markAnomaly(a) {
        const item = Object.assign({ seq: this.anomalies.length + 1 }, a);
        this.anomalies.push(item);
        if (!this.firstAnomaly) this.firstAnomaly = item;
        return item;
      },
      attachFinalHistory(loadHistory) {
        this.emit('final-history', { loadHistory });
      },
      toJSON() {
        return {
          format: 'tire-wear-diagnostic-trace/1',
          runId: this.runId,
          enabled: this.enabled,
          counts: this.counts,
          firstAnomaly: this.firstAnomaly,
          anomalies: this.anomalies,
          events: this.events,
        };
      },
    };
    return tr;
  }

  // ---------------------------------------------------------------- 维修交接链

  function normalizeMaintenance(input) {
    if (!input) return deepClone(DEFAULT_MAINTENANCE);
    if (typeof input === 'string') return JSON.parse(input);
    return input;
  }

  function applySwapToMount(mount, rec) {
    const pair = rec.slots;
    const next = Object.assign({}, mount);
    const a = pair[0], b = pair[1];
    const ia = next[a], ib = next[b];
    next[a] = ib;
    next[b] = ia;
    return next;
  }

  /** 把维修记录按圈次重放为挂载时间线（动作在 effectiveAfterLap 圈完成后生效）。 */
  function buildHandoffChain(maintenance, baselineMount) {
    const records = (maintenance.records || []).slice()
      .sort((a, b) => a.effectiveAfterLap - b.effectiveAfterLap);
    let mount = Object.assign({}, baselineMount);
    const timeline = [{ afterLap: 0, maintenanceId: null, mount: Object.assign({}, mount) }];
    const steps = [];
    for (const rec of records) {
      const before = Object.assign({}, mount);
      mount = applySwapToMount(mount, rec);
      timeline.push({ afterLap: rec.effectiveAfterLap, maintenanceId: rec.maintenanceId, mount: Object.assign({}, mount) });
      steps.push({
        maintenanceId: rec.maintenanceId, kind: rec.kind, atLap: rec.atLap,
        effectiveAfterLap: rec.effectiveAfterLap, slots: rec.slots.slice(),
        beforeMount: before, afterMount: Object.assign({}, mount),
        handoff: rec.handoff || null, rfidVerified: !!rec.rfidVerified,
      });
    }
    function mountAtLap(lap) {
      let m = timeline[0].mount;
      for (const t of timeline) if (t.afterLap < lap) m = t.mount;
      return m;
    }
    return { records, timeline, steps, mountAtLap };
  }

  /**
   * 从维修交接反查错误轮位：给定异常所在圈/轮位与异常读数携带的轮胎身份，
   * 沿交接链求该轮位“应挂”的胎，以及异常身份此刻实际所在轮位。
   */
  function reverseSlotLookup(chain, query) {
    const expectedMount = chain.mountAtLap(query.lap);
    const expectedTire = expectedMount[query.slot];
    const out = {
      query,
      slotName: SLOT_NAMES[query.slot],
      expectedTireAtSlot: expectedTire,
      chainSteps: chain.steps.length,
      mismatch: false,
      diagnosis: '',
    };
    if (query.observedTireId && query.observedTireId !== expectedTire) {
      const actualSlot = SLOTS.find(sl => expectedMount[sl] === query.observedTireId) || null;
      out.mismatch = true;
      out.observedTireId = query.observedTireId;
      out.actualSlotAtLap = actualSlot;
      out.actualSlotName = actualSlot ? SLOT_NAMES[actualSlot] : null;
      out.movingStep = chain.steps.find(st => st.slots.indexOf(query.slot) >= 0) || null;
      out.diagnosis = '交接链显示 L' + query.lap + ' ' + SLOT_NAMES[query.slot] + ' ' + query.slot +
        ' 应挂载 ' + expectedTire + '（' + (out.movingStep ? out.movingStep.maintenanceId : '无记录') +
        '）；异常读数携带的身份是 ' + query.observedTireId + '，该胎在 L' + query.lap +
        ' 实际位于 ' + (actualSlot ? SLOT_NAMES[actualSlot] + ' ' + actualSlot : '未知轮位') +
        '。即旧磨损属于被换走的身份，被错误地记到了当前轮位。';
    } else {
      out.diagnosis = '交接链与观测一致：L' + query.lap + ' ' + SLOT_NAMES[query.slot] + ' ' + query.slot +
        ' = ' + expectedTire + '，不存在交接反查意义上的错误轮位。';
    }
    return out;
  }

  /**
   * 检验“从维修交接反查错误轮位”的适用范围：
   * 会话动作日志中的每次换位都必须能对齐到带 RFID 的交接记录；
   * 反过来，纸单导入的记录也应能在动作日志中找到对应动作。
   */
  function assessHandoffScope(maintenance, actions) {
    const recs = maintenance.records || [];
    const actionSwaps = (actions || []).filter(a => a.type === 'swap' || a.type === 'rotation');
    const covered = [];
    const missingRecords = [];
    for (const a of actionSwaps) {
      let match = null;
      if (a.type === 'swap') {
        const keyA = (a.slots || []).slice().sort().join('|');
        match = recs.find(r => r.effectiveAfterLap === a.lap && r.slots && r.slots.slice().sort().join('|') === keyA);
      } else {
        match = recs.find(r => r.kind === 'rotation-' + a.kind && r.effectiveAfterLap === a.lap);
      }
      if (match) {
        covered.push({ actionSeq: a.seq, lap: a.lap, type: a.type, kind: a.kind || null, maintenanceId: match.maintenanceId });
      } else {
        missingRecords.push({
          actionSeq: a.seq, lap: a.lap, type: a.type, kind: a.kind || null, slots: a.slots || null,
          limitation: '会话执行了换位但没有对应的维修交接单：反查无法核对 RFID 交接，只能依赖动作日志重放。',
        });
      }
    }
    const extraRecords = [];
    for (const r of recs) {
      const used = actionSwaps.some(a => {
        if (a.type === 'swap' && r.slots) {
          return a.lap === r.effectiveAfterLap &&
            (a.slots || []).slice().sort().join('|') === r.slots.slice().sort().join('|');
        }
        return a.type === 'rotation' && r.kind === 'rotation-' + a.kind && a.lap === r.effectiveAfterLap;
      });
      if (!used) {
        extraRecords.push({ maintenanceId: r.maintenanceId, note: '交接记录存在，但当前会话动作日志没有对应动作（纸单导入 / 外部回放场景）。' });
      }
    }
    const complete = recs.length > 0 && missingRecords.length === 0;
    return {
      applicable: complete,
      mode: complete ? 'handoff-chain-complete' : (covered.length > 0 ? 'partial-coverage' : 'no-handoff-coverage'),
      covered, missingRecords, extraRecords,
      scopeNote: '从维修交接反查错误轮位仅在以下条件同时满足时可直接定罪：①每次换位都有带 RFID 的交接记录且圈次/轮位可对齐；②动作按时间有序、无漏记；③求值缓存与台账消费同一条挂载链。' +
        'UI 临时换位未补维修单、RFID 冲突或记录缺失时，反查只能给出候选轮位；最终裁决必须以按 tireId（胎号/RFID）重建的磨耗史为参照。',
    };
  }

  // ---------------------------------------------------------------- RFID 标识一致性

  /**
   * 以场景定义 / 会话中的权威 tireId→RFID 表为基准，核对维修交接记录：
   * ①beforeMount 与场景基线挂载一致；②afterMount 等于对 beforeMount 执行记录中的交换；
   * ③每条 handoff 声明的 RFID 与 incomingTireId 的权威 RFID 一致；④rfidVerified 不为 false。
   */
  function assessRfidConsistency(TL, maintenance, session) {
    const conflicts = [];
    const records = maintenance.records || [];
    const refSession = session || TL.createSession(maintenance.scenarioId || 'mixed');
    const rfidById = {};
    for (const id of Object.keys(refSession.tires)) rfidById[id] = refSession.tires[id].rfid;
    for (const rec of records) {
      if (rec.beforeMount) {
        for (const slot of SLOTS) {
          const recordTire = rec.beforeMount[slot];
          const baselineTire = refSession.baseline.mount[slot];
          if (recordTire && baselineTire && recordTire !== baselineTire) {
            conflicts.push({ maintenanceId: rec.maintenanceId, type: 'before_mount_mismatch', slot, recordTire, baselineTire });
          }
        }
      }
      if (rec.slots && rec.beforeMount && rec.afterMount) {
        const expectAfter = applySwapToMount(rec.beforeMount, rec);
        for (const slot of SLOTS) {
          if (rec.afterMount[slot] !== expectAfter[slot]) {
            conflicts.push({ maintenanceId: rec.maintenanceId, type: 'after_mount_swap_inconsistent', slot, record: rec.afterMount[slot], expected: expectAfter[slot] });
          }
        }
      }
      if (rec.handoff) {
        for (const slot of Object.keys(rec.handoff)) {
          const h = rec.handoff[slot];
          if (h && h.incomingTireId && h.rfid && rfidById[h.incomingTireId] && h.rfid !== rfidById[h.incomingTireId]) {
            conflicts.push({ maintenanceId: rec.maintenanceId, type: 'rfid_mismatch', slot, tireId: h.incomingTireId, recordRfid: h.rfid, authoritativeRfid: rfidById[h.incomingTireId] });
          }
        }
      }
      if (rec.rfidVerified === false) {
        conflicts.push({ maintenanceId: rec.maintenanceId, type: 'rfid_not_verified' });
      }
    }
    return { ok: conflicts.length === 0, conflicts, rfidById };
  }

  // ---------------------------------------------------------------- 随胎走的磨耗账本

  function createWearLedger(TL, session, meta) {
    meta = meta || {};
    const tires = {};
    for (const id of Object.keys(session.tires)) {
      const t = session.tires[id];
      const base = session.baseline.tires[id];
      const entries = TL.tireLapHistory(session, id).map(r => ({
        lap: r.lap,
        interval: 'L' + (r.lap - 1) + '->L' + r.lap,
        slot: r.slot, // 该圈该胎的挂载轮位（位置信息随条目留痕，但记账主键是 tireId）
        lineId: r.lineId,
        cooling: r.cooling,
        distKm: r.distKm,
        slipWorkJ: r.slipWorkJ,
        tempBeforeC: r.tempBeforeC,
        tempC: r.tempC,
        wearBeforeMm: r.wearBeforeMm,
        wearAfterMm: r.wearAfterMm,
        dWearMm: r.dWearMm,
        shoulderAmm: r.shoulderA,
        shoulderBmm: r.shoulderB,
        gripPct: r.gripPct,
      }));
      tires[id] = {
        tireId: id,
        rfid: t.rfid,
        label: t.label,
        compound: t.compound,
        asymBias: t.asymBias || 1,
        heavyShoulder: t.heavyShoulder || 'A',
        accountingKey: 'tireId',
        initial: {
          slot: SLOTS.find(sl => session.baseline.mount[sl] === id),
          ageKm: base.ageKm, wearMm: base.wearMm,
          shoulders: deepClone(base.shoulders), tempC: base.tempC,
        },
        final: {
          slot: SLOTS.find(sl => session.mount[sl] === id),
          ageKm: round(t.ageKm, 2), wearMm: round(t.wearMm, 4),
          shoulders: deepClone(t.shoulders), tempC: round(t.tempC, 2),
        },
        entries,
        totals: {
          sessionKm: round(t.sessionKm, 3),
          sessionSlipWorkJ: round(t.sessionSlipWorkJ, 1),
          sessionWearDeltaMm: round(t.sessionWearDelta, 5),
        },
      };
    }
    return {
      format: 'tire-following-wear-ledger/1',
      ledgerPrinciple: '磨耗账本以 tireId（RFID 身份）为主键；每条圈记录携带当时 slot 仅表示挂载位置。交换两轮后账本不拆分、不回填到轮位，历史随轮胎身份迁移。',
      runId: meta.runId || 'wear-ledger',
      scenarioId: session.def.id,
      scenarioName: session.def.name,
      seed: session.def.seed,
      lineId: session.lineId,
      lapNo: session.lapNo,
      baselineMount: deepClone(session.baseline.mount),
      finalMount: deepClone(session.mount),
      maintenance: meta.maintenance ? (meta.maintenance.records || []) : [],
      tireMountTrail: Object.keys(session.tires).map(id => ({
        tireId: id,
        trail: TL.mountTrail(session, id).map(p => ({ lap: p.lap, slot: p.slot })),
      })),
      tires,
    };
  }

  /** 用维修记录回放交换两轮，并把账本每条记录的 (lap,slot) 与重放挂载链交叉核对。 */
  function replayMaintenanceOnLedger(ledger, maintenance) {
    const chain = buildHandoffChain(maintenance, ledger.baselineMount);
    const mismatches = [];
    let entriesChecked = 0;
    for (const id of Object.keys(ledger.tires)) {
      const tire = ledger.tires[id];
      for (const e of tire.entries) {
        entriesChecked += 1;
        const m = chain.mountAtLap(e.lap);
        const expectedSlot = SLOTS.find(sl => m[sl] === id);
        if (expectedSlot !== e.slot) {
          mismatches.push({ tireId: id, lap: e.lap, entrySlot: e.slot, expectedSlot });
        }
      }
    }
    const swapChecks = chain.steps.map(st => {
      const [a, b] = st.slots;
      const tireAtA = st.beforeMount[a];
      const tireAtB = st.beforeMount[b];
      const slotsFor = (id, predicate) => Array.from(new Set(
        ledger.tires[id].entries.filter(e => predicate(e)).map(e => e.slot)
      ));
      const beforeSlots = slotsFor(tireAtA, e => e.lap <= st.effectiveAfterLap);
      const afterSlots = slotsFor(tireAtA, e => e.lap > st.effectiveAfterLap);
      const otherBefore = slotsFor(tireAtB, e => e.lap <= st.effectiveAfterLap);
      const otherAfter = slotsFor(tireAtB, e => e.lap > st.effectiveAfterLap);
      return {
        maintenanceId: st.maintenanceId,
        slots: st.slots,
        tireAtA: tireAtA, tireAtB: tireAtB,
        tireAtASlotsBefore: beforeSlots, tireAtASlotsAfter: afterSlots,
        tireAtBSlotsBefore: otherBefore, tireAtBSlotsAfter: otherAfter,
        identityContinuous:
          beforeSlots.length > 0 && afterSlots.length > 0 &&
          afterSlots.every(sl => sl === b) &&
          otherBefore.length > 0 && otherAfter.length > 0 &&
          otherAfter.every(sl => sl === a),
      };
    });
    return {
      ok: mismatches.length === 0 && swapChecks.length > 0 && swapChecks.every(c => c.identityContinuous),
      replayedSteps: chain.steps,
      mismatches,
      entriesChecked,
      swapChecks,
    };
  }

  // ---------------------------------------------------------------- 求值缓存与错位复现

  function createEvalCache(opts) {
    opts = opts || {};
    return {
      keyBy: opts.keyBy || 'tireId',
      entries: new Map(),
      stats: { hits: 0, misses: 0, staleReads: 0, invalidations: 0 },
      keyFor(slot, tireId) { return this.keyBy === 'slot' ? 'slot:' + slot : 'tire:' + tireId; },
      get(key) {
        const e = this.entries.get(key);
        if (e) { this.stats.hits += 1; return e; }
        this.stats.misses += 1;
        return null;
      },
      set(key, val) { this.entries.set(key, val); },
      invalidateSlot(slot) {
        for (const k of Array.from(this.entries.keys())) {
          if (k === 'slot:' + slot) { this.entries.delete(k); this.stats.invalidations += 1; }
        }
      },
    };
  }

  function authoritativeWearBefore(session, tireId, lap) {
    const prior = session.lapRecords.filter(r => r.tireId === tireId && r.lap < lap);
    if (prior.length) return prior[prior.length - 1].wearAfterMm;
    return session.baseline.tires[tireId].wearMm;
  }

  /**
   * 逐圈重放“磨耗求值缓存”。
   * keyBy='slot' 且不在换位时失效 —— 遗留错误实现：缓存按轮位键保存累计磨损，
   * 交换两轮后槽位缓存仍命中旧身份条目，旧磨损在新胎名下重现（缓存错位）。
   * keyBy='tireId' —— 修复：缓存按轮胎身份键，历史随胎走，与权威台账一致。
   * keyBy='slot' + invalidateOnSwap —— 另一种修复（换位即失效，未命中时从权威史重建基线）。
   */
  function replayCachedEvaluation(TL, session, opts) {
    opts = opts || {};
    const keyBy = opts.keyBy || 'tireId';
    const invalidateOnSwap = !!opts.invalidateOnSwap;
    const cache = createEvalCache({ keyBy });
    const mount = Object.assign({}, session.baseline.mount);
    const events = session.actions.filter(a => a.type === 'swap' || a.type === 'rotation');
    let ai = 0;
    const anomalies = [];
    const rows = [];
    const swapEvents = [];

    for (let L = 1; L <= session.lapNo; L++) {
      while (ai < events.length && events[ai].lap < L) {
        const a = events[ai];
        if (a.type === 'swap') {
          const [x, y] = a.slots;
          const ix = mount[x], iy = mount[y];
          mount[x] = iy; mount[y] = ix;
          if (invalidateOnSwap) { cache.invalidateSlot(x); cache.invalidateSlot(y); }
          swapEvents.push({ lap: a.lap, kind: 'swap', slots: a.slots.slice() });
        } else {
          const next = Object.assign({}, mount);
          for (const [x, y] of TL.ROTATIONS[a.kind].pairs) {
            next[x] = mount[y]; next[y] = mount[x];
            if (invalidateOnSwap) { cache.invalidateSlot(x); cache.invalidateSlot(y); }
          }
          Object.keys(next).forEach(k => { mount[k] = next[k]; });
          swapEvents.push({ lap: a.lap, kind: 'rotation', rotationKind: a.kind });
        }
        ai += 1;
      }
      for (const slot of SLOTS) {
        const tireId = mount[slot];
        const rec = session.lapRecords.find(r => r.lap === L && r.slot === slot);
        if (!rec) continue;
        const key = cache.keyFor(slot, tireId);
        const cached = cache.get(key);
        const baseWear = cached ? cached.wearMm : authoritativeWearBefore(session, tireId, L);
        const reportedWear = baseWear + rec.dWearMm;
        let stale = false;
        if (cached && cached.tireId !== tireId) {
          stale = true;
          cache.stats.staleReads += 1;
          // 污染量 = 缓存中旧身份在交换边界的累计磨损 − 当前身份在同一时刻的权威累计磨损
          const authBefore = authoritativeWearBefore(session, tireId, L);
          const an = {
            kind: 'cache_slot_key_stale',
            lap: L, slot, slotName: SLOT_NAMES[slot], key,
            cachedTireId: cached.tireId, currentTireId: tireId,
            staleWearMm: round(cached.wearMm, 4),
            crossIdentityGapMm: round(cached.wearMm - authBefore, 4),
            baselineGapMm: round(cached.wearMm - authBefore, 4),
            reportedWearMm: round(reportedWear, 4),
            referenceWearMm: rec.wearAfterMm,
            errorMm: round(reportedWear - rec.wearAfterMm, 4),
            location: 'L' + L + ' · ' + SLOT_NAMES[slot] + ' ' + slot + ' · 求值缓存键 ' + key + ' 命中旧身份 ' + cached.tireId + ' 的条目',
          };
          anomalies.push(an);
        }
        cache.set(key, { tireId, wearMm: reportedWear, lap: L });
        rows.push({
          lap: L, slot, tireId, key, stale,
          reportedWearMm: round(reportedWear, 5),
          referenceWearMm: rec.wearAfterMm,
          dWearMm: rec.dWearMm,
        });
      }
    }
    const maxAbsErr = Math.max.apply(null, rows.map(r => Math.abs(r.reportedWearMm - r.referenceWearMm)).concat([0]));
    const finalErrors = {};
    for (const slot of SLOTS) {
      const r = rows.filter(x => x.slot === slot).pop();
      if (r) {
        finalErrors[slot] = {
          tireId: r.tireId,
          reportedWearMm: r.reportedWearMm,
          referenceWearMm: r.referenceWearMm,
          errorMm: round(r.reportedWearMm - r.referenceWearMm, 4),
        };
      }
    }
    // 供图表使用：每个被交换轮位的 报告值 vs 权威值 逐圈序列
    const series = {};
    for (const slot of SLOTS) {
      series[slot] = rows.filter(r => r.slot === slot).map(r => ({
        lap: r.lap, reported: r.reportedWearMm, reference: r.referenceWearMm, tireId: r.tireId, stale: r.stale,
      }));
    }
    return {
      keyBy, invalidateOnSwap,
      anomalies, firstAnomaly: anomalies[0] || null,
      rows, series, swapEvents,
      cacheStats: cache.stats,
      maxAbsErrMm: round(maxAbsErr, 5),
      finalErrors,
    };
  }

  // ---------------------------------------------------------------- 前后轮数据交换审计

  /**
   * 实验 A（磨损律口径）：把前后轴的“磨耗区间数据”成对交换（FL↔RL、FR↔RR），
   * 而目的轮位登记的轮胎化合物与自身负荷/温度史不变（模拟前后轮数据接反）。
   * 逐区间用该轮位自身滑移功 + 登记化合物磨损率 + 温度因子独立预期增量，
   * 与被交换进来的磨耗增量比较；偏离合理带即不合理区间，按圈次/轮位顺序取首个。
   */
  function analyzeAxleDataSwap(TL, session) {
    const recBySlotLap = {};
    for (const r of session.lapRecords) {
      if (!recBySlotLap[r.slot]) recBySlotLap[r.slot] = {};
      recBySlotLap[r.slot][r.lap] = r;
    }
    const intervals = [];
    for (const dest of SLOTS) {
      const src = AXLE_SWAP_MAP[dest];
      const registeredId = session.mount[dest];
      const comp = TL.COMPOUNDS[session.tires[registeredId].compound];
      const laps = Object.keys(recBySlotLap[dest] || {}).map(Number).sort((a, b) => a - b);
      for (const lap of laps) {
        const own = recBySlotLap[dest][lap];
        const swapped = (recBySlotLap[src] || {})[lap];
        if (!own || !swapped) continue;
        const tf = Math.max(0.7, Math.min(2.0, 0.75 + 0.011 * (own.tempC - 70)));
        const expectedDWear = TL.PHYS.wearK * own.slipWorkJ * comp.wearRate * tf;
        const actualDWear = swapped.dWearMm;
        const ratio = expectedDWear > 1e-12 ? actualDWear / expectedDWear : null;
        const unreasonable = ratio == null || ratio < 0.55 || ratio > 1.8;
        intervals.push({
          kind: 'axle_data_swap_law_interval',
          order: intervals.length,
          slot: dest, slotName: SLOT_NAMES[dest], lap,
          interval: 'L' + (lap - 1) + '->L' + lap,
          sourceSlot: src, sourceSlotName: SLOT_NAMES[src],
          swappedFromTireId: swapped.tireId,
          registeredTireId: registeredId,
          registeredCompound: session.tires[registeredId].compound,
          wearRate: comp.wearRate,
          ownWorkKj: round(own.slipWorkJ / 1000, 2),
          ownTempC: own.tempC,
          tempFactor: round(tf, 3),
          expectedDWearMm: round(expectedDWear, 5),
          swappedDWearMm: actualDWear,
          ratio: ratio == null ? null : round(ratio, 3),
          unreasonable,
          reason: !unreasonable ? null
            : (ratio == null ? 'missing_work'
              : ratio < 0.55 ? '交换进来的磨耗显著低于该轮位负荷/化合物应有的增量'
                : '交换进来的磨耗显著高于该轮位负荷/化合物应有的增量'),
          location: 'L' + lap + ' 区间 ' + SLOT_NAMES[dest] + ' ' + dest + '（数据来自 ' + SLOT_NAMES[src] + ' ' + src + '）',
        });
      }
    }
    const flags = intervals.filter(i => i.unreasonable)
      .sort((a, b) => a.lap - b.lap || SLOTS.indexOf(a.slot) - SLOTS.indexOf(b.slot));
    return {
      swapMap: AXLE_SWAP_MAP,
      rule: '目的轮位保留登记轮胎与自身负荷/温度史，磨耗增量改用对调轴的记录；预期 dWear=wearK·W·wearRate·tempFactor，合理带 [0.55,1.8]。',
      intervals,
      flags,
      first: flags[0] || null,
      flagCount: flags.length,
      totalIntervals: intervals.length,
    };
  }

  /**
   * 实验 B（台账链口径）：把轮位字段按前后轴映射重排后，按重映射轮位串联累计磨损读数，
   * 检查相邻区间的倒退 / 跨身份跳变。对含 FR↔RL 维修的事故运行，这会在维修边界
   * 暴露首个不合理区间。
   */
  function auditSlotChainSwapped(session, slotMap) {
    const streams = {};
    for (const r of session.lapRecords) {
      const key = slotMap ? (slotMap[r.slot] || r.slot) : r.slot;
      if (!streams[key]) streams[key] = [];
      streams[key].push(r);
    }
    const flags = [];
    for (const slot of SLOTS) {
      const list = (streams[slot] || []).slice().sort((a, b) => a.lap - b.lap);
      for (let i = 1; i < list.length; i++) {
        const a = list[i - 1];
        const b = list[i];
        const delta = round(b.wearAfterMm - a.wearAfterMm, 4);
        let reason = null;
        if (delta < -1e-4) reason = 'wear_decrease_after_front_rear_swap';
        else if (delta > 0.5) reason = 'implausible_wear_jump_across_identity';
        if (reason) {
          flags.push({
            kind: 'slot_chain_interval',
            slot, slotName: SLOT_NAMES[slot],
            interval: 'L' + a.lap + '->L' + b.lap,
            fromLap: a.lap, toLap: b.lap,
            deltaMm: delta,
            prevTireId: a.tireId, nextTireId: b.tireId,
            reason,
            location: '前后轮数据交换后 · ' + SLOT_NAMES[slot] + ' ' + slot + ' · 区间 L' + a.lap + '->L' + b.lap,
          });
        }
      }
    }
    flags.sort((x, y) => x.toLap - y.toLap || SLOTS.indexOf(x.slot) - SLOTS.indexOf(y.slot));
    return { slotMap: slotMap || null, flags, first: flags[0] || null };
  }

  // ---------------------------------------------------------------- 沿赛道变化定位

  /** 逐分段（20 段 × 200m）重算磨耗贡献，可只统计某圈之后（维修后）。 */
  function segmentWearContributions(TL, session, opts) {
    opts = opts || {};
    const tempBy = {};
    for (const r of session.lapRecords) tempBy[r.tireId + '@' + r.lap] = r.tempC;
    const segCount = TL.VEH.segCount;
    const acc = new Array(segCount).fill(0);
    const bySlot = {};
    for (const row of session.telemetry) {
      if (opts.lapAfter != null && row.lap <= opts.lapAfter) continue;
      const t = session.tires[row.tireId];
      const comp = TL.COMPOUNDS[t.compound];
      const fz = TL.deriveFz(row.slot, row.axG, row.ayG);
      const w = TL.PHYS.workMuCoef * comp.gripBase * fz * row.slipSpeedMps * row.dtS;
      const T = tempBy[row.tireId + '@' + row.lap];
      const tf = Math.max(0.7, Math.min(2.0, 0.75 + 0.011 * (T - 70)));
      const dw = TL.PHYS.wearK * w * comp.wearRate * tf;
      acc[row.seg] += dw;
      if (!bySlot[row.slot]) bySlot[row.slot] = new Array(segCount).fill(0);
      bySlot[row.slot][row.seg] += dw;
    }
    return {
      perSegMm: acc.map(v => round(v, 6)),
      bySlotMm: bySlot,
    };
  }

  function maxSegmentFromDiff(diff, TL) {
    let maxIdx = 0;
    for (let i = 1; i < diff.length; i++) if (diff[i] > diff[maxIdx]) maxIdx = i;
    const segLen = TL.VEH.segLengthM;
    return {
      seg: maxIdx,
      positionStartM: maxIdx * segLen,
      positionEndM: (maxIdx + 1) * segLen,
      positionLabel: (maxIdx * segLen) + '-' + ((maxIdx + 1) * segLen) + ' m',
      deltaMm: round(diff[maxIdx], 6),
    };
  }

  /** 同一条驾驶输入下两个重跑（如热模型开/关）逐分段磨耗结果的最大变化地点。 */
  function locateMaxTrackChange(TL, sessionA, sessionB, label) {
    const a = segmentWearContributions(TL, sessionA).perSegMm;
    const b = segmentWearContributions(TL, sessionB).perSegMm;
    const diff = a.map((v, i) => round(Math.abs(v - b[i]), 6));
    return { comparison: label || 'run-A vs run-B', perSegDiffMm: diff, maxSegment: maxSegmentFromDiff(diff, TL) };
  }

  /**
   * 缓存错位沿赛道的影响足迹：被交换两轮的最终报告误差是一个恒定身份基线污染量，
   * 按维修后各分段真实磨耗贡献占比把污染量分摊到 20 个赛道分段，
   * 得到“修复缓存键后沿赛道结果变化最大的地点”。
   */
  function locateCacheTrackFootprint(TL, session, swapAfterLap, faulty) {
    const post = segmentWearContributions(TL, session, { lapAfter: swapAfterLap });
    const diff = new Array(TL.VEH.segCount).fill(0);
    const allocation = {};
    for (const slot of ['FR', 'RL']) {
      const err = faulty.finalErrors[slot] ? Math.abs(faulty.finalErrors[slot].errorMm) : 0;
      const segArr = post.bySlotMm[slot] || new Array(TL.VEH.segCount).fill(0);
      const total = segArr.reduce((a, b) => a + b, 0);
      allocation[slot] = { contaminationMm: round(err, 4), postSwapWearTotalMm: round(total, 5) };
      if (total > 0) {
        for (let i = 0; i < TL.VEH.segCount; i++) diff[i] += err * (segArr[i] / total);
      }
    }
    const roundedDiff = diff.map(v => round(v, 6));
    return {
      comparison: 'slot-key cache misalignment vs tireId identity fix',
      method: '将交换轮位的恒定基线污染量按维修后逐分段磨耗贡献占比分摊',
      allocation,
      perSegDiffMm: roundedDiff,
      maxSegment: maxSegmentFromDiff(roundedDiff, TL),
    };
  }

  // ---------------------------------------------------------------- 不对称回归

  function runAsymRegression(TL) {
    const s = TL.createSession('asym');
    TL.rotate(s, 'lr');
    TL.runLaps(s, s.def.defaultLaps);
    const rep = TL.asymmetryReport(s);
    return {
      scenarioId: 'asym',
      scenarioName: s.def.name,
      seed: s.def.seed,
      action: 'rotate:lr（左右互换 FL↔FR、RL↔RR）',
      laps: s.lapNo,
      lineId: s.lineId,
      label: rep.label,
      labelZh: rep.labelZh,
      identityMigration: rep.identityMigration,
      conclusion: rep.conclusion,
      asymTires: rep.byIdentity.filter(r => r.asymBias > 1.5).map(r => ({
        tireId: r.tireId, rfid: r.rfid, heavyShoulder: r.heavyShoulder, asymBias: r.asymBias,
        slotBefore: r.slotBefore, slotAfter: r.slotAfter,
        heavyBeforeMm: r.heavyBeforeMm, heavyAfterMm: r.heavyAfterMm,
        heavyDeltaMm: r.heavyDeltaMm, lightDeltaMm: r.lightDeltaMm, identityBound: r.identityBound,
      })),
      controls: rep.byIdentity.filter(r => r.asymBias <= 1.5).map(r => ({
        tireId: r.tireId, heavyDeltaMm: r.heavyDeltaMm, lightDeltaMm: r.lightDeltaMm,
      })),
    };
  }

  // ---------------------------------------------------------------- 脚本化同输入重跑

  /**
   * 按维修记录的同一条驾驶输入脚本重跑混合组：
   * balanced 线 × (beforeLap 圈) → 执行记录中的两轮交换 → × afterLap 圈。
   * 种子固定，噪声流确定，保证各变体输入完全一致。
   */
  function runScriptedMixed(TL, opts) {
    opts = opts || {};
    const maintenance = normalizeMaintenance(opts.maintenance);
    const rec = maintenance.records[0];
    const s = TL.createSession('mixed', {
      thermalEnabled: opts.thermalEnabled !== false,
      tracer: opts.tracer || null,
    });
    const lapsBefore = rec.effectiveAfterLap || 4;
    const lapsAfter = opts.lapsAfter || 6;
    TL.runLaps(s, lapsBefore);
    TL.swapSlots(s, rec.slots[0], rec.slots[1], rec.reason);
    TL.runLaps(s, lapsAfter, opts.runLapOpts || {});
    return { session: s, rec, lapsBefore, lapsAfter };
  }

  function compareSessionHistories(TL, a, b) {
    const diffs = [];
    if (a.lapNo !== b.lapNo) diffs.push({ field: 'lapNo', a: a.lapNo, b: b.lapNo });
    if (JSON.stringify(a.lapRecords) !== JSON.stringify(b.lapRecords)) {
      diffs.push({ field: 'lapRecords', detail: '逐圈记录不一致（探针影响了数值路径）' });
    }
    if (JSON.stringify(a.telemetry) !== JSON.stringify(b.telemetry)) {
      diffs.push({ field: 'telemetry', detail: '遥测行不一致' });
    }
    for (const id of Object.keys(a.tires)) {
      const x = a.tires[id];
      const y = b.tires[id];
      for (const f of ['ageKm', 'sessionKm', 'sessionSlipWorkJ', 'slipWorkJ', 'wearMm', 'tempC', 'sessionWearDelta']) {
        if (Math.abs(x[f] - y[f]) > 1e-9) diffs.push({ field: id + '.' + f, a: x[f], b: y[f] });
      }
      if (JSON.stringify(x.shoulders) !== JSON.stringify(y.shoulders)) {
        diffs.push({ field: id + '.shoulders' });
      }
    }
    return { equal: diffs.length === 0, diffs };
  }

  // ---------------------------------------------------------------- 总编排

  /**
   * 执行完整追查链，返回结构化报告（确定性，无时间戳/随机量）。
   * opts: { maintenance, withTrace=true, thermalPrimary=true }
   */
  function runInvestigation(TL, opts) {
    opts = opts || {};
    const maintenance = normalizeMaintenance(opts.maintenance);
    const withTrace = opts.withTrace !== false;
    const thermalPrimary = opts.thermalPrimary !== false;
    const tracer = createTracer({ enabled: withTrace, runId: 'mixed-incident-' + maintenance.records[0].maintenanceId });

    // 1) 混合组上的一次操作：4 圈 → 交换两轮 → 6 圈（带可选诊断探针）
    const primaryRun = runScriptedMixed(TL, { maintenance, tracer, thermalEnabled: thermalPrimary });
    const s = primaryRun.session;
    const rec = primaryRun.rec;
    const loadHistory = TL.loadHistorySummary(s);
    tracer.attachFinalHistory(Object.keys(loadHistory).map(id => {
      const h = loadHistory[id];
      return {
        tireId: id, mountedSlot: h.mountedSlot, laps: h.laps,
        sessionKm: h.sessionKm, sessionSlipWorkKj: h.sessionSlipWorkKj,
        wearMm: h.wearMm, sessionWearDeltaMm: h.sessionWearDeltaMm,
        tempC: h.tempC, tempMaxC: h.tempMaxC, currentGripPct: h.currentGripPct,
        avgFzN: h.avgFzN, maxFzN: h.maxFzN, fzImpulseKnS: h.fzImpulseKnS,
      };
    }));

    // 2) 随胎磨耗账本 + 交换两轮回放核对
    const ledger = createWearLedger(TL, s, { maintenance, runId: tracer.runId });
    const replay = replayMaintenanceOnLedger(ledger, maintenance);

    // 3) 维修交接链 + 反查适用范围 + RFID 标识一致性
    const chain = buildHandoffChain(maintenance, s.baseline.mount);
    const scope = assessHandoffScope(maintenance, s.actions);
    const rfidCheck = assessRfidConsistency(TL, maintenance, s);

    // 4) 求值缓存三策略对照，复现根因
    const cacheFaulty = replayCachedEvaluation(TL, s, { keyBy: 'slot' });
    const cacheFixedIdentity = replayCachedEvaluation(TL, s, { keyBy: 'tireId' });
    const cacheFixedInvalidate = replayCachedEvaluation(TL, s, { keyBy: 'slot', invalidateOnSwap: true });
    const firstAnomaly = cacheFaulty.firstAnomaly;
    const reverse = firstAnomaly
      ? reverseSlotLookup(chain, { lap: firstAnomaly.lap, slot: firstAnomaly.slot, observedTireId: firstAnomaly.cachedTireId })
      : null;
    if (firstAnomaly) {
      tracer.markAnomaly(Object.assign({}, firstAnomaly, {
        source: 'slot-key-evaluation-cache',
        link: '维修记录 ' + rec.maintenanceId + ' + RFID 交接 + 求值缓存键 slot:' + firstAnomaly.slot,
      }));
    }

    // 5) 关闭热模型同输入重测：分离缓存错位与短时温度影响
    const thermalOffRun = runScriptedMixed(TL, { maintenance, thermalEnabled: false });
    const cacheThermalOff = replayCachedEvaluation(TL, thermalOffRun.session, { keyBy: 'slot' });
    const gapOn = cacheFaulty.firstAnomaly ? cacheFaulty.firstAnomaly.crossIdentityGapMm : null;
    const gapOff = cacheThermalOff.firstAnomaly ? cacheThermalOff.firstAnomaly.crossIdentityGapMm : null;
    const thermalSeparation = {
      thermalPrimaryEnabled: thermalPrimary,
      faultyOnThermal: {
        firstAnomaly: cacheFaulty.firstAnomaly,
        maxAbsErrMm: cacheFaulty.maxAbsErrMm,
        crossIdentityGapMm: gapOn,
      },
      faultyThermalOff: {
        firstAnomaly: cacheThermalOff.firstAnomaly,
        maxAbsErrMm: cacheThermalOff.maxAbsErrMm,
        crossIdentityGapMm: gapOff,
      },
      sameFirstLocation: !!cacheFaulty.firstAnomaly && !!cacheThermalOff.firstAnomaly &&
        cacheFaulty.firstAnomaly.lap === cacheThermalOff.firstAnomaly.lap &&
        cacheFaulty.firstAnomaly.slot === cacheThermalOff.firstAnomaly.slot &&
        cacheFaulty.firstAnomaly.cachedTireId === cacheThermalOff.firstAnomaly.cachedTireId &&
        cacheFaulty.firstAnomaly.currentTireId === cacheThermalOff.firstAnomaly.currentTireId,
      gapDriftMm: (gapOn != null && gapOff != null) ? round(Math.abs(gapOn - gapOff), 4) : null,
      conclusion: '关闭热模型（温度史冻结、磨损温度因子取中性 1.0）后，slot 键缓存错位的首个异常位置仍是 L5/FR、仍是 T-S2 旧条目命中 T-H1 槽位，跨身份污染量 ' +
        gapOn + ' mm（热模型开）→ ' + gapOff + ' mm（热关断），漂移仅 ' +
        ((gapOn != null && gapOff != null) ? round(Math.abs(gapOn - gapOff), 4) : '?') +
        ' mm（温度对软硬胎逐圈磨损量级的调制）。这证明“旧磨损重现”的根因是求值缓存按轮位键且换位未失效/未随身份迁移，而非短时温度影响。',
    };

    // 6) 禁用探针（不挂载 tracer）同输入重跑，核对负荷历史仍给出修复结果
    const probeOffRun = runScriptedMixed(TL, { maintenance, thermalEnabled: thermalPrimary, tracer: null });
    const probeEquivalence = compareSessionHistories(TL, s, probeOffRun.session);

    // 7) 交换前后轮数据 → 首个不合理磨耗区间（两种口径）
    const cleanMixed = TL.createSession('mixed');
    TL.runLaps(cleanMixed, 8);
    const axleLaw = analyzeAxleDataSwap(TL, cleanMixed);
    const axleChainIncident = auditSlotChainSwapped(s, AXLE_SWAP_MAP);
    const axleChainClean = auditSlotChainSwapped(cleanMixed, AXLE_SWAP_MAP);

    // 8) 同一条驾驶输入重跑，沿赛道定位结果变化最大地点
    const trackThermal = locateMaxTrackChange(TL, s, thermalOffRun.session, '热模型开 vs 关（同一条驾驶输入）');
    const trackCache = locateCacheTrackFootprint(TL, s, rec.effectiveAfterLap, cacheFaulty);

    // 9) 左右互换不对称胎回归
    const asym = runAsymRegression(TL);

    // 10) 结论核对清单（供 CLI 退出码与 UI 横幅）
    const checks = [
      { id: 'maintenance-record-present', ok: maintenance.records.length === 1 && !!rec.rfidVerified, text: '维修记录含 FR↔RL 两轮交换与双胎 RFID 交接' },
      { id: 'ledger-swap-replay-ok', ok: replay.ok, text: '磨耗账本回放交换两轮：' + replay.entriesChecked + ' 条圈记录与重放挂载链全部一致' },
      { id: 'ledger-identity-continuous', ok: replay.swapChecks.every(c => c.identityContinuous), text: '交换两轮的两只胎账本在换位前后以同一 tireId 连续（轮位轨迹切换）' },
      { id: 'handoff-scope-complete', ok: scope.applicable, text: '会话动作与维修交接记录完整对齐，交接反查适用' },
      { id: 'rfid-identity-consistent', ok: rfidCheck.ok, text: '交接单 RFID / 前后挂载与权威 tireId 标识表全部一致' + (rfidCheck.conflicts.length ? '；冲突 ' + rfidCheck.conflicts.length + ' 项' : '') },
      { id: 'reverse-lookup-diagnosis', ok: !!(reverse && reverse.mismatch && reverse.expectedTireAtSlot === 'T-H1' && reverse.actualSlotAtLap === 'RL'), text: '从交接反查：L5/FR 应挂 T-H1，异常旧磨损身份 T-S2 实际在 RL' },
      { id: 'cache-fault-reproduces', ok: !!firstAnomaly && firstAnomaly.lap === 5 && firstAnomaly.slot === 'FR' && firstAnomaly.cachedTireId === 'T-S2' && firstAnomaly.currentTireId === 'T-H1' && Math.abs(firstAnomaly.errorMm - 1.5363) < 0.01, text: 'slot 键求值缓存于 L5/FR 命中 T-S2 旧条目，旧磨损重现（误差约 +1.536 mm）' },
      { id: 'identity-cache-fixes', ok: cacheFixedIdentity.maxAbsErrMm < 1e-3, text: 'tireId 键缓存与按胎号重建磨耗史一致（最大误差 ' + cacheFixedIdentity.maxAbsErrMm + ' mm）' },
      { id: 'invalidate-cache-fixes', ok: cacheFixedInvalidate.maxAbsErrMm < 1e-3, text: '换位即失效 + 权威史重建基线同样消除错位（最大误差 ' + cacheFixedInvalidate.maxAbsErrMm + ' mm）' },
      { id: 'thermal-off-separates', ok: thermalSeparation.sameFirstLocation && gapOff > 1.0 && thermalSeparation.gapDriftMm < 0.1, text: '关闭热模型后缓存错位仍在 L5/FR 以同一对身份复现，污染量 ' + gapOn + '→' + gapOff + ' mm（漂移 ' + thermalSeparation.gapDriftMm + ' mm），排除短时温度影响' },
      { id: 'probes-off-history-identical', ok: probeEquivalence.equal, text: '禁用探针重跑的遥测/逐圈记录/身份累计与带探针运行完全一致' },
      { id: 'axle-swap-first-law-interval', ok: !!(axleLaw.first && axleLaw.first.lap === 1 && axleLaw.first.slot === 'FL'), text: '前后轮数据交换后，磨损律口径首个不合理区间为 FL · L0→L1' },
      { id: 'axle-chain-boundary-interval', ok: !!(axleChainIncident.first && axleChainIncident.first.interval === 'L4->L5' && axleChainIncident.first.slot === 'FL'), text: '事故数据交换前后轮后，台账链口径首个不合理区间为 FL · L4→L5（维修边界跨身份跳变）' },
      { id: 'track-max-located', ok: trackThermal.maxSegment.seg >= 0 && trackThermal.maxSegment.seg < TL.VEH.segCount, text: '同输入热模型对照沿赛道最大变化位于分段 ' + trackThermal.maxSegment.seg + '（' + trackThermal.maxSegment.positionLabel + '）' },
      { id: 'asym-regression-migration', ok: asym.identityMigration && asym.asymTires.length === 2 && asym.asymTires.every(t => t.identityBound), text: '左右互换不对称胎回归通过：磨损随轮胎身份迁移（' + asym.label + '）' },
    ];
    const allPass = checks.every(c => c.ok);

    const rootCause = {
      phenomenon: '换胎/换位后旧磨损重新出现：L5 起 FR 轮位报告的 T-H1 磨损跳变为 T-S2 在 L4 的累计磨损水平（约 1.80 mm），RL 对称出现 T-H1 低值错配。',
      mechanism: '磨耗求值缓存以轮位 slot 为键保存累计磨损快照；FR↔RL 交换两轮后挂载表更新，但 slot:FR / slot:RL 缓存条目既未失效也未随轮胎身份迁移。L5 求值时槽位缓存命中旧身份条目，把旧胎累计磨损当作新胎基线，叠加新胎单圈增量后输出。',
      whyNotTemperature: '关闭热模型（温度冻结、温度因子中性）后同一缓存错位在同一位置以同一污染量复现；温度史只影响逐圈磨损量级与抓地分解，不能产生跨身份的基线跳变。',
      fix: '求值缓存改为以 tireId（RFID）为键；或在维修交换时按身份迁移/失效槽位缓存并从按胎号重建的磨耗史取基线。权威台账 js/core.js 本就以 tireId 记账，修复后缓存结果与台账逐圈一致。',
      referenceMethod: '以按胎号（tireId + RFID）重建的磨耗史为参照：' + ledger.format + ' 中每只胎的 entries 跨轮位连续。',
    };

    return {
      format: 'tire-forensics-report/1',
      tool: 'js/diagnostics.js runInvestigation',
      deterministic: true,
      allPass,
      checks,
      rootCause,
      inputScript: {
        scenarioId: 'mixed',
        seed: s.def.seed,
        lineId: s.lineId,
        drivingInput: {
          line: TL.LINES[s.lineId].id,
          lineDesc: TL.LINES[s.lineId].desc,
          segCount: TL.VEH.segCount,
          segLengthM: TL.VEH.segLengthM,
          lapLengthM: TL.VEH.lapLengthM,
          speedProfile: '固定 20 段速度/曲率剖面（core.js V_PROFILE/KAPPA_PROFILE，种子 ' + s.def.seed + ' 噪声流）',
        },
        lapsBeforeSwap: primaryRun.lapsBefore,
        lapsAfterSwap: primaryRun.lapsAfter,
        totalLaps: s.lapNo,
        operations: [{ seq: 1, type: 'swap-two-wheels', maintenanceId: rec.maintenanceId, afterLap: rec.effectiveAfterLap, slots: rec.slots.slice(), tireIds: [rec.beforeMount[rec.slots[0]], rec.beforeMount[rec.slots[1]]] }],
      },
      maintenance: { record: maintenance.records[0], chain: chain.steps, scope, rfid: rfidCheck },
      handoffReverse: reverse,
      ledgerSummary: { format: ledger.format, runId: ledger.runId, lapNo: ledger.lapNo, tireIds: Object.keys(ledger.tires) },
      ledger,
      replay,
      traceSummary: { enabled: tracer.enabled, counts: tracer.counts, firstAnomaly: tracer.firstAnomaly, anomalyCount: tracer.anomalies.length },
      trace: tracer.toJSON(),
      cacheIncident: {
        faulty: {
          keyBy: cacheFaulty.keyBy, invalidateOnSwap: cacheFaulty.invalidateOnSwap,
          firstAnomaly: cacheFaulty.firstAnomaly, anomalies: cacheFaulty.anomalies,
          maxAbsErrMm: cacheFaulty.maxAbsErrMm, cacheStats: cacheFaulty.cacheStats,
          finalErrors: cacheFaulty.finalErrors, series: cacheFaulty.series,
        },
        fixedIdentity: {
          keyBy: cacheFixedIdentity.keyBy, firstAnomaly: cacheFixedIdentity.firstAnomaly,
          maxAbsErrMm: cacheFixedIdentity.maxAbsErrMm, cacheStats: cacheFixedIdentity.cacheStats,
          finalErrors: cacheFixedIdentity.finalErrors, series: cacheFixedIdentity.series,
        },
        fixedInvalidate: {
          keyBy: cacheFixedInvalidate.keyBy, invalidateOnSwap: true,
          firstAnomaly: cacheFixedInvalidate.firstAnomaly, maxAbsErrMm: cacheFixedInvalidate.maxAbsErrMm,
          cacheStats: cacheFixedInvalidate.cacheStats,
        },
      },
      thermalSeparation,
      probeOffEquivalence: probeEquivalence,
      axleSwapAudit: axleLaw,
      axleChainAudit: { incident: axleChainIncident, clean: axleChainClean },
      trackChange: { thermal: trackThermal, cache: trackCache },
      regression: { asym },
    };
  }

  return {
    SLOTS, SLOT_NAMES, AXLE_SWAP_MAP,
    DEFAULT_MAINTENANCE,
    round, deepClone,
    createTracer,
    normalizeMaintenance,
    buildHandoffChain, reverseSlotLookup, assessHandoffScope, assessRfidConsistency,
    createWearLedger, replayMaintenanceOnLedger,
    createEvalCache, replayCachedEvaluation,
    analyzeAxleDataSwap, auditSlotChainSwapped,
    segmentWearContributions, locateMaxTrackChange, locateCacheTrackFootprint,
    runAsymRegression, runScriptedMixed, compareSessionHistories,
    runInvestigation,
  };
});
