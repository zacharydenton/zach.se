// Main Application Controller for Mobile-First Async + Real-Time Scrabble
// Powered by Cloudflare Durable Object (presence, durable async state, Web Push) + WebRTC media calls.

import { dictionaryFor, getDictionary } from './dictionary.js';
import { getRoomFromLocation, getReplayFromLocation } from './room-code.js';
import { BoardUI } from './board-ui.js';
import { LobbyUI } from './lobby-ui.js';
import { MediaCallManager } from './call.js';
import { LanLobby } from './lan-lobby.js';
import { applyAction, applyOptimisticOnlineAction } from './replay.js';
import { applyTimeout } from './game.js';
import { validateGameState, validatePlayerView } from './state-schema.js';
import { mixin } from './app/util.js';
import { gameKey, loadGames, saveGame, removeGame, sortGames, myIndexOf, LOCAL_ROLES } from './games-store.js';
import { SoundFX } from './app/sound.js';
import { MIN_BAG_FOR_SWAP } from './constants.js';
import { archiveGame } from './archive.js';
import { lexiconOf, getPreferredLexicon } from './lexicons.js';
import { PushUi } from './app/push-ui.js';
import { Modals } from './app/modals.js';
import { LocalModes } from './app/local-modes.js';
import { LanMode } from './app/lan-mode.js';
import { OnlineMode } from './app/online-mode.js';
import { Insights } from './app/insights.js';
import { PuzzleMode } from './app/puzzle-mode.js';
import { ReplayMode } from './app/replay-mode.js';
import { StudyMode } from './app/study-mode.js';
import { GamesList } from './app/games-list.js';
import { logRejectedWords } from './study.js';

class ScrabbleApp {
  constructor() {
    this.sound = new SoundFX();
    this.archivedGameIds = new Set();
    this.hintsUsed = new Map(); // gameId -> hints used in this session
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
    this.lastRenderedGameId = null;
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
    this.lastHiddenAt = 0;

    window.addEventListener('online', () => {
      this._renderSyncChip();
      this._updateLobbyStatus();
      if (this.outbox) {
        this.syncRetryDelay = 1500;
        this._flushOutbox();
      }
      if (this.roomId && !this.isLocalGame) {
        this._refreshCurrentRoom();
      }
      this._loadDictionary();
      this._refreshRemoteGames({ force: true });
    });
    window.addEventListener('offline', () => {
      this._renderSyncChip();
      this._updateLobbyStatus();
    });
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') {
        this.lastHiddenAt = Date.now();
        return;
      }
      this._applyDynamicType();
      this._refreshRemoteGames();
      // If returning to an open online room after >5s away, pull fresh state in case a frame was missed
      if (this.roomId && !this.isLocalGame && this.lastHiddenAt && Date.now() - this.lastHiddenAt > 5000) {
        this._refreshCurrentRoom();
      }
    });
    navigator.serviceWorker?.addEventListener?.('message', (e) => {
      const msg = e.data;
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'turn') {
        this._refreshRemoteGames({ force: true });
      } else if (msg.type === 'push') {
        this._refreshRemoteGames({ force: true });
        const pushedRoom = typeof msg.roomId === 'string' ? msg.roomId.toUpperCase() : '';
        if (pushedRoom && this.roomId && !this.isLocalGame && this.roomId.toUpperCase() === pushedRoom) {
          this._refreshCurrentRoom({ openGameOverOnFinished: msg.kind === 'rematch' });
        }
        if (
          document.visibilityState === 'visible' &&
          msg.title &&
          (msg.kind === 'rematch' || msg.kind === 'nudge' || msg.kind === 'invite' ||
            (pushedRoom && (!this.roomId || this.roomId.toUpperCase() !== pushedRoom)))
        ) {
          this.showToast(msg.title);
        }
      } else if (msg.type === 'open' && typeof msg.url === 'string') {
        this._openNotificationTarget(msg.url, { kind: msg.kind || null });
      }
    });
    window.addEventListener('hashchange', () => this._handleHashNavigation());
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') this._closeTopModal();
    });

    this._bindDom();
    this._initComponents();
    this._registerServiceWorker();
    this._loadDictionary();
    this._bootstrapFromUrlOrStorage();
    this._renderDailyCard();
    this._renderStudyCard();
    this._renderHistoryLink();
    this._bindDeviceSettings();
    this._applyDynamicType();
    this._updateBadge();
    this._updateLobbyStatus();
    this._refreshRemoteGames({ force: true });
  }

  _registerServiceWorker() {
    if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
      const hadController = Boolean(navigator.serviceWorker.controller);
      let reloaded = false;
      const reloadWhenSafe = () => {
        if (!hadController || reloaded) return;
        const inCall = this.call && this.call.state !== 'idle';
        const inLan = this.localKind === 'lan-host' || this.localKind === 'lan-guest';
        const hasPending = (this.boardUI?.getPendingPlacements?.().length || 0) > 0;
        if (inCall || inLan || hasPending) {
          this._pendingSwReload = true;
          this.showToast('Update ready — reloads when game pauses');
          return;
        }
        reloaded = true;
        window.location.reload();
      };
      navigator.serviceWorker.addEventListener('controllerchange', reloadWhenSafe);
      navigator.serviceWorker.register('sw.js').catch(() => {});
    }
  }

  // Per-device settings: haptics, drag magnifier loupe (off by default), and hand preference
  _bindDeviceSettings() {
    const hapticBtns = [...document.querySelectorAll('.seg-btn[data-haptics]')];
    const loupeBtns = [...document.querySelectorAll('.seg-btn[data-loupe]')];
    const handBtns = [...document.querySelectorAll('.seg-btn[data-hand]')];
    let loupeOn = false;
    try { loupeOn = localStorage.getItem('zach_scrabble_loupe') === '1'; } catch { /* ignore */ }
    this.boardUI?.setLoupeEnabled(loupeOn);
    const paint = () => {
      const hand = document.documentElement.dataset.hand === 'left' ? 'left' : 'right';
      for (const b of hapticBtns) {
        const on = (b.dataset.haptics === 'on') === this.sound.hapticsOn;
        b.classList.toggle('active', on);
        b.setAttribute('aria-checked', String(on));
      }
      for (const b of loupeBtns) {
        const on = (b.dataset.loupe === 'on') === loupeOn;
        b.classList.toggle('active', on);
        b.setAttribute('aria-checked', String(on));
      }
      for (const b of handBtns) {
        const on = b.dataset.hand === hand;
        b.classList.toggle('active', on);
        b.setAttribute('aria-checked', String(on));
      }
    };
    for (const b of hapticBtns) {
      b.addEventListener('click', () => {
        this.sound.setHaptics(b.dataset.haptics === 'on');
        this.sound.haptic('place');
        paint();
      });
    }
    for (const b of loupeBtns) {
      b.addEventListener('click', () => {
        loupeOn = b.dataset.loupe === 'on';
        this.boardUI?.setLoupeEnabled(loupeOn);
        try { localStorage.setItem('zach_scrabble_loupe', loupeOn ? '1' : '0'); } catch { /* ignore */ }
        paint();
      });
    }
    for (const b of handBtns) {
      b.addEventListener('click', () => {
        const left = b.dataset.hand === 'left';
        if (left) document.documentElement.dataset.hand = 'left';
        else delete document.documentElement.dataset.hand;
        try { localStorage.setItem('zach_scrabble_hand', left ? 'left' : 'right'); } catch { /* ignore */ }
        paint();
      });
    }
    paint();
  }

  // iOS Dynamic Type: the system body font grows with the user's text-size setting (17px by default).
  // Text-heavy UI (sheets, toasts, chips, the action bar) is scaled to match; the board grid is not.
  _applyDynamicType() {
    try {
      if (!window.CSS?.supports?.('font', '-apple-system-body')) return;
      const probe = document.createElement('span');
      probe.style.cssText = 'position:absolute;visibility:hidden;font:-apple-system-body';
      probe.textContent = 'A';
      document.body.appendChild(probe);
      const px = parseFloat(getComputedStyle(probe).fontSize);
      probe.remove();
      if (!Number.isFinite(px) || px <= 0) return;
      const scale = Math.min(1.35, Math.max(1, px / 17));
      document.documentElement.style.setProperty('--type-scale', scale.toFixed(3));
    } catch { /* ignore */ }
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
    this.hudP0Presence = document.getElementById('hud-p0-presence');
    this.hudP1Presence = document.getElementById('hud-p1-presence');
    this.hudP0Name = document.getElementById('hud-p0-name');
    this.hudP1Name = document.getElementById('hud-p1-name');
    this.hudP0Score = document.getElementById('hud-p0-score');
    this.hudP1Score = document.getElementById('hud-p1-score');
    this.hudP0Clock = document.getElementById('hud-p0-clock');
    this.hudP1Clock = document.getElementById('hud-p1-clock');
    this.blitzClock = null;
    this._blitzTickTimer = null;
    this.callBtn = document.getElementById('call-btn');
    this.callBtnLabel = document.getElementById('call-btn-label');
    this.menuBtn = document.getElementById('menu-btn');

    // Context action bar above the rack: idle (Swap/Pass/Hint), placing (Undo/Clear/Play), waiting, finished
    this.actionBar = document.getElementById('action-bar');
    this.btnSwap = document.getElementById('btn-swap');
    this.btnPass = document.getElementById('btn-pass');
    this.btnUndo = document.getElementById('btn-undo');
    this.btnNudge = document.getElementById('btn-nudge');
    this.btnResults = document.getElementById('btn-results');
    this.actionStatus = document.getElementById('action-status');
    this.actionIdleNote = document.getElementById('action-idle-note');

    // Last-move async replay chip & 1-tap play reactions
    this.lastMoveChip = document.getElementById('last-move-chip');
    this.lastMoveBtn = document.getElementById('last-move-btn');
    this.lastMoveReactions = document.getElementById('last-move-reactions');
    this.lastMoveReactBtns = [...document.querySelectorAll('#last-move-reactions .react-btn')];
    this.lastMoveShare = document.getElementById('last-move-share');
    this.nextTurnPill = document.getElementById('next-turn-pill');
    this._nextTurnKey = null;
    this._nextTurnTimer = null;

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

    this.btnRecall = document.getElementById('btn-recall');
    this.btnPlay = document.getElementById('btn-play');
    this.btnShuffle = document.getElementById('btn-shuffle');
    this.hintBtn = document.getElementById('btn-hint');
    this.trackerModal = document.getElementById('tracker-modal');
    this.trackerBody = document.getElementById('tracker-body');
    this.reviewModal = document.getElementById('review-modal');
    this.reviewTabs = document.getElementById('review-tabs');
    this.reviewSummary = document.getElementById('review-summary');
    this.reviewBoardWrap = document.getElementById('review-board');
    this.reviewLegend = document.getElementById('review-legend');
    this.reviewList = document.getElementById('review-list');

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
    this.infoLexicon = document.getElementById('info-lexicon');
    this.dailyBtn = document.getElementById('daily-btn');
    this.gamesListEl = document.getElementById('games-list');
    this.gamesModal = document.getElementById('games-modal');
    this.gamesModalList = document.getElementById('games-modal-list');
    this.historyModal = document.getElementById('history-modal');
    this.historyModalList = document.getElementById('history-modal-list');
    this.lobbyHistoryBtn = document.getElementById('lobby-history-btn');
    this.settingsHistoryBtn = document.getElementById('settings-history-btn');
    this.menuHistoryBtn = document.getElementById('menu-history-btn');
    this.settingsModal = document.getElementById('settings-modal');
    this.aiModal = document.getElementById('ai-modal');
    for (const [btn, modal, open] of [
      ['lobby-settings-btn', this.settingsModal, true], ['settings-close-btn', this.settingsModal, false],
      ['games-close-btn', this.gamesModal, false],
      ['history-close-btn', this.historyModal, false],
      ['ai-open-btn', this.aiModal, true], ['ai-close-btn', this.aiModal, false],
    ]) {
      document.getElementById(btn).addEventListener('click', () => modal.classList.toggle('hidden', !open));
    }
    for (const modal of [this.settingsModal, this.gamesModal, this.historyModal, this.aiModal]) {
      modal.addEventListener('click', (e) => { if (e.target === modal) modal.classList.add('hidden'); });
    }
    // Picking a level starts the game (lobby-ui handles it); the sheet just closes
    this.aiModal.addEventListener('click', (e) => { if (e.target.closest('[data-ai]')) this.aiModal.classList.add('hidden'); });
    const joinForm = document.getElementById('join-code-form');
    document.getElementById('join-toggle-btn').addEventListener('click', () => {
      joinForm.classList.toggle('hidden');
      if (!joinForm.classList.contains('hidden')) document.getElementById('room-code-input').focus();
    });
    this.syncChip = document.getElementById('sync-chip');
    this.syncChip?.addEventListener('click', () => this._manualRetrySync());
    this.timerChip = document.getElementById('timer-chip');
    setInterval(() => this._renderTimerChip(), 30000);
    this.studyBtn = document.getElementById('study-btn');
    this.studySub = document.getElementById('study-sub');
    this.studyModal = document.getElementById('study-modal');
    this.studyBody = document.getElementById('study-body');
    this.replayModal = document.getElementById('replay-modal');
    this.replayBoardWrap = document.getElementById('replay-board');
    this.replayScores = document.getElementById('replay-scores');
    this.replayCaption = document.getElementById('replay-caption');
    this.replayControls = document.getElementById('replay-controls');
    this.replayShareBtn = document.getElementById('replay-share-btn');
    this.dailyTitle = document.getElementById('daily-title');
    this.dailySub = document.getElementById('daily-sub');
    this.puzzleModal = document.getElementById('puzzle-modal');
    this.puzzleBody = document.getElementById('puzzle-body');
    this.shareInGameBtn = document.getElementById('share-in-game-btn');
    this.menuHiscoresBtn = document.getElementById('menu-hiscores-btn');
    this.menuPingBtn = document.getElementById('menu-ping-btn');
    this.menuSeriesStrip = document.getElementById('menu-series-strip');
    this.notifyToggleBtn = document.getElementById('notify-toggle-btn');
    this.muteToggleBtn = document.getElementById('mute-toggle-btn');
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
    this.gameoverInsight = document.getElementById('gameover-insight');
    this.gameoverShareImgBtn = document.getElementById('gameover-share-img-btn');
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
    this.hintBtn.addEventListener('click', () => {
      this.menuModal.classList.add('hidden');
      this._useHint();
    });
    this.dailyBtn.addEventListener('click', () => this._openDaily());
    this.studyBtn.addEventListener('click', () => this._openStudy());
    for (const btn of [this.lobbyHistoryBtn, this.settingsHistoryBtn, this.menuHistoryBtn]) {
      btn?.addEventListener('click', () => this._openPastGamesModal());
    }
    this.studyModal.addEventListener('click', (e) => { if (e.target === this.studyModal) this._closeStudy(); });
    document.getElementById('replay-btn').addEventListener('click', () => this._openReplay({
      gameId: this.view?.gameId,
      roomId: this.isLocalGame ? null : this.roomId,
      state: this.canonicalState?.gameId === this.view?.gameId ? this.canonicalState : this.view,
    }));
    this.replayShareBtn.addEventListener('click', () => this._shareReplay());
    document.getElementById('replay-close-btn').addEventListener('click', () => this._closeReplay());
    this.replayModal.addEventListener('click', (e) => {
      if (e.target === this.replayModal) this._closeReplay();
    });
    this.infoBagCount.addEventListener('click', () => {
      this.menuModal.classList.add('hidden');
      this._openTracker();
    });
    this.lastMoveShare?.addEventListener('click', (e) => {
      e.stopPropagation();
      const move = this._bingoShareMove;
      this._hideLastMoveChip();
      if (move) this._shareBingoImage(move);
    });
    this.lastMoveBtn?.addEventListener('click', () => {
      const lm = this.view?.lastMove;
      this._hideLastMoveChip();
      if (lm?.type === 'play' && Array.isArray(lm.placements) && lm.placements[0]) {
        this._inspectBoardCell(lm.placements[0].row, lm.placements[0].col);
      }
    });
    for (const btn of this.lastMoveReactBtns) {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        this._sendReaction(btn.dataset.emoji);
      });
    }
    this.gameoverInsight?.addEventListener('click', () => {
      const jumpRaw = this.gameoverInsight.dataset.jumpTurn;
      const jump = jumpRaw !== '' && Number.isInteger(Number(jumpRaw)) ? Number(jumpRaw) : null;
      this._openReview(this.view?.gameId, null, jump);
    });
    this.gameoverShareImgBtn?.addEventListener('click', () => this._shareGameOverImage());
    document.getElementById('tracker-close-btn').addEventListener('click', () => this.trackerModal.classList.add('hidden'));
    document.getElementById('review-btn').addEventListener('click', () => this._openReview());
    document.getElementById('review-close-btn').addEventListener('click', () => this._closeReview());
    for (const modal of [this.trackerModal, this.reviewModal]) {
      modal.addEventListener('click', (e) => {
        if (e.target !== modal) return;
        if (modal === this.reviewModal) this._closeReview();
        else modal.classList.add('hidden');
      });
    }

    this.nextTurnPill?.addEventListener('click', () => {
      const key = this._nextTurnKey;
      this._hideNextTurnPill();
      if (key) this._resumeSavedMatch(key);
    });

    // Shuffle button: quick tap shuffles; long-press (~420ms) cycles Vowels|Consonants <-> A–Z sort
    let shuffleHoldTimer = null;
    let shuffleDidLongPress = false;
    const clearShuffleHold = () => {
      if (shuffleHoldTimer) {
        clearTimeout(shuffleHoldTimer);
        shuffleHoldTimer = null;
      }
    };
    this.btnShuffle.addEventListener('pointerdown', (e) => {
      if (e.button && e.button !== 0) return;
      shuffleDidLongPress = false;
      clearShuffleHold();
      shuffleHoldTimer = setTimeout(() => {
        shuffleHoldTimer = null;
        shuffleDidLongPress = true;
        const mode = this.boardUI.sortRack();
        this.sound.play('shuffle');
        this.showToast(mode === 'vc' ? 'Sorted: Vowels · Consonants' : 'Sorted: A–Z');
      }, 420);
    });
    this.btnShuffle.addEventListener('pointerup', clearShuffleHold);
    this.btnShuffle.addEventListener('pointercancel', clearShuffleHold);
    this.btnShuffle.addEventListener('pointerleave', clearShuffleHold);
    this.btnShuffle.addEventListener('click', () => {
      if (shuffleDidLongPress) {
        shuffleDidLongPress = false;
        return;
      }
      this.boardUI.shuffleRack();
      this.sound.play('shuffle');
    });

    this.btnRecall.addEventListener('click', () => {
      this.boardUI.clearPending();
      this.sound.play('remove');
    });

    this.btnPlay.addEventListener('click', () => this._submitPlay());

    this.btnSwap.addEventListener('click', () => {
      if (this._isMyTurn()) this._openSwapModal();
    });

    // Pass is one tap from the rack, so it asks once more before giving the turn away
    this.btnPass.addEventListener('click', () => {
      if (!this._isMyTurn()) return;
      if (!this._passArmed) {
        this._passArmed = true;
        this.btnPass.classList.add('confirm');
        this.btnPass.querySelector('span').textContent = 'Tap to pass';
        clearTimeout(this._passArmTimer);
        this._passArmTimer = setTimeout(() => this._resetPassConfirm(), 2600);
        return;
      }
      this._resetPassConfirm();
      this._applyLocalAction('ACTION_PASS', {});
    });

    this.btnUndo.addEventListener('click', () => this.boardUI.undoLastPending());
    this.btnNudge.addEventListener('click', () => this._pingCurrentOpponent('nudge', this.btnNudge));
    this.btnResults.addEventListener('click', () => {
      if (!this.view || this.view.status !== 'finished') return;
      this.gameoverDismissedForGameId = null;
      this._showGameOverModal(this.view);
    });

    this.swapCancelBtn.addEventListener('click', () => this.swapModal.classList.add('hidden'));
    this.swapModal.addEventListener('click', (e) => {
      if (e.target === this.swapModal) this.swapModal.classList.add('hidden');
    });
    this.swapConfirmBtn.addEventListener('click', () => this._submitSwap());

    this.challengeBtn.addEventListener('click', () => this._applyLocalAction('ACTION_CHALLENGE', {}));
    this.acceptEndBtn.addEventListener('click', () => this._applyLocalAction('ACTION_ACCEPT_END', {}));

    this.callBtn.addEventListener('click', () => {
      this.menuModal.classList.add('hidden');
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
    this.lobbyHiscoresBtn?.addEventListener('click', () => {
      this.settingsModal.classList.add('hidden');
      this._openHiscoresModal();
    });
    this.menuHiscoresBtn?.addEventListener('click', () => {
      this.menuModal.classList.add('hidden');
      this._openHiscoresModal();
    });
    this.menuPingBtn?.addEventListener('click', () => this._pingCurrentOpponent('nudge', this.menuPingBtn));
    this.gameoverPingBtn?.addEventListener('click', () => this._pingCurrentOpponent('rematch', this.gameoverPingBtn));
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
      this._leaveRoom(false); // back to the lobby; the game stays in the games list
    });

    this.defCloseBtn.addEventListener('click', () => this._closeDefModal());
    this.defModal.addEventListener('click', (e) => {
      // Ignore the click a touch fires right after the tap that opened the sheet
      if (e.target === this.defModal && performance.now() - (this.defOpenedAt || 0) > 400) this._closeDefModal();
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
    this.gameoverCloseBtn.addEventListener('click', () => {
      this.gameoverDismissedForGameId = this.view?.gameId || null;
      this.gameoverModal.classList.add('hidden');
    });
    this.gameoverLobbyBtn.addEventListener('click', () => {
      this.gameoverModal.classList.add('hidden');
      this._leaveRoom(false);
    });
  }

  _renderSoundIcon() {
    const on = !this.sound.muted;
    this.muteToggleBtn.classList.toggle('active-icon', on);
    this.muteToggleBtn.setAttribute('aria-pressed', String(on));
  }

  // ==================== WORD DEFINITION INSPECTION ====================

  // ==================== COMPONENTS & BOOTSTRAP ====================

  _initComponents() {
    this.lobbyUI = new LobbyUI({
      onCreateRoom: ({ name, mode }) => this._startAsHost({ name, mode }),
      onStartAiGame: ({ name, mode, difficulty }) => this._startVsAi({ name, mode, difficulty }),
      onOpenLan: ({ name, mode }) => this._openLan({ name, mode }),
      onOpenPassPlay: () => this._openPassPlayModal(),
      onJoinRoom: ({ roomId, name }) => this._startAsGuest({ roomId, name }),
      onCancelRoom: () => this._leaveRoom(false),
      onRetryConnection: () => this._manualRetrySync(),
      onRetryLobby: () => {
        if (navigator.onLine === false) {
          this.showToast('Offline — Play computer, Pass & Play, or LAN');
          return;
        }
        this._refreshRemoteGames({ force: true });
      },
      onLexiconChange: () => this._renderStudyCard(),
      onToast: (msg) => this.showToast(msg),
    });
    this.lobbyUI.hydrateSavedName();

    this.lanLobby = new LanLobby({
      onConnected: (info) => this._onLanConnected(info),
      onCancel: () => {
        if (this.localKind) this._enterMode(null, null);
        this.lanResume = null;
        this._renderGamesList();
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
      loupeEl: document.getElementById('drag-loupe'),
      zoomToggleBtn: document.getElementById('zoom-toggle-btn'),
      onPendingChange: (pending) => this._updateMovePill(pending),
      onRequestBlankLetter: (_tile, callbacks) => this._openBlankModal(callbacks),
      onTileSound: (kind, step) => this.sound.play(kind, step),
      onHaptic: (kind) => this.sound.haptic(kind),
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

    window.addEventListener('resize', () => this._clampCallPip());
  }

  _clampCallPip() {
    if (!this.callPip || this.callPip.classList.contains('hidden') || !this.callPip.style.left) return;
    const parentRect = this.callPip.parentElement?.getBoundingClientRect();
    const pipRect = this.callPip.getBoundingClientRect();
    if (!parentRect || !pipRect.width) return;
    const curLeft = parseFloat(this.callPip.style.left) || 0;
    const curTop = parseFloat(this.callPip.style.top) || 0;
    const nx = Math.max(6, Math.min(Math.max(6, parentRect.width - pipRect.width - 6), curLeft));
    const ny = Math.max(6, Math.min(Math.max(6, parentRect.height - pipRect.height - 6), curTop));
    this.callPip.style.left = `${nx}px`;
    this.callPip.style.top = `${ny}px`;
  }

  _resetCallPipPosition() {
    if (!this.callPip) return;
    this.callPip.style.left = '';
    this.callPip.style.top = '';
    this.callPip.style.right = '';
  }

  _renderCallState(st) {
    const oppName = this.view ? this.view.players[1 - this.view.myIndex]?.name : 'Opponent';
    this.callBtn.classList.toggle('in-call', st !== 'idle');
    if (this.callBtnLabel) this.callBtnLabel.textContent = st === 'idle' ? 'Video call' : 'End call';
    this._renderPresenceUi();

    this.incomingCallPill.classList.toggle('hidden', st !== 'incoming');
    if (st === 'incoming') {
      this._hideLastMoveChip();
      this.incomingCallName.textContent = oppName;
      this.sound.play('turn');
    }

    const showPip = st === 'calling' || st === 'connecting' || st === 'active';
    this.callPip.classList.toggle('hidden', !showPip);
    if (!showPip) this._resetCallPipPosition();
    this.callPeerLabel.textContent = st === 'calling' ? 'Calling…' : st === 'connecting' ? 'Connecting…' : oppName;
    this._renderCallControls();
    if (showPip) this._clampCallPip();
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
      await getDictionary(getPreferredLexicon());
    } catch {
      this.showToast('Dictionary error');
    }
  }

  // Dictionary for the current game's word list (starts loading it if needed; may not be loaded yet)
  _dictionary() {
    const lexicon = lexiconOf(this.canonicalState || this.view);
    const dict = dictionaryFor(lexicon);
    if (!dict.isLoaded()) getDictionary(lexicon).catch(() => this.showToast('Dictionary error'));
    return dict;
  }

  _bootstrapFromUrlOrStorage() {
    const urlRoom = getRoomFromLocation();
    const saved = urlRoom ? this._loadSavedMatch(`room:${urlRoom.toUpperCase()}`) : null;
    const replayLink = getReplayFromLocation();
    if (replayLink) this._openReplay(replayLink);

    if (urlRoom) {
      if (saved) {
        this._resumeSavedMatch(`room:${urlRoom.toUpperCase()}`);
        return;
      }
      this.lobbyUI.showGuestInvite(urlRoom, false);
      return;
    }

    this._renderGamesList();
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

  _openNotificationTarget(rawUrl, { kind = null } = {}) {
    try {
      const u = new URL(rawUrl, window.location.href);
      if (u.origin !== window.location.origin) return;
      if (u.hash) {
        history.replaceState(null, '', `${window.location.pathname}${window.location.search}${u.hash}`);
      }
      this._handleHashNavigation({ fromNotification: true, kind });
    } catch { /* ignore */ }
  }

  _handleHashNavigation({ fromNotification = false, kind = null } = {}) {
    const replayLink = getReplayFromLocation();
    if (replayLink) {
      this._closeAllModals();
      this._openReplay(replayLink);
      return;
    }
    const urlRoom = getRoomFromLocation();
    if (!urlRoom) return;
    if (this.roomId && !this.isLocalGame && this.roomId.toUpperCase() === urlRoom.toUpperCase()) {
      // Already in this room: fetch fresh state (e.g. a rematch started while backgrounded)
      // and surface the Game Over / Rematch modal if they tapped a rematch notification.
      if (fromNotification) {
        this.gameoverDismissedForGameId = null;
        this._closeAllModals();
        this._refreshCurrentRoom({ openGameOverOnFinished: true });
        if (kind === 'rematch' && this.view?.status === 'finished') {
          this._showGameOverModal(this.view);
        }
      }
      return;
    }
    const saved = this._loadSavedMatch(`room:${urlRoom.toUpperCase()}`);
    if (saved) {
      this._resumeSavedMatch(`room:${urlRoom.toUpperCase()}`);
    } else {
      this._enterMode(null, null);
      this.gameScreen.classList.add('hidden');
      this.lobbyUI.show();
      this.lobbyUI.showGuestInvite(urlRoom, false);
    }
  }

  _closeAllModals() {
    this._replayReqId = (this._replayReqId || 0) + 1;
    this._reviewReqId = (this._reviewReqId || 0) + 1;
    this._studyReqId = (this._studyReqId || 0) + 1;
    this._hiscoresReqId = (this._hiscoresReqId || 0) + 1;
    this._gameoverInsightReqId = (this._gameoverInsightReqId || 0) + 1;
    this.defRequestId = (this.defRequestId || 0) + 1;
    if (this.blankCallbacks) {
      const cbs = this.blankCallbacks;
      this._closeBlankModal();
      cbs?.onCancel?.();
    } else {
      this.blankModal?.classList.add('hidden');
    }
    if (this.replay?.timer) {
      clearInterval(this.replay.timer);
      this.replay.timer = null;
    }
    this.replay = null;
    this.review = null;
    this.studySession = null;
    this.backToGameover = false;
    this.backToHistory = false;
    this.boardUI?.setInspectedCells([]);
    for (const modal of [
      this.swapModal,
      this.menuModal,
      this.defModal,
      this.gameoverModal,
      this.hiscoresModal,
      this.historyModal,
      this.trackerModal,
      this.reviewModal,
      this.replayModal,
      this.puzzleModal,
      this.studyModal,
      this.passplayModal,
      this.settingsModal,
      this.gamesModal,
      this.aiModal,
    ]) {
      modal?.classList.add('hidden');
    }
  }

  _closeTopModal() {
    if (this.blankModal && !this.blankModal.classList.contains('hidden')) {
      const cbs = this.blankCallbacks;
      this._closeBlankModal();
      cbs?.onCancel?.();
      return;
    }
    if (this.replayModal && !this.replayModal.classList.contains('hidden')) {
      this._closeReplay();
      return;
    }
    if (this.studyModal && !this.studyModal.classList.contains('hidden')) {
      this._closeStudy();
      return;
    }
    if (this.reviewModal && !this.reviewModal.classList.contains('hidden')) {
      this._closeReview();
      return;
    }
    if (this.defModal && !this.defModal.classList.contains('hidden')) {
      this._closeDefModal();
      return;
    }
    const closable = [
      this.trackerModal,
      this.swapModal,
      this.puzzleModal,
      this.hiscoresModal,
      this.historyModal,
      this.passplayModal,
      this.aiModal,
      this.gamesModal,
      this.settingsModal,
      this.menuModal,
      this.gameoverModal,
    ];
    for (const modal of closable) {
      if (modal && !modal.classList.contains('hidden')) {
        if (modal === this.gameoverModal) this.gameoverDismissedForGameId = this.view?.gameId || null;
        modal.classList.add('hidden');
        return;
      }
    }
  }

  // Common reset before entering any game mode
  _enterMode(localKind, role) {
    this._dailyReqId = (this._dailyReqId || 0) + 1;
    if (!localKind && !role && this._pendingSwReload) {
      this._pendingSwReload = false;
      window.location.reload();
      return;
    }
    this.call?.endCall(true);
    this._destroyRoom();
    this._closeLan();
    this._clearAiTimer();
    this._hidePassShield();
    this._hideLastMoveChip();
    this._hideNextTurnPill();
    this._setBlitzClock(null);
    this._closeAllModals();
    this._cancelScoreAnimation(this.hudP0Score);
    this._cancelScoreAnimation(this.hudP1Score);
    this.boardUI?.clearPending();
    this.boardUI?.setInspectedCells([]);
    this.boardUI?.resetZoom(false);
    this.localKind = localKind;
    this.role = role;
    if (localKind !== 'ai') this.aiDifficulty = null;
    this.roomId = null;
    this.hintState = null;
    this.puzzle = null;
    this.gameoverDismissedForGameId = null;
    this.lastRenderedSeq = 0;
    this.lastRenderedGameId = null;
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

  // ==================== PASS & PLAY SHIELD ====================

  // ==================== LAN (ZERO-INTERNET WEBRTC) ====================

  // ==================== ONLINE ROOMS ====================

  // ==================== ONLINE ACTION OUTBOX (WORKS OFFLINE, SYNCS ON RECONNECT) ====================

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
      if (!this.lanSession?.send('LAN_ACTION', { type, payload })) {
        this.showToast('LAN disconnected');
      } else if (type === 'ACTION_PLAY') {
        this.btnPlay.disabled = true;
      }
      return null;
    }
    // Online rooms in v56+ hold a per-seat redacted view (no hidden bag/opponent rack):
    // apply optimistic local UI instantly (0ms) and let the server commit & deal replacement tiles.
    if (!this.isLocalGame && !this.canonicalState) {
      if (!this.view) return null;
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

      const prevView = this.view;
      const res = applyOptimisticOnlineAction(prevView, action, { dictionary: this._dictionary() });
      if (!res.ok && res.invalidWords?.length && playerIndex === this.myIndex) {
        logRejectedWords(res.invalidWords);
      }
      if (!res.ok) {
        if (!silent) {
          if (type === 'ACTION_PLAY') {
            this.boardUI?.shakePending();
            this.sound.play('error');
          }
          this.showToast(res.error);
        }
        return res;
      }
      if (!silent) {
        this.boardUI.clearPending();
        if (type === 'ACTION_PLAY') {
          this.sound.play(res.view?.lastMove?.isBingo ? 'bingo' : 'submit');
        }
      }
      this._queueOnlineAction(action, prevView, res.view, this._buildNotifyPayload(res.view));
      this._presentOnlineState();
      if (!silent && (res.view.status === 'finished' || res.view.turn !== this.myIndex)) {
        this._maybeShowNextTurnPill();
      }
      return { ok: true, state: res.view, moveResult: res.moveResult };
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

    let prev = this.canonicalState;
    if (this.isLocalGame && prev.blitzMinutes > 0 && Array.isArray(prev.clocksMs)) {
      prev = this._deductLocalBlitz(prev, playerIndex);
      if (prev.clocksMs[playerIndex] <= 0) {
        const flagged = applyTimeout(prev, playerIndex);
        if (flagged.ok) {
          this.boardUI.clearPending();
          this._commitLocalState(flagged.state);
          this.showToast("Time's up!");
          return flagged;
        }
      }
    }
    const res = applyAction(prev, action, { dictionary: this._dictionary() });
    // Only my own phonies become study cards (not a Pass & Play partner's or a LAN guest's)
    if (!res.ok && res.invalidWords?.length && playerIndex === this.myIndex && this.localKind !== 'passplay') {
      logRejectedWords(res.invalidWords);
    }
    if (!res.ok) {
      if (!silent) {
        if (type === 'ACTION_PLAY') {
          this.boardUI?.shakePending();
          this.sound.play('error');
        }
        this.showToast(res.error);
      }
      return res;
    }

    if (!silent) {
      this.boardUI.clearPending();
      if (type === 'ACTION_PLAY') {
        this.sound.play(res.state?.lastMove?.isBingo ? 'bingo' : 'submit');
      }
    }

    if (this.isLocalGame) {
      this._commitLocalState(res.state);
    } else {
      this._queueOnlineAction(action, prev, res.state, this._buildNotifyPayload(res.state));
      this._presentOnlineState();
    }
    if (!silent && !this.isLocalGame && (res.state.status === 'finished' || res.state.turn !== this.myIndex)) {
      this._maybeShowNextTurnPill();
    }
    return res;
  }

  async _submitPlay() {
    if (!this._isMyTurn()) return;
    const pending = this.boardUI.getPendingPlacements();
    if (pending.length === 0) return;
    if (this.localKind === 'puzzle') {
      if (!this._dictionary().isLoaded()) {
        this.btnPlay.disabled = true;
        this.btnPlay.classList.add('btn-busy');
        this.showToast('Loading word list…');
        try {
          await getDictionary(lexiconOf(this.view));
        } catch {
          this.showToast('Could not load word list');
          return;
        } finally {
          this.btnPlay.classList.remove('btn-busy');
          this._updateMovePill(this.boardUI.getPendingPlacements());
        }
        if (this.localKind !== 'puzzle') return;
        const stillPending = this.boardUI.getPendingPlacements();
        if (stillPending.length === 0) return;
        this._submitPuzzle(stillPending);
        return;
      }
      this._submitPuzzle(pending);
      return;
    }

    // If the word list is still decompressing on a cold start, wait cleanly and auto-submit
    const activeState = this.canonicalState || this.view;
    const needsDict = activeState && activeState.mode !== 'challenge';
    if (needsDict && !this._dictionary().isLoaded()) {
      const seqBefore = activeState.seq;
      const gameIdBefore = activeState.gameId;
      const lex = lexiconOf(activeState);
      this.btnPlay.disabled = true;
      this.btnPlay.classList.add('btn-busy');
      this.showToast('Loading word list…');
      try {
        await getDictionary(lex);
      } catch {
        this.showToast('Could not load word list');
        return;
      } finally {
        this.btnPlay.classList.remove('btn-busy');
        this._updateMovePill(this.boardUI.getPendingPlacements());
      }
      const nowState = this.canonicalState || this.view;
      if (!this._isMyTurn() || nowState?.gameId !== gameIdBefore || nowState?.seq !== seqBefore) return;
      const stillPending = this.boardUI.getPendingPlacements();
      if (stillPending.length === 0) return;
      const placements = stillPending.map((p) => ({
        row: p.row,
        col: p.col,
        tileId: p.tile.id,
        assignedLetter: p.tile.isBlank ? p.tile.assignedLetter : undefined,
      }));
      this._applyLocalAction('ACTION_PLAY', { placements });
      return;
    }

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

  _cancelScoreAnimation(el) {
    if (!el || !this._scoreAnims) return;
    const prev = this._scoreAnims.get(el);
    if (!prev) return;
    if (prev.rafId) cancelAnimationFrame(prev.rafId);
    if (prev.timerId) clearTimeout(prev.timerId);
    el.classList.remove('score-bump');
    this._scoreAnims.delete(el);
  }

  _animateScoreCounter(el, fromVal, toVal) {
    if (!this._scoreAnims) this._scoreAnims = new WeakMap();
    this._cancelScoreAnimation(el);
    if (fromVal === toVal) {
      el.textContent = String(toVal);
      return;
    }
    el.classList.add('score-bump');
    const start = performance.now();
    const duration = 380;
    const state = { rafId: null, timerId: null };
    this._scoreAnims.set(el, state);
    const step = (now) => {
      if (this._scoreAnims.get(el) !== state) return;
      const t = Math.min(1, (now - start) / duration);
      const eased = 1 - Math.pow(1 - t, 3);
      el.textContent = String(Math.round(fromVal + (toVal - fromVal) * eased));
      if (t < 1) {
        state.rafId = requestAnimationFrame(step);
      } else {
        state.rafId = null;
        el.textContent = String(toVal);
        state.timerId = setTimeout(() => {
          el.classList.remove('score-bump');
          if (this._scoreAnims.get(el) === state) this._scoreAnims.delete(el);
        }, 140);
      }
    };
    state.rafId = requestAnimationFrame(step);
  }

  _renderView(view) {
    if (!view) return;
    this._renderTimerChip();
    this._renderBlitzClocks();

    const isNewGame = Boolean(this.lastRenderedGameId && view.gameId !== this.lastRenderedGameId);
    const isFreshUpdate = isNewGame || (view.seq > this.lastRenderedSeq && this.lastRenderedSeq > 0);
    const isNewTurnForMe =
      isFreshUpdate &&
      view.status === 'playing' &&
      view.turn === view.myIndex &&
      this.localKind !== 'passplay' &&
      view.lastMove?.playerIndex !== view.myIndex;
    this.lastRenderedSeq = view.seq;
    this.lastRenderedGameId = view.gameId;

    if (isNewGame) {
      this.gameoverDismissedForGameId = null;
      this._closeDefModal();
      this._closeBlankModal();
      this.swapModal?.classList.add('hidden');
      this.boardUI.clearPending();
      this.displayedScores = [0, 0];
    } else if (view.lastMove?.playerIndex === view.myIndex && view.lastMove?.type === 'play') {
      this.boardUI.clearPending();
    }

    this.hudP0Name.textContent = view.players[0].name;
    this.hudP1Name.textContent = view.players[1].name;

    const s0 = view.players[0].score;
    const s1 = view.players[1].score;
    if (isFreshUpdate) {
      this._animateScoreCounter(this.hudP0Score, this.displayedScores[0], s0);
      this._animateScoreCounter(this.hudP1Score, this.displayedScores[1], s1);
    } else {
      this._cancelScoreAnimation(this.hudP0Score);
      this._cancelScoreAnimation(this.hudP1Score);
      this.hudP0Score.textContent = String(s0);
      this.hudP1Score.textContent = String(s1);
    }
    this.displayedScores = [s0, s1];

    const playing = view.status === 'playing';
    this.hudP0.classList.toggle('active-turn', playing && view.turn === 0);
    this.hudP1.classList.toggle('active-turn', playing && view.turn === 1);
    this.hudP0.classList.toggle('waiting-turn', playing && view.turn !== 0);
    this.hudP1.classList.toggle('waiting-turn', playing && view.turn !== 1);
    this._renderPresenceUi();

    this.boardUI.setGameState(view);

    const isUnseenOpponentMove = this._checkAndMarkUnseenOpponentMove(view);
    const shouldAnimateMove = isFreshUpdate || isUnseenOpponentMove;

    if (shouldAnimateMove && view.lastMove?.type === 'play' && Array.isArray(view.lastMove.placements) && view.lastMove.placements.length > 0) {
      this.boardUI.animatePlayFeedback({
        placements: view.lastMove.placements,
        score: view.lastMove.score || 0,
        isBingo: view.lastMove.isBingo,
        isMine: view.lastMove.playerIndex === view.myIndex,
      });
    }

    this._updateChallengePill();
    this._updateHintButton();
    this._updateMovePill(this.boardUI.getPendingPlacements());

    if (shouldAnimateMove && view.status === 'playing' && view.lastMove && view.lastMove.playerIndex !== view.myIndex && this.localKind !== 'passplay') {
      this._showLastMoveChip(view);
    } else if (isFreshUpdate && view.lastMove?.playerIndex === view.myIndex) {
      if (view.lastMove.type === 'play' && view.lastMove.isBingo && this.localKind !== 'passplay' && this.localKind !== 'puzzle') {
        this._showBingoChip(view.lastMove);
      } else {
        this._hideLastMoveChip();
      }
    }

    if (isNewTurnForMe) {
      this.sound.play('turn');
    }

    if (view.status === 'finished') {
      this._archiveFinished(view);
      const reviewOrReplayOpen =
        (this.reviewModal && !this.reviewModal.classList.contains('hidden')) ||
        (this.replayModal && !this.replayModal.classList.contains('hidden'));
      if (this.gameoverDismissedForGameId !== view.gameId && !reviewOrReplayOpen) {
        this._showGameOverModal(view);
      }
    } else {
      this.gameoverModal.classList.add('hidden');
    }
  }

  // Keep every finished game locally for review, replays and study (idempotent per gameId).
  _archiveFinished(view) {
    if (!view?.gameId || this.archivedGameIds.has(view.gameId)) return;
    this.archivedGameIds.add(view.gameId);
    const state = this.canonicalState?.gameId === view.gameId ? this.canonicalState : view;
    const record = {
      gameId: view.gameId,
      state: structuredClone(state),
      role: this.role,
      myIndex: view.myIndex,
      lexicon: lexiconOf(state),
      finishedAt: Date.now(),
      hintsUsed: this.hintsUsed.get(view.gameId) || 0,
    };
    if (Array.isArray(this._archivedGamesCache)) {
      this._archivedGamesCache = [record, ...this._archivedGamesCache.filter((e) => e?.gameId !== view.gameId)];
    }
    this.lobbyHistoryBtn?.classList.remove('hidden');
    archiveGame(record)
      .then(() => this.aiDifficulty === 'matched' && this._loadPlayerLevel())
      .catch(() => {});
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
    this._syncPlacingActivity?.(pending.length);
    if (pending.length > 0) {
      this._hideLastMoveChip();
      this._hideNextTurnPill();
    }
    this._renderActionBar(pending);
  }

  _resetPassConfirm() {
    clearTimeout(this._passArmTimer);
    this._passArmTimer = null;
    this._passArmed = false;
    this.btnPass?.classList.remove('confirm');
    const label = this.btnPass?.querySelector('span');
    if (label) label.textContent = 'Pass';
  }

  // The bar under the board always shows what you can do right now, so nothing is hidden in a menu
  _renderActionBar(pending = this.boardUI?.getPendingPlacements?.() || []) {
    const bar = this.actionBar;
    if (!bar) return;
    const view = this.view;
    const myTurn = Boolean(view) && this._isMyTurn();
    let state = 'waiting';
    if (view?.status === 'finished') state = 'finished';
    else if (view && pending.length > 0) state = 'placing';
    else if (view && myTurn && !view.pendingEndGame) state = 'idle';
    if (bar.dataset.state !== state) {
      bar.dataset.state = state;
      this._resetPassConfirm();
    }
    if (!view) {
      this.actionStatus.textContent = '';
      this.btnNudge.classList.add('hidden');
      this.btnPlay.disabled = true;
      return;
    }

    this.btnPlay.disabled = state !== 'placing' || !myTurn || view.pendingEndGame;

    const isPuzzle = this.localKind === 'puzzle';
    this.btnSwap.classList.toggle('hidden', isPuzzle);
    this.btnPass.classList.toggle('hidden', isPuzzle);
    this.actionIdleNote.classList.toggle('hidden', !isPuzzle);
    if (isPuzzle) this.actionIdleNote.textContent = 'Find the best play';
    const swapBlocked = (view.bagCount ?? 0) < MIN_BAG_FOR_SWAP;
    this.btnSwap.disabled = swapBlocked;
    this.btnSwap.title = swapBlocked ? `Swapping needs ${MIN_BAG_FOR_SWAP} or more tiles in the bag` : 'Swap tiles';

    if (state === 'waiting') {
      const opp = view.players[1 - view.myIndex]?.name || 'your opponent';
      let text;
      if (view.pendingEndGame) text = myTurn ? 'Accept or challenge the last play' : `Waiting for ${opp} to accept`;
      else if (this.isAiGame) text = `${opp} is thinking…`;
      else text = `Waiting for ${opp}`;
      this.actionStatus.textContent = text;
      this.btnNudge.classList.toggle('hidden', this.isLocalGame || myTurn);
    }
  }

  _checkAndMarkUnseenOpponentMove(view) {
    if (!view?.gameId || !view.lastMove || this.localKind === 'passplay' || this.localKind === 'puzzle') return false;
    const SEEN_KEY = 'zach_scrabble_seen_moves_v1';
    let map = {};
    try {
      const raw = JSON.parse(localStorage.getItem(SEEN_KEY) || '{}');
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) map = raw;
    } catch { /* ignore */ }
    const prevSeen = Number(map[view.gameId] || 0);
    const unseenOpp = view.lastMove.playerIndex !== view.myIndex && view.seq > prevSeen;
    if (view.seq > prevSeen) {
      map[view.gameId] = view.seq;
      const entries = Object.entries(map).slice(-50);
      try { localStorage.setItem(SEEN_KEY, JSON.stringify(Object.fromEntries(entries))); } catch { /* ignore */ }
    }
    return unseenOpp;
  }

  _showLastMoveChip(view) {
    if (!this.lastMoveChip || !this.lastMoveBtn) return;
    // Never overlap the Challenge pill or incoming call pill
    if (!this.challengePill.classList.contains('hidden') || !this.incomingCallPill.classList.contains('hidden')) {
      this._hideLastMoveChip();
      return;
    }
    const lm = view.lastMove;
    if (!lm) return;
    let label = '';
    if (lm.type === 'play' && Array.isArray(lm.words) && lm.words[0]) {
      label = `${lm.playerName} played ${lm.words[0]} +${lm.score || 0}`;
    } else if (lm.type === 'swap') {
      label = `${lm.playerName} swapped ${lm.count || 'tiles'}`;
    } else if (lm.type === 'pass') {
      label = `${lm.playerName} passed`;
    } else {
      return;
    }
    this.lastMoveBtn.textContent = label;
    this.lastMoveShare?.classList.add('hidden');
    this.lastMoveChip.classList.remove('is-bingo');
    this._bingoShareMove = null;
    const canReact = Boolean(!this.isLocalGame && this.roomId && lm.type === 'play');
    this.lastMoveReactions?.classList.toggle('hidden', !canReact);
    this.lastMoveChip.classList.remove('hidden');
    clearTimeout(this._lastMoveChipTimer);
    this._lastMoveChipTimer = setTimeout(() => this._hideLastMoveChip(), canReact ? 7000 : 5000);
  }

  _showBingoChip(lm) {
    if (!this.lastMoveChip || !this.lastMoveBtn) return;
    if (!this.challengePill.classList.contains('hidden') || !this.incomingCallPill.classList.contains('hidden')) return;
    const word = Array.isArray(lm.words) && lm.words[0] ? lm.words[0] : 'Bingo';
    this.lastMoveBtn.textContent = `Bingo! ${word} +${lm.score || 0}`;
    this.lastMoveReactions?.classList.add('hidden');
    this.lastMoveShare?.classList.remove('hidden');
    this._bingoShareMove = lm;
    this.lastMoveChip.classList.add('is-bingo');
    this.lastMoveChip.classList.remove('hidden');
    clearTimeout(this._lastMoveChipTimer);
    this._lastMoveChipTimer = setTimeout(() => this._hideLastMoveChip(), 9000);
  }

  _hideLastMoveChip() {
    clearTimeout(this._lastMoveChipTimer);
    this._lastMoveChipTimer = null;
    this.lastMoveChip?.classList.add('hidden');
  }

  _maybeShowNextTurnPill() {
    if (!this.nextTurnPill || this.localKind === 'passplay' || this.localKind === 'puzzle') return;
    if (!this.incomingCallPill?.classList.contains('hidden')) return;
    const curKey = this._currentGameKey();
    const waiting = sortGames(this._savedGames()).filter((g) => g.myTurn && g.key !== curKey);
    if (waiting.length === 0) {
      this._hideNextTurnPill();
      return;
    }
    const next = waiting[0];
    const s = next.entry.state;
    const me = myIndexOf(next.entry);
    const opp =
      next.entry.role === 'ai'
        ? 'AI'
        : next.entry.role === 'passplay'
          ? 'Pass & Play'
          : s?.players?.[1 - me]?.name || next.entry.roomId || 'next game';
    this._nextTurnKey = next.key;
    const suffix = waiting.length > 1 ? ` (+${waiting.length - 1})` : '';
    this.nextTurnPill.textContent = `Your turn vs ${opp}${suffix} →`;
    this.nextTurnPill.classList.remove('hidden');
    clearTimeout(this._nextTurnTimer);
    this._nextTurnTimer = setTimeout(() => this._hideNextTurnPill(), 8500);
  }

  _hideNextTurnPill() {
    clearTimeout(this._nextTurnTimer);
    this._nextTurnTimer = null;
    this._nextTurnKey = null;
    this.nextTurnPill?.classList.add('hidden');
  }

  // ==================== LIVE BLITZ CHESS CLOCKS ====================

  _formatBlitzMs(ms) {
    const clamped = Math.max(0, Math.round(ms));
    if (clamped < 10000) {
      return `${(clamped / 1000).toFixed(1)}`;
    }
    const totalSec = Math.ceil(clamped / 1000);
    const m = Math.floor(totalSec / 60);
    const s = totalSec % 60;
    return `${m}:${String(s).padStart(2, '0')}`;
  }

  _setBlitzClock(bc) {
    if (!bc || !Array.isArray(bc.clocksMs) || bc.clocksMs.length !== 2) {
      this.blitzClock = null;
      this._stopBlitzTick();
      this._renderBlitzClocks();
      return;
    }
    const skewMs = Number.isFinite(bc.serverNow) ? Date.now() - bc.serverNow : 0;
    this.blitzClock = {
      clocksMs: [Math.max(0, Number(bc.clocksMs[0]) || 0), Math.max(0, Number(bc.clocksMs[1]) || 0)],
      startedAt: Number(bc.startedAt) + skewMs,
      turn: bc.turn === 1 ? 1 : 0,
    };
    this._startBlitzTick();
    this._renderBlitzClocks();
  }

  _syncLocalBlitzClock() {
    const s = this.canonicalState;
    const shieldUp = Boolean(this.passShield && !this.passShield.classList.contains('hidden'));
    if (!this.isLocalGame || !s || s.status !== 'playing' || !(s.blitzMinutes > 0) || !Array.isArray(s.clocksMs) || shieldUp) {
      if (this.isLocalGame) this._setBlitzClock(null);
      return;
    }
    this.blitzClock = {
      clocksMs: s.clocksMs.slice(0, 2),
      startedAt: Date.now(),
      turn: s.turn,
    };
    this._startBlitzTick();
    this._renderBlitzClocks();
  }

  _deductLocalBlitz(state, playerIndex) {
    if (!state || !(state.blitzMinutes > 0) || !Array.isArray(state.clocksMs)) return state;
    const bc = this.blitzClock;
    if (!bc || bc.turn !== playerIndex) return state;
    const elapsed = Math.max(0, Date.now() - bc.startedAt);
    const clocksMs = state.clocksMs.slice(0, 2);
    clocksMs[playerIndex] = Math.max(0, Math.round(clocksMs[playerIndex] - elapsed));
    return { ...state, clocksMs };
  }

  _startBlitzTick() {
    if (this._blitzTickTimer) return;
    this._blitzTickTimer = setInterval(() => this._onBlitzTick(), 200);
  }

  _stopBlitzTick() {
    if (this._blitzTickTimer) {
      clearInterval(this._blitzTickTimer);
      this._blitzTickTimer = null;
    }
  }

  _onBlitzTick() {
    const view = this.view;
    if (!view || view.status !== 'playing' || !(view.blitzMinutes > 0) || !this.blitzClock) {
      this._stopBlitzTick();
      this._renderBlitzClocks();
      return;
    }
    const rem = this._renderBlitzClocks();
    if (this.isLocalGame && this.canonicalState && rem && rem[this.blitzClock.turn] <= 0) {
      const loser = this.blitzClock.turn;
      const zeroed = {
        ...this.canonicalState,
        clocksMs: this.canonicalState.clocksMs.map((ms, i) => (i === loser ? 0 : ms)),
      };
      this._stopBlitzTick();
      const res = applyTimeout(zeroed, loser);
      if (res.ok) {
        this.boardUI.clearPending();
        this._commitLocalState(res.state);
        this.showToast(`${zeroed.players[loser].name} ran out of time!`);
      }
    }
  }

  _renderBlitzClocks() {
    const els = [this.hudP0Clock, this.hudP1Clock];
    const view = this.view;
    const show = Boolean(view && view.blitzMinutes > 0 && Array.isArray(view.clocksMs) && view.clocksMs.length === 2);
    if (!show) {
      for (const el of els) el?.classList.add('hidden');
      return null;
    }
    const base = this.blitzClock ? this.blitzClock.clocksMs : view.clocksMs;
    const rem = [base[0], base[1]];
    const running = Boolean(view.status === 'playing' && view.guestJoined !== false && this.blitzClock);
    if (running) {
      const elapsed = Math.max(0, Date.now() - this.blitzClock.startedAt);
      rem[this.blitzClock.turn] = Math.max(0, rem[this.blitzClock.turn] - elapsed);
    }
    for (let i = 0; i < 2; i++) {
      const el = els[i];
      if (!el) continue;
      el.classList.remove('hidden');
      el.textContent = this._formatBlitzMs(rem[i]);
      const active = running && this.blitzClock.turn === i;
      el.classList.toggle('active', active);
      el.classList.toggle('low', rem[i] > 0 && rem[i] <= 60000 && rem[i] > 15000);
      el.classList.toggle('critical', rem[i] <= 15000);
    }
    return rem;
  }

  _sendReaction(emoji) {
    if (!emoji || this.isLocalGame || !this.room) return;
    this.room.send('REACTION', { emoji });
    this._spawnReactionFloat(emoji, true);
    this._hideLastMoveChip();
  }

  _handleIncomingReaction(emoji) {
    if (!emoji || this.isLocalGame) return;
    this._spawnReactionFloat(emoji, false);
  }

  _spawnReactionFloat(emoji, isMine = false) {
    const vp = this.boardUI?.viewportEl;
    if (!vp) return;
    const ALLOWED = new Set(['🔥', '🤯', '👏', '😤']);
    if (!ALLOWED.has(emoji)) return;
    this.sound?.play('react');
    const el = document.createElement('div');
    el.className = 'reaction-float' + (isMine ? ' mine' : '');
    el.textContent = emoji;
    vp.appendChild(el);
    setTimeout(() => el.remove(), 1250);
  }

  // ==================== MODALS ====================

  // ==================== SERIES SCOREBOARD & GLOBAL HIGH SCORES ====================

  // ==================== PERSISTENCE & UTILS ====================

  _currentGameKey() {
    return gameKey({ role: this.role, roomId: this.roomId });
  }

  _saveMatch() {
    // LAN guests hold only a view (the host owns the game); nothing to resume without the host
    const toSave = this.canonicalState || (!this.isLocalGame ? this.view : null);
    if (!this.role || this.role === 'lan-guest' || !toSave) return;
    if (!this.roomId && !this.isLocalGame) return;
    try {
      const p0 = toSave.players[0];
      const p1 = toSave.players[1];
      const label = { ai: 'AI', passplay: 'Pass & Play', 'lan-host': 'LAN' }[this.role] || this.roomId;
      const summary = `${p0.name} ${p0.score}–${p1.score} ${p1.name} · ${label}`;
      saveGame({
        roomId: this.roomId,
        role: this.role,
        aiDifficulty: this.aiDifficulty,
        name: this.myName,
        summary,
        savedAt: Date.now(),
        state: toSave,
        outbox: this.isLocalGame ? null : this.outbox,
        series: this.isLocalGame ? this.roomSeries : null,
        deadlineAt: this.isLocalGame ? null : this.deadlineAt ?? null,
      });
    } catch { /* ignore */ }
    this._updateBadge();
  }

  // Validate a saved entry (localStorage is shared with the rest of the origin) before anything renders it
  _validateSavedEntry(parsed) {
    if (!parsed || typeof parsed !== 'object') return null;
    const roleOk =
      LOCAL_ROLES.includes(parsed.role) ||
      ((parsed.role === 'host' || parsed.role === 'guest') && typeof parsed.roomId === 'string');
    if (!roleOk) return null;
    if (
      parsed.state !== null &&
      parsed.state !== undefined &&
      !validateGameState(parsed.state) &&
      !validatePlayerView(parsed.state)
    ) {
      return null;
    }
    if (LOCAL_ROLES.includes(parsed.role) && (!parsed.state || !validateGameState(parsed.state))) return null;
    if (typeof parsed.name !== 'string') parsed.name = '';
    if (typeof parsed.summary !== 'string') parsed.summary = '';
    if (!Number.isFinite(parsed.savedAt)) parsed.savedAt = 0;
    if (!Number.isFinite(parsed.deadlineAt)) parsed.deadlineAt = null;
    parsed.series = this._sanitizeSeries(parsed.series);
    return parsed;
  }

  _savedGames() {
    return loadGames((entry) => this._validateSavedEntry(entry));
  }

  _loadSavedMatch(key) {
    return key ? this._savedGames()[key] || null : null;
  }

  _clearSavedMatch(key = this._currentGameKey()) {
    removeGame(key);
    this._updateBadge();
  }

  showToast(message) {
    this.toastEl.textContent = message;
    this.toastEl.classList.remove('hidden');
    clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => this.toastEl.classList.add('hidden'), 2200);
  }
}

mixin(ScrabbleApp, PushUi, Modals, LocalModes, LanMode, OnlineMode, Insights, PuzzleMode, ReplayMode, StudyMode, GamesList);

window.addEventListener('DOMContentLoaded', () => {
  const app = new ScrabbleApp();
  const host = window.location.hostname;
  if (host === 'localhost' || host === '127.0.0.1' || window.location.search.includes('debug=1')) {
    window.__scrabbleApp = app;
  }
});
