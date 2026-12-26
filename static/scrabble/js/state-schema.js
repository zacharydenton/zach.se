// Strict structural validation for game state received from the network, a LAN peer, or localStorage.
// Shared by the browser client and the Cloudflare Worker (pure, no DOM or runtime imports).

import { BOARD_SIZE, RACK_SIZE, TILE_DISTRIBUTION, createTileBag } from './constants.js';
import { isLexicon } from './lexicons.js';

const TOTAL_TILES = createTileBag().length;
const MAX_NAME_LEN = 32;
const MAX_HISTORY = 1200;
const MAX_MOVE_WORDS = 8;
const MOVE_TYPES = new Set(['play', 'swap', 'pass', 'challenge_success', 'challenge_fail']);
const END_REASONS = new Set(['went_out', 'scoreless_turns', 'timeout']);

const isInt = (n) => Number.isSafeInteger(n);
const isWord = (w) => typeof w === 'string' && /^[A-Z]{2,15}$/.test(w);
const isName = (s) => typeof s === 'string' && s.length <= MAX_NAME_LEN;
const isIdx = (n) => n === 0 || n === 1;
const isCell = (n) => isInt(n) && n >= 0 && n < BOARD_SIZE;

export function isValidTile(t) {
  if (!t || typeof t !== 'object' || Array.isArray(t)) return false;
  if (!isInt(t.id) || t.id < 0 || t.id >= TOTAL_TILES) return false;
  if (typeof t.letter !== 'string' || !/^[A-Z_]$/.test(t.letter)) return false;
  if (t.points !== TILE_DISTRIBUTION[t.letter].points) return false;
  if (t.isBlank !== (t.letter === '_')) return false;
  if (t.assignedLetter !== undefined && t.assignedLetter !== null) {
    if (!t.isBlank || typeof t.assignedLetter !== 'string' || !/^[A-Z]$/.test(t.assignedLetter)) return false;
  }
  return true;
}

function isValidBoardTile(t) {
  return isValidTile(t) && (!t.isBlank || /^[A-Z]$/.test(t.assignedLetter || ''));
}

function isValidLastMove(m) {
  if (m === null || m === undefined) return true;
  if (typeof m !== 'object' || Array.isArray(m)) return false;
  if (!MOVE_TYPES.has(m.type) || !isIdx(m.playerIndex) || !isName(m.playerName ?? '')) return false;
  if (m.words !== undefined && !(Array.isArray(m.words) && m.words.length <= MAX_MOVE_WORDS && m.words.every(isWord))) return false;
  if (m.invalidWords !== undefined && !(Array.isArray(m.invalidWords) && m.invalidWords.length <= MAX_MOVE_WORDS && m.invalidWords.every(isWord))) return false;
  for (const k of ['score', 'count', 'revertedScore', 'prevScorelessTurns']) {
    if (m[k] !== undefined && !isInt(m[k])) return false;
  }
  if (m.challengeable !== undefined && typeof m.challengeable !== 'boolean') return false;
  if (m.placements !== undefined) {
    if (!Array.isArray(m.placements) || m.placements.length > RACK_SIZE) return false;
    for (const p of m.placements) {
      if (!p || !isCell(p.row) || !isCell(p.col) || !isValidBoardTile(p.tile)) return false;
    }
  }
  if (
    m.drawnTileIds !== undefined &&
    !(Array.isArray(m.drawnTileIds) && m.drawnTileIds.length <= RACK_SIZE && m.drawnTileIds.every((id) => isInt(id) && id >= 0 && id < TOTAL_TILES))
  ) {
    return false;
  }
  if (m.type === 'play' && m.challengeable === true) {
    if (!Array.isArray(m.placements) || !Array.isArray(m.words) || m.words.length === 0) return false;
  }
  if (m.targetName !== undefined && !isName(m.targetName)) return false;
  return true;
}

function isValidHistoryEntry(h) {
  if (!h || typeof h !== 'object') return false;
  if (!MOVE_TYPES.has(h.type) || !isIdx(h.playerIndex) || !isName(h.playerName ?? '')) return false;
  if (h.seq !== undefined && !isInt(h.seq)) return false;
  if (h.score !== undefined && !isInt(h.score)) return false;
  if (h.count !== undefined && !isInt(h.count)) return false;
  if (h.words !== undefined && !(Array.isArray(h.words) && h.words.length <= MAX_MOVE_WORDS && h.words.every(isWord))) return false;
  if (h.invalidWords !== undefined && !(Array.isArray(h.invalidWords) && h.invalidWords.length <= MAX_MOVE_WORDS && h.invalidWords.every(isWord))) return false;
  if (h.isBingo !== undefined && typeof h.isBingo !== 'boolean') return false;
  if (h.rackBefore !== undefined && !(typeof h.rackBefore === 'string' && /^[A-Z_]{0,7}$/.test(h.rackBefore))) return false;
  if (h.targetIndex !== undefined && !isIdx(h.targetIndex)) return false;
  for (const key of ['placements', 'removed']) {
    if (h[key] === undefined) continue;
    const list = h[key];
    if (!Array.isArray(list) || list.length < 1 || list.length > RACK_SIZE) return false;
    for (const p of list) {
      if (!p || typeof p !== 'object' || !isCell(p.row) || !isCell(p.col)) return false;
      if (typeof p.letter !== 'string' || !/^[A-Z]$/.test(p.letter) || typeof p.isBlank !== 'boolean') return false;
    }
  }
  return true;
}

function isValidEndSummary(s) {
  if (s === null || s === undefined) return true;
  if (typeof s !== 'object' || Array.isArray(s)) return false;
  if (s.reason !== undefined && !END_REASONS.has(s.reason)) return false;
  if (!Array.isArray(s.finalScores) || s.finalScores.length !== 2 || !s.finalScores.every(isInt)) return false;
  if (!Array.isArray(s.adjustments) || s.adjustments.length !== 2 || !s.adjustments.every(isInt)) return false;
  if (!(s.winnerIndex === null || isIdx(s.winnerIndex))) return false;
  if (s.wentOutIndex !== undefined && s.wentOutIndex !== null && !isIdx(s.wentOutIndex)) return false;
  if (s.timedOutIndex !== undefined && !isIdx(s.timedOutIndex)) return false;
  return true;
}

/**
 * Validate a full canonical game state (both racks + bag). Every tile id must appear exactly once.
 */
export function validateGameState(state) {
  if (!state || typeof state !== 'object' || Array.isArray(state)) return false;
  if (typeof state.gameId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(state.gameId)) return false;
  if (typeof state.roomId !== 'string' || state.roomId.length > 40) return false;
  if (state.mode !== 'auto' && state.mode !== 'challenge') return false;
  if (state.lexicon !== undefined && !isLexicon(state.lexicon)) return false;
  if (!isInt(state.seq) || state.seq < 1) return false;
  if (state.status !== 'playing' && state.status !== 'finished') return false;
  if (!isIdx(state.turn)) return false;
  if (!isInt(state.consecutiveScorelessTurns) || state.consecutiveScorelessTurns < 0) return false;
  if (typeof state.pendingEndGame !== 'boolean') return false;
  if (state.pendingEndReason !== undefined && state.pendingEndReason !== 'went_out' && state.pendingEndReason !== 'scoreless_turns') return false;
  if (state.guestJoined !== undefined && typeof state.guestJoined !== 'boolean') return false;
  if (state.turnLimitHours !== undefined && ![0, 24, 72].includes(state.turnLimitHours)) return false;
  if (state.blitzMinutes !== undefined && ![0, 3, 5, 10].includes(state.blitzMinutes)) return false;
  if (state.clocksMs !== undefined) {
    if (!Array.isArray(state.clocksMs) || state.clocksMs.length !== 2) return false;
    if (!state.clocksMs.every((n) => isInt(n) && n >= 0 && n <= 3600000)) return false;
  }

  const seen = new Set();
  const letterCounts = Object.create(null);
  const take = (t) => {
    if (seen.has(t.id)) return false;
    seen.add(t.id);
    letterCounts[t.letter] = (letterCounts[t.letter] || 0) + 1;
    return true;
  };

  if (!Array.isArray(state.board) || state.board.length !== BOARD_SIZE) return false;
  for (const row of state.board) {
    if (!Array.isArray(row) || row.length !== BOARD_SIZE) return false;
    for (const cell of row) {
      if (cell === null) continue;
      if (!isValidBoardTile(cell) || !take(cell)) return false;
    }
  }

  if (!Array.isArray(state.players) || state.players.length !== 2) return false;
  for (let i = 0; i < 2; i++) {
    const p = state.players[i];
    if (!p || typeof p !== 'object' || p.index !== i || !isName(p.name) || !isInt(p.score)) return false;
    if (!Array.isArray(p.rack) || p.rack.length > RACK_SIZE) return false;
    for (const t of p.rack) {
      if (!isValidTile(t) || !take(t)) return false;
    }
  }

  if (!Array.isArray(state.bag)) return false;
  for (const t of state.bag) {
    if (!isValidTile(t) || t.assignedLetter || !take(t)) return false;
  }
  if (seen.size !== TOTAL_TILES) return false;
  for (const [letter, info] of Object.entries(TILE_DISTRIBUTION)) {
    if (letterCounts[letter] !== info.count) return false;
  }

  if (!isValidLastMove(state.lastMove)) return false;
  if (!Array.isArray(state.history) || state.history.length > MAX_HISTORY) return false;
  if (!state.history.every(isValidHistoryEntry)) return false;
  if (!isValidEndSummary(state.endSummary)) return false;
  if (state.status === 'finished' && !state.endSummary) return false;
  return true;
}

/**
 * True when `state` is a valid, untouched new game: empty board, two full racks, zero scores.
 */
export function isFreshGame(state) {
  if (!validateGameState(state)) return false;
  if (state.seq !== 1 || state.status !== 'playing' || state.history.length !== 0) return false;
  if (state.lastMove !== null || state.endSummary !== null || state.consecutiveScorelessTurns !== 0 || state.pendingEndGame) {
    return false;
  }
  if (state.board.some((row) => row.some((c) => c !== null))) return false;
  return state.players.every((p) => p.score === 0 && p.rack.length === RACK_SIZE && p.rack.every((t) => !t.assignedLetter));
}

/**
 * Validate a per-player view (serializeForPlayer output) received from a LAN host.
 */
export function validatePlayerView(view) {
  if (!view || typeof view !== 'object' || Array.isArray(view)) return false;
  if (typeof view.gameId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(view.gameId)) return false;
  if (view.mode !== 'auto' && view.mode !== 'challenge') return false;
  if (view.lexicon !== undefined && !isLexicon(view.lexicon)) return false;
  if (view.turnLimitHours !== undefined && ![0, 24, 72].includes(view.turnLimitHours)) return false;
  if (view.blitzMinutes !== undefined && ![0, 3, 5, 10].includes(view.blitzMinutes)) return false;
  if (view.clocksMs !== undefined) {
    if (!Array.isArray(view.clocksMs) || view.clocksMs.length !== 2) return false;
    if (!view.clocksMs.every((n) => isInt(n) && n >= 0 && n <= 3600000)) return false;
  }
  if (view.guestJoined !== undefined && typeof view.guestJoined !== 'boolean') return false;
  if (!isInt(view.seq) || view.seq < 1 || !isInt(view.bagCount) || view.bagCount < 0 || view.bagCount > TOTAL_TILES) {
    return false;
  }
  if (view.status !== 'playing' && view.status !== 'finished') return false;
  if (!isIdx(view.turn) || !isIdx(view.myIndex)) return false;
  if (typeof view.pendingEndGame !== 'boolean') return false;
  if (view.pendingEndReason !== undefined && view.pendingEndReason !== 'went_out' && view.pendingEndReason !== 'scoreless_turns') return false;
  if (view.consecutiveScorelessTurns !== undefined && (!isInt(view.consecutiveScorelessTurns) || view.consecutiveScorelessTurns < 0)) return false;
  if (view.roomId !== undefined && (typeof view.roomId !== 'string' || view.roomId.length > 40)) return false;
  const seen = new Set();
  const take = (t) => {
    if (seen.has(t.id)) return false;
    seen.add(t.id);
    return true;
  };
  if (!Array.isArray(view.board) || view.board.length !== BOARD_SIZE) return false;
  for (const row of view.board) {
    if (!Array.isArray(row) || row.length !== BOARD_SIZE) return false;
    for (const cell of row) {
      if (cell === null) continue;
      if (!isValidBoardTile(cell) || !take(cell)) return false;
    }
  }
  if (!Array.isArray(view.myRack) || view.myRack.length > RACK_SIZE) return false;
  for (const t of view.myRack) {
    if (!isValidTile(t) || !take(t)) return false;
  }
  if (!Array.isArray(view.players) || view.players.length !== 2) return false;
  for (let i = 0; i < 2; i++) {
    const p = view.players[i];
    if (!p || typeof p !== 'object' || p.index !== i || !isName(p.name) || !isInt(p.score)) return false;
    if (!isInt(p.rackCount) || p.rackCount < 0 || p.rackCount > RACK_SIZE) return false;
    if (i === view.myIndex && p.rackCount !== view.myRack.length) return false;
    if (p.rack !== undefined) {
      if (!Array.isArray(p.rack) || p.rack.length > RACK_SIZE || p.rack.length !== p.rackCount) return false;
      for (const t of p.rack) {
        if (!isValidTile(t)) return false;
        if (i !== view.myIndex && !take(t)) return false;
      }
    }
  }
  if (!isValidLastMove(view.lastMove)) return false;
  if (!Array.isArray(view.history) || view.history.length > MAX_HISTORY || !view.history.every(isValidHistoryEntry)) {
    return false;
  }
  if (!isValidEndSummary(view.endSummary)) return false;
  if (view.status === 'finished' && !view.endSummary) return false;
  return true;
}
