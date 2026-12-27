/* ---------------- HTTP plumbing ---------------- */
function send(res, status, body, type) {
  if (body == null) { res.writeHead(status); return res.end(); }
  let buf = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  const headers = { 'Content-Type': type || 'application/json; charset=utf-8', Vary: 'Accept-Encoding' };
  if (buf.length > 1024 && /\bgzip\b/.test((res.req && res.req.headers['accept-encoding']) || '')) {
    buf = zlib.gzipSync(buf, { level: 4 });
    headers['Content-Encoding'] = 'gzip';
  }
  headers['Content-Length'] = buf.length;
  res.writeHead(status, headers);
  res.end(buf);
}
function isPrivateIp(ip) {
  const raw = String(ip || '').trim().toLowerCase();
  const v6 = raw.startsWith('[') && raw.endsWith(']') ? raw.slice(1, -1) : raw;
  if (net.isIPv4(v6)) {
    const p = v6.split('.').map(Number);
    if (p.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return true;
    if (p[0] === 0 || p[0] === 10 || p[0] === 127) return true;
    if (p[0] === 169 && p[1] === 254) return true;
    if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return true;
    if (p[0] === 192 && p[1] === 168) return true;
    if (p[0] === 100 && p[1] >= 64 && p[1] <= 127) return true;
    if (p[0] === 198 && (p[1] === 18 || p[1] === 19)) return true;
    if (p[0] >= 224) return true;
    return false;
  }
  if (!net.isIPv6(v6)) return true;
  if (v6 === '::' || v6 === '::1') return true;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(v6);
  if (mapped) return isPrivateIp(mapped[1]);
  const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(v6);
  if (mappedHex) {
    const hi = parseInt(mappedHex[1], 16), lo = parseInt(mappedHex[2], 16);
    return isPrivateIp([hi >> 8, hi & 255, lo >> 8, lo & 255].join('.'));
  }
  if (v6.startsWith('fc') || v6.startsWith('fd') || v6.startsWith('fe8') || v6.startsWith('fe9') ||
      v6.startsWith('fea') || v6.startsWith('feb') || v6.startsWith('ff')) return true;
  return false;
}
function pinnedRequest(u, addrs, timeoutMs) {
  // Node 22/24 的 net/tls 会用 lookup(..., { all: true }) 做 Happy Eyeballs；
  // 此时回调必须返回地址数组，返回 (err, ip, family) 会报 Invalid IP address: undefined。
  const list = (Array.isArray(addrs) ? addrs : [addrs])
    .filter(a => a && a.address).map(a => ({ address: a.address, family: a.family }));
  if (!list.length) return Promise.reject(new Error('图片域名无解析结果'));
  const first = list[0];
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, value) => { if (settled) return; settled = true; fn(value); };
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.request({
      protocol: u.protocol, hostname: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search, method: 'GET',
      headers: { 'User-Agent': UA, Referer: SITE_REFERER, Accept: 'image/avif,image/webp,image/*,*/*;q=0.8' },
      lookup: (hostname, opts, cb) => {
        if (opts && opts.all) return cb(null, list);
        return cb(null, first.address, first.family);
      },
      timeout: timeoutMs,
      servername: u.protocol === 'https:' ? u.hostname : undefined,
    }, res => {
      const status = Number(res.statusCode || 0);
      const headers = res.headers || {};
      if ([301, 302, 303, 307, 308].includes(status) || status !== 200) {
        res.resume();
        return finish(resolve, { status, headers, body: null });
      }
      const ctype = String(headers['content-type'] || '').toLowerCase();
      if (!ctype.startsWith('image/')) {
        res.resume();
        return finish(resolve, { status, headers, body: null });
      }
      const clen = Number(headers['content-length'] || 0);
      if (clen > IMAGE_MAX_BYTES) { res.destroy(); return finish(reject, new Error('图片超过大小上限')); }
      const chunks = []; let total = 0;
      res.on('data', c => {
        total += c.length;
        if (total > IMAGE_MAX_BYTES) { res.destroy(); finish(reject, new Error('图片超过大小上限')); return; }
        chunks.push(Buffer.from(c));
      });
      res.on('end', () => finish(resolve, { status, headers, body: Buffer.concat(chunks) }));
      res.on('error', err => finish(reject, err));
      res.on('aborted', () => finish(reject, new Error('图片传输中断')));
    });
    req.on('timeout', () => req.destroy(new Error('图片请求超时')));
    req.on('error', err => finish(reject, err));
    req.end();
  });
}
async function safeImageFetch(rawUrl) {
  let current = String(rawUrl || '').trim();
  if (current.startsWith('//')) current = 'https:' + current;
  for (let redirects = 0; redirects <= 3; redirects++) {
    let u;
    try { u = new URL(current); } catch { throw new Error('图片地址无效'); }
    if (!/^https?:$/.test(u.protocol)) throw new Error('图片地址协议不允许');
    if (u.username || u.password) throw new Error('图片地址不允许携带认证信息');
    if (u.port && u.port !== '80' && u.port !== '443') throw new Error('图片地址端口不允许');
    const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) throw new Error('图片地址主机不允许');
    let addrs;
    if (net.isIP(host)) addrs = [{ address: host, family: net.isIPv6(host) ? 6 : 4 }];
    else {
      try { addrs = await Promise.race([
        dns.promises.lookup(host, { all: true, verbatim: true }),
        new Promise((_, rej) => setTimeout(() => rej(new Error('DNS 解析超时')), 4000)),
      ]); } catch { throw new Error('图片域名解析失败'); }
    }
    if (!Array.isArray(addrs) || !addrs.length) throw new Error('图片域名无解析结果');
    if (addrs.some(a => isPrivateIp(a.address))) throw new Error('图片地址指向内网或保留地址');
    const got = await pinnedRequest(u, addrs, IMAGE_TIMEOUT_MS);
    const status = Number(got.status || 0);
    if ([301, 302, 303, 307, 308].includes(status) && got.headers.location) {
      current = new URL(String(got.headers.location), u).toString();
      continue;
    }
    if (status !== 200) throw new Error('图片上游 HTTP ' + status);
    const ctype = String(got.headers['content-type'] || '').toLowerCase();
    if (!ctype.startsWith('image/') || !got.body) throw new Error('上游返回的不是图片');
    return { buf: got.body, contentType: ctype || 'image/jpeg' };
  }
  throw new Error('图片重定向次数过多');
}
function readBody(req) {
  return new Promise(resolve => {
    const chunks = []; let size = 0;
    req.on('data', c => { size += c.length; if (size < 1048576) chunks.push(c); });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      try { resolve(text ? JSON.parse(text) : {}); }
      catch { resolve(Object.fromEntries(new URLSearchParams(text))); }
    });
    req.on('error', () => resolve({}));
  });
}
function authedUser(req, url) {
  const h = req.headers;
  const auth = h['x-emby-authorization'] || h['authorization'] || '';
  const m = /Token="([^"]+)"/.exec(auth);
  const token = url.searchParams.get('api_key') || h['x-emby-token'] || h['x-mediabrowser-token'] || (m && m[1]);
  return userByToken(token);
}
function detectUpdatePlan() {
  const envMode = String(process.env.FAKEMBY_DEPLOY_MODE || '').trim().toLowerCase();
  const service = SERVICE_NAME;
  const isDocker = envMode === 'docker' || fs.existsSync('/.dockerenv') || (() => {
    try { return /docker|kubepods|containerd/i.test(fs.readFileSync('/proc/1/cgroup', 'utf8')); } catch { return false; }
  })();
  if (isDocker) {
    return process.pid === 1
      ? { mode: 'docker-legacy', launchStyle: 'detached' }
      : { mode: 'docker', launchStyle: 'detached' };
  }
  const systemd = fs.existsSync('/run/systemd/system') && spawnSync('systemctl', ['--version'], { timeout: 3000 }).status === 0;
  if (systemd && envMode !== 'direct') {
    const r = spawnSync('systemctl', ['show', service, '--property=MainPID', '--value'], { timeout: 5000, encoding: 'utf8' });
    const mainPid = Number(String(r.stdout || '').trim()) || 0;
    if (r.status === 0 && mainPid === process.pid) {
      if ((process.getuid && process.getuid() === 0) || envMode === 'systemd') {
        return { mode: 'systemd-root', launchStyle: 'systemd-run' };
      }
      const km = spawnSync('systemctl', ['show', service, '--property=KillMode', '--value'], { timeout: 5000, encoding: 'utf8' });
      if (String(km.stdout || '').trim() === 'process') return { mode: 'systemd-user', launchStyle: 'detached' };
      return { error: '当前 systemd 服务未配置 KillMode=process，在线更新无法安全脱离旧进程；请用新版 install.sh 升级一次服务配置后再使用面板更新' };
    }
  }
  let cg = '';
  try { cg = fs.readFileSync('/proc/self/cgroup', 'utf8'); } catch {}
  if (/\.service|\.scope/.test(cg) && envMode !== 'direct') {
    return { error: '当前进程运行在受管理的 systemd 服务中，但没有匹配到 ' + service + ' 服务（可用 FAKEMBY_SERVICE 指定服务名）；未修改任何文件' };
  }
  return { mode: 'direct', launchStyle: 'detached' };
}
/* panel session: HMAC cookie, 7 days */
function panelSessionToken(exp) {
  return exp + '.' + crypto.createHmac('sha256', SECRET).update('panel:' + PANEL_PASSWORD + ':' + exp).digest('hex');
}
function panelAuthed(req) {
  if (!PANEL_PASSWORD) return false;
  const cookie = req.headers.cookie || '';
  const m = /(?:^|;\s*)fakemby_panel=([^;]+)/.exec(cookie);
  if (!m) return false;
  let raw;
  try { raw = decodeURIComponent(m[1]); } catch { return false; }
  const exp = Number(raw.split('.')[0]);
  return exp > Date.now() && raw === panelSessionToken(exp);
}
const userObj = (u) => ({ Name: u.username, ServerId: SERVER_ID, Id: u.id, HasPassword: true,
  HasConfiguredPassword: true, HasConfiguredEasyPassword: false, EnableAutoLogin: false,
  LastLoginDate: new Date().toISOString(), LastActivityDate: new Date().toISOString(),
  Configuration: { PlayDefaultAudioTrack: true, SubtitleLanguagePreference: '', DisplayMissingEpisodes: false,
    GroupedFolders: [], SubtitleMode: 'Default', DisplayCollectionsView: false, EnableLocalPassword: false,
    OrderedViews: [], LatestItemsExcludes: [], MyMediaExcludes: [], HidePlayedInLatest: true,
    RememberAudioSelections: true, RememberSubtitleSelections: true, EnableNextEpisodeAutoPlay: true },
  Policy: { IsAdministrator: false, IsHidden: false, IsDisabled: false, BlockedTags: [], EnableUserPreferenceAccess: true,
    AccessSchedules: [], BlockUnratedItems: [], EnableRemoteControlOfOtherUsers: false, EnableSharedDeviceControl: false,
    EnableRemoteAccess: true, EnableLiveTvManagement: false, EnableLiveTvAccess: false, EnableMediaPlayback: true,
    EnableAudioPlaybackTranscoding: true, EnableVideoPlaybackTranscoding: true, EnablePlaybackRemuxing: true,
    EnableContentDeletion: false, EnableContentDownloading: true, EnableSyncTranscoding: true,
    EnableMediaConversion: true, EnabledDevices: [], EnableAllDevices: true, EnabledChannels: [],
    EnableAllChannels: true, EnabledFolders: [], EnableAllFolders: true, InvalidLoginAttemptCount: 0,
    LoginAttemptsBeforeLockout: -1, MaxActiveSessions: 0, EnablePublicSharing: true, BlockedMediaFolders: [],
    BlockedChannels: [], RemoteClientBitrateLimit: 0, AuthenticationProviderId: '', PasswordResetProviderId: '',
    SyncPlayAccess: 'CreateAndJoinGroups' } });
const systemInfo = () => ({ LocalAddress: '', ServerName: SERVER_NAME, Version: '4.8.11.0', FakembyVersion: SERVER_VERSION,
  ProductName: 'Emby Server', OperatingSystem: 'Linux', Id: SERVER_ID,
  HasPendingRestart: false, IsShuttingDown: false, SupportsLibraryMonitor: false,
  WebSocketPortNumber: PORT, CompletedInstallations: [], CanSelfRestart: false, CanSelfUpdate: false,
  CanLaunchWebBrowser: false, ProgramDataPath: '', ItemsByNamePath: '', CachePath: '', LogPath: '',
  InternalMetadataPath: '', TranscodingTempPath: '', HttpServerPortNumber: PORT, SupportsHttps: false,
  HttpsPortNumber: 8920, HasUpdateAvailable: false, EncoderLocation: 'System', SystemUpdateLevel: 'Release' });

