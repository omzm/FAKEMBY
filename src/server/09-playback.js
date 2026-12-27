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

