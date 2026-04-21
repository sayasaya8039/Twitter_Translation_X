// TDXTranslator.Cache — IndexedDB cache keyed by tweetId.
// Exposed as window.TDXTranslator.Cache.{ get, set, prune, clear, getMany, setMany }.
// Entry shape per leader contract:
//   { text, sourceLang, targetLang, backend, ts }
// One entry per tweetId. Writing again overwrites the previous translation
// (so a targetLang switch naturally supersedes the stale cache).
//
// v0.4 perf: get() requests in the same microtask are coalesced into a single
// IndexedDB transaction via getMany. setMany adds a multi-write batch API.

(function () {
  'use strict';

  window.TDXTranslator = window.TDXTranslator || {};
  const NS = window.TDXTranslator;

  const DB_NAME = 'tdx-translator';
  const STORE = 'translations';
  const DB_VERSION = 1;

  let dbPromise = null;

  function openDb() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      let req;
      try {
        req = indexedDB.open(DB_NAME, DB_VERSION);
      } catch (e) {
        reject(e);
        return;
      }
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE)) {
          const store = db.createObjectStore(STORE, { keyPath: 'tweetId' });
          store.createIndex('ts', 'ts');
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return dbPromise;
  }

  function normalizeRow(row) {
    if (!row) return null;
    return {
      text: row.text || '',
      sourceLang: row.sourceLang || null,
      targetLang: row.targetLang || null,
      backend: row.backend || null,
      ts: row.ts || 0,
    };
  }

  // ---------------- Batch read coalescer ----------------
  // 同一 microtask 内の Cache.get(id) 呼び出しを 1 IndexedDB tx にまとめる。
  // IntersectionObserver callback が N ツイート分 handleTweetSeen を同期発火し、
  // 各々が Cache.get を await するケースで効果が最大化する。
  let pendingGets = new Map(); // id(string) → [{ resolve, reject }...]
  let flushScheduled = false;

  function scheduleFlushGets() {
    if (flushScheduled) return;
    flushScheduled = true;
    queueMicrotask(flushPendingGets);
  }

  async function flushPendingGets() {
    flushScheduled = false;
    if (pendingGets.size === 0) return;
    const batch = pendingGets;
    pendingGets = new Map();
    const ids = [...batch.keys()];
    const M = NS.Metrics;
    const t0 = (M && M.isEnabled && M.isEnabled()) ? performance.now() : 0;
    try {
      const results = await getManyInternal(ids);
      for (const [id, waiters] of batch) {
        const row = results.get(id) || null;
        for (const w of waiters) {
          try { w.resolve(row); } catch (_) {}
        }
      }
    } catch (_) {
      for (const waiters of batch.values()) {
        for (const w of waiters) {
          try { w.resolve(null); } catch (_) {}
        }
      }
    } finally {
      if (t0) M.measure('tdx-cache-getBatch', t0);
    }
  }

  async function getManyInternal(ids) {
    const results = new Map();
    if (!Array.isArray(ids) || ids.length === 0) return results;
    const db = await openDb();
    return new Promise((resolve) => {
      let tx;
      try {
        tx = db.transaction(STORE, 'readonly');
      } catch (_) {
        resolve(results);
        return;
      }
      const store = tx.objectStore(STORE);
      let remaining = ids.length;
      const finalize = () => {
        if (remaining <= 0) resolve(results);
      };
      for (const id of ids) {
        const key = String(id);
        let req;
        try { req = store.get(key); } catch (_) { remaining--; continue; }
        req.onsuccess = () => {
          const row = normalizeRow(req.result);
          if (row) results.set(key, row);
          remaining--;
          finalize();
        };
        req.onerror = () => {
          remaining--;
          finalize();
        };
      }
      tx.onerror = () => resolve(results);
      if (ids.length === 0) resolve(results);
    });
  }

  function get(tweetId) {
    if (!tweetId) return Promise.resolve(null);
    const key = String(tweetId);
    return new Promise((resolve, reject) => {
      const slot = pendingGets.get(key);
      if (slot) {
        slot.push({ resolve, reject });
      } else {
        pendingGets.set(key, [{ resolve, reject }]);
      }
      scheduleFlushGets();
    });
  }

  async function getMany(tweetIds) {
    if (!Array.isArray(tweetIds) || tweetIds.length === 0) return new Map();
    try {
      const normalized = tweetIds.filter(Boolean).map((x) => String(x));
      return await getManyInternal(normalized);
    } catch (_) {
      return new Map();
    }
  }

  async function set(tweetId, entry) {
    if (!tweetId || !entry || typeof entry !== 'object') return;
    const M = NS.Metrics;
    const t0 = (M && M.isEnabled && M.isEnabled()) ? performance.now() : 0;
    try {
      const db = await openDb();
      await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, 'readwrite');
        tx.objectStore(STORE).put({
          tweetId: String(tweetId),
          text: entry.text || '',
          sourceLang: entry.sourceLang || null,
          targetLang: entry.targetLang || null,
          backend: entry.backend || null,
          ts: entry.ts || Date.now(),
        });
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    } catch (_) {
      // best-effort
    } finally {
      if (t0) M.measure('tdx-cache-set', t0);
    }
  }

  async function setMany(entries) {
    if (!Array.isArray(entries) || entries.length === 0) return;
    const M = NS.Metrics;
    const t0 = (M && M.isEnabled && M.isEnabled()) ? performance.now() : 0;
    try {
      const db = await openDb();
      await new Promise((resolve) => {
        let tx;
        try {
          tx = db.transaction(STORE, 'readwrite');
        } catch (_) { resolve(); return; }
        const store = tx.objectStore(STORE);
        for (const item of entries) {
          if (!item || !item.tweetId || !item.entry) continue;
          try {
            store.put({
              tweetId: String(item.tweetId),
              text: item.entry.text || '',
              sourceLang: item.entry.sourceLang || null,
              targetLang: item.entry.targetLang || null,
              backend: item.entry.backend || null,
              ts: item.entry.ts || Date.now(),
            });
          } catch (_) { /* skip malformed */ }
        }
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      });
    } catch (_) {
      // best-effort
    } finally {
      if (t0) M.measure('tdx-cache-setMany', t0);
    }
  }

  async function prune(maxAgeMs, maxEntries) {
    const maxAge = typeof maxAgeMs === 'number' ? maxAgeMs : 7 * 24 * 60 * 60 * 1000;
    const maxCount = typeof maxEntries === 'number' ? maxEntries : 10000;
    const M = NS.Metrics;
    const t0 = (M && M.isEnabled && M.isEnabled()) ? performance.now() : 0;
    try {
      const db = await openDb();
      const cutoff = Date.now() - maxAge;

      await new Promise((resolve) => {
        const tx = db.transaction(STORE, 'readwrite');
        const store = tx.objectStore(STORE);
        const range = IDBKeyRange.upperBound(cutoff);
        const req = store.index('ts').openCursor(range);
        req.onsuccess = () => {
          const cursor = req.result;
          if (cursor) {
            cursor.delete();
            cursor.continue();
          } else {
            resolve();
          }
        };
        req.onerror = () => resolve();
      });

      const count = await new Promise((resolve) => {
        const tx = db.transaction(STORE, 'readonly');
        const req = tx.objectStore(STORE).count();
        req.onsuccess = () => resolve(req.result || 0);
        req.onerror = () => resolve(0);
      });

      if (count > maxCount) {
        const toDelete = count - maxCount;
        await new Promise((resolve) => {
          const tx = db.transaction(STORE, 'readwrite');
          const index = tx.objectStore(STORE).index('ts');
          let deleted = 0;
          const req = index.openCursor();
          req.onsuccess = () => {
            const cursor = req.result;
            if (cursor && deleted < toDelete) {
              cursor.delete();
              deleted++;
              cursor.continue();
            } else {
              resolve();
            }
          };
          req.onerror = () => resolve();
        });
      }
    } catch (_) {
      // best-effort
    } finally {
      if (t0) M.measure('tdx-cache-prune', t0);
    }
  }

  async function clear() {
    try {
      const db = await openDb();
      await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, 'readwrite');
        tx.objectStore(STORE).clear();
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    } catch (_) {
      // ignore
    }
  }

  NS.Cache = { get, set, getMany, setMany, prune, clear };
})();
