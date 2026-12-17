import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import { randomToken } from './util.js';

const BLOCKED_HEADERS = new Set([
  'host',
  'connection',
  'content-length',
  'transfer-encoding',
  'upgrade',
  'keep-alive',
  'proxy-connection',
  'te',
  'trailer',
  'cookie',
  'set-cookie',
  'accept-encoding',
]);

export function sanitizeRequestHeaders(input) {
  const out = {};
  if (!input || typeof input !== 'object') return out;
  for (const [key, value] of Object.entries(input)) {
    if (typeof value !== 'string' && typeof value !== 'number') continue;
    const name = String(key).trim().toLowerCase();
    if (!name || BLOCKED_HEADERS.has(name) || !/^[a-z0-9-]+$/.test(name)) continue;
    out[name] = String(value).replace(/[\r\n]+/g, ' ').slice(0, 2048);
    if (Object.keys(out).length >= 24) break;
  }
  return out;
}

export class RelayHub {
  constructor({ ttlMs = 6 * 60 * 60 * 1000, maxSessions = 4000 } = {}) {
    this.ttlMs = ttlMs;
    this.maxSessions = maxSessions;
    this.sessions = new Map();
    this.byKey = new Map();
    this.timer = setInterval(() => this.sweep(), 10 * 60 * 1000);
    this.timer.unref?.();
  }

  close() {
    clearInterval(this.timer);
  }

  keyFor(url, headers, castKey) {
    return crypto.createHash('sha1').update(url).update('\n').update(JSON.stringify(Object.entries(headers).sort())).update('\n').update(castKey || '').digest('hex');
  }

  createSession(url, headers = {}, { castKey = null } = {}) {
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error('Invalid stream URL');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('Only http(s) streams can be relayed');
    }
    const clean = sanitizeRequestHeaders(headers);
    const key = this.keyFor(parsed.toString(), clean, castKey);
    const existingId = this.byKey.get(key);
    if (existingId && this.sessions.has(existingId)) {
      const existing = this.sessions.get(existingId);
      existing.lastUsed = Date.now();
      return existing;
    }
    const session = {
      id: randomToken(12),
      url: parsed.toString(),
      headers: clean,
      castKey: castKey || null,
      key,
      createdAt: Date.now(),
      lastUsed: Date.now(),
    };
    this.sessions.set(session.id, session);
    this.byKey.set(key, session.id);
    if (this.sessions.size > this.maxSessions) this.sweep(true);
    return session;
  }

  get(id) {
    const session = this.sessions.get(id);
    if (!session) return null;
    if (Date.now() - session.lastUsed > this.ttlMs) {
      this.delete(session);
      return null;
    }
    session.lastUsed = Date.now();
    return session;
  }

  delete(session) {
    this.sessions.delete(session.id);
    if (this.byKey.get(session.key) === session.id) this.byKey.delete(session.key);
  }

  sweep(force = false) {
    const now = Date.now();
    for (const session of [...this.sessions.values()]) {
      if (now - session.lastUsed > this.ttlMs) this.delete(session);
    }
    if (force && this.sessions.size > this.maxSessions) {
      const ordered = [...this.sessions.values()].sort((a, b) => a.lastUsed - b.lastUsed);
      const dropCount = this.sessions.size - Math.floor(this.maxSessions * 0.8);
      for (const session of ordered.slice(0, dropCount)) this.delete(session);
    }
  }

  publicPath(session) {
    return `/r/${session.id}${session.castKey ? `?k=${encodeURIComponent(session.castKey)}` : ''}`;
  }

  rewriteManifest(text, baseUrl, headers, castKey) {
    const makeUrl = (uri) => {
      const trimmed = String(uri || '').trim();
      if (!trimmed) return uri;
      let absolute;
      try {
        absolute = new URL(trimmed, baseUrl);
      } catch {
        return uri;
      }
      if (absolute.protocol !== 'http:' && absolute.protocol !== 'https:') return uri;
      const child = this.createSession(absolute.toString(), headers, { castKey });
      return this.publicPath(child);
    };
    return text
      .split(/\r?\n/)
      .map((line) => {
        const trimmed = line.trim();
        if (!trimmed) return line;
        if (trimmed.startsWith('#')) {
          return line.replace(/URI="([^"]*)"/g, (_match, uri) => `URI="${makeUrl(uri)}"`);
        }
        return makeUrl(trimmed);
      })
      .join('\n');
  }

  fail(res, status, message) {
    if (res.headersSent) {
      res.destroy();
      return;
    }
    res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
    res.end(message);
  }

  async serve(req, res, session) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { allow: 'GET, HEAD' });
      res.end();
      return;
    }
    const controller = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) controller.abort();
    });
    const headers = { ...session.headers };
    if (req.headers.range) headers.range = req.headers.range;
    // A spoofed browser UA fails Cloudflare TLS fingerprint checks on some hosts; a player UA is widely accepted.
    if (!headers['user-agent']) headers['user-agent'] = 'VLC/3.0.20 LibVLC/3.0.20';
    if (!headers.accept) headers.accept = '*/*';
    headers['accept-encoding'] = 'identity';
    let upstream;
    try {
      upstream = await fetch(session.url, { method: req.method, headers, redirect: 'follow', signal: controller.signal });
    } catch {
      this.fail(res, 502, 'Could not reach the stream source');
      return;
    }
    const contentType = (upstream.headers.get('content-type') || '').toLowerCase();
    let finalUrl = session.url;
    try {
      finalUrl = upstream.url || session.url;
    } catch {}
    let isHls = /mpegurl/.test(contentType);
    if (!isHls) {
      try {
        isHls = /\.m3u8$/i.test(new URL(finalUrl).pathname);
      } catch {}
    }
    if (req.method === 'GET' && upstream.ok && isHls) {
      let text;
      try {
        text = await upstream.text();
      } catch {
        this.fail(res, 502, 'Could not read the HLS playlist');
        return;
      }
      if (text.length > 8 * 1024 * 1024) {
        this.fail(res, 502, 'HLS playlist is too large');
        return;
      }
      const rewritten = this.rewriteManifest(text, finalUrl, session.headers, session.castKey);
      res.writeHead(200, {
        'content-type': 'application/vnd.apple.mpegurl; charset=utf-8',
        'cache-control': 'no-store',
        'access-control-allow-origin': '*',
      });
      res.end(rewritten);
      return;
    }
    if (!upstream.ok && upstream.status !== 206) {
      try {
        await upstream.body?.cancel();
      } catch {}
      this.fail(res, upstream.status === 404 ? 404 : 502, `Stream source returned HTTP ${upstream.status}`);
      return;
    }
    const outHeaders = {};
    for (const name of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'last-modified', 'etag']) {
      const value = upstream.headers.get(name);
      if (value) outHeaders[name] = value;
    }
    if (!outHeaders['accept-ranges']) outHeaders['accept-ranges'] = 'bytes';
    outHeaders['cache-control'] = 'no-store';
    res.writeHead(upstream.status, outHeaders);
    if (req.method === 'HEAD' || !upstream.body) {
      res.end();
      return;
    }
    try {
      const nodeStream = Readable.fromWeb(upstream.body);
      nodeStream.on('error', () => res.destroy());
      res.on('close', () => nodeStream.destroy());
      nodeStream.pipe(res);
    } catch {
      res.destroy();
    }
  }
}
