#!/usr/bin/env node
/*
 * 轮胎磨耗项目 —— 模型与局面不变量测试（零依赖，node tests/check.js）。
 * 覆盖任务中的关键叙事：
 *  - 累计里程 / 滑移功 / 磨损以轮胎身份为主键
 *  - 热衰减可逆 vs 永久磨损不可逆，温度史裁决 + 身份核对
 *  - 左右互换不对称胎：磨损随轮胎身份迁移
 *  - 旧右前替换全新左后：里程跟着胎而非轮位
 *  - 独立复核引擎与冻结练习数据一致
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const TL = require('../js/core.js');
const Review = require('../js/review.js');

let passed = 0;
const failures = [];
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log('  [PASS] ' + name);
  } catch (e) {
    failures.push({ name, error: e });
    console.log('  [FAIL] ' + name + '\n         ' + (e && e.message ? e.message : e));
  }
}
function approx(a, b, tol) { return Math.abs(a - b) <= (tol == null ? 1e-6 : tol); }

console.log('轮胎磨耗身份实验室 · 不变量测试');

test('遥测行数 = 圈数 × 4 轮位 × 20 分段，且每行带 tireId+slot', () => {
  const s = TL.createSession('mixed');
  TL.runLaps(s, 3);
  assert.strictEqual(s.telemetry.length, 3 * 4 * 20);
  for (const r of s.telemetry) {
    assert.ok(TL.SLOTS.includes(r.slot));
    assert.ok(s.tires[r.tireId]);
    assert.ok(r.wheelSpeedKmh > 0 && r.dtS > 0);
  }
});

test('混合软硬胎组：软胎磨损率高于硬胎（同圈数同线）', () => {
  const s = TL.createSession('mixed');
  TL.runLaps(s, 6);
  const h = TL.loadHistorySummary(s);
  assert.ok(h['T-S1'].sessionWearDeltaMm > h['T-H1'].sessionWearDeltaMm * 2);
  assert.ok(h['T-S2'].sessionSlipWorkKj > h['T-H1'].sessionSlipWorkKj);
});

test('切换驾驶线改变负荷历史：赛车线滑移功 > 保守线', () => {
  const a = TL.createSession('mixed');
  TL.setLine(a, 'racing');
  TL.runLaps(a, 4);
  const b = TL.createSession('mixed');
  TL.setLine(b, 'conservative');
  TL.runLaps(b, 4, { cooling: false });
  const wa = Object.values(TL.loadHistorySummary(a)).reduce((x, h) => x + h.sessionSlipWorkKj, 0);
  const wb = Object.values(TL.loadHistorySummary(b)).reduce((x, h) => x + h.sessionSlipWorkKj, 0);
  assert.ok(wa > wb * 1.25, `racing ${wa} should exceed conservative ${wb}`);
});

test('热衰减裁决：热胎换位后冷却，温度史裁决为热衰减恢复且身份一致', () => {
  const s = TL.createSession('hot');
  const moved = TL.moveHotTireToRear(s);
  assert.strictEqual(moved.from, 'FR');
  assert.strictEqual(moved.to, 'RL');
  assert.strictEqual(s.mount.RL, 'T-MH');
  assert.strictEqual(s.mount.FR, 'T-MC');
  TL.runLaps(s, 4, { cooling: true });
  const adj = TL.adjudicateThermal(s, 'T-MH');
  assert.ok(adj.ready);
  assert.strictEqual(adj.verdict, 'thermal_recovered_wear_remains');
  assert.ok(adj.tempDropC >= 30, `tempDrop=${adj.tempDropC}`);
  assert.ok(adj.reversibleRecoveryRatio >= 0.6);
  assert.ok(adj.hotAnchor.revShare >= 0.6, '热锚点缺口以可逆为主');
  assert.ok(adj.coolAnchor.irrShare >= 0.6, '冷却后残余以不可逆磨损为主');
  assert.ok(adj.decompositionIdentityOk);
  assert.ok(adj.identity.match, 'RFID + 挂载轨迹身份核对通过');
  // 分解恒等：逐圈 deficit = lossRev + lossIrr
  for (const p of adj.series) {
    assert.ok(approx(p.deficit, p.lossReversible + p.lossIrreversible, 0.002));
  }
  // 磨损相近的对照胎初始差 < 0.2mm，温度差 > 50°C
  const base = s.baseline.tires;
  assert.ok(Math.abs(base['T-MH'].wearMm - base['T-MC'].wearMm) < 0.2);
  assert.ok(base['T-MH'].tempC - base['T-MC'].tempC > 50);
});

test('左右互换不对称胎：磨损随轮胎身份迁移（小样局面）', () => {
  const s = TL.createSession('asym');
  TL.rotate(s, 'lr');
  assert.strictEqual(s.mount.FL, 'T-W2');
  assert.strictEqual(s.mount.FR, 'T-W1');
  TL.runLaps(s, 6);
  const rep = TL.asymmetryReport(s);
  assert.strictEqual(rep.label, 'wear_migrates_with_identity');
  assert.strictEqual(rep.identityMigration, true);
  const w1 = rep.byIdentity.find(r => r.tireId === 'T-W1');
  const w2 = rep.byIdentity.find(r => r.tireId === 'T-W2');
  assert.ok(w1.slotBefore === 'FL' && w1.slotAfter === 'FR');
  assert.ok(w2.slotBefore === 'FR' && w2.slotAfter === 'FL');
  assert.ok(w1.heavyDeltaMm > w1.lightDeltaMm * 1.5);
  assert.ok(w2.heavyDeltaMm > w2.lightDeltaMm * 1.5);
  assert.ok(w1.identityBound && w2.identityBound);
  // 均匀对照胎两肩相等
  const w3 = rep.byIdentity.find(r => r.tireId === 'T-W3');
  assert.ok(approx(w3.heavyDeltaMm, w3.lightDeltaMm, 0.01));
});

test('身份替换复测：累计里程跟着胎而不是轮位', () => {
  const s = TL.createSession('replace');
  TL.runLaps(s, 2); // 旧 RF 仍在 FR；新 LR 在 RL
  assert.strictEqual(s.mount.FR, 'T-RFU');
  assert.strictEqual(s.mount.RL, 'T-RLN');
  TL.performIdentityReplace(s);
  assert.strictEqual(s.mount.RL, 'T-RFU');
  assert.strictEqual(s.mount.FR, 'T-RLN');
  TL.runLaps(s, 8);
  const rep = TL.replacementReport(s);
  assert.strictEqual(rep.allPass, true, rep.checks.filter(c => !c.ok).map(c => c.text).join('; '));
  assert.ok(approx(rep.used.finalAgeKm, 1240 + rep.used.sessionKm, 0.05));
  assert.ok(rep.used.slotLaps.FR === 2 && rep.used.slotLaps.RL === 8);
  assert.ok(approx(rep.new.finalAgeKm, rep.new.sessionKm, 0.05));
  assert.ok(rep.new.slotLaps.RL === 2 && rep.new.slotLaps.FR === 8);
  // 互换后 RL 轮位的所有行都属于 T-RFU
  const bad = s.telemetry.filter(r => r.lap > 2 && r.slot === 'RL' && r.tireId !== 'T-RFU');
  assert.strictEqual(bad.length, 0);
});

test('局内目标：完整操作路径后得分可达 100，且解释按轮胎历史生成', () => {
  const s = TL.createSession('mixed');
  TL.runLaps(s, 6);
  TL.rotate(s, 'cross');
  TL.setLine(s, 'conservative');
  TL.runLaps(s, 3, { cooling: true });
  TL.setLine(s, 'racing');
  TL.runLaps(s, 2);
  const cmp = Review.compare(TL.freezeScenario(s));
  assert.ok(cmp.pass);
  const obj = TL.objectiveStatus(s, cmp);
  assert.strictEqual(obj.score, 100);
  assert.ok(obj.explanations.length === 4);
  assert.ok(obj.explanations.some(e => /滑移功/.test(e.sentence) && /mm/.test(e.sentence)));
});

test('独立复核引擎：实时冻结会话推导与运行值一致', () => {
  const s = TL.createSession('practice');
  TL.runLaps(s, 6);
  const cmp = Review.compare(TL.freezeScenario(s));
  assert.strictEqual(cmp.pass, true);
  assert.strictEqual(cmp.rowsProcessed, 480);
  for (const t of cmp.table) assert.ok(t.pass, t.tireId + ' 未通过');
});

test('冻结的 data/practice_scenario.json 工件可被独立引擎复核通过', () => {
  const file = path.join(__dirname, '..', 'data', 'practice_scenario.json');
  assert.ok(fs.existsSync(file), '先运行 node tools/generate_data.js');
  const sc = JSON.parse(fs.readFileSync(file, 'utf8'));
  const cmp = Review.compare(sc);
  assert.strictEqual(cmp.pass, true);
});

test('人工标注小样：标签与证据数据一致', () => {
  const file = path.join(__dirname, '..', 'samples', 'tire_wear_sample.json');
  const sample = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.ok(sample.manual_annotation && sample.manual_annotation.label === 'wear_migrates_with_identity');
  assert.strictEqual(sample.identityResult.label, 'wear_migrates_with_identity');
  const csv = fs.readFileSync(path.join(__dirname, '..', 'samples', 'tire_wear_sample.csv'), 'utf8').trim().split('\n');
  assert.strictEqual(csv.length, 25); // 表头 + 24 行
});

console.log(`\n结果：${passed} 项通过，${failures.length} 项失败`);
if (failures.length) {
  for (const f of failures) console.log(' - ' + f.name + ': ' + f.error.message);
  process.exit(1);
}
console.log('全部测试通过。');
