/**
 * QR-Stock Organizer — Persistent Browser Cache (IndexedDB)
 *
 * - Stores the aggregated read-only inventory snapshot keyed by normalized endpoint URL.
 * - Tracks schemaVersion, server dataVersion, lastUpdated, and local syncedAt timestamps.
 * - NEVER stores admin passcodes, Sync API Secrets, tokens, or credentials.
 * - Gracefully degrades to memory-only caching if IndexedDB is unavailable or blocked.
 */
(function (global) {
  "use strict";

  const DB_NAME = "qr_stock_cache_v1";
  const DB_VERSION = 1;
  const STORE_NAME = "snapshots";
  const CACHE_SCHEMA_VERSION = 1;
  const DEFAULT_FRESH_MS = 5 * 60 * 1000; // 5 minutes
  const FORBIDDEN_KEYS = {
    token: true,
    sessiontoken: true,
    secret: true,
    secrettoken: true,
    adminsecret: true,
    pin: true,
    newpin: true,
    confirmpin: true,
    pinhash: true,
    pinsalt: true,
    passcode: true,
    password: true,
    adminpasscode: true,
    authorization: true,
    apikey: true,
    credentials: true
  };

  let dbPromise = null;

  function normalizeKey(endpoint) {
    const raw = String(endpoint || "").trim();
    if (!raw) return "";
    try {
      const parsed = new URL(raw);
      return (parsed.origin + parsed.pathname).toLowerCase();
    } catch (_) {
      return raw.split("?")[0].toLowerCase();
    }
  }

  function stripSensitive(value, depth) {
    if (depth > 8 || value === null || value === undefined) return value;
    if (typeof value !== "object") return value;
    if (Array.isArray(value)) {
      return value.map(function (item) { return stripSensitive(item, depth + 1); });
    }
    const clean = {};
    Object.keys(value).forEach(function (k) {
      if (FORBIDDEN_KEYS[k.toLowerCase()]) return;
      clean[k] = stripSensitive(value[k], depth + 1);
    });
    return clean;
  }

  function isValidEntry(entry) {
    if (!entry || typeof entry !== "object") return false;
    if (entry.schemaVersion !== CACHE_SCHEMA_VERSION) return false;
    if (!entry.payload || typeof entry.payload !== "object") return false;
    const p = entry.payload;
    const hasCoreArrays = Array.isArray(p.products) && Array.isArray(p.locations);
    if (!hasCoreArrays) return false;
    if (typeof entry.syncedAt !== "number" || !Number.isFinite(entry.syncedAt)) return false;
    return true;
  }

  function openDatabase(customIndexedDb) {
    const idb = customIndexedDb || global.indexedDB;
    if (!idb || typeof idb.open !== "function") {
      return Promise.resolve(null);
    }
    if (dbPromise && !customIndexedDb) return dbPromise;

    const promise = new Promise(function (resolve) {
      try {
        const req = idb.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = function (event) {
          try {
            const db = event.target.result;
            if (!db.objectStoreNames.contains(STORE_NAME)) {
              db.createObjectStore(STORE_NAME, { keyPath: "endpoint" });
            }
          } catch (_) {
            resolve(null);
          }
        };
        req.onsuccess = function () {
          const db = req.result;
          db.onversionchange = function () {
            try { db.close(); } catch (_) {}
            dbPromise = null;
          };
          resolve(db);
        };
        req.onerror = function () { resolve(null); };
        req.onblocked = function () { resolve(null); };
      } catch (_) {
        resolve(null);
      }
    });

    if (!customIndexedDb) dbPromise = promise;
    return promise;
  }

  function createCacheClient(options) {
    const opts = options || {};
    const freshMs = (typeof opts.freshMs === "number" && opts.freshMs > 0)
      ? opts.freshMs
      : DEFAULT_FRESH_MS;
    const memoryFallback = {};

    async function getSnapshot(endpoint) {
      const key = normalizeKey(endpoint);
      if (!key) return null;

      const db = await openDatabase(opts.indexedDB);
      if (!db) {
        const mem = memoryFallback[key] || null;
        return isValidEntry(mem) ? mem : null;
      }

      return new Promise(function (resolve) {
        try {
          const tx = db.transaction(STORE_NAME, "readonly");
          const store = tx.objectStore(STORE_NAME);
          const req = store.get(key);
          req.onsuccess = function () {
            const entry = req.result || null;
            if (!entry) {
              const mem = memoryFallback[key] || null;
              resolve(isValidEntry(mem) ? mem : null);
              return;
            }
            if (!isValidEntry(entry)) {
              // Corrupted or outdated schema: delete safely
              deleteSnapshot(key).catch(function () {});
              resolve(null);
              return;
            }
            memoryFallback[key] = entry;
            resolve(entry);
          };
          req.onerror = function () { resolve(memoryFallback[key] || null); };
        } catch (_) {
          resolve(memoryFallback[key] || null);
        }
      });
    }

    async function saveSnapshot(endpoint, payload, meta) {
      const key = normalizeKey(endpoint);
      if (!key || !payload || typeof payload !== "object") return false;
      const m = meta || {};
      const sanitizedPayload = stripSensitive(payload, 0);
      const now = Date.now();
      const entry = {
        endpoint: key,
        schemaVersion: CACHE_SCHEMA_VERSION,
        dataVersion: String(m.dataVersion || sanitizedPayload.dataVersion || "1"),
        lastUpdated: Number(m.lastUpdated || sanitizedPayload.lastUpdated || now) || now,
        syncedAt: Number(m.syncedAt || now) || now,
        payload: sanitizedPayload
      };

      if (!isValidEntry(entry)) return false;
      memoryFallback[key] = entry;

      const db = await openDatabase(opts.indexedDB);
      if (!db) return true;

      return new Promise(function (resolve) {
        try {
          const tx = db.transaction(STORE_NAME, "readwrite");
          const store = tx.objectStore(STORE_NAME);
          const req = store.put(entry);
          req.onsuccess = function () { resolve(true); };
          req.onerror = function () { resolve(false); };
        } catch (_) {
          resolve(false);
        }
      });
    }

    async function touchSyncedAt(endpoint, meta) {
      const existing = await getSnapshot(endpoint);
      if (!existing) return false;
      return saveSnapshot(endpoint, existing.payload, {
        dataVersion: (meta && meta.dataVersion) || existing.dataVersion,
        lastUpdated: (meta && meta.lastUpdated) || existing.lastUpdated,
        syncedAt: Date.now()
      });
    }

    async function deleteSnapshot(endpoint) {
      const key = normalizeKey(endpoint);
      if (!key) return false;
      delete memoryFallback[key];

      const db = await openDatabase(opts.indexedDB);
      if (!db) return true;

      return new Promise(function (resolve) {
        try {
          const tx = db.transaction(STORE_NAME, "readwrite");
          const store = tx.objectStore(STORE_NAME);
          const req = store.delete(key);
          req.onsuccess = function () { resolve(true); };
          req.onerror = function () { resolve(false); };
        } catch (_) {
          resolve(false);
        }
      });
    }

    async function clearAll() {
      Object.keys(memoryFallback).forEach(function (k) { delete memoryFallback[k]; });
      const db = await openDatabase(opts.indexedDB);
      if (!db) return true;

      return new Promise(function (resolve) {
        try {
          const tx = db.transaction(STORE_NAME, "readwrite");
          const store = tx.objectStore(STORE_NAME);
          const req = store.clear();
          req.onsuccess = function () { resolve(true); };
          req.onerror = function () { resolve(false); };
        } catch (_) {
          resolve(false);
        }
      });
    }

    function isFresh(entry, customMaxAgeMs) {
      if (!isValidEntry(entry)) return false;
      const ttl = (typeof customMaxAgeMs === "number" && customMaxAgeMs >= 0) ? customMaxAgeMs : freshMs;
      const age = Date.now() - entry.syncedAt;
      return age >= 0 && age <= ttl;
    }

    return {
      CACHE_SCHEMA_VERSION: CACHE_SCHEMA_VERSION,
      DEFAULT_FRESH_MS: DEFAULT_FRESH_MS,
      normalizeKey: normalizeKey,
      getSnapshot: getSnapshot,
      saveSnapshot: saveSnapshot,
      touchSyncedAt: touchSyncedAt,
      deleteSnapshot: deleteSnapshot,
      clearAll: clearAll,
      isFresh: isFresh,
      stripSensitive: function (obj) { return stripSensitive(obj, 0); }
    };
  }

  const defaultClient = createCacheClient({
    freshMs: global.QR_STOCK_CONFIG && typeof global.QR_STOCK_CONFIG.cacheFreshMs === "number"
      ? global.QR_STOCK_CONFIG.cacheFreshMs
      : DEFAULT_FRESH_MS
  });

  defaultClient.createCacheClient = createCacheClient;
  global.QrStockCache = defaultClient;

  if (typeof module !== "undefined" && module.exports) {
    module.exports = defaultClient;
  }
})(typeof window !== "undefined" ? window : globalThis);
