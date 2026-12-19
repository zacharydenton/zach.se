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
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  dbPromise.catch(() => { dbPromise = null; });
  return dbPromise;
}

function run(storeName, mode, fn) {
  return openDb().then((db) => new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, mode);
    const store = tx.objectStore(storeName);
    let result;
    const req = fn(store);
    if (req) req.onsuccess = () => { result = req.result; };
    tx.oncomplete = () => resolve(result);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  }));
}

/**
 * Store a finished game. entry: { gameId, state, role, myIndex, lexicon, finishedAt, hintsUsed }.
 * Re-archiving the same gameId merges (keeps the earliest finishedAt and the larger hint count).
 */
export async function archiveGame(entry) {
  if (!entry?.gameId || !entry.state) return;
  const prev = await getArchivedGame(entry.gameId).catch(() => null);
  const record = {
    ...prev,
    ...entry,
    finishedAt: prev?.finishedAt || entry.finishedAt || Date.now(),
    hintsUsed: Math.max(prev?.hintsUsed || 0, entry.hintsUsed || 0),
  };
  await run('games', 'readwrite', (store) => store.put(record));
  await pruneArchive();
}

export function getArchivedGame(gameId) {
  return run('games', 'readonly', (store) => store.get(gameId)).then((r) => r || null);
}

/** Newest first. */
export function listArchivedGames(limit = MAX_GAMES) {
  return openDb().then((db) => new Promise((resolve, reject) => {
    const out = [];
    const tx = db.transaction('games', 'readonly');
    const req = tx.objectStore('games').index('finishedAt').openCursor(null, 'prev');
    req.onsuccess = () => {
      const cursor = req.result;
      if (cursor && out.length < limit) {
        out.push(cursor.value);
        cursor.continue();
      }
    };
    tx.oncomplete = () => resolve(out);
    tx.onerror = () => reject(tx.error);
  }));
}

/** Merge extra fields (e.g. a computed review) into an archived game. */
export async function updateArchivedGame(gameId, patch) {
  const prev = await getArchivedGame(gameId);
  if (!prev) return;
  await run('games', 'readwrite', (store) => store.put({ ...prev, ...patch }));
}

async function pruneArchive() {
  const all = await listArchivedGames(Infinity);
  const stale = all.slice(MAX_GAMES);
  if (stale.length === 0) return;
  await run('games', 'readwrite', (store) => {
    for (const g of stale) store.delete(g.gameId);
  });
}

export function kvGet(key) {
  return run('kv', 'readonly', (store) => store.get(key)).then((v) => (v === undefined ? null : v));
}

export function kvSet(key, value) {
  return run('kv', 'readwrite', (store) => store.put(value, key));
}
