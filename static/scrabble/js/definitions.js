// On-demand word extraction & dictionary definition lookup
// Uses Free Dictionary API with Wiktionary REST API fallback (both CORS-enabled).

import { BOARD_SIZE } from './constants.js';

const defCache = new Map();

function getTileLetter(tile) {
  if (!tile) return '';
  return tile.isBlank
    ? (tile.assignedLetter || '').toUpperCase()
    : (tile.letter || '').toUpperCase();
}

function extractLine(board, row, col, dr, dc) {
  let r = row;
  let c = col;
  while (
    r - dr >= 0 && r - dr < BOARD_SIZE &&
    c - dc >= 0 && c - dc < BOARD_SIZE &&
    board[r - dr][c - dc] !== null
  ) {
    r -= dr;
    c -= dc;
  }
  const cells = [];
  let word = '';
  while (r >= 0 && r < BOARD_SIZE && c >= 0 && c < BOARD_SIZE && board[r][c] !== null) {
    cells.push({ row: r, col: c });
    word += getTileLetter(board[r][c]);
    r += dr;
    c += dc;
  }
  return { word, cells };
}

/**
 * Extract committed horizontal and/or vertical words (length >= 2) through (row, col).
 */
export function extractWordsAtCell(board, row, col) {
  if (!board || !board[row]?.[col]) return [];
  const results = [];
  const h = extractLine(board, row, col, 0, 1);
  if (h.cells.length >= 2) results.push({ ...h, dir: 'H' });
  const v = extractLine(board, row, col, 1, 0);
  if (v.cells.length >= 2) results.push({ ...v, dir: 'V' });
  return results;
}

function stripHtml(html) {
  if (!html) return '';
  if (typeof DOMParser !== 'undefined') {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    return (doc.body.textContent || '').replace(/\s+/g, ' ').trim();
  }
  return String(html).replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
}

const DEF_TIMEOUT_MS = 6000;

function fetchWithTimeout(url, ms = DEF_TIMEOUT_MS) {
  if (typeof AbortController === 'undefined') return fetch(url);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  return fetch(url, { signal: ctrl.signal }).finally(() => clearTimeout(timer));
}

async function fetchFromFreeDict(lower) {
  const res = await fetchWithTimeout(`https://api.dictionaryapi.dev/api/v2/entries/en/${encodeURIComponent(lower)}`);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`FreeDict ${res.status}`);
  const data = await res.json();
  if (!Array.isArray(data) || data.length === 0) return null;

  const entry = data[0];
  const meanings = [];
  for (const m of entry.meanings || []) {
    const defs = (m.definitions || [])
      .map((d) => (d.definition || '').trim())
      .filter(Boolean)
      .slice(0, 3);
    if (defs.length > 0) {
      meanings.push({ pos: m.partOfSpeech || '', defs });
    }
  }
  if (meanings.length === 0) return null;
  return {
    word: lower.toUpperCase(),
    phonetic: entry.phonetic || '',
    meanings: meanings.slice(0, 3),
  };
}

async function fetchFromWiktionary(lower) {
  const res = await fetchWithTimeout(
    `https://en.wiktionary.org/api/rest_v1/page/definition/${encodeURIComponent(lower)}`
  );
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Wiktionary ${res.status}`);
  const data = await res.json();
  const enList = data?.en;
  if (!Array.isArray(enList) || enList.length === 0) return null;

  const meanings = [];
  for (const item of enList) {
    const defs = (item.definitions || [])
      .map((d) => stripHtml(d.definition))
      .filter(Boolean)
      .slice(0, 3);
    if (defs.length > 0) {
      meanings.push({ pos: (item.partOfSpeech || '').toLowerCase(), defs });
    }
  }
  if (meanings.length === 0) return null;
  return {
    word: lower.toUpperCase(),
    phonetic: '',
    meanings: meanings.slice(0, 3),
  };
}

/**
 * Synchronously return a cached definition if already fetched (enables 0ms render with no loading flash).
 */
export function getCachedDefinition(word) {
  const upper = String(word || '').trim().toUpperCase();
  if (!upper || !defCache.has(upper)) return null;
  return defCache.get(upper);
}

/**
 * Fetch and cache definition for an English Scrabble word.
 * Transient network/5xx errors are not cached so retrying once back online succeeds.
 */
export async function fetchDefinition(word) {
  const upper = String(word || '').trim().toUpperCase();
  if (!upper) return null;
  if (defCache.has(upper)) return defCache.get(upper);

  const lower = upper.toLowerCase();
  let result = null;
  let hadNetworkError = false;

  try {
    result = await fetchFromFreeDict(lower);
  } catch {
    hadNetworkError = true;
    result = null;
  }

  if (!result) {
    try {
      result = await fetchFromWiktionary(lower);
    } catch {
      hadNetworkError = true;
      result = null;
    }
  }

  const finalResult = result || {
    word: upper,
    phonetic: '',
    meanings: [],
  };
  if (result || !hadNetworkError) {
    defCache.set(upper, finalResult);
  }
  return finalResult;
}
