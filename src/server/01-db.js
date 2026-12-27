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
