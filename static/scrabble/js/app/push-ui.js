// PushUi methods of ScrabbleApp (mixed in by app.js; `this` is the app).

import { enableRoomWebPush, disableRoomWebPush, enableLobbyWebPush, disableLobbyWebPush, fetchPushPlayers, inviteToRoom, pingRoomOpponent, isPushSupported, isIosNonStandalone } from '../cloud-room.js';
import { h } from './util.js';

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
    const roomId = this.roomId;
    const reqId = (this._pingListReqId = (this._pingListReqId || 0) + 1);
    this.waitingPingList.innerHTML = '';
    this.waitingPingList.classList.add('hidden');
    try {
      const players = await fetchPushPlayers();
      if (this._pingListReqId !== reqId || this.roomId !== roomId) return;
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
          const targetRoom = this.roomId;
          if (!targetRoom) return;
          chip.disabled = true;
          await this._waitForSync();
          if (this.roomId !== targetRoom) return;
          const res = await inviteToRoom(targetRoom, targetName);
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
}
