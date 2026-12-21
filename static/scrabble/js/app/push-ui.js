// PushUi methods of ScrabbleApp (mixed in by app.js; `this` is the app).

import { enableRoomWebPush, disableRoomWebPush, enableLobbyWebPush, disableLobbyWebPush, fetchPushPlayers, inviteToRoom, pingRoomOpponent, isPushSupported, isIosNonStandalone } from '../cloud-room.js';
import { h } from './util.js';

const PUSH_PLAYERS_CACHE_KEY = 'zach_scrabble_push_players_v1';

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
    if (this._lobbyPushBusy) return;
    const name = this._getCurrentPlayerName();
    if (this.lobbyPushEnabled) {
      // Optimistic turn-off: instant UI response, network unsubscribe in background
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
      if (res.ok) {
        this.lobbyPushEnabled = true;
        this._renderNotifyButton();
        this.showToast(`Ready for pings as ${name}`);
      } else {
        this.lobbyPushEnabled = false;
        this._renderNotifyButton();
        if (res.reason === 'name_taken') this.showToast('Name in use on another device');
        else if (res.reason === 'denied') this.showToast('Notifications blocked in browser');
        else this.showToast('Push unavailable');
      }
    } finally {
      this._lobbyPushBusy = false;
      this.lobbyNotifyBtn?.classList.remove('btn-busy');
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
    if (!this.roomId || this._roomPushBusy) return;
    if (this.pushEnabled) {
      // Optimistic turn-off: instant UI response, network unsubscribe in background
      this.pushEnabled = false;
      this.lobbyPushEnabled = false;
      this._renderNotifyButton();
      this.showToast('Push off');
      disableRoomWebPush(this.roomId, this.myIndex, this.myName).catch(() => {});
      return;
    }

    if (isIosNonStandalone()) {
      this.showToast('Add to Home Screen for iOS push');
      return;
    }

    this._roomPushBusy = true;
    this.notifyToggleBtn?.classList.add('btn-busy', 'active-icon');
    try {
      const res = await enableRoomWebPush(this.roomId, this.myIndex, {
        prompt: true,
        playerName: this.myName,
      });
      if (res.ok) {
        this.pushEnabled = true;
        this.lobbyPushEnabled = true;
        this._renderNotifyButton();
        this.showToast('Push notifications on');
      } else {
        this.pushEnabled = false;
        this._renderNotifyButton();
        if (res.reason === 'denied') this.showToast('Notifications blocked in browser');
        else this.showToast('Push unavailable');
      }
    } finally {
      this._roomPushBusy = false;
      this.notifyToggleBtn?.classList.remove('btn-busy');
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
    const existingPinged = new Set(
      [...this.waitingPingList.querySelectorAll('.ping-chip.pinged')].map((el) => el.dataset.targetName)
    );
    const frag = document.createDocumentFragment();
    for (const targetName of others) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'ping-chip';
      chip.dataset.targetName = targetName;
      const sendSvg =
        '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 2 11 13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/></svg>';
      const setLabel = (iconHtml, label) => {
        chip.innerHTML = iconHtml;
        chip.append(h('span', '', label));
      };
      if (existingPinged.has(targetName)) {
        chip.classList.add('pinged');
        chip.disabled = true;
        setLabel(sendSvg, `Pinged ${targetName}`);
      } else {
        setLabel(sendSvg, `Ping ${targetName}`);
      }
      chip.addEventListener('click', async () => {
        const targetRoom = this.roomId;
        if (!targetRoom || chip.disabled) return;
        chip.disabled = true;
        chip.classList.add('pinging');
        setLabel('<span class="spinner" aria-hidden="true"></span>', `Pinging ${targetName}…`);
        await this._waitForSync();
        if (this.roomId !== targetRoom) return;
        const res = await inviteToRoom(targetRoom, targetName);
        chip.classList.remove('pinging');
        this.showToast(this._formatPingResultToast(res, targetName));
        if (res?.pushed) {
          chip.classList.add('pinged');
          setLabel(sendSvg, `Pinged ${targetName}`);
        } else {
          chip.disabled = false;
          setLabel(sendSvg, `Ping ${targetName}`);
        }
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
    await this._waitForSync();
    if (this.roomId !== roomId) return;
    const res = await inviteToRoom(roomId, targetName);
    this.showToast(this._formatPingResultToast(res, targetName));
  }

  async _pingCurrentOpponent(kind = 'nudge', btnEl = null) {
    if (!this.roomId || this._pingInFlight) return;
    const oppName = this.view?.players?.[1 - this.myIndex]?.name || 'Opponent';
    this._pingInFlight = true;
    if (btnEl) {
      btnEl.disabled = true;
      btnEl.classList.add('btn-busy');
    }
    try {
      // The server falls back to the global push directory if the opponent enabled pings from the lobby
      const res = await pingRoomOpponent(this.roomId, { byPlayer: this.myIndex, kind });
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
