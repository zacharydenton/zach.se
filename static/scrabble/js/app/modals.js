// Modals methods of ScrabbleApp (mixed in by app.js; `this` is the app).

import { MIN_BAG_FOR_SWAP } from '../constants.js';
import { lexiconOf, lexiconLabel } from '../lexicons.js';
import { AI_DIFFICULTIES } from '../ai.js';
import { pointsPerTurn } from '../analysis.js';
import { extractWordsAtCell, fetchDefinition } from '../definitions.js';
import { fetchPushPlayers, fetchGlobalHiscores } from '../cloud-room.js';
import { h } from './util.js';

export class Modals {
  _inspectBoardCell(row, col) {
    if (!this.view?.board) return;
    const words = extractWordsAtCell(this.view.board, row, col);
    if (words.length === 0) return;

    this.defWordTabs.innerHTML = '';
    const selectWord = (idx) => {
      const chosen = words[idx];
      this.boardUI.setInspectedCells(chosen.cells);
      [...this.defWordTabs.children].forEach((b, i) => b.classList.toggle('active', i === idx));
      this._loadDefinitionIntoSheet(chosen.word);
    };

    words.forEach((w, idx) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'def-tab' + (idx === 0 ? ' active' : '');
      btn.textContent = w.word;
      btn.addEventListener('click', () => selectWord(idx));
      this.defWordTabs.appendChild(btn);
    });

    this.defOpenedAt = performance.now();
    this.defModal.classList.remove('hidden');
    selectWord(0);
  }

  async _loadDefinitionIntoSheet(word) {
    const reqId = ++this.defRequestId;
    this.defBody.innerHTML = '<span class="def-muted">…</span>';

    const res = await fetchDefinition(word);
    if (reqId !== this.defRequestId) return;

    this.defBody.innerHTML = '';
    if (!res || res.meanings.length === 0) {
      const dict = this._dictionary();
      const valid = dict.isLoaded() && dict.isValidWord(word);
      this.defBody.replaceChildren(h('span', 'def-muted',
        valid ? `Valid ${lexiconLabel(lexiconOf(this.view))} word · no definition found.` : 'No definition found.'));
      return;
    }

    if (res.phonetic) {
      const ph = document.createElement('div');
      ph.className = 'def-phonetic';
      ph.textContent = res.phonetic;
      this.defBody.appendChild(ph);
    }

    for (const m of res.meanings) {
      const block = document.createElement('div');
      if (m.pos) {
        const pos = document.createElement('div');
        pos.className = 'def-pos';
        pos.textContent = m.pos;
        block.appendChild(pos);
      }
      const ul = document.createElement('ol');
      ul.className = 'def-list';
      for (const d of m.defs) {
        const li = document.createElement('li');
        li.textContent = d;
        ul.appendChild(li);
      }
      block.appendChild(ul);
      this.defBody.appendChild(block);
    }
  }

  _closeDefModal() {
    this.defModal.classList.add('hidden');
    this.boardUI.setInspectedCells([]);
  }

  _openBlankModal(callbacks) {
    this.blankCallbacks = callbacks;
    this.blankReturnBtn.classList.toggle('hidden', !callbacks?.canReturn);
    this.blankModal.classList.remove('hidden');
  }

  _closeBlankModal() {
    this.blankModal.classList.add('hidden');
    this.blankCallbacks = null;
  }

  _openSwapModal() {
    if (!this._isMyTurn() || this.view.bagCount < MIN_BAG_FOR_SWAP) return;
    this.boardUI.clearPending();
    this.swapPickedIds.clear();
    this.swapRackEl.innerHTML = '';

    for (const tile of this.view.myRack) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'swap-tile-btn';
      btn.append(tile.isBlank ? '?' : tile.letter);
      if (!tile.isBlank) btn.append(h('span', 'rack-pts', tile.points));
      btn.addEventListener('click', () => {
        if (this.swapPickedIds.has(tile.id)) {
          this.swapPickedIds.delete(tile.id);
          btn.classList.remove('picked');
        } else {
          this.swapPickedIds.add(tile.id);
          btn.classList.add('picked');
        }
        const n = this.swapPickedIds.size;
        this.swapConfirmBtn.disabled = n === 0;
        this.swapCountBadge.textContent = n > 0 ? String(n) : '';
      });
      this.swapRackEl.appendChild(btn);
    }

    this.swapConfirmBtn.disabled = true;
    this.swapCountBadge.textContent = '';
    this.swapModal.classList.remove('hidden');
  }

  _submitSwap() {
    const ids = [...this.swapPickedIds];
    if (ids.length === 0) return;
    this.swapModal.classList.add('hidden');
    this._applyLocalAction('ACTION_SWAP', { tileIds: ids });
  }

  _openMenuModal() {
    if (!this.view) return;
    const localLabels = {
      passplay: 'Pass & Play',
      'lan-host': 'LAN',
      'lan-guest': 'LAN',
      puzzle: this.puzzle?.number ? `Daily #${this.puzzle.number}` : 'Daily puzzle',
    };
    this.infoRoomCode.textContent = this.isAiGame
      ? (AI_DIFFICULTIES[this.aiDifficulty]?.name || 'AI')
      : (localLabels[this.localKind] || this.roomId || '----');
    this.infoBagCount.querySelector('.row-note').textContent = `${this.view.bagCount} in the bag`;
    this.infoLexicon.textContent = lexiconLabel(lexiconOf(this.view));
    this._renderSoundIcon();
    this._renderNotifyButton();

    const myTurn = this._isMyTurn();
    this.menuSwapBtn.disabled = !myTurn || this.view.bagCount < MIN_BAG_FOR_SWAP;
    this.menuPassBtn.disabled = !myTurn;

    this._renderSeriesUi();

    this.historyList.innerHTML = '';
    const reversed = (this.view.history || []).slice().reverse();
    for (const entry of reversed) {
      const row = document.createElement('div');
      row.className = 'history-item';
      if (entry.type === 'play') {
        row.append(
          h('span', '', `${entry.playerName} · `, h('span', 'history-words', (entry.words || []).join(' '))),
          h('span', 'history-pts', `+${entry.score}`)
        );
      } else if (entry.type === 'swap') {
        row.append(h('span', '', entry.playerName), h('span', 'history-pts', `⇄ ${entry.count}`));
      } else if (entry.type === 'pass') {
        row.append(h('span', '', entry.playerName), h('span', 'history-pts', '⏭'));
      } else if (entry.type === 'challenge_success') {
        row.append(
          h('span', '', `${entry.playerName} · ${(entry.invalidWords || []).join(' ')}`),
          h('span', 'history-pts', '×')
        );
      } else if (entry.type === 'challenge_fail') {
        row.append(h('span', '', entry.playerName), h('span', 'history-pts', '!×'));
      }
      this.historyList.appendChild(row);
    }

    this.menuModal.classList.remove('hidden');
  }

  _showGameOverModal(view) {
    const summary = view.endSummary;
    if (!summary) return;

    this.gameoverScores.innerHTML = '';
    for (let i = 0; i < 2; i++) {
      const p = view.players[i];
      const row = document.createElement('div');
      row.className = 'gameover-row' + (summary.winnerIndex === i ? ' winner' : '');
      const scoreEl = h('strong', '', p.score);
      scoreEl.style.cssText = 'font-size:22px;font-variant-numeric:tabular-nums';
      row.append(h('span', '', h('strong', '', p.name)), scoreEl);
      this.gameoverScores.appendChild(row);
    }

    if (summary.reason === 'timeout' && (summary.timedOutIndex === 0 || summary.timedOutIndex === 1)) {
      const who = summary.timedOutIndex === view.myIndex && !this.isLocalGame ? 'You' : view.players[summary.timedOutIndex].name;
      this.gameoverScores.appendChild(h('div', 'gameover-level', `${who} ran out of time`));
    }

    if (this.isAiGame && this.aiDifficulty === 'matched') {
      const rate = pointsPerTurn(view.history, view.myIndex);
      if (rate !== null) {
        const avg = this.matchTarget;
        this.gameoverScores.appendChild(h('div', 'gameover-level',
          `You: ${rate.toFixed(1)} pts/turn this game` + (avg ? ` · ${avg.toFixed(1)} average` : '')));
      }
    }

    this._renderSeriesUi();
    this.rematchBtn.disabled = this.rematchRequested;
    this.gameoverModal.classList.remove('hidden');
  }

  _renderSeriesUi() {
    const s = this.roomSeries;
    const hasStats = Boolean(s && (s.gamesPlayed > 0 || s.bestWord));

    if (this.menuSeriesStrip) {
      if (!hasStats) {
        this.menuSeriesStrip.classList.add('hidden');
      } else {
        const n0 = this.view?.players?.[0]?.name || s.names?.[0] || 'P1';
        const n1 = this.view?.players?.[1]?.name || s.names?.[1] || 'P2';
        const recText =
          s.gamesPlayed > 0
            ? `${n0} ${s.wins[0]} – ${s.wins[1]} ${n1}${s.draws ? ` (${s.draws}T)` : ''}`
            : 'Room best';
        const best = h('span', 'series-best');
        if (s.bestWord) best.append('Best: ', h('strong', '', s.bestWord.word), ` +${s.bestWord.score}`);
        else if (s.bestGame) best.append('High: ', h('strong', '', s.bestGame.score));
        this.menuSeriesStrip.replaceChildren(h('span', 'series-record', recText), best);
        this.menuSeriesStrip.classList.remove('hidden');
      }
    }

    if (this.gameoverSeries) {
      if (!s || s.gamesPlayed <= 0) {
        this.gameoverSeries.classList.add('hidden');
      } else {
        const n0 = this.view?.players?.[0]?.name || s.names?.[0] || 'P1';
        const n1 = this.view?.players?.[1]?.name || s.names?.[1] || 'P2';
        this.gameoverSeries.textContent =
          `Series · ${n0} ${s.wins[0]} – ${s.wins[1]} ${n1}${s.draws ? ` (${s.draws} tied)` : ''}`;
        this.gameoverSeries.classList.remove('hidden');
      }
    }
  }

  async _openHiscoresModal() {
    this.hiscoresBody.innerHTML = '<span class="def-muted">…</span>';
    this.hiscoresModal.classList.remove('hidden');
    try {
      const [scores, pushPlayers] = await Promise.all([
        fetchGlobalHiscores(),
        fetchPushPlayers().catch(() => []),
      ]);
      this.hiscoresData = scores;
      this.pushPlayers = pushPlayers;
      if (
        this.hiscoresTab === 'players' &&
        (this.hiscoresData.players?.length || 0) === 0 &&
        (this.hiscoresData.topWords?.length || 0) > 0
      ) {
        this.hiscoresTab = 'words';
        for (const b of this.hiscoresTabs) {
          const active = b.dataset.tab === 'words';
          b.classList.toggle('active', active);
          b.setAttribute('aria-selected', String(active));
        }
      }
      this._renderHiscoresBody();
    } catch {
      this.hiscoresBody.innerHTML = '<span class="def-muted">Unable to load scores.</span>';
    }
  }

  _renderHiscoresBody() {
    const data = this.hiscoresData;
    if (!data) return;

    this.hiscoresBody.innerHTML = '';
    const tab = this.hiscoresTab;

    if (tab === 'players') {
      const list = data.players || [];
      if (list.length === 0) {
        this.hiscoresBody.innerHTML = '<span class="def-muted">No completed matches yet.</span>';
        return;
      }
      const reachable = new Set((this.pushPlayers || []).map((n) => n.toLowerCase()));
      const myLower = this._getCurrentPlayerName().toLowerCase();

      list.forEach((p, idx) => {
        const row = document.createElement('div');
        row.className = 'hiscore-row' + (idx < 3 ? ' top-rank' : '');
        const record = `${p.wins}W–${p.losses}L${p.draws ? `–${p.draws}T` : ''}`;
        const canPing = reachable.has(p.name.toLowerCase()) && p.name.toLowerCase() !== myLower;

        const right = h('div', 'hiscore-right', h('span', 'hiscore-val', record));
        row.append(
          h('span', 'hiscore-rank', idx + 1),
          h('div', 'hiscore-main', h('span', 'hiscore-title', p.name), h('span', 'hiscore-sub', `Best ${p.bestScore} · Avg ${p.avgScore}`)),
          right
        );

        if (canPing) {
          const pingBtn = document.createElement('button');
          pingBtn.type = 'button';
          pingBtn.className = 'hiscore-ping-btn';
          pingBtn.setAttribute('aria-label', `Ping ${p.name} for a new game`);
          pingBtn.title = `Ping ${p.name} for a new game`;
          pingBtn.innerHTML =
            '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 2 11 13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/></svg>';
          pingBtn.addEventListener('click', () => this._startGameAndPingPlayer(p.name));
          right.appendChild(pingBtn);
        }

        this.hiscoresBody.appendChild(row);
      });
      return;
    }

    if (tab === 'words') {
      const list = data.topWords || [];
      if (list.length === 0) {
        this.hiscoresBody.innerHTML = '<span class="def-muted">No words scored yet.</span>';
        return;
      }
      list.forEach((w, idx) => {
        const row = document.createElement('div');
        row.className = 'hiscore-row' + (idx < 3 ? ' top-rank' : '');
        row.append(
          h('span', 'hiscore-rank', idx + 1),
          h('div', 'hiscore-main', h('span', 'hiscore-title', w.word, h('span', 'lex-tag', lexiconLabel(w.lexicon))), h('span', 'hiscore-sub', w.playerName)),
          h('span', 'hiscore-val', `+${w.score}`)
        );
        this.hiscoresBody.appendChild(row);
      });
      return;
    }

    const list = data.topGames || [];
    if (list.length === 0) {
      this.hiscoresBody.innerHTML = '<span class="def-muted">No completed games yet.</span>';
      return;
    }
    list.forEach((g, idx) => {
      const row = document.createElement('div');
      row.className = 'hiscore-row' + (idx < 3 ? ' top-rank' : '');
      row.append(
        h('span', 'hiscore-rank', idx + 1),
        h('div', 'hiscore-main', h('span', 'hiscore-title', g.playerName, h('span', 'lex-tag', lexiconLabel(g.lexicon))), h('span', 'hiscore-sub', `vs ${g.opponentName} (${g.opponentScore})`)),
        h('span', 'hiscore-val', g.score)
      );
      this.hiscoresBody.appendChild(row);
    });
  }
}
