// Pure validation, CORS, conflict resolution, and notification sanitization helpers
// Kept free of Cloudflare runtime imports so they can be unit-tested directly in Node.

export const CANONICAL_APP_URL = 'https://zach.se/scrabble/';

export function corsHeaders(origin, allowedOriginsCsv = 'https://zach.se') {
  const allowed = String(allowedOriginsCsv || 'https://zach.se')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const headers = {
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    Vary: 'Origin',
  };
  if (origin && allowed.includes(origin)) {
    headers['Access-Control-Allow-Origin'] = origin;
  }
  return headers;
}

export function isValidGameState(state) {
  if (!state || typeof state !== 'object' || Array.isArray(state)) return false;
  if (typeof state.gameId !== 'string' || state.gameId.length === 0 || state.gameId.length > 64) {
    return false;
  }
  if (!Number.isSafeInteger(state.seq) || state.seq < 1) return false;
  if (state.status !== 'playing' && state.status !== 'finished') return false;
  if (!Array.isArray(state.board) || state.board.length !== 15) return false;
  for (let r = 0; r < 15; r++) {
    if (!Array.isArray(state.board[r]) || state.board[r].length !== 15) return false;
  }
  if (!Array.isArray(state.players) || state.players.length !== 2) return false;
  if (!Array.isArray(state.bag) || state.bag.length > 100) return false;
  return true;
}

/**
 * Determine whether an incoming state sync conflicts with the stored room state.
 * - Same match: strictly requires nextState.seq > current.seq (rejects stale and duplicate seq).
 * - New match (rematch): requires prevGameId === current.gameId so simultaneous rematches converge cleanly.
 */
export function evaluateSyncConflict(current, nextState, prevGameId = null) {
  if (!current) return { conflict: false };

  if (current.gameId && nextState.gameId && current.gameId !== nextState.gameId) {
    if (prevGameId && prevGameId === current.gameId) {
      return { conflict: false };
    }
    return { conflict: true, reason: 'rematch_mismatch' };
  }

  if (nextState.seq <= current.seq) {
    return { conflict: true, reason: 'stale_or_duplicate_seq' };
  }

  return { conflict: false };
}

function clampString(val, fallback, maxLen) {
  if (typeof val !== 'string') return fallback;
  const cleaned = val.replace(/[\r\n\t]+/g, ' ').trim();
  if (!cleaned) return fallback;
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen - 1) + '…' : cleaned;
}

/**
 * Construct a safe server-controlled Web Push notification payload.
 * Never trusts client-supplied redirect URLs.
 */
export function buildNotificationPayload(roomId, notifyInfo) {
  const safeRoom = encodeURIComponent(String(roomId || '').toUpperCase());
  return {
    title: clampString(notifyInfo?.title, 'Your turn in Scrabble', 120),
    body: clampString(notifyInfo?.body, 'Open to play your move', 200),
    url: `${CANONICAL_APP_URL}#room=${safeRoom}`,
    roomId: String(roomId || '').toUpperCase(),
  };
}
