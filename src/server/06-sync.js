/* ---------------- incremental sync ---------------- */
const syncState = { running: false, startedAt: null, lastFinishedAt: null, lastStats: null, timer: null };
/* detail_cache 只留最近 1 天：起播缓存的有效期本来就只有 60 分钟（DETAIL_CACHE_MIN），
   7 天的留存只给源站抖动时的旧缓存兜底；1.0.25 由 7 天改成 1 天，
   库从 615MB 瘦下来（detail_cache 曾占 410MB）。 */
const DETAIL_CACHE_KEEP_MS = 1 * 86400000;
function pruneDetailCache(nowMs) {
  if (!db) return 0;
  return db.prepare('DELETE FROM detail_cache WHERE fetched_at<?').run(nowMs - DETAIL_CACHE_KEEP_MS).changes;
}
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
      pruneDetailCache(Date.now());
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

