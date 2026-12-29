#!/usr/bin/env node
'use strict';
/* FAKEMBY — zero-dependency Node >=22.5 service.
   Maps api.changzhang.tv MacCMS provide API onto the Emby REST surface
   that Infuse / VidHub / SenPlayer use: auth, views, items, search,
   seasons/episodes, images, PlaybackInfo (m3u8 direct), sessions.

   Incremental sync (like Emby library scan):
   - First run: full sync of every library's metadata into a local
     SQLite DB (node:sqlite built-in, no npm deps), resumable via
     per-library page checkpoints. While a library is still syncing,
     list/search requests serve whatever is already in the local DB;
     live czzy fallback only for scopes with nothing synced yet
     (live queries under sync load timed players out).
   - Afterwards: every SYNC_INTERVAL_MIN minutes, only the recently
     changed head pages of each library are fetched (source lists are
     ordered by vod_time desc; fetching stops once a page is older
     than the watermark minus overlap). New vod_ids are "newly added"
     and drive Items/Latest ordering; changed rows are updated and
     their cached detail/play data invalidated.
   - List/detail/search/genre queries are served from the local DB.
     Episode/play URLs are fetched on demand (detail cache with TTL;
     PlaybackInfo always live) so stream URLs stay fresh. */
const http = require('http');
const zlib = require('zlib');
const https = require('https');
const dns = require('dns');
const net = require('net');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const updater = require('./updater.js');

/* 面板运行日志：环形缓冲最近 500 行（请求/同步/TMDB/报错） */
const LOG_BUF = [];
for (const level of ['log', 'error', 'warn']) {
  const orig = console[level].bind(console);
  console[level] = (...args) => {
    try {
      const text = args.map(a => typeof a === 'string' ? a : JSON.stringify(a)).join(' ');
      LOG_BUF.push({ at: Date.now(), level, text: text.slice(0, 500) });
      if (LOG_BUF.length > 500) LOG_BUF.splice(0, LOG_BUF.length - 500);
    } catch {}
    orig(...args);
  };
}

const PORT = Number(process.env.PORT || 8096);
const HOST = process.env.HOST || '0.0.0.0';
const PANEL_PASSWORD = process.env.PANEL_PASSWORD || '';
const SEED_USERNAME = process.env.EMBY_USERNAME || '';
const SEED_PASSWORD = process.env.EMBY_PASSWORD || '';
/* 面板里可改显示名；SERVER_ID / SECRET 仍用启动时的基准名，
   避免改个名字就把已有客户端的服务器 ID 和登录 token 全换掉。 */
const BASE_SERVER_NAME = process.env.SERVER_NAME || 'czzy';
let SERVER_NAME = BASE_SERVER_NAME;
const CZZY_API = (process.env.SOURCE_API || process.env.CZZY_API || 'https://api.changzhang.tv/api.php/provide/vod/').replace(/\?$/, '');
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const SERVER_VERSION = updater.currentVersion(__dirname) || require('./package.json').version || '0.0.0';
const SECRET = process.env.TOKEN_SECRET || ('fakemby:' + PANEL_PASSWORD + ':' + BASE_SERVER_NAME);
const TOKEN_TTL_DAYS = Math.max(1, Number(process.env.TOKEN_TTL_DAYS || 180));
const ALLOW_PUBLIC_USERS = process.env.ALLOW_PUBLIC_USERS === '1';
const IMAGE_MAX_BYTES = Math.min(30 * 1024 * 1024, Math.max(1024 * 1024, Number(process.env.IMAGE_MAX_BYTES || 10 * 1024 * 1024)));
const IMAGE_TIMEOUT_MS = Math.max(2000, Number(process.env.IMAGE_TIMEOUT_MS || 15000));
const SERVICE_NAME = process.env.FAKEMBY_SERVICE || 'fakemby';
const SYNC_INTERVAL_MIN = Math.max(1, Number(process.env.SYNC_INTERVAL_MIN || 30));
const SYNC_CONCURRENCY = Math.min(16, Math.max(1, Number(process.env.SYNC_CONCURRENCY || 4)));
const SYNC_OVERLAP_MIN = Math.max(0, Number(process.env.SYNC_OVERLAP_MIN || 60));
const SYNC_MAX_PAGES = Math.max(1, Number(process.env.SYNC_MAX_PAGES || 50)); // incremental cap per library
const SYNC_FULL_INTERVAL_HOURS = Math.max(0, Number(process.env.SYNC_FULL_INTERVAL_HOURS || 168)); // 0 = never re-full (deletions not reconciled)
const PLAY_CACHE_MIN = Math.max(0, Number(process.env.PLAY_CACHE_MIN ?? 10));
const DETAIL_CACHE_MIN = Math.max(0, Number(process.env.DETAIL_CACHE_MIN || 60));
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36';
const SERVER_ID = crypto.createHash('md5').update('fakemby:' + BASE_SERVER_NAME).digest('hex');

/* 源站配置：默认 czzy；可用 DATA_DIR/source-config.json 或 SOURCE_CONFIG_JSON 覆盖，
   方便接入其它 MacCMS 源（库分类/子分类/Referer/播放地址改写规则）。
   playRewrite: [{ pattern: "正则", replace: "替换串，可用 $1" }]，按顺序匹配，
   留空时使用内置的 czzyplay /share|/play -> /play/<id>/<key>/index.m3u8 规则。 */
const DEFAULT_SOURCE_CONFIG = {
  referer: (() => { try { return new URL(CZZY_API).origin + '/'; } catch { return 'https://changzhang.tv/'; } })(),
  playDomains: ['czzyplay.com'],
  playRewrite: [],
  libraries: [
    { type: 1, name: '电影', collection: 'movies', tmdb: true },
    { type: 2, name: '连续剧', collection: 'tvshows', tmdb: true },
    { type: 4, name: '动漫', collection: 'tvshows', tmdb: true },
    { type: 3, name: '综艺', collection: 'tvshows', tmdb: true },
  ],
  subgenres: {
    1: [[101,'动作片'],[102,'喜剧片'],[103,'科幻片'],[104,'恐怖片'],[105,'爱情片'],[106,'剧情片'],[107,'战争片'],[6,'纪录片'],[108,'动画片'],[109,'伦理片']],
    2: [[201,'国产剧'],[202,'欧美剧'],[203,'香港剧'],[204,'韩国剧'],[205,'台湾剧'],[206,'日本剧'],[207,'海外剧'],[208,'泰国剧']],
    4: [[401,'国产动漫'],[402,'日韩动漫'],[403,'欧美动漫'],[404,'港台动漫'],[405,'海外动漫']],
    3: [[301,'大陆综艺'],[302,'港台综艺'],[303,'日韩综艺'],[304,'欧美综艺']],
  },
};
function loadSourceConfig() {
  let cfg = JSON.parse(JSON.stringify(DEFAULT_SOURCE_CONFIG));
  const merge = raw => {
    if (!raw || typeof raw !== 'object') return;
    if (raw.referer) cfg.referer = String(raw.referer);
    if (Array.isArray(raw.playDomains)) cfg.playDomains = raw.playDomains.map(String).filter(Boolean);
    if (Array.isArray(raw.playRewrite)) cfg.playRewrite = raw.playRewrite.filter(r => r && r.pattern && r.replace)
      .map(r => ({ pattern: String(r.pattern), replace: String(r.replace), flags: String(r.flags || 'i') }));
    if (Array.isArray(raw.libraries) && raw.libraries.length) cfg.libraries = raw.libraries;
    if (raw.subgenres && typeof raw.subgenres === 'object') cfg.subgenres = raw.subgenres;
  };
  try {
    const file = path.join(DATA_DIR, 'source-config.json');
    if (fs.existsSync(file)) merge(JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch (e) { console.error('[config] source-config.json 读取失败:', e.message); }
  if (process.env.SOURCE_CONFIG_JSON) {
    try { merge(JSON.parse(process.env.SOURCE_CONFIG_JSON)); }
    catch (e) { console.error('[config] SOURCE_CONFIG_JSON 解析失败:', e.message); }
  }
  if (process.env.SOURCE_REFERER) cfg.referer = process.env.SOURCE_REFERER;
  if (process.env.SOURCE_PLAY_DOMAINS) cfg.playDomains = process.env.SOURCE_PLAY_DOMAINS.split(',').map(x => x.trim()).filter(Boolean);
  if (process.env.SOURCE_PLAY_REWRITE_JSON) {
    try { merge({ playRewrite: JSON.parse(process.env.SOURCE_PLAY_REWRITE_JSON) }); }
    catch (e) { console.error('[config] SOURCE_PLAY_REWRITE_JSON 解析失败:', e.message); }
  }
  return cfg;
}
const SOURCE_CONFIG = loadSourceConfig();
const SITE_REFERER = SOURCE_CONFIG.referer;
const PLAY_DOMAINS = SOURCE_CONFIG.playDomains.map(d => String(d).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
const PLAY_REWRITE_RULES = [];
for (const rule of (SOURCE_CONFIG.playRewrite || [])) {
  try { PLAY_REWRITE_RULES.push({ re: new RegExp(rule.pattern, String(rule.flags || 'i').replace(/g/g, '')), replace: rule.replace }); }
  catch (e) { console.error('[config] playRewrite 正则无效:', e.message); }
}
if (!PLAY_REWRITE_RULES.length && PLAY_DOMAINS.length) {
  const hostRe = '(?:[A-Za-z0-9-]+\\.)*(?:' + PLAY_DOMAINS.join('|') + ')';
  PLAY_REWRITE_RULES.push({
    re: new RegExp('^https:\\/\\/(' + hostRe + ')\\/(?:share|play)\\/([1-9]\\d*)\\/([A-Za-z0-9_-]{1,64})(?:\\/index\\.m3u8)?\\/?(?:[?#].*)?$', 'i'),
    replace: 'https://$1/play/$2/$3/index.m3u8',
  });
}
const LIBRARIES = SOURCE_CONFIG.libraries.map(l => ({ type: Number(l.type), name: String(l.name), collection: l.collection === 'movies' ? 'movies' : 'tvshows' }));
const MOVIE_TYPES = new Set(LIBRARIES.filter(l => l.collection === 'movies').map(l => l.type));
const SUBGENRES = SOURCE_CONFIG.subgenres;
const TMDB_TYPES = SOURCE_CONFIG.libraries.filter(l => l.tmdb !== false).map(l => Number(l.type));
const SYNC_ONLY = (process.env.SYNC_ONLY_TYPES || '').split(',').map(s => Number(s.trim())).filter(Boolean);
const SYNC_LIBS = SYNC_ONLY.length ? LIBRARIES.filter(l => SYNC_ONLY.includes(l.type)) : LIBRARIES;
/* 缺父类的旧条目归位时只认配置里的库本体和子分类映射，不把所有 type_id<100 都当库本身：
   默认配置里 type_id=6 是电影库下的“纪录片”子分类，不是库本体。 */
const LIB_TYPE_SET = new Set(LIBRARIES.map(l => l.type));
const SUBGENRE_PARENT = new Map();
for (const [parent, subs] of Object.entries(SUBGENRES || {})) {
  for (const entry of (Array.isArray(subs) ? subs : [])) {
    const sub = Number(Array.isArray(entry) ? entry[0] : entry);
    if (sub > 0 && !SUBGENRE_PARENT.has(sub)) SUBGENRE_PARENT.set(sub, Number(parent));
  }
}
const FALLBACK_PARENT_TYPES = new Map();
for (const lib of LIBRARIES) if (lib.type > 0 && lib.type < 100) FALLBACK_PARENT_TYPES.set(lib.type, lib.type);
for (const [sub, parent] of SUBGENRE_PARENT) {
  if (sub > 0 && sub < 100 && !LIB_TYPE_SET.has(sub)) FALLBACK_PARENT_TYPES.set(sub, parent);
}

/* ---------------- local DB (node:sqlite, zero deps) ---------------- */
let db = null;
let ftsEnabled = false;
try {
  const { DatabaseSync } = require('node:sqlite');
  fs.mkdirSync(DATA_DIR, { recursive: true });
  db = new DatabaseSync(path.join(DATA_DIR, 'czzy.db'));
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;
    CREATE TABLE IF NOT EXISTS items(
      vod_id INTEGER PRIMARY KEY, type_id INTEGER, type_id_1 INTEGER,
      name TEXT, sub TEXT, year INTEGER, vod_time TEXT, vod_time_add INTEGER,
      first_seen_at INTEGER, json TEXT);
    CREATE INDEX IF NOT EXISTS idx_items_lib ON items(type_id_1, vod_time DESC, vod_id DESC);
    CREATE INDEX IF NOT EXISTS idx_items_genre ON items(type_id, vod_time DESC, vod_id DESC);
    CREATE INDEX IF NOT EXISTS idx_items_latest ON items(first_seen_at DESC);
    CREATE INDEX IF NOT EXISTS idx_items_type_seen ON items(type_id_1, first_seen_at DESC, vod_id DESC);
    /* 首页/Rex 的 Items 请求通常没有 ParentId，只按 vod_time 排序。
       没有这个索引时 SQLite 会扫描整张 items（含 json）再临时排序，
       十万级条目在 EBS 上会把磁盘读满，请求 backlog 后表现为“连不上”。 */
    CREATE INDEX IF NOT EXISTS idx_items_time ON items(vod_time DESC, vod_id DESC);
    CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE IF NOT EXISTS detail_cache(vod_id INTEGER PRIMARY KEY, json TEXT, fetched_at INTEGER);
    CREATE TABLE IF NOT EXISTS userdata(item_id TEXT PRIMARY KEY, json TEXT);
    CREATE TABLE IF NOT EXISTS tmdb_matches(
      vod_id INTEGER PRIMARY KEY, tmdb_id INTEGER NOT NULL, media_type TEXT NOT NULL,
      season INTEGER, source TEXT, title TEXT, year INTEGER, matched_at INTEGER);
    CREATE INDEX IF NOT EXISTS idx_tmdb_matches_tmdb ON tmdb_matches(tmdb_id);
    CREATE TABLE IF NOT EXISTS users(
      id TEXT PRIMARY KEY, username TEXT UNIQUE NOT NULL,
      salt TEXT NOT NULL, pass_hash TEXT NOT NULL, created_at INTEGER);
    CREATE TABLE IF NOT EXISTS sessions(
      token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, client TEXT, device_id TEXT, device_name TEXT,
      ip TEXT, created_at INTEGER, last_seen_at INTEGER, expires_at INTEGER);
    CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
    CREATE TABLE IF NOT EXISTS tmdb_failed(
      vod_id INTEGER PRIMARY KEY, error TEXT, attempts INTEGER DEFAULT 1, updated_at INTEGER);
    CREATE INDEX IF NOT EXISTS idx_tmdb_failed_updated ON tmdb_failed(updated_at);
    /* 画质探测结果：width/height 是视频流真实分辨率（解析分片 SPS 得到），
       eff_width 是等效宽度 max(width, height*16/9)——宽银幕片（1920x808）与
       4:3 片（1440x1080）按高度折算后也是 1080p，不按高度误杀；width=0 表示
       已探测但读不到分辨率（无播放地址/无分片/非 H.264），下次不再重复探测。 */
    CREATE TABLE IF NOT EXISTS quality(
      vod_id INTEGER PRIMARY KEY, width INTEGER NOT NULL, height INTEGER NOT NULL,
      eff_width INTEGER NOT NULL, probed_at INTEGER NOT NULL, keep INTEGER NOT NULL DEFAULT 0);
    CREATE INDEX IF NOT EXISTS idx_quality_eff ON quality(eff_width);
    CREATE TABLE IF NOT EXISTS full_seen(
      lib_type INTEGER NOT NULL, vod_id INTEGER NOT NULL, PRIMARY KEY(lib_type, vod_id));`);
  /* 旧版把短剧等库本体（如 type_id=5）算成 type_id_1=0，掉进孤儿库浏览不到；
     按配置把已掉进孤儿库的存量归位（type_id=6 这类子分类按配置归回所属库）。 */
  const repairParent = db.prepare('UPDATE items SET type_id_1=? WHERE (type_id_1=0 OR type_id_1 IS NULL) AND type_id=?');
  for (const [typeId, parentId] of FALLBACK_PARENT_TYPES) repairParent.run(parentId, typeId);
  // migrate legacy userdata (item_id PK) to per-user rows
  const udCols = db.prepare("PRAGMA table_info(userdata)").all().map(c => c.name);
  if (!udCols.includes('user_id')) {
    db.exec(`CREATE TABLE userdata_v2(user_id TEXT, item_id TEXT, json TEXT, PRIMARY KEY(user_id,item_id));
      INSERT OR IGNORE INTO userdata_v2 SELECT 'legacy', item_id, json FROM userdata;
      DROP TABLE userdata; ALTER TABLE userdata_v2 RENAME TO userdata;`);
  }
  const itemCols = db.prepare("PRAGMA table_info(items)").all().map(c => c.name);
  if (!itemCols.includes('score')) db.exec('ALTER TABLE items ADD COLUMN score REAL');
  /* 1.0.15：画质手动放出来——keep=1 的条目不再屏蔽，探测器也不再重复探测（行还在表里）。 */
  const qualityCols = db.prepare("PRAGMA table_info(quality)").all().map(c => c.name);
  if (!qualityCols.includes('keep')) db.exec('ALTER TABLE quality ADD COLUMN keep INTEGER NOT NULL DEFAULT 0');
  if (!itemCols.includes('play_hash')) db.exec('ALTER TABLE items ADD COLUMN play_hash TEXT');
  const userCols = db.prepare("PRAGMA table_info(users)").all().map(c => c.name);
  if (!userCols.includes('legacy_revoked')) db.exec('ALTER TABLE users ADD COLUMN legacy_revoked INTEGER DEFAULT 0');
  // FTS5 trigram 中文子串索引；SQLite 不支持时降级为 LIKE
  try {
    db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS items_fts USING fts5(
        name, sub, content='items', content_rowid='vod_id', tokenize='trigram');
      CREATE TRIGGER IF NOT EXISTS items_fts_ai AFTER INSERT ON items BEGIN
        INSERT INTO items_fts(rowid,name,sub) VALUES(new.vod_id,new.name,new.sub); END;
      CREATE TRIGGER IF NOT EXISTS items_fts_ad AFTER DELETE ON items BEGIN
        INSERT INTO items_fts(items_fts,rowid,name,sub) VALUES('delete',old.vod_id,old.name,old.sub); END;
      CREATE TRIGGER IF NOT EXISTS items_fts_au AFTER UPDATE OF name,sub ON items BEGIN
        INSERT INTO items_fts(items_fts,rowid,name,sub) VALUES('delete',old.vod_id,old.name,old.sub);
        INSERT INTO items_fts(rowid,name,sub) VALUES(new.vod_id,new.name,new.sub); END;`);
    // 注意：FTS5 外部内容表的 SELECT COUNT(*) 读的是 content 表(items)，不是索引本身；
    // 必须看 items_fts_docsize 影子表判断索引是否真的建好，否则空索引在 UPDATE/DELETE 触发器
    // 执行 'delete' 时会报 database disk image is malformed。
    const itemCount = Number(db.prepare('SELECT COUNT(*) c FROM items').get().c);
    const indexedCount = Number(db.prepare('SELECT COUNT(*) c FROM items_fts_docsize').get().c);
    let needFtsRebuild = itemCount > 0 && indexedCount !== itemCount;
    if (!needFtsRebuild && itemCount > 0) {
      try { db.exec("INSERT INTO items_fts(items_fts) VALUES('integrity-check')"); }
      catch (e) { needFtsRebuild = true; }
    }
    if (needFtsRebuild) db.exec("INSERT INTO items_fts(items_fts) VALUES('rebuild')");
    ftsEnabled = true;
  } catch (e) {
    console.error('[db] FTS5 trigram 不可用，搜索将回退 LIKE:', e.message);
  }
} catch (e) {
  console.error('[db] node:sqlite unavailable (' + e.message + '), running live-only mode; use Node >=22.5 for incremental sync');
  db = null;
}
const metaGet = k => { if (!db) return null; const r = db.prepare('SELECT value FROM meta WHERE key=?').get(k); return r ? r.value : null; };
const metaSet = (k, v) => { if (db) db.prepare('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(k, String(v)); };
const metaDel = k => { if (db) db.prepare('DELETE FROM meta WHERE key=?').run(k); };
if (db) { const savedServerName = metaGet('server_name'); if (savedServerName) SERVER_NAME = savedServerName; }
/* ---------------- TMDB aggregation matching state ---------------- */
const TMDB_BASE = process.env.TMDB_BASE || 'https://api.themoviedb.org/3';
const TMDB_DELAY_MS = Math.max(120, Number(process.env.TMDB_DELAY_MS || 320));
const TMDB_KEY_ENV = String(process.env.TMDB_API_KEY || '').trim();
function tmdbCryptoKey() {
  return crypto.scryptSync(SECRET, 'fakemby-tmdb-key-v1', 32);
}
function encryptMetaSecret(plain) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', tmdbCryptoKey(), iv);
  const enc = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, enc]).toString('base64');
}
function decryptMetaSecret(value) {
  const buf = Buffer.from(String(value || ''), 'base64');
  if (buf.length < 29) throw new Error('密文损坏');
  const iv = buf.subarray(0, 12), tag = buf.subarray(12, 28), enc = buf.subarray(28);
  const decipher = crypto.createDecipheriv('aes-256-gcm', tmdbCryptoKey(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8');
}
function loadStoredTmdbKey() {
  if (!db) return '';
  const enc = metaGet('tmdb_api_key_enc');
  if (enc) {
    try { return decryptMetaSecret(enc); }
    catch (e) { console.error('[tmdb] 已保存的 API Key 无法解密（TOKEN_SECRET 变更？），请重新填写'); return ''; }
  }
  const legacy = String(metaGet('tmdb_api_key') || '');
  if (legacy) {
    try {
      metaSet('tmdb_api_key_enc', encryptMetaSecret(legacy));
      db.prepare('DELETE FROM meta WHERE key=?').run('tmdb_api_key');
    } catch (e) { console.error('[tmdb] API Key 加密迁移失败:', e.message); }
  }
  return legacy;
}
let TMDB_KEY = TMDB_KEY_ENV || loadStoredTmdbKey();
let TMDB_ENABLED = !!db && metaGet('tmdb_enabled') === '1';
const tmdbMap = new Map();
const countCache = new Map();
/* tmdbId -> Set<vod_id>，仅供 tv 匹配使用；列表/季查询按索引取兄弟季，避免每页全量扫描 tmdbMap。 */
const tmdbTvIndex = new Map();
function indexTmdbMatch(vodId, rec) {
  if (!rec || rec.mediaType !== 'tv' || !rec.tmdbId) return;
  const tid = Number(rec.tmdbId);
  let set = tmdbTvIndex.get(tid);
  if (!set) tmdbTvIndex.set(tid, set = new Set());
  set.add(Number(vodId));
}
function setTmdbMapEntry(vodId, rec) {
  const id = Number(vodId);
  const old = tmdbMap.get(id);
  if (old && old.mediaType === 'tv' && old.tmdbId) {
    const oldSet = tmdbTvIndex.get(Number(old.tmdbId));
    if (oldSet) { oldSet.delete(id); if (!oldSet.size) tmdbTvIndex.delete(Number(old.tmdbId)); }
  }
  tmdbMap.set(id, rec);
  countCache.clear();
  indexTmdbMatch(id, rec);
}
function deleteTmdbMapEntry(vodId) {
  const id = Number(vodId);
  const old = tmdbMap.get(id);
  if (old && old.mediaType === 'tv' && old.tmdbId) {
    const set = tmdbTvIndex.get(Number(old.tmdbId));
    if (set) { set.delete(id); if (!set.size) tmdbTvIndex.delete(Number(old.tmdbId)); }
  }
  tmdbMap.delete(id);
  countCache.clear();
}
if (db) {
  for (const r of db.prepare('SELECT vod_id,tmdb_id,media_type,season,source,title,year,matched_at FROM tmdb_matches').all()) {
    const rec = {
      tmdbId: Number(r.tmdb_id), mediaType: r.media_type, season: Number(r.season) || 0,
      source: r.source || 'auto', title: r.title || '', year: Number(r.year) || 0, matchedAt: Number(r.matched_at) || 0,
    };
    tmdbMap.set(Number(r.vod_id), rec);
    indexTmdbMatch(r.vod_id, rec);
  }
}
function readTmdbCursor() {
  try { const v = JSON.parse(metaGet('tmdb_full_cursor') || 'null'); return v && Number(v.firstSeen) >= 0 && Number(v.vodId) > 0 ? { firstSeen: Number(v.firstSeen), vodId: Number(v.vodId) } : null; }
  catch { return null; }
}
let tmdbFull = { running: false, stopRequested: false, started: metaGet('tmdb_full_started') === '1',
  done: metaGet('tmdb_full_done') === '1', cursor: readTmdbCursor(), processed: 0, matched: 0,
  failed: 0, skipped: 0, total: 0, current: '', startedAt: null, finishedAt: null, error: '' };
let tmdbInc = { running: false, stopRequested: false, cursor: readTmdbIncCursor(),
  since: Number(metaGet('tmdb_incremental_since') || 0),
  processed: 0, matched: 0, failed: 0, lastRunAt: null, error: '' };
const tmdbInFlight = new Map();
let tmdbIncTimer = null;
const tmdbRetry = { running: false, stopRequested: false, processed: 0, matched: 0,
  failed: 0, total: 0, current: '', startedAt: null, finishedAt: null, error: '' };
function tmdbMarkFailed(vodId, err) {
  if (!db) return;
  db.prepare(`INSERT INTO tmdb_failed(vod_id,error,attempts,updated_at) VALUES(?,?,1,?)
    ON CONFLICT(vod_id) DO UPDATE SET error=excluded.error, attempts=tmdb_failed.attempts+1, updated_at=excluded.updated_at`)
    .run(Number(vodId), String(err || '未匹配').slice(0, 300), Date.now());
}
function tmdbClearFailed(vodId) {
  if (db) db.prepare('DELETE FROM tmdb_failed WHERE vod_id=?').run(Number(vodId));
}
function tmdbFailedCount() {
  if (!db) return 0;
  return Number(db.prepare('SELECT COUNT(*) c FROM tmdb_failed').get().c);
}
function tmdbFailedItems(limit = 20) {
  if (!db) return [];
  return db.prepare(`SELECT f.vod_id, f.error, f.attempts, f.updated_at, i.name, i.year
    FROM tmdb_failed f LEFT JOIN items i ON i.vod_id=f.vod_id
    ORDER BY f.updated_at DESC LIMIT ?`).all(Math.max(1, Math.min(100, Number(limit) || 20))).map(r => ({
      vodId: Number(r.vod_id), name: r.name || ('#' + r.vod_id), year: r.year || undefined,
      error: r.error || '未匹配', attempts: Number(r.attempts) || 0, updatedAt: r.updated_at,
    }));
}
const libComplete = type => !!db && metaGet('full_done_' + type) === '1';
/* COUNT(*) on 12 万条 items 仍会扫一遍索引；首页会并发打很多
   Items 请求，逐个 count 会把本来已经变小的 I/O 又叠起来。
   查询计数按 SQL+参数缓存，同步写入新数据后统一失效。 */
const libraryCoverCache = new Map();
function localCount(clause, args = []) {
  const key = clause + JSON.stringify(args);
  if (countCache.has(key)) return countCache.get(key);
  const n = Number(db.prepare(`SELECT COUNT(*) c FROM items ${clause}`).get(...args).c);
  if (countCache.size > 500) countCache.clear();
  countCache.set(key, n);
  return n;
}
const libCount = type => db ? localCount('WHERE type_id_1=?', [type]) : 0;

/* ---------------- Emby users (multi-user, managed in panel) ---------------- */
const memUsers = new Map(); // fallback when sqlite unavailable
function hashPassword(password, salt) {
  return crypto.scryptSync(String(password), salt, 64).toString('hex');
}
function listUsers() {
  if (db) return db.prepare('SELECT id, username, salt, pass_hash, created_at, legacy_revoked FROM users ORDER BY created_at').all();
  return [...memUsers.values()];
}
function findUser(username) {
  if (db) return db.prepare('SELECT id, username, salt, pass_hash, created_at, legacy_revoked FROM users WHERE username=?').get(String(username)) || null;
  return memUsers.get(String(username)) || null;
}
function createUser(username, password) {
  username = String(username || '').trim();
  if (!username || username.length > 64) throw Object.assign(new Error('用户名不能为空且不超过 64 字'), { status: 400 });
  if (!password || String(password).length < 1) throw Object.assign(new Error('密码不能为空'), { status: 400 });
  if (findUser(username)) throw Object.assign(new Error('用户名已存在'), { status: 409 });
  const salt = crypto.randomBytes(16).toString('hex');
  const user = { id: 'czzy-user-' + crypto.randomUUID().slice(0, 8), username, salt,
    pass_hash: hashPassword(password, salt), created_at: Date.now() };
  if (db) db.prepare('INSERT INTO users(id,username,salt,pass_hash,created_at) VALUES(?,?,?,?,?)')
    .run(user.id, user.username, user.salt, user.pass_hash, user.created_at);
  else memUsers.set(username, user);
  return user;
}
function deleteUser(id) {
  if (db) { db.prepare('DELETE FROM sessions WHERE user_id=?').run(id); db.prepare('DELETE FROM users WHERE id=?').run(id); db.prepare('DELETE FROM userdata WHERE user_id=?').run(id); }
  for (const [name, u] of memUsers) if (u.id === id) memUsers.delete(name);
  for (const k of [...userData.keys()]) if (k.startsWith(id + '|')) userData.delete(k);
}
function resetUserPassword(id, password) {
  if (!password) throw Object.assign(new Error('密码不能为空'), { status: 400 });
  const salt = crypto.randomBytes(16).toString('hex');
  const passHash = hashPassword(password, salt);
  if (db) {
    db.prepare('UPDATE users SET salt=?, pass_hash=?, legacy_revoked=1 WHERE id=?').run(salt, passHash, id);
    db.prepare('DELETE FROM sessions WHERE user_id=?').run(id);
  }
  for (const u of memUsers.values()) if (u.id === id) { u.salt = salt; u.pass_hash = passHash; u.legacy_revoked = 1; }
}
function verifyUser(username, password) {
  const u = findUser(username);
  if (!u) return null;
  const got = Buffer.from(hashPassword(password, u.salt), 'hex');
  const want = Buffer.from(u.pass_hash, 'hex');
  return got.length === want.length && crypto.timingSafeEqual(got, want) ? u : null;
}
const tokenFor = u => crypto.createHmac('sha256', SECRET).update(u.id + ':' + u.username + ':' + u.pass_hash).digest('hex');
const hashToken = t => crypto.createHash('sha256').update(String(t)).digest('hex');
const sessionTouch = new Map();
function createSession(u, info = {}) {
  if (!db) return tokenFor(u);
  const raw = 'sess_' + crypto.randomBytes(32).toString('hex');
  const now = Date.now();
  db.prepare(`INSERT INTO sessions(token_hash,user_id,client,device_id,device_name,ip,created_at,last_seen_at,expires_at)
    VALUES(?,?,?,?,?,?,?,?,?)`).run(hashToken(raw), u.id, String(info.client || '').slice(0, 80),
    String(info.deviceId || '').slice(0, 120), String(info.deviceName || '').slice(0, 120),
    String(info.ip || '').slice(0, 64), now, now, now + TOKEN_TTL_DAYS * 86400000);
  return raw;
}
function listSessions(userId) {
  if (!db) return [];
  const rows = userId
    ? db.prepare(`SELECT s.token_hash,s.user_id,u.username,s.client,s.device_id,s.device_name,s.ip,s.created_at,s.last_seen_at,s.expires_at
        FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.user_id=? ORDER BY s.last_seen_at DESC`).all(userId)
    : db.prepare(`SELECT s.token_hash,s.user_id,u.username,s.client,s.device_id,s.device_name,s.ip,s.created_at,s.last_seen_at,s.expires_at
        FROM sessions s JOIN users u ON u.id=s.user_id ORDER BY s.last_seen_at DESC`).all();
  return rows.map(r => ({ id: String(r.token_hash).slice(0, 12), tokenHash: r.token_hash, userId: r.user_id,
    username: r.username, client: r.client || '', deviceId: r.device_id || '', deviceName: r.device_name || '',
    ip: r.ip || '', createdAt: r.created_at, lastSeenAt: r.last_seen_at, expiresAt: r.expires_at }));
}
function revokeSession(idOrHash) {
  if (!db) return false;
  const raw = String(idOrHash || '');
  if (raw.length === 64) return db.prepare('DELETE FROM sessions WHERE token_hash=?').run(raw).changes > 0;
  const rows = db.prepare('SELECT token_hash FROM sessions WHERE token_hash LIKE ?').all(raw + '%');
  if (rows.length !== 1) return false;
  return db.prepare('DELETE FROM sessions WHERE token_hash=?').run(rows[0].token_hash).changes > 0;
}
function revokeUserSessions(id) {
  if (!db) return 0;
  const n = db.prepare('DELETE FROM sessions WHERE user_id=?').run(id).changes;
  db.prepare('UPDATE users SET legacy_revoked=1 WHERE id=?').run(id);
  for (const k of [...sessionTouch.keys()]) if (k.startsWith(id + ':')) sessionTouch.delete(k);
  return n;
}
function userByToken(token) {
  if (!token) return null;
  if (String(token).startsWith('sess_') && db) {
    const th = hashToken(token);
    const row = db.prepare(`SELECT s.user_id,s.expires_at,s.last_seen_at,u.id,u.username,u.salt,u.pass_hash,u.created_at,u.legacy_revoked
      FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=?`).get(th);
    if (!row) return null;
    const now = Date.now();
    if (Number(row.expires_at || 0) <= now) { db.prepare('DELETE FROM sessions WHERE token_hash=?').run(th); return null; }
    const key = row.user_id + ':' + th;
    if (now - (sessionTouch.get(key) || 0) > 300000) {
      sessionTouch.set(key, now);
      const exp = now + TOKEN_TTL_DAYS * 86400000;
      try { db.prepare('UPDATE sessions SET last_seen_at=?, expires_at=? WHERE token_hash=?').run(now, exp, th); } catch {}
    }
    return { id: row.id, username: row.username, salt: row.salt, pass_hash: row.pass_hash, created_at: row.created_at, legacy_revoked: row.legacy_revoked };
  }
  if (db) return null; // 无数据库时没有会话表，用 HMAC token
  for (const u of listUsers()) {
    if (u.legacy_revoked) continue;
    const want = tokenFor(u);
    if (token.length === want.length && crypto.timingSafeEqual(Buffer.from(token), Buffer.from(want))) return u;
  }
  return null;
}
/* 登录失败限流：按来源 IP / 账号计数，避免面板与 Emby 登录被暴力尝试。 */
const loginFailures = new Map();
/* 仅在反代后设置 TRUST_PROXY=1；取反代追加的最后一段 */
function clientIp(req) {
  if (process.env.TRUST_PROXY === '1') {
    const fwd = String(req.headers['x-forwarded-for'] || '').split(',').pop().trim();
    if (fwd) return fwd;
  }
  return String((req.socket && req.socket.remoteAddress) || 'unknown').replace(/^::ffff:/, '');
}
function loginLimitRetry(key) {
  const e = loginFailures.get(key);
  if (!e) return 0;
  const now = Date.now();
  if (e.blockedUntil && e.blockedUntil > now) return Math.ceil((e.blockedUntil - now) / 1000);
  if (now - e.first > 15 * 60000) { loginFailures.delete(key); return 0; }
  return 0;
}
function recordLoginFailure(key, maxFails = 8, blockMs = 10 * 60000) {
  const now = Date.now();
  let e = loginFailures.get(key);
  if (!e || now - e.first > 15 * 60000) e = { count: 0, first: now, blockedUntil: 0 };
  e.count++;
  if (e.count >= maxFails) e.blockedUntil = now + blockMs;
  loginFailures.set(key, e);
  if (loginFailures.size > 2000) { for (const [k, v] of loginFailures) if (v.blockedUntil < now && now - v.first > 900000) loginFailures.delete(k); }
}
function clearLoginFailures(key) { loginFailures.delete(key); }
if (SEED_USERNAME && SEED_PASSWORD && !findUser(SEED_USERNAME)) {
  try { createUser(SEED_USERNAME, SEED_PASSWORD); console.log('[users] seeded Emby user from env:', SEED_USERNAME); }
  catch (e) { console.error('[users] seed failed:', e.message); }
}

/* metadata fields kept locally (vod_play_url/content excluded: play data
   is fetched on demand; full rows averaged 2-17KB, trimmed ~0.6KB) */
const KEEP = ['vod_id','vod_name','vod_sub','vod_en','type_id','type_id_1','type_name','vod_time','vod_time_add',
  'vod_year','vod_pubdate','vod_score','vod_class','vod_actor','vod_director','vod_area','vod_lang','vod_pic',
  'vod_pic_slide','vod_douban_id','vod_isend','vod_remarks','vod_total','vod_serial','vod_blurb'];
function trimVod(v) { const o = {}; for (const k of KEEP) if (v[k] !== undefined) o[k] = v[k]; return o; }
const playHashOf = v => crypto.createHash('sha1').update(String((v && v.vod_play_url) || '')).digest('hex');
function rowToVod(row) { const v = JSON.parse(row.json); v._first_seen_at = row.first_seen_at; return v; }
function localVod(id) {
  if (!db) return null;
  const row = db.prepare('SELECT json, first_seen_at FROM items WHERE vod_id=?').get(Number(id));
  return row ? rowToVod(row) : null;
}
/* Library 封面：取该库最新、且确实有海报的条目，作为 Emby 文件夹封面。 */
function libraryCover(type) {
  if (!db) return {};
  if (libraryCoverCache.has(type)) return libraryCoverCache.get(type);
  const rows = db.prepare('SELECT json FROM items WHERE type_id_1=? ORDER BY vod_time DESC LIMIT 60').all(type);
  let cover = {};
  for (const row of rows) {
    try {
      const vod = JSON.parse(row.json);
      if (vod.vod_pic) { cover = { pic: vod.vod_pic, slide: vod.vod_pic_slide || '' }; break; }
    } catch {}
  }
  libraryCoverCache.set(type, cover);
  return cover;
}

/* ---------------- czzy source ---------------- */
const cache = new Map();
/* opts.timeout/attempts: user-facing calls pass shorter values so a slow
   source fails fast instead of hanging the player past its timeout;
   sync keeps the patient defaults. */
async function czzy(fields, ttl = 300000, opts = {}) {
  const timeout = opts.timeout || 20000;
  const attempts = opts.attempts || 3;
  const key = JSON.stringify(fields);
  if (ttl > 0) { const hit = cache.get(key); if (hit && Date.now() - hit.at < ttl) return hit.data; }
  const qs = Object.entries(fields).filter(([, v]) => v !== '' && v != null)
    .map(([k, v]) => encodeURIComponent(k) + '=' + encodeURIComponent(v)).join('&');
  let lastErr;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const res = await fetch(CZZY_API + '?' + qs, {
        headers: { 'User-Agent': UA, Referer: SITE_REFERER },
        signal: AbortSignal.timeout(timeout),
      });
      if (!res.ok) throw new Error('czzy HTTP ' + res.status);
      const data = await res.json();
      if (!data || Number(data.code) !== 1 || !Array.isArray(data.list)) throw new Error('czzy bad payload');
      if (ttl > 0) { if (cache.size > 500) cache.clear(); cache.set(key, { at: Date.now(), data }); }
      return data;
    } catch (e) { lastErr = e; if (attempt < attempts - 1) await new Promise(r => setTimeout(r, 600 * (attempt + 1))); }
  }
  throw lastErr;
}
const clean = v => String(v == null ? '' : v).replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
function shareToPlay(url) {
  const raw = String(url || '').trim();
  if (!PLAY_REWRITE_RULES.length) return raw;
  for (const rule of PLAY_REWRITE_RULES) {
    if (rule.re.test(raw)) return raw.replace(rule.re, rule.replace);
  }
  return raw;
}
function parseGroups(vod) {
  const names = String(vod.vod_play_from || '').split('$$$');
  const blocks = String(vod.vod_play_url || '').split('$$$');
  const groups = [];
  blocks.forEach((block, i) => {
    const entries = [];
    for (const raw of block.split('#')) {
      const text = String(raw || '').trim(); if (!text) continue;
      const cut = text.indexOf('$');
      const label = clean(cut >= 0 ? text.slice(0, cut) : '正片') || ('第' + (entries.length + 1) + '集');
      const url = shareToPlay(clean(cut >= 0 ? text.slice(cut + 1) : text));
      if (/^https?:\/\//.test(url)) entries.push({ label, url });
    }
    if (entries.length) groups.push({ name: clean(names[i]) || ('线路' + (groups.length + 1)), entries });
  });
  return groups;
}
function episodesOf(vod) {
  const groups = parseGroups(vod);
  if (!groups.length) return [];
  let base = groups[0];
  for (const g of groups) if (g.entries.length > base.entries.length) base = g;
  return base.entries.map((entry, index) => {
    const sources = [];
    for (const g of groups) {
      const pos = g.entries[index];
      const cand = pos && pos.label === entry.label ? pos
        : (g.entries.length === base.entries.length ? pos : g.entries.find(e => e.label === entry.label));
      if (cand) sources.push({ name: g.name, url: cand.url });
    }
    const num = /(?:第\s*)?(\d+)\s*(?:集|话|話|回|期)/.exec(entry.label) || /^(\d+)$/.exec(entry.label);
    /* 综艺标签常是日期（20220101期），解析出的集号是八位数，
       Rex 拿它对 TMDB 集号对不上就判没资源；大集号改用顺序号 */
    const parsed = num ? Number(num[1]) : 0;
    return { label: entry.label, index, number: parsed > 0 && parsed < 10000 ? parsed : index + 1, sources };
  }).filter(e => e.sources.length);
}
/* 父类优先取源站 type_id_1；缺失/为 0（包括字符串 "0"）时按配置还原：
   库本体（如短剧 type_id=5）父类为自身，子分类（如电影下的 6=纪录片）归回所属库，
   旧的 type_id>=100 约定仍按 floor(type_id/100)。 */
function parentTypeOf(vod) {
  const t = Number(vod.type_id || 0);
  const p = Number(vod.type_id_1 || 0);
  if (Number.isFinite(p) && p > 0) return p;
  if (FALLBACK_PARENT_TYPES.has(t)) return FALLBACK_PARENT_TYPES.get(t);
  return t >= 100 ? Math.floor(t / 100) : t;
}
function isMovie(vod) {
  const parent = parentTypeOf(vod);
  return MOVIE_TYPES.size ? MOVIE_TYPES.has(parent) : parent === 1;
}
function epCount(vod) {
  if (vod.vod_play_url) return episodesOf(vod).length;
  return Number(vod.vod_serial) || Number(vod.vod_total) || undefined;
}

/* ---------------- TMDB aggregation matching ----------------
   只在显式开启且配置 Key 后运行。匹配结果写入 tmdb_matches，
   Emby 的 Movie/Series 通过 ProviderIds.Tmdb 暴露，Forward/Rex 才能做聚合。
   全量扫描按 first_seen_at DESC 从新入库向旧库走，可随时停止；
   增量游标独立保存，不受全量停止影响。 */
const tmdbSleep = ms => new Promise(r => setTimeout(r, ms));
const tmdbSearchCache = new Map();
const tmdbSeasonCache = new Map();
const tmdbSeriesCache = new Map();
/* 匹配阈值与打分常量（原散落在各处的魔法数字，见 1.0.10 审查） */
const TMDB_SCORE_THRESHOLD = 0.72; // 标题分阈值：低于此的候选直接滤掉
const TMDB_SCORE_EDGE_LOW = 0.65;  // 二段阈值下限：[0.65, 0.72) 的候选仅在唯一可用时放行
const TMDB_SUBSTRING_BASE = 0.6;   // 子串分支基础分
const TMDB_SUBSTRING_LEN = 0.35;   // 子串分支长度比权重
const TMDB_SEASON_MAX = 100;       // 季号上限（手动指定仍校验 0-100）
const TMDB_BARE_SEASON_MAX = 30;   // 末尾裸数字认作季号的上限（再大就是年份或编号，如 X战警97）
const TMDB_CROSS_TYPE_MARGIN = 0.1; // 跨类型兜底：另一端要比分高出这么多才抢走（同名系列 0.862 抢不走正确的电影 0.8）

function tmdbKeyOf(k) {
  const key = String(k == null ? TMDB_KEY : k).trim().replace(/^Bearer\s+/i, '').trim();
  if (!key) throw Object.assign(new Error('请先填写 TMDB API Key'), { status: 400 });
  return key;
}
async function tmdbGet(path, params = {}, key = TMDB_KEY, attempt = 0) {
  const apiKey = tmdbKeyOf(key);
  const u = new URL(TMDB_BASE + path);
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') u.searchParams.set(k, String(v));
  const headers = { accept: 'application/json' };
  if (apiKey.startsWith('eyJ')) headers.Authorization = 'Bearer ' + apiKey;
  else u.searchParams.set('api_key', apiKey);
  let res;
  try {
    res = await fetch(u, { headers, signal: AbortSignal.timeout(20000) });
  } catch (e) {
    const err = new Error('TMDB 请求失败：' + (e && e.message ? e.message : '网络错误'));
    err.status = 502; throw err;
  }
  if (res.status === 429 && attempt < 2) {
    const retry = Number(res.headers.get('retry-after')) || (attempt + 1) * 3;
    await tmdbSleep(Math.min(10000, retry * 1000));
    return tmdbGet(path, params, key, attempt + 1);
  }
  if (!res.ok) {
    let detail = '';
    try { const d = await res.json(); detail = d.status_message || d.message || ''; } catch {}
    const err = new Error('TMDB HTTP ' + res.status + (detail ? '：' + detail : ''));
    /* 429 单独保留状态：以前最后一次尝试后也被抹成 502，限流会被当成普通错误记进失败表 */
    err.status = res.status === 401 ? 401 : (res.status === 404 ? 404 : (res.status === 429 ? 429 : 502));
    throw err;
  }
  return await res.json();
}
async function tmdbValidateKey(key) {
  try { await tmdbGet('/configuration', {}, key); return true; }
  catch (e) {
    if (e.status === 401) throw Object.assign(new Error('TMDB API Key 无效或无权限'), { status: 400 });
    throw e;
  }
}
async function tmdbSaveKey(key) {
  const k = String(key || '').trim().replace(/^Bearer\s+/i, '').trim();
  if (!k) return false;
  await tmdbValidateKey(k);
  if (db) {
    metaSet('tmdb_api_key_enc', encryptMetaSecret(k));
    db.prepare('DELETE FROM meta WHERE key=?').run('tmdb_api_key');
  }
  TMDB_KEY = k;
  return true;
}
function readTmdbIncCursor() {
  try {
    const v = JSON.parse(metaGet('tmdb_incremental_cursor') || 'null');
    if (v && Number(v.firstSeen) >= 0 && Number(v.vodId) >= 0) return { firstSeen: Number(v.firstSeen), vodId: Number(v.vodId) };
  } catch {}
  const since = Number(metaGet('tmdb_incremental_since') || 0);
  return since > 0 ? { firstSeen: since, vodId: 0 } : null;
}
function tmdbIncCursor() {
  if (!tmdbInc.cursor) tmdbInc.cursor = readTmdbIncCursor();
  return tmdbInc.cursor;
}
function setTmdbIncCursor(cursor) {
  tmdbInc.cursor = cursor;
  if (db) {
    metaSet('tmdb_incremental_cursor', JSON.stringify(cursor));
    metaSet('tmdb_incremental_since', cursor.firstSeen);
  }
}
const tmdbTypeSql = () => 'IN (' + (TMDB_TYPES.length ? TMDB_TYPES : [1,2,3,4]).join(',') + ')';
function tmdbEligibleCount() { return db ? localCount('WHERE type_id_1 ' + tmdbTypeSql()) : 0; }
function tmdbMatchedCount() {
  if (!db) return 0;
  return Number(db.prepare(`SELECT COUNT(*) c FROM tmdb_matches m JOIN items i ON i.vod_id=m.vod_id WHERE i.type_id_1 ${tmdbTypeSql()}`).get().c);
}
function tmdbMatchedTodayCount() {
  if (!db) return 0;
  const now = new Date();
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  return Number(db.prepare(`SELECT COUNT(*) c FROM tmdb_matches m JOIN items i ON i.vod_id=m.vod_id WHERE i.type_id_1 ${tmdbTypeSql()} AND m.matched_at >= ?`).get(start).c);
}
function tmdbStatus() {
  return {
    enabled: TMDB_ENABLED, keySet: !!TMDB_KEY, keyFromEnv: !!TMDB_KEY_ENV,
    eligible: tmdbEligibleCount(), matched: tmdbMatchedCount(), matchedToday: tmdbMatchedTodayCount(), failedCount: tmdbFailedCount(),
    failedItems: tmdbFailedItems(20),
    retry: { running: tmdbRetry.running, processed: tmdbRetry.processed, matched: tmdbRetry.matched,
      failed: tmdbRetry.failed, total: tmdbRetry.total, current: tmdbRetry.current,
      startedAt: tmdbRetry.startedAt, finishedAt: tmdbRetry.finishedAt, error: tmdbRetry.error },
    full: { running: tmdbFull.running, stopRequested: tmdbFull.stopRequested, started: tmdbFull.started,
      done: tmdbFull.done, cursor: !!tmdbFull.cursor, processed: tmdbFull.processed, matched: tmdbFull.matched,
      failed: tmdbFull.failed, skipped: tmdbFull.skipped, total: tmdbFull.total,
      current: tmdbFull.current, startedAt: tmdbFull.startedAt, finishedAt: tmdbFull.finishedAt, error: tmdbFull.error },
    incremental: { running: tmdbInc.running, since: tmdbInc.cursor ? tmdbInc.cursor.firstSeen : 0,
      processed: tmdbInc.processed, matched: tmdbInc.matched, failed: tmdbInc.failed,
      lastRunAt: tmdbInc.lastRunAt, error: tmdbInc.error },
  };
}
/* 繁体 → 简体对照（标题打分前归一化；只覆盖常见异体字，如 櫻/樱）。
   每项恰好两个字：[繁体, 简体]。 */
const TMDB_TRAD_SIMP_PAIRS = ['櫻樱','龍龙','龜龟','樂乐','學学','寶宝','靈灵','體体','頭头','髮发','發发','兒儿','書书','畫画','話话','說说','讀读','寫写','點点','麵面','團团','員员','圓圆','願愿','還还','過过','邊边','達达','運运','遠远','選选','關关','開开','間间','問问','雲云','電电','視视','聽听','車车','馬马','魚鱼','鳥鸟','麥麦','黃黄','紅红','綠绿','藍蓝','顏颜','鬱郁','鑑鉴','歲岁','親亲','歡欢','難难','價价','錢钱','鐵铁','銀银','銅铜','鋼钢','錄录','錶表','鐘钟','鏡镜','長长','門门','閒闲','陽阳','陰阴','霧雾','雞鸡','豬猪','貓猫','讓让','認认','識识','實实','對对','萬万','國国','圖图','乾干','後后','裡里','麼么'];
const tmdbTradToSimp = new Map(TMDB_TRAD_SIMP_PAIRS.map(p => [p[0], p[1]]));
function tmdbNormTitle(value) {
  return String(value == null ? '' : value).toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '')
    .split('').map(ch => tmdbTradToSimp.get(ch) || ch).join('');
}
function tmdbStripQuality(value) {
  return String(value == null ? '' : value)
    .replace(/普通话版?|国语版?|粤语版?|日语版?|英语版?|中配版?|原声版?|台配版?|港配版?/g, '')
    .replace(/未删减版?|修复版?|重映版?|完整版|导演剪辑版|加更版|会员版|抢先版|高清版?|超清版?|蓝光版?|tc版?/gi, '')
    .replace(/剧场版\d*|\bova\b/gi, '')
    .replace(/\b(?:hd|bluray|blu-ray|web-?dl|hdtv|4k|2160p|1080p|720p)\b/gi, '');
}
function tmdbBaseTitle(value) {
  /* 剥季/部/篇/期/章标记与续篇/前篇/后篇；“第一部分”不剥（(?!分) 守住“分”字，
     否则“亨利六世：第一部分”会被切成“亨利六世分”） */
  return tmdbNormTitle(tmdbStripQuality(value)
    .replace(/第\s*(?:[0-9]+|[一二三四五六七八九十]+)\s*[季部篇期章](?!分)/g, '')
    .replace(/(续篇|前篇|后篇)\s*$/, ''));
}
const TMDB_CN_DIGITS = { '一': 1, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9 };
function tmdbSeasonNum(s) {
  if (/^\d+$/.test(s)) { const n = Number(s); return n >= 0 ? n : 1; }
  if (s === '十') return 10;
  if (s.length === 1) return TMDB_CN_DIGITS[s] || 1;
  if (s[0] === '十') return 10 + (TMDB_CN_DIGITS[s[1]] || 0);
  if (s[1] === '十') return (TMDB_CN_DIGITS[s[0]] || 0) * 10 + (TMDB_CN_DIGITS[s[2]] || 0);
  return 1;
}
function tmdbSeasonOf(value) {
  const v = String(value || '');
  /* 1) 第X季/部/篇/期/章（base/series 三处用同一套标记集，不再各自为政） */
  let m = /第\s*([0-9]+|[一二三四五六七八九十]+)\s*[季部篇期章]/.exec(v);
  if (m) return tmdbSeasonNum(m[1]);
  /* 1b) 特别集/特别篇/特别节目：TMDB 里挂在特别季（第 0 季），无显式季号时默认 0。
     如“谜探路德维希：2026圣诞特别集”以前默认 1，Rex 按第 0 季要资源就找不到。
     显式第X季优先（如“第二季特别节目”仍是第 2 季，走上面的规则 1）。 */
  if (/特别集|特别篇|特别节目/.test(v)) return 0;
  /* 2) N之（如“19之”“二之”） */
  m = /([0-9]+|[一二三四五六七八九十]+)\s*之/.exec(v);
  if (m) return tmdbSeasonNum(m[1]);
  /* 3) 续篇/后篇 = 第 2 部，前篇 = 第 1 部（如“警视厅麻药取缔课 续篇”是第 2 季） */
  m = /(续篇|后篇|前篇)\s*$/.exec(v);
  if (m) return m[1] === '前篇' ? 1 : 2;
  /* 4) 末尾裸数字（如“奇芯宝藏2”“秋之回忆2”）；四位年份与纯数字标题不算季，
     超过 30 的也不算（再大就是编号，如 X战警97）。无标记默认 1。 */
  const tail = tmdbStripQuality(v).trim();
  m = /(\D.*?)(\d+)\s*(?:ova)?\s*$/i.exec(tail);
  if (m) { const n = Number(m[2]); if (n >= 1 && n <= TMDB_BARE_SEASON_MAX) return n; }
  return 1;
}
function tmdbTitleSeason(value) {
  /* 候选标题自带的季号（如“中国新声代 第六季”→6），无标记返回 null（不用源站季号）。 */
  const m = /第\s*([0-9]+|[一二三四五六七八九十]+)\s*[季部篇期章]/.exec(String(value || ''));
  if (!m) return null;
  return tmdbSeasonNum(m[1]);
}

/* 源站标题是否带显式季标记（第X季/部/篇/期/章、N之、续篇/前篇/后篇）。
   用于边缘候选的“部号对季号”：玉响四部都是 2015 年，年份分不出，
   只有第一部 342126 的“第一部”对得上源站“玉响完结篇第一部”的“第一部”。 */
function tmdbHasSeasonMarker(value) {
  const v = clean(value || '');
  return /第\s*(?:[0-9]+|[一二三四五六七八九十]+)\s*[季部篇期章]/.test(v)
    || /([0-9]+|[一二三四五六七八九十]+)\s*之/.test(v)
    || /(续篇|后篇|前篇)\s*$/.test(v);
}
function tmdbTitleScore(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  let s = 0;
  if (a.includes(b) || b.includes(a)) {
    const ratio = Math.min(a.length, b.length) / Math.max(a.length, b.length);
    /* 子串分支：短名被长名包含时给高分。长度比打折已删——它误伤了合法的短名匹配
       （如“宝可梦”之于“精灵宝可梦超级愿望”从 0.717 掉到 0.467），而它要防的错配
       （海贼王特别节目）已由下面的特别节目惩罚 + 别名表 + 空壳拦截兜住。 */
    s = TMDB_SUBSTRING_BASE + TMDB_SUBSTRING_LEN * ratio;
  } else {
    const grams = text => { const out = new Set(); for (let i = 0; i < text.length - 1; i++) out.add(text.slice(i, i + 2)); if (text.length === 1) out.add(text); return out; };
    const ga = grams(a), gb = grams(b); let shared = 0;
    for (const g of ga) if (gb.has(g)) shared++;
    s = ga.size && gb.size ? shared / (ga.size + gb.size - shared) : 0;
  }
  /* 一方是“特别节目/特别篇/花絮/番外/特典”而另一方不是：特别节目不是正片季，得分打折
     （如“海贼王(真人版)第二季特别节目”不该赢过正片季）。 */
  const special = /特别节目|特别篇|花絮|番外|特典/;
  if (special.test(a) !== special.test(b)) s -= 0.3;
  return Math.max(0, s);
}
function tmdbYearOf(value) { return Number(String(value || '').slice(0, 4)) || 0; }
function tmdbSourceYear(vod) {
  return tmdbYearOf(vod.vod_year) || tmdbYearOf(vod.vod_pubdate) || 0;
}
function tmdbSourceType(vod) { return isMovie(vod) ? 'movie' : 'tv'; }
function tmdbSourceSeason(vod) { return isMovie(vod) ? 0 : tmdbSeasonOf(vod.vod_name); }
async function tmdbSeasonYear(tvId, season) {
  if (!season) return 0;
  const key = String(tvId) + ':' + String(season);
  if (tmdbSeasonCache.has(key)) return tmdbSeasonCache.get(key);
  let year = 0;
  try {
    const d = await tmdbGet('/tv/' + tvId + '/season/' + season, { language: 'zh-CN' });
    year = tmdbYearOf(d && d.air_date);
  } catch (e) {
    if (e.status !== 404) throw e;
    /* 404 = 该季在条目里不存在（空壳条目只有 1 季/1 集，却被指到第 N 季）。
       返回 null 而不是 0，让调用方能区分“季不存在”与“季存在但无播出年”。 */
    if (tmdbSeasonCache.size > 500) tmdbSeasonCache.clear();
    tmdbSeasonCache.set(key, null);
    return null;
  }
  if (tmdbSeasonCache.size > 500) tmdbSeasonCache.clear();
  tmdbSeasonCache.set(key, year);
  return year;
}
async function tmdbSeriesDetails(tvId) {
  /* /tv/{id} 详情（带各季列表），供跨度兜底与空壳判断共用，缓存 200 条；不存在返回 null。 */
  const key = String(tvId);
  if (tmdbSeriesCache.has(key)) return tmdbSeriesCache.get(key);
  let d = null;
  try { d = await tmdbGet('/tv/' + tvId, { language: 'zh-CN' }); } catch (e) { if (e.status !== 404) throw e; }
  if (tmdbSeriesCache.size > 200) tmdbSeriesCache.clear();
  tmdbSeriesCache.set(key, d);
  return d;
}
async function tmdbSeriesSpan(tvId) {
  /* 整部剧的播出跨度 {min, max}（年）：取各季（不含第 0 季特别篇）播出年与首播年
     的最小/最大值。季年份对不上或没填时用它兜底；没有任何年份信息时返回 null。 */
  const d = await tmdbSeriesDetails(tvId);
  if (!d) return null;
  const years = (d.seasons || [])
    .filter(s => Number(s.season_number) !== 0)
    .map(s => tmdbYearOf(s.air_date)).filter(y => y > 0);
  const first = tmdbYearOf(d.first_air_date);
  if (first > 0) years.push(first);
  return years.length ? { min: Math.min(...years), max: Math.max(...years) } : null;
}
function tmdbIsStubDetails(d) {
  /* 空壳条目：只有 1 季、1 集、且没有任何播出年（如 232317 暴风恐龙战队第一季）。
     真条目几乎都有首播年；这种条目赢过匹配全靠“年份 0 → 检查跳过”。 */
  if (!d) return false;
  const seasons = (d.seasons || []).filter(s => Number(s.season_number) !== 0);
  if (seasons.length !== 1) return false;
  if (Number(seasons[0].episode_count) !== 1) return false;
  if (tmdbYearOf(d.first_air_date) > 0) return false;
  if (tmdbYearOf(seasons[0].air_date) > 0) return false;
  return true;
}
/* ---------------- 日期集号映射（1.0.12） ----------------
   综艺集标签常是播出日期（20261226 / 第20261226期 / 20261226第3期中），
   episodesOf 只能给顺序号，与 TMDB 集号对不上、Rex 聚合就乱。
   这里按播出日期查 TMDB 该季的集列表，唯一对应时取 TMDB 集号；
   同一天多集、季不存在、标签是花絮类时一律不映射（保持顺序号）。 */
const TMDB_AIRDATE_TTL_MS = 6 * 3600 * 1000; // 季集列表缓存 6 小时（在播综艺每天有新集）
const TMDB_AIRDATE_CACHE_MAX = 200;
const tmdbAirdateCache = new Map(); // `${tvId}:${season}` -> { at, map }
const TMDB_AIRDATE_EXTRA_RE = /发布会|抢鲜|速看版|预告|花絮|番外|特辑|先导片|加更|采访|幕后|彩排/;
function tmdbDateOfLabel(label) {
  /* 集标签里的播出日期 → 'YYYY-MM-DD'；花絮类标签（发布会/抢鲜/速看版…）不是正片，
     返回 null；非法日期（2 月 30 日、13 月）也返回 null。 */
  const raw = String(label || '');
  if (!raw || TMDB_AIRDATE_EXTRA_RE.test(raw)) return null;
  const m = /(19|20)(\d{2})(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])/.exec(raw);
  if (!m) return null;
  const y = Number(m[1] + m[2]), mo = Number(m[3]), d = Number(m[4]);
  const dt = new Date(y, mo - 1, d);
  if (dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== d) return null;
  return y + '-' + m[3] + '-' + m[4];
}
function tmdbAirMapOfSeason(sea) {
  /* 季详情 → 播出日期 → 集号表；同一天多集时该日期记 null（定不了唯一集号），
     无播出日期的集跳过。纯函数，供单测与 tmdbSeasonAirMap 共用。 */
  const map = new Map();
  const eps = (sea && sea.episodes) || [];
  const counts = new Map();
  for (const ep of eps) if (ep && ep.air_date) counts.set(ep.air_date, (counts.get(ep.air_date) || 0) + 1);
  for (const ep of eps) {
    if (!ep || !ep.air_date) continue;
    map.set(ep.air_date, counts.get(ep.air_date) === 1 ? Number(ep.episode_number) : null);
  }
  return map;
}
async function tmdbSeasonAirMap(tvId, season) {
  const key = tvId + ':' + season;
  const hit = tmdbAirdateCache.get(key);
  if (hit && Date.now() - hit.at < TMDB_AIRDATE_TTL_MS) return hit.map;
  let map = new Map();
  try {
    const sea = await tmdbGet('/tv/' + tvId + '/season/' + season, { language: 'zh-CN' });
    map = tmdbAirMapOfSeason(sea);
  } catch (e) { if (e.status !== 404) throw e; }
  if (tmdbAirdateCache.size > TMDB_AIRDATE_CACHE_MAX) tmdbAirdateCache.clear();
  tmdbAirdateCache.set(key, { at: Date.now(), map });
  return map;
}
async function tmdbEpisodeByAirDate(tvId, season, date) {
  if (!tvId || !season || !/^\d{4}-\d{2}-\d{2}$/.test(date || '')) return null;
  const map = await tmdbSeasonAirMap(tvId, season);
  const n = map.get(date);
  return Number.isFinite(n) && n > 0 ? n : null;
}
function tmdbSeriesTitle(value) {
  const v = String(value || '');
  /* 连续剧“剧名第X季/部/篇/期/章：副标题”：副标题会污染搜索词，TMDB 搜不到。
     只取标记之前的剧名作为兜底查询（仅 TV；电影的“第X部”不适用）。 */
  let m = /^(.*?)\s*第\s*(?:[0-9]+|[一二三四五六七八九十]+)\s*[季期部篇章]/.exec(v);
  if (m) { const s = tmdbNormTitle(tmdbStripQuality(m[1])); if (s) return s; }
  /* “X之Y”形：取之之前的剧名，并剥掉其尾部数字（如“超级飞侠19之…”→“超级飞侠”，
     “超级飞侠之奇芯宝藏2”→“超级飞侠”）。 */
  m = /^(.*?)之/.exec(v);
  if (m) {
    const s = tmdbNormTitle(tmdbStripQuality(m[1]).replace(/\s*\d+\s*$/, ''));
    if (s) return s;
  }
  return '';
}
/* 已知译名鸿沟别名表：源站标题与 TMDB 中文名完全不同时搭桥（只覆盖已核实的几组）。
   顺序重要：先判“真人版”再判通用（海贼王真人版 → ONE PIECE，普通海贼王 → 航海王）。
   反向也列一条：源站写“航海王”而 TMDB 电影写“海贼王”（如红发歌姬 900667）。 */
const TMDB_TITLE_ALIASES = [
  { test: t => t.includes('海贼王') && t.includes('真人版'), alt: 'ONE PIECE' },
  { test: t => t.includes('海贼王'), alt: '航海王' },
  { test: t => t.includes('航海王'), alt: '海贼王' },
  { test: t => t.includes('恐龙战队'), alt: '超凡战队' },
  { test: t => t.includes('恐龙战队'), alt: 'Power Rangers' },
];
function tmdbStripTrailingYear(value) {
  /* 剥掉标题尾部粘着的年份（如“惩戒2025”→“惩戒”）；没剥掉或剥完为空返回 ''。 */
  const raw = clean(value || '');
  const s = raw.replace(/\s*(?:19|20)\d{2}\s*$/, '');
  return s && s !== raw ? s : '';
}
function tmdbSearchQueries(vod, type) {
  const out = [];
  const push = (q, base) => { if (q && !out.some(x => x.q === q)) out.push({ q, base }); };
  const base = tmdbBaseTitle(vod.vod_name);
  if (base) push(base, base);
  const full = clean(vod.vod_name);
  if (full && full !== base) push(full, base);
  /* 尾部年份剥离（原查询保留在前：1994 是“艺术学院1994”片名本身，剥离不能替代原查询） */
  const stripped = tmdbStripTrailingYear(vod.vod_name);
  if (stripped) { const sb = tmdbBaseTitle(stripped); if (sb && sb !== base) push(sb, sb); }
  if (type === 'tv') {
    const series = tmdbSeriesTitle(vod.vod_name);
    if (series && series !== base) push(series, series);
  }
  /* 别名桥（译名鸿沟）：查询用原文（带空格，如 ONE PIECE），打分才用归一化——
     归一化会把空格去掉，TMDB 搜“onepiece”搜不到“ONE PIECE”。 */
  for (const a of TMDB_TITLE_ALIASES) {
    if (a.test(vod.vod_name)) { const ab = tmdbNormTitle(a.alt); if (ab) push(clean(a.alt), ab); }
  }
  /* sub 桥：源站 sub 字段常带真英文名（如 Super Wings），中文搜不到时用它。
     sub 常是多段并列（用“ / ”分隔），每段各是一路查询；查询用原文，打分才归一化。 */
  const sub = clean(vod.vod_sub || '');
  if (sub) {
    for (const part of sub.split(/\s*\/\s*/)) {
      const p = clean(part);
      if (!p) continue;
      const pb = tmdbNormTitle(p);
      if (pb && pb !== base) push(p, pb);
    }
  }
  /* “X之Y2”形：去掉尾部数字后整段也是一个查询（如“超级飞侠之奇芯宝藏2”→“超级飞侠之奇芯宝藏”，
     正确条目 334896 是独立的分系列条目，不是主系列的第 2 季）。 */
  if (clean(vod.vod_name).includes('之')) {
    const zp = clean(vod.vod_name).replace(/\s*\d+\s*(?:ova)?\s*$/, '');
    if (zp && zp !== clean(vod.vod_name)) { const zb = tmdbBaseTitle(zp); if (zb && zb !== base) push(zp, zb); }
  }
  return out;
}
async function tmdbSearchCandidates(vod, type) {
  const queries = tmdbSearchQueries(vod, type);
  const endpoint = type === 'movie' ? '/search/movie' : '/search/tv';
  const out = new Map();
  const collect = (data, base) => {
    for (const item of (data.results || [])) {
      const names = [item.title, item.name, item.original_title, item.original_name].filter(Boolean);
      let score = 0;
      for (const n of names) score = Math.max(score, tmdbTitleScore(base, tmdbBaseTitle(n)));
      if (score < TMDB_SCORE_EDGE_LOW) continue;
      const old = out.get(item.id);
      if (!old || score > old.score) out.set(item.id, { item, score, edge: score < TMDB_SCORE_THRESHOLD });
    }
  };
  const runQuery = async (query, base, first) => {
    const cacheKey = type + '|' + query;
    let data;
    if (tmdbSearchCache.has(cacheKey)) data = tmdbSearchCache.get(cacheKey);
    else {
      const params = { query, language: 'zh-CN', include_adult: 'false' };
      data = await tmdbGet(endpoint, params);
      if (tmdbSearchCache.size > 300) tmdbSearchCache.clear();
      tmdbSearchCache.set(cacheKey, data);
    }
    collect(data, base);
    /* 首路查询结果满 20 且总数更多时翻第 2 页（正确条目可能在第 2 页，
       如“追击”362997 在第 2 页第 18 位）。第 2 页也进缓存，同一标题反复匹配不再重拉。 */
    if (first && data.total_results > 20 && (data.results || []).length >= 20) {
      const cacheKey2 = cacheKey + '|p2';
      let data2;
      if (tmdbSearchCache.has(cacheKey2)) data2 = tmdbSearchCache.get(cacheKey2);
      else {
        data2 = await tmdbGet(endpoint, { query, language: 'zh-CN', include_adult: 'false', page: 2 });
        if (tmdbSearchCache.size > 300) tmdbSearchCache.clear();
        tmdbSearchCache.set(cacheKey2, data2);
      }
      collect(data2, base);
    }
  };
  /* 跑完所有查询后再截断：以前首路满 8 即 break，会跳过后面的兜底查询。 */
  for (let i = 0; i < queries.length; i++) await runQuery(queries[i].q, queries[i].base, i === 0);
  /* 全标题 0 结果时按冒号/间隔号截断重试（如“书虫侦探：命运之冠”→“书虫侦探”） */
  if (out.size === 0) {
    const short = clean(vod.vod_name).split(/[:：·・]/)[0].trim();
    if (short && short.length >= 2 && tmdbNormTitle(short) !== tmdbBaseTitle(vod.vod_name)) {
      await runQuery(short, tmdbBaseTitle(short), false);
    }
  }
  /* 完结篇/最终章是分部标记：去掉它再试（如“玉响完结篇”→“玉响”才能找到 342126） */
  if (out.size === 0) {
    const series = tmdbSeriesTitle(vod.vod_name);
    const s2 = series.replace(/(完结篇|最终章|最终话)\s*$/, '');
    if (s2 && s2 !== series && s2.length >= 2) await runQuery(s2, tmdbBaseTitle(s2), false);
  }
  /* 尾部“在+地点”是副标题的一部分：去掉它再试（如“犯罪现场清理员在意大利”→“犯罪现场清理员”） */
  if (out.size === 0) {
    const s3 = clean(vod.vod_name).replace(/在[^：·]{2,6}\s*$/, '');
    if (s3 && s3 !== clean(vod.vod_name) && s3.length >= 2) await runQuery(s3, tmdbBaseTitle(s3), false);
  }
  /* 候选按分、年份、热度排，取前 12：同名候选太多时（如“复仇者”十几个 1.0 分），
     年份对得上的（如 1996 年版 1123062）不能因为热度低被截掉。 */
  const year = tmdbSourceYear(vod);
  const candYear = item => tmdbYearOf(item.release_date || item.first_air_date);
  const candDiff = item => { const y = candYear(item); return (year && y) ? Math.abs(year - y) : 999; };
  return [...out.values()].sort((a, b) => b.score - a.score || candDiff(a.item) - candDiff(b.item) ||
    (Number(b.item.popularity || 0) - Number(a.item.popularity || 0))).slice(0, 12);
}
async function tmdbAutoMatch(vod) {
  const type = tmdbSourceType(vod);
  const result = await tmdbAutoMatchType(vod, type);
  if (result && result.score >= 1) return result;
  /* 跨类型兜底：一端无匹配、或匹配分不是满分时试另一端；另一端要比分高出 0.1 才抢走
     （同名系列靠小分差不能抢走正确的电影，如海贼王女 0.862 抢不走红发歌姬 0.8）。 */
  const other = type === 'movie' ? 'tv' : 'movie';
  const alt = await tmdbAutoMatchType(vod, other);
  if (!alt) return result;
  if (!result) return alt;
  /* 另一端要比分高出一个档次才抢走：同名系列（如海贼王女 0.862）不能靠小分差抢走正确的电影（红发歌姬 0.8） */
  return alt.score > result.score + TMDB_CROSS_TYPE_MARGIN ? alt : result;
}
async function tmdbAutoMatchType(vod, type) {
  /* 季号按当前查的类型算，不按源站类型（跨类型兜底时源站是电影、查 TV 也要用标题里的季号） */
  const season = type === 'tv' ? tmdbSeasonOf(vod.vod_name) : 0;
  const year = tmdbSourceYear(vod);
  const candidates = await tmdbSearchCandidates(vod, type);
  const viable = [];    // 通过全部检查的候选
  let yearWeak = null;  // 仅年份不合、标题分 1.0 的候选（重映年/源站年份错时兜底）
  let yearWeakCount = 0;
  const noteYearWeak = (item, s, ssn) => {
    if (s !== 1) return;
    yearWeakCount++;
    if (yearWeakCount === 1) yearWeak = { item, score: s, season: ssn };
  };
  for (const { item, score, edge } of candidates) {
    const firstYear = tmdbYearOf(type === 'movie' ? item.release_date : item.first_air_date);
    let expectedYear = firstYear;
    /* 按季分条目：候选标题自带“第X季”（如 315857“中国新声代 第六季”只有 S6），
       用它自己的季号参与匹配，而不是一律按源站季号查 404。 */
    let checkSeason = season;
    if (type === 'tv') {
      const candSeason = tmdbTitleSeason(item.name || item.title || '');
      if (candSeason != null) checkSeason = candSeason;
      if (checkSeason > 0) {
        /* 季存在性检查：第 N 季（N>=1）在条目里不存在就直接跳过该候选，
           不再像以前那样把 404 当成年份未知放行（空壳条目就是这么赢的）。
           季号为 0（标题里没写季）时不查，沿用首播年兜底。 */
        expectedYear = await tmdbSeasonYear(item.id, checkSeason);
        if (expectedYear === null) continue;
      }
      /* 空壳拦截：第 1 季候选只有 1 季 1 集且无任何播出年时跳过（232317 就是这么赢的） */
      if (checkSeason === 1) {
        const d = await tmdbSeriesDetails(item.id);
        if (tmdbIsStubDetails(d)) continue;
      }
      if (year && expectedYear && Math.abs(year - expectedYear) > 1) {
        /* 季年份对不上：再看源站年份落不落在整部剧的播出跨度里。
           源站年份经常写错（入库年/最近更新年），只认单季年份会把对的条目筛掉
           （如 超飞 S2 源站 2022，71026 S2 是 2017）。 */
        const span = await tmdbSeriesSpan(item.id);
        if (!span || year < span.min || year > span.max) { noteYearWeak(item, score, checkSeason); continue; }
      } else if (year && !expectedYear) {
        /* 该季没有播出年（或条目没有首播年）：同样用整部剧的跨度兜底，
           而不是像以前那样直接放行（123880 超级飞侠大百科 S2 无播出年就是这么赢的）。 */
        const span = await tmdbSeriesSpan(item.id);
        if (span && (year < span.min || year > span.max)) { noteYearWeak(item, score, checkSeason); continue; }
        if (!span && firstYear && year < firstYear - 1) continue;
      }
    } else if (firstYear && year && Math.abs(year - firstYear) > 1) {
      /* 电影年份放宽：标题分 1.0 且唯一时才放行（如火烧岛 2022 源站年是重映年，实为 1991 年版） */
      noteYearWeak(item, score, 0);
      continue;
    }
    const diff = year && expectedYear ? Math.abs(year - expectedYear) : 999;
    viable.push({ item, score, edge: !!edge, diff, season: checkSeason,
      hasDate: firstYear > 0 || expectedYear > 0 });
  }
  const sortPool = arr => arr.sort((a, b) => {
    /* 分差 0.05 以内算平手，让年份更近的赢（如数码宝贝 36199 与 36200 分差 0.013，
       36199 年份对得上就该赢；分差大时仍以分数为准） */
    if (Math.abs(a.score - b.score) > 0.05) return b.score - a.score;
    return a.diff - b.diff;
  });
  const toResult = best => ({ tmdbId: Number(best.item.id), mediaType: type, season: best.season,
    title: clean(best.item.title || best.item.name || best.item.original_title || best.item.original_name),
    year: tmdbYearOf(type === 'movie' ? best.item.release_date : best.item.first_air_date), score: best.score });
  /* 二段阈值：[0.65, 0.72) 的边缘候选仅在唯一可用时放行（降阈值只会放更多错的）；
     多个边缘候选时，年份明显更近的那一个（diff 严格更小）也可以放行
     （如玉响四部都是 0.7 分，只有第一部 342126 是 2015 年、diff 0）。 */
  const solid = viable.filter(v => !v.edge);
  let pool = [];
  if (solid.length) pool = solid;
  else if (viable.length === 1) pool = viable;
  else if (viable.length > 1) {
    const ranked = sortPool([...viable]);
    if (ranked[0].diff < ranked[1].diff) pool = [ranked[0]];
    else if (tmdbHasSeasonMarker(vod.vod_name)) {
      /* 年份分不出时，用候选标题里的“第X部”号对源站季号，且只认唯一匹配 */
      const srcSeason = tmdbSeasonOf(vod.vod_name);
      const partMatch = ranked.filter(v =>
        tmdbTitleSeason(clean(v.item.title || v.item.name || '')) === srcSeason);
      if (partMatch.length === 1) pool = [partMatch[0]];
    }
  }
  if (pool.length) {
    const best = sortPool(pool)[0];
    /* 无年份的候选让路给有年份的弱候选：没日期的条目（如 School Town）没有任何年份证据，
       而弱候选是标题分 1.0 且年份只差 2 年的已知条目（如艺术学院 954905）。 */
    if (!best.hasDate && yearWeak && yearWeakCount === 1) {
      const w = yearWeak;
      return { tmdbId: Number(w.item.id), mediaType: type, season: w.season,
        title: clean(w.item.title || w.item.name || w.item.original_title || w.item.original_name),
        year: tmdbYearOf(type === 'movie' ? w.item.release_date : w.item.first_air_date), score: w.score };
    }
    return toResult(best);
  }
  /* 年份弱候选：标题分 1.0、仅年份不合、且只有一个时放行；有两个以上说明有歧义，不放 */
  if (yearWeak && yearWeakCount === 1) {
    const w = yearWeak;
    return { tmdbId: Number(w.item.id), mediaType: type, season: w.season,
      title: clean(w.item.title || w.item.name || w.item.original_title || w.item.original_name),
      year: tmdbYearOf(type === 'movie' ? w.item.release_date : w.item.first_air_date), score: w.score };
  }
  return null;
}
async function tmdbManualMatch(vod, id, mediaType, seasonOverride) {
  const n = Number(String(id || '').replace(/[^0-9]/g, ''));
  if (!n) throw Object.assign(new Error('TMDB ID 必须是正整数'), { status: 400 });
  const preferred = mediaType === 'movie' || mediaType === 'tv' ? mediaType : tmdbSourceType(vod);
  const types = mediaType ? [preferred] : [preferred, preferred === 'movie' ? 'tv' : 'movie'];
  let lastErr = null, chosen = null, details = null;
  for (const type of types) {
    try {
      details = await tmdbGet('/' + type + '/' + n, { language: 'zh-CN' });
      chosen = type; break;
    } catch (e) { lastErr = e; if (e.status !== 404) throw e; }
  }
  if (!chosen) throw Object.assign(new Error('TMDB ID 不存在，或类型不匹配'), { status: 404 });
  let season = chosen === 'tv' ? tmdbSourceSeason(vod) : 0;
  if (seasonOverride != null) {
    /* 手动指定季号：标题里没有第X季、或标题的季号与实际不符时用。
       顺带校验该季在条目里真实存在，防止再出现指到空壳条目/不存在的季。 */
    season = Number(seasonOverride);
    if (!Number.isInteger(season) || season < 0 || season > 100) throw Object.assign(new Error('季号须为 0-100 的整数'), { status: 400 });
    if (chosen === 'tv' && !(details.seasons || []).some(s => Number(s.season_number) === season))
      throw Object.assign(new Error('该 TMDB 条目没有第 ' + season + ' 季'), { status: 400 });
  }
  /* 电影不存季号：以前传 season=5 会原样存进 tmdb_matches.season */
  if (chosen === 'movie') season = 0;
  return { tmdbId: n, mediaType: chosen, season,
    title: clean(details.title || details.name || details.original_title || details.original_name),
    year: tmdbYearOf(chosen === 'movie' ? details.release_date : details.first_air_date), score: 1 };
}
function saveTmdbMatch(vod, match, source) {
  const id = Number(vod.vod_id);
  const rec = { tmdbId: Number(match.tmdbId), mediaType: match.mediaType,
    season: Number(match.season) || 0, source: source || 'auto', title: clean(match.title || ''),
    year: Number(match.year) || 0, matchedAt: Date.now() };
  if (db) db.prepare(`INSERT INTO tmdb_matches(vod_id,tmdb_id,media_type,season,source,title,year,matched_at)
    VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(vod_id) DO UPDATE SET tmdb_id=excluded.tmdb_id,
    media_type=excluded.media_type, season=excluded.season, source=excluded.source,
    title=excluded.title, year=excluded.year, matched_at=excluded.matched_at`)
    .run(id, rec.tmdbId, rec.mediaType, rec.season, rec.source, rec.title, rec.year, rec.matchedAt);
  setTmdbMapEntry(id, rec);
  return rec;
}
async function tmdbMatchVod(vod, opts = {}) {
  if (!TMDB_ENABLED) throw Object.assign(new Error('TMDB 聚合匹配未开启'), { status: 400 });
  if (!TMDB_KEY) throw Object.assign(new Error('请先填写 TMDB API Key'), { status: 400 });
  const id = Number(vod.vod_id);
  const existing = tmdbMap.get(id);
  if (existing && !opts.force) return existing;
  /* 同一作品正在后台匹配时，等它结束再决定：避免两个 force 并发各起一个 job、后写者胜。
     等完重查一遍在途状态——先醒来的那个起了新 job，后醒来的等它，而不是自己再起一个。 */
  while (tmdbInFlight.has(id)) {
    try { await tmdbInFlight.get(id); } catch {}
    if (!opts.force) return tmdbMap.get(id) || null;
  }
  const job = (async () => {
    const match = opts.manualId
      ? await tmdbManualMatch(vod, opts.manualId, opts.manualType, opts.season)
      : (opts.precomputed || await tmdbAutoMatch(vod));
    if (!match) { if (!opts.manualId) tmdbMarkFailed(id, '未匹配到可靠的 TMDB 条目'); return null; }
    tmdbClearFailed(id);
    return saveTmdbMatch(vod, match, opts.manualId ? 'manual' : 'auto');
  })();
  tmdbInFlight.set(id, job);
  try { return await job; }
  finally { if (tmdbInFlight.get(id) === job) tmdbInFlight.delete(id); }
}
function startTmdbFull(reset = false) {
  if (!TMDB_ENABLED) throw Object.assign(new Error('TMDB 聚合匹配未开启'), { status: 400 });
  if (!TMDB_KEY) throw Object.assign(new Error('请先填写 TMDB API Key'), { status: 400 });
  if (tmdbFull.running) return false;
  if (tmdbFull.done && !reset) return false;
  if (reset) {
    tmdbFull.cursor = null; tmdbFull.done = false; tmdbFull.error = '';
    metaSet('tmdb_full_done', '0'); metaSet('tmdb_full_cursor', '');
  }
  tmdbFull.started = true;
  metaSet('tmdb_full_started', '1');
  runTmdbFull().catch(e => { console.error('[tmdb] full failed:', e.message); });
  return true;
}
function stopTmdbFull() { tmdbFull.stopRequested = true; }
async function runTmdbFull() {
  if (tmdbFull.running) return;
  tmdbFull.running = true; tmdbFull.stopRequested = false;
  tmdbFull.startedAt = new Date().toISOString(); tmdbFull.finishedAt = null;
  tmdbFull.processed = 0; tmdbFull.matched = 0; tmdbFull.failed = 0; tmdbFull.skipped = 0; tmdbFull.error = '';
  tmdbFull.total = tmdbEligibleCount();
  console.log('[tmdb] full scan start: eligible=' + tmdbFull.total);
  try {
    while (TMDB_ENABLED && !tmdbFull.stopRequested) {
      const args = [];
      let where = 'WHERE type_id_1 ' + tmdbTypeSql();
      if (tmdbFull.cursor) {
        where += ' AND (first_seen_at < ? OR (first_seen_at = ? AND vod_id < ?))';
        args.push(tmdbFull.cursor.firstSeen, tmdbFull.cursor.firstSeen, tmdbFull.cursor.vodId);
      }
      const rows = db.prepare(`SELECT vod_id, first_seen_at, json FROM items ${where}
        ORDER BY first_seen_at DESC, vod_id DESC LIMIT 20`).all(...args);
      if (!rows.length) break;
      for (const row of rows) {
        if (!TMDB_ENABLED || tmdbFull.stopRequested) break;
        const vod = rowToVod(row);
        tmdbFull.current = clean(vod.vod_name);
        tmdbFull.processed++;
        let didApi = false;
        try {
          if (tmdbMap.has(Number(row.vod_id))) { tmdbFull.skipped++; tmdbClearFailed(row.vod_id); }
          else if (await tmdbMatchVod(vod)) { tmdbFull.matched++; tmdbClearFailed(row.vod_id); didApi = true; }
          else { tmdbFull.failed++; didApi = true; }
        } catch (e) {
          tmdbFull.failed++;
          tmdbFull.error = e.message;
          /* 异常（限流/网络）不写进失败表：失败表只记“确实没匹配上”，否则一次限流就污染口径 */
          if (e.status === 401) tmdbFull.stopRequested = true;
          console.error('[tmdb] match failed #' + row.vod_id + ':', e.message);
          didApi = true;
        }
        const cursor = { firstSeen: Number(row.first_seen_at) || 0, vodId: Number(row.vod_id) };
        tmdbFull.cursor = cursor;
        metaSet('tmdb_full_cursor', JSON.stringify(cursor));
        /* 只对真正调了 TMDB 的行 sleep：已匹配的行跳过不睡，否则 8.8 万行全量要 7.8 小时 */
        if (didApi) await tmdbSleep(TMDB_DELAY_MS);
      }
    }
    if (!tmdbFull.stopRequested && TMDB_ENABLED) {
      tmdbFull.done = true;
      metaSet('tmdb_full_done', '1');
      console.log('[tmdb] full scan done: processed=' + tmdbFull.processed + ' matched=' + tmdbFull.matched + ' failed=' + tmdbFull.failed);
    } else {
      console.log('[tmdb] full scan paused: processed=' + tmdbFull.processed);
    }
  } catch (e) {
    tmdbFull.error = e.message;
    console.error('[tmdb] full scan error:', e.message);
  } finally {
    tmdbFull.running = false; tmdbFull.stopRequested = false; tmdbFull.current = '';
    tmdbFull.finishedAt = new Date().toISOString();
  }
}
function scheduleTmdbIncremental() {
  if (!TMDB_ENABLED || !TMDB_KEY) return;
  clearTimeout(tmdbIncTimer);
  tmdbIncTimer = setTimeout(() => { runTmdbIncremental().catch(e => console.error('[tmdb] incremental failed:', e.message)); }, 1500);
  if (tmdbIncTimer.unref) tmdbIncTimer.unref();
}
async function runTmdbIncremental() {
  if (!TMDB_ENABLED || !TMDB_KEY || tmdbInc.running) return;
  tmdbInc.running = true; tmdbInc.stopRequested = false;
  tmdbInc.processed = 0; tmdbInc.matched = 0; tmdbInc.failed = 0; tmdbInc.error = '';
  tmdbInc.lastRunAt = new Date().toISOString();
  let cursor = tmdbIncCursor();
  if (!cursor) { cursor = { firstSeen: Date.now(), vodId: 0 }; setTmdbIncCursor(cursor); }
  console.log('[tmdb] incremental start from ' + cursor.firstSeen);
  try {
    while (TMDB_ENABLED && !tmdbInc.stopRequested) {
      const rows = db.prepare(`SELECT vod_id, first_seen_at, json FROM items
        WHERE type_id_1 ${tmdbTypeSql()}
          AND (first_seen_at > ? OR (first_seen_at = ? AND vod_id > ?))
        ORDER BY first_seen_at ASC, vod_id ASC LIMIT 50`)
        .all(cursor.firstSeen, cursor.firstSeen, cursor.vodId);
      if (!rows.length) break;
      for (const row of rows) {
        if (!TMDB_ENABLED || tmdbInc.stopRequested) break;
        const vod = rowToVod(row);
        /* 已匹配的行不调 TMDB：全量 1.0.10 已修成只对调了 API 的行 sleep，增量这里照抄 */
        const didApi = !tmdbMap.has(Number(row.vod_id));
        try {
          if (tmdbMap.has(Number(row.vod_id))) { tmdbInc.processed++; tmdbClearFailed(row.vod_id); }
          else if (await tmdbMatchVod(vod)) { tmdbInc.matched++; tmdbInc.processed++; tmdbClearFailed(row.vod_id); }
          else { tmdbInc.failed++; tmdbInc.processed++; }
        } catch (e) {
          tmdbInc.failed++; tmdbInc.processed++; tmdbInc.error = e.message;
          /* 异常（限流/网络）不写进失败表：失败表只记“确实没匹配上” */
          if (e.status === 401) tmdbInc.stopRequested = true;
          console.error('[tmdb] incremental match failed #' + row.vod_id + ':', e.message);
        }
        cursor = { firstSeen: Number(row.first_seen_at) || 0, vodId: Number(row.vod_id) };
        setTmdbIncCursor(cursor);
        if (didApi) await tmdbSleep(TMDB_DELAY_MS);
      }
    }
    console.log('[tmdb] incremental done: processed=' + tmdbInc.processed + ' matched=' + tmdbInc.matched + ' failed=' + tmdbInc.failed);
  } catch (e) {
    tmdbInc.error = e.message;
    console.error('[tmdb] incremental error:', e.message);
  } finally { tmdbInc.running = false; tmdbInc.stopRequested = false; }
}
async function runTmdbRetryFailed() {
  if (!db || !TMDB_ENABLED || !TMDB_KEY || tmdbRetry.running) return;
  tmdbRetry.running = true; tmdbRetry.stopRequested = false;
  tmdbRetry.processed = 0; tmdbRetry.matched = 0; tmdbRetry.failed = 0;
  tmdbRetry.error = ''; tmdbRetry.startedAt = new Date().toISOString(); tmdbRetry.finishedAt = null;
  /* 开始时先把失败列表快照下来，只跑一遍：以前是每轮重查 tmdb_failed，
     匹配不上的条目一直留在表里，下一轮又被选出来，永远跑不完。 */
  const ids = db.prepare(`SELECT f.vod_id FROM tmdb_failed f JOIN items i ON i.vod_id=f.vod_id
    ORDER BY f.updated_at ASC`).all().map(r => Number(r.vod_id));
  tmdbRetry.total = ids.length;
  console.log('[tmdb] retry failed start: total=' + tmdbRetry.total);
  try {
    for (const vodId of ids) {
      if (!TMDB_ENABLED || tmdbRetry.stopRequested) break;
      const row = db.prepare('SELECT json, first_seen_at FROM items WHERE vod_id=?').get(vodId);
      if (!row) { tmdbClearFailed(vodId); continue; }
      const vod = rowToVod({ json: row.json, first_seen_at: row.first_seen_at });
      tmdbRetry.current = clean(vod.vod_name);
      tmdbRetry.processed++;
      try {
        if (tmdbMap.has(vodId)) { tmdbClearFailed(vodId); continue; }
        const match = await tmdbMatchVod(vod);
        if (match) { tmdbRetry.matched++; tmdbClearFailed(vodId); }
        else tmdbRetry.failed++;
      } catch (e) {
        tmdbRetry.failed++; tmdbRetry.error = e.message;
        /* 异常（限流/网络）不写进失败表：失败表只记“确实没匹配上” */
        if (e.status === 401) tmdbRetry.stopRequested = true;
        console.error('[tmdb] retry failed #' + vodId + ':', e.message);
      }
      await tmdbSleep(TMDB_DELAY_MS);
    }
    console.log('[tmdb] retry failed done: processed=' + tmdbRetry.processed + ' matched=' + tmdbRetry.matched);
  } catch (e) {
    tmdbRetry.error = e.message;
    console.error('[tmdb] retry failed error:', e.message);
  } finally {
    tmdbRetry.running = false; tmdbRetry.stopRequested = false; tmdbRetry.current = '';
    tmdbRetry.finishedAt = new Date().toISOString();
  }
}
async function setTmdbEnabled(enabled, key) {
  if (enabled) {
    if (key) await tmdbSaveKey(key);
    if (!TMDB_KEY) throw Object.assign(new Error('请先填写 TMDB API Key'), { status: 400 });
    await tmdbValidateKey(TMDB_KEY);
    TMDB_ENABLED = true;
    metaSet('tmdb_enabled', '1');
    if (!tmdbIncCursor()) setTmdbIncCursor({ firstSeen: Date.now(), vodId: 0 });
    if (!tmdbFull.started && !tmdbFull.done) startTmdbFull(false);
    scheduleTmdbIncremental();
  } else {
    TMDB_ENABLED = false;
    metaSet('tmdb_enabled', '0');
    tmdbFull.stopRequested = true;
    tmdbInc.stopRequested = true;
  }
  return tmdbStatus();
}
/* metadata: local DB first, live fallback (library still syncing / unknown id) */
async function vodById(id) {
  const local = localVod(id);
  if (local) return local;
  const data = await czzy({ ac: 'videolist', ids: String(id) }, 300000, { timeout: 10000, attempts: 2 });
  const vod = data.list.find(v => String(v.vod_id) === String(id));
  if (!vod) throw Object.assign(new Error('not found'), { status: 404 });
  return vod;
}
/* 起播用：PLAY_CACHE_MIN 分钟内复用刚抓到的详情；源站抖动时退回旧缓存 */
async function vodDetailForPlay(id) {
  const row = db ? db.prepare('SELECT json, fetched_at FROM detail_cache WHERE vod_id=?').get(Number(id)) : null;
  if (row && Date.now() - row.fetched_at < PLAY_CACHE_MIN * 60000) return JSON.parse(row.json);
  try { return await vodDetailById(id, true); }
  catch (e) {
    if (row && e.status !== 404) {
      console.warn('[playinfo] 源站请求失败，使用旧缓存 #' + id + ':', e.message);
      return JSON.parse(row.json);
    }
    throw e;
  }
}
/* full detail incl. play URLs: on-demand fetch + TTL cache; force = always live */
async function vodDetailById(id, force = false, maxAgeMin = DETAIL_CACHE_MIN) {
  if (db && !force && maxAgeMin > 0) {
    const row = db.prepare('SELECT json, fetched_at FROM detail_cache WHERE vod_id=?').get(Number(id));
    if (row && Date.now() - row.fetched_at < maxAgeMin * 60000) return JSON.parse(row.json);
  }
  const data = await czzy({ ac: 'videolist', ids: String(id) }, 0, { timeout: 10000, attempts: 2 });
  const vod = data.list.find(v => String(v.vod_id) === String(id));
  if (!vod) throw Object.assign(new Error('not found'), { status: 404 });
  if (db) db.prepare('INSERT INTO detail_cache(vod_id,json,fetched_at) VALUES(?,?,?) ON CONFLICT(vod_id) DO UPDATE SET json=excluded.json, fetched_at=excluded.fetched_at')
    .run(Number(id), JSON.stringify(vod), Date.now());
  return vod;
}
/* fetch a window [start, start+limit) from a paged (20/page) czzy query
   (live fallback). Pages are fetched in parallel with a short timeout:
   sequential fetching made Limit=99 home queries take 5 page-latencies
   back to back and blow past player timeouts while sync was running. */
async function windowOf(fields, start, limit) {
  const pageSize = 20;
  const firstPage = Math.floor(start / pageSize) + 1;
  const pagesNeeded = Math.min(10, Math.ceil((start % pageSize + limit) / pageSize));
  const datas = await Promise.all(Array.from({ length: pagesNeeded }, (_, i) =>
    czzy({ ...fields, pg: firstPage + i }, 300000, { timeout: 10000, attempts: 2 })));
  const all = datas.flatMap(d => d.list);
  return { list: all.slice(start % pageSize, start % pageSize + limit), total: Number(datas[0].total || all.length) };
}

/* ---------------- incremental sync ---------------- */
const syncState = { running: false, startedAt: null, lastFinishedAt: null, lastStats: null, timer: null };
/* 今日统计（服务器本地日期，即北京时间当天）：
   今日新增 = 当天同步新入库的条目数；今日同步 = 当天同步新增+更新的条目数。
   按日累计写进 meta（sync_day_YYYY-MM-DD），重启不丢；全量同步的 first_seen 走源站
   vod_time_add，库里按 first_seen_at 查不到当日新增时，累计值仍然准。 */
function todayKey(d) { const t = d || new Date(); return t.getFullYear() + '-' + String(t.getMonth() + 1).padStart(2, '0') + '-' + String(t.getDate()).padStart(2, '0'); }
function todaySyncStats() {
  let added = 0, updated = 0;
  if (db) {
    const raw = metaGet('sync_day_' + todayKey());
    if (raw) { try { const s = JSON.parse(raw); added = Number(s.added) || 0; updated = Number(s.updated) || 0; } catch {} }
    else { // 本版之前没写累计时，回退查 first_seen_at 落在今天的条数
      const start = new Date(); start.setHours(0, 0, 0, 0);
      added = Number(db.prepare('SELECT COUNT(*) c FROM items WHERE first_seen_at>=?').get(start.getTime()).c) || 0;
    }
  }
  return { date: todayKey(), added, updated, synced: added + updated };
}
function recordTodaySync(total) {
  if (!db || !total) return;
  const key = 'sync_day_' + todayKey(); let s = { added: 0, updated: 0, runs: 0 }, existed = false;
  try { const raw = metaGet(key); if (raw) { s = JSON.parse(raw); existed = true; } } catch {}
  if (!existed) { // 当天第一次记录：先用库里 first_seen_at 落在今天的条数打底（覆盖本版上线前今天已同步的），再只加更新数，避免本轮新增被重复算
    const start = new Date(); start.setHours(0, 0, 0, 0);
    s.added = Number(db.prepare('SELECT COUNT(*) c FROM items WHERE first_seen_at>=?').get(start.getTime()).c) || 0;
    s.updated = (Number(s.updated) || 0) + (Number(total.updated) || 0);
  } else {
    s.added = (Number(s.added) || 0) + (Number(total.added) || 0);
    s.updated = (Number(s.updated) || 0) + (Number(total.updated) || 0);
  }
  s.runs = (Number(s.runs) || 0) + 1;
  metaSet(key, JSON.stringify(s));
  for (let i = 7; i <= 30; i++) metaDel('sync_day_' + todayKey(new Date(Date.now() - i * 86400000))); // 只留最近 7 天
}
function upsertPage(list, firstSeenMode, scanLibType) {
  // firstSeenMode: 'source' (full sync: first_seen = vod_time_add) | 'now' (incremental new items)
  const stats = { added: 0, updated: 0, unchanged: 0, skipped: 0 };
  const sel = db.prepare('SELECT vod_time, json, play_hash FROM items WHERE vod_id=?');
  const ins = db.prepare(`INSERT INTO items(vod_id,type_id,type_id_1,name,sub,year,vod_time,vod_time_add,first_seen_at,json,score,play_hash)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`);
  const upd = db.prepare(`UPDATE items SET type_id=?,type_id_1=?,name=?,sub=?,year=?,vod_time=?,vod_time_add=?,json=?,score=?,play_hash=? WHERE vod_id=?`);
  const seenIns = scanLibType ? db.prepare('INSERT OR IGNORE INTO full_seen(lib_type,vod_id) VALUES(?,?)') : null;
  const delDetail = db.prepare('DELETE FROM detail_cache WHERE vod_id=?');
  db.exec('BEGIN');
  try {
    for (const v of list) {
      const id = Number(v.vod_id); if (!id) continue;
      /* 2026-12-26 用户决定屏蔽粤语：同步时跳过 vod_lang 含粤语的条目，不入库；
         存量已从库里清掉，跳过可保证下次同步不再加回来。 */
      if (String(v.vod_lang || '').includes('粤语')) { stats.skipped++; continue; }
      const parent = parentTypeOf(v);
      const year = Number(String(v.vod_year || '').slice(0, 4)) || null;
      const score = Number(v.vod_score) || null;
      const json = JSON.stringify(trimVod(v));
      const playHash = playHashOf(v);
      if (seenIns) seenIns.run(scanLibType, id);
      const old = sel.get(id);
      if (!old) {
        const firstSeen = firstSeenMode === 'source' && Number(v.vod_time_add) > 0
          ? Number(v.vod_time_add) * 1000 : Date.now();
        ins.run(id, Number(v.type_id) || null, parent, clean(v.vod_name), clean(v.vod_sub), year,
          String(v.vod_time || ''), Number(v.vod_time_add) || null, firstSeen, json, score, playHash);
        stats.added++;
      } else if (old.vod_time !== String(v.vod_time || '') || old.json !== json || (old.play_hash || '') !== playHash) {
        upd.run(Number(v.type_id) || null, parent, clean(v.vod_name), clean(v.vod_sub), year,
          String(v.vod_time || ''), Number(v.vod_time_add) || null, json, score, playHash, id);
        delDetail.run(id); // 元数据或播放地址可能变化，失效缓存
        stats.updated++;
      } else stats.unchanged++;
    }
    db.exec('COMMIT');
    countCache.clear();
    libraryCoverCache.clear();
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  return stats;
}
const addStats = (a, b) => { a.added += b.added; a.updated += b.updated; a.unchanged += b.unchanged; a.skipped = (a.skipped || 0) + (b.skipped || 0); a.pages = (a.pages || 0) + (b.pages || 0); return a; };

function deleteMissingForLib(libType) {
  /* 扫描期间刚更新的条目会跳到第 1 页（已扫过的位置）而没被 seen，
     跳过 vod_time 晚于本轮扫描开始的，避免误删除连带清收藏/进度/匹配。 */
  const startedAt = metaGet('full_scan_started_' + libType) || '';
  const gone = db.prepare(`SELECT vod_id FROM items WHERE type_id_1=?
    AND (? = '' OR vod_time IS NULL OR vod_time < ?)
    AND NOT EXISTS (SELECT 1 FROM full_seen s WHERE s.lib_type=? AND s.vod_id=items.vod_id)`).all(libType, startedAt, startedAt, libType)
    .map(r => Number(r.vod_id));
  if (!gone.length) return 0;
  const delItem = db.prepare('DELETE FROM items WHERE vod_id=?');
  const delDetail = db.prepare('DELETE FROM detail_cache WHERE vod_id=?');
  const delMatch = db.prepare('DELETE FROM tmdb_matches WHERE vod_id=?');
  const delFailed = db.prepare('DELETE FROM tmdb_failed WHERE vod_id=?');
  const delUd = db.prepare('DELETE FROM userdata WHERE item_id=? OR item_id=? OR item_id LIKE ?');
  db.exec('BEGIN');
  try {
    for (const id of gone) {
      delItem.run(id); delDetail.run(id); delMatch.run(id); delFailed.run(id);
      delUd.run('czzy-vod-' + id, 'czzy-season-' + id, 'czzy-ep-' + id + '-%');
      deleteTmdbMapEntry(id);
    }
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  const goneSet = new Set(gone);
  for (const key of [...userData.keys()]) {
    const itemId = key.slice(key.indexOf('|') + 1);
    const m = /^czzy-(?:vod|season|ep)-(\d+)/.exec(itemId);
    if (m && goneSet.has(Number(m[1]))) userData.delete(key);
  }
  countCache.clear(); libraryCoverCache.clear();
  return gone.length;
}

async function syncLibFull(lib) {
  const stats = { added: 0, updated: 0, unchanged: 0, pages: 0, deleted: 0 };
  let page = Math.max(1, Number(metaGet('full_next_page_' + lib.type) || 1));
  let pagecount = Number(metaGet('full_pagecount_' + lib.type) || 0) || Infinity;
  const wasActive = metaGet('full_scan_active_' + lib.type) === '1';
  // 新的一轮全量从第 1 页开始清空“本轮见过”集合；从旧版检查点续跑时无法补齐前面的 seen，跳过本次删除对账。
  if (page === 1) metaDel('full_gap_' + lib.type);
  let reconcile = (page === 1 || wasActive) && metaGet('full_gap_' + lib.type) !== '1';
  if (page === 1) {
    db.prepare('DELETE FROM full_seen WHERE lib_type=?').run(lib.type);
    const d = new Date(), pad = n => String(n).padStart(2, '0');
    metaSet('full_scan_started_' + lib.type,
      `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`);
  }
  metaSet('full_scan_active_' + lib.type, '1');
  const t0 = Date.now();
  let sawData = false, emptySeen = false;
  console.log(`[sync] full ${lib.name} (t=${lib.type}) from page ${page}${pagecount !== Infinity ? '/' + pagecount : ''}`);
  while (page <= pagecount) {
    const batch = [];
    for (let i = 0; i < SYNC_CONCURRENCY && page + i <= pagecount; i++) batch.push(page + i);
    const datas = await Promise.all(batch.map(pg => czzy({ ac: 'videolist', t: lib.type, pg }, 0)));
    /* 页数范围内返回空页视为源站异常：不推进检查点，下轮重抓；
       连续 3 轮仍为空才跳过，并放弃本轮删除对账。 */
    const gap = datas.findIndex((d, i) => !d.list.length && batch[i] <= Number(d.pagecount || 0));
    if (gap >= 0) {
      const tries = Number(metaGet('full_empty_tries_' + lib.type) || 0) + 1;
      metaSet('full_empty_tries_' + lib.type, tries);
      if (tries < 3) throw new Error(`第 ${batch[gap]} 页返回空列表，下轮重试`);
      metaSet('full_gap_' + lib.type, '1');
      reconcile = false;
    }
    metaDel('full_empty_tries_' + lib.type);
    for (const data of datas) {
      pagecount = Number(data.pagecount || pagecount);
      if (data.list.length) sawData = true; else emptySeen = true;
      addStats(stats, upsertPage(data.list, 'source', reconcile ? lib.type : null));
      stats.pages++;
    }
    page += batch.length;
    await new Promise(r => setImmediate(r)); // never starve request handling between batches
    metaSet('full_next_page_' + lib.type, page);
    metaSet('full_pagecount_' + lib.type, pagecount);
    if (stats.pages % 100 < SYNC_CONCURRENCY)
      console.log(`[sync] full ${lib.name} page ${Math.min(page - 1, pagecount)}/${pagecount} added=${stats.added} updated=${stats.updated} ${Math.round((Date.now() - t0) / 1000)}s`);
    if (gap < 0 && datas.some(d => !d.list.length)) break;
  }
  const finished = page > pagecount || (emptySeen && pagecount === Infinity);
  if (finished && reconcile && sawData) {
    stats.deleted = deleteMissingForLib(lib.type);
    if (stats.deleted) console.log(`[sync] full ${lib.name} reconciled deletions: ${stats.deleted}`);
  }
  if (finished) {
    metaSet('full_done_' + lib.type, '1');
    metaSet('full_next_page_' + lib.type, 1);
    metaSet('full_scan_active_' + lib.type, '0');
    db.prepare('DELETE FROM full_seen WHERE lib_type=?').run(lib.type);
    const wm = db.prepare('SELECT MAX(vod_time) w FROM items WHERE type_id_1=?').get(lib.type).w;
    if (wm) metaSet('watermark_' + lib.type, wm);
    // 全量扫描结束后清掉旧的增量续跑状态
    metaDel('inc_resume_page_' + lib.type); metaDel('inc_resume_cutoff_' + lib.type); metaDel('inc_resume_max_' + lib.type);
  }
  console.log(`[sync] full ${lib.name} ${finished ? 'done' : 'paused'}: pages=${stats.pages} added=${stats.added} updated=${stats.updated} deleted=${stats.deleted} total=${libCount(lib.type)} ${Math.round((Date.now() - t0) / 1000)}s`);
  return stats;
}
async function syncLibIncremental(lib) {
  const stats = { added: 0, updated: 0, unchanged: 0, pages: 0 };
  const watermark = metaGet('watermark_' + lib.type) || '';
  const resumePage = Number(metaGet('inc_resume_page_' + lib.type) || 0);
  // 超页数上限时保存续跑页码/截止时间/本轮见过的最新 vod_time，下一轮从断点继续，水位线只在追平后推进。
  const baseCutoff = watermark ? Date.parse(watermark.replace(' ', 'T')) - SYNC_OVERLAP_MIN * 60000 : 0;
  const cutoffMs = resumePage > 0 ? Number(metaGet('inc_resume_cutoff_' + lib.type) || 0) : baseCutoff;
  let maxSeen = metaGet('inc_resume_max_' + lib.type) || watermark;
  let pg = resumePage > 0 ? resumePage : 1;
  let fetched = 0, hitCap = false;
  while (fetched < SYNC_MAX_PAGES) {
    const data = await czzy({ ac: 'videolist', t: lib.type, pg }, 0);
    if (!data.list.length) break;
    addStats(stats, upsertPage(data.list, 'now'));
    stats.pages++; fetched++;
    for (const v of data.list) if (String(v.vod_time || '') > maxSeen) maxSeen = String(v.vod_time);
    const oldest = data.list[data.list.length - 1].vod_time;
    const oldestMs = Date.parse(String(oldest).replace(' ', 'T'));
    const pageCount = Number(data.pagecount || 1);
    if ((cutoffMs && oldestMs <= cutoffMs) || pg >= pageCount) break;
    if (fetched >= SYNC_MAX_PAGES) { hitCap = true; break; }
    pg++;
  }
  if (hitCap) {
    metaSet('inc_resume_page_' + lib.type, pg + 1);
    metaSet('inc_resume_cutoff_' + lib.type, cutoffMs);
    metaSet('inc_resume_max_' + lib.type, maxSeen || watermark);
    console.log(`[sync] incremental ${lib.name} hit SYNC_MAX_PAGES=${SYNC_MAX_PAGES}, resume page ${pg + 1} next round`);
  } else {
    if (maxSeen) metaSet('watermark_' + lib.type, maxSeen);
    metaDel('inc_resume_page_' + lib.type); metaDel('inc_resume_cutoff_' + lib.type); metaDel('inc_resume_max_' + lib.type);
    console.log(`[sync] incremental ${lib.name}: pages=${stats.pages} added=${stats.added} updated=${stats.updated} watermark=${maxSeen}`);
  }
  return stats;
}
async function runSync(reason) {
  if (!db || syncState.running) return syncState.lastStats;
  syncState.running = true; syncState.startedAt = new Date().toISOString();
  const t0 = Date.now();
  const total = { reason, added: 0, updated: 0, unchanged: 0, pages: 0, libraries: {} };
  const errors = [];
  try {
    const fullDue = SYNC_FULL_INTERVAL_HOURS > 0 &&
      Date.now() - Number(metaGet('last_full_at') || 0) > SYNC_FULL_INTERVAL_HOURS * 3600000;
    for (const lib of SYNC_LIBS) {
      try {
        const s = (!libComplete(lib.type) || fullDue || metaGet('full_scan_active_' + lib.type) === '1')
          ? await syncLibFull(lib) : await syncLibIncremental(lib);
        total.libraries[lib.name] = s; addStats(total, s);
      } catch (e) {
        console.error(`[sync] ${lib.name} failed:`, e.message, '(checkpoints kept)');
        errors.push(lib.name + '：' + e.message);
      }
    }
    if (errors.length) total.error = errors.join('；');
    if (fullDue || SYNC_LIBS.every(l => libComplete(l.type)) && !metaGet('last_full_at'))
      metaSet('last_full_at', Date.now());
    total.durationSec = Math.round((Date.now() - t0) / 1000);
    if (errors.length < SYNC_LIBS.length) metaSet('last_sync_at', new Date().toISOString());
    metaSet('last_sync_stats', JSON.stringify(total));
    recordTodaySync(total);
    syncState.lastStats = total; syncState.lastFinishedAt = new Date().toISOString();
    console.log(`[sync] ${reason} done: pages=${total.pages} added=${total.added} updated=${total.updated} skipped=${total.skipped || 0} ${total.durationSec}s`);
  } catch (e) {
    console.error('[sync] failed:', e && e.stack ? e.stack : e.message, '(checkpoints kept; will resume next round)');
    total.error = e.message; syncState.lastStats = total;
  } finally {
    syncState.running = false; scheduleTmdbIncremental();
    try {
      db.prepare('DELETE FROM detail_cache WHERE fetched_at<?').run(Date.now() - 7 * 86400000);
      db.prepare('DELETE FROM sessions WHERE expires_at<=?').run(Date.now());
    } catch (e) { console.error('[db] 清理过期数据失败:', e.message); }
  }
  return total;
}
function syncStatus() {
  const libraries = {};
  for (const lib of LIBRARIES) libraries[lib.name] = {
    type: lib.type, count: libCount(lib.type), fullSyncDone: libComplete(lib.type),
    nextPage: Number(metaGet('full_next_page_' + lib.type) || 1),
    pagecount: Number(metaGet('full_pagecount_' + lib.type) || 0) || null,
    watermark: metaGet('watermark_' + lib.type),
  };
  let lastStats = syncState.lastStats;
  if (!lastStats && metaGet('last_sync_stats')) { try { lastStats = JSON.parse(metaGet('last_sync_stats')); } catch {} }
  return { dbEnabled: !!db, running: syncState.running, startedAt: syncState.startedAt,
    lastSyncAt: metaGet('last_sync_at'), lastFinishedAt: syncState.lastFinishedAt,
    intervalMin: SYNC_INTERVAL_MIN, overlapMin: SYNC_OVERLAP_MIN, maxPagesPerLibrary: SYNC_MAX_PAGES,
    totalItems: db ? Number(db.prepare('SELECT COUNT(*) c FROM items').get().c) : 0,
    today: todaySyncStats(),
    libraries, lastStats };
}

/* local queries */
function orderClause(sortBy, sortOrder) {
  const raw = String(sortBy || '').split(',')[0].trim().toLowerCase().replace(/[^a-z]/g, '');
  const order = /^asc/i.test(String(sortOrder || '')) ? 'ASC' : 'DESC';
  switch (raw) {
    case 'sortname': case 'name': return `name COLLATE NOCASE ${order}, vod_id ${order}`;
    case 'datecreated': return `first_seen_at ${order}, vod_id ${order}`;
    case 'communityrating': case 'score': return `COALESCE(score, 0) ${order}, vod_id DESC`;
    case 'productionyear': case 'year': return `COALESCE(year, 0) ${order}, vod_id DESC`;
    case 'premieredate': case 'datemodified': return `vod_time ${order}, vod_id DESC`;
    case 'random': return 'RANDOM()';
    default: return 'vod_time DESC, vod_id DESC';
  }
}
function queryLocal({ libType, genreType, search, year, types, filters = [], uid, start, limit, sortBy, sortOrder }) {
  const where = [], args = [];
  if (libType) { where.push('i.type_id_1=?'); args.push(libType); }
  if (genreType) { where.push('i.type_id=?'); args.push(genreType); }
  if (search) {
    const term = String(search).trim();
    /* 空格/标点分词后逐词 AND，「速度 与激情」「碟形世界:魔法的色彩」也能搜到 */
    const tokens = term.split(/[\s:：·・\-—_\/\\|，。,.!?！？'"'""''()（）\[\]【】]+/).filter(Boolean);
    const words = tokens.length ? tokens : [term];
    if (ftsEnabled && words.length === 1 && Array.from(words[0]).length >= 3) {
      where.push('i.vod_id IN (SELECT rowid FROM items_fts WHERE items_fts MATCH ?)');
      args.push('"' + words[0].replace(/"/g, '""') + '"');
    } else {
      for (const w of words) {
        where.push('(i.name LIKE ? ESCAPE \'\\\' OR i.sub LIKE ? ESCAPE \'\\\')');
        const like = '%' + w.replace(/[%_\\]/g, '\\$&') + '%'; args.push(like, like);
      }
    }
  }
  if (year) { where.push('i.year=?'); args.push(Number(year)); }
  const wantMovie = types && types.length === 1 && types[0] === 'Movie';
  const wantSeries = types && types.length === 1 && types[0] === 'Series';
  if (wantMovie) {
    if (MOVIE_TYPES.size) { where.push('i.type_id_1 IN (' + [...MOVIE_TYPES].map(() => '?').join(',') + ')'); args.push(...MOVIE_TYPES); }
    else where.push('i.type_id_1=1');
  }
  if (wantSeries) {
    if (MOVIE_TYPES.size) { where.push('i.type_id_1 NOT IN (' + [...MOVIE_TYPES].map(() => '?').join(',') + ')'); args.push(...MOVIE_TYPES); }
    else where.push('i.type_id_1<>1');
  }
  /* Emby 的 Filters 之前被完全忽略，导致“我的收藏”直接返回全库。
     先按当前用户的 userdata 建 vod_id 集合，再把过滤条件下推到 SQL。 */
  const wanted = new Set(filters || []);
  let include = null;
  const addInclude = (set) => {
    if (!include) include = new Set(set);
    else for (const id of [...include]) if (!set.has(id)) include.delete(id);
  };
  if (wanted.has('IsFavorite')) addInclude(userFlagVodIds(uid, 'IsFavorite'));
  if (wanted.has('IsPlayed')) addInclude(userFlagVodIds(uid, 'Played'));
  if (wanted.has('IsResumable')) addInclude(userFlagVodIds(uid, 'IsResumable'));
  if (wanted.has('IsPlayed') && wanted.has('IsUnplayed')) return { list: [], total: 0 };
  if (include && include.size === 0) return { list: [], total: 0 };
  if (include) {
    const ids = [...include];
    where.push('i.vod_id IN (' + ids.map(() => '?').join(',') + ')');
    args.push(...ids);
  }
  if (wanted.has('IsUnplayed')) {
    const played = userFlagVodIds(uid, 'Played');
    if (played.size) {
      const ids = [...played];
      where.push('i.vod_id NOT IN (' + ids.map(() => '?').join(',') + ')');
      args.push(...ids);
    }
  }
  /* 画质屏蔽：已探测且等效宽度低于阈值的条目不进入播放器列表；未探测（quality 里没有行）
     与读不到分辨率（width=0）的暂时保留；手动放出来的（keep=1）也不屏蔽。 */
  const minW = qualityMinWidth();
  if (minW > 0) {
    where.push('i.vod_id NOT IN (SELECT vod_id FROM quality WHERE width > 0 AND eff_width < ? AND keep=0)');
    args.push(minW);
  }
  const clause = where.length ? 'WHERE ' + where.join(' AND ') : '';
  if (!tmdbTvIndex.size) {
    const plain = clause.replace(/\bi\./g, '');
    const rows = db.prepare(`SELECT json, first_seen_at FROM items ${plain} ORDER BY ${orderClause(sortBy, sortOrder)} LIMIT ? OFFSET ?`).all(...args, limit, start);
    return { list: rows.map(rowToVod), total: localCount(plain, args) };
  }
  /* 先按查询命中的候选集合并同库同 TMDB 的多季，再分页，TotalRecordCount 也按合并后的
     组数统计；否则一页里多季被合并后数量变少、总数仍是原始行数，翻页会重复或空页。
     分组键包含 type_id_1：同一部剧若同时出现在不同库，各库仍保留自己的条目和父目录。 */
  const filtered = `SELECT i.vod_id,
      CASE WHEN m.media_type='tv' AND m.tmdb_id IS NOT NULL
        THEN 'tv:' || COALESCE(i.type_id_1, 0) || ':' || m.tmdb_id
        ELSE 'vod:' || i.vod_id END AS merge_key,
      CASE WHEN m.media_type='tv' AND m.tmdb_id IS NOT NULL
        THEN CASE WHEN COALESCE(m.season, 0) > 0 THEN m.season ELSE 1 END
        ELSE 0 END AS merge_season
    FROM items i LEFT JOIN tmdb_matches m ON m.vod_id=i.vod_id ${clause}`;
  const totalKey = 'merged:' + clause + JSON.stringify(args);
  let total = countCache.get(totalKey);
  if (total === undefined) {
    total = Number(db.prepare(`WITH filtered AS (${filtered}) SELECT COUNT(DISTINCT merge_key) c FROM filtered`).get(...args).c) || 0;
    if (countCache.size > 500) countCache.clear();
    countCache.set(totalKey, total);
  }
  const rows = db.prepare(`WITH filtered AS (${filtered}),
    ranked AS (
      SELECT vod_id, ROW_NUMBER() OVER (PARTITION BY merge_key ORDER BY merge_season ASC, vod_id ASC) rn
      FROM filtered
    )
    SELECT json, first_seen_at FROM items
    WHERE vod_id IN (SELECT vod_id FROM ranked WHERE rn=1)
    ORDER BY ${orderClause(sortBy, sortOrder)} LIMIT ? OFFSET ?`).all(...args, limit, start);
  return { list: rows.map(rowToVod), total };
}
function latestLocal(libType, limit) {
  const minW = qualityMinWidth();
  const qf = minW > 0 ? ' AND vod_id NOT IN (SELECT vod_id FROM quality WHERE width > 0 AND eff_width < ? AND keep=0)' : '';
  const qa = minW > 0 ? [minW] : [];
  const rows = libType
    ? db.prepare('SELECT json, first_seen_at FROM items WHERE type_id_1=?' + qf + ' ORDER BY first_seen_at DESC, vod_time_add DESC LIMIT ?').all(libType, ...qa, limit)
    : db.prepare('SELECT json, first_seen_at FROM items WHERE 1=1' + qf + ' ORDER BY first_seen_at DESC, vod_time_add DESC LIMIT ?').all(...qa, limit);
  return rows.map(rowToVod);
}
const allLibsComplete = () => !!db && SYNC_LIBS.every(l => libComplete(l.type));
const totalCount = () => db ? localCount('') : 0;
const genreCount = type => db ? localCount('WHERE type_id=?', [type]) : 0;
/* Serve from the local DB as soon as it holds rows for the scope, even
   while the first full sync is still running: partial local data beats
   live source queries, which under sync load took tens of seconds and
   timed players out (Rex home: Recursive Limit=99 with no ParentId).
   Live fallback remains only for scopes with nothing synced yet. */
function localReadyFor({ libType, genreType }) {
  if (!db) return false;
  if (genreType) return libComplete((LIBRARIES.find(l => (SUBGENRES[l.type] || []).some(([t]) => t === genreType)) || {}).type) || genreCount(genreType) > 0;
  if (libType) return libComplete(libType) || libCount(libType) > 0;
  return allLibsComplete() || totalCount() > 0;
}

/* ---------------- Emby item mapping ----------------
   Stable ids: czzy-lib-<type> / czzy-vod-<vod_id> /
   czzy-season-<vod_id> / czzy-ep-<vod_id>-<index> / czzy-genre-<type> */
const userData = new Map(); // "userId|itemId" -> {Played, IsFavorite, PlaybackPositionTicks, PlayCount}
if (db) for (const r of db.prepare('SELECT user_id, item_id, json FROM userdata').all()) {
  try { userData.set(r.user_id + '|' + r.item_id, JSON.parse(r.json)); } catch {}
}
function saveUserData(uid, id) {
  if (db) db.prepare('INSERT INTO userdata(user_id,item_id,json) VALUES(?,?,?) ON CONFLICT(user_id,item_id) DO UPDATE SET json=excluded.json')
    .run(uid, id, JSON.stringify(userData.get(uid + '|' + id) || {}));
}
function userFlagVodIds(uid, flag) {
  const out = new Set();
  if (!uid) return out;
  const prefix = uid + '|';
  for (const [key, d] of userData) {
    if (!key.startsWith(prefix) || !d) continue;
    const hit = flag === 'IsResumable'
      ? Number(d.PlaybackPositionTicks || 0) > 0 && !d.Played
      : !!d[flag];
    if (!hit) continue;
    const id = key.slice(prefix.length);
    let m = /^czzy-vod-(\d+)$/.exec(id);
    if (m) { out.add(Number(m[1])); continue; }
    m = /^czzy-ep-(\d+)-\d+$/.exec(id);
    if (m) { out.add(Number(m[1])); continue; }
    m = /^czzy-season-(\d+)$/.exec(id);
    if (m) out.add(Number(m[1]));
  }
  return out;
}
function ud(id, uid) {
  const d = userData.get((uid || 'legacy') + '|' + id) || {};
  const runtime = Number(d.RunTimeTicks || 0);
  const pos = Number(d.PlaybackPositionTicks || 0);
  const result = { PlaybackPositionTicks: pos, PlayCount: d.PlayCount || 0,
    IsFavorite: !!d.IsFavorite, Played: !!d.Played, LastPlayedDate: d.LastPlayedDate || null };
  if (runtime > 0 && pos > 0 && !d.Played) result.PlayedPercentage = Math.min(99.9, Math.round(pos * 1000 / runtime) / 10);
  return result;
}
function storedRuntime(uid, id) {
  const n = Number((userData.get((uid || 'legacy') + '|' + id) || {}).RunTimeTicks || 0);
  return n > 0 ? n : undefined;
}

/* ---------------- playback progress (继续观看) ----------------
   以前 /Sessions/Playing* 直接吞掉请求不落库，Resume 又固定返回空，
   所以所有播放器都看不到“继续观看”。这里把上报的位置/时长落进
   userdata，Resume / NextUp 再按最近观看时间倒序吐回来。
   剧集上报同时镜像到 Series，剧集卡片也能显示进度。 */
const playSessionItem = new Map(); // PlaySessionId -> { itemId, at }
function recordPlayReport(uid, body, kind) {
  const np = (body && body.NowPlayingItem) || {};
  const psid = String((body && body.PlaySessionId) || '');
  const rawId = String((body && body.ItemId) || np.Id || '');
  const pos = Number((body && body.PositionTicks != null) ? body.PositionTicks
    : ((body && body.PlayState || {}).PositionTicks || 0)) || 0;
  const runtime = Number(np.RunTimeTicks || (body && body.RunTimeTicks) || 0) || 0;
  if (psid && rawId) {
    playSessionItem.set(psid, { itemId: rawId, at: Date.now() });
    if (playSessionItem.size > 200) for (const [k, v] of playSessionItem) if (Date.now() - v.at > 6 * 3600000) playSessionItem.delete(k);
  }
  let id = rawId || ((playSessionItem.get(psid) || {}).itemId || '');
  if (id.startsWith('czzy-season-')) id = 'czzy-vod-' + id.slice('czzy-season-'.length);
  if (!/^(czzy-(vod|season)-\d+|czzy-ep-\d+-\d+)$/.test(id)) return false;
  const key = uid + '|' + id;
  const d = { ...(userData.get(key) || {}) };
  const now = new Date().toISOString();
  d.LastPlayedDate = now; d.LastPlayedAt = Date.now();
  if (runtime > 0) d.RunTimeTicks = runtime;
  if (kind === 'stop') {
    if (pos > 0 && runtime > 0 && pos >= runtime * 0.9) {
      d.Played = true; d.PlaybackPositionTicks = 0;
      d.PlayCount = Number(d.PlayCount || 0) + 1;
    } else {
      d.PlaybackPositionTicks = pos > 0 ? pos : 0;
      d.Played = false;
    }
    if (psid) playSessionItem.delete(psid);
  } else if (pos > 0) {
    d.PlaybackPositionTicks = pos;
    d.Played = false;
  }
  userData.set(key, d); saveUserData(uid, id);
  console.log('[play]', kind, id, pos + (runtime ? '/' + runtime : ''));
  const ep = /^czzy-ep-(\d+)-\d+$/.exec(id);
  if (ep) {
    const seriesId = 'czzy-vod-' + ep[1];
    const skey = uid + '|' + seriesId;
    const sd = { ...(userData.get(skey) || {}) };
    sd.Played = false;
    sd.PlaybackPositionTicks = d.Played ? 0 : (Number(d.PlaybackPositionTicks || 0) || 0);
    sd.LastPlayedDate = now; sd.LastPlayedAt = Date.now();
    userData.set(skey, sd); saveUserData(uid, seriesId);
  }
  return true;
}

/* 按窗口解析条目：窗口里解析失败的 id 不占名额，往后补位再截断，
   否则继续观看/历史页会在有失效条目时少返回。 */
async function resolveWindow(entries, start, limit, uid) {
  const want = Math.max(0, start) + Math.max(1, limit);
  const items = [];
  for (let i = 0; i < entries.length && items.length < want; i += 50) {
    const got = await itemsByIds(entries.slice(i, i + 50).map(e => e.id), uid);
    items.push(...got);
  }
  return { items: items.slice(Math.max(0, start), want), total: entries.length };
}

async function resumeEntries(uid, start, limit) {
  const prefix = (uid || 'legacy') + '|';
  const episodes = new Map(); // vodId -> { id, at }
  const series = [];
  const movies = [];
  for (const [key, d] of userData) {
    if (!key.startsWith(prefix) || !d) continue;
    if (d.Played) continue;
    if (!Number(d.PlaybackPositionTicks || 0)) continue;
    const id = key.slice(prefix.length);
    const at = Number(d.LastPlayedAt || Date.parse(d.LastPlayedDate || '') || 0);
    let m = /^czzy-ep-(\d+)-\d+$/.exec(id);
    if (m) {
      const old = episodes.get(m[1]);
      if (!old || at > old.at) episodes.set(m[1], { id, at });
      continue;
    }
    m = /^czzy-vod-(\d+)$/.exec(id);
    if (!m) continue;
    const vod = db ? localVod(m[1]) : null;
    if (vod && !isMovie(vod)) series.push({ id, at, vodId: m[1] });
    else movies.push({ id, at });
  }
  const bySeries = [...episodes.entries()].map(([vodId, v]) => ({ id: v.id, at: v.at, vodId }));
  const seriesOnly = series.filter(s => !episodes.has(s.vodId));
  const merged = [...movies, ...bySeries, ...seriesOnly].sort((a, b) => b.at - a.at);
  return resolveWindow(merged, start, limit, uid);
}

/* Rex / Forward 聚合时按外部 ID 反查：AnyProviderIdEquals=tmdb.300451,imdb.tt46080257
   真实 Emby 会只返回命中的条目；以前我们忽略该参数，返回整库列表，
   Rex 在几十个结果里匹配不上就表现为“没有聚合到”。 */
/* 同一 TMDB tv 的多季在源站是多个 vod。聚合时合成一个 Series，
   /Shows/:id/Seasons 一次返回全部季，免得 Rex 逐季发几十个请求。
   兄弟季只在同一媒体库（type_id_1）内聚合，避免把连续剧库和动漫库里的同名条目混在一起。 */
function siblingSeasonVods(vodId) {
  const rec = tmdbMap.get(Number(vodId));
  if (!rec || rec.mediaType !== 'tv' || !rec.tmdbId) return null;
  const base = localVod(vodId);
  if (!base) return null;
  const parent = parentTypeOf(base);
  const bySeason = new Map();
  const ids = tmdbTvIndex.get(Number(rec.tmdbId)) || [];
  for (const id of ids) {
    const r = tmdbMap.get(Number(id));
    if (!r || r.mediaType !== 'tv' || Number(r.tmdbId) !== Number(rec.tmdbId)) continue;
    const vod = localVod(id);
    if (!vod || parentTypeOf(vod) !== parent) continue;
    /* 季号 0 是特别季：Number(0) || 1 会把特别季吞进第 1 季（路德维希圣诞特别集
       1.0.19 已指到第 0 季，季列表里仍只有 1、2 季）。只在季号缺失时回落到 1。 */
    const season = Number.isFinite(Number(r.season)) ? Number(r.season) : 1;
    const prev = bySeason.get(season);
    if (!prev || (epCount(vod) || 0) > (epCount(prev) || 0)) bySeason.set(season, vod);
  }
  if (!bySeason.size) return null;
  return [...bySeason.entries()].sort((a, b) => a[0] - b[0]).map(([, vod]) => vod);
}
const SEASON_SUFFIX_RE = /第[一二三四五六七八九十百零\d]+季$/;
function stripSeasonSuffix(name) {
  const raw = String(name || '');
  return raw.replace(SEASON_SUFFIX_RE, '').trim() || raw;
}
/* 系列代表：季号最小的正片季；只有特别季时才用特别季本身。
   siblings 按季号升序，第 0 季在最前，直接取 [0] 会把系列名变成特别集的标题。 */
function seriesRepVod(siblings, fallback) {
  if (!siblings || !siblings.length) return fallback;
  return siblings.find(v => tmdbSeasonFor(v) > 0) || siblings[0];
}
function seriesInfoForVod(vod) {
  const base = vod && typeof vod === 'object' ? vod : localVod(vod);
  const vodId = Number(base ? base.vod_id : vod);
  const siblings = Number.isFinite(vodId) ? siblingSeasonVods(vodId) : null;
  const rep = seriesRepVod(siblings, base || vod);
  const merged = !!(siblings && siblings.length > 1);
  const name = clean(rep && rep.vod_name);
  return {
    id: 'czzy-vod-' + (rep && rep.vod_id),
    name: merged ? stripSeasonSuffix(name) : name,
    siblings: siblings || [],
  };
}
function applyMergedSeriesMeta(item, siblings) {
  if (!siblings || siblings.length <= 1) return item;
  item.Name = stripSeasonSuffix(item.Name);
  item.ChildCount = siblings.length;
  item.RecursiveItemCount = siblings.reduce((n, v) => n + (epCount(v) || 0), 0) || undefined;
  return item;
}
/* 列表/搜索里同库同 TMDB 多季只出一条（queryLocal 已在分页前分组，这里补齐系列名/季数/总集数；
   非本地列表仍按当前条目去重，且保留查询命中的那个条目，避免年份/库筛选被第一季覆盖）。 */
function mergedVodItems(list, uid, opts = {}) {
  const seen = new Set();
  const items = [];
  for (const vod of list) {
    const mapped = tmdbMap.get(Number(vod.vod_id));
    const siblings = mapped && mapped.mediaType === 'tv' && mapped.tmdbId ? siblingSeasonVods(vod.vod_id) : null;
    if (siblings && siblings.length > 1) {
      const key = parentTypeOf(vod) + ':' + Number(mapped.tmdbId);
      if (seen.has(key)) continue;
      seen.add(key);
    }
    const rep = opts.canonical ? seriesRepVod(siblings, vod) : vod;
    items.push(applyMergedSeriesMeta(vodItem(rep, uid), siblings));
  }
  return items;
}
async function itemsByProviderIds(values, types, uid) {
  const vodIds = new Set();
  for (const raw of values) {
    const m = /^tmdb\.(\d+)$/i.exec(String(raw).trim());
    if (!m) continue;
    const tmdbId = Number(m[1]);
    if (db) for (const r of db.prepare('SELECT vod_id FROM tmdb_matches WHERE tmdb_id=?').all(tmdbId)) vodIds.add(Number(r.vod_id));
  }
  const items = [];
  const seenTv = new Set();
  for (const vodId of vodIds) {
    let vod = db ? localVod(vodId) : null;
    if (!vod) { try { vod = await vodById(vodId); } catch { continue; } }
    const mapped = tmdbMap.get(Number(vodId));
    if (mapped && mapped.mediaType === 'tv' && mapped.tmdbId) {
      const siblings = siblingSeasonVods(vodId);
      const rep = seriesRepVod(siblings, vod);
      const item = applyMergedSeriesMeta(vodItem(rep, uid), siblings);
      item.ProviderIds = { ...(item.ProviderIds || {}), Tmdb: String(mapped.tmdbId) };
      if (types.length && !types.includes(item.Type)) continue;
      const key = parentTypeOf(rep) + ':' + Number(mapped.tmdbId);
      if (seenTv.has(key)) continue;
      seenTv.add(key);
      items.push(item);
      continue;
    }
    const item = vodItem(vod, uid);
    if (mapped && mapped.tmdbId) item.ProviderIds = { ...(item.ProviderIds || {}), Tmdb: String(mapped.tmdbId) };
    if (types.length && !types.includes(item.Type)) continue;
    items.push(item);
  }
  return items;
}

/* 观看历史：Emby 的“已看”列表会带 IncludeItemTypes=Movie,Episode +
   Filters=IsPlayed + SortBy=DatePlayed。按 userdata 里的播放/标记时间倒序，
   电影和单集都还原成条目（剧集级历史由单集历史自然体现）。 */
async function historyItems(uid, wantEpisodes, wantMovies, start, limit) {
  const prefix = (uid || 'legacy') + '|';
  const picked = [];
  for (const [key, d] of userData) {
    if (!key.startsWith(prefix) || !d || !d.Played) continue;
    const id = key.slice(prefix.length);
    if (wantEpisodes && /^czzy-ep-\d+-\d+$/.test(id)) picked.push({ id, at: Number(d.LastPlayedAt || Date.parse(d.LastPlayedDate || '') || 0) });
    else if (wantMovies && /^czzy-vod-\d+$/.test(id)) {
      const vod = db ? localVod(id.slice('czzy-vod-'.length)) : null;
      if (vod && isMovie(vod)) picked.push({ id, at: Number(d.LastPlayedAt || Date.parse(d.LastPlayedDate || '') || 0) });
    }
  }
  picked.sort((a, b) => b.at - a.at);
  return resolveWindow(picked, start, limit, uid);
}

async function nextUpItems(uid, limit) {
  const prefix = (uid || 'legacy') + '|';
  const byVod = new Map();
  for (const [key, d] of userData) {
    if (!key.startsWith(prefix) || !d) continue;
    const m = /^czzy-ep-(\d+)-(\d+)$/.exec(key.slice(prefix.length));
    if (!m) continue;
    if (!Number(d.PlaybackPositionTicks || 0) && !d.Played) continue;
    const at = Number(d.LastPlayedAt || Date.parse(d.LastPlayedDate || '') || 0);
    const old = byVod.get(m[1]) || { playedIndex: -1, resumeIndex: -1, at: 0 };
    if (d.Played) old.playedIndex = Math.max(old.playedIndex, Number(m[2]));
    else if (Number(d.PlaybackPositionTicks || 0) > 0) old.resumeIndex = Math.max(old.resumeIndex, Number(m[2]));
    old.at = Math.max(old.at, at);
    byVod.set(m[1], old);
  }
  const items = [];
  const queue = [...byVod.entries()].sort((a, b) => b[1].at - a[1].at);
  for (let i = 0; i < queue.length && items.length < limit; i += 4) {
    const batch = await mapLimit(queue.slice(i, i + 4), 4, async ([vodId, info]) => {
      try {
        const vod = await vodDetailById(vodId, false, LIST_CACHE_MIN);
        const eps = await episodesWithAirNumbers(vod);
        const nextEp = eps[Math.max(info.playedIndex + 1, info.resumeIndex)];
        return nextEp ? episodeItem(vod, nextEp, uid, seriesInfoForVod(vod)) : null;
      } catch { return null; }
    });
    items.push(...batch.filter(Boolean));
  }
  return items.slice(0, limit);
}
function imageTags(vod) {
  return vod.vod_pic ? { Primary: crypto.createHash('md5').update(vod.vod_pic).digest('hex') } : {};
}
function baseItem(vod) {
  const year = Number(String(vod.vod_year || '').slice(0, 4)) || undefined;
  const score = Number(vod.vod_score);
  const genres = clean(vod.vod_class).split(/[,，/]/).map(s => s.trim()).filter(Boolean);
  const people = [];
  clean(vod.vod_actor).split(/[,，]/).map(s => s.trim()).filter(Boolean).slice(0, 20)
    .forEach(n => people.push({ Name: n, Type: 'Actor', Id: 'czzy-person-' + crypto.createHash('md5').update(n).digest('hex').slice(0, 12) }));
  clean(vod.vod_director).split(/[,，]/).map(s => s.trim()).filter(Boolean)
    .forEach(n => people.push({ Name: n, Type: 'Director', Id: 'czzy-person-' + crypto.createHash('md5').update(n).digest('hex').slice(0, 12) }));
  return {
    Name: clean(vod.vod_name), OriginalTitle: clean(vod.vod_sub) || undefined,
    ServerId: SERVER_ID, Overview: clean(vod.vod_content || vod.vod_blurb) || undefined,
    ProductionYear: year,
    PremiereDate: /^\d{4}-\d{2}-\d{2}/.test(vod.vod_pubdate || '') ? String(vod.vod_pubdate).slice(0, 10) + 'T00:00:00.0000000Z' : undefined,
    // DateCreated = when it entered our library (first_seen), like Emby入库时间
    DateCreated: vod._first_seen_at ? new Date(vod._first_seen_at).toISOString()
      : (vod.vod_time ? String(vod.vod_time).replace(' ', 'T') + '.0000000Z' : undefined),
    CommunityRating: score > 0 ? score : undefined,
    Genres: genres.length ? genres : undefined, People: people.length ? people : undefined,
    Studios: clean(vod.vod_area) ? [{ Name: clean(vod.vod_area) }] : undefined,
    ImageTags: imageTags(vod), BackdropImageTags: vod.vod_pic_slide ? [crypto.createHash('md5').update(vod.vod_pic_slide).digest('hex')] : [],
    ProviderIds: Number(vod.vod_douban_id) > 0 ? { Douban: String(vod.vod_douban_id) } : {},
    IsFolder: false, LocationType: 'FileSystem',
  };
}
function vodItem(vod, uid) {
  const movie = isMovie(vod);
  const parentType = parentTypeOf(vod);
  const id = 'czzy-vod-' + vod.vod_id;
  const count = movie ? undefined : epCount(vod);
  const item = {
    ...baseItem(vod), Id: id, Type: movie ? 'Movie' : 'Series', MediaType: 'Video',
    IsFolder: !movie, ParentId: 'czzy-lib-' + parentType,
    ChildCount: count, RecursiveItemCount: count,
    Status: movie ? undefined : (Number(vod.vod_isend) ? 'Ended' : 'Continuing'),
    UserData: ud(id, uid), RunTimeTicks: storedRuntime(uid, id),
  };
  if (TMDB_ENABLED) {
    const mapped = tmdbMap.get(Number(vod.vod_id));
    if (mapped && mapped.tmdbId) item.ProviderIds = { ...(item.ProviderIds || {}), Tmdb: String(mapped.tmdbId) };
  }
  return item;
}
function withTmdbId(item, vod) {
  const mapped = tmdbMap.get(Number(vod.vod_id));
  if (mapped && mapped.tmdbId) item.ProviderIds = { ...(item.ProviderIds || {}), Tmdb: String(mapped.tmdbId) };
  return item;
}
function tmdbSeasonFor(vod) {
  const mapped = tmdbMap.get(Number(vod.vod_id));
  /* 季号 0 是特别季（第 0 季），不再折成 1；未匹配/非 TV 仍默认 1。 */
  if (!mapped || mapped.mediaType !== 'tv') return 1;
  return Number(mapped.season || 0);
}
function seasonItem(vod, uid, series = null) {
  const id = 'czzy-season-' + vod.vod_id;
  const season = tmdbSeasonFor(vod);
  const seriesId = series && series.id ? series.id : 'czzy-vod-' + vod.vod_id;
  const seriesName = series && series.name ? series.name : clean(vod.vod_name);
  return withTmdbId({ ...baseItem(vod), Id: id, Name: '第 ' + season + ' 季', Type: 'Season', MediaType: 'Video', IsFolder: true,
    IndexNumber: season, ParentId: seriesId, SeriesId: seriesId,
    SeriesName: seriesName, ChildCount: epCount(vod), UserData: ud(id, uid) }, vod);
}
async function episodesWithAirNumbers(vod) {
  /* 综艺日期标签 → TMDB 集号：标签带播出日期、且该季播出日期唯一对应一集时，
     用 TMDB 集号覆盖顺序号；其余保持原样；任何一步失败都静默回落到原列表。
     集的 Id 仍按播放列表顺序编（czzy-ep-{vodId}-{index}），只改 Rex 看到的集号，
     不影响播放与“下一集”（那两处都按 index 取）。 */
  const eps = episodesOf(vod);
  try {
    const mapped = tmdbMap.get(Number(vod.vod_id));
    if (!mapped || mapped.mediaType !== 'tv' || !mapped.tmdbId) return eps;
    if (!eps.some(ep => tmdbDateOfLabel(ep.label))) return eps;
    const map = await tmdbSeasonAirMap(Number(mapped.tmdbId), tmdbSeasonFor(vod));
    return eps.map(ep => {
      const date = tmdbDateOfLabel(ep.label);
      if (!date) return ep;
      const n = map.get(date);
      return Number.isFinite(n) && n > 0 ? { ...ep, number: n } : ep;
    });
  } catch { return eps; }
}
function episodeItem(vod, ep, uid, series = null) {
  const id = 'czzy-ep-' + vod.vod_id + '-' + ep.index;
  const sources = mediaSources(id, ep);
  const season = tmdbSeasonFor(vod);
  const seriesId = series && series.id ? series.id : 'czzy-vod-' + vod.vod_id;
  const seriesName = series && series.name ? series.name : clean(vod.vod_name);
  const item = { ...baseItem(vod), Id: id, Name: ep.label, Type: 'Episode', MediaType: 'Video',
    IndexNumber: ep.number, ParentIndexNumber: season,
    ParentId: 'czzy-season-' + vod.vod_id, SeasonId: 'czzy-season-' + vod.vod_id, SeasonName: '第 ' + season + ' 季',
    SeriesId: seriesId, SeriesName: seriesName,
    SeriesPrimaryImageTag: imageTags(vod).Primary, UserData: ud(id, uid),
    RunTimeTicks: storedRuntime(uid, id) || (sources[0] && sources[0].RunTimeTicks) || undefined,
    /* Rex 在剧集详情页直接看 MediaSources 判断“有没有资源”，
       不像 SenPlayer 会再调 PlaybackInfo；这里提前带上播放源。 */
    Container: 'm3u8', Path: sources[0] ? sources[0].Path : undefined,
    MediaSources: sources, MediaStreams: sources[0] ? sources[0].MediaStreams : undefined };
  return withTmdbId(item, vod);
}
function libraryItem(lib, uid) {
  const cover = libraryCover(lib.type);
  const primary = cover.pic ? crypto.createHash('md5').update(cover.pic).digest('hex') : undefined;
  const backdrop = cover.slide ? crypto.createHash('md5').update(cover.slide).digest('hex') : undefined;
  return { Name: lib.name, ServerId: SERVER_ID, Id: 'czzy-lib-' + lib.type, Type: 'CollectionFolder',
    CollectionType: lib.collection, IsFolder: true,
    ImageTags: primary ? { Primary: primary } : {},
    BackdropImageTags: backdrop ? [backdrop] : [],
    ChildCount: db ? libCount(lib.type) : undefined,
    UserData: ud('czzy-lib-' + lib.type, uid) };
}
const queryResult = (items, total, start) => ({
  Items: items, TotalRecordCount: total != null ? total : items.length, StartIndex: start || 0,
});

/* ---------------- HTTP plumbing ---------------- */
function send(res, status, body, type) {
  if (body == null) { res.writeHead(status); return res.end(); }
  let buf = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  const headers = { 'Content-Type': type || 'application/json; charset=utf-8', Vary: 'Accept-Encoding' };
  if (buf.length > 1024 && /\bgzip\b/.test((res.req && res.req.headers['accept-encoding']) || '')) {
    buf = zlib.gzipSync(buf, { level: 4 });
    headers['Content-Encoding'] = 'gzip';
  }
  headers['Content-Length'] = buf.length;
  res.writeHead(status, headers);
  res.end(buf);
}
function isPrivateIp(ip) {
  const raw = String(ip || '').trim().toLowerCase();
  const v6 = raw.startsWith('[') && raw.endsWith(']') ? raw.slice(1, -1) : raw;
  if (net.isIPv4(v6)) {
    const p = v6.split('.').map(Number);
    if (p.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return true;
    if (p[0] === 0 || p[0] === 10 || p[0] === 127) return true;
    if (p[0] === 169 && p[1] === 254) return true;
    if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return true;
    if (p[0] === 192 && p[1] === 168) return true;
    if (p[0] === 100 && p[1] >= 64 && p[1] <= 127) return true;
    if (p[0] === 198 && (p[1] === 18 || p[1] === 19)) return true;
    if (p[0] >= 224) return true;
    return false;
  }
  if (!net.isIPv6(v6)) return true;
  if (v6 === '::' || v6 === '::1') return true;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(v6);
  if (mapped) return isPrivateIp(mapped[1]);
  const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(v6);
  if (mappedHex) {
    const hi = parseInt(mappedHex[1], 16), lo = parseInt(mappedHex[2], 16);
    return isPrivateIp([hi >> 8, hi & 255, lo >> 8, lo & 255].join('.'));
  }
  if (v6.startsWith('fc') || v6.startsWith('fd') || v6.startsWith('fe8') || v6.startsWith('fe9') ||
      v6.startsWith('fea') || v6.startsWith('feb') || v6.startsWith('ff')) return true;
  return false;
}
function pinnedRequest(u, addrs, timeoutMs) {
  // Node 22/24 的 net/tls 会用 lookup(..., { all: true }) 做 Happy Eyeballs；
  // 此时回调必须返回地址数组，返回 (err, ip, family) 会报 Invalid IP address: undefined。
  const list = (Array.isArray(addrs) ? addrs : [addrs])
    .filter(a => a && a.address).map(a => ({ address: a.address, family: a.family }));
  if (!list.length) return Promise.reject(new Error('图片域名无解析结果'));
  const first = list[0];
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, value) => { if (settled) return; settled = true; fn(value); };
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.request({
      protocol: u.protocol, hostname: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search, method: 'GET',
      headers: { 'User-Agent': UA, Referer: SITE_REFERER, Accept: 'image/avif,image/webp,image/*,*/*;q=0.8' },
      lookup: (hostname, opts, cb) => {
        if (opts && opts.all) return cb(null, list);
        return cb(null, first.address, first.family);
      },
      timeout: timeoutMs,
      servername: u.protocol === 'https:' ? u.hostname : undefined,
    }, res => {
      const status = Number(res.statusCode || 0);
      const headers = res.headers || {};
      if ([301, 302, 303, 307, 308].includes(status) || status !== 200) {
        res.resume();
        return finish(resolve, { status, headers, body: null });
      }
      const ctype = String(headers['content-type'] || '').toLowerCase();
      if (!ctype.startsWith('image/')) {
        res.resume();
        return finish(resolve, { status, headers, body: null });
      }
      const clen = Number(headers['content-length'] || 0);
      if (clen > IMAGE_MAX_BYTES) { res.destroy(); return finish(reject, new Error('图片超过大小上限')); }
      const chunks = []; let total = 0;
      res.on('data', c => {
        total += c.length;
        if (total > IMAGE_MAX_BYTES) { res.destroy(); finish(reject, new Error('图片超过大小上限')); return; }
        chunks.push(Buffer.from(c));
      });
      res.on('end', () => finish(resolve, { status, headers, body: Buffer.concat(chunks) }));
      res.on('error', err => finish(reject, err));
      res.on('aborted', () => finish(reject, new Error('图片传输中断')));
    });
    req.on('timeout', () => req.destroy(new Error('图片请求超时')));
    req.on('error', err => finish(reject, err));
    req.end();
  });
}
async function safeImageFetch(rawUrl) {
  let current = String(rawUrl || '').trim();
  if (current.startsWith('//')) current = 'https:' + current;
  for (let redirects = 0; redirects <= 3; redirects++) {
    let u;
    try { u = new URL(current); } catch { throw new Error('图片地址无效'); }
    if (!/^https?:$/.test(u.protocol)) throw new Error('图片地址协议不允许');
    if (u.username || u.password) throw new Error('图片地址不允许携带认证信息');
    if (u.port && u.port !== '80' && u.port !== '443') throw new Error('图片地址端口不允许');
    const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) throw new Error('图片地址主机不允许');
    let addrs;
    if (net.isIP(host)) addrs = [{ address: host, family: net.isIPv6(host) ? 6 : 4 }];
    else {
      try { addrs = await Promise.race([
        dns.promises.lookup(host, { all: true, verbatim: true }),
        new Promise((_, rej) => setTimeout(() => rej(new Error('DNS 解析超时')), 4000)),
      ]); } catch { throw new Error('图片域名解析失败'); }
    }
    if (!Array.isArray(addrs) || !addrs.length) throw new Error('图片域名无解析结果');
    if (addrs.some(a => isPrivateIp(a.address))) throw new Error('图片地址指向内网或保留地址');
    const got = await pinnedRequest(u, addrs, IMAGE_TIMEOUT_MS);
    const status = Number(got.status || 0);
    if ([301, 302, 303, 307, 308].includes(status) && got.headers.location) {
      current = new URL(String(got.headers.location), u).toString();
      continue;
    }
    if (status !== 200) throw new Error('图片上游 HTTP ' + status);
    const ctype = String(got.headers['content-type'] || '').toLowerCase();
    if (!ctype.startsWith('image/') || !got.body) throw new Error('上游返回的不是图片');
    return { buf: got.body, contentType: ctype || 'image/jpeg' };
  }
  throw new Error('图片重定向次数过多');
}
function readBody(req) {
  return new Promise(resolve => {
    const chunks = []; let size = 0;
    req.on('data', c => { size += c.length; if (size < 1048576) chunks.push(c); });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      try { resolve(text ? JSON.parse(text) : {}); }
      catch { resolve(Object.fromEntries(new URLSearchParams(text))); }
    });
    req.on('error', () => resolve({}));
  });
}
function authedUser(req, url) {
  const h = req.headers;
  const auth = h['x-emby-authorization'] || h['authorization'] || '';
  const m = /Token="([^"]+)"/.exec(auth);
  const token = url.searchParams.get('api_key') || h['x-emby-token'] || h['x-mediabrowser-token'] || (m && m[1]);
  return userByToken(token);
}
function detectUpdatePlan() {
  const envMode = String(process.env.FAKEMBY_DEPLOY_MODE || '').trim().toLowerCase();
  const service = SERVICE_NAME;
  const isDocker = envMode === 'docker' || fs.existsSync('/.dockerenv') || (() => {
    try { return /docker|kubepods|containerd/i.test(fs.readFileSync('/proc/1/cgroup', 'utf8')); } catch { return false; }
  })();
  if (isDocker) {
    return process.pid === 1
      ? { mode: 'docker-legacy', launchStyle: 'detached' }
      : { mode: 'docker', launchStyle: 'detached' };
  }
  const systemd = fs.existsSync('/run/systemd/system') && spawnSync('systemctl', ['--version'], { timeout: 3000 }).status === 0;
  if (systemd && envMode !== 'direct') {
    const r = spawnSync('systemctl', ['show', service, '--property=MainPID', '--value'], { timeout: 5000, encoding: 'utf8' });
    const mainPid = Number(String(r.stdout || '').trim()) || 0;
    if (r.status === 0 && mainPid === process.pid) {
      if ((process.getuid && process.getuid() === 0) || envMode === 'systemd') {
        return { mode: 'systemd-root', launchStyle: 'systemd-run' };
      }
      const km = spawnSync('systemctl', ['show', service, '--property=KillMode', '--value'], { timeout: 5000, encoding: 'utf8' });
      if (String(km.stdout || '').trim() === 'process') return { mode: 'systemd-user', launchStyle: 'detached' };
      return { error: '当前 systemd 服务未配置 KillMode=process，在线更新无法安全脱离旧进程；请用新版 install.sh 升级一次服务配置后再使用面板更新' };
    }
  }
  let cg = '';
  try { cg = fs.readFileSync('/proc/self/cgroup', 'utf8'); } catch {}
  if (/\.service|\.scope/.test(cg) && envMode !== 'direct') {
    return { error: '当前进程运行在受管理的 systemd 服务中，但没有匹配到 ' + service + ' 服务（可用 FAKEMBY_SERVICE 指定服务名）；未修改任何文件' };
  }
  return { mode: 'direct', launchStyle: 'detached' };
}
/* panel session: HMAC cookie, 7 days */
function panelSessionToken(exp) {
  return exp + '.' + crypto.createHmac('sha256', SECRET).update('panel:' + PANEL_PASSWORD + ':' + exp).digest('hex');
}
function panelAuthed(req) {
  if (!PANEL_PASSWORD) return false;
  const cookie = req.headers.cookie || '';
  const m = /(?:^|;\s*)fakemby_panel=([^;]+)/.exec(cookie);
  if (!m) return false;
  let raw;
  try { raw = decodeURIComponent(m[1]); } catch { return false; }
  const exp = Number(raw.split('.')[0]);
  return exp > Date.now() && raw === panelSessionToken(exp);
}
const userObj = (u) => ({ Name: u.username, ServerId: SERVER_ID, Id: u.id, HasPassword: true,
  HasConfiguredPassword: true, HasConfiguredEasyPassword: false, EnableAutoLogin: false,
  LastLoginDate: new Date().toISOString(), LastActivityDate: new Date().toISOString(),
  Configuration: { PlayDefaultAudioTrack: true, SubtitleLanguagePreference: '', DisplayMissingEpisodes: false,
    GroupedFolders: [], SubtitleMode: 'Default', DisplayCollectionsView: false, EnableLocalPassword: false,
    OrderedViews: [], LatestItemsExcludes: [], MyMediaExcludes: [], HidePlayedInLatest: true,
    RememberAudioSelections: true, RememberSubtitleSelections: true, EnableNextEpisodeAutoPlay: true },
  Policy: { IsAdministrator: false, IsHidden: false, IsDisabled: false, BlockedTags: [], EnableUserPreferenceAccess: true,
    AccessSchedules: [], BlockUnratedItems: [], EnableRemoteControlOfOtherUsers: false, EnableSharedDeviceControl: false,
    EnableRemoteAccess: true, EnableLiveTvManagement: false, EnableLiveTvAccess: false, EnableMediaPlayback: true,
    EnableAudioPlaybackTranscoding: true, EnableVideoPlaybackTranscoding: true, EnablePlaybackRemuxing: true,
    EnableContentDeletion: false, EnableContentDownloading: true, EnableSyncTranscoding: true,
    EnableMediaConversion: true, EnabledDevices: [], EnableAllDevices: true, EnabledChannels: [],
    EnableAllChannels: true, EnabledFolders: [], EnableAllFolders: true, InvalidLoginAttemptCount: 0,
    LoginAttemptsBeforeLockout: -1, MaxActiveSessions: 0, EnablePublicSharing: true, BlockedMediaFolders: [],
    BlockedChannels: [], RemoteClientBitrateLimit: 0, AuthenticationProviderId: '', PasswordResetProviderId: '',
    SyncPlayAccess: 'CreateAndJoinGroups' } });
const systemInfo = () => ({ LocalAddress: '', ServerName: SERVER_NAME, Version: '4.8.11.0', FakembyVersion: SERVER_VERSION,
  ProductName: 'Emby Server', OperatingSystem: 'Linux', Id: SERVER_ID,
  HasPendingRestart: false, IsShuttingDown: false, SupportsLibraryMonitor: false,
  WebSocketPortNumber: PORT, CompletedInstallations: [], CanSelfRestart: false, CanSelfUpdate: false,
  CanLaunchWebBrowser: false, ProgramDataPath: '', ItemsByNamePath: '', CachePath: '', LogPath: '',
  InternalMetadataPath: '', TranscodingTempPath: '', HttpServerPortNumber: PORT, SupportsHttps: false,
  HttpsPortNumber: 8920, HasUpdateAvailable: false, EncoderLocation: 'System', SystemUpdateLevel: 'Release' });

async function resolvePlayable(id, force = false, uid) {
  let m = /^czzy-ep-(\d+)-(\d+)$/.exec(id);
  if (m) {
    const vod = await (force ? vodDetailForPlay(m[1]) : vodDetailById(m[1]));
    const ep = (await episodesWithAirNumbers(vod))[Number(m[2])];
    if (!ep) throw Object.assign(new Error('episode not found'), { status: 404 });
    return { vod, ep, item: episodeItem(vod, ep, uid, seriesInfoForVod(vod)) };
  }
  m = /^czzy-vod-(\d+)$/.exec(id);
  if (m) {
    const vod = await (force ? vodDetailForPlay(m[1]) : vodDetailById(m[1]));
    const eps = episodesOf(vod);
    if (!eps.length) throw Object.assign(new Error('no sources'), { status: 404 });
    return { vod, ep: eps[0], item: vodItem(vod, uid) };
  }
  throw Object.assign(new Error('not playable'), { status: 404 });
}
const hlsProbeCache = new Map();
/* ---------------- 画质探测 ---------------- */
/* 屏蔽阈值：等效宽度低于该值的条目不进入播放器列表。默认 1920，即 720p 及以下
   （1280x720 等效 1280）全部屏蔽；0 表示关闭屏蔽。面板可改，存 meta。 */
const QUALITY_MIN_WIDTH_DEFAULT = 1920;
const QUALITY_PROBE_DELAY_MS = 1500;
function qualityEffWidth(width, height) {
  const w = Number(width) || 0, h = Number(height) || 0;
  return Math.max(w, Math.round(h * 16 / 9));
}
function qualityMinWidth() {
  if (!db) return QUALITY_MIN_WIDTH_DEFAULT;
  const v = metaGet('quality_min_width');
  if (v === null || v === undefined || v === '') return QUALITY_MIN_WIDTH_DEFAULT;
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(0, Math.min(3840, Math.floor(n))) : QUALITY_MIN_WIDTH_DEFAULT;
}
/* 只保留等效宽度最大的那次探测：同一条目多组源里有一组是 1080p 就不屏蔽。 */
function qualityUpsert(vodId, width, height) {
  if (!db || !Number.isFinite(Number(vodId))) return;
  const w = Math.max(0, Math.floor(Number(width) || 0));
  const h = Math.max(0, Math.floor(Number(height) || 0));
  const eff = qualityEffWidth(w, h);
  db.prepare(`INSERT INTO quality(vod_id,width,height,eff_width,probed_at) VALUES(?,?,?,?,?)
    ON CONFLICT(vod_id) DO UPDATE SET width=excluded.width, height=excluded.height,
    eff_width=excluded.eff_width, probed_at=excluded.probed_at
    WHERE excluded.eff_width > quality.eff_width`).run(Number(vodId), w, h, eff, Date.now());
}
function qualityGet(vodId) {
  if (!db) return null;
  return db.prepare('SELECT vod_id, width, height, eff_width, probed_at, keep FROM quality WHERE vod_id=?').get(Number(vodId)) || null;
}
/* 手动把一条已屏蔽的放出来：keep=1 后过滤与统计都不再把它当屏蔽；行还在表里，
   探测器跳过已探测的行，所以不会被重新屏蔽；以后某组源探到更高分辨率也会自然恢复。 */
function qualityUnblock(vodId) {
  if (!db || !Number.isFinite(Number(vodId))) return false;
  return db.prepare('UPDATE quality SET keep=1 WHERE vod_id=?').run(Number(vodId)).changes > 0;
}
function qualityStats() {
  if (!db) return { probed: 0, blocked: 0 };
  const minW = qualityMinWidth();
  const probed = Number(db.prepare('SELECT COUNT(*) c FROM quality').get().c) || 0;
  const blocked = minW > 0
    ? Number(db.prepare('SELECT COUNT(*) c FROM quality WHERE width > 0 AND eff_width < ? AND keep=0').get(minW).c) || 0
    : 0;
  return { probed, blocked };
}
/* 从 H.264 SPS NAL 读真实宽高（去仿真预防字节 + Exp-Golomb 解码）。
   失败返回 null，不抛错。 */
function parseHlsSpsResolution(buf) {
  try {
    const raw = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || []);
    const rbsp = [];
    for (let i = 0; i < raw.length; i++) {
      if (i + 2 < raw.length && raw[i] === 0 && raw[i + 1] === 0 && raw[i + 2] === 3) { rbsp.push(0, 0); i += 2; continue; }
      rbsp.push(raw[i]);
    }
    const b = Buffer.from(rbsp);
    if (b.length < 4) return null;
    let bit = 0;
    const u = n => { let v = 0; for (let i = 0; i < n; i++) { if (bit >= b.length * 8) throw new Error('sps truncated'); v = (v << 1) | ((b[bit >> 3] >> (7 - (bit & 7))) & 1); bit++; } return v; };
    const ue = () => { let z = 0; while (true) { if (bit >= b.length * 8) throw new Error('sps truncated'); if (u(1) === 1) break; z++; if (z > 31) throw new Error('sps bad ue'); } return (1 << z) - 1 + u(z); };
    const se = () => { const v = ue(); return v % 2 === 0 ? -(v / 2) : (v + 1) / 2; };
    const nalHeader = u(8);
    if ((nalHeader & 0x80) !== 0 || (nalHeader & 0x1f) !== 7) return null;
    const profile = u(8); u(8); u(8); ue();
    if (![66, 77, 88, 100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135].includes(profile)) return null;
    let chroma = 1;
    if ([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135].includes(profile)) {
      chroma = ue();
      if (chroma === 3) u(1);
      ue(); ue(); u(1);
      if (u(1)) {
        const n = chroma !== 3 ? 8 : 12;
        for (let i = 0; i < n; i++) if (u(1)) {
          const size = i < 6 ? 16 : 64;
          let last = 8, next = 8;
          for (let j = 0; j < size; j++) { if (next) { const d = se(); next = (last + d + 256) % 256; } last = next || last; }
        }
      }
    }
    ue();
    const poc = ue();
    if (poc === 0) ue();
    else if (poc === 1) { u(1); se(); se(); const n = ue(); for (let i = 0; i < n; i++) se(); }
    ue(); u(1);
    const wMbs = ue() + 1, hMap = ue() + 1;
    const frameOnly = u(1);
    if (!frameOnly) u(1);
    u(1);
    let cropL = 0, cropR = 0, cropT = 0, cropB = 0;
    if (u(1)) { cropL = ue(); cropR = ue(); cropT = ue(); cropB = ue(); }
    let cuX = 1, cuY = 1;
    if (chroma === 1) { cuX = 2; cuY = 2 * (2 - frameOnly); }
    else if (chroma === 2) { cuX = 2; cuY = 1; }
    else if (chroma === 3) { cuX = 1; cuY = 1; }
    const width = wMbs * 16 - (cropL + cropR) * cuX;
    const height = (2 - frameOnly) * hMap * 16 - (cropT + cropB) * cuY;
    if (!width || !height || width < 176 || height < 144 || width > 8192 || height > 8192) return null;
    return { width, height };
  } catch { return null; }
}
/* 取播放列表首个分片的前 256KB，解析 SPS 读真实分辨率。
   源站播放列表是单路媒体列表、没有 EXT-X-STREAM-INF 变体，master 探测读不到
   分辨率时才走这条路。 */
async function probeSegmentResolution(playUrl) {
  try {
    const first = await fetchHlsText(playUrl);
    if (!first) return null;
    const lines = first.text.split(/\r?\n/);
    let segUri = '';
    for (let i = 0; i < lines.length; i++) {
      if (/^#EXTINF:/i.test(lines[i].trim())) { segUri = (lines[i + 1] || '').trim(); break; }
    }
    if (!segUri) return null;
    let segUrl = '';
    try { segUrl = new URL(segUri, playUrl).toString(); } catch { return null; }
    const res = await fetch(segUrl, { headers: { Range: 'bytes=0-262143' },
      signal: AbortSignal.timeout(15000) });
    if (!res.ok && res.status !== 206) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    for (let i = 0; i < buf.length - 4; i++) {
      const sc = (buf[i] === 0 && buf[i + 1] === 0 && buf[i + 2] === 1) ? 3
        : (buf[i] === 0 && buf[i + 1] === 0 && buf[i + 2] === 0 && buf[i + 3] === 1) ? 4 : 0;
      if (!sc) continue;
      if ((buf[i + sc] & 0x1f) === 7) {
        let end = i + sc + 1;
        while (end < buf.length - 3 && !(buf[end] === 0 && buf[end + 1] === 0 && (buf[end + 2] === 1 || (buf[end + 2] === 0 && buf[end + 3] === 1)))) end++;
        const r = parseHlsSpsResolution(buf.slice(i + sc, end));
        if (r) return r;
      }
      i += sc;
    }
    return null;
  } catch { return null; }
}
/* 后台探测用：取某条目第一集的全部播放源，逐个解析分片 SPS，取等效宽度最大的
   一组；全部读不到返回 { width: 0, height: 0 }（记为已探测，不再重复探）。
   详情拉取本身抛错时直接抛错、不记库，下次重探。 */
async function probeItemQuality(vodId) {
  const vod = await vodDetailById(vodId);
  const eps = episodesOf(vod);
  if (!eps.length || !eps[0].sources.length) return { width: 0, height: 0 };
  let best = null;
  for (const s of eps[0].sources) {
    const r = await probeSegmentResolution(s.url).catch(() => null);
    if (r && (!best || qualityEffWidth(r.width, r.height) > qualityEffWidth(best.width, best.height))) best = r;
  }
  return best || { width: 0, height: 0 };
}
function readQualityCursor() {
  try { const v = JSON.parse(metaGet('quality_probe_cursor') || 'null'); return v && Number(v.firstSeen) >= 0 && Number(v.vodId) > 0 ? { firstSeen: Number(v.firstSeen), vodId: Number(v.vodId) } : null; }
  catch { return null; }
}
let qualityProbe = { running: false, stopRequested: false, started: metaGet('quality_probe_started') === '1',
  done: metaGet('quality_probe_done') === '1', cursor: readQualityCursor(), processed: 0,
  low: 0, current: '', startedAt: '', finishedAt: '', error: '' };
function startQualityProbe(reset = false) {
  if (!db) throw Object.assign(new Error('数据库不可用'), { status: 503 });
  if (qualityProbe.running) return false;
  if (qualityProbe.done && !reset) return false;
  if (reset) {
    qualityProbe.cursor = null; qualityProbe.done = false; qualityProbe.error = '';
    metaSet('quality_probe_done', '0'); metaSet('quality_probe_cursor', '');
  }
  qualityProbe.started = true;
  metaSet('quality_probe_started', '1');
  runQualityProbe().catch(e => { console.error('[quality] probe failed:', e.message); });
  return true;
}
function stopQualityProbe() { qualityProbe.stopRequested = true; }
async function runQualityProbe() {
  qualityProbe.running = true; qualityProbe.stopRequested = false;
  qualityProbe.processed = 0; qualityProbe.low = 0; qualityProbe.error = '';
  qualityProbe.startedAt = new Date().toISOString(); qualityProbe.finishedAt = '';
  console.log('[quality] probe start');
  try {
    while (!qualityProbe.stopRequested) {
      const args = [];
      let where = 'WHERE type_id_1 IN (1,2,3,4)';
      if (qualityProbe.cursor) {
        where += ' AND (first_seen_at < ? OR (first_seen_at = ? AND vod_id < ?))';
        args.push(qualityProbe.cursor.firstSeen, qualityProbe.cursor.firstSeen, qualityProbe.cursor.vodId);
      }
      const rows = db.prepare(`SELECT vod_id, first_seen_at, name FROM items ${where}
        ORDER BY first_seen_at DESC, vod_id DESC LIMIT 20`).all(...args);
      if (!rows.length) break;
      for (const row of rows) {
        if (qualityProbe.stopRequested) break;
        qualityProbe.current = row.name || '';
        qualityProbe.processed++;
        if (qualityGet(Number(row.vod_id))) { /* 已探测过，直接跳过不睡 */ }
        else {
          try {
            const r = await probeItemQuality(Number(row.vod_id));
            qualityUpsert(Number(row.vod_id), r.width, r.height);
            if (r.width > 0 && qualityEffWidth(r.width, r.height) < qualityMinWidth()) qualityProbe.low++;
          } catch (e) {
            console.error('[quality] probe failed #' + row.vod_id + ':', e.message);
          }
          await new Promise(r => setTimeout(r, QUALITY_PROBE_DELAY_MS));
        }
        const cursor = { firstSeen: Number(row.first_seen_at) || 0, vodId: Number(row.vod_id) };
        qualityProbe.cursor = cursor;
        metaSet('quality_probe_cursor', JSON.stringify(cursor));
      }
    }
    if (!qualityProbe.stopRequested) {
      qualityProbe.done = true;
      metaSet('quality_probe_done', '1');
      console.log('[quality] probe done: processed=' + qualityProbe.processed + ' low=' + qualityProbe.low);
    } else {
      console.log('[quality] probe paused: processed=' + qualityProbe.processed);
    }
  } catch (e) {
    qualityProbe.error = e.message;
    console.error('[quality] probe error:', e.message);
  } finally {
    qualityProbe.running = false; qualityProbe.stopRequested = false; qualityProbe.current = '';
    qualityProbe.finishedAt = new Date().toISOString();
  }
}
function qualityStatus() {
  const s = qualityStats();
  return { minWidth: qualityMinWidth(), probed: s.probed, blocked: s.blocked,
    running: qualityProbe.running, stopRequested: qualityProbe.stopRequested,
    started: qualityProbe.started, done: qualityProbe.done, cursor: !!qualityProbe.cursor,
    processed: qualityProbe.processed, low: qualityProbe.low, current: qualityProbe.current,
    startedAt: qualityProbe.startedAt, finishedAt: qualityProbe.finishedAt, error: qualityProbe.error };
}
function normalizeCodec(raw) {
  const c = String(raw || '').toLowerCase();
  if (!c) return '';
  if (c.startsWith('avc1') || c === 'avc') return 'h264';
  if (c.startsWith('hvc1') || c.startsWith('hev1') || c.startsWith('hevc')) return 'hevc';
  if (c.startsWith('mp4a')) return 'aac';
  if (c.startsWith('ac-3') || c === 'ac3') return 'ac3';
  if (c.startsWith('ec-3') || c === 'eac3') return 'eac3';
  return c.split('.')[0];
}
async function fetchHlsText(url, maxBytes = 512 * 1024, timeoutMs = 4500) {
  const res = await fetch(url, { headers: { 'User-Agent': UA, Referer: SITE_REFERER },
    signal: AbortSignal.timeout(timeoutMs), redirect: 'follow' });
  if (!res.ok) return null;
  const reader = res.body.getReader();
  const chunks = []; let total = 0, truncated = false;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    if (!value || !value.length) continue;
    if (total + value.length > maxBytes) {
      chunks.push(Buffer.from(value).subarray(0, maxBytes - total)); total = maxBytes; truncated = true;
      try { await reader.cancel(); } catch {}
      break;
    }
    chunks.push(Buffer.from(value)); total += value.length;
  }
  return { text: Buffer.concat(chunks).toString('utf8'), truncated };
}
function parseHlsAttrs(line) {
  const attrs = {};
  const body = String(line || '').slice(String(line || '').indexOf(':') + 1);
  const re = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/g;
  let m;
  while ((m = re.exec(body))) {
    let value = String(m[2] || '').trim();
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    attrs[m[1]] = value;
  }
  return attrs;
}
function subtitleCodecOf(url) {
  try {
    const ext = new URL(url).pathname.toLowerCase().split('.').pop();
    if (ext === 'srt' || ext === 'vtt' || ext === 'ass' || ext === 'ssa') return ext === 'ssa' ? 'ass' : ext;
  } catch {}
  return 'vtt';
}
const hlsProbeInFlight = new Map();
function probeHls(url, vodId) {
  const key = String(url || '');
  let job = hlsProbeInFlight.get(key);
  if (!job) {
    job = probeHlsOnce(key, vodId).finally(() => hlsProbeInFlight.delete(key));
    hlsProbeInFlight.set(key, job);
  }
  return job;
}
async function probeHlsOnce(url, vodId) {
  const key = String(url || '');
  if (!/^https?:\/\//.test(key)) return null;
  const hit = hlsProbeCache.get(key);
  if (hit && Date.now() - hit.at < 30 * 60000) {
    if (vodId && hit.data && hit.data.width) qualityUpsert(Number(vodId), hit.data.width, hit.data.height || 0);
    return hit.data;
  }
  try {
    const first = await fetchHlsText(key);
    if (!first) return null;
    const lines = first.text.split(/\r?\n/);
    const variants = [], subtitles = [];
    let pending = null;
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (line.startsWith('#EXT-X-STREAM-INF:')) { pending = parseHlsAttrs(line); continue; }
      if (line.startsWith('#EXT-X-MEDIA:')) {
        const attrs = parseHlsAttrs(line);
        if (String(attrs.TYPE || '').toUpperCase() === 'SUBTITLES' && attrs.URI) {
          let subUrl = '';
          try { subUrl = new URL(attrs.URI, key).toString(); } catch {}
          if (subUrl && !subtitles.some(s => s.url === subUrl)) {
            subtitles.push({
              url: subUrl,
              name: attrs.NAME || attrs.LANGUAGE || ('字幕 ' + (subtitles.length + 1)),
              language: attrs.LANGUAGE || undefined,
              codec: subtitleCodecOf(subUrl),
              default: /^yes$/i.test(String(attrs.DEFAULT || '')),
              forced: /^yes$/i.test(String(attrs.FORCED || '')),
            });
          }
        }
        continue;
      }
      if (line && !line.startsWith('#')) {
        if (pending) { variants.push({ ...pending, uri: line }); pending = null; }
      }
    }
    let width = 0, height = 0, bandwidth = 0, codecs = '', frameRate = 0, videoRange = '';
    let best = null;
    if (variants.length) {
      best = variants[0];
      for (const v of variants) if (Number(v.BANDWIDTH || 0) >= Number(best.BANDWIDTH || 0)) best = v;
      bandwidth = Number(best.BANDWIDTH || 0) || 0;
      const resM = /^(\d+)x(\d+)$/i.exec(String(best.RESOLUTION || ''));
      if (resM) { width = Number(resM[1]); height = Number(resM[2]); }
      codecs = String(best.CODECS || '');
      frameRate = Number(best['FRAME-RATE'] || 0) || 0;
      videoRange = String(best['VIDEO-RANGE'] || '');
    }
    const codecList = codecs ? codecs.split(',').map(x => x.trim()).filter(Boolean) : [];
    const videoCodec = normalizeCodec(codecList.find(c => /^(avc|hvc|hev|vp0?9|av01)/i.test(c)));
    const audioCodec = normalizeCodec(codecList.find(c => /^(mp4a|ac-3|ec-3|opus|mp3)/i.test(c)));
    /* 单路媒体列表没有变体、RESOLUTION 为空时，用分片 SPS 读真实分辨率；
       读到了就同时记进画质库，播放器列表据此屏蔽低画质条目。 */
    if (!width && !variants.length) {
      const seg = await probeSegmentResolution(key).catch(() => null);
      if (seg) { width = seg.width; height = seg.height; }
    }
    let playlistText = first.text, playlistTruncated = first.truncated;
    if (variants.length) {
      let variantUrl = '';
      try {
        variantUrl = new URL(best.uri, key).toString();
      } catch {}
      if (variantUrl) {
        const vres = await fetchHlsText(variantUrl).catch(() => null);
        if (vres) { playlistText = vres.text; playlistTruncated = vres.truncated; }
        else { playlistText = ''; }
      }
    }
    let duration = 0, sawEnd = false;
    for (const rawLine of playlistText.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (line === '#EXT-X-ENDLIST') { sawEnd = true; continue; }
      const m = /^#EXTINF:\s*([0-9]+(?:\.[0-9]+)?)/i.exec(line);
      if (m) duration += Number(m[1]) || 0;
    }
    // 未读到 ENDLIST 的直播/截断播放列表无法得到完整时长，宁可不填
    if (!sawEnd || duration <= 0) duration = 0;
    else duration = Math.round(duration * 1000) / 1000;
    const data = (width || height || bandwidth || videoCodec || audioCodec || duration || subtitles.length)
      ? { width: width || undefined, height: height || undefined, bandwidth: bandwidth || undefined,
          videoCodec: videoCodec || undefined, audioCodec: audioCodec || undefined,
          duration: duration || undefined, frameRate: frameRate || undefined,
          videoRange: videoRange || undefined,
          subtitles: subtitles.length ? subtitles : undefined,
          truncated: playlistTruncated || undefined }
      : null;
    if (vodId && width > 0 && height > 0) qualityUpsert(Number(vodId), width, height);
    if (hlsProbeCache.size > 400) hlsProbeCache.clear();
    hlsProbeCache.set(key, { at: Date.now(), data });
    return data;
  } catch { return null; }
}
function mediaSources(itemId, ep, probes = []) {
  return ep.sources.map((s, i) => {
    const p = probes[i] || (hlsProbeCache.get(s.url) || {}).data || null;
    // 不确定的编码不要伪造 h264/aac；探测到再输出，让播放器自行兜底
    const streams = [
      { Index: 0, Type: 'Video', Codec: (p && p.videoCodec) || 'h264',
        IsDefault: true, IsExternal: false,
        AverageFrameRate: (p && p.frameRate) || 25, RealFrameRate: (p && p.frameRate) || 25,
        VideoRange: (p && p.videoRange) || 'SDR', VideoRangeType: (p && p.videoRange) || 'SDR',
        ColorPrimaries: 'bt709', ColorSpace: 'bt709', ColorTransfer: 'bt709', BitDepth: 8,
        /* 没探测到时默认报 1080P，免得 Rex 把源归到「其他」分组 */
        Width: (p && p.width) || 1920, Height: (p && p.height) || 1080, BitRate: p && p.bandwidth,
        DisplayTitle: ((p && p.width) || 1920) + 'x' + ((p && p.height) || 1080) },
      { Index: 1, Type: 'Audio', Codec: (p && p.audioCodec) || 'aac',
        IsDefault: true, IsExternal: false, DisplayTitle: '音频',
        Channels: 2, ChannelLayout: 'stereo', SampleRate: 48000 },
    ];
    let defaultSubtitleIndex = -1;
    const subs = p && Array.isArray(p.subtitles) ? p.subtitles : [];
    subs.forEach((sub, si) => {
      const index = 2 + si;
      if (defaultSubtitleIndex < 0 && sub.default) defaultSubtitleIndex = index;
      streams.push({
        Index: index, Type: 'Subtitle', Codec: sub.codec || 'vtt',
        Language: sub.language || undefined,
        DisplayTitle: sub.name || sub.language || ('字幕 ' + (si + 1)),
        IsExternal: true, IsDefault: !!sub.default, IsForced: !!sub.forced,
        IsTextSubtitleStream: true, DeliveryMethod: 'External', DeliveryUrl: sub.url,
      });
    });
    if (defaultSubtitleIndex < 0 && subs.length) defaultSubtitleIndex = 2;
    const runtimeTicks = p && p.duration ? Math.round(p.duration * 10000000) : undefined;
    return {
      Id: itemId + '-src-' + i, Name: s.name, ItemId: itemId,
      Protocol: 'Http', Type: 'Default', Container: 'm3u8', IsRemote: true,
      Path: s.url, DirectStreamUrl: s.url, AddApiKeyToDirectStreamUrl: false,
      SupportsDirectPlay: true, SupportsDirectStream: true, SupportsTranscoding: false,
      IsInfiniteStream: false, RequiresOpening: false, RequiresClosing: false,
      RequiresLooping: false, SupportsProbing: true, SupportsExternalStreams: !!subs.length,
      VideoType: 'VideoFile', Bitrate: p && p.bandwidth, RunTimeTicks: runtimeTicks,
      MediaStreams: streams,
      DefaultAudioStreamIndex: 1,
      DefaultSubtitleStreamIndex: defaultSubtitleIndex >= 0 ? defaultSubtitleIndex : undefined,
      Formats: [],
    };
  });
}

async function handleItems(url, uid) {
  const q = url.searchParams;
  const start = Math.max(0, Number(q.get('StartIndex') || 0));
  const limit = Math.min(500, Math.max(1, Number(q.get('Limit') || 100)));
  const parentId = q.get('ParentId') || '';
  const types = (q.get('IncludeItemTypes') || '').split(',').filter(Boolean);
  const search = q.get('SearchTerm') || '';
  const filters = (q.get('Filters') || '').split(',').map(s => s.trim()).filter(Boolean);
  const genreIds = (q.get('GenreIds') || '').split(',').filter(Boolean);
  const ids = (q.get('Ids') || '').split(',').filter(Boolean);
  const year = q.get('Years') ? q.get('Years').split(',')[0] : '';

  if (ids.length) {
    const items = await itemsByIds(ids.slice(start, start + 100), uid);
    return queryResult(items, items.length, start);
  }
  let m;
  if ((m = /^czzy-season-(\d+)$/.exec(parentId)) || ((m = /^czzy-vod-(\d+)$/.exec(parentId)) && types.includes('Episode'))) {
    const vod = await vodDetailById(m[1]);
    const series = seriesInfoForVod(vod);
    const eps = (await episodesWithAirNumbers(vod)).map(ep => episodeItem(vod, ep, uid, series));
    return queryResult(eps.slice(start, start + limit), eps.length, start);
  }
  if ((m = /^czzy-vod-(\d+)$/.exec(parentId))) {
    const vod = await vodById(m[1]);
    if (isMovie(vod)) return queryResult([], 0, start);
    const series = seriesInfoForVod(vod);
    const vods = series.siblings.length ? series.siblings : [vod];
    const seasons = vods.map(v => seasonItem(v, uid, series));
    return queryResult(seasons.slice(start, start + limit), seasons.length, start);
  }
  const libMatch = /^czzy-lib-(\d+)$/.exec(parentId);
  const genreMatch = genreIds.length ? /^czzy-genre-(\d+)$/.exec(genreIds[0]) : null;
  if (!search && !genreMatch && !libMatch &&
      (types.includes('CollectionFolder') || q.get('Recursive') === 'false' && !parentId)) {
    return queryResult(LIBRARIES.map(l => libraryItem(l, uid)), LIBRARIES.length, start);
  }
  /* local DB whenever it holds rows for the scope (even mid-sync);
     live czzy fallback only for scopes with nothing synced yet */
  const providerIds = (q.get('AnyProviderIdEquals') || '').split(',').map(s => s.trim()).filter(Boolean);
  if (providerIds.length) {
    const items = await itemsByProviderIds(providerIds, types, uid);
    return queryResult(items.slice(start, start + limit), items.length, start);
  }
  const wantHistory = filters.includes('IsPlayed') && !search && !parentId &&
    (types.includes('Episode') || types.includes('Movie'));
  if (wantHistory) {
    const { items, total } = await historyItems(uid, types.includes('Episode'), types.includes('Movie'), start, limit);
    return queryResult(items, total, start);
  }
  const libType = libMatch ? Number(libMatch[1]) : null;
  const genreType = genreMatch ? Number(genreMatch[1]) : null;
  const localReady = localReadyFor({ libType, genreType });
  if (localReady) {
    const { list, total } = queryLocal({ libType, genreType, search, year, types, filters, uid, start, limit,
      sortBy: q.get('SortBy') || '', sortOrder: q.get('SortOrder') || '' });
    return queryResult(mergedVodItems(list, uid), total, start);
  }
  let fields;
  if (search) fields = { ac: 'videolist', wd: search };
  else if (genreType) fields = { ac: 'videolist', t: genreType };
  else if (libType) fields = { ac: 'videolist', t: libType };
  else fields = { ac: 'videolist' };
  if (year) fields.year = year;
  const { list, total } = await windowOf(fields, start, limit);
  let items = mergedVodItems(list, uid);
  if (types.length) items = items.filter(it => types.includes(it.Type));
  return queryResult(items, total, start);
}
/* 列表页可用一天内的详情缓存（条目有更新时同步任务会清掉缓存） */
const LIST_CACHE_MIN = DETAIL_CACHE_MIN > 0 ? Math.max(DETAIL_CACHE_MIN, 1440) : 0;
async function mapLimit(list, n, fn) {
  const out = new Array(list.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, list.length) }, async () => {
    while (next < list.length) { const i = next++; out[i] = await fn(list[i]); }
  }));
  return out;
}
const itemsByIds = async (ids, uid) =>
  (await mapLimit(ids, 4, id => itemById(id, uid, LIST_CACHE_MIN).catch(() => null))).filter(Boolean);
async function itemById(id, uid, maxAgeMin) {
  let m;
  if ((m = /^czzy-lib-(\d+)$/.exec(id))) {
    const lib = LIBRARIES.find(l => l.type === Number(m[1]));
    if (!lib) throw Object.assign(new Error('not found'), { status: 404 });
    return libraryItem(lib, uid);
  }
  if ((m = /^czzy-season-(\d+)$/.exec(id))) {
    const vod = await vodById(m[1]);
    return seasonItem(vod, uid, seriesInfoForVod(vod));
  }
  if ((m = /^czzy-ep-(\d+)-(\d+)$/.exec(id))) {
    const vod = await vodDetailById(m[1], false, maxAgeMin);
    const ep = (await episodesWithAirNumbers(vod))[Number(m[2])];
    if (!ep) throw Object.assign(new Error('not found'), { status: 404 });
    return episodeItem(vod, ep, uid, seriesInfoForVod(vod));
  }
  if ((m = /^czzy-vod-(\d+)$/.exec(id))) {
    const vod = await vodById(m[1]);
    const movie = isMovie(vod);
    const siblings = movie ? null : siblingSeasonVods(m[1]);
    const item = applyMergedSeriesMeta(vodItem(vod, uid), siblings);
    if (movie) {
      /* Rex 看详情的 MediaSources 判断有没有资源，电影以前没带被判没资源。 */
      try {
        const detail = await vodDetailById(m[1], false, maxAgeMin);
        const ep = episodesOf(detail)[0];
        if (ep) {
          const sources = mediaSources(id, ep);
          item.Container = 'm3u8';
          item.Path = sources[0] ? sources[0].Path : undefined;
          item.MediaSources = sources;
          item.MediaStreams = sources[0] ? sources[0].MediaStreams : undefined;
          if (!item.RunTimeTicks && sources[0]) item.RunTimeTicks = sources[0].RunTimeTicks;
        }
      } catch {}
    }
    return item;
  }
  throw Object.assign(new Error('not found'), { status: 404 });
}


/* ---------------- admin panel (ip:port/ or /panel) ---------------- */
const PANEL_HTML = "<!doctype html><html lang=\"zh\"><head><meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width,initial-scale=1,viewport-fit=cover\">\n<meta name=\"theme-color\" content=\"#f2f2f7\"><title>FAKEMBY · 管理面板</title>\n<style>\n:root{color-scheme:light;--bg:#f6f5f2;--side:#efede8;--panel:#fff;--soft:#f1efea;--line:#e3e0d8;--txt:#1b1a17;--sub:#5c5950;--dim:#8a867b;--acc:#b86e00;--on:#fff;--tint:#b86e0017;--ok:#1f7a4d;--warn:#a85b00;--err:#c0362c}\n@media(prefers-color-scheme:dark){:root{color-scheme:dark;--bg:#111214;--side:#161719;--panel:#1a1c1f;--soft:#24262a;--line:#2d3035;--txt:#ecebe7;--sub:#b4b2ab;--dim:#85837d;--acc:#f2a93b;--on:#1c1305;--tint:#f2a93b1f;--ok:#55c58a;--warn:#f2a93b;--err:#ff7b6e}}\n*{box-sizing:border-box;margin:0;padding:0}[hidden]{display:none!important}\nbody{background:var(--bg);color:var(--txt);font:14px/1.55 -apple-system,\"PingFang SC\",\"Microsoft YaHei\",sans-serif}\nbutton,input{font:inherit;color:inherit}button{cursor:pointer}button:disabled{opacity:.4;cursor:default}\nsvg{width:17px;height:17px;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}\nh1{font-size:19px}h2{font-size:14px}code{font-family:ui-monospace,Menlo,monospace;font-size:12.5px}\n.shell{display:grid;grid-template-columns:210px minmax(0,1fr);min-height:100vh}\n.side{position:sticky;top:0;height:100vh;display:flex;flex-direction:column;gap:22px;padding:20px 12px;background:var(--side);border-right:1px solid var(--line)}\n.brand,.login-brand{display:flex;align-items:center;gap:10px;padding:0 8px;font-weight:800;letter-spacing:1px}\n.brand-mark{display:grid;place-items:center;width:30px;height:30px;border-radius:8px;background:var(--acc);color:var(--on)}.brand-mark svg{fill:currentColor;stroke:none;width:14px}\n.nav{display:flex;flex-direction:column;gap:2px}.nav a{display:flex;align-items:center;gap:10px;padding:9px 12px;border-radius:8px;color:var(--sub);text-decoration:none}\n.nav a:hover{background:var(--soft)}.nav a.on{background:var(--tint);color:var(--acc);font-weight:700}.nav a.dot::after{content:\"\";width:6px;height:6px;border-radius:9px;background:var(--err);margin-left:auto}\n.side-foot{margin-top:auto;display:flex;align-items:center;justify-content:space-between;padding:0 8px}\n.conn{display:flex;align-items:center;gap:7px;font-size:12px;color:var(--sub)}.conn i{width:7px;height:7px;border-radius:9px;background:var(--ok)}.conn.warn i{background:var(--warn)}\nmain{width:100%;max-width:980px;padding:0 28px 40px}\n.head{display:flex;justify-content:space-between;align-items:center;min-height:68px}\n.view{display:none}.view.on{display:block}\n.card{background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:18px;margin-bottom:14px}\n.card-head{display:flex;justify-content:space-between;align-items:center;gap:12px}.card-title>div{min-width:0}\n.card-sub,.hint,.user-meta,.device-meta,.tmdb-result-meta,.tmdb-switch-copy small{color:var(--dim);font-size:12px}.hint{margin-top:10px}\n.tag{padding:2px 9px;border-radius:99px;background:var(--soft);color:var(--sub);font-size:11.5px;white-space:nowrap}.tag.ok{color:var(--ok)}.tag.warn{color:var(--warn)}.tag.err{color:var(--err)}\n.nums{display:grid;grid-template-columns:repeat(3,1fr);gap:1px;background:var(--line);border:1px solid var(--line);border-radius:12px;overflow:hidden;margin-bottom:14px}\n.nums div{background:var(--panel);padding:16px 18px}.nums b{display:block;font-size:26px;font-variant-numeric:tabular-nums;line-height:1.3}.nums span{color:var(--dim);font-size:12px}\n.addr{display:flex;align-items:center;justify-content:space-between;gap:12px}.addr code{display:block;font-size:15px;overflow-wrap:anywhere}\n.lib-list{margin-top:8px}.lib-row{display:grid;grid-template-columns:1fr 90px 110px 150px;gap:10px;align-items:center;padding:10px 0;border-top:1px solid var(--line)}\n.lib-head{color:var(--dim);font-size:12px;border:0}.lib-count,.lib-watermark{text-align:right;font-variant-numeric:tabular-nums}.lib-watermark{color:var(--dim);font-size:12px}\n.lib-name i{display:block;height:3px;margin-top:5px;border-radius:3px;background:var(--acc);min-width:3px}\n.setting-row,.form-grid,.tmdb-search{display:flex;gap:10px;align-items:flex-end;margin-top:14px;flex-wrap:wrap}\n.field{flex:1;min-width:170px;display:flex;flex-direction:column;gap:5px;font-size:12px;color:var(--sub)}\ninput{height:38px;width:100%;padding:0 11px;border:1px solid var(--line);border-radius:8px;background:var(--bg);font-size:14px}input:focus{outline:2px solid var(--acc);border-color:transparent}\n.btn,.ghost,.danger{display:inline-flex;align-items:center;justify-content:center;gap:6px;min-height:38px;padding:0 15px;border-radius:8px;border:1px solid var(--line);background:none;font-weight:600;font-size:13px;white-space:nowrap}\n.btn{background:var(--acc);border-color:var(--acc);color:var(--on)}.ghost:hover{background:var(--soft)}.danger{color:var(--err)}.sm{min-height:30px;padding:0 10px;font-size:12px}\n.icon-btn{background:none;border:0;color:var(--dim)}\n.form-msg,.err{font-size:12px;margin-top:6px;color:var(--dim)}.err,.form-msg.err{color:var(--err)}.form-msg.ok{color:var(--ok)}\n.user-list{margin-top:10px}.user-row,.device-row,.tmdb-result{display:flex;justify-content:space-between;align-items:center;gap:12px;padding:11px 0;border-top:1px solid var(--line);flex-wrap:wrap}\n.tmdb-result-main{flex:1;min-width:0;overflow-wrap:break-word}\n.tmdb-result-name a{color:inherit;text-decoration:none}\n.tmdb-result-name a:hover{text-decoration:underline}\n.tmdb-result-meta{word-break:keep-all}\n.field>span:first-child{word-break:keep-all}\n.hint a{color:inherit;text-decoration:underline}\n#qualityBlockedCard.collapsed .quality-search,#qualityBlockedCard.collapsed #qualityBlockedBox{display:none}\n.user-main{display:flex;gap:10px;align-items:center}.avatar{width:32px;height:32px;display:grid;place-items:center;border-radius:99px;background:var(--tint);color:var(--acc);font-weight:700}\n.user-actions,.device-actions,.tmdb-result-actions,.upd-actions,.tmdb-actions,.modal-actions{display:flex;gap:8px;flex-wrap:wrap}.upd-actions,.tmdb-actions{margin-top:12px}.modal-actions{justify-content:flex-end;margin-top:16px}\n.empty{padding:20px;text-align:center;color:var(--dim)}\n.tmdb-switch-row{display:flex;justify-content:space-between;align-items:center;margin-top:14px;gap:12px}.tmdb-switch-copy b,.tmdb-switch-copy small{display:block}.tmdb-switch-row input{width:18px;height:18px;accent-color:var(--acc)}\n.tmdb-meter{margin-top:14px}.tmdb-meter-head,.tmdb-state,.upd-status{display:flex;justify-content:space-between;gap:10px;font-size:12px;color:var(--sub);margin-top:8px}\n.tmdb-bar,.upd-bar{height:6px;margin-top:8px;background:var(--soft);border-radius:9px;overflow:hidden}.tmdb-bar i,.upd-bar i{display:block;height:100%;background:var(--acc)}.upd-bar.ok i{background:var(--ok)}.upd-bar.err i{background:var(--err)}\n.tmdb-failed-list{max-height:260px;overflow:auto}.upd-top,.upd-changelog{margin-top:12px;color:var(--sub);font-size:12px}\n.upd-log,.upd-changelog pre{margin-top:10px;padding:12px;max-height:180px;overflow:auto;border-radius:8px;background:var(--bg);color:var(--sub);font:12px/1.6 ui-monospace,Menlo,monospace;white-space:pre-wrap;word-break:break-all}\n#logBox{max-height:420px!important}.check{display:flex;gap:6px;align-items:center;margin-left:auto;font-size:12px;color:var(--sub)}.check input{width:auto;height:auto}\n.spinner,.upd-mini-spin{display:inline-block;width:13px;height:13px;border:2px solid var(--line);border-top-color:var(--acc);border-radius:9px;animation:s .8s linear infinite}@keyframes s{to{transform:rotate(360deg)}}\n.boot,.login-wrap{min-height:100vh;display:grid;place-items:center;padding:20px}\n.login-card,.modal-card{width:min(100%,400px);margin:auto;background:var(--panel);border:1px solid var(--line);border-radius:14px;padding:24px}.login-card h1{margin:20px 0 4px}.login-desc,.modal-card p{color:var(--sub);font-size:12.5px}.login-form{margin-top:16px}.login-btn{width:100%;margin-top:12px}\n.modal-mask{position:fixed;inset:0;z-index:20;display:grid;place-items:center;grid-template-columns:minmax(0,1fr);padding:20px;background:#0008;overflow-y:auto}.modal-card .field{margin-top:12px}\n.toast{position:fixed;left:50%;bottom:80px;transform:translateX(-50%);padding:9px 16px;border-radius:8px;background:var(--txt);color:var(--bg);opacity:0;pointer-events:none;z-index:30}.toast.show{opacity:1}\n@media(max-width:700px){.shell{display:block}.side{position:static;height:auto;flex-direction:row;justify-content:space-between;padding:10px 8px;border:0;border-bottom:1px solid var(--line)}\n.side-foot{margin:0;gap:12px}.nav{position:fixed;z-index:10;left:0;right:0;bottom:0;flex-direction:row;background:var(--side);border-top:1px solid var(--line);padding:6px 6px calc(6px + env(safe-area-inset-bottom))}.nav a{flex:1;flex-direction:column;gap:2px;font-size:11px;padding:6px;white-space:nowrap}.nav a.dot::after{position:absolute;margin:0 0 0 30px}\nmain{padding:0 12px 90px}.nums div{padding:12px}.nums b{font-size:19px}.lib-row{grid-template-columns:1fr 70px 80px}.lib-watermark{display:none}}\n/* 今日入库海报墙 */\n.ball{position:fixed;z-index:15;right:24px;bottom:24px;width:58px;height:58px;display:flex;flex-direction:column;align-items:center;justify-content:center;border:0;border-radius:50%;background:var(--acc);color:var(--on);font-size:11px;font-weight:700;line-height:1.3;box-shadow:0 6px 18px #0004}\n@media(max-width:700px){.ball{right:14px;bottom:calc(76px + env(safe-area-inset-bottom))}}\n.today-search,.quality-search{display:flex;gap:8px;margin-bottom:14px}.today-search input,.quality-search input{flex:1;min-width:0}\n.quality-blocked{margin-top:14px}\n.chips{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:14px}.chips .on{background:var(--tint);border-color:var(--acc);color:var(--acc)}\n.posters{display:grid;grid-template-columns:repeat(auto-fill,minmax(130px,1fr));gap:18px 12px}\n.poster{min-width:0;cursor:pointer}.poster>div{position:relative;aspect-ratio:2/3;display:grid;place-items:center;padding:10px;overflow:hidden;border-radius:8px;background:var(--soft);color:var(--dim);text-align:center}\n.poster img{position:absolute;inset:0;width:100%;height:100%;object-fit:cover}\n.poster figcaption{margin-top:6px}.poster b,.poster small{display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.poster small{color:var(--dim);font-size:12px}\n.more{margin-top:18px;text-align:center}\n@media(max-width:700px){.posters{grid-template-columns:repeat(3,minmax(0,1fr));gap:14px 8px}}\n/* 质感层：沿用同一套色板，补层次、间距和反馈 */\n:root{--edge:#1b1a1712;--lift:0 1px 2px #1b1a170a,0 8px 24px -12px #1b1a1724}\n@media(prefers-color-scheme:dark){:root{--edge:#ffffff12;--lift:inset 0 1px 0 #ffffff0a,0 10px 28px -14px #000c}}\nbody{-webkit-font-smoothing:antialiased;letter-spacing:.01em}\nh1{font-size:26px;font-weight:750;letter-spacing:-.01em}h2{font-size:15px}\nmain{max-width:1060px;padding:0 36px 56px}.head{min-height:88px}\n.card,.nums,.login-card,.modal-card{border-color:var(--edge);border-radius:16px;box-shadow:var(--lift)}\n.card{padding:22px;margin-bottom:16px}.card-sub{margin-top:2px}\n.nums{margin-bottom:16px;background:var(--edge)}.nums div{padding:20px 22px}.nums b{font-size:32px;font-weight:700;letter-spacing:-.02em;margin-top:4px}\n.side{gap:28px;padding:24px 14px}.nav{gap:4px}.nav a{padding:10px 12px;border-radius:10px}\n.nav a.on{background:var(--panel);box-shadow:var(--lift)}\n.brand-mark{border-radius:10px;width:32px;height:32px}\n.btn,.ghost,.danger,input,.nav a,.ball,.poster>div{transition:background-color .15s,border-color .15s,box-shadow .15s,filter .15s,transform .15s}\n.btn,.ghost,.danger{border-radius:10px}.btn:hover:not(:disabled){filter:brightness(1.07)}\n.btn:active:not(:disabled),.ghost:active:not(:disabled),.danger:active:not(:disabled),.ball:active{transform:scale(.97)}\n.danger:hover{background:color-mix(in srgb,var(--err) 9%,transparent)}\n:focus-visible{outline:2px solid var(--acc);outline-offset:2px}\ninput{height:42px;border-radius:10px}input:focus{outline:0;border-color:var(--acc);box-shadow:0 0 0 3px var(--tint)}\n.tag{padding:3px 10px;font-weight:600}\n.lib-row{padding:13px 0;border-color:var(--edge)}.lib-name i{height:4px;margin-top:7px;opacity:.85}\n.user-row,.device-row,.tmdb-result{padding:14px 0;border-color:var(--edge)}\n.toast{border-radius:99px;box-shadow:var(--lift)}.modal-mask{background:#0009;backdrop-filter:blur(6px)}\n.chips .sm{border-radius:99px;min-height:34px;padding:0 14px}.chips .on{background:var(--txt);border-color:var(--txt);color:var(--bg)}\n.posters{grid-template-columns:repeat(auto-fill,minmax(148px,1fr));gap:24px 16px}\n.poster>div{border-radius:12px;box-shadow:var(--lift)}.poster>div::after{content:\"\";position:absolute;inset:0;border-radius:inherit;box-shadow:inset 0 0 0 1px #ffffff1a}\n.poster figcaption{margin-top:9px}.poster b{font-weight:600}\n@media(hover:hover){.poster:hover>div{transform:translateY(-3px)}}\n.poster:active>div{transform:scale(.97)}\n/* 今日入库详情弹窗 */\n.detail-card{position:relative;width:min(100%,560px);padding:20px}\n.detail-close{position:absolute;top:10px;right:10px;font-size:18px;line-height:1;padding:6px}\n.detail-top{display:flex;gap:16px;align-items:flex-start}\n.detail-poster{flex:0 0 120px;position:relative;aspect-ratio:2/3;display:grid;place-items:center;padding:8px;overflow:hidden;border-radius:10px;background:var(--soft);color:var(--dim);text-align:center;font-size:13px}\n.detail-poster img{position:absolute;inset:0;width:100%;height:100%;object-fit:cover}\n.detail-head{min-width:0;overflow-wrap:break-word}\n.detail-head h3{margin:2px 0 6px;font-size:18px}\n.detail-en{color:var(--dim);font-size:12.5px;margin:0 0 6px}\n.detail-sub,.detail-rem{color:var(--sub);font-size:13px;margin:4px 0}\n.detail-meta{display:grid;grid-template-columns:1fr 1fr;gap:8px 16px;margin-top:16px}\n.detail-meta div{display:flex;gap:8px;min-width:0}\n.detail-meta span{flex:0 0 auto;color:var(--dim);font-size:12.5px}\n.detail-meta b{font-weight:500;font-size:13px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}\n.detail-actions{display:flex;justify-content:flex-end;margin-top:18px}\n@keyframes maskIn{from{opacity:0}to{opacity:1}}\n@keyframes cardIn{from{opacity:0;transform:translateY(10px) scale(.97)}to{opacity:1;transform:translateY(0) scale(1)}}\n@keyframes maskOut{from{opacity:1}to{opacity:0}}\n@keyframes cardOut{from{opacity:1;transform:translateY(0) scale(1)}to{opacity:0;transform:translateY(8px) scale(.97)}}\n.modal-mask.open{animation:maskIn .18s ease-out}\n.modal-mask.open .modal-card{animation:cardIn .2s ease-out}\n.modal-mask.closing{animation:maskOut .15s ease-in forwards}\n.modal-mask.closing .modal-card{animation:cardOut .15s ease-in forwards}\n@media(max-width:700px){.detail-poster{flex-basis:96px}.detail-meta{grid-template-columns:1fr}}\n@media(max-width:700px){h1{font-size:24px}main{padding:0 14px 110px}.head{min-height:72px}\n.side{position:sticky;top:0;z-index:12;padding:12px 10px}\n.chips{flex-wrap:nowrap;overflow-x:auto;scrollbar-width:none}.chips .sm{flex:none}\n.nav{position:fixed;padding:6px 8px calc(6px + env(safe-area-inset-bottom))}.nav a.on{box-shadow:none;background:var(--tint)}\n.card{padding:16px}.nums div{padding:14px}.nums b{font-size:22px}\n.posters{grid-template-columns:repeat(3,minmax(0,1fr));gap:18px 10px}.poster>div{border-radius:10px}.poster b{font-size:13px}.poster small{font-size:11px}\n.poster small em{display:none}}\n@media(prefers-reduced-motion:reduce){*{transition:none!important;animation:none!important}}\n/* 今日入库：条目少时放大展示，避免大面积留白 */\n.posters.solo{display:block;max-width:560px}\n.posters.solo .poster{display:flex;gap:14px;align-items:flex-start}\n.posters.solo .poster>div{flex:0 0 148px}\n.posters.solo .poster figcaption{margin-top:6px;min-width:0}\n.posters.solo .poster b{white-space:normal;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;font-size:15px;line-height:1.4}\n.posters.solo .poster small{white-space:normal;font-size:12px;line-height:1.5}\n@media(max-width:700px){.posters.few{grid-template-columns:repeat(2,minmax(0,1fr))}}\n/* 今日入库切换筛选：旧列表淡出、新列表淡入，点下去立刻有反馈 */\n.posters{transition:opacity .18s ease,transform .18s ease}\n#todayBox.switching .posters{opacity:.32;transform:translateY(4px)}\n@media(prefers-reduced-motion:reduce){#todayBox.switching .posters{opacity:1;transform:none}}\n</style></head>\n<body><div class=\"app\" id=\"app\"><div class=\"boot\"><span class=\"spinner\"></span>加载中…</div></div>\n<script>\nvar app=document.getElementById('app');\nvar state=null;\nvar tmdbQuery='', tmdbResults=[], tmdbSearched=false;\nvar ICO={\n play:'<svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><path d=\"M8 5v14l11-7z\"/></svg>',\n sync:'<svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><path d=\"M20 11a8 8 0 0 0-14.9-3M4 5v4h4\"/><path d=\"M4 13a8 8 0 0 0 14.9 3M20 19v-4h-4\"/></svg>',\n server:'<svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><rect x=\"3\" y=\"4\" width=\"18\" height=\"6\" rx=\"2\"/><rect x=\"3\" y=\"14\" width=\"18\" height=\"6\" rx=\"2\"/><path d=\"M7 7h.01M7 17h.01\"/></svg>',\n users:'<svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><path d=\"M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2\"/><circle cx=\"9\" cy=\"7\" r=\"4\"/><path d=\"M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75\"/></svg>',\n plus:'<svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><path d=\"M12 5v14M5 12h14\"/></svg>',\n  tmdb:'<svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><circle cx=\"12\" cy=\"12\" r=\"8.5\"/><path d=\"M8 12h8M12 8v8\"/><path d=\"M12 3.5v2M12 18.5v2M3.5 12h2M18.5 12h2\"/></svg>',\n shield:'<svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><path d=\"M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z\"/></svg>',\n logout:'<svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><path d=\"M10 17l5-5-5-5\"/><path d=\"M15 12H3\"/><path d=\"M21 19V5a2 2 0 0 0-2-2h-6\"/></svg>'\n};\nfunction esc(v){return String(v==null?'':v).replace(/[&<>\"']/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','\"':'&quot;',\"'\":'&#39;'}[c];});}\nfunction fmt(n){return Number(n||0).toLocaleString('zh-CN');}\nfunction when(v){if(!v)return '未完成';var d=new Date(v);return isNaN(d.getTime())?String(v):d.toLocaleString('zh-CN');}\nasync function api(path,opts){\n  opts=opts||{};\n  var r=await fetch(path,Object.assign({headers:{'Content-Type':'application/json'},credentials:'same-origin'},opts));\n  var d={};try{d=await r.json();}catch(e){}\n  if(!r.ok)throw new Error(d.ErrorMessage||('HTTP '+r.status));\n  return d;\n}\nfunction loginView(msg){\n  app.innerHTML='<div class=\"login-wrap\"><div class=\"login-card\">'+\n    '<div class=\"login-brand\"><span class=\"brand-mark\">'+ICO.play+'</span><span class=\"brand-copy\"><span class=\"brand-title\">FAKEMBY</span></span></div>'+\n    '<h1>管理面板</h1><p class=\"login-desc\">输入部署时设置的面板管理密码。它不是 Emby 播放账号密码。</p>'+\n    '<form class=\"login-form\" onsubmit=\"doLogin(event)\"><label class=\"field\"><span>面板管理密码</span><input id=\"pw\" type=\"password\" autocomplete=\"current-password\" placeholder=\"输入管理密码\" required autofocus></label>'+\n    '<button class=\"btn login-btn\" id=\"loginBtn\" type=\"submit\">进入面板</button></form>'+\n    '<p class=\"err\" id=\"loginErr\">'+esc(msg||'')+'</p><p class=\"login-foot\">本地媒体库 · 多账号 · 同步管理</p></div></div>';\n}\nasync function doLogin(e){\n  if(e)e.preventDefault();\n  var pw=document.getElementById('pw');var btn=document.getElementById('loginBtn');\n  btn.disabled=true;btn.textContent='验证中…';\n  try{await api('/panel/api/login',{method:'POST',body:JSON.stringify({password:pw.value})});await main();}\n  catch(ex){loginView(ex.message||'登录失败');}\n}\nfunction tmdbTypeLabel(type){return ({1:'电影',2:'连续剧',3:'综艺',4:'动漫'})[Number(type)]||'';}\nfunction tmdbCard(t){\n  t=t||{};var full=t.full||{},inc=t.incremental||{};\n  var enabled=!!t.enabled,keySet=!!t.keySet;\n  var eligible=Number(t.eligible||0),matched=Number(t.matched||0),matchedToday=Number(t.matchedToday||0);\n  var pct=eligible?Math.min(100,Math.round(matched*100/eligible)):0;\n  var running=!!full.running,done=!!full.done,started=!!full.started;\n  var tag=enabled?(running?'全量匹配中':(keySet?'已开启':'缺少 Key')):'未开启';\n  var tagClass=!enabled?'':(running?'warn':(keySet?'ok':'err'));\n  var fullTotal=Number(full.total||eligible)||0;\n  var fullLabel=running?'全量匹配中':(done?'全量已完成':(started?'全量已暂停':'全量未开始'));\n  var fullDetail=running?('已处理 '+fmt(full.processed||0)+(fullTotal?' / '+fmt(fullTotal):'')):(done?'新入库和旧库都已跑过一遍':(started?'上次中断在全量游标处':'开启后从新入库倒序开始'));\n  var startLabel=running?'匹配中…':(done?'重新全量':(started?'继续全量':'开始全量'));\n  var failed=Number(t.failedCount||0),retry=t.retry||{},retryRunning=!!retry.running;\n  var err=full.error||inc.error||retry.error||'';\n  return '<section class=\"card\"><div class=\"card-head\"><div class=\"card-title\"><div><h2>TMDB 聚合匹配</h2><p class=\"card-sub\">为电影、连续剧、动漫、综艺写入 TMDB ID，Forward / Rex 才能按作品聚合</p></div></div><span class=\"tag '+tagClass+'\">'+tag+'</span></div>'+\n    '<label class=\"tmdb-switch-row\"><span class=\"tmdb-switch-copy\"><b>开启 TMDB 聚合匹配</b><small>关闭后不再向播放器输出 Tmdb，但已保存的匹配不会删除</small></span><input id=\"tmdbToggle\" type=\"checkbox\" '+(enabled?'checked':'')+' onchange=\"toggleTmdb(this.checked)\"></label>'+\n    '<form class=\"setting-row\" onsubmit=\"saveTmdbKey(event)\"><label class=\"field\"><span>TMDB API Key</span><input id=\"tmdbKey\" type=\"password\" autocomplete=\"off\" placeholder=\"'+(keySet?'已配置，留空不修改':'填写 v3 API Key 或 v4 Read Token')+'\"></label><button class=\"btn\" id=\"tmdbKeyBtn\" type=\"submit\">保存 Key</button></form>'+\n    '<p class=\"hint\">Key 加密保存在本机，不回显。首次开启自动全量匹配，之后只补新增条目。</p>'+\n    (!enabled?(err?'<p class=\"form-msg err\">'+esc(err)+'</p>':'')+'</section>':\n    '<div class=\"tmdb-meter\"><div class=\"tmdb-meter-head\"><span>已匹配 <b>'+fmt(matched)+'</b> / '+fmt(eligible)+' 条 <span style=\"color:#e5484d\">今日 +'+fmt(matchedToday)+'</span></span><span>'+pct+'%</span></div><div class=\"tmdb-bar\"><i style=\"width:'+pct+'%\"></i></div></div>'+\n    '<div class=\"tmdb-state\"><span>'+fullLabel+' · '+fullDetail+'</span><span>'+(running&&full.current?'正在：'+esc(full.current):'')+'</span></div>'+\n    '<div class=\"tmdb-actions\"><button class=\"btn\" type=\"button\" onclick=\"startTmdbFull()\" '+(running||!enabled?'disabled':'')+'>'+startLabel+'</button><button class=\"ghost\" type=\"button\" onclick=\"stopTmdbFull()\" '+(running?'':'disabled')+'>停止全量</button><button class=\"ghost\" type=\"button\" onclick=\"retryTmdbFailed()\" '+(retryRunning||!enabled||!keySet||failed<=0?'disabled':'')+'>'+(retryRunning?'重试中 '+fmt(retry.processed||0)+'/'+fmt(retry.total||failed):'重试失败项 '+fmt(failed))+'</button>'+(retryRunning?'<button class=\"ghost\" type=\"button\" onclick=\"stopTmdbRetry()\">停止重试</button>':'')+'<button class=\"ghost\" type=\"button\" onclick=\"main()\">刷新状态</button></div>'+\n    (failed>0||retryRunning?'<div class=\"tmdb-state\"><span>待重试 <b>'+fmt(failed)+'</b> 条'+(retryRunning?' · 重试已处理 '+fmt(retry.processed||0)+'，成功 '+fmt(retry.matched||0):'')+'</span><span>'+(retry.current?'正在：'+esc(retry.current):'')+'</span></div>':'')+\n    (failed>0&&(t.failedItems||[]).length?'<div class=\"tmdb-results tmdb-failed-list\">'+(t.failedItems||[]).map(function(it){\n      return '<div class=\"tmdb-result\"><div class=\"tmdb-result-main\"><div class=\"tmdb-result-name\">'+esc(it.name)+'</div><div class=\"tmdb-result-meta\">'+esc(it.error||'未匹配')+' · 已试 '+fmt(it.attempts||1)+' 次</div></div><div class=\"tmdb-result-actions\"><button class=\"ghost sm\" type=\"button\" onclick=\"retryTmdbOne('+Number(it.vodId)+',this)\" '+(retryRunning||!enabled||!keySet?'disabled':'')+'>重试</button></div></div>';\n    }).join('')+'</div>':'')+\n    (err?'<p class=\"form-msg err\">'+esc(err)+'</p>':'')+\n    '<form class=\"tmdb-search\" onsubmit=\"searchTmdb(event)\"><label class=\"field\"><span>搜索本地库并单独匹配</span><input id=\"tmdbSearch\" value=\"'+esc(tmdbQuery)+'\" placeholder=\"输入电影 / 剧集名称\" autocomplete=\"off\"></label><button class=\"btn\" type=\"submit\" id=\"tmdbSearchBtn\">搜索</button></form>'+\n    '<div class=\"tmdb-results\" id=\"tmdbResults\"></div>'+\n    '<p class=\"hint\">匹配有误时点「指定 ID」修正。</p></section>');\n}\nfunction qualityNums(q){\n  q=q||{};var minW=Number(q.minWidth||1920);\n  return '<div class=\"nums\"><div><span>已探测</span><b>'+fmt(q.probed||0)+'</b></div><div><span>已屏蔽</span><b>'+fmt(q.blocked||0)+'</b></div><div><span>阈值</span><b>'+fmt(minW)+'px</b></div></div>';\n}\nfunction qualityCard(q){\n  q=q||{};var running=!!q.running,done=!!q.done,started=!!q.started;\n  var minW=Number(q.minWidth||1920);\n  var tag=running?'探测中':(done?'已探完':(started?'已中断':'未开始'));\n  var tagCls=running?'warn':(done?'ok':(started?'warn':''));\n  return '<section class=\"card\"><div class=\"card-head\"><div class=\"card-title\"><div><h2>画质屏蔽</h2><p class=\"card-sub\">探测真实分辨率，等效宽度低于阈值的条目不进入播放器列表（宽银幕片按高度折算，不误杀）</p></div></div><span class=\"tag '+tagCls+'\">'+tag+'</span></div>'+\n  (running&&q.current?'<p class=\"hint\">正在探测：'+esc(q.current)+'</p>':'')+\n  '<div class=\"tmdb-actions\"><button class=\"btn\" type=\"button\" onclick=\"startQualityProbe('+(done?'true':'false')+')\" '+(running?'disabled':'')+'>'+(running?'探测中…':(done?'重新探测':(started?'继续探测':'开始探测')))+'</button><button class=\"ghost\" type=\"button\" onclick=\"stopQualityProbe()\" '+(running?'':'disabled')+'>停止探测</button><button class=\"ghost\" type=\"button\" onclick=\"main()\">刷新状态</button></div>'+\n  '<form class=\"setting-row\" onsubmit=\"saveQualityMinWidth(event)\"><label class=\"field\"><span>屏蔽阈值（等效宽度 px，720p 及以下屏蔽）</span><input id=\"qualityMinWidth\" type=\"number\" min=\"0\" max=\"3840\" step=\"1\" value=\"'+minW+'\"></label><button class=\"btn\" type=\"submit\">保存阈值</button></form>'+\n  '<p class=\"hint\">只对已探测的条目生效；未探测的暂时保留，后台探测会逐步覆盖全库。改阈值立即生效，不用重启。</p></section>';\n}\nasync function startQualityProbe(reset){try{await api('/panel/api/quality/start',{method:'POST',body:JSON.stringify({reset:!!reset})});await main();toast('画质探测已启动','ok');}catch(ex){toast(ex.message,'err');}}\nasync function stopQualityProbe(){try{await api('/panel/api/quality/stop',{method:'POST'});toast('已请求停止画质探测','ok');await main();}catch(ex){toast(ex.message,'err');}}\nasync function saveQualityMinWidth(e){e.preventDefault();var v=document.getElementById('qualityMinWidth');try{await api('/panel/api/quality/min-width',{method:'POST',body:JSON.stringify({width:Number(v.value)||0})});await main();toast('阈值已保存','ok');}catch(ex){toast(ex.message,'err');}}\nvar qualityBlockedShown=false,qualityBlockedList=[],qualityBlockedTotal=0,qualityBlockedSeq=0,qualityBlockedAutoDone=false,detailSeq=0;\nvar qualityBlockedSearch='',qualityBlockedSearchTimer=null;\nfunction onQualityBlockedSearchInput(v){\n  qualityBlockedSearch=String(v||'').trim();\n  clearTimeout(qualityBlockedSearchTimer);\n  if(!qualityBlockedSearch){loadQualityBlocked(false);return;}\n  qualityBlockedSearchTimer=setTimeout(function(){loadQualityBlocked(false);},300);\n}\nfunction clearQualityBlockedSearch(){\n  qualityBlockedSearch='';var inp=document.getElementById('qualityBlockedSearchInput');if(inp)inp.value='';\n  loadQualityBlocked(false);\n}\nfunction toggleQualityBlocked(){\n  qualityBlockedShown=!qualityBlockedShown;\n  if(qualityBlockedShown)loadQualityBlocked(false);else renderQualityBlocked();\n  syncQualityToggleBtn();\n}\n/* 卡片在 main() 里才重渲染，点“查看/收起”与自动展开之间按钮文案会滞后，单独同步一次。 */\nfunction syncQualityToggleBtn(){\n  var b=document.querySelector('[onclick=\"toggleQualityBlocked()\"]');\n  if(!b)return;\n  var n=(state&&state.quality)?Number(state.quality.blocked||0):0;\n  b.textContent=(qualityBlockedShown?'收起已屏蔽':'查看已屏蔽')+'（'+fmt(n)+'）';\n}\nasync function loadQualityBlocked(more){\n  var box=document.getElementById('qualityBlockedBox');if(!box)return;\n  var seq=++qualityBlockedSeq;\n  try{\n    var d=await api('/panel/api/quality/blocked?start='+(more?qualityBlockedList.length:0)+(qualityBlockedSearch?'&q='+encodeURIComponent(qualityBlockedSearch):''));\n    if(seq!==qualityBlockedSeq)return;\n    qualityBlockedList=more?qualityBlockedList.concat(d.items):d.items;\n    qualityBlockedTotal=d.total;\n    renderQualityBlocked();\n  }catch(e){if(seq===qualityBlockedSeq)box.innerHTML='<div class=\"empty\">加载失败：'+esc(e.message)+'</div>';}\n}\nfunction renderQualityBlocked(){\n  var card=document.getElementById('qualityBlockedCard');if(card)card.classList.toggle('collapsed',!qualityBlockedShown);\n  var box=document.getElementById('qualityBlockedBox');if(!box)return;\n  if(!qualityBlockedShown){box.innerHTML='';return;}\n  var rows=qualityBlockedList.map(function(it){\n    var t=new Date(it.probedAt),p=function(n){return String(n).padStart(2,'0');};\n    var meta=(it.year?it.year+' · ':'')+it.width+'×'+it.height+'（等效 '+it.effWidth+'）'+(it.remarks?' · '+esc(it.remarks):'')+' · '+(t.getMonth()+1)+'月'+t.getDate()+'日 '+p(t.getHours())+':'+p(t.getMinutes())+' 屏蔽';\n    return '<div class=\"tmdb-result\"><div class=\"tmdb-result-main\"><div class=\"tmdb-result-name\"><a href=\"javascript:void(0)\" onclick=\"openItemDetail('+Number(it.vodId)+')\">'+esc(it.name)+'</a></div><div class=\"tmdb-result-meta\">'+meta+'</div></div><div class=\"tmdb-result-actions\"><button class=\"ghost sm\" type=\"button\" onclick=\"unblockQuality('+Number(it.vodId)+',this)\">放出来</button></div></div>';\n  }).join('');\n  box.innerHTML=(qualityBlockedSearch?'<p class=\"hint\">搜索「'+esc(qualityBlockedSearch)+'」找到 '+fmt(qualityBlockedTotal)+' 条 · <a href=\"javascript:void(0)\" onclick=\"clearQualityBlockedSearch()\">清除搜索</a></p>':'')+'<div class=\"quality-blocked\">'+(rows||'<div class=\"empty\">'+(qualityBlockedSearch?'没有找到已屏蔽的「'+esc(qualityBlockedSearch)+'」':'没有被屏蔽的条目')+'</div>')+(qualityBlockedList.length<qualityBlockedTotal?'<div class=\"more\"><button type=\"button\" class=\"ghost\" onclick=\"this.disabled=true;loadQualityBlocked(true)\">加载更多</button></div>':'')+'</div>';\n}\nasync function unblockQuality(vodId,btn){\n  if(btn)btn.disabled=true;\n  try{\n    var d=await api('/panel/api/quality/unblock',{method:'POST',body:JSON.stringify({vodId:Number(vodId)})});\n    if(d&&d.quality&&state)state.quality=d.quality;\n    qualityBlockedList=qualityBlockedList.filter(function(it){return Number(it.vodId)!==Number(vodId);});\n    qualityBlockedTotal=Math.max(0,qualityBlockedTotal-1);\n    renderQualityBlocked();\n    syncQualityToggleBtn();\n    toast('已放出来，播放器列表里会重新出现','ok');\n  }catch(e){if(btn)btn.disabled=false;toast(e.message,'err');}\n}\nfunction renderTmdbResults(items){\n  var box=document.getElementById('tmdbResults');if(!box)return;\n  items=items||[];\n  if(!items.length){box.innerHTML='<div class=\"empty\">'+(tmdbSearched?'没有搜到，换个关键词试试':'搜索后会在这里显示结果')+'</div>';return;}\n  var enabled=!!(state&&state.tmdb&&state.tmdb.enabled);\n  box.innerHTML=items.map(function(it){\n    var cur=it.current;\n    var curText=cur?('TMDB '+esc(cur.tmdbId)+' · '+(cur.source==='manual'?'手动':'自动')):'未匹配';\n    return '<div class=\"tmdb-result\"><div class=\"tmdb-result-main\"><div class=\"tmdb-result-name\">'+esc(it.name)+'</div><div class=\"tmdb-result-meta\">'+esc(it.typeName||tmdbTypeLabel(it.type))+' · '+esc(it.year||'—')+' · '+curText+'</div></div><div class=\"tmdb-result-actions\"><button class=\"ghost sm js-tmdb-auto\" type=\"button\" data-id=\"'+esc(it.vodId)+'\" data-name=\"'+esc(it.name)+'\" '+(enabled?'':'disabled')+'>自动匹配</button><button class=\"ghost sm js-tmdb-manual\" type=\"button\" data-id=\"'+esc(it.vodId)+'\" data-name=\"'+esc(it.name)+'\" '+(enabled?'':'disabled')+'>'+(cur?'改 ID':'指定 ID')+'</button>'+(cur?'<button class=\"danger sm js-tmdb-clear\" type=\"button\" data-id=\"'+esc(it.vodId)+'\" data-name=\"'+esc(it.name)+'\">清除</button>':'')+'</div></div>';\n  }).join('');\n  document.querySelectorAll('.js-tmdb-auto').forEach(function(btn){btn.addEventListener('click',function(){autoTmdb(btn.dataset.id,btn.dataset.name,btn);});});\n  document.querySelectorAll('.js-tmdb-manual').forEach(function(btn){btn.addEventListener('click',function(){manualTmdb(btn.dataset.id,btn.dataset.name);});});\n  document.querySelectorAll('.js-tmdb-clear').forEach(function(btn){btn.addEventListener('click',function(){clearTmdb(btn.dataset.id,btn.dataset.name);});});\n}\nfunction updateTmdbResult(vodId,match){\n  for(var i=0;i<tmdbResults.length;i++)if(Number(tmdbResults[i].vodId)===Number(vodId)){\n    if(match)tmdbResults[i].current={tmdbId:String(match.tmdbId),mediaType:match.mediaType,season:match.season,source:match.source||'auto',title:match.title||''};\n    else tmdbResults[i].current=null;\n    break;\n  }\n}\nasync function saveTmdbKey(e){\n  e.preventDefault();\n  var input=document.getElementById('tmdbKey'),btn=document.getElementById('tmdbKeyBtn');\n  var key=input?input.value.trim():'';\n  if(!key){toast('请先填写 TMDB API Key','err');if(input)input.focus();return;}\n  btn.disabled=true;btn.textContent='验证中…';\n  try{await api('/panel/api/tmdb/config',{method:'POST',body:JSON.stringify({apiKey:key})});await main();toast('TMDB API Key 已保存','ok');}\n  catch(ex){toast(ex.message,'err');btn.disabled=false;btn.textContent='保存 Key';}\n}\nasync function toggleTmdb(checked){\n  var input=document.getElementById('tmdbKey');\n  var key=input?input.value.trim():'';\n  try{var body={enabled:!!checked};if(checked&&key)body.apiKey=key;await api('/panel/api/tmdb/config',{method:'POST',body:JSON.stringify(body)});await main();toast(checked?'TMDB 聚合匹配已开启':'TMDB 聚合匹配已关闭',checked?'ok':'');}\n  catch(ex){toast(ex.message,'err');await main();}\n}\nasync function retryTmdbOne(vodId,btn){\n  if(btn){btn.disabled=true;btn.textContent='重试中…';}\n  try{\n    var d=await api('/panel/api/tmdb/match',{method:'POST',body:JSON.stringify({vodId:Number(vodId)})});\n    toast('已匹配 TMDB '+d.match.tmdbId,'ok');await main();\n  }catch(ex){toast(ex.message,'err');if(btn){btn.disabled=false;btn.textContent='重试';}await main();}\n}\nasync function retryTmdbFailed(){\n  try{await api('/panel/api/tmdb/failed/retry',{method:'POST',body:'{}'});toast('已开始重试失败条目','ok');await main();setTimeout(main,2500);}\n  catch(ex){toast(ex.message,'err');}\n}\nasync function stopTmdbRetry(){\n  try{await api('/panel/api/tmdb/failed/stop',{method:'POST',body:'{}'});toast('已请求停止重试','ok');await main();}\n  catch(ex){toast(ex.message,'err');}\n}\nasync function startTmdbFull(){\n  var full=(state&&state.tmdb&&state.tmdb.full)||{};\n  try{await api('/panel/api/tmdb/full/start',{method:'POST',body:JSON.stringify({reset:!!full.done})});await main();toast(full.done?'已重新开始全量匹配':'全量匹配已启动','ok');}\n  catch(ex){toast(ex.message,'err');}\n}\nasync function stopTmdbFull(){\n  try{await api('/panel/api/tmdb/full/stop',{method:'POST'});toast('已请求停止全量，当前条目处理完就停','ok');await main();}\n  catch(ex){toast(ex.message,'err');}\n}\nasync function searchTmdb(e){\n  e.preventDefault();\n  var input=document.getElementById('tmdbSearch'),btn=document.getElementById('tmdbSearchBtn');\n  var q=input?input.value.trim():'';\n  tmdbQuery=q;\n  if(!q){tmdbResults=[];tmdbSearched=false;renderTmdbResults(tmdbResults);return;}\n  btn.disabled=true;btn.textContent='搜索中…';\n  try{var d=await api('/panel/api/tmdb/search?q='+encodeURIComponent(q));tmdbResults=d.items||[];tmdbSearched=true;renderTmdbResults(tmdbResults);}\n  catch(ex){toast(ex.message,'err');if(input)input.focus();}\n  finally{btn.disabled=false;btn.textContent='搜索';}\n}\nasync function autoTmdb(vodId,name,btn){\n  if(btn){btn.disabled=true;btn.textContent='匹配中…';}\n  try{\n    var d=await api('/panel/api/tmdb/match',{method:'POST',body:JSON.stringify({vodId:Number(vodId)})});\n    updateTmdbResult(vodId,d.match);await main();toast('「'+(name||'')+'」已匹配 TMDB '+d.match.tmdbId,'ok');\n  }catch(ex){toast(ex.message,'err');if(btn){btn.disabled=false;btn.textContent='自动匹配';}}\n}\nasync function manualTmdb(vodId,name){\n  var id=await openModal({title:'指定 TMDB ID',desc:'为「'+(name||'')+'」填写 TMDB 数字 ID。会自动判断电影或剧集；填错可重新修改。',input:true,inputType:'text',label:'TMDB ID',placeholder:'例如 12345',emptyMsg:'TMDB ID 不能为空',okText:'匹配'});\n  if(id===null)return;\n  try{\n    var d=await api('/panel/api/tmdb/match',{method:'POST',body:JSON.stringify({vodId:Number(vodId),tmdbId:String(id).trim()})});\n    updateTmdbResult(vodId,d.match);await main();toast('已指定 TMDB '+d.match.tmdbId,'ok');\n  }catch(ex){toast(ex.message,'err');}\n}\nasync function clearTmdb(vodId,name){\n  var ok=await openModal({title:'清除 TMDB 匹配',desc:'清除「'+(name||'')+'」的 TMDB ID 后，它不会再参与 Forward / Rex 聚合。',okText:'清除',danger:true});\n  if(!ok)return;\n  try{await api('/panel/api/tmdb/match',{method:'POST',body:JSON.stringify({vodId:Number(vodId),clear:true})});updateTmdbResult(vodId,null);await main();toast('已清除 TMDB 匹配','ok');}\n  catch(ex){toast(ex.message,'err');}\n}\nvar updState=null,updTimer=null,updPolling=false;\nfunction stopUpdTimer(){if(updTimer){clearInterval(updTimer);updTimer=null;}}\nfunction renderUpdateCard(u){\n  var box=document.getElementById('updateCardBody');if(!box)return;\n  u=u||{};updState=u;\n  var running=!!u.running,ok=u.ok,pct=Math.max(0,Math.min(100,Number(u.percent||0)));\n  var available=!!u.available&&!running;\n  var cls=running?'running':(ok===true?'ok':(ok===false?'err':''));\n  var tag=running?('更新中 '+pct+'%'):(ok===true?'已更新':(ok===false?(u.rolledBack?'已回滚':'更新失败'):(available?'有新版':(u.latest?'已是最新':'未检查'))));\n  var tagCls=running?'warn':(ok===true?'ok':(ok===false?'err':(available?'warn':'')));\n  var msg=u.message||(running?'正在更新…':(ok===true?'更新成功':(ok===false?'更新失败':(u.checkError?'检查更新失败':(available?'发现新版本，可以更新':(u.latest?'当前已是最新版本':'点击检查更新获取最新版本'))))));\n  var ver='当前版本 <b>v'+esc(u.current||state&&state.version||'--')+'</b>';\n  if(u.latest)ver+=' · 最新版本 <b>v'+esc(u.latest)+'</b>';\n  if(u.checkedAt)ver+=' · 检查于 '+esc(when(new Date(u.checkedAt).toISOString()));\n  if(u.checkError)ver+=' · <span style=\"color:var(--err)\">检查失败：'+esc(u.checkError)+'</span>';\n  var logs=(u.log||[]).slice(-30);\n  var html='<div class=\"card-head\"><div class=\"card-title\"><div><h2>在线更新</h2><p class=\"card-sub\">从 GitHub 拉取新版本</p></div></div><span class=\"tag '+tagCls+'\">'+tag+'</span></div>'+\n    '<div class=\"upd-top\"><div class=\"upd-ver\">'+ver+'</div></div>'+\n    (cls?'<div class=\"upd-bar '+cls+'\"><i style=\"width:'+pct+'%\"></i></div>':'')+\n    '<div class=\"upd-status\"><span class=\"upd-msg\">'+(running?'<span class=\"upd-mini-spin\"></span>':'')+esc(msg)+'</span><span class=\"upd-pct\">'+(running||ok===true||ok===false?pct+'%':'')+'</span></div>'+\n    '<div class=\"upd-actions\">'+\n      '<button class=\"ghost\" id=\"updCheckBtn\" type=\"button\" onclick=\"checkUpdate()\" '+(running?'disabled':'')+'>检查更新</button>'+\n      (running||available?'<button class=\"btn\" id=\"updStartBtn\" type=\"button\" onclick=\"startUpdate(false)\" '+(running?'disabled':'')+'>'+(running?'更新中…':'立即更新 v'+esc(u.latest))+'</button>':'')+\n      (!running&&u.latest&&!available?'<button class=\"ghost\" type=\"button\" onclick=\"startUpdate(true)\">重装最新版</button>':'')+\n    '</div>'+\n    (u.changelog?'<details class=\"upd-changelog\"><summary>查看更新日志</summary><pre>'+esc(u.changelog)+'</pre></details>':'')+\n    '<pre class=\"upd-log\" id=\"updLog\"'+(logs.length?'':' hidden')+'>'+esc(logs.join('\\n'))+'</pre>'+\n    '<p class=\"hint\">更新在后台执行，可关闭页面；失败自动回滚。</p>';\n  box.innerHTML=html;\n  var tab=document.querySelector('[data-tab=\"system\"]');if(tab)tab.classList.toggle('dot',available);\n}\nasync function pollUpdate(){\n  if(updPolling)return;updPolling=true;\n  try{\n    var u=await api('/panel/api/version');\n    if(state)state.update=u;renderUpdateCard(u);\n    if(u.running){try{localStorage.setItem('fakemby_update_pending','1');}catch(e){}}\n    else{\n      stopUpdTimer();try{localStorage.removeItem('fakemby_update_pending');}catch(e){}\n      if(u.ok===false)toast(u.message||'更新失败','err');\n    }\n  }catch(e){\n    if(updState&&updState.running)renderUpdateCard(Object.assign({},updState,{message:'服务正在重启，等待恢复后自动显示最新进度…'}));\n  }finally{updPolling=false;}\n}\nfunction ensureUpdatePoll(){\n  if(!updTimer)updTimer=setInterval(pollUpdate,1000);\n  pollUpdate();\n}\nasync function checkUpdate(){\n  if(updState&&updState.running)return;\n  var btn=document.getElementById('updCheckBtn');\n  if(btn){btn.disabled=true;btn.innerHTML='<span class=\"upd-mini-spin\"></span> 检查中…';}\n  try{\n    var u=await api('/panel/api/version?check=1');\n    if(state)state.update=u;renderUpdateCard(u);\n    toast(u.checkError?'检查失败：'+u.checkError:(u.available?'发现新版本 v'+u.latest:'已是最新版本'),u.checkError?'err':'ok');\n    if(u.running)ensureUpdatePoll();\n  }catch(e){toast(e.message||'检查失败','err');renderUpdateCard(updState||{});}\n}\nasync function startUpdate(force){\n  if(updState&&updState.running)return;\n  if(!force){\n    var ok=await openModal({title:'在线更新 FAKEMBY？',desc:'将下载最新版本并在后台重启服务。更新期间面板和播放器会短暂断开；可以关闭页面或锁屏，回来后自动显示真实进度，失败会自动回滚。',okText:'开始更新'});\n    if(!ok)return;\n  }\n  try{localStorage.setItem('fakemby_update_pending','1');}catch(e){}\n  var btn=document.getElementById('updStartBtn');\n  if(btn){btn.disabled=true;btn.innerHTML='<span class=\"upd-mini-spin\"></span> 启动中…';}\n  try{\n    var u=await api('/panel/api/update',{method:'POST',body:JSON.stringify({force:!!force})});\n    if(state)state.update=u;renderUpdateCard(u);ensureUpdatePoll();toast('已开始后台更新','ok');\n  }catch(e){\n    try{localStorage.removeItem('fakemby_update_pending');}catch(_){}\n    toast(e.message||'启动更新失败','err');renderUpdateCard(updState||{});\n  }\n}\nfunction autoCheckUpdate(){\n  if(updState&&updState.running)return;\n  var ts=Number(updState&&updState.checkedAt||0);\n  if(!updState||!ts||Date.now()-ts>6*3600000){\n    api('/panel/api/version?check=1').then(function(u){if(state)state.update=u;renderUpdateCard(u);if(u.running)ensureUpdatePoll();}).catch(function(){});\n  }\n}\nasync function openDevices(userId,name){\n  try{\n    var d=await api('/panel/api/sessions');\n    var rows=(d.items||[]).filter(function(s){return s.userId===userId;});\n    document.getElementById('devicesTitle').textContent='登录设备 · '+(name||'');\n    document.getElementById('devicesBody').innerHTML=(rows.length?rows.map(function(s){\n      var meta=[s.client||'未知客户端',s.deviceName||'',s.ip||'',s.lastSeenAt?'最近活跃 '+when(new Date(s.lastSeenAt).toISOString()):'',s.expiresAt?'到期 '+when(new Date(s.expiresAt).toISOString()):''].filter(Boolean).join(' · ');\n      return '<div class=\"device-row\"><div class=\"device-main\"><div class=\"device-name\">'+esc(s.deviceName||s.client||'未知设备')+'</div><div class=\"device-meta\">'+esc(meta)+'</div></div><div class=\"device-actions\"><button class=\"danger sm js-kick-one\" type=\"button\" data-id=\"'+esc(s.id)+'\">踢下线</button></div></div>';\n    }).join(''):'<div class=\"empty\">没有新版登录会话（旧版播放器凭证可通过下方“全部踢下线”失效）</div>')+\n      '<div class=\"modal-actions\" style=\"justify-content:space-between\"><button class=\"danger\" type=\"button\" id=\"devicesKickAll\">全部踢下线</button><button class=\"ghost\" type=\"button\" id=\"devicesCloseBtn\">关闭</button></div>';\n    document.getElementById('devicesMask').hidden=false;\n    document.querySelectorAll('.js-kick-one').forEach(function(btn){btn.addEventListener('click',async function(){\n      btn.disabled=true;\n      try{await api('/panel/api/sessions/'+encodeURIComponent(btn.dataset.id),{method:'DELETE'});toast('已踢下线','ok');openDevices(userId,name);main();}\n      catch(ex){toast(ex.message,'err');btn.disabled=false;}\n    });});\n    document.getElementById('devicesCloseBtn').onclick=function(){document.getElementById('devicesMask').hidden=true;};\n    document.getElementById('devicesKickAll').onclick=async function(){\n      if(!window.confirm('确定让「'+(name||'')+'」的所有设备（含旧版登录凭证）全部下线？'))return;\n      try{var r=await api('/panel/api/users/'+encodeURIComponent(userId)+'/sessions',{method:'DELETE'});document.getElementById('devicesMask').hidden=true;toast('已踢下线 '+(r.revoked||0)+' 个会话，旧凭证同时失效','ok');main();}\n      catch(ex){toast(ex.message,'err');}\n    };\n  }catch(ex){toast(ex.message,'err');}\n}\ndocument.addEventListener('visibilitychange',function(){\n  if(document.hidden)return;\n  var pending=false;try{pending=localStorage.getItem('fakemby_update_pending')==='1';}catch(e){}\n  if(pending||(updState&&updState.running))ensureUpdatePoll();\n});\nasync function main(){\n  var st;\n  try{st=await api('/panel/api/status');}catch(e){return loginView(e.message==='请先登录面板'?'':(e.message||''));}\n  state=st;\n  var libs=Object.entries(st.sync.libraries||{});\n  var running=!!st.sync.running;\n  var total=fmt(st.sync.totalItems);\n  var syncErr=!running&&st.sync.lastStats&&st.sync.lastStats.error||'';\n  var allDone=libs.every(function(p){return p[1]&&p[1].fullSyncDone;});\n  var syncTag=running?'同步进行中':(syncErr?'同步失败':(allDone?'已就绪':'未完成'));\n  var syncCls=syncErr?'err':(running||!allDone?'warn':'ok');\n  var last=esc(when(st.sync.lastSyncAt));\n  var max=Math.max.apply(null,[1].concat(libs.map(function(p){return p[1].count||0;})));\n  var libRows=libs.map(function(p){\n    var l=p[1],done=l.fullSyncDone;\n    return '<div class=\"lib-row\"><span class=\"lib-name\">'+esc(p[0])+'<i style=\"width:'+Math.round((l.count||0)*100/max)+'%\"></i></span><span class=\"lib-count\">'+fmt(l.count)+'</span><span><span class=\"tag '+(done?'ok':'warn')+'\">'+(done?'已全量':(l.nextPage||1)+'/'+(l.pagecount||'?'))+'</span></span><span class=\"lib-watermark\">'+esc(l.watermark||'—')+'</span></div>';\n  }).join('');\n  var users=(st.users||[]).map(function(u){\n    var initial=(u.username||'?').slice(0,1).toUpperCase();\n    return '<div class=\"user-row\"><div class=\"user-main\"><span class=\"avatar\">'+esc(initial)+'</span><div class=\"user-copy\"><div class=\"user-name\">'+esc(u.username)+'</div><div class=\"user-meta\">创建于 '+esc(when(u.created_at))+' · '+(Number(u.sessions||0)?fmt(u.sessions)+' 个活跃登录设备':'无新版登录会话')+'</div></div></div><div class=\"user-actions\"><button class=\"ghost sm js-devices\" type=\"button\" data-id=\"'+esc(u.id)+'\" data-name=\"'+esc(u.username)+'\">设备</button><button class=\"ghost sm js-reset\" type=\"button\" data-id=\"'+esc(u.id)+'\" data-name=\"'+esc(u.username)+'\">改密码</button><button class=\"danger sm js-del\" type=\"button\" data-id=\"'+esc(u.id)+'\" data-name=\"'+esc(u.username)+'\">删除</button></div></div>';\n  }).join('');\n  var today=st.sync.today||{added:0,updated:0};\n  var addr=location.origin;\n  function card(title,sub,extra,body){return '<section class=\"card\"><div class=\"card-head\"><div class=\"card-title\"><div><h2>'+title+'</h2><p class=\"card-sub\">'+sub+'</p></div></div>'+extra+'</div>'+body+'</section>';}\n  function view(id,title,body){return '<div class=\"view\" data-view=\"'+id+'\"><div class=\"head\"><h1>'+title+'</h1>'+(id==='home'?'<button class=\"btn js-sync\" type=\"button\" onclick=\"runSync()\" '+(running?'disabled':'')+'>'+ICO.sync+(running?'同步中…':'立即同步')+'</button>':'')+'</div>'+body+'</div>';}\n  var icons={home:ICO.server,today:ICO.plus,quality:ICO.shield,tmdb:ICO.tmdb,users:ICO.users,system:ICO.sync};\n  var keep={};['nu','np','tmdbKey','todaySearchInput','qualityMinWidth','qualityBlockedSearchInput','tmdbSearch','serverNameInput'].forEach(function(id){var el=document.getElementById(id);if(el&&el.value)keep[id]=el.value;});\n  app.innerHTML='<div class=\"shell\"><aside class=\"side\"><div class=\"brand\"><span class=\"brand-mark\">'+ICO.play+'</span>FAKEMBY</div>'+\n  '<nav class=\"nav\">'+TABS.map(function(t){return '<a href=\"#'+t[0]+'\" data-tab=\"'+t[0]+'\">'+icons[t[0]]+'<span>'+t[1]+'</span></a>';}).join('')+'</nav>'+\n  '<div class=\"side-foot\"><span class=\"conn'+(running?' warn':'')+'\"><i></i>'+(running?'同步中':'运行中')+'</span><button class=\"icon-btn\" type=\"button\" onclick=\"logout()\" title=\"退出面板\">'+ICO.logout+'</button></div></aside><main>'+\n  view('home','概览',\n    '<div class=\"nums\"><div><span>条目总数</span><b>'+total+'</b></div><div><span>今日新增</span><b>'+fmt(today.added)+'</b></div><div><span>今日更新</span><b>'+fmt(today.updated)+'</b></div></div>'+\n    '<section class=\"card addr\"><div><span class=\"card-sub\">播放器里添加的服务器地址</span><code>'+esc(addr)+'</code></div><button class=\"ghost\" type=\"button\" onclick=\"copyAddr()\">复制</button></section>'+\n    card('媒体库','上次同步 '+last+' · 每 '+fmt(st.sync.intervalMin)+' 分钟增量','<span class=\"tag '+syncCls+'\">'+syncTag+'</span>',\n      '<div class=\"lib-list\"><div class=\"lib-row lib-head\"><span>名称</span><span class=\"lib-count\">条数</span><span>状态</span><span class=\"lib-watermark\">水位线</span></div>'+libRows+'</div><p class=\"form-msg err\" id=\"syncMsg\">'+(syncErr?'上次同步失败：'+esc(syncErr):'')+'</p>'))+\n  view('today',todayTitle(),'<div class=\"today-search\"><input id=\"todaySearchInput\" type=\"search\" enterkeyhint=\"search\" autocomplete=\"off\" placeholder=\"搜索本地已匹配的影视…\" value=\"'+esc(todaySearch)+'\" oninput=\"onTodaySearchInput(this.value)\"></div><div id=\"todayBox\"><div class=\"empty\">加载中…</div></div><button class=\"ball\" id=\"todayBall\" type=\"button\" onclick=\"switchToday()\" title=\"切换到'+(todayMatched?'今日入库':'今日匹配入库')+'\" aria-label=\"切换到'+(todayMatched?'今日入库':'今日匹配入库')+'\">'+ICO.sync+'<span>'+(todayMatched?'入库':'匹配')+'</span></button>')+\n  view('quality','画质',qualityNums(st.quality)+qualityCard(st.quality)+'<div class=\"card'+(qualityBlockedShown?'':' collapsed')+'\" id=\"qualityBlockedCard\"><div class=\"card-head\"><div class=\"card-title\"><h2>已屏蔽列表</h2></div><button class=\"ghost sm\" type=\"button\" onclick=\"toggleQualityBlocked()\">'+(qualityBlockedShown?'收起':'查看')+'已屏蔽（'+fmt((st.quality||{}).blocked||0)+'）</button></div><div class=\"quality-search\"><input id=\"qualityBlockedSearchInput\" type=\"search\" enterkeyhint=\"search\" autocomplete=\"off\" placeholder=\"搜索已屏蔽的影视…\" value=\"'+esc(qualityBlockedSearch)+'\" oninput=\"onQualityBlockedSearchInput(this.value)\"></div><div id=\"qualityBlockedBox\"></div></div>')+\n  view('tmdb','匹配',tmdbCard(st.tmdb))+\n  view('users','账号',\n    card('播放账号','在播放器里用这些账号登录','<span class=\"tag\">'+(st.users||[]).length+' 个</span>',users?'<div class=\"user-list\">'+users+'</div>':'<div class=\"empty\">还没有账号</div>')+\n    card('新建账号','密码至少 6 位','','<form class=\"form-grid\" onsubmit=\"addUser(event)\"><label class=\"field\"><span>用户名</span><input id=\"nu\" required></label><label class=\"field\"><span>密码</span><input id=\"np\" type=\"password\" autocomplete=\"new-password\" minlength=\"6\" required></label><button class=\"btn\" id=\"addUserBtn\" type=\"submit\">创建</button></form><p class=\"form-msg err\" id=\"uerr\"></p>'))+\n  view('system','系统',\n    card('服务器名称','显示在播放器的服务器列表里','','<form class=\"setting-row\" onsubmit=\"saveServerName(event)\"><label class=\"field\"><input id=\"serverNameInput\" maxlength=\"64\" value=\"'+esc(st.serverName||'')+'\"></label><button class=\"btn\" id=\"saveNameBtn\" type=\"submit\">保存</button></form><p class=\"form-msg\" id=\"nameMsg\"></p>')+\n    '<section class=\"card\" id=\"updateCard\"><div id=\"updateCardBody\"></div></section>'+\n    card('运行日志','每 5 秒刷新','<label class=\"check\"><input type=\"checkbox\" onchange=\"errOnly=this.checked;loadLogs()\" '+(errOnly?'checked':'')+'>只看异常</label><button class=\"ghost sm\" type=\"button\" onclick=\"loadLogs()\">刷新</button>','<div class=\"upd-log\" id=\"logBox\">加载中…</div>'))+\n  '</main></div>'+\n  '<div class=\"modal-mask\" id=\"modalMask\" hidden><div class=\"modal-card\" role=\"dialog\" aria-modal=\"true\" aria-labelledby=\"modalTitle\"><h3 id=\"modalTitle\"></h3><p id=\"modalDesc\"></p><label class=\"field\" id=\"modalField\" hidden><span id=\"modalLabel\">新密码</span><input id=\"modalInput\" type=\"password\" autocomplete=\"new-password\" placeholder=\"至少 6 位\"></label><p class=\"form-msg err\" id=\"modalErr\"></p><div class=\"modal-actions\"><button class=\"ghost\" id=\"modalCancel\" type=\"button\">取消</button><button class=\"btn\" id=\"modalOk\" type=\"button\">确认</button></div></div></div>'+\n  '<div class=\"modal-mask\" id=\"devicesMask\" hidden><div class=\"modal-card\" role=\"dialog\" aria-modal=\"true\" aria-labelledby=\"devicesTitle\" style=\"width:min(100%,460px)\"><h3 id=\"devicesTitle\">登录设备</h3><div id=\"devicesBody\" style=\"margin-top:10px\"></div></div></div>'+\n  '<div class=\"modal-mask\" id=\"detailMask\" hidden><div class=\"modal-card detail-card\" role=\"dialog\" aria-modal=\"true\" aria-labelledby=\"detailTitle\"><button class=\"icon-btn detail-close\" type=\"button\" id=\"detailCloseBtn\" onclick=\"closeDetail()\" aria-label=\"关闭\">×</button><div id=\"detailBody\"><div class=\"empty\">加载中…</div></div><div class=\"detail-actions\"><button class=\"ghost\" type=\"button\" onclick=\"closeDetail()\">关闭</button></div></div></div>'+\n  '<div class=\"toast\" id=\"toast\"></div>';\n  Object.keys(keep).forEach(function(id){var el=document.getElementById(id);if(el)el.value=keep[id];});\n  bindUserActions();\n  showTab();\n  clearTimeout(syncTimer);if(running)syncTimer=setTimeout(refreshWhenIdle,5000);\n  loadLogs();\n  updState=st.update||{};renderUpdateCard(updState);\n  var updPending=false;try{updPending=localStorage.getItem('fakemby_update_pending')==='1';}catch(e){}\n  if(updState.running||updPending)ensureUpdatePoll();else autoCheckUpdate();\n  if(tmdbSearched)renderTmdbResults(tmdbResults);\n}\ndocument.addEventListener('click',function(e){var dm=document.getElementById('devicesMask');if(dm&&e.target===dm)dm.hidden=true;});\nfunction copyAddr(){var v=location.origin;if(navigator.clipboard)navigator.clipboard.writeText(v).then(function(){toast('已复制');},function(){toast('复制失败，请手动复制','err');});else toast('HTTP 下无法自动复制，请手动选中','err');}\nvar logTimer=null,errOnly=false,syncTimer=null;\nvar todayType=0,todayList=[],todaySeq=0,todayMatched=false,todayCache={};\nvar todaySearch='',todaySearchTimer=null;\nfunction loadTodayOrSearch(more){if(todaySearch)loadTodaySearch(more);else loadToday(more);}\nfunction onTodaySearchInput(v){\n  todaySearch=String(v||'').trim();\n  clearTimeout(todaySearchTimer);\n  if(!todaySearch){todayType=0;loadToday();return;}\n  todaySearchTimer=setTimeout(function(){loadTodaySearch(false);},300);\n}\nfunction clearTodaySearch(){\n  todaySearch='';var inp=document.getElementById('todaySearchInput');if(inp)inp.value='';\n  todayType=0;loadToday();\n}\nasync function loadTodaySearch(more){\n  var box=document.getElementById('todayBox');if(!box)return;\n  var seq=++todaySeq;\n  if(!more)box.classList.add('switching');\n  try{\n    var d=await api('/panel/api/matched/search?q='+encodeURIComponent(todaySearch)+'&type='+todayType+'&start='+(more?todayList.length:0));\n    if(seq!==todaySeq)return;\n    renderToday(d,more);\n  }catch(e){box.classList.remove('switching');if(seq===todaySeq)box.innerHTML='<div class=\"empty\">加载失败：'+esc(e.message)+'</div>';}\n}\nfunction todayTitle(){return todayMatched?'今日匹配入库':'今日入库';}\nfunction switchToday(){\n  todayMatched=!todayMatched;todayType=0;todayList=[];\n  var next=todayMatched?'今日入库':'今日匹配入库';\n  document.querySelector('[data-view=\"today\"] h1').textContent=todayTitle();\n  var ball=document.getElementById('todayBall');ball.querySelector('span').textContent=todayMatched?'入库':'匹配';ball.setAttribute('aria-label','切换到'+next);ball.title='切换到'+next;\n  document.getElementById('todayBox').innerHTML='<div class=\"empty\">加载中…</div>';\n  window.scrollTo(0,0);loadTodayOrSearch();\n}\nfunction renderToday(d,more){\n  var box=document.getElementById('todayBox');if(!box)return;\n  todayList=more?todayList.concat(d.items):d.items;\n  var all=d.libraries.reduce(function(n,l){return n+l.count;},0);\n  var chips=[{type:0,name:'全部',count:all}].concat(d.libraries).map(function(l){\n    return '<button type=\"button\" data-type=\"'+Number(l.type)+'\" class=\"ghost sm'+(l.type===todayType?' on':'')+'\" aria-pressed=\"'+(l.type===todayType)+'\" onclick=\"todayType='+Number(l.type)+';loadTodayOrSearch()\">'+esc(l.name)+' '+fmt(l.count)+'</button>';\n  }).join('');\n  var cards=todayList.map(function(it){\n    var t=new Date(it.addedAt),p=function(n){return String(n).padStart(2,'0');};\n    return '<figure class=\"poster\" data-vod=\"'+Number(it.vodId)+'\" role=\"button\" tabindex=\"0\" aria-label=\"查看 '+esc(it.name)+'\"><div><span>'+esc(it.name)+'</span>'+(d.keySet?'<img loading=\"lazy\" alt=\"\" src=\"/panel/api/poster/'+Number(it.vodId)+'\" onerror=\"this.remove()\">':'')+'</div>'+\n      '<figcaption><b title=\"'+esc(it.name)+'\">'+esc(it.name)+'</b><small>'+'<em style=\"font-style:normal\">'+(it.year?esc(it.year)+' · ':'')+'</em>'+esc(it.remarks||'')+'<em style=\"font-style:normal\"> · '+p(t.getHours())+':'+p(t.getMinutes())+'</em></small></figcaption></figure>';\n  }).join('');\n  var cls=d.total===1?' solo':(d.total===2?' few':'');\n  box.innerHTML=(d.keySet?'':'<p class=\"hint\">还没有配置 TMDB API Key，到<a href=\"#tmdb\">匹配</a>页填写后即可显示海报。</p>')+\n    (todaySearch?'<p class=\"hint\">搜索「'+esc(todaySearch)+'」找到 '+fmt(d.total)+' 条已匹配 · <a href=\"javascript:void(0)\" onclick=\"clearTodaySearch()\">清除搜索</a></p>':'')+\n    '<div class=\"chips\">'+chips+'</div>'+\n    (cards?'<div class=\"posters'+cls+'\">'+cards+'</div>':'<div class=\"empty\">'+(todaySearch?'没有找到已匹配的「'+esc(todaySearch)+'」':(todayMatched?'今天还没有匹配到的影视':'今天还没有新入库的影视'))+'</div>')+\n    (todayList.length<d.total?'<div class=\"more\"><button type=\"button\" class=\"ghost\" onclick=\"this.disabled=true;loadTodayOrSearch(true)\">加载更多</button></div>':'');\n  requestAnimationFrame(function(){box.classList.remove('switching');});\n}\nasync function loadToday(more){\n  var box=document.getElementById('todayBox');if(!box)return;\n  var seq=++todaySeq;\n  var key=(todayMatched?1:0)+':'+todayType;\n  if(!more){\n    /* 点筛选先立刻高亮、不等网络；旧列表先淡出，新列表淡入；60 秒内切回来直接用缓存 */\n    box.querySelectorAll('.chips button').forEach(function(b){var on=Number(b.dataset.type)===todayType;b.classList.toggle('on',on);b.setAttribute('aria-pressed',String(on));});\n    box.classList.add('switching');\n    var hit=todayCache[key];\n    if(hit&&Date.now()-hit.at<60000){if(seq===todaySeq)renderToday(hit.d,false);return;}\n  }\n  try{\n    var d=await api('/panel/api/today?matched='+(todayMatched?1:0)+'&type='+todayType+'&start='+(more?todayList.length:0));\n    if(seq!==todaySeq)return;\n    if(!more)todayCache[key]={at:Date.now(),d:d};\n    renderToday(d,more);\n  }catch(e){box.classList.remove('switching');if(seq===todaySeq)box.innerHTML='<div class=\"empty\">加载失败：'+esc(e.message)+'</div>';}\n}\nfunction detailHtml(d){\n  var rows=[];\n  function row(k,v){if(v!==''&&v!==null&&v!==undefined&&v!==0)rows.push('<div><span>'+esc(k)+'</span><b title=\"'+esc(String(v))+'\">'+esc(String(v))+'</b></div>');}\n  row('媒体库',d.typeName||'');\n  row('年份',d.year||'');\n  row('评分',d.score||'');\n  row('类型',d.class||'');\n  row('主演',d.actor||'');\n  row('导演',d.director||'');\n  row('地区',d.area||'');\n  row('语言',d.lang||'');\n  row('集数',d.total?('共 '+d.total+' 集'):'');\n  row('状态',d.serial?(d.isend?'已完结':'连载中'):'');\n  if(d.tmdb)row('TMDB',d.tmdb.title+(d.tmdb.year?' ('+d.tmdb.year+')':''));\n  row('入库时间',d.addedAt?new Date(d.addedAt).toLocaleString('zh-CN',{hour12:false}):'');\n  var sub=d.sub?'<p class=\"detail-sub\">'+esc(d.sub)+'</p>':'';\n  var rem=d.remarks?'<p class=\"detail-rem\">'+esc(d.remarks)+'</p>':'';\n  return '<div class=\"detail-top\"><div class=\"detail-poster\">'+(d.poster?'<img src=\"/panel/api/poster/'+Number(d.vodId)+'\" alt=\"\" onerror=\"this.remove()\">':'')+'<span>'+esc(d.name)+'</span></div>'+\n    '<div class=\"detail-head\"><h3 id=\"detailTitle\">'+esc(d.name)+'</h3>'+(d.en?'<p class=\"detail-en\">'+esc(d.en)+'</p>':'')+sub+rem+'</div></div>'+\n    (rows.length?'<div class=\"detail-meta\">'+rows.join('')+'</div>':'');\n}\nasync function openItemDetail(vodId){\n  var mask=document.getElementById('detailMask');if(!mask)return;\n  var body=document.getElementById('detailBody');\n  body.innerHTML='<div class=\"empty\">加载中…</div>';\n  mask.hidden=false;mask.classList.remove('closing');mask.classList.add('open');\n  var seq=++detailSeq;\n  try{\n    var d=await api('/panel/api/item/'+Number(vodId));\n    if(seq!==detailSeq)return;\n    if(mask.hidden)return;\n    body.innerHTML=detailHtml(d);\n  }catch(e){if(seq!==detailSeq)return;if(!mask.hidden)body.innerHTML='<div class=\"empty\">加载失败：'+esc(e.message)+'</div>';}\n  var c=document.getElementById('detailCloseBtn');if(c)c.focus();\n}\nfunction closeDetail(){\n  var mask=document.getElementById('detailMask');if(!mask||mask.hidden)return;\n  mask.classList.remove('open');mask.classList.add('closing');\n  setTimeout(function(){mask.hidden=true;mask.classList.remove('closing');},150);\n}\ndocument.addEventListener('click',function(e){\n  var dm=document.getElementById('detailMask');\n  if(dm&&e.target===dm){closeDetail();return;}\n  var f=e.target.closest?e.target.closest('.poster[data-vod]'):null;\n  if(f)openItemDetail(Number(f.dataset.vod));\n});\ndocument.addEventListener('keydown',function(e){\n  if(e.key==='Escape')closeDetail();\n  if((e.key==='Enter'||e.key===' ')&&e.target&&e.target.classList&&e.target.classList.contains('poster')&&e.target.dataset.vod){\n    e.preventDefault();openItemDetail(Number(e.target.dataset.vod));\n  }\n});\nvar TABS=[['home','概览'],['today','今日入库'],['quality','画质'],['tmdb','匹配'],['users','账号'],['system','系统']];\nfunction showTab(){\n  var cur=location.hash.slice(1);if(!TABS.some(function(t){return t[0]===cur;}))cur='home';\n  document.querySelectorAll('[data-view]').forEach(function(v){v.classList.toggle('on',v.dataset.view===cur);});\n  document.querySelectorAll('[data-tab]').forEach(function(a){a.classList.toggle('on',a.dataset.tab===cur);});\n  var box=document.getElementById('todayBox');\n  if(cur==='today'&&box&&!box.dataset.loaded){box.dataset.loaded='1';loadTodayOrSearch();}\n  if(cur==='quality'){\n    var qb=document.getElementById('qualityBlockedBox');\n    if(qb){\n      if(!qualityBlockedShown&&!qualityBlockedAutoDone){qualityBlockedAutoDone=true;qualityBlockedShown=true;loadQualityBlocked(false);syncQualityToggleBtn();}\n      else renderQualityBlocked();\n    }\n  }\n}\nwindow.addEventListener('hashchange',function(){var b=document.getElementById('todayBox');if(b)delete b.dataset.loaded;showTab();window.scrollTo(0,0);});\nfunction refreshWhenIdle(){\n  var a=document.activeElement,busy=(a&&a.tagName==='INPUT')||document.querySelector('.modal-mask:not([hidden])')||document.hidden;\n  if(busy)syncTimer=setTimeout(refreshWhenIdle,5000);else main();\n}\nasync function loadLogs(){\n  var box=document.getElementById('logBox');if(!box)return;\n  try{\n    var d=await api('/panel/api/logs');\n    var lines=(d.items||[]).filter(function(it){return !errOnly||it.level!=='log';}).map(function(it){\n      var t=new Date(it.at);var p=function(n){return String(n).padStart(2,'0');};\n      return p(t.getHours())+':'+p(t.getMinutes())+':'+p(t.getSeconds())+' '+it.text;\n    });\n    box.textContent=lines.length?lines.join(String.fromCharCode(10)):'暂无日志';\n    if(box.scrollHeight-box.scrollTop-box.clientHeight<40)box.scrollTop=box.scrollHeight;\n  }catch(e){box.textContent='日志加载失败：'+e.message;}\n  clearTimeout(logTimer);\n  logTimer=setTimeout(function(){if(document.hidden){logTimer=setTimeout(loadLogs,5000);}else loadLogs();},5000);\n}\nfunction bindUserActions(){\n  document.querySelectorAll('.js-devices').forEach(function(btn){btn.addEventListener('click',function(){openDevices(btn.dataset.id,btn.dataset.name);});});\n  document.querySelectorAll('.js-reset').forEach(function(btn){btn.addEventListener('click',function(){resetPw(btn.dataset.id,btn.dataset.name);});});\n  document.querySelectorAll('.js-del').forEach(function(btn){btn.addEventListener('click',function(){delUser(btn.dataset.id,btn.dataset.name);});});\n}\nvar modalResolve=null;\nfunction toast(msg,type){\n  var el=document.getElementById('toast');if(!el)return;\n  el.textContent=msg;el.className='toast show '+(type||'');\n  clearTimeout(toast._t);toast._t=setTimeout(function(){el.className='toast '+(type||'');},2200);\n}\nfunction openModal(opts){\n  return new Promise(function(resolve){\n    if(modalResolve)closeModal(null);\n    modalResolve=resolve;\n    var mask=document.getElementById('modalMask');\n    var field=document.getElementById('modalField');\n    var input=document.getElementById('modalInput');\n    var err=document.getElementById('modalErr');\n    var ok=document.getElementById('modalOk');\n    document.getElementById('modalTitle').textContent=opts.title||'';\n    document.getElementById('modalDesc').textContent=opts.desc||'';\n    document.getElementById('modalLabel').textContent=opts.label||'新密码';\n    err.textContent='';\n    ok.textContent=opts.okText||'确认';\n    ok.className=opts.danger?'danger':'btn';\n    if(opts.input){field.hidden=false;input.value='';input.placeholder=opts.placeholder||'';input.minLength=opts.minLength||0;input.type=opts.inputType||'password';input.autocomplete=opts.inputType==='text'?'off':'new-password';}\n    else field.hidden=true;\n    mask.hidden=false;\n    document.getElementById('modalCancel').onclick=function(){closeModal(null);};\n    mask.onclick=function(e){if(e.target===mask)closeModal(null);};\n    ok.onclick=function(){\n      if(opts.input){\n        var v=input.value;\n        if(!v){err.textContent=opts.emptyMsg||'内容不能为空';input.focus();return;}\n        if(opts.minLength&&v.length<opts.minLength){err.textContent='密码至少 '+opts.minLength+' 位';input.focus();return;}\n        closeModal(v);\n      }else closeModal(true);\n    };\n    if(opts.input)setTimeout(function(){input.focus();},30);\n  });\n}\nfunction closeModal(value){\n  var mask=document.getElementById('modalMask');if(mask)mask.hidden=true;\n  var r=modalResolve;modalResolve=null;if(r)r(value);\n}\nasync function addUser(e){\n  e.preventDefault();\n  var username=document.getElementById('nu').value.trim();\n  var password=document.getElementById('np').value;\n  var btn=document.getElementById('addUserBtn');\n  var err=document.getElementById('uerr');\n  err.textContent='';\n  if(!username||!password){err.textContent='用户名和密码不能为空';return;}\n  btn.disabled=true;btn.textContent='创建中…';\n  try{await api('/panel/api/users',{method:'POST',body:JSON.stringify({username:username,password:password})});await main();}\n  catch(ex){err.textContent=ex.message;btn.disabled=false;btn.textContent='创建账号';}\n}\nasync function delUser(id,name){\n  var ok=await openModal({title:'删除账号',desc:'删除「'+name+'」后，该账号将无法再登录播放器。',okText:'删除',danger:true});\n  if(!ok)return;\n  try{await api('/panel/api/users/'+encodeURIComponent(id),{method:'DELETE'});await main();toast('账号已删除','ok');}\n  catch(ex){toast(ex.message,'err');}\n}\nasync function resetPw(id,name){\n  var pw=await openModal({title:'修改密码',desc:'为「'+name+'」设置新的播放器登录密码。',input:true,label:'新密码',placeholder:'至少 6 位',emptyMsg:'新密码不能为空',okText:'保存',minLength:6});\n  if(pw===null)return;\n  try{await api('/panel/api/users/'+encodeURIComponent(id)+'/password',{method:'POST',body:JSON.stringify({password:pw})});toast('密码已修改，该账号需重新登录播放器','ok');}\n  catch(ex){toast(ex.message,'err');}\n}\nasync function runSync(){\n  var btn=document.querySelector('.js-sync');\n  var msg=document.getElementById('syncMsg');\n  if(btn){btn.disabled=true;btn.innerHTML=ICO.sync+' 同步中…';}\n  if(msg)msg.textContent='';\n  try{await api('/panel/api/sync',{method:'POST'});setTimeout(main,1200);}\n  catch(ex){if(msg)msg.textContent=ex.message;if(btn){btn.disabled=false;btn.innerHTML=ICO.sync+' 立即同步';}}\n}\nasync function saveServerName(e){\n  e.preventDefault();\n  var input=document.getElementById('serverNameInput');\n  var btn=document.getElementById('saveNameBtn');\n  var msg=document.getElementById('nameMsg');\n  var name=input.value.trim();\n  msg.className='form-msg';msg.textContent='';\n  if(!name){msg.textContent='服务器名称不能为空';msg.classList.add('err');input.focus();return;}\n  btn.disabled=true;btn.textContent='保存中…';\n  try{\n    var d=await api('/panel/api/server-name',{method:'POST',body:JSON.stringify({serverName:name})});\n    if(state)state.serverName=d.serverName;\n    \n    input.value=d.serverName;msg.textContent='已保存，客户端重新连接后可见';msg.classList.add('ok');\n  }catch(ex){msg.textContent=ex.message;msg.classList.add('err');}\n  finally{btn.disabled=false;btn.textContent='保存名称';}\n}\nasync function logout(){try{await api('/panel/api/logout',{method:'POST'});}catch(e){}loginView();}\nmain();\n</script></body></html>";
/* 今日入库页的海报一律取自 TMDB。 */
const tmdbPosterCache = new Map(); // "type/id/season" -> poster_path
async function tmdbPosterPath(vod) {
  const match = tmdbMap.get(Number(vod.vod_id));
  if (!match) return '';
  const season = match.mediaType === 'tv' ? Number(match.season) || 0 : 0;
  const key = match.mediaType + '/' + match.tmdbId + '/' + season;
  if (tmdbPosterCache.has(key)) return tmdbPosterCache.get(key);
  let poster = '';
  if (season > 1) {
    try { poster = (await tmdbGet('/tv/' + match.tmdbId + '/season/' + season, { language: 'zh-CN' })).poster_path || ''; }
    catch (e) { if (e.status !== 404) throw e; }
  }
  if (!poster) poster = (await tmdbGet('/' + match.mediaType + '/' + match.tmdbId, { language: 'zh-CN' })).poster_path || '';
  if (tmdbPosterCache.size > 2000) tmdbPosterCache.clear();
  tmdbPosterCache.set(key, poster);
  return poster;
}
/* 两个口径：默认按入库时间（first_seen_at）；matched=true 与「匹配」页的“今日 +N”一致（matched_at）。 */
function searchMatchedItems(q, type, start) {
  /* 今日入库页的搜索：只搜本地已匹配的条目。匹配源站标题、TMDB 标题与
     原始 JSON（拼音/副标题在 JSON 里，如 yijuexinglai）；LIKE 转义 % _ \，
     按匹配时间倒序，每页 60 条。 */
  if (!db) return { items: [], total: 0, libraries: [] };
  const needle = '%' + String(q || '').replace(/[%_\\]/g, '\\$&') + '%';
  const cond = "i.name LIKE ? ESCAPE '\\' OR m.title LIKE ? ESCAPE '\\' OR i.json LIKE ? ESCAPE '\\'";
  const from = 'FROM items i JOIN tmdb_matches m ON m.vod_id=i.vod_id WHERE i.type_id_1 ' + tmdbTypeSql() +
    ' AND (' + cond + ')';
  const counts = db.prepare('SELECT i.type_id_1 t, COUNT(*) c ' + from + ' GROUP BY i.type_id_1').all(needle, needle, needle);
  const libraries = LIBRARIES.map(l => ({ type: l.type, name: l.name,
    count: Number((counts.find(r => Number(r.t) === l.type) || {}).c || 0) })).filter(l => l.count);
  const total = counts.reduce((n, r) => n + (!type || Number(r.t) === type ? Number(r.c) : 0), 0);
  const args = type ? [needle, needle, needle, type] : [needle, needle, needle];
  /* 标题命中（源站标题或 TMDB 标题）排在简介/拼音命中前面：搜“一觉醒来”时
     正片 143 应在最前，而不是按匹配时间排在一堆简介里带这四个字的条目后面。 */
  const rows = db.prepare('SELECT i.json, i.first_seen_at, m.matched_at AS at ' + from + (type ? ' AND i.type_id_1=?' : '') +
    " ORDER BY (i.name LIKE ? ESCAPE '\\' OR m.title LIKE ? ESCAPE '\\') DESC, m.matched_at DESC, i.vod_id DESC LIMIT 60 OFFSET ?").all(...args, needle, needle, start);
  return { total, libraries, items: rows.map(r => {
    const v = rowToVod(r);
    return { vodId: Number(v.vod_id), name: clean(v.vod_name), year: Number(String(v.vod_year || '').slice(0, 4)) || 0,
      remarks: clean(v.vod_remarks), addedAt: Number(r.at) };
  }) };
}
function qualityBlockedItems(query, start) {
  /* 已屏蔽列表：已探测、等效宽度低于阈值、没被手动放出来的条目，按屏蔽时间倒序，每页 60 条。
     带 query 时搜源站标题与原始 JSON（拼音/副标题在 JSON 里，如 daxiongxiaoyizi），标题命中排前面。 */
  if (!db) return { items: [], total: 0 };
  const minW = qualityMinWidth();
  if (minW <= 0) return { items: [], total: 0 };
  const q = String(query || '').trim();
  const needle = '%' + q.replace(/[%_\\]/g, '\\$&') + '%';
  const cond = q ? " AND (i.name LIKE ? ESCAPE '\\' OR i.json LIKE ? ESCAPE '\\')" : '';
  const where = 'FROM items i JOIN quality q ON q.vod_id=i.vod_id WHERE q.width > 0 AND q.eff_width < ? AND q.keep=0' + cond;
  const wargs = q ? [minW, needle, needle] : [minW];
  const total = Number(db.prepare('SELECT COUNT(*) c ' + where).get(...wargs).c) || 0;
  const rows = db.prepare('SELECT i.json, i.first_seen_at, q.width, q.height, q.eff_width, q.probed_at ' + where +
    (q ? " ORDER BY (i.name LIKE ? ESCAPE '\\') DESC, q.probed_at DESC, i.vod_id DESC LIMIT 60 OFFSET ?"
       : ' ORDER BY q.probed_at DESC, i.vod_id DESC LIMIT 60 OFFSET ?'))
    .all(...wargs, ...(q ? [needle] : []), start);
  return { total, items: rows.map(r => {
    const v = rowToVod(r);
    return { vodId: Number(v.vod_id), name: clean(v.vod_name), year: Number(String(v.vod_year || '').slice(0, 4)) || 0,
      remarks: clean(v.vod_remarks), width: Number(r.width), height: Number(r.height),
      effWidth: Number(r.eff_width), probedAt: Number(r.probed_at) };
  }) };
}
function todayItems(type, start, matched) {
  if (!db) return { items: [], total: 0, libraries: [] };
  const since = new Date(); since.setHours(0, 0, 0, 0);
  const time = matched ? 'm.matched_at' : 'i.first_seen_at';
  const from = 'FROM items i ' + (matched ? 'JOIN tmdb_matches m ON m.vod_id=i.vod_id ' : '') +
    'WHERE ' + time + '>=?' + (matched ? ' AND i.type_id_1 ' + tmdbTypeSql() : '');
  const counts = db.prepare('SELECT i.type_id_1 t, COUNT(*) c ' + from + ' GROUP BY i.type_id_1').all(since.getTime());
  const libraries = LIBRARIES.map(l => ({ type: l.type, name: l.name,
    count: Number((counts.find(r => Number(r.t) === l.type) || {}).c || 0) })).filter(l => l.count);
  const total = counts.reduce((n, r) => n + (!type || Number(r.t) === type ? Number(r.c) : 0), 0);
  const args = type ? [since.getTime(), type] : [since.getTime()];
  const rows = db.prepare('SELECT i.json, i.first_seen_at, ' + time + ' AS at ' + from + (type ? ' AND i.type_id_1=?' : '') +
    ' ORDER BY ' + time + ' DESC, i.vod_id DESC LIMIT 60 OFFSET ?').all(...args, start);
  return { total, libraries, items: rows.map(r => {
    const v = rowToVod(r);
    return { vodId: Number(v.vod_id), name: clean(v.vod_name), year: Number(String(v.vod_year || '').slice(0, 4)) || 0,
      remarks: clean(v.vod_remarks), addedAt: Number(r.at) };
  }) };
}
async function handlePanel(req, res, path, method) {
  let m;
  if (path === '/' || path === '/panel' || path === '/web' || path.startsWith('/web/'))
    return send(res, 200, PANEL_HTML, 'text/html; charset=utf-8');
  if (path === '/panel/api/login' && method === 'POST') {
    if (!PANEL_PASSWORD) return send(res, 503, { ErrorMessage: '未设置 PANEL_PASSWORD，面板已禁用' });
    const limitKey = 'panel:' + clientIp(req);
    const retry = loginLimitRetry(limitKey);
    if (retry) { res.setHeader('Retry-After', String(retry)); return send(res, 429, { ErrorMessage: '登录失败次数过多，请 ' + Math.ceil(retry / 60) + ' 分钟后再试' }); }
    const body = await readBody(req);
    const got = Buffer.from(String(body.password || ''));
    const want = Buffer.from(PANEL_PASSWORD);
    if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) {
      recordLoginFailure(limitKey, 5, 10 * 60000);
      return send(res, 401, { ErrorMessage: '面板管理密码错误' });
    }
    clearLoginFailures(limitKey);
    const exp = Date.now() + 7 * 86400000;
    res.setHeader('Set-Cookie', 'fakemby_panel=' + encodeURIComponent(panelSessionToken(exp)) +
      '; Path=/; HttpOnly; SameSite=Lax; Max-Age=' + 7 * 86400);
    return send(res, 200, { ok: true });
  }
  if (!panelAuthed(req)) return send(res, 401, { ErrorMessage: '请先登录面板' });
  if (path === '/panel/api/logout' && method === 'POST') {
    res.setHeader('Set-Cookie', 'fakemby_panel=; Path=/; HttpOnly; Max-Age=0');
    return send(res, 200, { ok: true });
  }
  if (path === '/panel/api/status') {
    const sessCount = db ? new Map(db.prepare('SELECT user_id, COUNT(*) c FROM sessions GROUP BY user_id').all().map(r => [r.user_id, Number(r.c)])) : new Map();
    return send(res, 200, { port: PORT, serverName: SERVER_NAME, version: SERVER_VERSION,
      sync: syncStatus(), tmdb: tmdbStatus(), quality: qualityStatus(),
      update: updater.publicSnapshot(DATA_DIR, SERVER_VERSION),
      users: listUsers().map(u => ({ id: u.id, username: u.username, created_at: u.created_at,
        sessions: sessCount.get(u.id) || 0 })) });
  }
  if (path === '/panel/api/today' && method === 'GET') {
    const q = new URL(req.url, 'http://localhost').searchParams;
    return send(res, 200, { ...todayItems(Number(q.get('type')) || 0, Math.max(0, Number(q.get('start')) || 0), q.get('matched') === '1'), keySet: !!TMDB_KEY });
  }
  if (path === '/panel/api/matched/search' && method === 'GET') {
    const q = new URL(req.url, 'http://localhost').searchParams;
    const query = String(q.get('q') || '').trim();
    if (!query) return send(res, 200, { items: [], total: 0, libraries: [], keySet: !!TMDB_KEY });
    return send(res, 200, { ...searchMatchedItems(query, Number(q.get('type')) || 0, Math.max(0, Number(q.get('start')) || 0)), keySet: !!TMDB_KEY });
  }
  if ((m = /^\/panel\/api\/poster\/(\d+)$/.exec(path)) && method === 'GET') {
    const vod = localVod(m[1]);
    if (!vod || !TMDB_KEY) return send(res, 404, null);
    try {
      const poster = await tmdbPosterPath(vod);
      if (!poster) return send(res, 404, null);
      const got = await safeImageFetch('https://image.tmdb.org/t/p/w342' + poster);
      res.writeHead(200, { 'Content-Type': got.contentType, 'Content-Length': got.buf.length,
        'Cache-Control': 'private, max-age=86400', 'X-Content-Type-Options': 'nosniff' });
      return res.end(got.buf);
    } catch (e) {
      console.error('[tmdb] poster #' + m[1] + ':', e.message);
      return send(res, 404, null);
    }
  }
  if ((m = /^\/panel\/api\/item\/(\d+)$/.exec(path)) && method === 'GET') {
    const vod = localVod(m[1]);
    if (!vod) return send(res, 404, { ErrorMessage: '找不到该条目' });
    const match = tmdbMap.get(Number(m[1]));
    const lib = LIBRARIES.find(l => l.type === Number(vod.type_id_1));
    return send(res, 200, {
      vodId: Number(vod.vod_id), name: clean(vod.vod_name), sub: clean(vod.vod_sub),
      en: clean(vod.vod_en), year: Number(String(vod.vod_year || '').slice(0, 4)) || 0,
      score: Number(vod.vod_score) || 0,
      type: Number(vod.type_id_1) || 0, typeName: lib ? lib.name : (clean(vod.type_name) || ''),
      remarks: clean(vod.vod_remarks), class: clean(vod.vod_class),
      actor: clean(vod.vod_actor), director: clean(vod.vod_director),
      area: clean(vod.vod_area), lang: clean(vod.vod_lang),
      total: Number(vod.vod_total) || 0, serial: Number(vod.vod_serial) || 0,
      isend: Number(vod.vod_isend) || 0, pubdate: clean(vod.vod_pubdate),
      addedAt: Number(vod._first_seen_at) || 0,
      tmdb: match ? { tmdbId: match.tmdbId, mediaType: match.mediaType, season: match.season,
        title: match.title || '', year: match.year || 0 } : null,
      poster: !!TMDB_KEY,
    });
  }
  if (path === '/panel/api/logs' && method === 'GET') {
    return send(res, 200, { items: LOG_BUF.slice(-300) });
  }
  if (path === '/panel/api/version' && method === 'GET') {
    const check = new URL(req.url, 'http://localhost').searchParams.get('check') === '1';
    const snap = check ? await updater.checkForUpdate({ dataDir: DATA_DIR, currentVersion: SERVER_VERSION })
      : updater.publicSnapshot(DATA_DIR, SERVER_VERSION);
    return send(res, 200, snap);
  }
  if (path === '/panel/api/update' && method === 'POST') {
    const body = await readBody(req);
    let plan;
    try { plan = detectUpdatePlan(); } catch (e) { plan = { error: e.message }; }
    if (plan.error) return send(res, 409, { ErrorMessage: plan.error });
    const snap = await updater.startUpdate({
      baseDir: __dirname, dataDir: DATA_DIR, port: PORT, currentVersion: SERVER_VERSION,
      mode: plan.mode, launchStyle: plan.launchStyle, oldPid: process.pid, force: !!body.force,
    });
    if (snap.ok === false && !snap.running) return send(res, 500, { ErrorMessage: snap.error || '更新启动失败', ...snap });
    return send(res, 202, snap);
  }
  if (path === '/panel/api/sessions' && method === 'GET')
    return send(res, 200, { items: listSessions() });
  if ((m = /^\/panel\/api\/sessions\/([A-Za-z0-9]+)$/.exec(path)) && method === 'DELETE') {
    const ok = revokeSession(m[1]);
    return send(res, ok ? 200 : 404, ok ? { ok: true } : { ErrorMessage: '会话不存在或已失效' });
  }
  if ((m = /^\/panel\/api\/users\/([^/]+)\/sessions$/.exec(path)) && method === 'DELETE') {
    const n = revokeUserSessions(m[1]);
    return send(res, 200, { ok: true, revoked: n });
  }
  if (path === '/panel/api/tmdb/failed/retry' && method === 'POST') {
    if (!TMDB_ENABLED || !TMDB_KEY) return send(res, 400, { ErrorMessage: '请先开启 TMDB 聚合匹配并配置 API Key' });
    if (tmdbRetry.running) return send(res, 409, { ErrorMessage: '失败重试任务已在运行', ...tmdbStatus() });
    runTmdbRetryFailed().catch(e => console.error('[tmdb] retry failed:', e.message));
    return send(res, 202, { started: true, ...tmdbStatus() });
  }
  if (path === '/panel/api/tmdb/failed/stop' && method === 'POST') {
    tmdbRetry.stopRequested = true;
    return send(res, 200, { ok: true, ...tmdbStatus() });
  }
  if (path === '/panel/api/server-name' && method === 'POST') {
    if (!db) return send(res, 503, { ErrorMessage: '数据库不可用，无法保存服务器名称' });
    const body = await readBody(req);
    const name = Array.from(String(body.serverName || '').trim().replace(/[\u0000-\u001f\u007f]/g, ' '))
      .slice(0, 64).join('').trim();
    if (!name) return send(res, 400, { ErrorMessage: '服务器名称不能为空' });
    metaSet('server_name', name);
    SERVER_NAME = name;
    return send(res, 200, { ok: true, serverName: SERVER_NAME });
  }
  if (path === '/panel/api/users' && method === 'POST') {
    const body = await readBody(req);
    const u = createUser(body.username, body.password);
    return send(res, 201, { id: u.id, username: u.username });
  }
  if ((m = /^\/panel\/api\/users\/([^/]+)$/.exec(path)) && method === 'DELETE') {
    deleteUser(m[1]); return send(res, 200, { ok: true });
  }
  if ((m = /^\/panel\/api\/users\/([^/]+)\/password$/.exec(path)) && method === 'POST') {
    const body = await readBody(req);
    resetUserPassword(m[1], body.password);
    return send(res, 200, { ok: true });
  }
  if (path === '/panel/api/sync' && method === 'POST') {
    runSync('panel'); return send(res, 202, { started: true });
  }
  if (path === '/panel/api/tmdb/config' && method === 'POST') {
    if (!db) return send(res, 503, { ErrorMessage: '数据库不可用，无法保存 TMDB 设置' });
    const body = await readBody(req);
    if (body.apiKey !== undefined && String(body.apiKey).trim() && body.enabled !== false) await tmdbSaveKey(body.apiKey);
    if (body.enabled !== undefined) return send(res, 200, await setTmdbEnabled(!!body.enabled));
    return send(res, 200, tmdbStatus());
  }
  if (path === '/panel/api/tmdb/full/start' && method === 'POST') {
    const body = await readBody(req);
    try {
      const started = startTmdbFull(!!body.reset);
      return send(res, started ? 202 : 409, { started, ...tmdbStatus() });
    } catch (e) { return send(res, e.status || 400, { ErrorMessage: e.message }); }
  }
  if (path === '/panel/api/tmdb/full/stop' && method === 'POST') {
    stopTmdbFull();
    return send(res, 200, { ok: true, ...tmdbStatus() });
  }
  if (path === '/panel/api/quality/start' && method === 'POST') {
    const body = await readBody(req);
    try {
      const started = startQualityProbe(!!body.reset);
      return send(res, started ? 202 : 409, { started, quality: qualityStatus() });
    } catch (e) { return send(res, e.status || 400, { ErrorMessage: e.message }); }
  }
  if (path === '/panel/api/quality/stop' && method === 'POST') {
    stopQualityProbe();
    return send(res, 200, { ok: true, quality: qualityStatus() });
  }
  if (path === '/panel/api/quality/min-width' && method === 'POST') {
    const body = await readBody(req);
    const n = Number(body.width);
    if (!Number.isFinite(n)) return send(res, 400, { ErrorMessage: '阈值须为数字' });
    const w = Math.max(0, Math.min(3840, Math.floor(n)));
    metaSet('quality_min_width', String(w));
    return send(res, 200, { ok: true, quality: qualityStatus() });
  }
  if (path === '/panel/api/quality/blocked' && method === 'GET') {
    const q = new URL(req.url, 'http://localhost').searchParams;
    return send(res, 200, qualityBlockedItems(String(q.get('q') || '').trim(), Math.max(0, Number(q.get('start')) || 0)));
  }
  if (path === '/panel/api/quality/unblock' && method === 'POST') {
    const body = await readBody(req);
    const ok = qualityUnblock(body.vodId);
    if (!ok) return send(res, 404, { ErrorMessage: '没有这条屏蔽记录' });
    return send(res, 200, { ok: true, quality: qualityStatus() });
  }
  if (path === '/panel/api/tmdb/search' && method === 'GET') {
    if (!db) return send(res, 503, { ErrorMessage: '数据库不可用' });
    const q = clean(new URL(req.url, 'http://localhost').searchParams.get('q') || '');
    if (!q) return send(res, 400, { ErrorMessage: '请输入要搜索的剧名' });
    const words = q.split(/[\s:：·・\-—_\/\\|，。,.!?！？'"'""''()（）\[\]【】]+/).filter(Boolean);
    const likes = (words.length ? words : [q]).map(w => '%' + w.replace(/[\\%_]/g, ch => '\\' + ch) + '%');
    const rows = db.prepare(`SELECT vod_id, name, year, type_id_1, first_seen_at FROM items
      WHERE type_id_1 IN (1,2,3,4) AND ${likes.map(() => "name LIKE ? ESCAPE '\\'").join(' AND ')}
      ORDER BY first_seen_at DESC LIMIT 24`).all(...likes);
    return send(res, 200, { items: rows.map(r => {
      const cur = tmdbMap.get(Number(r.vod_id));
      return { vodId: Number(r.vod_id), name: clean(r.name), year: Number(r.year) || 0,
        type: Number(r.type_id_1), typeName: LIBRARIES.find(l => l.type === Number(r.type_id_1))?.name || '',
        current: cur ? { tmdbId: String(cur.tmdbId), mediaType: cur.mediaType, season: cur.season,
          source: cur.source, title: cur.title } : null };
    }) });
  }
  if (path === '/panel/api/tmdb/match' && method === 'POST') {
    const body = await readBody(req);
    const vodId = Number(body.vodId);
    const vod = vodId ? localVod(vodId) : null;
    if (!vod) return send(res, 404, { ErrorMessage: '本地库里找不到这条作品' });
    if (body.clear) {
      if (db) db.prepare('DELETE FROM tmdb_matches WHERE vod_id=?').run(vodId);
      deleteTmdbMapEntry(vodId);
      return send(res, 200, { ok: true, cleared: true });
    }
    try {
      const existing = tmdbMap.get(vodId);
      const isPureRematch = !body.tmdbId && !body.clear;
      if (isPureRematch && existing && existing.source === 'manual') {
        /* 纯“重新匹配”不静默覆盖人工指定：自动匹配只有和人工指定同一条目时才更新，
           否则保留人工指定（自动匹配曾把海贼王真人版第二季错指到 316804 特别节目）。
           先走不落库的 tmdbAutoMatch 比对，一致才落库。 */
        const auto = await tmdbAutoMatch(vod);
        if (auto && Number(auto.tmdbId) === Number(existing.tmdbId) && auto.mediaType === existing.mediaType) {
          const saved = await tmdbMatchVod(vod, { force: true, precomputed: auto });
          return send(res, 200, { ok: true, match: saved });
        }
        return send(res, 200, { ok: true, match: existing, keptManual: true });
      }
      const match = await tmdbMatchVod(vod, { manualId: body.tmdbId, manualType: body.mediaType, season: body.season, force: true });
      if (!match) return send(res, 404, { ErrorMessage: '没有匹配到可靠的 TMDB 条目，可手动填写 ID' });
      return send(res, 200, { ok: true, match });
    } catch (e) {
      /* 异常（限流/网络）不写进失败表：失败表只记“确实没匹配上”，错误本身已返回给面板 */
      return send(res, e.status || 502, { ErrorMessage: e.message });
    }
  }
  return send(res, 404, { ErrorMessage: 'Not found: ' + path });
}

const server = http.createServer(async (req, res) => {
  let url, path;
  try {
    url = new URL(req.url, 'http://localhost');
    path = decodeURIComponent(url.pathname).replace(/\/+$/, '') || '/';
  } catch { return send(res, 400, { ErrorMessage: 'Bad request' }); }
  if (path.toLowerCase().startsWith('/emby/')) path = path.slice(5);
  else if (path.toLowerCase() === '/emby') path = '/';
  const method = req.method;
  console.log(method, path + url.search.replace(/api_key=[^&]+/g, 'api_key=***'));
  try {
    /* panel (root) + public */
    if (path === '/' || path === '/panel' || path.startsWith('/panel/') || path === '/web' || path.startsWith('/web/'))
      return await handlePanel(req, res, path, method);
    if (path === '/System/Ping') return send(res, 200, 'Emby Server', 'text/plain');
    if (path === '/System/Info/Public') return send(res, 200, { LocalAddress: '', ServerName: SERVER_NAME,
      Version: '4.8.11.0', ProductName: 'Emby Server', OperatingSystem: 'Linux', Id: SERVER_ID,
      FakembyVersion: SERVER_VERSION });
    if (path === '/Users/Public') {
      if (!ALLOW_PUBLIC_USERS) return send(res, 200, []);
      return send(res, 200, listUsers().map(u => ({ Name: u.username, Id: u.id, HasPassword: true, HasConfiguredPassword: true })));
    }
    if (path === '/Users/AuthenticateByName' && method === 'POST') {
      const body = await readBody(req);
      const username = String(body.Username || '');
      const ip = clientIp(req);
      const limitKey = 'emby:' + ip + ':' + username.toLowerCase();
      const retry = loginLimitRetry(limitKey);
      if (retry) { res.setHeader('Retry-After', String(retry)); return send(res, 429, { ErrorMessage: 'Too many failed login attempts' }); }
      const loginUser = verifyUser(username, String(body.Pw != null ? body.Pw : body.Password || ''));
      if (loginUser) {
        clearLoginFailures(limitKey);
        const auth = String(req.headers['x-emby-authorization'] || req.headers['authorization'] || '');
        const pick = (re) => { const mm = re.exec(auth); return mm ? mm[1] : ''; };
        const client = pick(/Client="([^"]*)"/) || String(body.Client || 'Emby');
        const deviceName = pick(/Device="([^"]*)"/) || String(body.DeviceName || body.Device || 'Emby Client');
        const deviceId = String(body.DeviceId || pick(/DeviceId="([^"]*)"/) || '');
        const accessToken = createSession(loginUser, { client, deviceId, deviceName, ip });
        return send(res, 200, { User: userObj(loginUser), SessionInfo: { Id: crypto.randomUUID(), UserId: loginUser.id,
          UserName: loginUser.username, Client: client, DeviceName: deviceName, DeviceId: deviceId,
          ApplicationVersion: '1.0.0', IsActive: true, SupportsMediaControl: true, SupportsRemoteControl: true,
          NowPlayingItem: null, PlayState: { CanSeek: true, IsPaused: false, IsMuted: false, RepeatMode: 'RepeatNone', PositionTicks: 0 },
          AdditionalUsers: [], ServerId: SERVER_ID },
          AccessToken: accessToken, ServerId: SERVER_ID });
      }
      recordLoginFailure(limitKey, 8, 10 * 60000);
      return send(res, 401, { ErrorMessage: 'Invalid user or password' });
    }
    const currentUser = authedUser(req, url);
    if (!currentUser && !panelAuthed(req)) return send(res, 401, { ErrorMessage: 'Unauthorized' });
    const uid = currentUser ? currentUser.id : 'panel';

    let m;
    if (path === '/Sync/Status') return send(res, 200, syncStatus());
    if (path === '/Sync/Run' && method === 'POST') {
      if (!panelAuthed(req)) return send(res, 403, { ErrorMessage: 'Panel login required' });
      runSync('manual'); // async; poll /Sync/Status
      return send(res, 202, { started: true, running: syncState.running });
    }
    if (path === '/System/Info') return send(res, 200, systemInfo());
    if (path === '/System/Configuration' || path === '/Branding/Configuration')
      return send(res, 200, { LoginDisclaimer: '', CustomCss: '' });
    if (path === '/Users') return send(res, 200, (currentUser ? [currentUser] : listUsers()).map(userObj));
    if (/^\/Users\/[^/]+$/.test(path)) {
      const u = currentUser || listUsers()[0];
      if (!u) return send(res, 404, { ErrorMessage: 'not found' });
      return send(res, 200, userObj(u));
    }
    if (/^\/Users\/[^/]+\/Views$/.test(path))
      return send(res, 200, queryResult(LIBRARIES.map(l => libraryItem(l, uid)), LIBRARIES.length, 0));
    if (/^\/Users\/[^/]+\/Items\/Latest$/.test(path)) {
      const parentId = url.searchParams.get('ParentId') || '';
      const limit = Math.min(100, Number(url.searchParams.get('Limit') || 16));
      const lib = /^czzy-lib-(\d+)$/.exec(parentId);
      const libType = lib ? Number(lib[1]) : null;
      if (localReadyFor({ libType }))
        return send(res, 200, mergedVodItems(latestLocal(libType, limit), uid, { canonical: true })); // true新入库序
      const { list } = await windowOf(lib ? { ac: 'videolist', t: lib[1] } : { ac: 'videolist' }, 0, limit);
      return send(res, 200, list.map(v => vodItem(v, uid)));
    }
    if ((m = /^\/Users\/[^/]+\/Items\/Resume$/.exec(path))) {
      const start = Math.max(0, Number(url.searchParams.get('StartIndex') || 0));
      const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('Limit') || 20)));
      const { items, total } = await resumeEntries(uid, start, limit);
      return send(res, 200, queryResult(items, total, start));
    }
    if (path === '/Shows/NextUp') {
      const limit = Math.min(50, Math.max(1, Number(url.searchParams.get('Limit') || 20)));
      const items = await nextUpItems(uid, limit);
      return send(res, 200, queryResult(items, items.length, 0));
    }
    if (/^\/Users\/[^/]+\/Suggestions$/.test(path))
      return send(res, 200, queryResult([], 0, 0));
    if (/^\/Users\/[^/]+\/Items$/.test(path) || path === '/Items')
      return send(res, 200, await handleItems(url, uid));
    if ((m = /^\/Users\/[^/]+\/Items\/([^/]+)$/.exec(path)) || (m = /^\/Items\/([^/]+)$/.exec(path))) {
      const item = await itemById(m[1], uid);
      const vid = /^czzy-(?:vod|season|ep)-(\d+)/.exec(m[1]);
      for (const s of item.MediaSources || []) probeHls(s.Path, vid ? Number(vid[1]) : 0); // 进详情页即预热，不等待
      return send(res, 200, item);
    }
    if ((m = /^\/Shows\/([^/]+)\/Seasons$/.exec(path))) {
      const vodId = /^czzy-vod-(\d+)$/.exec(m[1]);
      if (!vodId) return send(res, 200, queryResult([], 0, 0));
      const baseVod = await vodById(vodId[1]);
      const series = seriesInfoForVod(baseVod);
      const vods = series.siblings.length ? series.siblings : [baseVod];
      const seasons = vods.map(v => seasonItem(v, uid, series));
      return send(res, 200, queryResult(seasons, seasons.length, 0));
    }
    if ((m = /^\/Shows\/([^/]+)\/Episodes$/.exec(path))) {
      const vodId = /^czzy-vod-(\d+)$/.exec(m[1]);
      if (!vodId) return send(res, 200, queryResult([], 0, 0));
      const seasonId = /^czzy-season-(\d+)$/.exec(url.searchParams.get('SeasonId') || '');
      const vod = await vodDetailById(seasonId ? seasonId[1] : vodId[1]);
      const series = seriesInfoForVod(vod);
      const eps = (await episodesWithAirNumbers(vod)).map(ep => episodeItem(vod, ep, uid, series));
      const start = Number(url.searchParams.get('StartIndex') || 0);
      const limit = Number(url.searchParams.get('Limit') || eps.length);
      return send(res, 200, queryResult(eps.slice(start, start + limit), eps.length, start));
    }
    if (path === '/Studios' || /^\/Users\/[^/]+\/Studios$/.test(path))
      return send(res, 200, queryResult([], 0, 0));
    if (path === '/Genres' || /^\/Users\/[^/]+\/Genres$/.test(path)) {
      const parentId = url.searchParams.get('ParentId') || '';
      const lib = /^czzy-lib-(\d+)$/.exec(parentId);
      const subs = lib ? (SUBGENRES[lib[1]] || []) : Object.values(SUBGENRES).flat();
      return send(res, 200, queryResult(subs.map(([t, n]) => ({ Name: n, ServerId: SERVER_ID,
        Id: 'czzy-genre-' + t, Type: 'Genre', IsFolder: true, ImageTags: {}, BackdropImageTags: [] })), subs.length, 0));
    }
    if (path === '/Search/Hints') {
      const term = url.searchParams.get('SearchTerm') || '';
      if (!term) return send(res, 200, { SearchHints: [], TotalRecordCount: 0 });
      let list, total, items;
      if (localReadyFor({})) {
        ({ list, total } = queryLocal({ search: term, start: 0, limit: 20 }));
        items = mergedVodItems(list, uid);
      } else {
        ({ list, total } = await windowOf({ ac: 'videolist', wd: term }, 0, 20));
        items = list.map(v => vodItem(v, uid));
      }
      return send(res, 200, { SearchHints: items.map(it => ({
        ItemId: it.Id, Id: it.Id, Name: it.Name, Type: it.Type, MediaType: 'Video',
        ProductionYear: it.ProductionYear, PrimaryImageTag: it.ImageTags.Primary })), TotalRecordCount: total });
    }
    if ((m = /^\/Items\/([^/]+)\/Similar$/.exec(path))) return send(res, 200, queryResult([], 0, 0));
    if ((m = /^\/Items\/([^/]+)\/Images(?:\/([^/]+))?(?:\/\d+)?$/.exec(path))) {
      let img;
      const libId = /^czzy-lib-(\d+)$/.exec(m[1]);
      if (libId) {
        const cover = libraryCover(Number(libId[1]));
        img = m[2] === 'Backdrop' && cover.slide ? cover.slide : cover.pic;
      } else {
        const vodId = /^czzy-(?:vod|season|ep)-(\d+)/.exec(m[1]);
        if (!vodId) return send(res, 404, null);
        const vod = await vodById(vodId[1]); // local metadata carries the poster URL
        img = (m[2] === 'Backdrop' && vod.vod_pic_slide) ? vod.vod_pic_slide : vod.vod_pic;
      }
      if (!img) return send(res, 404, null);
      try {
        const got = await safeImageFetch(img);
        res.writeHead(200, { 'Content-Type': got.contentType,
          'Content-Length': got.buf.length, 'Cache-Control': 'public, max-age=86400',
          'X-Content-Type-Options': 'nosniff' });
        return res.end(got.buf);
      } catch (e) {
        console.error('[image] blocked/failed:', e.message);
        return send(res, 404, null);
      }
    }
    if ((m = /^\/Items\/([^/]+)\/PlaybackInfo$/.exec(path))) {
      if (method === 'POST') await readBody(req);
      const t0 = Date.now();
      const { vod, ep } = await resolvePlayable(m[1], true, uid); // 短缓存，见 PLAY_CACHE_MIN
      const t1 = Date.now();
      /* 探测不阻塞起播：最多等 800ms，超时的放后台跑完进缓存，
         本次先用默认媒体信息返回播放地址 */
      const probes = await Promise.all(ep.sources.map(s =>
        Promise.race([
          probeHls(s.url, vod && vod.vod_id).catch(() => null),
          new Promise(r => setTimeout(() => r(null), 800)),
        ])));
      console.log(`[playinfo] ${m[1]} detail=${t1 - t0}ms probe=${Date.now() - t1}ms`);
      return send(res, 200, { MediaSources: mediaSources(m[1], ep, probes),
        PlaySessionId: crypto.randomUUID().replace(/-/g, '') });
    }
    if ((m = /^\/Videos\/([^/]+)\/(stream|master\.m3u8|original\.m3u8)$/.exec(path))) {
      const { ep } = await resolvePlayable(m[1], false, uid);
      const srcIdx = Number((/-src-(\d+)$/.exec(url.searchParams.get('MediaSourceId') || '') || [])[1] || 0);
      const target = (ep.sources[srcIdx] || ep.sources[0]).url;
      res.writeHead(302, { Location: target });
      return res.end();
    }
    if (path.startsWith('/Sessions/Playing')) {
      let body = {};
      try { body = await readBody(req); } catch {}
      const kind = path.endsWith('/Stopped') ? 'stop' : (path.endsWith('/Progress') ? 'progress' : 'start');
      recordPlayReport(uid, body, kind);
      return send(res, 204, null);
    }
    if ((m = /^\/Users\/[^/]+\/(FavoriteItems|PlayedItems)\/([^/]+)$/.exec(path))) {
      const d = userData.get(uid + '|' + m[2]) || {};
      if (m[1] === 'FavoriteItems') d.IsFavorite = method !== 'DELETE';
      else {
        d.LastPlayedDate = new Date().toISOString(); d.LastPlayedAt = Date.now();
        if (method === 'DELETE') { d.Played = false; d.PlaybackPositionTicks = 0; }
        else { d.Played = true; d.PlaybackPositionTicks = 0; d.PlayCount = Number(d.PlayCount || 0) + 1; }
      }
      userData.set(uid + '|' + m[2], d); saveUserData(uid, m[2]);
      return send(res, 200, ud(m[2], uid));
    }
    if ((m = /^\/Users\/[^/]+\/Items\/([^/]+)\/UserData$/.exec(path)) && method === 'GET')
      return send(res, 200, ud(m[1], uid));
    if (/^\/Users\/[^/]+\/Items\/[^/]+\/UserData$/.test(path) && method === 'POST') {
      const id = path.split('/')[4];
      const body = await readBody(req);
      const d = { ...(userData.get(uid + '|' + id) || {}), ...body };
      userData.set(uid + '|' + id, d); saveUserData(uid, id);
      return send(res, 200, ud(id, uid));
    }
    if (path === '/Sessions') return send(res, 200, []);
    if (path === '/Devices' || path === '/Devices/Options') return send(res, 200, { Items: [], TotalRecordCount: 0 });
    if (path === '/Library/VirtualFolders') return send(res, 200, LIBRARIES.map(l => ({
      Name: l.name, Locations: [], CollectionType: l.collection, LibraryOptions: {} })));
    if (path === '/Library/MediaFolders')
      return send(res, 200, queryResult(LIBRARIES.map(l => libraryItem(l, uid)), LIBRARIES.length, 0));
    if (path === '/LiveTv/Channels' || path === '/LiveTv/Programs') return send(res, 200, queryResult([], 0, 0));
    console.log('  unhandled', method, path);
    return send(res, 404, { ErrorMessage: 'Not found: ' + path });
  } catch (e) {
    console.error(method, path, e.message);
    return send(res, e.status || 500, { ErrorMessage: e.message });
  }
});
server.listen(PORT, HOST, () => {
  console.log(`FAKEMBY listening on ${HOST}:${PORT} version=${SERVER_VERSION} panel=${PANEL_PASSWORD ? 'on' : 'OFF (set PANEL_PASSWORD)'} users=${listUsers().length} db=${db ? DATA_DIR : 'off (live-only)'}`);
  if (!process.env.TOKEN_SECRET) console.warn('[security] 未设置 TOKEN_SECRET，当前使用面板密码派生密钥；公网部署请设置随机 TOKEN_SECRET');
  if (PANEL_PASSWORD && String(PANEL_PASSWORD).length < 12) console.warn('[security] PANEL_PASSWORD 过短，建议至少 12 位');
  try { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(path.join(DATA_DIR, 'server.pid'), String(process.pid)); } catch {}
  updater.onServerReady({ dataDir: DATA_DIR, currentVersion: SERVER_VERSION });
  if (db) {
    setTimeout(() => runSync('startup'), 1000);
    syncState.timer = setInterval(() => runSync('interval'), SYNC_INTERVAL_MIN * 60000);
    syncState.timer.unref();
  }
});
