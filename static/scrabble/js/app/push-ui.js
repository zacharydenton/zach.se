// PushUi methods of ScrabbleApp (mixed in by app.js; `this` is the app).

import { enableRoomWebPush, disableRoomWebPush, enableLobbyWebPush, disableLobbyWebPush, fetchPushPlayers, inviteToRoom, pingRoomOpponent, isPushSupported, isIosNonStandalone } from '../cloud-room.js';
import { h } from './util.js';

const PUSH_PLAYERS_CACHE_KEY = 'zach_scrabble_push_players_v1';
const PUSH_OPTOUT_LOBBY_KEY = 'zach_scrabble_push_optout_lobby';
const PUSH_OPTOUT_ROOMS_KEY = 'zach_scrabble_push_optout_rooms';

function isLobbyPushOptedOut() {
  try { return localStorage.getItem(PUSH_OPTOUT_LOBBY_KEY) === '1'; } catch { return false; }
}
function setLobbyPushOptOut(optOut) {
  try {
    if (optOut) localStorage.setItem(PUSH_OPTOUT_LOBBY_KEY, '1');
    else localStorage.removeItem(PUSH_OPTOUT_LOBBY_KEY);
  } catch { /* ignore */ }
}
function readOptedOutRooms() {
  try {
    const raw = JSON.parse(localStorage.getItem(PUSH_OPTOUT_ROOMS_KEY) || '[]');
    return new Set(Array.isArray(raw) ? raw.filter((r) => typeof r === 'string') : []);
  } catch { return new Set(); }
}
function isRoomPushOptedOut(roomId) {
  return Boolean(roomId && readOptedOutRooms().has(roomId));
}
function setRoomPushOptOut(roomId, optOut) {
  if (!roomId) return;
  try {
    const set = readOptedOutRooms();
    if (optOut) set.add(roomId);
    else set.delete(roomId);
    localStorage.setItem(PUSH_OPTOUT_ROOMS_KEY, JSON.stringify([...set].slice(-40)));
  } catch { /* ignore */ }
}

function readCachedPushPlayers() {
  try {
    const raw = localStorage.getItem(PUSH_PLAYERS_CACHE_KEY);
    const parsed = raw ? JSON.parse(raw) : null;
    return Array.isArray(parsed) ? parsed.filter((n) => typeof n === 'string') : [];
  } catch {
    return [];
  }
}

function writeCachedPushPlayers(players) {
  try {
    localStorage.setItem(PUSH_PLAYERS_CACHE_KEY, JSON.stringify(players));
  } catch { /* ignore */ }
}

export class PushUi {
  _renderNotifyButton() {
    this.notifyToggleBtn.classList.toggle('active-icon', this.pushEnabled);
    this.notifyToggleBtn.setAttribute('aria-pressed', String(Boolean(this.pushEnabled)));
    const lobbyOn = Boolean(this.lobbyPushEnabled || this.pushEnabled);
    this.lobbyNotifyBtn?.classList.toggle('active-icon', lobbyOn);
    this.lobbyNotifyBtn?.setAttribute('aria-pressed', String(lobbyOn));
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
    if (!isPushSupported() || Notification.permission !== 'granted' || isLobbyPushOptedOut()) return;
    const name = this._getCurrentPlayerName();
    if (!name) return;
    try {
      const res = await enableLobbyWebPush(name, { prompt: false });
      this.lobbyPushEnabled = Boolean(res?.ok);
      this._renderNotifyButton();
    } catch { /* ignore offline */ }
  }

  async _toggleLobbyWebPush() {
    if (this._lobbyPushBusy) return;
    const name = this._getCurrentPlayerName();
    if (this.lobbyPushEnabled) {
      // Optimistic turn-off: instant UI response, persist opt-out so reload doesn't re-enable
      setLobbyPushOptOut(true);
      this.lobbyPushEnabled = false;
      this._renderNotifyButton();
      this.showToast('Invite pings off');
      disableLobbyWebPush(name).catch(() => {});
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
    this._lobbyPushBusy = true;
    this.lobbyNotifyBtn?.classList.add('btn-busy', 'active-icon');
    try {
      const res = await enableLobbyWebPush(name, { prompt: true });
      if (res?.ok) {
        setLobbyPushOptOut(false);
        this.lobbyPushEnabled = true;
        this.showToast(`Ready for pings as ${name}`);
      } else {
        this.lobbyPushEnabled = false;
        if (res?.reason === 'name_taken') this.showToast('Name in use on another device');
        else if (res?.reason === 'denied') this.showToast('Notifications blocked in browser');
        else if (res?.reason === 'network_error') this.showToast('Offline — try again when connected');
        else this.showToast('Push unavailable');
      }
    } catch {
      this.lobbyPushEnabled = false;
      this.showToast('Push unavailable');
    } finally {
      this._lobbyPushBusy = false;
      this.lobbyNotifyBtn?.classList.remove('btn-busy');
      this._renderNotifyButton();
    }
  }

  async _syncExistingPushSubscription() {
    const roomId = this.roomId;
    if (!roomId || !isPushSupported() || isRoomPushOptedOut(roomId)) return;
    if (Notification.permission !== 'granted') return;
    try {
      const res = await enableRoomWebPush(roomId, this.myIndex, {
        prompt: false,
        playerName: this.myName,
      });
      if (this.roomId !== roomId) return;
      this.pushEnabled = Boolean(res?.ok);
      if (res?.ok && !res.nameTaken && !isLobbyPushOptedOut()) this.lobbyPushEnabled = true;
      this._renderNotifyButton();
    } catch { /* ignore offline */ }
  }

  async _toggleWebPush() {
    const roomId = this.roomId;
    if (!roomId || this._roomPushBusy) return;
    if (this.pushEnabled) {
      // Optimistic turn-off: persist opt-out so reopening room doesn't re-enable
      setRoomPushOptOut(roomId, true);
      setLobbyPushOptOut(true);
      this.pushEnabled = false;
      this.lobbyPushEnabled = false;
      this._renderNotifyButton();
      this.showToast('Push off');
      disableRoomWebPush(roomId, this.myIndex, this.myName).catch(() => {});
      return;
    }

    if (isIosNonStandalone()) {
      this.showToast('Add to Home Screen for iOS push');
      return;
    }

    this._roomPushBusy = true;
    this.notifyToggleBtn?.classList.add('btn-busy', 'active-icon');
    try {
      const res = await enableRoomWebPush(roomId, this.myIndex, {
        prompt: true,
        playerName: this.myName,
      });
      if (this.roomId !== roomId) return;
      if (res?.ok) {
        setRoomPushOptOut(roomId, false);
        setLobbyPushOptOut(false);
        this.pushEnabled = true;
        if (!res.nameTaken) this.lobbyPushEnabled = true;
        this.showToast('Push notifications on');
      } else {
        this.pushEnabled = false;
        if (res?.reason === 'denied') this.showToast('Notifications blocked in browser');
        else if (res?.reason === 'network_error') this.showToast('Offline — try again when connected');
        else this.showToast('Push unavailable');
      }
    } catch {
      if (this.roomId === roomId) {
        this.pushEnabled = false;
        this.showToast('Push unavailable');
      }
    } finally {
      this._roomPushBusy = false;
      this.notifyToggleBtn?.classList.remove('btn-busy');
      this._renderNotifyButton();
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

  _renderWaitingPingChips(players) {
    if (!this.waitingPingList) return;
    const myLower = (this.myName || '').trim().toLowerCase();
    const others = (players || []).filter((n) => n.toLowerCase() !== myLower).slice(0, 8);
    if (others.length === 0) {
      this.waitingPingList.replaceChildren();
      this.waitingPingList.classList.add('hidden');
      return;
    }
    const roomKey = this.roomId || '';
    if (this._pingStateRoom !== roomKey) {
      this._pingStateRoom = roomKey;
      this._pingedTargets = new Set();
      this._pingingTargets = new Set();
    }
    const frag = document.createDocumentFragment();
    for (const targetName of others) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'ping-chip';
      chip.dataset.targetName = targetName;
      const sendSvg =
        '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M22 2 11 13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/></svg>';
      const setLabel = (iconHtml, label) => {
        chip.innerHTML = iconHtml;
        chip.append(h('span', '', label));
      };
      if (this._pingedTargets.has(targetName)) {
        chip.classList.add('pinged');
        chip.disabled = true;
        setLabel(sendSvg, `Pinged ${targetName}`);
      } else if (this._pingingTargets.has(targetName)) {
        chip.classList.add('pinging');
        chip.disabled = true;
        setLabel('<span class="spinner" aria-hidden="true"></span>', `Pinging ${targetName}…`);
      } else {
        setLabel(sendSvg, `Ping ${targetName}`);
      }
      chip.addEventListener('click', async () => {
        const targetRoom = this.roomId;
        if (!targetRoom || this._pingingTargets.has(targetName) || this._pingedTargets.has(targetName)) return;
        this._pingingTargets.add(targetName);
        chip.disabled = true;
        chip.classList.add('pinging');
        setLabel('<span class="spinner" aria-hidden="true"></span>', `Pinging ${targetName}…`);
        const synced = await this._waitForSync();
        if (this.roomId !== targetRoom) {
          this._pingingTargets.delete(targetName);
          return;
        }
        if (!synced) {
          this._pingingTargets.delete(targetName);
          this.showToast('Offline — try again when connected');
          this._renderWaitingPingChips(this.pushPlayers?.length ? this.pushPlayers : readCachedPushPlayers());
          return;
        }
        const res = await inviteToRoom(targetRoom, targetName);
        this._pingingTargets.delete(targetName);
        if (this.roomId !== targetRoom) return;
        this.showToast(this._formatPingResultToast(res, targetName));
        if (res?.pushed) {
          this._pingedTargets.add(targetName);
        }
        this._renderWaitingPingChips(this.pushPlayers?.length ? this.pushPlayers : readCachedPushPlayers());
      });
      frag.appendChild(chip);
    }
    this.waitingPingList.replaceChildren(frag);
    this.waitingPingList.classList.remove('hidden');
  }

  async _refreshWaitingPingList() {
    if (!this.waitingPingList || !this.roomId) return;
    const roomId = this.roomId;
    const reqId = (this._pingListReqId = (this._pingListReqId || 0) + 1);
    // Render cached friends immediately (0ms), then refresh silently in the background
    const cached = this.pushPlayers?.length ? this.pushPlayers : readCachedPushPlayers();
    if (cached.length) {
      this._renderWaitingPingChips(cached);
    } else {
      this.waitingPingList.replaceChildren();
      this.waitingPingList.classList.add('hidden');
    }
    try {
      const players = await fetchPushPlayers();
      if (this._pingListReqId !== reqId || this.roomId !== roomId) return;
      this.pushPlayers = players;
      writeCachedPushPlayers(players);
      this._renderWaitingPingChips(players);
    } catch { /* ignore */ }
  }

  async _startGameAndPingPlayer(targetName) {
    this.hiscoresModal.classList.add('hidden');
    const myName = this._getCurrentPlayerName() || 'P1';
    const mode = this.lobbyUI?.selectedMode || 'auto';
    this._startAsHost({ name: myName, mode });
    this.showToast(`Pinging ${targetName}…`);
    const roomId = this.roomId;
    // The invite is sent by the room itself, so the room must exist on the server first
    const synced = await this._waitForSync();
    if (this.roomId !== roomId) return;
    if (!synced) {
      this.showToast('Offline — try again when connected');
      return;
    }
    const res = await inviteToRoom(roomId, targetName);
    if (this.roomId !== roomId) return;
    this.showToast(this._formatPingResultToast(res, targetName));
  }

  async _pingCurrentOpponent(kind = 'nudge', btnEl = null) {
    const roomId = this.roomId;
    if (!roomId || this._pingInFlight) return;
    const oppName = this.view?.players?.[1 - this.myIndex]?.name || 'Opponent';
    this._pingInFlight = true;
    if (btnEl) {
      btnEl.disabled = true;
      btnEl.classList.add('btn-busy');
    }
    try {
      // The server falls back to the global push directory if the opponent enabled pings from the lobby
      const res = await pingRoomOpponent(roomId, { byPlayer: this.myIndex, kind });
      if (this.roomId !== roomId) return;
      this.showToast(this._formatPingResultToast(res, oppName));
      if (res?.pushed && btnEl) {
        btnEl.classList.add('active-icon');
        setTimeout(() => btnEl.classList.remove('active-icon'), 1800);
      }
    } finally {
      this._pingInFlight = false;
      if (btnEl) {
        btnEl.disabled = false;
        btnEl.classList.remove('btn-busy');
      }
    }
  }
}
