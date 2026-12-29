'use strict';
/* 1.0.21 画质「重新探测」回归：done 之后按钮必须带 reset=true 发请求，
   否则后端直接 409（线上实测：done=true 时 POST /panel/api/quality/start {} → 409）。
   另覆盖：暂停中点「继续探测」仍是 reset=false（从游标断点续跑），
   从未开始点「开始探测」也是 reset=false。 */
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
const apiCalls = [];
const toastCalls = [];
const ctx = {
  api: async (p, opts) => { apiCalls.push({ path: p, body: opts && opts.body }); return {}; },
  main: async () => {},
  toast: (msg, kind) => { toastCalls.push({ msg, kind }); },
};
vm.createContext(ctx);
vm.runInContext(
  ['esc', 'fmt', 'qualityCard', 'startQualityProbe'].map(n => extractFn(panelSrc, n)).join('\n'),
  ctx
);

test('done 时画质卡片按钮是「重新探测」且带 reset=true', () => {
  const html = ctx.qualityCard({ done: true, running: false, started: true, probed: 88033, blocked: 34664, minWidth: 1920 });
  assert.ok(html.includes('onclick="startQualityProbe(true)"'), '按钮应带 reset=true：' + html.slice(0, 400));
  assert.ok(html.includes('重新探测'), '按钮文案应为重新探测');
  assert.ok(html.includes('已探完'), '状态标签应为已探完');
});

test('暂停中画质卡片按钮是「继续探测」且带 reset=false', () => {
  const html = ctx.qualityCard({ done: false, running: false, started: true, probed: 100, blocked: 10, minWidth: 1920 });
  assert.ok(html.includes('onclick="startQualityProbe(false)"'), '继续探测应带 reset=false');
  assert.ok(html.includes('继续探测'), '按钮文案应为继续探测');
});

test('从未开始画质卡片按钮是「开始探测」且带 reset=false', () => {
  const html = ctx.qualityCard({ done: false, running: false, started: false, probed: 0, blocked: 0, minWidth: 1920 });
  assert.ok(html.includes('onclick="startQualityProbe(false)"'), '开始探测应带 reset=false');
  assert.ok(html.includes('开始探测'), '按钮文案应为开始探测');
});

test('startQualityProbe(true) 发 reset=true', async () => {
  apiCalls.length = 0;
  await ctx.startQualityProbe(true);
  assert.equal(apiCalls.length, 1);
  assert.equal(apiCalls[0].path, '/panel/api/quality/start');
  assert.equal(apiCalls[0].body, '{"reset":true}');
});

test('startQualityProbe() 不带参数时发 reset=false', async () => {
  apiCalls.length = 0;
  await ctx.startQualityProbe();
  assert.equal(apiCalls.length, 1);
  assert.equal(apiCalls[0].body, '{"reset":false}');
});

test('startQualityProbe(false) 发 reset=false', async () => {
  apiCalls.length = 0;
  await ctx.startQualityProbe(false);
  assert.equal(apiCalls.length, 1);
  assert.equal(apiCalls[0].body, '{"reset":false}');
});
