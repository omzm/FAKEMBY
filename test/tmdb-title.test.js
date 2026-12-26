'use strict';
/* TMDB 标题处理回归：连续剧“剧名第X季：副标题”曾因副标题污染搜索词，
   TMDB 搜不到而匹配失败（如 超级飞侠第十七季：史前大救援）。
   只对纯函数做单测（不走网络、不需要 Key）。 */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('node:vm');

function extractFn(src, name) {
  const m = new RegExp('function ' + name + '\\s*\\(').exec(src);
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
function loadPure() {
  const matchSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'server', '05-tmdb-match.js'), 'utf8');
  const sourceSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'server', '04-source.js'), 'utf8');
  const cleanLine = sourceSrc.match(/^const clean = v => .*;$/m);
  assert.ok(cleanLine, '找不到 clean');
  const fns = ['tmdbNormTitle', 'tmdbStripQuality', 'tmdbBaseTitle', 'tmdbSeasonNum', 'tmdbSeasonOf',
    'tmdbSeriesTitle', 'tmdbStripTrailingYear', 'tmdbSearchQueries']
    .map(n => extractFn(matchSrc, n));
  const consts = ['TMDB_TRAD_SIMP_PAIRS', 'TMDB_CN_DIGITS', 'TMDB_BARE_SEASON_MAX', 'TMDB_TITLE_ALIASES']
    .map(n => extractConst(matchSrc, n));
  const ctx = {};
  vm.createContext(ctx);
  vm.runInContext(cleanLine[0] + '\n' + consts.join('\n')
    + '\nconst tmdbTradToSimp = new Map(TMDB_TRAD_SIMP_PAIRS.map(p => [p[0], p[1]]));\n' + fns.join('\n'), ctx);
  return ctx;
}
const t = loadPure();
/* vm 里建的数组原型属于 vm realm，deepStrictEqual 会判不等：先铺回主 realm 再断言 */
const qlist = (vod, type) => [...t.tmdbSearchQueries(vod, type).map(x => x.q)];

test('超级飞侠第十七季：史前大救援——兜底查询只用剧名', () => {
  assert.strictEqual(t.tmdbBaseTitle('超级飞侠第十七季：史前大救援'), '超级飞侠史前大救援');
  assert.strictEqual(t.tmdbSeriesTitle('超级飞侠第十七季：史前大救援'), '超级飞侠');
  assert.strictEqual(t.tmdbSeasonOf('超级飞侠第十七季：史前大救援'), 17);
  const qs = qlist({ vod_name: '超级飞侠第十七季：史前大救援' }, 'tv');
  assert.deepStrictEqual(qs, ['超级飞侠史前大救援', '超级飞侠第十七季：史前大救援', '超级飞侠']);
});

test('没有副标题的季不重复加兜底查询', () => {
  const qs = qlist({ vod_name: '超级飞侠第十五季' }, 'tv');
  assert.deepStrictEqual(qs, ['超级飞侠', '超级飞侠第十五季']);
});

test('电影的“第X部”不加剧名兜底查询', () => {
  const qs = qlist({ vod_name: '变形金刚5：最后的骑士' }, 'movie');
  assert.ok(!qs.includes('变形金刚'), '电影不应切掉部数：' + JSON.stringify(qs));
});

test('“19之”这种无“第”标记的标题现在产生剧名兜底查询（1.0.10 改：N之归一化）', () => {
  assert.strictEqual(t.tmdbSeriesTitle('超级飞侠19之星核危机上'), '超级飞侠');
  assert.strictEqual(t.tmdbSeasonOf('超级飞侠19之星核危机上'), 19);
  const qs = qlist({ vod_name: '超级飞侠19之星核危机上' }, 'tv');
  assert.ok(qs.includes('超级飞侠'), '应有剧名兜底查询：' + JSON.stringify(qs));
});
