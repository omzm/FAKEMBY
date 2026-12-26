/* ---------------- TMDB aggregation matching ----------------
   只在显式开启且配置 Key 后运行。匹配结果写入 tmdb_matches，
   Emby 的 Movie/Series 通过 ProviderIds.Tmdb 暴露，Forward/Rex 才能做聚合。
   全量扫描按 first_seen_at DESC 从新入库向旧库走，可随时停止；
   增量游标独立保存，不受全量停止影响。 */
const tmdbSleep = ms => new Promise(r => setTimeout(r, ms));
const tmdbSearchCache = new Map();
const tmdbSeasonCache = new Map();
const tmdbSeriesCache = new Map();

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
    err.status = res.status === 401 ? 401 : (res.status === 404 ? 404 : 502);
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
function tmdbNormTitle(value) {
  return String(value == null ? '' : value).toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '');
}
function tmdbStripQuality(value) {
  return String(value == null ? '' : value)
    .replace(/普通话版?|国语版?|粤语版?|日语版?|英语版?|中配版?|原声版?|台配版?|港配版?/g, '')
    .replace(/未删减版?|修复版?|重映版?|完整版|导演剪辑版|加更版|会员版|抢先版|高清版?|超清版?|蓝光版?|tc版?/gi, '')
    .replace(/\b(?:hd|bluray|blu-ray|web-?dl|hdtv|4k|2160p|1080p|720p)\b/gi, '');
}
function tmdbBaseTitle(value) {
  return tmdbNormTitle(tmdbStripQuality(value).replace(/第\s*(?:[0-9]+|[一二三四五六七八九十]+)\s*[季部篇期]/g, ''));
}
function tmdbSeasonOf(value) {
  const m = /第\s*([0-9]+|[一二三四五六七八九十]+)\s*[季部期]/.exec(String(value || ''));
  if (!m) return 1;
  if (/^\d+$/.test(m[1])) { const n = Number(m[1]); return n > 0 && n <= 100 ? n : 1; }
  const digits = { '一': 1, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9 };
  if (m[1] === '十') return 10;
  if (m[1].length === 1) return digits[m[1]] || 1;
  if (m[1][0] === '十') return 10 + (digits[m[1][1]] || 0);
  if (m[1][1] === '十') return (digits[m[1][0]] || 0) * 10 + (digits[m[1][2]] || 0);
  return 1;
}
function tmdbTitleScore(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (a.includes(b) || b.includes(a)) return 0.6 + 0.35 * Math.min(a.length, b.length) / Math.max(a.length, b.length);
  const grams = text => { const out = new Set(); for (let i = 0; i < text.length - 1; i++) out.add(text.slice(i, i + 2)); if (text.length === 1) out.add(text); return out; };
  const ga = grams(a), gb = grams(b); let shared = 0;
  for (const g of ga) if (gb.has(g)) shared++;
  return ga.size && gb.size ? shared / (ga.size + gb.size - shared) : 0;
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
    tmdbSeasonCache.set(key, null);
    return null;
  }
  if (tmdbSeasonCache.size > 500) tmdbSeasonCache.clear();
  tmdbSeasonCache.set(key, year);
  return year;
}
async function tmdbSeriesSpan(tvId) {
  /* 整部剧的播出跨度 {min, max}（年）：取各季（不含第 0 季特别篇）播出年与首播年
     的最小/最大值。季年份对不上或没填时用它兜底；没有任何年份信息时返回 null。 */
  const key = String(tvId);
  if (tmdbSeriesCache.has(key)) return tmdbSeriesCache.get(key);
  let span = null;
  try {
    const d = await tmdbGet('/tv/' + tvId, { language: 'zh-CN' });
    const years = (d.seasons || [])
      .filter(s => Number(s.season_number) !== 0)
      .map(s => tmdbYearOf(s.air_date)).filter(y => y > 0);
    const first = tmdbYearOf(d.first_air_date);
    if (first > 0) years.push(first);
    if (years.length) span = { min: Math.min(...years), max: Math.max(...years) };
  } catch (e) { if (e.status !== 404) throw e; }
  if (tmdbSeriesCache.size > 200) tmdbSeriesCache.clear();
  tmdbSeriesCache.set(key, span);
  return span;
}
function tmdbSeriesTitle(value) {
  /* 连续剧“剧名第X季：副标题”：副标题会污染搜索词，TMDB 搜不到。
     只取第X季/期之前的剧名作为兜底查询（仅 TV；电影的“第X部”不适用）。 */
  const m = /^(.*?)\s*第\s*(?:[0-9]+|[一二三四五六七八九十]+)\s*[季期]/.exec(String(value || ''));
  if (!m) return '';
  return tmdbNormTitle(tmdbStripQuality(m[1]));
}
function tmdbSearchQueries(vod, type) {
  const out = [];
  const push = (q, base) => { if (q && !out.some(x => x.q === q)) out.push({ q, base }); };
  const base = tmdbBaseTitle(vod.vod_name);
  if (base) push(base, base);
  const full = clean(vod.vod_name);
  if (full && full !== base) push(full, base);
  if (type === 'tv') {
    const series = tmdbSeriesTitle(vod.vod_name);
    if (series && series !== base) push(series, series);
  }
  return out;
}
async function tmdbSearchCandidates(vod, type) {
  const queries = tmdbSearchQueries(vod, type);
  const endpoint = type === 'movie' ? '/search/movie' : '/search/tv';
  const out = new Map();
  for (const { q: query, base } of queries) {
    const cacheKey = type + '|' + query;
    let data;
    if (tmdbSearchCache.has(cacheKey)) data = tmdbSearchCache.get(cacheKey);
    else {
      const params = { query, language: 'zh-CN', include_adult: 'false' };
      data = await tmdbGet(endpoint, params);
      if (tmdbSearchCache.size > 300) tmdbSearchCache.clear();
      tmdbSearchCache.set(cacheKey, data);
    }
    for (const item of (data.results || [])) {
      const names = [item.title, item.name, item.original_title, item.original_name].filter(Boolean);
      let score = 0;
      for (const n of names) score = Math.max(score, tmdbTitleScore(base, tmdbBaseTitle(n)));
      if (score < 0.72) continue;
      const old = out.get(item.id);
      if (!old || score > old.score) out.set(item.id, { item, score });
    }
    if (out.size >= 8) break;
  }
  return [...out.values()].sort((a, b) => b.score - a.score ||
    (Number(b.item.popularity || 0) - Number(a.item.popularity || 0))).slice(0, 8);
}
async function tmdbAutoMatch(vod) {
  const type = tmdbSourceType(vod);
  const season = type === 'tv' ? tmdbSourceSeason(vod) : 0;
  const year = tmdbSourceYear(vod);
  const candidates = await tmdbSearchCandidates(vod, type);
  let best = null, bestScore = 0, bestYearDiff = Infinity;
  for (const { item, score } of candidates) {
    const firstYear = tmdbYearOf(type === 'movie' ? item.release_date : item.first_air_date);
    let expectedYear = firstYear;
    if (type === 'tv') {
      if (item.number_of_seasons && season > Number(item.number_of_seasons)) continue;
      if (season > 0) {
        /* 季存在性检查：第 N 季（N>=1）在条目里不存在就直接跳过该候选，
           不再像以前那样把 404 当成年份未知放行（空壳条目就是这么赢的）。
           季号为 0（标题里没写季）时不查，沿用首播年兜底。 */
        expectedYear = await tmdbSeasonYear(item.id, season);
        if (expectedYear === null) continue;
      }
      if (year && expectedYear && Math.abs(year - expectedYear) > 1) {
        /* 季年份对不上：再看源站年份落不落在整部剧的播出跨度里。
           源站年份经常写错（入库年/最近更新年），只认单季年份会把对的条目筛掉
           （如 超飞 S2 源站 2022，71026 S2 是 2017）。 */
        const span = await tmdbSeriesSpan(item.id);
        if (!span || year < span.min || year > span.max) continue;
      } else if (year && !expectedYear) {
        /* 该季没有播出年（或条目没有首播年）：同样用整部剧的跨度兜底，
           而不是像以前那样直接放行（123880 超级飞侠大百科 S2 无播出年就是这么赢的）。 */
        const span = await tmdbSeriesSpan(item.id);
        if (span && (year < span.min || year > span.max)) continue;
        if (!span && firstYear && year < firstYear - 1) continue;
      }
    } else if (firstYear && year && Math.abs(year - firstYear) > 1) continue;
    const diff = year && expectedYear ? Math.abs(year - expectedYear) : 999;
    if (score > bestScore || (score === bestScore && diff < bestYearDiff)) {
      bestScore = score; bestYearDiff = diff; best = item;
    }
  }
  if (!best) return null;
  return { tmdbId: Number(best.id), mediaType: type, season,
    title: clean(best.title || best.name || best.original_title || best.original_name),
    year: tmdbYearOf(type === 'movie' ? best.release_date : best.first_air_date), score: bestScore };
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
  // 同一作品正在后台匹配时，手动匹配等它结束再执行，而不是直接返回“匹配失败”。
  if (tmdbInFlight.has(id)) {
    try { await tmdbInFlight.get(id); } catch {}
    if (!opts.force) return tmdbMap.get(id) || null;
  }
  const job = (async () => {
    const match = opts.manualId
      ? await tmdbManualMatch(vod, opts.manualId, opts.manualType, opts.season)
      : await tmdbAutoMatch(vod);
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
        try {
          if (tmdbMap.has(Number(row.vod_id))) { tmdbFull.skipped++; tmdbClearFailed(row.vod_id); }
          else if (await tmdbMatchVod(vod)) { tmdbFull.matched++; tmdbClearFailed(row.vod_id); }
          else tmdbFull.failed++;
        } catch (e) {
          tmdbFull.failed++;
          tmdbFull.error = e.message;
          tmdbMarkFailed(row.vod_id, e.message);
          if (e.status === 401) tmdbFull.stopRequested = true;
          console.error('[tmdb] match failed #' + row.vod_id + ':', e.message);
        }
        const cursor = { firstSeen: Number(row.first_seen_at) || 0, vodId: Number(row.vod_id) };
        tmdbFull.cursor = cursor;
        metaSet('tmdb_full_cursor', JSON.stringify(cursor));
        await tmdbSleep(TMDB_DELAY_MS);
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
        try {
          if (tmdbMap.has(Number(row.vod_id))) { tmdbInc.processed++; tmdbClearFailed(row.vod_id); }
          else if (await tmdbMatchVod(vod)) { tmdbInc.matched++; tmdbInc.processed++; tmdbClearFailed(row.vod_id); }
          else tmdbInc.failed++;
        } catch (e) {
          tmdbInc.failed++; tmdbInc.error = e.message;
          tmdbMarkFailed(row.vod_id, e.message);
          if (e.status === 401) tmdbInc.stopRequested = true;
          console.error('[tmdb] incremental match failed #' + row.vod_id + ':', e.message);
        }
        cursor = { firstSeen: Number(row.first_seen_at) || 0, vodId: Number(row.vod_id) };
        setTmdbIncCursor(cursor);
        await tmdbSleep(TMDB_DELAY_MS);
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
      const row = db.prepare('SELECT json FROM items WHERE vod_id=?').get(vodId);
      if (!row) { tmdbClearFailed(vodId); continue; }
      const vod = rowToVod({ json: row.json, first_seen_at: Date.now() });
      tmdbRetry.current = clean(vod.vod_name);
      tmdbRetry.processed++;
      try {
        if (tmdbMap.has(vodId)) { tmdbClearFailed(vodId); continue; }
        const match = await tmdbMatchVod(vod);
        if (match) { tmdbRetry.matched++; tmdbClearFailed(vodId); }
        else tmdbRetry.failed++;
      } catch (e) {
        tmdbRetry.failed++; tmdbRetry.error = e.message;
        tmdbMarkFailed(vodId, e.message);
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

