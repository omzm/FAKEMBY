'use strict';
/* 1.0.20 特别季回归：季号 0 不再被折成第 1 季。
   1.0.19 把路德维希圣诞特别集指到第 0 季后，Rex 里还是没有：季聚合
   siblingSeasonVods 用 Number(season) || 1 把 0 季吞进第 1 季的桶，
   tmdbSeasonFor 又用 s > 0 ? s : 1 把季号 0 画成第 1 季，
   系列代表取 siblings[0] 还会把系列名变成特别集的标题。
   用 vm-loader 抽取 09-playback.js 里的函数，tmdbMap/localVod 等由测试桩提供。 */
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
const vods = {
  69208: { vod_id: 69208, vod_name: '谜探路德维希第一季', type_id: 2, type_id_1: 2, _eps: 6 },
  2070: { vod_id: 2070, vod_name: '谜探路德维希第二季', type_id: 2, type_id_1: 2, _eps: 6 },
  151196: { vod_id: 151196, vod_name: '谜探路德维希：2026圣诞特别集', type_id: 2, type_id_1: 2, _eps: 1 },
  151174: { vod_id: 151174, vod_name: '谜探路德维希：2026圣诞特别集', type_id: 1, type_id_1: 1, _eps: 1 },
  300001: { vod_id: 300001, vod_name: '某剧第一季', type_id: 2, type_id_1: 2, _eps: 8 },
  300002: { vod_id: 300002, vod_name: '某剧第二季', type_id: 2, type_id_1: 2, _eps: 8 },
  400001: { vod_id: 400001, vod_name: '某电影', type_id: 1, type_id_1: 1, _eps: 1 },
};
const ctx = {
  tmdbMap: new Map([
    [69208, { tmdbId: 243360, mediaType: 'tv', season: 1 }],
    [2070, { tmdbId: 243360, mediaType: 'tv', season: 2 }],
    [151196, { tmdbId: 243360, mediaType: 'tv', season: 0 }],
    [151174, { tmdbId: 243360, mediaType: 'tv', season: 0 }],
    [300001, { tmdbId: 300000, mediaType: 'tv', season: 1 }],
    [300002, { tmdbId: 300000, mediaType: 'tv', season: 2 }],
    [400001, { tmdbId: 400000, mediaType: 'movie', season: 0 }],
  ]),
  tmdbTvIndex: new Map([
    [243360, new Set([69208, 2070, 151196, 151174])],
    [300000, new Set([300001, 300002])],
  ]),
  localVod: (id) => vods[Number(id)] || null,
  parentTypeOf: (v) => Number(v.type_id_1 || 0),
  epCount: (v) => (v && v._eps) || 0,
  clean: (s) => String(s == null ? '' : s).trim(),
  SEASON_SUFFIX_RE: /第[一二三四五六七八九十百零\d]+季$/,
};
vm.createContext(ctx);
vm.runInContext(
  ['siblingSeasonVods', 'tmdbSeasonFor', 'stripSeasonSuffix', 'seriesRepVod', 'seriesInfoForVod']
    .map(n => extractFn(playbackSrc, n)).join('\n'), ctx);
const t = ctx;

test('季聚合：第 0 季独立成桶，不再吞进第 1 季；电影库的同名条目不跨库聚合', () => {
  const sibs = t.siblingSeasonVods(69208);
  assert.strictEqual(sibs.map(v => v.vod_id).join(','), '151196,69208,2070'); // 跨 realm 数组原型不同，用 join 比字符串
  const plain = t.siblingSeasonVods(300001);
  assert.strictEqual(plain.map(v => v.vod_id).join(','), '300001,300002');
});

test('tmdbSeasonFor：第 0 季返回 0，未匹配/电影仍默认 1', () => {
  assert.strictEqual(t.tmdbSeasonFor(vods[151196]), 0);
  assert.strictEqual(t.tmdbSeasonFor(vods[69208]), 1);
  assert.strictEqual(t.tmdbSeasonFor(vods[2070]), 2);
  assert.strictEqual(t.tmdbSeasonFor({ vod_id: 999999 }), 1);
  assert.strictEqual(t.tmdbSeasonFor(vods[400001]), 1);
});

test('系列代表：取季号最小的正片季，不是特别季；从特别集打开也一样', () => {
  const a = t.seriesInfoForVod(69208);
  assert.strictEqual(a.id, 'czzy-vod-69208');
  assert.strictEqual(a.name, '谜探路德维希');
  assert.strictEqual(a.siblings.length, 3);
  const b = t.seriesInfoForVod(151196);
  assert.strictEqual(b.id, 'czzy-vod-69208');
  assert.strictEqual(b.name, '谜探路德维希');
});

test('系列代表：只有特别季时用特别季本身', () => {
  assert.strictEqual(t.seriesRepVod([vods[151196]], vods[151196]).vod_id, 151196);
  assert.strictEqual(t.seriesRepVod([], vods[69208]).vod_id, 69208);
});
