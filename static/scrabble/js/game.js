// Host-authoritative 1v1 Scrabble state machine

import { DEFAULT_LEXICON, isLexicon } from './lexicons.js';
import {
  RACK_SIZE,
  MAX_SCORELESS_TURNS,
  MIN_BAG_FOR_SWAP,
  createTileBag,
  createEmptyBoard,
} from './constants.js';
import { validateAndScoreMove, findInvalidWords } from './rules.js';

/**
 * Deterministic PRNG (FNV-1a seed -> mulberry32). Swaps and successful challenges shuffle the bag
 * with a seed derived from the game, so the client (playing offline) and the server (replaying the
 * same action) compute byte-identical states.
 */
export function seededRng(seedStr) {
  let h = 0x811c9dc5;
  const str = String(seedStr);
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  let a = h >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function rngFor(state, salt = '') {
  return seededRng(`${state.gameId}:${state.seq}:${salt}`);
}

function secureRandom() {
  if (globalThis.crypto?.getRandomValues) {
    const buf = new Uint32Array(1);
    globalThis.crypto.getRandomValues(buf);
    return buf[0] / 4294967296;
  }
  return Math.random();
}

export function shuffle(arr, rng = Math.random) {
  const copy = arr.slice();
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function drawTiles(bag, count) {
  const n = Math.min(count, bag.length);
  return bag.splice(0, n);
}

function rackPointSum(rack) {
  return rack.reduce((sum, t) => sum + (t.isBlank ? 0 : t.points), 0);
}

function cloneTile(tile) {
  return { ...tile };
}

// Compact, public record of a rack: letters in rack order, '_' for blanks (e.g. "AEIRST_").
export function rackLetters(rack) {
  return rack.map((t) => (t.isBlank ? '_' : t.letter)).join('');
}

// Compact record of placed tiles for history: the letter shown on the board (assigned letter for blanks).
export function compactPlacements(placements) {
  return placements.map(({ row, col, tile }) => ({
    row,
    col,
    letter: tile.isBlank ? tile.assignedLetter : tile.letter,
    isBlank: Boolean(tile.isBlank),
  }));
}

export const TURN_LIMITS = [0, 24, 72];
export const BLITZ_MINUTES = [0, 3, 5, 10];

export function createGame({
  roomId = '',
  hostName = 'Player 1',
  guestName = 'Player 2',
  mode = 'auto', // 'auto' | 'challenge'
  lexicon = DEFAULT_LEXICON, // 'nwl' | 'collins' (a missing field on old states means Collins)
  startingPlayer = null,
  turnLimitHours = 0, // online move timer: 0 (off), 24 or 72; enforced by the server
  blitzMinutes = 0, // live chess clock per player: 0 (off), 3, 5, or 10 minutes
  rng = secureRandom,
} = {}) {
  const bag = shuffle(createTileBag(), rng);
  const hostRack = drawTiles(bag, RACK_SIZE);
  const guestRack = drawTiles(bag, RACK_SIZE);
  const firstTurn = startingPlayer === 0 || startingPlayer === 1
    ? startingPlayer
    : (rng() < 0.5 ? 0 : 1);
  const blitz = BLITZ_MINUTES.includes(blitzMinutes) ? blitzMinutes : 0;

  return {
    gameId: `${Date.now().toString(36)}-${Math.floor(rng() * 1e6).toString(36)}`,
    roomId,
    mode: mode === 'challenge' ? 'challenge' : 'auto',
    lexicon: isLexicon(lexicon) ? lexicon : DEFAULT_LEXICON,
    turnLimitHours: blitz > 0 ? 0 : (TURN_LIMITS.includes(turnLimitHours) ? turnLimitHours : 0),
    ...(blitz > 0 ? { blitzMinutes: blitz, clocksMs: [blitz * 60000, blitz * 60000] } : {}),
    seq: 1,
    board: createEmptyBoard(),
    bag,
    players: [
      { index: 0, name: hostName || 'Player 1', score: 0, rack: hostRack },
      { index: 1, name: guestName || 'Player 2', score: 0, rack: guestRack },
    ],
    turn: firstTurn,
    status: 'playing', // 'playing' | 'finished'
    consecutiveScorelessTurns: 0,
    lastMove: null,
    pendingEndGame: false, // True in challenge mode when a player went out and opponent hasn't accepted/challenged yet
    history: [],
    endSummary: null,
  };
}

/**
 * Apply a tile placement move by playerIndex (0 = host, 1 = guest).
 * Mutates nothing on error; returns { ok, error?, state, moveResult? }.
 */
export function applyPlay(state, playerIndex, rawPlacements, dictionary) {
  if (state.status !== 'playing') {
    return { ok: false, error: 'Game is already over.' };
  }
  if (state.pendingEndGame) {
    return { ok: false, error: 'Accept or challenge the final move first.' };
  }
  if (state.turn !== playerIndex) {
    return { ok: false, error: 'It is not your turn.' };
  }

  if (!Array.isArray(rawPlacements) || rawPlacements.length === 0 || rawPlacements.length > RACK_SIZE) {
    return { ok: false, error: 'Place between 1 and 7 tiles.' };
  }

  const player = state.players[playerIndex];
  const rackById = new Map(player.rack.map((t) => [t.id, t]));
  const usedIds = new Set();
  const placements = [];

  for (const p of rawPlacements) {
    if (!p || typeof p !== 'object') {
      return { ok: false, error: 'Invalid tile placement.' };
    }
    const tileId = p.tileId ?? p.tile?.id;
    const rackTile = rackById.get(tileId);
    if (!rackTile) {
      return { ok: false, error: 'Tile is not in your rack.' };
    }
    if (usedIds.has(tileId)) {
      return { ok: false, error: 'Duplicate tile in move.' };
    }
    usedIds.add(tileId);
    const placedTile = cloneTile(rackTile);
    if (placedTile.isBlank) {
      placedTile.assignedLetter = String(p.assignedLetter ?? p.tile?.assignedLetter ?? '').toUpperCase();
    }
    placements.push({ row: p.row, col: p.col, tile: placedTile });
  }

  const moveResult = validateAndScoreMove(state.board, placements);
  if (!moveResult.valid) {
    return { ok: false, error: moveResult.error };
  }

  if (state.mode === 'auto') {
    if (!dictionary || !dictionary.isLoaded()) {
      return { ok: false, error: 'Dictionary is still loading. Try again in a moment.' };
    }
    const invalidWords = findInvalidWords(moveResult.words, dictionary);
    if (invalidWords.length > 0) {
      return {
        ok: false,
        error: `Not in dictionary: ${invalidWords.join(', ')}`,
        invalidWords,
      };
    }
  }

  // Commit move onto a cloned state
  const next = structuredClone(state);
  const nextPlayer = next.players[playerIndex];

  for (const { row, col, tile } of placements) {
    next.board[row][col] = tile;
  }

  // Remove played tiles from rack & draw replacements
  nextPlayer.rack = nextPlayer.rack.filter((t) => !usedIds.has(t.id));
  const drawnTiles = drawTiles(next.bag, usedIds.size);
  nextPlayer.rack.push(...drawnTiles);
  nextPlayer.score += moveResult.totalScore;

  const prevScorelessTurns = next.consecutiveScorelessTurns;
  next.consecutiveScorelessTurns = moveResult.totalScore === 0 ? prevScorelessTurns + 1 : 0;

  const wordNames = moveResult.words.map((w) => w.word);
  next.lastMove = {
    type: 'play',
    playerIndex,
    playerName: nextPlayer.name,
    placements: placements.map(({ row, col, tile }) => ({ row, col, tile })),
    drawnTileIds: drawnTiles.map((t) => t.id),
    words: wordNames,
    score: moveResult.totalScore,
    isBingo: moveResult.isBingo,
    challengeable: next.mode === 'challenge',
    prevScorelessTurns,
  };

  next.history.push({
    seq: next.seq,
    type: 'play',
    playerIndex,
    playerName: nextPlayer.name,
    words: wordNames,
    score: moveResult.totalScore,
    isBingo: moveResult.isBingo,
    placements: compactPlacements(placements),
    rackBefore: rackLetters(player.rack),
  });

  next.seq += 1;
  next.turn = 1 - playerIndex;

  // Check if player emptied rack with empty bag, or hit 6 consecutive 0-pt turns (e.g. two-blank play)
  const wentOut = nextPlayer.rack.length === 0 && next.bag.length === 0;
  if (wentOut) {
    if (next.mode === 'challenge') {
      // Allow opponent to challenge or accept the game-ending play
      next.pendingEndGame = true;
      next.pendingEndReason = 'went_out';
    } else {
      finalizeGame(next, 'went_out', playerIndex);
    }
  } else if (next.consecutiveScorelessTurns >= MAX_SCORELESS_TURNS) {
    if (next.mode === 'challenge') {
      next.pendingEndGame = true;
      next.pendingEndReason = 'scoreless_turns';
    } else {
      finalizeGame(next, 'scoreless_turns', null);
    }
  }

  return { ok: true, state: next, moveResult };
}

/**
 * Accept a pending game-ending play in challenge mode without challenging.
 */
export function acceptPendingEndGame(state, playerIndex) {
  if (state.status !== 'playing' || !state.pendingEndGame) {
    return { ok: false, error: 'No pending game end to accept.' };
  }
  if (state.turn !== playerIndex) {
    return { ok: false, error: 'Only the opponent can accept or challenge.' };
  }
  const next = structuredClone(state);
  const reason = next.pendingEndReason === 'scoreless_turns' ? 'scoreless_turns' : 'went_out';
  next.pendingEndGame = false;
  delete next.pendingEndReason;
  const wentOutIndex = next.lastMove?.playerIndex ?? (1 - playerIndex);
  if (next.lastMove) next.lastMove.challengeable = false;
  finalizeGame(next, reason, reason === 'went_out' ? wentOutIndex : null);
  next.seq += 1;
  return { ok: true, state: next };
}

/**
 * Tournament Challenge in 'challenge' mode.
 * Checks lastMove.words against dictionary:
 * - If any word is invalid: challenge SUCCEEDS (revert move, challenger keeps turn).
 * - If all words are valid: challenge FAILS (challenger loses turn).
 */
export function applyChallenge(state, challengerIndex, dictionary, rng = rngFor(state, 'challenge')) {
  if (state.status !== 'playing') {
    return { ok: false, error: 'Game is already over.' };
  }
  if (state.mode !== 'challenge') {
    return { ok: false, error: 'Challenges are only enabled in Challenge Mode.' };
  }
  if (state.turn !== challengerIndex) {
    return { ok: false, error: 'You can only challenge on your turn.' };
  }
  if (!state.lastMove || !state.lastMove.challengeable || state.lastMove.type !== 'play') {
    return { ok: false, error: 'There is no move to challenge.' };
  }
  if (!dictionary || !dictionary.isLoaded()) {
    return { ok: false, error: 'Dictionary is still loading.' };
  }

  const invalidWords = state.lastMove.words.filter((w) => !dictionary.isValidWord(w));
  const next = structuredClone(state);
  const challenger = next.players[challengerIndex];
  const offenderIndex = next.lastMove.playerIndex;
  const offender = next.players[offenderIndex];

  if (invalidWords.length > 0) {
    // Challenge SUCCEEDS: revert placements, return drawn tiles to bag, restore played tiles to rack
    for (const { row, col } of next.lastMove.placements) {
      next.board[row][col] = null;
    }

    const drawnIdSet = new Set(next.lastMove.drawnTileIds);
    const returnedToBag = [];
    offender.rack = offender.rack.filter((t) => {
      if (drawnIdSet.has(t.id)) {
        returnedToBag.push(t);
        return false;
      }
      return true;
    });

    // Restore original tiles (resetting assignedLetter on blanks)
    for (const { tile } of next.lastMove.placements) {
      const restored = cloneTile(tile);
      if (restored.isBlank) delete restored.assignedLetter;
      offender.rack.push(restored);
    }

    next.bag.push(...returnedToBag);
    next.bag = shuffle(next.bag, rng);
    offender.score -= next.lastMove.score;

    next.pendingEndGame = false;
    delete next.pendingEndReason;
    next.consecutiveScorelessTurns = (next.lastMove.prevScorelessTurns || 0) + 1;
    next.lastMove = {
      type: 'challenge_success',
      playerIndex: challengerIndex,
      playerName: challenger.name,
      targetName: offender.name,
      invalidWords,
      revertedScore: next.lastMove.score,
      challengeable: false,
    };
    next.history.push({
      seq: next.seq,
      type: 'challenge_success',
      playerIndex: challengerIndex,
      playerName: challenger.name,
      invalidWords,
      targetIndex: offenderIndex,
      removed: compactPlacements(state.lastMove.placements),
    });
    next.seq += 1;
    // Turn stays with challenger (unless 6 consecutive scoreless turns reached)
    if (next.consecutiveScorelessTurns >= MAX_SCORELESS_TURNS) {
      finalizeGame(next, 'scoreless_turns', null);
    }
    return { ok: true, succeeded: true, invalidWords, state: next };
  } else {
    // Challenge FAILS: all words valid -> challenger loses turn
    next.lastMove.challengeable = false;
    next.consecutiveScorelessTurns += 1;

    next.history.push({
      seq: next.seq,
      type: 'challenge_fail',
      playerIndex: challengerIndex,
      playerName: challenger.name,
      words: next.lastMove.words,
    });

    const wasPendingEnd = next.pendingEndGame;
    const pendingReason = next.pendingEndReason === 'scoreless_turns' ? 'scoreless_turns' : 'went_out';
    next.pendingEndGame = false;
    delete next.pendingEndReason;
    const prevMove = next.lastMove;
    next.lastMove = {
      type: 'challenge_fail',
      playerIndex: challengerIndex,
      playerName: challenger.name,
      words: prevMove.words,
      challengeable: false,
    };

    next.seq += 1;
    if (wasPendingEnd) {
      finalizeGame(next, pendingReason, pendingReason === 'went_out' ? offenderIndex : null);
    } else if (next.consecutiveScorelessTurns >= MAX_SCORELESS_TURNS) {
      finalizeGame(next, 'scoreless_turns', null);
    } else {
      next.turn = 1 - challengerIndex;
    }

    return { ok: true, succeeded: false, invalidWords: [], state: next };
  }
}

/**
 * Swap 1-7 tiles with the bag (requires bag.length >= 7).
 */
export function applySwap(state, playerIndex, tileIds, rng = rngFor(state, 'swap')) {
  if (state.status !== 'playing') {
    return { ok: false, error: 'Game is already over.' };
  }
  if (state.pendingEndGame) {
    return { ok: false, error: 'Accept or challenge the final move first.' };
  }
  if (state.turn !== playerIndex) {
    return { ok: false, error: 'It is not your turn.' };
  }
  if (state.bag.length < MIN_BAG_FOR_SWAP) {
    return { ok: false, error: `Cannot swap when fewer than ${MIN_BAG_FOR_SWAP} tiles remain in the bag.` };
  }
  if (!Array.isArray(tileIds) || tileIds.length < 1 || tileIds.length > RACK_SIZE) {
    return { ok: false, error: 'Select between 1 and 7 tiles to swap.' };
  }

  const next = structuredClone(state);
  const player = next.players[playerIndex];
  const uniqueIds = new Set(tileIds);
  if (uniqueIds.size !== tileIds.length) {
    return { ok: false, error: 'Duplicate tiles in swap request.' };
  }

  const toReturn = [];
  const remaining = [];
  for (const t of player.rack) {
    if (uniqueIds.has(t.id)) {
      const cleaned = cloneTile(t);
      if (cleaned.isBlank) delete cleaned.assignedLetter;
      toReturn.push(cleaned);
    } else {
      remaining.push(t);
    }
  }
  if (toReturn.length !== uniqueIds.size) {
    return { ok: false, error: 'Selected tile not in rack.' };
  }

  // Draw replacements BEFORE putting returned tiles back in bag
  const drawn = drawTiles(next.bag, toReturn.length);
  next.bag.push(...toReturn);
  next.bag = shuffle(next.bag, rng);
  player.rack = [...remaining, ...drawn];

  next.consecutiveScorelessTurns += 1;
  next.lastMove = {
    type: 'swap',
    playerIndex,
    playerName: player.name,
    count: toReturn.length,
    challengeable: false,
  };
  next.history.push({
    seq: next.seq,
    type: 'swap',
    playerIndex,
    playerName: player.name,
    count: toReturn.length,
    rackBefore: rackLetters(state.players[playerIndex].rack),
  });

  next.seq += 1;
  next.turn = 1 - playerIndex;

  if (next.consecutiveScorelessTurns >= MAX_SCORELESS_TURNS) {
    finalizeGame(next, 'scoreless_turns', null);
  }

  return { ok: true, state: next };
}

/**
 * Pass turn.
 */
export function applyPass(state, playerIndex) {
  if (state.status !== 'playing') {
    return { ok: false, error: 'Game is already over.' };
  }
  if (state.pendingEndGame) {
    return acceptPendingEndGame(state, playerIndex);
  }
  if (state.turn !== playerIndex) {
    return { ok: false, error: 'It is not your turn.' };
  }

  const next = structuredClone(state);
  const player = next.players[playerIndex];
  next.consecutiveScorelessTurns += 1;
  next.lastMove = {
    type: 'pass',
    playerIndex,
    playerName: player.name,
    challengeable: false,
  };
  next.history.push({
    seq: next.seq,
    type: 'pass',
    playerIndex,
    playerName: player.name,
    rackBefore: rackLetters(player.rack),
  });

  next.seq += 1;
  next.turn = 1 - playerIndex;

  if (next.consecutiveScorelessTurns >= MAX_SCORELESS_TURNS) {
    finalizeGame(next, 'scoreless_turns', null);
  }

  return { ok: true, state: next };
}

/**
 * The player to move ran out of time (server only: clients can't send this). They forfeit: the other
 * player wins whatever the score. If the game was only waiting for them to accept a player going out,
 * the end is accepted instead. Adds no history entry, so older clients still accept the state.
 */
export function applyTimeout(state, playerIndex) {
  if (state.status !== 'playing') return { ok: false, error: 'Game is already over.' };
  if (state.turn !== playerIndex) return { ok: false, error: 'It is not their turn.' };
  if (state.pendingEndGame) return acceptPendingEndGame(state, playerIndex);
  const next = structuredClone(state);
  finalizeGame(next, 'timeout', null); // scores stay as they are (no rack penalties)
  next.endSummary.winnerIndex = 1 - playerIndex;
  next.endSummary.timedOutIndex = playerIndex;
  next.seq += 1;
  return { ok: true, state: next };
}

function finalizeGame(state, reason, wentOutIndex) {
  state.status = 'finished';
  const adjustments = [0, 0];

  if (reason === 'went_out' && (wentOutIndex === 0 || wentOutIndex === 1)) {
    const otherIndex = 1 - wentOutIndex;
    const remainingPts = rackPointSum(state.players[otherIndex].rack);
    state.players[wentOutIndex].score += remainingPts;
    state.players[otherIndex].score -= remainingPts;
    adjustments[wentOutIndex] = remainingPts;
    adjustments[otherIndex] = -remainingPts;
  } else if (reason !== 'timeout') {
    for (let i = 0; i < 2; i++) {
      const remainingPts = rackPointSum(state.players[i].rack);
      state.players[i].score -= remainingPts;
      adjustments[i] = -remainingPts;
    }
  }

  const s0 = state.players[0].score;
  const s1 = state.players[1].score;
  const winnerIndex = s0 > s1 ? 0 : s1 > s0 ? 1 : null;

  state.endSummary = {
    reason,
    wentOutIndex,
    adjustments,
    winnerIndex,
    finalScores: [s0, s1],
  };
}

/**
 * Sanitize state for Guest (player 1) so Host's rack and bag contents are never leaked.
 */
export function serializeForPlayer(state, playerIndex) {
  const otherIndex = 1 - playerIndex;
  const isFinished = state.status === 'finished';

  return {
    gameId: state.gameId,
    roomId: state.roomId,
    mode: state.mode,
    lexicon: state.lexicon,
    turnLimitHours: state.turnLimitHours || 0,
    ...(state.blitzMinutes > 0
      ? {
          blitzMinutes: state.blitzMinutes,
          clocksMs: Array.isArray(state.clocksMs) ? state.clocksMs.slice(0, 2) : [state.blitzMinutes * 60000, state.blitzMinutes * 60000],
        }
      : {}),
    ...(state.guestJoined !== undefined ? { guestJoined: state.guestJoined } : {}),
    seq: state.seq,
    board: state.board,
    bagCount: state.bag.length,
    turn: state.turn,
    status: state.status,
    consecutiveScorelessTurns: state.consecutiveScorelessTurns,
    pendingEndGame: state.pendingEndGame,
    lastMove: state.lastMove
      ? {
          ...state.lastMove,
          // Never reveal drawnTileIds to opponent
          drawnTileIds: undefined,
        }
      : null,
    // Opponent's pre-move racks stay private until the game is over (racks are revealed then anyway)
    history: isFinished
      ? state.history
      : state.history.map((h) => {
          if (h.playerIndex === playerIndex || h.rackBefore === undefined) return h;
          const { rackBefore, ...rest } = h;
          return rest;
        }),
    endSummary: state.endSummary,
    myIndex: playerIndex,
    myRack: state.players[playerIndex].rack,
    players: [
      {
        index: 0,
        name: state.players[0].name,
        score: state.players[0].score,
        rackCount: state.players[0].rack.length,
        rack: isFinished ? state.players[0].rack : undefined,
      },
      {
        index: 1,
        name: state.players[1].name,
        score: state.players[1].score,
        rackCount: state.players[1].rack.length,
        rack: isFinished ? state.players[1].rack : undefined,
      },
    ],
    opponentRackCount: state.players[otherIndex].rack.length,
  };
}
