import dgram from 'node:dgram';
import net from 'node:net';
import os from 'node:os';
import { normalizeIp, isPrivateIPv4 } from './util.js';

const SSDP_ADDR = '239.255.255.250';
const SSDP_PORT = 1900;
const SSDP_TARGETS = [
  'urn:dial-multiscreen-org:service:dial:1',
  'urn:schemas-upnp-org:device:MediaRenderer:1',
  'ssdp:all',
];
const VIDAA_BRANDS = /hisense|vidaa|toshiba|sharp|akai|jvc|gorenje|hitachi|bush|philco|technika/i;
const VIDAA_PORT = 36669;

export function probeTcp(ip, port, timeoutMs = 600) {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
    try {
      socket.connect(port, ip);
    } catch {
      finish(false);
    }
  });
}

function ssdpCollect(timeoutMs) {
  return new Promise((resolve) => {
    const found = new Map();
    let socket;
    try {
      socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    } catch {
      resolve(found);
      return;
    }
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      try {
        socket.close();
      } catch {}
      resolve(found);
    };
    const timer = setTimeout(finish, timeoutMs);
    socket.on('error', finish);
    socket.on('message', (msg, rinfo) => {
      const text = msg.toString('utf8');
      if (!/^HTTP\/1\.1 200/i.test(text.trim())) return;
      const headers = {};
      for (const line of text.split(/\r?\n/).slice(1)) {
        const idx = line.indexOf(':');
        if (idx > 0) headers[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim();
      }
      const ip = normalizeIp(rinfo.address);
      const location = headers.location || null;
      const key = location || `${ip}|${headers.st || headers.usn || 'dial'}`;
      if (!found.has(key)) {
        found.set(key, { ip, location, usn: headers.usn || null, st: headers.st || null, server: headers.server || null });
      }
    });
    socket.bind(0, () => {
      try {
        socket.setBroadcast(true);
      } catch {}
      for (const st of SSDP_TARGETS) {
        const packet = Buffer.from(
          `M-SEARCH * HTTP/1.1\r\nHOST: ${SSDP_ADDR}:${SSDP_PORT}\r\nMAN: "ssdp:discover"\r\nMX: 2\r\nST: ${st}\r\nUSER-AGENT: Windows/10.0 UPnP/1.0 VidBridge/1.0\r\n\r\n`,
        );
        socket.send(packet, 0, packet.length, SSDP_PORT, SSDP_ADDR, () => {});
      }
    });
  });
}

function xmlDecode(value) {
  return value
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function tagText(xml, tag) {
  const match = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, 'i').exec(xml);
  return match ? xmlDecode(match[1]).trim() : null;
}

async function fetchDescription(location, timeoutMs = 2500) {
  try {
    const res = await fetch(location, {
      headers: { accept: 'text/xml, application/xml, */*' },
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'follow',
    });
    if (!res.ok) return null;
    const text = await res.text();
    return text.length > 300000 ? null : text;
  } catch {
    return null;
  }
}

export function parseDescription(xml, location) {
  const root = /<device>([\s\S]*?)<\/device>/i.exec(xml)?.[1] || xml;
  const friendlyName = tagText(root, 'friendlyName');
  const manufacturer = tagText(root, 'manufacturer');
  const modelName = tagText(root, 'modelName');
  const modelNumber = tagText(root, 'modelNumber');
  const udn = tagText(root, 'UDN');
  const deviceType = tagText(root, 'deviceType');
  const services = [];
  for (const match of xml.matchAll(/<service>([\s\S]*?)<\/service>/gi)) {
    const block = match[1];
    const serviceType = tagText(block, 'serviceType');
    const controlPath = tagText(block, 'controlURL');
    if (!serviceType || !controlPath) continue;
    let controlURL = controlPath;
    try {
      controlURL = new URL(controlPath, location).toString();
    } catch {}
    services.push({ serviceType, controlURL });
  }
  const avTransport = services.find((svc) => /:service:AVTransport:/i.test(svc.serviceType)) || null;
  const renderingControl = services.find((svc) => /:service:RenderingControl:/i.test(svc.serviceType)) || null;
  return {
    friendlyName,
    manufacturer,
    modelName,
    modelNumber,
    udn,
    deviceType,
    dial: /dial/i.test(deviceType || ''),
    avTransport,
    renderingControl,
  };
}

function isVidaaText(text) {
  return VIDAA_BRANDS.test(text || '');
}

function deepScanPrefixes() {
  const prefixes = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const ni of list || []) {
      if (ni.family !== 'IPv4' || ni.internal) continue;
      if (!isPrivateIPv4(ni.address)) continue;
      const prefix = ni.address.split('.').slice(0, 3).join('.');
      if (!prefixes.includes(prefix)) prefixes.push(prefix);
      if (prefixes.length >= 3) return prefixes;
    }
  }
  return prefixes;
}

export class Discovery {
  constructor() {
    this.tvs = new Map();
    this.lastScanAt = null;
  }

  remember(candidate) {
    const now = Date.now();
    const tvs = this.tvs;
    let existingKey = null;
    let existing = null;
    if (candidate.udn && tvs.has(candidate.udn)) {
      existingKey = candidate.udn;
      existing = tvs.get(candidate.udn);
    }
    if (!existing && candidate.ip) {
      for (const [key, value] of tvs) {
        if (value.ip === candidate.ip) {
          existingKey = key;
          existing = value;
          break;
        }
      }
    }
    const base = existing || {
      id: candidate.udn || `ip:${candidate.ip}`,
      ip: candidate.ip,
      name: '',
      friendlyName: null,
      manufacturer: null,
      model: null,
      udn: null,
      location: null,
      server: null,
      services: {},
      dial: false,
      vidaa: false,
      port36669: false,
      castable: false,
      source: 'ssdp',
      firstSeen: now,
      lastSeen: now,
    };
    const merged = { ...base, services: { ...(base.services || {}) } };
    const fields = [
      ['name', candidate.name],
      ['friendlyName', candidate.friendlyName],
      ['manufacturer', candidate.manufacturer],
      ['model', candidate.model],
      ['udn', candidate.udn],
      ['location', candidate.location],
      ['server', candidate.server],
    ];
    for (const [field, value] of fields) {
      if (value === null || value === undefined || value === '') continue;
      if (field === 'name' && existing && base.name && !/^TV at |^VIDAA TV \(/.test(base.name) && /^TV at |^VIDAA TV \(/.test(value)) continue;
      merged[field] = value;
    }
    if (candidate.services) {
      for (const [key, value] of Object.entries(candidate.services)) {
        if (value) merged.services[key] = value;
      }
    }
    if (typeof candidate.dial === 'boolean' && candidate.dial) merged.dial = true;
    if (typeof candidate.vidaa === 'boolean' && candidate.vidaa) merged.vidaa = true;
    if (typeof candidate.port36669 === 'boolean' && candidate.port36669) merged.port36669 = true;
    merged.id = candidate.udn || base.udn || (base.id && !String(base.id).startsWith('ip:') ? base.id : `ip:${candidate.ip}`);
    merged.name = merged.name || merged.friendlyName || [merged.manufacturer, merged.model].filter(Boolean).join(' ') || `TV at ${merged.ip}`;
    merged.castable = !!(merged.services && merged.services.avTransport);
    merged.lastSeen = now;
    if (existingKey && existingKey !== merged.id) tvs.delete(existingKey);
    tvs.set(merged.id, merged);
    return merged;
  }

  list() {
    return [...this.tvs.values()].sort((a, b) => Number(b.vidaa) - Number(a.vidaa) || String(a.name).localeCompare(String(b.name)));
  }

  findByIp(ip, freshMs = 10 * 60 * 1000) {
    const normalized = normalizeIp(ip);
    const now = Date.now();
    const matches = this.list().filter((tv) => tv.ip === normalized && now - tv.lastSeen <= freshMs);
    return matches.find((tv) => tv.vidaa) || matches[0] || null;
  }

  async scan({ timeoutMs = 2500 } = {}) {
    const entries = [...(await ssdpCollect(timeoutMs)).values()];
    this.lastScanAt = Date.now();
    const located = [];
    for (const entry of entries) {
      if (entry.location && /^https?:\/\//i.test(entry.location)) {
        if (!located.some((other) => other.location === entry.location)) located.push(entry);
      } else {
        const ip = entry.ip;
        const dial = /dial/i.test(entry.st || '') || /dial/i.test(entry.server || '');
        if (!dial && !isVidaaText(entry.server)) continue;
        this.remember({
          ip,
          ...(isVidaaText(entry.server) ? { name: 'VIDAA TV', vidaa: true } : {}),
          server: entry.server,
          dial: true,
          source: 'ssdp',
        });
      }
    }
    const sample = located.slice(0, 20);
    const [descriptions, probes] = await Promise.all([
      Promise.all(sample.map((entry) => fetchDescription(entry.location))),
      Promise.all(sample.map((entry) => probeTcp(entry.ip, VIDAA_PORT, 500))),
    ]);
    sample.forEach((entry, index) => {
      const xml = descriptions[index];
      const info = xml ? parseDescription(xml, entry.location) : {};
      const ip = entry.ip || '0.0.0.0';
      const brandText = [info.friendlyName, info.manufacturer, info.modelName, info.modelNumber, entry.server].filter(Boolean).join(' ');
      const vidaa = isVidaaText(brandText) || probes[index];
      const candidate = {
        ip,
        udn: info.udn || null,
        friendlyName: info.friendlyName || null,
        manufacturer: info.manufacturer || null,
        model: [info.modelName, info.modelNumber].filter(Boolean).join(' ') || null,
        location: entry.location,
        server: entry.server,
        services: {},
        dial: info.dial || /dial/i.test(entry.st || ''),
        vidaa,
        port36669: probes[index],
        source: 'ssdp',
      };
      if (info.friendlyName) candidate.name = info.friendlyName;
      if (info.avTransport) candidate.services.avTransport = info.avTransport;
      if (info.renderingControl) candidate.services.renderingControl = info.renderingControl;
      this.remember(candidate);
    });
    return this.list();
  }

  async deepScan({ timeoutMs = 320, concurrency = 48 } = {}) {
    const prefixes = deepScanPrefixes();
    const own = new Set();
    for (const list of Object.values(os.networkInterfaces())) {
      for (const ni of list || []) if (ni.family === 'IPv4') own.add(ni.address);
    }
    const queue = [];
    for (const prefix of prefixes) {
      for (let host = 1; host <= 254; host += 1) {
        const ip = `${prefix}.${host}`;
        if (!own.has(ip)) queue.push(ip);
      }
    }
    const found = [];
    const worker = async () => {
      while (queue.length) {
        const ip = queue.shift();
        if (await probeTcp(ip, VIDAA_PORT, timeoutMs)) {
          found.push(ip);
          this.remember({ ip, name: `VIDAA TV (${ip})`, vidaa: true, port36669: true, source: 'probe', services: {} });
        }
      }
    };
    const workers = Array.from({ length: Math.min(concurrency, queue.length || 1) }, () => worker());
    await Promise.all(workers);
    this.lastScanAt = Date.now();
    return { tvs: this.list(), found, scanned: prefixes.length * 254 };
  }
}
