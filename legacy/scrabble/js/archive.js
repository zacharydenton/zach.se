// Local archive of finished games (IndexedDB) plus a tiny key-value store.
// Used for post-game review, replays, word study and the home-screen badge. Offline-only; never synced.

const DB_NAME = 'zach-scrabble';
const DB_VERSION = 1;
const MAX_GAMES = 200;

let dbPromise = null;

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB unavailable'));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('games')) {
        db.createObjectStore('games', { keyPath: 'gameId' }).createIndex('finishedAt', 'finishedAt');
      }
      if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onclose = () => { dbPromise = null; };
      db.onversionchange = () => {
        try { db.close(); } catch { /* ignore */ }
        dbPromise = null;
      };
      resolve(db);
    };
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error('IndexedDB blocked'));
  });
  dbPromise.catch(() => { dbPromise = null; });
  return dbPromise;
}

async function withTx(storeName, mode, executor) {
  const execOnce = async () => {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      let tx;
      try {
        tx = db.transaction(storeName, mode);
      } catch (err) {
        reject(err);
        return;
      }
      let result;
      const setResult = (v) => { result = v; };
      try {
        executor(tx.objectStore(storeName), setResult);
      } catch (err) {
        try { tx.abort(); } catch { /* ignore */ }
        reject(err);
        return;
      }
      tx.oncomplete = () => resolve(result);
      tx.onerror = () => reject(tx.error || new Error('IndexedDB transaction failed'));
      tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
    });
  };
  try {
    return await execOnce();
  } catch (err) {
    // Safari/WebKit can silently close an idle connection without firing onclose first
    if (err?.name === 'InvalidStateError') {
      dbPromise = null;
      return execOnce();
    }
    throw err;
  }
}

function run(storeName, mode, fn) {
  return withTx(storeName, mode, (store, setResult) => {
    const req = fn(store);
    if (req) req.onsuccess = () => setResult(req.result);
  });
}

function definedFields(obj) {
  const clean = {};
  for (const [k, v] of Object.entries(obj || {})) {
    if (v !== undefined) clean[k] = v;
  }
  return clean;
}

/**
 * Store a finished game. entry: { gameId, state, role, myIndex, lexicon, finishedAt, hintsUsed }.
 * Re-archiving the same gameId merges (keeps the earliest finishedAt and the larger hint count).
 */
export async function archiveGame(entry) {
  if (!entry?.gameId || !entry.state) return;
  const cleanEntry = definedFields(entry);
  await withTx('games', 'readwrite', (store) => {
    const getReq = store.get(entry.gameId);
    getReq.onsuccess = () => {
      const prev = getReq.result || null;
      const record = {
        ...prev,
        ...cleanEntry,
        finishedAt: prev?.finishedAt || entry.finishedAt || Date.now(),
        hintsUsed: Math.max(prev?.hintsUsed || 0, entry.hintsUsed || 0),
      };
      store.put(record);
    };
  });
  await pruneArchive();
}

export function getArchivedGame(gameId) {
  return run('games', 'readonly', (store) => store.get(gameId)).then((r) => r || null);
}

/** Newest first. */
export function listArchivedGames(limit = MAX_GAMES) {
  return withTx('games', 'readonly', (store, setResult) => {
    const out = [];
    setResult(out);
    const req = store.index('finishedAt').openCursor(null, 'prev');
    req.onsuccess = () => {
      const cursor = req.result;
      if (cursor && out.length < limit) {
        out.push(cursor.value);
        cursor.continue();
      }
    };
  });
}

/** Merge extra fields (e.g. a computed review) into an archived game atomically. */
export async function updateArchivedGame(gameId, patch) {
  const cleanPatch = definedFields(patch);
  await withTx('games', 'readwrite', (store) => {
    const getReq = store.get(gameId);
    getReq.onsuccess = () => {
      const prev = getReq.result;
      if (!prev) return;
      store.put({ ...prev, ...cleanPatch });
    };
  });
}

async function pruneArchive() {
  const count = await run('games', 'readonly', (store) => store.count());
  if (count <= MAX_GAMES) return;
  await withTx('games', 'readwrite', (store) => {
    const req = store.index('finishedAt').openKeyCursor(null, 'prev');
    let seen = 0;
    req.onsuccess = () => {
      const cursor = req.result;
      if (!cursor) return;
      seen++;
      if (seen > MAX_GAMES) store.delete(cursor.primaryKey);
      cursor.continue();
    };
  });
}

export function kvGet(key) {
  return run('kv', 'readonly', (store) => store.get(key)).then((v) => (v === undefined ? null : v));
}

export function kvSet(key, value) {
  return run('kv', 'readwrite', (store) => store.put(value, key));
}
