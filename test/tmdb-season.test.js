'use strict';
/* 季存在性检查回归：tmdbSeasonYear 必须区分三种情况——
   季存在且有播出年 -> 年份；季存在但无播出年 -> 0；季不存在（404）-> null。
   以前 404 被当成 0 吞掉，自动匹配的年份校验直接跳过，空壳条目（只有 1 季/1 集）
   就能赢下第 N 季的匹配（如 超飞 S2/S5/S8/S9/S10 指到 279960）。
   只对纯函数做单测（tmdbGet 用假实现，不走网络）。 */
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
function loadSeason() {
  const matchSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'server', '05-tmdb-match.js'), 'utf8');
  const fns = ['tmdbYearOf', 'tmdbSeasonYear'].map(n => extractFn(matchSrc, n));
  const calls = [];
  const ctx = {
    tmdbSeasonCache: new Map(),
    tmdbGet: async (path) => {
      calls.push(path);
      if (path === '/tv/1/season/2') return { air_date: '2024-11-28' };
      if (path === '/tv/1/season/3') return { air_date: null };
      if (path === '/tv/2/season/5') { const e = new Error('Not Found'); e.status = 404; throw e; }
      if (path === '/tv/3/season/2') { const e = new Error('Server Error'); e.status = 500; throw e; }
      throw new Error('未预期的请求：' + path);
    },
    calls,
  };
  vm.createContext(ctx);
  vm.runInContext(fns.join('\n'), ctx);
  return ctx;
}
const t = loadSeason();

test('季存在且有播出年 -> 年份；存在但无播出年 -> 0', async () => {
  assert.strictEqual(await t.tmdbSeasonYear(1, 2), 2024);
  assert.strictEqual(await t.tmdbSeasonYear(1, 3), 0);
});

test('季不存在（404）-> null，且缓存后不再请求', async () => {
  const before = t.calls.length;
  assert.strictEqual(await t.tmdbSeasonYear(2, 5), null);
  assert.strictEqual(await t.tmdbSeasonYear(2, 5), null);
  assert.strictEqual(t.calls.length, before + 1, '第二次应走缓存');
});

test('季号 0 不发请求；非 404 报错透传', async () => {
  const before = t.calls.length;
  assert.strictEqual(await t.tmdbSeasonYear(1, 0), 0);
  assert.strictEqual(t.calls.length, before, '季号 0 不应请求');
  await assert.rejects(t.tmdbSeasonYear(3, 2), /Server Error/);
});
