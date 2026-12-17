export class StremioError extends Error {
  constructor(message, { status = 400, network = false } = {}) {
    super(message);
    this.name = 'StremioError';
    this.status = status;
    this.network = network;
  }
}

export class StremioClient {
  constructor({ baseUrl = 'https://api.strem.io/api/' } = {}) {
    this.baseUrl = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;
  }

  async call(method, params = {}) {
    let res;
    try {
      res = await fetch(this.baseUrl + method, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(params),
        signal: AbortSignal.timeout(25000),
      });
    } catch (err) {
      const reason = err.name === 'TimeoutError' ? 'timeout' : err.message;
      throw new StremioError(`Could not reach Stremio (${reason})`, { status: 502, network: true });
    }
    let body;
    try {
      body = JSON.parse(await res.text());
    } catch {
      throw new StremioError(`Stremio returned an unexpected response (HTTP ${res.status})`, { status: 502, network: true });
    }
    if (body && body.error) {
      throw new StremioError(body.error.message || body.error.code || 'Stremio request failed', { status: 401 });
    }
    if (!res.ok) {
      throw new StremioError(`Stremio request failed (HTTP ${res.status})`, { status: 502, network: true });
    }
    return body.result ?? body;
  }

  async login(email, password) {
    const result = await this.call('login', { email, password });
    const authKey = result?.authKey;
    if (typeof authKey !== 'string' || !authKey) {
      throw new StremioError('Stremio did not return a session key for this account');
    }
    return { authKey, user: result.user || null };
  }

  async addonCollectionGet(authKey) {
    const result = await this.call('addonCollectionGet', { authKey, update: true, addFromURL: [] });
    return {
      addons: Array.isArray(result?.addons) ? result.addons : [],
      lastModified: result?.lastModified || null,
    };
  }

  async addonCollectionSet(authKey, addons) {
    return this.call('addonCollectionSet', { authKey, addons });
  }

  async datastoreGet(authKey, collection = 'libraryItem') {
    const result = await this.call('datastoreGet', { authKey, collection, all: true });
    if (Array.isArray(result)) return result;
    if (Array.isArray(result?.library)) return result.library;
    if (Array.isArray(result?.items)) return result.items;
    return [];
  }

  async datastorePut(authKey, collection, changes) {
    return this.call('datastorePut', { authKey, collection, changes });
  }

  async getUser(authKey) {
    return this.call('getUser', { authKey });
  }

  async logout(authKey) {
    return this.call('logout', { authKey });
  }
}
