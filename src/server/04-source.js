/* ---------------- czzy source ---------------- */
const cache = new Map();
/* opts.timeout/attempts: user-facing calls pass shorter values so a slow
   source fails fast instead of hanging the player past its timeout;
   sync keeps the patient defaults. */
async function czzy(fields, ttl = 300000, opts = {}) {
  const timeout = opts.timeout || 20000;
  const attempts = opts.attempts || 3;
  const key = JSON.stringify(fields);
  if (ttl > 0) { const hit = cache.get(key); if (hit && Date.now() - hit.at < ttl) return hit.data; }
  const qs = Object.entries(fields).filter(([, v]) => v !== '' && v != null)
    .map(([k, v]) => encodeURIComponent(k) + '=' + encodeURIComponent(v)).join('&');
  let lastErr;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const res = await fetch(CZZY_API + '?' + qs, {
        headers: { 'User-Agent': UA, Referer: SITE_REFERER },
        signal: AbortSignal.timeout(timeout),
      });
      if (!res.ok) throw new Error('czzy HTTP ' + res.status);
      const data = await res.json();
      if (!data || Number(data.code) !== 1 || !Array.isArray(data.list)) throw new Error('czzy bad payload');
      if (ttl > 0) { if (cache.size > 500) cache.clear(); cache.set(key, { at: Date.now(), data }); }
      return data;
    } catch (e) { lastErr = e; if (attempt < attempts - 1) await new Promise(r => setTimeout(r, 600 * (attempt + 1))); }
  }
  throw lastErr;
}
const clean = v => String(v == null ? '' : v).replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
function shareToPlay(url) {
  const raw = String(url || '').trim();
  if (!PLAY_REWRITE_RULES.length) return raw;
  for (const rule of PLAY_REWRITE_RULES) {
    if (rule.re.test(raw)) return raw.replace(rule.re, rule.replace);
  }
  return raw;
}
function parseGroups(vod) {
  const names = String(vod.vod_play_from || '').split('$$$');
  const blocks = String(vod.vod_play_url || '').split('$$$');
  const groups = [];
  blocks.forEach((block, i) => {
    const entries = [];
    for (const raw of block.split('#')) {
      const text = String(raw || '').trim(); if (!text) continue;
      const cut = text.indexOf('$');
      const label = clean(cut >= 0 ? text.slice(0, cut) : '正片') || ('第' + (entries.length + 1) + '集');
      const url = shareToPlay(clean(cut >= 0 ? text.slice(cut + 1) : text));
      if (/^https?:\/\//.test(url)) entries.push({ label, url });
    }
    if (entries.length) groups.push({ name: clean(names[i]) || ('线路' + (groups.length + 1)), entries });
  });
  return groups;
}
function episodesOf(vod) {
  const groups = parseGroups(vod);
  if (!groups.length) return [];
  let base = groups[0];
  for (const g of groups) if (g.entries.length > base.entries.length) base = g;
  return base.entries.map((entry, index) => {
    const sources = [];
    for (const g of groups) {
      const pos = g.entries[index];
      const cand = pos && pos.label === entry.label ? pos
        : (g.entries.length === base.entries.length ? pos : g.entries.find(e => e.label === entry.label));
      if (cand) sources.push({ name: g.name, url: cand.url });
    }
    const num = /(?:第\s*)?(\d+)\s*(?:集|话|話|回|期)/.exec(entry.label) || /^(\d+)$/.exec(entry.label);
    /* 综艺标签常是日期（20220101期），解析出的集号是八位数，
       Rex 拿它对 TMDB 集号对不上就判没资源；大集号改用顺序号 */
    const parsed = num ? Number(num[1]) : 0;
    return { label: entry.label, index, number: parsed > 0 && parsed < 10000 ? parsed : index + 1, sources };
  }).filter(e => e.sources.length);
}
/* 父类优先取源站 type_id_1；缺失/为 0（包括字符串 "0"）时按配置还原：
   库本体（如短剧 type_id=5）父类为自身，子分类（如电影下的 6=纪录片）归回所属库，
   旧的 type_id>=100 约定仍按 floor(type_id/100)。 */
function parentTypeOf(vod) {
  const t = Number(vod.type_id || 0);
  const p = Number(vod.type_id_1 || 0);
  if (Number.isFinite(p) && p > 0) return p;
  if (FALLBACK_PARENT_TYPES.has(t)) return FALLBACK_PARENT_TYPES.get(t);
  return t >= 100 ? Math.floor(t / 100) : t;
}
function isMovie(vod) {
  const parent = parentTypeOf(vod);
  return MOVIE_TYPES.size ? MOVIE_TYPES.has(parent) : parent === 1;
}
function epCount(vod) {
  if (vod.vod_play_url) return episodesOf(vod).length;
  return Number(vod.vod_serial) || Number(vod.vod_total) || undefined;
}

