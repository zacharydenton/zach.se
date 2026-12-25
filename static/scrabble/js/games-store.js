// Saved games on this device: every online room you're in, plus one local game (AI / Pass & Play)
// and one LAN-hosted game. Pure helpers over localStorage (shared with the rest of the origin, so
// every entry is validated by the caller before use).

const KEY = 'zach_scrabble_games_v1';
const LEGACY_KEY = 'zach_scrabble_saved_match_v2';
export const MAX_ONLINE_GAMES = 25;

const LOCAL_ROLES = ['ai', 'passplay', 'lan-host'];

/** Storage slot for a game: 'local' (AI / Pass & Play), 'lan', or 'room:<ROOM>'. */
export function gameKey({ role, roomId }) {
  if (role === 'ai' || role === 'passplay') return 'local';
  if (role === 'lan-host') return 'lan';
  if ((role === 'host' || role === 'guest') && typeof roomId === 'string' && roomId) return `room:${roomId.toUpperCase()}`;
  return null;
}

function defaultStorage() {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

function readRaw(storage) {
  try {
    const raw = JSON.parse(storage?.getItem(KEY) || 'null');
    return raw && typeof raw === 'object' && raw.games && typeof raw.games === 'object' && !Array.isArray(raw.games)
      ? raw.games
      : {};
  } catch {
    return {};
  }
}

function writeRaw(games, storage) {
  try {
    storage?.setItem(KEY, JSON.stringify({ version: 1, games }));
    return true;
  } catch { /* quota or private mode: ignore */
    return false;
  }
}

/**
 * All saved games, keyed by slot. `validate(entry)` returns a cleaned entry or null (dropped).
 * The single save from older versions is moved in once.
 */
export function loadGames(validate, storage = defaultStorage()) {
  const games = readRaw(storage);
  let changed = false;
  let migratedLegacy = false;
  try {
    const legacy = JSON.parse(storage?.getItem(LEGACY_KEY) || 'null');
    if (legacy) {
      const key = gameKey(legacy);
      if (key && !games[key]) games[key] = legacy;
      migratedLegacy = true;
      changed = true;
    }
  } catch {
    try { storage?.removeItem(LEGACY_KEY); } catch { /* ignore */ }
  }
  const out = {};
  for (const [key, entry] of Object.entries(games)) {
    const clean = entry && gameKey(entry) === key ? validate(entry) : null;
    if (clean) out[key] = clean;
    else changed = true;
  }
  if (changed && writeRaw(out, storage) && migratedLegacy) {
    try { storage?.removeItem(LEGACY_KEY); } catch { /* ignore */ }
  }
  return out;
}

/** Save one game (replacing its slot). Keeps at most MAX_ONLINE_GAMES online rooms (oldest dropped). */
export function saveGame(entry, storage = defaultStorage()) {
  const key = gameKey(entry);
  if (!key) return false;
  const games = readRaw(storage);
  for (const [k, v] of Object.entries(games)) {
    if (!v || typeof v !== 'object') delete games[k];
  }
  games[key] = { ...entry, savedAt: entry.savedAt || Date.now() };
  const online = Object.entries(games).filter(([k]) => k.startsWith('room:'))
    .sort((a, b) => (b[1]?.savedAt || 0) - (a[1]?.savedAt || 0));
  for (const [k] of online.slice(MAX_ONLINE_GAMES)) delete games[k];
  if (writeRaw(games, storage)) return true;

  // On QuotaExceededError, evict oldest finished (then inactive) online rooms other than `key` and retry
  const candidates = online
    .filter(([k]) => k !== key && Object.prototype.hasOwnProperty.call(games, k))
    .sort((a, b) => {
      const finA = a[1]?.state?.status === 'finished' ? 0 : 1;
      const finB = b[1]?.state?.status === 'finished' ? 0 : 1;
      return (finA - finB) || ((a[1]?.savedAt || 0) - (b[1]?.savedAt || 0));
    });
  for (const [k] of candidates) {
    delete games[k];
    if (writeRaw(games, storage)) return true;
  }
  return false;
}

export function removeGame(key, storage = defaultStorage()) {
  if (!key) return;
  const games = readRaw(storage);
  if (!Object.prototype.hasOwnProperty.call(games, key)) return;
  delete games[key];
  writeRaw(games, storage);
}

/** Index of "me" in a saved game. */
export function myIndexOf(entry) {
  return entry.role === 'guest' ? 1 : 0;
}

/** Whether the saved game is waiting on this device's player. */
export function isMyTurn(entry) {
  const s = entry?.state;
  if (!s || s.status !== 'playing') return false;
  if (entry.role === 'passplay') return true;
  if (entry.role === 'host' && s.guestJoined === false) return false;
  return s.turn === myIndexOf(entry);
}

/** Games for the lobby list: your turn first, then most recently active. */
export function sortGames(games) {
  return Object.entries(games)
    .map(([key, entry]) => ({ key, entry, myTurn: isMyTurn(entry) }))
    .sort((a, b) => (b.myTurn - a.myTurn) || ((b.entry.savedAt || 0) - (a.entry.savedAt || 0)));
}

export { LOCAL_ROLES };
