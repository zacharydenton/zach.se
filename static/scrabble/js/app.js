// Main Application Controller for Mobile-First Async + Real-Time Scrabble
// Powered by Cloudflare Durable Object (presence, durable async state, Web Push) + WebRTC media calls.

import { MIN_BAG_FOR_SWAP } from './constants.js?v=22';
import { defaultDictionary } from './dictionary.js?v=22';
import {
  createGame,
  applyPlay,
  applySwap,
  applyPass,
  applyChallenge,
  acceptPendingEndGame,
  serializeForPlayer,
} from './game.js?v=22';
import { AI_DIFFICULTIES, chooseAiAction } from './ai.js?v=22';
import { extractWordsAtCell, fetchDefinition } from './definitions.js?v=22';
import { generateRoomCode, getRoomFromLocation } from './room-code.js?v=22';
import { BoardUI } from './board-ui.js?v=22';
import { LobbyUI } from './lobby-ui.js?v=22';
import { MediaCallManager } from './call.js?v=22';
import {
  CloudRoomSession,
  enableRoomWebPush,
  disableRoomWebPush,
  enableLobbyWebPush,
  disableLobbyWebPush,
  fetchPushPlayers,
  pingPlayerForGame,
  pingRoomOpponent,
  fetchGlobalHiscores,
  isPushSupported,
  isIosNonStandalone,
} from './cloud-room.js?v=22';

const STORAGE_KEY = 'zach_scrabble_saved_match_v2';
const MUTE_KEY = 'zach_scrabble_muted';

class SoundFX {
  constructor() {
    this.ctx = null;
    try {
      this.muted = localStorage.getItem(MUTE_KEY) === '1';
    } catch {
      this.muted = false;
    }
  }

  toggleMute() {
    this.muted = !this.muted;
    try { localStorage.setItem(MUTE_KEY, this.muted ? '1' : '0'); } catch { /* ignore */ }
    return this.muted;
  }

  _ensureCtx() {
    if (this.muted) return null;
    if (!this.ctx && typeof AudioContext !== 'undefined') {
      this.ctx = new AudioContext();
    }
    if (this.ctx && this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {});
    }
    return this.ctx;
  }

  play(kind) {
    if (kind === 'place') navigator.vibrate?.(10);
    else if (kind === 'submit') navigator.vibrate?.([14, 24, 14]);

    const ctx = this._ensureCtx();
    if (!ctx) return;

    const now = ctx.currentTime;
    if (kind === 'place' || kind === 'select') {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(kind === 'place' ? 420 : 540, now);
      osc.frequency.exponentialRampToValueAtTime(180, now + 0.045);
      gain.gain.setValueAtTime(0.08, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.048);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now);
      osc.stop(now + 0.05);
    } else if (kind === 'remove') {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(300, now);
      osc.frequency.exponentialRampToValueAtTime(200, now + 0.04);
      gain.gain.setValueAtTime(0.05, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.045);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now);
      osc.stop(now + 0.05);
    } else if (kind === 'submit' || kind === 'turn') {
      const notes = kind === 'submit' ? [523.25, 659.25] : [440, 587.33];
      notes.forEach((freq, idx) => {
        const o = ctx.createOscillator();
        const g = ctx.createGain();
        o.type = 'sine';
        o.frequency.setValueAtTime(freq, now + idx * 0.09);
        g.gain.setValueAtTime(0.07, now + idx * 0.09);
        g.gain.exponentialRampToValueAtTime(0.001, now + idx * 0.09 + 0.22);
        o.connect(g);
        g.connect(ctx.destination);
        o.start(now + idx * 0.09);
        o.stop(now + idx * 0.09 + 0.24);
      });
    }
  }
}

class ScrabbleApp {
  constructor() {
    this.sound = new SoundFX();
    this.room = null;
    this.role = null; // 'host' (0) | 'guest' (1) | 'ai' (local solo vs AI)
    this.isAiGame = false;
    this.aiDifficulty = null;
    this.aiTimer = null;
    this.myIndex = 0;
    this.roomId = null;
    this.myName = 'P1';
    this.mode = 'auto';

    // Durable canonical game state (synced via Cloudflare Durable Object for async offline play)
    this.canonicalState = null;
    this.view = null;
    this.lastRenderedSeq = 0;
    this.displayedScores = [0, 0];
    this.toastTimer = null;
    this.rematchRequested = false;

    this.opponentPresence = 'offline';
    this.roomSeries = null;
    this.pushEnabled = false;
    this.lobbyPushEnabled = false;
    this.pushPlayers = [];
    this.defRequestId = 0;
    this.hiscoresTab = 'players';
    this.hiscoresData = null;

    // Offline / transient sync retry queue
    this.pendingSync = null; // { state, notify, prevGameId }
    this.syncRetryTimer = null;
    this.syncRetryDelay = 1500;
    this.syncInFlight = false;

    window.addEventListener('online', () => {
      if (this.pendingSync) this._flushPendingSync();
    });

    this._bindDom();
    this._initComponents();
    this._registerServiceWorker();
    this._loadDictionary();
    this._bootstrapFromUrlOrStorage();
  }

  _registerServiceWorker() {
    if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
      navigator.serviceWorker.register('sw.js').catch(() => {});
    }
  }

  // Alias for backwards compatibility with inspection tools
  get rtc() {
    return this.room;
  }

  get hostState() {
    return this.canonicalState;
  }

  _bindDom() {
    this.gameScreen = document.getElementById('game-screen');
    this.hudP0 = document.getElementById('hud-p0');
    this.hudP1 = document.getElementById('hud-p1');
    this.hudP0Name = document.getElementById('hud-p0-name');
    this.hudP1Name = document.getElementById('hud-p1-name');
    this.hudP0Score = document.getElementById('hud-p0-score');
    this.hudP1Score = document.getElementById('hud-p1-score');
    this.callBtn = document.getElementById('call-btn');
    this.menuBtn = document.getElementById('menu-btn');

    // Call UI
    this.incomingCallPill = document.getElementById('incoming-call-pill');
    this.incomingCallName = document.getElementById('incoming-call-name');
    this.acceptVoiceBtn = document.getElementById('accept-voice-btn');
    this.acceptVideoBtn = document.getElementById('accept-video-btn');
    this.declineCallBtn = document.getElementById('decline-call-btn');
    this.callPip = document.getElementById('call-pip');
    this.remoteVideoEl = document.getElementById('remote-video');
    this.localVideoEl = document.getElementById('local-video');
    this.callAudioBadge = document.getElementById('call-audio-badge');
    this.callPeerLabel = document.getElementById('call-peer-label');
    this.callMicBtn = document.getElementById('call-mic-btn');
    this.callMicIcon = document.getElementById('call-mic-icon');
    this.callCamBtn = document.getElementById('call-cam-btn');
    this.callCamIcon = document.getElementById('call-cam-icon');
    this.callEndBtn = document.getElementById('call-end-btn');

    this.challengePill = document.getElementById('challenge-pill');
    this.challengeBtn = document.getElementById('challenge-btn');
    this.challengeWordEl = document.getElementById('challenge-word');
    this.acceptEndBtn = document.getElementById('accept-end-btn');

    this.movePill = document.getElementById('move-pill');
    this.btnRecall = document.getElementById('btn-recall');
    this.btnPlay = document.getElementById('btn-play');
    this.btnShuffle = document.getElementById('btn-shuffle');

    this.toastEl = document.getElementById('toast');

    // Blank Modal
    this.blankModal = document.getElementById('blank-modal');
    this.blankLetterGrid = document.getElementById('blank-letter-grid');
    this.blankCancelBtn = document.getElementById('blank-cancel-btn');
    this.blankReturnBtn = document.getElementById('blank-return-btn');
    this.blankCallbacks = null;

    // Swap Modal
    this.swapModal = document.getElementById('swap-modal');
    this.swapRackEl = document.getElementById('swap-rack');
    this.swapConfirmBtn = document.getElementById('swap-confirm-btn');
    this.swapCountBadge = document.getElementById('swap-count-badge');
    this.swapCancelBtn = document.getElementById('swap-cancel-btn');
    this.swapPickedIds = new Set();

    // Menu / History Modal
    this.menuModal = document.getElementById('menu-modal');
    this.menuCloseBtn = document.getElementById('menu-close-btn');
    this.infoRoomCode = document.getElementById('info-room-code');
    this.infoBagCount = document.getElementById('info-bag-count');
    this.menuSwapBtn = document.getElementById('menu-swap-btn');
    this.menuPassBtn = document.getElementById('menu-pass-btn');
    this.shareInGameBtn = document.getElementById('share-in-game-btn');
    this.menuHiscoresBtn = document.getElementById('menu-hiscores-btn');
    this.menuPingBtn = document.getElementById('menu-ping-btn');
    this.menuSeriesStrip = document.getElementById('menu-series-strip');
    this.notifyToggleBtn = document.getElementById('notify-toggle-btn');
    this.muteToggleBtn = document.getElementById('mute-toggle-btn');
    this.soundIcon = document.getElementById('sound-icon');
    this.historyList = document.getElementById('history-list');
    this.leaveGameBtn = document.getElementById('leave-game-btn');

    // Lobby Push & Scoreboard / High Scores Modal
    this.lobbyNotifyBtn = document.getElementById('lobby-notify-btn');
    this.lobbyHiscoresBtn = document.getElementById('lobby-hiscores-btn');
    this.waitingPingList = document.getElementById('waiting-ping-list');
    this.hiscoresModal = document.getElementById('hiscores-modal');
    this.hiscoresTabs = [...document.querySelectorAll('.hiscore-tab')];
    this.hiscoresBody = document.getElementById('hiscores-body');
    this.hiscoresCloseBtn = document.getElementById('hiscores-close-btn');

    // Definition Sheet
    this.defModal = document.getElementById('def-modal');
    this.defWordTabs = document.getElementById('def-word-tabs');
    this.defBody = document.getElementById('def-body');
    this.defCloseBtn = document.getElementById('def-close-btn');

    // Game Over Modal
    this.gameoverModal = document.getElementById('gameover-modal');
    this.gameoverScores = document.getElementById('gameover-scores');
    this.gameoverSeries = document.getElementById('gameover-series');
    this.rematchBtn = document.getElementById('rematch-btn');
    this.gameoverPingBtn = document.getElementById('gameover-ping-btn');
    this.gameoverLobbyBtn = document.getElementById('gameover-lobby-btn');
    this.gameoverCloseBtn = document.getElementById('gameover-close-btn');

    this._buildBlankLetterButtons();
    this._bindGameButtons();
  }

  _buildBlankLetterButtons() {
    const frag = document.createDocumentFragment();
    for (let i = 0; i < 26; i++) {
      const ch = String.fromCharCode(65 + i);
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'letter-pick-btn';
      btn.textContent = ch;
      btn.addEventListener('click', () => {
        const cbs = this.blankCallbacks;
        this._closeBlankModal();
        cbs?.onPick?.(ch);
      });
      frag.appendChild(btn);
    }
    this.blankLetterGrid.appendChild(frag);

    this.blankCancelBtn.addEventListener('click', () => {
      const cbs = this.blankCallbacks;
      this._closeBlankModal();
      cbs?.onCancel?.();
    });

    this.blankReturnBtn.addEventListener('click', () => {
      const cbs = this.blankCallbacks;
      this._closeBlankModal();
      cbs?.onReturn?.();
    });
  }

  _bindGameButtons() {
    this.btnShuffle.addEventListener('click', () => {
      this.boardUI.shuffleRack();
      this.sound.play('select');
    });

    this.btnRecall.addEventListener('click', () => {
      this.boardUI.clearPending();
      this.sound.play('remove');
    });

    this.btnPlay.addEventListener('click', () => this._submitPlay());

    this.menuSwapBtn.addEventListener('click', () => {
      this.menuModal.classList.add('hidden');
      this._openSwapModal();
    });

    this.menuPassBtn.addEventListener('click', () => {
      this.menuModal.classList.add('hidden');
      if (this._isMyTurn()) this._applyLocalAction('ACTION_PASS', {});
    });

    this.swapCancelBtn.addEventListener('click', () => this.swapModal.classList.add('hidden'));
    this.swapModal.addEventListener('click', (e) => {
      if (e.target === this.swapModal) this.swapModal.classList.add('hidden');
    });
    this.swapConfirmBtn.addEventListener('click', () => this._submitSwap());

    this.challengeBtn.addEventListener('click', () => this._applyLocalAction('ACTION_CHALLENGE', {}));
    this.acceptEndBtn.addEventListener('click', () => this._applyLocalAction('ACTION_ACCEPT_END', {}));

    this.callBtn.addEventListener('click', () => {
      if (!this.call) return;
      if (this.call.state === 'idle') {
        if (this.room?.state !== 'connected') {
          this.showToast('Connecting…');
          return;
        }
        if (this.opponentPresence === 'offline') {
          this.showToast('Opponent offline');
          return;
        }
        this.call.startCall({ video: true });
      } else {
        this.call.endCall(true);
      }
    });

    this.acceptVoiceBtn.addEventListener('click', () => this.call?.acceptIncoming({ video: false }));
    this.acceptVideoBtn.addEventListener('click', () => this.call?.acceptIncoming({ video: true }));
    this.declineCallBtn.addEventListener('click', () => this.call?.declineIncoming());

    this.callMicBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (!this.call) return;
      this.call.toggleAudio();
      this._renderCallControls();
    });
    this.callCamBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (!this.call) return;
      await this.call.toggleVideo();
      this._renderCallControls();
    });
    this.callEndBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      this.call?.endCall(true);
    });

    this._bindDraggablePip();

    this.menuBtn.addEventListener('click', () => this._openMenuModal());
    this.menuCloseBtn.addEventListener('click', () => this.menuModal.classList.add('hidden'));
    this.menuModal.addEventListener('click', (e) => {
      if (e.target === this.menuModal) this.menuModal.classList.add('hidden');
    });

    this.shareInGameBtn.addEventListener('click', () => this.lobbyUI.copyRoomLink(this.roomId));
    this.lobbyNotifyBtn?.addEventListener('click', () => this._toggleLobbyWebPush());
    this.lobbyHiscoresBtn?.addEventListener('click', () => this._openHiscoresModal());
    this.menuHiscoresBtn?.addEventListener('click', () => {
      this.menuModal.classList.add('hidden');
      this._openHiscoresModal();
    });
    this.menuPingBtn?.addEventListener('click', () => this._pingCurrentOpponent('nudge'));
    this.gameoverPingBtn?.addEventListener('click', () => this._pingCurrentOpponent('rematch'));
    this.hiscoresCloseBtn?.addEventListener('click', () => this.hiscoresModal.classList.add('hidden'));
    this.hiscoresModal?.addEventListener('click', (e) => {
      if (e.target === this.hiscoresModal) this.hiscoresModal.classList.add('hidden');
    });
    for (const tabBtn of this.hiscoresTabs) {
      tabBtn.addEventListener('click', () => {
        this.hiscoresTab = tabBtn.dataset.tab || 'players';
        for (const b of this.hiscoresTabs) {
          const active = b === tabBtn;
          b.classList.toggle('active', active);
          b.setAttribute('aria-selected', String(active));
        }
        this._renderHiscoresBody();
      });
    }
    this.notifyToggleBtn.addEventListener('click', () => this._toggleWebPush());

    this.muteToggleBtn.addEventListener('click', () => {
      this.sound.toggleMute();
      this._renderSoundIcon();
    });

    this.leaveGameBtn.addEventListener('click', () => {
      this.menuModal.classList.add('hidden');
      this._leaveRoom(true);
    });

    this.defCloseBtn.addEventListener('click', () => this._closeDefModal());
    this.defModal.addEventListener('click', (e) => {
      if (e.target === this.defModal) this._closeDefModal();
    });

    this.rematchBtn.addEventListener('click', () => this._startRematch());
    this.gameoverCloseBtn.addEventListener('click', () => this.gameoverModal.classList.add('hidden'));
    this.gameoverLobbyBtn.addEventListener('click', () => {
      this.gameoverModal.classList.add('hidden');
      this._leaveRoom(true);
    });
  }

  _renderSoundIcon() {
    this.soundIcon.innerHTML = this.sound.muted
      ? '<polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><line x1="23" y1="9" x2="17" y2="15"/><line x1="17" y1="9" x2="23" y2="15"/>'
      : '<polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/>';
  }

  _renderNotifyButton() {
    this.notifyToggleBtn.classList.toggle('active-icon', this.pushEnabled);
    this.lobbyNotifyBtn?.classList.toggle('active-icon', this.lobbyPushEnabled || this.pushEnabled);
  }

  _getCurrentPlayerName() {
    const inputName = (this.lobbyUI?.nameInput?.value || '').trim();
    if (inputName) return inputName;
    if (this.myName && this.myName !== 'P1' && this.myName !== 'P2') return this.myName;
    try {
      return (localStorage.getItem('zach_scrabble_player_name') || '').trim();
    } catch {
      return '';
    }
  }

  async _syncLobbyPushSubscription() {
    if (!isPushSupported() || Notification.permission !== 'granted') return;
    const name = this._getCurrentPlayerName();
    if (!name) return;
    const res = await enableLobbyWebPush(name, { prompt: false });
    this.lobbyPushEnabled = res.ok;
    this._renderNotifyButton();
  }

  async _toggleLobbyWebPush() {
    const name = this._getCurrentPlayerName();
    if (this.lobbyPushEnabled) {
      await disableLobbyWebPush(name);
      this.lobbyPushEnabled = false;
      this._renderNotifyButton();
      this.showToast('Invite pings off');
      return;
    }
    if (!name) {
      this.showToast('Enter your name first');
      this.lobbyUI?.nameInput?.focus();
      return;
    }
    if (isIosNonStandalone()) {
      this.showToast('Add to Home Screen for iOS push');
      return;
    }
    try { localStorage.setItem('zach_scrabble_player_name', name); } catch { /* ignore */ }
    const res = await enableLobbyWebPush(name, { prompt: true });
    if (res.ok) {
      this.lobbyPushEnabled = true;
      this._renderNotifyButton();
      this.showToast(`Ready for pings as ${name}`);
    } else if (res.reason === 'denied') {
      this.showToast('Notifications blocked in browser');
    } else {
      this.showToast('Push unavailable');
    }
  }

  async _syncExistingPushSubscription() {
    if (!this.roomId || !isPushSupported()) return;
    if (Notification.permission !== 'granted') return;
    const res = await enableRoomWebPush(this.roomId, this.myIndex, {
      prompt: false,
      playerName: this.myName,
    });
    this.pushEnabled = res.ok;
    if (res.ok) this.lobbyPushEnabled = true;
    this._renderNotifyButton();
  }

  async _toggleWebPush() {
    if (!this.roomId) return;
    if (this.pushEnabled) {
      await disableRoomWebPush(this.roomId, this.myIndex, this.myName);
      this.pushEnabled = false;
      this.lobbyPushEnabled = false;
      this._renderNotifyButton();
      this.showToast('Push off');
      return;
    }

    if (isIosNonStandalone()) {
      this.showToast('Add to Home Screen for iOS push');
      return;
    }

    const res = await enableRoomWebPush(this.roomId, this.myIndex, {
      prompt: true,
      playerName: this.myName,
    });
    if (res.ok) {
      this.pushEnabled = true;
      this.lobbyPushEnabled = true;
      this._renderNotifyButton();
      this.showToast('Push notifications on');
    } else if (res.reason === 'denied') {
      this.showToast('Notifications blocked in browser');
    } else {
      this.showToast('Push unavailable');
    }
  }

  _formatPingResultToast(res, targetName) {
    if (res?.pushed) return `Pinged ${targetName}`;
    if (res?.reason === 'cooldown' || res?.reason === 'hourly_limit') {
      return `Wait ${res.retryAfterSec || 60}s before pinging again`;
    }
    if (res?.reason === 'not_subscribed' || res?.reason === 'no_subscription' || res?.reason === 'subscription_expired') {
      return `${targetName} hasn't enabled notifications`;
    }
    return 'Could not send ping';
  }

  async _refreshWaitingPingList() {
    if (!this.waitingPingList || !this.roomId) return;
    this.waitingPingList.innerHTML = '';
    this.waitingPingList.classList.add('hidden');
    try {
      const players = await fetchPushPlayers();
      this.pushPlayers = players;
      const myLower = (this.myName || '').trim().toLowerCase();
      const others = players.filter((n) => n.toLowerCase() !== myLower);
      if (others.length === 0) return;

      for (const targetName of others.slice(0, 8)) {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'ping-chip';
        chip.innerHTML =
          `<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 2 11 13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/></svg>` +
          `<span>Ping ${this._escape(targetName)}</span>`;
        chip.addEventListener('click', async () => {
          chip.disabled = true;
          const res = await pingPlayerForGame({
            toName: targetName,
            fromName: this.myName,
            roomId: this.roomId,
            kind: 'invite',
          });
          this.showToast(this._formatPingResultToast(res, targetName));
          if (res?.pushed) {
            chip.classList.add('pinged');
          } else {
            chip.disabled = false;
          }
        });
        this.waitingPingList.appendChild(chip);
      }
      this.waitingPingList.classList.remove('hidden');
    } catch { /* ignore */ }
  }

  async _startGameAndPingPlayer(targetName) {
    this.hiscoresModal.classList.add('hidden');
    const myName = this._getCurrentPlayerName() || 'P1';
    const mode = this.lobbyUI?.selectedMode || 'auto';
    this._startAsHost({ name: myName, mode });
    const res = await pingPlayerForGame({
      toName: targetName,
      fromName: myName,
      roomId: this.roomId,
      kind: 'invite',
    });
    this.showToast(this._formatPingResultToast(res, targetName));
  }

  async _pingCurrentOpponent(kind = 'nudge') {
    if (!this.roomId) return;
    const oppName = this.view?.players?.[1 - this.myIndex]?.name || 'Opponent';
    let res = await pingRoomOpponent(this.roomId, {
      byPlayer: this.myIndex,
      fromName: this.myName,
      kind,
    });
    // Fallback to global push directory if opponent enabled push from the lobby
    if (!res?.pushed && res?.reason === 'no_subscription' && oppName && oppName !== 'P1' && oppName !== 'P2') {
      res = await pingPlayerForGame({
        toName: oppName,
        fromName: this.myName,
        roomId: this.roomId,
        kind,
      });
    }
    this.showToast(this._formatPingResultToast(res, oppName));
  }

  // ==================== WORD DEFINITION INSPECTION ====================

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
      const valid = defaultDictionary.isLoaded() && defaultDictionary.isValidWord(word);
      this.defBody.innerHTML = `<span class="def-muted">${valid ? 'Valid SOWPODS word · no definition found.' : 'No definition found.'}</span>`;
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

  // ==================== COMPONENTS & BOOTSTRAP ====================

  _initComponents() {
    this.lobbyUI = new LobbyUI({
      onCreateRoom: ({ name, mode }) => this._startAsHost({ name, mode }),
      onStartAiGame: ({ name, mode, difficulty }) => this._startVsAi({ name, mode, difficulty }),
      onJoinRoom: ({ roomId, name }) => this._startAsGuest({ roomId, name }),
      onCancelRoom: () => this._leaveRoom(false),
      onResumeSaved: () => this._resumeSavedMatch(),
      onDiscardSaved: () => {
        this._clearSavedMatch();
        this.lobbyUI.setResumeInfo(null);
      },
      onToast: (msg) => this.showToast(msg),
    });
    this.lobbyUI.hydrateSavedName();

    this.boardUI = new BoardUI({
      viewportEl: document.getElementById('board-viewport'),
      canvasEl: document.getElementById('board-canvas'),
      gridEl: document.getElementById('board-grid'),
      rackEl: document.getElementById('rack'),
      ghostEl: document.getElementById('drag-ghost'),
      zoomToggleBtn: document.getElementById('zoom-toggle-btn'),
      onPendingChange: (pending) => this._updateMovePill(pending),
      onRequestBlankLetter: (_tile, callbacks) => this._openBlankModal(callbacks),
      onTileSound: (kind) => this.sound.play(kind),
      onInspectCell: (r, c) => this._inspectBoardCell(r, c),
    });

    this.call = new MediaCallManager({
      sendSignal: (type, payload) => this.room?.send(type, payload),
      onStateChange: (st) => this._renderCallState(st),
      onLocalStream: (stream) => {
        this.localVideoEl.srcObject = stream;
        this._renderCallControls();
      },
      onRemoteStream: (stream) => {
        this.remoteVideoEl.srcObject = stream;
        this.remoteVideoEl.play?.().catch(() => {});
        this._renderCallControls();
      },
      onRemoteMediaState: () => this._renderCallControls(),
      onError: (msg) => this.showToast(msg),
    });
  }

  _bindDraggablePip() {
    let drag = null;
    this.callPip.addEventListener('pointerdown', (e) => {
      if (e.target.closest('button')) return;
      e.preventDefault();
      try { this.callPip.setPointerCapture?.(e.pointerId); } catch { /* ignore */ }
      const parentRect = this.callPip.parentElement.getBoundingClientRect();
      const pipRect = this.callPip.getBoundingClientRect();
      drag = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        origLeft: pipRect.left - parentRect.left,
        origTop: pipRect.top - parentRect.top,
        parentW: parentRect.width,
        parentH: parentRect.height,
        pipW: pipRect.width,
        pipH: pipRect.height,
      };
      this.callPip.style.right = 'auto';
      this.callPip.style.left = `${drag.origLeft}px`;
      this.callPip.style.top = `${drag.origTop}px`;
    });

    this.callPip.addEventListener('pointermove', (e) => {
      if (!drag || e.pointerId !== drag.pointerId) return;
      e.preventDefault();
      const nx = Math.max(6, Math.min(drag.parentW - drag.pipW - 6, drag.origLeft + (e.clientX - drag.startX)));
      const ny = Math.max(6, Math.min(drag.parentH - drag.pipH - 6, drag.origTop + (e.clientY - drag.startY)));
      this.callPip.style.left = `${nx}px`;
      this.callPip.style.top = `${ny}px`;
    });

    const endDrag = (e) => {
      if (drag && e.pointerId === drag.pointerId) drag = null;
    };
    this.callPip.addEventListener('pointerup', endDrag);
    this.callPip.addEventListener('pointercancel', endDrag);
  }

  _renderCallState(st) {
    const oppName = this.view ? this.view.players[1 - this.view.myIndex]?.name : 'Opponent';
    this.callBtn.classList.toggle('in-call', st !== 'idle');

    this.incomingCallPill.classList.toggle('hidden', st !== 'incoming');
    if (st === 'incoming') {
      this.incomingCallName.textContent = oppName;
      this.sound.play('turn');
    }

    const showPip = st === 'calling' || st === 'connecting' || st === 'active';
    this.callPip.classList.toggle('hidden', !showPip);
    this.callPeerLabel.textContent = st === 'calling' ? 'Calling…' : st === 'connecting' ? 'Connecting…' : oppName;
    this._renderCallControls();
  }

  _renderCallControls() {
    if (!this.call) return;
    const micOn = this.call.audioEnabled;
    const camOn = this.call.videoEnabled;
    const hasRemoteVideo =
      this.call.state === 'active' &&
      this.call.remoteMedia.video &&
      this.call.remoteStream?.getVideoTracks()?.length > 0;
    const showAnyVideo = hasRemoteVideo || (camOn && this.call.localStream?.getVideoTracks()?.length > 0);

    this.callPip.classList.toggle('audio-only', !showAnyVideo);
    this.callAudioBadge.classList.toggle('hidden', showAnyVideo);
    this.localVideoEl.classList.toggle('hidden', !camOn || !this.call.localStream?.getVideoTracks()?.length);

    this.callMicBtn.classList.toggle('muted', !micOn);
    this.callCamBtn.classList.toggle('muted', !camOn);

    this.callMicIcon.innerHTML = micOn
      ? '<path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><line x1="12" y1="19" x2="12" y2="23"/>'
      : '<line x1="1" y1="1" x2="23" y2="23"/><path d="M9 9v3a3 3 0 0 0 5.12 2.12M15 9.34V4a3 3 0 0 0-5.94-.6"/><path d="M17 16.95A7 7 0 0 1 5 12v-2m14 0v2a7 7 0 0 1-.11 1.23"/>';

    this.callCamIcon.innerHTML = camOn
      ? '<polygon points="23 7 16 12 23 17 23 7"/><rect x="1" y="5" width="15" height="14" rx="2.5"/>'
      : '<path d="M16 16v1a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h2m5.66 0H14a2 2 0 0 1 2 2v3.34l1 1L23 7v10"/><line x1="1" y1="1" x2="23" y2="23"/>';
  }

  async _loadDictionary() {
    try {
      await defaultDictionary.load('data/words.gz');
    } catch {
      this.showToast('Dictionary error');
    }
  }

  _bootstrapFromUrlOrStorage() {
    const saved = this._loadSavedMatch();
    const urlRoom = getRoomFromLocation();

    if (urlRoom) {
      if (saved && saved.roomId === urlRoom) {
        this._resumeSavedMatch();
        return;
      }
      this.lobbyUI.showGuestInvite(urlRoom, false);
      return;
    }

    if (saved) this.lobbyUI.setResumeInfo(saved);
    this.lobbyUI.showHome();
    this._syncLobbyPushSubscription();
  }

  // ==================== ROOM LIFECYCLE ====================

  _setUrlRoom(roomId) {
    if (roomId) {
      history.replaceState(null, '', `#room=${encodeURIComponent(roomId)}`);
    } else {
      history.replaceState(null, '', window.location.pathname + window.location.search);
    }
  }

  _updateOnlineControlsVisibility() {
    const hideOnline = this.isAiGame;
    this.callBtn?.classList.toggle('hidden', hideOnline);
    this.shareInGameBtn?.classList.toggle('hidden', hideOnline);
    this.menuPingBtn?.classList.toggle('hidden', hideOnline);
    this.notifyToggleBtn?.classList.toggle('hidden', hideOnline);
    this.gameoverPingBtn?.classList.toggle('hidden', hideOnline);
  }

  _clearAiTimer() {
    if (this.aiTimer) {
      clearTimeout(this.aiTimer);
      this.aiTimer = null;
    }
  }

  _startVsAi({ name, mode = 'auto', difficulty = 'medium', resumeState = null, resumeSeries = null }) {
    this._destroyRoom();
    this._clearAiTimer();
    this.isAiGame = true;
    this.aiDifficulty = AI_DIFFICULTIES[difficulty] ? difficulty : 'medium';
    const aiCfg = AI_DIFFICULTIES[this.aiDifficulty];

    this.role = 'ai';
    this.myIndex = 0;
    this.myName = name || 'P1';
    this.mode = mode || 'auto';
    this.roomId = null;
    this.lastRenderedSeq = 0;
    this.displayedScores = [0, 0];
    this.pushEnabled = false;
    this.rematchRequested = false;
    this.roomSeries = resumeSeries || {
      names: [this.myName, aiCfg.name],
      wins: [0, 0],
      draws: 0,
      gamesPlayed: 0,
      countedGameIds: [],
      bestWord: null,
      bestGame: null,
    };

    this._setUrlRoom(null);
    this._updateOnlineControlsVisibility();

    const state =
      resumeState ||
      Object.assign(
        createGame({
          roomId: `AI-${this.aiDifficulty.toUpperCase()}`,
          hostName: this.myName,
          guestName: aiCfg.name,
          mode: this.mode,
        }),
        { guestJoined: true }
      );

    this.canonicalState = state;
    this.view = serializeForPlayer(state, 0);
    this._saveMatch();
    this._showGameScreen();
    this._renderView(this.view);
    this._maybeScheduleAiTurn();
  }

  _updateLocalAiSeries(state) {
    if (!this.isAiGame || !state) return;
    if (!this.roomSeries) {
      this.roomSeries = {
        names: [state.players[0].name, state.players[1].name],
        wins: [0, 0],
        draws: 0,
        gamesPlayed: 0,
        countedGameIds: [],
        bestWord: null,
        bestGame: null,
      };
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

  _maybeScheduleAiTurn() {
    this._clearAiTimer();
    if (!this.isAiGame || !this.canonicalState) return;
    if (this.canonicalState.status !== 'playing' || this.canonicalState.turn !== 1) return;
    this.aiTimer = setTimeout(() => {
      this.aiTimer = null;
      this._runAiTurn();
    }, 650);
  }

  async _runAiTurn() {
    if (!this.isAiGame || !this.canonicalState) return;
    const state = this.canonicalState;
    if (state.status !== 'playing' || state.turn !== 1) return;

    if (!defaultDictionary.isLoaded()) {
      try {
        await defaultDictionary.load('data/words.gz');
      } catch {
        this.showToast('Dictionary error');
        return;
      }
    }

    // Re-check after async dictionary load in case user left the game
    if (!this.isAiGame || this.canonicalState !== state) return;

    // Challenge-mode adjudication when player went out or played an invalid word
    if (state.pendingEndGame) {
      const invalid = (state.lastMove?.words || []).filter((w) => !defaultDictionary.isValidWord(w));
      const res =
        invalid.length > 0
          ? applyChallenge(state, 1, defaultDictionary)
          : acceptPendingEndGame(state, 1);
      if (res?.ok) {
        if (invalid.length > 0) this.showToast(`AI challenged: ${invalid.join(', ')}`);
        this._commitCanonicalState(res.state, null);
      }
      return;
    }

    if (state.mode === 'challenge' && state.lastMove?.challengeable && state.lastMove.type === 'play') {
      const invalid = (state.lastMove.words || []).filter((w) => !defaultDictionary.isValidWord(w));
      if (invalid.length > 0) {
        const chalRes = applyChallenge(state, 1, defaultDictionary);
        if (chalRes?.ok) {
          this.showToast(`AI challenged: ${invalid.join(', ')}`);
          this._commitCanonicalState(chalRes.state, null);
          return;
        }
      }
    }

    const aiName = state.players[1]?.name || 'AI';
    const act = chooseAiAction(state, 1, defaultDictionary, this.aiDifficulty);
    let res;
    if (act.type === 'play') {
      res = applyPlay(state, 1, act.placements, defaultDictionary);
    } else if (act.type === 'swap') {
      res = applySwap(state, 1, act.tileIds);
      if (res?.ok) this.showToast(`${aiName} swapped ${act.tileIds.length}`);
    } else {
      res = applyPass(state, 1);
      if (res?.ok) this.showToast(`${aiName} passed`);
    }

    if (!res?.ok) {
      res = applyPass(state, 1);
    }
    if (res?.ok) {
      this._commitCanonicalState(res.state, null);
    }
  }

  _startAsHost({ name, mode, resumeRoomId = null, resumeState = null }) {
    this._destroyRoom();
    this._clearAiTimer();
    this.isAiGame = false;
    this.aiDifficulty = null;
    this._updateOnlineControlsVisibility();
    this.role = 'host';
    this.myIndex = 0;
    if (this.call) this.call.isPolite = false;
    this.myName = name || 'P1';
    this.mode = mode || 'auto';
    this.roomId = resumeRoomId || generateRoomCode();
    this.lastRenderedSeq = 0;
    this.pushEnabled = false;

    this._setUrlRoom(this.roomId);

    if (resumeState) {
      this.canonicalState = resumeState;
      this.view = serializeForPlayer(resumeState, 0);
      if (resumeState.guestJoined) {
        this._showGameScreen();
        this._renderView(this.view);
      } else {
        this.lobbyUI.show();
        this.gameScreen.classList.add('hidden');
        this.lobbyUI.showHostWaiting({ roomId: this.roomId, mode: this.mode });
        this._refreshWaitingPingList();
      }
    } else {
      // Seed canonical room state right away so Guest can join & play even if Host locks phone!
      const fresh = createGame({
        roomId: this.roomId,
        hostName: this.myName,
        guestName: 'P2',
        mode: this.mode,
      });
      fresh.guestJoined = false;
      this.canonicalState = fresh;
      this.view = serializeForPlayer(fresh, 0);
      this._saveMatch();

      this.lobbyUI.show();
      this.gameScreen.classList.add('hidden');
      this.lobbyUI.showHostWaiting({ roomId: this.roomId, mode: this.mode });
      this._refreshWaitingPingList();
    }

    this._connectRoom(true);
  }

  _startAsGuest({ roomId, name, resumeState = null }) {
    this._destroyRoom();
    this._clearAiTimer();
    this.isAiGame = false;
    this.aiDifficulty = null;
    this._updateOnlineControlsVisibility();
    this.role = 'guest';
    this.myIndex = 1;
    if (this.call) this.call.isPolite = true;
    this.myName = name || 'P2';
    this.roomId = roomId;
    this.lastRenderedSeq = 0;
    this.pushEnabled = false;

    this._setUrlRoom(this.roomId);

    if (resumeState) {
      this.canonicalState = resumeState;
      this.view = serializeForPlayer(resumeState, 1);
      this._showGameScreen();
      this._renderView(this.view);
    } else {
      this.canonicalState = null;
      this.view = null;
      this.lobbyUI.show();
      this.gameScreen.classList.add('hidden');
      this.lobbyUI.showGuestInvite(roomId, true);
    }

    this._connectRoom(false);
  }

  _resumeSavedMatch() {
    const saved = this._loadSavedMatch();
    if (!saved) return;
    if (saved.role === 'ai') {
      this._startVsAi({
        name: saved.name,
        mode: saved.state?.mode || 'auto',
        difficulty: saved.aiDifficulty || 'medium',
        resumeState: saved.state || null,
        resumeSeries: saved.series || null,
      });
    } else if (saved.role === 'host') {
      this._startAsHost({
        name: saved.name,
        mode: saved.state?.mode || 'auto',
        resumeRoomId: saved.roomId,
        resumeState: saved.state || null,
      });
    } else {
      this._startAsGuest({
        roomId: saved.roomId,
        name: saved.name,
        resumeState: saved.state || null,
      });
    }
  }

  _leaveRoom(clearSaved) {
    this.call?.endCall(true);
    this._clearAiTimer();
    this._destroyRoom();
    if (clearSaved) this._clearSavedMatch();
    this.isAiGame = false;
    this.aiDifficulty = null;
    this._updateOnlineControlsVisibility();
    this.role = null;
    this.roomId = null;
    this.canonicalState = null;
    this.view = null;
    this.opponentPresence = 'offline';
    this.roomSeries = null;
    this.pushEnabled = false;
    this.rematchRequested = false;
    this._setUrlRoom(null);
    this.gameScreen.classList.add('hidden');
    this.lobbyUI.show();
    this.lobbyUI.setResumeInfo(this._loadSavedMatch());
    this.lobbyUI.showHome();
  }

  _clearPendingSync() {
    this.pendingSync = null;
    this.syncRetryDelay = 1500;
    if (this.syncRetryTimer) {
      clearTimeout(this.syncRetryTimer);
      this.syncRetryTimer = null;
    }
  }

  _destroyRoom() {
    this._clearPendingSync();
    if (this.room) {
      this.room.destroy();
      this.room = null;
    }
  }

  _isPresent() {
    return document.visibilityState === 'visible' && document.hasFocus();
  }

  _connectRoom(pushInitialHostState) {
    this.room = new CloudRoomSession({
      roomId: this.roomId,
      playerIndex: this.myIndex,
      isPresent: () => this._isPresent(),
      onConnectionChange: (st) => {
        this.lobbyUI.setRelayStatus({ connectedBrokers: st === 'connected' ? 1 : 0, totalBrokers: 1 });
      },
      onPresence: (presence) => {
        this.opponentPresence = presence?.[1 - this.myIndex] || 'offline';
      },
      onSeries: (series) => {
        this.roomSeries = series;
        this._renderSeriesUi();
      },
      onInit: (serverState) => this._handleRoomInit(serverState, pushInitialHostState),
      onStateSync: (serverState, opts) => this._handleIncomingState(serverState, opts),
      onRelay: (msg) => {
        if (msg?.type && msg.type.startsWith('CALL_')) {
          this.call?.handleSignal(msg.type, msg.payload);
        }
      },
    });
    this.room.start();
    this._syncExistingPushSubscription();
  }

  async _handleRoomInit(serverState, pushInitialHostState) {
    // 1. Local unsynced offline move is strictly ahead of server for the same match -> flush it
    if (
      serverState &&
      this.canonicalState &&
      serverState.gameId === this.canonicalState.gameId &&
      this.canonicalState.seq > serverState.seq
    ) {
      if (!this.pendingSync) {
        this.pendingSync = {
          state: this.canonicalState,
          notify: this._buildNotifyPayload(this.canonicalState),
          prevGameId: null,
        };
      }
      this._flushPendingSync();
      return;
    }

    // 2. Server already has an existing, newer, or different match state
    if (serverState && (!this.canonicalState || serverState.seq >= this.canonicalState.seq || serverState.gameId !== this.canonicalState.gameId)) {
      this._clearPendingSync();
      this.canonicalState = serverState;

      // Guest joining a newly created room (works even while Host is offline!)
      if (this.role === 'guest' && !serverState.guestJoined) {
        const next = structuredClone(serverState);
        next.players[1].name = this.myName || 'P2';
        next.guestJoined = true;
        next.seq += 1;
        this._commitCanonicalState(next, {
          title: `${next.players[1].name} joined Scrabble`,
          body: next.turn === 0 ? 'Your turn to open' : `Waiting for ${next.players[1].name}`,
        });
        return;
      }

      if (serverState.guestJoined || this.role === 'guest') {
        this._applySyncedState(serverState);
      }
      return;
    }

    // 3. Brand-new room (or host reconnecting before initial state reached DO) -> persist state
    if (this.role === 'host' && this.canonicalState && (pushInitialHostState || !serverState)) {
      this.pendingSync = { state: this.canonicalState, notify: null, prevGameId: null };
      this._flushPendingSync();
      return;
    }

    // 4. Guest opened a room code before Host created it -> keep waiting
    if (this.role === 'guest' && !serverState) {
      this.lobbyUI.showGuestInvite(this.roomId, true);
    }
  }

  _handleIncomingState(serverState, { force = false } = {}) {
    if (!serverState) return;
    if (
      !force &&
      this.canonicalState &&
      serverState.gameId === this.canonicalState.gameId &&
      serverState.seq <= this.canonicalState.seq
    ) {
      return;
    }
    this._clearPendingSync();
    this._applySyncedState(serverState);
    if (force) {
      this.showToast('Synced latest move');
    }
  }

  _applySyncedState(state) {
    this.canonicalState = state;
    this.view = serializeForPlayer(state, this.myIndex);
    this.rematchRequested = false;
    this._saveMatch();
    if (state.guestJoined || this.role === 'guest') {
      this._showGameScreen();
      this._renderView(this.view);
    }
  }

  async _commitCanonicalState(nextState, notifyInfo, prevGameId = null) {
    this.canonicalState = nextState;
    this.view = serializeForPlayer(nextState, this.myIndex);
    if (this.isAiGame) {
      this.rematchRequested = false;
      this._updateLocalAiSeries(nextState);
    }
    this._saveMatch();
    this._showGameScreen();
    this._renderView(this.view);

    if (this.isAiGame) {
      this._maybeScheduleAiTurn();
      return;
    }

    this.pendingSync = { state: nextState, notify: notifyInfo, prevGameId };
    this.syncRetryDelay = 1500;
    await this._flushPendingSync(true);
  }

  async _flushPendingSync(showToastOnFail = false) {
    if (!this.pendingSync || !this.room || this.syncInFlight) return;
    if (this.syncRetryTimer) {
      clearTimeout(this.syncRetryTimer);
      this.syncRetryTimer = null;
    }

    const job = this.pendingSync;
    this.syncInFlight = true;
    try {
      const res = await this.room.syncState(job.state, job.notify, job.prevGameId);
      if (this.pendingSync === job) {
        this._clearPendingSync();
      }
      if (res?.ok) {
        this.rematchRequested = false;
      }
    } catch {
      if (showToastOnFail) {
        this.showToast('Offline — will sync when connected');
      }
      if (this.pendingSync === job && this.room) {
        const delay = this.syncRetryDelay;
        this.syncRetryDelay = Math.min(15000, Math.round(this.syncRetryDelay * 1.8));
        this.syncRetryTimer = setTimeout(() => {
          this.syncRetryTimer = null;
          this._flushPendingSync(false);
        }, delay);
      }
    } finally {
      this.syncInFlight = false;
      if (this.pendingSync && this.pendingSync !== job && !this.syncRetryTimer) {
        this._flushPendingSync(false);
      }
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
    if (!this.canonicalState || this.rematchRequested) return;
    this.rematchRequested = true;
    this.rematchBtn.disabled = true;

    const prevGameId = this.canonicalState.gameId;
    const prevFirst = this.canonicalState.history?.[0]?.playerIndex ?? 0;
    const next = createGame({
      roomId: this.isAiGame ? `AI-${(this.aiDifficulty || 'medium').toUpperCase()}` : this.roomId,
      hostName: this.canonicalState.players[0].name,
      guestName: this.canonicalState.players[1].name,
      mode: this.canonicalState.mode,
      startingPlayer: 1 - prevFirst,
    });
    next.guestJoined = true;
    this.gameoverModal.classList.add('hidden');
    this.boardUI.clearPending();
    this.lastRenderedSeq = 0;
    this.displayedScores = [0, 0];
    this._commitCanonicalState(
      next,
      this.isAiGame
        ? null
        : {
            title: `${this.myName} started a rematch`,
            body: next.turn === 1 - this.myIndex ? 'Your turn to open' : 'New game started',
          },
      prevGameId
    );
  }

  // ==================== PLAYER ACTIONS (WORKS ONLINE OR OFFLINE ASYNC) ====================

  _isMyTurn() {
    return (
      this.view &&
      this.view.status === 'playing' &&
      this.view.turn === this.view.myIndex &&
      !this.view.pendingEndGame
    );
  }

  _applyLocalAction(type, payload) {
    if (!this.canonicalState) return;

    let res;
    if (type === 'ACTION_PLAY') {
      res = applyPlay(this.canonicalState, this.myIndex, payload.placements, defaultDictionary);
    } else if (type === 'ACTION_SWAP') {
      res = applySwap(this.canonicalState, this.myIndex, payload.tileIds);
    } else if (type === 'ACTION_PASS') {
      res = applyPass(this.canonicalState, this.myIndex);
    } else if (type === 'ACTION_CHALLENGE') {
      res = applyChallenge(this.canonicalState, this.myIndex, defaultDictionary);
    } else if (type === 'ACTION_ACCEPT_END') {
      res = acceptPendingEndGame(this.canonicalState, this.myIndex);
    }

    if (!res) return;
    if (!res.ok) {
      this.showToast(res.error);
      return;
    }

    if (type === 'ACTION_PLAY') {
      this.boardUI.clearPending();
      this.sound.play('submit');
    }

    const notify = this._buildNotifyPayload(res.state);
    this._commitCanonicalState(res.state, notify);
  }

  _submitPlay() {
    if (!this._isMyTurn()) return;
    const pending = this.boardUI.getPendingPlacements();
    if (pending.length === 0) return;

    const placements = pending.map((p) => ({
      row: p.row,
      col: p.col,
      tileId: p.tile.id,
      assignedLetter: p.tile.isBlank ? p.tile.assignedLetter : undefined,
    }));
    this._applyLocalAction('ACTION_PLAY', { placements });
  }

  // ==================== RENDERING ====================

  _showGameScreen() {
    this.lobbyUI.hide();
    this.gameScreen.classList.remove('hidden');
  }

  _animateScoreCounter(el, fromVal, toVal) {
    if (fromVal === toVal) {
      el.textContent = String(toVal);
      return;
    }
    el.classList.add('score-bump');
    const start = performance.now();
    const duration = 380;
    const step = (now) => {
      const t = Math.min(1, (now - start) / duration);
      const eased = 1 - Math.pow(1 - t, 3);
      el.textContent = String(Math.round(fromVal + (toVal - fromVal) * eased));
      if (t < 1) {
        requestAnimationFrame(step);
      } else {
        el.textContent = String(toVal);
        setTimeout(() => el.classList.remove('score-bump'), 140);
      }
    };
    requestAnimationFrame(step);
  }

  _renderView(view) {
    if (!view) return;

    const isFreshUpdate = view.seq > this.lastRenderedSeq && this.lastRenderedSeq > 0;
    const isNewTurnForMe =
      isFreshUpdate &&
      view.status === 'playing' &&
      view.turn === view.myIndex;
    this.lastRenderedSeq = view.seq;

    if (view.lastMove?.playerIndex === view.myIndex && view.lastMove?.type === 'play') {
      this.boardUI.pending = [];
    }

    this.hudP0Name.textContent = view.players[0].name;
    this.hudP1Name.textContent = view.players[1].name;

    const s0 = view.players[0].score;
    const s1 = view.players[1].score;
    if (isFreshUpdate) {
      this._animateScoreCounter(this.hudP0Score, this.displayedScores[0], s0);
      this._animateScoreCounter(this.hudP1Score, this.displayedScores[1], s1);
    } else {
      this.hudP0Score.textContent = String(s0);
      this.hudP1Score.textContent = String(s1);
    }
    this.displayedScores = [s0, s1];

    this.hudP0.classList.toggle('active-turn', view.status === 'playing' && view.turn === 0);
    this.hudP1.classList.toggle('active-turn', view.status === 'playing' && view.turn === 1);

    this.boardUI.setGameState(view);

    if (isFreshUpdate && view.lastMove?.type === 'play' && view.lastMove.score > 0) {
      this.boardUI.animatePlayFeedback({
        placements: view.lastMove.placements || [],
        score: view.lastMove.score,
        isBingo: view.lastMove.isBingo,
        isMine: view.lastMove.playerIndex === view.myIndex,
      });
    }

    this._updateChallengePill();
    this._updateMovePill(this.boardUI.getPendingPlacements());

    if (isNewTurnForMe) {
      this.sound.play('turn');
    }

    if (view.status === 'finished') {
      this._showGameOverModal(view);
    } else {
      this.gameoverModal.classList.add('hidden');
    }
  }

  _updateChallengePill() {
    const canChallenge =
      this.view &&
      this.view.status === 'playing' &&
      this.view.mode === 'challenge' &&
      this.view.turn === this.view.myIndex &&
      this.view.lastMove?.challengeable;

    if (!canChallenge) {
      this.challengePill.classList.add('hidden');
      return;
    }

    this.challengeWordEl.textContent = this.view.lastMove.words.join(' · ');
    this.acceptEndBtn.classList.toggle('hidden', !this.view.pendingEndGame);
    this.challengePill.classList.remove('hidden');
  }

  _updateMovePill(pending) {
    if (!this.view || pending.length === 0) {
      this.movePill.classList.add('hidden');
      this.btnPlay.disabled = true;
      return;
    }

    this.movePill.classList.remove('hidden');
    this.btnPlay.disabled = !this._isMyTurn();
  }

  // ==================== MODALS ====================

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
      const letter = tile.isBlank ? '?' : tile.letter;
      const pts = tile.isBlank ? '' : `<span class="rack-pts">${tile.points}</span>`;
      btn.innerHTML = `${letter}${pts}`;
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
    this.infoRoomCode.textContent = this.isAiGame
      ? (AI_DIFFICULTIES[this.aiDifficulty]?.name || 'AI')
      : (this.roomId || '----');
    this.infoBagCount.textContent = `${this.view.bagCount} left`;
    this._renderSoundIcon();
    this._renderNotifyButton();

    const myTurn = this._isMyTurn();
    this.menuSwapBtn.disabled = !myTurn || this.view.bagCount < MIN_BAG_FOR_SWAP;
    this.menuPassBtn.disabled = !myTurn;

    this._renderSeriesUi();

    this.historyList.innerHTML = '';
    const reversed = (this.view.history || []).slice().reverse();
    for (const h of reversed) {
      const row = document.createElement('div');
      row.className = 'history-item';
      if (h.type === 'play') {
        row.innerHTML = `<span>${this._escape(h.playerName)} · <span class="history-words">${this._escape(h.words.join(' '))}</span></span><span class="history-pts">+${h.score}</span>`;
      } else if (h.type === 'swap') {
        row.innerHTML = `<span>${this._escape(h.playerName)}</span><span class="history-pts">⇄ ${h.count}</span>`;
      } else if (h.type === 'pass') {
        row.innerHTML = `<span>${this._escape(h.playerName)}</span><span class="history-pts">⏭</span>`;
      } else if (h.type === 'challenge_success') {
        row.innerHTML = `<span>${this._escape(h.playerName)} · ${this._escape(h.invalidWords.join(' '))}</span><span class="history-pts">×</span>`;
      } else if (h.type === 'challenge_fail') {
        row.innerHTML = `<span>${this._escape(h.playerName)}</span><span class="history-pts">!×</span>`;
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
      row.innerHTML = `<span><strong>${this._escape(p.name)}</strong></span><strong style="font-size:22px;font-variant-numeric:tabular-nums">${p.score}</strong>`;
      this.gameoverScores.appendChild(row);
    }

    this._renderSeriesUi();
    this.rematchBtn.disabled = this.rematchRequested;
    this.gameoverModal.classList.remove('hidden');
  }

  // ==================== SERIES SCOREBOARD & GLOBAL HIGH SCORES ====================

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
            ? `${this._escape(n0)} ${s.wins[0]} – ${s.wins[1]} ${this._escape(n1)}${s.draws ? ` (${s.draws}T)` : ''}`
            : 'Room best';
        const bestText = s.bestWord
          ? `Best: <strong>${this._escape(s.bestWord.word)}</strong> +${s.bestWord.score}`
          : s.bestGame
            ? `High: <strong>${s.bestGame.score}</strong>`
            : '';
        this.menuSeriesStrip.innerHTML = `<span class="series-record">${recText}</span><span class="series-best">${bestText}</span>`;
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

        row.innerHTML =
          `<span class="hiscore-rank">${idx + 1}</span>` +
          `<div class="hiscore-main"><span class="hiscore-title">${this._escape(p.name)}</span>` +
          `<span class="hiscore-sub">Best ${p.bestScore} · Avg ${p.avgScore}</span></div>` +
          `<div class="hiscore-right"><span class="hiscore-val">${record}</span></div>`;

        if (canPing) {
          const pingBtn = document.createElement('button');
          pingBtn.type = 'button';
          pingBtn.className = 'hiscore-ping-btn';
          pingBtn.setAttribute('aria-label', `Ping ${p.name} for a new game`);
          pingBtn.title = `Ping ${p.name} for a new game`;
          pingBtn.innerHTML =
            '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 2 11 13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/></svg>';
          pingBtn.addEventListener('click', () => this._startGameAndPingPlayer(p.name));
          row.querySelector('.hiscore-right').appendChild(pingBtn);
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
        row.innerHTML =
          `<span class="hiscore-rank">${idx + 1}</span>` +
          `<div class="hiscore-main"><span class="hiscore-title">${this._escape(w.word)}</span>` +
          `<span class="hiscore-sub">${this._escape(w.playerName)}</span></div>` +
          `<span class="hiscore-val">+${w.score}</span>`;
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
      row.innerHTML =
        `<span class="hiscore-rank">${idx + 1}</span>` +
        `<div class="hiscore-main"><span class="hiscore-title">${this._escape(g.playerName)}</span>` +
        `<span class="hiscore-sub">vs ${this._escape(g.opponentName)} (${g.opponentScore})</span></div>` +
        `<span class="hiscore-val">${g.score}</span>`;
      this.hiscoresBody.appendChild(row);
    });
  }

  // ==================== PERSISTENCE & UTILS ====================

  _saveMatch() {
    if (!this.role || (!this.roomId && !this.isAiGame)) return;
    try {
      const p0 = this.view?.players?.[0];
      const p1 = this.view?.players?.[1];
      const summary = p0 && p1 ? `${p0.name} ${p0.score}–${p1.score} ${p1.name}` : (this.roomId || 'AI');
      localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({
          roomId: this.roomId,
          role: this.role,
          aiDifficulty: this.aiDifficulty,
          name: this.myName,
          summary,
          savedAt: Date.now(),
          state: this.canonicalState,
          series: this.isAiGame ? this.roomSeries : null,
        })
      );
    } catch { /* ignore */ }
  }

  _loadSavedMatch() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      return parsed?.roomId || parsed?.role === 'ai' ? parsed : null;
    } catch {
      return null;
    }
  }

  _clearSavedMatch() {
    try { localStorage.removeItem(STORAGE_KEY); } catch { /* ignore */ }
  }

  showToast(message) {
    this.toastEl.textContent = message;
    this.toastEl.classList.remove('hidden');
    clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => this.toastEl.classList.add('hidden'), 2200);
  }

  _escape(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }
}

window.addEventListener('DOMContentLoaded', () => {
  window.__scrabbleApp = new ScrabbleApp();
});
