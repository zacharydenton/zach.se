// Deterministic action log replay, shared by the browser (offline queue) and the Worker (verification).
// The server never stores a client-supplied mid-game state: it replays the client's actions through the
// same pure engine and keeps its own result. Only brand-new games are accepted as whole states.

import { lexiconOf } from './lexicons.js';
import {
  applyPlay,
  applySwap,
  applyPass,
  applyChallenge,
  acceptPendingEndGame,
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
    const cleanTile = (t) => ({ id: t.id, letter: t.letter, points: t.points, isBlank: t.isBlank });
    const next = {
      gameId: fresh.gameId,
      roomId: fresh.roomId,
      mode: fresh.mode,
      lexicon: lexiconOf(fresh),
      turnLimitHours: fresh.turnLimitHours ?? 0,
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
