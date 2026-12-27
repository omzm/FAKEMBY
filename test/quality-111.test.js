'use strict';
/* 1.0.11 画质屏蔽回归：SPS 解析真实分辨率、等效宽度、屏蔽阈值、过滤谓词。
   SPS 夹具是真实分片里取的 NAL（黑煞女 1920x1080、大胸小姨子 1280x720）。 */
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
const mediaSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'server', '11-media.js'), 'utf8');
const metaStore = {};
const ctx = { Buffer, db: {}, metaGet: k => (k in metaStore ? metaStore[k] : null) };
vm.createContext(ctx);
const constM = /const QUALITY_MIN_WIDTH_DEFAULT = (\d+);/.exec(mediaSrc);
assert.ok(constM, '找不到常量 QUALITY_MIN_WIDTH_DEFAULT');
vm.runInContext('const QUALITY_MIN_WIDTH_DEFAULT = ' + constM[1] + ';\n' +
  ['parseHlsSpsResolution', 'qualityEffWidth', 'qualityMinWidth'].map(n => extractFn(mediaSrc, n)).join('\n'), ctx);
const t = ctx;

// 真实 SPS：黑煞女 1920x1080、大胸小姨子 1280x720
const SPS_1080P = '67640028acd940780227e5c044000003000400000300c83c60c658';
const SPS_720P = '6764001facd9405005bb011000003e90000ea600f1831960';

test('SPS 解析：真实 NAL 读出 1920x1080 与 1280x720', () => {
  // vm 里的对象原型与主 realm 不同，铺回主 realm 再比对（1.0.9 的 span 测试同款问题）
  assert.deepStrictEqual({ ...t.parseHlsSpsResolution(Buffer.from(SPS_1080P, 'hex')) }, { width: 1920, height: 1080 });
  assert.deepStrictEqual({ ...t.parseHlsSpsResolution(Buffer.from(SPS_720P, 'hex')) }, { width: 1280, height: 720 });
});

test('SPS 解析：垃圾、截断、空输入返回 null，不抛错', () => {
  assert.strictEqual(t.parseHlsSpsResolution(Buffer.from('hello world')), null);
  assert.strictEqual(t.parseHlsSpsResolution(Buffer.from(SPS_1080P, 'hex').subarray(0, 5)), null);
  assert.strictEqual(t.parseHlsSpsResolution(Buffer.alloc(0)), null);
  assert.strictEqual(t.parseHlsSpsResolution(null), null);
});

test('等效宽度：宽银幕与 4:3 按高度折算，不误杀 1080p', () => {
  assert.strictEqual(t.qualityEffWidth(1920, 802), 1920); // 宽银幕 1080p
  assert.strictEqual(t.qualityEffWidth(1920, 1080), 1920);
  assert.strictEqual(t.qualityEffWidth(1792, 1080), 1920); // 横向裁切的 1080p
  assert.strictEqual(t.qualityEffWidth(1440, 1080), 1920); // 4:3 的 1080p
  assert.strictEqual(t.qualityEffWidth(2560, 1440), 2560);
  assert.strictEqual(t.qualityEffWidth(1280, 720), 1280); // 720p
  assert.strictEqual(t.qualityEffWidth(1280, 564), 1280); // 宽银幕 720p
  assert.strictEqual(t.qualityEffWidth(1080, 606), 1080);
  assert.strictEqual(t.qualityEffWidth(656, 480), 853);
  assert.strictEqual(t.qualityEffWidth(0, 0), 0);
});

test('屏蔽阈值：默认 1920，meta 可改，非法值回退', () => {
  delete metaStore.quality_min_width;
  assert.strictEqual(t.qualityMinWidth(), 1920);
  metaStore.quality_min_width = '1280';
  assert.strictEqual(t.qualityMinWidth(), 1280);
  metaStore.quality_min_width = '0';
  assert.strictEqual(t.qualityMinWidth(), 0);
  metaStore.quality_min_width = 'abc';
  assert.strictEqual(t.qualityMinWidth(), 1920);
  metaStore.quality_min_width = '5000';
  assert.strictEqual(t.qualityMinWidth(), 3840);
  delete metaStore.quality_min_width;
});

test('过滤谓词：只屏蔽已探测且等效宽度低于阈值的条目', () => {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE items(vod_id INTEGER PRIMARY KEY);
    CREATE TABLE quality(vod_id INTEGER PRIMARY KEY, width INTEGER NOT NULL,
      height INTEGER NOT NULL, eff_width INTEGER NOT NULL, probed_at INTEGER NOT NULL, keep INTEGER NOT NULL DEFAULT 0);`);
  const insItem = db.prepare('INSERT INTO items(vod_id) VALUES(?)');
  const insQ = db.prepare('INSERT INTO quality(vod_id,width,height,eff_width,probed_at,keep) VALUES(?,?,?,?,?,?)');
  for (let i = 1; i <= 8; i++) insItem.run(i);
  insQ.run(1, 1920, 1080, 1920, 1, 0); // 1080p，保留
  insQ.run(2, 1792, 1080, 1920, 1, 0); // 横向裁切的 1080p，保留
  insQ.run(3, 1280, 720, 1280, 1, 0); // 720p，屏蔽
  insQ.run(4, 1080, 606, 1080, 1, 0); // 低于 720p，屏蔽
  insQ.run(6, 0, 0, 0, 1, 0); // 探测过但读不到分辨率，保留（不凭猜测屏蔽）
  insQ.run(7, 2560, 1440, 2560, 1, 0); // 1440p，保留
  insQ.run(8, 1280, 720, 1280, 1, 1); // 720p 但手动放出来，保留
  // 5 号未探测，保留
  const kept = db.prepare(`SELECT vod_id FROM items
    WHERE vod_id NOT IN (SELECT vod_id FROM quality WHERE width > 0 AND eff_width < ? AND keep=0)
    ORDER BY vod_id`).all(1920).map(r => r.vod_id);
  assert.deepStrictEqual(kept, [1, 2, 5, 6, 7, 8]);
  // 阈值 0（关闭屏蔽）时全部保留
  const keptOff = db.prepare(`SELECT vod_id FROM items
    WHERE vod_id NOT IN (SELECT vod_id FROM quality WHERE width > 0 AND eff_width < ? AND keep=0)
    ORDER BY vod_id`).all(0).map(r => r.vod_id);
  assert.deepStrictEqual(keptOff, [1, 2, 3, 4, 5, 6, 7, 8]);
  db.close();
});

test('已屏蔽列表搜索：标题命中排前面，拼音也能搜，% 不当通配符', () => {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE items(vod_id INTEGER PRIMARY KEY, name TEXT, json TEXT, first_seen_at INTEGER);
    CREATE TABLE quality(vod_id INTEGER PRIMARY KEY, width INTEGER NOT NULL,
      height INTEGER NOT NULL, eff_width INTEGER NOT NULL, probed_at INTEGER NOT NULL, keep INTEGER NOT NULL DEFAULT 0);`);
  const insItem = db.prepare('INSERT INTO items(vod_id,name,json,first_seen_at) VALUES(?,?,?,?)');
  const insQ = db.prepare('INSERT INTO quality(vod_id,width,height,eff_width,probed_at,keep) VALUES(?,?,?,?,?,?)');
  const j = o => JSON.stringify(o);
  insItem.run(1, '大胸小姨子', j({ vod_id: 1, vod_name: '大胸小姨子', vod_year: '2019', vod_remarks: '伦理片', vod_en: 'daxiongxiaoyizi' }), 1);
  insQ.run(1, 1280, 720, 1280, 100, 0);
  insItem.run(2, '灌篮高手剧场版2', j({ vod_id: 2, vod_name: '灌篮高手剧场版2', vod_year: '1994', vod_remarks: 'HD中字' }), 1);
  insQ.run(2, 1280, 690, 1280, 200, 0);
  insItem.run(3, '黑煞女', j({ vod_id: 3, vod_name: '黑煞女', vod_year: '2024', vod_remarks: '' }), 1);
  insQ.run(3, 1920, 1080, 1920, 300, 0); // 1080p，不屏蔽
  insItem.run(4, '纯纯欲动', j({ vod_id: 4, vod_name: '纯纯欲动', vod_year: '2021', vod_remarks: '', vod_blurb: '和小姨子一起的夏天' }), 1);
  insQ.run(4, 1080, 606, 1080, 400, 0); // 标题里没有小姨子，只有简介里有
  insItem.run(5, '小姨子的秘密', j({ vod_id: 5, vod_name: '小姨子的秘密', vod_year: '2020', vod_remarks: '' }), 1);
  insQ.run(5, 1280, 720, 1280, 500, 0);
  insItem.run(6, '小姨子归来', j({ vod_id: 6, vod_name: '小姨子归来', vod_year: '2022', vod_remarks: '' }), 1);
  insQ.run(6, 1280, 720, 1280, 600, 1); // 已放出来，不再列出
  const panelSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'server', '13-panel-api.js'), 'utf8');
  const usersSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'server', '03-users.js'), 'utf8');
  const sourceSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'server', '04-source.js'), 'utf8');
  const cleanM = /const clean = .*;/.exec(sourceSrc);
  assert.ok(cleanM, '找不到 clean');
  ctx.db = db;
  delete metaStore.quality_min_width; // 默认阈值 1920
  vm.runInContext(cleanM[0] + '\n' +
    ['qualityMinWidth'].map(n => extractFn(mediaSrc, n)).join('\n') + '\n' +
    ['rowToVod'].map(n => extractFn(usersSrc, n)).join('\n') + '\n' +
    ['qualityBlockedItems'].map(n => extractFn(panelSrc, n)).join('\n'), ctx);
  const ids = r => r.items.map(i => i.vodId);
  // 不搜：4 条被屏蔽，按屏蔽时间倒序
  let r = ctx.qualityBlockedItems('', 0);
  assert.strictEqual(r.total, 4);
  assert.deepStrictEqual(ids(r), [5, 4, 2, 1]);
  // 搜“小姨子”：标题命中的 5、1 在前（按屏蔽时间倒序），简介命中的 4 在后
  r = ctx.qualityBlockedItems('小姨子', 0);
  assert.strictEqual(r.total, 3);
  assert.deepStrictEqual(ids(r), [5, 1, 4]);
  // 搜拼音：vod_en 在 JSON 里
  r = ctx.qualityBlockedItems('daxiongxiaoyizi', 0);
  assert.strictEqual(r.total, 1);
  assert.deepStrictEqual(ids(r), [1]);
  // 搜不到：空
  r = ctx.qualityBlockedItems('不存在的片', 0);
  assert.strictEqual(r.total, 0);
  assert.deepStrictEqual(ids(r), []);
  // % 被转义，不当通配符
  r = ctx.qualityBlockedItems('%', 0);
  assert.strictEqual(r.total, 0);
  // 翻页：从第 3 条开始
  r = ctx.qualityBlockedItems('小姨子', 2);
  assert.strictEqual(r.total, 3);
  assert.deepStrictEqual(ids(r), [4]);
  db.close();
});

test('手动放出来：keep=1 后不再屏蔽，统计也不再计入，探测器不会重新屏蔽', () => {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE quality(vod_id INTEGER PRIMARY KEY, width INTEGER NOT NULL,
    height INTEGER NOT NULL, eff_width INTEGER NOT NULL, probed_at INTEGER NOT NULL, keep INTEGER NOT NULL DEFAULT 0);`);
  const insQ = db.prepare('INSERT INTO quality(vod_id,width,height,eff_width,probed_at) VALUES(?,?,?,?,?)');
  insQ.run(3, 1280, 720, 1280, 1);
  insQ.run(4, 1080, 606, 1080, 1);
  insQ.run(1, 1920, 1080, 1920, 1);
  ctx.db = db;
  vm.runInContext(['qualityStats', 'qualityUnblock'].map(n => extractFn(mediaSrc, n)).join('\n'), ctx);
  delete metaStore.quality_min_width;
  assert.deepStrictEqual({ ...ctx.qualityStats() }, { probed: 3, blocked: 2 });
  assert.strictEqual(ctx.qualityUnblock(3), true);
  assert.strictEqual(ctx.qualityUnblock(999), false);
  assert.deepStrictEqual({ ...ctx.qualityStats() }, { probed: 3, blocked: 1 });
  assert.strictEqual(db.prepare('SELECT keep FROM quality WHERE vod_id=3').get().keep, 1);
  db.close();
});
