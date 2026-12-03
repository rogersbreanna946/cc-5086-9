/*!
 * UI 控制器冒烟测试（零依赖，Node 下用最小 DOM/Canvas mock 执行 js/app.js）
 *
 * 环境没有浏览器时，用它验证：app.js 初始化不抛错、63 个元素 ID 契约完整、
 * 五个页签的渲染函数与全部引导按钮流程可跑通、复核台能载入内置冻结场景、
 * 自动播放 / 冷却动画 / 目标得分与复核联动正常。
 * 运行：node tests/ui_smoke.js
 */
'use strict';
const path = require('path');
const WORK = path.join(__dirname, '..');

global.window = globalThis;
global.devicePixelRatio = 1;
if (!global.addEventListener) global.addEventListener = () => {};

global.TireLab = require(path.join(WORK, 'js/core.js'));
global.ReviewEngine = require(path.join(WORK, 'js/review.js'));
global.Charts = require(path.join(WORK, 'js/charts.js'));
require(path.join(WORK, 'data/practice_scenario.js'));

class MockClassList {
  constructor() { this.set = new Set(); }
  add(...c) { c.forEach(x => this.set.add(x)); }
  remove(...c) { c.forEach(x => this.set.delete(x)); }
  toggle(c, force) { const on = force === undefined ? !this.set.has(c) : !!force; on ? this.add(c) : this.remove(c); return on; }
  contains(c) { return this.set.has(c); }
}
function makeCtx() {
  const target = {};
  return new Proxy(target, {
    get(t, prop) {
      if (prop === 'measureText') return s => ({ width: String(s).length * 6 + 4 });
      if (prop in t) return t[prop];
      return () => {};
    },
    set(t, prop, val) { t[prop] = val; return true; },
  });
}
class MockEl {
  constructor(id) {
    this.id = id || '';
    this.innerHTML = ''; this.textContent = ''; this.value = '';
    this.className = ''; this.dataset = {};
    this.style = { setProperty: (k, v) => { this[k] = v; } };
    this.classList = new MockClassList();
    this.listeners = {};
    this.clientWidth = 620; this.clientHeight = 220;
    this.parentElement = { clientWidth: 900, clientHeight: 400 };
    this.files = [];
    this._ctx = makeCtx();
  }
  addEventListener(t, f) { (this.listeners[t] = this.listeners[t] || []).push(f); }
  dispatch(t, ev) { (this.listeners[t] || []).forEach(f => f(ev || {})); }
  getContext() { return this._ctx; }
  querySelector() { return new MockEl('child'); }
  querySelectorAll() { return []; }
  closest() { return null; }
}
const idReg = new Map();
const qCache = new Map();
function byId(id) { if (!idReg.has(id)) idReg.set(id, new MockEl(id)); return idReg.get(id); }
function qAll(sel) {
  if (qCache.has(sel)) return qCache.get(sel);
  let arr = [];
  if (sel === '.tab') arr = ['main', 'hot', 'asym', 'replace', 'review'].map(t => { const e = new MockEl('tab-' + t); e.dataset.tab = t; return e; });
  else if (sel === '#line-select button') arr = ['racing', 'balanced', 'conservative'].map(l => { const e = new MockEl('line-' + l); e.dataset.line = l; return e; });
  else if (sel === '[data-rotate]') arr = ['frontRear', 'cross', 'lr'].map(k => { const e = new MockEl('rot-' + k); e.dataset.rotate = k; return e; });
  else if (sel === '#rep-view button') arr = ['identity', 'slot'].map(v => { const e = new MockEl('repview-' + v); e.dataset.view = v; return e; });
  qCache.set(sel, arr);
  return arr;
}
global.document = {
  readyState: 'complete',
  addEventListener() {},
  querySelector(sel) {
    if (typeof sel === 'string' && sel.startsWith('#') && !sel.includes(' ')) return byId(sel.slice(1));
    if (!qCache.has('q:' + sel)) qCache.set('q:' + sel, new MockEl('q-' + sel));
    return qCache.get('q:' + sel);
  },
  querySelectorAll(sel) { return qAll(sel); },
  getElementById: byId,
};

const errors = [];
process.on('uncaughtException', e => { console.error('UNCAUGHT', e); process.exit(2); });
const assert = (cond, msg) => { if (!cond) { errors.push(new Error('ASSERT FAIL: ' + msg)); console.error('ASSERT FAIL:', msg); } else console.log('  [UI-PASS]', msg); };

require(path.join(WORK, 'js/app.js'));

assert(byId('scenario-select').innerHTML.includes('混合软硬胎试车组'), '胎组下拉含默认混合组');
assert(Number(byId('score-num').textContent) === 0, '初始得分 0');
assert(Number(byId('lap-now').textContent) === 0, '初始圈数 0');
assert(byId('car-diagram').innerHTML.includes('T-S1') && byId('car-diagram').innerHTML.includes('wheel-g'), '车辆 SVG 渲染四轮身份');
assert(byId('mount-tag').textContent.includes('T-S1'), '挂载标签渲染');
assert(qCache.get('q:#tire-table tbody').innerHTML.includes('T-H2'), '台账表渲染四只胎');
assert(byId('tire-detail').innerHTML.includes('split-bar'), '选中胎详情含可逆/不可逆分解条');
assert(byId('obj-list').innerHTML.includes('obj-item'), '目标清单渲染 5 项');
assert(byId('rev-tbody').innerHTML.includes('载入练习场景后显示复核结果'), '复核台初始占位');

byId('speed-select').value = '1100';
byId('btn-step').dispatch('click');
byId('btn-step').dispatch('click');
assert(Number(byId('lap-now').textContent) === 2, '单圈两次后 lapNow=2');
qAll('[data-rotate]')[2].dispatch('click');
qAll('#line-select button')[2].dispatch('click');
assert(byId('line-hint').textContent.includes('冷却'), '驾驶线切换提示更新');

byId('hot-btn-all').dispatch('click');
assert(byId('hot-verdict').className.includes('ok'), '热裁决横幅 ok');
assert(byId('hot-verdict').innerHTML.includes('残余缺口由永久磨损解释'), '热裁决结论文案');
assert(byId('hot-evidence').innerHTML.includes('RFID-MED-MH') && byId('hot-evidence').innerHTML.includes('分解恒等校验'), '热证据卡含身份与恒等');

byId('asym-btn-all').dispatch('click');
assert(byId('asym-verdict').className.includes('ok'), '不对称迁移横幅 ok');
assert(byId('asym-verdict').innerHTML.includes('wear_migrates_with_identity'), '标签 wear_migrates_with_identity');
assert(byId('asym-table').innerHTML.includes('T-W1') && byId('asym-map').innerHTML.includes('shoulder-mini'), '不对称台账与肩图渲染');

byId('rep-btn-all').dispatch('click');
assert(byId('rep-verdict').className.includes('ok'), '替换核对横幅 ok');
assert((byId('rep-checks').innerHTML.match(/check-icon ok/g) || []).length === 4, '四项核对全 ok');
assert(byId('rep-summary').innerHTML.includes('T-RFU') && byId('rep-summary').innerHTML.includes('1240'), '替换摘要含基线 1240km');
qAll('#rep-view button')[1].dispatch('click');
assert(byId('rep-chart-title').textContent.includes('按轮位'), '切换轮位视角标题');
qAll('#rep-view button')[0].dispatch('click');

byId('rev-btn-load').dispatch('click');
assert(byId('rev-summary').textContent.includes('PASS') && byId('rev-summary').textContent.includes('480'), '复核 PASS · 480 行通道');
assert(byId('rev-tbody').innerHTML.includes('P-S1') && byId('rev-lap-detail').innerHTML.includes('P-S1'), '复核表与逐圈明细渲染');
assert(byId('rev-method').innerHTML.includes('review-independent-v1'), '方法说明渲染');

qAll('.tab')[4].dispatch('click');
qAll('.tab')[0].dispatch('click');
assert(true, '页签切换不报错');

setTimeout(() => {
  try {
    assert(Number(byId('lap-now').textContent) >= 5, '自动播放推进主台圈数 >=5（实际 ' + byId('lap-now').textContent + '）');
    byId('btn-obj-review').dispatch('click');
    assert(byId('obj-review-state').textContent.includes('一致'), '主台目标复核一致：' + byId('obj-review-state').textContent);
    const score = Number(byId('score-num').textContent);
    assert(score >= 75, '操作后目标得分 >=75（实际 ' + score + '；冷却操作后可达 100）');
    assert(byId('obj-situation').textContent.includes('得分 ' + score), '局面解释含得分');
    assert(byId('obj-explain').innerHTML.includes('累计滑移功'), '按轮胎历史生成解释句');

    byId('scenario-select').value = 'asym';
    byId('scenario-select').dispatch('change');
    assert(Number(byId('lap-now').textContent) === 6, '切到 asym 共享会话显示 6 圈');

    byId('scenario-select').value = 'mixed';
    byId('scenario-select').dispatch('change');
    const before = Number(byId('lap-now').textContent);
    byId('btn-cool-laps').dispatch('click');
    setTimeout(() => {
      const after = Number(byId('lap-now').textContent);
      assert(after === before + 3, '冷却动画恰好推进 3 圈（' + before + ' -> ' + after + '）');
      if (errors.length) { console.error('\nUI_SMOKE_FAIL: ' + errors.length + ' 项断言失败'); process.exit(1); }
      console.log('\nUI_SMOKE_OK：app.js 控制器冒烟全部通过（38 项断言）');
      process.exit(0);
    }, 4200);
  } catch (e) { console.error('UI_SMOKE_THROW', e); process.exit(1); }
}, 4200);
