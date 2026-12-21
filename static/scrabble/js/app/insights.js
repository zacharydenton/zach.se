// Tile tracker, hints and post-game review (mixed into ScrabbleApp).

import { unseenTiles, ALPHABET, boardsFromHistory, isReviewable, summarizeReview } from '../analysis.js';
import { findBestMoves, reviewHistory } from '../analysis-client.js';
import { getArchivedGame, updateArchivedGame } from '../archive.js';
import { lexiconOf } from '../lexicons.js';
import { createMiniBoard } from '../mini-board.js';
import { h } from './util.js';

const COLS = 'ABCDEFGHIJKLMNO';

export class Insights {
  // ---------- Tile tracker ----------
  _openTracker() {
    if (!this.view) return;
    const u = unseenTiles(this.view.board, this.view.myRack);
    const grid = h('div', 'tracker-grid');
    for (const ch of ALPHABET) {
      const n = u.counts[ch];
      grid.append(h('div', 'tracker-tile' + (n === 0 ? ' gone' : ''),
        h('span', 'tracker-letter', ch === '_' ? '?' : ch),
        h('span', 'tracker-count', n)));
    }
    const inBag = this.view.bagCount;
    const onRack = this.view.opponentRackCount ?? 0;
    this.trackerBody.replaceChildren(
      h('div', 'tracker-summary',
        h('span', 'tracker-chip', `${u.total} unseen`),
        h('span', 'tracker-chip', `${inBag} in bag · ${onRack} on their rack`),
        h('span', 'tracker-chip', `${u.vowels} vowels · ${u.consonants} consonants`),
        h('span', 'tracker-chip', `${u.blanks} blank${u.blanks === 1 ? '' : 's'} · ${u.counts.S} S`)),
      grid
    );
    this.trackerModal.classList.remove('hidden');
  }

  // ---------- Hints (AI games and Pass & Play only) ----------
  _hintsAllowed() {
    return (this.localKind === 'ai' || this.localKind === 'passplay') && this.view?.status === 'playing';
  }

  _updateHintButton() {
    const show = this._hintsAllowed() && this.view.turn === this.view.myIndex;
    this.hintBtn.classList.toggle('hidden', !show);
  }

  async _useHint() {
    if (!this._hintsAllowed() || this.view.turn !== this.view.myIndex) return;
    const key = `${this.view.gameId}:${this.view.seq}:${this.view.myIndex}`;
    if (this.hintState?.key !== key) {
      this.hintState = { key, step: 0, best: null };
      this.hintBtn.disabled = true;
      try {
        const moves = await findBestMoves(this.view.board, this.view.myRack, lexiconOf(this.view), 1);
        const curKey = this.view ? `${this.view.gameId}:${this.view.seq}:${this.view.myIndex}` : null;
        if (this.hintState?.key !== key || curKey !== key) return;
        this.hintState.best = moves[0] || null;
      } catch {
        if (this.hintState?.key === key) {
          this.showToast('Hint unavailable');
          this.hintState = null;
        }
        return;
      } finally {
        this.hintBtn.disabled = false;
      }
      if (!this.view) return;
      this.hintsUsed.set(this.view.gameId, (this.hintsUsed.get(this.view.gameId) || 0) + 1);
    }
    const { best } = this.hintState;
    if (!best) {
      this.showToast('No plays available: swap or pass');
      return;
    }
    if (this.hintState.step === 0) {
      this.hintState.step = 1;
      this.showToast(`Best play: ${best.score} pts${best.isBingo ? ' (bingo!)' : ''}`);
      return;
    }
    const rows = new Set(best.placements.map((p) => p.row));
    const across = rows.size === 1 && best.placements.length > 1 ? true
      : best.placements.length === 1 ? null : false;
    const p0 = best.placements[0];
    const where = across === false ? `column ${COLS[p0.col]}` : `row ${p0.row + 1}`;
    this.showToast(`Best play: ${best.score} pts · ${where}`);
  }

  // ---------- Post-game review ----------
  async _openReview(gameId = this.view?.gameId) {
    if (!gameId) return;
    let entry = await getArchivedGame(gameId).catch(() => null);
    const state = entry?.state || (this.canonicalState?.gameId === gameId ? this.canonicalState : this.view);
    if (!state || state.gameId !== gameId) return;
    if (!isReviewable(state.history)) {
      this.showToast('Review not available for this game');
      return;
    }
    const myIndex = entry?.myIndex ?? this.view?.myIndex ?? 0;
    this.review = { gameId, state, turns: entry?.review || null, player: myIndex, selected: null, show: 'played' };
    if (!this.reviewBoard) {
      this.reviewBoard = createMiniBoard(this.reviewBoardWrap);
      this.reviewLegend.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-show]');
        if (!btn || !this.review?.turns) return;
        this.review.show = btn.dataset.show;
        this._renderReview();
      });
    }
    this.backToGameover = !this.gameoverModal.classList.contains('hidden');
    this.gameoverModal.classList.add('hidden');
    this.reviewModal.classList.remove('hidden');
    this._renderReviewTabs();

    if (!this.review.turns) {
      this.reviewList.replaceChildren(h('div', 'review-progress', h('div', 'review-progress-bar')));
      this.reviewSummary.replaceChildren(h('span', 'muted', 'Analysing…'));
      this.reviewBoard.render(boardsFromHistory(state.history).final);
      try {
        const turns = await reviewHistory(state.history, lexiconOf(state), (done, total) => {
          const bar = this.reviewList.querySelector('.review-progress-bar');
          if (bar) bar.style.width = `${Math.round((done / total) * 100)}%`;
        });
        if (this.review?.gameId !== gameId) return;
        this.review.turns = turns;
        updateArchivedGame(gameId, { review: turns }).catch(() => {});
      } catch {
        this.reviewSummary.replaceChildren(h('span', 'muted', 'Could not analyse this game'));
        return;
      }
    }
    this._renderReview();
  }

  _closeReview() {
    this.reviewModal.classList.add('hidden');
    this.review = null;
    this._returnToGameover();
  }

  // Review and replay are opened from the game-over sheet; closing them goes back to it
  _returnToGameover() {
    const back = this.backToGameover;
    this.backToGameover = false;
    if (back && !this.gameScreen.classList.contains('hidden') && this.view?.status === 'finished') {
      this.gameoverModal.classList.remove('hidden');
    }
  }

  _renderReviewTabs() {
    const { state, player } = this.review;
    this.reviewTabs.replaceChildren(...state.players.map((p, i) => {
      const btn = h('button', 'seg-btn' + (i === player ? ' active' : ''), p.name);
      btn.type = 'button';
      btn.addEventListener('click', () => {
        this.review.player = i;
        this.review.selected = null;
        this._renderReviewTabs();
        if (this.review.turns) this._renderReview();
      });
      return btn;
    }));
  }

  _renderReview() {
    const { state, turns, player } = this.review;
    const mine = turns.filter((t) => t.playerIndex === player);
    const sum = summarizeReview(turns, player);
    const hints = player === (this.view?.myIndex ?? 0) ? this.hintsUsed.get(state.gameId) || 0 : 0;
    this.reviewSummary.replaceChildren(...[
      h('div', 'review-stat', h('strong', '', `${sum.efficiency}%`), h('span', '', 'efficiency')),
      h('div', 'review-stat', h('strong', '', `${sum.played}/${sum.best}`), h('span', '', 'points / best')),
      h('div', 'review-stat', h('strong', '', `${sum.bingosFound}/${sum.bingosAvailable}`), h('span', '', 'bingos')),
      hints ? h('div', 'review-stat', h('strong', '', hints), h('span', '', hints === 1 ? 'hint' : 'hints')) : null
    ].filter(Boolean));
    const rows = mine.map((t) => {
      const playedText = t.played ? `${t.played.words.join(' ')} ${t.played.score}` : t.type === 'swap' ? 'Swap' : 'Pass';
      const bestText = t.best ? `${t.best.word} ${t.best.score}` : '—';
      const row = h('button', 'review-row' + (t.lost === 0 ? ' perfect' : '') + (this.review.selected === t.index ? ' selected' : ''),
        h('span', 'review-rack', t.rack.replace(/_/g, '?')),
        h('span', 'review-played', playedText, t.played?.isBingo ? h('span', 'review-bingo', '★') : null),
        h('span', 'review-best', t.lost === 0 ? '✓ best' : bestText, t.best?.isBingo && !t.played?.isBingo ? h('span', 'review-bingo missed', '★') : null),
        h('span', 'review-lost', t.lost ? `−${t.lost}` : ''));
      row.type = 'button';
      row.addEventListener('click', () => {
        this.review.selected = t.index;
        this.review.show = t.played ? 'played' : 'best';
        this._renderReview();
      });
      return row;
    });
    this.reviewList.replaceChildren(...(rows.length ? rows : [h('div', 'muted', 'No turns to review')]));

    const sel = turns.find((t) => t.index === this.review.selected);
    const { before, final } = boardsFromHistory(state.history);
    if (sel) {
      const showBest = this.review.show === 'best' && sel.best;
      const move = showBest ? sel.best : sel.played;
      const overlays = move ? [{ placements: move.placements, className: showBest ? 'mb-best' : 'mb-played' }] : [];
      this.reviewBoard.render(before[sel.index], overlays);
      for (const btn of this.reviewLegend.querySelectorAll('[data-show]')) {
        btn.classList.toggle('active', btn.dataset.show === (showBest ? 'best' : 'played'));
        btn.disabled = btn.dataset.show === 'best' ? !sel.best : !sel.played;
      }
      this.reviewLegend.classList.remove('hidden');
    } else {
      this.reviewBoard.render(final);
      this.reviewLegend.classList.add('hidden');
    }
  }
}
