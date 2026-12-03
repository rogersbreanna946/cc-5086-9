#!/usr/bin/env node
/*
 * 维修追查子系统测试（零依赖，node tests/forensics.js）。
 * 锁定任务简报的每一条取证结论：
 *  维修记录↔RFID↔交接链；反查错误轮位及其适用范围；随胎账本与两轮回放；
 *  slot 键缓存错位复现 / tireId 键修复；热关断分离；探针开关等价；
 *  前后轮数据交换首异常；赛道最大变化定位；不对称胎身份迁移回归；CLI 复跑工件。
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const cp = require('child_process');

const WORK = path.join(__dirname, '..');
const TL = require(path.join(WORK, 'js', 'core.js'));
const F = require(path.join(WORK, 'js', 'diagnostics.js'));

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

console.log('维修追查 · 取证子系统测试');

const maintenanceJson = JSON.parse(fs.readFileSync(path.join(WORK, 'data', 'maintenance_records.json'), 'utf8'));
const R = F.runInvestigation(TL, { maintenance: maintenanceJson });

test('总编排 15 项核对全部通过且报告确定性可复跑', () => {
  assert.strictEqual(R.allPass, true, R.checks.filter(c => !c.ok).map(c => c.id).join(','));
  assert.ok(R.checks.length >= 15);
  assert.ok(R.checks.every(c => c.ok));
  const R2 = F.runInvestigation(TL, { maintenance: maintenanceJson });
  assert.deepStrictEqual(R.cacheIncident.faulty.series, R2.cacheIncident.faulty.series);
  assert.strictEqual(R.trackChange.thermal.maxSegment.seg, R2.trackChange.thermal.maxSegment.seg);
});

test('权威维修记录：MIX-MNT-20261203-01 交换 FR↔RL 且双 RFID 已核对', () => {
  const rec = maintenanceJson.records[0];
  assert.strictEqual(rec.maintenanceId, 'MIX-MNT-20261203-01');
  assert.deepStrictEqual(rec.slots, ['FR', 'RL']);
  assert.strictEqual(rec.effectiveAfterLap, 4);
  assert.strictEqual(rec.rfidVerified, true);
  assert.strictEqual(rec.handoff.FR.rfid, 'RFID-HARD-H1');
  assert.strictEqual(rec.handoff.RL.rfid, 'RFID-SOFT-S2');
  assert.deepStrictEqual(rec.afterMount, { FL: 'T-S1', FR: 'T-H1', RL: 'T-S2', RR: 'T-H2' });
  // 浏览器伴随数据与 JSON 同源
  const sandbox = { window: {} };
  vm.runInNewContext(fs.readFileSync(path.join(WORK, 'data', 'maintenance_records.js'), 'utf8'), sandbox);
  assert.strictEqual(sandbox.window.TIRE_LAB_MAINTENANCE_RECORDS.records[0].maintenanceId, rec.maintenanceId);
});

test('交接链重放：L4 仍为旧挂载，L5 起 FR=T-H1 / RL=T-S2', () => {
  const chain = F.buildHandoffChain(maintenanceJson, R.ledger.baselineMount);
  assert.strictEqual(chain.steps.length, 1);
  assert.deepStrictEqual(chain.mountAtLap(4), { FL: 'T-S1', FR: 'T-S2', RL: 'T-H1', RR: 'T-H2' });
  assert.deepStrictEqual(chain.mountAtLap(5), { FL: 'T-S1', FR: 'T-H1', RL: 'T-S2', RR: 'T-H2' });
  assert.deepStrictEqual(chain.mountAtLap(10), chain.mountAtLap(5));
});

test('RFID 一致性核对通过；篡改 RFID 能检出 rfid_mismatch 冲突', () => {
  const ok = F.assessRfidConsistency(TL, maintenanceJson);
  assert.strictEqual(ok.ok, true, JSON.stringify(ok.conflicts));
  const tampered = JSON.parse(JSON.stringify(maintenanceJson));
  tampered.records[0].handoff.FR.rfid = 'RFID-FAKE-999';
  const bad = F.assessRfidConsistency(TL, tampered);
  assert.strictEqual(bad.ok, false);
  assert.ok(bad.conflicts.some(c => c.type === 'rfid_mismatch' && c.tireId === 'T-H1' && c.recordRfid === 'RFID-FAKE-999'));
  const badMount = JSON.parse(JSON.stringify(maintenanceJson));
  badMount.records[0].beforeMount.FL = 'T-H2';
  assert.strictEqual(F.assessRfidConsistency(TL, badMount).ok, false);
});

test('交接反查：L5/FR 异常旧身份 T-S2 实际在 RL，给出错误轮位诊断', () => {
  const rev = R.handoffReverse;
  assert.strictEqual(rev.mismatch, true);
  assert.strictEqual(rev.expectedTireAtSlot, 'T-H1');
  assert.strictEqual(rev.observedTireId, 'T-S2');
  assert.strictEqual(rev.actualSlotAtLap, 'RL');
  assert.ok(rev.diagnosis.includes('T-S2') && rev.diagnosis.includes('RL'));
  const chain = F.buildHandoffChain(maintenanceJson, R.ledger.baselineMount);
  const consistent = F.reverseSlotLookup(chain, { lap: 3, slot: 'FR', observedTireId: 'T-S2' });
  assert.strictEqual(consistent.mismatch, false);
});

test('反查适用范围：动作与记录完整对齐时 applicable；缺维修单时降级为部分/不可用', () => {
  const scope = R.maintenance.scope;
  assert.strictEqual(scope.applicable, true);
  assert.strictEqual(scope.mode, 'handoff-chain-complete');
  assert.strictEqual(scope.covered[0].maintenanceId, 'MIX-MNT-20261203-01');
  assert.strictEqual(scope.covered[0].lap, 4);
  const actions = [{ seq: 1, type: 'swap', lap: 4, slots: ['FR', 'RL'] }];
  const none = F.assessHandoffScope({ records: [] }, actions);
  assert.strictEqual(none.applicable, false);
  assert.strictEqual(none.mode, 'no-handoff-coverage');
  assert.strictEqual(none.missingRecords.length, 1);
  const partial = F.assessHandoffScope(maintenanceJson, [
    { seq: 1, type: 'swap', lap: 4, slots: ['FR', 'RL'] },
    { seq: 2, type: 'swap', lap: 8, slots: ['FL', 'RR'] },
  ]);
  assert.strictEqual(partial.applicable, false);
  assert.strictEqual(partial.mode, 'partial-coverage');
  assert.strictEqual(partial.missingRecords.length, 1);
  assert.ok(partial.scopeNote.includes('按 tireId'));
});

test('随胎磨耗账本：4 只胎 × 10 圈条目，主键 tireId，换位后 slot 轨迹切换且磨损连续', () => {
  const L = R.ledger;
  assert.strictEqual(L.format, 'tire-following-wear-ledger/1');
  assert.deepStrictEqual(Object.keys(L.tires).sort(), ['T-H1', 'T-H2', 'T-S1', 'T-S2']);
  for (const id of Object.keys(L.tires)) {
    const t = L.tires[id];
    assert.strictEqual(t.accountingKey, 'tireId');
    assert.strictEqual(t.entries.length, 10);
    for (let i = 1; i < t.entries.length; i++) {
      assert.ok(t.entries[i].wearAfterMm >= t.entries[i - 1].wearAfterMm - 1e-9, id + ' 磨损单调不减');
    }
  }
  const s2 = L.tires['T-S2'].entries;
  assert.strictEqual(s2[3].lap, 4);
  assert.strictEqual(s2[3].slot, 'FR');
  assert.strictEqual(s2[4].lap, 5);
  assert.strictEqual(s2[4].slot, 'RL');
  assert.ok(approx(s2[3].wearAfterMm, 1.8025, 1e-3));
  assert.ok(approx(s2[4].wearAfterMm, 1.9655, 1e-3));
  const h1 = L.tires['T-H1'].entries;
  assert.strictEqual(h1[3].slot, 'RL');
  assert.strictEqual(h1[4].slot, 'FR');
  assert.ok(approx(h1[4].wearAfterMm, 0.3123, 1e-3));
  assert.strictEqual(L.finalMount.FR, 'T-H1');
  assert.strictEqual(L.finalMount.RL, 'T-S2');
});

test('账本回放交换两轮回放：40 条 (lap,slot) 全一致，交换双胎身份连续', () => {
  const rp = R.replay;
  assert.strictEqual(rp.ok, true);
  assert.strictEqual(rp.entriesChecked, 40);
  assert.strictEqual(rp.mismatches.length, 0);
  assert.strictEqual(rp.swapChecks.length, 1);
  const c = rp.swapChecks[0];
  assert.strictEqual(c.tireAtA, 'T-S2');
  assert.strictEqual(c.tireAtB, 'T-H1');
  assert.deepStrictEqual(c.tireAtASlotsBefore, ['FR']);
  assert.deepStrictEqual(c.tireAtASlotsAfter, ['RL']);
  assert.deepStrictEqual(c.tireAtBSlotsBefore, ['RL']);
  assert.deepStrictEqual(c.tireAtBSlotsAfter, ['FR']);
  assert.strictEqual(c.identityContinuous, true);
});

test('slot 键求值缓存复现旧磨损重现：首异常恰为 L5/FR，T-S2 旧条目命中 T-H1', () => {
  const f = R.cacheIncident.faulty;
  assert.strictEqual(f.keyBy, 'slot');
  assert.strictEqual(f.anomalies.length, 2);
  assert.strictEqual(f.anomalies[0].lap, 5);
  assert.strictEqual(f.anomalies[0].slot, 'FR');
  assert.strictEqual(f.anomalies[0].cachedTireId, 'T-S2');
  assert.strictEqual(f.anomalies[0].currentTireId, 'T-H1');
  assert.strictEqual(f.anomalies[1].slot, 'RL');
  assert.strictEqual(f.anomalies[1].cachedTireId, 'T-H1');
  assert.strictEqual(f.anomalies[1].currentTireId, 'T-S2');
  assert.ok(approx(f.firstAnomaly.errorMm, 1.5363, 0.001));
  assert.ok(approx(f.firstAnomaly.crossIdentityGapMm, 1.5363, 0.001));
  assert.ok(f.maxAbsErrMm > 1.5);
  // 污染持续到 L10：FR 报告值远高于权威 T-H1
  assert.ok(approx(f.finalErrors.FR.errorMm, 1.536, 0.01));
  assert.ok(approx(f.finalErrors.RL.errorMm, -1.536, 0.01));
});

test('修复一：tireId 键缓存与按胎号磨耗史逐圈一致（误差仅舍入级）', () => {
  const fx = R.cacheIncident.fixedIdentity;
  assert.strictEqual(fx.keyBy, 'tireId');
  assert.strictEqual(fx.firstAnomaly, null);
  assert.ok(fx.maxAbsErrMm < 1e-3, 'maxAbsErr=' + fx.maxAbsErrMm);
});

test('修复二：slot 键 + 换位失效并从权威史重建基线，同样消除错位', () => {
  const fi = R.cacheIncident.fixedInvalidate;
  assert.strictEqual(fi.invalidateOnSwap, true);
  assert.strictEqual(fi.firstAnomaly, null);
  assert.ok(fi.maxAbsErrMm < 1e-3, 'maxAbsErr=' + fi.maxAbsErrMm);
  assert.ok(fi.cacheStats.invalidations >= 2);
});

test('关闭热模型同输入重测：缓存错位仍在 L5/FR 同身份复现，污染量仅温度级漂移', () => {
  const ts = R.thermalSeparation;
  assert.strictEqual(ts.sameFirstLocation, true);
  assert.ok(approx(ts.faultyOnThermal.crossIdentityGapMm, 1.5363, 0.001));
  assert.ok(approx(ts.faultyThermalOff.crossIdentityGapMm, 1.5685, 0.002));
  assert.ok(ts.gapDriftMm < 0.1);
  const offRun = F.runScriptedMixed(TL, { maintenance: maintenanceJson, thermalEnabled: false });
  const offCache = F.replayCachedEvaluation(TL, offRun.session, { keyBy: 'slot' });
  assert.strictEqual(offCache.firstAnomaly.lap, 5);
  assert.strictEqual(offCache.firstAnomaly.slot, 'FR');
  assert.strictEqual(offCache.firstAnomaly.cachedTireId, 'T-S2');
  assert.strictEqual(offRun.session.thermalEnabled, false);
  // 热关断：温度史冻结，每只胎最终温度等于场景初始温度，温度磨损因子恒中性
  for (const id of Object.keys(offRun.session.tires)) {
    assert.strictEqual(offRun.session.tires[id].tempC, offRun.session.baseline.tires[id].tempC, id + ' 温度应冻结');
  }
  const rec5 = offRun.session.lapRecords.find(r => r.lap === 5 && r.slot === 'FR');
  assert.strictEqual(rec5.tempC, offRun.session.baseline.tires['T-H1'].tempC);
});

test('诊断探针：800 分段 + 40 圈 + 1 最终负荷历史，事件携带输入/中间量/身份链接', () => {
  const tr = R.trace;
  assert.strictEqual(tr.format, 'tire-wear-diagnostic-trace/1');
  assert.deepStrictEqual(tr.counts, { segment: 800, lap: 40, final: 1 });
  const seg = tr.events.find(e => e.kind === 'segment' && e.lap === 5 && e.slot === 'FR');
  assert.ok(seg);
  assert.ok(seg.input && typeof seg.input.vKmh === 'number' && typeof seg.input.axG === 'number');
  assert.ok(seg.mid && typeof seg.mid.fzN === 'number' && typeof seg.mid.workJ === 'number');
  assert.ok(TL.SLOTS.includes(seg.slot) && R.ledger.tires[seg.tireId]);
  const lapEvt = tr.events.find(e => e.kind === 'lap' && e.lap === 5 && e.slot === 'FR');
  assert.ok(lapEvt && typeof lapEvt.wearAfterMm === 'number' && lapEvt.wearAfterMm > 0);
  assert.strictEqual(lapEvt.tireId, 'T-H1');
  const finalEvt = tr.events.find(e => e.kind === 'final-history');
  assert.ok(finalEvt && Array.isArray(finalEvt.loadHistory) && finalEvt.loadHistory.length === 4);
  assert.ok(R.traceSummary.firstAnomaly && R.traceSummary.firstAnomaly.location.includes('FR'));
  // 关闭探针：emit 不落事件
  const off = F.createTracer({ enabled: false, runId: 'off' });
  off.emit('segment', { a: 1 });
  assert.strictEqual(off.events.length, 0);
});

test('禁用探针（不挂载 tracer）同输入重跑：数值历史与带探针运行逐位一致', () => {
  assert.strictEqual(R.probeOffEquivalence.equal, true, JSON.stringify(R.probeOffEquivalence.diffs));
  const traced = F.runScriptedMixed(TL, { maintenance: maintenanceJson, tracer: F.createTracer({ enabled: true }) });
  const bare = F.runScriptedMixed(TL, { maintenance: maintenanceJson, tracer: null });
  const cmp = F.compareSessionHistories(TL, traced.session, bare.session);
  assert.strictEqual(cmp.equal, true, JSON.stringify(cmp.diffs));
  // core 层：挂载一个 enabled tracer 也不改变会话结果
  const s1 = TL.createSession('mixed', { tracer: F.createTracer({ enabled: true }) });
  TL.runLaps(s1, 2);
  const s2 = TL.createSession('mixed');
  TL.runLaps(s2, 2);
  assert.strictEqual(JSON.stringify(s1.lapRecords), JSON.stringify(s2.lapRecords));
  assert.strictEqual(JSON.stringify(s1.telemetry), JSON.stringify(s2.telemetry));
});

test('前后轮数据交换 · 磨损律口径：干净 8 圈首个不合理区间为 FL · L0→L1（ratio≈0.29）', () => {
  const a = R.axleSwapAudit;
  assert.deepStrictEqual(a.swapMap, { FL: 'RL', RL: 'FL', FR: 'RR', RR: 'FR' });
  assert.ok(a.first);
  assert.strictEqual(a.first.slot, 'FL');
  assert.strictEqual(a.first.lap, 1);
  assert.strictEqual(a.first.interval, 'L0->L1');
  assert.strictEqual(a.first.sourceSlot, 'RL');
  assert.ok(a.first.ratio < 0.55);
  assert.ok(approx(a.first.ratio, 0.294, 0.01));
  assert.ok(a.flagCount >= 24);
  assert.ok(a.flags.every(f => f.unreasonable));
});

test('前后轮数据交换 · 台账链口径：事故运行首异常为 FL · L4→L5 跨身份跳变；干净对照无标志', () => {
  const inc = R.axleChainAudit.incident;
  assert.ok(inc.first);
  assert.strictEqual(inc.first.slot, 'FL');
  assert.strictEqual(inc.first.interval, 'L4->L5');
  assert.strictEqual(inc.first.prevTireId, 'T-H1');
  assert.strictEqual(inc.first.nextTireId, 'T-S2');
  assert.ok(approx(inc.first.deltaMm, 1.6993, 0.001));
  assert.strictEqual(R.axleChainAudit.clean.flags.length, 0);
});

test('同一条驾驶输入热开/关重跑：沿 20 分段最大变化定位到 seg19（3800-4000m）', () => {
  const t = R.trackChange.thermal;
  assert.strictEqual(t.perSegDiffMm.length, 20);
  assert.strictEqual(t.maxSegment.seg, 19);
  assert.strictEqual(t.maxSegment.positionLabel, '3800-4000 m');
  assert.ok(t.maxSegment.deltaMm > 0.1);
  assert.ok(approx(t.maxSegment.deltaMm, 0.1275, 0.005));
  const cache = R.trackChange.cache;
  assert.strictEqual(cache.maxSegment.seg, 19);
  assert.ok(approx(cache.maxSegment.deltaMm, 0.2883, 0.01));
  assert.ok(cache.allocation.FR.contaminationMm > 1.5);
  assert.ok(cache.allocation.RL.contaminationMm > 1.5);
});

test('左右互换不对称胎回归：磨损随轮胎身份迁移（wear_migrates_with_identity）', () => {
  const a = R.regression.asym;
  assert.strictEqual(a.label, 'wear_migrates_with_identity');
  assert.strictEqual(a.identityMigration, true);
  assert.strictEqual(a.asymTires.length, 2);
  const w1 = a.asymTires.find(t => t.tireId === 'T-W1');
  const w2 = a.asymTires.find(t => t.tireId === 'T-W2');
  assert.strictEqual(w1.slotBefore, 'FL');
  assert.strictEqual(w1.slotAfter, 'FR');
  assert.ok(w1.heavyDeltaMm > w1.lightDeltaMm * 2);
  assert.ok(approx(w1.heavyDeltaMm, 1.1441, 0.001));
  assert.ok(approx(w1.lightDeltaMm, 0.4086, 0.001));
  assert.strictEqual(w2.slotBefore, 'FR');
  assert.strictEqual(w2.slotAfter, 'FL');
  assert.ok(approx(w2.heavyDeltaMm, 0.9897, 0.001));
  assert.ok(approx(w2.lightDeltaMm, 0.3535, 0.001));
  assert.ok(a.asymTires.every(t => t.identityBound === true));
  // 独立直接调用回归函数
  const direct = F.runAsymRegression(TL);
  assert.strictEqual(direct.identityMigration, true);
  assert.strictEqual(direct.laps, 6);
});

test('复跑工具 tools/investigate.js：子进程退出 0 并写出全部报告工件', () => {
  const cli = path.join(WORK, 'tools', 'investigate.js');
  const res = cp.spawnSync(process.execPath, [cli], { cwd: WORK, encoding: 'utf8', timeout: 60000 });
  assert.strictEqual(res.status, 0, 'CLI stderr: ' + (res.stderr || '') + '\nstdout tail: ' + (res.stdout || '').slice(-800));
  for (const f of ['incident_report.json', 'findings.txt', 'wear_ledger_mixed.json', 'diagnostic_trace_mixed.json', 'cache_replay.json', 'track_change.json', 'asym_regression.json']) {
    const p = path.join(WORK, 'reports', f);
    assert.ok(fs.existsSync(p), '缺少工件 reports/' + f);
    assert.ok(fs.statSync(p).size > 100, f + ' 内容过小');
  }
  const report = JSON.parse(fs.readFileSync(path.join(WORK, 'reports', 'incident_report.json'), 'utf8'));
  assert.strictEqual(report.allPass, true);
  assert.strictEqual(report.checks.length, 15);
  const ledgerArtifact = JSON.parse(fs.readFileSync(path.join(WORK, 'reports', 'wear_ledger_mixed.json'), 'utf8'));
  assert.strictEqual(ledgerArtifact.replay.ok, true);
  const traceArtifact = JSON.parse(fs.readFileSync(path.join(WORK, 'reports', 'diagnostic_trace_mixed.json'), 'utf8'));
  assert.strictEqual(traceArtifact.counts.segment, 800);
  const cacheArtifact = JSON.parse(fs.readFileSync(path.join(WORK, 'reports', 'cache_replay.json'), 'utf8'));
  assert.strictEqual(cacheArtifact.firstAnomaly.slot, 'FR');
  // 子命令也可运行
  const sub = cp.spawnSync(process.execPath, [cli, 'regression'], { cwd: WORK, encoding: 'utf8', timeout: 60000 });
  assert.strictEqual(sub.status, 0, sub.stderr);
});

console.log('\n结果：' + passed + ' 项通过，' + failures.length + ' 项失败。');
if (failures.length) {
  for (const f of failures) console.log('  - ' + f.name + ': ' + (f.error && f.error.message));
  process.exit(1);
}
console.log('维修追查子系统测试全部通过。');
