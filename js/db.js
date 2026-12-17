/* Mug Master - local storage.
 * Attacks live in IndexedDB (they can run to thousands of rows).
 * Settings live in localStorage. */
(function () {
  const DB_NAME = 'mugmaster';
  const DB_VER = 2;   // 2: adds the 'kv' cache store (company lists etc.)
  let dbPromise = null;

  function open() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VER);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('attacks')) {
          const s = db.createObjectStore('attacks', { keyPath: 'id' });
          s.createIndex('started', 'started');
        }
        if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return dbPromise;
  }

  function tx(mode, fn, storeName) {
    storeName = storeName || 'attacks';
    return open().then(db => new Promise((resolve, reject) => {
      const t = db.transaction(storeName, mode);
      const store = t.objectStore(storeName);
      let result;
      Promise.resolve(fn(store)).then(r => { result = r; });
      t.oncomplete = () => resolve(result);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error);
    }));
  }

  function reqP(r) {
    return new Promise((resolve, reject) => { r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
  }

  const DB = {
    getAll() { return tx('readonly', s => reqP(s.getAll())); },
    putMany(rows) { return tx('readwrite', s => { rows.forEach(r => s.put(r)); }); },
    put(row) { return tx('readwrite', s => { s.put(row); }); },
    clear() { return tx('readwrite', s => { s.clear(); }); },
    /* Simple key/value cache for bigger things than localStorage should hold. */
    kvGet(key) { return tx('readonly', s => reqP(s.get(key)), 'kv'); },
    kvSet(key, value) { return tx('readwrite', s => { s.put(value, key); }, 'kv'); },
  };

  const PREFIX = 'mm.';
  const Settings = {
    get(k, def) {
      const v = localStorage.getItem(PREFIX + k);
      if (v === null) return def;
      try { return JSON.parse(v); } catch { return def; }
    },
    set(k, v) { localStorage.setItem(PREFIX + k, JSON.stringify(v)); },
    remove(k) { localStorage.removeItem(PREFIX + k); },
  };

  window.MM = window.MM || {};
  window.MM.DB = DB;
  window.MM.Settings = Settings;
})();
