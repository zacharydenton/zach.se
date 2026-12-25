// Daily puzzle mode (mixed into ScrabbleApp): one position, one rack, find the best play. Fully offline.

import {
  localDateKey,
  puzzleNumber,
  findPuzzle,
  boardFromString,
  rackFromString,
  placementsForMove,
  scorePuzzleMove,
  starsFor,
  starString,
  shareText,
  loadProgress,
  recordAttempt,
  markRevealed,
  streak,
} from '../puzzle.js';
import { getPreferredLexicon } from '../lexicons.js';
import { createMiniBoard } from '../mini-board.js';
import { h, copyText } from './util.js';

let puzzleData = null;

async function loadPuzzles() {
  if (!puzzleData) {
    const res = await fetch('data/puzzles.json');
    if (!res.ok) throw new Error(`Puzzles unavailable (${res.status})`);
    puzzleData = await res.json();
  }
  return puzzleData;
}

export class PuzzleMode {
  async _renderDailyCard() {
    if (!this.dailyBtn) return;
    try {
      const data = await loadPuzzles();
      const today = localDateKey();
      const puzzle = findPuzzle(data, today);
      if (!puzzle) {
        this.dailyBtn.classList.add('hidden');
        return;
      }
      const progress = loadProgress();
      const result = progress.results[today];
      const s = streak(progress, today);
      // A dot until today's puzzle is played; the details go in the tooltip
      this.dailySub.classList.toggle('dot', !result?.best);
      this.dailyBtn.title = `Daily #${puzzleNumber(data, today)} · ` + (result?.best
        ? `${starString(starsFor(result.best, puzzle.best))} ${result.best}/${puzzle.best}${s > 1 ? ` · ${s}-day streak` : ''}`
        : s > 0 ? `${s}-day streak · keep it going` : `Best play is ${puzzle.best}+ pts`);
      this.dailyBtn.classList.remove('hidden');
    } catch {
      this.dailyBtn.classList.add('hidden');
    }
  }

  async _openDaily() {
    const reqId = (this._dailyReqId = (this._dailyReqId || 0) + 1);
    let data;
    try {
      data = await loadPuzzles();
    } catch {
      if (this._dailyReqId !== reqId) return;
      this.showToast('Puzzle unavailable offline until the app has loaded once online');
      return;
    }
    if (this._dailyReqId !== reqId || this.roomId || this.localKind) return;
    const date = localDateKey();
    const puzzle = findPuzzle(data, date);
    if (!puzzle) {
      this.showToast('No puzzle today');
      return;
    }
    this._enterMode('puzzle', 'puzzle');
    this.puzzle = { date, number: puzzleNumber(data, date), data: puzzle, board: boardFromString(puzzle.b) };
    const result = loadProgress().results[date];
    this.view = {
      gameId: `daily-${date}`,
      roomId: 'DAILY',
      mode: 'auto',
      lexicon: getPreferredLexicon(),
      seq: 1,
      board: this.puzzle.board,
      bagCount: puzzle.n,
      turn: 0,
      status: 'playing',
      consecutiveScorelessTurns: 0,
      pendingEndGame: false,
      lastMove: null,
      history: [],
      endSummary: null,
      myIndex: 0,
      myRack: rackFromString(puzzle.r),
      players: [
        { index: 0, name: 'You', score: result?.best || 0, rackCount: 7 },
        { index: 1, name: `Daily #${this.puzzle.number}`, score: puzzle.best, rackCount: 7 },
      ],
      opponentRackCount: 7,
    };
    this._showGameScreen();
    this._renderView(this.view);
    this._dictionary();
    if (result?.revealed || (result?.best || 0) >= puzzle.best) this._showPuzzleResult();
  }

  _submitPuzzle(pending) {
    if (!this.puzzle || loadProgress().results[this.puzzle.date]?.revealed) {
      this._showPuzzleResult();
      return;
    }
    const placements = pending.map((p) => ({ row: p.row, col: p.col, tile: p.tile }));
    const res = scorePuzzleMove(this.puzzle.board, placements, this._dictionary());
    if (!res.ok) {
      this.boardUI?.shakePending();
      this.sound.play('error');
      this.showToast(res.error);
      return;
    }
    const result = recordAttempt(this.puzzle.date, res);
    this.boardUI.clearPending();
    this.view.players[0].score = result.best;
    this.hudP0Score.textContent = String(result.best);
    this.sound.play(res.isBingo ? 'bingo' : 'submit');
    this._showPuzzleResult(res);
  }

  _showPuzzleResult(last = null) {
    const { date, number, data } = this.puzzle;
    const result = loadProgress().results[date] || { best: 0, attempts: 0, revealed: false };
    const stars = starsFor(result.best, data.best);
    const head = h('div', 'puzzle-head',
      h('div', 'puzzle-title', `Daily #${number}`),
      h('div', 'puzzle-score', h('strong', '', result.best), ` / ${data.best}`),
      h('div', 'puzzle-stars', starString(stars)));
    const lines = [];
    if (last) {
      const beat = last.score > data.best;
      lines.push(h('div', 'puzzle-last',
        `${last.words.join(', ')} for ${last.score}`,
        last.score >= data.best ? (beat ? ' · better than our best!' : ' · the best play!') : ''));
    }
    const buttons = [];
    if (!result.revealed && result.best < data.best) {
      buttons.push(this._puzzleButton('Try again', 'btn-primary', () => this.puzzleModal.classList.add('hidden')));
    }
    if (result.best > 0) {
      buttons.push(this._puzzleButton('Share', 'btn-secondary', () => this._sharePuzzle(number, result.best, data.best)));
    }
    if (!result.revealed) {
      buttons.push(this._puzzleButton('Reveal', 'btn-secondary', () => {
        if (result.best < data.best && !confirm('Reveal the answers? This ends today\'s puzzle.')) return;
        markRevealed(date);
        this._showPuzzleResult();
      }));
    }
    buttons.push(this._puzzleButton('Done', 'btn-secondary', () => {
      this.puzzleModal.classList.add('hidden');
      this._leaveRoom(false);
    }));

    const body = [head, ...lines];
    if (result.revealed) body.push(this._renderPuzzleAnswers());
    body.push(h('div', 'modal-icon-row puzzle-actions', ...buttons));
    this.puzzleBody.replaceChildren(...body);
    this.puzzleModal.classList.remove('hidden');
  }

  _puzzleButton(label, cls, onClick) {
    const b = h('button', `btn ${cls}`, label);
    b.type = 'button';
    b.addEventListener('click', onClick);
    return b;
  }

  _renderPuzzleAnswers() {
    const { board, data } = this.puzzle;
    const wrap = h('div', 'puzzle-answers');
    const boardWrap = h('div', 'review-board');
    const mini = createMiniBoard(boardWrap);
    const list = h('div', 'review-list');
    const show = (i) => {
      mini.render(board, [{ placements: placementsForMove(board, data.top[i]), className: 'mb-best' }]);
      list.querySelectorAll('.review-row').forEach((el, j) => el.classList.toggle('selected', i === j));
    };
    data.top.forEach((m, i) => {
      const row = h('button', 'review-row puzzle-answer',
        h('span', 'review-played', m.w.toUpperCase()),
        h('span', 'review-lost', m.s));
      row.type = 'button';
      row.addEventListener('click', () => show(i));
      list.append(row);
    });
    wrap.append(boardWrap, list);
    if (Array.isArray(data.top) && data.top.length > 0) show(0);
    return wrap;
  }

  async _sharePuzzle(number, score, best) {
    const text = shareText(number, score, best);
    const url = 'https://zach.se/scrabble/';
    try {
      if (navigator.share) {
        await navigator.share({ text, url });
        return;
      }
    } catch (err) {
      if (err?.name === 'AbortError') return;
    }
    if (await copyText(`${text}\n${url}`)) {
      this.showToast('Copied');
    } else {
      this.showToast(text);
    }
  }
}
