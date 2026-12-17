(() => {
  const $ = (selector) => document.querySelector(selector);

  function el(tag, attrs = {}, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs || {})) {
      if (value === null || value === undefined || value === false) continue;
      if (key === 'class') node.className = value;
      else if (key === 'text') node.textContent = value;
      else if (key === 'html') node.innerHTML = value;
      else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2), value);
      else node.setAttribute(key, value === true ? '' : String(value));
    }
    for (const child of children.flat(4)) {
      if (child === null || child === undefined || child === false) continue;
      node.append(child.nodeType ? child : document.createTextNode(String(child)));
    }
    return node;
  }

  const ICON_TV =
    '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="4" width="20" height="13" rx="2.5"/><path d="M8 21h8M12 17v4"/></svg>';
  const ICON_DEVICE =
    '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="5" y="2.5" width="14" height="19" rx="2.5"/><path d="M11 18.5h2"/></svg>';

  const state = {
    status: null,
    addons: null,
    addonsPromise: null,
    tvs: [],
    tvLoaded: false,
    pairingLocalExpiry: 0,
    refreshingPairing: false,
    lastQrUrl: null,
  };

  async function api(path, opts = {}) {
    const init = { method: opts.method || 'GET', headers: {} };
    if (opts.body !== undefined) {
      init.headers['content-type'] = 'application/json';
      init.body = JSON.stringify(opts.body);
    }
    let res;
    try {
      res = await fetch(path, init);
    } catch {
      throw new Error('Cannot reach the VidBridge server. Is it still running?');
    }
    let data = null;
    try {
      data = await res.json();
    } catch {}
    if (!res.ok) throw new Error((data && data.error) || `Request failed (HTTP ${res.status})`);
    return data || {};
  }

  function toast(message, kind = '') {
    const stack = $('#toast-stack');
    const node = el('div', { class: `toast ${kind}`, text: message });
    stack.append(node);
    setTimeout(() => {
      node.style.opacity = '0';
      node.style.transition = 'opacity .25s ease';
      setTimeout(() => node.remove(), 300);
    }, 4600);
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      toast(`Copied ${text}`, 'success');
    } catch {
      const area = document.createElement('textarea');
      area.value = text;
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.append(area);
      area.select();
      try {
        document.execCommand('copy');
        toast(`Copied ${text}`, 'success');
      } catch {
        toast('Copy failed — select the address manually.', 'error');
      }
      area.remove();
    }
  }

  function ago(iso) {
    if (!iso) return 'never';
    const ms = Date.now() - Date.parse(iso);
    if (!Number.isFinite(ms)) return 'unknown';
    if (ms < 45000) return 'just now';
    const mins = Math.round(ms / 60000);
    if (mins < 60) return `${mins} min ago`;
    const hours = Math.round(mins / 60);
    if (hours < 48) return `${hours} h ago`;
    return `${Math.round(hours / 24)} d ago`;
  }

  function pairingLocalExpiry(pairing, serverNow) {
    const remain = Math.max(0, Number(pairing?.expiresAt || 0) - Number(serverNow || Date.now()));
    return Date.now() + remain;
  }

  function setStatus(status) {
    state.status = status;
    state.pairingLocalExpiry = pairingLocalExpiry(status.pairing, status.serverNow);
    render();
  }

  async function loadStatus() {
    const status = await api('/api/admin/status');
    setStatus(status);
    return status;
  }

  async function loadAddons() {
    if (state.addonsPromise) return state.addonsPromise;
    state.addonsPromise = (async () => {
      try {
        const data = await api('/api/admin/addons');
        state.addons = data.addons;
        renderAddons();
      } catch (err) {
        toast(err.message, 'error');
      } finally {
        state.addonsPromise = null;
      }
    })();
    return state.addonsPromise;
  }

  async function refreshTvs() {
    try {
      const data = await api('/api/admin/tvs');
      state.tvs = data.tvs || [];
      state.tvLoaded = true;
      if (state.status) {
        state.status.devices = data.devices || state.status.devices;
      }
      renderTvs();
      renderDevices();
    } catch {}
  }

  function render() {
    const status = state.status;
    if (!status) return;
    $('#auth-view').classList.toggle('hidden', !!status.contentReady);
    $('#dash-view').classList.toggle('hidden', !status.contentReady);

    const top = $('#top-status');
    top.replaceChildren();
    if (status.demo) top.append(el('span', { class: 'badge warn', text: 'Demo mode' }));
    if (status.signedIn && !status.demo) top.append(el('span', { class: 'badge good', text: 'Stremio connected' }));
    top.append(el('span', { class: 'badge', text: `v${status.version}` }));

    if (!status.contentReady) return;
    renderAccount();
    renderAccess();
    renderDevices();
    renderTvs();
    if (state.addons === null) loadAddons();
    if (!state.tvLoaded) refreshTvs();
  }

  function renderAccount() {
    const status = state.status;
    const card = $('#account-card');
    card.replaceChildren();
    card.append(
      el(
        'div',
        { class: 'card-head' },
        el('div', {}, el('div', { class: 'eyebrow', text: 'Account' }), el('h2', { text: status.demo ? 'Demo mode' : 'Stremio account' })),
        el('span', { class: `badge ${status.demo ? 'warn' : 'good'}`, text: status.demo ? 'Demo' : 'Connected' }),
      ),
    );
    if (status.demo) {
      card.append(
        el('div', { class: 'account-email', text: 'Sample library active' }),
        el('div', { class: 'account-name', text: 'Public demo videos are served to your TVs instead of a Stremio account.' }),
        el('div', { class: 'demo-banner', text: 'Nothing is synced or written to Stremio while Demo mode is on. Playback progress is kept locally for the demo.' }),
      );
    } else {
      card.append(
        el('div', { class: 'account-email', text: (status.user && status.user.email) || 'Stremio account' }),
        status.user && status.user.name ? el('div', { class: 'account-name', text: status.user.name }) : null,
      );
    }
    card.append(
      el(
        'div',
        { class: 'stat-row' },
        el('div', { class: 'stat' }, el('div', { class: 'stat-value', text: String(status.libraryCount) }), el('div', { class: 'stat-label', text: 'Library titles' })),
        el('div', { class: 'stat' }, el('div', { class: 'stat-value', text: String(status.addonsCount) }), el('div', { class: 'stat-label', text: 'Add-ons' })),
      ),
    );
    card.append(
      el(
        'div',
        { class: 'meta-line' },
        status.demo ? 'Demo content: 5 sample titles' : `Add-ons synced ${ago(status.addonsUpdatedAt)} · Library synced ${ago(status.libraryUpdatedAt)}`,
        status.libraryError ? el('div', { text: `Last Stremio write failed: ${status.libraryError}` }) : null,
      ),
    );
    const buttons = [];
    if (!status.demo) {
      const syncBtn = el('button', { class: 'btn sm', type: 'button', text: 'Sync now' });
      syncBtn.addEventListener('click', () => onSync(syncBtn));
      buttons.push(syncBtn);
    }
    const logoutBtn = el('button', { class: 'btn ghost sm danger', type: 'button', text: status.demo ? 'Exit demo' : 'Sign out' });
    logoutBtn.addEventListener('click', () => onLogout(status.demo));
    buttons.push(logoutBtn);
    card.append(el('div', { class: 'btn-row' }, buttons));
  }

  function renderAccess() {
    const status = state.status;
    const pairing = status.pairing || {};
    const codeEl = $('#pair-code');
    if (codeEl) codeEl.textContent = pairing.code || '------';

    const urls = (status.urls && status.urls.tvUrls) || [];
    const box = $('#tv-urls');
    box.replaceChildren();
    if (!urls.length) {
      box.append(
        el('div', {
          class: 'list-empty',
          text: 'No Wi-Fi/LAN address was detected on this PC. Connect the PC to the same router as your TV, then restart VidBridge.',
        }),
      );
    } else {
      urls.forEach((url) => {
        const copy = el('button', { class: 'btn sm ghost', type: 'button', text: 'Copy' });
        copy.addEventListener('click', () => copyText(url));
        box.append(
          el('div', { class: 'url-row' }, el('code', { text: url }), copy),
        );
      });
    }

    const toggle = $('#auto-pair-toggle');
    toggle.checked = !!(status.settings && status.settings.autoPair);
    toggle.onchange = async () => {
      const desired = toggle.checked;
      try {
        const data = await api('/api/admin/settings', { method: 'POST', body: { autoPair: desired } });
        state.status = data.status;
        toast(desired ? 'Auto-pair enabled for discovered TVs.' : 'Auto-pair disabled. TVs will need the pairing code.', 'success');
      } catch (err) {
        toggle.checked = !desired;
        toast(err.message, 'error');
      }
    };

    const qrUrl = urls[0] || (status.urls && status.urls.localTvUrl) || '';
    const qrBox = $('#qr-box');
    if (qrUrl && state.lastQrUrl !== qrUrl) {
      try {
        const qr = window.qrcode(0, 'M');
        qr.addData(qrUrl);
        qr.make();
        qrBox.innerHTML = qr.createSvgTag({ cellSize: 4, margin: 2 });
        state.lastQrUrl = qrUrl;
      } catch {
        qrBox.textContent = 'QR unavailable';
      }
    }
    tickPairing();
  }

  function tickPairing() {
    const elx = $('#pair-expiry');
    if (!elx || !state.status) return;
    const remain = state.pairingLocalExpiry - Date.now();
    if (remain <= 0) {
      elx.textContent = 'Refreshing code…';
      if (!state.refreshingPairing) {
        state.refreshingPairing = true;
        setTimeout(async () => {
          try {
            await loadStatus();
          } catch {}
          state.refreshingPairing = false;
        }, 900);
      }
      return;
    }
    const mins = Math.floor(remain / 60000);
    const secs = Math.floor((remain % 60000) / 1000);
    elx.textContent = `Expires in ${mins}:${String(secs).padStart(2, '0')} · refreshes automatically`;
  }

  function renderDevices() {
    const status = state.status;
    const box = $('#device-list');
    if (!status) return;
    const devices = status.devices || [];
    box.replaceChildren();
    $('#revoke-all-btn').disabled = devices.length === 0;
    if (!devices.length) {
      box.append(el('div', { class: 'list-empty', text: 'No screens paired yet. Open the TV portal address on your TV (or scan the QR code) to pair one.' }));
      return;
    }
    for (const device of devices) {
      const revoke = el('button', { class: 'btn ghost sm danger', type: 'button', text: 'Revoke' });
      revoke.addEventListener('click', async () => {
        if (!window.confirm(`Revoke "${device.name}"? It will need the pairing code to reconnect.`)) return;
        revoke.disabled = true;
        try {
          const data = await api('/api/admin/devices/revoke', { method: 'POST', body: { id: device.id } });
          state.status = data.status;
          toast('Device revoked.', 'success');
          renderDevices();
          renderTvs();
          renderAccount();
        } catch (err) {
          revoke.disabled = false;
          toast(err.message, 'error');
        }
      });
      box.append(
        el(
          'div',
          { class: 'device-item' },
          el('div', { class: 'tv-icon', html: ICON_DEVICE }),
          el(
            'div',
            { class: 'device-main' },
            el('div', { class: 'device-title' }, device.name, device.autoPaired ? el('span', { class: 'badge accent', text: 'Auto-paired' }) : null),
            el('div', { class: 'device-sub', text: `${device.ip || 'unknown IP'} · paired ${ago(device.createdAt)} · last seen ${ago(device.lastSeenAt)}` }),
          ),
          revoke,
        ),
      );
    }
  }

  function renderTvs() {
    const status = state.status;
    if (!status || !status.contentReady) return;
    const box = $('#tv-list');
    const tvs = state.tvs || [];
    box.replaceChildren();
    if (!tvs.length) {
      box.append(
        el('div', {
          class: 'list-empty',
          text: 'No TVs discovered yet. Make sure the TV is switched on and on the same Wi-Fi/LAN as this PC, then press "Scan now". If your router blocks multicast discovery, try "Deep scan". You can still open the TV portal address directly in the TV browser.',
        }),
      );
      return;
    }
    for (const tv of tvs) {
      const badges = [];
      if (tv.vidaa) badges.push(el('span', { class: 'badge good', text: 'VIDAA' }));
      if (tv.castable) badges.push(el('span', { class: 'badge accent', text: 'DLNA cast' }));
      if (tv.port36669 && !tv.vidaa) badges.push(el('span', { class: 'badge accent', text: 'Port 36669' }));
      if (tv.paired) badges.push(el('span', { class: 'badge good', text: 'Paired' }));
      const subParts = [tv.manufacturer, tv.model, tv.ip].filter(Boolean);
      subParts.push(`seen ${ago(new Date(tv.lastSeen).toISOString())}`);
      if (tv.source === 'probe') subParts.push('found by port scan');
      box.append(
        el(
          'div',
          { class: `tv-item ${tv.vidaa ? 'is-vidaa' : ''}` },
          el('div', { class: 'tv-icon', html: ICON_TV }),
          el(
            'div',
            { class: 'tv-main' },
            el('div', { class: 'tv-title' }, tv.name || `TV at ${tv.ip}`, badges),
            el('div', { class: 'tv-sub', text: subParts.join(' · ') }),
          ),
          el('div', { class: 'tv-side' }, el('span', { class: 'badge', text: tv.castable ? 'Cast ready' : 'Portal only' })),
        ),
      );
    }
  }

  async function onSync(button) {
    if (button.disabled) return;
    button.disabled = true;
    const label = button.textContent;
    button.textContent = 'Syncing…';
    try {
      const data = await api('/api/admin/sync', { method: 'POST' });
      state.status = data.status;
      state.pairingLocalExpiry = pairingLocalExpiry(data.status.pairing, data.status.serverNow);
      render();
      state.addons = null;
      await loadAddons();
      if (data.warnings && data.warnings.length) data.warnings.forEach((warning) => toast(warning, 'error'));
      else toast('Add-ons and library are up to date.', 'success');
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      button.disabled = false;
      button.textContent = label;
    }
  }

  async function onLogout(isDemo) {
    const message = isDemo ? 'Exit Demo mode?' : 'Sign out of Stremio on this PC? All paired TVs will be unpaired.';
    if (!window.confirm(message)) return;
    try {
      const data = await api('/api/admin/logout', { method: 'POST' });
      state.addons = null;
      state.tvs = [];
      state.tvLoaded = false;
      state.lastQrUrl = null;
      setStatus(data.status);
      $('#login-password').value = '';
      toast(isDemo ? 'Demo mode turned off.' : 'Signed out. Paired TVs were removed.', 'success');
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  function renderAddons() {
    const box = $('#addon-list');
    if (!box) return;
    box.replaceChildren();
    const addons = state.addons;
    if (addons === null) {
      box.append(el('div', { class: 'list-empty', text: 'Loading add-ons…' }));
      return;
    }
    if (!addons.length) {
      const text =
        state.status && state.status.demo
          ? 'Add-ons are not used in Demo mode. Exit demo and sign in to load your Stremio collection.'
          : 'No add-ons installed yet. Press "Sync from account" to pull your Stremio collection, or add one by URL below.';
      box.append(el('div', { class: 'list-empty', text }));
      return;
    }
    for (const addon of addons) {
      const initial = el('div', { class: 'addon-logo', text: (addon.name || '?').slice(0, 1).toUpperCase() });
      if (addon.logo) {
        const img = el('img', { src: addon.logo, alt: '', loading: 'lazy', referrerpolicy: 'no-referrer' });
        img.addEventListener('error', () => img.remove());
        initial.replaceChildren(img);
      }
      const remove = el('button', { class: 'btn ghost sm danger addon-remove', type: 'button', text: 'Remove' });
      remove.addEventListener('click', async () => {
        if (!window.confirm(`Remove add-on "${addon.name}"?`)) return;
        remove.disabled = true;
        try {
          const data = await api('/api/admin/addons/remove', { method: 'POST', body: { transportUrl: addon.transportUrl } });
          state.addons = data.addons;
          renderAddons();
          await loadStatus();
          toast(`Removed ${addon.name}.`, 'success');
        } catch (err) {
          remove.disabled = false;
          toast(err.message, 'error');
        }
      });
      box.append(
        el(
          'div',
          { class: 'addon-item' },
          initial,
          el(
            'div',
            { class: 'addon-main' },
            el(
              'div',
              { class: 'addon-title' },
              addon.name,
              addon.version ? el('span', { class: 'addon-version', text: `v${addon.version}` }) : null,
              addon.official ? el('span', { class: 'badge accent', text: 'Official' }) : null,
            ),
            addon.description ? el('div', { class: 'addon-desc', text: addon.description }) : null,
            el('div', { class: 'addon-url', text: addon.transportUrl }),
          ),
          remove,
        ),
      );
    }
  }

  async function onScan(deep) {
    const button = deep ? $('#deep-scan-btn') : $('#scan-btn');
    if (button.disabled) return;
    const label = button.textContent;
    button.disabled = true;
    button.textContent = deep ? 'Deep scanning…' : 'Scanning…';
    try {
      const data = await api(deep ? '/api/admin/tvs/deep-scan' : '/api/admin/tvs/scan', { method: 'POST' });
      state.tvs = data.tvs || [];
      state.tvLoaded = true;
      renderTvs();
      if (deep) {
        if (data.found && data.found.length) toast(`Deep scan found ${data.found.length} device(s) with port 36669 open.`, 'success');
        else toast('Deep scan finished — no devices answered on port 36669.', '');
      } else {
        toast(data.tvs && data.tvs.length ? `Scan finished: ${data.tvs.length} device(s) on the network.` : 'Scan finished: no TVs answered. Try Deep scan.', data.tvs && data.tvs.length ? 'success' : '');
      }
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      button.disabled = false;
      button.textContent = label;
    }
  }

  function wire() {
    $('#login-form').addEventListener('submit', async (event) => {
      event.preventDefault();
      const errorBox = $('#login-error');
      const button = $('#login-btn');
      errorBox.classList.add('hidden');
      const email = $('#login-email').value.trim();
      const password = $('#login-password').value;
      if (!email || !email.includes('@')) {
        errorBox.textContent = 'Enter the email address of your Stremio account.';
        errorBox.classList.remove('hidden');
        return;
      }
      if (!password) {
        errorBox.textContent = 'Enter your Stremio password.';
        errorBox.classList.remove('hidden');
        return;
      }
      button.disabled = true;
      const label = button.textContent;
      button.textContent = 'Signing in and syncing…';
      try {
        const data = await api('/api/admin/login', { method: 'POST', body: { email, password } });
        state.addons = null;
        state.tvLoaded = false;
        setStatus(data.status);
        await Promise.all([loadAddons(), refreshTvs()]);
        $('#login-password').value = '';
        if (data.warnings && data.warnings.length) data.warnings.forEach((warning) => toast(warning, 'error'));
        toast('Signed in. Stremio account synced.', 'success');
      } catch (err) {
        errorBox.textContent = err.message;
        errorBox.classList.remove('hidden');
      } finally {
        button.disabled = false;
        button.textContent = label;
      }
    });

    $('#demo-btn').addEventListener('click', async (event) => {
      const button = event.currentTarget;
      button.disabled = true;
      const label = button.textContent;
      button.textContent = 'Starting Demo mode…';
      try {
        const data = await api('/api/admin/demo', { method: 'POST', body: { enabled: true } });
        state.addons = null;
        state.tvLoaded = false;
        setStatus(data.status);
        await Promise.all([loadAddons(), refreshTvs()]);
        toast('Demo mode is on. Open the TV portal on your TV to try it.', 'success');
      } catch (err) {
        toast(err.message, 'error');
      } finally {
        button.disabled = false;
        button.textContent = label;
      }
    });

    $('#scan-btn').addEventListener('click', () => onScan(false));
    $('#deep-scan-btn').addEventListener('click', () => onScan(true));
    $('#sync-btn').addEventListener('click', (event) => onSync(event.currentTarget));
    $('#new-code-btn').addEventListener('click', async (event) => {
      const button = event.currentTarget;
      button.disabled = true;
      try {
        const data = await api('/api/admin/pair/new', { method: 'POST' });
        if (state.status) {
          state.status.pairing = data.pairing;
          state.pairingLocalExpiry = pairingLocalExpiry(data.pairing, Date.now());
          renderAccess();
        }
        toast('New pairing code generated.', 'success');
      } catch (err) {
        toast(err.message, 'error');
      } finally {
        button.disabled = false;
      }
    });
    $('#revoke-all-btn').addEventListener('click', async () => {
      if (!window.confirm('Unpair all screens? They will need the pairing code to reconnect.')) return;
      try {
        const data = await api('/api/admin/devices/revoke-all', { method: 'POST' });
        state.status = data.status;
        renderDevices();
        renderTvs();
        toast('All screens unpaired.', 'success');
      } catch (err) {
        toast(err.message, 'error');
      }
    });
    $('#addon-form').addEventListener('submit', async (event) => {
      event.preventDefault();
      const input = $('#addon-url');
      const button = $('#addon-add-btn');
      const url = input.value.trim();
      if (!url) {
        toast('Enter the add-on manifest URL first.', 'error');
        input.focus();
        return;
      }
      button.disabled = true;
      const label = button.textContent;
      button.textContent = 'Checking add-on…';
      try {
        const data = await api('/api/admin/addons', { method: 'POST', body: { url } });
        state.addons = data.addons;
        input.value = '';
        renderAddons();
        await loadStatus();
        toast(`Added ${data.addon.name}.`, 'success');
      } catch (err) {
        toast(err.message, 'error');
      } finally {
        button.disabled = false;
        button.textContent = label;
      }
    });
  }

  async function boot() {
    wire();
    try {
      await loadStatus();
    } catch (err) {
      toast(err.message, 'error');
    }
    setInterval(() => {
      if (!document.hidden && state.status && state.status.contentReady) refreshTvs();
    }, 5000);
    setInterval(() => {
      if (!document.hidden) loadStatus().catch(() => {});
    }, 30000);
    setInterval(tickPairing, 1000);
  }

  boot();
})();
