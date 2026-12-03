#!/usr/bin/env node
'use strict';
/*!
 * 维修追查复跑工具（保留在仓库中，可随时重跑整条取证链）
 *
 * 用法：
 *   node tools/investigate.js              # = all：完整追查 + 写出全部工件 + 中文结论
 *   node tools/investigate.js all           # 同上
 *   node tools/investigate.js replay        # 仅重放维修交换与随胎账本 / 缓存对照
 *   node tools/investigate.js trace         # 仅导出可开关诊断记录（输入→中间量→负荷历史）
 *   node tools/investigate.js regression    # 仅跑左右互换不对称胎回归
 *
 * 工件（reports/）：
 *   incident_report.json        完整结构化追查报告（含 14 项核对）
 *   findings.txt                中文追查结论（人读）
 *   wear_ledger_mixed.json      随轮胎身份走的磨耗账本 + 两轮回放核对
 *   diagnostic_trace_mixed.json 诊断探针事件流（800 分段 + 40 圈 + 最终负荷历史）
 *   cache_replay.json           slot 错误键 / tireId 正确键 / 换位失效三策略对照
 *   track_change.json           热模型对照与缓存足迹沿 20 分段的最大变化地点
 *   asym_regression.json        不对称胎“磨损随身份迁移”回归结果
 *
 * 退出码：全部核对通过为 0，否则为 1（可接入 npm run all / CI）。
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const TL = require(path.join(ROOT, 'js', 'core.js'));
const F = require(path.join(ROOT, 'js', 'diagnostics.js'));

const DATA_JSON = path.join(ROOT, 'data', 'maintenance_records.json');
const DATA_JS = path.join(ROOT, 'data', 'maintenance_records.js');
const REPORTS_DIR = path.join(ROOT, 'reports');

function loadMaintenance() {
  if (fs.existsSync(DATA_JSON)) {
    return JSON.parse(fs.readFileSync(DATA_JSON, 'utf8'));
  }
  console.warn('[investigate] 未找到 data/maintenance_records.json，使用模块内置兜底记录。');
  return F.DEFAULT_MAINTENANCE;
}

function syncBrowserCompanion(maintenance) {
  const body = JSON.stringify(maintenance, null, 2);
  const out = '/* 自动与 data/maintenance_records.json 同源的浏览器伴随数据；由 tools/investigate.js 重新生成，勿手改。 */\n' +
    'window.TIRE_LAB_MAINTENANCE_RECORDS = ' + body + ';\n';
  fs.writeFileSync(DATA_JS, out);
}

function writeJson(name, obj) {
  const p = path.join(REPORTS_DIR, name);
  fs.writeFileSync(p, JSON.stringify(obj, null, 2) + '\n');
  return p;
}

function printFindings(R) {
  const line = '='.repeat(78);
  console.log(line);
  console.log(' 轮胎磨耗身份实验室 · 维修追查复跑');
  console.log(' 场景：' + R.inputScript.scenarioId + '（种子 ' + R.inputScript.seed +
    '） 驾驶线：' + R.inputScript.lineId + '  总圈数：' + R.inputScript.totalLaps);
  console.log(line);
  console.log('【根因】' + R.rootCause.phenomenon);
  console.log('【机制】' + R.rootCause.mechanism);
  console.log('【排温】' + R.thermalSeparation.conclusion);
  console.log('【修复】' + R.rootCause.fix);
  console.log('-'.repeat(78));
  console.log('首个缓存错位异常：' + R.cacheIncident.faulty.firstAnomaly.location);
  console.log('  缓存条目 ' + R.cacheIncident.faulty.firstAnomaly.key +
    ' 持有旧身份 ' + R.cacheIncident.faulty.firstAnomaly.cachedTireId +
    '（累计 ' + R.cacheIncident.faulty.firstAnomaly.staleWearMm + ' mm），' +
    '当前轮位身份 ' + R.cacheIncident.faulty.firstAnomaly.currentTireId +
    '，报告 ' + R.cacheIncident.faulty.firstAnomaly.reportedWearMm +
    ' vs 权威 ' + R.cacheIncident.faulty.firstAnomaly.referenceWearMm +
    '，误差 ' + R.cacheIncident.faulty.firstAnomaly.errorMm + ' mm');
  console.log('交接反查：' + R.handoffReverse.diagnosis);
  console.log('-'.repeat(78));
  console.log('核对清单：');
  for (const c of R.checks) {
    console.log('  ' + (c.ok ? '[PASS]' : '[FAIL]') + ' ' + c.id + ' — ' + c.text);
  }
  console.log('-'.repeat(78));
  console.log('探针：事件 ' + R.traceSummary.counts.segment + ' 分段 / ' +
    R.traceSummary.counts.lap + ' 圈 / ' + R.traceSummary.counts.final + ' 负荷历史；' +
    '首个标记异常：' + (R.traceSummary.firstAnomaly ? R.traceSummary.firstAnomaly.location : '无'));
  console.log('探针禁用等价性：' + (R.probeOffEquivalence.equal ? '完全一致（观察性探针不改变数值）' : '存在差异 ' + R.probeOffEquivalence.diffs.length + ' 项'));
  console.log('前后轮数据交换 · 磨损律首个不合理区间：' +
    (R.axleSwapAudit.first ? R.axleSwapAudit.first.location + '（ratio=' + R.axleSwapAudit.first.ratio + '）' : '无'));
  console.log('前后轮数据交换 · 台账链首个不合理区间：' +
    (R.axleChainAudit.incident.first ? R.axleChainAudit.incident.first.location + '（Δ=' + R.axleChainAudit.incident.first.deltaMm + ' mm）' : '无'));
  console.log('沿赛道最大变化（热开/关同输入）：分段 ' + R.trackChange.thermal.maxSegment.seg +
    '（' + R.trackChange.thermal.maxSegment.positionLabel + '）Δ=' + R.trackChange.thermal.maxSegment.deltaMm + ' mm');
  console.log('沿赛道最大变化（缓存错位足迹）：分段 ' + R.trackChange.cache.maxSegment.seg +
    '（' + R.trackChange.cache.maxSegment.positionLabel + '）Δ=' + R.trackChange.cache.maxSegment.deltaMm + ' mm');
  console.log('不对称回归：' + R.regression.asym.label + ' / identityMigration=' + R.regression.asym.identityMigration);
  for (const t of R.regression.asym.asymTires) {
    console.log('    ' + t.tireId + ' 重旋前 ' + t.slotBefore + ' -> 重旋后 ' + t.slotAfter +
      '：重肩(' + t.heavyShoulder + ') Δ=' + t.heavyDeltaMm +
      ' mm，轻肩 Δ=' + t.lightDeltaMm + ' mm，身份绑定=' + t.identityBound);
  }
  console.log(line);
  console.log('结论：' + (R.allPass ? '全部 ' + R.checks.length + ' 项核对通过。' : '存在未通过核对，见 reports/incident_report.json。'));
}

function writeFindingsTxt(R) {
  const lines = [];
  lines.push('轮胎磨耗旧磨损重现 · 追查结论（由 node tools/investigate.js 确定性生成）');
  lines.push('报告格式：' + R.format);
  lines.push('场景：mixed 混合软硬胎试车组，seed=' + R.inputScript.seed + '，驾驶线=' + R.inputScript.lineId + '，' + R.inputScript.totalLaps + ' 圈');
  lines.push('');
  lines.push('一、现象与根因');
  lines.push('现象：' + R.rootCause.phenomenon);
  lines.push('机制：' + R.rootCause.mechanism);
  lines.push('排温：' + R.thermalSeparation.conclusion);
  lines.push('修复：' + R.rootCause.fix);
  lines.push('参照：' + R.rootCause.referenceMethod);
  lines.push('');
  lines.push('二、维修交接与反查范围');
  lines.push('记录：' + R.maintenance.record.maintenanceId + ' ' + R.maintenance.record.title);
  lines.push('范围判定：mode=' + R.maintenance.scope.mode + ' applicable=' + R.maintenance.scope.applicable);
  lines.push(R.maintenance.scope.scopeNote);
  lines.push('反查：' + R.handoffReverse.diagnosis);
  lines.push('');
  lines.push('三、随胎账本回放');
  lines.push('账本格式：' + R.ledger.format + '；核对圈记录 ' + R.replay.entriesChecked + ' 条，不匹配 ' + R.replay.mismatches.length + ' 条；ok=' + R.replay.ok);
  for (const c of R.replay.swapChecks) {
    lines.push('  ' + c.maintenanceId + '：' + c.tireAtA + ' ' + c.tireAtASlotsBefore.join('/') + ' -> ' + c.tireAtASlotsAfter.join('/') +
      '；' + c.tireAtB + ' ' + c.tireAtBSlotsBefore.join('/') + ' -> ' + c.tireAtBSlotsAfter.join('/') +
      '；identityContinuous=' + c.identityContinuous);
  }
  lines.push('');
  lines.push('四、求值缓存对照');
  const f = R.cacheIncident.faulty;
  lines.push('错误实现 slot 键：首异常 ' + f.firstAnomaly.location);
  lines.push('  最大绝对误差 ' + f.maxAbsErrMm + ' mm；L10 终值误差 ' + JSON.stringify(f.finalErrors));
  lines.push('修复 tireId 键：最大绝对误差 ' + R.cacheIncident.fixedIdentity.maxAbsErrMm + ' mm；首异常=' + R.cacheIncident.fixedIdentity.firstAnomaly);
  lines.push('修复 slot+换位失效：最大绝对误差 ' + R.cacheIncident.fixedInvalidate.maxAbsErrMm + ' mm');
  lines.push('');
  lines.push('五、热模型分离');
  lines.push(R.thermalSeparation.conclusion);
  lines.push('');
  lines.push('六、探针开关等价性');
  lines.push('探针禁用后 lapRecords/telemetry/身份累计完全一致：' + R.probeOffEquivalence.equal);
  lines.push('');
  lines.push('七、前后轮数据交换审计');
  lines.push('磨损律口径首异常：' + (R.axleSwapAudit.first ? R.axleSwapAudit.first.location + ' ratio=' + R.axleSwapAudit.first.ratio : '无'));
  lines.push('台账链口径（事故运行）首异常：' + (R.axleChainAudit.incident.first ? R.axleChainAudit.incident.first.location + ' Δ=' + R.axleChainAudit.incident.first.deltaMm + ' mm' : '无'));
  lines.push('台账链口径（干净 8 圈对照）标志数：' + R.axleChainAudit.clean.flags.length);
  lines.push('');
  lines.push('八、沿赛道变化定位（20 段 × 200 m）');
  lines.push('热开/关：最大变化分段 ' + R.trackChange.thermal.maxSegment.seg + '（' + R.trackChange.thermal.maxSegment.positionLabel + '）Δ=' + R.trackChange.thermal.maxSegment.deltaMm + ' mm');
  lines.push('缓存错位足迹：最大变化分段 ' + R.trackChange.cache.maxSegment.seg + '（' + R.trackChange.cache.maxSegment.positionLabel + '）Δ=' + R.trackChange.cache.maxSegment.deltaMm + ' mm');
  lines.push('');
  lines.push('九、不对称回归');
  lines.push(R.regression.asym.label + ' identityMigration=' + R.regression.asym.identityMigration + '；' + R.regression.asym.conclusion);
  lines.push('');
  lines.push('十、核对清单');
  for (const c of R.checks) lines.push((c.ok ? '[PASS] ' : '[FAIL] ') + c.id + ' — ' + c.text);
  lines.push('');
  lines.push('总判定：' + (R.allPass ? 'PASS' : 'FAIL'));
  fs.writeFileSync(path.join(REPORTS_DIR, 'findings.txt'), lines.join('\n') + '\n');
}

function main() {
  const cmd = process.argv[2] || 'all';
  if (!['all', 'replay', 'trace', 'regression'].includes(cmd)) {
    console.error('未知子命令: ' + cmd + '（可用: all | replay | trace | regression）');
    process.exit(2);
  }
  fs.mkdirSync(REPORTS_DIR, { recursive: true });
  const maintenance = loadMaintenance();
  syncBrowserCompanion(maintenance);

  const R = F.runInvestigation(TL, { maintenance });

  if (cmd === 'all' || cmd === 'replay') {
    writeJson('wear_ledger_mixed.json', {
      format: R.ledger.format,
      runId: R.ledger.runId,
      scenarioId: R.ledger.scenarioId,
      seed: R.ledger.seed,
      baselineMount: R.ledger.baselineMount,
      finalMount: R.ledger.finalMount,
      tireMountTrail: R.ledger.tireMountTrail,
      tires: R.ledger.tires,
      replay: R.replay,
    });
    writeJson('cache_replay.json', {
      generatedBy: 'tools/investigate.js',
      firstAnomaly: R.cacheIncident.faulty.firstAnomaly,
      faultySlotKey: {
        keyBy: 'slot',
        anomalies: R.cacheIncident.faulty.anomalies,
        maxAbsErrMm: R.cacheIncident.faulty.maxAbsErrMm,
        cacheStats: R.cacheIncident.faulty.cacheStats,
        finalErrors: R.cacheIncident.faulty.finalErrors,
        series: R.cacheIncident.faulty.series,
      },
      fixedIdentityKey: {
        keyBy: 'tireId',
        maxAbsErrMm: R.cacheIncident.fixedIdentity.maxAbsErrMm,
        cacheStats: R.cacheIncident.fixedIdentity.cacheStats,
        finalErrors: R.cacheIncident.fixedIdentity.finalErrors,
        series: R.cacheIncident.fixedIdentity.series,
      },
      fixedSlotInvalidate: R.cacheIncident.fixedInvalidate,
      thermalSeparation: {
        sameFirstLocation: R.thermalSeparation.sameFirstLocation,
        gapOn: R.thermalSeparation.faultyOnThermal.crossIdentityGapMm,
        gapOff: R.thermalSeparation.faultyThermalOff.crossIdentityGapMm,
        gapDriftMm: R.thermalSeparation.gapDriftMm,
        conclusion: R.thermalSeparation.conclusion,
      },
    });
  }

  if (cmd === 'all' || cmd === 'trace') {
    writeJson('diagnostic_trace_mixed.json', R.trace);
  }

  if (cmd === 'all') {
    writeJson('track_change.json', {
      thermalOnOffSameInput: R.trackChange.thermal,
      cacheMisalignmentFootprint: R.trackChange.cache,
    });
    writeJson('asym_regression.json', R.regression);
    writeJson('incident_report.json', R);
    writeFindingsTxt(R);
    printFindings(R);
    console.log('\n工件已写出到 reports/：');
    for (const f of ['incident_report.json', 'findings.txt', 'wear_ledger_mixed.json', 'diagnostic_trace_mixed.json', 'cache_replay.json', 'track_change.json', 'asym_regression.json']) {
      const p = path.join(REPORTS_DIR, f);
      console.log('  - ' + path.relative(ROOT, p) + ' (' + fs.statSync(p).size + ' bytes)');
    }
  } else if (cmd === 'trace') {
    console.log('探针事件 ' + R.trace.counts.segment + ' 分段 + ' + R.trace.counts.lap + ' 圈 + ' + R.trace.counts.final + ' 负荷历史；首异常：' +
      (R.trace.firstAnomaly ? R.trace.firstAnomaly.location : '（无）'));
    console.log('已写出 reports/diagnostic_trace_mixed.json');
  } else if (cmd === 'regression') {
    writeJson('asym_regression.json', R.regression);
    console.log('不对称回归：' + R.regression.asym.label + ' identityMigration=' + R.regression.asym.identityMigration);
    console.log('已写出 reports/asym_regression.json');
  } else if (cmd === 'replay') {
    console.log('账本回放 ok=' + R.replay.ok + '，核对 ' + R.replay.entriesChecked + ' 条记录，不匹配 ' + R.replay.mismatches.length);
    console.log('缓存首异常：' + R.cacheIncident.faulty.firstAnomaly.location);
    console.log('已写出 reports/wear_ledger_mixed.json 与 reports/cache_replay.json');
  }

  process.exit(R.allPass ? 0 : 1);
}

main();
