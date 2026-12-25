// LanMode methods of ScrabbleApp (mixed in by app.js; `this` is the app).

import { createGame, serializeForPlayer } from '../game.js';
import { validatePlayerView } from '../state-schema.js';

export class LanMode {
  _openLan({ name, mode, resumeState = null, resumeSeries = null }) {
    this._enterMode(null, null);
    this._setUrlRoom(null);
    this.lanResume = resumeState ? { state: resumeState, series: resumeSeries } : null;
    this.myName = name || 'P1';
    this.gameScreen.classList.add('hidden');
    this.lobbyUI.show();
    this.lobbyUI.showLanSetup();
    this.lanLobby.open({ role: 'host', name: this.myName, mode: mode || 'auto', hostOnly: Boolean(resumeState) });
  }

  _closeLan() {
    this.lanLobby?.close();
    if (this.lanSession) {
      const s = this.lanSession;
      this.lanSession = null;
      s.onMessage = null;
      s.onClose = null;
      s.onError = null;
      s.destroy();
    }
  }

  _onLanConnected({ session, role, peerName, mode }) {
    const resume = this.lanResume;
    this.lanResume = null;
    const myName = this.myName;

    if (role === 'host') {
      this._enterMode('lan-host', 'lan-host');
      this.myIndex = 0;
      this.myName = myName;
      this.mode = mode;
      this.roomId = null;
      this._attachLanSession(session);
      let state = resume?.state;
      if (state) {
        // Re-paired: keep the game, pick up the (possibly new) guest name
        state = structuredClone(state);
        if (peerName) state.players[1].name = peerName.slice(0, 16);
      } else {
        state = Object.assign(
          createGame({ roomId: 'LAN', hostName: myName, guestName: peerName || 'P2', mode, lexicon: this.lobbyUI.selectedLexicon }),
          { guestJoined: true }
        );
      }
      this.roomSeries = resume?.series || this._emptySeries([state.players[0].name, state.players[1].name]);
      this._commitLocalState(state);
    } else {
      this._enterMode('lan-guest', 'lan-guest');
      this.myIndex = 1;
      this.myName = myName;
      this.mode = mode;
      this.roomId = null;
      this._attachLanSession(session);
      this.lobbyUI.showLanSetup();
      this.lanLobby.setStep(`Connected to ${peerName || 'host'} — starting…`);
    }
  }

  _attachLanSession(session) {
    this.lanSession = session;
    session.onMessage = (msg) => this._handleLanMessage(msg);
    session.onClose = () => this._handleLanDisconnect();
    session.onError = (msg) => this.showToast(msg);
  }

  _sendLanView() {
    if (this.localKind !== 'lan-host' || !this.lanSession || !this.canonicalState) return;
    const sent = this.lanSession.send('LAN_VIEW', {
      view: serializeForPlayer(this.canonicalState, 1),
      series: this.roomSeries,
    });
    if (!sent) {
      this.showToast('Could not reach LAN peer');
    }
  }

  _handleLanMessage(msg) {
    const type = msg?.type;
    const payload = msg?.payload || {};

    if (this.localKind === 'lan-host' && type === 'LAN_ACTION') {
      if (payload.type === 'REMATCH') {
        if (this.canonicalState?.status === 'finished') this._startRematch();
        return;
      }
      const res = this._applyLocalAction(payload.type, payload.payload || {}, { playerIndex: 1, silent: true });
      if (res && !res.ok) this.lanSession?.send('LAN_ERROR', { message: String(res.error || 'Move rejected') });
      return;
    }

    if (this.localKind === 'lan-guest') {
      if (type === 'LAN_VIEW') {
        const view = payload.view;
        // Treat the host like any network peer: validate before rendering
        if (!validatePlayerView(view) || view.myIndex !== 1) return;
        this.view = view;
        this.rematchRequested = false;
        this.roomSeries = this._sanitizeSeries(payload.series);
        this._showGameScreen();
        this._renderView(view);
      } else if (type === 'LAN_ERROR') {
        this.showToast(String(payload.message || 'Move rejected').slice(0, 120));
      }
    }
  }

  _sanitizeSeries(series) {
    if (!series || typeof series !== 'object') return null;
    const int = (n) => (Number.isSafeInteger(n) ? n : 0);
    const str = (s) => (typeof s === 'string' ? s.slice(0, 32) : '');
    return {
      names: [str(series.names?.[0]), str(series.names?.[1])],
      wins: [int(series.wins?.[0]), int(series.wins?.[1])],
      draws: int(series.draws),
      gamesPlayed: int(series.gamesPlayed),
      countedGameIds: Array.isArray(series.countedGameIds)
        ? series.countedGameIds.filter((id) => typeof id === 'string').slice(-100)
        : [],
      bestWord: series.bestWord
        ? { word: str(series.bestWord.word), score: int(series.bestWord.score), playerName: str(series.bestWord.playerName) }
        : null,
      bestGame: series.bestGame ? { score: int(series.bestGame.score), playerName: str(series.bestGame.playerName) } : null,
    };
  }

  _handleLanDisconnect() {
    const kind = this.localKind;
    if (kind !== 'lan-host' && kind !== 'lan-guest') return;
    if (this.canonicalState?.status === 'finished' || this.view?.status === 'finished') {
      this.showToast('Peer disconnected');
      return;
    }
    this.showToast('LAN disconnected — re-pair to continue');
    if (kind === 'lan-host' && this.canonicalState) {
      // Saved match keeps the game; re-pair resumes it
      this._openLan({ name: this.myName, mode: this.canonicalState.mode, resumeState: this.canonicalState, resumeSeries: this.roomSeries });
    } else {
      this._enterMode(null, null);
      this.gameScreen.classList.add('hidden');
      this.lobbyUI.show();
      this.lobbyUI.showLanSetup();
      this.lanLobby.open({ role: 'join', name: this.myName, mode: this.mode });
    }
  }
}
