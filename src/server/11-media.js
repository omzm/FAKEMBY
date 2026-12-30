async function resolvePlayable(id, force = false, uid) {
  let m = /^czzy-ep-(\d+)-(\d+)$/.exec(id);
  if (m) {
    const vod = await (force ? vodDetailForPlay(m[1]) : vodDetailById(m[1]));
    const ep = (await episodesWithAirNumbers(vod))[Number(m[2])];
    if (!ep) throw Object.assign(new Error('episode not found'), { status: 404 });
    return { vod, ep, item: episodeItem(vod, ep, uid, seriesInfoForVod(vod)) };
  }
  m = /^czzy-vod-(\d+)$/.exec(id);
  if (m) {
    const vod = await (force ? vodDetailForPlay(m[1]) : vodDetailById(m[1]));
    const eps = episodesOf(vod);
    if (!eps.length) throw Object.assign(new Error('no sources'), { status: 404 });
    return { vod, ep: eps[0], item: vodItem(vod, uid) };
  }
  throw Object.assign(new Error('not playable'), { status: 404 });
}
const hlsProbeCache = new Map();
/* ---------------- 画质探测 ---------------- */
/* 屏蔽阈值：等效宽度低于该值的条目不进入播放器列表。默认 1920，即 720p 及以下
   （1280x720 等效 1280）全部屏蔽；0 表示关闭屏蔽。面板可改，存 meta。 */
const QUALITY_MIN_WIDTH_DEFAULT = 1920;
const QUALITY_PROBE_DELAY_MS = 1500;
function qualityEffWidth(width, height) {
  const w = Number(width) || 0, h = Number(height) || 0;
  return Math.max(w, Math.round(h * 16 / 9));
}
function qualityMinWidth() {
  if (!db) return QUALITY_MIN_WIDTH_DEFAULT;
  const v = metaGet('quality_min_width');
  if (v === null || v === undefined || v === '') return QUALITY_MIN_WIDTH_DEFAULT;
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(0, Math.min(3840, Math.floor(n))) : QUALITY_MIN_WIDTH_DEFAULT;
}
/* 画质屏蔽总开关：默认开启；关闭后过滤与统计都不再屏蔽，探测器也不启动。 */
function qualityBlockEnabled() {
  return metaGet('quality_block_enabled') !== '0';
}
/* 只保留等效宽度最大的那次探测：同一条目多组源里有一组是 1080p 就不屏蔽。 */
function qualityUpsert(vodId, width, height) {
  if (!db || !Number.isFinite(Number(vodId))) return;
  const w = Math.max(0, Math.floor(Number(width) || 0));
  const h = Math.max(0, Math.floor(Number(height) || 0));
  const eff = qualityEffWidth(w, h);
  db.prepare(`INSERT INTO quality(vod_id,width,height,eff_width,probed_at) VALUES(?,?,?,?,?)
    ON CONFLICT(vod_id) DO UPDATE SET width=excluded.width, height=excluded.height,
    eff_width=excluded.eff_width, probed_at=excluded.probed_at
    WHERE excluded.eff_width > quality.eff_width`).run(Number(vodId), w, h, eff, Date.now());
}
function qualityGet(vodId) {
  if (!db) return null;
  return db.prepare('SELECT vod_id, width, height, eff_width, probed_at, keep FROM quality WHERE vod_id=?').get(Number(vodId)) || null;
}
/* 详情弹窗用的单条画质信息：没探测过返回 null；blocked 与过滤/统计同口径
   （开关开 && 阈值>0 && width>0 && eff_width<阈值 && keep=0）。 */
function qualityInfoFor(vodId) {
  const q = qualityGet(vodId);
  if (!q) return null;
  const minW = qualityMinWidth();
  const blocked = qualityBlockEnabled() && minW > 0 && Number(q.width) > 0
    && Number(q.eff_width) < minW && Number(q.keep) === 0;
  return { probed: true, width: Number(q.width) || 0, height: Number(q.height) || 0,
    effWidth: Number(q.eff_width) || 0, keep: Number(q.keep) || 0, blocked: blocked ? 1 : 0 };
}
/* 手动把一条已屏蔽的放出来：keep=1 后过滤与统计都不再把它当屏蔽；行还在表里，
   探测器跳过已探测的行，所以不会被重新屏蔽；以后某组源探到更高分辨率也会自然恢复。 */
function qualityUnblock(vodId) {
  if (!db || !Number.isFinite(Number(vodId))) return false;
  return db.prepare('UPDATE quality SET keep=1 WHERE vod_id=?').run(Number(vodId)).changes > 0;
}
function qualityStats() {
  if (!db) return { probed: 0, blocked: 0 };
  const minW = qualityMinWidth();
  const probed = Number(db.prepare('SELECT COUNT(*) c FROM quality').get().c) || 0;
  const blocked = (qualityBlockEnabled() && minW > 0)
    ? Number(db.prepare('SELECT COUNT(*) c FROM quality WHERE width > 0 AND eff_width < ? AND keep=0').get(minW).c) || 0
    : 0;
  return { probed, blocked };
}
/* 从 H.264 SPS NAL 读真实宽高（去仿真预防字节 + Exp-Golomb 解码）。
   失败返回 null，不抛错。 */
function parseHlsSpsResolution(buf) {
  try {
    const raw = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || []);
    const rbsp = [];
    for (let i = 0; i < raw.length; i++) {
      if (i + 2 < raw.length && raw[i] === 0 && raw[i + 1] === 0 && raw[i + 2] === 3) { rbsp.push(0, 0); i += 2; continue; }
      rbsp.push(raw[i]);
    }
    const b = Buffer.from(rbsp);
    if (b.length < 4) return null;
    let bit = 0;
    const u = n => { let v = 0; for (let i = 0; i < n; i++) { if (bit >= b.length * 8) throw new Error('sps truncated'); v = (v << 1) | ((b[bit >> 3] >> (7 - (bit & 7))) & 1); bit++; } return v; };
    const ue = () => { let z = 0; while (true) { if (bit >= b.length * 8) throw new Error('sps truncated'); if (u(1) === 1) break; z++; if (z > 31) throw new Error('sps bad ue'); } return (1 << z) - 1 + u(z); };
    const se = () => { const v = ue(); return v % 2 === 0 ? -(v / 2) : (v + 1) / 2; };
    const nalHeader = u(8);
    if ((nalHeader & 0x80) !== 0 || (nalHeader & 0x1f) !== 7) return null;
    const profile = u(8); u(8); u(8); ue();
    if (![66, 77, 88, 100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135].includes(profile)) return null;
    let chroma = 1;
    if ([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135].includes(profile)) {
      chroma = ue();
      if (chroma === 3) u(1);
      ue(); ue(); u(1);
      if (u(1)) {
        const n = chroma !== 3 ? 8 : 12;
        for (let i = 0; i < n; i++) if (u(1)) {
          const size = i < 6 ? 16 : 64;
          let last = 8, next = 8;
          for (let j = 0; j < size; j++) { if (next) { const d = se(); next = (last + d + 256) % 256; } last = next || last; }
        }
      }
    }
    ue();
    const poc = ue();
    if (poc === 0) ue();
    else if (poc === 1) { u(1); se(); se(); const n = ue(); for (let i = 0; i < n; i++) se(); }
    ue(); u(1);
    const wMbs = ue() + 1, hMap = ue() + 1;
    const frameOnly = u(1);
    if (!frameOnly) u(1);
    u(1);
    let cropL = 0, cropR = 0, cropT = 0, cropB = 0;
    if (u(1)) { cropL = ue(); cropR = ue(); cropT = ue(); cropB = ue(); }
    let cuX = 1, cuY = 1;
    if (chroma === 1) { cuX = 2; cuY = 2 * (2 - frameOnly); }
    else if (chroma === 2) { cuX = 2; cuY = 1; }
    else if (chroma === 3) { cuX = 1; cuY = 1; }
    const width = wMbs * 16 - (cropL + cropR) * cuX;
    const height = (2 - frameOnly) * hMap * 16 - (cropT + cropB) * cuY;
    if (!width || !height || width < 176 || height < 144 || width > 8192 || height > 8192) return null;
    return { width, height };
  } catch { return null; }
}
/* 取播放列表首个分片的前 256KB，解析 SPS 读真实分辨率。
   源站播放列表是单路媒体列表、没有 EXT-X-STREAM-INF 变体，master 探测读不到
   分辨率时才走这条路。 */
async function probeSegmentResolution(playUrl) {
  try {
    const first = await fetchHlsText(playUrl);
    if (!first) return null;
    const lines = first.text.split(/\r?\n/);
    let segUri = '';
    for (let i = 0; i < lines.length; i++) {
      if (/^#EXTINF:/i.test(lines[i].trim())) { segUri = (lines[i + 1] || '').trim(); break; }
    }
    if (!segUri) return null;
    let segUrl = '';
    try { segUrl = new URL(segUri, playUrl).toString(); } catch { return null; }
    const res = await fetch(segUrl, { headers: { Range: 'bytes=0-262143' },
      signal: AbortSignal.timeout(15000) });
    if (!res.ok && res.status !== 206) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    for (let i = 0; i < buf.length - 4; i++) {
      const sc = (buf[i] === 0 && buf[i + 1] === 0 && buf[i + 2] === 1) ? 3
        : (buf[i] === 0 && buf[i + 1] === 0 && buf[i + 2] === 0 && buf[i + 3] === 1) ? 4 : 0;
      if (!sc) continue;
      if ((buf[i + sc] & 0x1f) === 7) {
        let end = i + sc + 1;
        while (end < buf.length - 3 && !(buf[end] === 0 && buf[end + 1] === 0 && (buf[end + 2] === 1 || (buf[end + 2] === 0 && buf[end + 3] === 1)))) end++;
        const r = parseHlsSpsResolution(buf.slice(i + sc, end));
        if (r) return r;
      }
      i += sc;
    }
    return null;
  } catch { return null; }
}
/* 后台探测用：取某条目第一集的全部播放源，逐个解析分片 SPS，取等效宽度最大的
   一组；全部读不到返回 { width: 0, height: 0 }（记为已探测，不再重复探）。
   详情拉取本身抛错时直接抛错、不记库，下次重探。 */
async function probeItemQuality(vodId) {
  const vod = await vodDetailById(vodId);
  const eps = episodesOf(vod);
  if (!eps.length || !eps[0].sources.length) return { width: 0, height: 0 };
  let best = null;
  for (const s of eps[0].sources) {
    const r = await probeSegmentResolution(s.url).catch(() => null);
    if (r && (!best || qualityEffWidth(r.width, r.height) > qualityEffWidth(best.width, best.height))) best = r;
  }
  return best || { width: 0, height: 0 };
}
function readQualityCursor() {
  try { const v = JSON.parse(metaGet('quality_probe_cursor') || 'null'); return v && Number(v.firstSeen) >= 0 && Number(v.vodId) > 0 ? { firstSeen: Number(v.firstSeen), vodId: Number(v.vodId) } : null; }
  catch { return null; }
}
let qualityProbe = { running: false, stopRequested: false, started: metaGet('quality_probe_started') === '1',
  done: metaGet('quality_probe_done') === '1', cursor: readQualityCursor(), processed: 0,
  low: 0, current: '', startedAt: '', finishedAt: '', error: '' };
function startQualityProbe(reset = false) {
  if (!db) throw Object.assign(new Error('数据库不可用'), { status: 503 });
  if (qualityProbe.running) return false;
  if (!qualityBlockEnabled()) return false;
  if (qualityProbe.done && !reset) return false;
  if (reset) {
    qualityProbe.cursor = null; qualityProbe.done = false; qualityProbe.error = '';
    metaSet('quality_probe_done', '0'); metaSet('quality_probe_cursor', '');
  }
  qualityProbe.started = true;
  metaSet('quality_probe_started', '1');
  runQualityProbe().catch(e => { console.error('[quality] probe failed:', e.message); });
  return true;
}
function stopQualityProbe() { qualityProbe.stopRequested = true; }
async function runQualityProbe() {
  qualityProbe.running = true; qualityProbe.stopRequested = false;
  qualityProbe.processed = 0; qualityProbe.low = 0; qualityProbe.error = '';
  qualityProbe.startedAt = new Date().toISOString(); qualityProbe.finishedAt = '';
  console.log('[quality] probe start');
  try {
    while (!qualityProbe.stopRequested) {
      const args = [];
      let where = 'WHERE type_id_1 IN (1,2,3,4)';
      if (qualityProbe.cursor) {
        where += ' AND (first_seen_at < ? OR (first_seen_at = ? AND vod_id < ?))';
        args.push(qualityProbe.cursor.firstSeen, qualityProbe.cursor.firstSeen, qualityProbe.cursor.vodId);
      }
      const rows = db.prepare(`SELECT vod_id, first_seen_at, name FROM items ${where}
        ORDER BY first_seen_at DESC, vod_id DESC LIMIT 20`).all(...args);
      if (!rows.length) break;
      for (const row of rows) {
        if (qualityProbe.stopRequested) break;
        qualityProbe.current = row.name || '';
        qualityProbe.processed++;
        if (qualityGet(Number(row.vod_id))) { /* 已探测过，直接跳过不睡 */ }
        else {
          try {
            const r = await probeItemQuality(Number(row.vod_id));
            qualityUpsert(Number(row.vod_id), r.width, r.height);
            if (r.width > 0 && qualityEffWidth(r.width, r.height) < qualityMinWidth()) qualityProbe.low++;
          } catch (e) {
            console.error('[quality] probe failed #' + row.vod_id + ':', e.message);
          }
          await new Promise(r => setTimeout(r, QUALITY_PROBE_DELAY_MS));
        }
        const cursor = { firstSeen: Number(row.first_seen_at) || 0, vodId: Number(row.vod_id) };
        qualityProbe.cursor = cursor;
        metaSet('quality_probe_cursor', JSON.stringify(cursor));
      }
    }
    if (!qualityProbe.stopRequested) {
      qualityProbe.done = true;
      metaSet('quality_probe_done', '1');
      console.log('[quality] probe done: processed=' + qualityProbe.processed + ' low=' + qualityProbe.low);
    } else {
      console.log('[quality] probe paused: processed=' + qualityProbe.processed);
    }
  } catch (e) {
    qualityProbe.error = e.message;
    console.error('[quality] probe error:', e.message);
  } finally {
    qualityProbe.running = false; qualityProbe.stopRequested = false; qualityProbe.current = '';
    qualityProbe.finishedAt = new Date().toISOString();
  }
}
function qualityStatus() {
  const s = qualityStats();
  return { enabled: qualityBlockEnabled(), minWidth: qualityMinWidth(), probed: s.probed, blocked: s.blocked,
    running: qualityProbe.running, stopRequested: qualityProbe.stopRequested,
    started: qualityProbe.started, done: qualityProbe.done, cursor: !!qualityProbe.cursor,
    processed: qualityProbe.processed, low: qualityProbe.low, current: qualityProbe.current,
    startedAt: qualityProbe.startedAt, finishedAt: qualityProbe.finishedAt, error: qualityProbe.error };
}
function normalizeCodec(raw) {
  const c = String(raw || '').toLowerCase();
  if (!c) return '';
  if (c.startsWith('avc1') || c === 'avc') return 'h264';
  if (c.startsWith('hvc1') || c.startsWith('hev1') || c.startsWith('hevc')) return 'hevc';
  if (c.startsWith('mp4a')) return 'aac';
  if (c.startsWith('ac-3') || c === 'ac3') return 'ac3';
  if (c.startsWith('ec-3') || c === 'eac3') return 'eac3';
  return c.split('.')[0];
}
async function fetchHlsText(url, maxBytes = 512 * 1024, timeoutMs = 4500) {
  const res = await fetch(url, { headers: { 'User-Agent': UA, Referer: SITE_REFERER },
    signal: AbortSignal.timeout(timeoutMs), redirect: 'follow' });
  if (!res.ok) return null;
  const reader = res.body.getReader();
  const chunks = []; let total = 0, truncated = false;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    if (!value || !value.length) continue;
    if (total + value.length > maxBytes) {
      chunks.push(Buffer.from(value).subarray(0, maxBytes - total)); total = maxBytes; truncated = true;
      try { await reader.cancel(); } catch {}
      break;
    }
    chunks.push(Buffer.from(value)); total += value.length;
  }
  return { text: Buffer.concat(chunks).toString('utf8'), truncated };
}
function parseHlsAttrs(line) {
  const attrs = {};
  const body = String(line || '').slice(String(line || '').indexOf(':') + 1);
  const re = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/g;
  let m;
  while ((m = re.exec(body))) {
    let value = String(m[2] || '').trim();
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    attrs[m[1]] = value;
  }
  return attrs;
}
function subtitleCodecOf(url) {
  try {
    const ext = new URL(url).pathname.toLowerCase().split('.').pop();
    if (ext === 'srt' || ext === 'vtt' || ext === 'ass' || ext === 'ssa') return ext === 'ssa' ? 'ass' : ext;
  } catch {}
  return 'vtt';
}
const hlsProbeInFlight = new Map();
function probeHls(url, vodId) {
  const key = String(url || '');
  let job = hlsProbeInFlight.get(key);
  if (!job) {
    job = probeHlsOnce(key, vodId).finally(() => hlsProbeInFlight.delete(key));
    hlsProbeInFlight.set(key, job);
  }
  return job;
}
async function probeHlsOnce(url, vodId) {
  const key = String(url || '');
  if (!/^https?:\/\//.test(key)) return null;
  const hit = hlsProbeCache.get(key);
  if (hit && Date.now() - hit.at < 30 * 60000) {
    if (vodId && hit.data && hit.data.width) qualityUpsert(Number(vodId), hit.data.width, hit.data.height || 0);
    return hit.data;
  }
  try {
    const first = await fetchHlsText(key);
    if (!first) return null;
    const lines = first.text.split(/\r?\n/);
    const variants = [], subtitles = [];
    let pending = null;
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (line.startsWith('#EXT-X-STREAM-INF:')) { pending = parseHlsAttrs(line); continue; }
      if (line.startsWith('#EXT-X-MEDIA:')) {
        const attrs = parseHlsAttrs(line);
        if (String(attrs.TYPE || '').toUpperCase() === 'SUBTITLES' && attrs.URI) {
          let subUrl = '';
          try { subUrl = new URL(attrs.URI, key).toString(); } catch {}
          if (subUrl && !subtitles.some(s => s.url === subUrl)) {
            subtitles.push({
              url: subUrl,
              name: attrs.NAME || attrs.LANGUAGE || ('字幕 ' + (subtitles.length + 1)),
              language: attrs.LANGUAGE || undefined,
              codec: subtitleCodecOf(subUrl),
              default: /^yes$/i.test(String(attrs.DEFAULT || '')),
              forced: /^yes$/i.test(String(attrs.FORCED || '')),
            });
          }
        }
        continue;
      }
      if (line && !line.startsWith('#')) {
        if (pending) { variants.push({ ...pending, uri: line }); pending = null; }
      }
    }
    let width = 0, height = 0, bandwidth = 0, codecs = '', frameRate = 0, videoRange = '';
    let best = null;
    if (variants.length) {
      best = variants[0];
      for (const v of variants) if (Number(v.BANDWIDTH || 0) >= Number(best.BANDWIDTH || 0)) best = v;
      bandwidth = Number(best.BANDWIDTH || 0) || 0;
      const resM = /^(\d+)x(\d+)$/i.exec(String(best.RESOLUTION || ''));
      if (resM) { width = Number(resM[1]); height = Number(resM[2]); }
      codecs = String(best.CODECS || '');
      frameRate = Number(best['FRAME-RATE'] || 0) || 0;
      videoRange = String(best['VIDEO-RANGE'] || '');
    }
    const codecList = codecs ? codecs.split(',').map(x => x.trim()).filter(Boolean) : [];
    const videoCodec = normalizeCodec(codecList.find(c => /^(avc|hvc|hev|vp0?9|av01)/i.test(c)));
    const audioCodec = normalizeCodec(codecList.find(c => /^(mp4a|ac-3|ec-3|opus|mp3)/i.test(c)));
    /* 单路媒体列表没有变体、RESOLUTION 为空时，用分片 SPS 读真实分辨率；
       读到了就同时记进画质库，播放器列表据此屏蔽低画质条目。 */
    if (!width && !variants.length) {
      const seg = await probeSegmentResolution(key).catch(() => null);
      if (seg) { width = seg.width; height = seg.height; }
    }
    let playlistText = first.text, playlistTruncated = first.truncated;
    if (variants.length) {
      let variantUrl = '';
      try {
        variantUrl = new URL(best.uri, key).toString();
      } catch {}
      if (variantUrl) {
        const vres = await fetchHlsText(variantUrl).catch(() => null);
        if (vres) { playlistText = vres.text; playlistTruncated = vres.truncated; }
        else { playlistText = ''; }
      }
    }
    let duration = 0, sawEnd = false;
    for (const rawLine of playlistText.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (line === '#EXT-X-ENDLIST') { sawEnd = true; continue; }
      const m = /^#EXTINF:\s*([0-9]+(?:\.[0-9]+)?)/i.exec(line);
      if (m) duration += Number(m[1]) || 0;
    }
    // 未读到 ENDLIST 的直播/截断播放列表无法得到完整时长，宁可不填
    if (!sawEnd || duration <= 0) duration = 0;
    else duration = Math.round(duration * 1000) / 1000;
    const data = (width || height || bandwidth || videoCodec || audioCodec || duration || subtitles.length)
      ? { width: width || undefined, height: height || undefined, bandwidth: bandwidth || undefined,
          videoCodec: videoCodec || undefined, audioCodec: audioCodec || undefined,
          duration: duration || undefined, frameRate: frameRate || undefined,
          videoRange: videoRange || undefined,
          subtitles: subtitles.length ? subtitles : undefined,
          truncated: playlistTruncated || undefined }
      : null;
    if (vodId && width > 0 && height > 0) qualityUpsert(Number(vodId), width, height);
    if (hlsProbeCache.size > 400) hlsProbeCache.clear();
    hlsProbeCache.set(key, { at: Date.now(), data });
    return data;
  } catch { return null; }
}
function mediaSources(itemId, ep, probes = []) {
  return ep.sources.map((s, i) => {
    const p = probes[i] || (hlsProbeCache.get(s.url) || {}).data || null;
    // 不确定的编码不要伪造 h264/aac；探测到再输出，让播放器自行兜底
    const streams = [
      { Index: 0, Type: 'Video', Codec: (p && p.videoCodec) || 'h264',
        IsDefault: true, IsExternal: false,
        AverageFrameRate: (p && p.frameRate) || 25, RealFrameRate: (p && p.frameRate) || 25,
        VideoRange: (p && p.videoRange) || 'SDR', VideoRangeType: (p && p.videoRange) || 'SDR',
        ColorPrimaries: 'bt709', ColorSpace: 'bt709', ColorTransfer: 'bt709', BitDepth: 8,
        /* 没探测到时默认报 1080P，免得 Rex 把源归到「其他」分组 */
        Width: (p && p.width) || 1920, Height: (p && p.height) || 1080, BitRate: p && p.bandwidth,
        DisplayTitle: ((p && p.width) || 1920) + 'x' + ((p && p.height) || 1080) },
      { Index: 1, Type: 'Audio', Codec: (p && p.audioCodec) || 'aac',
        IsDefault: true, IsExternal: false, DisplayTitle: '音频',
        Channels: 2, ChannelLayout: 'stereo', SampleRate: 48000 },
    ];
    let defaultSubtitleIndex = -1;
    const subs = p && Array.isArray(p.subtitles) ? p.subtitles : [];
    subs.forEach((sub, si) => {
      const index = 2 + si;
      if (defaultSubtitleIndex < 0 && sub.default) defaultSubtitleIndex = index;
      streams.push({
        Index: index, Type: 'Subtitle', Codec: sub.codec || 'vtt',
        Language: sub.language || undefined,
        DisplayTitle: sub.name || sub.language || ('字幕 ' + (si + 1)),
        IsExternal: true, IsDefault: !!sub.default, IsForced: !!sub.forced,
        IsTextSubtitleStream: true, DeliveryMethod: 'External', DeliveryUrl: sub.url,
      });
    });
    if (defaultSubtitleIndex < 0 && subs.length) defaultSubtitleIndex = 2;
    const runtimeTicks = p && p.duration ? Math.round(p.duration * 10000000) : undefined;
    return {
      Id: itemId + '-src-' + i, Name: s.name, ItemId: itemId,
      Protocol: 'Http', Type: 'Default', Container: 'm3u8', IsRemote: true,
      Path: s.url, DirectStreamUrl: s.url, AddApiKeyToDirectStreamUrl: false,
      SupportsDirectPlay: true, SupportsDirectStream: true, SupportsTranscoding: false,
      IsInfiniteStream: false, RequiresOpening: false, RequiresClosing: false,
      RequiresLooping: false, SupportsProbing: true, SupportsExternalStreams: !!subs.length,
      VideoType: 'VideoFile', Bitrate: p && p.bandwidth, RunTimeTicks: runtimeTicks,
      MediaStreams: streams,
      DefaultAudioStreamIndex: 1,
      DefaultSubtitleStreamIndex: defaultSubtitleIndex >= 0 ? defaultSubtitleIndex : undefined,
      Formats: [],
    };
  });
}

