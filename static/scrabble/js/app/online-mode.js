// OnlineMode methods of ScrabbleApp (mixed in by app.js; `this` is the app).

import { lexiconOf } from '../lexicons.js';
import { createGame, serializeForPlayer } from '../game.js';
import { generateRoomCode } from '../room-code.js';
import { applyAction, applyActions, MAX_ACTIONS_PER_SYNC } from '../replay.js';
import { validateGameState, validatePlayerView, isFreshGame } from '../state-schema.js';
import { CloudRoomSession, fetchRoomState, ensureSeatToken } from '../cloud-room.js';
import { timeLeft } from './games-list.js';

// Server-verified ACTION_SYNC deltas already passed authoritative dictionary checks on the Worker,
// so replaying them locally never blocks waiting for a slow client dictionary download.
const TRUSTED_SERVER_DICT = Object.freeze({ isLoaded: () => true, isValidWord: () => true });

export class OnlineMode {
  _isValidOnlineState(obj) {
    return Boolean(obj && (validatePlayerView(obj) || validateGameState(obj)));
  }

  _onlineState() {
    return this.canonicalState || this.view || null;
  }

  _startAsHost({ name, mode, resumeRoomId = null, resumeState = null, resumeOutbox = null }) {
    this._enterMode(null, 'host');
    this.myIndex = 0;
    if (this.call) this.call.isPolite = false;
    this.myName = name || 'P1';
    this.mode = mode || 'auto';
    this.roomId = resumeRoomId || generateRoomCode();
    ensureSeatToken(this.roomId, 0);

    this._setUrlRoom(this.roomId);

    if (resumeState) {
      if (validatePlayerView(resumeState)) {
        this.canonicalState = null;
        this.view = resumeState;
      } else {
        this.canonicalState = resumeState;
        this.view = serializeForPlayer(resumeState, 0);
      }
      this.outbox = resumeOutbox;
      if (resumeState.guestJoined !== false) {
        this._showGameScreen();
        this._renderView(this.view);
      } else {
        this._showHostWaiting();
      }
    } else {
      // Server-side CSPRNG dealing: host sends room parameters + seat token; server deals the bag
      // and returns a per-seat redacted view so neither player ever sees the bag or opponent's rack.
      const createAction = {
        type: 'NEW_GAME',
        serverDeal: true,
        hostName: this.myName,
        mode: this.mode,
        lexicon: this.lobbyUI.selectedLexicon,
        turnLimitHours: this.lobbyUI.selectedTurnLimit,
        blitzMinutes: this.lobbyUI.selectedBlitzMinutes || 0,
      };
      this._pendingHostCreateAction = createAction;
      this.outbox = {
        baseGameId: null,
        baseSeq: 0,
        actions: [createAction],
        targets: [{ gameId: null, seq: 1 }],
        notify: null,
      };
      this._showHostWaiting();
    }

    this._connectRoom();
  }

  _showHostWaiting() {
    this.lobbyUI.show();
    this.gameScreen.classList.add('hidden');
    this.lobbyUI.showHostWaiting({ roomId: this.roomId, mode: this.mode });
    this._refreshWaitingPingList();
  }

  _startAsGuest({ roomId, name, resumeState = null, resumeOutbox = null }) {
    this._enterMode(null, 'guest');
    this.myIndex = 1;
    if (this.call) this.call.isPolite = true;
    this.myName = name || 'P2';
    this.roomId = roomId;
    ensureSeatToken(this.roomId, 1);

    this._setUrlRoom(this.roomId);

    if (resumeState) {
      if (validatePlayerView(resumeState)) {
        this.canonicalState = null;
        this.view = resumeState;
      } else {
        this.canonicalState = resumeState;
        this.view = serializeForPlayer(resumeState, 1);
      }
      this.outbox = resumeOutbox;
      this._showGameScreen();
      this._renderView(this.view);
    } else {
      this.lobbyUI.show();
      this.gameScreen.classList.add('hidden');
      this.lobbyUI.showGuestInvite(roomId, true);
    }

    this._connectRoom();
  }

  _resumeSavedMatch(key) {
    const saved = this._loadSavedMatch(key);
    if (!saved) return;
    const savedDeadline = saved.deadlineAt ?? null;
    const state = saved.state || null;
    const outbox = this._sanitizeOutbox(saved.outbox);
    if (saved.role === 'ai') {
      this._startVsAi({
        name: saved.name,
        mode: state?.mode || 'auto',
        difficulty: saved.aiDifficulty || 'medium',
        resumeState: state,
        resumeSeries: saved.series || null,
      });
    } else if (saved.role === 'passplay') {
      this._startPassPlay({
        names: state ? [state.players[0].name, state.players[1].name] : null,
        mode: state?.mode || 'auto',
        resumeState: state,
        resumeSeries: saved.series || null,
      });
    } else if (saved.role === 'lan-host') {
      this._openLan({ name: saved.name, mode: state?.mode || 'auto', resumeState: state, resumeSeries: saved.series || null });
    } else if (saved.role === 'host') {
      this._startAsHost({
        name: saved.name,
        mode: state?.mode || 'auto',
        resumeRoomId: saved.roomId,
        resumeState: state,
        resumeOutbox: outbox,
      });
    } else {
      this._startAsGuest({
        roomId: saved.roomId,
        name: saved.name,
        resumeState: state,
        resumeOutbox: outbox,
      });
    }
    if (saved.role === 'host' || saved.role === 'guest') this._setDeadline(savedDeadline);
  }

  // ---------- Move timer (server-enforced; this is only the display) ----------

  _setDeadline(at) {
    const next = Number.isFinite(at) ? at : null;
    if (next === this.deadlineAt) return;
    this.deadlineAt = next;
    this._renderTimerChip();
    this._saveMatch();
  }

  _renderTimerChip() {
    const chip = this.timerChip;
    if (!chip) return;
    const s = this._onlineState();
    const left = this.deadlineAt ? this.deadlineAt - Date.now() : Infinity;
    const show = Boolean(this.roomId && !this.isLocalGame && s?.status === 'playing' && s.turnLimitHours
      && !s.blitzMinutes && s.turn === this.myIndex && left <= 24 * 3600 * 1000);
    chip.classList.toggle('hidden', !show);
    if (!show) return;
    chip.textContent = timeLeft(this.deadlineAt);
    chip.classList.toggle('urgent', left <= 6 * 3600 * 1000);
    chip.title = 'Time left for your move: you forfeit when it runs out';
  }

  _leaveRoom(clearSaved) {
    const key = this._currentGameKey();
    this.call?.endCall(true);
    this._enterMode(null, null);
    if (clearSaved) this._clearSavedMatch(key);
    this.roomId = null;
    this.opponentPresence = 'offline';
    this._clearOpponentPlacing();
    this._lastSentPlacing = false;
    this.roomSeries = null;
    this._renderPresenceUi();
    this._setUrlRoom(null);
    this.gameScreen.classList.add('hidden');
    this.lobbyUI.show();
    this._renderGamesList();
    this._refreshRemoteGames();
    this.lobbyUI.showHome();
    this._renderDailyCard();
    this._renderStudyCard();
    this._renderHistoryLink();
  }

  _destroyRoom() {
    this._onlineStateGen = (this._onlineStateGen || 0) + 1;
    this.outbox = null;
    this._outboxRollbackState = null;
    this._pendingHostCreateAction = null;
    this.syncInFlight = false;
    this.hasServerInit = false;
    this.wsGraceDone = false;
    this.opponentPresence = 'offline';
    this.roomSeries = null;
    this.deadlineAt = null;
    this._setBlitzClock?.(null);
    this._renderTimerChip();
    this.syncRetryDelay = 1500;
    if (this.syncRetryTimer) {
      clearTimeout(this.syncRetryTimer);
      this.syncRetryTimer = null;
    }
    if (this._syncChipDelayTimer) {
      clearTimeout(this._syncChipDelayTimer);
      this._syncChipDelayTimer = null;
    }
    this._syncChipStartedAt = 0;
    this._clearFallbackTimers();
    this._clearOpponentPlacing();
    this._lastSentPlacing = false;
    this._rejectSyncWaiters();
    if (this.room) {
      this.room.destroy();
      this.room = null;
    }
    this._renderPresenceUi();
    this._renderSyncChip();
  }

  _clearFallbackTimers() {
    if (this.wsInitFallbackTimer) {
      clearTimeout(this.wsInitFallbackTimer);
      this.wsInitFallbackTimer = null;
    }
    if (this.wsFallbackPollTimer) {
      clearInterval(this.wsFallbackPollTimer);
      this.wsFallbackPollTimer = null;
    }
    if (this.wsGraceTimer) {
      clearTimeout(this.wsGraceTimer);
      this.wsGraceTimer = null;
    }
  }

  _isPresent() {
    return document.visibilityState === 'visible' && document.hasFocus();
  }

  _connectRoom() {
    this.hasServerInit = false;
    this.wsGraceDone = false;
    this._clearFallbackTimers();
    const session = new CloudRoomSession({
      roomId: this.roomId,
      playerIndex: this.myIndex,
      isPresent: () => this._isPresent(),
      getVersion: () => {
        const cur = this._onlineState();
        return cur && !this.outbox ? { gameId: cur.gameId, seq: cur.seq } : null;
      },
      onConnectionChange: (st) => {
        if (this.room !== session) return;
        this.lobbyUI.setRelayStatus({
          connectedBrokers: st === 'connected' ? 1 : 0,
          state: st,
          hasUnsent: Boolean(this.outbox?.actions?.length),
        });
        if (st === 'connected') {
          this._stopHttpFallbackPoll();
          if (this.outbox && !this.syncInFlight) {
            this.syncRetryDelay = 1500;
            this._flushOutbox(false);
          }
        } else if (st === 'reconnecting') {
          this.wsGraceDone = true;
          this._startHttpFallbackPoll();
        }
        this._renderSyncChip();
      },
      onPresence: (presence) => {
        if (this.room !== session) return;
        const next = presence?.[1 - this.myIndex] || 'offline';
        const prev = this.opponentPresence;
        this.opponentPresence = next;
        if (next !== 'present') this._clearOpponentPlacing();
        this._renderPresenceUi(prev !== 'present' && next === 'present');
      },
      onSeries: (series) => {
        if (this.room !== session) return;
        this.roomSeries = this._sanitizeSeries(series);
        this._renderSeriesUi();
      },
      onInit: (serverState, _presence, meta) => {
        if (this.room !== session) return;
        this.hasServerInit = true;
        if (this.wsInitFallbackTimer) {
          clearTimeout(this.wsInitFallbackTimer);
          this.wsInitFallbackTimer = null;
        }
        this._handleRoomInit(serverState, meta);
      },
      onStateSync: (serverState, meta) => {
        if (this.room !== session) return;
        this._handleIncomingState(serverState, meta);
      },
      onActionSync: (delta) => {
        if (this.room !== session) return;
        this._handleActionSync(delta);
      },
      onDeadline: (at) => {
        if (this.room !== session) return;
        this._setDeadline(at);
      },
      onBlitzClock: (bc) => {
        if (this.room !== session) return;
        this._setBlitzClock?.(bc);
      },
      onRelay: (msg) => {
        if (this.room !== session) return;
        if (msg?.type && msg.type.startsWith('CALL_')) {
          this.call?.handleSignal(msg.type, msg.payload);
        } else if (msg?.type === 'ACTIVITY') {
          this._handleOpponentActivity(Boolean(msg.payload?.placing ?? msg.placing));
        }
      },
    });
    this.room = session;
    this.room.start();

    // If WebSocket handshake is slow or blocked (flaky cellular / captive Wi-Fi), fall back to
    // HTTPS room state within 2.5s so guests can join and games sync without waiting on WS.
    this.wsInitFallbackTimer = setTimeout(() => {
      this.wsInitFallbackTimer = null;
      if (!this.room || this.room.state === 'connected') return;
      this.wsGraceDone = true;
      this._renderSyncChip();
      this._httpFallbackSync();
      this._startHttpFallbackPoll();
    }, 2500);

    this._renderSyncChip();
    this._syncExistingPushSubscription();
  }

  _startHttpFallbackPoll() {
    if (this.wsFallbackPollTimer || !this.roomId || this.isLocalGame) return;
    this.wsFallbackPollTimer = setInterval(() => {
      if (!this.room || this.room.state === 'connected') {
        this._stopHttpFallbackPoll();
        return;
      }
      if (document.visibilityState !== 'visible' || navigator.onLine === false) return;
      this._httpFallbackSync();
    }, 8000);
  }

  _stopHttpFallbackPoll() {
    if (this.wsFallbackPollTimer) {
      clearInterval(this.wsFallbackPollTimer);
      this.wsFallbackPollTimer = null;
    }
  }

  async _httpFallbackSync() {
    const roomId = this.roomId;
    if (!roomId || this.isLocalGame || navigator.onLine === false) return;
    const startGen = this._onlineStateGen || 0;
    try {
      const cur = !this.outbox ? this._onlineState() : null;
      const data = await fetchRoomState(roomId, {
        ...(cur ? { gameId: cur.gameId, seq: cur.seq } : {}),
        playerIndex: this.myIndex,
      });
      if (!data || this.roomId !== roomId || (this._onlineStateGen || 0) !== startGen) return;
      if (data.series) {
        this.roomSeries = this._sanitizeSeries(data.series);
        this._renderSeriesUi();
      }
      if ('deadlineAt' in data) this._setDeadline(data.deadlineAt ?? null);
      if ('blitzClock' in data) this._setBlitzClock?.(data.blitzClock ?? null);
      if (data.unchanged) {
        this.hasServerInit = true;
        return;
      }
      const incoming = data.playerView ?? data.gameState ?? null;
      if (!this.hasServerInit) {
        if (incoming || data.roomPreview) this.hasServerInit = true;
        this._handleRoomInit(incoming, { roomPreview: data.roomPreview ?? null });
      } else if (incoming || data.roomPreview) {
        this._handleIncomingState(incoming, { roomPreview: data.roomPreview ?? null });
      }
    } catch { /* ignore */ }
  }

  _renderSyncChip() {
    if (this.roomId && !this.isLocalGame) {
      this.lobbyUI?.setRelayStatus({
        connectedBrokers: this.room?.state === 'connected' ? 1 : 0,
        state: this.room?.state || 'idle',
        hasUnsent: Boolean(this.outbox?.actions?.length),
      });
    }
    const chip = this.syncChip;
    if (!chip) return;
    if (!this.roomId || this.isLocalGame) {
      chip.classList.add('hidden');
      return;
    }
    const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
    const pendingCount = this.outbox?.actions?.length || 0;
    const wsState = this.room?.state || 'idle';

    let label = '';
    let level = '';
    if (offline) {
      label = pendingCount ? `Offline · ${pendingCount} unsent` : 'Offline';
      level = 'offline';
    } else if (pendingCount && this.syncInFlight) {
      // Only surface "Syncing…" if upload exceeds 400ms so fast optimistic moves never flicker
      if (!this._syncChipStartedAt) this._syncChipStartedAt = Date.now();
      const elapsed = Date.now() - this._syncChipStartedAt;
      if (elapsed >= 400) {
        label = 'Syncing…';
        level = 'syncing';
      } else if (!this._syncChipDelayTimer) {
        this._syncChipDelayTimer = setTimeout(() => {
          this._syncChipDelayTimer = null;
          this._renderSyncChip();
        }, 400 - elapsed);
      }
    } else if (pendingCount) {
      label = `Retry sync (${pendingCount})`;
      level = 'offline';
    } else if (wsState !== 'connected' && this.wsGraceDone) {
      label = 'Reconnecting…';
      level = 'syncing';
    }

    if (!(pendingCount && this.syncInFlight)) {
      this._syncChipStartedAt = 0;
      if (this._syncChipDelayTimer) {
        clearTimeout(this._syncChipDelayTimer);
        this._syncChipDelayTimer = null;
      }
    }

    chip.classList.toggle('hidden', !label);
    if (!label) return;
    chip.textContent = label;
    chip.classList.toggle('offline', level === 'offline');
    chip.classList.toggle('syncing', level === 'syncing');
  }

  _manualRetrySync() {
    if (!this.roomId || this.isLocalGame) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      this.showToast('No internet connection');
      return;
    }
    this.syncRetryDelay = 1500;
    this.room?.probeOrReconnect({ forceReconnect: this.room.state !== 'connected' });
    if (this.outbox && !this.syncInFlight) {
      this._flushOutbox(true);
    } else {
      this._refreshCurrentRoom();
    }
    this._renderSyncChip();
  }

  // Pull the latest server state for the currently open room (used when tapping a notification
  // for the room we're already viewing, or when a push arrives while a socket was sleeping).
  async _refreshCurrentRoom({ openGameOverOnFinished = false, forceFull = false } = {}) {
    const roomId = this.roomId;
    if (!roomId || this.isLocalGame || navigator.onLine === false) return;
    if (this.room && this.room.state !== 'connected') {
      this.room.probeOrReconnect({ forceReconnect: true });
    }
    const startGen = this._onlineStateGen || 0;
    try {
      const cur = !forceFull && !this.outbox ? this._onlineState() : null;
      const data = await fetchRoomState(roomId, {
        ...(cur ? { gameId: cur.gameId, seq: cur.seq } : {}),
        playerIndex: this.myIndex,
      });
      if (!data || this.roomId !== roomId || (this._onlineStateGen || 0) !== startGen) return;
      if (data.series) {
        this.roomSeries = this._sanitizeSeries(data.series);
        this._renderSeriesUi();
      }
      if ('deadlineAt' in data) this._setDeadline(data.deadlineAt ?? null);
      if ('blitzClock' in data) this._setBlitzClock?.(data.blitzClock ?? null);
      const incoming = data.playerView ?? data.gameState ?? null;
      if (!data.unchanged && (this._isValidOnlineState(incoming) || data.roomPreview)) {
        this.hasServerInit = true;
        if (!incoming && data.roomPreview) {
          this._handleIncomingState(null, { roomPreview: data.roomPreview });
          return;
        }
        const curState = this._onlineState();
        const committedGameId = this.outbox ? this.outbox.baseGameId : curState?.gameId;
        const committedSeq = this.outbox ? this.outbox.baseSeq : (curState?.seq ?? 0);
        const isBaseState = Boolean(
          this.outbox && incoming.gameId === this.outbox.baseGameId && incoming.seq === this.outbox.baseSeq
        );
        const newer = !isBaseState && (
          !committedGameId ||
          incoming.gameId !== committedGameId ||
          incoming.seq > committedSeq
        );
        if (newer) {
          this._handleIncomingState(incoming);
          return;
        }
      }
      if (openGameOverOnFinished && this.view?.status === 'finished') {
        this._showGameOverModal(this.view);
      }
    } catch { /* ignore */ }
  }

  _tryAutoJoinAsGuest(serverState, roomPreview = null) {
    const target = serverState || roomPreview;
    if (this.role !== 'guest' || target?.guestJoined !== false) return false;
    if (this.outbox?.actions?.some((a) => a?.type === 'JOIN')) return true;
    const action = { type: 'JOIN', name: this.myName || 'P2' };
    if (serverState && validateGameState(serverState)) {
      const res = applyAction(serverState, action, {});
      if (res.ok) {
        this._queueOnlineAction(action, serverState, res.state, {
          title: `${res.state.players[1].name} joined Scrabble`,
          body: res.state.turn === 0 ? 'Your turn to open' : `Waiting for ${res.state.players[1].name}`,
        });
        this._presentOnlineState();
        return true;
      }
      return false;
    }
    // Redacted v56+ room preview: bind seat 1 via JOIN and let server return our private playerView
    if (typeof target?.gameId === 'string' && Number.isSafeInteger(target?.seq)) {
      this._onlineStateGen = (this._onlineStateGen || 0) + 1;
      this.outbox = {
        baseGameId: target.gameId,
        baseSeq: target.seq,
        actions: [action],
        targets: [{ gameId: target.gameId, seq: target.seq + 1 }],
        notify: {
          title: `${action.name} joined Scrabble`,
          body: 'Game started',
        },
      };
      this.syncRetryDelay = 1500;
      this._renderSyncChip();
      this._flushOutbox(true);
      return true;
    }
    return false;
  }

  _handleRoomInit(serverState, meta = {}) {
    if (meta?.unchanged) {
      const ob = this.outbox;
      if (ob) {
        if (ob.baseGameId === meta.gameId && ob.baseSeq === meta.seq) {
          this._flushOutbox();
        } else {
          this._refreshCurrentRoom({ forceFull: true });
        }
        return;
      }
      const cur = this._onlineState();
      if (cur && cur.gameId === meta.gameId && cur.seq === meta.seq) {
        return;
      }
      this._refreshCurrentRoom({ forceFull: true });
      return;
    }
    if (serverState && !this._isValidOnlineState(serverState)) {
      this.showToast('Room data is invalid');
      return;
    }

    const roomPreview = meta?.roomPreview || null;
    const cur = this._onlineState();

    // 1. Unsent local actions: send them if they still apply on top of what the server has
    const ob = this.outbox;
    if (ob) {
      const serverAnchor = serverState || roomPreview;
      const baseMatches =
        ob.baseGameId === null
          ? !serverAnchor
          : Boolean(serverAnchor && serverAnchor.gameId === ob.baseGameId && serverAnchor.seq === ob.baseSeq);
      if (baseMatches) {
        this._flushOutbox();
        return;
      }
      const exactMatch = Boolean(
        serverState &&
          cur &&
          serverState.gameId === cur.gameId &&
          serverState.seq === cur.seq &&
          JSON.stringify(serverState) === JSON.stringify(cur)
      );
      if (exactMatch) {
        // Server already has our exact optimistic state: clear outbox without re-sending
        this.outbox = null;
        this._outboxRollbackState = null;
        this._saveMatch();
        this._resolveSyncWaiters();
        this._renderSyncChip();
        return;
      }
      // The server moved on without us (e.g. another device or timeout): server wins
      this.outbox = null;
      this._outboxRollbackState = null;
      this._rejectSyncWaiters();
      if (serverState) this.showToast('Synced latest move');
    }

    // 2. No game on the server yet
    if (!serverState && !roomPreview) {
      if (this.role === 'guest') {
        this.lobbyUI.showGuestInvite(this.roomId, true);
        this.lobbyUI.setRelayStatus({
          connectedBrokers: this.room?.state === 'connected' ? 1 : 0,
          state: this.room?.state || 'connecting',
          waitingForHost: true,
        });
      } else if (this.role === 'host' && this._pendingHostCreateAction) {
        this.outbox = {
          baseGameId: null,
          baseSeq: 0,
          actions: [this._pendingHostCreateAction],
          targets: [{ gameId: null, seq: 1 }],
          notify: null,
        };
        this._flushOutbox(false);
      } else if (this.role === 'host' && this.canonicalState && isFreshGame(this.canonicalState)) {
        // Room expired or was never created: recreate it with the same settings. The server deals a fresh
        // bag (it rejects client-dealt games), so the unplayed local racks are replaced.
        const g = this.canonicalState;
        this._pendingHostCreateAction = {
          type: 'NEW_GAME',
          serverDeal: true,
          hostName: g.players[0].name,
          mode: g.mode,
          lexicon: g.lexicon,
          turnLimitHours: g.turnLimitHours || 0,
          blitzMinutes: g.blitzMinutes || 0,
        };
        this.outbox = {
          baseGameId: null,
          baseSeq: 0,
          actions: [this._pendingHostCreateAction],
          targets: [{ gameId: null, seq: 1 }],
          notify: null,
        };
        this._flushOutbox(false);
      }
      return;
    }

    // 3. Guest joining a newly created room (works even while Host is offline!)
    if (this._tryAutoJoinAsGuest(serverState, roomPreview)) return;

    if (serverState) this._applySyncedState(serverState);
  }

  _handleActionSync(delta) {
    if (!delta || !Array.isArray(delta.actions) || delta.actions.length === 0) return;
    const cur = this.canonicalState;
    if (!this.outbox && cur && delta.finalGameId === cur.gameId && delta.finalSeq <= cur.seq) return;
    if (cur && !this.outbox && cur.gameId === delta.baseGameId && cur.seq === delta.baseSeq) {
      const res = applyActions(cur, delta.actions, {
        dictionary: TRUSTED_SERVER_DICT,
        roomId: this.roomId,
        byPlayer: delta.byPlayer,
      });
      if (res.ok && res.state.gameId === delta.finalGameId && res.state.seq === delta.finalSeq) {
        this._applySyncedState(res.state);
        return;
      }
    }
    // Missed an earlier move or local outbox diverged: pull authoritative full state
    this._refreshCurrentRoom({ forceFull: true });
  }

  _handleIncomingState(serverState, meta = {}) {
    const roomPreview = meta?.roomPreview || null;
    if (!serverState && roomPreview) {
      this._tryAutoJoinAsGuest(null, roomPreview);
      return;
    }
    if (!serverState || !this._isValidOnlineState(serverState)) return;
    const ob = this.outbox;
    if (ob && serverState.gameId === ob.baseGameId && serverState.seq === ob.baseSeq) {
      // Server state is just our own pre-action base state; do not clobber the pending outbox
      return;
    }
    const cur = this._onlineState();
    if (!ob && cur && serverState.gameId === cur.gameId && serverState.seq <= cur.seq) return;
    if (ob) {
      const exactMatch = Boolean(
        cur &&
          serverState.gameId === cur.gameId &&
          serverState.seq === cur.seq &&
          JSON.stringify(serverState) === JSON.stringify(cur)
      );
      this.outbox = null;
      this._outboxRollbackState = null;
      if (exactMatch) {
        this._saveMatch();
        this._resolveSyncWaiters();
        this._renderSyncChip();
        return;
      }
      // A newer server state invalidates our unsent actions: server wins
      this._rejectSyncWaiters();
      this.showToast('Synced latest move');
    }
    if (this._tryAutoJoinAsGuest(serverState)) return;
    this._applySyncedState(serverState);
  }

  _clearOpponentPlacing() {
    this.opponentPlacing = false;
    if (this._opponentPlacingTimer) {
      clearTimeout(this._opponentPlacingTimer);
      this._opponentPlacingTimer = null;
    }
  }

  _handleOpponentActivity(placing) {
    if (this.isLocalGame || !this.roomId) return;
    if (this._opponentPlacingTimer) {
      clearTimeout(this._opponentPlacingTimer);
      this._opponentPlacingTimer = null;
    }
    this.opponentPlacing = Boolean(placing) && this.opponentPresence === 'present';
    if (this.opponentPlacing) {
      // Safety auto-clear so a dropped packet can never leave the opponent stuck "placing"
      this._opponentPlacingTimer = setTimeout(() => {
        this._opponentPlacingTimer = null;
        this.opponentPlacing = false;
        this._renderPresenceUi();
      }, 14000);
    }
    this._renderPresenceUi();
  }

  _syncPlacingActivity(pendingCount) {
    if (this.isLocalGame || !this.room || this.room.state !== 'connected') {
      this._lastSentPlacing = false;
      return;
    }
    const placing = pendingCount > 0 && this._isMyTurn();
    if (placing === Boolean(this._lastSentPlacing)) return;
    this._lastSentPlacing = placing;
    this.room.send('ACTIVITY', { placing });
  }

  _renderPresenceUi(justArrived = false) {
    const pills = [this.hudP0, this.hudP1];
    const dots = [this.hudP0Presence, this.hudP1Presence];
    const online = Boolean(this.roomId && !this.isLocalGame);
    const oppIdx = online ? (1 - this.myIndex) : -1;
    const status = online ? (this.opponentPresence || 'offline') : 'offline';
    const placing = online && Boolean(this.opponentPlacing) && status === 'present' &&
      this.view?.status === 'playing' && this.view?.turn === oppIdx;

    for (let i = 0; i < 2; i++) {
      const dot = dots[i];
      const pill = pills[i];
      if (!dot || !pill) continue;
      const isOpp = i === oppIdx;
      const show = isOpp && (status === 'present' || status === 'away');
      dot.classList.toggle('hidden', !show);
      dot.classList.toggle('live', isOpp && status === 'present');
      dot.classList.toggle('away', isOpp && status === 'away');
      dot.classList.toggle('placing', isOpp && placing);
      pill.classList.toggle('opponent-placing', isOpp && placing);
      if (isOpp && justArrived && status === 'present') {
        dot.classList.remove('arrived');
        void dot.offsetWidth;
        dot.classList.add('arrived');
      }
      if (isOpp && show) {
        const oppName = this.view?.players?.[oppIdx]?.name || 'Opponent';
        pill.title = placing
          ? `${oppName} is placing tiles…`
          : status === 'present'
            ? `${oppName} is in the room`
            : `${oppName} is away`;
      } else {
        pill.removeAttribute('title');
      }
    }
    this.callBtn?.classList.toggle('peer-live', online && status === 'present' && this.call?.state === 'idle');
  }

  _applySyncedState(state) {
    this._onlineStateGen = (this._onlineStateGen || 0) + 1;
    this._clearOpponentPlacing();
    if (validatePlayerView(state)) {
      this.canonicalState = null;
      this.view = state;
    } else {
      this.canonicalState = state;
      this.view = serializeForPlayer(state, this.myIndex);
    }
    this.rematchRequested = false;
    this._presentOnlineState();
  }

  // Save + render the current online state (stays on the waiting screen until a guest joins)
  _presentOnlineState() {
    if (this.canonicalState) {
      this.view = serializeForPlayer(this.canonicalState, this.myIndex);
    }
    const cur = this.view || this.canonicalState;
    if (!cur) return;
    this._saveMatch();
    if (cur.guestJoined !== false || this.role === 'guest') {
      this._showGameScreen();
      this._renderView(this.view);
    }
  }

  /**
   * Record an action applied locally on top of `prevState` (null = room not created yet) and send it.
   * The server replays the same action through the same engine and stores its own result.
   */
  _queueOnlineAction(action, prevState, nextState, notify) {
    this._onlineStateGen = (this._onlineStateGen || 0) + 1;
    if (!this.outbox) {
      this._outboxRollbackState = prevState || null;
      this.outbox = {
        baseGameId: prevState ? prevState.gameId : null,
        baseSeq: prevState ? prevState.seq : 0,
        actions: [],
        targets: [],
        notify: null,
      };
    }
    this.outbox.actions.push(action);
    if (!Array.isArray(this.outbox.targets)) this.outbox.targets = [];
    this.outbox.targets.push({ gameId: nextState ? nextState.gameId : null, seq: nextState ? nextState.seq : 1 });
    if (notify) this.outbox.notify = notify;
    if (nextState) {
      if (validatePlayerView(nextState)) {
        this.canonicalState = null;
        this.view = nextState;
      } else {
        this.canonicalState = nextState;
      }
    }
    this.syncRetryDelay = 1500;
    this._saveMatch();
    this._renderSyncChip();
    this._flushOutbox(true);
  }

  _sanitizeOutbox(ob) {
    if (!ob || typeof ob !== 'object' || !Array.isArray(ob.actions) || ob.actions.length === 0) return null;
    if (!(ob.baseGameId === null || typeof ob.baseGameId === 'string') || !Number.isSafeInteger(ob.baseSeq)) return null;
    const targets = Array.isArray(ob.targets) && ob.targets.length === ob.actions.length ? ob.targets : null;
    return { baseGameId: ob.baseGameId, baseSeq: ob.baseSeq, actions: ob.actions, ...(targets ? { targets } : {}), notify: ob.notify || null };
  }

  async _flushOutbox(showToastOnFail = false) {
    if (!this.outbox || !this.room || this.syncInFlight) return;
    if (this.syncRetryTimer) {
      clearTimeout(this.syncRetryTimer);
      this.syncRetryTimer = null;
    }
    if (this._syncChipDelayTimer) {
      clearTimeout(this._syncChipDelayTimer);
      this._syncChipDelayTimer = null;
    }
    this._syncChipStartedAt = 0;

    const job = this.outbox;
    const curState = this._onlineState();
    const canChunk = Array.isArray(job.targets) && job.targets.length === job.actions.length;
    const sentCount = canChunk ? Math.min(job.actions.length, MAX_ACTIONS_PER_SYNC) : job.actions.length;
    const batchTarget = canChunk
      ? job.targets[sentCount - 1]
      : { gameId: curState?.gameId ?? null, seq: curState?.seq ?? 1 };
    const room = this.room;
    this.syncInFlight = true;
    this._renderSyncChip();
    try {
      const res = await room.sendActions({
        baseGameId: job.baseGameId,
        baseSeq: job.baseSeq,
        actions: job.actions.slice(0, sentCount),
        finalGameId: batchTarget.gameId,
        finalSeq: batchTarget.seq,
        notify: sentCount === job.actions.length ? job.notify : null,
      });
      if (room !== this.room) return;

      if (res.ok) {
        const serverView = validatePlayerView(res.playerView) ? res.playerView : null;
        const serverFull = validateGameState(res.gameState) ? res.gameState : null;
        const serverState = serverView || serverFull;
        if (this.outbox === job) {
          if (job.actions.length === sentCount) {
            this.outbox = null;
            this._outboxRollbackState = null;
            this._pendingHostCreateAction = null;
          } else {
            // More actions remain: rebase them on the server's exact committed (gameId, seq)
            const nextGameId = serverState?.gameId ?? res.gameId ?? batchTarget.gameId ?? null;
            const nextSeq = serverState?.seq ?? res.seq ?? batchTarget.seq ?? null;
            job.actions.splice(0, sentCount);
            if (Array.isArray(job.targets)) job.targets.splice(0, sentCount);
            if (nextGameId && Number.isSafeInteger(nextSeq)) {
              job.baseGameId = nextGameId;
              job.baseSeq = nextSeq;
            }
          }
        }
        this.syncRetryDelay = 1500;
        this.rematchRequested = false;
        if (!this.outbox && serverView) {
          // Adopt authoritative server-redacted view (includes newly drawn tiles from server bag!)
          this.canonicalState = null;
          this.view = serverView;
          this._presentOnlineState();
        } else if (
          !this.outbox &&
          serverFull &&
          (!this.canonicalState ||
            serverFull.gameId !== this.canonicalState.gameId ||
            serverFull.seq !== this.canonicalState.seq ||
            JSON.stringify(serverFull) !== JSON.stringify(this.canonicalState))
        ) {
          this.canonicalState = serverFull;
          this._presentOnlineState();
        } else {
          this._saveMatch();
        }
        if (!this.outbox) this._resolveSyncWaiters();
      } else if (res.stale) {
        // Server rejected our actions or moved on: its state is authoritative
        const rollback = this._outboxRollbackState;
        if (this.outbox === job) {
          this.outbox = null;
          this._outboxRollbackState = null;
        }
        const serverIncoming = validatePlayerView(res.playerView)
          ? res.playerView
          : (validateGameState(res.gameState) ? res.gameState : null);
        if (serverIncoming) {
          this._applySyncedState(serverIncoming);
          this.showToast(res.reason === 'timeout' ? 'Time expired!' : 'Synced latest move');
        } else if (rollback && this._isValidOnlineState(rollback)) {
          this._applySyncedState(rollback);
          this.showToast(res.reason === 'rejected' ? 'Move rejected by server' : 'Room expired or unavailable');
        } else {
          this.showToast('Room expired or unavailable');
          this._refreshCurrentRoom({ forceFull: true });
        }
        this._rejectSyncWaiters();
      }
    } catch (err) {
      if (room !== this.room) return;
      const status = Number(err?.status || 0);
      const isPermanentClientError = status >= 400 && status < 500 && status !== 408 && status !== 429;
      if (isPermanentClientError) {
        const rollback = this._outboxRollbackState;
        if (this.outbox === job) {
          this.outbox = null;
          this._outboxRollbackState = null;
        }
        this._rejectSyncWaiters();
        this.showToast(err?.message || 'Move could not be synced');
        if (rollback && this._isValidOnlineState(rollback)) {
          this._applySyncedState(rollback);
        } else {
          this._refreshCurrentRoom({ forceFull: true });
        }
        return;
      }
      if (showToastOnFail) {
        this.showToast('Offline — will sync when connected');
      }
      if (this.outbox === job) {
        const delay = this.syncRetryDelay;
        this.syncRetryDelay = Math.min(15000, Math.round(this.syncRetryDelay * 1.8));
        this.syncRetryTimer = setTimeout(() => {
          this.syncRetryTimer = null;
          this._flushOutbox(false);
        }, delay);
      }
    } finally {
      if (room === this.room) {
        this.syncInFlight = false;
        this._renderSyncChip();
        if (this.outbox && !this.syncRetryTimer && (this.outbox !== job || job.actions.length > 0)) {
          this._flushOutbox(false);
        }
      }
    }
  }

  // Resolves once every queued action reached the server (e.g. a new room exists before inviting)
  _waitForSync(timeoutMs = 10000) {
    if (!this.outbox) return Promise.resolve(true);
    return new Promise((resolve) => {
      const waiter = { resolve, timer: null };
      waiter.timer = setTimeout(() => {
        this.syncWaiters = this.syncWaiters.filter((w) => w !== waiter);
        resolve(false);
      }, timeoutMs);
      this.syncWaiters.push(waiter);
    });
  }

  _resolveSyncWaiters() {
    const waiters = this.syncWaiters;
    this.syncWaiters = [];
    for (const w of waiters) {
      clearTimeout(w.timer);
      w.resolve(true);
    }
  }

  _rejectSyncWaiters() {
    const waiters = this.syncWaiters || [];
    this.syncWaiters = [];
    for (const w of waiters) {
      clearTimeout(w.timer);
      w.resolve(false);
    }
  }

  _buildNotifyPayload(state) {
    const m = state.lastMove;
    const p0 = state.players[0];
    const p1 = state.players[1];
    const scoreLine = `${p0.name} ${p0.score} – ${p1.score} ${p1.name}`;
    let title = 'Your turn in Scrabble';
    if (m?.type === 'play') {
      title = `${m.playerName} played ${m.words.join(', ')} (+${m.score})`;
    } else if (m?.type === 'swap') {
      title = `${m.playerName} swapped tiles`;
    } else if (m?.type === 'pass') {
      title = `${m.playerName} passed`;
    } else if (m?.type === 'challenge_success') {
      title = `${m.playerName} won challenge`;
    } else if (m?.type === 'challenge_fail') {
      title = `${m.playerName} failed challenge`;
    }
    if (state.status === 'finished') {
      title = `Game over · ${scoreLine}`;
    }
    return {
      title,
      body: scoreLine,
    };
  }

  _startRematch() {
    if (this.rematchRequested) return;
    if (this.localKind === 'lan-guest') {
      if (this.view?.status !== 'finished') return;
      if (!this.lanSession?.send('LAN_ACTION', { type: 'REMATCH' })) {
        this.showToast('LAN connection lost');
        return;
      }
      this.rematchRequested = true;
      this.rematchBtn.disabled = true;
      return;
    }
    const prev = this._onlineState();
    if (!prev) return;
    this.rematchRequested = true;
    this.rematchBtn.disabled = true;

    if (this.isLocalGame) {
      const prevFirst = prev.history?.[0]?.playerIndex ?? 0;
      const next = createGame({
        roomId: prev.roomId,
        hostName: prev.players[0].name,
        guestName: prev.players[1].name,
        mode: prev.mode,
        lexicon: lexiconOf(prev),
        turnLimitHours: 0,
        blitzMinutes: prev.blitzMinutes || 0,
        startingPlayer: 1 - prevFirst,
      });
      next.guestJoined = true;
      this.gameoverModal.classList.add('hidden');
      this.boardUI.clearPending();
      this.lastRenderedSeq = 0;
      this.displayedScores = [0, 0];
      this._commitLocalState(next, { forceShield: this.localKind === 'passplay' });
      return;
    }

    // Online rematch: server deals the fresh bag via CSPRNG and broadcasts per-seat redacted views
    const action = { type: 'NEW_GAME', serverDeal: true, prevGameId: prev.gameId };
    this.gameoverModal.classList.add('hidden');
    this.boardUI.clearPending();
    this.lastRenderedSeq = 0;
    this.displayedScores = [0, 0];
    this._onlineStateGen = (this._onlineStateGen || 0) + 1;
    this._outboxRollbackState = prev;
    this.outbox = {
      baseGameId: prev.gameId,
      baseSeq: prev.seq,
      actions: [action],
      targets: [{ gameId: null, seq: 1 }],
      notify: {
        title: `${this.myName} started a rematch`,
        body: 'New game started',
      },
    };
    this.syncRetryDelay = 1500;
    // Persist before flushing so an offline rematch survives the app being closed (like _queueOnlineAction)
    this._saveMatch();
    this._renderSyncChip();
    this._flushOutbox(true);
  }
}
