import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store } from './store.js';
import { StremioClient, StremioError } from './stremio.js';
import { DeviceManager } from './devices.js';
import { Discovery } from './discovery.js';
import { RelayHub, sanitizeRequestHeaders } from './relay.js';
import { ContentService, fetchManifest, normalizeTransportUrl } from './addons.js';
import { DemoProvider } from './demo.js';
import { LibraryManager } from './library.js';
import { loginAccount, logoutAccount, syncAll } from './account.js';
import { DlnaError, castToTv, controlTv, guessMime } from './dlna.js';
import { HttpError, bestLanIp, isLoopback, lanIps, normalizeIp, randomToken, safeEqual } from './util.js';

const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const APP_VERSION = '1.0.0';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};

function sendJson(res, status, payload) {
  if (res.headersSent) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(body);
}

function sendText(res, status, text, extraHeaders = {}) {
  if (res.headersSent) return;
  res.writeHead(status, {
    'content-type': 'text/plain; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...extraHeaders,
  });
  res.end(text);
}

function sendHtml(res, status, html, extraHeaders = {}) {
  if (res.headersSent) return;
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'content-length': Buffer.byteLength(html),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    ...extraHeaders,
  });
  res.end(html);
}

function servePublic(res, relativePath, { cache = 'no-cache' } = {}) {
  const normalized = path.posix.normalize(`/${String(relativePath).replace(/\\/g, '/')}`);
  const filePath = path.resolve(PUBLIC_DIR, `.${normalized}`);
  if (filePath !== PUBLIC_DIR && !filePath.startsWith(PUBLIC_DIR + path.sep)) {
    sendText(res, 400, 'Bad path');
    return;
  }
  fs.stat(filePath, (err, stat) => {
    if (err || !stat.isFile()) {
      sendText(res, 404, 'Not found');
      return;
    }
    res.writeHead(200, {
      'content-type': MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
      'content-length': stat.size,
      'cache-control': cache,
      'x-content-type-options': 'nosniff',
    });
    fs.createReadStream(filePath).on('error', () => res.destroy()).pipe(res);
  });
}

async function readJson(req, limit = 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new HttpError(413, 'Request body is too large');
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    throw new HttpError(400, 'Request body must be valid JSON');
  }
}

function cleanText(value, max = 200) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

export async function createApp(options = {}) {
  const dataDir = options.dataDir || process.env.VIDBRIDGE_DATA_DIR || path.join(os.homedir(), '.vidbridge');
  const discoveryEnabled = options.discoveryEnabled !== false;
  const backgroundDiscovery = options.backgroundDiscovery !== false && discoveryEnabled;
  const autoSyncOnStart = options.autoSync !== false && options.backgroundDiscovery !== false;
  const stremio = new StremioClient({ baseUrl: options.stremioBaseUrl || process.env.VIDBRIDGE_STREMIO_API || 'https://api.strem.io/api/' });
  const store = new Store(dataDir);
  const devices = new DeviceManager({ store });
  const discovery = options.discovery || new Discovery();
  const relay = options.relay || new RelayHub();
  const library = new LibraryManager({ store, stremio });
  const content = new ContentService({ store, demo: new DemoProvider() });

  const routes = [];
  const route = (method, pattern, handler) => {
    const keys = [];
    const regex = new RegExp(`^${pattern.replace(/:[A-Za-z0-9_]+/g, (token) => {
      keys.push(token.slice(1));
      return '([^/]+)';
    })}/?$`);
    routes.push({ method, regex, keys, handler });
  };

  const getPort = () => {
    const address = server.address();
    return address && typeof address === 'object' ? address.port : 0;
  };

  const contentReady = () => {
    const state = store.get();
    return !!state.demo || !!state.authKey;
  };

  const ensureContent = () => {
    if (!contentReady()) {
      throw new HttpError(409, 'No Stremio account is connected on the host PC yet. Sign in on the PC dashboard or turn on Demo mode.', 'NO_ACCOUNT');
    }
  };

  const requireDevice = (ctx) => {
    if (!ctx.device) throw new HttpError(401, 'This browser is not paired with the host PC.', 'NOT_PAIRED');
    return ctx.device;
  };

  const tvList = () =>
    discovery.list().map((tv) => ({
      ...tv,
      paired: devices.isIpPaired(tv.ip),
    }));

  const adminStatus = () => {
    const state = store.get();
    const port = getPort();
    const ips = lanIps();
    return {
      app: 'VidBridge',
      version: APP_VERSION,
      signedIn: !!state.authKey,
      demo: !!state.demo,
      contentReady: contentReady(),
      user: state.user ? { email: state.user.email || null, name: state.user.name || null } : null,
      addonsCount: state.addons.length,
      addonsUpdatedAt: state.addonsUpdatedAt,
      libraryCount: library.visibleItems().length,
      libraryUpdatedAt: state.libraryUpdatedAt,
      libraryError: library.lastError || null,
      pairing: devices.getPairing(),
      serverNow: Date.now(),
      settings: { autoPair: !!state.settings.autoPair },
      urls: {
        port,
        lanIps: ips,
        tvUrls: ips.map((ip) => `http://${ip}:${port}/tv`),
        localTvUrl: `http://localhost:${port}/tv`,
      },
      devices: devices.publicList(),
    };
  };

  function addonSummary(descriptor) {
    const manifest = descriptor.manifest || {};
    return {
      transportUrl: descriptor.transportUrl,
      name: manifest.name || 'Add-on',
      id: manifest.id || null,
      version: manifest.version || null,
      description: manifest.description || null,
      logo: manifest.logo || null,
      types: manifest.types || [],
      catalogsCount: (manifest.catalogs || []).length,
      official: !!(descriptor.flags && descriptor.flags.official),
    };
  }

  // ---------- Admin API (localhost only) ----------

  route('GET', '/api/admin/status', async (ctx) => {
    sendJson(ctx.res, 200, adminStatus());
  });

  route('POST', '/api/admin/login', async (ctx) => {
    const body = await readJson(ctx.req);
    const email = cleanText(body.email, 200);
    const password = typeof body.password === 'string' ? body.password : '';
    if (!email || !email.includes('@')) throw new HttpError(400, 'Enter the email address of your Stremio account.');
    if (!password) throw new HttpError(400, 'Enter your Stremio password.');
    try {
      const result = await loginAccount({ store, stremio, library }, email, password);
      sendJson(ctx.res, 200, { ok: true, warnings: result.warnings, status: adminStatus() });
    } catch (err) {
      if (err instanceof StremioError) {
        throw new HttpError(err.network ? 502 : 401, err.network ? err.message : `Stremio sign-in failed: ${err.message}`);
      }
      throw err;
    }
  });

  route('POST', '/api/admin/demo', async (ctx) => {
    const body = await readJson(ctx.req);
    const enabled = body.enabled !== false;
    store.update((state) => {
      state.demo = enabled;
    });
    sendJson(ctx.res, 200, { ok: true, status: adminStatus() });
  });

  route('POST', '/api/admin/logout', async (ctx) => {
    const hadAccount = !!store.get().authKey;
    if (hadAccount) {
      await logoutAccount({ store, stremio });
      devices.revokeAll();
    } else {
      store.update((state) => {
        state.demo = false;
        state.demoLibrary = [];
      });
    }
    sendJson(ctx.res, 200, { ok: true, status: adminStatus() });
  });

  route('POST', '/api/admin/sync', async (ctx) => {
    const state = store.get();
    if (!state.authKey) throw new HttpError(400, 'Sign in to your Stremio account before syncing.');
    if (state.demo) throw new HttpError(409, 'Turn off Demo mode before syncing your Stremio account.');
    const result = await syncAll({ store, stremio, library });
    sendJson(ctx.res, 200, { ok: true, warnings: result.warnings, status: adminStatus() });
  });

  route('GET', '/api/admin/addons', async (ctx) => {
    sendJson(ctx.res, 200, { addons: store.get().addons.map(addonSummary) });
  });

  route('POST', '/api/admin/addons', async (ctx) => {
    const body = await readJson(ctx.req);
    let transportUrl;
    try {
      transportUrl = normalizeTransportUrl(body.url);
    } catch (err) {
      throw new HttpError(400, err.message);
    }
    if (store.get().addons.some((descriptor) => descriptor.transportUrl === transportUrl)) {
      throw new HttpError(409, 'That add-on is already installed.');
    }
    let descriptor;
    try {
      descriptor = await fetchManifest(transportUrl);
    } catch (err) {
      throw new HttpError(400, `Could not load that add-on: ${err.message}`);
    }
    store.update((state) => {
      state.addons.push(descriptor);
    });
    sendJson(ctx.res, 200, { ok: true, addon: addonSummary(descriptor), addons: store.get().addons.map(addonSummary) });
  });

  route('POST', '/api/admin/addons/remove', async (ctx) => {
    const body = await readJson(ctx.req);
    const transportUrl = String(body.transportUrl || '');
    const before = store.get().addons.length;
    store.update((state) => {
      state.addons = state.addons.filter((descriptor) => descriptor.transportUrl !== transportUrl);
    });
    if (store.get().addons.length === before) throw new HttpError(404, 'Add-on not found.');
    sendJson(ctx.res, 200, { ok: true, addons: store.get().addons.map(addonSummary) });
  });

  route('POST', '/api/admin/settings', async (ctx) => {
    const body = await readJson(ctx.req);
    store.update((state) => {
      if (typeof body.autoPair === 'boolean') state.settings.autoPair = body.autoPair;
    });
    sendJson(ctx.res, 200, { ok: true, status: adminStatus() });
  });

  route('POST', '/api/admin/pair/new', async (ctx) => {
    const pairing = devices.newPairing();
    sendJson(ctx.res, 200, { ok: true, pairing });
  });

  route('POST', '/api/admin/devices/revoke', async (ctx) => {
    const body = await readJson(ctx.req);
    const removed = devices.revoke(String(body.id || ''));
    if (!removed) throw new HttpError(404, 'Paired device not found.');
    sendJson(ctx.res, 200, { ok: true, status: adminStatus() });
  });

  route('POST', '/api/admin/devices/revoke-all', async (ctx) => {
    devices.revokeAll();
    sendJson(ctx.res, 200, { ok: true, status: adminStatus() });
  });

  route('GET', '/api/admin/tvs', async (ctx) => {
    sendJson(ctx.res, 200, { tvs: tvList(), devices: devices.publicList(), discoveryEnabled });
  });

  let scanPromise = null;
  route('POST', '/api/admin/tvs/scan', async (ctx) => {
    if (!discoveryEnabled) throw new HttpError(400, 'Network discovery is disabled on this server.');
    if (!scanPromise) {
      scanPromise = discovery.scan().finally(() => {
        scanPromise = null;
      });
    }
    await scanPromise;
    sendJson(ctx.res, 200, { ok: true, tvs: tvList() });
  });

  let deepScanPromise = null;
  route('POST', '/api/admin/tvs/deep-scan', async (ctx) => {
    if (!discoveryEnabled) throw new HttpError(400, 'Network discovery is disabled on this server.');
    if (!deepScanPromise) {
      deepScanPromise = discovery.deepScan().finally(() => {
        deepScanPromise = null;
      });
    }
    const result = await deepScanPromise;
    sendJson(ctx.res, 200, { ok: true, tvs: tvList(), found: result.found, scanned: result.scanned });
  });

  // ---------- TV pairing ----------

  const pairFailures = new Map();
  function pairingBlocked(ip) {
    const now = Date.now();
    const recent = (pairFailures.get(ip) || []).filter((time) => now - time < 5 * 60 * 1000);
    pairFailures.set(ip, recent);
    return recent.length >= 10;
  }
  function notePairFailure(ip) {
    const recent = pairFailures.get(ip) || [];
    recent.push(Date.now());
    pairFailures.set(ip, recent);
  }

  function tryAutoPair(ip) {
    if (!devices.canAutoPair(ip)) return null;
    const tv = discovery.findByIp(ip);
    if (!tv) return null;
    return devices.issue(tv.name || 'VIDAA TV', ip, { autoPaired: true });
  }

  route('GET', '/tv', async (ctx) => {
    const device = devices.authenticate(ctx.req);
    if (device) {
      ctx.res.vbPage = 'portal';
      servePublic(ctx.res, 'tv.html');
      return;
    }
    const paired = tryAutoPair(ctx.remoteIp);
    if (paired) {
      // Serve the portal directly instead of redirecting: some TV browsers drop cookies set on
      // 3xx responses, which leaves them looping or on a blank page.
      ctx.res.vbPage = 'auto-paired portal';
      ctx.res.setHeader('set-cookie', devices.cookie(paired.token));
      servePublic(ctx.res, 'tv.html');
      return;
    }
    ctx.res.vbPage = 'pair page';
    servePublic(ctx.res, 'pair.html');
  });

  route('POST', '/api/tv/pair', async (ctx) => {
    const body = await readJson(ctx.req);
    const code = cleanText(body.code, 12).replace(/\s+/g, '');
    if (!code) {
      // Empty code = "try to pair me automatically" poll from the TV pair page.
      // It never counts as a failed guess so it cannot lock out manual code entry.
      const auto = tryAutoPair(ctx.remoteIp);
      if (auto) {
        ctx.res.setHeader('set-cookie', devices.cookie(auto.token));
        sendJson(ctx.res, 200, { ok: true, device: auto.device });
        return;
      }
      throw new HttpError(401, 'No auto-pair match yet. Enter the 6-digit code shown on the PC dashboard, or run a TV scan there so this TV can pair automatically.', 'NO_AUTO_PAIR');
    }
    if (pairingBlocked(ctx.remoteIp)) throw new HttpError(429, 'Too many incorrect codes. Wait a few minutes and try again.');
    const result = devices.pairWithCode(code, body.name, ctx.remoteIp);
    if (result) {
      ctx.res.setHeader('set-cookie', devices.cookie(result.token));
      sendJson(ctx.res, 200, { ok: true, device: result.device });
      return;
    }
    notePairFailure(ctx.remoteIp);
    throw new HttpError(401, 'That pairing code is incorrect or has expired. Check the code on the PC dashboard.', 'BAD_CODE');
  });

  // ---------- TV API (device token required) ----------

  route('GET', '/api/tv/session', async (ctx) => {
    const device = requireDevice(ctx);
    const state = store.get();
    const ready = contentReady();
    const displayName = state.user ? state.user.name || state.user.email || null : null;
    sendJson(ctx.res, 200, {
      app: 'VidBridge',
      version: APP_VERSION,
      device: { id: device.id, name: device.name },
      contentReady: ready,
      signedIn: !!state.authKey && !state.demo,
      demo: !!state.demo,
      account: displayName ? { name: displayName } : null,
    });
  });

  route('GET', '/api/tv/home', async (ctx) => {
    requireDevice(ctx);
    ensureContent();
    const rows = await content.homeRows().catch(() => []);
    sendJson(ctx.res, 200, {
      continueWatching: library.continueWatching(),
      library: library.sortedItems(),
      rows,
    });
  });

  route('GET', '/api/tv/browse', async (ctx) => {
    requireDevice(ctx);
    ensureContent();
    sendJson(ctx.res, 200, { catalogs: content.listCatalogs() });
  });

  route('GET', '/api/tv/catalog', async (ctx) => {
    requireDevice(ctx);
    ensureContent();
    const addon = ctx.url.searchParams.get('addon') || '';
    const id = ctx.url.searchParams.get('id') || '';
    const type = ctx.url.searchParams.get('type') || '';
    const skip = Math.max(0, Math.min(10000, Number.parseInt(ctx.url.searchParams.get('skip') || '0', 10) || 0));
    const genre = ctx.url.searchParams.get('genre') || undefined;
    const search = ctx.url.searchParams.get('search') || undefined;
    if (!addon || !id || !type) throw new HttpError(400, 'addon, id and type are required');
    try {
      const result = await content.catalog({ addon, id, type, skip, genre, search });
      sendJson(ctx.res, 200, result);
    } catch (err) {
      if (err.status === 404) throw new HttpError(404, err.message);
      throw new HttpError(502, `Could not load this catalog: ${err.message}`);
    }
  });

  route('GET', '/api/tv/search', async (ctx) => {
    requireDevice(ctx);
    ensureContent();
    const query = cleanText(ctx.url.searchParams.get('q') || '', 80);
    if (!query) {
      sendJson(ctx.res, 200, { metas: [] });
      return;
    }
    let metas = [];
    try {
      metas = await content.search(query);
    } catch {
      metas = [];
    }
    sendJson(ctx.res, 200, { metas });
  });

  route('GET', '/api/tv/meta', async (ctx) => {
    requireDevice(ctx);
    ensureContent();
    const type = ctx.url.searchParams.get('type') || '';
    const id = ctx.url.searchParams.get('id') || '';
    if (!type || !id) throw new HttpError(400, 'type and id are required');
    const result = await content.meta(type, id);
    if (!result) throw new HttpError(404, 'Details for this title are not available from your add-ons.');
    sendJson(ctx.res, 200, result);
  });

  route('GET', '/api/tv/streams', async (ctx) => {
    requireDevice(ctx);
    ensureContent();
    const type = ctx.url.searchParams.get('type') || '';
    const id = ctx.url.searchParams.get('id') || '';
    if (!type || !id) throw new HttpError(400, 'type and id are required');
    const streams = await content.streams(type, id);
    sendJson(ctx.res, 200, { streams });
  });

  route('POST', '/api/tv/relay', async (ctx) => {
    requireDevice(ctx);
    ensureContent();
    const body = await readJson(ctx.req);
    try {
      const session = relay.createSession(body.url, sanitizeRequestHeaders(body.headers));
      sendJson(ctx.res, 200, { ok: true, path: `/r/${session.id}` });
    } catch (err) {
      throw new HttpError(400, err.message);
    }
  });

  route('POST', '/api/tv/progress', async (ctx) => {
    requireDevice(ctx);
    ensureContent();
    const body = await readJson(ctx.req);
    const result = await library.saveProgress(body);
    sendJson(ctx.res, 200, { ok: true, item: result.item, remoteError: result.remoteError || null });
  });

  route('POST', '/api/tv/library/remove', async (ctx) => {
    requireDevice(ctx);
    ensureContent();
    const body = await readJson(ctx.req);
    const result = await library.remove(body.id);
    sendJson(ctx.res, 200, { ok: true, remoteError: result.remoteError || null });
  });

  route('GET', '/api/tv/tvs', async (ctx) => {
    requireDevice(ctx);
    const tvs = discovery
      .list()
      .filter((tv) => tv.services && tv.services.avTransport)
      .map((tv) => ({ id: tv.id, name: tv.name, ip: tv.ip, vidaa: !!tv.vidaa }));
    sendJson(ctx.res, 200, { tvs });
  });

  function localIpFor(targetIp) {
    const ips = lanIps();
    if (targetIp) {
      const prefix = String(targetIp).split('.').slice(0, 3).join('.');
      const match = ips.find((ip) => ip.split('.').slice(0, 3).join('.') === prefix);
      if (match) return match;
    }
    return ips[0] || bestLanIp();
  }

  route('POST', '/api/tv/cast', async (ctx) => {
    requireDevice(ctx);
    ensureContent();
    const body = await readJson(ctx.req);
    const tv = discovery.list().find((entry) => entry.id === body.tvId) || discovery.list().find((entry) => entry.ip === body.tvId);
    if (!tv) throw new HttpError(404, 'That TV is no longer on the network. Run a scan again.');
    const stream = body.stream && typeof body.stream === 'object' ? body.stream : {};
    if (typeof stream.url !== 'string' || !/^https?:\/\//i.test(stream.url)) throw new HttpError(400, 'This stream has no playable URL to cast.');
    let session;
    try {
      session = relay.createSession(stream.url, sanitizeRequestHeaders(stream.headers), { castKey: randomToken(16) });
    } catch (err) {
      throw new HttpError(400, err.message);
    }
    const host = localIpFor(tv.ip);
    const castUrl = `http://${host}:${getPort()}${relay.publicPath(session)}`;
    try {
      await castToTv(tv, { url: castUrl, title: cleanText(stream.title, 200) || 'Video', mime: guessMime(stream.url) });
    } catch (err) {
      if (err instanceof DlnaError) throw new HttpError(502, err.message);
      throw err;
    }
    sendJson(ctx.res, 200, { ok: true, tv: tv.name });
  });

  route('POST', '/api/tv/cast/control', async (ctx) => {
    requireDevice(ctx);
    const body = await readJson(ctx.req);
    const tv = discovery.list().find((entry) => entry.id === body.tvId);
    if (!tv) throw new HttpError(404, 'That TV is no longer on the network.');
    try {
      await controlTv(tv, String(body.action || ''));
    } catch (err) {
      if (err instanceof DlnaError) throw new HttpError(502, err.message);
      throw err;
    }
    sendJson(ctx.res, 200, { ok: true });
  });

  // ---------- HTTP server ----------

  const server = http.createServer(async (req, res) => {
    let url;
    try {
      url = new URL(req.url, 'http://localhost');
    } catch {
      sendText(res, 400, 'Bad request');
      return;
    }
    const remoteIp = normalizeIp(req.socket.remoteAddress || '');
    const port = getPort();
    if (!isLoopback(remoteIp) && url.pathname !== '/api/tv/progress') {
      const ua = String(req.headers['user-agent'] || '').replace(/\s+/g, ' ').slice(0, 200);
      res.once('finish', () => {
        const page = res.vbPage ? ` (${res.vbPage})` : '';
        console.log(`[tv] ${remoteIp} ${req.method} ${url.pathname} -> ${res.statusCode}${page}${ua ? ` | ${ua}` : ''}`);
      });
    }
    try {
      const relayMatch = /^\/r\/([a-f0-9]+)\/?$/.exec(url.pathname);
      if (relayMatch) {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          sendText(res, 405, 'Method not allowed', { allow: 'GET, HEAD' });
          return;
        }
        const session = relay.get(relayMatch[1]);
        if (!session) {
          sendText(res, 404, 'Relay session not found or expired');
          return;
        }
        if (session.castKey) {
          if (!safeEqual(url.searchParams.get('k') || '', session.castKey)) {
            sendText(res, 401, 'Not authorized');
            return;
          }
        } else if (!devices.authenticate(req)) {
          sendText(res, 401, 'Not paired');
          return;
        }
        await relay.serve(req, res, session);
        return;
      }

      if ((req.method === 'GET' || req.method === 'HEAD') && url.pathname.startsWith('/assets/')) {
        const asset = url.pathname.slice('/assets/'.length);
        const cache = asset.startsWith('vendor/') ? 'public, max-age=86400' : 'no-cache';
        servePublic(res, `assets/${asset}`, { cache });
        return;
      }

      if ((req.method === 'GET' || req.method === 'HEAD') && (url.pathname === '/' || url.pathname === '/index.html')) {
        if (!isLoopback(remoteIp)) {
          sendHtml(
            res,
            403,
            '<!doctype html><meta charset="utf-8"><title>VidBridge</title><body style="background:#0b0e17;color:#e8ecf8;font-family:system-ui;padding:48px;line-height:1.6"><h1>Dashboard is limited to the host PC</h1><p>Open <code>http://localhost:' +
              port +
              '/</code> on the PC running VidBridge. On your TV, open <code>http://&lt;PC-IP&gt;:' +
              port +
              '/tv</code> instead.</p></body>',
            { 'content-type': 'text/html; charset=utf-8' },
          );
          return;
        }
        servePublic(res, 'index.html');
        return;
      }

      if ((req.method === 'GET' || req.method === 'HEAD') && (url.pathname === '/pair' || url.pathname === '/pair/')) {
        res.writeHead(302, { location: '/tv', 'cache-control': 'no-store' });
        res.end();
        return;
      }

      for (const definition of routes) {
        if (definition.method !== req.method) continue;
        const match = definition.regex.exec(url.pathname);
        if (!match) continue;
        if (url.pathname.startsWith('/api/admin/') && !isLoopback(remoteIp)) {
          throw new HttpError(403, `The dashboard is only available on the PC running VidBridge. Open http://localhost:${port}/ there.`);
        }
        const params = {};
        definition.keys.forEach((key, index) => {
          try {
            params[key] = decodeURIComponent(match[index + 1]);
          } catch {
            params[key] = match[index + 1];
          }
        });
        const isTvRoute = url.pathname.startsWith('/api/tv/');
        const ctx = { req, res, url, params, remoteIp, port, device: isTvRoute ? devices.authenticate(req) : null };
        await definition.handler(ctx);
        return;
      }

      sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      if (res.headersSent) {
        try {
          res.end();
        } catch {}
        return;
      }
      if (err instanceof HttpError) {
        const payload = { error: err.message };
        if (err.code) payload.code = err.code;
        sendJson(res, err.status, payload);
        return;
      }
      if (err && Number.isInteger(err.status) && err.status >= 400 && err.status < 600) {
        sendJson(res, err.status, { error: err.message });
        return;
      }
      console.error(`[vidbridge] ${req.method} ${url.pathname} failed:`, err);
      sendJson(res, 500, { error: 'Internal server error' });
    }
  });

  let scanTimer = null;
  const app = {
    server,
    store,
    stremio,
    devices,
    discovery,
    relay,
    library,
    content,
    dataDir,
    listen(port = 0, host = '0.0.0.0') {
      return new Promise((resolve, reject) => {
        const onError = (err) => reject(err);
        server.once('error', onError);
        server.listen(port, host, () => {
          server.removeListener('error', onError);
          if (backgroundDiscovery) {
            scanTimer = setInterval(() => {
              if (!scanPromise) {
                scanPromise = discovery.scan().catch(() => {}).finally(() => {
                  scanPromise = null;
                });
              }
            }, 30000);
            scanTimer.unref?.();
            discovery.scan().catch(() => {});
          }
          if (autoSyncOnStart) {
            const state = store.get();
            if (state.authKey && !state.demo) {
              syncAll({ store, stremio, library }).catch(() => {});
            }
          }
          resolve(server.address());
        });
      });
    },
    async close() {
      if (scanTimer) clearInterval(scanTimer);
      relay.close();
      await new Promise((resolve) => server.close(resolve));
    },
  };
  return app;
}
