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

