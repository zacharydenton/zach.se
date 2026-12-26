// Pure validation, CORS, conflict resolution, notification sanitization, and scoreboard/hiscores logic
// Kept free of Cloudflare runtime imports so everything can be unit-tested directly in Node.

import { lexiconOf } from '../../../static/scrabble/js/lexicons.js';

export const CANONICAL_APP_URL = 'https://zach.se/scrabble/';

const MAX_WORD_SCORE = 600;
const MAX_GAME_SCORE = 1500;
const MIN_GAME_SCORE = -100;
const MAX_TOP_ENTRIES = 15;
const MAX_PLAYERS_RETURNED = 25;
const UNSAFE_MAP_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const hasOwn = (obj, key) => Boolean(obj && typeof obj === 'object') && Object.prototype.hasOwnProperty.call(obj, key);

export function safePlayerKey(rawName) {
  const key = String(rawName || '').trim().toLowerCase();
  if (!key || UNSAFE_MAP_KEYS.has(key)) return null;
  return key;
}

const ALLOWED_CALL_TYPES = new Set([
  'CALL_INVITE',
  'CALL_ACCEPT',
  'CALL_DECLINE',
  'CALL_END',
  'CALL_MEDIA_STATE',
  'CALL_OFFER',
  'CALL_ANSWER',
  'CALL_ICE',
]);

export const ALLOWED_REACTION_EMOJIS = Object.freeze(['🔥', '🤯', '👏', '😤']);
const ALLOWED_REACTION_SET = new Set(ALLOWED_REACTION_EMOJIS);

/**
 * Filter peer-to-peer WebSocket RELAY payloads:
 * - Allowlisted CALL_* signals pass through for WebRTC call setup
 * - ACTIVITY signals are stripped down to a strictly binary { placing: boolean } pulse (never leaks tiles/coords)
 * - REACTION signals are restricted to the 4 allowlisted emoji reactions
 * - Anything else is rejected (returns null)
 */
export function sanitizeRelayData(data) {
  if (!data || typeof data !== 'object' || typeof data.type !== 'string') return null;
  if (ALLOWED_CALL_TYPES.has(data.type)) {
    const payload = data.payload && typeof data.payload === 'object' && !Array.isArray(data.payload)
      ? data.payload
      : {};
    return { type: data.type, payload };
  }
  if (data.type === 'ACTIVITY') {
    const placing = Boolean(data.payload?.placing ?? data.placing);
    return { type: 'ACTIVITY', payload: { placing } };
  }
  if (data.type === 'REACTION') {
    const emoji = data.payload?.emoji ?? data.emoji;
    if (typeof emoji === 'string' && ALLOWED_REACTION_SET.has(emoji)) {
      return { type: 'REACTION', payload: { emoji } };
    }
    return null;
  }
  return null;
}

/**
 * Strip non-canonical properties from delta actions before broadcasting ACTION_SYNC.
 */
export function sanitizeActionsForBroadcast(actions) {
  if (!Array.isArray(actions)) return [];
  const out = [];
  for (const a of actions) {
    if (!a || typeof a !== 'object' || typeof a.type !== 'string') continue;
    if (a.type === 'JOIN') {
      out.push({ type: 'JOIN', name: typeof a.name === 'string' ? a.name : '' });
    } else if (a.type === 'PLAY' && Array.isArray(a.placements)) {
      out.push({
        type: 'PLAY',
        placements: a.placements.map((p) => {
          const clean = { row: p.row, col: p.col, tileId: p.tileId ?? p.tile?.id };
          const assigned = p.assignedLetter ?? p.tile?.assignedLetter;
          if (typeof assigned === 'string') clean.assignedLetter = assigned;
          return clean;
        }),
      });
    } else if (a.type === 'SWAP' && Array.isArray(a.tileIds)) {
      out.push({ type: 'SWAP', tileIds: [...a.tileIds] });
    } else if (a.type === 'PASS') {
      out.push({ type: 'PASS' });
    } else if (a.type === 'ACCEPT_END') {
      out.push({ type: 'ACCEPT_END' });
    }
  }
  return out;
}

export function isAllowedOrigin(origin, allowedOriginsCsv = 'https://zach.se') {
  if (!origin || typeof origin !== 'string') return false;
  const allowed = String(allowedOriginsCsv || 'https://zach.se')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return allowed.includes(origin);
}

function constantTimeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export function corsHeaders(origin, allowedOriginsCsv = 'https://zach.se') {
  const headers = {
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Seat-Token',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
  if (isAllowedOrigin(origin, allowedOriginsCsv)) {
    headers['Access-Control-Allow-Origin'] = origin;
  }
  return headers;
}

export function isValidGameState(state) {
  if (!state || typeof state !== 'object' || Array.isArray(state)) return false;
  if (typeof state.gameId !== 'string' || state.gameId.length === 0 || state.gameId.length > 64) {
    return false;
  }
  if (!Number.isSafeInteger(state.seq) || state.seq < 1) return false;
  if (state.status !== 'playing' && state.status !== 'finished') return false;
  if (!Array.isArray(state.board) || state.board.length !== 15) return false;
  for (let r = 0; r < 15; r++) {
    if (!Array.isArray(state.board[r]) || state.board[r].length !== 15) return false;
  }
  if (!Array.isArray(state.players) || state.players.length !== 2) return false;
  if (!Array.isArray(state.bag) || state.bag.length > 100) return false;
  return true;
}

function clampString(val, fallback, maxLen) {
  if (typeof val !== 'string') return fallback;
  const cleaned = val.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  if (!cleaned) return fallback;
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen - 1) + '…' : cleaned;
}

function cleanPlayerName(name, fallback) {
  return clampString(name, fallback, 16);
}

function cleanWord(word) {
  if (typeof word !== 'string') return '';
  const w = word.trim().toUpperCase();
  return /^[A-Z]{2,15}$/.test(w) ? w : '';
}

function validScore(n, max, min = 0) {
  return typeof n === 'number' && Number.isFinite(n) && n >= min && n <= max ? Math.round(n) : null;
}

/**
 * Construct a safe server-controlled Web Push notification payload.
 * Never trusts client-supplied redirect URLs.
 */
export function buildNotificationPayload(roomId, notifyInfo, kind = 'turn') {
  const safeRoom = encodeURIComponent(String(roomId || '').toUpperCase());
  return {
    title: clampString(notifyInfo?.title, 'Your turn in Scrabble', 120),
    body: clampString(notifyInfo?.body, 'Open to play your move', 200),
    url: `${CANONICAL_APP_URL}#room=${safeRoom}`,
    roomId: String(roomId || '').toUpperCase(),
    kind: kind === 'turn' ? 'turn' : 'update',
  };
}

/**
 * Derive move notification copy strictly server-side from verified game state + actions,
 * preventing unauthenticated clients from injecting arbitrary push titles/bodies.
 */
export function buildServerMoveNotify(state, byPlayer, actions = []) {
  if (!state || (byPlayer !== 0 && byPlayer !== 1)) return null;
  if (state.guestJoined === false) return null;
  const opp = 1 - byPlayer;
  const actor = cleanPlayerName(state.players?.[byPlayer]?.name, byPlayer === 0 ? 'P1' : 'P2');
  const hasJoin = Array.isArray(actions) && actions.some((a) => a?.type === 'JOIN');
  const hasNewGame = Array.isArray(actions) && actions.some((a) => a?.type === 'NEW_GAME');

  if (hasJoin && state.seq <= 2) {
    const guest = cleanPlayerName(state.players?.[1]?.name, 'P2');
    return {
      title: `${guest} joined Scrabble`,
      body: state.turn === opp ? 'Your turn to open' : `Waiting for ${guest}`,
    };
  }
  if (hasNewGame && !state.lastMove) {
    return {
      title: `${actor} started a rematch`,
      body: state.turn === opp ? 'Your turn to open' : 'New game started',
    };
  }
  if (state.status === 'finished') {
    const s0 = state.endSummary?.finalScores?.[0] ?? state.players?.[0]?.score ?? 0;
    const s1 = state.endSummary?.finalScores?.[1] ?? state.players?.[1]?.score ?? 0;
    return {
      title: `Game over vs ${actor}`,
      body: `Final score ${s0}–${s1}`,
    };
  }
  const lm = state.lastMove;
  if (!lm) return { title: 'Your turn in Scrabble', body: 'Open to play your move' };
  if (lm.type === 'play') {
    const word = Array.isArray(lm.words) && lm.words[0] ? lm.words[0] : 'a word';
    return {
      title: `${actor} played ${word} (+${lm.score ?? 0})`,
      body: state.pendingEndGame ? 'Accept or challenge final move' : 'Your turn in Scrabble',
    };
  }
  if (lm.type === 'pass') return { title: `${actor} passed`, body: 'Your turn in Scrabble' };
  if (lm.type === 'swap') return { title: `${actor} swapped tiles`, body: 'Your turn in Scrabble' };
  if (lm.type === 'challenge_success') {
    return { title: `${actor} challenged your play`, body: 'Words were reverted' };
  }
  if (lm.type === 'challenge_fail') {
    return { title: `${actor}'s challenge failed`, body: 'Your turn in Scrabble' };
  }
  return { title: 'Your turn in Scrabble', body: 'Open to play your move' };
}

// ==================== PER-ROOM ONGOING SERIES SCOREBOARD ====================

export function emptyRoomSeries() {
  return {
    names: ['P1', 'P2'],
    wins: [0, 0],
    draws: 0,
    gamesPlayed: 0,
    countedGameIds: [],
    bestWord: null,
    bestGame: null,
  };
}

export function formatPublicRoomSeries(series) {
  if (!series) return null;
  return {
    names: series.names || ['P1', 'P2'],
    wins: series.wins || [0, 0],
    draws: series.draws || 0,
    gamesPlayed: series.gamesPlayed || 0,
    bestWord: series.bestWord || null,
    bestGame: series.bestGame || null,
  };
}

export function updateRoomSeries(existing, state) {
  const base = existing ? structuredClone(existing) : emptyRoomSeries();
  let changed = !existing;

  const p0Name = cleanPlayerName(state.players?.[0]?.name, base.names[0] || 'P1');
  const p1Name = cleanPlayerName(state.players?.[1]?.name, base.names[1] || 'P2');
  if (base.names[0] !== p0Name || base.names[1] !== p1Name) {
    base.names = [p0Name, p1Name];
    changed = true;
  }

  // Track best single word play in this room (auto mode immediately, or verified non-challenged plays)
  const m = state.lastMove;
  if (m?.type === 'play' && state.mode !== 'challenge') {
    const sc = validScore(m.score, MAX_WORD_SCORE);
    const primaryWord = cleanWord(m.words?.[0]);
    if (sc && sc > 0 && primaryWord) {
      if (!base.bestWord || sc > base.bestWord.score) {
        base.bestWord = {
          word: primaryWord,
          score: sc,
          playerName: cleanPlayerName(m.playerName, m.playerIndex === 1 ? p1Name : p0Name),
          gameId: state.gameId,
          seq: state.seq,
        };
        changed = true;
      }
    }
  }

  // Count completed match exactly once per gameId
  if (state.status === 'finished' && !base.countedGameIds.includes(state.gameId)) {
    const s0 = validScore(state.players?.[0]?.score, MAX_GAME_SCORE, MIN_GAME_SCORE);
    const s1 = validScore(state.players?.[1]?.score, MAX_GAME_SCORE, MIN_GAME_SCORE);
    if (s0 !== null && s1 !== null) {
      base.countedGameIds.push(state.gameId);
      if (base.countedGameIds.length > 100) {
        base.countedGameIds = base.countedGameIds.slice(-100);
      }
      base.gamesPlayed += 1;
      const isTimeout = state.endSummary?.reason === 'timeout';
      const declaredWinner = state.endSummary?.winnerIndex;
      const winner =
        declaredWinner === 0 || declaredWinner === 1 || declaredWinner === null
          ? declaredWinner
          : s0 > s1 ? 0 : s1 > s0 ? 1 : null;
      if (winner === 0) base.wins[0] += 1;
      else if (winner === 1) base.wins[1] += 1;
      else base.draws += 1;

      if (!isTimeout) {
        const topIdx = s0 >= s1 ? 0 : 1;
        const topScore = Math.max(s0, s1);
        if (!base.bestGame || topScore > base.bestGame.score) {
          base.bestGame = {
            score: topScore,
            playerName: topIdx === 0 ? p0Name : p1Name,
            opponentName: topIdx === 0 ? p1Name : p0Name,
            gameId: state.gameId,
          };
        }
      }
      changed = true;
    }
  }

  return { series: base, changed };
}

// ==================== GLOBAL HISCORES & ONGOING LEADERBOARD ====================

export function emptyGlobalHiscores() {
  return {
    topWords: [],
    topGames: [],
    players: {},
    countedGames: [],
  };
}

export function extractHiscoreEvent(state) {
  const m = state.lastMove;
  const wordPlay =
    m?.type === 'play' && state.mode !== 'challenge'
      ? {
          id: `${state.gameId}:${state.seq}`,
          word: cleanWord(m.words?.[0]),
          score: validScore(m.score, MAX_WORD_SCORE),
          playerName: cleanPlayerName(
            m.playerName,
            cleanPlayerName(state.players?.[m.playerIndex]?.name, 'Player')
          ),
        }
      : null;

  const hasValidWord = Boolean(wordPlay && wordPlay.word && wordPlay.score > 0);
  const isFinished = state.status === 'finished';

  if (!hasValidWord && !isFinished) return null;

  return {
    gameId: state.gameId,
    seq: state.seq,
    mode: state.mode,
    lexicon: lexiconOf(state),
    wordPlay: hasValidWord ? wordPlay : null,
    finished: isFinished
      ? {
          players: [
            {
              name: cleanPlayerName(state.players?.[0]?.name, 'P1'),
              score: validScore(state.players?.[0]?.score, MAX_GAME_SCORE, MIN_GAME_SCORE),
            },
            {
              name: cleanPlayerName(state.players?.[1]?.name, 'P2'),
              score: validScore(state.players?.[1]?.score, MAX_GAME_SCORE, MIN_GAME_SCORE),
            },
          ],
        }
      : null,
  };
}

export function recordGlobalHiscores(existing, event, now = Date.now()) {
  const board = existing ? structuredClone(existing) : emptyGlobalHiscores();
  let changed = !existing;

  if (!event || typeof event !== 'object') return { board, changed: false };

  // 1. Record top word play (deduped by gameId:seq)
  if (event.wordPlay) {
    const wp = event.wordPlay;
    const word = cleanWord(wp.word);
    const score = validScore(wp.score, MAX_WORD_SCORE);
    const id = typeof wp.id === 'string' ? wp.id : `${event.gameId}:${event.seq}`;
    if (word && score && score > 0 && !board.topWords.some((e) => e.id === id)) {
      const qualifies =
        board.topWords.length < MAX_TOP_ENTRIES ||
        score > board.topWords[board.topWords.length - 1].score;
      if (qualifies) {
        board.topWords.push({
          id,
          word,
          score,
          playerName: cleanPlayerName(wp.playerName, 'Player'),
          lexicon: lexiconOf(event),
          at: now,
        });
        board.topWords.sort((a, b) => b.score - a.score || a.at - b.at);
        board.topWords = board.topWords.slice(0, MAX_TOP_ENTRIES);
        if (board.topWords.some((e) => e.id === id)) changed = true;
      }
    }
  }

  // 2. Record finished game scores & update all-time player standings (idempotent per gameId)
  if (event.finished && event.gameId && !board.countedGames.includes(event.gameId)) {
    const p0 = event.finished.players?.[0];
    const p1 = event.finished.players?.[1];
    const s0 = validScore(p0?.score, MAX_GAME_SCORE, MIN_GAME_SCORE);
    const s1 = validScore(p1?.score, MAX_GAME_SCORE, MIN_GAME_SCORE);

    if (s0 !== null && s1 !== null) {
      board.countedGames.push(event.gameId);
      if (board.countedGames.length > 300) {
        board.countedGames = board.countedGames.slice(-300);
      }

      const n0 = cleanPlayerName(p0?.name, 'P1');
      const n1 = cleanPlayerName(p1?.name, 'P2');

      // Add both player game scores to topGames
      const entries = [
        { id: `${event.gameId}:0`, playerName: n0, score: s0, opponentName: n1, opponentScore: s1, lexicon: lexiconOf(event), at: now },
        { id: `${event.gameId}:1`, playerName: n1, score: s1, opponentName: n0, opponentScore: s0, lexicon: lexiconOf(event), at: now },
      ];
      for (const entry of entries) {
        if (!board.topGames.some((g) => g.id === entry.id)) {
          board.topGames.push(entry);
        }
      }
      board.topGames.sort((a, b) => b.score - a.score || a.at - b.at);
      board.topGames = board.topGames.slice(0, MAX_TOP_ENTRIES);

      // Update ongoing player standings (grouped case-insensitively by player name)
      const outcomes = [
        { name: n0, score: s0, result: s0 > s1 ? 'win' : s0 < s1 ? 'loss' : 'draw' },
        { name: n1, score: s1, result: s1 > s0 ? 'win' : s1 < s0 ? 'loss' : 'draw' },
      ];
      for (const o of outcomes) {
        const key = safePlayerKey(o.name);
        if (!key) continue;
        const rec = hasOwn(board.players, key)
          ? board.players[key]
          : {
              name: o.name,
              wins: 0,
              losses: 0,
              draws: 0,
              games: 0,
              bestScore: o.score,
              totalPoints: 0,
              lastPlayed: now,
            };
        rec.name = o.name;
        rec.games += 1;
        if (o.result === 'win') rec.wins += 1;
        else if (o.result === 'loss') rec.losses += 1;
        else rec.draws += 1;
        if (o.score > rec.bestScore) rec.bestScore = o.score;
        rec.totalPoints += o.score;
        rec.lastPlayed = now;
        board.players[key] = rec;
      }

      // Prune player table if it ever grows huge (>500 players)
      const keys = Object.keys(board.players);
      if (keys.length > 500) {
        keys
          .sort((a, b) => board.players[b].wins - board.players[a].wins || board.players[b].lastPlayed - board.players[a].lastPlayed)
          .slice(500)
          .forEach((k) => delete board.players[k]);
      }

      changed = true;
    }
  }

  return { board, changed };
}

export function formatPublicHiscores(board) {
  const b = board || emptyGlobalHiscores();
  const players = Object.values(b.players || {})
    .sort((a, b2) => b2.wins - a.wins || b2.bestScore - a.bestScore || b2.totalPoints - a.totalPoints)
    .slice(0, MAX_PLAYERS_RETURNED)
    .map((p) => ({
      name: p.name,
      wins: p.wins,
      losses: p.losses,
      draws: p.draws,
      games: p.games,
      bestScore: p.bestScore,
      avgScore: p.games > 0 ? Math.round(p.totalPoints / p.games) : 0,
    }));

  return {
    players,
    topWords: (b.topWords || []).map(({ word, score, playerName, lexicon, at }) => ({
      word,
      score,
      playerName,
      lexicon: lexiconOf({ lexicon }),
      at,
    })),
    topGames: (b.topGames || []).map(({ score, playerName, opponentName, opponentScore, lexicon, at }) => ({
      score,
      playerName,
      opponentName,
      opponentScore,
      lexicon: lexiconOf({ lexicon }),
      at,
    })),
  };
}

// ==================== GLOBAL PUSH DIRECTORY & NEW-GAME PINGS ====================

const MAX_DIRECTORY_PLAYERS = 100;
const DIRECTORY_STALE_MS = 30 * 24 * 60 * 60 * 1000;
export const PING_COOLDOWN_MS = 60 * 1000;       // max 1 ping per target per 60s
export const PING_HOURLY_LIMIT = 10;              // max 10 pings per target per hour
export const DELIVER_HOURLY_LIMIT = 30;           // max 30 directory fallback move pushes per target per hour
const ONE_HOUR_MS = 60 * 60 * 1000;

export function emptyPushDirectory() {
  return { players: {} };
}

export function upsertPushPlayer(existing, rawName, subscription, now = Date.now()) {
  const dir = existing ? structuredClone(existing) : emptyPushDirectory();
  const name = cleanPlayerName(rawName, '');
  const key = safePlayerKey(name);
  if (!name || !key) return { dir, ok: false, reason: 'invalid_name' };
  const prev = hasOwn(dir.players, key) ? dir.players[key] : null;
  if (!prev) {
    const keys = Object.keys(dir.players);
    if (keys.length >= MAX_DIRECTORY_PLAYERS) {
      // Only evict entries stale for >30 days so bursts of registrations can't evict active players
      const stale = keys
        .filter((k) => now - (dir.players[k]?.updatedAt || 0) > DIRECTORY_STALE_MS)
        .sort((a, b) => (dir.players[a]?.updatedAt || 0) - (dir.players[b]?.updatedAt || 0));
      if (stale.length === 0) return { dir, ok: false, reason: 'directory_full' };
      delete dir.players[stale[0]];
    }
  }
  dir.players[key] = {
    name,
    subscription,
    updatedAt: now,
    lastPingAt: prev?.lastPingAt || 0,
    pingTimestamps: Array.isArray(prev?.pingTimestamps) ? prev.pingTimestamps : [],
    ownerKeyHash: prev?.ownerKeyHash || null,
  };
  return { dir, ok: true, key };
}

export function removePushPlayer(existing, rawName) {
  const dir = existing ? structuredClone(existing) : emptyPushDirectory();
  const name = cleanPlayerName(rawName, '');
  const key = safePlayerKey(name);
  if (!name || !key) return { dir, changed: false };
  if (!hasOwn(dir.players, key)) return { dir, changed: false };
  delete dir.players[key];
  return { dir, changed: true };
}

export function listPushPlayers(dir) {
  if (!dir?.players) return [];
  return Object.values(dir.players)
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
    .map((p) => ({ name: p.name }));
}

export function checkPingRateLimit(record, now = Date.now()) {
  if (!record) return { allowed: false, reason: 'not_found' };
  const sinceLast = now - (record.lastPingAt || 0);
  if (record.lastPingAt && sinceLast < PING_COOLDOWN_MS) {
    return {
      allowed: false,
      reason: 'cooldown',
      retryAfterSec: Math.ceil((PING_COOLDOWN_MS - sinceLast) / 1000),
    };
  }
  const recent = (record.pingTimestamps || []).filter((ts) => now - ts < ONE_HOUR_MS);
  if (recent.length >= PING_HOURLY_LIMIT) {
    const oldest = recent[0];
    return {
      allowed: false,
      reason: 'hourly_limit',
      retryAfterSec: Math.ceil((ONE_HOUR_MS - (now - oldest)) / 1000),
    };
  }
  return { allowed: true, recent };
}

export function checkDeliverRateLimit(record, now = Date.now()) {
  if (!record) return { allowed: false, reason: 'not_found' };
  const recent = (record.deliverTimestamps || []).filter((ts) => now - ts < ONE_HOUR_MS);
  if (recent.length >= DELIVER_HOURLY_LIMIT) {
    const oldest = recent[0];
    return {
      allowed: false,
      reason: 'hourly_limit',
      retryAfterSec: Math.ceil((ONE_HOUR_MS - (now - oldest)) / 1000),
    };
  }
  return { allowed: true, recent };
}

export function buildPingPayload({ fromName, roomId, kind = 'invite' }) {
  const sender = cleanPlayerName(fromName, 'Someone');
  const safeRoom = String(roomId || '').trim().toUpperCase();
  const encodedRoom = encodeURIComponent(safeRoom);

  let title = `${sender} invited you to Scrabble`;
  let body = `Tap to join room ${safeRoom}`;
  if (kind === 'rematch') {
    title = `${sender} wants a rematch`;
    body = `Tap to start a new game`;
  } else if (kind === 'nudge') {
    title = `${sender} nudged you`;
    body = `Your turn in Scrabble`;
  }

  const normalizedKind = kind === 'rematch' || kind === 'nudge' ? kind : 'invite';
  return {
    title,
    body,
    url: `${CANONICAL_APP_URL}#room=${encodedRoom}`,
    roomId: safeRoom,
    kind: normalizedKind,
  };
}

// ==================== ROOM IDS & PUSH DIRECTORY OWNERSHIP ====================

// Room ids must start alphanumeric, so no room can ever map onto the `__…__` singleton objects.
export const ROOM_ID_PATTERN = '[A-Za-z0-9][A-Za-z0-9_-]{3,31}';
export const ROOM_ID_RE = new RegExp(`^${ROOM_ID_PATTERN}$`);

export async function sha256Hex(str) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(str)));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function generateOwnerKey() {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// Per-seat authentication tokens (v56+): bound on room creation (seat 0) and join (seat 1).
export const SEAT_TOKEN_RE = /^[0-9a-f]{32,96}$/;

export function generateSeatToken() {
  return generateOwnerKey();
}

export async function verifySeatToken(token, expectedHash) {
  if (typeof token !== 'string' || !SEAT_TOKEN_RE.test(token)) return false;
  if (typeof expectedHash !== 'string' || expectedHash.length !== 64) return false;
  return constantTimeEqual(await sha256Hex(token), expectedHash);
}

/**
 * Register `name` -> `subscription` in the directory, enforcing ownership.
 * A name may be (re)bound when it is new, when the same push endpoint re-registers, or when the caller
 * presents the owner key issued at first registration. Records created before keys existed are claimed
 * by the next registrant. Returns { ok, dir, ownerKey } or { ok: false, reason }.
 */
export async function registerPushPlayer(existing, { name: rawName, subscription, ownerKey }, now = Date.now()) {
  const name = cleanPlayerName(rawName, '');
  const key = safePlayerKey(name);
  if (!name || !key) return { ok: false, reason: 'invalid_name' };
  const prev = hasOwn(existing?.players, key) ? existing.players[key] : null;

  const presentedHash = typeof ownerKey === 'string' && ownerKey ? await sha256Hex(ownerKey) : null;
  let allowed = !prev || !prev.ownerKeyHash || prev.subscription?.endpoint === subscription.endpoint;
  if (!allowed && presentedHash) {
    allowed = constantTimeEqual(presentedHash, prev.ownerKeyHash);
  }
  if (!allowed) return { ok: false, reason: 'name_taken' };

  // Keep a valid presented key; otherwise issue (or rotate to) a fresh one
  let issuedKey = null;
  let ownerKeyHash = prev?.ownerKeyHash || null;
  const presentedValid = Boolean(presentedHash && ownerKeyHash && constantTimeEqual(presentedHash, ownerKeyHash));
  if (!presentedValid) {
    issuedKey = generateOwnerKey();
    ownerKeyHash = await sha256Hex(issuedKey);
  }

  const up = upsertPushPlayer(existing, name, subscription, now);
  if (!up.ok) return { ok: false, reason: up.reason || 'invalid_name' };
  up.dir.players[key].ownerKeyHash = ownerKeyHash;
  return { ok: true, dir: up.dir, key, ownerKey: issuedKey || ownerKey };
}

/**
 * Unregister `name`: requires the owner key, or the endpoint the name is currently bound to.
 */
export async function unregisterPushPlayer(existing, { name: rawName, ownerKey, endpoint }) {
  const name = cleanPlayerName(rawName, '');
  const key = safePlayerKey(name);
  const prev = name && key && hasOwn(existing?.players, key) ? existing.players[key] : null;
  if (!prev) return { ok: true, changed: false, dir: existing || emptyPushDirectory() };
  let allowed = typeof endpoint === 'string' && endpoint && prev.subscription?.endpoint === endpoint;
  if (!allowed && typeof ownerKey === 'string' && ownerKey && prev.ownerKeyHash) {
    allowed = constantTimeEqual(await sha256Hex(ownerKey), prev.ownerKeyHash);
  }
  if (!allowed) return { ok: false, reason: 'not_owner' };
  const { dir, changed } = removePushPlayer(existing, name);
  return { ok: true, changed, dir, key };
}

// ==================== FINISHED-GAME ARCHIVE (replays) ====================

export const MAX_ARCHIVED_GAMES = 20;
export const GAME_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Add a finished game to a room's archive index (oldest first). Returns the new index and the gameIds
 * whose stored states should be deleted to stay within `max`.
 */
export function nextArchiveIndex(ids, gameId, max = MAX_ARCHIVED_GAMES) {
  const list = Array.isArray(ids) ? ids.filter((id) => typeof id === 'string') : [];
  if (list.includes(gameId)) return { ids: list, evict: [] };
  list.push(gameId);
  const evict = list.length > max ? list.splice(0, list.length - max) : [];
  return { ids: list, evict };
}

// Shared replay links use a random id, never the room code: the room code is the only key to a room.
export const REPLAY_ID_RE = /^[A-Za-z0-9_-]{22}$/;
export const REPLAY_TTL_MS = 365 * 24 * 60 * 60 * 1000; // a shared replay lasts a year

/** A fresh random replay id: 16 random bytes, base64url (22 characters). */
export function newReplayId(randomBytes = (n) => crypto.getRandomValues(new Uint8Array(n))) {
  const bytes = randomBytes(16);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** The copy of a finished game that a replay link serves: the room code is removed. */
export function replayCopy(state) {
  return { ...state, roomId: '' };
}

// ==================== MOVE TIMER (optional per game: 24h or 72h per move) ====================
// The server owns the clock (client clocks aren't trusted). It restarts on every committed move; the
// alarm sends one reminder 6h before the deadline and, at the deadline, the player to move forfeits.

export const HOUR_MS = 60 * 60 * 1000;
export const REMINDER_LEAD_HOURS = 6;

export function timerActive(state) {
  return Boolean(state && state.status === 'playing' && state.guestJoined !== false
    && (state.turnLimitHours === 24 || state.turnLimitHours === 72));
}

/** Clock to store after committing `state` at `now` (null: no timer). */
export function startTurnClock(state, now) {
  return timerActive(state) ? { gameId: state.gameId, seq: state.seq, startedAt: now, reminded: false } : null;
}

/** { deadlineAt, reminderAt } for the move in progress, or null. reminderAt is null once sent. */
export function turnDeadline(state, clock, hourMs = HOUR_MS) {
  if (!timerActive(state) || !clock || clock.gameId !== state.gameId || clock.seq !== state.seq) return null;
  const deadlineAt = clock.startedAt + state.turnLimitHours * hourMs;
  const reminderAt = deadlineAt - REMINDER_LEAD_HOURS * hourMs;
  return { deadlineAt, reminderAt: clock.reminded ? null : reminderAt };
}

/** When the room's alarm should next fire: the earliest of reminder, deadline, blitz flag, and expiry. */
export function nextAlarmAt(deadline, expiresAt, blitzAt = null) {
  const times = [expiresAt];
  if (deadline) times.push(deadline.deadlineAt);
  if (deadline?.reminderAt) times.push(deadline.reminderAt);
  if (Number.isFinite(blitzAt)) times.push(blitzAt);
  return Math.min(...times.filter(Number.isFinite));
}

/** What the alarm should do at `now`: 'timeout' | 'remind' | null (then expiry is checked). */
export function dueTimerEvent(deadline, now) {
  if (!deadline) return null;
  if (now >= deadline.deadlineAt) return 'timeout';
  if (deadline.reminderAt !== null && now >= deadline.reminderAt) return 'remind';
  return null;
}

// ==================== LIVE BLITZ CHESS CLOCKS (3 / 5 / 10 min per player) ====================

export const BLITZ_MINUTES = [0, 3, 5, 10];

export function blitzActive(state) {
  return Boolean(
    state &&
      state.status === 'playing' &&
      state.guestJoined !== false &&
      BLITZ_MINUTES.includes(state.blitzMinutes) &&
      state.blitzMinutes > 0 &&
      Array.isArray(state.clocksMs) &&
      state.clocksMs.length === 2
  );
}

export function startBlitzClock(state, now) {
  return blitzActive(state)
    ? { gameId: state.gameId, seq: state.seq, turn: state.turn, startedAt: now }
    : null;
}

export function blitzDeadlineAt(state, blitzClock) {
  if (!blitzActive(state) || !blitzClock || blitzClock.gameId !== state.gameId || blitzClock.seq !== state.seq) {
    return null;
  }
  const rem = Math.max(0, Number(state.clocksMs[state.turn]) || 0);
  return blitzClock.startedAt + rem;
}

/**
 * Deduct elapsed blitz time from the active player's clock as of `now`.
 * Returns `{ active, clocksMs, expired, timedOutIndex }`.
 */
export function advanceBlitzClock(state, blitzClock, now) {
  if (!blitzActive(state)) return { active: false, clocksMs: null, expired: false, timedOutIndex: null };
  const clocksMs = [Math.max(0, Math.round(state.clocksMs[0])), Math.max(0, Math.round(state.clocksMs[1]))];
  if (blitzClock && blitzClock.gameId === state.gameId && blitzClock.seq === state.seq && blitzClock.turn === state.turn) {
    const elapsed = Math.max(0, now - blitzClock.startedAt);
    clocksMs[state.turn] = Math.max(0, clocksMs[state.turn] - elapsed);
    if (clocksMs[state.turn] <= 0) {
      return { active: true, clocksMs, expired: true, timedOutIndex: state.turn };
    }
  }
  return { active: true, clocksMs, expired: false, timedOutIndex: null };
}
