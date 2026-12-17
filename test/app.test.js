import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createFakeAddon,
  createFakeMedia,
  createFakeStremio,
  createFakeTv,
  deviceCookieFrom,
  makeApp,
  pairTv,
  request,
  TEST_MANIFEST,
} from './_helpers.js';

test('fresh app: dashboard, pairing gate, empty-code polling and rate limiting', async () => {
  const env = await makeApp();
  try {
    const home = await request(`${env.base}/`);
    assert.equal(home.status, 200);
    assert.match(home.text, /login-form/);
    assert.match(home.text, /VidBridge/);

    const status = await request(`${env.base}/api/admin/status`);
    assert.equal(status.status, 200);
    assert.equal(status.json.contentReady, false);
    assert.equal(status.json.signedIn, false);
    assert.equal(status.json.demo, false);
    assert.match(status.json.pairing.code, /^\d{6}$/);
    assert.equal(status.json.devices.length, 0);
    assert.equal(status.json.addonsCount, 0);
    assert.equal(status.json.libraryCount, 0);
    const code = status.json.pairing.code;

    const tv = await request(`${env.base}/tv`);
    assert.equal(tv.status, 200);
    assert.match(tv.text, /pair-form/);

    const session = await request(`${env.base}/api/tv/session`);
    assert.equal(session.status, 401);
    assert.equal(session.json.code, 'NOT_PAIRED');

    // The pair page polls with an empty code every few seconds: it must never trip the rate limiter.
    for (let i = 0; i < 12; i += 1) {
      const poll = await request(`${env.base}/api/tv/pair`, { method: 'POST', body: { code: '', name: 'TV' } });
      assert.equal(poll.status, 401);
      assert.equal(poll.json.code, 'NO_AUTO_PAIR');
    }

    const wrongCode = code === '000001' ? '000002' : '000001';
    for (let i = 0; i < 3; i += 1) {
      const bad = await request(`${env.base}/api/tv/pair`, { method: 'POST', body: { code: wrongCode, name: 'TV' } });
      assert.equal(bad.status, 401);
      assert.equal(bad.json.code, 'BAD_CODE');
    }

    const paired = await request(`${env.base}/api/tv/pair`, { method: 'POST', body: { code: ` ${code.slice(0, 3)} ${code.slice(3)} `, name: 'Living Room' } });
    assert.equal(paired.status, 200);
    assert.equal(paired.json.ok, true);
    assert.equal(paired.json.device.name, 'Living Room');
    const cookie = deviceCookieFrom(paired.setCookies);
    assert.match(cookie, /^vb_device=[a-f0-9]{64}$/);
    assert.match(paired.setCookies.join(';'), /HttpOnly/);
    assert.match(paired.setCookies.join(';'), /SameSite=Lax/);

    const reused = await request(`${env.base}/api/tv/pair`, { method: 'POST', body: { code, name: 'TV' } });
    assert.equal(reused.status, 401, 'pairing codes rotate after use');
    assert.equal(reused.json.code, 'BAD_CODE');

    const s2 = await request(`${env.base}/api/tv/session`, { cookie });
    assert.equal(s2.status, 200);
    assert.equal(s2.json.contentReady, false);
    assert.equal(s2.json.device.name, 'Living Room');

    const tvPage = await request(`${env.base}/tv`, { cookie });
    assert.equal(tvPage.status, 200);
    assert.match(tvPage.text, /id="player"/);

    const homeReq = await request(`${env.base}/api/tv/home`, { cookie });
    assert.equal(homeReq.status, 409);
    assert.equal(homeReq.json.code, 'NO_ACCOUNT');

    const st2 = await request(`${env.base}/api/admin/status`);
    assert.equal(st2.json.devices.length, 1);
    assert.equal(st2.json.devices[0].tokenHash, undefined);

    const revoked = await request(`${env.base}/api/admin/devices/revoke`, { method: 'POST', body: { id: st2.json.devices[0].id } });
    assert.equal(revoked.status, 200);
    assert.equal(revoked.json.status.devices.length, 0);
    assert.equal((await request(`${env.base}/api/tv/session`, { cookie })).status, 401);
    const revokeAgain = await request(`${env.base}/api/admin/devices/revoke`, { method: 'POST', body: { id: st2.json.devices[0].id } });
    assert.equal(revokeAgain.status, 404);

    // Input validation on admin endpoints
    assert.equal((await request(`${env.base}/api/admin/login`, { method: 'POST', body: { email: 'not-an-email', password: 'x' } })).status, 400);
    assert.equal((await request(`${env.base}/api/admin/login`, { method: 'POST', body: { email: 'a@b.test', password: '' } })).status, 400);
    assert.equal((await request(`${env.base}/api/admin/addons`, { method: 'POST', body: { url: 'ftp://example.test/addon' } })).status, 400);
    assert.equal((await request(`${env.base}/api/admin/addons/remove`, { method: 'POST', body: { transportUrl: 'http://nope.test/manifest.json' } })).status, 404);
    assert.equal((await request(`${env.base}/api/admin/sync`, { method: 'POST' })).status, 400);
    assert.equal((await request(`${env.base}/api/admin/unknown`)).status, 404);
    assert.equal((await request(`${env.base}/api/tv/pair`)).status, 404);

    // Wrong-code throttling: keep guessing until the limiter engages, then even the right code is refused.
    const latest = await request(`${env.base}/api/admin/status`);
    const stillWrong = latest.json.pairing.code === '123456' ? '123457' : '123456';
    let blockedAt = -1;
    for (let i = 0; i < 12 && blockedAt < 0; i += 1) {
      const attempt = await request(`${env.base}/api/tv/pair`, { method: 'POST', body: { code: stillWrong } });
      if (attempt.status === 429) blockedAt = i;
      else assert.equal(attempt.status, 401);
    }
    assert.ok(blockedAt >= 0, 'rate limiter should engage after repeated wrong codes');
    const blockedCorrect = await request(`${env.base}/api/tv/pair`, { method: 'POST', body: { code: latest.json.pairing.code } });
    assert.equal(blockedCorrect.status, 429);
  } finally {
    await env.close();
  }
});

test('auto-pair for freshly discovered TVs, blocked after revoke, disabled by setting', async () => {
  const env = await makeApp();
  try {
    // Nothing discovered yet: a TV opening /tv gets the pair page.
    const initial = await request(`${env.base}/tv`);
    assert.equal(initial.status, 200);
    assert.match(initial.text, /pair-form/);

    // Simulate a discovered TV whose requests arrive from 127.0.0.1.
    env.app.discovery.remember({
      ip: '127.0.0.1',
      udn: 'uuid:tv-auto',
      name: 'Hisense Test',
      vidaa: true,
      port36669: true,
      services: { avTransport: { serviceType: 'urn:schemas-upnp-org:service:AVTransport:1', controlURL: 'http://127.0.0.1:9/av' } },
    });

    const auto = await request(`${env.base}/tv`);
    assert.equal(auto.status, 200);
    assert.match(auto.text, /id="player"/);
    const cookie = deviceCookieFrom(auto.setCookies);
    assert.ok(cookie, 'auto-pair issues a device cookie');
    const session = await request(`${env.base}/api/tv/session`, { cookie });
    assert.equal(session.status, 200);
    assert.equal(session.json.device.name, 'Hisense Test');

    const status = await request(`${env.base}/api/admin/status`);
    assert.equal(status.json.devices.length, 1);
    assert.equal(status.json.devices[0].autoPaired, true);
    assert.equal(status.json.devices[0].ip, '127.0.0.1');

    // Empty-code POST also auto-pairs.
    const autoPost = await request(`${env.base}/api/tv/pair`, { method: 'POST', body: { code: '', name: 'Hisense Test' } });
    assert.equal(autoPost.status, 200);
    assert.ok(deviceCookieFrom(autoPost.setCookies));

    // Revoking a device blocks auto-pair for its IP.
    await request(`${env.base}/api/admin/devices/revoke`, { method: 'POST', body: { id: status.json.devices[0].id } });
    const blocked = await request(`${env.base}/tv`);
    assert.equal(blocked.status, 200);
    assert.match(blocked.text, /pair-form/);
    const blockedPost = await request(`${env.base}/api/tv/pair`, { method: 'POST', body: { code: '', name: 'Hisense Test' } });
    assert.equal(blockedPost.status, 401);
    assert.equal(blockedPost.json.code, 'NO_AUTO_PAIR');

    // Manual pairing with the code lifts the block.
    const st = await request(`${env.base}/api/admin/status`);
    const manual = await request(`${env.base}/api/tv/pair`, { method: 'POST', body: { code: st.json.pairing.code, name: 'Hisense Test' } });
    assert.equal(manual.status, 200);
    assert.ok(deviceCookieFrom(manual.setCookies));
    const autoAgain = await request(`${env.base}/tv`);
    assert.equal(autoAgain.status, 200);
    assert.match(autoAgain.text, /id="player"/);
    assert.ok(deviceCookieFrom(autoAgain.setCookies));

    // Turning auto-pair off in settings always serves the pair page.
    const off = await request(`${env.base}/api/admin/settings`, { method: 'POST', body: { autoPair: false } });
    assert.equal(off.status, 200);
    assert.equal(off.json.status.settings.autoPair, false);
    const offPage = await request(`${env.base}/tv`);
    assert.equal(offPage.status, 200);
    assert.match(offPage.text, /pair-form/);

    // Revoke all removes paired devices.
    const revokeAll = await request(`${env.base}/api/admin/devices/revoke-all`, { method: 'POST' });
    assert.equal(revokeAll.json.status.devices.length, 0);
  } finally {
    await env.close();
  }
});

test('demo mode: content endpoints, local progress, library removal, sign-out', async () => {
  const env = await makeApp();
  try {
    const enabled = await request(`${env.base}/api/admin/demo`, { method: 'POST', body: { enabled: true } });
    assert.equal(enabled.status, 200);
    assert.equal(enabled.json.status.demo, true);
    assert.equal(enabled.json.status.contentReady, true);

    const { cookie } = await pairTv(env.base);
    const session = await request(`${env.base}/api/tv/session`, { cookie });
    assert.equal(session.json.contentReady, true);
    assert.equal(session.json.demo, true);
    assert.equal(session.json.signedIn, false);

    const home = await request(`${env.base}/api/tv/home`, { cookie });
    assert.equal(home.status, 200);
    assert.equal(home.json.rows.length, 2);
    assert.equal(home.json.rows[0].metas.length, 4);
    assert.equal(home.json.library.length, 0);
    assert.equal(home.json.continueWatching.length, 0);

    const browse = await request(`${env.base}/api/tv/browse`, { cookie });
    assert.equal(browse.json.catalogs.length, 2);

    const catalog = await request(`${env.base}/api/tv/catalog?addon=demo&id=movies&type=movie`, { cookie });
    assert.equal(catalog.status, 200);
    assert.equal(catalog.json.metas.length, 4);
    assert.equal(catalog.json.hasMore, false);

    const search = await request(`${env.base}/api/tv/search?q=sintel`, { cookie });
    assert.equal(search.json.metas.length, 2, 'matches the Sintel movie and the demo series description');
    assert.ok(search.json.metas.some((meta) => meta.id === 'demo:sintel'));

    const meta = await request(`${env.base}/api/tv/meta?type=series&id=demo:series`, { cookie });
    assert.equal(meta.status, 200);
    assert.equal(meta.json.addonName, 'VidBridge Demo');
    assert.equal(meta.json.meta.videos.length, 4);

    const missingMeta = await request(`${env.base}/api/tv/meta?type=movie&id=demo:nope`, { cookie });
    assert.equal(missingMeta.status, 404);

    const streams = await request(`${env.base}/api/tv/streams?type=movie&id=demo:bbb`, { cookie });
    assert.equal(streams.json.streams.length, 2);
    assert.ok(streams.json.streams.every((stream) => stream.playable));
    assert.match(streams.json.streams[0].url, /^https:\/\//);

    const epStreams = await request(`${env.base}/api/tv/streams?type=series&id=demo:series:1:2`, { cookie });
    assert.equal(epStreams.json.streams.length, 2);
    assert.match(epStreams.json.streams[0].url, /sintel-2048-surround\.mp4$/);

    const progress = await request(`${env.base}/api/tv/progress`, {
      method: 'POST',
      cookie,
      body: { item: { id: 'demo:bbb', name: 'Big Buck Bunny', type: 'movie' }, videoId: 'demo:bbb', season: 0, episode: 0, positionMs: 60000, durationMs: 596000, finished: false },
    });
    assert.equal(progress.status, 200);
    assert.equal(progress.json.remoteError, null);
    assert.equal(progress.json.item.state.timeOffset, 60000);

    const home2 = await request(`${env.base}/api/tv/home`, { cookie });
    assert.equal(home2.json.library.length, 1);
    assert.equal(home2.json.library[0]._id, 'demo:bbb');
    assert.equal(home2.json.continueWatching.length, 1);

    const removed = await request(`${env.base}/api/tv/library/remove`, { method: 'POST', cookie, body: { id: 'demo:bbb' } });
    assert.equal(removed.status, 200);
    assert.equal(removed.json.remoteError, null);
    const home3 = await request(`${env.base}/api/tv/home`, { cookie });
    assert.equal(home3.json.library.length, 0);
    assert.equal(home3.json.continueWatching.length, 0);
    assert.equal((await request(`${env.base}/api/tv/library/remove`, { method: 'POST', cookie, body: { id: 'demo:bbb' } })).status, 404);

    const off = await request(`${env.base}/api/admin/demo`, { method: 'POST', body: { enabled: false } });
    assert.equal(off.json.status.contentReady, false);
    assert.equal((await request(`${env.base}/api/tv/home`, { cookie })).status, 409);
  } finally {
    await env.close();
  }
});

test('real account flow: login, add-ons, library, relay, progress, casting and logout', async () => {
  const media = await createFakeMedia();
  const addon = await createFakeAddon(media.url);
  const stremio = await createFakeStremio({
    addons: [{ transportUrl: addon.url, manifest: TEST_MANIFEST, flags: { official: true } }],
    library: [
      {
        _id: 'tt900',
        name: 'Existing Movie',
        type: 'movie',
        poster: null,
        state: { video_id: 'tt900', duration: 6000000, timeOffset: 120000, timeWatched: 120000, overallTimeWatched: 120000, lastWatched: '2026-01-01T00:00:00.000Z' },
        _mtime: '2026-01-01T00:00:00.000Z',
      },
    ],
  });
  const env = await makeApp({ stremioBaseUrl: stremio.apiBase });

  try {
    // ---- sign in ----
    const badLogin = await request(`${env.base}/api/admin/login`, { method: 'POST', body: { email: 'owner@example.test', password: 'wrong' } });
    assert.equal(badLogin.status, 401);
    assert.match(badLogin.json.error, /Stremio sign-in failed/);

    const login = await request(`${env.base}/api/admin/login`, { method: 'POST', body: { email: 'owner@example.test', password: 'correct horse' } });
    assert.equal(login.status, 200);
    assert.deepEqual(login.json.warnings, []);
    const status = login.json.status;
    assert.equal(status.signedIn, true);
    assert.equal(status.demo, false);
    assert.equal(status.contentReady, true);
    assert.equal(status.addonsCount, 1);
    assert.equal(status.libraryCount, 1);
    assert.equal(status.user.email, 'owner@example.test');
    assert.equal(status.user.name, 'Owner');

    const addons = await request(`${env.base}/api/admin/addons`);
    assert.equal(addons.json.addons.length, 1);
    assert.equal(addons.json.addons[0].name, 'Test Addon');
    assert.equal(addons.json.addons[0].official, true);
    assert.equal(addons.json.addons[0].catalogsCount, 2);
    const addonUrl = addons.json.addons[0].transportUrl;
    assert.equal(addonUrl, addon.manifestUrl);

    // ---- pairing + session ----
    const { cookie } = await pairTv(env.base);
    const session = await request(`${env.base}/api/tv/session`, { cookie });
    assert.equal(session.json.contentReady, true);
    assert.equal(session.json.demo, false);
    assert.equal(session.json.signedIn, true);
    assert.equal(session.json.account.name, 'Owner');

    // ---- home ----
    const home = await request(`${env.base}/api/tv/home`, { cookie });
    assert.equal(home.status, 200);
    assert.equal(home.json.continueWatching.length, 1);
    assert.equal(home.json.continueWatching[0]._id, 'tt900');
    assert.equal(home.json.library.length, 1);
    assert.equal(home.json.rows.length, 2);
    assert.equal(home.json.rows[0].name, 'Popular Movies');
    assert.equal(home.json.rows[0].addonName, 'Test Addon');
    assert.equal(home.json.rows[0].metas.length, 20);
    assert.equal(home.json.rows[1].name, 'Popular Series');
    assert.equal(home.json.rows[1].metas.length, 3);

    // ---- browse / catalogs ----
    const browse = await request(`${env.base}/api/tv/browse`, { cookie });
    assert.equal(browse.json.catalogs.length, 2);
    const movieCatalog = browse.json.catalogs.find((catalog) => catalog.id === 'top' && catalog.type === 'movie');
    assert.ok(movieCatalog);
    assert.equal(movieCatalog.addon, addonUrl);
    assert.equal(movieCatalog.addonName, 'Test Addon');
    assert.deepEqual(movieCatalog.genres, ['Action', 'Drama']);
    assert.equal(movieCatalog.searchable, true);

    const page1 = await request(`${env.base}/api/tv/catalog?addon=${encodeURIComponent(addonUrl)}&id=top&type=movie`, { cookie });
    assert.equal(page1.status, 200);
    assert.equal(page1.json.metas.length, 20);
    assert.equal(page1.json.hasMore, true);
    assert.equal(page1.json.nextSkip, 20);
    assert.equal(page1.json.metas[0].id, 'tt101');

    const page2 = await request(`${env.base}/api/tv/catalog?addon=${encodeURIComponent(addonUrl)}&id=top&type=movie&skip=20`, { cookie });
    assert.equal(page2.json.metas.length, 5);
    assert.equal(page2.json.hasMore, false);
    assert.equal(page2.json.nextSkip, 25);

    const actionOnly = await request(`${env.base}/api/tv/catalog?addon=${encodeURIComponent(addonUrl)}&id=top&type=movie&genre=Action`, { cookie });
    assert.equal(actionOnly.json.metas.length, 12);
    assert.ok(actionOnly.json.metas.every((meta) => meta.genres.includes('Action')));

    assert.equal((await request(`${env.base}/api/tv/catalog?addon=${encodeURIComponent(addonUrl)}&id=nope&type=movie`, { cookie })).status, 404);
    assert.equal((await request(`${env.base}/api/tv/catalog?id=top`, { cookie })).status, 400);
    assert.equal((await request(`${env.base}/api/tv/catalog?addon=${encodeURIComponent(addonUrl)}&id=top&type=movie`)).status, 401);

    // ---- search ----
    const search = await request(`${env.base}/api/tv/search?q=${encodeURIComponent('Movie 7')}`, { cookie });
    assert.equal(search.json.metas.length, 1);
    assert.equal(search.json.metas[0].name, 'Test Movie 7');
    const emptySearch = await request(`${env.base}/api/tv/search?q=`, { cookie });
    assert.deepEqual(emptySearch.json.metas, []);
    const seriesSearch = await request(`${env.base}/api/tv/search?q=Alpha`, { cookie });
    assert.equal(seriesSearch.json.metas.length, 1);
    assert.equal(seriesSearch.json.metas[0].id, 'tt200');

    // ---- meta ----
    const seriesMeta = await request(`${env.base}/api/tv/meta?type=series&id=tt200`, { cookie });
    assert.equal(seriesMeta.status, 200);
    assert.equal(seriesMeta.json.meta.name, 'Test Series Alpha');
    assert.equal(seriesMeta.json.addonName, 'Test Addon');
    assert.equal(seriesMeta.json.meta.videos.length, 3);
    assert.match(seriesMeta.json.meta.description, /<b>/, 'description stays raw from the add-on; the TV portal strips markup');

    const movieMeta = await request(`${env.base}/api/tv/meta?type=movie&id=tt101`, { cookie });
    assert.equal(movieMeta.json.meta.runtime, '1h 40min');
    assert.equal((await request(`${env.base}/api/tv/meta?type=movie&id=tt999`, { cookie })).status, 404);
    assert.equal((await request(`${env.base}/api/tv/meta?type=movie`, { cookie })).status, 400);

    // ---- streams ----
    const streams = await request(`${env.base}/api/tv/streams?type=movie&id=tt101`, { cookie });
    assert.equal(streams.json.streams.length, 2);
    assert.equal(streams.json.streams[0].key, '0-0');
    assert.equal(streams.json.streams[0].playable, true);
    assert.equal(streams.json.streams[0].addonName, 'Test Addon');
    assert.equal(streams.json.streams[0].url, `${media.url}/video.mp4`);
    assert.equal(streams.json.streams[0].behaviorHints.proxyHeaders.request.Referer, 'https://example.test/watch');
    assert.equal(streams.json.streams[1].playable, false);
    assert.equal(streams.json.streams[1].infoHash, 'deadbeefdeadbeef');

    const epStreams = await request(`${env.base}/api/tv/streams?type=series&id=${encodeURIComponent('tt200:1:1')}`, { cookie });
    assert.equal(epStreams.json.streams.length, 1);
    assert.match(epStreams.json.streams[0].url, /episode=tt200%3A1%3A1$/);

    // ---- relay: auth, headers, full body ----
    assert.equal((await request(`${env.base}/api/tv/relay`, { method: 'POST', cookie, body: { url: 'ftp://example.test/x' } })).status, 400);

    const relay = await request(`${env.base}/api/tv/relay`, {
      method: 'POST',
      cookie,
      body: { url: `${media.url}/video.mp4`, headers: { Referer: 'https://example.test/watch', 'X-Extra': 'yes', Cookie: 'secret=1', Host: 'evil.test', 'Accept-Encoding': 'gzip' } },
    });
    assert.equal(relay.status, 200);
    assert.match(relay.json.path, /^\/r\/[a-f0-9]{24}$/);
    const relayPath = relay.json.path;

    assert.equal((await request(`${env.base}${relayPath}`)).status, 401, 'relay requires a paired device cookie');
    assert.equal((await request(`${env.base}/r/000000000000`)).status, 404);
    assert.equal((await request(`${env.base}/r/${relayPath.slice(3)}`, { method: 'POST', cookie })).status, 405);

    const full = await request(`${env.base}${relayPath}`, { cookie });
    assert.equal(full.status, 200);
    assert.equal(full.headers.get('content-type'), 'video/mp4');
    assert.deepEqual(full.buffer, media.routes['/video.mp4'].body);
    let upstream = media.requests[media.requests.length - 1];
    assert.equal(upstream.headers.referer, 'https://example.test/watch');
    assert.equal(upstream.headers['x-extra'], 'yes');
    assert.equal(upstream.headers.cookie, undefined, 'browser cookies are never forwarded upstream');
    assert.notEqual(upstream.headers.host, 'evil.test');
    assert.equal(upstream.headers['accept-encoding'], 'identity');

    // ---- relay: Range support ----
    const partial = await request(`${env.base}${relayPath}`, { cookie, headers: { range: 'bytes=10-19' } });
    assert.equal(partial.status, 206);
    assert.equal(partial.headers.get('content-range'), 'bytes 10-19/100');
    assert.equal(partial.headers.get('accept-ranges'), 'bytes');
    assert.deepEqual(partial.buffer, media.routes['/video.mp4'].body.subarray(10, 20));

    // ---- relay: HLS manifest rewriting (master -> media playlist -> key + segment) ----
    const hls = await request(`${env.base}/api/tv/relay`, { method: 'POST', cookie, body: { url: `${media.url}/master.m3u8` } });
    assert.equal(hls.status, 200);
    const master = await request(`${env.base}${hls.json.path}`, { cookie });
    assert.equal(master.status, 200);
    assert.match(master.headers.get('content-type'), /mpegurl/);
    const variantLine = master.text.split('\n').map((line) => line.trim()).find((line) => line && !line.startsWith('#'));
    assert.match(variantLine, /^\/r\/[a-f0-9]{24}$/, 'variant URI must be rewritten to a relay path');
    assert.ok(!master.text.includes('sub/playlist.m3u8'));

    const playlist = await request(`${env.base}${variantLine}`, { cookie });
    assert.equal(playlist.status, 200);
    assert.ok(!playlist.text.includes('key.bin'), 'key URI must be rewritten');
    assert.match(playlist.text, /#EXT-X-KEY:METHOD=AES-128,URI="\/r\/[a-f0-9]{24}"/);
    const segmentLine = playlist.text.split('\n').map((line) => line.trim()).find((line) => line && !line.startsWith('#'));
    assert.match(segmentLine, /^\/r\/[a-f0-9]{24}$/);
    const segment = await request(`${env.base}${segmentLine}`, { cookie });
    assert.equal(segment.status, 200);
    assert.equal(segment.headers.get('content-type'), 'video/mp2t');
    assert.deepEqual(segment.buffer, media.routes['/sub/seg0.ts'].body);
    const upstreamPaths = media.requests.map((entry) => entry.path);
    assert.ok(upstreamPaths.includes('/sub/playlist.m3u8'));
    assert.ok(upstreamPaths.includes('/sub/seg0.ts'));
    assert.equal((await request(`${env.base}${variantLine}`)).status, 401);

    // ---- progress saved to the fake Stremio account ----
    const putBefore = stremio.state.putCalls.length;
    const progress = await request(`${env.base}/api/tv/progress`, {
      method: 'POST',
      cookie,
      body: { item: { id: 'tt101', name: 'Test Movie 1', type: 'movie', poster: 'http://p/1.jpg' }, videoId: 'tt101', season: 0, episode: 0, positionMs: 60000, durationMs: 600000, finished: false },
    });
    assert.equal(progress.status, 200);
    assert.equal(progress.json.remoteError, null);
    assert.equal(progress.json.item.state.timeOffset, 60000);
    assert.equal(stremio.state.putCalls.length, putBefore + 1);
    const put = stremio.state.putCalls[stremio.state.putCalls.length - 1];
    assert.equal(put.collection, 'libraryItem');
    assert.equal(put.changes[0]._id, 'tt101');
    assert.equal(put.changes[0].state.duration, 600000);
    const remoteItem = stremio.state.library.find((item) => item._id === 'tt101');
    assert.ok(remoteItem, 'progress must reach the owner Stremio library');
    assert.equal(remoteItem.state.timeOffset, 60000);
    assert.equal(remoteItem.state.video_id, 'tt101');

    const homeAfter = await request(`${env.base}/api/tv/home`, { cookie });
    assert.equal(homeAfter.json.library.length, 2);
    assert.equal(homeAfter.json.library[0]._id, 'tt101');
    assert.equal(homeAfter.json.continueWatching.length, 2);
    assert.ok(homeAfter.json.continueWatching.some((item) => item._id === 'tt101'));

    const episodeDone = await request(`${env.base}/api/tv/progress`, {
      method: 'POST',
      cookie,
      body: { item: { id: 'tt200', name: 'Test Series Alpha', type: 'series' }, videoId: 'tt200:1:1', season: 1, episode: 1, positionMs: 595000, durationMs: 600000, finished: true },
    });
    assert.equal(episodeDone.json.remoteError, null);
    assert.equal(episodeDone.json.item.state.flaggedWatched, 1);
    assert.equal(episodeDone.json.item.state.timeOffset, 600000);
    assert.equal(episodeDone.json.item.state.season, 1);
    assert.equal(episodeDone.json.item.state.episode, 1);
    const remoteSeries = stremio.state.library.find((item) => item._id === 'tt200');
    assert.ok(remoteSeries);
    assert.equal(remoteSeries.state.video_id, 'tt200:1:1');
    assert.equal(remoteSeries.state.flaggedWatched, 1);
    assert.equal((await request(`${env.base}/api/tv/progress`, { method: 'POST', cookie, body: {} })).status, 400);

    // ---- remove from library propagates to Stremio ----
    const remove = await request(`${env.base}/api/tv/library/remove`, { method: 'POST', cookie, body: { id: 'tt900' } });
    assert.equal(remove.status, 200);
    assert.equal(remove.json.remoteError, null);
    assert.equal(stremio.state.library.find((item) => item._id === 'tt900').removed, true);
    assert.equal(stremio.state.library.find((item) => item._id === 'tt101').removed, false);
    const homeRemoved = await request(`${env.base}/api/tv/home`, { cookie });
    assert.ok(!homeRemoved.json.library.some((item) => item._id === 'tt900'));
    assert.ok(!homeRemoved.json.continueWatching.some((item) => item._id === 'tt900'));

    // ---- DLNA casting ----
    const tv = await createFakeTv();
    try {
      env.app.discovery.remember({
        ip: '127.0.0.1',
        udn: 'uuid:test-tv',
        name: 'Hisense Cast TV',
        vidaa: true,
        services: { avTransport: { serviceType: 'urn:schemas-upnp-org:service:AVTransport:1', controlURL: tv.controlURL } },
      });
      env.app.discovery.remember({ ip: '127.0.0.2', udn: 'uuid:no-dlna', name: 'Plain TV' });

      const tvList = await request(`${env.base}/api/tv/tvs`, { cookie });
      assert.equal(tvList.status, 200);
      assert.equal(tvList.json.tvs.length, 1);
      assert.equal(tvList.json.tvs[0].id, 'uuid:test-tv');
      assert.equal(tvList.json.tvs[0].name, 'Hisense Cast TV');
      assert.equal(tvList.json.tvs[0].vidaa, true);

      assert.equal((await request(`${env.base}/api/tv/cast`, { method: 'POST', cookie, body: { tvId: 'uuid:missing', stream: { url: `${media.url}/video.mp4` } } })).status, 404);
      assert.equal((await request(`${env.base}/api/tv/cast`, { method: 'POST', cookie, body: { tvId: 'uuid:test-tv', stream: { url: 'magnet:?xt=1' } } })).status, 400);

      const cast = await request(`${env.base}/api/tv/cast`, {
        method: 'POST',
        cookie,
        body: { tvId: 'uuid:test-tv', stream: { url: `${media.url}/video.mp4`, title: 'Cast Me <now>', headers: { 'X-From-Cast': 'yes' } } },
      });
      assert.equal(cast.status, 200, cast.text);
      assert.equal(cast.json.ok, true);
      assert.equal(cast.json.tv, 'Hisense Cast TV');
      assert.deepEqual(tv.calls.map((call) => call.action), ['SetAVTransportURI', 'Play']);
      const setUri = tv.calls[0];
      assert.equal(setUri.soapAction, '"urn:schemas-upnp-org:service:AVTransport:1#SetAVTransportURI"');
      assert.match(setUri.path, /\/upnp\/control\/AVTransport/);
      const metaMatch = /<CurrentURIMetaData>([\s\S]*?)<\/CurrentURIMetaData>/.exec(setUri.body);
      assert.ok(metaMatch, 'SOAP body must carry DIDL metadata');
      const didl = metaMatch[1]
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/&amp;/g, '&');
      assert.ok(didl.includes('<dc:title>Cast Me &lt;now&gt;</dc:title>'), 'DIDL title is XML-escaped');
      assert.ok(didl.includes('protocolInfo="http-get:*:video/mp4:*"'));
      assert.equal((didl.match(/<item /g) || []).length, 1);
      const uriMatch = /<CurrentURI>([^<]+)<\/CurrentURI>/.exec(setUri.body);
      assert.ok(uriMatch, 'SOAP body must carry the relay URL');
      const castUrl = new URL(uriMatch[1].replace(/&amp;/g, '&'));
      assert.match(castUrl.pathname, /^\/r\/[a-f0-9]{24}$/);
      assert.match(castUrl.search, /^\?k=[a-f0-9]{32}$/);

      // The TV's DLNA renderer fetches the relay URL without any browser cookie; the cast key authorizes it.
      const castFetch = await request(`${env.base}${castUrl.pathname}${castUrl.search}`);
      assert.equal(castFetch.status, 200);
      assert.deepEqual(castFetch.buffer, media.routes['/video.mp4'].body);
      assert.equal(media.requests[media.requests.length - 1].headers['x-from-cast'], 'yes');
      assert.equal((await request(`${env.base}${castUrl.pathname}?k=${'0'.repeat(32)}`)).status, 401);
      assert.equal((await request(`${env.base}${castUrl.pathname}`)).status, 401);

      // Cast HLS uses the same key for every child relay session.
      const castHls = await request(`${env.base}/api/tv/cast`, {
        method: 'POST',
        cookie,
        body: { tvId: 'uuid:test-tv', stream: { url: `${media.url}/master.m3u8`, title: 'HLS Cast' } },
      });
      assert.equal(castHls.status, 200);
      const hlsUri = /<CurrentURI>([^<]+)<\/CurrentURI>/.exec(tv.calls[tv.calls.length - 2].body)[1];
      const hlsUrl = new URL(hlsUri);
      const castMaster = await request(`${env.base}${hlsUrl.pathname}${hlsUrl.search}`);
      assert.equal(castMaster.status, 200);
      const childLine = castMaster.text.split('\n').map((line) => line.trim()).find((line) => line && !line.startsWith('#'));
      assert.match(childLine, /^\/r\/[a-f0-9]{24}\?k=[a-f0-9]{32}$/);
      assert.equal((await request(`${env.base}${childLine}`)).status, 200);

      const control = await request(`${env.base}/api/tv/cast/control`, { method: 'POST', cookie, body: { tvId: 'uuid:test-tv', action: 'Pause' } });
      assert.equal(control.status, 200);
      assert.equal(tv.calls[tv.calls.length - 1].action, 'Pause');
      const stop = await request(`${env.base}/api/tv/cast/control`, { method: 'POST', cookie, body: { tvId: 'uuid:test-tv', action: 'Stop' } });
      assert.equal(stop.status, 200);
      assert.equal(tv.calls[tv.calls.length - 1].action, 'Stop');
      assert.equal((await request(`${env.base}/api/tv/cast/control`, { method: 'POST', cookie, body: { tvId: 'uuid:test-tv', action: 'Delete' } })).status, 502);
      assert.equal((await request(`${env.base}/api/tv/cast/control`, { method: 'POST', cookie, body: { tvId: 'uuid:missing', action: 'Stop' } })).status, 404);
    } finally {
      await tv.close();
    }

    // ---- add-on management ----
    const duplicate = await request(`${env.base}/api/admin/addons`, { method: 'POST', body: { url: addonUrl } });
    assert.equal(duplicate.status, 409);
    const badAddon = await request(`${env.base}/api/admin/addons`, { method: 'POST', body: { url: 'http://127.0.0.1:1/manifest.json' } });
    assert.equal(badAddon.status, 400);

    const removed = await request(`${env.base}/api/admin/addons/remove`, { method: 'POST', body: { transportUrl: addonUrl } });
    assert.equal(removed.status, 200);
    assert.equal(removed.json.addons.length, 0);
    const browseEmpty = await request(`${env.base}/api/tv/browse`, { cookie });
    assert.deepEqual(browseEmpty.json.catalogs, []);
    const homeEmpty = await request(`${env.base}/api/tv/home`, { cookie });
    assert.deepEqual(homeEmpty.json.rows, []);

    const reAdded = await request(`${env.base}/api/admin/addons`, { method: 'POST', body: { url: addon.manifestUrl } });
    assert.equal(reAdded.status, 200);
    assert.equal(reAdded.json.addons.length, 1);
    assert.equal(reAdded.json.addon.official, false);
    const browseBack = await request(`${env.base}/api/tv/browse`, { cookie });
    assert.equal(browseBack.json.catalogs.length, 2);

    // ---- sync ----
    const sync = await request(`${env.base}/api/admin/sync`, { method: 'POST' });
    assert.equal(sync.status, 200);
    assert.deepEqual(sync.json.warnings, []);
    assert.equal(sync.json.status.addonsCount, 1);
    assert.equal(sync.json.status.libraryCount, 2, 'the removed title stays removed after syncing from Stremio');

    // ---- logout revokes TVs and clears the account ----
    const logout = await request(`${env.base}/api/admin/logout`, { method: 'POST' });
    assert.equal(logout.status, 200);
    assert.equal(logout.json.status.signedIn, false);
    assert.equal(logout.json.status.contentReady, false);
    assert.equal(logout.json.status.devices.length, 0);
    assert.equal(stremio.state.logoutCalls, 1);
    assert.equal((await request(`${env.base}/api/tv/session`, { cookie })).status, 401);
  } finally {
    await env.close();
    await stremio.close();
    await addon.close();
    await media.close();
  }
});
