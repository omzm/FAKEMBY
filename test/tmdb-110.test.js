'use strict';
/* 1.0.10 匹配器完善回归：尾部年份、N之/裸数字季号、季标记统一、子串打折、
   特别节目惩罚、简繁归一化、按季分条目、空壳拦截。只对纯函数做单测
   （tmdbGet 用假实现，不走网络）；查询组合（别名/sub/尾部年份）走线上脚手架验证。 */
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
function loadCtx() {
  const matchSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'server', '05-tmdb-match.js'), 'utf8');
  const sourceSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'server', '04-source.js'), 'utf8');
  const fns = ['tmdbYearOf', 'tmdbNormTitle', 'tmdbStripQuality', 'tmdbBaseTitle', 'tmdbSeasonNum',
    'tmdbSeasonOf', 'tmdbTitleSeason', 'tmdbHasSeasonMarker', 'tmdbTitleScore', 'tmdbStripTrailingYear', 'tmdbSeriesTitle',
    'tmdbIsStubDetails'].map(n => extractFn(matchSrc, n));
  const consts = ['TMDB_SCORE_THRESHOLD', 'TMDB_SCORE_EDGE_LOW', 'TMDB_SUBSTRING_BASE',
    'TMDB_SUBSTRING_LEN', 'TMDB_SEASON_MAX', 'TMDB_BARE_SEASON_MAX', 'TMDB_CN_DIGITS',
    'TMDB_TRAD_SIMP_PAIRS'].map(n => extractConst(matchSrc, n));
  const ctx = { clean: null };
  vm.createContext(ctx);
  vm.runInContext(consts.join('\n') + '\nconst tmdbTradToSimp = new Map(TMDB_TRAD_SIMP_PAIRS.map(p => [p[0], p[1]]));', ctx);
  vm.runInContext(extractConst(sourceSrc, 'clean'), ctx);
  vm.runInContext(fns.join('\n'), ctx);
  return ctx;
}
const t = loadCtx();

test('尾部年份剥离：粘着的年份剥掉，整标题是年份时不剥', () => {
  assert.strictEqual(t.tmdbStripTrailingYear('惩戒2025'), '惩戒');
  assert.strictEqual(t.tmdbStripTrailingYear('复仇者 1996'), '复仇者');
  assert.strictEqual(t.tmdbStripTrailingYear('海贼王'), '');
  assert.strictEqual(t.tmdbStripTrailingYear('2026'), '');
});

test('季号解析：N之、裸数字、篇/部/章统一，第101季不再静默变1季', () => {
  assert.strictEqual(t.tmdbSeasonOf('超级飞侠19之星核危机上'), 19);
  assert.strictEqual(t.tmdbSeasonOf('超级飞侠21之动物守护任务（上）'), 21);
  assert.strictEqual(t.tmdbSeasonOf('炎炎消防队二之章'), 2);
  assert.strictEqual(t.tmdbSeasonOf('超级飞侠之奇芯宝藏2'), 2);
  assert.strictEqual(t.tmdbSeasonOf('秋之回忆2 OVA'), 2);
  assert.strictEqual(t.tmdbSeasonOf('某剧第三篇'), 3);
  assert.strictEqual(t.tmdbSeasonOf('某剧第二部'), 2);
  assert.strictEqual(t.tmdbSeasonOf('杜拉拉升职记2010'), 1, '四位年份不算季');
  assert.strictEqual(t.tmdbSeasonOf('24'), 1, '纯数字标题不算季');
  assert.strictEqual(t.tmdbSeasonOf('X战警97'), 1, '超过 30 的裸数字不算季');
  assert.strictEqual(t.tmdbSeasonOf('某剧第101季'), 101, '超限季号保留原值，不再静默变 1');
  assert.strictEqual(t.tmdbSeasonOf('某剧第0季'), 0);
});

test('特别集/特别篇/特别节目：无显式季号时默认第 0 季（1.0.19）', () => {
  assert.strictEqual(t.tmdbSeasonOf('谜探路德维希：2026圣诞特别集'), 0);
  assert.strictEqual(t.tmdbSeasonOf('海贼王特别篇'), 0);
  assert.strictEqual(t.tmdbSeasonOf('海贼王真人版特别节目'), 0);
  assert.strictEqual(t.tmdbSeasonOf('某剧第二季特别节目'), 2, '显式第X季优先');
  assert.strictEqual(t.tmdbSeasonOf('某剧特别篇2'), 0, '特别篇的裸数字不是季号');
});

test('base 标题：“第一部分”不被切坏，章标记剥掉', () => {
  assert.ok(t.tmdbBaseTitle('亨利六世：第一部分').includes('第一部分'), '第一部分应保留');
  assert.ok(!t.tmdbBaseTitle('亨利六世：第一部分').endsWith('分') || t.tmdbBaseTitle('亨利六世：第一部分').includes('第一部分'));
  assert.strictEqual(t.tmdbBaseTitle('某剧第三章'), '某剧');
  assert.strictEqual(t.tmdbBaseTitle('某剧第三篇'), '某剧');
});

test('剧名兜底：N之与“X之Y”都取之/标记前的剧名', () => {
  assert.strictEqual(t.tmdbSeriesTitle('超级飞侠19之星核危机上'), '超级飞侠');
  assert.strictEqual(t.tmdbSeriesTitle('超级飞侠之奇芯宝藏2'), '超级飞侠');
  assert.strictEqual(t.tmdbSeriesTitle('超级飞侠第十七季：史前大救援'), '超级飞侠');
  assert.strictEqual(t.tmdbSeriesTitle('海贼王'), '');
});

test('标题分：特别节目打折；子串长度比不再打折（1.0.10 改：打折误伤了宝可梦）', () => {
  const s1 = t.tmdbTitleScore('海贼王真人版', '海贼王真人版特别节目');
  assert.ok(s1 < 0.72, '特别节目应被打到阈值下，实测 ' + s1);
  /* 短名在长名里：不打折（“宝可梦”之于“精灵宝可梦超级愿望”应是 0.717，走二段阈值） */
  const s2 = t.tmdbTitleScore('海贼王', '海贼王冬季绽放的奇迹之樱');
  assert.ok(s2 > 0.6 && s2 < 0.72, '子串分不打折，实测 ' + s2);
  assert.strictEqual(t.tmdbTitleScore('海贼王真人版', '海贼王真人版'), 1);
  assert.ok(t.tmdbTitleScore('海贼王', '海贼王女') > 0.72, '短名包含仍应高分');
});

test('续篇/前篇/后篇：续篇与后篇是第 2 部，前篇是第 1 部', () => {
  assert.strictEqual(t.tmdbSeasonOf('警视厅麻药取缔课 续篇'), 2);
  assert.strictEqual(t.tmdbSeasonOf('某剧后篇'), 2);
  assert.strictEqual(t.tmdbSeasonOf('某剧前篇'), 1);
  assert.strictEqual(t.tmdbBaseTitle('警视厅麻药取缔课 续篇'), '警视厅麻药取缔课');
  assert.strictEqual(t.tmdbHasSeasonMarker('玉响完结篇第一部：芽'), true);
  assert.strictEqual(t.tmdbHasSeasonMarker('某剧'), false);
});

test('简繁归一化：櫻与樱打成同一个标题', () => {
  assert.strictEqual(t.tmdbNormTitle('櫻笋'), t.tmdbNormTitle('樱笋'));
  assert.strictEqual(t.tmdbNormTitle('櫻笋'), '樱笋');
});

test('候选标题自带季号：有标记返回季号，无标记返回 null', () => {
  assert.strictEqual(t.tmdbTitleSeason('中国新声代 第六季'), 6);
  assert.strictEqual(t.tmdbTitleSeason('海贼王(真人版) 第二季'), 2);
  assert.strictEqual(t.tmdbTitleSeason('海贼王'), null);
});

test('空壳判断：1 季 1 集且无任何播出年才是空壳', () => {
  const stub = { first_air_date: '', seasons: [{ season_number: 1, episode_count: 1, air_date: null }] };
  assert.strictEqual(t.tmdbIsStubDetails(stub), true);
  assert.strictEqual(t.tmdbIsStubDetails({ ...stub, first_air_date: '2015-01-01' }), false);
  assert.strictEqual(t.tmdbIsStubDetails({ first_air_date: '', seasons: [
    { season_number: 1, episode_count: 1, air_date: null },
    { season_number: 2, episode_count: 1, air_date: null } ] }), false, '两季不是空壳');
  assert.strictEqual(t.tmdbIsStubDetails({ first_air_date: '', seasons: [
    { season_number: 1, episode_count: 26, air_date: null } ] }), false, '多集不是空壳');
  assert.strictEqual(t.tmdbIsStubDetails(null), false);
});
