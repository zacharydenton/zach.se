// Tests for the review / replay / study foundations and later feature phases.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { Dictionary, gunzipToString, decodeFrontCoded } from '../../static/scrabble/js/dictionary.js';
import { createGame, serializeForPlayer, applyPass, applySwap } from '../../static/scrabble/js/game.js';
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

test('analysis: challenged-off plays are removed when rebuilding boards', () => {
  let s = Object.assign(createGame({ roomId: 'ABCD-EFGH', mode: 'challenge' }), { guestJoined: true });
  const rack = s.players[s.turn].rack;
  const t0 = rack.find((t) => !t.isBlank), t1 = rack.find((t) => !t.isBlank && t !== t0);
  const phony = applyAction(s, { type: 'PLAY', playerIndex: s.turn, placements: [
    { row: 7, col: 7, tileId: t0.id }, { row: 7, col: 8, tileId: t1.id },
  ] }, { dictionary: collins });
  assert.ok(phony.ok, phony.error);
  s = phony.state;
  const ch = applyAction(s, { type: 'CHALLENGE', playerIndex: s.turn }, { dictionary: collins });
  assert.ok(ch.ok);
  if (ch.state.history.at(-1).type === 'challenge_success') {
    assert.equal(boardsFromHistory(ch.state.history).final.flat().filter(Boolean).length, 0);
  } else {
    assert.equal(boardsFromHistory(ch.state.history).final.flat().filter(Boolean).length, 2);
  }
});

test('review: best plays are at least as good as played moves; summary adds up', () => {
  const turns = reviewGame(final.history, collins, { timeBudgetMs: 2000 });
  const reviewed = final.history.filter((h) => ['play', 'swap', 'pass'].includes(h.type)).length;
  assert.equal(turns.length, reviewed);
  for (const t of turns) {
    if (t.played && t.best) assert.ok(t.best.score >= t.played.score, `${t.best.word} ${t.best.score} vs ${t.played.score}`);
    if (t.best) assert.equal(t.best.placements.length > 0, true);
  }
  // Hard AI played the best move every turn it played
  const s = summarizeReview(turns, 0);
  assert.ok(s.efficiency >= 95, `efficiency ${s.efficiency}`);
  assert.ok(s.played <= s.best);
  assert.equal(rackFromLetters('AB_').filter((t) => t.isBlank).length, 1);
});
