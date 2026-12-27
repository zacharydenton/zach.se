#!/usr/bin/env node
// Generate the Scrabble daily puzzles (the games repo's games/scrabble/public/data/puzzles.json,
// shipped to static/scrabble/ by its sync script). Uses the legacy engine in legacy/.
//
//   node bin/scrabble-puzzles.mjs [--start 2026-12-01] [--days 760] [--threads N]
//
// Each day is fully deterministic: seed "daily:<date>:<attempt>" deals a game, two perfect players
// (highest score, no time budget) play 6-14 turns, and the position is kept when the player to move
// has a best play of 40+ points and at least 3 plays within 25% of it. Only words valid in BOTH
// NWL2023 and Collins are used, so the answer is valid whichever list the player uses.
//
// Output per day: { d: date, b: board (225 chars: '.' empty, A-Z, a-z = blank), r: rack ('_' = blank),
//   n: tiles left in bag, best: score, top: [{ w: word (lowercase = blank), s: score, r, c, d: 'H'|'V' }] }

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const JS = path.join(ROOT, 'legacy/scrabble/js');
const DATA = path.resolve(ROOT, '../games/games/scrabble/public/data'); // shipped by the games repo build

function addDays(iso, n) {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

if (isMainThread) {
  const { values: opts } = parseArgs({
    args: process.argv.slice(2),
    strict: true,
    options: {
      start: { type: 'string', default: '2026-12-01' },
      days: { type: 'string', default: '760' },
      threads: { type: 'string' },
    },
  });
  const start = opts.start;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(start) || addDays(start, 0) !== start) {
    throw new Error(`--start must be a valid YYYY-MM-DD date (got ${start})`);
  }
  const days = Number(opts.days);
  if (!Number.isInteger(days) || days < 1) {
    throw new Error(`--days must be a positive integer (got ${days})`);
  }
  const rawThreads = opts.threads !== undefined ? Number(opts.threads) : (os.availableParallelism?.() || os.cpus().length);
  const threads = Math.max(1, Math.min(days, Number.isFinite(rawThreads) ? Math.floor(rawThreads) : 1));
  const dates = Array.from({ length: days }, (_, i) => addDays(start, i));

  const chunks = Array.from({ length: threads }, (_, t) => dates.filter((_, i) => i % threads === t))
    .filter((c) => c.length > 0);
  const t0 = Date.now();
  let done = 0;
  const activeWorkers = new Set();
  let results;
  try {
    results = await Promise.all(chunks.map((chunk) => new Promise((resolve, reject) => {
      const w = new Worker(fileURLToPath(import.meta.url), { workerData: { dates: chunk } });
      activeWorkers.add(w);
      const out = [];
      w.on('message', (m) => {
        out.push(m);
        done++;
        if (done % 50 === 0) process.stderr.write(`${done}/${days} (${Math.round((Date.now() - t0) / 1000)}s)\n`);
      });
      w.on('error', reject);
      w.on('exit', (code) => {
        activeWorkers.delete(w);
        if (code === 0) resolve(out);
        else reject(new Error(`worker exited ${code}`));
      });
    })));
  } catch (err) {
    for (const w of activeWorkers) w.terminate().catch(() => {});
    throw err;
  }

  const puzzles = results.flat().sort((a, b) => (a.d < b.d ? -1 : a.d > b.d ? 1 : 0));
  const file = path.join(DATA, 'puzzles.json');
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ version: 1, start, puzzles }) + '\n');
  fs.renameSync(tmp, file);
  const bests = puzzles.map((p) => p.best);
  console.log(`${puzzles.length} puzzles ${puzzles[0].d}..${puzzles.at(-1).d} in ${Math.round((Date.now() - t0) / 1000)}s; ` +
    `best ${Math.min(...bests)}-${Math.max(...bests)} pts; ${fs.statSync(file).size} bytes`);
} else {
  const { Dictionary, gunzipToString, decodeFrontCoded } = await import(path.join(JS, 'dictionary.js'));
  const { createGame, applyPlay, applyPass, seededRng } = await import(path.join(JS, 'game.js'));
  const { generateAllLegalMoves } = await import(path.join(JS, 'ai.js'));

  const load = async (f) => decodeFrontCoded(await gunzipToString(new Uint8Array(fs.readFileSync(path.join(DATA, f)))));
  const nwl = await load('words-nwl.gz');
  const collins = await load('words.gz');
  const both = new Dictionary(new Set([...nwl].filter((w) => collins.has(w))));

  const rankMoves = (board, rack) =>
    generateAllLegalMoves(board, rack, both, { timeBudgetMs: Infinity })
      .sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        if (a.usedCount !== b.usedCount) return a.usedCount - b.usedCount;
        if (a.word !== b.word) return a.word < b.word ? -1 : 1;
        const ap = a.placements[0] || { row: 0, col: 0 };
        const bp = b.placements[0] || { row: 0, col: 0 };
        return (ap.row - bp.row) || (ap.col - bp.col);
      });

  const boardString = (board) =>
    board.map((row) => row.map((c) => (c ? (c.isBlank ? c.assignedLetter.toLowerCase() : c.letter) : '.')).join('')).join('');

  // Compact a move as its main word (lowercase where a blank is used), start cell and direction
  function compactMove(board, move) {
    const ps = move.placements;
    const rows = new Set(ps.map((p) => p.row));
    let dir;
    if (ps.length > 1) dir = rows.size === 1 ? 'H' : 'V';
    else {
      const { row, col } = ps[0];
      const horiz = (board[row][col - 1] || board[row][col + 1]) ? 'H' : 'V';
      dir = horiz;
    }
    const [dr, dc] = dir === 'H' ? [0, 1] : [1, 0];
    const placed = new Map(ps.map((p) => [`${p.row},${p.col}`, p]));
    let r = ps[0].row, c = ps[0].col;
    for (const p of ps) if (p.row < r || p.col < c) { r = p.row; c = p.col; }
    while (r - dr >= 0 && c - dc >= 0 && board[r - dr][c - dc]) { r -= dr; c -= dc; }
    let w = '';
    let rr = r, cc = c;
    while (rr < 15 && cc < 15 && (board[rr][cc] || placed.has(`${rr},${cc}`))) {
      const p = placed.get(`${rr},${cc}`);
      if (p) w += p.assignedLetter ? p.assignedLetter.toLowerCase() : move.rackLetter(p.tileId);
      else w += board[rr][cc].isBlank ? board[rr][cc].assignedLetter.toLowerCase() : board[rr][cc].letter;
      rr += dr; cc += dc;
    }
    return { w, s: move.score, r, c, d: dir };
  }

  function puzzleFor(date) {
    for (let attempt = 0; attempt < 50; attempt++) {
      const rng = seededRng(`daily:${date}:${attempt}`);
      let s = Object.assign(createGame({ roomId: 'DAILY', rng, lexicon: 'nwl' }), { guestJoined: true });
      const target = 6 + Math.floor(rng() * 9);
      for (let turn = 0; turn < 24 && s.status === 'playing'; turn++) {
        const rack = s.players[s.turn].rack;
        const moves = rankMoves(s.board, rack);
        const best = moves[0];
        if (turn >= target && best && s.bag.length >= 7) {
          if (best.score >= 40) {
            const letterOf = (id) => rack.find((t) => t.id === id).letter;
            const seen = new Set();
            const distinct = [];
            for (const m of moves) {
              const cm = compactMove(s.board, { ...m, rackLetter: letterOf });
              const key = `${cm.w}:${cm.r}:${cm.c}:${cm.d}`;
              if (seen.has(key)) continue;
              seen.add(key);
              distinct.push(cm);
            }
            const close = distinct.filter((m) => m.s >= best.score * 0.75).length;
            if (close >= 3) {
              return {
                d: date,
                b: boardString(s.board),
                r: rack.map((t) => (t.isBlank ? '_' : t.letter)).join(''),
                n: s.bag.length,
                best: best.score,
                top: distinct.slice(0, 5),
              };
            }
          }
        }
        const res = best ? applyPlay(s, s.turn, best.placements, both) : applyPass(s, s.turn);
        if (!res.ok) throw new Error(`${date}: ${res.error}`);
        s = res.state;
      }
    }
    throw new Error(`No puzzle found for ${date}`);
  }

  for (const date of workerData.dates) parentPort.postMessage(puzzleFor(date));
}
