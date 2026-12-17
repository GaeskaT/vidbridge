import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/app.js';

export function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks)));
  });
}

export async function startServer(handler, host = '127.0.0.1') {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, host, resolve));
  const port = server.address().port;
  const url = `http://${host}:${port}`;
  return {
    server,
    port,
    url,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

// ---------- fake Stremio API ----------

export async function createFakeStremio({ email = 'owner@example.test', password = 'correct horse', addons = [], library = [] } = {}) {
  const state = {
    authKey: 'test-auth-key',
    addons: addons.map((addon) => ({ ...addon })),
    library: library.map((item) => ({ ...item })),
    putCalls: [],
    logoutCalls: 0,
    loginCalls: 0,
  };
  let baseUrl = '';
  const server = await startServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    let params = {};
    try {
      params = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    } catch {}
    const method = req.url.split('/').filter(Boolean).pop();
    const send = (obj) => {
      const body = JSON.stringify(obj);
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
      res.end(body);
    };
    if (method === 'login') {
      state.loginCalls += 1;
      if (params.email === email && params.password === password) {
        send({ result: { authKey: state.authKey, user: { _id: 'user1', email, name: 'Owner' } } });
      } else {
        send({ error: { message: 'Invalid email or password' } });
      }
      return;
    }
    if (params.authKey !== state.authKey) {
      send({ error: { message: 'Invalid auth key' } });
      return;
    }
    if (method === 'addonCollectionGet') {
      send({ result: { addons: state.addons, lastModified: '2026-01-01T00:00:00.000Z' } });
    } else if (method === 'datastoreGet') {
      send({ result: state.library });
    } else if (method === 'datastorePut') {
      state.putCalls.push(params);
      for (const change of params.changes || []) {
        const index = state.library.findIndex((item) => item._id === change._id);
        if (index >= 0) state.library[index] = { ...change };
        else state.library.unshift({ ...change });
      }
      send({ result: {} });
    } else if (method === 'logout') {
      state.logoutCalls += 1;
      send({ result: null });
    } else {
      send({ error: { message: `Unknown method ${method}` } });
    }
  });
  baseUrl = server.url;
  return { ...server, state, apiBase: `${baseUrl}/api/` };
}

// ---------- fake add-on ----------

export const TEST_MANIFEST = {
  id: 'org.test.addon',
  version: '1.0.0',
  name: 'Test Addon',
  description: 'Mock add-on used by the test suite',
  types: ['movie', 'series'],
  resources: ['catalog', 'meta', 'stream'],
  idPrefixes: ['tt'],
  catalogs: [
    {
      type: 'movie',
      id: 'top',
      name: 'Popular Movies',
      extra: [
        { name: 'search', isRequired: false },
        { name: 'genre', isRequired: false, options: ['Action', 'Drama'] },
        { name: 'skip', isRequired: false },
      ],
    },
    {
      type: 'series',
      id: 'top',
      name: 'Popular Series',
      extra: [
        { name: 'search', isRequired: false },
        { name: 'skip', isRequired: false },
      ],
    },
  ],
};

export function movies() {
  const list = [];
  for (let i = 1; i <= 25; i += 1) {
    list.push({
      id: `tt${100 + i}`,
      type: 'movie',
      name: `Test Movie ${i}`,
      poster: null,
      releaseInfo: '2020',
      imdbRating: '7.5',
      genres: [i % 2 === 0 ? 'Action' : 'Drama'],
    });
  }
  return list;
}

export function seriesList() {
  return [
    { id: 'tt200', type: 'series', name: 'Test Series Alpha', poster: null, releaseInfo: '2022', genres: ['Action'], imdbRating: '8.1' },
    { id: 'tt201', type: 'series', name: 'Test Series Beta', poster: null, releaseInfo: '2021', genres: ['Drama'] },
    { id: 'tt202', type: 'series', name: 'Test Series Gamma', poster: null, releaseInfo: '2023', genres: ['Drama'] },
  ];
}

const SERIES_VIDEOS = {
  tt200: [
    { id: 'tt200:1:1', season: 1, episode: 1, title: 'Pilot', overview: 'The first episode.' },
    { id: 'tt200:1:2', season: 1, episode: 2, title: 'Second', overview: 'The second episode.' },
    { id: 'tt200:2:1', season: 2, episode: 1, title: 'Return', overview: 'Season two opener.' },
  ],
};

export async function createFakeAddon(mediaBaseUrl) {
  const requests = [];
  const server = await startServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    requests.push(url.pathname + url.search);
    const send = (status, obj) => {
      const body = JSON.stringify(obj);
      res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
      res.end(body);
    };
    if (url.pathname === '/manifest.json') {
      send(200, TEST_MANIFEST);
      return;
    }
    const match = /^\/(catalog|meta|stream)\/([^/]+)\/([^/]+?)(?:\/(.+?))?\.json$/.exec(url.pathname);
    if (!match) {
      send(404, { error: 'not found' });
      return;
    }
    const [, resource, type, rawId, rawExtra] = match;
    const id = decodeURIComponent(rawId);
    const extra = new URLSearchParams(rawExtra || '');
    if (resource === 'catalog') {
      let list = type === 'movie' ? movies() : type === 'series' ? seriesList() : [];
      const search = extra.get('search');
      const genre = extra.get('genre');
      const skip = Math.max(0, Number.parseInt(extra.get('skip') || '0', 10) || 0);
      if (search) list = list.filter((meta) => meta.name.toLowerCase().includes(search.toLowerCase()));
      if (genre) list = list.filter((meta) => (meta.genres || []).includes(genre));
      const page = list.slice(skip, skip + 20);
      send(200, { metas: page });
      return;
    }
    if (resource === 'meta') {
      const pool = [...movies(), ...seriesList()];
      const meta = pool.find((entry) => entry.id === id);
      if (!meta) {
        send(200, { meta: null });
        return;
      }
      const full = {
        ...meta,
        poster: `${mediaBaseUrl}/poster.svg`,
        background: `${mediaBaseUrl}/poster.svg`,
        description: `<b>${meta.name}</b> description with <i>markup</i>.`,
        runtime: meta.type === 'movie' ? '1h 40min' : undefined,
        videos: SERIES_VIDEOS[id] || undefined,
      };
      send(200, { meta: full });
      return;
    }
    if (resource === 'stream') {
      if (id.startsWith('tt2')) {
        send(200, {
          streams: [{ name: 'TestStream\n1080p', title: 'Episode direct', url: `${mediaBaseUrl}/video.mp4?episode=${encodeURIComponent(id)}` }],
        });
      } else {
        send(200, {
          streams: [
            {
              name: 'TestStream\n1080p',
              title: 'Direct MP4',
              url: `${mediaBaseUrl}/video.mp4`,
              behaviorHints: { proxyHeaders: { request: { Referer: 'https://example.test/watch', 'X-Test': 'abc' } } },
            },
            { name: 'Torrent', title: 'Magnet only', infoHash: 'deadbeefdeadbeef', fileIdx: 0 },
          ],
        });
      }
    }
  });
  return {
    ...server,
    requests,
    manifestUrl: `${server.url}/manifest.json`,
  };
}

// ---------- fake media server ----------

export async function createFakeMedia() {
  const video = Buffer.alloc(100);
  for (let i = 0; i < video.length; i += 1) video[i] = i;
  const ts = Buffer.from([0x47, 0x40, 0x11, 0x10, 1, 2, 3, 4]);
  const key = Buffer.alloc(16, 7);
  const requests = [];

  const routes = {
    '/video.mp4': { type: 'video/mp4', body: video, acceptRanges: true },
    '/master.m3u8': {
      type: 'application/vnd.apple.mpegurl',
      body: Buffer.from('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=1280x720\nsub/playlist.m3u8\n'),
    },
    '/sub/playlist.m3u8': {
      type: 'application/vnd.apple.mpegurl',
      body: Buffer.from('#EXTM3U\n#EXT-X-TARGETDURATION:10\n#EXT-X-KEY:METHOD=AES-128,URI="key.bin"\n#EXTINF:10,\nseg0.ts\n#EXT-X-ENDLIST\n'),
    },
    '/sub/seg0.ts': { type: 'video/mp2t', body: ts },
    '/sub/key.bin': { type: 'application/octet-stream', body: key },
    '/poster.svg': { type: 'image/svg+xml', body: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>') },
  };

  const server = await startServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    requests.push({ path: url.pathname + url.search, headers: { ...req.headers } });
    const route = routes[url.pathname];
    if (!route) {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
      return;
    }
    const type = url.pathname.endsWith('.m3u8') ? 'application/vnd.apple.mpegurl' : route.type;
    const total = route.body.length;
    if (route.acceptRanges && req.headers.range) {
      const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range);
      if (!range) {
        res.writeHead(416, { 'content-range': `bytes */${total}` });
        res.end();
        return;
      }
      const start = range[1] === '' ? Math.max(0, total - Number(range[2])) : Number(range[1]);
      const end = range[1] !== '' && range[2] !== '' ? Math.min(total - 1, Number(range[2])) : total - 1;
      const chunk = route.body.subarray(start, end + 1);
      res.writeHead(206, {
        'content-type': type,
        'content-length': chunk.length,
        'content-range': `bytes ${start}-${end}/${total}`,
        'accept-ranges': 'bytes',
      });
      res.end(req.method === 'HEAD' ? undefined : chunk);
      return;
    }
    res.writeHead(200, { 'content-type': type, 'content-length': total, 'accept-ranges': 'bytes' });
    res.end(req.method === 'HEAD' ? undefined : route.body);
  });

  return { ...server, routes, requests };
}

// ---------- fake DLNA TV (AVTransport SOAP endpoint) ----------

export async function createFakeTv() {
  const calls = [];
  const server = await startServer(async (req, res) => {
    const body = (await readBody(req)).toString('utf8');
    const action = String(req.headers.soapaction || '').replace(/"/g, '').split('#')[1] || '';
    calls.push({ action, soapAction: req.headers.soapaction, body, path: req.url });
    res.writeHead(200, { 'content-type': 'text/xml; charset="utf-8"' });
    res.end('<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body><u:Response xmlns:u="urn:schemas-upnp-org:service:AVTransport:1"/></s:Body></s:Envelope>');
  });
  return { ...server, calls, controlURL: `${server.url}/upnp/control/AVTransport` };
}

// ---------- app harness ----------

export async function makeApp(overrides = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vidbridge-test-'));
  const app = await createApp({
    dataDir,
    discoveryEnabled: false,
    backgroundDiscovery: false,
    autoSync: false,
    stremioBaseUrl: overrides.stremioBaseUrl,
    ...overrides,
  });
  await app.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${app.server.address().port}`;
  return {
    app,
    base,
    dataDir,
    async close() {
      await app.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

export async function request(url, { method = 'GET', body, cookie, headers = {} } = {}) {
  const init = { method, redirect: 'manual', headers: { ...headers } };
  if (body !== undefined) {
    init.headers['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  if (cookie) init.headers.cookie = cookie;
  const res = await fetch(url, init);
  const buffer = Buffer.from(await res.arrayBuffer());
  const text = buffer.toString('utf8');
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {}
  const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  return { status: res.status, headers: res.headers, text, json, buffer, setCookies };
}

export function deviceCookieFrom(setCookies) {
  for (const header of setCookies) {
    const match = /vb_device=([^;]+)/.exec(header);
    if (match) return `vb_device=${match[1]}`;
  }
  return null;
}

export async function pairTv(base) {
  const status = await request(`${base}/api/admin/status`);
  const code = status.json.pairing.code;
  const paired = await request(`${base}/api/tv/pair`, { method: 'POST', body: { code, name: 'Test TV' } });
  const cookie = deviceCookieFrom(paired.setCookies);
  if (paired.status !== 200 || !cookie) {
    throw new Error(`pairTv failed: HTTP ${paired.status} ${paired.text}`);
  }
  return { cookie, device: paired.json.device, code };
}
