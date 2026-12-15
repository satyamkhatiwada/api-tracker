// Tiny IndexedDB wrapper. All extension pages (service worker, dashboard, offscreen)
// share the extension origin, so they all read and write the same database.
//
// Stores:
//   sessions  { id, name, tabId, startUrl, startedAt, endedAt, stats, recording }
//   events    { id, sessionId, kind: 'network' | 'action' | 'console' | 'screenshot' | 'navigation', ts, ... }
//   blobs     { id, sessionId, kind: 'image' | 'video', dataUrl | blob }

const DB_NAME = 'api-tracker';
const DB_VERSION = 1;
let dbPromise = null;

function open() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const d = req.result;
      if (!d.objectStoreNames.contains('sessions')) d.createObjectStore('sessions', { keyPath: 'id' });
      for (const name of ['events', 'blobs']) {
        if (!d.objectStoreNames.contains(name)) {
          d.createObjectStore(name, { keyPath: 'id' }).createIndex('sessionId', 'sessionId');
        }
      }
    };
    req.onsuccess = () => {
      const d = req.result;
      d.onversionchange = () => {
        d.close();
        dbPromise = null;
      };
      resolve(d);
    };
    req.onerror = () => {
      dbPromise = null;
      reject(req.error);
    };
  });
  return dbPromise;
}

const result = (r) =>
  new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });

const complete = (t) =>
  new Promise((resolve, reject) => {
    t.oncomplete = () => resolve();
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error || new Error('Transaction aborted'));
  });

export const db = {
  async get(store, key) {
    const d = await open();
    return result(d.transaction(store).objectStore(store).get(key));
  },

  async put(store, value) {
    const d = await open();
    const t = d.transaction(store, 'readwrite');
    t.objectStore(store).put(value);
    await complete(t);
    return value;
  },

  async putMany(store, values) {
    if (!values.length) return;
    const d = await open();
    const t = d.transaction(store, 'readwrite');
    const s = t.objectStore(store);
    for (const v of values) s.put(v);
    await complete(t);
  },

  async all(store) {
    const d = await open();
    return result(d.transaction(store).objectStore(store).getAll());
  },

  async bySession(store, sessionId) {
    const d = await open();
    return result(d.transaction(store).objectStore(store).index('sessionId').getAll(sessionId));
  },

  async delete(store, key) {
    const d = await open();
    const t = d.transaction(store, 'readwrite');
    t.objectStore(store).delete(key);
    await complete(t);
  },

  /** Deletes a session together with all of its events, screenshots and video. */
  async deleteSession(sessionId) {
    const d = await open();
    const t = d.transaction(['sessions', 'events', 'blobs'], 'readwrite');
    t.objectStore('sessions').delete(sessionId);
    for (const name of ['events', 'blobs']) {
      const store = t.objectStore(name);
      const req = store.index('sessionId').openKeyCursor(IDBKeyRange.only(sessionId));
      req.onsuccess = () => {
        const cursor = req.result;
        if (cursor) {
          store.delete(cursor.primaryKey);
          cursor.continue();
        }
      };
    }
    await complete(t);
  },

  /**
   * Empties a session but keeps the session itself. keepMedia keeps screenshots
   * (their events and images) and the video; otherwise everything is deleted.
   */
  async clearSession(sessionId, { keepMedia = false } = {}) {
    const d = await open();
    const t = d.transaction(['events', 'blobs'], 'readwrite');
    const events = t.objectStore('events');
    const req = events.index('sessionId').openCursor(IDBKeyRange.only(sessionId));
    req.onsuccess = () => {
      const cursor = req.result;
      if (!cursor) return;
      if (!(keepMedia && cursor.value.kind === 'screenshot')) cursor.delete();
      cursor.continue();
    };
    if (!keepMedia) {
      const blobs = t.objectStore('blobs');
      const breq = blobs.index('sessionId').openKeyCursor(IDBKeyRange.only(sessionId));
      breq.onsuccess = () => {
        const cursor = breq.result;
        if (cursor) {
          blobs.delete(cursor.primaryKey);
          cursor.continue();
        }
      };
    }
    await complete(t);
  },

  async clearAll() {
    const d = await open();
    const t = d.transaction(['sessions', 'events', 'blobs'], 'readwrite');
    for (const name of ['sessions', 'events', 'blobs']) t.objectStore(name).clear();
    await complete(t);
  },
};
