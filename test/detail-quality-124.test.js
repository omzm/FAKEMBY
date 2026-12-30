'use strict';
/* 1.0.24 详情弹窗加画质状态 + 取消屏蔽：
   后端 /panel/api/item 返回 quality（没探测过为 null；blocked 与过滤/统计同口径）；
   面板 detailHtml 多一行画质（分辨率 · 已屏蔽/未屏蔽/未探测），被屏蔽的有取消屏蔽按钮。 */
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

/* ---- 后端：qualityInfoFor ---- */
const metaStore = {};
const qualityRows = {};
const serverCtx = {
  db: { prepare: () => ({ get: id => qualityRows[Number(id)] || null }) },
  metaGet: k => (k in metaStore ? metaStore[k] : null),
  metaSet: (k, v) => { metaStore[k] = v; },
  QUALITY_MIN_WIDTH_DEFAULT: 1920,
};
vm.createContext(serverCtx);
vm.runInContext(['qualityMinWidth', 'qualityBlockEnabled', 'qualityGet', 'qualityInfoFor']
  .map(n => extractFn(mediaSrc, n)).join('\n'), serverCtx);

function setQuality(vodId, width, height, effWidth, keep) {
  qualityRows[vodId] = { vod_id: vodId, width, height, eff_width: effWidth, probed_at: 1, keep };
}

test('没探测过的条目 qualityInfoFor 返回 null', () => {
  assert.equal(serverCtx.qualityInfoFor(111), null);
});

test('1280x720、keep=0、开关开、阈值 1920 → blocked=1', () => {
  delete metaStore.quality_block_enabled;
  delete metaStore.quality_min_width;
  setQuality(111, 1280, 720, 1280, 0);
  assert.deepEqual(serverCtx.qualityInfoFor(111),
    { probed: true, width: 1280, height: 720, effWidth: 1280, keep: 0, blocked: 1 });
});

test('1920x1080、keep=0 → blocked=0', () => {
  setQuality(222, 1920, 1080, 1920, 0);
  assert.equal(serverCtx.qualityInfoFor(222).blocked, 0);
});

test('1280x720 但 keep=1（已放出来）→ blocked=0', () => {
  setQuality(333, 1280, 720, 1280, 1);
  const q = serverCtx.qualityInfoFor(333);
  assert.equal(q.blocked, 0);
  assert.equal(q.keep, 1);
});

test('开关关掉 → blocked=0', () => {
  metaStore.quality_block_enabled = '0';
  assert.equal(serverCtx.qualityInfoFor(111).blocked, 0);
  delete metaStore.quality_block_enabled;
});

test('阈值 0 → blocked=0', () => {
  metaStore.quality_min_width = '0';
  assert.equal(serverCtx.qualityInfoFor(111).blocked, 0);
  delete metaStore.quality_min_width;
});

/* ---- 面板：detailHtml 画质行 ---- */
const apiCalls = [];
const opened = [];
const panelCtx = {
  api: async (path, opts) => { apiCalls.push({ path, body: opts && opts.body }); return {}; },
  toast: () => {},
  openItemDetail: vodId => { opened.push(vodId); },
};
vm.createContext(panelCtx);
vm.runInContext([extractFn(panelSrc, 'esc'), extractFn(panelSrc, 'detailHtml'),
  extractFn(panelSrc, 'unblockDetailItem')].join('\n'), panelCtx);

function baseDetail(quality) {
  return { vodId: 111, name: '测试片', typeName: '综艺', year: 2026, quality };
}

test('被屏蔽的弹窗有分辨率、已屏蔽与取消屏蔽按钮', () => {
  const html = panelCtx.detailHtml(baseDetail({ probed: true, width: 1280, height: 720, effWidth: 1280, keep: 0, blocked: 1 }));
  assert.ok(html.includes('1280×720'), '应显示真实分辨率');
  assert.ok(html.includes('已屏蔽'), '应显示已屏蔽');
  assert.ok(html.includes('取消屏蔽'), '应有取消屏蔽按钮');
  assert.ok(html.includes('unblockDetailItem(111,'), '按钮应调 unblockDetailItem');
});

test('已探测未屏蔽的弹窗显示分辨率与未屏蔽，没有取消屏蔽按钮', () => {
  const html = panelCtx.detailHtml(baseDetail({ probed: true, width: 1920, height: 1080, effWidth: 1920, keep: 0, blocked: 0 }));
  assert.ok(html.includes('1920×1080'), '应显示真实分辨率');
  assert.ok(html.includes('未屏蔽'), '应显示未屏蔽');
  assert.ok(!html.includes('取消屏蔽'), '未屏蔽不应有取消屏蔽按钮');
});

test('没探测过的弹窗显示未探测，没有取消屏蔽按钮', () => {
  const html = panelCtx.detailHtml(baseDetail(null));
  assert.ok(html.includes('未探测'), '应显示未探测');
  assert.ok(!html.includes('取消屏蔽'), '未探测不应有取消屏蔽按钮');
});

test('弹窗里的取消屏蔽调 unblock 接口，成功后重开弹窗刷新', async () => {
  apiCalls.length = 0;
  opened.length = 0;
  await panelCtx.unblockDetailItem(111, null);
  assert.equal(apiCalls.length, 1);
  assert.equal(apiCalls[0].path, '/panel/api/quality/unblock');
  assert.deepEqual(JSON.parse(apiCalls[0].body), { vodId: 111 });
  assert.deepEqual(opened, [111]);
});
