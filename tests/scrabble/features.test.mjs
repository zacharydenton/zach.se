// Tests for the review / replay / study foundations and later feature phases.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { Dictionary, gunzipToString, decodeFrontCoded } from '../../static/scrabble/js/dictionary.js';
import { createGame, serializeForPlayer, applyPass, applySwap, seededRng } from '../../static/scrabble/js/game.js';
import { validateGameState } from '../../static/scrabble/js/state-schema.js';
import { applyAction } from '../../static/scrabble/js/replay.js';
import { chooseAiAction } from '../../static/scrabble/js/ai.js';
import {
  boardsFromHistory,
  unseenTiles,
  isReviewable,
  reviewGame,
  summarizeReview,
  rackFromLetters,
} from '../../static/scrabble/js/analysis.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');
const loadDict = async (file) => new Dictionary(
  decodeFrontCoded(await gunzipToString(new Uint8Array(fs.readFileSync(path.join(ROOT, 'static/scrabble/data', file)))))
);
const collins = await loadDict('words.gz');

// Play a full AI-vs-AI game (deterministic rng) and return every state.
function playGame({ mode = 'auto', seed = 1, maxTurns = 60 } = {}) {
  let x = seed;
  const rng = () => ((x = (x * 1664525 + 1013904223) % 4294967296) / 4294967296);
  let s = Object.assign(createGame({ roomId: 'ABCD-EFGH', mode, rng }), { guestJoined: true });
  const states = [s];
  for (let i = 0; i < maxTurns && s.status === 'playing'; i++) {
    const a = chooseAiAction(s, s.turn, collins, 'hard', rng);
    const action = a.type === 'play'
      ? { type: 'PLAY', playerIndex: s.turn, placements: a.placements }
      : a.type === 'swap'
        ? { type: 'SWAP', playerIndex: s.turn, tileIds: a.tileIds }
        : { type: 'PASS', playerIndex: s.turn };
    const res = applyAction(s, action, { dictionary: collins });
    assert.ok(res.ok, res.error);
    s = res.state;
    states.push(s);
  }
  return states;
}

const game = playGame();
const final = game[game.length - 1];

test('history: plays record placements and the rack before the move; states stay valid', () => {
  assert.equal(final.status, 'finished');
  for (const s of game) assert.equal(validateGameState(s), true);
  const plays = final.history.filter((h) => h.type === 'play');
  assert.ok(plays.length > 5);
  for (const p of plays) {
    assert.ok(Array.isArray(p.placements) && p.placements.length >= 1);
    assert.match(p.rackBefore, /^[A-Z_]{1,7}$/);
  }
  // First play's rack is the starting rack
  const first = game[1].history[0];
  assert.equal(first.rackBefore, game[0].players[first.playerIndex].rack.map((t) => (t.isBlank ? '_' : t.letter)).join(''));
  // Swaps and passes record racks too
  const s0 = Object.assign(createGame({ roomId: 'ABCD-EFGH' }), { guestJoined: true });
  const passed = applyPass(s0, s0.turn).state;
  assert.equal(passed.history[0].rackBefore.length, 7);
  const swapped = applySwap(s0, s0.turn, [s0.players[s0.turn].rack[0].id]).state;
  assert.equal(swapped.history[0].rackBefore.length, 7);
});

test('history: opponent racks are hidden from player views until the game ends', () => {
  const mid = game[6];
  for (const viewer of [0, 1]) {
    const view = serializeForPlayer(mid, viewer);
    for (const h of view.history) {
      if (h.playerIndex === viewer) assert.equal(typeof h.rackBefore, 'string');
      else assert.equal(h.rackBefore, undefined);
    }
  }
  const end = serializeForPlayer(final, 1);
  assert.ok(end.history.every((h) => h.type !== 'play' || typeof h.rackBefore === 'string'));
});

test('history: schema rejects malformed placements and racks, accepts old entries without them', () => {
  const bad = structuredClone(final);
  bad.history[0].placements[0].letter = '<b>';
  assert.equal(validateGameState(bad), false);
  const bad2 = structuredClone(final);
  bad2.history[0].rackBefore = 'ABCDEFGHI';
  assert.equal(validateGameState(bad2), false);
  const bad3 = structuredClone(final);
  bad3.history[0].placements[0].row = 15;
  assert.equal(validateGameState(bad3), false);
  const legacy = structuredClone(final);
  for (const h of legacy.history) { delete h.placements; delete h.rackBefore; delete h.removed; }
  assert.equal(validateGameState(legacy), true);
  assert.equal(isReviewable(legacy.history), false);
  assert.equal(isReviewable(final.history), true);
});

test('analysis: boards rebuilt from history match the real board; unseen tiles add up', () => {
  const { before, final: rebuilt } = boardsFromHistory(final.history);
  const letters = (b) => b.map((row) => row.map((c) => (c ? (c.isBlank ? c.assignedLetter.toLowerCase() : c.letter) : '.')).join('')).join('\n');
  assert.equal(letters(rebuilt), letters(final.board));
  for (let i = 0; i < final.history.length; i++) {
    // The board before entry i equals the real state's board after i moves
    assert.equal(letters(before[i]), letters(game[i].board));
  }
  const mid = game[8];
  const me = mid.turn;
  const u = unseenTiles(mid.board, mid.players[me].rack);
  const onBoard = mid.board.flat().filter(Boolean).length;
  assert.equal(u.total, 100 - onBoard - mid.players[me].rack.length);
  assert.equal(u.total, mid.bag.length + mid.players[1 - me].rack.length);
  assert.equal(u.vowels + u.consonants + u.blanks, u.total);
});

test('analysis: challenged-off plays are removed when rebuilding boards and excluded from metrics', () => {
  // Deterministic phony: force a known invalid 2-letter play ('QZ') so challenge_success always runs
  let s = Object.assign(createGame({ roomId: 'ABCD-EFGH', mode: 'challenge', rng: seededRng('challenge-phony-1') }), {
    guestJoined: true,
  });
  const me = s.turn;
  const pullLetter = (ch) => {
    const inRack = s.players[me].rack.find((t) => !t.isBlank && t.letter === ch);
    if (inRack) return inRack;
    const bagIdx = s.bag.findIndex((t) => !t.isBlank && t.letter === ch);
    const [fromBag] = s.bag.splice(bagIdx, 1);
    const swapOut = s.players[me].rack.find((t) => t.letter !== 'Q' && t.letter !== 'Z');
    s.players[me].rack = s.players[me].rack.filter((t) => t.id !== swapOut.id);
    s.bag.push(swapOut);
    s.players[me].rack.push(fromBag);
    return fromBag;
  };
  const qTile = pullLetter('Q');
  const zTile = pullLetter('Z');
  const phony = applyAction(s, {
    type: 'PLAY',
    playerIndex: me,
    placements: [{ row: 7, col: 7, tileId: qTile.id }, { row: 7, col: 8, tileId: zTile.id }],
  }, { dictionary: collins });
  assert.ok(phony.ok, phony.error);
  s = phony.state;
  const ch = applyAction(s, { type: 'CHALLENGE', playerIndex: s.turn }, { dictionary: collins });
  assert.ok(ch.ok);
  assert.equal(ch.state.history.at(-1).type, 'challenge_success');
  assert.equal(boardsFromHistory(ch.state.history).final.flat().filter(Boolean).length, 0);
  // Challenged-off phony play must contribute 0 points to pointsPerTurn and review summary
  assert.equal(pointsPerTurn(ch.state.history, me), 0);
  const rev = reviewGame(ch.state.history, collins, { timeBudgetMs: 1000 });
  assert.equal(rev[0].challengedOff, true);
  assert.equal(rev[0].played.score, 0);
  assert.equal(summarizeReview(rev, me).played, 0);
});

test('review: best plays are at least as good as played moves; summary adds up', () => {
  const turns = reviewGame(final.history, collins, { timeBudgetMs: 2000 });
  const reviewed = final.history.filter((h) => ['play', 'swap', 'pass'].includes(h.type)).length;
  assert.equal(turns.length, reviewed);
  for (const t of turns) {
    if (t.played && t.best) assert.ok(t.best.score >= t.played.score, `${t.best.word} ${t.best.score} vs ${t.played.score}`);
    if (t.best) assert.equal(t.best.placements.length > 0, true);
  }
  // Hard AI optimizes strategic equity (score + rack leave / endgame), so raw-score efficiency is high
  const s = summarizeReview(turns, 0);
  assert.ok(s.efficiency >= 85, `efficiency ${s.efficiency}`);
  assert.ok(s.played <= s.best);
  for (const t of turns) {
    if (t.strategic && t.best) assert.ok(t.strategic.equity > t.best.equity);
  }
  assert.equal(rackFromLetters('AB_').filter((t) => t.isBlank).length, 1);
});

// ---------- Lexicons ----------
import crypto from 'node:crypto';
import { LEXICONS, lexiconOf, DEFAULT_LEXICON } from '../../static/scrabble/js/lexicons.js';
import { applyActions } from '../../static/scrabble/js/replay.js';
import { extractHiscoreEvent, recordGlobalHiscores, formatPublicHiscores } from '../../workers/scrabble-push/src/room-logic.js';

const nwl = await loadDict('words-nwl.gz');
const dictionaries = (lex) => (lex === 'nwl' ? nwl : collins);

// A fresh game whose current player holds the given letters (taken from the bag)
function gameWithRack(letters, opts) {
  const s = Object.assign(createGame({ roomId: 'ABCD-EFGH', ...opts }), { guestJoined: true });
  const p = s.players[s.turn];
  s.bag.push(...p.rack);
  p.rack = [];
  const other = s.players[1 - s.turn];
  for (const ch of letters) {
    let i = s.bag.findIndex((t) => t.letter === ch);
    if (i < 0) {
      // The only tiles left with this letter are on the opponent's rack: trade one from the bag for it
      const j = other.rack.findIndex((t) => t.letter === ch);
      s.bag.push(other.rack.splice(j, 1, s.bag.find((t) => !letters.includes(t.letter)))[0]);
      s.bag.splice(s.bag.indexOf(other.rack[j]), 1);
      i = s.bag.length - 1;
    }
    p.rack.push(s.bag.splice(i, 1)[0]);
  }
  while (p.rack.length < 7) p.rack.push(s.bag.pop());
  return s;
}

test('lexicons: NWL file matches its manifest; new games default to NWL; old states are Collins', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'static/scrabble/data/lexicons.json'), 'utf8'));
  for (const id of Object.keys(LEXICONS)) {
    const gz = fs.readFileSync(path.join(ROOT, 'static/scrabble/data', LEXICONS[id].file));
    assert.equal(crypto.createHash('sha256').update(gz).digest('hex'), manifest[id].sha256, id);
  }
  assert.equal(nwl.size, manifest.nwl.count);
  assert.equal(collins.size, manifest.collins.count);
  assert.equal(DEFAULT_LEXICON, 'nwl');
  assert.equal(createGame().lexicon, 'nwl');
  assert.equal(createGame({ lexicon: 'collins' }).lexicon, 'collins');
  assert.equal(createGame({ lexicon: 'bogus' }).lexicon, 'nwl');
  const legacy = createGame({ roomId: 'ABCD-EFGH' });
  delete legacy.lexicon;
  assert.equal(lexiconOf(legacy), 'collins');
  assert.equal(validateGameState(legacy), true);
  assert.equal(validateGameState({ ...legacy, lexicon: 'klingon' }), false);
  assert.equal(serializeForPlayer(createGame({ lexicon: 'collins' }), 1).lexicon, 'collins');
});

test("lexicons: every move is checked against the game's own word list", () => {
  // EE is Collins-only; OK is NWL-only
  const ee = (lexicon) => {
    const s = gameWithRack('EE', { lexicon });
    const rack = s.players[s.turn].rack.filter((t) => t.letter === 'E');
    return applyActions(s, [{ type: 'PLAY', playerIndex: s.turn, placements: [
      { row: 7, col: 7, tileId: rack[0].id }, { row: 7, col: 8, tileId: rack[1].id },
    ] }], { dictionaries });
  };
  const ok = (lexicon) => {
    const s = gameWithRack('OK', { lexicon });
    const r = s.players[s.turn].rack;
    return applyActions(s, [{ type: 'PLAY', playerIndex: s.turn, placements: [
      { row: 7, col: 7, tileId: r.find((t) => t.letter === 'O').id }, { row: 7, col: 8, tileId: r.find((t) => t.letter === 'K').id },
    ] }], { dictionaries });
  };
  assert.equal(ee('collins').ok, true);
  assert.equal(ee('nwl').ok, false);
  assert.match(ee('nwl').error, /Not in dictionary: EE/);
  assert.equal(ok('nwl').ok, true);
  assert.equal(ok('collins').ok, false);
  // A game without a lexicon (created before lexicons) keeps Collins rules
  const s = gameWithRack('EE', {});
  delete s.lexicon;
  const r = s.players[s.turn].rack.filter((t) => t.letter === 'E');
  assert.equal(applyActions(s, [{ type: 'PLAY', playerIndex: s.turn, placements: [
    { row: 7, col: 7, tileId: r[0].id }, { row: 7, col: 8, tileId: r[1].id },
  ] }], { dictionaries }).ok, true);
});

test('lexicons: high scores are tagged with the word list', () => {
  const s = gameWithRack('OK', { lexicon: 'nwl' });
  const r = s.players[s.turn].rack;
  const played = applyActions(s, [{ type: 'PLAY', playerIndex: s.turn, placements: [
    { row: 7, col: 7, tileId: r.find((t) => t.letter === 'O').id }, { row: 7, col: 8, tileId: r.find((t) => t.letter === 'K').id },
  ] }], { dictionaries }).state;
  const { board } = recordGlobalHiscores(null, extractHiscoreEvent(played), 1);
  const pub = formatPublicHiscores(board);
  assert.equal(pub.topWords[0].word, 'OK');
  assert.equal(pub.topWords[0].lexicon, 'nwl');
  // Entries recorded before lexicons existed read as Collins
  board.topWords[0].lexicon = undefined;
  assert.equal(formatPublicHiscores(board).topWords[0].lexicon, 'collins');
});

// ---------- Daily puzzles ----------
import {
  boardFromString,
  rackFromString,
  placementsForMove,
  scorePuzzleMove,
  starsFor,
  shareText,
  streak,
  recordAttempt,
  loadProgress,
  puzzleNumber,
} from '../../static/scrabble/js/puzzle.js';
import { validateAndScoreMove } from '../../static/scrabble/js/rules.js';

const puzzleData = JSON.parse(fs.readFileSync(path.join(ROOT, 'static/scrabble/data/puzzles.json'), 'utf8'));
const bothLists = { isLoaded: () => true, isValidWord: (w) => nwl.isValidWord(w) && collins.isValidWord(w) };

test('puzzles: every stored best move scores as stored and is valid in both word lists', () => {
  for (const p of puzzleData.puzzles) {
    const board = boardFromString(p.b);
    const rack = rackFromString(p.r);
    assert.equal(p.top[0].s, p.best, p.d);
    for (const m of p.top) {
      const placed = placementsForMove(board, m);
      const used = new Set();
      const placements = placed.map((pl) => {
        const tile = rack.find((t) => !used.has(t.id) && (pl.isBlank ? t.isBlank : t.letter === pl.letter));
        assert.ok(tile, `${p.d} ${m.w}: rack ${p.r} lacks ${pl.letter}`);
        used.add(tile.id);
        return { row: pl.row, col: pl.col, tile: tile.isBlank ? { ...tile, assignedLetter: pl.letter } : tile };
      });
      const res = scorePuzzleMove(board, placements, bothLists);
      assert.ok(res.ok, `${p.d} ${m.w}: ${res.error}`);
      assert.equal(res.score, m.s, `${p.d} ${m.w}`);
    }
    // Board tiles are a legal subset of the bag
    assert.equal(validateAndScoreMove(board, []).valid, false);
  }
});

test('puzzles: at least 60 days remain and dates are consecutive', () => {
  const dates = puzzleData.puzzles.map((p) => p.d);
  for (let i = 1; i < dates.length; i++) {
    assert.equal(Date.parse(dates[i]) - Date.parse(dates[i - 1]), 86400000, dates[i]);
  }
  const last = Date.parse(dates.at(-1));
  const days = Math.floor((last - Date.now()) / 86400000);
  assert.ok(days >= 60, `Only ${days} days of puzzles left: run node bin/scrabble-puzzles.mjs --start ${dates[0]} --days ${dates.length + 365}`);
  assert.equal(puzzleNumber(puzzleData, dates[0]), 1);
});

test('puzzles: stars, share text, attempts and streaks', () => {
  assert.equal(starsFor(0, 100), 0);
  assert.equal(starsFor(100, 100), 5);
  assert.equal(starsFor(120, 100), 5);
  assert.equal(starsFor(90, 100), 4);
  assert.equal(starsFor(30, 100), 1);
  assert.equal(shareText(12, 96, 112), 'Scrabble daily #12 · 96/112 ★★★★☆');
  const mem = new Map();
  const storage = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, v) };
  recordAttempt('2027-01-01', { score: 30, words: ['A'] }, storage);
  recordAttempt('2027-01-02', { score: 50, words: ['B'] }, storage);
  const r = recordAttempt('2027-01-02', { score: 20, words: ['C'] }, storage);
  assert.deepEqual([r.best, r.attempts, r.words], [50, 2, ['B']]);
  const prog = loadProgress(storage);
  assert.equal(streak(prog, '2027-01-02'), 2);
  assert.equal(streak(prog, '2027-01-03'), 2); // today not played yet: streak still alive
  assert.equal(streak(prog, '2027-01-04'), 0);
});

// ---------- Matched AI ----------
import { matchedTarget, DEFAULT_TARGET_PER_TURN } from '../../static/scrabble/js/ai.js';
import { pointsPerTurn, playerLevel } from '../../static/scrabble/js/analysis.js';

test('matched AI: scores close to the target level; target adapts to the score gap', () => {
  const st = (a, b) => ({ players: [{ score: a }, { score: b }] });
  assert.equal(matchedTarget(st(0, 0), 1, 20, () => 0.5), 20);
  assert.ok(matchedTarget(st(100, 0), 1, 20, () => 0.5) > 20); // AI trailing by 100 aims higher
  assert.ok(matchedTarget(st(0, 100), 1, 20, () => 0.5) < 20); // AI leading by 100 aims lower
  assert.equal(matchedTarget(st(0, 0), 1, 0, () => 0.5), DEFAULT_TARGET_PER_TURN);

  for (const target of [12, 24]) {
    let points = 0, turns = 0;
    for (let g = 0; g < 3; g++) {
      let x = g + target;
      const rng = () => ((x = (x * 1664525 + 1013904223) % 4294967296) / 4294967296);
      let s = Object.assign(createGame({ roomId: 'ABCD-EFGH', rng }), { guestJoined: true });
      for (let i = 0; i < 50 && s.status === 'playing'; i++) {
        const a = chooseAiAction(s, s.turn, collins, 'matched', rng, { targetPerTurn: target });
        const action = a.type === 'play' ? { type: 'PLAY', playerIndex: s.turn, placements: a.placements }
          : a.type === 'swap' ? { type: 'SWAP', playerIndex: s.turn, tileIds: a.tileIds } : { type: 'PASS', playerIndex: s.turn };
        s = applyAction(s, action, { dictionary: collins }).state;
      }
      for (const p of [0, 1]) {
        const r = pointsPerTurn(s.history, p);
        const n = s.history.filter((h) => h.playerIndex === p && ['play', 'swap', 'pass'].includes(h.type)).length;
        points += r * n;
        turns += n;
      }
    }
    const avg = points / turns;
    assert.ok(Math.abs(avg - target) <= target * 0.3, `target ${target}: averaged ${avg.toFixed(1)}`);
  }
});

test('matched AI: player level is the average points per turn over recent finished AI games', () => {
  const hist = [
    { type: 'play', playerIndex: 0, score: 30 },
    { type: 'play', playerIndex: 1, score: 99 },
    { type: 'pass', playerIndex: 0 },
  ];
  assert.equal(pointsPerTurn(hist, 0), 15);
  assert.equal(pointsPerTurn([], 0), null);
  const entry = (role, h, status = 'finished') => ({ role, myIndex: 0, state: { status, history: h } });
  assert.equal(playerLevel([]), null);
  assert.equal(playerLevel([entry('ai', hist), entry('host', [{ type: 'play', playerIndex: 0, score: 90 }])]), 15);
  assert.equal(playerLevel([entry('ai', hist), entry('ai', [{ type: 'play', playerIndex: 0, score: 25 }])]), 20);
});

// ---------- Replays ----------
import { nextArchiveIndex, GAME_ID_RE, REPLAY_ID_RE, newReplayId, replayCopy } from '../../workers/scrabble-push/src/room-logic.js';
import { getReplayFromLocation, buildReplayUrl } from '../../static/scrabble/js/room-code.js';
import { runningScores } from '../../static/scrabble/js/app/replay-mode.js';

test('replays: running scores end at the final scores; boards step through the game', () => {
  const scores = runningScores(final);
  assert.equal(scores.length, final.history.length + 1);
  assert.deepEqual(scores[0], [0, 0]);
  assert.deepEqual(scores.at(-1), final.endSummary.finalScores);
  // Before end-of-game adjustments, running totals match the real game's scores at every step
  for (let k = 1; k < final.history.length; k++) {
    assert.deepEqual(scores[k], [game[k].players[0].score, game[k].players[1].score], `step ${k}`);
  }
});

test('replays: room archive keeps the last 20 games; links parse strictly', () => {
  let ids = [];
  const evicted = [];
  for (let i = 0; i < 25; i++) {
    const r = nextArchiveIndex(ids, `g${i}`);
    ids = r.ids;
    evicted.push(...r.evict);
  }
  assert.equal(ids.length, 20);
  assert.deepEqual(evicted, ['g0', 'g1', 'g2', 'g3', 'g4']);
  assert.deepEqual(nextArchiveIndex(ids, 'g24').evict, []); // re-archiving is a no-op
  assert.equal(GAME_ID_RE.test(final.gameId), true);
  assert.equal(GAME_ID_RE.test('../x'), false);

  const loc = (hash) => ({ hash, origin: 'https://zach.se', pathname: '/scrabble/' });
  assert.deepEqual(getReplayFromLocation(loc('#replay=ab12-cd34/mk3-x9')), { roomId: 'AB12-CD34', gameId: 'mk3-x9' });
  assert.equal(getReplayFromLocation(loc('#replay=__global_hiscores__/x')), null);
  assert.equal(getReplayFromLocation(loc('#replay=ABCD/<img>')), null);
  assert.equal(getReplayFromLocation(loc('#room=ABCD-EFGH')), null);
  const rid = 'Ab3_-9zZ0123456789abcd';
  assert.equal(buildReplayUrl(rid, loc('')), `https://zach.se/scrabble/#replay=${rid}`);
  assert.deepEqual(getReplayFromLocation(loc(`#replay=${rid}`)), { replayId: rid });
  assert.equal(getReplayFromLocation(loc(`#replay=${rid}x`)), null);
});

// ---------- Word study ----------
import {
  buildCards,
  pickSession,
  recordAnswer,
  loadStudy,
  logRejectedWords,
  dueCount,
  checkAnagram,
  nearMiss,
} from '../../static/scrabble/js/study.js';

test('study: cards come from your games and the word list; answers are correct for the lexicon', () => {
  const archive = [{
    myIndex: 0,
    state: { history: [
      { type: 'play', playerIndex: 0, words: ['ZA'] },
      { type: 'challenge_success', playerIndex: 1, targetIndex: 0, invalidWords: ['QAT'.replace('T', 'Z')] },
    ] },
    review: [
      { playerIndex: 0, rack: 'AEINRST', best: { word: 'RETAINS', isBingo: true }, played: { isBingo: false } },
      { playerIndex: 0, rack: 'AEINRS_', best: { word: 'ARSENIC', isBingo: true }, played: null }, // blank: skipped
      { playerIndex: 1, rack: 'AEILNST', best: { word: 'ENTAILS', isBingo: true }, played: null }, // opponent: skipped
    ],
  }];
  const cards = buildCards({ dictionary: nwl, archive, rejected: ['XYZZY', 'QI'] });
  const byId = new Map(cards.map((c) => [c.id, c]));
  assert.deepEqual(byId.get('anagram:AEINRST'), { id: 'anagram:AEINRST', kind: 'anagram', rack: 'AEINRST', answer: 'RETAINS', source: 'mine' });
  assert.equal(cards.filter((c) => c.kind === 'anagram').length, 1);
  assert.equal(byId.get('valid:XYZZY').answer, false);
  assert.equal(byId.get('valid:XYZZY').source, 'mine');
  assert.equal(byId.get('valid:QAZ').answer, false); // challenged off
  assert.equal(byId.get('valid:QI').source, 'list'); // a "rejected" word that is valid isn't a mistake card
  assert.equal(byId.has('valid:ZA'), false); // already played
  for (const c of cards.filter((x) => x.kind === 'valid')) assert.equal(nwl.isValidWord(c.word), c.answer, c.word);
  assert.ok(cards.some((c) => c.word === 'OK' && c.answer)); // NWL two-letter word
  assert.equal(nearMiss('ZA', nwl).length, 2);
  assert.equal(nwl.isValidWord(nearMiss('ZA', nwl)), false);
  assert.equal(checkAnagram('AEINRST', 'retinas', nwl), true);
  assert.equal(checkAnagram('AEINRST', 'RETAIN', nwl), false);
  assert.equal(checkAnagram('AEINRST', 'RSTAEIN', nwl), false);
});

test('study: sessions put your own cards first; Leitner boxes schedule reviews', () => {
  const mem = new Map();
  const storage = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, v) };
  logRejectedWords(['XYZZY', 'XYZZY', 'bad!'], storage);
  assert.deepEqual(loadStudy(storage).rejected, ['XYZZY']);
  const cards = buildCards({ dictionary: nwl, archive: [], rejected: loadStudy(storage).rejected });
  let session = pickSession(cards, loadStudy(storage), 100, 10, () => 0.3);
  assert.equal(session.length, 10);
  assert.equal(session[0].id, 'valid:XYZZY');
  // Right answers move up a box (due later); wrong ones stay due today
  recordAnswer('valid:XYZZY', true, 100, storage);
  recordAnswer('valid:ZA', false, 100, storage);
  const study = loadStudy(storage);
  assert.deepEqual([study.cards['valid:XYZZY'].box, study.cards['valid:XYZZY'].due], [2, 101]);
  recordAnswer('valid:XYZZY', true, 100, storage);
  assert.deepEqual([loadStudy(storage).cards['valid:XYZZY'].box, loadStudy(storage).cards['valid:XYZZY'].due], [3, 103]);
  assert.equal(dueCount(cards, loadStudy(storage), 100), 1); // ZA
  session = pickSession(cards, loadStudy(storage), 100, 10, () => 0.3);
  assert.equal(session[0].id, 'valid:ZA'); // due cards come first
  assert.equal(dueCount(cards, loadStudy(storage), 103), 2);
});

// ---------- Saved games (async play) ----------
import { gameKey, loadGames, saveGame, removeGame, sortGames, isMyTurn, MAX_ONLINE_GAMES } from '../../static/scrabble/js/games-store.js';

test('saved games: old single save moves in once; one slot per room; your turn first; capped', () => {
  const mem = new Map();
  const storage = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, v), removeItem: (k) => mem.delete(k) };
  const g = createGame({ roomId: 'ABCD-EFGH' });
  g.guestJoined = true;
  const outbox = { baseGameId: g.gameId, baseSeq: 0, actions: [{ type: 'ACTION_PASS', payload: {}, playerIndex: 0 }] };
  mem.set('zach_scrabble_saved_match_v2', JSON.stringify({ role: 'host', roomId: 'ABCD-EFGH', name: 'Ann', state: g, outbox }));
  const keep = (e) => e;
  let games = loadGames(keep, storage);
  assert.deepEqual(Object.keys(games), ['room:ABCD-EFGH']);
  assert.deepEqual(games['room:ABCD-EFGH'].outbox, outbox);
  assert.equal(mem.has('zach_scrabble_saved_match_v2'), false);

  assert.equal(gameKey({ role: 'ai' }), 'local');
  assert.equal(gameKey({ role: 'passplay' }), 'local');
  assert.equal(gameKey({ role: 'lan-host' }), 'lan');
  assert.equal(gameKey({ role: 'lan-guest' }), null);
  assert.equal(gameKey({ role: 'guest', roomId: 'wxyz-1234' }), 'room:WXYZ-1234');

  // Guest's turn in another room: listed first
  const g2 = createGame({ roomId: 'WXYZ-1234' });
  g2.guestJoined = true;
  g2.turn = 1;
  saveGame({ role: 'guest', roomId: 'WXYZ-1234', name: 'Bo', state: g2, savedAt: 1 }, storage);
  g.turn = 1;
  saveGame({ role: 'host', roomId: 'ABCD-EFGH', name: 'Ann', state: g, savedAt: 2 }, storage);
  games = loadGames(keep, storage);
  assert.deepEqual(sortGames(games).map((x) => [x.key, x.myTurn]), [['room:WXYZ-1234', true], ['room:ABCD-EFGH', false]]);
  assert.equal(isMyTurn({ role: 'host', state: { ...g, turn: 0, guestJoined: false } }), false);
  assert.equal(isMyTurn({ role: 'passplay', state: g }), true);
  assert.equal(isMyTurn({ role: 'host', state: { ...g, turn: 0, status: 'finished' } }), false);

  // Invalid entries are dropped; slots must match their entry
  mem.set('zach_scrabble_games_v1', JSON.stringify({ version: 1, games: { ...JSON.parse(mem.get('zach_scrabble_games_v1')).games, 'room:EVIL-EVIL': { role: 'ai', state: g } } }));
  assert.equal('room:EVIL-EVIL' in loadGames(keep, storage), false);
  assert.equal('room:WXYZ-1234' in loadGames((e) => (e.name === 'Bo' ? null : e), storage), false);

  removeGame('room:ABCD-EFGH', storage);
  assert.deepEqual(Object.keys(loadGames(keep, storage)), []);
  for (let i = 0; i < MAX_ONLINE_GAMES + 5; i++) {
    saveGame({ role: 'guest', roomId: `ROOM-${String(i).padStart(4, '0')}`, name: 'x', state: null, savedAt: 1000 + i }, storage);
  }
  saveGame({ role: 'ai', name: 'x', state: g, savedAt: 1 }, storage);
  games = loadGames(keep, storage);
  assert.equal(Object.keys(games).filter((k) => k.startsWith('room:')).length, MAX_ONLINE_GAMES);
  assert.ok(games.local && games['room:ROOM-0029'] && !games['room:ROOM-0000']);
});

// ---------- Move timer ----------
import { applyTimeout, TURN_LIMITS } from '../../static/scrabble/js/game.js';
import { applyAction as replayAction } from '../../static/scrabble/js/replay.js';
import { startTurnClock, turnDeadline, nextAlarmAt, dueTimerEvent, HOUR_MS } from '../../workers/scrabble-push/src/room-logic.js';

test('move timer: forfeit rule, server-only, schema', () => {
  assert.deepEqual(TURN_LIMITS, [0, 24, 72]);
  assert.equal(createGame({ turnLimitHours: 5 }).turnLimitHours, 0);
  const g = createGame({ roomId: 'TIME-0001', turnLimitHours: 24, startingPlayer: 0 });
  g.guestJoined = true;
  g.players[0].score = 120;
  g.players[1].score = 40;
  assert.equal(applyTimeout(g, 1).ok, false); // not their turn
  const res = applyTimeout(g, 0);
  assert.ok(res.ok);
  assert.equal(res.state.status, 'finished');
  assert.equal(res.state.endSummary.reason, 'timeout');
  assert.equal(res.state.endSummary.winnerIndex, 1); // loses on time despite leading
  assert.equal(res.state.endSummary.timedOutIndex, 0);
  assert.deepEqual(res.state.endSummary.adjustments, [0, 0]);
  assert.deepEqual(res.state.players.map((p) => p.score), [120, 40]);
  assert.equal(res.state.seq, g.seq + 1);
  assert.equal(res.state.history.length, 0); // no new history type: older clients still accept it
  assert.equal(validateGameState(res.state), true);
  assert.equal(validateGameState({ ...g, turnLimitHours: 5 }), false);
  assert.equal(serializeForPlayer(g, 1).turnLimitHours, 24);
  // Clients can't send a timeout
  assert.equal(replayAction(g, { type: 'TIMEOUT', playerIndex: 0 }).ok, false);
});

test('move timer: server clock reminds 6h before, then forfeits; restarts on each move', () => {
  const g = createGame({ roomId: 'TIME-0002', turnLimitHours: 24 });
  g.guestJoined = false;
  assert.equal(startTurnClock(g, 0), null); // no clock until the guest joins
  g.guestJoined = true;
  const t0 = 1_000_000;
  const clock = startTurnClock(g, t0);
  const d = turnDeadline(g, clock);
  assert.deepEqual(d, { deadlineAt: t0 + 24 * HOUR_MS, reminderAt: t0 + 18 * HOUR_MS });
  const expires = t0 + 30 * 24 * HOUR_MS;
  assert.equal(nextAlarmAt(d, expires), t0 + 18 * HOUR_MS);
  assert.equal(dueTimerEvent(d, t0 + 17 * HOUR_MS), null);
  assert.equal(dueTimerEvent(d, t0 + 18 * HOUR_MS), 'remind');
  const after = turnDeadline(g, { ...clock, reminded: true });
  assert.equal(after.reminderAt, null);
  assert.equal(nextAlarmAt(after, expires), t0 + 24 * HOUR_MS);
  assert.equal(dueTimerEvent(after, t0 + 24 * HOUR_MS), 'timeout');
  // A clock from an earlier move doesn't apply to the next one
  assert.equal(turnDeadline({ ...g, seq: g.seq + 1 }, clock), null);
  // No timer: only expiry
  assert.equal(turnDeadline(createGame({ turnLimitHours: 0 }), clock), null);
  assert.equal(nextAlarmAt(null, expires), expires);
  // Shortened hours (local tests)
  assert.equal(turnDeadline(g, clock, 1000).deadlineAt, t0 + 24000);
});

test('replay links: random ids, and the shared copy carries no room code', () => {
  const ids = new Set(Array.from({ length: 200 }, () => newReplayId()));
  assert.equal(ids.size, 200);
  for (const id of ids) assert.equal(REPLAY_ID_RE.test(id), true, id);
  assert.equal(newReplayId(() => new Uint8Array(16).fill(255)), '_____________________w');
  const g = createGame({ roomId: 'RLU5-K2KR' });
  const copy = replayCopy(g);
  assert.equal(JSON.stringify(copy).includes('RLU5-K2KR'), false);
  assert.equal(copy.gameId, g.gameId);
  assert.equal(validateGameState(copy), true);
  assert.equal(g.roomId, 'RLU5-K2KR'); // original untouched
});

test('study: filters cross-lexicon missed bingos and scopes card IDs when lexicon is given', () => {
  // Find a 7-letter Collins-only word not in NWL
  let collinsOnly7 = null;
  for (const w of collins.words) {
    if (w.length === 7 && !nwl.isValidWord(w)) { collinsOnly7 = w; break; }
  }
  assert.ok(collinsOnly7);
  const archive = [{
    myIndex: 0,
    state: { history: [] },
    review: [{ playerIndex: 0, rack: collinsOnly7, best: { word: collinsOnly7, isBingo: true }, played: { isBingo: false } }],
  }];
  const nwlCards = buildCards({ dictionary: nwl, archive, lexicon: 'nwl' });
  assert.equal(nwlCards.some((c) => c.kind === 'anagram' && c.answer === collinsOnly7), false);
  assert.ok(nwlCards.some((c) => c.id === 'valid:nwl:OK' && c.answer === true));
  const collinsCards = buildCards({ dictionary: collins, archive, lexicon: 'collins' });
  assert.ok(collinsCards.some((c) => c.kind === 'anagram' && c.answer === collinsOnly7));
  assert.ok(collinsCards.some((c) => c.id === 'valid:collins:EE' && c.answer === true));
});

test('storage resilience: handles blocked localStorage getter and corrupt JSON shapes', () => {
  assert.deepEqual(loadProgress({ getItem: () => '{"results":null}' }), { results: {} });
  assert.deepEqual(loadProgress({ getItem: () => '{"results":[]}' }), { results: {} });
  assert.equal(starsFor(10, 0), 0);
  const loaded = loadGames((e) => e, { getItem: () => '{"version":1,"games":[]}', setItem() {}, removeItem() {} });
  assert.deepEqual(loaded, {});
  // Blocked globalThis.localStorage getter must not throw
  const origDesc = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', {
    get() { throw new DOMException('Blocked', 'SecurityError'); },
    configurable: true,
  });
  try {
    assert.deepEqual(loadProgress(), { results: {} });
    assert.deepEqual(loadStudy(), { cards: {}, rejected: [] });
    assert.deepEqual(loadGames((e) => e), {});
  } finally {
    if (origDesc) Object.defineProperty(globalThis, 'localStorage', origDesc);
    else delete globalThis.localStorage;
  }
});
