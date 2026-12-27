/* ---------------- TMDB aggregation matching ----------------
   只在显式开启且配置 Key 后运行。匹配结果写入 tmdb_matches，
   Emby 的 Movie/Series 通过 ProviderIds.Tmdb 暴露，Forward/Rex 才能做聚合。
   全量扫描按 first_seen_at DESC 从新入库向旧库走，可随时停止；
   增量游标独立保存，不受全量停止影响。 */
const tmdbSleep = ms => new Promise(r => setTimeout(r, ms));
const tmdbSearchCache = new Map();
const tmdbSeasonCache = new Map();
const tmdbSeriesCache = new Map();
/* 匹配阈值与打分常量（原散落在各处的魔法数字，见 1.0.10 审查） */
const TMDB_SCORE_THRESHOLD = 0.72; // 标题分阈值：低于此的候选直接滤掉
const TMDB_SCORE_EDGE_LOW = 0.65;  // 二段阈值下限：[0.65, 0.72) 的候选仅在唯一可用时放行
const TMDB_SUBSTRING_BASE = 0.6;   // 子串分支基础分
const TMDB_SUBSTRING_LEN = 0.35;   // 子串分支长度比权重
const TMDB_SEASON_MAX = 100;       // 季号上限（手动指定仍校验 0-100）
const TMDB_BARE_SEASON_MAX = 30;   // 末尾裸数字认作季号的上限（再大就是年份或编号，如 X战警97）
const TMDB_CROSS_TYPE_MARGIN = 0.1; // 跨类型兜底：另一端要比分高出这么多才抢走（同名系列 0.862 抢不走正确的电影 0.8）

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
    /* 429 单独保留状态：以前最后一次尝试后也被抹成 502，限流会被当成普通错误记进失败表 */
    err.status = res.status === 401 ? 401 : (res.status === 404 ? 404 : (res.status === 429 ? 429 : 502));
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
/* 繁体 → 简体对照（标题打分前归一化；只覆盖常见异体字，如 櫻/樱）。
   每项恰好两个字：[繁体, 简体]。 */
const TMDB_TRAD_SIMP_PAIRS = ['櫻樱','龍龙','龜龟','樂乐','學学','寶宝','靈灵','體体','頭头','髮发','發发','兒儿','書书','畫画','話话','說说','讀读','寫写','點点','麵面','團团','員员','圓圆','願愿','還还','過过','邊边','達达','運运','遠远','選选','關关','開开','間间','問问','雲云','電电','視视','聽听','車车','馬马','魚鱼','鳥鸟','麥麦','黃黄','紅红','綠绿','藍蓝','顏颜','鬱郁','鑑鉴','歲岁','親亲','歡欢','難难','價价','錢钱','鐵铁','銀银','銅铜','鋼钢','錄录','錶表','鐘钟','鏡镜','長长','門门','閒闲','陽阳','陰阴','霧雾','雞鸡','豬猪','貓猫','讓让','認认','識识','實实','對对','萬万','國国','圖图','乾干','後后','裡里','麼么'];
const tmdbTradToSimp = new Map(TMDB_TRAD_SIMP_PAIRS.map(p => [p[0], p[1]]));
function tmdbNormTitle(value) {
  return String(value == null ? '' : value).toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '')
    .split('').map(ch => tmdbTradToSimp.get(ch) || ch).join('');
}
function tmdbStripQuality(value) {
  return String(value == null ? '' : value)
    .replace(/普通话版?|国语版?|粤语版?|日语版?|英语版?|中配版?|原声版?|台配版?|港配版?/g, '')
    .replace(/未删减版?|修复版?|重映版?|完整版|导演剪辑版|加更版|会员版|抢先版|高清版?|超清版?|蓝光版?|tc版?/gi, '')
    .replace(/剧场版\d*|\bova\b/gi, '')
    .replace(/\b(?:hd|bluray|blu-ray|web-?dl|hdtv|4k|2160p|1080p|720p)\b/gi, '');
}
function tmdbBaseTitle(value) {
  /* 剥季/部/篇/期/章标记与续篇/前篇/后篇；“第一部分”不剥（(?!分) 守住“分”字，
     否则“亨利六世：第一部分”会被切成“亨利六世分”） */
  return tmdbNormTitle(tmdbStripQuality(value)
    .replace(/第\s*(?:[0-9]+|[一二三四五六七八九十]+)\s*[季部篇期章](?!分)/g, '')
    .replace(/(续篇|前篇|后篇)\s*$/, ''));
}
const TMDB_CN_DIGITS = { '一': 1, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9 };
function tmdbSeasonNum(s) {
  if (/^\d+$/.test(s)) { const n = Number(s); return n >= 0 ? n : 1; }
  if (s === '十') return 10;
  if (s.length === 1) return TMDB_CN_DIGITS[s] || 1;
  if (s[0] === '十') return 10 + (TMDB_CN_DIGITS[s[1]] || 0);
  if (s[1] === '十') return (TMDB_CN_DIGITS[s[0]] || 0) * 10 + (TMDB_CN_DIGITS[s[2]] || 0);
  return 1;
}
function tmdbSeasonOf(value) {
  const v = String(value || '');
  /* 1) 第X季/部/篇/期/章（base/series 三处用同一套标记集，不再各自为政） */
  let m = /第\s*([0-9]+|[一二三四五六七八九十]+)\s*[季部篇期章]/.exec(v);
  if (m) return tmdbSeasonNum(m[1]);
  /* 1b) 特别集/特别篇/特别节目：TMDB 里挂在特别季（第 0 季），无显式季号时默认 0。
     如“谜探路德维希：2026圣诞特别集”以前默认 1，Rex 按第 0 季要资源就找不到。
     显式第X季优先（如“第二季特别节目”仍是第 2 季，走上面的规则 1）。 */
  if (/特别集|特别篇|特别节目/.test(v)) return 0;
  /* 2) N之（如“19之”“二之”） */
  m = /([0-9]+|[一二三四五六七八九十]+)\s*之/.exec(v);
  if (m) return tmdbSeasonNum(m[1]);
  /* 3) 续篇/后篇 = 第 2 部，前篇 = 第 1 部（如“警视厅麻药取缔课 续篇”是第 2 季） */
  m = /(续篇|后篇|前篇)\s*$/.exec(v);
  if (m) return m[1] === '前篇' ? 1 : 2;
  /* 4) 末尾裸数字（如“奇芯宝藏2”“秋之回忆2”）；四位年份与纯数字标题不算季，
     超过 30 的也不算（再大就是编号，如 X战警97）。无标记默认 1。 */
  const tail = tmdbStripQuality(v).trim();
  m = /(\D.*?)(\d+)\s*(?:ova)?\s*$/i.exec(tail);
  if (m) { const n = Number(m[2]); if (n >= 1 && n <= TMDB_BARE_SEASON_MAX) return n; }
  return 1;
}
function tmdbTitleSeason(value) {
  /* 候选标题自带的季号（如“中国新声代 第六季”→6），无标记返回 null（不用源站季号）。 */
  const m = /第\s*([0-9]+|[一二三四五六七八九十]+)\s*[季部篇期章]/.exec(String(value || ''));
  if (!m) return null;
  return tmdbSeasonNum(m[1]);
}

/* 源站标题是否带显式季标记（第X季/部/篇/期/章、N之、续篇/前篇/后篇）。
   用于边缘候选的“部号对季号”：玉响四部都是 2015 年，年份分不出，
   只有第一部 342126 的“第一部”对得上源站“玉响完结篇第一部”的“第一部”。 */
function tmdbHasSeasonMarker(value) {
  const v = clean(value || '');
  return /第\s*(?:[0-9]+|[一二三四五六七八九十]+)\s*[季部篇期章]/.test(v)
    || /([0-9]+|[一二三四五六七八九十]+)\s*之/.test(v)
    || /(续篇|后篇|前篇)\s*$/.test(v);
}
function tmdbTitleScore(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  let s = 0;
  if (a.includes(b) || b.includes(a)) {
    const ratio = Math.min(a.length, b.length) / Math.max(a.length, b.length);
    /* 子串分支：短名被长名包含时给高分。长度比打折已删——它误伤了合法的短名匹配
       （如“宝可梦”之于“精灵宝可梦超级愿望”从 0.717 掉到 0.467），而它要防的错配
       （海贼王特别节目）已由下面的特别节目惩罚 + 别名表 + 空壳拦截兜住。 */
    s = TMDB_SUBSTRING_BASE + TMDB_SUBSTRING_LEN * ratio;
  } else {
    const grams = text => { const out = new Set(); for (let i = 0; i < text.length - 1; i++) out.add(text.slice(i, i + 2)); if (text.length === 1) out.add(text); return out; };
    const ga = grams(a), gb = grams(b); let shared = 0;
    for (const g of ga) if (gb.has(g)) shared++;
    s = ga.size && gb.size ? shared / (ga.size + gb.size - shared) : 0;
  }
  /* 一方是“特别节目/特别篇/花絮/番外/特典”而另一方不是：特别节目不是正片季，得分打折
     （如“海贼王(真人版)第二季特别节目”不该赢过正片季）。 */
  const special = /特别节目|特别篇|花絮|番外|特典/;
  if (special.test(a) !== special.test(b)) s -= 0.3;
  return Math.max(0, s);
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
    if (tmdbSeasonCache.size > 500) tmdbSeasonCache.clear();
    tmdbSeasonCache.set(key, null);
    return null;
  }
  if (tmdbSeasonCache.size > 500) tmdbSeasonCache.clear();
  tmdbSeasonCache.set(key, year);
  return year;
}
async function tmdbSeriesDetails(tvId) {
  /* /tv/{id} 详情（带各季列表），供跨度兜底与空壳判断共用，缓存 200 条；不存在返回 null。 */
  const key = String(tvId);
  if (tmdbSeriesCache.has(key)) return tmdbSeriesCache.get(key);
  let d = null;
  try { d = await tmdbGet('/tv/' + tvId, { language: 'zh-CN' }); } catch (e) { if (e.status !== 404) throw e; }
  if (tmdbSeriesCache.size > 200) tmdbSeriesCache.clear();
  tmdbSeriesCache.set(key, d);
  return d;
}
async function tmdbSeriesSpan(tvId) {
  /* 整部剧的播出跨度 {min, max}（年）：取各季（不含第 0 季特别篇）播出年与首播年
     的最小/最大值。季年份对不上或没填时用它兜底；没有任何年份信息时返回 null。 */
  const d = await tmdbSeriesDetails(tvId);
  if (!d) return null;
  const years = (d.seasons || [])
    .filter(s => Number(s.season_number) !== 0)
    .map(s => tmdbYearOf(s.air_date)).filter(y => y > 0);
  const first = tmdbYearOf(d.first_air_date);
  if (first > 0) years.push(first);
  return years.length ? { min: Math.min(...years), max: Math.max(...years) } : null;
}
function tmdbIsStubDetails(d) {
  /* 空壳条目：只有 1 季、1 集、且没有任何播出年（如 232317 暴风恐龙战队第一季）。
     真条目几乎都有首播年；这种条目赢过匹配全靠“年份 0 → 检查跳过”。 */
  if (!d) return false;
  const seasons = (d.seasons || []).filter(s => Number(s.season_number) !== 0);
  if (seasons.length !== 1) return false;
  if (Number(seasons[0].episode_count) !== 1) return false;
  if (tmdbYearOf(d.first_air_date) > 0) return false;
  if (tmdbYearOf(seasons[0].air_date) > 0) return false;
  return true;
}
/* ---------------- 日期集号映射（1.0.12） ----------------
   综艺集标签常是播出日期（20261226 / 第20261226期 / 20261226第3期中），
   episodesOf 只能给顺序号，与 TMDB 集号对不上、Rex 聚合就乱。
   这里按播出日期查 TMDB 该季的集列表，唯一对应时取 TMDB 集号；
   同一天多集、季不存在、标签是花絮类时一律不映射（保持顺序号）。 */
const TMDB_AIRDATE_TTL_MS = 6 * 3600 * 1000; // 季集列表缓存 6 小时（在播综艺每天有新集）
const TMDB_AIRDATE_CACHE_MAX = 200;
const tmdbAirdateCache = new Map(); // `${tvId}:${season}` -> { at, map }
const TMDB_AIRDATE_EXTRA_RE = /发布会|抢鲜|速看版|预告|花絮|番外|特辑|先导片|加更|采访|幕后|彩排/;
function tmdbDateOfLabel(label) {
  /* 集标签里的播出日期 → 'YYYY-MM-DD'；花絮类标签（发布会/抢鲜/速看版…）不是正片，
     返回 null；非法日期（2 月 30 日、13 月）也返回 null。 */
  const raw = String(label || '');
  if (!raw || TMDB_AIRDATE_EXTRA_RE.test(raw)) return null;
  const m = /(19|20)(\d{2})(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])/.exec(raw);
  if (!m) return null;
  const y = Number(m[1] + m[2]), mo = Number(m[3]), d = Number(m[4]);
  const dt = new Date(y, mo - 1, d);
  if (dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== d) return null;
  return y + '-' + m[3] + '-' + m[4];
}
function tmdbAirMapOfSeason(sea) {
  /* 季详情 → 播出日期 → 集号表；同一天多集时该日期记 null（定不了唯一集号），
     无播出日期的集跳过。纯函数，供单测与 tmdbSeasonAirMap 共用。 */
  const map = new Map();
  const eps = (sea && sea.episodes) || [];
  const counts = new Map();
  for (const ep of eps) if (ep && ep.air_date) counts.set(ep.air_date, (counts.get(ep.air_date) || 0) + 1);
  for (const ep of eps) {
    if (!ep || !ep.air_date) continue;
    map.set(ep.air_date, counts.get(ep.air_date) === 1 ? Number(ep.episode_number) : null);
  }
  return map;
}
async function tmdbSeasonAirMap(tvId, season) {
  const key = tvId + ':' + season;
  const hit = tmdbAirdateCache.get(key);
  if (hit && Date.now() - hit.at < TMDB_AIRDATE_TTL_MS) return hit.map;
  let map = new Map();
  try {
    const sea = await tmdbGet('/tv/' + tvId + '/season/' + season, { language: 'zh-CN' });
    map = tmdbAirMapOfSeason(sea);
  } catch (e) { if (e.status !== 404) throw e; }
  if (tmdbAirdateCache.size > TMDB_AIRDATE_CACHE_MAX) tmdbAirdateCache.clear();
  tmdbAirdateCache.set(key, { at: Date.now(), map });
  return map;
}
async function tmdbEpisodeByAirDate(tvId, season, date) {
  if (!tvId || !season || !/^\d{4}-\d{2}-\d{2}$/.test(date || '')) return null;
  const map = await tmdbSeasonAirMap(tvId, season);
  const n = map.get(date);
  return Number.isFinite(n) && n > 0 ? n : null;
}
function tmdbSeriesTitle(value) {
  const v = String(value || '');
  /* 连续剧“剧名第X季/部/篇/期/章：副标题”：副标题会污染搜索词，TMDB 搜不到。
     只取标记之前的剧名作为兜底查询（仅 TV；电影的“第X部”不适用）。 */
  let m = /^(.*?)\s*第\s*(?:[0-9]+|[一二三四五六七八九十]+)\s*[季期部篇章]/.exec(v);
  if (m) { const s = tmdbNormTitle(tmdbStripQuality(m[1])); if (s) return s; }
  /* “X之Y”形：取之之前的剧名，并剥掉其尾部数字（如“超级飞侠19之…”→“超级飞侠”，
     “超级飞侠之奇芯宝藏2”→“超级飞侠”）。 */
  m = /^(.*?)之/.exec(v);
  if (m) {
    const s = tmdbNormTitle(tmdbStripQuality(m[1]).replace(/\s*\d+\s*$/, ''));
    if (s) return s;
  }
  return '';
}
/* 已知译名鸿沟别名表：源站标题与 TMDB 中文名完全不同时搭桥（只覆盖已核实的几组）。
   顺序重要：先判“真人版”再判通用（海贼王真人版 → ONE PIECE，普通海贼王 → 航海王）。
   反向也列一条：源站写“航海王”而 TMDB 电影写“海贼王”（如红发歌姬 900667）。 */
const TMDB_TITLE_ALIASES = [
  { test: t => t.includes('海贼王') && t.includes('真人版'), alt: 'ONE PIECE' },
  { test: t => t.includes('海贼王'), alt: '航海王' },
  { test: t => t.includes('航海王'), alt: '海贼王' },
  { test: t => t.includes('恐龙战队'), alt: '超凡战队' },
  { test: t => t.includes('恐龙战队'), alt: 'Power Rangers' },
];
function tmdbStripTrailingYear(value) {
  /* 剥掉标题尾部粘着的年份（如“惩戒2025”→“惩戒”）；没剥掉或剥完为空返回 ''。 */
  const raw = clean(value || '');
  const s = raw.replace(/\s*(?:19|20)\d{2}\s*$/, '');
  return s && s !== raw ? s : '';
}
function tmdbSearchQueries(vod, type) {
  const out = [];
  const push = (q, base) => { if (q && !out.some(x => x.q === q)) out.push({ q, base }); };
  const base = tmdbBaseTitle(vod.vod_name);
  if (base) push(base, base);
  const full = clean(vod.vod_name);
  if (full && full !== base) push(full, base);
  /* 尾部年份剥离（原查询保留在前：1994 是“艺术学院1994”片名本身，剥离不能替代原查询） */
  const stripped = tmdbStripTrailingYear(vod.vod_name);
  if (stripped) { const sb = tmdbBaseTitle(stripped); if (sb && sb !== base) push(sb, sb); }
  if (type === 'tv') {
    const series = tmdbSeriesTitle(vod.vod_name);
    if (series && series !== base) push(series, series);
  }
  /* 别名桥（译名鸿沟）：查询用原文（带空格，如 ONE PIECE），打分才用归一化——
     归一化会把空格去掉，TMDB 搜“onepiece”搜不到“ONE PIECE”。 */
  for (const a of TMDB_TITLE_ALIASES) {
    if (a.test(vod.vod_name)) { const ab = tmdbNormTitle(a.alt); if (ab) push(clean(a.alt), ab); }
  }
  /* sub 桥：源站 sub 字段常带真英文名（如 Super Wings），中文搜不到时用它。
     sub 常是多段并列（用“ / ”分隔），每段各是一路查询；查询用原文，打分才归一化。 */
  const sub = clean(vod.vod_sub || '');
  if (sub) {
    for (const part of sub.split(/\s*\/\s*/)) {
      const p = clean(part);
      if (!p) continue;
      const pb = tmdbNormTitle(p);
      if (pb && pb !== base) push(p, pb);
    }
  }
  /* “X之Y2”形：去掉尾部数字后整段也是一个查询（如“超级飞侠之奇芯宝藏2”→“超级飞侠之奇芯宝藏”，
     正确条目 334896 是独立的分系列条目，不是主系列的第 2 季）。 */
  if (clean(vod.vod_name).includes('之')) {
    const zp = clean(vod.vod_name).replace(/\s*\d+\s*(?:ova)?\s*$/, '');
    if (zp && zp !== clean(vod.vod_name)) { const zb = tmdbBaseTitle(zp); if (zb && zb !== base) push(zp, zb); }
  }
  return out;
}
async function tmdbSearchCandidates(vod, type) {
  const queries = tmdbSearchQueries(vod, type);
  const endpoint = type === 'movie' ? '/search/movie' : '/search/tv';
  const out = new Map();
  const collect = (data, base) => {
    for (const item of (data.results || [])) {
      const names = [item.title, item.name, item.original_title, item.original_name].filter(Boolean);
      let score = 0;
      for (const n of names) score = Math.max(score, tmdbTitleScore(base, tmdbBaseTitle(n)));
      if (score < TMDB_SCORE_EDGE_LOW) continue;
      const old = out.get(item.id);
      if (!old || score > old.score) out.set(item.id, { item, score, edge: score < TMDB_SCORE_THRESHOLD });
    }
  };
  const runQuery = async (query, base, first) => {
    const cacheKey = type + '|' + query;
    let data;
    if (tmdbSearchCache.has(cacheKey)) data = tmdbSearchCache.get(cacheKey);
    else {
      const params = { query, language: 'zh-CN', include_adult: 'false' };
      data = await tmdbGet(endpoint, params);
      if (tmdbSearchCache.size > 300) tmdbSearchCache.clear();
      tmdbSearchCache.set(cacheKey, data);
    }
    collect(data, base);
    /* 首路查询结果满 20 且总数更多时翻第 2 页（正确条目可能在第 2 页，
       如“追击”362997 在第 2 页第 18 位）。第 2 页也进缓存，同一标题反复匹配不再重拉。 */
    if (first && data.total_results > 20 && (data.results || []).length >= 20) {
      const cacheKey2 = cacheKey + '|p2';
      let data2;
      if (tmdbSearchCache.has(cacheKey2)) data2 = tmdbSearchCache.get(cacheKey2);
      else {
        data2 = await tmdbGet(endpoint, { query, language: 'zh-CN', include_adult: 'false', page: 2 });
        if (tmdbSearchCache.size > 300) tmdbSearchCache.clear();
        tmdbSearchCache.set(cacheKey2, data2);
      }
      collect(data2, base);
    }
  };
  /* 跑完所有查询后再截断：以前首路满 8 即 break，会跳过后面的兜底查询。 */
  for (let i = 0; i < queries.length; i++) await runQuery(queries[i].q, queries[i].base, i === 0);
  /* 全标题 0 结果时按冒号/间隔号截断重试（如“书虫侦探：命运之冠”→“书虫侦探”） */
  if (out.size === 0) {
    const short = clean(vod.vod_name).split(/[:：·・]/)[0].trim();
    if (short && short.length >= 2 && tmdbNormTitle(short) !== tmdbBaseTitle(vod.vod_name)) {
      await runQuery(short, tmdbBaseTitle(short), false);
    }
  }
  /* 完结篇/最终章是分部标记：去掉它再试（如“玉响完结篇”→“玉响”才能找到 342126） */
  if (out.size === 0) {
    const series = tmdbSeriesTitle(vod.vod_name);
    const s2 = series.replace(/(完结篇|最终章|最终话)\s*$/, '');
    if (s2 && s2 !== series && s2.length >= 2) await runQuery(s2, tmdbBaseTitle(s2), false);
  }
  /* 尾部“在+地点”是副标题的一部分：去掉它再试（如“犯罪现场清理员在意大利”→“犯罪现场清理员”） */
  if (out.size === 0) {
    const s3 = clean(vod.vod_name).replace(/在[^：·]{2,6}\s*$/, '');
    if (s3 && s3 !== clean(vod.vod_name) && s3.length >= 2) await runQuery(s3, tmdbBaseTitle(s3), false);
  }
  /* 候选按分、年份、热度排，取前 12：同名候选太多时（如“复仇者”十几个 1.0 分），
     年份对得上的（如 1996 年版 1123062）不能因为热度低被截掉。 */
  const year = tmdbSourceYear(vod);
  const candYear = item => tmdbYearOf(item.release_date || item.first_air_date);
  const candDiff = item => { const y = candYear(item); return (year && y) ? Math.abs(year - y) : 999; };
  return [...out.values()].sort((a, b) => b.score - a.score || candDiff(a.item) - candDiff(b.item) ||
    (Number(b.item.popularity || 0) - Number(a.item.popularity || 0))).slice(0, 12);
}
async function tmdbAutoMatch(vod) {
  const type = tmdbSourceType(vod);
  const result = await tmdbAutoMatchType(vod, type);
  if (result && result.score >= 1) return result;
  /* 跨类型兜底：一端无匹配、或匹配分不是满分时试另一端；另一端要比分高出 0.1 才抢走
     （同名系列靠小分差不能抢走正确的电影，如海贼王女 0.862 抢不走红发歌姬 0.8）。 */
  const other = type === 'movie' ? 'tv' : 'movie';
  const alt = await tmdbAutoMatchType(vod, other);
  if (!alt) return result;
  if (!result) return alt;
  /* 另一端要比分高出一个档次才抢走：同名系列（如海贼王女 0.862）不能靠小分差抢走正确的电影（红发歌姬 0.8） */
  return alt.score > result.score + TMDB_CROSS_TYPE_MARGIN ? alt : result;
}
async function tmdbAutoMatchType(vod, type) {
  /* 季号按当前查的类型算，不按源站类型（跨类型兜底时源站是电影、查 TV 也要用标题里的季号） */
  const season = type === 'tv' ? tmdbSeasonOf(vod.vod_name) : 0;
  const year = tmdbSourceYear(vod);
  const candidates = await tmdbSearchCandidates(vod, type);
  const viable = [];    // 通过全部检查的候选
  let yearWeak = null;  // 仅年份不合、标题分 1.0 的候选（重映年/源站年份错时兜底）
  let yearWeakCount = 0;
  const noteYearWeak = (item, s, ssn) => {
    if (s !== 1) return;
    yearWeakCount++;
    if (yearWeakCount === 1) yearWeak = { item, score: s, season: ssn };
  };
  for (const { item, score, edge } of candidates) {
    const firstYear = tmdbYearOf(type === 'movie' ? item.release_date : item.first_air_date);
    let expectedYear = firstYear;
    /* 按季分条目：候选标题自带“第X季”（如 315857“中国新声代 第六季”只有 S6），
       用它自己的季号参与匹配，而不是一律按源站季号查 404。 */
    let checkSeason = season;
    if (type === 'tv') {
      const candSeason = tmdbTitleSeason(item.name || item.title || '');
      if (candSeason != null) checkSeason = candSeason;
      if (checkSeason > 0) {
        /* 季存在性检查：第 N 季（N>=1）在条目里不存在就直接跳过该候选，
           不再像以前那样把 404 当成年份未知放行（空壳条目就是这么赢的）。
           季号为 0（标题里没写季）时不查，沿用首播年兜底。 */
        expectedYear = await tmdbSeasonYear(item.id, checkSeason);
        if (expectedYear === null) continue;
      }
      /* 空壳拦截：第 1 季候选只有 1 季 1 集且无任何播出年时跳过（232317 就是这么赢的） */
      if (checkSeason === 1) {
        const d = await tmdbSeriesDetails(item.id);
        if (tmdbIsStubDetails(d)) continue;
      }
      if (year && expectedYear && Math.abs(year - expectedYear) > 1) {
        /* 季年份对不上：再看源站年份落不落在整部剧的播出跨度里。
           源站年份经常写错（入库年/最近更新年），只认单季年份会把对的条目筛掉
           （如 超飞 S2 源站 2022，71026 S2 是 2017）。 */
        const span = await tmdbSeriesSpan(item.id);
        if (!span || year < span.min || year > span.max) { noteYearWeak(item, score, checkSeason); continue; }
      } else if (year && !expectedYear) {
        /* 该季没有播出年（或条目没有首播年）：同样用整部剧的跨度兜底，
           而不是像以前那样直接放行（123880 超级飞侠大百科 S2 无播出年就是这么赢的）。 */
        const span = await tmdbSeriesSpan(item.id);
        if (span && (year < span.min || year > span.max)) { noteYearWeak(item, score, checkSeason); continue; }
        if (!span && firstYear && year < firstYear - 1) continue;
      }
    } else if (firstYear && year && Math.abs(year - firstYear) > 1) {
      /* 电影年份放宽：标题分 1.0 且唯一时才放行（如火烧岛 2022 源站年是重映年，实为 1991 年版） */
      noteYearWeak(item, score, 0);
      continue;
    }
    const diff = year && expectedYear ? Math.abs(year - expectedYear) : 999;
    viable.push({ item, score, edge: !!edge, diff, season: checkSeason,
      hasDate: firstYear > 0 || expectedYear > 0 });
  }
  const sortPool = arr => arr.sort((a, b) => {
    /* 分差 0.05 以内算平手，让年份更近的赢（如数码宝贝 36199 与 36200 分差 0.013，
       36199 年份对得上就该赢；分差大时仍以分数为准） */
    if (Math.abs(a.score - b.score) > 0.05) return b.score - a.score;
    return a.diff - b.diff;
  });
  const toResult = best => ({ tmdbId: Number(best.item.id), mediaType: type, season: best.season,
    title: clean(best.item.title || best.item.name || best.item.original_title || best.item.original_name),
    year: tmdbYearOf(type === 'movie' ? best.item.release_date : best.item.first_air_date), score: best.score });
  /* 二段阈值：[0.65, 0.72) 的边缘候选仅在唯一可用时放行（降阈值只会放更多错的）；
     多个边缘候选时，年份明显更近的那一个（diff 严格更小）也可以放行
     （如玉响四部都是 0.7 分，只有第一部 342126 是 2015 年、diff 0）。 */
  const solid = viable.filter(v => !v.edge);
  let pool = [];
  if (solid.length) pool = solid;
  else if (viable.length === 1) pool = viable;
  else if (viable.length > 1) {
    const ranked = sortPool([...viable]);
    if (ranked[0].diff < ranked[1].diff) pool = [ranked[0]];
    else if (tmdbHasSeasonMarker(vod.vod_name)) {
      /* 年份分不出时，用候选标题里的“第X部”号对源站季号，且只认唯一匹配 */
      const srcSeason = tmdbSeasonOf(vod.vod_name);
      const partMatch = ranked.filter(v =>
        tmdbTitleSeason(clean(v.item.title || v.item.name || '')) === srcSeason);
      if (partMatch.length === 1) pool = [partMatch[0]];
    }
  }
  if (pool.length) {
    const best = sortPool(pool)[0];
    /* 无年份的候选让路给有年份的弱候选：没日期的条目（如 School Town）没有任何年份证据，
       而弱候选是标题分 1.0 且年份只差 2 年的已知条目（如艺术学院 954905）。 */
    if (!best.hasDate && yearWeak && yearWeakCount === 1) {
      const w = yearWeak;
      return { tmdbId: Number(w.item.id), mediaType: type, season: w.season,
        title: clean(w.item.title || w.item.name || w.item.original_title || w.item.original_name),
        year: tmdbYearOf(type === 'movie' ? w.item.release_date : w.item.first_air_date), score: w.score };
    }
    return toResult(best);
  }
  /* 年份弱候选：标题分 1.0、仅年份不合、且只有一个时放行；有两个以上说明有歧义，不放 */
  if (yearWeak && yearWeakCount === 1) {
    const w = yearWeak;
    return { tmdbId: Number(w.item.id), mediaType: type, season: w.season,
      title: clean(w.item.title || w.item.name || w.item.original_title || w.item.original_name),
      year: tmdbYearOf(type === 'movie' ? w.item.release_date : w.item.first_air_date), score: w.score };
  }
  return null;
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
  /* 电影不存季号：以前传 season=5 会原样存进 tmdb_matches.season */
  if (chosen === 'movie') season = 0;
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
  /* 同一作品正在后台匹配时，等它结束再决定：避免两个 force 并发各起一个 job、后写者胜。
     等完重查一遍在途状态——先醒来的那个起了新 job，后醒来的等它，而不是自己再起一个。 */
  while (tmdbInFlight.has(id)) {
    try { await tmdbInFlight.get(id); } catch {}
    if (!opts.force) return tmdbMap.get(id) || null;
  }
  const job = (async () => {
    const match = opts.manualId
      ? await tmdbManualMatch(vod, opts.manualId, opts.manualType, opts.season)
      : (opts.precomputed || await tmdbAutoMatch(vod));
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
        let didApi = false;
        try {
          if (tmdbMap.has(Number(row.vod_id))) { tmdbFull.skipped++; tmdbClearFailed(row.vod_id); }
          else if (await tmdbMatchVod(vod)) { tmdbFull.matched++; tmdbClearFailed(row.vod_id); didApi = true; }
          else { tmdbFull.failed++; didApi = true; }
        } catch (e) {
          tmdbFull.failed++;
          tmdbFull.error = e.message;
          /* 异常（限流/网络）不写进失败表：失败表只记“确实没匹配上”，否则一次限流就污染口径 */
          if (e.status === 401) tmdbFull.stopRequested = true;
          console.error('[tmdb] match failed #' + row.vod_id + ':', e.message);
          didApi = true;
        }
        const cursor = { firstSeen: Number(row.first_seen_at) || 0, vodId: Number(row.vod_id) };
        tmdbFull.cursor = cursor;
        metaSet('tmdb_full_cursor', JSON.stringify(cursor));
        /* 只对真正调了 TMDB 的行 sleep：已匹配的行跳过不睡，否则 8.8 万行全量要 7.8 小时 */
        if (didApi) await tmdbSleep(TMDB_DELAY_MS);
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
        /* 已匹配的行不调 TMDB：全量 1.0.10 已修成只对调了 API 的行 sleep，增量这里照抄 */
        const didApi = !tmdbMap.has(Number(row.vod_id));
        try {
          if (tmdbMap.has(Number(row.vod_id))) { tmdbInc.processed++; tmdbClearFailed(row.vod_id); }
          else if (await tmdbMatchVod(vod)) { tmdbInc.matched++; tmdbInc.processed++; tmdbClearFailed(row.vod_id); }
          else { tmdbInc.failed++; tmdbInc.processed++; }
        } catch (e) {
          tmdbInc.failed++; tmdbInc.processed++; tmdbInc.error = e.message;
          /* 异常（限流/网络）不写进失败表：失败表只记“确实没匹配上” */
          if (e.status === 401) tmdbInc.stopRequested = true;
          console.error('[tmdb] incremental match failed #' + row.vod_id + ':', e.message);
        }
        cursor = { firstSeen: Number(row.first_seen_at) || 0, vodId: Number(row.vod_id) };
        setTmdbIncCursor(cursor);
        if (didApi) await tmdbSleep(TMDB_DELAY_MS);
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
      const row = db.prepare('SELECT json, first_seen_at FROM items WHERE vod_id=?').get(vodId);
      if (!row) { tmdbClearFailed(vodId); continue; }
      const vod = rowToVod({ json: row.json, first_seen_at: row.first_seen_at });
      tmdbRetry.current = clean(vod.vod_name);
      tmdbRetry.processed++;
      try {
        if (tmdbMap.has(vodId)) { tmdbClearFailed(vodId); continue; }
        const match = await tmdbMatchVod(vod);
        if (match) { tmdbRetry.matched++; tmdbClearFailed(vodId); }
        else tmdbRetry.failed++;
      } catch (e) {
        tmdbRetry.failed++; tmdbRetry.error = e.message;
        /* 异常（限流/网络）不写进失败表：失败表只记“确实没匹配上” */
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

