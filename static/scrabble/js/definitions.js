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
const inFlightDefs = new Map();
let rateLimitedUntil = 0;

async function fetchJsonWithTimeout(url, ms = DEF_TIMEOUT_MS) {
  let ctrl = null;
  let timer = null;
  const opts = { referrerPolicy: 'no-referrer' };
  if (typeof AbortController !== 'undefined') {
    ctrl = new AbortController();
    timer = setTimeout(() => ctrl.abort(), ms);
    opts.signal = ctrl.signal;
  }
  try {
    const res = await fetch(url, opts);
    if (res.status === 404) return { notFound: true };
    if (res.status === 429) {
      rateLimitedUntil = Date.now() + 30000;
      throw new Error('Rate limited (429)');
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    return { notFound: false, data };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function fetchFromFreeDict(lower) {
  const res = await fetchJsonWithTimeout(`https://api.dictionaryapi.dev/api/v2/entries/en/${encodeURIComponent(lower)}`);
  if (res.notFound) return null;
  const data = res.data;
  if (!Array.isArray(data) || data.length === 0) return null;

  const meanings = [];
  let phonetic = '';
  for (const entry of data) {
    if (!entry || typeof entry !== 'object') continue;
    if (!phonetic && typeof entry.phonetic === 'string' && entry.phonetic) phonetic = entry.phonetic;
    for (const m of entry.meanings || []) {
      const defs = (m?.definitions || [])
        .map((d) => (typeof d?.definition === 'string' ? d.definition.trim() : ''))
        .filter(Boolean)
        .slice(0, 3);
      if (defs.length > 0) {
        meanings.push({ pos: m.partOfSpeech || '', defs });
        if (meanings.length >= 3) break;
      }
    }
    if (meanings.length >= 3) break;
  }
  if (meanings.length === 0) return null;
  return {
    word: lower.toUpperCase(),
    phonetic,
    meanings: meanings.slice(0, 3),
  };
}

async function fetchFromWiktionary(lower) {
  const res = await fetchJsonWithTimeout(
    `https://en.wiktionary.org/api/rest_v1/page/definition/${encodeURIComponent(lower)}`
  );
  if (res.notFound) return null;
  const data = res.data;
  const enList = data?.en;
  if (!Array.isArray(enList) || enList.length === 0) return null;

  const meanings = [];
  for (const item of enList) {
    const defs = (item?.definitions || [])
      .map((d) => stripHtml(d?.definition))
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
  if (!upper || !/^[A-Z]{2,15}$/.test(upper)) return null;
  if (defCache.has(upper)) return defCache.get(upper);
  if (inFlightDefs.has(upper)) return inFlightDefs.get(upper);
  if (Date.now() < rateLimitedUntil) {
    return { word: upper, phonetic: '', meanings: [] };
  }

  const job = (async () => {
    const lower = upper.toLowerCase();
    let result = null;
    let hadNetworkError = false;

    try {
      result = await fetchFromFreeDict(lower);
    } catch {
      hadNetworkError = true;
      result = null;
    }

    if (!result && Date.now() >= rateLimitedUntil) {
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
  })();

  inFlightDefs.set(upper, job);
  try {
    return await job;
  } finally {
    inFlightDefs.delete(upper);
  }
}
