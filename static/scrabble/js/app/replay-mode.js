// Replay viewer (mixed into ScrabbleApp): step through a finished game move by move.
// Local games replay from the on-device archive; online games can be shared as #replay=REPLAYID
// (a random id from the server: the link never contains the room code).

import { boardsFromHistory, isReviewable } from '../analysis.js';
import { getArchivedGame } from '../archive.js';
import { fetchArchivedGame, fetchReplay, createReplayLink } from '../cloud-room.js';
import { buildReplayUrl, getReplayFromLocation } from '../room-code.js';
import { validateGameState, validatePlayerView } from '../state-schema.js';
import { createMiniBoard } from '../mini-board.js';
import { h, copyText } from './util.js';

const AUTOPLAY_MS = 1400;

/** Scores after each history entry (index k = after k entries), including the final adjustments. */
export function runningScores(state) {
  const scores = [[0, 0]];
  const lastPlay = [null, null];
  for (const e of state.history) {
    const cur = scores.at(-1).slice();
    if (e.type === 'play') {
      cur[e.playerIndex] += e.score || 0;
      lastPlay[e.playerIndex] = e.score || 0;
    } else if (e.type === 'challenge_success' && (e.targetIndex === 0 || e.targetIndex === 1)) {
      cur[e.targetIndex] -= lastPlay[e.targetIndex] || 0;
    }
    scores.push(cur);
  }
  if (state.endSummary?.finalScores) scores[scores.length - 1] = state.endSummary.finalScores.slice();
  return scores;
}

export class ReplayMode {
  async _openReplay({ gameId, roomId = null, replayId = null, state = null } = {}) {
    const reqId = (this._replayReqId = (this._replayReqId || 0) + 1);
    if (this.replay?.timer) {
      clearInterval(this.replay.timer);
      this.replay.timer = null;
    }
    if (!state && gameId) {
      const cached = Array.isArray(this._archivedGamesCache)
        ? this._archivedGamesCache.find((e) => e?.gameId === gameId)?.state
        : null;
      state = cached || (await getArchivedGame(gameId).catch(() => null))?.state || null;
    }
    if (this._replayReqId !== reqId) return false;
    let openedLoadingSheet = false;
    if (!state && (replayId || (roomId && gameId))) {
      if (!navigator.onLine) {
        this.showToast('Connect to load this replay');
        return false;
      }
      // Show the replay modal immediately with a loading indicator while fetching from the server
      this.replayScores.replaceChildren();
      this.replayCaption.replaceChildren(h('span', 'spinner'), ' Loading replay…');
      this.replayShareBtn.classList.add('hidden');
      this.replayModal.classList.remove('hidden');
      openedLoadingSheet = true;
      const fetched = replayId ? await fetchReplay(replayId) : await fetchArchivedGame(roomId, gameId);
      if (this._replayReqId !== reqId) return false;
      if (fetched && validateGameState(fetched) && fetched.status === 'finished') state = fetched;
    }
    if (!state || (!validateGameState(state) && !validatePlayerView(state)) || state.status !== 'finished') {
      if (openedLoadingSheet) this.replayModal.classList.add('hidden');
      this.showToast('Replay not found');
      return false;
    }
    if (!isReviewable(state.history)) {
      if (openedLoadingSheet) this.replayModal.classList.add('hidden');
      this.showToast('Replay not available for this game');
      return false;
    }
    const { before, final } = boardsFromHistory(state.history);
    this.replay = {
      state,
      roomId, // only online rooms can be shared (the server keeps their finished games)
      replayId, // set when opened from a shared link: share that same link again
      boards: [...before, final],
      scores: runningScores(state),
      step: state.history.length,
      timer: null,
    };
    if (!this.replayBoard) {
      this.replayBoard = createMiniBoard(this.replayBoardWrap);
      this.replayControls.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-step]');
        if (btn) this._replayControl(btn.dataset.step);
      });
    }
    this.replayShareBtn.classList.toggle('hidden', !this.replay.roomId && !this.replay.replayId);
    // Remember where replay was opened from (game-over or past-games) so closing goes back cleanly
    this.backToGameover = !this.gameoverModal.classList.contains('hidden') ||
      (!this.reviewModal.classList.contains('hidden') && Boolean(this.backToGameover));
    this.backToHistory = Boolean(this.historyModal && !this.historyModal.classList.contains('hidden')) ||
      (!this.reviewModal.classList.contains('hidden') && Boolean(this.backToHistory));
    this.gameoverModal.classList.add('hidden');
    this.historyModal?.classList.add('hidden');
    this.reviewModal.classList.add('hidden');
    this.replayModal.classList.remove('hidden');
    this._replayGo(0);
    this._replayControl('play');
    return true;
  }

  _closeReplay() {
    this._replayReqId = (this._replayReqId || 0) + 1;
    if (this.replay?.timer) clearInterval(this.replay.timer);
    this.replay = null;
    this.replayModal.classList.add('hidden');
    if (getReplayFromLocation()) history.replaceState(null, '', window.location.pathname + window.location.search);
    this._returnToGameover();
  }

  _replayControl(action) {
    const r = this.replay;
    if (!r) return;
    const n = r.state.history.length;
    if (action !== 'play' && r.timer) {
      clearInterval(r.timer);
      r.timer = null;
    }
    if (action === 'first') this._replayGo(0);
    else if (action === 'prev') this._replayGo(r.step - 1);
    else if (action === 'next') this._replayGo(r.step + 1);
    else if (action === 'last') this._replayGo(n);
    else if (action === 'play') {
      if (r.timer) {
        clearInterval(r.timer);
        r.timer = null;
      } else {
        if (r.step >= n) this._replayGo(0);
        r.timer = setInterval(() => {
          if (!this.replay || this.replay !== r || this.replay.step >= n) {
            clearInterval(r.timer);
            r.timer = null;
            this._renderReplayControls();
            return;
          }
          this._replayGo(this.replay.step + 1);
          if (this.replay === r && r.step >= n) {
            clearInterval(r.timer);
            r.timer = null;
            this._renderReplayControls();
          }
        }, AUTOPLAY_MS);
      }
    }
    this._renderReplayControls();
  }

  _replayGo(step) {
    const r = this.replay;
    const n = r.state.history.length;
    r.step = Math.max(0, Math.min(n, step));
    const entry = r.step > 0 ? r.state.history[r.step - 1] : null;
    const overlays = entry?.type === 'play' ? [{ placements: entry.placements, className: 'mb-played' }] : [];
    this.replayBoard.render(entry?.type === 'play' ? r.boards[r.step - 1] : r.boards[r.step], overlays);

    const [s0, s1] = r.scores[r.step];
    const names = r.state.players.map((p) => p.name);
    this.replayScores.replaceChildren(
      h('span', 'replay-player' + (entry?.playerIndex === 0 ? ' active' : ''), names[0], h('strong', '', s0)),
      h('span', 'replay-player' + (entry?.playerIndex === 1 ? ' active' : ''), h('strong', '', s1), names[1]));
    this.replayCaption.textContent = entry
      ? `${r.step}/${n} · ${entry.playerName}: ${this._describeEntry(entry)}`
      : `Start · ${n} moves`;
    if (r.step === n && r.state.endSummary) {
      const w = r.state.endSummary.winnerIndex;
      this.replayCaption.textContent += w === null ? ' · draw' : ` · ${names[w]} wins`;
    }
    this._renderReplayControls();
  }

  _describeEntry(e) {
    switch (e.type) {
      case 'play': return `${(e.words || []).join(', ')} +${e.score}${e.isBingo ? ' bingo' : ''}`;
      case 'swap': return `swapped ${e.count}`;
      case 'pass': return 'passed';
      case 'challenge_success': return `challenged off ${(e.invalidWords || []).join(', ')}`;
      case 'challenge_fail': return 'challenge failed';
      default: return e.type;
    }
  }

  _renderReplayControls() {
    const r = this.replay;
    if (!r) return;
    const playBtn = this.replayControls.querySelector('[data-step="play"]');
    playBtn.innerHTML = r.timer
      ? '<svg viewBox="0 0 24 24" width="17" height="17" fill="currentColor" aria-hidden="true"><rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/></svg>'
      : '<svg viewBox="0 0 24 24" width="17" height="17" fill="currentColor" aria-hidden="true"><polygon points="6 4 20 12 6 20 6 4"/></svg>';
    playBtn.setAttribute('aria-label', r.timer ? 'Pause' : 'Play');
  }

  async _shareReplay() {
    const r = this.replay;
    if ((!r?.roomId && !r?.replayId) || this._shareReplayBusy) return;
    if (!r.replayId) {
      if (!navigator.onLine) {
        this.showToast('Connect to share this replay');
        return;
      }
      this._shareReplayBusy = true;
      this.replayShareBtn?.classList.add('btn-busy');
      try {
        r.replayId = await createReplayLink(r.roomId, r.state.gameId);
      } finally {
        this._shareReplayBusy = false;
        this.replayShareBtn?.classList.remove('btn-busy');
      }
      if (this.replay !== r) return;
      if (!r.replayId) {
        this.showToast('Could not make a replay link');
        return;
      }
    }
    if (this.replay !== r) return;
    const url = buildReplayUrl(r.replayId);
    const [a, b] = r.state.players;
    const text = `Scrabble replay: ${a.name} ${a.score} – ${b.score} ${b.name}`;
    try {
      if (navigator.share) {
        await navigator.share({ text, url });
        return;
      }
    } catch (err) {
      if (err?.name === 'AbortError') return;
    }
    if (await copyText(url)) {
      this.showToast('Replay link copied');
    } else {
      this.showToast('Could not copy link');
    }
  }
}
