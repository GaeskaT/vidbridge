import crypto from 'node:crypto';
import { normalizeIp, randomToken, safeEqual, sha256 } from './util.js';

const CODE_TTL_MS = 10 * 60 * 1000;
const SEEN_WRITE_INTERVAL_MS = 60 * 1000;

function cleanName(name) {
  const value = String(name || '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .trim()
    .slice(0, 40);
  return value || 'TV browser';
}

export function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const key = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(value);
    } catch {
      out[key] = value;
    }
  }
  return out;
}

export class DeviceManager {
  constructor({ store }) {
    this.store = store;
  }

  publicList() {
    return this.store.get().devices.map(({ tokenHash, ...device }) => device);
  }

  getPairing() {
    const pairing = this.store.get().pairing || {};
    if (!pairing.code || !pairing.expiresAt || pairing.expiresAt <= Date.now()) {
      return this.newPairing();
    }
    return { code: pairing.code, expiresAt: pairing.expiresAt };
  }

  newPairing() {
    const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
    const expiresAt = Date.now() + CODE_TTL_MS;
    this.store.update((state) => {
      state.pairing = { code, expiresAt };
    });
    return { code, expiresAt };
  }

  canAutoPair(ip) {
    const normalized = normalizeIp(ip);
    const state = this.store.get();
    if (!state.settings.autoPair) return false;
    const blocked = state.blockedAutoPairIps || [];
    return !blocked.includes(normalized);
  }

  clearAutoPairBlock(ip) {
    const normalized = normalizeIp(ip);
    if (!normalized) return;
    this.store.update((state) => {
      state.blockedAutoPairIps = (state.blockedAutoPairIps || []).filter((x) => x !== normalized);
    });
  }

  issue(name, ip, { autoPaired = false } = {}) {
    const token = randomToken(32);
    const now = new Date().toISOString();
    const device = {
      id: randomToken(4),
      name: cleanName(name),
      ip: normalizeIp(ip),
      autoPaired: !!autoPaired,
      createdAt: now,
      lastSeenAt: now,
    };
    this.store.update((state) => {
      state.devices.push({ ...device, tokenHash: sha256(token) });
      if (!autoPaired) {
        state.blockedAutoPairIps = (state.blockedAutoPairIps || []).filter((x) => x !== device.ip);
      }
    });
    return { token, device };
  }

  pairWithCode(code, name, ip) {
    const pairing = this.getPairing();
    const provided = String(code || '').replace(/\s+/g, '');
    if (!safeEqual(provided, pairing.code)) return null;
    const result = this.issue(name, ip, { autoPaired: false });
    this.newPairing();
    return result;
  }

  authenticate(req) {
    const cookies = parseCookies(req.headers.cookie);
    const token = cookies.vb_device;
    if (!token) return null;
    const tokenHash = sha256(token);
    const state = this.store.get();
    const device = state.devices.find((d) => safeEqual(d.tokenHash, tokenHash));
    if (!device) return null;
    if (!device.lastSeenAt || Date.now() - Date.parse(device.lastSeenAt) > SEEN_WRITE_INTERVAL_MS) {
      const now = new Date().toISOString();
      device.lastSeenAt = now;
      try {
        this.store.save();
      } catch {}
    }
    const { tokenHash: _hidden, ...publicDevice } = device;
    return publicDevice;
  }

  revoke(id) {
    const state = this.store.get();
    const device = state.devices.find((d) => d.id === id);
    if (!device) return false;
    this.store.update((s) => {
      s.devices = s.devices.filter((d) => d.id !== id);
      if (device.ip) {
        const blocked = new Set(s.blockedAutoPairIps || []);
        blocked.add(device.ip);
        s.blockedAutoPairIps = [...blocked].slice(-100);
      }
    });
    return true;
  }

  revokeAll() {
    this.store.update((s) => {
      const blocked = new Set(s.blockedAutoPairIps || []);
      for (const device of s.devices) if (device.ip) blocked.add(device.ip);
      s.blockedAutoPairIps = [...blocked].slice(-100);
      s.devices = [];
    });
  }

  isIpPaired(ip) {
    const normalized = normalizeIp(ip);
    return this.store.get().devices.some((d) => d.ip === normalized);
  }

  cookie(token) {
    return `vb_device=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=31536000`;
  }

  clearCookie() {
    return 'vb_device=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0';
  }
}
