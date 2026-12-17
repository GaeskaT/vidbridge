(() => {
  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

  // Some TV browsers parse ES6 but reject ES2018 object spread and ES2019
  // optional catch binding / Array.prototype.flat; keep this file to ES2017.
  function flattenChildren(list, out) {
    for (let i = 0; i < list.length; i += 1) {
      if (Array.isArray(list[i])) flattenChildren(list[i], out);
      else out.push(list[i]);
    }
    return out;
  }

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
    for (const child of flattenChildren(children, [])) {
      if (child === null || child === undefined || child === false) continue;
      node.append(child.nodeType ? child : document.createTextNode(String(child)));
    }
    return node;
  }

  // Element.replaceChildren is Chrome 86+; VIDAA TVs run Chromium 74.
  function setChildren(node, ...children) {
    while (node.firstChild) node.removeChild(node.firstChild);
    for (const child of flattenChildren(children, [])) {
      if (child === null || child === undefined || child === false) continue;
      node.appendChild(child.nodeType ? child : document.createTextNode(String(child)));
    }
    return node;
  }

  const FOCUSABLE = '[data-focusable]:not([disabled])';
  const VIEWS = ['notready', 'home', 'browse', 'search', 'library', 'detail'];

  const S = {
    session: null,
    ready: false,
    view: 'notready',
    home: null,
    homeStale: false,
    browse: null,
    search: { query: '', metas: null, loading: false, error: null, token: 0 },
    detail: null,
    returnView: 'home',
    castTvs: [],
    casting: null,
    player: null,
    focusTarget: null,
    virtualPointer: false,
  };

  // ---------- basic helpers ----------

  function htmlToText(value) {
    if (value === null || value === undefined) return '';
    const str = String(value);
    if (!str.includes('<') && !str.includes('&')) return str.trim();
    try {
      const doc = new DOMParser().parseFromString(str, 'text/html');
      return (doc.body.textContent || '').replace(/[ \t]+\n/g, '\n').trim();
    } catch (err) {
      return str.replace(/<[^>]*>/g, ' ').trim();
    }
  }

  function fmtTime(seconds) {
    let secs = Number(seconds);
    if (!Number.isFinite(secs) || secs < 0) secs = 0;
    secs = Math.floor(secs);
    const s = secs % 60;
    const m = Math.floor(secs / 60) % 60;
    const h = Math.floor(secs / 3600);
    if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
    return `${m}:${String(s).padStart(2, '0')}`;
  }

  function shorten(text, max) {
    const value = String(text || '');
    return value.length > max ? `${value.slice(0, Math.max(1, max - 1))}…` : value;
  }

  function typeLabel(type) {
    if (type === 'movie') return 'Movies';
    if (type === 'series') return 'Series';
    return String(type || '').charAt(0).toUpperCase() + String(type || '').slice(1);
  }

  function initialOf(name) {
    const value = String(name || '').trim();
    return value ? value.slice(0, 1).toUpperCase() : '?';
  }

  function reloadOnceForAuth() {
    // Old WebKit defaults fetch() credentials to "omit", so auth can keep failing even after
    // reload; avoid an endless refresh loop and surface the error instead.
    try {
      const last = Number(sessionStorage.getItem('vb_auth_reload_at') || 0);
      if (Date.now() - last < 15000) return;
      sessionStorage.setItem('vb_auth_reload_at', String(Date.now()));
    } catch (err) {}
    window.location.reload();
  }

  async function tvApi(path, opts = {}) {
    const init = { method: opts.method || 'GET', headers: {}, cache: 'no-store', credentials: 'same-origin' };
    if (opts.body !== undefined) {
      init.headers['content-type'] = 'application/json';
      init.body = JSON.stringify(opts.body);
    }
    let res;
    try {
      res = await fetch(path, init);
    } catch (err) {
      throw new Error('The host PC is not reachable. Check that it is still on and connected to the same network.');
    }
    let data = null;
    try {
      data = await res.json();
    } catch (err) {}
    if (res.status === 401) {
      reloadOnceForAuth();
      throw new Error('This screen is no longer paired.');
    }
    if (!res.ok) {
      const err = new Error((data && data.error) || `Request failed (HTTP ${res.status})`);
      err.code = data && data.code;
      err.status = res.status;
      throw err;
    }
    return data || {};
  }

  function toast(message, kind = '') {
    const stack = $('#toast-stack');
    if (!stack) return;
    const node = el('div', { class: `toast ${kind}`, text: message });
    stack.append(node);
    setTimeout(() => {
      node.style.opacity = '0';
      node.style.transition = 'opacity .3s ease';
      setTimeout(() => node.remove(), 320);
    }, 3600);
  }

  // ---------- focus / D-pad ----------

  function visibleFocusables(root = document) {
    return $$(FOCUSABLE, root).filter((node) => {
      if (node.offsetParent === null || node.closest('.hidden')) return false;
      return S.player ? !!node.closest('#player') : !node.closest('#player');
    });
  }

  // Manual scrolling: WebKit versions without scrollIntoView options treat an options object
  // as alignToTop=true, which jumps the focused card to the top of the page on every key press.
  function scrollToShow(target) {
    if (!target) return;
    const margin = 18;
    let rect = target.getBoundingClientRect();
    let node = target.parentElement;
    while (node && node !== document.body && node !== document.documentElement) {
      const canScrollX = node.scrollWidth > node.clientWidth + 1;
      const canScrollY = node.scrollHeight > node.clientHeight + 1;
      if (canScrollX || canScrollY) {
        const box = node.getBoundingClientRect();
        if (canScrollX) {
          if (rect.left < box.left + margin) node.scrollLeft -= box.left + margin - rect.left;
          else if (rect.right > box.right - margin) node.scrollLeft += rect.right - (box.right - margin);
        }
        if (canScrollY) {
          if (rect.top < box.top + margin) node.scrollTop -= box.top + margin - rect.top;
          else if (rect.bottom > box.bottom - margin) node.scrollTop += rect.bottom - (box.bottom - margin);
        }
        rect = target.getBoundingClientRect();
      }
      node = node.parentElement;
    }
    const topbar = $('.tv-topbar');
    const headerH = Math.min(topbar ? topbar.offsetHeight || 0 : 0, 150);
    const viewH = window.innerHeight || document.documentElement.clientHeight || 0;
    const winY = window.pageYOffset || document.documentElement.scrollTop || 0;
    const winX = window.pageXOffset || document.documentElement.scrollLeft || 0;
    rect = target.getBoundingClientRect();
    if (rect.top < headerH + margin) {
      window.scrollTo(winX, Math.max(0, winY + (rect.top - headerH - margin)));
    } else if (viewH > 0 && rect.bottom > viewH - margin) {
      window.scrollTo(winX, Math.max(0, winY + (rect.bottom - (viewH - margin))));
    }
  }

  // TV remotes and older WebKit builds report legacy key names ("Left", "Esc") or only
  // keyCode/which, so map everything to the same actions.
  function keyAction(event) {
    const key = event.key;
    if (key) {
      switch (key) {
        case 'ArrowLeft': case 'Left': case 'LeftArrow': return 'left';
        case 'ArrowRight': case 'Right': case 'RightArrow': return 'right';
        case 'ArrowUp': case 'Up': case 'UpArrow': return 'up';
        case 'ArrowDown': case 'Down': case 'DownArrow': return 'down';
        case 'Enter': case 'Accept': case 'Select': case 'OK': return 'enter';
        case 'Escape': case 'Esc': case 'BrowserBack': case 'GoBack': case 'XF86Back': case 'Back': return 'back';
        case 'Backspace': return 'backspace';
        case ' ': case 'Spacebar': case 'Space': return 'space';
        case 'MediaPlayPause': return 'playpause';
        case 'MediaPlay': return 'play';
        case 'MediaPause': return 'pause';
        case 'MediaTrackPrevious': return 'prev';
        case 'MediaTrackNext': return 'next';
      }
    }
    const code = event.keyCode || event.which || 0;
    if (code === 37) return 'left';
    if (code === 39) return 'right';
    if (code === 38) return 'up';
    if (code === 40) return 'down';
    if (code === 13) return 'enter';
    if (code === 8) return 'backspace';
    if (code === 27 || code === 166 || code === 461 || code === 10009) return 'back';
    if (code === 32) return 'space';
    if (code === 179 || code === 415 || code === 19 || code === 10252) return 'playpause';
    if (code === 178) return 'stop';
    return '';
  }

  function activateFocused() {
    const active = document.activeElement;
    const target = active && active.matches && active.matches(FOCUSABLE) ? active : null;
    if (!target) return false;
    target.click();
    return true;
  }

  function focusEl(target) {
    if (!target) return;
    S.focusTarget = target;
    try {
      target.focus({ preventScroll: true });
    } catch (err) {
      target.focus();
    }
    scrollToShow(target);
  }

  function focusFirst(root) {
    const list = root ? visibleFocusables(root) : visibleFocusables(document);
    if (list.length) focusEl(list[0]);
  }

  function focusAfterRender(fn) {
    requestAnimationFrame(() => requestAnimationFrame(() => {
      if (!S.player) fn();
    }));
  }

  function moveFocus(direction) {
    const candidates = visibleFocusables(document);
    if (!candidates.length) return;
    const tracked = S.focusTarget && document.documentElement.contains(S.focusTarget) && S.focusTarget.offsetParent !== null ? S.focusTarget : null;
    const current = tracked || document.activeElement;
    if (!current || !candidates.includes(current)) {
      const activeView = $('.view:not(.hidden)');
      focusEl((activeView && visibleFocusables(activeView)[0]) || candidates[0]);
      return;
    }
    const rect = current.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    let best = null;
    let bestScore = Infinity;
    for (const candidate of candidates) {
      if (candidate === current) continue;
      const r = candidate.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      const x = r.left + r.width / 2;
      const y = r.top + r.height / 2;
      const dx = x - cx;
      const dy = y - cy;
      let primary;
      let secondary;
      let overlap;
      if (direction === 'left') {
        if (dx >= -6) continue;
        primary = -dx;
        secondary = Math.abs(dy);
        overlap = rect.top < r.bottom && r.top < rect.bottom;
      } else if (direction === 'right') {
        if (dx <= 6) continue;
        primary = dx;
        secondary = Math.abs(dy);
        overlap = rect.top < r.bottom && r.top < rect.bottom;
      } else if (direction === 'up') {
        if (dy >= -6) continue;
        primary = -dy;
        secondary = Math.abs(dx);
        overlap = rect.left < r.right && r.left < rect.right;
      } else {
        if (dy <= 6) continue;
        primary = dy;
        secondary = Math.abs(dx);
        overlap = rect.left < r.right && r.left < rect.right;
      }
      const score = primary + secondary * (overlap ? 1.5 : 5);
      if (score < bestScore) {
        bestScore = score;
        best = candidate;
      }
    }
    if (best) focusEl(best);
  }

  // Shared by keyboard events and the pointer-remote adapter; returns true when handled.
  function handleInputAction(action) {
    if (!action) return false;
    if (S.player) {
      if (action === 'back' || action === 'backspace') {
        closePlayer();
        return true;
      }
      if (action === 'up') {
        adjustVolume(0.1);
        return true;
      }
      if (action === 'down') {
        adjustVolume(-0.1);
        return true;
      }
      const active = document.activeElement;
      const onBtn = !!(active && active.matches && active.matches(FOCUSABLE) && active.closest && active.closest('#player'));
      if (action === 'left' || action === 'right' || action === 'prev' || action === 'next') {
        if (onBtn) {
          moveFocus(action === 'left' || action === 'prev' ? 'left' : 'right');
          return true;
        }
        seekBy(action === 'left' || action === 'prev' ? -10 : 10);
        return true;
      }
      if (action === 'space' || action === 'enter' || action === 'playpause' || action === 'play' || action === 'pause' || action === 'stop') {
        if (action === 'enter' && onBtn) active.click();
        else togglePlay();
        return true;
      }
      return false;
    }
    const active = document.activeElement;
    const isInput = active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA');
    if (isInput) {
      if (action === 'down') {
        const view = active.closest('.view');
        const list = view ? visibleFocusables(view).filter((node) => node !== active) : [];
        const bottom = active.getBoundingClientRect().bottom;
        const next = list.find((node) => node.getBoundingClientRect().top >= bottom - 10) || list[0];
        if (next) focusEl(next);
        return true;
      }
      if (action === 'up') {
        const nav = $('.nav-btn.active') || $('.nav-btn');
        if (nav) focusEl(nav);
        return true;
      }
      if (action === 'back') {
        active.blur();
        const view = active.closest('.view');
        if (view) focusFirst(view);
        return true;
      }
      return false;
    }
    if (action === 'left' || action === 'right' || action === 'up' || action === 'down') {
      moveFocus(action);
      return true;
    }
    if (action === 'back' || action === 'backspace') {
      handleBack();
      return true;
    }
    if (action === 'enter') return activateFocused();
    return false;
  }

  function onKeyDown(event) {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const action = keyAction(event);
    if (!action) return;
    if (handleInputAction(action)) event.preventDefault();
  }

  function handleBack() {
    if (S.player) {
      closePlayer();
      return;
    }
    if (!S.ready) return;
    if (S.view === 'detail') {
      backToReturn();
      return;
    }
    if (S.view === 'home' || S.view === 'notready') return;
    showView('home');
  }

  // ---------- view switching ----------

  function hideAllViews() {
    for (const name of VIEWS) {
      const view = $(`#view-${name}`);
      if (view) view.classList.add('hidden');
    }
  }

  function setActiveNav(name) {
    for (const button of $$('.nav-btn')) button.classList.toggle('active', button.dataset.nav === name);
  }

  function viewHead(title, sub) {
    return el('div', { class: 'view-head' }, el('h1', { text: title }), sub ? el('div', { class: 'view-sub', text: sub }) : null);
  }

  function renderLoading(view, message) {
    setChildren(view, el('div', { class: 'loading-block' }, el('span', { class: 'spinner big' }), el('div', { text: message })));
  }

  function renderErrorView(view, title, message, retry) {
    const button = el('button', { class: 'chip primary-chip', type: 'button', 'data-focusable': '', text: 'Retry' });
    button.addEventListener('click', retry);
    setChildren(view, el('div', { class: 'empty-state' }, el('h2', { text: title }), el('p', { text: message }), button));
  }

  async function showView(name) {
    if (S.player) return;
    const view = $(`#view-${name}`);
    if (!view) return;
    hideAllViews();
    view.classList.remove('hidden');

    if (name === 'detail') {
      S.view = 'detail';
      setActiveNav(null);
      return;
    }
    S.view = name;
    setActiveNav(name);

    if (name === 'notready') {
      renderNotReady(view);
      focusAfterRender(() => focusFirst(view));
      return;
    }
    if (!S.ready) {
      await showView('notready');
      return;
    }

    if (name === 'home') {
      if (!S.home || S.homeStale) {
        renderLoading(view, 'Loading your Stremio library…');
        try {
          await ensureHome(true);
        } catch (err) {
          if (S.view !== 'home') return;
          renderErrorView(view, 'Could not load your library', err.message, () => showView('home'));
          focusAfterRender(() => focusFirst(view));
          return;
        }
      }
      if (S.view !== 'home') return;
      renderHome();
      focusAfterRender(() => focusFirst(view));
      return;
    }

    if (name === 'library') {
      if (!S.home || S.homeStale) {
        renderLoading(view, 'Loading your library…');
        try {
          await ensureHome(true);
        } catch (err) {
          if (S.view !== 'library') return;
          renderErrorView(view, 'Could not load your library', err.message, () => showView('library'));
          focusAfterRender(() => focusFirst(view));
          return;
        }
      }
      if (S.view !== 'library') return;
      renderLibrary();
      focusAfterRender(() => focusFirst(view));
      return;
    }

    if (name === 'browse') {
      if (!S.browse) {
        renderLoading(view, 'Loading add-on catalogs…');
        try {
          const res = await tvApi('/api/tv/browse');
          S.browse = {
            catalogs: Array.isArray(res.catalogs) ? res.catalogs : [],
            typeFilter: 'all',
            selectedKey: null,
            genre: '',
            metas: [],
            nextSkip: 0,
            hasMore: false,
            loading: false,
            loadingMore: false,
            error: null,
            requestId: 0,
          };
        } catch (err) {
          if (S.view !== 'browse') return;
          renderErrorView(view, 'Could not load catalogs', err.message, () => showView('browse'));
          focusAfterRender(() => focusFirst(view));
          return;
        }
      }
      if (S.view !== 'browse') return;
      if (!S.browse.catalogs.length) {
        setChildren(view, viewHead('Browse', 'No catalogs found'));
        const reload = el('button', { class: 'chip primary-chip', type: 'button', 'data-focusable': '', text: 'Reload catalogs' });
        reload.addEventListener('click', () => {
          S.browse = null;
          showView('browse');
        });
        const text = S.session && S.session.demo
          ? 'Demo catalogs should be available — try reloading.'
          : 'Your add-ons did not expose any catalogs. Add an add-on with catalogs (for example Cinemeta) on the PC dashboard, then press Sync.';
        view.append(el('div', { class: 'empty-state' }, el('h2', { text: 'No add-on catalogs' }), el('p', { text }), reload));
        focusAfterRender(() => focusFirst(view));
        return;
      }
      const selected = currentCatalog();
      if (!selected) {
        const first = filteredBrowseCatalogs()[0] || S.browse.catalogs[0];
        selectCatalog(first, { focus: false });
      } else {
        renderBrowse();
        focusAfterRender(focusBrowseInitial);
      }
      return;
    }

    if (name === 'search') {
      renderSearch();
      const input = $('.search-input', view);
      if (input) input.focus();
    }
  }

  // ---------- home & library ----------

  async function ensureHome(force = false) {
    if (S.home && !S.homeStale && !force) return S.home;
    const data = await tvApi('/api/tv/home');
    S.home = {
      continueWatching: Array.isArray(data.continueWatching) ? data.continueWatching : [],
      library: Array.isArray(data.library) ? data.library : [],
      rows: Array.isArray(data.rows) ? data.rows : [],
    };
    S.homeStale = false;
    return S.home;
  }

  function refreshHomeQuiet() {
    if (!S.ready) return;
    tvApi('/api/tv/home')
      .then((data) => {
        S.home = {
          continueWatching: Array.isArray(data.continueWatching) ? data.continueWatching : [],
          library: Array.isArray(data.library) ? data.library : [],
          rows: Array.isArray(data.rows) ? data.rows : [],
        };
        S.homeStale = false;
      })
      .catch(() => {});
  }

  function libraryToMeta(item) {
    return {
      id: item._id,
      type: item.type || 'movie',
      name: item.name || item._id,
      poster: item.poster || null,
      background: item.background || null,
      logo: item.logo || null,
      state: item.state || {},
    };
  }

  function findLibraryItem(id) {
    if (!S.home) return null;
    return (S.home.library || []).find((item) => item._id === id) || (S.home.continueWatching || []).find((item) => item._id === id) || null;
  }

  function fillPoster(frame, src, name) {
    frame.append(el('div', { class: 'poster-fallback', text: initialOf(name) }));
    if (src) {
      const img = el('img', { class: 'poster-img', src, alt: '', loading: 'lazy', decoding: 'async', referrerpolicy: 'no-referrer' });
      img.addEventListener('error', () => img.remove());
      frame.append(img);
    }
    return frame;
  }

  function makeCard(meta, opts = {}) {
    const type = meta.type || opts.type || 'movie';
    const button = el('button', { class: 'media-card', type: 'button', 'data-focusable': '', 'data-type': type, 'data-id': meta.id });
    const frame = fillPoster(el('div', { class: 'poster-frame' }), meta.poster, meta.name);
    const state = meta.state || {};
    const duration = Number(state.duration) || 0;
    const offset = Number(state.timeOffset) || 0;
    if (duration > 0 && offset > 0) {
      const pct = Math.max(2, Math.min(100, Math.round((offset / duration) * 100)));
      frame.append(el('div', { class: 'progress-track' }, el('div', { class: 'progress-fill', style: `width:${pct}%` })));
    }
    button.append(frame, el('div', { class: 'media-name', text: meta.name || meta.id }));
    if (opts.resume && offset > 30000) {
      button.append(el('div', { class: 'media-sub', text: `Resume at ${fmtTime(offset / 1000)}` }));
    } else if (opts.sub) {
      button.append(el('div', { class: 'media-sub', text: opts.sub }));
    }
    button.addEventListener('click', () => openDetail(type, meta.id, meta));
    return button;
  }

  function buildShelf(title, sub, metas, opts = {}) {
    const shelf = el('div', { class: 'shelf' });
    for (const meta of metas) shelf.append(makeCard(meta, opts));
    return el(
      'section',
      { class: 'row' },
      el('div', { class: 'row-head' }, el('h2', { class: 'row-title', text: title }), sub ? el('span', { class: 'row-sub', text: sub }) : null),
      shelf,
    );
  }

  function openBrowseButton() {
    const button = el('button', { class: 'chip primary-chip', type: 'button', 'data-focusable': '', text: 'Open Browse' });
    button.addEventListener('click', () => showView('browse'));
    return button;
  }

  function renderHome() {
    const view = $('#view-home');
    setChildren(view);
    const data = S.home || { continueWatching: [], library: [], rows: [] };
    const sub = S.session && S.session.demo ? 'Demo library' : S.session && S.session.account && S.session.account.name ? `Stremio · ${S.session.account.name}` : 'Stremio';
    view.append(viewHead('Home', sub));
    let any = false;
    if (data.continueWatching.length) {
      view.append(buildShelf('Continue watching', '', data.continueWatching.map(libraryToMeta), { resume: true }));
      any = true;
    }
    if (data.library.length) {
      view.append(buildShelf('My library', `${data.library.length} title${data.library.length === 1 ? '' : 's'}`, data.library.slice(0, 24).map(libraryToMeta)));
      any = true;
    }
    for (const row of data.rows) {
      if (!row.metas || !row.metas.length) continue;
      view.append(buildShelf(row.name || 'Catalog', row.addonName || '', row.metas));
      any = true;
    }
    if (!any) {
      view.append(
        el(
          'div',
          { class: 'empty-state' },
          el('h2', { text: 'Nothing here yet' }),
          el('p', { text: 'Your library is empty and no catalogs returned titles. Open Browse to explore your add-ons, or use Search to find something to watch.' }),
          openBrowseButton(),
        ),
      );
    }
  }

  function renderLibrary() {
    const view = $('#view-library');
    setChildren(view);
    const data = S.home || { continueWatching: [], library: [], rows: [] };
    view.append(viewHead('My Library', `${data.library.length} title${data.library.length === 1 ? '' : 's'} saved${S.session && S.session.demo ? ' · Demo mode' : ''}`));
    if (data.continueWatching.length) {
      view.append(buildShelf('Continue watching', '', data.continueWatching.map(libraryToMeta), { resume: true }));
    }
    if (data.library.length) {
      const grid = el('div', { class: 'meta-grid' });
      for (const item of data.library) grid.append(makeCard(libraryToMeta(item)));
      view.append(el('section', { class: 'row' }, el('div', { class: 'row-head' }, el('h2', { class: 'row-title', text: 'All titles' })), grid));
    } else {
      view.append(
        el(
          'div',
          { class: 'empty-state' },
          el('h2', { text: 'Your library is empty' }),
          el('p', { text: 'Titles you play are added to your Stremio library automatically, and Continue Watching appears here as you watch.' }),
          openBrowseButton(),
        ),
      );
    }
  }

  // ---------- browse ----------

  function catalogKey(catalog) {
    return `${catalog.addon}|${catalog.type}|${catalog.id}`;
  }

  function filteredBrowseCatalogs() {
    const b = S.browse;
    if (!b) return [];
    return b.catalogs.filter((catalog) => b.typeFilter === 'all' || catalog.type === b.typeFilter);
  }

  function currentCatalog() {
    const b = S.browse;
    if (!b || !b.selectedKey) return null;
    return b.catalogs.find((catalog) => catalogKey(catalog) === b.selectedKey) || null;
  }

  function buildBrowseResultsNodes() {
    const b = S.browse;
    const catalog = currentCatalog();
    const nodes = [];
    if (!catalog) {
      nodes.push(el('p', { class: 'muted', text: 'Choose a catalog to see titles.' }));
      return nodes;
    }
    if (b.loading && !b.metas.length) {
      nodes.push(el('div', { class: 'loading-inline' }, el('span', { class: 'spinner' }), ' Loading titles…'));
      return nodes;
    }
    nodes.push(
      el(
        'div',
        { class: 'browse-results-head' },
        el('h2', { class: 'browse-results-title', text: catalog.name || catalog.id }),
        el('span', { class: 'browse-results-sub', text: `${catalog.addonName || 'Add-on'} · ${typeLabel(catalog.type)}${b.genre ? ` · ${b.genre}` : ''}` }),
      ),
    );
    if (b.error) {
      const retry = el('button', { class: 'chip primary-chip', type: 'button', 'data-focusable': '', text: 'Retry' });
      retry.addEventListener('click', () => loadBrowseCatalog({ focus: 'results' }));
      nodes.push(el('div', { class: 'empty-state' }, el('h2', { text: 'Could not load this catalog' }), el('p', { text: b.error }), retry));
      return nodes;
    }
    if (!b.metas.length) {
      nodes.push(el('div', { class: 'empty-state' }, el('h2', { text: 'No titles here' }), el('p', { text: 'This catalog returned no titles for the current filters.' })));
      return nodes;
    }
    const grid = el('div', { class: 'meta-grid' });
    for (const meta of b.metas) grid.append(makeCard(Object.assign({}, meta, { type: meta.type || catalog.type })));
    nodes.push(grid);
    if (b.hasMore || b.loadingMore) {
      const buttonAttrs = {
        class: 'chip load-more-btn',
        type: 'button',
        'data-focusable': '',
        text: b.loadingMore ? 'Loading more…' : 'Load more',
      };
      if (b.loadingMore) buttonAttrs.disabled = '';
      const button = el('button', buttonAttrs);
      button.addEventListener('click', () => loadBrowseCatalog({ focus: 'results', append: true }));
      nodes.push(el('div', { class: 'load-more-row' }, button));
    }
    return nodes;
  }

  function replaceBrowseResults({ focusIndex } = {}) {
    if (!S.browse || S.view !== 'browse') return;
    const view = $('#view-browse');
    const holder = $('#browse-results', view);
    if (!holder) return;
    setChildren(holder, ...buildBrowseResultsNodes());
    if (typeof focusIndex === 'number' && focusIndex >= 0) {
      focusAfterRender(() => {
        if (S.view !== 'browse') return;
        const cards = $$('#browse-results .media-card', view);
        const target = cards[Math.min(focusIndex, cards.length - 1)] || $('#browse-results [data-focusable]', view) || $('.catalog-chip.active', view);
        if (target) focusEl(target);
      });
    }
  }

  function buildBrowseControlsNodes() {
    const b = S.browse;
    const nodes = [];
    nodes.push(viewHead('Browse', `${b.catalogs.length} catalog${b.catalogs.length === 1 ? '' : 's'} from your add-ons`));

    const types = ['all', ...new Set(b.catalogs.map((catalog) => catalog.type))];
    const typeRow = el('div', { class: 'chip-row' });
    for (const type of types) {
      const button = el('button', {
        class: `chip type-chip${b.typeFilter === type ? ' active' : ''}`,
        type: 'button',
        'data-focusable': '',
        'data-filter': type,
        text: type === 'all' ? 'All' : typeLabel(type),
      });
      button.addEventListener('click', () => setBrowseType(type));
      typeRow.append(button);
    }
    nodes.push(typeRow);

    nodes.push(el('div', { class: 'browse-label', text: 'Catalog' }));
    const filtered = filteredBrowseCatalogs();
    const catalogRow = el('div', { class: 'chip-row' });
    if (!filtered.length) catalogRow.append(el('span', { class: 'muted', text: 'No catalogs for this type.' }));
    for (const catalog of filtered) {
      const button = el('button', {
        class: `chip catalog-chip${catalogKey(catalog) === b.selectedKey ? ' active' : ''}`,
        type: 'button',
        'data-focusable': '',
        'data-key': catalogKey(catalog),
        text: catalog.name || catalog.id,
        title: `${catalog.addonName || 'Add-on'} · ${typeLabel(catalog.type)}`,
      });
      button.addEventListener('click', () => selectCatalog(catalog));
      catalogRow.append(button);
    }
    nodes.push(catalogRow);

    const selected = currentCatalog();
    const genres = selected && Array.isArray(selected.genres) ? selected.genres : [];
    if (genres.length) {
      nodes.push(el('div', { class: 'browse-label', text: 'Genre' }));
      const genreRow = el('div', { class: 'chip-row' });
      const allButton = el('button', { class: `chip genre-chip${!b.genre ? ' active' : ''}`, type: 'button', 'data-focusable': '', text: 'All genres' });
      allButton.addEventListener('click', () => setBrowseGenre(''));
      genreRow.append(allButton);
      for (const genre of genres.slice(0, 18)) {
        const button = el('button', { class: `chip genre-chip${b.genre === genre ? ' active' : ''}`, type: 'button', 'data-focusable': '', text: genre });
        button.addEventListener('click', () => setBrowseGenre(genre));
        genreRow.append(button);
      }
      nodes.push(genreRow);
    }
    return nodes;
  }

  function renderBrowse() {
    const view = $('#view-browse');
    setChildren(view, ...buildBrowseControlsNodes());
    const results = el('div', { id: 'browse-results' });
    for (const node of buildBrowseResultsNodes()) results.append(node);
    view.append(results);
  }

  function focusBrowseInitial() {
    const view = $('#view-browse');
    const card = $('#browse-results .media-card', view);
    if (card) {
      focusEl(card);
      return;
    }
    const chip = $('.catalog-chip.active', view);
    if (chip) focusEl(chip);
    else focusFirst(view);
  }

  function selectCatalog(catalog, { focus = true } = {}) {
    const b = S.browse;
    if (!b || !catalog) return;
    const key = catalogKey(catalog);
    if (b.selectedKey === key) {
      if (focus) {
        const chip = $('.catalog-chip.active');
        if (chip) focusEl(chip);
      }
      return;
    }
    b.selectedKey = key;
    b.genre = '';
    b.metas = [];
    b.nextSkip = 0;
    b.hasMore = false;
    b.error = null;
    b.loading = true;
    b.loadingMore = false;
    renderBrowse();
    if (focus) {
      focusAfterRender(() => {
        if (S.view !== 'browse') return;
        const chip = $('.catalog-chip.active');
        if (chip) focusEl(chip);
      });
    }
    loadBrowseCatalog({ focus: 'results' });
  }

  async function loadBrowseCatalog({ focus = 'results', append = false } = {}) {
    const b = S.browse;
    const catalog = currentCatalog();
    if (!b || !catalog) return;
    const requestId = ++b.requestId;
    if (append) {
      if (b.loadingMore) return;
      b.loadingMore = true;
    } else {
      b.loading = true;
      b.error = null;
    }
    replaceBrowseResults();
    const params = new URLSearchParams({ addon: catalog.addon, id: catalog.id, type: catalog.type, skip: append ? String(b.nextSkip) : '0' });
    if (b.genre) params.set('genre', b.genre);
    try {
      const res = await tvApi(`/api/tv/catalog?${params.toString()}`);
      if (S.browse !== b || b.requestId !== requestId || S.view !== 'browse') return;
      const metas = Array.isArray(res.metas) ? res.metas : [];
      const startIndex = append ? b.metas.length : 0;
      b.metas = append ? [...b.metas, ...metas] : metas;
      b.nextSkip = Number(res.nextSkip) || b.metas.length;
      b.hasMore = !!res.hasMore && metas.length > 0;
      b.loading = false;
      b.loadingMore = false;
      b.error = null;
      replaceBrowseResults({ focusIndex: focus === 'results' ? (append ? startIndex : 0) : -1 });
    } catch (err) {
      if (S.browse !== b || b.requestId !== requestId || S.view !== 'browse') return;
      b.loading = false;
      b.loadingMore = false;
      b.error = err.message;
      replaceBrowseResults({ focusIndex: focus === 'results' ? 0 : -1 });
    }
  }

  function setBrowseType(value) {
    const b = S.browse;
    if (!b) return;
    if (b.typeFilter === value) {
      const chip = $('.type-chip.active');
      if (chip) focusEl(chip);
      return;
    }
    b.typeFilter = value;
    const list = filteredBrowseCatalogs();
    const current = currentCatalog();
    if (!current || !list.some((catalog) => catalogKey(catalog) === b.selectedKey)) {
      if (list.length) {
        selectCatalog(list[0], { focus: false });
      } else {
        b.selectedKey = null;
        renderBrowse();
        focusAfterRender(() => {
          const chip = $('.type-chip.active');
          if (chip) focusEl(chip);
        });
      }
      return;
    }
    renderBrowse();
    focusAfterRender(() => {
      const chip = $('.type-chip.active');
      if (chip) focusEl(chip);
    });
  }

  function setBrowseGenre(genre) {
    const b = S.browse;
    if (!b) return;
    if (b.genre === genre) {
      const chip = $('.genre-chip.active');
      if (chip) focusEl(chip);
      return;
    }
    b.genre = genre;
    b.metas = [];
    b.nextSkip = 0;
    b.hasMore = false;
    b.loading = true;
    b.error = null;
    renderBrowse();
    focusAfterRender(() => {
      const chip = $('.genre-chip.active');
      if (chip) focusEl(chip);
    });
    loadBrowseCatalog({ focus: 'results' });
  }

  // ---------- search ----------

  function renderSearch() {
    const view = $('#view-search');
    const search = S.search;
    setChildren(view);
    view.append(viewHead('Search', 'Search across every add-on in your collection'));

    const input = el('input', {
      class: 'search-input',
      type: 'search',
      placeholder: 'Search movies, series and more…',
      'aria-label': 'Search',
      autocomplete: 'off',
      enterkeyhint: 'search',
      spellcheck: 'false',
    });
    input.value = search.query || '';
    const button = el('button', { class: 'chip primary-chip search-btn', type: 'submit', 'data-focusable': '', text: 'Search' });
    const form = el('form', { class: 'search-form', novalidate: true }, input, button);
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      runSearch(input.value.trim());
    });
    view.append(form);

    let statusText;
    if (search.loading) statusText = `Searching for “${search.query}”…`;
    else if (search.error) statusText = `Search failed: ${search.error}`;
    else if (search.metas === null) statusText = 'Type a title and press Search. Results come from every add-on that supports search.';
    else if (!search.metas.length) statusText = `No results for “${search.query}”. Try another spelling or check your add-ons.`;
    else statusText = `${search.metas.length} result${search.metas.length === 1 ? '' : 's'} for “${search.query}”`;
    view.append(el('div', { class: 'search-status', id: 'search-status', text: statusText }));

    const results = el('div', { class: 'meta-grid', id: 'search-results' });
    if (search.error) {
      const retry = el('button', { class: 'chip primary-chip', type: 'button', 'data-focusable': '', text: 'Retry search' });
      retry.addEventListener('click', () => runSearch(search.query));
      results.append(retry);
    } else if (search.metas && search.metas.length) {
      for (const meta of search.metas) results.append(makeCard(Object.assign({}, meta, { type: meta.type || 'movie' })));
    }
    view.append(results);
  }

  async function runSearch(query) {
    const search = S.search;
    const q = String(query || '').trim();
    if (!q) {
      toast('Type something to search for.', '');
      const input = $('.search-input');
      if (input) input.focus();
      return;
    }
    search.query = q;
    search.loading = true;
    search.error = null;
    search.metas = null;
    const token = ++search.token;
    if (S.view === 'search') {
      const input = $('.search-input');
      if (input) input.value = q;
      const status = $('#search-status');
      if (status) status.textContent = `Searching for “${q}”…`;
      const results = $('#search-results');
      if (results) setChildren(results);
    }
    try {
      const res = await tvApi(`/api/tv/search?q=${encodeURIComponent(q)}`);
      if (S.search.token !== token) return;
      search.metas = Array.isArray(res.metas) ? res.metas : [];
      search.loading = false;
    } catch (err) {
      if (S.search.token !== token) return;
      search.error = err.message;
      search.loading = false;
    }
    if (S.view !== 'search') return;
    renderSearch();
    focusAfterRender(() => {
      if (S.view !== 'search') return;
      const view = $('#view-search');
      const first = $('.media-card', $('#search-results', view) || view);
      if (first) focusEl(first);
      else {
        const retry = $('#search-results [data-focusable]', view);
        if (retry) focusEl(retry);
        else {
          const inputEl = $('.search-input', view);
          if (inputEl) inputEl.focus();
        }
      }
    });
  }

  // ---------- detail ----------

  function normalizeVideos(meta) {
    const raw = meta && Array.isArray(meta.videos) ? meta.videos : [];
    const out = [];
    raw.forEach((video, index) => {
      if (!video || typeof video !== 'object' || !video.id) return;
      // Avoid ?? and other post-ES2019 syntax: VIDAA TVs ship Chromium 74, which fails to parse it.
      const season = Number(video.season != null ? video.season : 0);
      const episode = Number(video.episode != null ? video.episode : (video.number != null ? video.number : index + 1));
      if (!Number.isFinite(season) || !Number.isFinite(episode)) return;
      out.push({
        id: String(video.id),
        season,
        episode,
        title: video.title || video.name || `Episode ${episode}`,
        overview: video.overview || '',
        thumbnail: video.thumbnail || null,
        released: video.released || null,
      });
    });
    out.sort((a, b) => a.season - b.season || a.episode - b.episode);
    return out;
  }

  function setDetailLoading(detail) {
    S.detail = detail;
    showView('detail');
  }

  async function openDetail(type, id, seed) {
    if (S.player) return;
    if (S.view !== 'detail') S.returnView = S.view || 'home';
    const detail = {
      type,
      id,
      seed: seed || {},
      loading: true,
      error: null,
      meta: null,
      addonName: null,
      videos: [],
      season: null,
      selectedVideoId: null,
      streams: null,
      streamsLoading: false,
      streamsError: null,
      focusAfterStreams: null,
    };
    setDetailLoading(detail);
    renderDetailView(detail);
    focusAfterRender(() => focusFirst($('#view-detail')));
    refreshCastTvs();

    try {
      const res = await tvApi(`/api/tv/meta?type=${encodeURIComponent(type)}&id=${encodeURIComponent(id)}`);
      if (S.detail !== detail) return;
      const meta = res.meta || {};
      detail.meta = Object.assign({}, meta, { id: meta.id || id, type: meta.type || type, name: meta.name || (seed && seed.name) || id });
      detail.addonName = res.addonName || null;
      detail.videos = type === 'series' ? normalizeVideos(meta) : [];
      detail.loading = false;
      if (type === 'series') {
        const libState = (findLibraryItem(detail.meta.id) || {}).state || {};
        const libVideo = detail.videos.find((video) => video.id === libState.video_id);
        const first = detail.videos[0] || null;
        let chosen = libVideo;
        if (!chosen && first) {
          const season = libState.season != null ? libState.season : first.season;
          chosen = detail.videos.find((video) => video.season === season) || first;
        }
        detail.season = chosen ? chosen.season : null;
        detail.selectedVideoId = chosen ? chosen.id : null;
        detail.streams = null;
        detail.streamsError = null;
        detail.streamsLoading = !!chosen;
        renderDetailView(detail);
        focusDetailTarget(detail, 'episode');
        if (chosen) loadStreams(detail, { focus: 'none' });
      } else {
        detail.selectedVideoId = detail.meta.id || id;
        detail.streams = null;
        detail.streamsError = null;
        detail.streamsLoading = true;
        renderDetailView(detail);
        focusAfterRender(() => focusFirst($('#view-detail')));
        loadStreams(detail, { focus: 'streams' });
      }
    } catch (err) {
      if (S.detail !== detail) return;
      detail.loading = false;
      detail.error = err.message;
      renderDetailView(detail);
      focusAfterRender(() => focusFirst($('#view-detail')));
    }
  }

  // renderDetail is called renderDetailView to keep the name distinct from the data object
  function renderDetailView(detail) {
    if (S.detail !== detail || S.view !== 'detail') return;
    const view = $('#view-detail');
    setChildren(view);

    if (detail.loading) {
      view.append(
        el('button', { class: 'chip back-btn', type: 'button', 'data-focusable': '', text: '← Back', onclick: backToReturn }),
        el('div', { class: 'loading-block' }, el('span', { class: 'spinner big' }), el('div', { text: 'Loading details…' })),
      );
      return;
    }
    if (detail.error || !detail.meta) {
      const retry = el('button', { class: 'chip primary-chip', type: 'button', 'data-focusable': '', text: 'Try again' });
      retry.addEventListener('click', () => openDetail(detail.type, detail.id, detail.seed));
      view.append(
        el('button', { class: 'chip back-btn', type: 'button', 'data-focusable': '', text: '← Back', onclick: backToReturn }),
        el('div', { class: 'empty-state' }, el('h2', { text: 'Could not open this title' }), el('p', { text: detail.error || 'No details available.' }), retry),
      );
      return;
    }

    const meta = detail.meta;
    const bgSrc = meta.background || meta.poster;
    if (bgSrc) {
      const bg = el('img', { class: 'detail-bg', src: bgSrc, alt: '', 'aria-hidden': 'true', referrerpolicy: 'no-referrer' });
      bg.addEventListener('error', () => bg.remove());
      view.append(bg);
    }

    const content = el('div', { class: 'detail-content' });
    const back = el('button', { class: 'chip back-btn', type: 'button', 'data-focusable': '', text: '← Back' });
    back.addEventListener('click', backToReturn);
    content.append(back);

    const hero = el('div', { class: 'detail-hero' });
    const posterFrame = fillPoster(el('div', { class: 'detail-poster' }), meta.poster || (detail.seed && detail.seed.poster), meta.name);
    const info = el('div', { class: 'detail-info' });
    info.append(el('h1', { class: 'detail-title', text: meta.name || detail.id }));

    const metaBits = [];
    if (meta.releaseInfo) metaBits.push(String(meta.releaseInfo));
    if (Array.isArray(meta.genres) && meta.genres.length) metaBits.push(meta.genres.slice(0, 4).join(', '));
    if (meta.runtime) metaBits.push(String(meta.runtime));
    if (meta.imdbRating) metaBits.push(`★ ${meta.imdbRating}`);
    const metaRow = el('div', { class: 'detail-meta' }, el('span', { class: 'badge accent', text: meta.type === 'series' ? 'Series' : 'Movie' }));
    if (metaBits.length) metaRow.append(el('span', { text: metaBits.join(' · ') }));
    info.append(metaRow);

    const description = htmlToText(meta.description || (detail.seed && detail.seed.description) || '');
    if (description) info.append(el('p', { class: 'detail-desc', text: description }));

    const actions = el('div', { class: 'detail-actions' });
    if (findLibraryItem(meta.id)) {
      const removeButton = el('button', { class: 'chip', type: 'button', 'data-focusable': '', text: 'Remove from library' });
      removeButton.addEventListener('click', () => removeFromLibrary(meta.id));
      actions.append(removeButton);
    }
    if (detail.addonName) actions.append(el('span', { class: 'detail-source', text: `Details from ${detail.addonName}` }));
    if (actions.childNodes.length) info.append(actions);
    hero.append(posterFrame, info);
    content.append(hero);

    if (meta.type === 'series') {
      if (detail.videos.length) content.append(buildEpisodes(detail));
      else content.append(el('p', { class: 'muted', text: 'This add-on did not return an episode list for this series.' }));
    }

    content.append(buildStreamsSection(detail));
    view.append(content);
  }

  function buildEpisodes(detail) {
    const wrap = el('section', { class: 'episodes' });
    wrap.append(el('h2', { class: 'section-title', text: 'Episodes' }));
    const seasons = [...new Set(detail.videos.map((video) => video.season))].sort((a, b) => a - b);
    const seasonRow = el('div', { class: 'chip-row' });
    for (const season of seasons) {
      const button = el('button', {
        class: `chip season-chip${season === detail.season ? ' active' : ''}`,
        type: 'button',
        'data-focusable': '',
        'data-season': String(season),
        text: season === 0 ? 'Specials' : `Season ${season}`,
      });
      button.addEventListener('click', () => selectSeason(detail, season));
      seasonRow.append(button);
    }
    wrap.append(seasonRow);

    const libState = (findLibraryItem(detail.meta.id) || {}).state || {};
    const list = el('div', { class: 'episode-list' });
    for (const video of detail.videos.filter((entry) => entry.season === detail.season)) {
      const selected = video.id === detail.selectedVideoId;
      const button = el('button', { class: `episode-row${selected ? ' selected' : ''}`, type: 'button', 'data-focusable': '', 'data-video-id': video.id });
      button.append(el('div', { class: 'episode-num', text: String(video.episode) }));
      const thumb = fillPoster(el('div', { class: 'episode-thumb' }), video.thumbnail || detail.meta.poster || null, video.title || detail.meta.name);
      button.append(thumb);
      const main = el('div', { class: 'episode-main' });
      main.append(el('div', { class: 'episode-title', text: video.title || `Episode ${video.episode}` }));
      const overview = htmlToText(video.overview || '');
      if (overview) main.append(el('div', { class: 'episode-overview', text: overview }));
      if (libState.video_id === video.id && Number(libState.duration) > 0 && Number(libState.timeOffset) > 0) {
        const pct = Math.max(0, Math.min(100, Math.round((Number(libState.timeOffset) / Number(libState.duration)) * 100)));
        main.append(el('div', { class: 'episode-progress' }, el('div', { class: 'episode-progress-fill', style: `width:${pct}%` })));
        if (pct >= 95) main.append(el('div', { class: 'episode-watched', text: '✓ Watched' }));
      }
      button.append(main);
      if (selected) button.append(el('div', { class: 'episode-selected-tag', text: 'Selected' }));
      button.addEventListener('click', () => selectEpisode(detail, video.id));
      list.append(button);
    }
    wrap.append(list);
    return wrap;
  }

  function explainUnplayable(stream) {
    if (stream.infoHash) return 'Torrent source — playable only through a debrid / streaming-server add-on that returns a direct link';
    if (stream.ytId) return 'YouTube source — not directly playable here';
    if (stream.externalUrl) return 'Opens on an external website — not playable on this screen';
    return 'This source cannot be played directly';
  }

  function buildStreamsSection(detail) {
    const section = el('section', { class: 'streams' });
    const meta = detail.meta || {};
    const selectedVideo = detail.videos.find((video) => video.id === detail.selectedVideoId) || null;
    let heading = 'Sources';
    if (meta.type === 'series') {
      heading = selectedVideo ? `Sources · S${selectedVideo.season} E${selectedVideo.episode} — ${selectedVideo.title}` : 'Sources';
    }
    section.append(el('h2', { class: 'section-title', text: heading }));

    if (meta.type === 'series' && !selectedVideo) {
      section.append(el('p', { class: 'muted', text: 'Choose an episode to see its sources.' }));
      return section;
    }
    if (detail.streamsLoading) {
      section.append(el('div', { class: 'loading-inline' }, el('span', { class: 'spinner' }), ' Looking for sources…'));
      return section;
    }
    if (detail.streamsError) {
      const retry = el('button', { class: 'chip primary-chip', type: 'button', 'data-focusable': '', text: 'Retry sources' });
      retry.addEventListener('click', () => loadStreams(detail, { focus: 'streams' }));
      section.append(el('div', { class: 'empty-state' }, el('h2', { text: 'Could not load sources' }), el('p', { text: detail.streamsError }), retry));
      return section;
    }
    if (!detail.streams || !detail.streams.length) {
      section.append(el('p', { class: 'muted', text: `No sources found for this title. Make sure your add-ons include a stream provider for ${meta.type || 'this type'} content, then try again.` }));
      return section;
    }

    const list = el('div', { class: 'stream-list', id: 'stream-list' });
    let playableCount = 0;
    for (const stream of detail.streams) {
      if (stream.playable) playableCount += 1;
      const row = el('div', { class: `stream-row${stream.playable ? '' : ' unavailable'}` });
      const mainAttrs = { class: 'stream-main', type: 'button', 'data-stream-key': stream.key };
      if (stream.playable) mainAttrs['data-focusable'] = '';
      else mainAttrs.disabled = '';
      const main = el('button', mainAttrs);
      const nameText = htmlToText(stream.name || '');
      const titleText = htmlToText(stream.title || stream.description || '');
      const line = [nameText, titleText].filter(Boolean).join(' — ') || 'Stream';
      main.append(
        el('span', { class: 'stream-addon', text: stream.addonName || 'Add-on', title: stream.addonName || 'Add-on' }),
        el('div', { class: 'stream-text' }, el('div', { class: 'stream-title', text: line }), el('div', { class: 'stream-note', text: stream.playable ? 'Play on this screen' : explainUnplayable(stream) })),
        el('span', { class: 'stream-play', text: stream.playable ? '▶ Play' : 'Unavailable' }),
      );
      if (stream.playable) main.addEventListener('click', () => playStream(stream, detail, selectedVideo));
      row.append(main);
      const castTv = S.castTvs[0];
      if (stream.playable && castTv) {
        const castButton = el('button', { class: 'stream-cast', type: 'button', 'data-focusable': '', text: `Cast to ${shorten(castTv.name, 14)}`, title: `Send this stream to ${castTv.name} over DLNA` });
        castButton.addEventListener('click', () => castStream(stream, detail, selectedVideo, castTv));
        row.append(castButton);
      }
      list.append(row);
    }
    section.append(list);
    if (!playableCount) {
      section.append(el('p', { class: 'fineprint', text: 'None of these sources can be played directly. Torrent-only results need a debrid or streaming-server add-on that returns a direct video URL.' }));
    }
    return section;
  }

  function replaceStreamsSection(detail, { honorFocus = true } = {}) {
    if (S.detail !== detail || S.view !== 'detail') return;
    const view = $('#view-detail');
    const fresh = buildStreamsSection(detail);
    const old = $('.streams', view);
    if (old) old.replaceWith(fresh);
    else {
      const content = $('.detail-content', view);
      if (content) content.append(fresh);
      else return;
    }
    if (!honorFocus) return;
    const target = detail.focusAfterStreams;
    detail.focusAfterStreams = null;
    if (target === 'streams') focusDetailTarget(detail, 'streams');
  }

  function focusDetailTarget(detail, target) {
    focusAfterRender(() => {
      if (S.player || S.detail !== detail || S.view !== 'detail') return;
      const view = $('#view-detail');
      if (target === 'streams') {
        const first = $('#stream-list [data-focusable]', view) || $('.streams [data-focusable]', view);
        if (first) {
          focusEl(first);
          return;
        }
      } else if (target === 'episode') {
        const episode = $('.episode-row.selected', view) || $('.episode-row', view);
        if (episode) {
          focusEl(episode);
          return;
        }
      }
      focusFirst(view);
    });
  }

  async function loadStreams(detail, { focus = 'none' } = {}) {
    const videoId = detail.selectedVideoId;
    if (!videoId) return;
    detail.streamsLoading = true;
    detail.streamsError = null;
    detail.streams = null;
    if (focus === 'streams') detail.focusAfterStreams = 'streams';
    replaceStreamsSection(detail, { honorFocus: false });
    try {
      const res = await tvApi(`/api/tv/streams?type=${encodeURIComponent(detail.type)}&id=${encodeURIComponent(videoId)}`);
      if (S.detail !== detail || detail.selectedVideoId !== videoId) return;
      detail.streams = Array.isArray(res.streams) ? res.streams : [];
      detail.streamsLoading = false;
    } catch (err) {
      if (S.detail !== detail || detail.selectedVideoId !== videoId) return;
      detail.streamsError = err.message;
      detail.streamsLoading = false;
    }
    detail.streamsLoading = false;
    replaceStreamsSection(detail);
  }

  function selectSeason(detail, season) {
    if (S.detail !== detail) return;
    const inSeason = detail.videos.filter((video) => video.season === season);
    if (!inSeason.length) return;
    const libState = (findLibraryItem(detail.meta.id) || {}).state || {};
    const chosen = inSeason.find((video) => video.id === libState.video_id) || inSeason[0];
    if (detail.season === season && detail.selectedVideoId === chosen.id) {
      focusDetailTarget(detail, 'episode');
      return;
    }
    detail.season = season;
    detail.selectedVideoId = chosen.id;
    detail.streams = null;
    detail.streamsError = null;
    detail.streamsLoading = true;
    renderDetailView(detail);
    focusDetailTarget(detail, 'episode');
    loadStreams(detail, { focus: 'none' });
  }

  function selectEpisode(detail, videoId) {
    if (S.detail !== detail) return;
    const video = detail.videos.find((entry) => entry.id === videoId);
    if (!video) return;
    detail.season = video.season;
    detail.selectedVideoId = videoId;
    detail.streams = null;
    detail.streamsError = null;
    detail.streamsLoading = true;
    renderDetailView(detail);
    focusDetailTarget(detail, 'episode');
    loadStreams(detail, { focus: 'streams' });
  }

  function backToReturn() {
    if (S.player) return;
    const target = S.returnView || 'home';
    S.detail = null;
    showView(target);
  }

  async function removeFromLibrary(id) {
    if (!S.home) return;
    try {
      const res = await tvApi('/api/tv/library/remove', { method: 'POST', body: { id } });
      S.home.library = (S.home.library || []).filter((item) => item._id !== id);
      S.home.continueWatching = (S.home.continueWatching || []).filter((item) => item._id !== id);
      if (res.remoteError) toast(`Removed on this PC, but Stremio sync failed: ${res.remoteError}`, 'error');
      else toast('Removed from your library.', 'success');
      if (S.view === 'detail' && S.detail) {
        renderDetailView(S.detail);
        focusAfterRender(() => {
          const back = $('#view-detail .back-btn');
          if (back) focusEl(back);
        });
      }
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  // ---------- casting ----------

  async function refreshCastTvs() {
    try {
      const res = await tvApi('/api/tv/tvs');
      S.castTvs = Array.isArray(res.tvs) ? res.tvs : [];
    } catch (err) {
      S.castTvs = [];
    }
  }

  function renderCastChip() {
    const chip = $('#cast-chip');
    if (!chip) return;
    if (S.casting) {
      chip.classList.remove('hidden');
      $('#cast-chip-text').textContent = `Casting to ${shorten(S.casting.name, 22)}`;
    } else {
      chip.classList.add('hidden');
    }
  }

  async function castStream(stream, detail, video, tv) {
    if (!tv) return;
    const meta = detail.meta || {};
    const title = video ? `${meta.name || 'Video'} · S${video.season} E${video.episode} — ${video.title}` : meta.name || 'Video';
    try {
      const res = await tvApi('/api/tv/cast', {
        method: 'POST',
        body: {
          tvId: tv.id,
          stream: { url: stream.url, headers: (stream.behaviorHints && stream.behaviorHints.proxyHeaders && stream.behaviorHints.proxyHeaders.request) || undefined, title },
        },
      });
      S.casting = { tvId: tv.id, name: res.tv || tv.name };
      renderCastChip();
      toast(`Casting to ${S.casting.name}. Use the TV remote to control playback.`, 'success');
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  async function stopCast() {
    if (!S.casting) return;
    const current = S.casting;
    try {
      await tvApi('/api/tv/cast/control', { method: 'POST', body: { tvId: current.tvId, action: 'Stop' } });
      toast('Stopped casting.', '');
    } catch (err) {
      toast(err.message, 'error');
    }
    S.casting = null;
    renderCastChip();
  }

  // ---------- player ----------

  function getResumeMs(itemId, videoId, metaType) {
    const item = findLibraryItem(itemId);
    if (!item || !item.state) return 0;
    const state = item.state;
    const offset = Number(state.timeOffset) || 0;
    const duration = Number(state.duration) || 0;
    if (offset < 5000) return 0;
    if (duration > 0 && offset >= duration * 0.95) return 0;
    if (metaType === 'series') return state.video_id === videoId ? offset : 0;
    return state.video_id === videoId || state.video_id === itemId ? offset : 0;
  }

  function isHlsUrl(url) {
    try {
      return /\.m3u8$/i.test(new URL(url).pathname);
    } catch (err) {
      return /\.m3u8(\?|$)/i.test(String(url || ''));
    }
  }

  async function playStream(stream, detail, video) {
    if (!stream || !stream.playable) return;
    let relay;
    try {
      relay = await tvApi('/api/tv/relay', {
        method: 'POST',
        body: { url: stream.url, headers: (stream.behaviorHints && stream.behaviorHints.proxyHeaders && stream.behaviorHints.proxyHeaders.request) || undefined },
      });
    } catch (err) {
      toast(`Could not prepare this stream: ${err.message}`, 'error');
      return;
    }
    if (S.detail !== detail) return;
    const meta = detail.meta || {};
    const videoId = detail.selectedVideoId || meta.id;
    const title = video ? `${meta.name || 'Video'} · S${video.season} E${video.episode}${video.title ? ` — ${video.title}` : ''}` : meta.name || 'Video';
    const filenameHint = stream.behaviorHints && typeof stream.behaviorHints.filename === 'string' ? stream.behaviorHints.filename : '';
    openPlayer({
      path: relay.path,
      title,
      meta,
      videoId,
      season: video ? video.season : 0,
      episode: video ? video.episode : 0,
      isHls: isHlsUrl(stream.url) || /\.m3u8$/i.test(filenameHint),
      resumeMs: getResumeMs(meta.id, videoId, meta.type),
    });
  }

  function cleanupMedia() {
    const player = S.player;
    if (player && player.hls) {
      try {
        player.hls.destroy();
      } catch (err) {}
      player.hls = null;
    }
    const video = $('#video');
    try {
      video.pause();
    } catch (err) {}
    video.removeAttribute('src');
    try {
      video.load();
    } catch (err) {}
  }

  function openPlayer(opts) {
    cleanupMedia();
    const player = $('#player');
    const video = $('#video');
    const P = Object.assign({}, opts, { hls: null, lastReportAt: Date.now(), lastReportPos: 0, finishedSent: false, closing: false, durationMs: 0, resumeApplied: false });
    S.player = P;
    $('#player-title').textContent = P.title;
    $('#player-error').classList.add('hidden');
    $('#player-error-text').textContent = '';
    $('#player-spinner').classList.remove('hidden');
    $('#player-fill').style.width = '0%';
    $('#player-time').textContent = '0:00 / --:--';
    $('#player-toggle').textContent = 'Pause';
    player.classList.remove('hidden');
    const playerToggle = $('#player-toggle');
    if (playerToggle && playerToggle.matches && playerToggle.matches(FOCUSABLE)) focusEl(playerToggle);
    else player.focus({ preventScroll: true });

    if (P.isHls) {
      const Hls = window.Hls;
      if (Hls && Hls.isSupported()) {
        const hls = new Hls({ enableWorker: true });
        P.hls = hls;
        let retries = 0;
        hls.on(Hls.Events.ERROR, (_event, data) => {
          if (!data || !data.fatal || S.player !== P) return;
          if (data.type === Hls.ErrorTypes.NETWORK_ERROR && retries < 2) {
            retries += 1;
            try {
              hls.startLoad();
              return;
            } catch (err) {}
          }
          if (data.type === Hls.ErrorTypes.MEDIA_ERROR && retries < 2) {
            retries += 1;
            try {
              hls.recoverMediaError();
              return;
            } catch (err) {}
          }
          showPlayerError();
        });
        hls.loadSource(P.path);
        hls.attachMedia(video);
      } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
        video.src = P.path;
      } else {
        showPlayerError('This browser cannot play HLS (m3u8) streams. Go back and choose a direct MP4 source if one is available.');
        return;
      }
    } else {
      video.src = P.path;
    }
    const attempt = video.play();
    if (attempt && typeof attempt.catch === 'function') {
      attempt.catch(() => {
        const current = S.player;
        if (current === P && !P.closing) $('#player-toggle').textContent = 'Play';
      });
    }
  }

  function showPlayerError(message) {
    const P = S.player;
    if (!P) return;
    $('#player-spinner').classList.add('hidden');
    $('#player-error-text').textContent =
      message || 'This stream could not be played. The source may be offline, protected, or use a codec this TV browser cannot decode. Close the player and try another source.';
    $('#player-error').classList.remove('hidden');
    $('#player-toggle').textContent = 'Replay';
  }

  function updatePlayerUi() {
    if (!S.player) return;
    const video = $('#video');
    const duration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : (S.player.durationMs || 0) / 1000;
    const current = Number.isFinite(video.currentTime) ? video.currentTime : 0;
    $('#player-fill').style.width = duration > 0 ? `${Math.max(0, Math.min(100, (current / duration) * 100))}%` : '0%';
    $('#player-time').textContent = `${fmtTime(current)} / ${duration > 0 ? fmtTime(duration) : '--:--'}`;
  }

  function seekBy(seconds) {
    const video = $('#video');
    if (!S.player) return;
    const duration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : Infinity;
    const next = Math.max(0, Math.min(duration, (Number.isFinite(video.currentTime) ? video.currentTime : 0) + seconds));
    try {
      video.currentTime = next;
    } catch (err) {}
    updatePlayerUi();
  }

  function togglePlay() {
    const video = $('#video');
    const P = S.player;
    if (!P) return;
    if (video.ended) {
      try {
        video.currentTime = 0;
      } catch (err) {}
      P.finishedSent = false;
    }
    if (video.paused) {
      const attempt = video.play();
      if (attempt && typeof attempt.catch === 'function') attempt.catch(() => {});
    } else {
      video.pause();
    }
  }

  function adjustVolume(delta) {
    const video = $('#video');
    const next = Math.max(0, Math.min(1, Math.round((video.volume + delta) * 10) / 10));
    video.volume = next;
    video.muted = next === 0;
    toast(`Volume ${Math.round(next * 100)}%`, '');
  }

  function reportProgress(finished, useBeacon = false) {
    const P = S.player;
    if (!P) return Promise.resolve(null);
    const video = $('#video');
    const posMs = Math.max(0, Math.round((Number.isFinite(video.currentTime) ? video.currentTime : 0) * 1000));
    const duration = Number.isFinite(video.duration) && video.duration > 0 ? Math.round(video.duration * 1000) : P.durationMs || 0;
    if (!finished && duration <= 0) return Promise.resolve(null);
    if (!finished && posMs < 1500) return Promise.resolve(null);
    if (duration > 0) P.durationMs = duration;
    const payload = {
      item: {
        id: P.meta.id,
        name: P.meta.name || P.meta.id,
        type: P.meta.type || 'movie',
        poster: P.meta.poster || null,
        background: P.meta.background || null,
        logo: P.meta.logo || null,
      },
      videoId: P.videoId,
      season: P.season || 0,
      episode: P.episode || 0,
      positionMs: finished && P.durationMs ? P.durationMs : posMs,
      durationMs: P.durationMs || 0,
      finished: !!finished,
    };
    S.homeStale = true;
    if (useBeacon && navigator.sendBeacon) {
      try {
        const blob = new Blob([JSON.stringify(payload)], { type: 'application/json' });
        if (navigator.sendBeacon('/api/tv/progress', blob)) return Promise.resolve(null);
      } catch (err) {}
    }
    return tvApi('/api/tv/progress', { method: 'POST', body: payload }).catch(() => null);
  }

  async function closePlayer() {
    const P = S.player;
    if (!P || P.closing) return;
    P.closing = true;
    const video = $('#video');
    const posMs = Math.round((Number.isFinite(video.currentTime) ? video.currentTime : 0) * 1000);
    const duration = P.durationMs || 0;
    let pending = null;
    if (!P.finishedSent && (posMs > 1500 || (duration > 0 && posMs >= duration * 0.98))) {
      const finished = duration > 0 && posMs >= duration * 0.98;
      if (finished) P.finishedSent = true;
      pending = reportProgress(finished);
    }
    cleanupMedia();
    $('#player').classList.add('hidden');
    S.player = null;
    S.homeStale = true;
    refreshHomeQuiet();
    if (S.view === 'detail' && S.detail) focusDetailTarget(S.detail, 'streams');
    else focusAfterRender(() => {
      const view = $(`#view-${S.view}`);
      if (view) focusFirst(view);
    });
    if (pending) await pending;
  }

  function wireVideo() {
    const video = $('#video');
    video.addEventListener('loadedmetadata', () => {
      const P = S.player;
      if (!P) return;
      $('#player-spinner').classList.add('hidden');
      if (!P.resumeApplied) {
        P.resumeApplied = true;
        if (P.resumeMs > 5000 && Number.isFinite(video.duration) && P.resumeMs < video.duration * 1000 * 0.95) {
          try {
            video.currentTime = P.resumeMs / 1000;
            toast(`Resumed at ${fmtTime(P.resumeMs / 1000)}`, '');
          } catch (err) {}
        }
      }
      if (Number.isFinite(video.duration) && video.duration > 0) P.durationMs = Math.round(video.duration * 1000);
    });
    video.addEventListener('canplay', () => {
      if (S.player) $('#player-spinner').classList.add('hidden');
    });
    video.addEventListener('waiting', () => {
      const P = S.player;
      if (P && !P.closing) $('#player-spinner').classList.remove('hidden');
    });
    video.addEventListener('playing', () => {
      const P = S.player;
      if (!P) return;
      $('#player-spinner').classList.add('hidden');
      $('#player-toggle').textContent = 'Pause';
      P.finishedSent = false;
    });
    video.addEventListener('pause', () => {
      const P = S.player;
      if (!P || P.closing) return;
      $('#player-toggle').textContent = 'Play';
      if (!P.finishedSent) reportProgress(false);
    });
    video.addEventListener('timeupdate', () => {
      const P = S.player;
      if (!P) return;
      updatePlayerUi();
      const now = Date.now();
      if (!video.paused && now - P.lastReportAt > 15000) {
        const pos = Math.round(video.currentTime * 1000);
        if (Math.abs(pos - P.lastReportPos) > 3000) {
          P.lastReportAt = now;
          P.lastReportPos = pos;
          reportProgress(false);
        }
      }
    });
    video.addEventListener('ended', () => {
      const P = S.player;
      if (!P) return;
      $('#player-toggle').textContent = 'Replay';
      $('#player-spinner').classList.add('hidden');
      updatePlayerUi();
      if (!P.finishedSent) {
        P.finishedSent = true;
        reportProgress(true);
      }
    });
    video.addEventListener('error', () => {
      const P = S.player;
      if (!P || P.closing) return;
      showPlayerError();
    });
  }

  function renderNotReady(view) {
    const retry = el('button', { class: 'chip primary-chip', type: 'button', 'data-focusable': '', text: 'Check again' });
    retry.addEventListener('click', () => initSession());
    setChildren(view, 
      el(
        'div',
        { class: 'notready-card card' },
        el('h1', { text: 'Waiting for the host PC' }),
        el('p', { text: 'This screen is paired, but no Stremio account is connected on the host PC yet.' }),
        el('p', { text: 'On the PC, open the VidBridge dashboard at http://localhost:8099, sign in to your Stremio account (or turn on Demo mode). This screen will pick it up automatically.' }),
        retry,
      ),
    );
  }

  async function initSession() {
    let session;
    try {
      session = await tvApi('/api/tv/session');
    } catch (err) {
      const view = $('#view-notready');
      hideAllViews();
      view.classList.remove('hidden');
      setActiveNav(null);
      S.view = 'notready';
      S.ready = false;
      const retry = el('button', { class: 'chip primary-chip', type: 'button', 'data-focusable': '', text: 'Retry' });
      retry.addEventListener('click', () => initSession());
      setChildren(view, el('div', { class: 'notready-card card' }, el('h1', { text: 'Connection problem' }), el('p', { text: err.message }), retry));
      focusAfterRender(() => focusFirst(view));
      return;
    }
    S.session = session;
    $('#device-label').textContent = session.device ? session.device.name : '';
    if (!session.contentReady) {
      S.ready = false;
      await showView('notready');
      return;
    }
    S.ready = true;
    refreshCastTvs();
    await showView('home');
  }

  // Opened with /tv?diag=1: shows the last input events on screen and reports each one to the
  // server console (as a 404 /api/tv/diag/... request, which the [tv] logger prints).
  function setupDiag() {
    const box = document.createElement('div');
    box.style.cssText = 'position:fixed;left:12px;bottom:12px;z-index:99999;max-width:92vw;max-height:46vh;overflow:hidden;padding:10px 12px;border-radius:10px;background:rgba(0,0,0,0.82);color:#7cffb2;font:14px/1.35 Consolas,monospace;white-space:pre-wrap;word-break:break-all;pointer-events:none;';
    document.body.appendChild(box);
    const lines = [];
    let lastMoveAt = 0;
    let lastMoveX = -999;
    let lastMoveY = -999;
    let sent = 0;
    let moveSent = 0;
    function describe(node) {
      if (!node || !node.tagName) return 'none';
      let s = node.tagName.toLowerCase();
      if (typeof node.className === 'string' && node.className) s += '.' + node.className.split(/\s+/).slice(0, 2).join('.');
      if (node.id) s += '#' + node.id;
      return s;
    }
    function push(line, noisy) {
      lines.push(line);
      if (lines.length > 11) lines.shift();
      box.textContent = lines.join('\n');
      if (noisy) {
        if (moveSent >= 40) return;
        moveSent += 1;
      } else if (sent >= 300) {
        return;
      } else {
        sent += 1;
      }
      fetch('/api/tv/diag/' + encodeURIComponent(line)).catch((err) => {});
    }
    push('diag ' + Math.round(window.innerWidth) + 'x' + Math.round(window.innerHeight));
    document.addEventListener('keydown', (event) => {
      push('KD key=' + String(event.key) + ' code=' + String(event.keyCode || event.which) + ' ' + describe(event.target));
      setTimeout(() => { push('AF ' + describe(document.activeElement)); }, 80);
    }, true);
    document.addEventListener('keyup', (event) => {
      push('KU key=' + String(event.key) + ' code=' + String(event.keyCode || event.which));
    }, true);
    document.addEventListener('mousedown', (event) => {
      push('MD ' + Math.round(event.clientX) + ',' + Math.round(event.clientY) + ' ' + describe(event.target));
    }, true);
    document.addEventListener('click', (event) => {
      push('CL ' + Math.round(event.clientX) + ',' + Math.round(event.clientY) + ' ' + describe(event.target));
    }, true);
    document.addEventListener('mouseover', (event) => {
      push('MO ' + Math.round(event.clientX) + ',' + Math.round(event.clientY) + ' ' + describe(event.target), true);
    }, true);
    document.addEventListener('mousemove', (event) => {
      const now = Date.now();
      if (now - lastMoveAt < 450) return;
      lastMoveAt = now;
      const x = Math.round(event.clientX);
      const y = Math.round(event.clientY);
      const dx = x - lastMoveX;
      const dy = y - lastMoveY;
      lastMoveX = x;
      lastMoveY = y;
      push('MM ' + x + ',' + y + ' d=' + dx + ',' + dy, true);
    }, true);
  }

  // Some TV browsers have no D-pad events at all: the remote just nudges an on-screen mouse
  // pointer a few pixels per press. Translate those nudges into card-to-card focus moves and
  // turn clicks into "activate the focused item" so the remote behaves like a normal D-pad.
  function wantsPointerNav() {
    const ua = navigator.userAgent || '';
    return /iPad|SmartTV|SMART-TV|VIDAA|BRAVIA|Web0S|Tizen|HbbTV|AFT[BM]|Android TV/i.test(ua);
  }

  function setupVirtualPointer() {
    S.virtualPointer = true;
    document.body.classList.add('vb-pointer-nav');
    const STEP = 12;
    let accX = 0;
    let accY = 0;
    let lastX = null;
    let lastY = null;
    let synthClick = false;

    function step(dx, dy) {
      const ax = Math.abs(dx);
      const ay = Math.abs(dy);
      if (ax && ay) {
        if (ax >= ay) dy = 0;
        else dx = 0;
      }
      accX += dx;
      accY += dy;
      if (Math.abs(accX) >= Math.abs(accY) && Math.abs(accX) >= STEP) {
        accY = 0;
        const dir = accX > 0 ? 'right' : 'left';
        let n = Math.min(4, Math.floor(Math.abs(accX) / STEP));
        accX -= (accX > 0 ? 1 : -1) * n * STEP;
        for (let i = 0; i < n; i += 1) handleInputAction(dir);
      } else if (Math.abs(accY) >= STEP) {
        accX = 0;
        const dir = accY > 0 ? 'down' : 'up';
        let n = Math.min(4, Math.floor(Math.abs(accY) / STEP));
        accY -= (accY > 0 ? 1 : -1) * n * STEP;
        for (let i = 0; i < n; i += 1) handleInputAction(dir);
      }
    }

    document.addEventListener('mousemove', (event) => {
      const x = event.clientX;
      const y = event.clientY;
      if (lastX === null) {
        lastX = x;
        lastY = y;
        return;
      }
      const dx = x - lastX;
      const dy = y - lastY;
      lastX = x;
      lastY = y;
      if (dx || dy) step(dx, dy);
    }, true);

    document.addEventListener('mousedown', (event) => {
      if (synthClick) return;
      const target = event.target;
      if (target && target.closest && target.closest('input, textarea')) return;
      event.preventDefault();
      event.stopPropagation();
    }, true);

    document.addEventListener('click', (event) => {
      if (synthClick) return;
      const raw = event.target;
      if (raw && raw.closest && raw.closest('input, textarea')) return;
      event.preventDefault();
      event.stopPropagation();
      let target = S.focusTarget;
      const usable = target && document.documentElement.contains(target) && target.matches && target.matches(FOCUSABLE) && target.offsetParent !== null && target.closest('.hidden') === null;
      if (!usable) {
        target = document.activeElement && document.activeElement.matches && document.activeElement.matches(FOCUSABLE) ? document.activeElement : null;
      }
      if (target) {
        synthClick = true;
        try {
          target.click();
        } finally {
          synthClick = false;
        }
      }
    }, true);
  }

  function wire() {
    if (/[?&]diag=1/.test(window.location.search)) setupDiag();
    for (const button of $$('.nav-btn')) {
      button.addEventListener('click', () => {
        if (S.player) return;
        showView(button.dataset.nav);
      });
    }
    $('#player-close').addEventListener('click', closePlayer);
    $('#player-back10').addEventListener('click', () => seekBy(-10));
    $('#player-fwd10').addEventListener('click', () => seekBy(10));
    $('#player-toggle').addEventListener('click', togglePlay);
    $('#video').addEventListener('click', () => {
      if (S.player) togglePlay();
    });
    $('#cast-stop-btn').addEventListener('click', stopCast);
    wireVideo();
    document.addEventListener('keydown', onKeyDown, true);
    if (wantsPointerNav()) {
      setupVirtualPointer();
    } else {
      // Real mice/tablets: hovering a control moves focus to it. Only react to real pointer
      // movement, not elements scrolling under a stationary cursor.
      let pointerX = -1;
      let pointerY = -1;
      document.addEventListener('mousemove', (event) => {
        pointerX = event.clientX;
        pointerY = event.clientY;
      }, true);
      document.addEventListener('mouseover', (event) => {
        if (S.player) return;
        if (pointerX < 0 || Math.abs(event.clientX - pointerX) > 1 || Math.abs(event.clientY - pointerY) > 1) return;
        const target = event.target && event.target.closest ? event.target.closest(FOCUSABLE) : null;
        if (!target || target === document.activeElement) return;
        try {
          target.focus({ preventScroll: true });
        } catch (err) {
          try {
            target.focus();
          } catch (err) {}
        }
      });
    }
    window.addEventListener('pagehide', () => {
      if (S.player && !S.player.finishedSent) reportProgress(false, true);
    });
    document.addEventListener('visibilitychange', () => {
      if (document.hidden && S.player && !S.player.finishedSent) reportProgress(false, true);
    });
  }

  setInterval(() => {
    if (S.view !== 'notready' || document.hidden) return;
    tvApi('/api/tv/session')
      .then((session) => {
        if (!session || !session.contentReady || S.view !== 'notready') return;
        S.session = session;
        S.ready = true;
        $('#device-label').textContent = session.device ? session.device.name : '';
        refreshCastTvs();
        showView('home');
      })
      .catch(() => {});
  }, 4000);

  wire();
  initSession();
  // Signals the ES5 watchdog in tv.html that the portal script parsed and started.
  window.__vbBooted = true;
  const bootError = document.getElementById('vb-boot-error');
  if (bootError) bootError.remove();
})();
