// Cloudflare Durable Object room sync, live presence, WebRTC call relay, and Web Push client

export const WORKER_ORIGIN = 'https://zach-scrabble-push.rapid-paper-2f00.workers.dev';
export const VAPID_PUBLIC_KEY =
  'BKKIbWStj8Okt1BlX7n1thi_VTH5oYATelOHEnpvfZhfjad8DAWM9KwT0mMYXcJtAiugdoPqz8iQTyXOsd_JL1A';

function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(base64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

export function isPushSupported() {
  return (
    typeof window !== 'undefined' &&
    'serviceWorker' in navigator &&
    'PushManager' in window &&
    'Notification' in window
  );
}

export function isIosNonStandalone() {
  if (typeof navigator === 'undefined') return false;
  const isIos = /iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const standalone =
    window.matchMedia?.('(display-mode: standalone)').matches ||
    window.navigator.standalone === true;
  return isIos && !standalone;
}

async function getOrCreatePushSubscription({ prompt = true } = {}) {
  if (!isPushSupported()) {
    return { ok: false, reason: isIosNonStandalone() ? 'ios_pwa_required' : 'unsupported' };
  }

  let perm = Notification.permission;
  if (perm === 'default' && prompt) {
    perm = await Notification.requestPermission();
  }
  if (perm !== 'granted') {
    return { ok: false, reason: perm === 'denied' ? 'denied' : 'not_granted' };
  }

  const reg = await navigator.serviceWorker.register('sw.js');
  await navigator.serviceWorker.ready;

  let sub = await reg.pushManager.getSubscription();
  if (!sub) {
    sub = await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(VAPID_PUBLIC_KEY),
    });
  }
  return { ok: true, subscription: sub };
}

/**
 * Subscribe this device to Web Push and register the subscription for (roomId, playerIndex).
 * Also mirrors playerName to the global push directory so friends can ping them for new games.
 */
export async function enableRoomWebPush(roomId, playerIndex, { prompt = true, playerName = '' } = {}) {
  const subRes = await getOrCreatePushSubscription({ prompt });
  if (!subRes.ok) return subRes;

  const res = await fetch(`${WORKER_ORIGIN}/room/${encodeURIComponent(roomId)}/push-sub`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      playerIndex,
      playerName,
      subscription: subRes.subscription.toJSON(),
    }),
  });

  if (!res.ok) return { ok: false, reason: 'server_error' };
  return { ok: true, subscription: subRes.subscription };
}

export async function disableRoomWebPush(roomId, playerIndex, playerName = '') {
  try {
    await fetch(`${WORKER_ORIGIN}/room/${encodeURIComponent(roomId)}/push-sub`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ playerIndex, playerName, subscription: null }),
    });
  } catch { /* ignore */ }
}

/**
 * Register or unregister this device in the global push directory from the lobby.
 */
export async function enableLobbyWebPush(playerName, { prompt = true } = {}) {
  const name = String(playerName || '').trim();
  if (!name) return { ok: false, reason: 'missing_name' };

  const subRes = await getOrCreatePushSubscription({ prompt });
  if (!subRes.ok) return subRes;

  const res = await fetch(`${WORKER_ORIGIN}/push/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, subscription: subRes.subscription.toJSON() }),
  });
  if (!res.ok) return { ok: false, reason: 'server_error' };
  return { ok: true, subscription: subRes.subscription };
}

export async function disableLobbyWebPush(playerName) {
  const name = String(playerName || '').trim();
  if (!name) return;
  try {
    await fetch(`${WORKER_ORIGIN}/push/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, subscription: null }),
    });
  } catch { /* ignore */ }
}

export async function fetchPushPlayers() {
  const res = await fetch(`${WORKER_ORIGIN}/push/players`);
  if (!res.ok) return [];
  const data = await res.json().catch(() => ({}));
  return Array.isArray(data?.players) ? data.players.map((p) => p.name).filter(Boolean) : [];
}

export async function pingPlayerForGame({ toName, fromName, roomId, kind = 'invite' }) {
  const res = await fetch(`${WORKER_ORIGIN}/push/ping`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ toName, fromName, roomId, kind }),
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, ...data };
}

export async function pingRoomOpponent(roomId, { byPlayer, fromName, kind = 'nudge' }) {
  const res = await fetch(`${WORKER_ORIGIN}/room/${encodeURIComponent(roomId)}/ping`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ byPlayer, fromName, kind }),
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, ...data };
}

export async function fetchGlobalHiscores() {
  const res = await fetch(`${WORKER_ORIGIN}/hiscores`);
  if (!res.ok) throw new Error(`Hiscores failed (${res.status})`);
  return res.json();
}

/**
 * Durable room connection (WebSocket for live presence + instant sync + WebRTC call signaling,
 * plus HTTP POST for guaranteed async offline turn commits and Web Push delivery).
 */
export class CloudRoomSession {
  constructor({
    roomId,
    playerIndex,
    isPresent,
    onInit,
    onStateSync,
    onSeries,
    onPresence,
    onRelay,
    onConnectionChange,
  }) {
    this.roomId = roomId;
    this.playerIndex = playerIndex;
    this.isPresentFn = isPresent;
    this.onInit = onInit;
    this.onStateSync = onStateSync;
    this.onSeries = onSeries;
    this.onPresence = onPresence;
    this.onRelay = onRelay;
    this.onConnectionChange = onConnectionChange;

    this.ws = null;
    this.state = 'idle'; // idle | connecting | connected | reconnecting | closed
    this.destroyed = false;
    this.reconnectTimer = null;
    this.pingTimer = null;
    this.backoffMs = 1000;
    this.lastSentPresent = null;

    this._onVisibility = () => this._handleVisibility();
    this._onFocus = () => this.sendPresence(true);
    this._onBlur = () => this.sendPresence(false);
    this._onPageHide = () => this.sendPresence(false);

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this._onVisibility);
      window.addEventListener('focus', this._onFocus);
      window.addEventListener('blur', this._onBlur);
      window.addEventListener('pagehide', this._onPageHide);
    }
  }

  _setState(next) {
    if (this.state === next) return;
    this.state = next;
    this.onConnectionChange?.(next);
  }

  start() {
    if (this.destroyed) return;
    this._connectWs();
  }

  _connectWs() {
    if (this.destroyed) return;
    this._clearTimers();
    this._setState(this.state === 'idle' ? 'connecting' : 'reconnecting');

    const initialPresent = Boolean(this.isPresentFn?.());
    const wsUrl =
      `${WORKER_ORIGIN.replace(/^http/, 'ws')}/room/${encodeURIComponent(this.roomId)}/ws` +
      `?player=${this.playerIndex}&present=${initialPresent ? '1' : '0'}`;

    try {
      this.ws = new WebSocket(wsUrl);
    } catch {
      this._scheduleReconnect();
      return;
    }

    this.ws.onopen = () => {
      if (this.destroyed) return;
      this.backoffMs = 1000;
      this.lastSentPresent = initialPresent;
      this._setState('connected');
      // Only send PRESENCE if visibility changed while socket was handshaking
      const currentPresent = Boolean(this.isPresentFn?.());
      if (currentPresent !== initialPresent) {
        this.sendPresence(currentPresent);
      }
      this.pingTimer = setInterval(() => {
        if (this.ws?.readyState === WebSocket.OPEN) {
          this.ws.send('{"type":"PING"}');
        }
      }, 25000);
    };

    this.ws.onmessage = (evt) => {
      if (this.destroyed) return;
      let msg;
      try {
        msg = JSON.parse(evt.data);
      } catch {
        return;
      }

      if (msg.type === 'ROOM_INIT') {
        if (msg.series) this.onSeries?.(msg.series);
        this.onPresence?.(msg.presence);
        this.onInit?.(msg.gameState, msg.presence);
      } else if (msg.type === 'STATE_SYNC') {
        if (msg.series) this.onSeries?.(msg.series);
        this.onStateSync?.(msg.gameState, { force: false });
      } else if (msg.type === 'ROOM_PRESENCE') {
        this.onPresence?.(msg.presence);
      } else if (msg.type === 'RELAY') {
        this.onRelay?.(msg.data);
      }
    };

    this.ws.onerror = () => {
      // onclose handles reconnect
    };

    this.ws.onclose = () => {
      this._clearTimers();
      this.ws = null;
      this.lastSentPresent = null;
      if (!this.destroyed) {
        this._setState('reconnecting');
        this._scheduleReconnect();
      }
    };
  }

  _clearTimers() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  _scheduleReconnect() {
    if (this.destroyed || this.reconnectTimer) return;
    const delay = this.backoffMs;
    this.backoffMs = Math.min(6000, Math.round(this.backoffMs * 1.5));
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this._connectWs();
    }, delay);
  }

  _handleVisibility() {
    if (this.destroyed) return;
    const present = Boolean(this.isPresentFn?.());
    if (present) {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
        this.backoffMs = 1000;
        this._connectWs();
      } else {
        this.sendPresence(true);
      }
    } else {
      this.sendPresence(false);
    }
  }

  sendPresence(present) {
    const val = Boolean(present);
    if (this.lastSentPresent === val) return;
    if (this.ws?.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(JSON.stringify({ type: 'PRESENCE', present: val }));
        this.lastSentPresent = val;
      } catch { /* ignore */ }
    }
  }

  /**
   * Relay transient peer signals (e.g., WebRTC video/voice CALL_* signals).
   */
  send(type, payload = {}) {
    if (this.ws?.readyState !== WebSocket.OPEN) return false;
    try {
      this.ws.send(JSON.stringify({ type: 'RELAY', data: { type, payload } }));
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Persist canonical game state in Durable Object and trigger Web Push if opponent is absent/offline.
   */
  async syncState(gameState, notify = null, prevGameId = null) {
    const res = await fetch(
      `${WORKER_ORIGIN}/room/${encodeURIComponent(this.roomId)}/sync`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          gameState,
          byPlayer: this.playerIndex,
          notify,
          prevGameId,
        }),
      }
    );
    const data = await res.json().catch(() => null);
    if (res.status === 409) {
      if (data?.gameState) {
        this.onStateSync?.(data.gameState, { force: true });
      }
      return { ok: false, stale: true, gameState: data?.gameState || null };
    }
    if (!res.ok) {
      throw new Error(data?.error || `Sync failed (${res.status})`);
    }
    if (data?.series) {
      this.onSeries?.(data.series);
    }
    return data || { ok: true };
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this._clearTimers();
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this._onVisibility);
      window.removeEventListener('focus', this._onFocus);
      window.removeEventListener('blur', this._onBlur);
      window.removeEventListener('pagehide', this._onPageHide);
    }
    if (this.ws) {
      this.ws.onopen = null;
      this.ws.onmessage = null;
      this.ws.onerror = null;
      this.ws.onclose = null;
      try { this.ws.close(); } catch { /* ignore */ }
      this.ws = null;
    }
    this._setState('closed');
  }
}
