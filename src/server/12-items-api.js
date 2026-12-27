async function handleItems(url, uid) {
  const q = url.searchParams;
  const start = Math.max(0, Number(q.get('StartIndex') || 0));
  const limit = Math.min(500, Math.max(1, Number(q.get('Limit') || 100)));
  const parentId = q.get('ParentId') || '';
  const types = (q.get('IncludeItemTypes') || '').split(',').filter(Boolean);
  const search = q.get('SearchTerm') || '';
  const filters = (q.get('Filters') || '').split(',').map(s => s.trim()).filter(Boolean);
  const genreIds = (q.get('GenreIds') || '').split(',').filter(Boolean);
  const ids = (q.get('Ids') || '').split(',').filter(Boolean);
  const year = q.get('Years') ? q.get('Years').split(',')[0] : '';

  if (ids.length) {
    const items = await itemsByIds(ids.slice(start, start + 100), uid);
    return queryResult(items, items.length, start);
  }
  let m;
  if ((m = /^czzy-season-(\d+)$/.exec(parentId)) || ((m = /^czzy-vod-(\d+)$/.exec(parentId)) && types.includes('Episode'))) {
    const vod = await vodDetailById(m[1]);
    const series = seriesInfoForVod(vod);
    const eps = (await episodesWithAirNumbers(vod)).map(ep => episodeItem(vod, ep, uid, series));
    return queryResult(eps.slice(start, start + limit), eps.length, start);
  }
  if ((m = /^czzy-vod-(\d+)$/.exec(parentId))) {
    const vod = await vodById(m[1]);
    if (isMovie(vod)) return queryResult([], 0, start);
    const series = seriesInfoForVod(vod);
    const vods = series.siblings.length ? series.siblings : [vod];
    const seasons = vods.map(v => seasonItem(v, uid, series));
    return queryResult(seasons.slice(start, start + limit), seasons.length, start);
  }
  const libMatch = /^czzy-lib-(\d+)$/.exec(parentId);
  const genreMatch = genreIds.length ? /^czzy-genre-(\d+)$/.exec(genreIds[0]) : null;
  if (!search && !genreMatch && !libMatch &&
      (types.includes('CollectionFolder') || q.get('Recursive') === 'false' && !parentId)) {
    return queryResult(LIBRARIES.map(l => libraryItem(l, uid)), LIBRARIES.length, start);
  }
  /* local DB whenever it holds rows for the scope (even mid-sync);
     live czzy fallback only for scopes with nothing synced yet */
  const providerIds = (q.get('AnyProviderIdEquals') || '').split(',').map(s => s.trim()).filter(Boolean);
  if (providerIds.length) {
    const items = await itemsByProviderIds(providerIds, types, uid);
    return queryResult(items.slice(start, start + limit), items.length, start);
  }
  const wantHistory = filters.includes('IsPlayed') && !search && !parentId &&
    (types.includes('Episode') || types.includes('Movie'));
  if (wantHistory) {
    const { items, total } = await historyItems(uid, types.includes('Episode'), types.includes('Movie'), start, limit);
    return queryResult(items, total, start);
  }
  const libType = libMatch ? Number(libMatch[1]) : null;
  const genreType = genreMatch ? Number(genreMatch[1]) : null;
  const localReady = localReadyFor({ libType, genreType });
  if (localReady) {
    const { list, total } = queryLocal({ libType, genreType, search, year, types, filters, uid, start, limit,
      sortBy: q.get('SortBy') || '', sortOrder: q.get('SortOrder') || '' });
    return queryResult(mergedVodItems(list, uid), total, start);
  }
  let fields;
  if (search) fields = { ac: 'videolist', wd: search };
  else if (genreType) fields = { ac: 'videolist', t: genreType };
  else if (libType) fields = { ac: 'videolist', t: libType };
  else fields = { ac: 'videolist' };
  if (year) fields.year = year;
  const { list, total } = await windowOf(fields, start, limit);
  let items = mergedVodItems(list, uid);
  if (types.length) items = items.filter(it => types.includes(it.Type));
  return queryResult(items, total, start);
}
/* 列表页可用一天内的详情缓存（条目有更新时同步任务会清掉缓存） */
const LIST_CACHE_MIN = DETAIL_CACHE_MIN > 0 ? Math.max(DETAIL_CACHE_MIN, 1440) : 0;
async function mapLimit(list, n, fn) {
  const out = new Array(list.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, list.length) }, async () => {
    while (next < list.length) { const i = next++; out[i] = await fn(list[i]); }
  }));
  return out;
}
const itemsByIds = async (ids, uid) =>
  (await mapLimit(ids, 4, id => itemById(id, uid, LIST_CACHE_MIN).catch(() => null))).filter(Boolean);
async function itemById(id, uid, maxAgeMin) {
  let m;
  if ((m = /^czzy-lib-(\d+)$/.exec(id))) {
    const lib = LIBRARIES.find(l => l.type === Number(m[1]));
    if (!lib) throw Object.assign(new Error('not found'), { status: 404 });
    return libraryItem(lib, uid);
  }
  if ((m = /^czzy-season-(\d+)$/.exec(id))) {
    const vod = await vodById(m[1]);
    return seasonItem(vod, uid, seriesInfoForVod(vod));
  }
  if ((m = /^czzy-ep-(\d+)-(\d+)$/.exec(id))) {
    const vod = await vodDetailById(m[1], false, maxAgeMin);
    const ep = (await episodesWithAirNumbers(vod))[Number(m[2])];
    if (!ep) throw Object.assign(new Error('not found'), { status: 404 });
    return episodeItem(vod, ep, uid, seriesInfoForVod(vod));
  }
  if ((m = /^czzy-vod-(\d+)$/.exec(id))) {
    const vod = await vodById(m[1]);
    const movie = isMovie(vod);
    const siblings = movie ? null : siblingSeasonVods(m[1]);
    const item = applyMergedSeriesMeta(vodItem(vod, uid), siblings);
    if (movie) {
      /* Rex 看详情的 MediaSources 判断有没有资源，电影以前没带被判没资源。 */
      try {
        const detail = await vodDetailById(m[1], false, maxAgeMin);
        const ep = episodesOf(detail)[0];
        if (ep) {
          const sources = mediaSources(id, ep);
          item.Container = 'm3u8';
          item.Path = sources[0] ? sources[0].Path : undefined;
          item.MediaSources = sources;
          item.MediaStreams = sources[0] ? sources[0].MediaStreams : undefined;
          if (!item.RunTimeTicks && sources[0]) item.RunTimeTicks = sources[0].RunTimeTicks;
        }
      } catch {}
    }
    return item;
  }
  throw Object.assign(new Error('not found'), { status: 404 });
}


/* ---------------- admin panel (ip:port/ or /panel) ---------------- */
