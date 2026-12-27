// Pure helpers for reviewing games: rebuild boards from history, count unseen tiles,
// and find the best play for a rack. Shared by the app, the analysis worker and tests.

import { TILE_DISTRIBUTION, createEmptyBoard, getLetterPoints } from './constants.js';
import { generateAllLegalMoves } from './ai.js';

export const ALPHABET = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ', '_'];
const VOWELS = new Set([...'AEIOU']);

function boardTile(p) {
  return p.isBlank
    ? { id: -1, letter: '_', points: 0, isBlank: true, assignedLetter: p.letter }
    : { id: -1, letter: p.letter, points: getLetterPoints(p.letter), isBlank: false };
}

/**
 * Rebuild the board before every history entry.
 * Returns { before: board[] (one per entry), final: board }. Boards are fresh 15x15 arrays.
 * Throws if the history lacks placements (games recorded before placements were stored).
 */
export function boardsFromHistory(history) {
  let board = createEmptyBoard();
  const before = [];
  for (const entry of history) {
    before.push(board.map((row) => row.slice()));
    if (entry.type === 'play') {
      if (!Array.isArray(entry.placements)) throw new Error('History has no placements');
      for (const p of entry.placements) board[p.row][p.col] = boardTile(p);
    } else if (entry.type === 'challenge_success') {
      if (!Array.isArray(entry.removed)) throw new Error('History has no removed placements');
      for (const p of entry.removed) board[p.row][p.col] = null;
    }
  }
  return { before, final: board };
}

/** True when every play in the history can be replayed and reviewed (placements + racks recorded). */
export function isReviewable(history) {
  if (!Array.isArray(history) || history.length === 0) return false;
  return history.every((h) =>
    h.type === 'play' ? Array.isArray(h.placements) && typeof h.rackBefore === 'string'
      : h.type === 'challenge_success' ? Array.isArray(h.removed)
        : true
  );
}

/** Rack tiles from a compact letter string ("AEIRST_"), with synthetic ids for move generation. */
export function rackFromLetters(letters) {
  return [...String(letters || '')].map((ch, i) => ({
    id: 1000 + i,
    letter: ch,
    points: ch === '_' ? 0 : getLetterPoints(ch),
    isBlank: ch === '_',
  }));
}

/**
 * Tiles not visible to this player: the full distribution minus the board and their own rack.
 * Returns { counts: {A: n, ..., _: n}, total, vowels, consonants, blanks }.
 */
export function unseenTiles(board, myRack) {
  const counts = {};
  for (const ch of ALPHABET) counts[ch] = TILE_DISTRIBUTION[ch].count;
  const take = (ch) => { if (counts[ch] > 0) counts[ch] -= 1; };
  for (const row of board || []) {
    for (const cell of row) if (cell) take(cell.isBlank ? '_' : cell.letter);
  }
  for (const t of myRack || []) take(t.isBlank ? '_' : t.letter);
  let total = 0, vowels = 0, consonants = 0;
  for (const ch of ALPHABET) {
    total += counts[ch];
    if (ch === '_') continue;
    if (VOWELS.has(ch)) vowels += counts[ch];
    else consonants += counts[ch];
  }
  return { counts, total, vowels, consonants, blanks: counts._ };
}

/** All legal plays for a rack, highest score first (ties: fewer tiles used). */
export function rankMoves(board, rack, dictionary, { timeBudgetMs = 3000 } = {}) {
  const moves = generateAllLegalMoves(board, rack, dictionary, { timeBudgetMs });
  moves.sort((a, b) => b.score - a.score || a.usedCount - b.usedCount);
  return moves;
}

/**
 * Review every turn of a finished game. For each play/swap/pass: what was played and the best play.
 * onProgress(done, total) is called after each analysed turn.
 */
/** Return the Set of history indices for `play` entries that were subsequently challenged off. */
function challengedOffPlayIndices(history) {
  const reverted = new Set();
  const list = history || [];
  for (let i = 0; i < list.length; i++) {
    const e = list[i];
    if (e.type !== 'challenge_success') continue;
    for (let j = i - 1; j >= 0; j--) {
      if (list[j].type === 'play' && list[j].playerIndex === e.targetIndex && !reverted.has(j)) {
        reverted.add(j);
        break;
      }
    }
  }
  return reverted;
}

export function reviewGame(history, dictionary, { onProgress, timeBudgetMs = 3000 } = {}) {
  const { before } = boardsFromHistory(history);
  const reverted = challengedOffPlayIndices(history);
  const turns = history
    .map((entry, i) => ({ entry, i }))
    .filter(({ entry }) => ['play', 'swap', 'pass'].includes(entry.type) && typeof entry.rackBefore === 'string');
  const out = [];
  turns.forEach(({ entry, i }, n) => {
    const rack = rackFromLetters(entry.rackBefore);
    const ranked = rankMoves(before[i], rack, dictionary, { timeBudgetMs });
    const best = ranked[0] || null;
    let bestEq = best;
    for (const m of ranked) {
      if ((m.equity ?? m.score) > (bestEq?.equity ?? bestEq?.score ?? -Infinity)) bestEq = m;
    }
    const strategic = bestEq && best && bestEq !== best && (bestEq.equity - (best.equity ?? best.score)) >= 4
      ? {
          word: bestEq.word,
          score: bestEq.score,
          leave: bestEq.leave ?? 0,
          equity: bestEq.equity ?? bestEq.score,
          isBingo: Boolean(bestEq.isBingo),
          placements: bestEq.placements.map((p) => ({
            row: p.row,
            col: p.col,
            letter: p.assignedLetter || rack.find((t) => t.id === p.tileId)?.letter,
            isBlank: Boolean(rack.find((t) => t.id === p.tileId)?.isBlank),
          })),
        }
      : null;
    const hasBingo = ranked.some((m) => m.isBingo);
    const wasReverted = entry.type === 'play' && reverted.has(i);
    const played = entry.type === 'play' && !wasReverted ? entry.score : 0;
    out.push({
      index: i,
      seq: entry.seq,
      playerIndex: entry.playerIndex,
      type: entry.type,
      rack: entry.rackBefore,
      challengedOff: wasReverted,
      hasBingo,
      played: entry.type === 'play'
        ? {
            words: entry.words,
            score: wasReverted ? 0 : entry.score,
            isBingo: wasReverted ? false : Boolean(entry.isBingo),
            placements: entry.placements,
          }
        : null,
      best: best
        ? {
            word: best.word,
            score: best.score,
            leave: best.leave ?? 0,
            equity: best.equity ?? best.score,
            isBingo: Boolean(best.isBingo),
            placements: best.placements.map((p) => ({
              row: p.row,
              col: p.col,
              letter: p.assignedLetter || rack.find((t) => t.id === p.tileId)?.letter,
              isBlank: Boolean(rack.find((t) => t.id === p.tileId)?.isBlank),
            })),
          }
        : null,
      strategic,
      lost: Math.max(0, (best?.score || 0) - played),
    });
    onProgress?.(n + 1, turns.length);
  });
  return out;
}

/** Totals for one player's reviewed turns: efficiency (played / best) and bingos found vs available. */
export function summarizeReview(turns, playerIndex) {
  let played = 0, best = 0, bingosAvailable = 0, bingosFound = 0;
  for (const t of turns) {
    if (t.playerIndex !== playerIndex) continue;
    const pScore = t.challengedOff ? 0 : (t.played?.score || 0);
    played += pScore;
    best += Math.max(t.best?.score || 0, pScore);
    const playedBingo = !t.challengedOff && Boolean(t.played?.isBingo);
    if (t.hasBingo || t.best?.isBingo || playedBingo) bingosAvailable++;
    if (playedBingo) bingosFound++;
  }
  return {
    played,
    best,
    efficiency: best > 0 ? Math.round((played / best) * 100) : 100,
    bingosAvailable: Math.max(bingosAvailable, bingosFound),
    bingosFound,
  };
}

/**
 * A player's points per turn in one game (their scored plays ÷ their turns, swaps and passes included).
 * Challenged-off phony plays count as 0 points. Returns null when they had no turns.
 */
export function pointsPerTurn(history, playerIndex) {
  const reverted = challengedOffPlayIndices(history);
  let points = 0, turns = 0;
  const list = history || [];
  for (let i = 0; i < list.length; i++) {
    const h = list[i];
    if (h.playerIndex !== playerIndex || !['play', 'swap', 'pass'].includes(h.type)) continue;
    turns++;
    if (h.type === 'play' && !reverted.has(i)) points += h.score || 0;
  }
  return turns ? points / turns : null;
}

/**
 * The player's level for the matched AI: average points per turn over their last `limit` finished
 * AI games (archive entries, newest first). Returns null with no history.
 */
export function playerLevel(archiveEntries, limit = 10) {
  const rates = archiveEntries
    .filter((e) => e.role === 'ai' && e.state?.status === 'finished')
    .slice(0, limit)
    .map((e) => pointsPerTurn(e.state.history, e.myIndex ?? 0))
    .filter((r) => r !== null);
  if (!rates.length) return null;
  return rates.reduce((a, b) => a + b, 0) / rates.length;
}
