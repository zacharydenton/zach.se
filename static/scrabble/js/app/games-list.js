// "Your games" in the lobby (mixed into ScrabbleApp): every saved game with whose turn it is, kept fresh
// from the server, queued moves sent in the background, and the home-screen badge.

import { sortGames, myIndexOf, isMyTurn, saveGame, removeGame } from '../games-store.js';
import { AI_DIFFICULTIES } from '../ai.js';
import { sendRoomActions, fetchRoomState } from '../cloud-room.js';
import { lexiconOf, lexiconLabel } from '../lexicons.js';
import { validateGameState, validatePlayerView } from '../state-schema.js';
import { kvSet } from '../archive.js';
import { h } from './util.js';

const REFRESH_MIN_MS = 15000;

export function timeAgo(ms, now = Date.now()) {
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 60) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const hrs = Math.round(m / 60);
  if (hrs < 48) return `${hrs}h ago`;
  return `${Math.round(hrs / 24)}d ago`;
}

export function timeLeft(deadlineAt, now = Date.now()) {
  const m = Math.max(0, Math.round((deadlineAt - now) / 60000));
  if (m < 60) return `${m}m left`;
  const hrs = Math.floor(m / 60);
  return hrs < 48 ? `${hrs}h left` : `${Math.round(hrs / 24)}d left`;
}

function describe(entry) {
  const s = entry.state;
  const me = myIndexOf(entry);
  let title;
  if (entry.role === 'ai') title = `vs ${AI_DIFFICULTIES[entry.aiDifficulty]?.label || ''} AI`.replace('  ', ' ');
  else if (entry.role === 'passplay') title = s ? `${s.players[0].name} vs ${s.players[1].name}` : 'Pass & Play';
  else if (entry.role === 'lan-host') title = s ? `LAN vs ${s.players[1].name}` : 'LAN';
  else if (!s || (entry.role === 'host' && s.guestJoined === false)) title = `Room ${entry.roomId} · open`;
  else title = `vs ${s.players[1 - me].name}`;

  let status;
  if (!s) status = 'Connecting…';
  else if (s.status === 'finished') {
    const w = s.endSummary?.winnerIndex;
    status = w === null || w === undefined ? 'Draw' : (entry.role === 'passplay' ? `${s.players[w].name} won` : w === me ? 'You won' : 'You lost');
  } else if (entry.role === 'host' && s.guestJoined === false) status = 'Waiting for opponent';
  else if (isMyTurn(entry)) status = 'Your turn';
  else status = 'Their turn';

  const score = s ? (entry.role === 'passplay' ? `${s.players[0].score}–${s.players[1].score}` : `${s.players[me].score}–${s.players[1 - me].score}`) : '';
  return { title, status, score };
}

export class GamesList {
  _ensureGamesListPressTracking() {
    if (this._gamesListPressBound) return;
    this._gamesListPressBound = true;
    this._gamesListPressCount = 0;
    this._deferredGamesRender = false;
    this._gamesListPressTimer = null;

    const release = () => {
      if (this._gamesListPressTimer) {
        clearTimeout(this._gamesListPressTimer);
        this._gamesListPressTimer = null;
      }
      this._gamesListPressCount = 0;
      if (this._deferredGamesRender) {
        // Yield one tick so the browser finishes firing the tap's click event on the intact button first
        setTimeout(() => {
          if (!this._deferredGamesRender) return;
          this._deferredGamesRender = false;
          if (!this.roomId && !this.localKind) this._renderGamesList();
        }, 0);
      }
    };

    const onDown = () => {
      this._gamesListPressCount += 1;
      clearTimeout(this._gamesListPressTimer);
      this._gamesListPressTimer = setTimeout(release, 1500);
    };

    for (const el of [this.gamesListEl, this.gamesModalList]) {
      if (!el) continue;
      el.addEventListener('pointerdown', onDown, { passive: true });
      el.addEventListener('pointerup', release, { passive: true });
      el.addEventListener('pointercancel', release, { passive: true });
    }
  }

  _renderGamesList({ deferIfPressed = false } = {}) {
    const box = this.gamesListEl;
    if (!box) return;
    this._ensureGamesListPressTracking();
    if (deferIfPressed && this._gamesListPressCount > 0) {
      this._deferredGamesRender = true;
      return;
    }
    this._deferredGamesRender = false;
    const games = sortGames(this._savedGames());
    // The lobby never scrolls: show the top few, the rest behind "All games"
    const max = window.innerHeight < 720 ? 2 : 3;
    const shown = games.length > max ? games.slice(0, max - 1) : games;
    box.classList.toggle('hidden', games.length === 0);
    box.replaceChildren(...shown.map((g) => this._gameRow(g)));
    if (shown.length < games.length) {
      const waiting = games.slice(shown.length).filter((g) => g.myTurn).length;
      const more = h('button', 'game-row-more', `All games (${games.length})`,
        waiting ? h('span', 'btn-badge', String(waiting)) : '');
      more.type = 'button';
      more.addEventListener('click', () => {
        this._renderAllGames();
        this.gamesModal.classList.remove('hidden');
      });
      box.append(more);
    }
    if (!this.gamesModal.classList.contains('hidden')) this._renderAllGames();
  }

  _renderAllGames() {
    const games = sortGames(this._savedGames());
    if (!games.length) this.gamesModal.classList.add('hidden');
    this.gamesModalList.replaceChildren(...games.map((g) => this._gameRow(g)));
  }

  _gameRow({ key, entry, myTurn }) {
    const { title, status, score } = describe(entry);
    const s = entry.state;
    let lastPlay = null;
    const lm = s?.lastMove;
    if (lm?.type === 'play' && Array.isArray(lm.words) && lm.words[0]) {
      lastPlay = `${lm.words[0]} +${lm.score ?? 0}`;
    } else if (lm?.type === 'swap') {
      lastPlay = 'Swapped';
    } else if (lm?.type === 'pass') {
      lastPlay = 'Passed';
    }
    const bits = [
      score,
      lastPlay,
      s?.blitzMinutes > 0 ? `${s.blitzMinutes}m blitz` : null,
      s ? lexiconLabel(lexiconOf(s)) : null,
      entry.savedAt ? timeAgo(entry.savedAt) : null,
    ];
    // The move timer runs for whoever is on turn; say whose clock it is
    if (entry.deadlineAt && s?.status === 'playing') {
      bits.push(myTurn ? timeLeft(entry.deadlineAt) : `they have ${timeLeft(entry.deadlineAt).replace(' left', '')}`);
    }
    const unsent = Boolean(entry.outbox?.actions?.length);
    const statusText = unsent ? 'Unsent' : status;
    const open = h(
      'button',
      'game-row-main',
      h(
        'span',
        'game-row-info',
        h('span', 'game-row-title', title),
        h('span', 'game-row-sub', bits.filter(Boolean).join(' · '))
      ),
      h('span', 'game-row-status' + (unsent ? ' unsent' : ''), statusText)
    );
    open.type = 'button';
    open.addEventListener('click', () => {
      this.gamesModal.classList.add('hidden');
      this._resumeSavedMatch(key);
    });
    const remove = h('button', 'game-row-remove', '×');
    remove.type = 'button';
    remove.setAttribute('aria-label', `Remove ${title}`);
    remove.addEventListener('click', () => {
      const online = key.startsWith('room:');
      if (s?.status === 'playing' && !confirm(online ? 'Remove this game from this device? You can rejoin with the room link.' : 'Discard this game?')) return;
      removeGame(key);
      this._renderGamesList();
      this._updateBadge();
    });
    return h(
      'div',
      'game-row' + (myTurn ? ' my-turn' : ''),
      open,
      remove
    );
  }

  _updateLobbyStatus({ syncing = false } = {}) {
    if (this.roomId || this.localKind) return;
    const isOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
    if (isOffline) {
      const unsent = Object.values(this._savedGames()).filter((e) => e.outbox?.actions?.length).length;
      const text = unsent
        ? `Offline · ${unsent} move${unsent > 1 ? 's' : ''} queued`
        : 'Offline · Local games ready';
      this.lobbyUI?.setLobbyStatus({ mode: 'offline', text });
      return;
    }
    if (syncing) {
      this.lobbyUI?.setLobbyStatus({ mode: 'syncing', text: 'Updating games…' });
      return;
    }
    this.lobbyUI?.setLobbyStatus({ mode: 'hidden' });
  }

  // Fetch the latest state of every saved online room and send any queued moves. Lobby only.
  // Bounded concurrency (2) avoids saturating poor cellular links when multiple games are saved.
  async _refreshRemoteGames({ force = false } = {}) {
    if (this.roomId || this.localKind) return;
    if (navigator.onLine === false) {
      this._updateLobbyStatus();
      return;
    }
    if (this._remoteRefreshPromise) {
      if (force) this._pendingForceRefresh = true;
      return this._remoteRefreshPromise;
    }
    if (!force && Date.now() - (this.lastGamesRefresh || 0) < REFRESH_MIN_MS) {
      this._updateLobbyStatus();
      return;
    }
    this._remoteRefreshPromise = (async () => {
      this.lastGamesRefresh = Date.now();
      const online = Object.entries(this._savedGames())
        .filter(([key]) => key.startsWith('room:'))
        .map(([, entry]) => entry)
        // Prioritize rooms with unsent moves, then active games, then most recently touched
        .sort((a, b) => {
          const aOut = a.outbox?.actions?.length ? 1 : 0;
          const bOut = b.outbox?.actions?.length ? 1 : 0;
          if (aOut !== bOut) return bOut - aOut;
          const aPlay = a.state?.status === 'playing' ? 1 : 0;
          const bPlay = b.state?.status === 'playing' ? 1 : 0;
          if (aPlay !== bPlay) return bPlay - aPlay;
          return (b.savedAt || 0) - (a.savedAt || 0);
        });
      if (online.length === 0) {
        this._updateLobbyStatus();
        return;
      }
      // Only show "Updating games…" if network takes >300ms so fast links never flicker
      const showSpinnerTimer = setTimeout(() => this._updateLobbyStatus({ syncing: true }), 300);
      const queue = online.slice();
      let changed = false;
      const workers = Array.from({ length: Math.min(2, queue.length) }, async () => {
        while (queue.length && !this.roomId && !this.localKind) {
          const entry = queue.shift();
          if (await this._refreshOneGame(entry).catch(() => false)) changed = true;
        }
      });
      try {
        await Promise.all(workers);
      } finally {
        clearTimeout(showSpinnerTimer);
      }
      if (this.roomId || this.localKind) return; // a game was opened meanwhile
      if (changed) {
        this._renderGamesList({ deferIfPressed: true });
        this._updateBadge();
      }
      this._updateLobbyStatus();
    })();
    try {
      await this._remoteRefreshPromise;
    } finally {
      this._remoteRefreshPromise = null;
      if (this._pendingForceRefresh) {
        this._pendingForceRefresh = false;
        this._refreshRemoteGames({ force: true });
      }
    }
  }

  async _refreshOneGame(entry) {
    const key = `room:${entry.roomId.toUpperCase()}`;
    // After each network wait: skip if the game was opened, removed, or saved again meanwhile
    // (e.g. opened, a move queued, and closed), so a stale copy never overwrites newer moves
    const stillIdleAndSaved = () => {
      if (this.roomId && this.roomId.toUpperCase() === entry.roomId.toUpperCase()) return false;
      const current = this._savedGames()[key];
      return Boolean(current) && current.savedAt === entry.savedAt;
    };
    const me = myIndexOf(entry);
    // 1. Deliver moves made offline in this game (without attaching global WS/DOM listeners)
    if (entry.outbox?.actions?.length && entry.state && entry.outbox.actions.length <= 16) {
      const res = await sendRoomActions(entry.roomId, me, {
        baseGameId: entry.outbox.baseGameId,
        baseSeq: entry.outbox.baseSeq,
        actions: entry.outbox.actions,
        finalGameId: entry.state.gameId,
        finalSeq: entry.state.seq,
        notify: entry.outbox.notify || null,
      });
      if (!stillIdleAndSaved()) return false;
      const server = validatePlayerView(res.playerView)
        ? res.playerView
        : (validateGameState(res.gameState) ? res.gameState : null);
      // A conflict where the server already has our final position means an earlier send got through
      const delivered = res.ok || (server && server.gameId === entry.state.gameId && server.seq >= entry.state.seq);
      if (!delivered) return false; // real conflicts are resolved when the game is opened
      entry.outbox = null;
      if (server) entry.state = server;
      saveGame({ ...entry, savedAt: Date.now() });
      return true;
    }
    if (entry.outbox?.actions?.length) return false;
    // 2. Pick up the opponent's moves (and the move timer); skip 30 KB payload when unchanged
    const local = entry.state;
    const data = await fetchRoomState(entry.roomId, {
      ...(local ? { gameId: local.gameId, seq: local.seq } : {}),
      playerIndex: me,
    });
    if (!data || !stillIdleAndSaved()) return false;
    const deadlineAt = Number.isFinite(data?.deadlineAt) ? data.deadlineAt : null;
    if (data.unchanged) {
      if (deadlineAt !== entry.deadlineAt) {
        saveGame({ ...entry, deadlineAt });
        return true;
      }
      return false;
    }
    const rawRemote = data?.playerView ?? data?.gameState;
    const remote = validatePlayerView(rawRemote) || validateGameState(rawRemote) ? rawRemote : null;
    if (!remote) return false;
    const newer = !local || remote.gameId !== local.gameId || remote.seq > local.seq;
    if (!newer && deadlineAt === entry.deadlineAt) return false;
    saveGame({ ...entry, state: newer ? remote : local, deadlineAt, savedAt: newer ? Date.now() : entry.savedAt });
    return true;
  }

  // Home-screen badge: how many saved games are waiting on you. Also shared with the service worker.
  _updateBadge() {
    let mine = [];
    try {
      mine = sortGames(this._savedGames()).filter((g) => g.myTurn).map((g) => g.key);
    } catch { /* ignore */ }
    kvSet('myTurnGames', mine).catch(() => {});
    try {
      if (mine.length && navigator.setAppBadge) navigator.setAppBadge(mine.length).catch(() => {});
      else if (navigator.clearAppBadge) navigator.clearAppBadge().catch(() => {});
    } catch { /* unsupported */ }
  }
}
