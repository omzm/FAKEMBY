'use strict';
/* 1.0.12 日期集号映射回归：集标签里的播出日期（20261226 / 第20261226期 /
   20261226第3期中）→ TMDB 该季播出日期对应的集号；同一天多集、花絮类
   标签、季不存在时不映射。只对纯函数与假 tmdbGet 做单测，端到端走线上脚手架验证。 */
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
function extractConst(src, name) {
  const m = new RegExp('const ' + name + ' = ').exec(src);
  assert.ok(m, '找不到常量 ' + name);
  let i = m.index + m[0].length, depth = 0, inStr = null;
  for (let j = i; j < src.length; j++) {
    const c = src[j];
    if (inStr) { if (c === inStr && src[j - 1] !== '\\') inStr = null; continue; }
    if (c === "'" || c === '"' || c === '`') { inStr = c; continue; }
    if (c === '[' || c === '{' || c === '(') depth++;
    else if (c === ']' || c === '}' || c === ')') depth--;
    else if (c === ';' && depth === 0) return src.slice(m.index, j + 1);
  }
  throw new Error('常量未终结：' + name);
}
function loadCtx(tmdbGetImpl) {
  const matchSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'server', '05-tmdb-match.js'), 'utf8');
  const fns = ['tmdbDateOfLabel', 'tmdbAirMapOfSeason', 'tmdbSeasonAirMap', 'tmdbEpisodeByAirDate']
    .map(n => extractFn(matchSrc, n));
  const consts = ['TMDB_AIRDATE_TTL_MS', 'TMDB_AIRDATE_CACHE_MAX', 'TMDB_AIRDATE_EXTRA_RE'].map(n => extractConst(matchSrc, n));
  const ctx = { tmdbGet: tmdbGetImpl, tmdbAirdateCache: new Map() };
  vm.createContext(ctx);
  vm.runInContext(consts.join('\n'), ctx);
  vm.runInContext(fns.join('\n'), ctx);
  return ctx;
}

test('标签日期解析：日期在前/在第后/带分段标记都取到；花絮类不取；非法日期不取', () => {
  const t = loadCtx(async () => { throw new Error('不应调 TMDB'); });
  assert.strictEqual(t.tmdbDateOfLabel('20261225上'), '2026-12-25');
  assert.strictEqual(t.tmdbDateOfLabel('第20261210期'), '2026-12-10');
  assert.strictEqual(t.tmdbDateOfLabel('20261226第3期中'), '2026-12-26');
  assert.strictEqual(t.tmdbDateOfLabel('20261226(第3期中)'), '2026-12-26');
  assert.strictEqual(t.tmdbDateOfLabel('20261224'), '2026-12-24');
  assert.strictEqual(t.tmdbDateOfLabel('20261224出发篇'), '2026-12-24');
  assert.strictEqual(t.tmdbDateOfLabel('20261226第3期下'), '2026-12-26');
  assert.strictEqual(t.tmdbDateOfLabel('20261210发布会'), null, '发布会不是正片');
  assert.strictEqual(t.tmdbDateOfLabel('20261211第1期抢鲜'), null, '抢鲜不是正片');
  assert.strictEqual(t.tmdbDateOfLabel('20261226(速看版)'), null, '速看版不是正片');
  assert.strictEqual(t.tmdbDateOfLabel('20261226预告'), null);
  assert.strictEqual(t.tmdbDateOfLabel('20261226花絮'), null);
  assert.strictEqual(t.tmdbDateOfLabel('第3集'), null, '无日期');
  assert.strictEqual(t.tmdbDateOfLabel('正片'), null);
  assert.strictEqual(t.tmdbDateOfLabel(''), null);
  assert.strictEqual(t.tmdbDateOfLabel(null), null);
  assert.strictEqual(t.tmdbDateOfLabel('20260230'), null, '2 月 30 日不存在');
  assert.strictEqual(t.tmdbDateOfLabel('20261301'), null, '13 月不存在');
  assert.strictEqual(t.tmdbDateOfLabel('20260229'), null, '2026 不是闰年');
  assert.strictEqual(t.tmdbDateOfLabel('20240229'), '2024-02-29', '2024 是闰年');
});

test('播出日期→集号表：唯一日期取集号，同一天多集记 null，无日期的集跳过', () => {
  const t = loadCtx(async () => { throw new Error('不应调 TMDB'); });
  const map = t.tmdbAirMapOfSeason({ episodes: [
    { episode_number: 1, air_date: '2026-12-16' },
    { episode_number: 2, air_date: '2026-12-23' },
    { episode_number: 3, air_date: null },
    { episode_number: 9, air_date: '2026-12-26' },
  ] });
  assert.strictEqual(map.get('2026-12-16'), 1);
  assert.strictEqual(map.get('2026-12-23'), 2);
  assert.strictEqual(map.get('2026-12-26'), 9);
  assert.strictEqual(map.get('2026-12-24'), undefined, '没有这天的集');
  const dup = t.tmdbAirMapOfSeason({ episodes: [
    { episode_number: 1, air_date: '2026-12-26' },
    { episode_number: 2, air_date: '2026-12-26' },
  ] });
  assert.strictEqual(dup.get('2026-12-26'), null, '同一天多集定不了唯一集号');
  assert.strictEqual(t.tmdbAirMapOfSeason({ episodes: [] }).size, 0);
  assert.strictEqual(t.tmdbAirMapOfSeason(null).size, 0);
});

test('按播出日期取集号：命中返回集号，404/重复/非法入参返回 null 不抛错；季列表缓存只调一次', async () => {
  let calls = 0;
  const seasons = {
    '/tv/346346/season/1': { episodes: [
      { episode_number: 1, air_date: '2026-12-16' },
      { episode_number: 2, air_date: '2026-12-23' } ] },
    '/tv/309100/season/2': { episodes: [
      { episode_number: 9, air_date: '2026-12-26' } ] },
    '/tv/346623/season/1': { episodes: [
      { episode_number: 1, air_date: '2026-12-26' },
      { episode_number: 2, air_date: '2026-12-26' } ] },
  };
  const stub = async (path) => {
    calls++;
    if (seasons[path]) return seasons[path];
    const err = new Error('TMDB HTTP 404');
    err.status = 404;
    throw err;
  };
  const t = loadCtx(stub);
  assert.strictEqual(await t.tmdbEpisodeByAirDate(346346, 1, '2026-12-23'), 2);
  assert.strictEqual(await t.tmdbEpisodeByAirDate(309100, 2, '2026-12-26'), 9);
  assert.strictEqual(await t.tmdbEpisodeByAirDate(346623, 1, '2026-12-26'), null, '同一天两集');
  assert.strictEqual(await t.tmdbEpisodeByAirDate(323399, 3, '2026-12-25'), null, '季不存在');
  assert.strictEqual(await t.tmdbEpisodeByAirDate(346346, 1, '2026-12-24'), null, '这天没集');
  assert.strictEqual(await t.tmdbEpisodeByAirDate(346346, 1, 'not-a-date'), null);
  assert.strictEqual(await t.tmdbEpisodeByAirDate(0, 1, '2026-12-23'), null);
  assert.strictEqual(await t.tmdbEpisodeByAirDate(346346, 0, '2026-12-23'), null);
  const before = calls;
  assert.strictEqual(await t.tmdbEpisodeByAirDate(346346, 1, '2026-12-16'), 1, '缓存命中应返回 1');
  assert.strictEqual(calls, before, '同一季第二次查不应再调 TMDB');
});
