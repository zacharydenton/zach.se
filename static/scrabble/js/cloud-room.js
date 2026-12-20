// Cloudflare Durable Object room sync, live presence, WebRTC call relay, and Web Push client

const PROD_WORKER_ORIGIN = 'https://zach-scrabble-push.rapid-paper-2f00.workers.dev';

// Local development only: on localhost, `localStorage.scrabble_worker_origin` may point at `wrangler dev`
function resolveWorkerOrigin() {
  try {
    const host = globalThis.location?.hostname;
    if (host === 'localhost' || host === '127.0.0.1') {
      const override = localStorage.getItem('scrabble_worker_origin');
      if (override && /^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(override)) return override;
    }
  } catch { /* ignore */ }
  return PROD_WORKER_ORIGIN;
}

export const WORKER_ORIGIN = resolveWorkerOrigin();
export const VAPID_PUBLIC_KEY =
  'BKKIbWStj8Okt1BlX7n1thi_VTH5oYATelOHEnpvfZhfjad8DAWM9KwT0mMYXcJtAiugdoPqz8iQTyXOsd_JL1A';

const OWNER_KEY_STORAGE = 'zach_scrabble_push_owner_keys';

// Owner keys prove this device registered a name in the push directory (per lowercase name)
function getOwnerKey(name) {
  try {
    const all = JSON.parse(localStorage.getItem(OWNER_KEY_STORAGE) || '{}');
    const k = String(name || '').trim().toLowerCase();
    const key = all && Object.prototype.hasOwnProperty.call(all, k) ? all[k] : undefined;
    return typeof key === 'string' ? key : undefined;
  } catch {
    return undefined;
  }
}

function storeOwnerKey(name, key) {
  if (typeof key !== 'string' || !key) return;
  try {
    const all = JSON.parse(localStorage.getItem(OWNER_KEY_STORAGE) || '{}');
    const k = String(name || '').trim().toLowerCase();
    if (!k || k === '__proto__' || k === 'constructor' || k === 'prototype') return;
    all[k] = key;
    localStorage.setItem(OWNER_KEY_STORAGE, JSON.stringify(all));
  } catch { /* ignore */ }
}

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
      ownerKey: getOwnerKey(playerName),
      subscription: subRes.subscription.toJSON(),
    }),
  });

  if (!res.ok) return { ok: false, reason: 'server_error' };
  const data = await res.json().catch(() => null);
  storeOwnerKey(playerName, data?.ownerKey);
  return { ok: true, subscription: subRes.subscription };
}

export async function disableRoomWebPush(roomId, playerIndex, playerName = '') {
  let endpoint;
  try {
    const reg = await navigator.serviceWorker?.getRegistration();
    const sub = await reg?.pushManager?.getSubscription();
    endpoint = sub?.endpoint;
  } catch { /* ignore */ }
  try {
    await fetch(`${WORKER_ORIGIN}/room/${encodeURIComponent(roomId)}/push-sub`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        playerIndex,
        playerName,
        ownerKey: getOwnerKey(playerName),
        endpoint,
        subscription: null,
      }),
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
    body: JSON.stringify({ name, ownerKey: getOwnerKey(name), subscription: subRes.subscription.toJSON() }),
  });
  const data = await res.json().catch(() => null);
  if (res.status === 409 && data?.reason === 'name_taken') return { ok: false, reason: 'name_taken' };
  if (!res.ok) return { ok: false, reason: 'server_error' };
  storeOwnerKey(name, data?.ownerKey);
  return { ok: true, subscription: subRes.subscription };
}

export async function disableLobbyWebPush(playerName) {
  const name = String(playerName || '').trim();
  if (!name) return;
  let endpoint;
  try {
    const reg = await navigator.serviceWorker?.getRegistration?.();
    endpoint = (await reg?.pushManager?.getSubscription())?.endpoint;
  } catch { /* ignore */ }
  try {
    await fetch(`${WORKER_ORIGIN}/push/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, ownerKey: getOwnerKey(name), endpoint, subscription: null }),
    });
  } catch { /* ignore */ }
}

export async function fetchPushPlayers() {
  const res = await fetch(`${WORKER_ORIGIN}/push/players`);
  if (!res.ok) return [];
  const data = await res.json().catch(() => ({}));
  return Array.isArray(data?.players) ? data.players.map((p) => p.name).filter(Boolean) : [];
}

/**
 * Invite a push-directory player to this open room. The server sends it as the room's host.
 */
export async function inviteToRoom(roomId, toName) {
  try {
    const res = await fetch(`${WORKER_ORIGIN}/room/${encodeURIComponent(roomId)}/invite`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ toName }),
    });
    const data = await res.json().catch(() => ({}));
    return { status: res.status, ...data };
  } catch {
    return { pushed: false, reason: 'offline' };
  }
}

export async function pingRoomOpponent(roomId, { byPlayer, kind = 'nudge' }) {
  try {
    const res = await fetch(`${WORKER_ORIGIN}/room/${encodeURIComponent(roomId)}/ping`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ byPlayer, kind }),
    });
    const data = await res.json().catch(() => ({}));
    return { status: res.status, ...data };
  } catch {
    return { pushed: false, reason: 'offline' };
  }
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
    onDeadline,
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
    this.onDeadline = onDeadline;
    this.onSeries = onSeries;
    this.onPresence = onPresence;
    this.onRelay = onRelay;
    this.onConnectionChange = onConnectionChange;

    this.ws = null;
    this.state = 'idle'; // idle | connecting | connected | reconnecting | closed
    this.destroyed = false;
    this.listenersAttached = false;
    this.reconnectTimer = null;
    this.pingTimer = null;
    this.pongTimer = null;
    this.backoffMs = 1000;
    this.lastSentPresent = null;

    this._onVisibility = () => this._handleVisibility();
    this._onFocus = () => this.sendPresence(true);
    this._onBlur = () => this.sendPresence(false);
    this._onPageHide = () => this.sendPresence(false);
  }

  _setState(next) {
    if (this.state === next) return;
    this.state = next;
    this.onConnectionChange?.(next);
  }

  start() {
    if (this.destroyed) return;
    if (!this.listenersAttached && typeof document !== 'undefined') {
      this.listenersAttached = true;
      document.addEventListener('visibilitychange', this._onVisibility);
      window.addEventListener('focus', this._onFocus);
      window.addEventListener('blur', this._onBlur);
      window.addEventListener('pagehide', this._onPageHide);
    }
    this._connectWs();
  }

  _connectWs() {
    if (this.destroyed) return;
    this._clearTimers();
    this._detachSocket();
    this._setState(this.state === 'idle' ? 'connecting' : 'reconnecting');

    const initialPresent = Boolean(this.isPresentFn?.());
    const wsUrl =
      `${WORKER_ORIGIN.replace(/^http/, 'ws')}/room/${encodeURIComponent(this.roomId)}/ws` +
      `?player=${this.playerIndex}&present=${initialPresent ? '1' : '0'}`;

    let ws;
    try {
      ws = new WebSocket(wsUrl);
    } catch {
      this._scheduleReconnect();
      return;
    }
    this.ws = ws;

    // Every handler is bound to this specific socket: events from a replaced socket are ignored
    ws.onopen = () => {
      if (this.destroyed || this.ws !== ws) return;
      this.backoffMs = 1000;
      this.lastSentPresent = initialPresent;
      this._setState('connected');
      // Only send PRESENCE if visibility changed while socket was handshaking
      const currentPresent = Boolean(this.isPresentFn?.());
      if (currentPresent !== initialPresent) {
        this.sendPresence(currentPresent);
      }
      if (this.pingTimer) clearInterval(this.pingTimer);
      this.pingTimer = setInterval(() => {
        if (this.ws === ws && ws.readyState === WebSocket.OPEN) {
          ws.send('{"type":"PING"}');
          if (!this.pongTimer) {
            this.pongTimer = setTimeout(() => {
              this.pongTimer = null;
              if (this.ws === ws) {
                try { ws.close(); } catch { /* ignore */ }
              }
            }, 15000);
          }
        }
      }, 25000);
    };

    ws.onmessage = (evt) => {
      if (this.destroyed || this.ws !== ws) return;
      if (this.pongTimer) {
        clearTimeout(this.pongTimer);
        this.pongTimer = null;
      }
      let msg;
      try {
        msg = JSON.parse(evt.data);
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object') return;

      if (msg.type === 'ROOM_INIT') {
        if (msg.series) this.onSeries?.(msg.series);
        this.onPresence?.(msg.presence);
        this.onInit?.(msg.gameState, msg.presence);
        this.onDeadline?.(msg.deadlineAt ?? null);
      } else if (msg.type === 'STATE_SYNC') {
        if (msg.series) this.onSeries?.(msg.series);
        this.onStateSync?.(msg.gameState, { force: false });
        this.onDeadline?.(msg.deadlineAt ?? null);
      } else if (msg.type === 'ROOM_PRESENCE') {
        this.onPresence?.(msg.presence);
      } else if (msg.type === 'RELAY') {
        this.onRelay?.(msg.data);
      }
    };

    ws.onerror = () => {
      // onclose handles reconnect
    };

    ws.onclose = () => {
      if (this.ws !== ws) return;
      this._clearTimers();
      this.ws = null;
      this.lastSentPresent = null;
      if (!this.destroyed) {
        this._setState('reconnecting');
        this._scheduleReconnect();
      }
    };
  }

  // Detach and close the current socket (if any) so its late events can't affect a newer one
  _detachSocket() {
    const old = this.ws;
    if (!old) return;
    this.ws = null;
    old.onopen = null;
    old.onmessage = null;
    old.onerror = null;
    old.onclose = null;
    try { old.close(); } catch { /* ignore */ }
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
    if (this.pongTimer) {
      clearTimeout(this.pongTimer);
      this.pongTimer = null;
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
      const rs = this.ws?.readyState;
      if (rs === WebSocket.OPEN) {
        this.sendPresence(true);
      } else if (rs !== WebSocket.CONNECTING) {
        // No socket, or one that is closing/closed: reconnect now instead of waiting for backoff
        this.backoffMs = 1000;
        this._connectWs();
      }
      // A socket still CONNECTING sends the current presence itself in onopen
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
   * Send actions applied locally (on top of base gameId/seq) for the server to replay and store.
   * Resolves { ok: true, gameState } or { ok: false, stale: true, gameState } (409: server state wins).
   * Throws on network/server errors so the caller retries later.
   */
  async sendActions(payload) {
    const result = await sendRoomActions(this.roomId, this.playerIndex, payload);
    if (result.ok) {
      if (result.series) this.onSeries?.(result.series);
      if (result.hasDeadline) this.onDeadline?.(result.deadlineAt);
    }
    return {
      ok: result.ok,
      stale: result.stale,
      reason: result.reason,
      gameState: result.gameState,
      deadlineAt: result.deadlineAt,
    };
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this._clearTimers();
    if (this.listenersAttached && typeof document !== 'undefined') {
      this.listenersAttached = false;
      document.removeEventListener('visibilitychange', this._onVisibility);
      window.removeEventListener('focus', this._onFocus);
      window.removeEventListener('blur', this._onBlur);
      window.removeEventListener('pagehide', this._onPageHide);
    }
    this._detachSocket();
    this._setState('closed');
  }
}

/**
 * Send actions applied locally for a room without creating a WebSocket session or DOM listeners.
 */
export async function sendRoomActions(
  roomId,
  playerIndex,
  { baseGameId, baseSeq, actions, finalGameId, finalSeq, notify = null }
) {
  const res = await fetch(`${WORKER_ORIGIN}/room/${encodeURIComponent(roomId)}/move`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      baseGameId,
      baseSeq,
      actions,
      finalGameId,
      finalSeq,
      byPlayer: playerIndex,
      notify,
    }),
  });
  const data = await res.json().catch(() => null);
  if (res.status === 409) {
    return { ok: false, stale: true, reason: data?.reason, gameState: data?.gameState || null, deadlineAt: null };
  }
  if (!res.ok) {
    throw new Error(data?.error || `Sync failed (${res.status})`);
  }
  return {
    ok: true,
    gameState: data?.gameState || null,
    series: data?.series || null,
    hasDeadline: Boolean(data && 'deadlineAt' in data),
    deadlineAt: data?.deadlineAt ?? null,
  };
}

/** A finished game from a room's archive (for replays). Resolves the state or null. */
/** A shared replay by its random id (no room code needed). */
export async function fetchReplay(replayId) {
  try {
    const res = await fetch(`${WORKER_ORIGIN}/replay/${encodeURIComponent(replayId)}`);
    if (!res.ok) return null;
    const data = await res.json();
    return data?.gameState || null;
  } catch {
    return null;
  }
}

/** Ask the room for a shareable replay id for one of its finished games (made once, then reused). */
export async function createReplayLink(roomId, gameId) {
  try {
    const res = await fetch(`${WORKER_ORIGIN}/room/${encodeURIComponent(roomId)}/share/${encodeURIComponent(gameId)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    if (!res.ok) return null;
    const data = await res.json();
    return typeof data?.replayId === 'string' ? data.replayId : null;
  } catch {
    return null;
  }
}

export async function fetchArchivedGame(roomId, gameId) {
  try {
    const res = await fetch(`${WORKER_ORIGIN}/room/${encodeURIComponent(roomId)}/game/${encodeURIComponent(gameId)}`);
    if (!res.ok) return null;
    const data = await res.json();
    return data?.gameState || null;
  } catch {
    return null;
  }
}
