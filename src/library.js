import { HttpError } from './util.js';

function toNumber(value, fallback = 0) {
  const num = Number(value);
  return Number.isFinite(num) ? num : fallback;
}

function normalizeItem(raw) {
  if (!raw || typeof raw !== 'object' || typeof raw._id !== 'string') return null;
  return {
    ...raw,
    state: raw.state && typeof raw.state === 'object' ? raw.state : {},
    removed: !!raw.removed,
  };
}

function buildNextState(existing, { videoId, season, episode, positionMs, durationMs, finished, now, type }) {
  const prev = { ...existing };
  const sameVideo = prev.video_id === videoId;
  const prevOffset = sameVideo ? toNumber(prev.timeOffset) : 0;
  const prevDuration = toNumber(prev.duration);
  const effectiveDuration = durationMs > 0 ? durationMs : prevDuration;
  const prevOverall = toNumber(prev.overallTimeWatched);
  let delta = finished ? Math.max(0, effectiveDuration - Math.min(prevOffset, effectiveDuration)) : Math.max(0, positionMs - prevOffset);
  if (effectiveDuration > 0) delta = Math.min(delta, Math.max(0, effectiveDuration - Math.min(prevOffset, effectiveDuration)));
  const state = {
    ...prev,
    video_id: videoId,
    season,
    episode,
    duration: effectiveDuration,
    timeOffset: finished ? effectiveDuration || positionMs : positionMs,
    timeWatched: Math.max(sameVideo ? toNumber(prev.timeWatched) : 0, positionMs),
    overallTimeWatched: prevOverall + delta,
    lastWatched: now,
    noNotif: prev.noNotif ?? false,
  };
  if (finished) {
    state.watched = now;
    state.flaggedWatched = 1;
    state.timesWatched = type === 'series' ? toNumber(prev.timesWatched) : toNumber(prev.timesWatched) + 1;
    if (effectiveDuration > 0) state.timeWatched = Math.max(state.timeWatched, effectiveDuration);
  } else {
    state.flaggedWatched = toNumber(prev.flaggedWatched);
    state.timesWatched = toNumber(prev.timesWatched);
  }
  return state;
}

export class LibraryManager {
  constructor({ store, stremio }) {
    this.store = store;
    this.stremio = stremio;
    this.chain = Promise.resolve();
    this.lastError = null;
  }

  listKey() {
    return this.store.get().demo ? 'demoLibrary' : 'library';
  }

  items() {
    return this.store.get()[this.listKey()] || [];
  }

  visibleItems() {
    return this.items().filter((item) => item && !item.removed);
  }

  sortedItems() {
    return this.visibleItems()
      .slice()
      .sort((a, b) => Date.parse(b._mtime || 0) - Date.parse(a._mtime || 0));
  }

  continueWatching() {
    return this.visibleItems()
      .filter((item) => {
        const state = item.state || {};
        const offset = toNumber(state.timeOffset);
        const duration = toNumber(state.duration);
        return offset > 30000 && (duration <= 0 || offset < duration * 0.95);
      })
      .sort((a, b) => Date.parse(b.state?.lastWatched || b._mtime || 0) - Date.parse(a.state?.lastWatched || a._mtime || 0));
  }

  async sync() {
    const state = this.store.get();
    const authKey = state.authKey;
    if (!authKey) throw new Error('Not signed in to Stremio');
    const raw = await this.stremio.datastoreGet(authKey);
    const items = raw
      .map(normalizeItem)
      .filter((item) => item && !item.removed && !item.temp);
    const now = new Date().toISOString();
    this.store.update((s) => {
      if (s.authKey !== authKey || s.demo) return;
      s.library = items;
      s.libraryUpdatedAt = now;
    });
    this.lastError = null;
    return items.length;
  }

  push(changes) {
    const state = this.store.get();
    if (state.demo || !state.authKey) return Promise.resolve({ pushed: false });
    const authKey = state.authKey;
    const run = async () => {
      await this.stremio.datastorePut(authKey, 'libraryItem', changes);
    };
    const attempt = this.chain.then(run, run);
    this.chain = attempt.catch(() => {});
    return attempt.then(
      () => {
        this.lastError = null;
        return { pushed: true };
      },
      (err) => {
        this.lastError = err.message;
        return { pushed: false, error: err.message };
      },
    );
  }

  async saveProgress(payload) {
    const info = payload?.item || {};
    const id = String(info.id || info._id || '').trim().slice(0, 200);
    if (!id) throw new HttpError(400, 'A library item id is required');
    const videoId = String(payload.videoId || id).slice(0, 200);
    const season = Math.max(0, Math.floor(toNumber(payload.season)));
    const episode = Math.max(0, Math.floor(toNumber(payload.episode)));
    const durationMs = Math.max(0, Math.round(toNumber(payload.durationMs)));
    let positionMs = Math.max(0, Math.round(toNumber(payload.positionMs)));
    if (durationMs > 0) positionMs = Math.min(positionMs, durationMs);
    const finished = !!payload.finished;
    const listKey = this.listKey();
    const now = new Date().toISOString();
    let saved = null;

    this.store.update((s) => {
      const list = s[listKey] || (s[listKey] = []);
      const index = list.findIndex((item) => item && item._id === id);
      const existing = index >= 0 ? list[index] : null;
      const base = existing
        ? { ...existing }
        : {
            _id: id,
            name: String(info.name || id).slice(0, 300),
            type: String(info.type || 'movie').slice(0, 40),
            poster: info.poster || null,
            background: info.background || null,
            logo: info.logo || null,
            _ctime: now,
            removed: false,
            temp: false,
            state: {},
          };
      if (info.name) base.name = String(info.name).slice(0, 300);
      if (info.type) base.type = String(info.type).slice(0, 40);
      if (info.poster) base.poster = String(info.poster);
      if (info.background) base.background = String(info.background);
      if (info.logo) base.logo = String(info.logo);
      base.removed = false;
      base.temp = false;
      base._mtime = now;
      base.state = buildNextState(base.state || {}, { videoId, season, episode, positionMs, durationMs, finished, now, type: base.type });
      if (index >= 0) list[index] = base;
      else list.unshift(base);
      saved = base;
    });

    let remoteError = null;
    if (!this.store.get().demo) {
      const result = await this.push([saved]);
      if (result.error) remoteError = result.error;
    }
    return { item: saved, remoteError };
  }

  async remove(id) {
    const itemId = String(id || '').trim();
    if (!itemId) throw new HttpError(400, 'An item id is required');
    const listKey = this.listKey();
    const state = this.store.get();
    const existing = (state[listKey] || []).find((item) => item && item._id === itemId && !item.removed);
    if (!existing) throw new HttpError(404, 'That title is not in the library');
    const now = new Date().toISOString();
    const removed = { ...existing, removed: true, _mtime: now };
    this.store.update((s) => {
      s[listKey] = (s[listKey] || []).filter((item) => item && item._id !== itemId);
    });
    let remoteError = null;
    if (!this.store.get().demo) {
      const result = await this.push([removed]);
      if (result.error) remoteError = result.error;
    }
    return { remoteError };
  }
}
