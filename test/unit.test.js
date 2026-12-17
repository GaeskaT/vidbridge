import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store.js';
import { DeviceManager } from '../src/devices.js';
import { LibraryManager } from '../src/library.js';
import { RelayHub, sanitizeRequestHeaders } from '../src/relay.js';
import { Discovery, parseDescription } from '../src/discovery.js';
import { addonRequestUrl, catalogExtras, catalogSupports, isSupported, normalizeManifest, normalizeTransportUrl } from '../src/addons.js';
import { guessMime } from '../src/dlna.js';
import { escapeXml, isLoopback, isPrivateIPv4, normalizeIp, randomToken, safeEqual, sha256 } from '../src/util.js';

function tempDir(prefix = 'vidbridge-unit-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('util helpers', () => {
  assert.equal(normalizeIp('::ffff:192.168.1.20'), '192.168.1.20');
  assert.equal(normalizeIp('127.0.0.1'), '127.0.0.1');
  assert.equal(isLoopback('127.0.0.1'), true);
  assert.equal(isLoopback('::1'), true);
  assert.equal(isLoopback('::ffff:127.0.0.1'), true);
  assert.equal(isLoopback('192.168.1.20'), false);
  assert.equal(isPrivateIPv4('192.168.1.20'), true);
  assert.equal(isPrivateIPv4('10.0.0.5'), true);
  assert.equal(isPrivateIPv4('172.16.4.4'), true);
  assert.equal(isPrivateIPv4('8.8.8.8'), false);
  const token = randomToken(16);
  assert.match(token, /^[a-f0-9]{32}$/);
  assert.equal(safeEqual(token, token), true);
  assert.equal(safeEqual(token, token.slice(0, -1) + 'x'), false);
  assert.equal(safeEqual('abc', 'abcd'), false);
  assert.equal(sha256('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.equal(escapeXml('<a href="x">&</a>'), '&lt;a href=&quot;x&quot;&gt;&amp;&lt;/a&gt;');
});

test('add-on URL, manifest and request URL helpers', () => {
  assert.equal(normalizeTransportUrl('https://example.test/addon/'), 'https://example.test/addon/manifest.json');
  assert.equal(normalizeTransportUrl('https://example.test/addon/manifest.json'), 'https://example.test/addon/manifest.json');
  assert.equal(normalizeTransportUrl('stremio://example.test/addon'), 'https://example.test/addon/manifest.json');
  assert.equal(normalizeTransportUrl('example.test/addon'), 'https://example.test/addon/manifest.json');
  assert.equal(normalizeTransportUrl('http://192.168.1.5:7000'), 'http://192.168.1.5:7000/manifest.json');
  assert.throws(() => normalizeTransportUrl(''));
  assert.throws(() => normalizeTransportUrl('ftp://example.test/addon'), /http or https/);

  const manifest = normalizeManifest({ id: 'a', name: 'A', types: ['movie'], resources: ['catalog', 'meta', 'stream'], catalogs: [{ type: 'movie', id: 'top' }] });
  assert.ok(manifest);
  assert.equal(normalizeManifest({ name: 'missing id' }), null);
  assert.equal(normalizeManifest(null), null);

  const descriptor = {
    transportUrl: 'https://example.test/addon/manifest.json',
    manifest: {
      ...manifest,
      idPrefixes: ['tt'],
      catalogs: [
        { type: 'movie', id: 'top', extra: [{ name: 'search', isRequired: false }, { name: 'genre', options: ['Action'] }, { name: 'skip' }] },
        { type: 'movie', id: 'required', extra: [{ name: 'genre', isRequired: true }] },
      ],
    },
  };
  const url = addonRequestUrl(descriptor.transportUrl, 'catalog', 'movie', 'top', { search: 'big buck', skip: '20' });
  // The Stremio protocol puts extras in an extra path segment, not a query string.
  assert.equal(url, 'https://example.test/addon/catalog/movie/top/search=big+buck&skip=20.json');
  assert.match(addonRequestUrl(descriptor.transportUrl, 'stream', 'series', 'tt123:1:2'), /\/stream\/series\/tt123%3A1%3A2\.json$/);

  assert.equal(isSupported(descriptor.manifest, 'meta', 'movie', 'tt123'), true);
  assert.equal(isSupported(descriptor.manifest, 'meta', 'movie', 'xx123'), false);
  assert.equal(isSupported(descriptor.manifest, 'meta', 'series', 'tt123'), false);
  assert.equal(isSupported(descriptor.manifest, 'subtitles', 'movie', 'tt123'), false);
  assert.equal(isSupported(descriptor.manifest, 'catalog', 'movie', 'top'), true);
  assert.equal(isSupported(descriptor.manifest, 'catalog', 'movie', 'other'), false);

  const objectResources = {
    types: ['movie', 'series'],
    resources: [{ name: 'stream', types: ['series'], idPrefixes: ['tt'] }, { name: 'meta' }],
  };
  assert.equal(isSupported(objectResources, 'stream', 'series', 'tt1'), true);
  assert.equal(isSupported(objectResources, 'stream', 'movie', 'tt1'), false);
  assert.equal(isSupported(objectResources, 'meta', 'movie', 'anything'), true);

  const legacy = { types: ['movie'], resources: ['catalog'], catalogs: [{ type: 'movie', id: 'x', extraSupported: ['skip', 'genre'], extraRequired: ['genre'] }] };
  assert.deepEqual(catalogExtras(legacy.catalogs[0]), [
    { name: 'skip', isRequired: false, options: [] },
    { name: 'genre', isRequired: true, options: [] },
  ]);
  assert.equal(catalogSupports(legacy.catalogs[0], 'skip'), true);
  assert.equal(catalogSupports(legacy.catalogs[0], 'search'), false);
});

test('discovery parses UPnP descriptions and merges records', () => {
  const xml = `<?xml version="1.0"?>
  <root xmlns="urn:schemas-upnp-org:device-1-0">
    <device>
      <deviceType>urn:schemas-upnp-org:device:MediaRenderer:1</deviceType>
      <friendlyName>Living Room &amp; TV</friendlyName>
      <manufacturer>Hisense</manufacturer>
      <modelName>VIDAA 4K</modelName>
      <modelNumber>55A7GQ</modelNumber>
      <UDN>uuid:abc-123</UDN>
      <serviceList>
        <service>
          <serviceType>urn:schemas-upnp-org:service:AVTransport:1</serviceType>
          <controlURL>/upnp/control/AVTransport</controlURL>
        </service>
        <service>
          <serviceType>urn:schemas-upnp-org:service:RenderingControl:1</serviceType>
          <controlURL>control/RC</controlURL>
        </service>
      </serviceList>
    </device>
  </root>`;
  const info = parseDescription(xml, 'http://192.168.1.40:3838/desc.xml');
  assert.equal(info.friendlyName, 'Living Room & TV');
  assert.equal(info.manufacturer, 'Hisense');
  assert.equal(info.modelName, 'VIDAA 4K');
  assert.equal(info.udn, 'uuid:abc-123');
  assert.ok(info.avTransport);
  assert.equal(info.avTransport.controlURL, 'http://192.168.1.40:3838/upnp/control/AVTransport');
  assert.equal(info.renderingControl.controlURL, 'http://192.168.1.40:3838/control/RC');
  assert.equal(info.dial, false);

  const discovery = new Discovery();
  discovery.remember({ ip: '192.168.1.40', udn: 'uuid:abc-123', name: 'VIDAA TV (192.168.1.40)', vidaa: true, port36669: true, services: {} });
  const merged = discovery.remember({
    ip: '192.168.1.40',
    udn: 'uuid:abc-123',
    name: 'Living Room & TV',
    manufacturer: 'Hisense',
    services: { avTransport: info.avTransport },
    dial: true,
  });
  assert.equal(merged.name, 'Living Room & TV', 'placeholder name must be replaced by the real friendly name');
  assert.equal(merged.vidaa, true);
  assert.equal(merged.port36669, true);
  assert.equal(merged.castable, true);
  assert.equal(discovery.list().length, 1);

  // A later placeholder report must not overwrite the friendly name.
  discovery.remember({ ip: '192.168.1.40', name: 'TV at 192.168.1.40' });
  assert.equal(discovery.list()[0].name, 'Living Room & TV');

  // id upgrade from ip: to UDN when the first sighting had no UDN
  discovery.remember({ ip: '192.168.1.50', name: 'Kitchen TV', source: 'ssdp' });
  assert.ok(discovery.list().some((tv) => tv.id === 'ip:192.168.1.50'));
  discovery.remember({ ip: '192.168.1.50', udn: 'uuid:kitchen', friendlyName: 'Kitchen VIDAA' });
  const ids = discovery.list().map((tv) => tv.id);
  assert.ok(ids.includes('uuid:kitchen'));
  assert.ok(!ids.includes('ip:192.168.1.50'));
  assert.equal(discovery.list().length, 2);

  // vidaa TVs sort first
  assert.equal(discovery.list()[0].vidaa, true);

  // findByIp only trusts fresh sightings
  const fresh = discovery.findByIp('192.168.1.40');
  assert.equal(fresh.udn, 'uuid:abc-123');
  assert.equal(discovery.findByIp('192.168.1.40', -1), null);
});

test('relay header sanitizing and HLS manifest rewriting', () => {
  const clean = sanitizeRequestHeaders({
    Host: 'evil.test',
    Cookie: 'a=b',
    'Content-Length': '5',
    'Accept-Encoding': 'gzip',
    Referer: 'https://example.test/watch',
    'X-Custom': 'ok\r\nInjected: yes',
    'bad header': 'x',
    Authorization: 'Bearer token',
  });
  assert.equal(clean.host, undefined);
  assert.equal(clean.cookie, undefined);
  assert.equal(clean['content-length'], undefined);
  assert.equal(clean['accept-encoding'], undefined);
  assert.equal(clean.referer, 'https://example.test/watch');
  assert.equal(clean['x-custom'], 'ok Injected: yes');
  assert.equal(clean['bad header'], undefined);
  assert.equal(clean.authorization, 'Bearer token');
  assert.deepEqual(sanitizeRequestHeaders(null), {});
  const many = {};
  for (let i = 0; i < 40; i += 1) many[`x-h${i}`] = 'v';
  assert.equal(Object.keys(sanitizeRequestHeaders(many)).length, 24);

  const hub = new RelayHub();
  assert.throws(() => hub.createSession('ftp://example.test/a.mp4'), /http\(s\)/);
  assert.throws(() => hub.createSession('not a url'), /Invalid stream URL/);

  const a = hub.createSession('https://cdn.example.test/a/master.m3u8', { Referer: 'https://example.test/' });
  const b = hub.createSession('https://cdn.example.test/a/master.m3u8', { Referer: 'https://example.test/' });
  assert.equal(a.id, b.id, 'identical sessions are deduplicated');

  const manifest = '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="key.bin"\n#EXT-X-STREAM-INF:BANDWIDTH=1\nsub/playlist.m3u8\nhttp://other.test/abs.ts\n';
  const rewritten = hub.rewriteManifest(manifest, 'https://cdn.example.test/a/master.m3u8', a.headers, 'castsecret');
  const lines = rewritten.split('\n');
  assert.ok(lines[0].startsWith('#EXTM3U'));
  assert.match(lines[1], /^#EXT-X-KEY:METHOD=AES-128,URI="\/r\/[a-f0-9]+\?k=castsecret"$/);
  assert.match(lines[3], /^\/r\/[a-f0-9]+\?k=castsecret$/);
  assert.match(lines[4], /^\/r\/[a-f0-9]+\?k=castsecret$/);
  const childKey = lines[3].split('?')[0];
  const child = hub.get(childKey.slice(3));
  assert.ok(child);
  assert.equal(child.url, 'https://cdn.example.test/a/sub/playlist.m3u8');
  assert.equal(child.castKey, 'castsecret');
  assert.equal(child.headers.referer, 'https://example.test/');
  const other = hub.get(lines[4].slice(3).split('?')[0]);
  assert.equal(other.url, 'http://other.test/abs.ts');
  hub.close();
});

test('device manager pairing, rotation and auto-pair block list', () => {
  const dataDir = tempDir();
  try {
    const store = new Store(dataDir);
    const devices = new DeviceManager({ store });

    const pairing = devices.getPairing();
    assert.match(pairing.code, /^\d{6}$/);
    assert.ok(pairing.expiresAt > Date.now());
    assert.deepEqual(devices.getPairing(), pairing, 'pairing code is stable until expiry or rotation');

    assert.equal(devices.canAutoPair('192.168.1.77'), true);

    const issued = devices.issue('Living Room TV', '192.168.1.77', { autoPaired: true });
    assert.ok(issued.token.length >= 32);
    assert.equal(devices.publicList().length, 1);
    assert.equal(devices.publicList()[0].tokenHash, undefined, 'token hash is never exposed');
    assert.equal(devices.isIpPaired('::ffff:192.168.1.77'), true);

    const authReq = { headers: { cookie: `foo=1; vb_device=${issued.token}` } };
    assert.equal(devices.authenticate(authReq).name, 'Living Room TV');
    assert.equal(devices.authenticate({ headers: { cookie: 'vb_device=wrong' } }), null);
    assert.equal(devices.authenticate({ headers: {} }), null);

    assert.equal(devices.revoke(issued.device.id), true);
    assert.equal(devices.revoke(issued.device.id), false);
    assert.equal(devices.authenticate(authReq), null);
    assert.equal(devices.canAutoPair('192.168.1.77'), false, 'revoking blocks auto-pair for that IP');

    // Manual pairing with the current code works and lifts the block.
    const wrongCode = pairing.code === '000000' ? '000001' : '000000';
    assert.equal(devices.pairWithCode(wrongCode, 'TV', '192.168.1.77'), null);
    const manual = devices.pairWithCode(pairing.code, 'TV browser', '192.168.1.77');
    assert.ok(manual);
    assert.equal(manual.device.autoPaired, false);
    assert.equal(devices.canAutoPair('192.168.1.77'), true);
    const rotated = devices.getPairing();
    assert.notEqual(rotated.code, pairing.code, 'code rotates after successful pairing');
    assert.equal(devices.pairWithCode(pairing.code, 'TV', '192.168.1.77'), null, 'used code no longer works');

    // Settings toggle disables auto-pair globally.
    store.update((state) => {
      state.settings.autoPair = false;
    });
    assert.equal(devices.canAutoPair('192.168.1.88'), false);

    // Expired codes are replaced, so the old code no longer works.
    store.update((state) => {
      state.pairing = { code: '111111', expiresAt: Date.now() - 1000 };
    });
    const fresh = devices.getPairing();
    assert.notEqual(fresh.code, '111111');
    assert.equal(devices.pairWithCode('111111', 'TV', '192.168.1.90'), null);

    devices.revokeAll();
    assert.equal(devices.publicList().length, 0);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('library manager builds Stremio-compatible progress state', async () => {
  const dataDir = tempDir();
  try {
    const store = new Store(dataDir);
    store.update((state) => {
      state.authKey = 'key';
    });
    const pushes = [];
    const stremio = {
      datastorePut: async (authKey, collection, changes) => {
        pushes.push({ authKey, collection, changes });
        return {};
      },
    };
    const library = new LibraryManager({ store, stremio });

    const first = await library.saveProgress({
      item: { id: 'tt100', name: 'First Movie', type: 'movie', poster: 'http://p/1.jpg' },
      videoId: 'tt100',
      positionMs: 10000,
      durationMs: 600000,
      finished: false,
    });
    assert.equal(first.remoteError, null);
    assert.equal(first.item._id, 'tt100');
    assert.equal(first.item.state.video_id, 'tt100');
    assert.equal(first.item.state.timeOffset, 10000);
    assert.equal(first.item.state.duration, 600000);
    assert.equal(first.item.state.timeWatched, 10000);
    assert.equal(first.item.state.overallTimeWatched, 10000);
    assert.ok(first.item.state.lastWatched);
    assert.equal(pushes.length, 1);
    assert.equal(pushes[0].collection, 'libraryItem');
    assert.equal(pushes[0].changes[0]._id, 'tt100');
    assert.equal(library.continueWatching().length, 0, 'under 30s is not continue watching');

    const second = await library.saveProgress({ item: { id: 'tt100', name: 'First Movie', type: 'movie' }, videoId: 'tt100', positionMs: 60000, durationMs: 600000 });
    assert.equal(second.item.state.timeOffset, 60000);
    assert.equal(second.item.state.overallTimeWatched, 60000, 'delta is added to overall time');
    assert.equal(second.item.state.timesWatched, 0);
    assert.equal(library.continueWatching().length, 1);
    assert.equal(library.continueWatching()[0]._id, 'tt100');

    // Seeking backwards must not reduce overall time watched.
    const seekBack = await library.saveProgress({ item: { id: 'tt100', name: 'First Movie', type: 'movie' }, videoId: 'tt100', positionMs: 50000, durationMs: 600000 });
    assert.equal(seekBack.item.state.timeOffset, 50000);
    assert.equal(seekBack.item.state.overallTimeWatched, 60000);
    assert.equal(seekBack.item.state.timeWatched, 60000);

    // Finishing marks watched and completes the duration.
    const done = await library.saveProgress({ item: { id: 'tt100', name: 'First Movie', type: 'movie' }, videoId: 'tt100', positionMs: 599000, durationMs: 600000, finished: true });
    assert.equal(done.item.state.timeOffset, 600000);
    assert.equal(done.item.state.flaggedWatched, 1);
    assert.equal(done.item.state.timesWatched, 1);
    assert.ok(done.item.state.watched);
    assert.equal(done.item.state.timeWatched, 600000);
    assert.equal(done.item.state.overallTimeWatched, 610000);
    assert.equal(library.continueWatching().length, 0, 'finished items leave continue watching');

    // Series: switching episodes resets per-video counters but keeps overall time.
    const ep1 = await library.saveProgress({ item: { id: 'tt200', name: 'Show', type: 'series' }, videoId: 'tt200:1:1', season: 1, episode: 1, positionMs: 40000, durationMs: 100000 });
    assert.equal(ep1.item.state.season, 1);
    assert.equal(ep1.item.state.episode, 1);
    const ep2 = await library.saveProgress({ item: { id: 'tt200', name: 'Show', type: 'series' }, videoId: 'tt200:1:2', season: 1, episode: 2, positionMs: 20000, durationMs: 100000 });
    assert.equal(ep2.item.state.video_id, 'tt200:1:2');
    assert.equal(ep2.item.state.timeOffset, 20000);
    assert.equal(ep2.item.state.overallTimeWatched, 60000);
    assert.equal(ep2.item.state.timeWatched, 20000);
    const ep2Done = await library.saveProgress({ item: { id: 'tt200', name: 'Show', type: 'series' }, videoId: 'tt200:1:2', season: 1, episode: 2, positionMs: 100000, durationMs: 100000, finished: true });
    assert.equal(ep2Done.item.state.timesWatched, 0, 'series episodes do not bump timesWatched');
    assert.equal(ep2Done.item.state.flaggedWatched, 1);

    // Removing is a soft delete that is pushed to Stremio.
    const pushesBefore = pushes.length;
    const removed = await library.remove('tt200');
    assert.equal(removed.remoteError, null);
    assert.equal(pushes.length, pushesBefore + 1);
    assert.equal(pushes[pushes.length - 1].changes[0].removed, true);
    assert.equal(library.visibleItems().some((item) => item._id === 'tt200'), false);
    await assert.rejects(() => library.remove('tt200'), /not in the library/);
    await assert.rejects(() => library.saveProgress({}), /id is required/);

    // Demo mode keeps progress local and never calls Stremio.
    store.update((state) => {
      state.demo = true;
    });
    const pushesBeforeDemo = pushes.length;
    const demo = await library.saveProgress({ item: { id: 'demo:bbb', name: 'Big Buck Bunny', type: 'movie' }, videoId: 'demo:bbb', positionMs: 50000, durationMs: 596000 });
    assert.equal(demo.remoteError, null);
    assert.equal(pushes.length, pushesBeforeDemo);
    assert.equal(library.continueWatching().some((item) => item._id === 'demo:bbb'), true);
    assert.equal(store.get().library.some((item) => item._id === 'demo:bbb'), false, 'demo progress is stored separately');
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('mime guessing for casting', () => {
  assert.equal(guessMime('https://x.test/a.m3u8?token=1'), 'application/vnd.apple.mpegurl');
  assert.equal(guessMime('https://x.test/a.mp4'), 'video/mp4');
  assert.equal(guessMime('https://x.test/a.mkv'), 'video/x-matroska');
  assert.equal(guessMime('https://x.test/stream'), 'video/mp4');
  assert.equal(guessMime('not a url'), 'video/mp4');
});
