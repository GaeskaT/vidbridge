# VidBridge

Run VidBridge on any PC on your home network and it turns that PC into a small server for your VIDAA TVs. Sign in once with the owner's Stremio account on the PC; every TV on the same Wi-Fi/LAN can then open the TV portal in its browser, pair once (automatic for discovered TVs, or with a 6-digit code), and browse and play the same catalogs, library and Continue Watching with a remote-friendly 10-foot interface.

No account password is stored, no Stremio credentials are typed on the TV, and nothing is installed on the TV.

## What you need

- A PC (Windows, macOS or Linux) with **Node.js 20 or newer** and an internet connection.
- A Stremio account (the owner's). You can also try everything in **Demo mode** without an account.
- A VIDAA TV (Hisense, Toshiba, Sharp, etc.) on the same router as the PC, with its built-in/web browser.

There are no npm dependencies to install: the backend uses only Node's built-ins and the two browser libraries (hls.js, qrcode-generator) are vendored under `public/assets/vendor/`.

## Quick start

**Windows:** double-click the **VidBridge** shortcut on the Desktop, or `start.cmd` in this folder. Either one starts the server in a console window and opens `http://localhost:8099/` in your default browser once it is listening. Keep the console window open while TVs are connected; close it (or press `Ctrl+C`) to stop the server.

**macOS / Linux:**

```sh
./start.sh
```

**Or directly:**

```sh
node server.js
```

The server listens on port `8099` (override with `PORT` or `VIDBRIDGE_PORT`). It prints the dashboard URL and the TV portal URL for every network interface, for example:

```
VidBridge is running.
  Dashboard (this PC only):  http://localhost:8099/
  TV portal:                 http://192.168.1.20:8099/tv
```

### Desktop launch icon

The Desktop shortcut `VidBridge.lnk` targets `start.cmd` in this folder (working directory = project folder) and uses `assets/vidbridge.ico` as its icon. The icon is derived from the app's brand mark: `assets/vidbridge.svg` is the vector source, `assets/vidbridge.png` is a 256 px render, and `assets/vidbridge.ico` holds 16, 24, 32, 48, 64, 128 and 256 px sizes.

`VIDBRIDGE_OPEN=1` (set by `start.cmd`) makes `server.js` open the dashboard in the default browser after the port is bound. Running `node server.js` directly or `./start.sh` does not open a browser; browse to the printed URL yourself.

If you move the project folder, recreate the shortcut (or delete the old one and run this in PowerShell from the project folder):

```powershell
$ws = New-Object -ComObject WScript.Shell
$sc = $ws.CreateShortcut((Join-Path ([Environment]::GetFolderPath('Desktop')) 'VidBridge.lnk'))
$sc.TargetPath = (Join-Path $PWD 'start.cmd')
$sc.WorkingDirectory = $PWD.Path
$sc.IconLocation = (Join-Path $PWD 'assets\vidbridge.ico') + ',0'
$sc.Description = 'VidBridge - Stremio hub for VIDAA TVs'
$sc.Save()
```

## Step 1 - connect the owner's Stremio account (on the PC)

1. Open `http://localhost:8099/` on the PC. (The dashboard and all `/api/admin/*` endpoints only respond to loopback addresses; other devices get a 403.)
2. Sign in with the Stremio account email and password. VidBridge calls the official Stremio API (`login`), receives an `authKey`, then pulls the account's add-on collection (`addonCollectionGet`) and library (`datastoreGet` on `libraryItem`). The password is used once for sign-in and never stored; the `authKey` is kept in the local config file.
3. On the dashboard you can:
   - see and manage add-ons (add by URL or remove; official Stremio add-ons from the account are marked),
   - press **Sync** to re-pull add-ons and library,
   - scan for TVs on the LAN (SSDP) or run a deep scan (TCP 36669 sweep of the local /24),
   - see paired TVs and revoke them, toggle auto-pair, and copy the TV portal URL or scan its QR code.

New users automatically receive the account's add-ons from Stremio, including Cinemeta and any stream add-ons installed in Stremio. Add-ons added or removed here stay local to VidBridge.

No account handy? Click **Try Demo mode** on the dashboard. Demo mode serves public sample videos (Big Buck Bunny, Sintel, Elephants Dream, Tears of Steel) through the same portal and relay, with local progress tracking.

## Step 2 - put the portal on the TV

Open the TV portal URL shown on the dashboard (for example `http://192.168.1.20:8099/tv`) in the TV's browser. A QR code on the dashboard encodes the same URL for phones/QR-capable remotes.

- **Auto-pair:** if the TV was discovered by a scan just before it opens `/tv`, and auto-pair is enabled, it is paired immediately with no typing. The portal HTML is served directly in the same response (no 3xx redirect), because some TV browsers drop cookies set on redirects.
- **Code pairing:** otherwise the TV shows a pairing page. Type the 6-digit code shown on the PC dashboard (it rotates after every successful pairing and expires after 10 minutes). The pair page also polls for auto-pair in the background when the code box is empty.

TV browser compatibility: both TV pages are built for the old Chromium builds inside VIDAA / Hisense TVs (Odin Chromium 74+ on VIDAA 4/5/6). The pairing page is fully self-contained (inline CSS and an ES5-only script, no external stylesheets or scripts, no CSS variables/grid/flex-gap/aspect-ratio), so it renders even when a TV browser chokes on modern CSS. The portal (`tv.html` + `tv.js` + `tv.css`) avoids post-ES2019 syntax and newer DOM APIs (no `??`, `?.`, `replaceChildren`, `inset` or `aspect-ratio`) and includes padding-box fallbacks for poster art on Chromium older than 88.

Paired TVs get an HttpOnly cookie (`vb_device`, 1 year). Each TV appears in the dashboard's Paired TVs card and can be revoked at any time. Revoking a device also blocks auto-pair for that TV's IP so it cannot silently pair itself again; pairing manually with the code lifts the block.

### Using the TV portal

The portal is designed for a 10-foot screen and a remote / keyboard / gamepad:

- **D-pad / arrow keys** move focus spatially; **Enter / OK** activates the focused button; **Back / Escape / Backspace** goes back (detail -> previous list -> Home).
- **Search** opens an on-screen search field; type with the TV keyboard (or any USB keyboard) and press Enter/Search.
- **Home / Library** show Continue Watching (from the synced Stremio library), saved titles and catalog rows.
- **Browse** lists every catalog exposed by the account's add-ons, with type, catalog and genre filters plus "Load more" paging.
- **Detail** shows artwork, metadata, episode picker for series (with per-episode progress) and the Sources list from the account's stream add-ons.
- **Play** relays the stream through the PC: direct MP4 files stream with Range requests, HLS (`.m3u8`) manifests are rewritten so every variant, key and segment is fetched through the PC as well. Custom add-on request headers (for example `Referer`) are honored; browser cookies are never forwarded.
- Playback controls: Left/Right seek +/-10 s, Space/Enter play-pause, Up/Down volume, Back closes. Progress is reported every ~15 s, on pause, on finish and on leaving the player, and is written back to the owner's Stremio library (`datastorePut` on `libraryItem`) so other Stremio apps see the same Continue Watching. Demo mode stores progress locally only.
- **Cast to TV** (DLNA): when a TV on the LAN advertises UPnP AVTransport, rows in the Sources list get a "Cast to ..." button. The PC starts a protected relay session (128-bit cast key in the URL) and sends `SetAVTransportURI` + `Play` to the TV, so the TV pulls the stream from the PC without needing the portal open. A "Casting to ..." chip in the portal header stops it (`Stop`). The first cast-capable TV found is used, VIDAA-branded TVs first. HLS casting rewrites child playlists with the same key.

## Security and privacy notes

- Dashboard (`/`) and `/api/admin/*` are restricted to loopback (`127.0.0.1` / `::1`).
- TV endpoints require a paired device token (stored hashed, SHA-256). The pairing-code endpoint rate-limits wrong guesses (10 per 5 minutes per IP); empty-code auto-pair polls never count as failures.
- Relay sessions are random IDs; browser relays require the device cookie, cast relays require the session's cast key. Upstream request headers are sanitized (hop-by-hop headers, `host`, `cookie`, `accept-encoding` etc. are dropped, CR/LF stripped).
- Add-on supplied text (stream names/titles/descriptions) is rendered as plain text, never as HTML.
- The config file (`~/.vidbridge/config.json`, override with `VIDBRIDGE_DATA_DIR`) is written with mode 0600 and stores the Stremio `authKey`, cached add-on manifests/library, paired-device hashes, and settings. Delete the folder to reset everything.
- This app does not implement or bypass VIDAA's MQTT (port 36669) authentication; that port is only probed as a discovery hint. Everything runs through the TV's browser and standard DLNA.

## How it works

```
src/server entry         server.js
src/util.js              IP helpers, tokens, safe compare, XML escaping
src/store.js             atomic JSON config store (0600)
src/stremio.js           Stremio API client (login, addonCollectionGet, datastoreGet/Put, logout)
src/account.js           login / sync / logout orchestration
src/addons.js            Stremio add-on protocol (manifest, catalog, meta, stream) + ContentService
src/library.js           local library cache + progress state written back to Stremio
src/demo.js              built-in demo catalog, meta and stream provider
src/devices.js           pairing codes, device tokens, auto-pair block list
src/discovery.js         SSDP discovery, UPnP description parsing, TCP 36669 probe + deep scan
src/dlna.js              UPnP AVTransport SOAP casting (SetAVTransportURI, Play, Pause, Stop)
src/relay.js             stream relay with Range passthrough and HLS manifest rewriting
src/app.js               HTTP server, admin API (loopback), TV API (device cookie), static files
public/                  dashboard (index.html), TV portal (tv.html, pair.html) and assets
assets/                  desktop app icon (vidbridge.svg source, vidbridge.png, vidbridge.ico)
test/                    node:test suite with fake Stremio, add-on, media, HLS and DLNA servers
```

The Stremio add-on protocol used is the standard one: descriptor `transportUrl` points at `.../manifest.json`; requests are `{base}/{resource}/{type}/{id}[/{extras}].json`, e.g. `/catalog/movie/top/search=matrix&skip=20.json`, `/meta/series/tt0944947.json`, `/stream/movie/tt0133093.json`. Stream entries with an `http(s)` `url` are playable directly; torrent-only entries (infoHash without a direct URL) are listed as unavailable - VidBridge does not run a torrent client, so use a debrid/streaming-server add-on if you want those on the TV.

## Windows firewall

The first time `node server.js` listens on the LAN, Windows Defender Firewall may ask for permission. Allow it on **Private networks** so TVs can reach port 8099. If you missed the prompt, allow Node.js (or TCP 8099 inbound) for private networks in Windows Firewall settings.

If the TV says the site cannot be reached / took too long (or shows a blank screen), check that an allow rule actually exists: Windows often suppresses its prompt when the Wi-Fi network is marked **Public** and then silently drops inbound connections. Create a rule scoped to the local subnet only (Administrator terminal):

```
netsh advfirewall firewall add rule name="VidBridge-TCP-8099" dir=in action=allow protocol=TCP localport=8099 remoteip=localsubnet profile=any
```

Only devices on the same subnet can reach port 8099; nothing is exposed to the internet.

## Troubleshooting

- **TV cannot open the portal URL** - make sure the TV and PC are on the same router/network and firewall allows inbound TCP 8099. The PC's IP is on the dashboard; some routers isolate Wi-Fi clients from each other ("AP isolation").
- **TV not discovered** - press Scan, then Deep scan. Auto-pair needs a fresh discovery (within 10 minutes) of the TV's IP.
- **Blank / white TV screen instead of the pairing page** - if the TV says the site cannot be reached / took too long (or shows a plain white page), the TV is not reaching the PC: check the URL (`http://<PC-IP>:8099/tv`, plain `http`, not `https`), and that a firewall allow rule exists (see Windows firewall above). The server console prints one `[tv]` line per request from another device - IP, method, path, status, which page was served, and the TV browser's User-Agent - so you can see whether the TV connected at all and which browser it runs. If the portal page loads but stays empty, wait 8 seconds: an ES5 watchdog shows a panel with the script error and the TV's User-Agent instead of a blank screen. The pair page is self-contained ES5, so pairing still works when the portal script cannot run (pre-Chromium-74 browsers, for example Chrome 47-class Hisense sets; open `whatismybrowser.com` on the TV to check its Chromium version).
- **A source says Unavailable** - it is torrent-only or not a direct HTTP(S) link. Install a stream add-on that returns direct links for your account.
- **A source fails to play** - the source may be offline, geo-blocked, DRM protected, or use a codec the TV browser cannot decode. Try another source.
- **Forgot paired TVs** - revoke them on the dashboard, or delete `~/.vidbridge/config.json` while the server is stopped.
- **Port already in use** - run with another port: `PORT=8100 node server.js` (PowerShell: `$env:PORT=8100; node server.js`).

## Tests

```sh
npm test
```

The suite uses Node's built-in test runner. It starts fake Stremio API, add-on, media/HLS and DLNA TV servers and covers: pairing gate, code pairing and rotation, rate limiting, auto-pair and revoke blocking, demo mode, account login/sync/logout against the fake Stremio API, catalog paging/search/genre, meta and stream aggregation, relay auth and header sanitizing, Range passthrough, HLS manifest rewriting, progress writes back to Stremio, library removal, DLNA casting (SOAP bodies, cast-key relay access, control commands), discovery parsing and relay helpers.

Beyond the automated suite, the app was exercised live in Chrome: the dashboard sign-in form (including the real Stremio API's "User not found" error for bad credentials, and a full sign-in against the fake Stremio server), demo mode, pair page with wrong and correct codes, TV portal D-pad navigation, movie and series detail, real MP4 and HLS playback relayed through the PC (with seeking, pause, volume and resume), Continue Watching with "Resume at ...", browse filters, search, library removal, the waiting-for-PC state with automatic recovery, device revocation, and DLNA cast/stop against a mock TV. The public Cinemeta add-on (catalogs, paging, search, meta with 128 episodes for a series) and all demo stream URLs were also checked against the live internet through the relay.

What has **not** been verified end-to-end in this environment: signing in with a real Stremio account (no credentials were available - the Stremio API client was exercised against a local fake implementing the documented request/response shapes, and the live API was only touched for the failed-login path), and playing/casting on physical VIDAA TV hardware (DLNA casting was tested against a mock AVTransport server, discovery parsing against unit fixtures; real SSDP discovery and a real TV's browser were not available here).
