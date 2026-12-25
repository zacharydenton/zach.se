// Word study: flash-card drills built from the player's own games, scheduled with Leitner boxes.
// Pure logic + localStorage helpers; works offline with only the dictionary.
//
// Card kinds:
//   valid   { word, answer: true|false }  "Is this a word?" (real: 2-letter and JQXZ 3-letter words you
//                                          haven't played; fakes: words the dictionary rejected for you,
//                                          phonies challenged off, and near-miss mutations)
//   anagram { rack, answer }              a 7-tile rack where you missed a bingo: find the word

const STORAGE_KEY = 'zach_scrabble_study_v1';
const INTERVAL_DAYS = [0, 0, 1, 3, 7, 21]; // by box (1-5); box 1 is due again the same day
const MAX_REJECTED = 200;
export const SESSION_SIZE = 10;

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const sorted = (s) => [...s].sort().join('');
const listCache = new WeakMap();

function defaultStorage() {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

function getShortWords(dictionary) {
  if (!dictionary?.words) return { twos: [], threes: [] };
  let cached = listCache.get(dictionary);
  if (!cached) {
    const twos = [];
    const threes = [];
    for (const w of dictionary.words) {
      if (w.length === 2) twos.push(w);
      else if (w.length === 3 && /[JQXZ]/.test(w)) threes.push(w);
    }
    twos.sort();
    threes.sort();
    cached = { twos, threes };
    listCache.set(dictionary, cached);
  }
  return cached;
}

export function todayIndex(now = Date.now()) {
  const d = new Date(now);
  return Math.floor(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 86400000);
}

// ---------- Storage ----------

export function loadStudy(storage = defaultStorage()) {
  try {
    const raw = JSON.parse(storage?.getItem(STORAGE_KEY) || '{}');
    const cards = {};
    if (raw?.cards && typeof raw.cards === 'object' && !Array.isArray(raw.cards)) {
      for (const [id, rec] of Object.entries(raw.cards)) {
        if (rec && typeof rec === 'object' && Number.isFinite(rec.box) && Number.isFinite(rec.due)) {
          cards[id] = { box: rec.box, due: rec.due, seen: Number.isFinite(rec.seen) ? rec.seen : 0 };
        }
      }
    }
    return {
      cards,
      rejected: Array.isArray(raw?.rejected) ? raw.rejected.filter((w) => /^[A-Z]{2,15}$/.test(w)) : [],
    };
  } catch {
    return { cards: {}, rejected: [] };
  }
}

function saveStudy(study, storage = defaultStorage()) {
  try {
    storage?.setItem(STORAGE_KEY, JSON.stringify(study));
  } catch { /* ignore */ }
}

/** Remember words the dictionary rejected for this player (they become "Valid?" cards). */
export function logRejectedWords(words, storage = defaultStorage()) {
  const study = loadStudy(storage);
  for (const w of words || []) {
    const word = String(w).toUpperCase();
    if (/^[A-Z]{2,15}$/.test(word) && !study.rejected.includes(word)) study.rejected.push(word);
  }
  study.rejected = study.rejected.slice(-MAX_REJECTED);
  saveStudy(study, storage);
}

/** Move a card between boxes: right answers go up a box (at least to box 2, due tomorrow), wrong ones back to box 1. */
export function recordAnswer(cardId, correct, today = todayIndex(), storage = defaultStorage()) {
  const study = loadStudy(storage);
  const prev = study.cards[cardId] || { box: 0 };
  const box = correct ? Math.min(5, Math.max(2, prev.box + 1)) : 1;
  study.cards[cardId] = { box, due: today + INTERVAL_DAYS[box], seen: (prev.seen || 0) + 1 };
  saveStudy(study, storage);
  return study.cards[cardId];
}

// ---------- Card sources ----------

/** Words this player has played, from archived games (for "never played" 2-letter words). */
function playedWords(archive) {
  const words = new Set();
  for (const e of archive) {
    for (const h of e.state?.history || []) {
      if (h.type === 'play' && h.playerIndex === (e.myIndex ?? 0)) for (const w of h.words || []) words.add(w);
    }
  }
  return words;
}

/** Phonies of mine that were challenged off, from archived games. */
function challengedOff(archive) {
  const words = new Set();
  for (const e of archive) {
    for (const h of e.state?.history || []) {
      if (h.type === 'challenge_success' && h.targetIndex === (e.myIndex ?? 0)) for (const w of h.invalidWords || []) words.add(w);
    }
  }
  return words;
}

/** 7-tile racks (no blanks) where I could have played a bingo using just my rack, from reviewed games. */
function missedBingos(archive) {
  const out = new Map();
  for (const e of archive) {
    for (const t of e.review || []) {
      if (t.playerIndex !== (e.myIndex ?? 0) || !t.best?.isBingo || t.played?.isBingo) continue;
      const word = t.best.word;
      if (!/^[A-Z]{7}$/.test(t.rack || '') || word.length !== 7 || sorted(word) !== sorted(t.rack)) continue;
      out.set(sorted(t.rack), { rack: t.rack, answer: word });
    }
  }
  return [...out.values()];
}

/** A one-letter change of `word` that isn't in the dictionary (deterministic for a given word). */
export function nearMiss(word, dictionary) {
  let seed = 0;
  for (const ch of word) seed = (Math.imul(seed, 31) + ch.charCodeAt(0)) >>> 0;
  for (let k = 0; k < 60; k++) {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
    const pos = seed % word.length;
    const ch = ALPHABET[(seed >>> 8) % 26];
    if (ch === word[pos]) continue;
    const fake = word.slice(0, pos) + ch + word.slice(pos + 1);
    if (!dictionary.isValidWord(fake)) return fake;
  }
  return null;
}

/**
 * Every card the player could study now. archive: archived games (newest first, with optional `review`).
 * When `lexicon` is provided, card IDs are scoped per lexicon so switching word lists doesn't mix schedules.
 * Returns [{ id, kind, word?, rack?, answer, source: 'mine' | 'list' }].
 */
export function buildCards({ dictionary, archive = [], rejected = [], lexicon = '' }) {
  const cards = new Map();
  const add = (card) => { if (!cards.has(card.id)) cards.set(card.id, card); };
  const played = playedWords(archive);
  const validPrefix = lexicon ? `valid:${lexicon}:` : 'valid:';
  const anagramPrefix = lexicon ? `anagram:${lexicon}:` : 'anagram:';

  for (const m of missedBingos(archive)) {
    if (!dictionary?.isValidWord(m.answer)) continue;
    add({ id: `${anagramPrefix}${sorted(m.rack)}`, kind: 'anagram', rack: m.rack, answer: m.answer, source: 'mine' });
  }

  for (const w of [...rejected, ...challengedOff(archive)]) {
    if (dictionary && !dictionary.isValidWord(w)) {
      add({ id: `${validPrefix}${w}`, kind: 'valid', word: w, answer: false, source: 'mine' });
    }
  }

  const { twos, threes } = getShortWords(dictionary);
  for (const w of twos) {
    if (played.has(w)) continue;
    add({ id: `${validPrefix}${w}`, kind: 'valid', word: w, answer: true, source: 'list' });
    const fake = nearMiss(w, dictionary);
    if (fake) add({ id: `${validPrefix}${fake}`, kind: 'valid', word: fake, answer: false, source: 'list' });
  }
  for (const w of threes) {
    if (played.has(w)) continue;
    add({ id: `${validPrefix}${w}`, kind: 'valid', word: w, answer: true, source: 'list' });
    const fake = nearMiss(w, dictionary);
    if (fake) add({ id: `${validPrefix}${fake}`, kind: 'valid', word: fake, answer: false, source: 'list' });
  }
  return [...cards.values()];
}

/**
 * Pick a session: due cards first (lowest box first), then unseen cards, up to `size`.
 * Your own mistakes and missed bingos come before generic word-list cards.
 */
export function pickSession(cards, study, today = todayIndex(), size = SESSION_SIZE, rng = Math.random) {
  const personal = (c) => c.source === 'mine';
  const due = cards
    .filter((c) => study.cards[c.id] && study.cards[c.id].due <= today)
    .sort((a, b) => study.cards[a.id].box - study.cards[b.id].box);
  const fresh = cards.filter((c) => !study.cards[c.id]);
  const listCards = fresh.filter((c) => !personal(c));
  for (let i = listCards.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [listCards[i], listCards[j]] = [listCards[j], listCards[i]];
  }
  const freshOrdered = [...fresh.filter(personal), ...listCards];
  return [...due, ...freshOrdered].slice(0, size);
}

/** Cards due now (already studied and scheduled for today or earlier). */
export function dueCount(cards, study, today = todayIndex()) {
  return cards.filter((c) => study.cards[c.id] && study.cards[c.id].due <= today).length;
}

/** Check an anagram answer: any valid word using exactly the rack's letters counts. */
export function checkAnagram(rack, guess, dictionary) {
  const g = String(guess || '').trim().toUpperCase();
  return g.length === rack.length && sorted(g) === sorted(rack) && Boolean(dictionary?.isValidWord(g));
}
