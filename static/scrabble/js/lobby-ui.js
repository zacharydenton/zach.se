// Minimal Lobby UI

import { getPreferredLexicon, setPreferredLexicon } from './lexicons.js';
import { getDictionary } from './dictionary.js';
import { buildRoomUrl, normalizeRoomCode } from './room-code.js';
import { renderQrSvg } from './qr.js';

const TURN_LIMIT_KEY = 'zach_scrabble_turn_limit';
const AI_LEVEL_KEY = 'zach_scrabble_ai_level';
const MODE_KEY = 'zach_scrabble_mode';
const THEME_KEY = 'zach_scrabble_theme';
const VALID_THEMES = new Set(['auto', 'linen', 'club', 'ink']);

function readTheme() {
  try {
    const t = localStorage.getItem(THEME_KEY);
    return VALID_THEMES.has(t) ? t : 'auto';
  } catch {
    return 'auto';
  }
}

function applyTheme(theme) {
  const clean = VALID_THEMES.has(theme) ? theme : 'auto';
  const root = document.documentElement;
  if (clean === 'auto') {
    delete root.dataset.theme;
  } else {
    root.dataset.theme = clean;
  }
  const prefersDark = Boolean(window.matchMedia?.('(prefers-color-scheme: dark)').matches);
  const isDark = clean === 'ink' || (clean === 'auto' && prefersDark);
  const bg = isDark ? '#141615' : clean === 'club' ? '#f5f4ef' : '#f6f5f2';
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

export class LobbyUI {
  constructor({
    onCreateRoom,
    onStartAiGame,
    onOpenLan,
    onOpenPassPlay,
    onJoinRoom,
    onCancelRoom,
    onToast,
  }) {
    this.onCreateRoom = onCreateRoom;
    this.onStartAiGame = onStartAiGame;
    this.onOpenLan = onOpenLan;
    this.onOpenPassPlay = onOpenPassPlay;
    this.onJoinRoom = onJoinRoom;
    this.onCancelRoom = onCancelRoom;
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
    this.selectedTurnLimit = readTurnLimit();
    this.themeButtons = [...document.querySelectorAll('.seg-btn[data-theme-choice]')];
    this.selectedTheme = readTheme();

    this.createBtn = document.getElementById('create-room-btn');
    this.aiButtons = [...document.querySelectorAll('.btn-ai[data-ai]')];
    this.lanModeBtn = document.getElementById('lan-mode-btn');
    this.passPlayBtn = document.getElementById('passplay-btn');
    this.joinForm = document.getElementById('join-code-form');


    this.relayDot = document.getElementById('relay-dot');
    this.displayRoomCode = document.getElementById('display-room-code');
    this.qrSvgWrap = document.getElementById('qr-svg-wrap');
    this.shareLinkBtn = document.getElementById('share-link-btn');
    this.copyLinkBtn = document.getElementById('copy-link-btn');
    this.cancelRoomBtn = document.getElementById('cancel-room-btn');

    this.inviteRoomCode = document.getElementById('invite-room-code');
    this.confirmJoinBtn = document.getElementById('confirm-join-btn');
    this.guestConnectingBox = document.getElementById('guest-connecting-box');
    this.leaveInviteBtn = document.getElementById('leave-invite-btn');

    this._bindEvents();
  }

  _renderTimerButtons() {
    for (const b of this.timerButtons) {
      const active = Number(b.dataset.timer) === this.selectedTurnLimit;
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
  }

  _bindEvents() {
    this._renderLexiconButtons();
    this._renderTimerButtons();
    this._renderThemeButtons();
    applyTheme(this.selectedTheme);
    window.matchMedia?.('(prefers-color-scheme: dark)')?.addEventListener?.('change', () => {
      if (this.selectedTheme === 'auto') applyTheme('auto');
    });
    for (const btn of this.themeButtons) {
      btn.addEventListener('click', () => {
        const next = VALID_THEMES.has(btn.dataset.themeChoice) ? btn.dataset.themeChoice : 'auto';
        this.selectedTheme = next;
        try {
          if (next === 'auto') localStorage.removeItem(THEME_KEY);
          else localStorage.setItem(THEME_KEY, next);
        } catch { /* ignore */ }
        applyTheme(next);
        this._renderThemeButtons();
      });
    }
    for (const btn of this.timerButtons) {
      btn.addEventListener('click', () => {
        this.selectedTurnLimit = Number(btn.dataset.timer);
        try { localStorage.setItem(TURN_LIMIT_KEY, String(this.selectedTurnLimit)); } catch { /* ignore */ }
        this._renderTimerButtons();
      });
    }
    for (const btn of this.lexiconButtons) {
      btn.addEventListener('click', () => {
        this.selectedLexicon = btn.dataset.lexicon;
        setPreferredLexicon(this.selectedLexicon);
        this._renderLexiconButtons();
        getDictionary(this.selectedLexicon).catch(() => {});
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

    this.joinForm.addEventListener('submit', (e) => {
      e.preventDefault();
      const code = normalizeRoomCode(this.roomCodeInput.value);
      if (!code) return;
      const name = this._getStoredOrInputName(this.nameInput, 'P2');
      this.roomCodeInput.value = '';
      this.onJoinRoom?.({ roomId: code, name });
    });

    this.shareLinkBtn.addEventListener('click', () => this.shareRoomLink(this.activeRoomId));
    this.copyLinkBtn.addEventListener('click', () => this.copyRoomLink(this.activeRoomId));
    this.cancelRoomBtn.addEventListener('click', () => this.onCancelRoom?.());
    this.leaveInviteBtn.addEventListener('click', () => this.onCancelRoom?.());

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
    this.activeRoomId = null;
    this.inviteRoomId = null;
    this.homeEl.classList.remove('hidden');
    this.waitingEl.classList.add('hidden');
    this.inviteEl.classList.add('hidden');
    this.lanEl?.classList.add('hidden');
  }

  showHostWaiting({ roomId }) {
    this.activeRoomId = roomId;
    this.homeEl.classList.add('hidden');
    this.inviteEl.classList.add('hidden');
    this.lanEl?.classList.add('hidden');
    this.waitingEl.classList.remove('hidden');

    this.displayRoomCode.textContent = roomId;
    this.relayDot.classList.remove('online');

    try {
      this.qrSvgWrap.innerHTML = renderQrSvg(buildRoomUrl(roomId), { size: 176 });
    } catch {
      this.qrSvgWrap.textContent = '';
    }
  }

  showGuestInvite(roomId, autoConnecting = false) {
    this.inviteRoomId = roomId;
    this.homeEl.classList.add('hidden');
    this.waitingEl.classList.add('hidden');
    this.lanEl?.classList.add('hidden');
    this.inviteEl.classList.remove('hidden');
    this.inviteRoomCode.textContent = roomId;
    this.setGuestConnecting(autoConnecting);
  }

  showLanSetup() {
    this.homeEl.classList.add('hidden');
    this.waitingEl.classList.add('hidden');
    this.inviteEl.classList.add('hidden');
    this.lanEl?.classList.remove('hidden');
  }

  setGuestConnecting(connecting) {
    this.confirmJoinBtn.classList.toggle('hidden', connecting);
    this.guestNameInput.disabled = connecting;
    this.guestConnectingBox.classList.toggle('hidden', !connecting);
  }

  setRelayStatus({ connectedBrokers }) {
    this.relayDot?.classList.toggle('online', connectedBrokers > 0);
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
    try {
      await navigator.clipboard.writeText(url);
      this.onToast?.('Copied');
    } catch {
      const ta = document.createElement('textarea');
      ta.value = url;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
      this.onToast?.('Copied');
    }
  }
}
