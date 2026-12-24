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

