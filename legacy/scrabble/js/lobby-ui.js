// Minimal Lobby UI

import { getPreferredLexicon, setPreferredLexicon } from './lexicons.js';
import { getDictionary } from './dictionary.js';
import { buildRoomUrl, normalizeRoomCode } from './room-code.js';
import { renderQrSvg } from './qr.js';
import { copyText } from './app/util.js';

const TURN_LIMIT_KEY = 'zach_scrabble_turn_limit';
const BLITZ_KEY = 'zach_scrabble_blitz_minutes';
const AI_LEVEL_KEY = 'zach_scrabble_ai_level';
const MODE_KEY = 'zach_scrabble_mode';
const THEME_KEY = 'zach_scrabble_theme';
const COLOR_MODE_KEY = 'zach_scrabble_mode_color';
const VALID_THEMES = new Set(['warm', 'clay', 'slate']);
const VALID_COLOR_MODES = new Set(['auto', 'light', 'dark']);

function readTheme() {
  try {
    const t = localStorage.getItem(THEME_KEY);
    return VALID_THEMES.has(t) ? t : 'warm';
  } catch {
    return 'warm';
  }
}

function readColorMode() {
  try {
    const m = localStorage.getItem(COLOR_MODE_KEY);
    return VALID_COLOR_MODES.has(m) ? m : 'auto';
  } catch {
    return 'auto';
  }
}

function applyAppearance(theme, colorMode) {
  const t = VALID_THEMES.has(theme) ? theme : 'warm';
  const m = VALID_COLOR_MODES.has(colorMode) ? colorMode : 'auto';
  const root = document.documentElement;
  if (t === 'warm') delete root.dataset.theme;
  else root.dataset.theme = t;
  if (m === 'auto') delete root.dataset.mode;
  else root.dataset.mode = m;

  const prefersDark = Boolean(window.matchMedia?.('(prefers-color-scheme: dark)').matches);
  const isDark = m === 'dark' || (m === 'auto' && prefersDark);
  const bg = isDark
    ? (t === 'clay' ? '#181513' : t === 'slate' ? '#151618' : '#171614')
    : (t === 'clay' ? '#faf7f2' : t === 'slate' ? '#f7f7f4' : '#faf8f4');
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', bg);
}

function readMode() {
  try {
    return localStorage.getItem(MODE_KEY) === 'challenge' ? 'challenge' : 'auto';
  } catch {
    return 'auto';
  }
}

function readTurnLimit() {
  try {
    const v = Number(localStorage.getItem(TURN_LIMIT_KEY));
    return v === 24 || v === 72 ? v : 0;
  } catch {
    return 0;
  }
}

function readBlitzMinutes() {
  try {
    const v = Number(localStorage.getItem(BLITZ_KEY));
    return v === 3 || v === 5 || v === 10 ? v : 0;
  } catch {
    return 0;
  }
}

export class LobbyUI {
  constructor({
    onCreateRoom,
    onStartAiGame,
    onOpenLan,
    onOpenPassPlay,
    onJoinRoom,
    onCancelRoom,
    onRetryConnection,
    onRetryLobby,
    onLexiconChange,
    onToast,
  }) {
    this.onCreateRoom = onCreateRoom;
    this.onStartAiGame = onStartAiGame;
    this.onOpenLan = onOpenLan;
    this.onOpenPassPlay = onOpenPassPlay;
    this.onJoinRoom = onJoinRoom;
    this.onCancelRoom = onCancelRoom;
    this.onRetryConnection = onRetryConnection;
    this.onRetryLobby = onRetryLobby;
    this.onLexiconChange = onLexiconChange;
    this.onToast = onToast;

    this.selectedMode = readMode();
    this.activeRoomId = null;
    this.inviteRoomId = null;

    this.screenEl = document.getElementById('lobby-screen');
    this.homeEl = document.getElementById('lobby-home');
    this.waitingEl = document.getElementById('lobby-waiting');
    this.inviteEl = document.getElementById('lobby-join-invite');
    this.lanEl = document.getElementById('lobby-lan');

    this.nameInput = document.getElementById('player-name-input');
    this.guestNameInput = document.getElementById('guest-name-input');
    this.roomCodeInput = document.getElementById('room-code-input');
    this.modeButtons = [...document.querySelectorAll('.seg-btn[data-mode]')];
    this.lexiconButtons = [...document.querySelectorAll('.seg-btn[data-lexicon]')];
    this.selectedLexicon = getPreferredLexicon();
    this.timerButtons = [...document.querySelectorAll('.seg-btn[data-timer]')];
    this.blitzButtons = [...document.querySelectorAll('.seg-btn[data-blitz]')];
    this.selectedBlitzMinutes = readBlitzMinutes();
    this.selectedTurnLimit = this.selectedBlitzMinutes > 0 ? 0 : readTurnLimit();
    this.themeButtons = [...document.querySelectorAll('.seg-btn[data-theme-choice]')];
    this.selectedTheme = readTheme();
    this.colorModeButtons = [...document.querySelectorAll('.seg-btn[data-color-mode]')];
    this.selectedColorMode = readColorMode();

    this.createBtn = document.getElementById('create-room-btn');
    this.aiButtons = [...document.querySelectorAll('.btn-ai[data-ai]')];
    this.lanModeBtn = document.getElementById('lan-mode-btn');
    this.passPlayBtn = document.getElementById('passplay-btn');
    this.joinForm = document.getElementById('join-code-form');


    this.relayDot = document.getElementById('relay-dot');
    this.displayRoomCode = document.getElementById('display-room-code');
    this.qrSvgWrap = document.getElementById('qr-svg-wrap');
    this.waitingSpinner = document.getElementById('waiting-spinner');
    this.waitingStatusText = document.getElementById('waiting-status-text');
    this.waitingRetryBtn = document.getElementById('waiting-retry-btn');
    this.shareLinkBtn = document.getElementById('share-link-btn');
    this.copyLinkBtn = document.getElementById('copy-link-btn');
    this.cancelRoomBtn = document.getElementById('cancel-room-btn');

    this.lobbyStatusBtn = document.getElementById('lobby-status');
    this.lobbyStatusIndicator = document.getElementById('lobby-status-indicator');
    this.lobbyStatusText = document.getElementById('lobby-status-text');

    this.inviteRoomCode = document.getElementById('invite-room-code');
    this.confirmJoinBtn = document.getElementById('confirm-join-btn');
    this.guestConnectingBox = document.getElementById('guest-connecting-box');
    this.guestConnectingIndicator = document.getElementById('guest-connecting-indicator');
    this.guestConnectingText = document.getElementById('guest-connecting-text');
    this.guestRetryBtn = document.getElementById('guest-retry-btn');
    this.leaveInviteBtn = document.getElementById('leave-invite-btn');
    this._connectRetryTimer = null;

    this._bindEvents();
  }

  _renderTimerButtons() {
    for (const b of this.timerButtons) {
      const active = Number(b.dataset.timer) === this.selectedTurnLimit;
      b.classList.toggle('active', active);
      b.setAttribute('aria-checked', String(active));
    }
    for (const b of this.blitzButtons) {
      const active = Number(b.dataset.blitz) === this.selectedBlitzMinutes;
      b.classList.toggle('active', active);
      b.setAttribute('aria-checked', String(active));
    }
  }

  _renderLexiconButtons() {
    for (const b of this.lexiconButtons) {
      const active = b.dataset.lexicon === this.selectedLexicon;
      b.classList.toggle('active', active);
      b.setAttribute('aria-checked', String(active));
    }
  }

  _renderThemeButtons() {
    for (const b of this.themeButtons) {
      const active = b.dataset.themeChoice === this.selectedTheme;
      b.classList.toggle('active', active);
      b.setAttribute('aria-checked', String(active));
    }
    for (const b of this.colorModeButtons) {
      const active = b.dataset.colorMode === this.selectedColorMode;
      b.classList.toggle('active', active);
      b.setAttribute('aria-checked', String(active));
    }
  }

  _bindEvents() {
    this._renderLexiconButtons();
    this._renderTimerButtons();
    this._renderThemeButtons();
    applyAppearance(this.selectedTheme, this.selectedColorMode);
    window.matchMedia?.('(prefers-color-scheme: dark)')?.addEventListener?.('change', () => {
      if (this.selectedColorMode === 'auto') applyAppearance(this.selectedTheme, 'auto');
    });
    for (const btn of this.themeButtons) {
      btn.addEventListener('click', () => {
        const next = VALID_THEMES.has(btn.dataset.themeChoice) ? btn.dataset.themeChoice : 'warm';
        this.selectedTheme = next;
        try {
          if (next === 'warm') localStorage.removeItem(THEME_KEY);
          else localStorage.setItem(THEME_KEY, next);
        } catch { /* ignore */ }
        applyAppearance(this.selectedTheme, this.selectedColorMode);
        this._renderThemeButtons();
      });
    }
    for (const btn of this.colorModeButtons) {
      btn.addEventListener('click', () => {
        const next = VALID_COLOR_MODES.has(btn.dataset.colorMode) ? btn.dataset.colorMode : 'auto';
        this.selectedColorMode = next;
        try {
          if (next === 'auto') localStorage.removeItem(COLOR_MODE_KEY);
          else localStorage.setItem(COLOR_MODE_KEY, next);
        } catch { /* ignore */ }
        applyAppearance(this.selectedTheme, this.selectedColorMode);
        this._renderThemeButtons();
      });
    }
    for (const btn of this.timerButtons) {
      btn.addEventListener('click', () => {
        this.selectedTurnLimit = Number(btn.dataset.timer);
        if (this.selectedTurnLimit > 0) {
          this.selectedBlitzMinutes = 0;
          try { localStorage.setItem(BLITZ_KEY, '0'); } catch { /* ignore */ }
        }
        try { localStorage.setItem(TURN_LIMIT_KEY, String(this.selectedTurnLimit)); } catch { /* ignore */ }
        this._renderTimerButtons();
      });
    }
    for (const btn of this.blitzButtons) {
      btn.addEventListener('click', () => {
        const v = Number(btn.dataset.blitz);
        this.selectedBlitzMinutes = v === 3 || v === 5 || v === 10 ? v : 0;
        if (this.selectedBlitzMinutes > 0) {
          this.selectedTurnLimit = 0;
          try { localStorage.setItem(TURN_LIMIT_KEY, '0'); } catch { /* ignore */ }
        }
        try { localStorage.setItem(BLITZ_KEY, String(this.selectedBlitzMinutes)); } catch { /* ignore */ }
        this._renderTimerButtons();
      });
    }
    for (const btn of this.lexiconButtons) {
      btn.addEventListener('click', () => {
        this.selectedLexicon = btn.dataset.lexicon;
        setPreferredLexicon(this.selectedLexicon);
        this._renderLexiconButtons();
        getDictionary(this.selectedLexicon).catch(() => {});
        this.onLexiconChange?.(this.selectedLexicon);
      });
    }
    const renderModes = () => {
      for (const b of this.modeButtons) {
        const active = b.dataset.mode === this.selectedMode;
        b.classList.toggle('active', active);
        b.setAttribute('aria-checked', String(active));
      }
    };
    renderModes();
    for (const btn of this.modeButtons) {
      btn.addEventListener('click', () => {
        this.selectedMode = btn.dataset.mode === 'challenge' ? 'challenge' : 'auto';
        try { localStorage.setItem(MODE_KEY, this.selectedMode); } catch { /* ignore */ }
        renderModes();
      });
    }

    this.createBtn.addEventListener('click', () => {
      const name = this._getStoredOrInputName(this.nameInput, 'P1');
      this.onCreateRoom?.({ name, mode: this.selectedMode });
    });

    const renderAiLevel = () => {
      let last = 'medium';
      try { last = localStorage.getItem(AI_LEVEL_KEY) || last; } catch { /* ignore */ }
      for (const b of this.aiButtons) b.classList.toggle('active', b.dataset.ai === last);
    };
    renderAiLevel();
    for (const btn of this.aiButtons) {
      btn.addEventListener('click', () => {
        const name = this._getStoredOrInputName(this.nameInput, 'P1');
        const difficulty = btn.dataset.ai || 'medium';
        try { localStorage.setItem(AI_LEVEL_KEY, difficulty); } catch { /* ignore */ }
        renderAiLevel();
        this.onStartAiGame?.({ name, mode: this.selectedMode, difficulty });
      });
    }

    this.lanModeBtn?.addEventListener('click', () => {
      const name = this._getStoredOrInputName(this.nameInput, 'P1');
      this.onOpenLan?.({ name, mode: this.selectedMode });
    });

    this.passPlayBtn?.addEventListener('click', () => {
      const name = this._getStoredOrInputName(this.nameInput, 'P1');
      this.onOpenPassPlay?.({ name, mode: this.selectedMode });
    });

    // Remember the name as it's typed and keep both name inputs in sync
    for (const input of [this.nameInput, this.guestNameInput]) {
      input.addEventListener('change', () => {
        const val = input.value.trim();
        if (val) {
          try { localStorage.setItem('zach_scrabble_player_name', val); } catch { /* ignore */ }
          const other = input === this.nameInput ? this.guestNameInput : this.nameInput;
          if (other && other.value !== val) other.value = val;
        }
      });
    }

    this.joinForm.addEventListener('submit', (e) => {
      e.preventDefault();
      const code = normalizeRoomCode(this.roomCodeInput.value);
      if (!/^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(code)) {
        this.onToast?.('Room codes have 8 characters, like ABCD-2345');
        this.roomCodeInput.focus();
        return;
      }
      const name = this._getStoredOrInputName(this.nameInput, 'P2');
      this.roomCodeInput.value = '';
      this.onJoinRoom?.({ roomId: code, name });
    });

    this.shareLinkBtn.addEventListener('click', () => this.shareRoomLink(this.activeRoomId));
    this.copyLinkBtn.addEventListener('click', () => this.copyRoomLink(this.activeRoomId));
    this.cancelRoomBtn.addEventListener('click', () => this.onCancelRoom?.());
    this.leaveInviteBtn.addEventListener('click', () => this.onCancelRoom?.());
    this.waitingRetryBtn?.addEventListener('click', () => this.onRetryConnection?.());
    this.guestRetryBtn?.addEventListener('click', () => this.onRetryConnection?.());
    this.lobbyStatusBtn?.addEventListener('click', () => this.onRetryLobby?.());

    this.confirmJoinBtn.addEventListener('click', () => {
      if (!this.inviteRoomId) return;
      const name = this._getStoredOrInputName(this.guestNameInput, 'P2');
      this.setGuestConnecting(true);
      this.onJoinRoom?.({ roomId: this.inviteRoomId, name });
    });

  }

  _getStoredOrInputName(inputEl, fallback) {
    const val = (inputEl.value || '').trim();
    if (val) {
      try { localStorage.setItem('zach_scrabble_player_name', val); } catch { /* ignore */ }
      return val;
    }
    return fallback;
  }

  hydrateSavedName() {
    try {
      const saved = localStorage.getItem('zach_scrabble_player_name');
      if (saved) {
        this.nameInput.value = saved;
        this.guestNameInput.value = saved;
      }
    } catch { /* ignore */ }
  }

  show() { this.screenEl.classList.remove('hidden'); }
  hide() { this.screenEl.classList.add('hidden'); }

  showHome() {
    this._clearConnectRetryTimer();
    this.activeRoomId = null;
    this.inviteRoomId = null;
    this.homeEl.classList.remove('hidden');
    this.waitingEl.classList.add('hidden');
    this.inviteEl.classList.add('hidden');
    this.lanEl?.classList.add('hidden');
  }

  showHostWaiting({ roomId }) {
    this._clearConnectRetryTimer();
    this.setLobbyStatus({ mode: 'hidden' });
    this.activeRoomId = roomId;
    this.homeEl.classList.add('hidden');
    this.inviteEl.classList.add('hidden');
    this.lanEl?.classList.add('hidden');
    this.waitingEl.classList.remove('hidden');

    this.displayRoomCode.textContent = roomId;
    this.setRelayStatus({ connectedBrokers: 0, state: 'connecting' });

    try {
      this.qrSvgWrap.innerHTML = renderQrSvg(buildRoomUrl(roomId), { size: 176 });
    } catch {
      this.qrSvgWrap.textContent = '';
    }
  }

  showGuestInvite(roomId, autoConnecting = false) {
    this._clearConnectRetryTimer();
    this.setLobbyStatus({ mode: 'hidden' });
    this.inviteRoomId = roomId;
    this.homeEl.classList.add('hidden');
    this.waitingEl.classList.add('hidden');
    this.lanEl?.classList.add('hidden');
    this.inviteEl.classList.remove('hidden');
    this.inviteRoomCode.textContent = roomId;
    this.setGuestConnecting(autoConnecting);
  }

  showLanSetup() {
    this._clearConnectRetryTimer();
    this.setLobbyStatus({ mode: 'hidden' });
    this.homeEl.classList.add('hidden');
    this.waitingEl.classList.add('hidden');
    this.inviteEl.classList.add('hidden');
    this.lanEl?.classList.remove('hidden');
  }

  _clearConnectRetryTimer() {
    if (this._connectRetryTimer) {
      clearTimeout(this._connectRetryTimer);
      this._connectRetryTimer = null;
    }
  }

  setLobbyStatus({ mode = 'hidden', text = '' } = {}) {
    if (!this.lobbyStatusBtn) return;
    if (mode === 'hidden' || !text) {
      this.lobbyStatusBtn.classList.add('hidden');
      return;
    }
    this.lobbyStatusBtn.classList.remove('hidden');
    this.lobbyStatusBtn.classList.toggle('offline', mode === 'offline');
    if (this.lobbyStatusIndicator) {
      this.lobbyStatusIndicator.className = mode === 'syncing' ? 'spinner' : 'pulse-dot';
    }
    if (this.lobbyStatusText) this.lobbyStatusText.textContent = text;
  }

  setGuestConnecting(connecting, { text = null, offline = false, showRetry = false } = {}) {
    this.confirmJoinBtn.classList.toggle('hidden', connecting);
    this.guestNameInput.disabled = connecting;
    this.guestConnectingBox.classList.toggle('hidden', !connecting);
    this._clearConnectRetryTimer();
    if (!connecting) return;

    const isOffline = offline || (typeof navigator !== 'undefined' && navigator.onLine === false);
    const label = text || (isOffline ? 'Offline — waiting for connection…' : 'Connecting to room…');
    if (this.guestConnectingIndicator) {
      this.guestConnectingIndicator.className = isOffline ? 'pulse-dot' : 'spinner';
    }
    if (this.guestConnectingText) {
      this.guestConnectingText.textContent = label;
      this.guestConnectingText.classList.toggle('offline', isOffline);
    }
    this.guestRetryBtn?.classList.toggle('hidden', !(isOffline || showRetry));
    if (!isOffline && !showRetry) {
      this._connectRetryTimer = setTimeout(() => {
        this._connectRetryTimer = null;
        if (!this.guestConnectingBox.classList.contains('hidden')) {
          this.guestRetryBtn?.classList.remove('hidden');
          if (this.guestConnectingText && this.guestConnectingText.textContent === 'Connecting to room…') {
            this.guestConnectingText.textContent = 'Still connecting…';
          }
        }
      }, 4000);
    }
  }

  setRelayStatus({ connectedBrokers = 0, state = null, waitingForHost = false, hasUnsent = false } = {}) {
    const isOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
    const online = !isOffline && connectedBrokers > 0;
    this.relayDot?.classList.toggle('online', online);

    // Host waiting room feedback
    if (this.waitingStatusText) {
      let msg = 'Waiting for opponent…';
      let showSpinner = false;
      let showRetry = false;
      if (isOffline) {
        msg = 'Offline — will sync when back online';
        showRetry = true;
      } else if (!online || state === 'connecting' || state === 'reconnecting') {
        msg = state === 'reconnecting' ? 'Connection lost — reconnecting…' : 'Creating room…';
        showSpinner = true;
        showRetry = state === 'reconnecting';
      } else if (hasUnsent) {
        msg = 'Syncing room…';
        showSpinner = true;
      }
      this.waitingStatusText.textContent = msg;
      this.waitingStatusText.classList.toggle('offline', isOffline || state === 'reconnecting');
      this.waitingSpinner?.classList.toggle('hidden', !showSpinner);
      this.waitingRetryBtn?.classList.toggle('hidden', !showRetry);
    }

    // Guest connecting feedback (when actively trying to join)
    if (this.guestConnectingBox && !this.guestConnectingBox.classList.contains('hidden')) {
      if (isOffline) {
        this.setGuestConnecting(true, { text: 'Offline — waiting for connection…', offline: true, showRetry: true });
      } else if (waitingForHost && online) {
        this.setGuestConnecting(true, { text: 'Waiting for host to come online…', offline: false, showRetry: true });
      } else if (state === 'reconnecting') {
        this.setGuestConnecting(true, { text: 'Connection lost — reconnecting…', offline: false, showRetry: true });
      } else {
        this.setGuestConnecting(true, { text: 'Connecting to room…', offline: false, showRetry: false });
      }
    }
  }

  async shareRoomLink(roomId) {
    if (!roomId) return;
    const url = buildRoomUrl(roomId);
    if (navigator.share) {
      try {
        await navigator.share({ title: 'Scrabble', url });
        return;
      } catch (err) {
        if (err && err.name === 'AbortError') return;
      }
    }
    await this.copyRoomLink(roomId);
  }

  async copyRoomLink(roomId) {
    if (!roomId) return;
    const url = buildRoomUrl(roomId);
    if (await copyText(url)) {
      this.onToast?.('Copied');
    } else {
      this.onToast?.('Could not copy link');
    }
  }
}
