'use strict';
/* 1.0.25 detail_cache 清理周期由 7 天改成 1 天：
   起播缓存的有效期本来就只有 60 分钟，7 天留存只给源站抖动时的旧缓存兜底；
   改成 1 天后库从 615MB 瘦下来（detail_cache 曾占 410MB）。 */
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

const syncSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'server', '06-sync.js'), 'utf8');

test('清理周期常量是 1 天', () => {
  const m = /const DETAIL_CACHE_KEEP_MS\s*=\s*([^;]+);/.exec(syncSrc);
  assert.ok(m, '找不到 DETAIL_CACHE_KEEP_MS');
  assert.equal(eval(m[1]), 86400000);
});

test('detail_cache 删除只在 pruneDetailCache 里，runSync 的 finally 只调它', () => {
  const fn = extractFn(syncSrc, 'pruneDetailCache');
  assert.ok(fn.includes('DELETE FROM detail_cache WHERE fetched_at<?'), '删除语句应在 pruneDetailCache 里');
  assert.ok(syncSrc.includes('pruneDetailCache(Date.now())'), 'finally 里应调 pruneDetailCache');
  assert.ok(!syncSrc.replace(fn, '').includes('DELETE FROM detail_cache WHERE fetched_at'),
    'pruneDetailCache 之外不应再有按时间删 detail_cache 的语句（按 vod_id 删失效条目是另一回事，保留）');
});

const captured = {};
const fakeDb = {
  prepare: sql => ({
    run: arg => { captured.sql = sql; captured.cutoff = arg; return { changes: 42 }; },
  }),
};
const syncCtx = { db: fakeDb };
vm.createContext(syncCtx);
const constDecl = /const DETAIL_CACHE_KEEP_MS\s*=\s*[^;]+;/.exec(syncSrc);
assert.ok(constDecl, '找不到 DETAIL_CACHE_KEEP_MS 声明');
vm.runInContext(constDecl[0] + '\n' + extractFn(syncSrc, 'pruneDetailCache'), syncCtx);

test('pruneDetailCache 删掉 1 天前的行', () => {
  const now = 1796000000000;
  assert.equal(syncCtx.pruneDetailCache(now), 42);
  assert.equal(captured.sql, 'DELETE FROM detail_cache WHERE fetched_at<?');
  assert.equal(captured.cutoff, now - 86400000);
});

test('没有 db 时 pruneDetailCache 返回 0、不抛错', () => {
  syncCtx.db = null;
  assert.equal(syncCtx.pruneDetailCache(1796000000000), 0);
  syncCtx.db = fakeDb;
});
