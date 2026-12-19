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

/**
 * Subscribe this device to Web Push and register the subscription for (roomId, playerIndex).
 */
export async function enableRoomWebPush(roomId, playerIndex, { prompt = true } = {}) {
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

  const res = await fetch(`${WORKER_ORIGIN}/room/${encodeURIComponent(roomId)}/push-sub`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ playerIndex, subscription: sub.toJSON() }),
  });

  if (!res.ok) return { ok: false, reason: 'server_error' };
  return { ok: true, subscription: sub };
}

export async function disableRoomWebPush(roomId, playerIndex) {
  try {
    await fetch(`${WORKER_ORIGIN}/room/${encodeURIComponent(roomId)}/push-sub`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ playerIndex, subscription: null }),
    });
  } catch { /* ignore */ }
}

/**
 * Durable room connection (WebSocket for live presence + instant sync + WebRTC call signaling,
 * plus HTTP fallback for guaranteed async offline turn commits and Web Push delivery).
 */
export class CloudRoomSession {
  constructor({
    roomId,
    playerIndex,
    isPresent,
    onInit,
    onStateSync,
    onPresence,
    onRelay,
    onConnectionChange,
  }) {
    this.roomId = roomId;
    this.playerIndex = playerIndex;
    this.isPresentFn = isPresent;
    this.onInit = onInit;
    this.onStateSync = onStateSync;
    this.onPresence = onPresence;
    this.onRelay = onRelay;
    this.onConnectionChange = onConnectionChange;

    this.ws = null;
    this.state = 'idle'; // idle | connecting | connected | reconnecting | closed
    this.destroyed = false;
    this.reconnectTimer = null;
    this.pingTimer = null;
    this.backoffMs = 1000;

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

    const present = this.isPresentFn?.() ? '1' : '0';
    const wsUrl =
      `${WORKER_ORIGIN.replace(/^http/, 'ws')}/room/${encodeURIComponent(this.roomId)}/ws` +
      `?player=${this.playerIndex}&present=${present}`;

    try {
      this.ws = new WebSocket(wsUrl);
    } catch {
      this._scheduleReconnect();
      return;
    }

    this.ws.onopen = () => {
      if (this.destroyed) return;
      this.backoffMs = 1000;
      this._setState('connected');
      this.sendPresence(Boolean(this.isPresentFn?.()));
      this.pingTimer = setInterval(() => {
        if (this.ws?.readyState === WebSocket.OPEN) {
          this.ws.send(JSON.stringify({ type: 'PING' }));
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
        this.onPresence?.(msg.presence);
        this.onInit?.(msg.gameState, msg.presence);
      } else if (msg.type === 'STATE_SYNC') {
        this.onStateSync?.(msg.gameState);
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
    if (this.ws?.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(JSON.stringify({ type: 'PRESENCE', present: Boolean(present) }));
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

  async fetchState() {
    const res = await fetch(
      `${WORKER_ORIGIN}/room/${encodeURIComponent(this.roomId)}/state?player=${this.playerIndex}`
    );
    if (!res.ok) return null;
    return res.json();
  }

  /**
   * Persist canonical game state in Durable Object and trigger Web Push if opponent is absent/offline.
   */
  async syncState(gameState, notify = null) {
    const res = await fetch(
      `${WORKER_ORIGIN}/room/${encodeURIComponent(this.roomId)}/sync`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          gameState,
          byPlayer: this.playerIndex,
          notify,
        }),
      }
    );
    const data = await res.json().catch(() => ({ ok: false }));
    if (res.status === 409 && data?.gameState) {
      this.onStateSync?.(data.gameState);
    }
    return data;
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
