import fs from 'node:fs';
import path from 'node:path';

function defaults() {
  return {
    version: 1,
    authKey: null,
    user: null,
    demo: false,
    addons: [],
    addonsUpdatedAt: null,
    library: [],
    libraryUpdatedAt: null,
    demoLibrary: [],
    devices: [],
    blockedAutoPairIps: [],
    settings: { autoPair: true },
    pairing: { code: null, expiresAt: 0 },
  };
}

export class Store {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.file = path.join(dataDir, 'config.json');
    fs.mkdirSync(dataDir, { recursive: true });
    this.data = this.load();
  }

  load() {
    let raw;
    try {
      raw = fs.readFileSync(this.file, 'utf8');
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
      return defaults();
    }
    try {
      const parsed = JSON.parse(raw);
      const base = defaults();
      return {
        ...base,
        ...parsed,
        settings: { ...base.settings, ...(parsed.settings || {}) },
        pairing: { ...base.pairing, ...(parsed.pairing || {}) },
        addons: Array.isArray(parsed.addons) ? parsed.addons : [],
        library: Array.isArray(parsed.library) ? parsed.library : [],
        demoLibrary: Array.isArray(parsed.demoLibrary) ? parsed.demoLibrary : [],
        devices: Array.isArray(parsed.devices) ? parsed.devices : [],
        blockedAutoPairIps: Array.isArray(parsed.blockedAutoPairIps) ? parsed.blockedAutoPairIps : [],
      };
    } catch {
      try {
        fs.copyFileSync(this.file, `${this.file}.corrupt-${Date.now()}`);
      } catch {}
      return defaults();
    }
  }

  get() {
    return this.data;
  }

  save() {
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, this.file);
    try {
      fs.chmodSync(this.file, 0o600);
    } catch {}
  }

  update(mutator) {
    mutator(this.data);
    this.save();
    return this.data;
  }
}
