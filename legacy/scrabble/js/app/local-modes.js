// LocalModes methods of ScrabbleApp (mixed in by app.js; `this` is the app).

import { getDictionary } from '../dictionary.js';
import { lexiconOf } from '../lexicons.js';
import { createGame, applyPlay, applySwap, applyPass, applyChallenge, acceptPendingEndGame, serializeForPlayer } from '../game.js';
import { AI_DIFFICULTIES, DEFAULT_TARGET_PER_TURN, chooseAiAction } from '../ai.js';
import { listArchivedGames } from '../archive.js';
import { playerLevel } from '../analysis.js';

export class LocalModes {
  _clearAiTimer() {
    if (this.aiTimer) {
      clearTimeout(this.aiTimer);
      this.aiTimer = null;
    }
    this.hudP1?.classList.remove('ai-thinking');
  }

  _startVsAi({ name, mode = 'auto', difficulty = 'medium', resumeState = null, resumeSeries = null }) {
    this._enterMode('ai', 'ai');
    this.aiDifficulty = AI_DIFFICULTIES[difficulty] ? difficulty : 'medium';
    const aiCfg = AI_DIFFICULTIES[this.aiDifficulty];
    this.matchTarget = null;
    this.matchTargetPromise = this.aiDifficulty === 'matched' ? this._loadPlayerLevel() : null;

    this.myIndex = 0;
    this.myName = name || 'P1';
    this.mode = mode || 'auto';
    this.roomId = null;
    this.roomSeries = resumeSeries || this._emptySeries([this.myName, aiCfg.name]);

    this._setUrlRoom(null);

    const state =
      resumeState ||
      Object.assign(
        createGame({
          roomId: `AI-${this.aiDifficulty.toUpperCase()}`,
          hostName: this.myName,
          guestName: aiCfg.name,
          mode: this.mode,
          lexicon: this.lobbyUI.selectedLexicon,
          blitzMinutes: this.lobbyUI.selectedBlitzMinutes || 0,
        }),
        { guestJoined: true }
      );
    this._commitLocalState(state);
  }

  // The matched AI aims at the player's average points per turn over their last 10 AI games
  async _loadPlayerLevel() {
    try {
      this.matchTarget = playerLevel(await listArchivedGames());
    } catch {
      this.matchTarget = null;
    }
  }

  _startPassPlay({ names, mode = 'auto', resumeState = null, resumeSeries = null }) {
    this._enterMode('passplay', 'passplay');
    const n0 = (names?.[0] || '').trim() || 'Player 1';
    const n1 = (names?.[1] || '').trim() || 'Player 2';
    this.myName = n0;
    this.mode = mode || 'auto';
    this.roomId = null;
    this.roomSeries = resumeSeries || this._emptySeries([n0, n1]);
    this._setUrlRoom(null);

    const state =
      resumeState ||
      Object.assign(
        createGame({
          roomId: 'PASS',
          hostName: n0,
          guestName: n1,
          mode: this.mode,
          lexicon: this.lobbyUI.selectedLexicon,
          blitzMinutes: this.lobbyUI.selectedBlitzMinutes || 0,
        }),
        { guestJoined: true }
      );
    // Whoever's turn it is holds the device; the shield hides their rack until they're ready
    this.myIndex = state.turn;
    this._commitLocalState(state, { forceShield: state.status === 'playing' });
  }

  _updateLocalSeries(state) {
    if (!this.isLocalGame || this.localKind === 'lan-guest' || !state) return;
    if (!this.roomSeries) {
      this.roomSeries = this._emptySeries([state.players[0].name, state.players[1].name]);
    }
    const s = this.roomSeries;
    s.names = [state.players[0].name, state.players[1].name];
    const m = state.lastMove;
    if (m?.type === 'play' && m.score > 0 && m.words?.[0]) {
      if (!s.bestWord || m.score > s.bestWord.score) {
        s.bestWord = { word: m.words[0], score: m.score, playerName: m.playerName };
      }
    }
    if (state.status === 'finished' && !s.countedGameIds.includes(state.gameId)) {
      s.countedGameIds.push(state.gameId);
      s.gamesPlayed += 1;
      const s0 = state.players[0].score;
      const s1 = state.players[1].score;
      if (s0 > s1) s.wins[0] += 1;
      else if (s1 > s0) s.wins[1] += 1;
      else s.draws += 1;
      const topScore = Math.max(s0, s1);
      if (!s.bestGame || topScore > s.bestGame.score) {
        s.bestGame = { score: topScore, playerName: s0 >= s1 ? s.names[0] : s.names[1] };
      }
    }
  }

  /**
   * Commit a new canonical state for a local game (AI, Pass & Play, LAN host).
   */
  _commitLocalState(nextState, { forceShield = false } = {}) {
    const prevTurn = this.canonicalState?.turn;
    this.canonicalState = nextState;
    this.rematchRequested = false;
    this._updateLocalSeries(nextState);

    if (this.localKind === 'passplay') {
      const handOver =
        nextState.status === 'playing' && (forceShield || (prevTurn !== undefined && nextState.turn !== prevTurn));
      this.myIndex = nextState.status === 'playing' ? nextState.turn : this.myIndex;
      if (handOver) this._showPassShield(nextState);
    }

    this.view = serializeForPlayer(nextState, this.myIndex);
    this._saveMatch();
    this._showGameScreen();
    this._renderView(this.view);
    this._syncLocalBlitzClock();

    if (this.localKind === 'ai') this._maybeScheduleAiTurn();
    if (this.localKind === 'lan-host') this._sendLanView();
  }

  _maybeScheduleAiTurn() {
    this._clearAiTimer();
    if (!this.isAiGame || !this.canonicalState) return;
    if (this.canonicalState.status !== 'playing' || this.canonicalState.turn !== 1) return;
    this.hudP1?.classList.add('ai-thinking');
    this.aiTimer = setTimeout(() => {
      this.aiTimer = null;
      this._runAiTurn();
    }, 400);
  }

  async _runAiTurn() {
    if (!this.isAiGame || !this.canonicalState) {
      this.hudP1?.classList.remove('ai-thinking');
      return;
    }
    const state = this.canonicalState;
    if (state.status !== 'playing' || state.turn !== 1) {
      this.hudP1?.classList.remove('ai-thinking');
      return;
    }

    try {
      let dict;
      try {
        dict = await getDictionary(lexiconOf(state));
      } catch {
        this.showToast('Dictionary error');
        return;
      }

      // Re-check after async dictionary load in case user left the game
      if (!this.isAiGame || this.canonicalState !== state) return;

      // Challenge-mode adjudication when player went out or played an invalid word
      if (state.pendingEndGame) {
        const invalid = (state.lastMove?.words || []).filter((w) => !dict.isValidWord(w));
        const res =
          invalid.length > 0
            ? applyChallenge(state, 1, dict)
            : acceptPendingEndGame(state, 1);
        if (res?.ok) {
          if (invalid.length > 0) this.showToast(`AI challenged: ${invalid.join(', ')}`);
          this._commitLocalState(res.state);
        }
        return;
      }

      if (state.mode === 'challenge' && state.lastMove?.challengeable && state.lastMove.type === 'play') {
        const invalid = (state.lastMove.words || []).filter((w) => !dict.isValidWord(w));
        if (invalid.length > 0) {
          const chalRes = applyChallenge(state, 1, dict);
          if (chalRes?.ok) {
            this.showToast(`AI challenged: ${invalid.join(', ')}`);
            this._commitLocalState(chalRes.state);
            return;
          }
        }
      }

      if (this.aiDifficulty === 'matched' && this.matchTargetPromise) {
        await this.matchTargetPromise;
        if (!this.isAiGame || this.canonicalState !== state) return;
      }
      const aiState = this._deductLocalBlitz?.(state, 1) || state;
      const aiName = aiState.players[1]?.name || 'AI';
      const act = chooseAiAction(aiState, 1, dict, this.aiDifficulty, Math.random, {
        targetPerTurn: this.matchTarget ?? DEFAULT_TARGET_PER_TURN,
      });
      let res;
      if (act.type === 'play') {
        res = applyPlay(aiState, 1, act.placements, dict);
      } else if (act.type === 'swap') {
        res = applySwap(aiState, 1, act.tileIds);
        if (res?.ok) this.showToast(`${aiName} swapped ${act.tileIds.length}`);
      } else {
        res = applyPass(aiState, 1);
        if (res?.ok) this.showToast(`${aiName} passed`);
      }

      if (!res?.ok) {
        res = applyPass(aiState, 1);
      }
      if (res?.ok) {
        this._commitLocalState(res.state);
      }
    } finally {
      this.hudP1?.classList.remove('ai-thinking');
    }
  }

  _openPassPlayModal() {
    const stored = this._getCurrentPlayerName();
    if (stored && !this.ppP1Input.value) this.ppP1Input.value = stored;
    this.passplayModal.classList.remove('hidden');
    this.ppP1Input.focus();
  }

  _showPassShield(state) {
    const m = state.lastMove;
    let prev = '';
    if (m?.type === 'play') prev = `${m.playerName} played ${(m.words || []).join(', ')} +${m.score}`;
    else if (m?.type === 'swap') prev = `${m.playerName} swapped ${m.count}`;
    else if (m?.type === 'pass') prev = `${m.playerName} passed`;
    else if (m?.type === 'challenge_success') prev = `${m.playerName} won the challenge`;
    else if (m?.type === 'challenge_fail') prev = `${m.playerName} lost the challenge`;
    this.passShieldPrev.textContent = prev;
    this.passShieldNext.textContent = `Hand to ${state.players[state.turn].name}`;
    this.passShield.classList.remove('hidden');
  }

  _hidePassShield() {
    this.passShield?.classList.add('hidden');
    this._syncLocalBlitzClock?.();
  }
}
