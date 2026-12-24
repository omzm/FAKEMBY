async function resolvePlayable(id, force = false, uid) {
  let m = /^czzy-ep-(\d+)-(\d+)$/.exec(id);
  if (m) {
    const vod = await (force ? vodDetailForPlay(m[1]) : vodDetailById(m[1]));
    const ep = episodesOf(vod)[Number(m[2])];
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
function probeHls(url) {
  const key = String(url || '');
  let job = hlsProbeInFlight.get(key);
  if (!job) {
    job = probeHlsOnce(key).finally(() => hlsProbeInFlight.delete(key));
    hlsProbeInFlight.set(key, job);
  }
  return job;
}
async function probeHlsOnce(url) {
  const key = String(url || '');
  if (!/^https?:\/\//.test(key)) return null;
  const hit = hlsProbeCache.get(key);
  if (hit && Date.now() - hit.at < 30 * 60000) return hit.data;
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
    if (variants.length) {
      let best = variants[0];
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
    let playlistText = first.text, playlistTruncated = first.truncated;
    if (variants.length) {
      let variantUrl = '';
      try {
        let best = variants[0];
        for (const v of variants) if (Number(v.BANDWIDTH || 0) >= Number(best.BANDWIDTH || 0)) best = v;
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

