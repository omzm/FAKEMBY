'use strict';
/* 1.0.22 画质并入匹配页：画质 tab 删除，匹配页多一个「画质屏蔽」开关
   （默认开启；关闭后过滤、统计与探测都不屏蔽），提示开启会降低匹配速度、
   建议全量完成后再开；已屏蔽列表删除，解开屏蔽改到今日入库卡片上
   （搜索本来就覆盖全库已匹配条目，见 searchMatchedItems）。 */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('node:vm');

function extractFn(src, name) {
  const m = new RegExp('(?:async\\s+)?function ' + name + '\\s*\\(').exec(src);
  assert.ok(m, '找不到函数 ' + name);
  const start = src.indexOf('{', m.index);
  let depth = 0;
  for (let j = start; j < src.length; j++) {
    if (src[j] === '{') depth++;
    else if (src[j] === '}') { depth--; if (!depth) return src.slice(m.index, j + 1); }
  }
  throw new Error('花括号不匹配：' + name);
}

const panelSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'panel', 'panel.js'), 'utf8');
const mediaSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'server', '11-media.js'), 'utf8');

/* ---- 后端：总开关 ---- */
const metaStore = {};
const serverCtx = {
  db: {},
  metaGet: k => (k in metaStore ? metaStore[k] : null),
  metaSet: (k, v) => { metaStore[k] = v; },
  qualityProbe: { running: false, stopRequested: false, started: false, done: false,
    cursor: null, processed: 0, low: 0, current: '', startedAt: '', finishedAt: '', error: '' },
  runQualityProbe: async () => {},
};
vm.createContext(serverCtx);
vm.runInContext(['qualityBlockEnabled', 'startQualityProbe'].map(n => extractFn(mediaSrc, n)).join('\n'), serverCtx);

test('画质屏蔽开关默认开启', () => {
  delete metaStore.quality_block_enabled;
  assert.equal(serverCtx.qualityBlockEnabled(), true);
});

test('画质屏蔽开关设为 0 时关闭', () => {
  metaStore.quality_block_enabled = '0';
  assert.equal(serverCtx.qualityBlockEnabled(), false);
  metaStore.quality_block_enabled = '1';
  assert.equal(serverCtx.qualityBlockEnabled(), true);
  delete metaStore.quality_block_enabled;
});

test('开关关闭时 startQualityProbe 拒绝启动', () => {
  metaStore.quality_block_enabled = '0';
  serverCtx.qualityProbe.running = false;
  serverCtx.qualityProbe.done = false;
  assert.equal(serverCtx.startQualityProbe(false), false);
  delete metaStore.quality_block_enabled;
});

test('开关开启且未探完时 startQualityProbe 正常启动', () => {
  delete metaStore.quality_block_enabled;
  serverCtx.qualityProbe.running = false;
  serverCtx.qualityProbe.done = false;
  assert.equal(serverCtx.startQualityProbe(false), true);
});

/* ---- 面板：画质卡片带开关 ---- */
const apiCalls = [];
const toastCalls = [];
const panelCtx = {
  api: async (p, opts) => { apiCalls.push({ path: p, body: opts && opts.body }); return {}; },
  main: async () => {},
  toast: (msg, kind) => { toastCalls.push({ msg, kind }); },
};
vm.createContext(panelCtx);
vm.runInContext(
  ['esc', 'fmt', 'qualityCard', 'toggleQuality'].map(n => extractFn(panelSrc, n)).join('\n'),
  panelCtx
);

test('开启时画质卡片有勾选的开关与提示，探测按钮可用', () => {
  const html = panelCtx.qualityCard({ enabled: true, done: true, running: false, started: true, probed: 88033, blocked: 34664, minWidth: 1920 });
  assert.ok(html.includes('id="qualityToggle" type="checkbox" checked'), '开关应勾选');
  assert.ok(html.includes('onchange="toggleQuality(this.checked)"'), '开关应调 toggleQuality');
  assert.ok(html.includes('开启画质屏蔽会降低匹配速度，建议全量匹配完成后再开启'), '应有提示文案');
  assert.ok(html.includes('已探完'), '状态标签应为已探完');
  assert.ok(html.includes('onclick="startQualityProbe(true)"'), 'done 时仍是重新探测 reset=true');
  assert.ok(html.includes('onclick="startQualityProbe(true)" >'), '开启且未运行时重新探测按钮应可用');
  assert.ok(html.includes('value="1920" >'), '开启时阈值输入应可用');
});

test('关闭时画质卡片开关不勾选、标签为已关闭、探测与阈值控件禁用', () => {
  const html = panelCtx.qualityCard({ enabled: false, done: true, running: false, started: true, probed: 88033, blocked: 0, minWidth: 1920 });
  assert.ok(html.includes('id="qualityToggle" type="checkbox" '), '开关应存在且不勾选');
  assert.ok(!html.includes('type="checkbox" checked'), '关闭时开关不应勾选');
  assert.ok(html.includes('已关闭'), '状态标签应为已关闭');
  assert.ok(html.includes('onclick="startQualityProbe(true)" disabled'), '关闭时重新探测按钮应禁用');
  assert.ok(html.includes('id="qualityMinWidth"') && html.includes('disabled'), '关闭时阈值输入应禁用');
});

test('toggleQuality(true/false) 调 quality/config', async () => {
  apiCalls.length = 0;
  await panelCtx.toggleQuality(true);
  assert.equal(apiCalls.length, 1);
  assert.equal(apiCalls[0].path, '/panel/api/quality/config');
  assert.equal(apiCalls[0].body, '{"enabled":true}');
  apiCalls.length = 0;
  await panelCtx.toggleQuality(false);
  assert.equal(apiCalls.length, 1);
  assert.equal(apiCalls[0].body, '{"enabled":false}');
});

/* ---- 面板：画质 tab 已删除，匹配页含画质段 ---- */
test('画质 tab 与已屏蔽列表已从面板删除，画质段并入匹配页', () => {
  assert.ok(!panelSrc.includes("['quality','画质']"), 'TABS 不应再有画质');
  assert.ok(!panelSrc.includes("view('quality'"), '不应再有画质视图');
  assert.ok(!panelSrc.includes('/panel/api/quality/blocked'), '不应再调已屏蔽列表接口');
  assert.ok(panelSrc.includes("view('tmdb','匹配',tmdbCard(st.tmdb)+qualityNums(st.quality)+qualityCard(st.quality))"), '匹配页应含画质段');
});

/* ---- 面板：今日入库卡片上的取消屏蔽 ---- */
const fakeBox = { innerHTML: '', classList: { add() {}, remove() {}, toggle() {} } };
const todayCtx = {
  document: { getElementById: () => fakeBox },
  requestAnimationFrame: fn => fn(),
  todayList: [], todaySearch: '', todayType: 0, todayMatched: false,
};
vm.createContext(todayCtx);
vm.runInContext(['esc', 'fmt', 'renderToday'].map(n => extractFn(panelSrc, n)).join('\n'), todayCtx);

test('被屏蔽的卡片有「已屏蔽」标记与取消屏蔽按钮，未屏蔽的没有', () => {
  const d = { total: 2, libraries: [], keySet: true, items: [
    { vodId: 111, name: '被屏蔽的片', year: 2024, remarks: '', addedAt: Date.now(), blocked: 1 },
    { vodId: 222, name: '正常的片', year: 2024, remarks: '', addedAt: Date.now(), blocked: 0 },
  ] };
  todayCtx.renderToday(d, false);
  const html = fakeBox.innerHTML;
  assert.ok(html.includes('已屏蔽'), '被屏蔽卡片应有标记');
  assert.ok(html.includes('unblockTodayItem(111,'), '被屏蔽卡片应有取消屏蔽按钮');
  assert.ok(!html.includes('unblockTodayItem(222,'), '未屏蔽卡片不应有取消屏蔽按钮');
  assert.equal(html.split('取消屏蔽').length - 1, 1, '取消屏蔽按钮应恰好一个');
  assert.ok(html.includes('event.stopPropagation()'), '点放出来不应触发卡片详情');
});
