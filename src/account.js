import { normalizeTransportUrl, normalizeManifest, fetchManifest } from './addons.js';

export async function syncAddons({ store, stremio }) {
  const state = store.get();
  const authKey = state.authKey;
  if (!authKey) throw new Error('Not signed in to Stremio');
  const result = await stremio.addonCollectionGet(authKey);
  const candidates = [];
  const seen = new Set();
  for (const raw of result.addons) {
    if (!raw || typeof raw.transportUrl !== 'string') continue;
    let transportUrl;
    try {
      transportUrl = normalizeTransportUrl(raw.transportUrl);
    } catch {
      continue;
    }
    if (seen.has(transportUrl)) continue;
    seen.add(transportUrl);
    candidates.push({ raw, transportUrl });
  }
  const settled = await Promise.allSettled(
    candidates.map(async ({ raw, transportUrl }) => {
      let manifest = normalizeManifest(raw.manifest);
      if (!manifest) {
        try {
          manifest = (await fetchManifest(transportUrl)).manifest;
        } catch {
          return null;
        }
      }
      return {
        transportUrl,
        transportName: 'http',
        manifest,
        flags: raw.flags && typeof raw.flags === 'object' ? raw.flags : {},
      };
    }),
  );
  const addons = [];
  let skipped = 0;
  for (const entry of settled) {
    if (entry.status === 'fulfilled' && entry.value) addons.push(entry.value);
    else skipped += 1;
  }
  const now = new Date().toISOString();
  store.update((s) => {
    if (s.authKey !== authKey) return;
    s.addons = addons;
    s.addonsUpdatedAt = now;
  });
  return { count: addons.length, skipped, lastModified: result.lastModified };
}

export async function loginAccount({ store, stremio, library }, email, password) {
  const result = await stremio.login(email, password);
  store.update((s) => {
    s.authKey = result.authKey;
    s.user = result.user || { email };
    s.demo = false;
    s.addons = [];
    s.addonsUpdatedAt = null;
    s.library = [];
    s.libraryUpdatedAt = null;
  });
  const warnings = [];
  try {
    await syncAddons({ store, stremio });
  } catch (err) {
    warnings.push(`Add-ons could not be synced yet: ${err.message}`);
  }
  try {
    await library.sync();
  } catch (err) {
    warnings.push(`Library could not be synced yet: ${err.message}`);
  }
  return { user: result.user || { email }, warnings };
}

export async function syncAll({ store, stremio, library }) {
  const warnings = [];
  let addons = null;
  let libraryCount = null;
  try {
    addons = await syncAddons({ store, stremio });
  } catch (err) {
    warnings.push(`Add-ons: ${err.message}`);
  }
  try {
    libraryCount = await library.sync();
  } catch (err) {
    warnings.push(`Library: ${err.message}`);
  }
  return { addons, libraryCount, warnings };
}

export async function logoutAccount({ store, stremio }) {
  const state = store.get();
  const authKey = state.authKey;
  if (authKey) {
    try {
      await stremio.logout(authKey);
    } catch {}
  }
  store.update((s) => {
    s.authKey = null;
    s.user = null;
    s.demo = false;
    s.addons = [];
    s.addonsUpdatedAt = null;
    s.library = [];
    s.libraryUpdatedAt = null;
    s.demoLibrary = [];
  });
}
