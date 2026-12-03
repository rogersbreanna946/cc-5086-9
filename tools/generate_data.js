#!/usr/bin/env node
/*
 * 生成复核练习场景数据与轮胎磨耗人工标注小样。
 * 用法：node tools/generate_data.js
 * 输出：
 *   data/practice_scenario.json   —— 练习复核场景（原始通道 + 运行台账，供 ReviewEngine / Python 复核）
 *   data/practice_scenario.js     —— 浏览器 file:// 直接打开 index.html 时载入的同名全局数据
 *   samples/tire_wear_sample.json —— 左右互换不对称磨耗小样（保留已有 manual_annotation）
 *   samples/tire_wear_sample.csv  —— 小样逐圈数据
 */
'use strict';
const fs = require('fs');
const path = require('path');
const TL = require('../js/core.js');

const ROOT = path.join(__dirname, '..');
const DATA_DIR = path.join(ROOT, 'data');
const SAMPLE_DIR = path.join(ROOT, 'samples');
fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(SAMPLE_DIR, { recursive: true });

function writeJson(file, obj) {
  fs.writeFileSync(file, JSON.stringify(obj, null, 2) + '\n', 'utf8');
  console.log('written', path.relative(ROOT, file), (fs.statSync(file).size / 1024).toFixed(1) + ' KB');
}

// ---------------------------------------------------------------- 1. 练习复核场景
const practice = TL.createSession('practice');
TL.runLaps(practice, practice.def.defaultLaps);
const practiceSnapshot = TL.freezeScenario(practice);
practiceSnapshot.generatedBy = 'tools/generate_data.js';
practiceSnapshot.generationNote = '由 js/core.js 确定性种子运行产生；复核方使用 js/review.js 或 tools/verify_review.py 独立重推。';

writeJson(path.join(DATA_DIR, 'practice_scenario.json'), practiceSnapshot);
fs.writeFileSync(
  path.join(DATA_DIR, 'practice_scenario.js'),
  '/* 自动生成：练习复核场景数据（请勿手改；重新生成运行 node tools/generate_data.js） */\n' +
  'window.TIRE_LAB_PRACTICE_SCENARIO = ' + JSON.stringify(practiceSnapshot) + ';\n',
  'utf8'
);
console.log('written data/practice_scenario.js');

// ---------------------------------------------------------------- 2. 不对称磨耗小样
const asym = TL.createSession('asym');
TL.rotate(asym, 'lr'); // 左右互换
TL.runLaps(asym, asym.def.defaultLaps); // 6 圈赛车线
const report = TL.asymmetryReport(asym);

const perLap = asym.lapRecords.map(r => ({
  lap: r.lap,
  tireId: r.tireId,
  slot: r.slot,
  line: r.lineId,
  cooling: r.cooling,
  distanceKm: r.distKm,
  slipWorkJ: r.slipWorkJ,
  fzMaxN: r.fzMaxN,
  tempC: r.tempC,
  tempPeakC: r.tempPeakC,
  wearAvgMm: r.wearAfterMm,
  shoulderAmm: r.shoulderA,
  shoulderBmm: r.shoulderB,
  dWearMm: r.dWearMm,
  gripPct: r.gripPct,
  lossReversible: r.lossReversible,
  lossIrreversible: r.lossIrreversible,
}));

const sample = {
  sampleFormat: 'tire-wear-sample/1',
  title: '轮胎磨耗小样 · 左右互换磨损不对称的胎',
  resultToAnnotate: '磨损随轮胎身份迁移（wear migrates with tire identity）',
  generatedBy: 'tools/generate_data.js 调用 js/core.js 确定性仿真',
  runProvenance: {
    scenarioId: asym.def.id,
    scenarioName: asym.def.name,
    seed: asym.def.seed,
    action: 'rotate:lr（左右互换 FL↔FR、RL↔RR）',
    lapsAfterSwap: asym.def.defaultLaps,
    line: asym.lineId,
    generatedAt: new Date().toISOString(),
  },
  annotationSchema: {
    labelField: 'manual_annotation.label',
    allowedLabels: ['wear_migrates_with_identity', 'wear_follows_slot', 'inconclusive'],
    rule: '比较互换后每条标记重肩的增量归属：若增量始终跟随 tireId 自带的 heavyShoulder 标记，则标注 wear_migrates_with_identity；若跟随当前轮位的典型负荷肩，则标注 wear_follows_slot。',
  },
  tires: asym.def.tires.map(td => {
    const t = asym.tires[td.id];
    const base = asym.baseline.tires[td.id];
    return {
      tireId: td.id,
      label: td.label,
      compound: td.compound,
      rfid: td.rfid,
      asymBias: t.asymBias,
      heavyShoulder: t.heavyShoulder,
      initial: {
        slot: Object.keys(asym.baseline.mount).find(sl => asym.baseline.mount[sl] === td.id),
        ageKm: base.ageKm,
        wearAvgMm: base.wearMm,
        shoulders: base.shoulders,
        tempC: base.tempC,
      },
      final: {
        slot: asym.mount ? Object.keys(asym.mount).find(sl => asym.mount[sl] === td.id) : t.slot,
        ageKm: Math.round(t.ageKm * 100) / 100,
        wearAvgMm: Math.round(t.wearMm * 1000) / 1000,
        shoulders: { A: Math.round(t.shoulders.A * 1000) / 1000, B: Math.round(t.shoulders.B * 1000) / 1000 },
        tempC: Math.round(t.tempC * 10) / 10,
        sessionKm: Math.round(t.sessionKm * 100) / 100,
        sessionWearDeltaMm: Math.round(t.sessionWearDelta * 1000) / 1000,
      },
    };
  }),
  perLap,
  identityResult: {
    label: report.label,
    labelZh: report.labelZh,
    identityMigration: report.identityMigration,
    byIdentity: report.byIdentity,
    bySlot: report.bySlot,
    conclusion: report.conclusion,
  },
  // 人工标注由复核者填写；重新生成数据时保留该块
  manual_annotation: null,
};

const samplePath = path.join(SAMPLE_DIR, 'tire_wear_sample.json');
let existingAnnotation = null;
if (fs.existsSync(samplePath)) {
  try {
    const old = JSON.parse(fs.readFileSync(samplePath, 'utf8'));
    if (old && old.manual_annotation) existingAnnotation = old.manual_annotation;
  } catch (e) { /* 旧文件损坏则覆盖 */ }
}
if (existingAnnotation) sample.manual_annotation = existingAnnotation;
writeJson(samplePath, sample);

// CSV 小样
const csvHeader = [
  'lap', 'tire_id', 'slot', 'line', 'distance_km', 'slip_work_j', 'fz_max_n',
  'temp_c', 'temp_peak_c', 'wear_avg_mm', 'shoulder_a_mm', 'shoulder_b_mm',
  'dwear_mm', 'grip_pct', 'loss_reversible', 'loss_irreversible',
].join(',');
const csvRows = perLap.map(r => [
  r.lap, r.tireId, r.slot, r.line, r.distanceKm, Math.round(r.slipWorkJ), r.fzMaxN,
  r.tempC, r.tempPeakC, r.wearAvgMm, r.shoulderAmm, r.shoulderBmm,
  r.dWearMm, r.gripPct, r.lossReversible, r.lossIrreversible,
].join(','));
fs.writeFileSync(path.join(SAMPLE_DIR, 'tire_wear_sample.csv'), csvHeader + '\n' + csvRows.join('\n') + '\n', 'utf8');
console.log('written samples/tire_wear_sample.csv (' + csvRows.length + ' rows)');

// 控制台打印人工标注所需的关键真实数字
console.log('\n--- 小样关键数据（供人工标注核对）---');
for (const r of report.byIdentity) {
  console.log(`${r.tireId} ${r.slotBefore}->${r.slotAfter} heavy=${r.heavyShoulder} ` +
    `Δ重肩=${r.heavyDeltaMm}mm Δ轻肩=${r.lightDeltaMm}mm identityBound=${r.identityBound}`);
}
console.log('identityMigration =', report.identityMigration, '->', report.label);
console.log('\n生成完成。下一步：人工填写 samples/tire_wear_sample.json 的 manual_annotation，然后运行 python3 tools/verify_review.py');
