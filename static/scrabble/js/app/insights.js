// Tile tracker, hints and post-game review (mixed into ScrabbleApp).

import { unseenTiles, ALPHABET, boardsFromHistory, isReviewable, summarizeReview } from '../analysis.js';
import { findBestMoves, reviewHistory } from '../analysis-client.js';
import { getArchivedGame, listArchivedGames, updateArchivedGame } from '../archive.js';
import { lexiconOf, lexiconLabel } from '../lexicons.js';
import { createMiniBoard } from '../mini-board.js';
import { timeAgo } from './games-list.js';
import { h } from './util.js';

const COLS = 'ABCDEFGHIJKLMNO';

function svgIcon(paths, size = 14) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  for (const [k, v] of Object.entries({
    viewBox: '0 0 24 24', width: String(size), height: String(size), fill: 'none', stroke: 'currentColor',
    'stroke-width': '2.1', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true',
  })) svg.setAttribute(k, v);
  for (const [tag, attrs] of paths) {
    const el = document.createElementNS(ns, tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
    svg.appendChild(el);
  }
  return svg;
}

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
    const show = this._hintsAllowed() && this.view.turn === this.view.myIndex && !this.view.pendingEndGame;
    this.hintBtn.classList.toggle('hidden', !show);
  }

  async _useHint() {
    if (!this._hintsAllowed() || this.view.turn !== this.view.myIndex || this.view.pendingEndGame) return;
    const key = `${this.view.gameId}:${this.view.seq}:${this.view.myIndex}`;
    if (this.hintState?.key !== key) {
      this.hintState = { key, step: 0, best: null };
      this.hintBtn.disabled = true;
      const thinkingToast = setTimeout(() => {
        if (this.hintState?.key === key && !this.hintState.best) this.showToast('Finding best move…');
      }, 120);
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
        clearTimeout(thinkingToast);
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

  // ---------- Past games archive (review & replay previous finished games) ----------
  async _renderHistoryLink() {
    if (!this.lobbyHistoryBtn) return;
    try {
      const entries = await listArchivedGames(60);
      this._archivedGamesCache = entries;
      this.lobbyHistoryBtn.classList.toggle('hidden', entries.length === 0);
    } catch {
      this.lobbyHistoryBtn.classList.add('hidden');
    }
  }

  _renderPastGamesList(entries) {
    const reviewable = (entries || []).filter((e) => e?.state && isReviewable(e.state.history));
    if (reviewable.length === 0) {
      this.historyModalList.replaceChildren(h('span', 'def-muted', 'Finish a game to analyse and replay it here.'));
      return;
    }
    const activeRoom = !this.isLocalGame && this.roomId ? this.roomId.toUpperCase() : null;
    // If opened during a rematch in an online room, float earlier games from this room first
    const sorted = activeRoom
      ? [
          ...reviewable.filter((e) => String(e.state.roomId || '').toUpperCase() === activeRoom),
          ...reviewable.filter((e) => String(e.state.roomId || '').toUpperCase() !== activeRoom),
        ]
      : reviewable;
    this.historyModalList.replaceChildren(...sorted.map((entry) => this._pastGameRow(entry, activeRoom)));
  }

  async _openPastGamesModal() {
    if (!this.historyModal || !this.historyModalList) return;
    const reqId = (this._historyModalReqId = (this._historyModalReqId || 0) + 1);
    this.menuModal?.classList.add('hidden');
    this.settingsModal?.classList.add('hidden');
    if (Array.isArray(this._archivedGamesCache)) {
      this._renderPastGamesList(this._archivedGamesCache);
    } else {
      this.historyModalList.replaceChildren(
        ...Array.from({ length: 4 }, () => h('div', 'skeleton-row', h('span', 'skeleton-line w-60'), h('span', 'skeleton-line w-25')))
      );
    }
    this.historyModal.classList.remove('hidden');
    try {
      const entries = await listArchivedGames(60);
      if (this._historyModalReqId !== reqId) return;
      this._archivedGamesCache = entries;
      this._renderPastGamesList(entries);
    } catch {
      if (this._historyModalReqId !== reqId) return;
      if (!Array.isArray(this._archivedGamesCache)) {
        this.historyModalList.replaceChildren(h('span', 'def-muted', 'Could not load past games.'));
      }
    }
  }

  _pastGameRow(entry, activeRoom = null) {
    const s = entry.state;
    const me = entry.myIndex === 1 ? 1 : 0;
    const pMe = s.players?.[me] || { name: 'P1', score: 0 };
    const pOpp = s.players?.[1 - me] || { name: 'P2', score: 0 };
    const isPassPlay = entry.role === 'passplay';
    const title = isPassPlay ? `${s.players[0].name} vs ${s.players[1].name}` : `vs ${pOpp.name}`;
    const score = isPassPlay ? `${s.players[0].score}–${s.players[1].score}` : `${pMe.score}–${pOpp.score}`;
    const w = s.endSummary?.winnerIndex;
    const outcome = w === null || w === undefined
      ? 'Draw'
      : isPassPlay ? `${s.players[w]?.name || 'P1'} won` : (w === me ? 'Won' : 'Lost');
    const eff = Array.isArray(entry.review) && entry.review.length
      ? `${summarizeReview(entry.review, me).efficiency}%`
      : null;
    const sameRoom = activeRoom && String(s.roomId || '').toUpperCase() === activeRoom;
    const subBits = [
      sameRoom ? 'This room' : null,
      score,
      outcome,
      eff,
      entry.finishedAt ? timeAgo(entry.finishedAt) : null,
    ].filter(Boolean);

    const reviewBtn = h(
      'button',
      'past-action-btn primary',
      svgIcon([['path', { d: 'M3 3v18h18' }], ['path', { d: 'm7 15 4-4 3 3 5-6' }]], 14),
      'Review'
    );
    reviewBtn.type = 'button';
    reviewBtn.addEventListener('click', () => this._openReview(entry.gameId, entry));

    const replayBtn = h(
      'button',
      'past-action-btn',
      svgIcon([['polygon', { points: '6 4 20 12 6 20 6 4' }]], 14)
    );
    replayBtn.type = 'button';
    replayBtn.setAttribute('aria-label', `Replay ${title}`);
    replayBtn.title = 'Replay';
    replayBtn.addEventListener('click', () => this._openReplay({
      gameId: entry.gameId,
      roomId: entry.role === 'host' || entry.role === 'guest' ? s.roomId : null,
      state: s,
    }));

    return h(
      'div',
      'past-game-row',
      h(
        'div',
        'hiscore-main',
        h('span', 'hiscore-title', title, h('span', 'lex-tag', lexiconLabel(lexiconOf(s)))),
        h('span', 'hiscore-sub', subBits.join(' · '))
      ),
      h('div', 'past-game-actions', reviewBtn, replayBtn)
    );
  }

  // ---------- Post-game review ----------
  async _openReview(gameId = this.view?.gameId, prefetchedEntry = null, jumpTurnIndex = null) {
    if (!gameId) return;
    const reqId = (this._reviewReqId = (this._reviewReqId || 0) + 1);
    let entry = prefetchedEntry
      || (Array.isArray(this._archivedGamesCache) ? this._archivedGamesCache.find((e) => e?.gameId === gameId) : null)
      || null;
    if (!entry && this.canonicalState?.gameId !== gameId && this.view?.gameId !== gameId) {
      entry = await getArchivedGame(gameId).catch(() => null);
      if (this._reviewReqId !== reqId) return;
    }
    const state = entry?.state || (this.canonicalState?.gameId === gameId ? this.canonicalState : this.view);
    if (!state || state.gameId !== gameId) return;
    if (!isReviewable(state.history)) {
      this.showToast('Review not available for this game');
      return;
    }
    const myIndex = entry?.myIndex ?? this.view?.myIndex ?? 0;
    const hintsUsed = Math.max(entry?.hintsUsed || 0, this.hintsUsed.get(gameId) || 0);
    const boards = boardsFromHistory(state.history);
    const hasJump = Number.isInteger(jumpTurnIndex);
    this.review = {
      reqId,
      gameId,
      state,
      boards,
      turns: entry?.review || null,
      player: myIndex,
      myIndex,
      hintsUsed,
      selected: hasJump ? jumpTurnIndex : null,
      show: hasJump ? 'best' : 'played',
    };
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
    this.backToHistory = Boolean(this.historyModal && !this.historyModal.classList.contains('hidden'));
    this.gameoverModal.classList.add('hidden');
    this.historyModal?.classList.add('hidden');
    this.reviewModal.classList.remove('hidden');
    this._renderReviewTabs();

    if (!this.review.turns) {
      // Check IndexedDB once for a saved review if we opened directly from the active game-over modal
      if (!entry) {
        const stored = await getArchivedGame(gameId).catch(() => null);
        if (this._reviewReqId !== reqId || this.review?.reqId !== reqId) return;
        if (stored?.review?.length) {
          this.review.turns = stored.review;
          this.review.hintsUsed = Math.max(stored.hintsUsed || 0, this.review.hintsUsed);
          this._renderReview();
          return;
        }
      }
      this.reviewList.replaceChildren(
        h('div', 'review-progress', h('div', 'review-progress-bar')),
        ...Array.from({ length: 4 }, () => h('div', 'skeleton-row', h('span', 'skeleton-line w-60'), h('span', 'skeleton-line w-25')))
      );
      this.reviewSummary.replaceChildren(h('span', 'muted', 'Analysing moves…'));
      this.reviewBoard.render(boards.final);
      try {
        const turns = await reviewHistory(state.history, lexiconOf(state), (done, total) => {
          if (this._reviewReqId !== reqId) return;
          const bar = this.reviewList.querySelector('.review-progress-bar');
          if (bar) bar.style.width = `${Math.round((done / total) * 100)}%`;
        });
        if (this._reviewReqId !== reqId || this.review?.reqId !== reqId) return;
        this.review.turns = turns;
        if (Array.isArray(this._archivedGamesCache)) {
          const cached = this._archivedGamesCache.find((e) => e?.gameId === gameId);
          if (cached) cached.review = turns;
        }
        updateArchivedGame(gameId, { review: turns }).catch(() => {});
      } catch {
        if (this._reviewReqId !== reqId) return;
        this.reviewSummary.replaceChildren(h('span', 'muted', 'Could not analyse this game'));
        return;
      }
    }
    this._renderReview();
  }

  _closeReview() {
    this._reviewReqId = (this._reviewReqId || 0) + 1;
    this.reviewModal.classList.add('hidden');
    this.review = null;
    this._returnToGameover();
  }

  // Review and replay are opened from game-over or past-games; closing them goes back to where they came from
  _returnToGameover() {
    const backGameover = this.backToGameover;
    const backHistory = this.backToHistory;
    this.backToGameover = false;
    this.backToHistory = false;
    if (backHistory) {
      this._openPastGamesModal();
      return;
    }
    if (backGameover && !this.gameScreen.classList.contains('hidden') && this.view?.status === 'finished') {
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
    const { state, turns, player, myIndex, hintsUsed } = this.review;
    const mine = turns.filter((t) => t.playerIndex === player);
    const sum = summarizeReview(turns, player);
    const hints = player === myIndex ? hintsUsed || 0 : 0;
    this.reviewSummary.replaceChildren(...[
      h('div', 'review-stat', h('strong', '', `${sum.efficiency}%`), h('span', '', 'efficiency')),
      h('div', 'review-stat', h('strong', '', `${sum.played}/${sum.best}`), h('span', '', 'points / best')),
      h('div', 'review-stat', h('strong', '', `${sum.bingosFound}/${sum.bingosAvailable}`), h('span', '', 'bingos')),
      hints ? h('div', 'review-stat', h('strong', '', hints), h('span', '', hints === 1 ? 'hint' : 'hints')) : null
    ].filter(Boolean));
    const rows = mine.map((t) => {
      const playedText = t.played ? `${t.played.words.join(' ')} ${t.played.score}` : t.type === 'swap' ? 'Swap' : 'Pass';
      const bestText = t.best ? `${t.best.word} ${t.best.score}` : '—';
      const stratBadge = t.strategic
        ? h('span', 'review-strat', `eq: ${t.strategic.word} (${t.strategic.score}${t.strategic.leave >= 0 ? `+${Math.round(t.strategic.leave)}` : Math.round(t.strategic.leave)})`)
        : null;
      const row = h('button', 'review-row' + (t.lost === 0 ? ' perfect' : '') + (this.review.selected === t.index ? ' selected' : ''),
        h('span', 'review-rack', t.rack.replace(/_/g, '?')),
        h('span', 'review-played', playedText, t.played?.isBingo ? h('span', 'review-bingo', '★') : null),
        h('span', 'review-best', t.lost === 0 ? '✓ best' : bestText, t.best?.isBingo && !t.played?.isBingo ? h('span', 'review-bingo missed', '★') : null, stratBadge),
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
    const { before, final } = this.review.boards || boardsFromHistory(state.history);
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
