/*!
 * 轮胎磨耗身份实验室 —— 核心模型（零依赖，浏览器 / Node 通用）
 *
 * 核心原则：所有累计量（里程、滑移功、磨损、温度史）都以 tireId（轮胎身份）
 * 为主键记账；轮位(slot)只是某一时刻的挂载关系。换位 / 换胎后，历史随胎走。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.TireLab = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const VERSION = '1.0.0';
  const G = 9.81;

  // 车辆 / 赛道常量（复核脚本用独立实现引用同一组物理量）
  const VEH = {
    massKg: 1200,
    cgHeightM: 0.55,
    wheelbaseM: 2.6,
    trackM: 1.6,
    lapLengthM: 4000,
    segCount: 20,
    segLengthM: 200,
    frontBias: 0.52, // 前轴静态载荷比例
  };

  // 滑移功 -> 温度 / 磨损 的标定系数（由试车局面数据标定，见 samples/）
  const PHYS = {
    workMuCoef: 0.9,          // 滑移功率中的摩擦系数量级
    tempAmbientC: 28,
    tempCoolPerLap: 0.62,     // 普通行驶每圈后向环境温度的收敛系数
    tempCoolCooldown: 0.34,    // 冷却圈收敛系数（更小 = 降温更多）
    tempWorkK: 0.009,         // 每 kJ 滑移功带来的温升 °C（标定后正常圈稳定在最佳温度附近）
    tempRollHeatC: 4.5,       // 滚动 / 车体传入的基础热
    wearK: 4.2e-8,            // 磨损系数 mm/J（dWear 为胎面平均深度增量）
    wearGripK: 0.052,         // 每 mm 永久磨损对应的抓地损失比例
    wearLimitMm: 8.0,         // 胎面磨损限界
    thermalScaleC: 55,        // 超过最佳温度后的热衰减尺度
    coldScaleC: 42,
    thermalMaxLoss: 0.36,
    wearMaxLoss: 0.45,
    sensorNoise: 0.006,        // 通道舍入 / 传感噪声幅度
  };

  const SLOTS = ['FL', 'FR', 'RL', 'RR'];
  const SLOT_NAMES = { FL: '左前', FR: '右前', RL: '左后', RR: '右后' };
  const SIDE = { FL: -1, RL: -1, FR: 1, RR: 1 };   // +1 右侧, -1 左侧
  const IS_FRONT = { FL: true, FR: true, RL: false, RR: false };

  const COMPOUNDS = {
    soft: {
      id: 'soft', name: '软胎', short: '软',
      gripBase: 0.98, wearRate: 1.55, slipBias: 1.12,
      tOptC: 82, color: '#ff5d5d',
      desc: '抓地高、磨损快、最佳工作温度较低',
    },
    medium: {
      id: 'medium', name: '中性胎', short: '中',
      gripBase: 0.93, wearRate: 1.0, slipBias: 1.0,
      tOptC: 90, color: '#ffc857',
      desc: '抓地与磨耗均衡，适合热衰减裁决对照',
    },
    hard: {
      id: 'hard', name: '硬胎', short: '硬',
      gripBase: 0.88, wearRate: 0.62, slipBias: 0.86,
      tOptC: 98, color: '#4da3ff',
      desc: '耐磨、热衰减小，最佳温度较高',
    },
  };

  const LINES = {
    racing: {
      id: 'racing', name: '赛车线',
      ayScale: 1.0, speedScale: 1.0, slipScale: 1.15,
      desc: '弯心晚切、出弯全开；外轮载荷与滑移功最高',
    },
    balanced: {
      id: 'balanced', name: '均衡驾驶线',
      ayScale: 0.86, speedScale: 0.98, slipScale: 1.0,
      desc: '内外侧负荷均衡，磨耗与温度居中',
    },
    conservative: {
      id: 'conservative', name: '保守冷却线',
      ayScale: 0.66, speedScale: 0.94, slipScale: 0.72,
      desc: '降低弯中负荷与滑移，用于热衰减恢复 / 冷却圈',
    },
  };

  // 20 个分段的赛道速度谱(km/h，均衡基准)与曲率(1/m，正=左弯)
  const V_PROFILE = [
    168, 178, 150, 112, 96, 104, 140, 168,
    150, 124, 118, 132, 160, 150, 132, 118,
    100, 88, 92, 130,
  ];
  const KAPPA_PROFILE = [
    0.0, 0.0, 0.004, 0.011, 0.013, 0.011, 0.004, 0.0,
    -0.004, -0.008, -0.008, -0.004, 0.0, 0.004, 0.006, 0.006,
    0.004, -0.010, -0.015, -0.012,
  ];

  function clamp(x, lo, hi) { return x < lo ? lo : x > hi ? hi : x; }
  function round(x, n) {
    const p = Math.pow(10, n || 0);
    return Math.round(x * p) / p;
  }
  function mulberry32(seed) {
    let a = seed >>> 0;
    return function () {
      a |= 0; a = (a + 0x6D2B79F5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  function deepClone(o) { return JSON.parse(JSON.stringify(o)); }

  // ---------------------------------------------------------------- 场景定义

  function tireDef(d) {
    const shoulders = d.shoulders || { A: d.wearMm || 0, B: d.wearMm || 0 };
    const norm = Object.assign({
      rfid: '', compound: 'medium', ageKm: 0, slipWorkJ: 0,
      tempC: PHYS.tempAmbientC,
      asymBias: 1, heavyShoulder: 'A',
      parked: false,
    }, d);
    // 肩磨耗是权威数据，整体磨损取两肩均值（避免 def 里的 wearMm 与 shoulders 不一致）
    norm.shoulders = { A: shoulders.A, B: shoulders.B };
    norm.wearMm = (shoulders.A + shoulders.B) / 2;
    return norm;
  }

  const SCENARIO_DEFS = {
    mixed: {
      id: 'mixed',
      name: '混合软硬胎试车组',
      shortName: '混合软硬胎',
      entry: true,
      seed: 20261203,
      defaultLine: 'balanced',
      maxLaps: 12,
      defaultLaps: 8,
      brief: '打开即开始：前轴软胎、后轴硬胎的混合编组。每只胎的里程、滑移功与磨损独立记账，抓地衰减只由该胎自己的历史决定。',
      tires: [
        tireDef({ id: 'T-S1', label: '软胎 S1（新）', compound: 'soft', rfid: 'RFID-SOFT-S1', slot: 'FL', ageKm: 24, wearMm: 0.30, tempC: 34 }),
        tireDef({ id: 'T-S2', label: '软胎 S2（用过）', compound: 'soft', rfid: 'RFID-SOFT-S2', slot: 'FR', ageKm: 326, wearMm: 1.18, tempC: 41 }),
        tireDef({ id: 'T-H1', label: '硬胎 H1（新）', compound: 'hard', rfid: 'RFID-HARD-H1', slot: 'RL', ageKm: 12, wearMm: 0.12, tempC: 31 }),
        tireDef({ id: 'T-H2', label: '硬胎 H2（旧）', compound: 'hard', rfid: 'RFID-HARD-H2', slot: 'RR', ageKm: 905, wearMm: 1.86, tempC: 38 }),
      ],
      spares: [],
    },

    hot: {
      id: 'hot',
      name: '换位热衰减裁决组',
      shortName: '热衰减换位',
      seed: 77013,
      defaultLine: 'balanced',
      maxLaps: 8,
      defaultLaps: 4,
      brief: '两只磨损相近的中性胎：T-MH 刚跑完热圈（109°C），T-MC 温度正常（46°C）。把热胎换到后轴后跑冷却圈，用温度史裁决读数里的可逆衰减与不可逆磨损，并核对轮胎身份。',
      hotTireId: 'T-MH',
      compareTireId: 'T-MC',
      swap: { from: 'FR', to: 'RL' },
      tires: [
        tireDef({ id: 'T-MH', label: '中性胎 M-HOT（刚跑热圈）', compound: 'medium', rfid: 'RFID-MED-MH', slot: 'FR', ageKm: 1480, wearMm: 3.18, tempC: 109, shoulders: { A: 3.18, B: 3.12 } }),
        tireDef({ id: 'T-MC', label: '中性胎 M-COOL（磨损相近）', compound: 'medium', rfid: 'RFID-MED-MC', slot: 'RL', ageKm: 1420, wearMm: 3.05, tempC: 46, shoulders: { A: 3.05, B: 3.00 } }),
        tireDef({ id: 'T-MX', label: '中性胎 M-X（左前）', compound: 'medium', rfid: 'RFID-MED-MX', slot: 'FL', ageKm: 1390, wearMm: 2.92, tempC: 52 }),
        tireDef({ id: 'T-MY', label: '中性胎 M-Y（右后）', compound: 'medium', rfid: 'RFID-MED-MY', slot: 'RR', ageKm: 1510, wearMm: 3.24, tempC: 58 }),
      ],
      spares: [],
    },

    asym: {
      id: 'asym',
      name: '左右互换 · 磨损不对称胎组',
      shortName: '左右不对称',
      seed: 99042,
      defaultLine: 'racing',
      maxLaps: 8,
      defaultLaps: 6,
      brief: 'T-W1 / T-W2 各有一条标记重肩（历史偏磨）。执行左右互换后复测：若磨损随轮胎身份迁移，每条标记重肩的增量始终跟着自己的 tireId，而不是轮位。',
      swap: { kind: 'lr' },
      tires: [
        tireDef({ id: 'T-W1', label: '不对称胎 W1（标记重肩 A）', compound: 'medium', rfid: 'RFID-ASYM-W1', slot: 'FL', ageKm: 2100, wearMm: 3.30, tempC: 55, asymBias: 2.8, heavyShoulder: 'A', shoulders: { A: 4.62, B: 1.98 } }),
        tireDef({ id: 'T-W2', label: '不对称胎 W2（标记重肩 A）', compound: 'medium', rfid: 'RFID-ASYM-W2', slot: 'FR', ageKm: 1980, wearMm: 3.18, tempC: 53, asymBias: 2.8, heavyShoulder: 'A', shoulders: { A: 4.48, B: 1.88 } }),
        tireDef({ id: 'T-W3', label: '对照胎 W3（均匀磨损）', compound: 'medium', rfid: 'RFID-ASYM-W3', slot: 'RL', ageKm: 1600, wearMm: 2.40, tempC: 49 }),
        tireDef({ id: 'T-W4', label: '对照胎 W4（均匀磨损）', compound: 'medium', rfid: 'RFID-ASYM-W4', slot: 'RR', ageKm: 1650, wearMm: 2.46, tempC: 50 }),
      ],
      spares: [],
    },

    replace: {
      id: 'replace',
      name: '身份替换复测组（旧右前 → 新左后）',
      shortName: '身份替换复测',
      seed: 314159,
      defaultLine: 'balanced',
      maxLaps: 12,
      baselineLaps: 2,
      retestLaps: 8,
      brief: '使用过的右前胎 T-RFU（1240 km）替换全新左后胎 T-RLN（0 km）。先跑 2 圈基线，再执行替换，复测 8 圈：累计里程必须跟着轮胎身份走。',
      swap: { from: 'FR', to: 'RL' },
      replaceTireId: 'T-RFU',
      newTireId: 'T-RLN',
      tires: [
        tireDef({ id: 'T-RFU', label: '旧右前胎 RF-USED（待移装左后）', compound: 'soft', rfid: 'RFID-RF-USED', slot: 'FR', ageKm: 1240, slipWorkJ: 148000000, wearMm: 5.42, tempC: 61, shoulders: { A: 5.6, B: 5.24 }, asymBias: 1.3 }),
        tireDef({ id: 'T-RLN', label: '全新左后胎 LR-NEW（将被替换）', compound: 'soft', rfid: 'RFID-LR-NEW', slot: 'RL', ageKm: 0, slipWorkJ: 0, wearMm: 0.0, tempC: 28, shoulders: { A: 0, B: 0 } }),
        tireDef({ id: 'T-FL', label: '左前胎 FL', compound: 'hard', rfid: 'RFID-POS-FL', slot: 'FL', ageKm: 420, wearMm: 0.94, tempC: 36 }),
        tireDef({ id: 'T-RR', label: '右后胎 RR', compound: 'hard', rfid: 'RFID-POS-RR', slot: 'RR', ageKm: 510, wearMm: 1.12, tempC: 37 }),
      ],
      spares: [],
    },

    practice: {
      id: 'practice',
      name: '练习复核场景（已冻结数据）',
      shortName: '练习复核',
      seed: 424242,
      defaultLine: 'balanced',
      maxLaps: 6,
      defaultLaps: 6,
      brief: '复核专用练习场景：导出的原始传感通道 + 运行台账。复核台用独立方法从运动通道重推负荷历史与预期磨损，再与运行值比较。',
      tires: [
        tireDef({ id: 'P-S1', label: '练习软胎 P-S1 @左前', compound: 'soft', rfid: 'RFID-PRAC-S1', slot: 'FL', ageKm: 18, wearMm: 0.22, tempC: 33 }),
        tireDef({ id: 'P-S2', label: '练习软胎 P-S2 @右前', compound: 'soft', rfid: 'RFID-PRAC-S2', slot: 'FR', ageKm: 260, wearMm: 1.05, tempC: 40 }),
        tireDef({ id: 'P-H1', label: '练习硬胎 P-H1 @左后', compound: 'hard', rfid: 'RFID-PRAC-H1', slot: 'RL', ageKm: 9, wearMm: 0.10, tempC: 30 }),
        tireDef({ id: 'P-H2', label: '练习硬胎 P-H2 @右后', compound: 'hard', rfid: 'RFID-PRAC-H2', slot: 'RR', ageKm: 780, wearMm: 1.60, tempC: 36 }),
      ],
      spares: [],
    },
  };

  // ---------------------------------------------------------------- 会话

  function createSession(defOrId, options) {
    options = options || {};
    const def = typeof defOrId === 'string' ? SCENARIO_DEFS[defOrId] : defOrId;
    if (!def) throw new Error('未知胎组场景: ' + defOrId);
    const d = deepClone(def);
    const rng = mulberry32(d.seed || 1);
    const tires = {};
    const mount = {};
    for (const td of d.tires) {
      tires[td.id] = Object.assign({}, td, {
        // 会话内累计（区别于终身台账初值）
        sessionKm: 0,
        sessionSlipWorkJ: 0,
        sessionWearDelta: 0,
        lapCount: 0,
      });
      mount[td.slot] = td.id;
    }
    for (const slot of SLOTS) {
      if (!mount[slot]) throw new Error('场景 ' + d.id + ' 轮位 ' + slot + ' 未挂载轮胎');
    }
    const s = {
      version: VERSION,
      def: d,
      rng,
      mount,                 // slot -> tireId
      tires,                 // tireId -> 身份台账（历史随身份）
      lineId: d.defaultLine || 'balanced',
      lapNo: 0,
      telemetry: [],         // 逐分段原始传感行（带 tireId + slot）
      lapRecords: [],        // 逐圈逐胎汇总 + 分解读数
      log: [],
      actions: [],
      flags: { rotated: false, rotationKind: null, swapped: false, replaced: false, baselineDone: false, retestDone: false, reviewRan: false },
      startedAt: new Date(0).toISOString(), // 确定性数据不依赖真实时间
      // 可选诊断探针（js/diagnostics.js 的 Tracer）；默认不挂载，数值路径完全不受影响
      tracer: options.tracer || null,
      diagEnabled: !!options.diagEnabled,
      // 热模型开关：默认开启；false 时温度史冻结、磨损温度因子取中性 1.0（用于分离缓存错位与温度影响）
      thermalEnabled: options.thermalEnabled !== false,
    };
    s.baseline = captureBaseline(s);
    addLog(s, '载入胎组「' + d.name + '」，种子 ' + d.seed + '；四只轮胎身份已登记（RFID 核对）。');
    return s;
  }

  function captureBaseline(s) {
    const b = { mount: Object.assign({}, s.mount), tires: {} };
    for (const id of Object.keys(s.tires)) {
      const t = s.tires[id];
      b.tires[id] = { ageKm: t.ageKm, wearMm: t.wearMm, slipWorkJ: t.slipWorkJ, shoulders: deepClone(t.shoulders), tempC: t.tempC, slot: t.slot || t.defSlot || null };
    }
    return b;
  }

  function addLog(s, msg, kind) {
    s.log.push({ lap: s.lapNo, t: msg, kind: kind || 'info' });
    if (s.log.length > 200) s.log.shift();
  }

  // 诊断探针出口：未挂载探针或探针关闭时零开销、不改变任何数值
  function emitTrace(s, kind, payload) {
    const tr = s.tracer;
    if (tr && tr.enabled !== false && typeof tr.emit === 'function') tr.emit(kind, payload);
  }

  function currentLine(s, override) { return LINES[override || s.lineId] || LINES.balanced; }

  function setLine(s, lineId) {
    if (!LINES[lineId]) throw new Error('未知驾驶线: ' + lineId);
    if (s.lineId === lineId) return;
    s.lineId = lineId;
    addLog(s, '切换驾驶线 →「' + LINES[lineId].name + '」：' + LINES[lineId].desc, 'line');
  }

  // 直接交换两个轮位上的轮胎（身份随胎移动）
  function swapSlots(s, slotA, slotB, reason) {
    if (slotA === slotB) return;
    const idA = s.mount[slotA], idB = s.mount[slotB];
    s.mount[slotA] = idB;
    s.mount[slotB] = idA;
    if (idA) s.tires[idA].slot = slotB;
    if (idB) s.tires[idB].slot = slotA;
    s.actions.push({ seq: s.actions.length + 1, type: 'swap', slots: [slotA, slotB], tireIds: [idA, idB], lap: s.lapNo, reason: reason || '' });
    addLog(s, '换位：' + SLOT_NAMES[slotA] + '(' + idA + ') ⇄ ' + SLOT_NAMES[slotB] + '(' + idB + ')；轮胎身份台账保持连续。', 'rotate');
  }

  const ROTATIONS = {
    frontRear: { label: '前后换位（FL↔RL，FR↔RR）', pairs: [['FL', 'RL'], ['FR', 'RR']] },
    cross: { label: '交叉换位（FL↔RR，FR↔RL）', pairs: [['FL', 'RR'], ['FR', 'RL']] },
    lr: { label: '左右互换（FL↔FR，RL↔RR）', pairs: [['FL', 'FR'], ['RL', 'RR']] },
  };

  function rotate(s, kind) {
    const r = ROTATIONS[kind];
    if (!r) throw new Error('未知换位方式: ' + kind);
    // 逐对交换；两对互不相交，直接交换 mount 即可
    const next = Object.assign({}, s.mount);
    for (const [a, b] of r.pairs) { next[a] = s.mount[b]; next[b] = s.mount[a]; }
    s.mount = next;
    for (const slot of SLOTS) s.tires[s.mount[slot]].slot = slot;
    s.flags.rotated = true;
    s.flags.rotationKind = kind;
    s.actions.push({ seq: s.actions.length + 1, type: 'rotation', kind, lap: s.lapNo, label: r.label });
    addLog(s, '执行' + r.label + '。', 'rotate');
    return r;
  }

  // 场景脚本化动作：热胎换到指定后轴轮位
  function moveHotTireToRear(s) {
    const cfg = s.def.swap;
    if (!cfg || !s.def.hotTireId) return null;
    const hotId = s.def.hotTireId;
    const from = s.mount[cfg.from] === hotId ? cfg.from : SLOTS.find(sl => s.mount[sl] === hotId);
    const to = cfg.to;
    swapSlots(s, from, to, '热衰减裁决：刚跑完热圈的磨损相近胎移到后轴');
    s.flags.swapped = true;
    return { from, to, tireId: hotId };
  }

  // 身份替换复测：旧右前 T-RFU 替换全新左后 T-RLN（即 FR↔RL）
  function performIdentityReplace(s) {
    const cfg = s.def.swap;
    swapSlots(s, cfg.from, cfg.to, '以使用过的右前胎 ' + s.def.replaceTireId + ' 替换全新左后胎 ' + s.def.newTireId);
    s.flags.replaced = true;
    return { from: cfg.from, to: cfg.to };
  }

  // ---------------------------------------------------------------- 单圈推进

  function staticFz(slot) {
    const axleShare = IS_FRONT[slot] ? VEH.frontBias : 1 - VEH.frontBias;
    return (VEH.massKg * G * axleShare) / 2;
  }

  // 由运动通道推导单轮垂直载荷（核心运行值使用同一模型的未舍入值）
  function deriveFz(slot, axG, ayG) {
    const ax = axG * G, ay = ayG * G;
    const dLong = (VEH.massKg * ax * VEH.cgHeightM) / VEH.wheelbaseM; // 正=加速，载荷后移
    const dLat = (VEH.massKg * ay * VEH.cgHeightM) / VEH.trackM;     // 正=左向加速度，载荷右移
    let fz = staticFz(slot);
    fz += IS_FRONT[slot] ? -dLong / 2 : dLong / 2;
    fz += SIDE[slot] * dLat / 2;
    return clamp(fz, 300, 12000);
  }

  function runLap(s, opts) {
    opts = opts || {};
    const lapNo = s.lapNo + 1;
    s.lapNo = lapNo;
    const line = currentLine(s, opts.lineId);
    const cooling = !!opts.cooling;
    const rng = s.rng;
    const lapTireRecs = [];

    for (let seg = 0; seg < VEH.segCount; seg++) {
      const vBase = V_PROFILE[seg];
      const vNext = V_PROFILE[(seg + 1) % VEH.segCount];
      const vCenterKmh = vBase * line.speedScale;
      const vNextKmh = vNext * line.speedScale;
      const dt = VEH.segLengthM / (vCenterKmh / 3.6);
      const axG = ((vNextKmh - vCenterKmh) / 3.6) / dt / G;
      const kappa = KAPPA_PROFILE[seg];
      const ayG = ((vCenterKmh / 3.6) ** 2 * kappa / G) * line.ayScale;

      for (const slot of SLOTS) {
        const tireId = s.mount[slot];
        const t = s.tires[tireId];
        const comp = COMPOUNDS[t.compound];

        // 轮迹路径差：弯内轮行程短、弯外轮行程长（随胎记录，不随轮位）
        const pathFactor = clamp(1 + SIDE[slot] * (VEH.trackM / 2) * kappa, 0.9, 1.1);
        const wheelSpeedKmh = vCenterKmh * pathFactor;

        const fz = deriveFz(slot, axG, ayG);

        // 滑移分量
        const brake = clamp(-axG, 0, 1);
        const drive = clamp(axG, 0, 1);
        const brakeShare = IS_FRONT[slot] ? 1.0 : 0.4;
        const driveShare = IS_FRONT[slot] ? 0.22 : 1.0;
        const slipLong = clamp(0.015 + 0.5 * brake * brakeShare + 0.42 * drive * driveShare, 0, 0.3);

        const cornerDir = Math.abs(ayG) < 0.05 ? 0 : Math.sign(ayG);
        let outerFactor = 1;
        if (cornerDir !== 0) outerFactor = SIDE[slot] === cornerDir ? 1.22 : 0.78;
        const latDemand = clamp(Math.abs(ayG) / 1.1, 0, 1);
        const slipLat = clamp(0.02 + 0.3 * latDemand * outerFactor * line.slipScale * comp.slipBias, 0, 0.34);
        const slipRatioEq = clamp(slipLong + slipLat, 0, 0.45);

        const noise = 1 + (rng() - 0.5) * PHYS.sensorNoise;
        const slipSpeed = (wheelSpeedKmh / 3.6) * slipRatioEq * noise;

        // 运行台账：滑移功（以该胎化合物名义摩擦系数计）
        const wSample = PHYS.workMuCoef * comp.gripBase * fz * slipSpeed * dt;
        const distSample = (wheelSpeedKmh / 3.6) * dt / 1000; // km

        t.sessionKm += distSample;
        t.ageKm += distSample;
        t.sessionSlipWorkJ += wSample;
        t.slipWorkJ += wSample;

        s.telemetry.push({
          lap: lapNo, seg, slot, tireId,
          vKmh: round(vCenterKmh, 2),
          wheelSpeedKmh: round(wheelSpeedKmh, 2),
          axG: round(axG, 3),
          ayG: round(ayG, 3),
          slipSpeedMps: round(slipSpeed, 4),
          fzN: round(fz * (1 + (rng() - 0.5) * PHYS.sensorNoise * 0.4), 1),
          dtS: round(dt, 3),
        });

        // 诊断记录：本条输入（赛道谱/驾驶线/运动通道）+ 关键中间量（载荷、滑移、功样本）
        emitTrace(s, 'segment', {
          lap: lapNo, seg, slot, tireId, lineId: line.id,
          input: {
            vKmh: round(vCenterKmh, 2), vNextKmh: round(vNextKmh, 2),
            axG: round(axG, 3), ayG: round(ayG, 3), kappa, dtS: round(dt, 3),
          },
          mid: {
            pathFactor: round(pathFactor, 4), wheelSpeedKmh: round(wheelSpeedKmh, 2),
            fzN: round(fz, 1), slipLong: round(slipLong, 4), slipLat: round(slipLat, 4),
            slipRatioEq: round(slipRatioEq, 4), noise: round(noise, 5),
            slipSpeedMps: round(slipSpeed, 4), workJ: round(wSample, 2), distKm: round(distSample, 6),
          },
        });

        // 暂存本段未舍入累计，圈末统一更新温度/磨损（在下方按胎聚合更简单：
        // 这里直接把样本量挂到临时对象）
        t._lapWork = (t._lapWork || 0) + wSample;
        t._lapDist = (t._lapDist || 0) + distSample;
        t._lapFzImpulse = (t._lapFzImpulse || 0) + fz * dt;
        t._lapFzMax = Math.max(t._lapFzMax || 0, fz);
      }
    }

    // 圈末：按轮胎身份更新温度史、永久磨损、抓地分解
    for (const slot of SLOTS) {
      const tireId = s.mount[slot];
      const t = s.tires[tireId];
      const comp = COMPOUNDS[t.compound];
      const Wlap = t._lapWork || 0;
      const distLap = t._lapDist || 0;
      const tempBefore = t.tempC;

      const coolFactor = cooling ? PHYS.tempCoolCooldown : PHYS.tempCoolPerLap;
      const heat = PHYS.tempWorkK * (Wlap / 1000) + PHYS.tempRollHeatC * (cooling ? 0.35 : 1);
      // 热模型可由 runLap 选项或会话开关关闭：关闭后温度史冻结在载入值、
      // 磨损温度因子取中性 1.0，用于把“缓存错位”与“短时温度影响”分离开。
      const thermalOn = opts.thermalEnabled !== undefined
        ? opts.thermalEnabled !== false
        : s.thermalEnabled !== false;
      let tempPeak;
      let tempWearFactor;
      if (thermalOn) {
        const tempAfter = PHYS.tempAmbientC + (tempBefore - PHYS.tempAmbientC) * coolFactor + heat;
        t.tempC = clamp(tempAfter, PHYS.tempAmbientC - 2, 150);
        tempPeak = Math.max(tempBefore, t.tempC) + heat * 0.25;
        // 永久磨损：滑移功 × 化合物磨损率 × 温度磨损因子
        tempWearFactor = clamp(0.75 + 0.011 * (t.tempC - 70), 0.7, 2.0);
      } else {
        t.tempC = tempBefore;
        tempPeak = tempBefore;
        tempWearFactor = 1;
      }
      const dWear = PHYS.wearK * Wlap * comp.wearRate * tempWearFactor;
      t.lapCount += 1;

      // 不对称肩磨耗：dWear 是胎面平均深度增量；按轮胎自身标记肩偏置 r 分配，
      // 使 (dHeavy + dLight)/2 = dWear。偏置是轮胎身份属性，不随轮位改变。
      const r = t.asymBias || 1;
      const dHeavy = (2 * r / (r + 1)) * dWear;
      const dLight = (2 / (r + 1)) * dWear;
      if (t.heavyShoulder === 'A') { t.shoulders.A += dHeavy; t.shoulders.B += dLight; }
      else { t.shoulders.B += dHeavy; t.shoulders.A += dLight; }
      const wearBefore = t.wearMm;
      t.wearMm = (t.shoulders.A + t.shoulders.B) / 2;
      t.sessionWearDelta += dWear;

      // 抓地读数与可逆 / 不可逆分解
      const thermalHot = clamp(Math.max(0, t.tempC - comp.tOptC) / PHYS.thermalScaleC, 0, PHYS.thermalMaxLoss);
      const thermalCold = clamp(Math.max(0, comp.tOptC - t.tempC) / PHYS.coldScaleC, 0, 0.06);
      const thermalLoss = thermalHot + thermalCold;
      const wearLoss = clamp(PHYS.wearGripK * t.wearMm, 0, PHYS.wearMaxLoss);
      const gripIndex = comp.gripBase * (1 - thermalLoss) * (1 - wearLoss);
      const lossRev = comp.gripBase * thermalLoss;                       // 可逆（温度史裁决）
      const lossIrr = comp.gripBase * (1 - thermalLoss) * wearLoss;       // 不可逆（永久磨损）
      const deficit = comp.gripBase - gripIndex;

      const rec = {
        lap: lapNo, tireId, slot, lineId: line.id, cooling,
        distKm: round(distLap, 4),
        slipWorkJ: round(Wlap, 1),
        fzImpulseNs: round(t._lapFzImpulse || 0, 0),
        fzMaxN: round(t._lapFzMax || 0, 1),
        tempBeforeC: round(tempBefore, 2),
        tempC: round(t.tempC, 2),
        tempPeakC: round(tempPeak, 2),
        wearBeforeMm: round(wearBefore, 4),
        wearAfterMm: round(t.wearMm, 4),
        dWearMm: round(dWear, 5),
        shoulderA: round(t.shoulders.A, 4),
        shoulderB: round(t.shoulders.B, 4),
        gripIndex: round(gripIndex, 4),
        gripPct: round(gripIndex * 100, 1),
        lossReversible: round(lossRev, 4),
        lossIrreversible: round(lossIrr, 4),
        deficit: round(deficit, 4),
        revShare: deficit > 1e-9 ? round(lossRev / deficit, 3) : 0,
        irrShare: deficit > 1e-9 ? round(lossIrr / deficit, 3) : 0,
      };
      lapTireRecs.push(rec);
      s.lapRecords.push(rec);
      emitTrace(s, 'lap', rec);

      // 清理临时聚合
      delete t._lapWork; delete t._lapDist; delete t._lapFzImpulse; delete t._lapFzMax;
    }

    if (cooling) addLog(s, '第 ' + lapNo + ' 圈：冷却圈（保守线，低滑移），温度史回落。', 'cool');
    return { lap: lapNo, records: lapTireRecs };
  }

  function runLaps(s, n, opts) {
    const out = [];
    for (let i = 0; i < n; i++) out.push(runLap(s, opts));
    return out;
  }

  // ---------------------------------------------------------------- 历史与裁决

  function tireLapHistory(s, tireId) {
    return s.lapRecords.filter(r => r.tireId === tireId);
  }

  function loadHistorySummary(s) {
    const out = {};
    for (const id of Object.keys(s.tires)) {
      const t = s.tires[id];
      const rows = s.telemetry.filter(r => r.tireId === id);
      const hist = tireLapHistory(s, id);
      const temps = hist.map(h => h.tempC);
      out[id] = {
        tire: t,
        mountedSlot: SLOTS.find(sl => s.mount[sl] === id) || t.slot,
        laps: hist.length,
        sessionKm: round(t.sessionKm, 3),
        ageKm: round(t.ageKm, 2),
        sessionSlipWorkKj: round(t.sessionSlipWorkJ / 1000, 1),
        lifetimeSlipWorkMj: round(t.slipWorkJ / 1e6, 2),
        wearMm: round(t.wearMm, 3),
        sessionWearDeltaMm: round(t.sessionWearDelta, 4),
        tempC: round(t.tempC, 1),
        tempMaxC: temps.length ? round(Math.max.apply(null, hist.map(h => h.tempPeakC)), 1) : round(t.tempC, 1),
        avgFzN: rows.length ? round(rows.reduce((a, r) => a + r.fzN, 0) / rows.length, 0) : 0,
        maxFzN: rows.length ? round(Math.max.apply(null, rows.map(r => r.fzN)), 0) : 0,
        fzImpulseKnS: round(hist.reduce((a, h) => a + h.fzImpulseNs, 0) / 1000, 1),
        currentGripPct: hist.length ? hist[hist.length - 1].gripPct : round(COMPOUNDS[t.compound].gripBase * 100, 1),
        lastLossRev: hist.length ? hist[hist.length - 1].lossReversible : 0,
        lastLossIrr: hist.length ? hist[hist.length - 1].lossIrreversible : 0,
      };
    }
    return out;
  }

  // 抓地分解（与 runLap 圈末同一公式，供基线锚点 / 复核共用）
  function gripDecomp(comp, tempC, wearMm) {
    const thermalHot = clamp(Math.max(0, tempC - comp.tOptC) / PHYS.thermalScaleC, 0, PHYS.thermalMaxLoss);
    const thermalCold = clamp(Math.max(0, comp.tOptC - tempC) / PHYS.coldScaleC, 0, 0.06);
    const thermalLoss = thermalHot + thermalCold;
    const wearLoss = clamp(PHYS.wearGripK * wearMm, 0, PHYS.wearMaxLoss);
    const gripIndex = comp.gripBase * (1 - thermalLoss) * (1 - wearLoss);
    const lossReversible = comp.gripBase * thermalLoss;
    const lossIrreversible = comp.gripBase * (1 - thermalLoss) * wearLoss;
    const deficit = comp.gripBase - gripIndex;
    return { thermalLoss, wearLoss, gripIndex, lossReversible, lossIrreversible, deficit };
  }

  // 完整温度史序列：第 0 点为载入局面时的换位前传感读数（热圈锚点），其后为逐圈记录
  function thermalSeries(s, tireId) {
    const t = s.tires[tireId];
    const comp = COMPOUNDS[t.compound];
    const baseWear = s.baseline.tires[tireId].wearMm;
    const b = gripDecomp(comp, s.baseline.tires[tireId].tempC, baseWear);
    const pts = [{
      lap: 0, source: 'pre-run-sensor',
      tempC: round(s.baseline.tires[tireId].tempC, 2),
      wearMm: round(baseWear, 4),
      gripIndex: round(b.gripIndex, 4), gripPct: round(b.gripIndex * 100, 1),
      lossReversible: round(b.lossReversible, 4), lossIrreversible: round(b.lossIrreversible, 4),
      deficit: round(b.deficit, 4),
      revShare: b.deficit > 1e-9 ? round(b.lossReversible / b.deficit, 3) : 0,
      irrShare: b.deficit > 1e-9 ? round(b.lossIrreversible / b.deficit, 3) : 0,
    }];
    for (const r of tireLapHistory(s, tireId)) {
      pts.push({
        lap: r.lap, source: 'lap-record',
        tempC: r.tempC, wearMm: r.wearAfterMm,
        gripIndex: r.gripIndex, gripPct: r.gripPct,
        lossReversible: r.lossReversible, lossIrreversible: r.lossIrreversible,
        deficit: r.deficit, revShare: r.revShare, irrShare: r.irrShare,
      });
    }
    return pts;
  }

  // 温度史裁决：可逆热衰减 vs 不可逆永久磨损；并核对轮胎身份
  function adjudicateThermal(s, tireId) {
    const series = thermalSeries(s, tireId);
    const t = s.tires[tireId];
    const identity = checkIdentity(s, tireId);
    if (series.length < 2) {
      return {
        tireId, ready: false, identity, series,
        verdict: 'insufficient_data',
        verdictZh: '至少需要 1 圈记录才能用温度史裁决。',
        message: '至少需要 1 圈记录才能用温度史裁决。',
      };
    }
    // 热锚点 = 温度最高的一点（可能是换位前热圈读数 lap=0）；冷却锚点 = 最后一圈
    const hot = series.reduce((a, b) => (b.tempC > a.tempC ? b : a));
    const cool = series[series.length - 1];

    const tempDrop = hot.tempC - cool.tempC;
    const thermalSwing = hot.lossReversible - cool.lossReversible;   // 可逆部分恢复的抓地指数
    const wearDrift = cool.lossIrreversible - hot.lossIrreversible; // 窗口内新增的不可逆损失
    const observedRecovery = cool.gripIndex - hot.gripIndex;
    // 分解恒等式：实测回升 = 可逆恢复 - 新增永久磨损
    const identityCheck = Math.abs(observedRecovery - (thermalSwing - wearDrift)) < 0.005;
    const recoveryRatio = hot.lossReversible > 1e-9
      ? clamp(thermalSwing / hot.lossReversible, 0, 1) : 0;
    const hotThermalDominant = hot.revShare >= 0.5;
    const coolWearDominant = cool.irrShare >= 0.5;

    let verdict;
    let verdictZh;
    if (tempDrop >= 12 && thermalSwing >= 0.04 && hotThermalDominant) {
      if (coolWearDominant && cool.lossIrreversible >= 0.05) {
        verdict = 'thermal_recovered_wear_remains';
        verdictZh = '温度史裁决：热圈时刻缺口以可逆热衰减为主；冷却后可逆部分恢复，残余缺口由永久磨损解释';
      } else {
        verdict = 'thermal_adjudicated';
        verdictZh = '温度史裁决：读数变化由可逆热衰减主导，冷却后按温度史恢复';
      }
    } else if (tempDrop >= 12 && thermalSwing >= 0.04) {
      verdict = 'thermal_mixed';
      verdictZh = '温度史裁决：热衰减与磨损共同解释读数，可逆部分已部分恢复';
    } else {
      verdict = 'wear_dominant';
      verdictZh = '温度史未显示足够回落，缺口更可能来自不可逆永久磨损';
    }

    return {
      tireId, tireLabel: t.label, rfid: t.rfid, ready: true, identity, series,
      verdict, verdictZh,
      hotAnchor: { lap: hot.lap, source: hot.source, tempC: hot.tempC, gripPct: hot.gripPct, revPts: round(hot.lossReversible * 100, 2), irrPts: round(hot.lossIrreversible * 100, 2), revShare: hot.revShare, irrShare: hot.irrShare, wearMm: hot.wearMm },
      coolAnchor: { lap: cool.lap, source: cool.source, tempC: cool.tempC, gripPct: cool.gripPct, revPts: round(cool.lossReversible * 100, 2), irrPts: round(cool.lossIrreversible * 100, 2), revShare: cool.revShare, irrShare: cool.irrShare, wearMm: cool.wearMm },
      tempDropC: round(tempDrop, 1),
      observedRecoveryPts: round(observedRecovery * 100, 2),
      thermalSwingPts: round(thermalSwing * 100, 2),
      wearDriftPts: round(wearDrift * 100, 2),
      decompositionIdentityOk: identityCheck,
      reversibleRecoveryRatio: round(recoveryRatio, 3),
      hotThermalDominant, coolWearDominant,
      decompositionNote: '传感总缺口 = 可逆(温度史) + 不可逆(永久磨损)，两项逐圈可加；温度史是裁决依据，RFID 与挂载轨迹核对身份。',
    };
  }

  // 身份核对：遥测行的 tireId 与按动作重放的逐圈挂载轨迹一致
  function checkIdentity(s, tireId) {
    const rows = s.telemetry.filter(r => r.tireId === tireId);
    const trail = mountTrail(s, tireId);
    const traceOk = rows.every(r => trail.some(p => p.lap === r.lap && p.slot === r.slot));
    const rfidOk = !!s.tires[tireId].rfid;
    return {
      tireId, rfid: s.tires[tireId].rfid, rfidOk,
      slotsUsed: Array.from(new Set(rows.map(r => r.slot))),
      traceOk,
      mountNow: SLOTS.find(sl => s.mount[sl] === tireId),
      match: rfidOk && traceOk,
      note: traceOk ? 'RFID 与逐圈挂载轨迹一致：传感读数身份 = 台账身份。' : '身份轨迹存在不一致，需核对轮胎。',
    };
  }

  // 依据动作日志重放某胎在每个已完成圈所在轮位（动作发生在 a.lap 圈完成之后）
  function mountTrail(s, tireId) {
    const events = [{ lap: 0, mount: Object.assign({}, s.baseline.mount) }];
    const mount = Object.assign({}, s.baseline.mount);
    for (const a of s.actions) {
      if (a.type === 'swap') {
        const [x, y] = a.slots;
        const ix = mount[x], iy = mount[y];
        mount[x] = iy; mount[y] = ix;
      } else if (a.type === 'rotation') {
        const next = Object.assign({}, mount);
        for (const [x, y] of ROTATIONS[a.kind].pairs) { next[x] = mount[y]; next[y] = mount[x]; }
        Object.keys(next).forEach(k => { mount[k] = next[k]; });
      }
      events.push({ lap: a.lap, mount: Object.assign({}, mount) });
    }
    const result = [];
    for (let lap = 0; lap <= s.lapNo; lap++) {
      let m = events[0].mount;
      for (const e of events) if (e.lap < lap || lap === 0) m = e.mount;
      result.push({ lap, slot: SLOTS.find(sl => m[sl] === tireId) });
    }
    return result;
  }

  // 左右不对称互换报告：磨损是否随身份迁移
  function asymmetryReport(s) {
    const ids = Object.keys(s.tires);
    const byIdentity = ids.map(id => {
      const t = s.tires[id];
      const hist = tireLapHistory(s, id);
      const base = s.baseline.tires[id];
      const heavyKey = t.heavyShoulder; // 'A' 或 'B'
      const lightKey = heavyKey === 'A' ? 'B' : 'A';
      const heavyDelta = t.shoulders[heavyKey] - base.shoulders[heavyKey];
      const lightDelta = t.shoulders[lightKey] - base.shoulders[lightKey];
      return {
        tireId: id, label: t.label, compound: t.compound,
        slotBefore: Object.keys(s.baseline.mount).find(sl => s.baseline.mount[sl] === id),
        slotAfter: SLOTS.find(sl => s.mount[sl] === id),
        heavyShoulder: heavyKey,
        asymBias: t.asymBias,
        heavyBeforeMm: round(base.shoulders[heavyKey], 3),
        heavyAfterMm: round(t.shoulders[heavyKey], 3),
        heavyDeltaMm: round(heavyDelta, 4),
        lightDeltaMm: round(lightDelta, 4),
        identityBound: heavyDelta > lightDelta * 1.2,
        sessionKm: round(t.sessionKm, 2),
        sessionWearMm: round(t.sessionWearDelta, 4),
      };
    });
    const asymTires = byIdentity.filter(r => (s.tires[r.tireId].asymBias || 1) > 1.5);
    const identityMigration = asymTires.length > 0 && asymTires.every(r => r.identityBound);

    // 按轮位归因的朴素视角（用于对照：轮位在互换后改挂了另一身份的胎）
    const bySlot = SLOTS.map(slot => {
      const id = s.mount[slot];
      const rows = s.lapRecords.filter(r => r.slot === slot);
      return {
        slot, slotName: SLOT_NAMES[slot], tireId: id,
        sessionWearMm: round(rows.reduce((a, r) => a + r.dWearMm, 0), 4),
        sessionKm: round(rows.reduce((a, r) => a + r.distKm, 2), 2),
      };
    });

    return {
      identityMigration,
      label: identityMigration ? 'wear_migrates_with_identity' : 'inconclusive',
      labelZh: identityMigration ? '磨损随轮胎身份迁移' : '结果不确定',
      byIdentity, bySlot,
      conclusion: identityMigration
        ? '左右互换后，每条标记重肩的增量仍跟随原 tireId（T-W1/T-W2 各自的重肩继续更快磨损），与轮位无关。'
        : '未观察到稳定的身份绑定偏磨，需增加圈数或检查标注。',
    };
  }

  // 身份替换复测报告：里程跟着胎而非轮位
  function replacementReport(s) {
    const usedId = s.def.replaceTireId || 'T-RFU';
    const newId = s.def.newTireId || 'T-RLN';
    const line = id => {
      const t = s.tires[id];
      const rows = s.telemetry.filter(r => r.tireId === id);
      const sessionKm = rows.reduce((a, r) => a + (r.wheelSpeedKmh / 3.6) * r.dtS / 1000, 0);
      const slotLaps = {};
      for (const r of s.lapRecords.filter(x => x.tireId === id)) {
        slotLaps[r.slot] = (slotLaps[r.slot] || 0) + 1;
      }
      return {
        tireId: id, label: t.label,
        baselineAgeKm: s.baseline.tires[id].ageKm,
        finalAgeKm: round(t.ageKm, 2),
        sessionKm: round(sessionKm, 3),
        conserved: Math.abs(t.ageKm - (s.baseline.tires[id].ageKm + sessionKm)) < 0.05,
        slotLaps,
        currentSlot: SLOTS.find(sl => s.mount[sl] === id),
      };
    };
    const used = line(usedId), neu = line(newId);

    // 逐圈累计（身份视角）
    const identityCum = {};
    for (const id of Object.keys(s.tires)) identityCum[id] = [];
    let acc = {};
    for (const r of s.lapRecords) {
      acc[r.tireId] = (acc[r.tireId] || 0) + r.distKm;
      for (const id of Object.keys(s.tires)) {
        identityCum[id].push({ lap: r.lap, km: round(acc[id] || 0, 3) });
      }
    }
    // 逐圈累计（轮位视角）
    const slotCum = {};
    for (const slot of SLOTS) slotCum[slot] = [];
    const accSlot = {};
    for (const r of s.lapRecords) {
      accSlot[r.slot] = (accSlot[r.slot] || 0) + r.distKm;
      for (const slot of SLOTS) slotCum[slot].push({ lap: r.lap, km: round(accSlot[slot] || 0, 3), tireId: s.lapRecords.find(x => x.lap === r.lap && x.slot === slot).tireId });
    }

    const replaceAction = s.actions.find(a => a.type === 'swap' && a.slots.indexOf(s.def.swap.from) >= 0 && a.slots.indexOf(s.def.swap.to) >= 0);
    const swapLap = replaceAction ? replaceAction.lap : null;

    const checks = [
      {
        id: 'used-mileage-follows-tire',
        ok: used.conserved,
        text: '旧右前胎 ' + usedId + ' 终身里程 = 基线 ' + used.baselineAgeKm + ' km + 复测 ' + used.sessionKm + ' km = ' + used.finalAgeKm + ' km（跨越 FR→RL 换位连续累计）',
      },
      {
        id: 'new-mileage-follows-tire',
        ok: neu.conserved,
        text: '全新左后胎 ' + newId + ' 里程从 0 起累计 ' + neu.sessionKm + ' km（换位后挂载到 FR，历史仍记在 ' + newId + ' 身份下）',
      },
      {
        id: 'post-swap-slot-identity',
        ok: swapLap !== null && s.telemetry.filter(r => r.lap > swapLap && r.slot === s.def.swap.to).every(r => r.tireId === usedId),
        text: '替换后左后轮位 ' + s.def.swap.to + ' 的全部遥测行 tireId 均为 ' + usedId + '；轮位不持有里程，身份持有里程。',
      },
      {
        id: 'total-distance-conserved',
        ok: Math.abs(
          Object.values(identityCum).reduce((a, arr) => a + (arr.length ? arr[arr.length - 1].km : 0), 0) -
          Object.values(slotCum).reduce((a, arr) => a + (arr.length ? arr[arr.length - 1].km : 0), 0)
        ) < 0.05,
        text: '按身份汇总的复测里程与按轮位汇总相等（总量守恒，归属不同）。',
      },
    ];
    return { used, new: neu, identityCum, slotCum, swapLap, checks, allPass: checks.every(c => c.ok) };
  }

  // 局内目标 + 按负荷历史解释得分
  function objectiveStatus(s, reviewResult) {
    const sum = loadHistorySummary(s);
    const ids = Object.keys(s.tires);
    const tiresWithHistory = ids.filter(id => (sum[id].laps) > 0).length;
    const maxRecover = ids.map(id => {
      const r = adjudicateThermal(s, id);
      return r.ready ? r.reversibleRecoveryRatio : 0;
    });
    const bestRecovery = Math.max.apply(null, maxRecover.concat([0]));
    const reviewPass = !!(reviewResult && reviewResult.pass);

    const reqs = [
      {
        id: 'laps', name: '完成 6 圈有效测试',
        target: 6, value: Math.min(s.lapNo, 6), unit: '圈',
        progress: clamp(s.lapNo / 6, 0, 1),
      },
      {
        id: 'history', name: '四只轮胎身份台账各有负荷历史',
        target: 4, value: tiresWithHistory, unit: '只',
        progress: tiresWithHistory / 4,
      },
      {
        id: 'rotate', name: '执行一次轮胎换位且身份轨迹连续',
        target: 1, value: s.flags.rotated || s.flags.swapped ? 1 : 0, unit: '次',
        progress: (s.flags.rotated || s.flags.swapped) ? 1 : 0,
      },
      {
        id: 'thermal', name: '最热胎可逆衰减经操作恢复 ≥ 50%',
        target: 0.5, value: round(bestRecovery, 2), unit: '',
        progress: clamp(bestRecovery / 0.5, 0, 1),
      },
      {
        id: 'review', name: '独立复核负荷历史 / 磨耗偏差 ≤ 5%',
        target: 1, value: reviewPass ? 1 : 0, unit: '',
        progress: reviewPass ? 1 : (reviewResult ? 0.4 : 0),
      },
    ];

    // 加权得分
    const weights = { laps: 20, history: 15, rotate: 15, thermal: 25, review: 25 };
    const score = Math.round(reqs.reduce((a, r) => a + weights[r.id] * r.progress, 0));

    // 按轮胎负荷历史生成得分 / 局面解释
    const totalWorkKj = ids.reduce((a, id) => a + sum[id].sessionSlipWorkKj, 0) || 1;
    const lines = ids.map(id => {
      const h = sum[id];
      const share = (h.sessionSlipWorkKj / totalWorkKj * 100);
      return {
        tireId: id, label: s.tires[id].label, slot: h.mountedSlot,
        compound: COMPOUNDS[s.tires[id].compound].name,
        workSharePct: round(share, 1),
        workKj: h.sessionSlipWorkKj,
        km: h.sessionKm,
        wearMm: h.wearMm,
        tempMaxC: h.tempMaxC,
        gripPct: h.currentGripPct,
        sentence:
          id + '（' + COMPOUNDS[s.tires[id].compound].name + ' @' + SLOT_NAMES[h.mountedSlot] +
          '）累计滑移功 ' + h.sessionSlipWorkKj + ' kJ（占全场 ' + share.toFixed(1) + '%）、' +
          '里程 ' + h.sessionKm + ' km、峰值温度 ' + h.tempMaxC + '°C、永久磨损 ' + h.wearMm +
          ' mm，当前抓地指数 ' + h.currentGripPct + '。',
      };
    });

    const hottest = ids.slice().sort((a, b) => sum[b].tempMaxC - sum[a].tempMaxC)[0];
    const hottestInfo = sum[hottest];
    let situation;
    if (score >= 85) situation = '局面可控：负荷历史分布与换位/冷却操作匹配，身份台账完整，磨耗可预测。';
    else if (score >= 60) situation = '局面基本可控：仍有目标项未完成（见清单），按各胎负荷历史调整驾驶线或换位即可提分。';
    else situation = '局面待管理：圈数 / 换位 / 热恢复 / 复核尚未完成；高滑移功或高温轮胎正在按自身历史累积衰减。';

    return { reqs, score, weights, explanations: lines, situation, hottestTire: hottest, hottestTempC: hottestInfo.tempMaxC };
  }

  // 冻结为可复核的数据快照（供 generate_data / 复核台使用）
  function freezeScenario(s) {
    const summary = loadHistorySummary(s);
    return {
      format: 'tire-wear-practice/1',
      version: VERSION,
      scenarioId: s.def.id,
      scenarioName: s.def.name,
      seed: s.def.seed,
      vehicle: deepClone(VEH),
      physics: deepClone(PHYS),
      compounds: deepClone(COMPOUNDS),
      lines: deepClone(LINES),
      track: { vProfile: V_PROFILE.slice(), kappaProfile: KAPPA_PROFILE.slice() },
      initialMount: deepClone(s.baseline.mount),
      finalMount: deepClone(s.mount),
      tireMeta: Object.keys(s.tires).map(id => {
        const t = s.tires[id];
        return {
          id, label: t.label, compound: t.compound, rfid: t.rfid,
          initialSlot: Object.keys(s.baseline.mount).find(sl => s.baseline.mount[sl] === id),
          initialAgeKm: s.baseline.tires[id].ageKm,
          initialWearMm: s.baseline.tires[id].wearMm,
          initialShoulders: deepClone(s.baseline.tires[id].shoulders),
          initialTempC: s.baseline.tires[id].tempC,
          asymBias: t.asymBias, heavyShoulder: t.heavyShoulder,
        };
      }),
      actions: deepClone(s.actions),
      telemetry: deepClone(s.telemetry),
      lapRecords: deepClone(s.lapRecords),
      runtime: {
        byTire: Object.keys(s.tires).map(id => {
          const h = summary[id];
          const t = s.tires[id];
          return {
            tireId: id,
            sessionKm: h.sessionKm,
            ageKm: h.ageKm,
            sessionSlipWorkJ: round(t.sessionSlipWorkJ, 1),
            sessionWearDeltaMm: h.sessionWearDeltaMm,
            finalWearMm: h.wearMm,
            finalShoulders: deepClone(t.shoulders),
            finalTempC: h.tempC,
          };
        }),
      },
    };
  }

  return {
    VERSION, G, VEH, PHYS, SLOTS, SLOT_NAMES, SIDE, IS_FRONT,
    COMPOUNDS, LINES, ROTATIONS, SCENARIO_DEFS,
    clamp, round, mulberry32, deepClone,
    createSession, setLine, swapSlots, rotate,
    moveHotTireToRear, performIdentityReplace,
    runLap, runLaps,
    tireLapHistory, loadHistorySummary,
    gripDecomp, thermalSeries,
    adjudicateThermal, checkIdentity, mountTrail,
    asymmetryReport, replacementReport,
    objectiveStatus, freezeScenario, deriveFz,
  };
});
