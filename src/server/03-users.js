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

