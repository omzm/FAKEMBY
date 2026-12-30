/* local queries */
function orderClause(sortBy, sortOrder) {
  const raw = String(sortBy || '').split(',')[0].trim().toLowerCase().replace(/[^a-z]/g, '');
  const order = /^asc/i.test(String(sortOrder || '')) ? 'ASC' : 'DESC';
  switch (raw) {
    case 'sortname': case 'name': return `name COLLATE NOCASE ${order}, vod_id ${order}`;
    case 'datecreated': return `first_seen_at ${order}, vod_id ${order}`;
    case 'communityrating': case 'score': return `COALESCE(score, 0) ${order}, vod_id DESC`;
    case 'productionyear': case 'year': return `COALESCE(year, 0) ${order}, vod_id DESC`;
    case 'premieredate': case 'datemodified': return `vod_time ${order}, vod_id DESC`;
    case 'random': return 'RANDOM()';
    default: return 'vod_time DESC, vod_id DESC';
  }
}
function queryLocal({ libType, genreType, search, year, types, filters = [], uid, start, limit, sortBy, sortOrder }) {
  const where = [], args = [];
  if (libType) { where.push('i.type_id_1=?'); args.push(libType); }
  if (genreType) { where.push('i.type_id=?'); args.push(genreType); }
  if (search) {
    const term = String(search).trim();
    /* 空格/标点分词后逐词 AND，「速度 与激情」「碟形世界:魔法的色彩」也能搜到 */
    const tokens = term.split(/[\s:：·・\-—_\/\\|，。,.!?！？'"'""''()（）\[\]【】]+/).filter(Boolean);
    const words = tokens.length ? tokens : [term];
    if (ftsEnabled && words.length === 1 && Array.from(words[0]).length >= 3) {
      where.push('i.vod_id IN (SELECT rowid FROM items_fts WHERE items_fts MATCH ?)');
      args.push('"' + words[0].replace(/"/g, '""') + '"');
    } else {
      for (const w of words) {
        where.push('(i.name LIKE ? ESCAPE \'\\\' OR i.sub LIKE ? ESCAPE \'\\\')');
        const like = '%' + w.replace(/[%_\\]/g, '\\$&') + '%'; args.push(like, like);
      }
    }
  }
  if (year) { where.push('i.year=?'); args.push(Number(year)); }
  const wantMovie = types && types.length === 1 && types[0] === 'Movie';
  const wantSeries = types && types.length === 1 && types[0] === 'Series';
  if (wantMovie) {
    if (MOVIE_TYPES.size) { where.push('i.type_id_1 IN (' + [...MOVIE_TYPES].map(() => '?').join(',') + ')'); args.push(...MOVIE_TYPES); }
    else where.push('i.type_id_1=1');
  }
  if (wantSeries) {
    if (MOVIE_TYPES.size) { where.push('i.type_id_1 NOT IN (' + [...MOVIE_TYPES].map(() => '?').join(',') + ')'); args.push(...MOVIE_TYPES); }
    else where.push('i.type_id_1<>1');
  }
  /* Emby 的 Filters 之前被完全忽略，导致“我的收藏”直接返回全库。
     先按当前用户的 userdata 建 vod_id 集合，再把过滤条件下推到 SQL。 */
  const wanted = new Set(filters || []);
  let include = null;
  const addInclude = (set) => {
    if (!include) include = new Set(set);
    else for (const id of [...include]) if (!set.has(id)) include.delete(id);
  };
  if (wanted.has('IsFavorite')) addInclude(userFlagVodIds(uid, 'IsFavorite'));
  if (wanted.has('IsPlayed')) addInclude(userFlagVodIds(uid, 'Played'));
  if (wanted.has('IsResumable')) addInclude(userFlagVodIds(uid, 'IsResumable'));
  if (wanted.has('IsPlayed') && wanted.has('IsUnplayed')) return { list: [], total: 0 };
  if (include && include.size === 0) return { list: [], total: 0 };
  if (include) {
    const ids = [...include];
    where.push('i.vod_id IN (' + ids.map(() => '?').join(',') + ')');
    args.push(...ids);
  }
  if (wanted.has('IsUnplayed')) {
    const played = userFlagVodIds(uid, 'Played');
    if (played.size) {
      const ids = [...played];
      where.push('i.vod_id NOT IN (' + ids.map(() => '?').join(',') + ')');
      args.push(...ids);
    }
  }
  /* 画质屏蔽：已探测且等效宽度低于阈值的条目不进入播放器列表；未探测（quality 里没有行）
     与读不到分辨率（width=0）的暂时保留；手动放出来的（keep=1）也不屏蔽。
     总开关关闭时不过滤。 */
  const minW = qualityMinWidth();
  if (qualityBlockEnabled() && minW > 0) {
    where.push('i.vod_id NOT IN (SELECT vod_id FROM quality WHERE width > 0 AND eff_width < ? AND keep=0)');
    args.push(minW);
  }
  const clause = where.length ? 'WHERE ' + where.join(' AND ') : '';
  if (!tmdbTvIndex.size) {
    const plain = clause.replace(/\bi\./g, '');
    const rows = db.prepare(`SELECT json, first_seen_at FROM items ${plain} ORDER BY ${orderClause(sortBy, sortOrder)} LIMIT ? OFFSET ?`).all(...args, limit, start);
    return { list: rows.map(rowToVod), total: localCount(plain, args) };
  }
  /* 先按查询命中的候选集合并同库同 TMDB 的多季，再分页，TotalRecordCount 也按合并后的
     组数统计；否则一页里多季被合并后数量变少、总数仍是原始行数，翻页会重复或空页。
     分组键包含 type_id_1：同一部剧若同时出现在不同库，各库仍保留自己的条目和父目录。 */
  const filtered = `SELECT i.vod_id,
      CASE WHEN m.media_type='tv' AND m.tmdb_id IS NOT NULL
        THEN 'tv:' || COALESCE(i.type_id_1, 0) || ':' || m.tmdb_id
        ELSE 'vod:' || i.vod_id END AS merge_key,
      CASE WHEN m.media_type='tv' AND m.tmdb_id IS NOT NULL
        THEN CASE WHEN COALESCE(m.season, 0) > 0 THEN m.season ELSE 1 END
        ELSE 0 END AS merge_season
    FROM items i LEFT JOIN tmdb_matches m ON m.vod_id=i.vod_id ${clause}`;
  const totalKey = 'merged:' + clause + JSON.stringify(args);
  let total = countCache.get(totalKey);
  if (total === undefined) {
    total = Number(db.prepare(`WITH filtered AS (${filtered}) SELECT COUNT(DISTINCT merge_key) c FROM filtered`).get(...args).c) || 0;
    if (countCache.size > 500) countCache.clear();
    countCache.set(totalKey, total);
  }
  const rows = db.prepare(`WITH filtered AS (${filtered}),
    ranked AS (
      SELECT vod_id, ROW_NUMBER() OVER (PARTITION BY merge_key ORDER BY merge_season ASC, vod_id ASC) rn
      FROM filtered
    )
    SELECT json, first_seen_at FROM items
    WHERE vod_id IN (SELECT vod_id FROM ranked WHERE rn=1)
    ORDER BY ${orderClause(sortBy, sortOrder)} LIMIT ? OFFSET ?`).all(...args, limit, start);
  return { list: rows.map(rowToVod), total };
}
function latestLocal(libType, limit) {
  const minW = qualityMinWidth();
  const blocking = qualityBlockEnabled() && minW > 0;
  const qf = blocking ? ' AND vod_id NOT IN (SELECT vod_id FROM quality WHERE width > 0 AND eff_width < ? AND keep=0)' : '';
  const qa = blocking ? [minW] : [];
  const rows = libType
    ? db.prepare('SELECT json, first_seen_at FROM items WHERE type_id_1=?' + qf + ' ORDER BY first_seen_at DESC, vod_time_add DESC LIMIT ?').all(libType, ...qa, limit)
    : db.prepare('SELECT json, first_seen_at FROM items WHERE 1=1' + qf + ' ORDER BY first_seen_at DESC, vod_time_add DESC LIMIT ?').all(...qa, limit);
  return rows.map(rowToVod);
}
const allLibsComplete = () => !!db && SYNC_LIBS.every(l => libComplete(l.type));
const totalCount = () => db ? localCount('') : 0;
const genreCount = type => db ? localCount('WHERE type_id=?', [type]) : 0;
/* Serve from the local DB as soon as it holds rows for the scope, even
   while the first full sync is still running: partial local data beats
   live source queries, which under sync load took tens of seconds and
   timed players out (Rex home: Recursive Limit=99 with no ParentId).
   Live fallback remains only for scopes with nothing synced yet. */
function localReadyFor({ libType, genreType }) {
  if (!db) return false;
  if (genreType) return libComplete((LIBRARIES.find(l => (SUBGENRES[l.type] || []).some(([t]) => t === genreType)) || {}).type) || genreCount(genreType) > 0;
  if (libType) return libComplete(libType) || libCount(libType) > 0;
  return allLibsComplete() || totalCount() > 0;
}

