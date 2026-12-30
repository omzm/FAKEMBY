'use strict';
/* 1.0.23 今日入库搜索扩到全库：默认搜全部条目（LEFT JOIN tmdb_matches），
   「今日匹配入库」视图传 matched=1 时仍只搜已匹配的。未匹配条目的
   排序与卡片时间用入库时间兜底，NULL 不得排到标题命中前面。
   回归锚点：被屏蔽且未匹配的「从头再来2003」，1.0.22 的搜索返回 0 条。 */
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
const apiSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'server', '13-panel-api.js'), 'utf8');
const mediaSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'server', '11-media.js'), 'utf8');
const usersSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'server', '03-users.js'), 'utf8');

const metaStore = {};
const ctx = {
  db: null,
  metaGet: k => (k in metaStore ? metaStore[k] : null),
  TMDB_TYPES: [1, 2, 3, 4],
  LIBRARIES: [{ type: 1, name: '电影' }, { type: 2, name: '连续剧' }, { type: 3, name: '综艺' }, { type: 4, name: '动漫' }],
  // clean 与 tmdbTypeSql 各只有一行，直接在 ctx 里定义：从源码按正则抽会撞上
  // clean 里的 `&nbsp;`（分号在正则里，`[^;]+` 会提前截断）。
  clean: v => String(v == null ? '' : v).replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim(),
  tmdbTypeSql: () => 'IN (' + (ctx.TMDB_TYPES.length ? ctx.TMDB_TYPES : [1, 2, 3, 4]).join(',') + ')',
};
vm.createContext(ctx);
const constM = /const QUALITY_MIN_WIDTH_DEFAULT = (\d+);/.exec(mediaSrc);
vm.runInContext('const QUALITY_MIN_WIDTH_DEFAULT = ' + constM[1] + ';\n' +
  ['qualityBlockEnabled', 'qualityMinWidth'].map(n => extractFn(mediaSrc, n)).join('\n') + '\n' +
  ['rowToVod'].map(n => extractFn(usersSrc, n)).join('\n') + '\n' +
  ['attachBlockedFlag', 'searchMatchedItems'].map(n => extractFn(apiSrc, n)).join('\n'), ctx);

function seedDb() {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE items(vod_id INTEGER PRIMARY KEY, name TEXT, type_id_1 INTEGER, json TEXT, first_seen_at INTEGER);
    CREATE TABLE tmdb_matches(vod_id INTEGER PRIMARY KEY, tmdb_id INTEGER, media_type TEXT, season INTEGER, source TEXT, title TEXT, year INTEGER, matched_at INTEGER);
    CREATE TABLE quality(vod_id INTEGER PRIMARY KEY, width INTEGER NOT NULL,
      height INTEGER NOT NULL, eff_width INTEGER NOT NULL, probed_at INTEGER NOT NULL, keep INTEGER NOT NULL DEFAULT 0);`);
  const insItem = db.prepare('INSERT INTO items(vod_id,name,type_id_1,json,first_seen_at) VALUES(?,?,?,?,?)');
  const insM = db.prepare('INSERT INTO tmdb_matches(vod_id,tmdb_id,media_type,season,source,title,year,matched_at) VALUES(?,?,?,?,?,?,?,?)');
  const insQ = db.prepare('INSERT INTO quality(vod_id,width,height,eff_width,probed_at,keep) VALUES(?,?,?,?,?,?)');
  const j = o => JSON.stringify(o);
  // 1：已匹配、720p 被屏蔽，标题命中
  insItem.run(1, '大胸小姨子', 1, j({ vod_id: 1, vod_name: '大胸小姨子', vod_year: '2019', vod_remarks: '伦理片', vod_en: 'daxiongxiaoyizi' }), 100);
  insM.run(1, 101, 'movie', 0, 'auto', '大胸小姨子', 2019, 1000);
  insQ.run(1, 1280, 720, 1280, 10, 0);
  // 2：已匹配、1080p 不屏蔽
  insItem.run(2, '黑煞女', 1, j({ vod_id: 2, vod_name: '黑煞女', vod_year: '2024', vod_remarks: '' }), 200);
  insM.run(2, 102, 'movie', 0, 'auto', '黑煞女', 2024, 2000);
  insQ.run(2, 1920, 1080, 1920, 10, 0);
  // 3：未匹配、720p 被屏蔽（1.0.22 搜不到的锚点）
  insItem.run(3, '从头再来2003', 1, j({ vod_id: 3, vod_name: '从头再来2003', vod_year: '2003', vod_remarks: '' }), 300);
  insQ.run(3, 1280, 720, 1280, 10, 0);
  // 4：未匹配、1080p 不屏蔽，标题命中
  insItem.run(4, '小姨子的秘密', 1, j({ vod_id: 4, vod_name: '小姨子的秘密', vod_year: '2020', vod_remarks: '' }), 400);
  insQ.run(4, 1920, 1080, 1920, 10, 0);
  // 5：已匹配、720p 被屏蔽，只有简介里有“小姨子”（简介命中，应排在标题命中后面）
  insItem.run(5, '纯纯欲动', 1, j({ vod_id: 5, vod_name: '纯纯欲动', vod_year: '2021', vod_remarks: '', vod_blurb: '和小姨子一起的夏天' }), 500);
  insM.run(5, 105, 'movie', 0, 'auto', '纯纯欲动', 2021, 3000);
  insQ.run(5, 1080, 606, 1080, 10, 0);
  return db;
}

test('默认搜全库：未匹配的被屏蔽片能搜到，带 blocked=1，卡片时间是入库时间', () => {
  ctx.db = seedDb();
  delete metaStore.quality_min_width;
  delete metaStore.quality_block_enabled;
  const r = ctx.searchMatchedItems('从头再来', 0, 0, false);
  assert.strictEqual(r.total, 1);
  assert.strictEqual(r.items.length, 1);
  assert.strictEqual(r.items[0].vodId, 3);
  assert.strictEqual(r.items[0].blocked, 1);
  assert.strictEqual(r.items[0].addedAt, 300);
  ctx.db.close();
});

test('匹配视图仍只搜已匹配：未匹配的搜不到', () => {
  ctx.db = seedDb();
  delete metaStore.quality_min_width;
  delete metaStore.quality_block_enabled;
  const r = ctx.searchMatchedItems('从头再来', 0, 0, true);
  assert.strictEqual(r.total, 0);
  assert.deepStrictEqual(r.items, []);
  ctx.db.close();
});

test('默认搜「小姨子」：标题命中在前、简介命中在后，未匹配的也列出且 blocked 标记正确', () => {
  ctx.db = seedDb();
  delete metaStore.quality_min_width;
  delete metaStore.quality_block_enabled;
  const r = ctx.searchMatchedItems('小姨子', 0, 0, false);
  assert.strictEqual(r.total, 3);
  assert.deepStrictEqual(r.items.map(i => i.vodId), [1, 4, 5]);
  assert.deepStrictEqual(r.items.map(i => i.blocked), [1, 0, 1]);
  ctx.db.close();
});

test('匹配视图搜「小姨子」：只剩已匹配的两条，标题命中仍在前', () => {
  ctx.db = seedDb();
  delete metaStore.quality_min_width;
  delete metaStore.quality_block_enabled;
  const r = ctx.searchMatchedItems('小姨子', 0, 0, true);
  assert.strictEqual(r.total, 2);
  assert.deepStrictEqual(r.items.map(i => i.vodId), [1, 5]);
  ctx.db.close();
});

test('% 不当通配符', () => {
  ctx.db = seedDb();
  delete metaStore.quality_min_width;
  delete metaStore.quality_block_enabled;
  assert.strictEqual(ctx.searchMatchedItems('%', 0, 0, false).total, 0);
  ctx.db.close();
});

test('面板：搜索带 matched 参数，文案按视图区分', () => {
  assert.ok(panelSrc.includes("'&matched='+(todayMatched?1:0)"), 'loadTodaySearch 应传 matched 参数');
  assert.ok(panelSrc.includes("placeholder=\"搜索本地库…\""), '默认占位应为搜索本地库');
  assert.ok(panelSrc.includes("inp.placeholder=todayMatched?'搜索本地已匹配的影视…':'搜索本地库…'"), '切换视图应换占位文案');
  assert.ok(panelSrc.includes("找到 '+fmt(d.total)+' 条'+(todayMatched?'已匹配的':'')"), '结果提示应按视图区分');
});
