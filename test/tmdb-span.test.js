'use strict';
/* 剧集跨度兜底回归：季年份对不上、或那季没填播出年时，看源站年份落不落在
   整部剧的播出跨度里。源站年份经常写错（入库年/最近更新年），只认单季年份
   会把对的条目筛掉（如 超飞 S2 源站 2022，71026 S2 是 2017）；
   那季无播出年时以前直接放行，123880 超级飞侠大百科 S2 就是这么赢的。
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
function loadSpan() {
  const matchSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'server', '05-tmdb-match.js'), 'utf8');
  const fns = ['tmdbYearOf', 'tmdbSeriesDetails', 'tmdbSeriesSpan'].map(n => extractFn(matchSrc, n));
  const calls = [];
  const ctx = {
    tmdbSeriesCache: new Map(),
    tmdbGet: async (path) => {
      calls.push(path);
      if (path === '/tv/71026') return { first_air_date: '2014-07-11', seasons: [
        { season_number: 0, air_date: '2019-01-01' },
        { season_number: 1, air_date: '2014-07-11' },
        { season_number: 2, air_date: '2017-04-03' },
        { season_number: 3, air_date: null },
        { season_number: 24, air_date: '2026-03-02' } ] };
      if (path === '/tv/123880') return { first_air_date: '2015-04-15', seasons: [
        { season_number: 1, air_date: '2015-04-15' },
        { season_number: 2, air_date: null },
        { season_number: 3, air_date: null } ] };
      if (path === '/tv/9') return { first_air_date: '', seasons: [
        { season_number: 1, air_date: null } ] };
      if (path === '/tv/404') { const e = new Error('Not Found'); e.status = 404; throw e; }
      throw new Error('未预期的请求：' + path);
    },
    calls,
  };
  vm.createContext(ctx);
  vm.runInContext(fns.join('\n'), ctx);
  return ctx;
}
const t = loadSpan();
/* vm 里建的对象原型属于 vm realm，deepStrictEqual 会判不等：先铺回主 realm 再断言 */
const spanOf = async (id) => { const s = await t.tmdbSeriesSpan(id); return s ? { ...s } : s; };

test('跨度取各季播出年最小/最大，第 0 季不参与', async () => {
  assert.deepStrictEqual(await spanOf(71026), { min: 2014, max: 2026 });
});

test('只有一季有播出年时跨度退化成单点；没有任何年份信息时返回 null', async () => {
  assert.deepStrictEqual(await spanOf(123880), { min: 2015, max: 2015 });
  assert.strictEqual(await spanOf(9), null);
});

test('条目不存在返回 null；缓存后不再请求', async () => {
  assert.strictEqual(await spanOf(404), null);
  const before = t.calls.length;
  assert.deepStrictEqual(await spanOf(71026), { min: 2014, max: 2026 });
  assert.strictEqual(t.calls.length, before, '第二次应走缓存');
});
