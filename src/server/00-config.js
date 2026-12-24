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
    { type: 5, name: '短剧', collection: 'tvshows', tmdb: false },
    { type: 8, name: '体育', collection: 'tvshows', tmdb: false },
  ],
  subgenres: {
    1: [[101,'动作片'],[102,'喜剧片'],[103,'科幻片'],[104,'恐怖片'],[105,'爱情片'],[106,'剧情片'],[107,'战争片'],[6,'纪录片'],[108,'动画片'],[109,'伦理片']],
    2: [[201,'国产剧'],[202,'欧美剧'],[203,'香港剧'],[204,'韩国剧'],[205,'台湾剧'],[206,'日本剧'],[207,'海外剧'],[208,'泰国剧']],
    4: [[401,'国产动漫'],[402,'日韩动漫'],[403,'欧美动漫'],[404,'港台动漫'],[405,'海外动漫']],
    3: [[301,'大陆综艺'],[302,'港台综艺'],[303,'日韩综艺'],[304,'欧美综艺']],
    5: [[501,'都市脑洞'],[502,'古装仙侠'],[503,'反转爽文'],[504,'重生民国'],[505,'穿越年代'],[506,'现代言情'],[507,'闪婚离婚'],[508,'女恋总裁']],
    8: [[801,'足球'],[802,'篮球']],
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

