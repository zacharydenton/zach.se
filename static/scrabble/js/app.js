// Main Application Controller for Mobile-First Async + Real-Time Scrabble
// Powered by Cloudflare Durable Object (presence, durable async state, Web Push) + WebRTC media calls.

import { MIN_BAG_FOR_SWAP } from './constants.js';
import { defaultDictionary } from './dictionary.js';
import {
  createGame,
  applyPlay,
  applySwap,
  applyPass,
  applyChallenge,
  acceptPendingEndGame,
  serializeForPlayer,
} from './game.js';
import { AI_DIFFICULTIES, chooseAiAction } from './ai.js';
import { extractWordsAtCell, fetchDefinition } from './definitions.js';
import { generateRoomCode, getRoomFromLocation } from './room-code.js';
import { BoardUI } from './board-ui.js';
import { LobbyUI } from './lobby-ui.js';
import { MediaCallManager } from './call.js';
import { LanLobby } from './lan-lobby.js';
import { applyAction } from './replay.js';
import { validateGameState, validatePlayerView, isFreshGame } from './state-schema.js';
import {
  CloudRoomSession,
  enableRoomWebPush,
  disableRoomWebPush,
  enableLobbyWebPush,
  disableLobbyWebPush,
  fetchPushPlayers,
  inviteToRoom,
  pingRoomOpponent,
  fetchGlobalHiscores,
  isPushSupported,
  isIosNonStandalone,
} from './cloud-room.js';

const STORAGE_KEY = 'zach_scrabble_saved_match_v2';
const MUTE_KEY = 'zach_scrabble_muted';

// Build DOM from text only: children are strings (rendered as text) or Nodes. Never parses HTML.
function h(tag, className, ...children) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    el.append(child instanceof Node ? child : String(child));
  }
  return el;
}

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
    this.role = null; // 'host' | 'guest' | 'ai' | 'passplay' | 'lan-host' | 'lan-guest'
    this.localKind = null; // null = online room; see isLocalGame
    this.lanSession = null;
    this.lanResume = null;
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

    // Actions applied locally but not yet accepted by the server: { baseGameId, baseSeq, actions, notify }
    this.outbox = null;
    this.syncRetryTimer = null;
    this.syncRetryDelay = 1500;
    this.syncInFlight = false;
    this.syncWaiters = [];

    window.addEventListener('online', () => {
      if (this.outbox) this._flushOutbox();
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

    // Pass & Play
    this.passShield = document.getElementById('pass-shield');
    this.passShieldPrev = document.getElementById('pass-shield-prev');
    this.passShieldNext = document.getElementById('pass-shield-next');
    this.passShieldReadyBtn = document.getElementById('pass-shield-ready-btn');
    this.passplayModal = document.getElementById('passplay-modal');
    this.ppP1Input = document.getElementById('pp-p1-input');
    this.ppP2Input = document.getElementById('pp-p2-input');
    this.ppStartBtn = document.getElementById('pp-start-btn');
    this.ppCancelBtn = document.getElementById('pp-cancel-btn');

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

    this.passShieldReadyBtn?.addEventListener('click', () => this._hidePassShield());
    this.ppCancelBtn?.addEventListener('click', () => this.passplayModal.classList.add('hidden'));
    this.passplayModal?.addEventListener('click', (e) => {
      if (e.target === this.passplayModal) this.passplayModal.classList.add('hidden');
    });
    this.ppStartBtn?.addEventListener('click', () => {
      this.passplayModal.classList.add('hidden');
      this._startPassPlay({
        names: [this.ppP1Input.value, this.ppP2Input.value],
        mode: this.lobbyUI?.selectedMode || 'auto',
      });
    });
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
    } else if (res.reason === 'name_taken') {
      this.showToast('Name in use on another device');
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
    if (res?.reason === 'offline') return 'Offline — try again when connected';
    if (res?.reason === 'room_full') return 'Room already has two players';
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
          `<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 2 11 13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/></svg>`;
        chip.append(h('span', '', `Ping ${targetName}`));
        chip.addEventListener('click', async () => {
          chip.disabled = true;
          await this._waitForSync();
          const res = await inviteToRoom(this.roomId, targetName);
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
    const roomId = this.roomId;
    // The invite is sent by the room itself, so the room must exist on the server first
    await this._waitForSync();
    if (this.roomId !== roomId) return;
    const res = await inviteToRoom(roomId, targetName);
    this.showToast(this._formatPingResultToast(res, targetName));
  }

  async _pingCurrentOpponent(kind = 'nudge') {
    if (!this.roomId) return;
    const oppName = this.view?.players?.[1 - this.myIndex]?.name || 'Opponent';
    // The server falls back to the global push directory if the opponent enabled pings from the lobby
    const res = await pingRoomOpponent(this.roomId, { byPlayer: this.myIndex, kind });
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
      onOpenLan: ({ name, mode }) => this._openLan({ name, mode }),
      onOpenPassPlay: () => this._openPassPlayModal(),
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

    this.lanLobby = new LanLobby({
      onConnected: (info) => this._onLanConnected(info),
      onCancel: () => {
        if (this.localKind) this._enterMode(null, null);
        this.lanResume = null;
        this.lobbyUI.setResumeInfo(this._loadSavedMatch());
        this.lobbyUI.showHome();
      },
      onToast: (msg) => this.showToast(msg),
    });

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

  // Local kinds never touch the network: 'ai' | 'passplay' | 'lan-host' | 'lan-guest' (null = online room)
  get isAiGame() {
    return this.localKind === 'ai';
  }

  get isLocalGame() {
    return this.localKind !== null;
  }

  _setUrlRoom(roomId) {
    if (roomId) {
      history.replaceState(null, '', `#room=${encodeURIComponent(roomId)}`);
    } else {
      history.replaceState(null, '', window.location.pathname + window.location.search);
    }
  }

  _updateOnlineControlsVisibility() {
    const hideOnline = this.isLocalGame;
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

  // Common reset before entering any game mode
  _enterMode(localKind, role) {
    this._destroyRoom();
    this._closeLan();
    this._clearAiTimer();
    this._hidePassShield();
    this.localKind = localKind;
    this.role = role;
    if (localKind !== 'ai') this.aiDifficulty = null;
    this.lastRenderedSeq = 0;
    this.displayedScores = [0, 0];
    this.pushEnabled = false;
    this.rematchRequested = false;
    this.canonicalState = null;
    this.view = null;
    this._updateOnlineControlsVisibility();
  }

  _emptySeries(names) {
    return {
      names,
      wins: [0, 0],
      draws: 0,
      gamesPlayed: 0,
      countedGameIds: [],
      bestWord: null,
      bestGame: null,
    };
  }

  _startVsAi({ name, mode = 'auto', difficulty = 'medium', resumeState = null, resumeSeries = null }) {
    this._enterMode('ai', 'ai');
    this.aiDifficulty = AI_DIFFICULTIES[difficulty] ? difficulty : 'medium';
    const aiCfg = AI_DIFFICULTIES[this.aiDifficulty];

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
        }),
        { guestJoined: true }
      );
    this._commitLocalState(state);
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
      Object.assign(createGame({ roomId: 'PASS', hostName: n0, guestName: n1, mode: this.mode }), {
        guestJoined: true,
      });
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

    if (this.localKind === 'ai') this._maybeScheduleAiTurn();
    if (this.localKind === 'lan-host') this._sendLanView();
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
        this._commitLocalState(res.state);
      }
      return;
    }

    if (state.mode === 'challenge' && state.lastMove?.challengeable && state.lastMove.type === 'play') {
      const invalid = (state.lastMove.words || []).filter((w) => !defaultDictionary.isValidWord(w));
      if (invalid.length > 0) {
        const chalRes = applyChallenge(state, 1, defaultDictionary);
        if (chalRes?.ok) {
          this.showToast(`AI challenged: ${invalid.join(', ')}`);
          this._commitLocalState(chalRes.state);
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
      this._commitLocalState(res.state);
    }
  }

  // ==================== PASS & PLAY SHIELD ====================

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
  }

  // ==================== LAN (ZERO-INTERNET WEBRTC) ====================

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
          createGame({ roomId: 'LAN', hostName: myName, guestName: peerName || 'P2', mode }),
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
    this.lanSession.send('LAN_VIEW', {
      view: serializeForPlayer(this.canonicalState, 1),
      series: this.roomSeries,
    });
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

  // ==================== ONLINE ROOMS ====================

  _startAsHost({ name, mode, resumeRoomId = null, resumeState = null, resumeOutbox = null }) {
    this._enterMode(null, 'host');
    this.myIndex = 0;
    if (this.call) this.call.isPolite = false;
    this.myName = name || 'P1';
    this.mode = mode || 'auto';
    this.roomId = resumeRoomId || generateRoomCode();

    this._setUrlRoom(this.roomId);

    if (resumeState) {
      this.canonicalState = resumeState;
      this.outbox = resumeOutbox;
      this.view = serializeForPlayer(resumeState, 0);
      if (resumeState.guestJoined !== false) {
        this._showGameScreen();
        this._renderView(this.view);
      } else {
        this._showHostWaiting();
      }
    } else {
      // Create the room's first game locally so the Guest can join & play even if the Host locks their
      // phone; it reaches the server as a NEW_GAME action as soon as we're online.
      const fresh = createGame({
        roomId: this.roomId,
        hostName: this.myName,
        guestName: 'P2',
        mode: this.mode,
      });
      fresh.guestJoined = false;
      const res = applyAction(null, { type: 'NEW_GAME', state: fresh }, { roomId: this.roomId });
      this._queueOnlineAction({ type: 'NEW_GAME', state: fresh }, null, res.state, null);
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

    this._setUrlRoom(this.roomId);

    if (resumeState) {
      this.canonicalState = resumeState;
      this.outbox = resumeOutbox;
      this.view = serializeForPlayer(resumeState, 1);
      this._showGameScreen();
      this._renderView(this.view);
    } else {
      this.lobbyUI.show();
      this.gameScreen.classList.add('hidden');
      this.lobbyUI.showGuestInvite(roomId, true);
    }

    this._connectRoom();
  }

  _resumeSavedMatch() {
    const saved = this._loadSavedMatch();
    if (!saved) return;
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
  }

  _leaveRoom(clearSaved) {
    this.call?.endCall(true);
    this._enterMode(null, null);
    if (clearSaved) this._clearSavedMatch();
    this.roomId = null;
    this.opponentPresence = 'offline';
    this.roomSeries = null;
    this._setUrlRoom(null);
    this.gameScreen.classList.add('hidden');
    this.lobbyUI.show();
    this.lobbyUI.setResumeInfo(this._loadSavedMatch());
    this.lobbyUI.showHome();
  }

  _destroyRoom() {
    this.outbox = null;
    this.syncRetryDelay = 1500;
    if (this.syncRetryTimer) {
      clearTimeout(this.syncRetryTimer);
      this.syncRetryTimer = null;
    }
    this._rejectSyncWaiters();
    if (this.room) {
      this.room.destroy();
      this.room = null;
    }
  }

  _isPresent() {
    return document.visibilityState === 'visible' && document.hasFocus();
  }

  _connectRoom() {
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
        this.roomSeries = this._sanitizeSeries(series);
        this._renderSeriesUi();
      },
      onInit: (serverState) => this._handleRoomInit(serverState),
      onStateSync: (serverState) => this._handleIncomingState(serverState),
      onRelay: (msg) => {
        if (msg?.type && msg.type.startsWith('CALL_')) {
          this.call?.handleSignal(msg.type, msg.payload);
        }
      },
    });
    this.room.start();
    this._syncExistingPushSubscription();
  }

  _handleRoomInit(serverState) {
    if (serverState && !validateGameState(serverState)) {
      this.showToast('Room data is invalid');
      return;
    }

    // 1. Unsent local actions: send them if they still apply on top of what the server has
    const ob = this.outbox;
    if (ob) {
      const baseMatches =
        ob.baseGameId === null
          ? !serverState
          : Boolean(serverState && serverState.gameId === ob.baseGameId && serverState.seq === ob.baseSeq);
      const alreadyApplied = Boolean(
        serverState &&
          this.canonicalState &&
          serverState.gameId === this.canonicalState.gameId &&
          serverState.seq === this.canonicalState.seq
      );
      if (baseMatches || alreadyApplied) {
        this._flushOutbox();
        return;
      }
      // The server moved on without us (e.g. the same seat played from another device): server wins
      this.outbox = null;
      if (serverState) this.showToast('Synced latest move');
    }

    // 2. No game on the server yet
    if (!serverState) {
      if (this.role === 'guest') {
        this.lobbyUI.showGuestInvite(this.roomId, true);
      } else if (this.role === 'host' && this.canonicalState && isFreshGame(this.canonicalState)) {
        // Room expired or was never created: recreate it from our unplayed local game
        this._queueOnlineAction({ type: 'NEW_GAME', state: this.canonicalState }, null, this.canonicalState, null);
      }
      return;
    }

    // 3. Guest joining a newly created room (works even while Host is offline!)
    if (this.role === 'guest' && serverState.guestJoined === false) {
      const action = { type: 'JOIN', name: this.myName || 'P2' };
      const res = applyAction(serverState, action, {});
      if (res.ok) {
        this._queueOnlineAction(action, serverState, res.state, {
          title: `${res.state.players[1].name} joined Scrabble`,
          body: res.state.turn === 0 ? 'Your turn to open' : `Waiting for ${res.state.players[1].name}`,
        });
        this._presentOnlineState();
      }
      return;
    }

    this._applySyncedState(serverState);
  }

  _handleIncomingState(serverState) {
    if (!serverState || !validateGameState(serverState)) return;
    const cur = this.canonicalState;
    if (cur && serverState.gameId === cur.gameId && serverState.seq <= cur.seq) return;
    if (this.outbox) {
      // A newer server state invalidates our unsent actions: server wins
      this.outbox = null;
      this.showToast('Synced latest move');
    }
    this._applySyncedState(serverState);
  }

  _applySyncedState(state) {
    this.canonicalState = state;
    this.rematchRequested = false;
    this._presentOnlineState();
  }

  // Save + render the current online canonical state (stays on the waiting screen until a guest joins)
  _presentOnlineState() {
    const state = this.canonicalState;
    if (!state) return;
    this.view = serializeForPlayer(state, this.myIndex);
    this._saveMatch();
    if (state.guestJoined !== false || this.role === 'guest') {
      this._showGameScreen();
      this._renderView(this.view);
    }
  }

  // ==================== ONLINE ACTION OUTBOX (WORKS OFFLINE, SYNCS ON RECONNECT) ====================

  /**
   * Record an action applied locally on top of `prevState` (null = room not created yet) and send it.
   * The server replays the same action through the same engine and stores its own result.
   */
  _queueOnlineAction(action, prevState, nextState, notify) {
    if (!this.outbox) {
      this.outbox = {
        baseGameId: prevState ? prevState.gameId : null,
        baseSeq: prevState ? prevState.seq : 0,
        actions: [],
        notify: null,
      };
    }
    this.outbox.actions.push(action);
    if (notify) this.outbox.notify = notify;
    this.canonicalState = nextState;
    this.syncRetryDelay = 1500;
    this._saveMatch();
    this._flushOutbox(true);
  }

  _sanitizeOutbox(ob) {
    if (!ob || typeof ob !== 'object' || !Array.isArray(ob.actions) || ob.actions.length === 0) return null;
    if (!(ob.baseGameId === null || typeof ob.baseGameId === 'string') || !Number.isSafeInteger(ob.baseSeq)) return null;
    return { baseGameId: ob.baseGameId, baseSeq: ob.baseSeq, actions: ob.actions, notify: ob.notify || null };
  }

  async _flushOutbox(showToastOnFail = false) {
    if (!this.outbox || !this.room || this.syncInFlight || !this.canonicalState) return;
    if (this.syncRetryTimer) {
      clearTimeout(this.syncRetryTimer);
      this.syncRetryTimer = null;
    }

    const job = this.outbox;
    const sentCount = job.actions.length;
    const room = this.room;
    this.syncInFlight = true;
    try {
      const res = await room.sendActions({
        baseGameId: job.baseGameId,
        baseSeq: job.baseSeq,
        actions: job.actions.slice(0, sentCount),
        finalGameId: this.canonicalState.gameId,
        finalSeq: this.canonicalState.seq,
        notify: job.notify,
      });
      if (room !== this.room) return;

      if (res.ok) {
        const serverState = validateGameState(res.gameState) ? res.gameState : null;
        if (this.outbox === job) {
          if (job.actions.length === sentCount) {
            this.outbox = null;
          } else if (serverState) {
            // More actions were queued while this request was in flight: rebase them on the server state
            job.actions.splice(0, sentCount);
            job.baseGameId = serverState.gameId;
            job.baseSeq = serverState.seq;
          }
        }
        this.syncRetryDelay = 1500;
        this.rematchRequested = false;
        // Both sides ran the same deterministic engine; adopt the server copy if anything differs
        if (
          !this.outbox &&
          serverState &&
          serverState.gameId === this.canonicalState.gameId &&
          serverState.seq === this.canonicalState.seq &&
          JSON.stringify(serverState) !== JSON.stringify(this.canonicalState)
        ) {
          this.canonicalState = serverState;
          this._presentOnlineState();
        } else {
          this._saveMatch();
        }
        if (!this.outbox) this._resolveSyncWaiters();
      } else if (res.stale) {
        // Server rejected our actions or moved on: its state is authoritative
        if (this.outbox === job) this.outbox = null;
        if (res.gameState && validateGameState(res.gameState)) {
          this._applySyncedState(res.gameState);
          this.showToast('Synced latest move');
        } else {
          this._saveMatch();
        }
        this._rejectSyncWaiters();
      }
    } catch {
      if (room !== this.room) return;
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
      this.rematchRequested = true;
      this.rematchBtn.disabled = true;
      this.lanSession?.send('LAN_ACTION', { type: 'REMATCH' });
      return;
    }
    if (!this.canonicalState) return;
    this.rematchRequested = true;
    this.rematchBtn.disabled = true;

    const prev = this.canonicalState;
    const prevFirst = prev.history?.[0]?.playerIndex ?? 0;
    const next = createGame({
      roomId: prev.roomId,
      hostName: prev.players[0].name,
      guestName: prev.players[1].name,
      mode: prev.mode,
      startingPlayer: 1 - prevFirst,
    });
    next.guestJoined = true;
    this.gameoverModal.classList.add('hidden');
    this.boardUI.clearPending();
    this.lastRenderedSeq = 0;
    this.displayedScores = [0, 0];

    if (this.isLocalGame) {
      this._commitLocalState(next, { forceShield: this.localKind === 'passplay' });
      return;
    }

    const action = { type: 'NEW_GAME', state: next, prevGameId: prev.gameId };
    const res = applyAction(prev, action, { roomId: this.roomId });
    if (!res.ok) {
      this.rematchRequested = false;
      this.showToast(res.error);
      return;
    }
    this._queueOnlineAction(action, prev, res.state, {
      title: `${this.myName} started a rematch`,
      body: res.state.turn === 1 - this.myIndex ? 'Your turn to open' : 'New game started',
    });
    this._presentOnlineState();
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

  /**
   * Apply a game action for `playerIndex` (default: this device's player).
   * `silent` suppresses UI feedback (used when a LAN guest's action is applied on the host).
   */
  _applyLocalAction(type, payload, { playerIndex = this.myIndex, silent = false } = {}) {
    // A LAN guest has no canonical state: the host applies the action and sends back a new view
    if (this.localKind === 'lan-guest') {
      if (!this.lanSession?.send('LAN_ACTION', { type, payload })) this.showToast('LAN disconnected');
      else if (type === 'ACTION_PLAY') this.sound.play('submit');
      return null;
    }
    if (!this.canonicalState) return null;

    const ACTION_TYPES = {
      ACTION_PLAY: 'PLAY',
      ACTION_SWAP: 'SWAP',
      ACTION_PASS: 'PASS',
      ACTION_CHALLENGE: 'CHALLENGE',
      ACTION_ACCEPT_END: 'ACCEPT_END',
    };
    if (!ACTION_TYPES[type]) return { ok: false, error: 'Unknown action' };
    const action = { type: ACTION_TYPES[type], playerIndex };
    if (type === 'ACTION_PLAY') action.placements = Array.isArray(payload?.placements) ? payload.placements : [];
    if (type === 'ACTION_SWAP') action.tileIds = Array.isArray(payload?.tileIds) ? payload.tileIds : [];

    const prev = this.canonicalState;
    const res = applyAction(prev, action, { dictionary: defaultDictionary });
    if (!res.ok) {
      if (!silent) this.showToast(res.error);
      return res;
    }

    if (type === 'ACTION_PLAY' && !silent) {
      this.boardUI.clearPending();
      this.sound.play('submit');
    }

    if (this.isLocalGame) {
      this._commitLocalState(res.state);
    } else {
      this._queueOnlineAction(action, prev, res.state, this._buildNotifyPayload(res.state));
      this._presentOnlineState();
    }
    return res;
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
    const localLabels = { passplay: 'Pass & Play', 'lan-host': 'LAN', 'lan-guest': 'LAN' };
    this.infoRoomCode.textContent = this.isAiGame
      ? (AI_DIFFICULTIES[this.aiDifficulty]?.name || 'AI')
      : (localLabels[this.localKind] || this.roomId || '----');
    this.infoBagCount.textContent = `${this.view.bagCount} left`;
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
          h('div', 'hiscore-main', h('span', 'hiscore-title', w.word), h('span', 'hiscore-sub', w.playerName)),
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
        h('div', 'hiscore-main', h('span', 'hiscore-title', g.playerName), h('span', 'hiscore-sub', `vs ${g.opponentName} (${g.opponentScore})`)),
        h('span', 'hiscore-val', g.score)
      );
      this.hiscoresBody.appendChild(row);
    });
  }

  // ==================== PERSISTENCE & UTILS ====================

  _saveMatch() {
    // LAN guests hold only a view (the host owns the game); nothing to resume without the host
    if (!this.role || this.role === 'lan-guest' || !this.canonicalState) return;
    if (!this.roomId && !this.isLocalGame) return;
    try {
      const p0 = this.canonicalState.players[0];
      const p1 = this.canonicalState.players[1];
      const label = { ai: 'AI', passplay: 'Pass & Play', 'lan-host': 'LAN' }[this.role] || this.roomId;
      const summary = `${p0.name} ${p0.score}–${p1.score} ${p1.name} · ${label}`;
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
          outbox: this.isLocalGame ? null : this.outbox,
          series: this.isLocalGame ? this.roomSeries : null,
        })
      );
    } catch { /* ignore */ }
  }

  _loadSavedMatch() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      const LOCAL_ROLES = ['ai', 'passplay', 'lan-host'];
      const roleOk =
        LOCAL_ROLES.includes(parsed?.role) ||
        ((parsed?.role === 'host' || parsed?.role === 'guest') && typeof parsed.roomId === 'string');
      if (!roleOk) return null;
      // localStorage is shared with the rest of the origin: validate before anything renders it
      if (parsed.state !== null && parsed.state !== undefined && !validateGameState(parsed.state)) {
        this._clearSavedMatch();
        return null;
      }
      if (LOCAL_ROLES.includes(parsed.role) && !parsed.state) return null;
      if (typeof parsed.name !== 'string') parsed.name = '';
      if (typeof parsed.summary !== 'string') parsed.summary = '';
      parsed.series = this._sanitizeSeries(parsed.series);
      return parsed;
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
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }
}

window.addEventListener('DOMContentLoaded', () => {
  window.__scrabbleApp = new ScrabbleApp();
});
