const REQUEST_TIMEOUT_MS = 12000;

export function normalizeTransportUrl(input) {
  if (typeof input !== 'string' || !input.trim()) throw new Error('Add-on URL is required');
  let value = input.trim();
  if (/^stremio:\/\//i.test(value)) value = `https://${value.slice('stremio://'.length)}`;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) value = `https://${value}`;
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error('That does not look like a valid add-on URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Add-on URLs must use http or https');
  }
  parsed.hash = '';
  let pathname = parsed.pathname.replace(/\/+$/, '');
  if (!/\/manifest\.json$/i.test(pathname)) pathname = `${pathname}/manifest.json`;
  parsed.pathname = pathname;
  return parsed.toString();
}

export function normalizeManifest(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (typeof raw.id !== 'string' || !raw.id || typeof raw.name !== 'string' || !raw.name) return null;
  return {
    ...raw,
    types: Array.isArray(raw.types) ? raw.types : [],
    resources: Array.isArray(raw.resources) ? raw.resources : [],
    catalogs: Array.isArray(raw.catalogs) ? raw.catalogs : [],
  };
}

async function fetchJson(url, { timeoutMs = 10000, headers = {} } = {}) {
  let res;
  try {
    res = await fetch(url, {
      headers: { accept: 'application/json', 'user-agent': 'VidBridge/1.0', ...headers },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const reason = err.name === 'TimeoutError' ? 'request timed out' : err.cause?.code || err.message || 'network error';
    throw new Error(reason);
  }
  let text = '';
  try {
    text = await res.text();
  } catch {}
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  try {
    return JSON.parse(text);
  } catch {
    throw new Error('Add-on returned invalid JSON');
  }
}

export async function fetchManifest(inputUrl) {
  const transportUrl = normalizeTransportUrl(inputUrl);
  const raw = await fetchJson(transportUrl);
  const manifest = normalizeManifest(raw);
  if (!manifest) throw new Error('That URL is not a valid Stremio add-on manifest');
  return { transportUrl, transportName: 'http', manifest, flags: {} };
}

function encodeExtras(extras) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(extras)) {
    if (value === undefined || value === null || value === '') continue;
    params.set(key, String(value));
  }
  return params.toString();
}

export function addonRequestUrl(transportUrl, resource, type, id, extras = {}) {
  const base = normalizeTransportUrl(transportUrl).replace(/\/manifest\.json$/i, '');
  let path = `/${encodeURIComponent(resource)}/${encodeURIComponent(type)}/${encodeURIComponent(id)}`;
  const query = encodeExtras(extras);
  if (query) path += `/${query}`;
  return `${base}${path}.json`;
}

export function isSupported(manifest, resource, type, id) {
  if (!manifest) return false;
  if (resource === 'catalog' && Array.isArray(manifest.catalogs)) {
    return manifest.catalogs.some((catalog) => catalog && catalog.type === type && catalog.id === id);
  }
  const resources = Array.isArray(manifest.resources) ? manifest.resources : [];
  const matched = resources.find((entry) => entry === resource || (entry && entry.name === resource));
  if (!matched) return false;
  if (typeof matched === 'string') return secondaryMatch(manifest.types, manifest.idPrefixes, type, id);
  return secondaryMatch(matched.types || manifest.types, matched.idPrefixes || manifest.idPrefixes, type, id);
}

function secondaryMatch(types, idPrefixes, type, id) {
  if (!Array.isArray(types) || !types.includes(type)) return false;
  if (Array.isArray(idPrefixes) && idPrefixes.length) {
    return idPrefixes.some((prefix) => String(id).startsWith(prefix));
  }
  return true;
}

export function catalogExtras(catalog) {
  let raw = catalog?.extra;
  if (raw && !Array.isArray(raw)) raw = [raw];
  if (Array.isArray(raw) && raw.length) {
    return raw
      .filter((entry) => entry && typeof entry.name === 'string' && entry.name)
      .map((entry) => ({
        name: entry.name,
        isRequired: !!entry.isRequired,
        options: Array.isArray(entry.options) ? entry.options.map((opt) => String(opt)) : [],
      }));
  }
  const supported = Array.isArray(catalog?.extraSupported) ? catalog.extraSupported : [];
  const required = Array.isArray(catalog?.extraRequired) ? catalog.extraRequired : [];
  return supported
    .filter((name) => typeof name === 'string' && name)
    .map((name) => ({ name, isRequired: required.includes(name), options: [] }));
}

export function catalogSupports(catalog, name) {
  return catalogExtras(catalog).some((entry) => entry.name === name);
}

async function requestAddon(descriptor, resource, type, id, extras) {
  const url = addonRequestUrl(descriptor.transportUrl, resource, type, id, extras);
  return fetchJson(url, { timeoutMs: REQUEST_TIMEOUT_MS });
}

export async function requestCatalog(descriptor, catalog, { skip = 0, genre, search } = {}) {
  const extras = {};
  if (search && catalogSupports(catalog, 'search')) extras.search = search;
  if (genre && catalogSupports(catalog, 'genre')) extras.genre = genre;
  if (skip > 0 && catalogSupports(catalog, 'skip')) extras.skip = String(skip);
  const json = await requestAddon(descriptor, 'catalog', catalog.type, catalog.id, extras);
  const metas = Array.isArray(json?.metas) ? json.metas : [];
  return metas.filter((meta) => meta && typeof meta === 'object' && meta.id && meta.name);
}

export async function requestMeta(descriptor, type, id) {
  const json = await requestAddon(descriptor, 'meta', type, id, {});
  return json?.meta && typeof json.meta === 'object' ? json.meta : null;
}

export async function requestStreams(descriptor, type, id) {
  const json = await requestAddon(descriptor, 'stream', type, id, {});
  return Array.isArray(json?.streams) ? json.streams : [];
}

function catalogDef(descriptor, catalog) {
  const manifest = descriptor.manifest || {};
  const extras = catalogExtras(catalog);
  return {
    addon: descriptor.transportUrl,
    addonName: manifest.name || 'Add-on',
    addonLogo: manifest.logo || null,
    id: catalog.id,
    type: catalog.type,
    name: catalog.name || catalog.id,
    extras,
    searchable: extras.some((entry) => entry.name === 'search'),
    genres: (extras.find((entry) => entry.name === 'genre')?.options || []).slice(0, 40),
    logo: manifest.logo || null,
  };
}

function catalogKey(addon, type, id) {
  return `${addon}|${type}|${id}`;
}

export class ContentService {
  constructor({ store, demo }) {
    this.store = store;
    this.demo = demo;
  }

  get isDemo() {
    return !!this.store.get().demo;
  }

  addonDefs() {
    return this.store.get().addons || [];
  }

  listCatalogs() {
    if (this.isDemo) return this.demo.listCatalogs();
    const defs = [];
    for (const descriptor of this.addonDefs()) {
      for (const catalog of descriptor.manifest?.catalogs || []) {
        if (!catalog || !catalog.id || !catalog.type) continue;
        defs.push(catalogDef(descriptor, catalog));
      }
    }
    return defs;
  }

  findCatalog(addon, id, type) {
    const descriptor = this.addonDefs().find((d) => d.transportUrl === addon);
    if (!descriptor) return null;
    const catalog = (descriptor.manifest?.catalogs || []).find((c) => c && c.id === id && c.type === type);
    if (!catalog) return null;
    return { descriptor, catalog };
  }

  async homeRows() {
    if (this.isDemo) return this.demo.homeRows();
    const picks = [];
    const seen = new Set();
    for (const descriptor of this.addonDefs()) {
      for (const catalog of descriptor.manifest?.catalogs || []) {
        if (!catalog || !catalog.id || !catalog.type) continue;
        const extras = catalogExtras(catalog);
        if (extras.some((entry) => entry.isRequired)) continue;
        const key = catalogKey(descriptor.transportUrl, catalog.type, catalog.id);
        if (seen.has(key)) continue;
        seen.add(key);
        picks.push({ descriptor, catalog, def: catalogDef(descriptor, catalog) });
        if (picks.length >= 4) break;
      }
      if (picks.length >= 4) break;
    }
    const results = await Promise.allSettled(
      picks.map(async (pick) => {
        const metas = await requestCatalog(pick.descriptor, pick.catalog, {});
        return { ...pick.def, metas: metas.slice(0, 24) };
      }),
    );
    return results
      .filter((result) => result.status === 'fulfilled' && result.value.metas.length > 0)
      .map((result) => result.value);
  }

  async catalog({ addon, id, type, skip = 0, genre, search }) {
    if (this.isDemo) return this.demo.catalog({ addon, id, type, skip, genre, search });
    const found = this.findCatalog(addon, id, type);
    if (!found) {
      const err = new Error('Catalog not found');
      err.status = 404;
      throw err;
    }
    const safeSkip = Number.isFinite(skip) && skip > 0 ? Math.floor(skip) : 0;
    const metas = await requestCatalog(found.descriptor, found.catalog, {
      skip: safeSkip,
      genre: typeof genre === 'string' ? genre : undefined,
      search: typeof search === 'string' ? search : undefined,
    });
    return { metas, hasMore: metas.length >= 20, nextSkip: safeSkip + metas.length };
  }

  async search(query) {
    const q = String(query || '').trim().slice(0, 80);
    if (!q) return [];
    if (this.isDemo) return this.demo.search(q);
    const tasks = [];
    for (const descriptor of this.addonDefs()) {
      for (const catalog of descriptor.manifest?.catalogs || []) {
        if (!catalog || !catalog.id || !catalog.type) continue;
        if (!catalogSupports(catalog, 'search')) continue;
        tasks.push(requestCatalog(descriptor, catalog, { search: q }));
      }
    }
    if (!tasks.length) return [];
    const results = await Promise.allSettled(tasks);
    const seen = new Set();
    const metas = [];
    for (const result of results) {
      if (result.status !== 'fulfilled') continue;
      for (const meta of result.value) {
        const key = `${meta.type || 'movie'}:${meta.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        metas.push(meta);
        if (metas.length >= 80) return metas;
      }
    }
    return metas;
  }

  async meta(type, id) {
    if (this.isDemo) return this.demo.meta(type, id);
    const candidates = this.addonDefs().filter((descriptor) => isSupported(descriptor.manifest, 'meta', type, id));
    if (!candidates.length) return null;
    const results = await Promise.allSettled(candidates.map((descriptor) => requestMeta(descriptor, type, id)));
    for (let i = 0; i < results.length; i += 1) {
      const result = results[i];
      if (result.status === 'fulfilled' && result.value) {
        return { meta: result.value, addonName: candidates[i].manifest?.name || 'Add-on', addon: candidates[i].transportUrl };
      }
    }
    return null;
  }

  async streams(type, id) {
    if (this.isDemo) return this.demo.streams(type, id);
    const candidates = this.addonDefs().filter((descriptor) => isSupported(descriptor.manifest, 'stream', type, id));
    const results = await Promise.allSettled(candidates.map((descriptor) => requestStreams(descriptor, type, id)));
    const streams = [];
    for (let i = 0; i < results.length; i += 1) {
      const result = results[i];
      if (result.status !== 'fulfilled' || !Array.isArray(result.value)) continue;
      const descriptor = candidates[i];
      result.value.forEach((stream, index) => {
        if (!stream || typeof stream !== 'object') return;
        const playable = typeof stream.url === 'string' && /^https?:\/\//i.test(stream.url);
        streams.push({
          ...stream,
          key: `${i}-${index}`,
          addonName: descriptor.manifest?.name || 'Add-on',
          addonId: descriptor.manifest?.id || null,
          addonLogo: descriptor.manifest?.logo || null,
          playable,
        });
      });
      if (streams.length >= 150) break;
    }
    return streams.slice(0, 200);
  }
}
