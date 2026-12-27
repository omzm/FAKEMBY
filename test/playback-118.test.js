'use strict';
/* 1.0.18 继续观看/历史窗口补位回归：窗口里解析失败的 id 不占名额，往后补位再截断。
   resolveWindow 用 vm-loader 抽取，itemsByIds 由测试桩提供（czzy-vod-3 解析失败）。 */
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
const playbackSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'server', '09-playback.js'), 'utf8');
const ctx = {
  itemsByIds: async (ids) => ids.filter(id => id !== 'czzy-vod-3').map(id => ({ Id: id })),
};
vm.createContext(ctx);
vm.runInContext(extractFn(playbackSrc, 'resolveWindow'), ctx);
const t = ctx;
const entries = [
  { id: 'czzy-vod-1' }, { id: 'czzy-vod-2' }, { id: 'czzy-vod-3' },
  { id: 'czzy-vod-4' }, { id: 'czzy-vod-5' },
];

test('resolveWindow：窗口内解析失败的 id 往后补位，不少返回', async () => {
  const r = await t.resolveWindow(entries, 0, 3, 'u1');
  assert.strictEqual(r.items.map(i => i.Id).join(','), 'czzy-vod-1,czzy-vod-2,czzy-vod-4'); // 跨 realm 数组原型不同，用 join 比字符串
  assert.strictEqual(r.total, 5);
});

test('resolveWindow：StartIndex 生效，失败 id 不占名额', async () => {
  const r = await t.resolveWindow(entries, 1, 2, 'u1');
  assert.strictEqual(r.items.map(i => i.Id).join(','), 'czzy-vod-2,czzy-vod-4');
  assert.strictEqual(r.total, 5);
});

test('resolveWindow：窗口外没有可补的条目时如实返回，不多不少', async () => {
  const r = await t.resolveWindow(entries, 3, 3, 'u1');
  assert.strictEqual(r.items.map(i => i.Id).join(','), 'czzy-vod-5');
});
