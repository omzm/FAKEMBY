'use strict';
/* 1.0.18 面板“重新匹配”不再跑两遍自动匹配：tmdbMatchVod 支持 precomputed，
   有现成结果时直接落库，不再调 tmdbAutoMatch。tmdbGet 用桩，不走网络。 */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('node:vm');

function extractFn(src, name) {
  const m = new RegExp('(?:async\\s+)?function ' + name + '\\s*\\(').exec(src);
  assert.ok(m, '找不到函数 ' + name);
  // 先跳过参数表：签名里可能有 {} 默认值（如 opts = {}），不能直接从第一个 { 开始数
  let i = src.indexOf('(', m.index), depth = 0;
  for (; i < src.length; i++) {
    if (src[i] === '(') depth++;
    else if (src[i] === ')') { depth--; if (!depth) break; }
  }
  const start = src.indexOf('{', i);
  depth = 0;
  for (let j = start; j < src.length; j++) {
    if (src[j] === '{') depth++;
    else if (src[j] === '}') { depth--; if (!depth) return src.slice(m.index, j + 1); }
  }
  throw new Error('花括号不匹配：' + name);
}
const matchSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'server', '05-tmdb-match.js'), 'utf8');

function loadCtx() {
  const calls = { auto: 0, manual: 0, saved: null, cleared: [] };
  const ctx = {
    TMDB_ENABLED: true, TMDB_KEY: 'test',
    tmdbMap: new Map(), tmdbInFlight: new Map(),
    tmdbAutoMatch: async () => { calls.auto++; return { tmdbId: 999, mediaType: 'tv', season: 1, title: 'auto', year: 2020, score: 0.9 }; },
    tmdbManualMatch: async () => { calls.manual++; return null; },
    tmdbMarkFailed: () => {},
    tmdbClearFailed: (id) => { calls.cleared.push(id); },
    saveTmdbMatch: (vod, match, source) => { calls.saved = { vod, match, source }; return match; },
  };
  vm.createContext(ctx);
  vm.runInContext(extractFn(matchSrc, 'tmdbMatchVod'), ctx);
  return { t: ctx, calls };
}

test('precomputed：有现成自动匹配结果时不再调 tmdbAutoMatch，直接落库', async () => {
  const { t, calls } = loadCtx();
  const pre = { tmdbId: 37854, mediaType: 'tv', season: 1, title: '海贼王', year: 1999, score: 0.95 };
  const r = await t.tmdbMatchVod({ vod_id: 1384 }, { force: true, precomputed: pre });
  assert.strictEqual(calls.auto, 0, '不应再调自动匹配');
  assert.strictEqual(r.tmdbId, 37854);
  assert.strictEqual(calls.saved.match.tmdbId, 37854);
  assert.strictEqual(calls.saved.source, 'auto');
  assert.deepStrictEqual(calls.cleared, [1384]);
});

test('对照：没有 precomputed 时照常调一次自动匹配', async () => {
  const { t, calls } = loadCtx();
  const r = await t.tmdbMatchVod({ vod_id: 2 }, { force: true });
  assert.strictEqual(calls.auto, 1);
  assert.strictEqual(r.tmdbId, 999);
  assert.strictEqual(calls.saved.source, 'auto');
});
