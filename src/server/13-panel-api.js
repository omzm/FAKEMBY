/*@PANEL@*/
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

