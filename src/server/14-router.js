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
