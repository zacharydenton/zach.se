// Pure validation, CORS, conflict resolution, notification sanitization, and scoreboard/hiscores logic
// Kept free of Cloudflare runtime imports so everything can be unit-tested directly in Node.

export const CANONICAL_APP_URL = 'https://zach.se/scrabble/';

const MAX_WORD_SCORE = 600;
const MAX_GAME_SCORE = 1500;
const MAX_TOP_ENTRIES = 15;
const MAX_PLAYERS_RETURNED = 25;

export function corsHeaders(origin, allowedOriginsCsv = 'https://zach.se') {
  const allowed = String(allowedOriginsCsv || 'https://zach.se')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const headers = {
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    Vary: 'Origin',
  };
  if (origin && allowed.includes(origin)) {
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

/**
 * Determine whether an incoming state sync conflicts with the stored room state.
 * - Same match: strictly requires nextState.seq > current.seq (rejects stale and duplicate seq).
 * - New match (rematch): requires prevGameId === current.gameId so simultaneous rematches converge cleanly.
 */
export function evaluateSyncConflict(current, nextState, prevGameId = null) {
  if (!current) return { conflict: false };

  if (current.gameId && nextState.gameId && current.gameId !== nextState.gameId) {
    if (prevGameId && prevGameId === current.gameId) {
      return { conflict: false };
    }
    return { conflict: true, reason: 'rematch_mismatch' };
  }

  if (nextState.seq <= current.seq) {
    return { conflict: true, reason: 'stale_or_duplicate_seq' };
  }

  return { conflict: false };
}

function clampString(val, fallback, maxLen) {
  if (typeof val !== 'string') return fallback;
  const cleaned = val.replace(/[\r\n\t]+/g, ' ').trim();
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

function validScore(n, max) {
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= max ? Math.round(n) : null;
}

/**
 * Construct a safe server-controlled Web Push notification payload.
 * Never trusts client-supplied redirect URLs.
 */
export function buildNotificationPayload(roomId, notifyInfo) {
  const safeRoom = encodeURIComponent(String(roomId || '').toUpperCase());
  return {
    title: clampString(notifyInfo?.title, 'Your turn in Scrabble', 120),
    body: clampString(notifyInfo?.body, 'Open to play your move', 200),
    url: `${CANONICAL_APP_URL}#room=${safeRoom}`,
    roomId: String(roomId || '').toUpperCase(),
  };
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
    const s0 = validScore(state.players?.[0]?.score, MAX_GAME_SCORE);
    const s1 = validScore(state.players?.[1]?.score, MAX_GAME_SCORE);
    if (s0 !== null && s1 !== null) {
      base.countedGameIds.push(state.gameId);
      if (base.countedGameIds.length > 100) {
        base.countedGameIds = base.countedGameIds.slice(-100);
      }
      base.gamesPlayed += 1;
      if (s0 > s1) base.wins[0] += 1;
      else if (s1 > s0) base.wins[1] += 1;
      else base.draws += 1;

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
    wordPlay: hasValidWord ? wordPlay : null,
    finished: isFinished
      ? {
          players: [
            {
              name: cleanPlayerName(state.players?.[0]?.name, 'P1'),
              score: validScore(state.players?.[0]?.score, MAX_GAME_SCORE),
            },
            {
              name: cleanPlayerName(state.players?.[1]?.name, 'P2'),
              score: validScore(state.players?.[1]?.score, MAX_GAME_SCORE),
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
      board.topWords.push({
        id,
        word,
        score,
        playerName: cleanPlayerName(wp.playerName, 'Player'),
        at: now,
      });
      board.topWords.sort((a, b) => b.score - a.score || a.at - b.at);
      board.topWords = board.topWords.slice(0, MAX_TOP_ENTRIES);
      changed = true;
    }
  }

  // 2. Record finished game scores & update all-time player standings (idempotent per gameId)
  if (event.finished && event.gameId && !board.countedGames.includes(event.gameId)) {
    const p0 = event.finished.players?.[0];
    const p1 = event.finished.players?.[1];
    const s0 = validScore(p0?.score, MAX_GAME_SCORE);
    const s1 = validScore(p1?.score, MAX_GAME_SCORE);

    if (s0 !== null && s1 !== null) {
      board.countedGames.push(event.gameId);
      if (board.countedGames.length > 300) {
        board.countedGames = board.countedGames.slice(-300);
      }

      const n0 = cleanPlayerName(p0?.name, 'P1');
      const n1 = cleanPlayerName(p1?.name, 'P2');

      // Add both player game scores to topGames
      const entries = [
        { id: `${event.gameId}:0`, playerName: n0, score: s0, opponentName: n1, opponentScore: s1, at: now },
        { id: `${event.gameId}:1`, playerName: n1, score: s1, opponentName: n0, opponentScore: s0, at: now },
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
        const key = o.name.toLowerCase();
        const rec = board.players[key] || {
          name: o.name,
          wins: 0,
          losses: 0,
          draws: 0,
          games: 0,
          bestScore: 0,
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
    topWords: (b.topWords || []).map(({ word, score, playerName, at }) => ({ word, score, playerName, at })),
    topGames: (b.topGames || []).map(({ score, playerName, opponentName, opponentScore, at }) => ({
      score,
      playerName,
      opponentName,
      opponentScore,
      at,
    })),
  };
}
