// Daily puzzle data and scoring (pure; storage helpers use localStorage when present).
// Puzzles are precomputed by bin/scrabble-puzzles.mjs into data/puzzles.json, identical for everyone.

import { BOARD_SIZE, getLetterPoints } from './constants.js';
import { validateAndScoreMove, findInvalidWords } from './rules.js';

const STORAGE_KEY = 'zach_scrabble_daily_v1';

/** Local calendar date as YYYY-MM-DD. */
export function localDateKey(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function dayIndex(iso) {
  return Math.round(Date.parse(`${iso}T00:00:00Z`) / 86400000);
}

/** Puzzle number (#1 is the first day in the file). */
export function puzzleNumber(data, date) {
  return dayIndex(date) - dayIndex(data.start) + 1;
}

export function findPuzzle(data, date) {
  return data?.puzzles?.find((p) => p.d === date) || null;
}

/** Board tiles from the 225-char string ('.' empty, A-Z, a-z = blank showing that letter). */
export function boardFromString(str) {
  const board = [];
  for (let r = 0; r < BOARD_SIZE; r++) {
    const row = [];
    for (let c = 0; c < BOARD_SIZE; c++) {
      const ch = str[r * BOARD_SIZE + c];
      if (ch === '.') row.push(null);
      else if (ch >= 'a' && ch <= 'z') {
        row.push({ id: 200 + r * BOARD_SIZE + c, letter: '_', points: 0, isBlank: true, assignedLetter: ch.toUpperCase() });
      } else {
        row.push({ id: 200 + r * BOARD_SIZE + c, letter: ch, points: getLetterPoints(ch), isBlank: false });
      }
    }
    board.push(row);
  }
  return board;
}

export function rackFromString(str) {
  return [...str].map((ch, i) => ({
    id: i,
    letter: ch,
    points: ch === '_' ? 0 : getLetterPoints(ch),
    isBlank: ch === '_',
  }));
}

/** Placements ({row, col, letter, isBlank}) for a compact top move ({w, r, c, d}). */
export function placementsForMove(board, move) {
  const [dr, dc] = move.d === 'H' ? [0, 1] : [1, 0];
  const out = [];
  [...move.w].forEach((ch, i) => {
    const row = move.r + dr * i;
    const col = move.c + dc * i;
    if (!board[row][col]) {
      out.push({ row, col, letter: ch.toUpperCase(), isBlank: ch !== ch.toUpperCase() });
    }
  });
  return out;
}

/**
 * Score a submitted move. placements: [{row, col, tile}] (tile from the puzzle rack, blanks with assignedLetter).
 * Returns { ok, score, words, isBingo } or { ok: false, error }.
 */
export function scorePuzzleMove(board, placements, dictionary) {
  const res = validateAndScoreMove(board, placements);
  if (!res.valid) return { ok: false, error: res.error };
  if (!dictionary?.isLoaded()) return { ok: false, error: 'Dictionary is still loading. Try again in a moment.' };
  const invalid = findInvalidWords(res.words, dictionary);
  if (invalid.length) return { ok: false, error: `Not in dictionary: ${invalid.join(', ')}` };
  return { ok: true, score: res.totalScore, words: res.words.map((w) => w.word), isBingo: res.isBingo };
}

/** 1-5 stars for a score against the puzzle's best. */
export function starsFor(score, best) {
  if (!score || !best || best <= 0) return 0;
  const ratio = score / best;
  if (ratio >= 1) return 5;
  if (ratio >= 0.85) return 4;
  if (ratio >= 0.65) return 3;
  if (ratio >= 0.4) return 2;
  return 1;
}

export function starString(stars) {
  return '★'.repeat(stars) + '☆'.repeat(5 - stars);
}

/** Spoiler-free share text. */
export function shareText(number, score, best) {
  return `Scrabble daily #${number} · ${score}/${best} ${starString(starsFor(score, best))}`;
}

// ---------- Progress (localStorage) ----------

function defaultStorage() {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

export function loadProgress(storage = defaultStorage()) {
  try {
    const raw = JSON.parse(storage?.getItem(STORAGE_KEY) || '{}');
    return raw && raw.results && typeof raw.results === 'object' && !Array.isArray(raw.results)
      ? raw
      : { results: {} };
  } catch {
    return { results: {} };
  }
}

function saveProgress(progress, storage = defaultStorage()) {
  try {
    storage?.setItem(STORAGE_KEY, JSON.stringify(progress));
  } catch { /* ignore */ }
}

/** Record an attempt; keeps the best score and its words. Returns the day's result. */
export function recordAttempt(date, { score, words }, storage = defaultStorage()) {
  const progress = loadProgress(storage);
  const prev = progress.results[date] || { best: 0, words: [], attempts: 0, revealed: false };
  const next = { ...prev, attempts: prev.attempts + 1 };
  if (score > prev.best) {
    next.best = score;
    next.words = words;
  }
  progress.results[date] = next;
  saveProgress(progress, storage);
  return next;
}

export function markRevealed(date, storage = defaultStorage()) {
  const progress = loadProgress(storage);
  const prev = progress.results[date] || { best: 0, words: [], attempts: 0 };
  progress.results[date] = { ...prev, revealed: true };
  saveProgress(progress, storage);
  return progress.results[date];
}

/** Consecutive days with a scored attempt, ending today (or yesterday if today isn't played yet). */
export function streak(progress, today) {
  const played = (d) => (progress?.results?.[d]?.best || 0) > 0;
  let day = dayIndex(today);
  if (!Number.isFinite(day)) return 0;
  if (!played(today)) day -= 1;
  let n = 0;
  while (played(new Date(day * 86400000).toISOString().slice(0, 10))) {
    n++;
    day--;
  }
  return n;
}
