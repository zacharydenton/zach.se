// Deterministic action log replay, shared by the browser (offline queue) and the Worker (verification).
// The server never stores a client-supplied mid-game state: it replays the client's actions through the
// same pure engine and keeps its own result. Only brand-new games are accepted as whole states.

import { lexiconOf } from './lexicons.js';
import { RACK_SIZE, MIN_BAG_FOR_SWAP } from './constants.js';
import { validateAndScoreMove, findInvalidWords } from './rules.js';
import {
  BLITZ_MINUTES,
  applyPlay,
  applySwap,
  applyPass,
  applyChallenge,
  acceptPendingEndGame,
  compactPlacements,
  rackLetters,
} from './game.js';
import { validateGameState, isFreshGame } from './state-schema.js';

export const MAX_ACTIONS_PER_SYNC = 16;
const ACTION_TYPES = new Set(['PLAY', 'SWAP', 'PASS', 'CHALLENGE', 'ACCEPT_END', 'JOIN', 'NEW_GAME']);

export function cleanName(raw, fallback) {
  if (typeof raw !== 'string') return fallback;
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 16);
  return cleaned || fallback;
}

const fail = (error) => ({ ok: false, error });

/**
 * Apply one action to `state` (null for a room that has no game yet).
 * `ctx`: { dictionary?, dictionaries?, roomId? }
 *   dictionaries(lexicon) returns the Dictionary for a game's word list (preferred over `dictionary`);
 *   roomId pins NEW_GAME states to the room they are synced to.
 */
export function applyAction(state, action, ctx = {}) {
  if (!action || typeof action !== 'object' || !ACTION_TYPES.has(action.type)) {
    return fail('Unknown action');
  }
  const { roomId = null, byPlayer } = ctx;
  const dictionary = ctx.dictionaries ? ctx.dictionaries(lexiconOf(state)) || null : ctx.dictionary || null;

  if (action.type === 'NEW_GAME') {
    const fresh = action.state;
    if (!isFreshGame(fresh)) return fail('Invalid new game');
    if (roomId && String(fresh.roomId).toUpperCase() !== String(roomId).toUpperCase()) {
      return fail('New game is for a different room');
    }
    if (!state && byPlayer !== undefined && byPlayer !== 0) {
      return fail('Only the host can create a room');
    }
    if (state) {
      // Rematch: only after the previous game ended, and only from that exact game
      if (state.status !== 'finished') return fail('Current game is not finished');
      if (action.prevGameId !== state.gameId) return fail('Rematch is for a different game');
      if (fresh.gameId === state.gameId) return fail('Rematch must start a new game');
    }
    const blitz = BLITZ_MINUTES.includes(fresh.blitzMinutes) ? fresh.blitzMinutes : 0;
    const cleanTile = (t) => ({ id: t.id, letter: t.letter, points: t.points, isBlank: t.isBlank });
    const next = {
      gameId: fresh.gameId,
      roomId: fresh.roomId,
      mode: fresh.mode,
      lexicon: lexiconOf(fresh),
      turnLimitHours: blitz > 0 ? 0 : (fresh.turnLimitHours ?? 0),
      ...(blitz > 0 ? { blitzMinutes: blitz, clocksMs: [blitz * 60000, blitz * 60000] } : {}),
      seq: 1,
      status: 'playing',
      turn: fresh.turn,
      board: Array.from({ length: 15 }, () => Array(15).fill(null)),
      players: [
        { index: 0, name: cleanName(fresh.players[0].name, 'P1'), score: 0, rack: fresh.players[0].rack.map(cleanTile) },
        { index: 1, name: cleanName(fresh.players[1].name, 'P2'), score: 0, rack: fresh.players[1].rack.map(cleanTile) },
      ],
      bag: fresh.bag.map(cleanTile),
      lastMove: null,
      history: [],
      consecutiveScorelessTurns: 0,
      pendingEndGame: false,
      endSummary: null,
    };
    if (state) {
      // Rematch preserves room membership so a client cannot reset guestJoined back to false
      if (state.guestJoined !== undefined) next.guestJoined = state.guestJoined;
    } else if (fresh.guestJoined !== undefined) {
      next.guestJoined = fresh.guestJoined;
    }
    return { ok: true, state: next };
  }

  if (!state) return fail('No game in this room yet');

  if (action.type === 'JOIN') {
    if (byPlayer !== undefined && byPlayer !== 1) return fail('Only the guest can join');
    if (state.status !== 'playing') return fail('Game is already over');
    if (state.guestJoined !== false) return fail('Guest already joined');
    const next = structuredClone(state);
    next.players[1].name = cleanName(action.name, 'P2');
    next.guestJoined = true;
    next.seq += 1;
    return { ok: true, state: next };
  }

  const idx = action.playerIndex;
  if (idx !== 0 && idx !== 1) return fail('Invalid player');
  if (byPlayer !== undefined && idx !== byPlayer) return fail('Action does not match player seat');

  switch (action.type) {
    case 'PLAY':
      return applyPlay(state, idx, action.placements, dictionary);
    case 'SWAP':
      return applySwap(state, idx, action.tileIds);
    case 'PASS':
      return applyPass(state, idx);
    case 'CHALLENGE':
      return applyChallenge(state, idx, dictionary);
    case 'ACCEPT_END':
      return acceptPendingEndGame(state, idx);
    default:
      return fail('Unknown action');
  }
}

/**
 * Replay a list of actions. Returns { ok, state, steps } or { ok: false, error, index }.
 */
export function applyActions(state, actions, ctx = {}) {
  if (!Array.isArray(actions) || actions.length === 0 || actions.length > MAX_ACTIONS_PER_SYNC) {
    return { ok: false, error: 'Invalid action list', index: -1 };
  }
  let cur = state;
  const steps = [];
  for (let i = 0; i < actions.length; i++) {
    const res = applyAction(cur, actions[i], ctx);
    if (!res.ok) return { ok: false, error: res.error, index: i };
    cur = res.state;
    steps.push(cur);
  }
  if (!validateGameState(cur)) return { ok: false, error: 'Replay produced an invalid state', index: -1 };
  return { ok: true, state: cur, steps };
}

/**
 * Optimistically apply a player's own action onto a redacted `playerView` (which has no hidden bag
 * or opponent rack) for 0ms instant UI response while waiting for the server's authoritative ACK.
 * Replacement tiles drawn from the server bag arrive in the ACK ~40ms later.
 */
export function applyOptimisticOnlineAction(view, action, { dictionary = null } = {}) {
  if (!view || !action || typeof action !== 'object') return fail('Invalid action');
  if (view.status !== 'playing') return fail('Game is already over.');
  const idx = action.playerIndex;
  if (idx !== view.myIndex) return fail('Action does not match player seat');

  if (action.type === 'PLAY') {
    if (view.pendingEndGame) return fail('Accept or challenge the final move first.');
    if (view.turn !== idx) return fail('It is not your turn.');
    const raw = action.placements;
    if (!Array.isArray(raw) || raw.length === 0 || raw.length > RACK_SIZE) {
      return fail('Place between 1 and 7 tiles.');
    }
    const rackById = new Map(view.myRack.map((t) => [t.id, t]));
    const usedIds = new Set();
    const placements = [];
    for (const p of raw) {
      if (!p || typeof p !== 'object') return fail('Invalid tile placement.');
      const tileId = p.tileId ?? p.tile?.id;
      const rackTile = rackById.get(tileId);
      if (!rackTile) return fail('Tile is not in your rack.');
      if (usedIds.has(tileId)) return fail('Duplicate tile in move.');
      usedIds.add(tileId);
      const placedTile = { ...rackTile };
      if (placedTile.isBlank) {
        placedTile.assignedLetter = String(p.assignedLetter ?? p.tile?.assignedLetter ?? '').toUpperCase();
      }
      placements.push({ row: p.row, col: p.col, tile: placedTile });
    }
    const moveResult = validateAndScoreMove(view.board, placements);
    if (!moveResult.valid) return fail(moveResult.error);
    if (view.mode === 'auto') {
      if (!dictionary || !dictionary.isLoaded()) {
        return fail('Dictionary is still loading. Try again in a moment.');
      }
      const invalidWords = findInvalidWords(moveResult.words, dictionary);
      if (invalidWords.length > 0) {
        return { ok: false, error: `Not in dictionary: ${invalidWords.join(', ')}`, invalidWords };
      }
    }

    const next = structuredClone(view);
    for (const { row, col, tile } of placements) next.board[row][col] = tile;
    const rackBefore = rackLetters(view.myRack);
    next.myRack = next.myRack.filter((t) => !usedIds.has(t.id));
    next.players[idx].score += moveResult.totalScore;
    next.players[idx].rackCount = next.myRack.length;
    next.bagCount = Math.max(0, (next.bagCount ?? 0) - Math.min(usedIds.size, next.bagCount ?? 0));
    const words = moveResult.words.map((w) => w.word);
    next.lastMove = {
      type: 'play',
      playerIndex: idx,
      playerName: next.players[idx].name,
      placements: placements.map(({ row, col, tile }) => ({ row, col, tile })),
      words,
      score: moveResult.totalScore,
      isBingo: moveResult.isBingo,
      challengeable: next.mode === 'challenge',
    };
    next.history.push({
      seq: next.seq,
      type: 'play',
      playerIndex: idx,
      playerName: next.players[idx].name,
      words,
      score: moveResult.totalScore,
      isBingo: moveResult.isBingo,
      placements: compactPlacements(placements),
      rackBefore,
    });
    next.seq += 1;
    next.turn = 1 - idx;
    return { ok: true, view: next, moveResult };
  }

  if (action.type === 'SWAP') {
    if (view.pendingEndGame) return fail('Accept or challenge the final move first.');
    if (view.turn !== idx) return fail('It is not your turn.');
    if ((view.bagCount ?? 0) < MIN_BAG_FOR_SWAP) {
      return fail(`Cannot swap when fewer than ${MIN_BAG_FOR_SWAP} tiles remain in the bag.`);
    }
    const tileIds = action.tileIds;
    if (!Array.isArray(tileIds) || tileIds.length < 1 || tileIds.length > RACK_SIZE) {
      return fail('Select between 1 and 7 tiles to swap.');
    }
    const unique = new Set(tileIds);
    if (unique.size !== tileIds.length) return fail('Duplicate tiles in swap request.');
    const kept = view.myRack.filter((t) => !unique.has(t.id));
    if (view.myRack.length - kept.length !== unique.size) return fail('Selected tile not in rack.');
    const next = structuredClone(view);
    next.myRack = kept;
    next.players[idx].rackCount = kept.length;
    next.lastMove = {
      type: 'swap',
      playerIndex: idx,
      playerName: next.players[idx].name,
      count: unique.size,
      challengeable: false,
    };
    next.history.push({
      seq: next.seq,
      type: 'swap',
      playerIndex: idx,
      playerName: next.players[idx].name,
      count: unique.size,
      rackBefore: rackLetters(view.myRack),
    });
    next.seq += 1;
    next.turn = 1 - idx;
    return { ok: true, view: next };
  }

  if (action.type === 'PASS') {
    if (view.turn !== idx) return fail('It is not your turn.');
    const next = structuredClone(view);
    if (!view.pendingEndGame) {
      next.lastMove = { type: 'pass', playerIndex: idx, playerName: next.players[idx].name, challengeable: false };
      next.history.push({
        seq: next.seq,
        type: 'pass',
        playerIndex: idx,
        playerName: next.players[idx].name,
        rackBefore: rackLetters(view.myRack),
      });
      next.turn = 1 - idx;
    } else {
      next.pendingEndGame = false;
    }
    next.seq += 1;
    return { ok: true, view: next };
  }

  if (action.type === 'CHALLENGE') {
    if (view.mode !== 'challenge') return fail('Challenges are only enabled in Challenge Mode.');
    if (view.turn !== idx) return fail('You can only challenge on your turn.');
    if (!view.lastMove || !view.lastMove.challengeable || view.lastMove.type !== 'play') {
      return fail('There is no move to challenge.');
    }
    const next = structuredClone(view);
    next.lastMove.challengeable = false;
    next.seq += 1;
    return { ok: true, view: next };
  }

  if (action.type === 'ACCEPT_END') {
    if (!view.pendingEndGame) return fail('No pending game end to accept.');
    if (view.turn !== idx) return fail('Only the opponent can accept or challenge.');
    const next = structuredClone(view);
    next.pendingEndGame = false;
    if (next.lastMove) next.lastMove.challengeable = false;
    next.seq += 1;
    return { ok: true, view: next };
  }

  return fail('Unknown action');
}
