// Room code generation, normalization, and shareable URL helpers

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export function generateRoomCode() {
  const rand = new Uint8Array(8);
  crypto.getRandomValues(rand);
  let out = '';
  for (let i = 0; i < 8; i++) {
    if (i === 4) out += '-';
    out += CODE_ALPHABET[rand[i] % CODE_ALPHABET.length];
  }
  return out;
}

export function normalizeRoomCode(input) {
  if (!input || typeof input !== 'string') return '';
  let str = input.trim();

  // Extract from full URL if pasted
  const hashMatch = str.match(/[#?&]room=([A-Za-z0-9_-]+)/i);
  if (hashMatch) str = hashMatch[1];

  const clean = str.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!clean) return '';
  if (clean.length === 8) {
    return `${clean.slice(0, 4)}-${clean.slice(4)}`;
  }
  return clean.slice(0, 24);
}

export function getRoomFromLocation(loc = window.location) {
  const hash = (loc.hash || '').replace(/^#/, '');
  if (hash) {
    const params = new URLSearchParams(hash);
    const r = params.get('room');
    if (r) return normalizeRoomCode(r);
  }
  const search = (loc.search || '').replace(/^\?/, '');
  if (search) {
    const params = new URLSearchParams(search);
    const r = params.get('room');
    if (r) return normalizeRoomCode(r);
  }
  return '';
}

export function buildRoomUrl(roomId, loc = window.location) {
  const base = `${loc.origin}${loc.pathname}`;
  return `${base}#room=${encodeURIComponent(normalizeRoomCode(roomId))}`;
}

/**
 * `#replay=REPLAYID` → { replayId }. Links made before replay ids, `#replay=ROOM/GAMEID`,
 * still open → { roomId, gameId }. Otherwise null.
 */
export function getReplayFromLocation(loc = window.location) {
  const hash = String(loc.hash || '');
  const byId = hash.match(/^#replay=([A-Za-z0-9_-]{22})$/);
  if (byId) return { replayId: byId[1] };
  const m = hash.match(/^#replay=([A-Za-z0-9][A-Za-z0-9_-]{3,31})\/([A-Za-z0-9_-]{1,64})$/);
  return m ? { roomId: m[1].toUpperCase(), gameId: m[2] } : null;
}

/** Shareable replay link. It carries only the random replay id, never the room code. */
export function buildReplayUrl(replayId, loc = window.location) {
  return `${loc.origin}${loc.pathname}#replay=${encodeURIComponent(replayId)}`;
}
