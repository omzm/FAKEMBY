'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const sleep = ms => new Promise(r => setTimeout(r, ms));
const vod = (id, type) => ({ vod_id: id, vod_name: '片' + id, type_id: type, type_id_1: type,
  vod_time: '2026-01-01 00:00:00', vod_play_from: 'a',
  vod_play_url: '第1集$https://x.czzyplay.com/share/1/abc#第2集$https://x.czzyplay.com/share/1/def' });
let source, server, base, dir, token;

before(async () => {
  source = http.createServer((q, r) => {
    const p = new URL(q.url, 'http://x').searchParams;
    const type = Number(p.get('t') || 2), pg = Number(p.get('pg') || 1);
    // 库 1：共 3 页，第 2 页异常为空；库 2：正常
    let list = [vod(p.get('ids') ? Number(p.get('ids')) : type * 100 + pg, type)];
    if (type === 1 && pg === 2) list = [];
    r.end(JSON.stringify({ code: 1, pagecount: type === 1 ? 3 : 1, list }));
  });
  await new Promise(r => source.listen(0, r));
  const probe = http.createServer();
  await new Promise(r => probe.listen(0, r));
  const port = probe.address().port;
  probe.close();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fakemby-'));
  server = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { stdio: 'ignore', env: {
    ...process.env, PORT: port, DATA_DIR: dir, CZZY_API: `http://127.0.0.1:${source.address().port}/`,
    EMBY_USERNAME: 'u', EMBY_PASSWORD: 'p', PANEL_PASSWORD: 'panel-password', SYNC_CONCURRENCY: '1',
    SYNC_ONLY_TYPES: '1,2' } });
  base = 'http://127.0.0.1:' + port;
  await sleep(3000);
  const res = await fetch(base + '/Users/AuthenticateByName', { method: 'POST',
    body: JSON.stringify({ Username: 'u', Pw: 'p' }) });
  token = (await res.json()).AccessToken;
});
after(() => { server.kill(); source.close(); fs.rmSync(dir, { recursive: true, force: true }); });

const get = (url, opts = {}) => fetch(base + url, { redirect: 'manual', ...opts, headers: { 'X-Emby-Token': token } });

test('异常路径返回 400，服务不退出', async () => {
  assert.strictEqual((await get('/%')).status, 400);
  assert.strictEqual((await get('/System/Ping')).status, 200);
});
test('集数解析和播放地址改写', async () => {
  const eps = await (await get('/Shows/czzy-vod-201/Episodes')).json();
  assert.strictEqual(eps.TotalRecordCount, 2);
  const res = await get('/Videos/czzy-ep-201-1/stream');
  assert.strictEqual(res.headers.get('location'), 'https://x.czzyplay.com/play/1/def/index.m3u8');
});
test('空页不算完成，且不影响其他库', async () => {
  const st = await (await get('/Sync/Status')).json();
  assert.strictEqual(st.libraries['电影'].fullSyncDone, false);
  assert.strictEqual(st.libraries['电影'].nextPage, 2);
  assert.strictEqual(st.libraries['连续剧'].fullSyncDone, true);
});
test('播放账号权限', async () => {
  assert.strictEqual((await (await get('/Users')).json()).length, 1);
  assert.strictEqual((await get('/Sync/Run', { method: 'POST' })).status, 403);
});
test('观看历史和 Ids 查询', async () => {
  await get('/Users/me/PlayedItems/czzy-ep-201-0', { method: 'POST' });
  const h = await (await get('/Users/me/Items?Filters=IsPlayed&IncludeItemTypes=Episode')).json();
  assert.strictEqual(h.Items[0].Id, 'czzy-ep-201-0');
  const n = await (await get('/Shows/NextUp')).json();
  assert.strictEqual(n.Items[0].Id, 'czzy-ep-201-1');
  const r = await (await get('/Items?Ids=czzy-vod-201,bad,czzy-ep-201-1')).json();
  assert.deepStrictEqual(r.Items.map(x => x.Id), ['czzy-vod-201', 'czzy-ep-201-1']);
});
test('今日入库接口需要面板登录', async () => {
  assert.strictEqual((await fetch(base + '/panel/api/today')).status, 401);
  const login = await fetch(base + '/panel/api/login', { method: 'POST', body: JSON.stringify({ password: 'panel-password' }) });
  const headers = { cookie: login.headers.get('set-cookie').split(';')[0] };
  const d = await (await fetch(base + '/panel/api/today', { headers })).json();
  assert.ok(Array.isArray(d.items));
  assert.strictEqual(d.keySet, false);
});
