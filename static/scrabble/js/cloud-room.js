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
const SEAT_TOKENS_STORAGE = 'zach_scrabble_seat_tokens_v1';
const SEAT_TOKEN_RE = /^[0-9a-f]{32,96}$/;
const memorySeatTokens = new Map();

function seatTokenKey(roomId, playerIndex) {
  const r = String(roomId || '').trim().toUpperCase();
  const p = playerIndex === 1 ? 1 : 0;
  return r ? `${r}:${p}` : '';
}

export function getSeatToken(roomId, playerIndex) {
  const k = seatTokenKey(roomId, playerIndex);
  if (!k) return '';
  if (memorySeatTokens.has(k)) return memorySeatTokens.get(k);
  try {
    const all = JSON.parse(localStorage.getItem(SEAT_TOKENS_STORAGE) || '{}');
    const tok = all && Object.prototype.hasOwnProperty.call(all, k) ? all[k] : '';
    if (typeof tok === 'string' && SEAT_TOKEN_RE.test(tok)) {
      memorySeatTokens.set(k, tok);
      return tok;
    }
  } catch { /* ignore */ }
  return '';
}

export function storeSeatToken(roomId, playerIndex, token) {
  const k = seatTokenKey(roomId, playerIndex);
  if (!k || typeof token !== 'string' || !SEAT_TOKEN_RE.test(token)) return;
  memorySeatTokens.set(k, token);
  try {
    const all = JSON.parse(localStorage.getItem(SEAT_TOKENS_STORAGE) || '{}');
    const next = all && typeof all === 'object' && !Array.isArray(all) ? all : {};
    next[k] = token;
    const keys = Object.keys(next);
    if (keys.length > 80) {
      for (const old of keys.slice(0, keys.length - 80)) delete next[old];
    }
    localStorage.setItem(SEAT_TOKENS_STORAGE, JSON.stringify(next));
  } catch { /* ignore */ }
}

export function ensureSeatToken(roomId, playerIndex) {
  const existing = getSeatToken(roomId, playerIndex);
  if (existing) return existing;
  const bytes = new Uint8Array(24);
  if (globalThis.crypto?.getRandomValues) {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  const tok = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
  storeSeatToken(roomId, playerIndex, tok);
  return tok;
}

function seatHeaders(roomId, playerIndex, extra = {}) {
  const tok = getSeatToken(roomId, playerIndex);
  return tok ? { ...extra, 'X-Seat-Token': tok } : { ...extra };
}

const DEFAULT_FETCH_TIMEOUT_MS = 10000;
const MOVE_FETCH_TIMEOUT_MS = 12000;
const STATE_FETCH_TIMEOUT_MS = 8000;
const WS_CONNECT_TIMEOUT_MS = 10000;
const WS_PING_INTERVAL_MS = 20000;
const WS_PONG_TIMEOUT_MS = 8000;
const WS_RESUME_PONG_TIMEOUT_MS = 5000;
const WS_MOVE_ACK_TIMEOUT_MS = 5000;
const MAX_KEEPALIVE_BYTES = 56 * 1024;

/**
 * Fetch with an AbortController deadline so stalled/lie-fi TCP sockets fail fast and retry
 * instead of hanging for 60-300s.
 */
export function fetchWithTimeout(url, options = {}, timeoutMs = DEFAULT_FETCH_TIMEOUT_MS) {
  if (typeof AbortController === 'undefined' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return fetch(url, options);
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const nextOpts = { ...options, signal: ctrl.signal };
  return fetch(url, nextOpts).finally(() => clearTimeout(timer));
}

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

  try {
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
  } catch {
    return { ok: false, reason: 'subscribe_failed' };
  }
}

/**
 * Subscribe this device to Web Push and register the subscription for (roomId, playerIndex).
 * Also mirrors playerName to the global push directory so friends can ping them for new games.
 */
export async function enableRoomWebPush(roomId, playerIndex, { prompt = true, playerName = '' } = {}) {
  const subRes = await getOrCreatePushSubscription({ prompt });
  if (!subRes.ok) return subRes;

  let res;
  try {
    res = await fetchWithTimeout(`${WORKER_ORIGIN}/room/${encodeURIComponent(roomId)}/push-sub`, {
      method: 'POST',
      headers: seatHeaders(roomId, playerIndex, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        playerIndex,
        playerName,
        ownerKey: getOwnerKey(playerName),
        subscription: subRes.subscription.toJSON(),
      }),
    });
  } catch {
    return { ok: false, reason: 'network_error' };
  }

  if (!res.ok) return { ok: false, reason: 'server_error' };
  const data = await res.json().catch(() => null);
  storeOwnerKey(playerName, data?.ownerKey);
  return { ok: true, subscription: subRes.subscription, nameTaken: Boolean(data?.nameTaken) };
}

export async function disableRoomWebPush(roomId, playerIndex, playerName = '') {
  let endpoint;
  try {
    const reg = await navigator.serviceWorker?.getRegistration();
    const sub = await reg?.pushManager?.getSubscription();
    endpoint = sub?.endpoint;
  } catch { /* ignore */ }
  try {
    await fetchWithTimeout(`${WORKER_ORIGIN}/room/${encodeURIComponent(roomId)}/push-sub`, {
      method: 'POST',
      headers: seatHeaders(roomId, playerIndex, { 'Content-Type': 'application/json' }),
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

  let res;
  try {
    res = await fetchWithTimeout(`${WORKER_ORIGIN}/push/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, ownerKey: getOwnerKey(name), subscription: subRes.subscription.toJSON() }),
    });
  } catch {
    return { ok: false, reason: 'network_error' };
  }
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
    await fetchWithTimeout(`${WORKER_ORIGIN}/push/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, ownerKey: getOwnerKey(name), endpoint, subscription: null }),
    });
  } catch { /* ignore */ }
}

export async function fetchPushPlayers() {
  const res = await fetchWithTimeout(`${WORKER_ORIGIN}/push/players`, {}, STATE_FETCH_TIMEOUT_MS);
  if (!res.ok) return [];
  const data = await res.json().catch(() => ({}));
  return Array.isArray(data?.players) ? data.players.map((p) => p.name).filter(Boolean) : [];
}

/**
 * Invite a push-directory player to this open room. The server sends it as the room's host.
 */
export async function inviteToRoom(roomId, toName) {
  try {
    const res = await fetchWithTimeout(`${WORKER_ORIGIN}/room/${encodeURIComponent(roomId)}/invite`, {
      method: 'POST',
      headers: seatHeaders(roomId, 0, { 'Content-Type': 'application/json' }),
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
    const res = await fetchWithTimeout(`${WORKER_ORIGIN}/room/${encodeURIComponent(roomId)}/ping`, {
      method: 'POST',
      headers: seatHeaders(roomId, byPlayer, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ byPlayer, kind }),
    });
    const data = await res.json().catch(() => ({}));
    return { status: res.status, ...data };
  } catch {
    return { pushed: false, reason: 'offline' };
  }
}

export async function fetchGlobalHiscores() {
  const res = await fetchWithTimeout(`${WORKER_ORIGIN}/hiscores`, {}, DEFAULT_FETCH_TIMEOUT_MS);
  if (!res.ok) throw new Error(`Hiscores failed (${res.status})`);
  return res.json();
}

export async function fetchRoomState(roomId, { gameId = null, seq = 0, playerIndex = null, timeoutMs = STATE_FETCH_TIMEOUT_MS } = {}) {
  const params = [];
  if (gameId && Number.isSafeInteger(seq) && seq > 0) {
    params.push(`gameId=${encodeURIComponent(gameId)}`, `seq=${seq}`);
  }
  if (playerIndex === 0 || playerIndex === 1) {
    params.push(`player=${playerIndex}`);
  }
  const qs = params.length ? `?${params.join('&')}` : '';
  const headers = playerIndex === 0 || playerIndex === 1 ? seatHeaders(roomId, playerIndex) : {};
  const res = await fetchWithTimeout(
    `${WORKER_ORIGIN}/room/${encodeURIComponent(roomId)}/state${qs}`,
    Object.keys(headers).length ? { headers } : {},
    timeoutMs
  );
  if (!res.ok) return null;
  return res.json().catch(() => null);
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
    getVersion,
    onInit,
    onStateSync,
    onActionSync,
    onDeadline,
    onBlitzClock,
    onSeries,
    onPresence,
    onRelay,
    onConnectionChange,
  }) {
    this.roomId = roomId;
    this.playerIndex = playerIndex;
    this.isPresentFn = isPresent;
    this.getVersionFn = getVersion;
    this.onInit = onInit;
    this.onStateSync = onStateSync;
    this.onActionSync = onActionSync;
    this.onDeadline = onDeadline;
    this.onBlitzClock = onBlitzClock;
    this.onSeries = onSeries;
    this.onPresence = onPresence;
    this.onRelay = onRelay;
    this.onConnectionChange = onConnectionChange;

    this.ws = null;
    this.state = 'idle'; // idle | connecting | connected | reconnecting | closed
    this.destroyed = false;
    this.listenersAttached = false;
    this.reconnectTimer = null;
    this.connectTimer = null;
    this.pingTimer = null;
    this.pongTimer = null;
    this.backoffMs = 1000;
    this.lastSentPresent = null;
    this.nextMoveId = 1;
    this.pendingMoves = new Map(); // id -> { resolve, reject, timer }

    this._onVisibility = () => this._handleVisibility();
    this._onFocus = () => this.sendPresence(true);
    this._onBlur = () => this.sendPresence(false);
    this._onPageHide = () => this.sendPresence(false);
    this._onPageShow = (e) => {
      if (e?.persisted) this._handleVisibility();
    };
    this._onOnline = () => this.probeOrReconnect();
    this._onOffline = () => {
      if (!this.destroyed && this.state === 'connected') this._setState('reconnecting');
    };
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
      window.addEventListener('pageshow', this._onPageShow);
      window.addEventListener('online', this._onOnline);
      window.addEventListener('offline', this._onOffline);
    }
    this._connectWs();
  }

  _connectWs() {
    if (this.destroyed) return;
    this._clearTimers();
    this._detachSocket();
    this._setState(this.state === 'idle' ? 'connecting' : 'reconnecting');

    const initialPresent = Boolean(this.isPresentFn?.());
    const ver = this.getVersionFn?.();
    const verQs = ver?.gameId && Number.isSafeInteger(ver.seq) && ver.seq > 0
      ? `&gameId=${encodeURIComponent(ver.gameId)}&seq=${ver.seq}`
      : '';
    const seatTok = getSeatToken(this.roomId, this.playerIndex);
    const tokQs = seatTok ? `&token=${encodeURIComponent(seatTok)}` : '';
    const wsUrl =
      `${WORKER_ORIGIN.replace(/^http/, 'ws')}/room/${encodeURIComponent(this.roomId)}/ws` +
      `?player=${this.playerIndex}&present=${initialPresent ? '1' : '0'}&v=3${verQs}${tokQs}`;

    let ws;
    try {
      ws = new WebSocket(wsUrl);
    } catch {
      this._scheduleReconnect();
      return;
    }
    this.ws = ws;

    // Guard against half-open/stalled handshakes on lie-fi cellular networks
    this.connectTimer = setTimeout(() => {
      this.connectTimer = null;
      if (this.destroyed || this.ws !== ws || ws.readyState === WebSocket.OPEN) return;
      this._detachSocket();
      this._setState('reconnecting');
      this._scheduleReconnect();
    }, WS_CONNECT_TIMEOUT_MS);

    // Every handler is bound to this specific socket: events from a replaced socket are ignored
    ws.onopen = () => {
      if (this.destroyed || this.ws !== ws) return;
      if (this.connectTimer) {
        clearTimeout(this.connectTimer);
        this.connectTimer = null;
      }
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
          this._sendPing(ws, WS_PONG_TIMEOUT_MS);
        }
      }, WS_PING_INTERVAL_MS);
    };

    ws.onmessage = (evt) => {
      if (this.destroyed || this.ws !== ws) return;
      if (this.pongTimer) {
        clearTimeout(this.pongTimer);
        this.pongTimer = null;
      }
      if (this.state !== 'connected') {
        this._setState('connected');
      }
      let msg;
      try {
        msg = JSON.parse(evt.data);
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object') return;

      if (msg.type === 'ROOM_INIT') {
        this.onSeries?.(msg.series ?? null);
        this.onPresence?.(msg.presence);
        this.onInit?.(msg.playerView ?? msg.gameState ?? null, msg.presence, {
          unchanged: Boolean(msg.unchanged),
          gameId: msg.gameId,
          seq: msg.seq,
          roomPreview: msg.roomPreview ?? null,
        });
        this.onDeadline?.(msg.deadlineAt ?? null);
        if ('blitzClock' in msg) this.onBlitzClock?.(msg.blitzClock ?? null);
      } else if (msg.type === 'STATE_SYNC') {
        if (msg.series) this.onSeries?.(msg.series);
        this.onStateSync?.(msg.playerView ?? msg.gameState ?? null, { force: false, roomPreview: msg.roomPreview ?? null });
        this.onDeadline?.(msg.deadlineAt ?? null);
        if ('blitzClock' in msg) this.onBlitzClock?.(msg.blitzClock ?? null);
      } else if (msg.type === 'ACTION_SYNC') {
        if (msg.series) this.onSeries?.(msg.series);
        this.onActionSync?.(msg);
        this.onDeadline?.(msg.deadlineAt ?? null);
        if ('blitzClock' in msg) this.onBlitzClock?.(msg.blitzClock ?? null);
      } else if (msg.type === 'MOVE_ACK') {
        const pending = this.pendingMoves.get(msg.id);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingMoves.delete(msg.id);
          pending.resolve(msg);
        }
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
      this._failPendingMoves('ws_closed');
      this.ws = null;
      this.lastSentPresent = null;
      if (!this.destroyed) {
        this._setState('reconnecting');
        this._scheduleReconnect();
      }
    };
  }

  _failPendingMoves(reason) {
    for (const [id, p] of this.pendingMoves) {
      clearTimeout(p.timer);
      p.reject(new Error(reason));
      this.pendingMoves.delete(id);
    }
  }

  // Detach and close the current socket (if any) so its late events can't affect a newer one
  _detachSocket() {
    this._failPendingMoves('ws_detached');
    const old = this.ws;
    if (!old) return;
    this.ws = null;
    old.onopen = null;
    old.onmessage = null;
    old.onerror = null;
    old.onclose = null;
    try { old.close(); } catch { /* ignore */ }
  }

  _sendPing(ws, timeoutMs = WS_PONG_TIMEOUT_MS) {
    if (this.destroyed || this.ws !== ws || ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.send('{"type":"PING"}');
    } catch {
      this._detachSocket();
      this._setState('reconnecting');
      this._scheduleReconnect();
      return;
    }
    if (!this.pongTimer) {
      this.pongTimer = setTimeout(() => {
        this.pongTimer = null;
        if (this.ws === ws) {
          this._detachSocket();
          this._setState('reconnecting');
          this._scheduleReconnect();
        }
      }, timeoutMs);
    }
  }

  /**
   * Called on network recovery or manual retry: immediately probes a possibly half-open
   * socket (with a tight 5s pong deadline) or reconnects right away if disconnected.
   */
  probeOrReconnect({ forceReconnect = false } = {}) {
    if (this.destroyed) return;
    const ws = this.ws;
    const rs = ws?.readyState;
    if (!forceReconnect && rs === WebSocket.OPEN) {
      this._sendPing(ws, WS_RESUME_PONG_TIMEOUT_MS);
      return;
    }
    if (!forceReconnect && rs === WebSocket.CONNECTING) return;
    this.backoffMs = 1000;
    this._connectWs();
  }

  _clearTimers() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.connectTimer) {
      clearTimeout(this.connectTimer);
      this.connectTimer = null;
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
    const base = this.backoffMs;
    this.backoffMs = Math.min(10000, Math.round(this.backoffMs * 1.6));
    const jitter = Math.round(base * (0.8 + Math.random() * 0.4));
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this._connectWs();
    }, jitter);
  }

  _handleVisibility() {
    if (this.destroyed) return;
    const present = Boolean(this.isPresentFn?.());
    if (present) {
      const ws = this.ws;
      const rs = ws?.readyState;
      if (rs === WebSocket.OPEN) {
        this.sendPresence(true);
        // Verify a backgrounded socket wasn't silently dropped by carrier NAT
        this._sendPing(ws, WS_RESUME_PONG_TIMEOUT_MS);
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
   * Fast path: send move actions directly over the already-open WebSocket (0 TCP/TLS/CORS RTTs).
   * Rejects quickly if the socket isn't open, drops, or doesn't ACK in 5s so caller falls back to HTTP.
   */
  _sendActionsViaWs(payload) {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error('ws_not_open'));
    const id = this.nextMoveId++;
    const seatTok = getSeatToken(this.roomId, this.playerIndex);
    const raw = JSON.stringify({ type: 'MOVE', id, ...(seatTok ? { seatToken: seatTok } : {}), ...payload });
    if (raw.length > 60 * 1024) return Promise.reject(new Error('ws_too_large'));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingMoves.delete(id);
        reject(new Error('ws_ack_timeout'));
      }, WS_MOVE_ACK_TIMEOUT_MS);
      this.pendingMoves.set(id, { resolve, reject, timer });
      try {
        ws.send(raw);
      } catch {
        clearTimeout(timer);
        this.pendingMoves.delete(id);
        reject(new Error('ws_send_failed'));
      }
    });
  }

  /**
   * Send actions applied locally (on top of base gameId/seq) for the server to replay and store.
   * Uses the open WebSocket when available (1 packet, 0 CORS/TLS RTTs), falling back to HTTP POST.
   * Resolves { ok: true, gameState } or { ok: false, stale: true, gameState } (409: server state wins).
   * Throws on network/server errors so the caller retries later.
   */
  async sendActions(payload) {
    if (this.destroyed) throw new Error('ws_destroyed');
    if (this.ws?.readyState === WebSocket.OPEN) {
      try {
        const ack = await this._sendActionsViaWs(payload);
        if (this.destroyed) throw new Error('ws_destroyed');
        if (ack.seatToken) storeSeatToken(this.roomId, this.playerIndex, ack.seatToken);
        if (ack.status === 409) {
          return {
            ok: false,
            stale: true,
            reason: ack.reason,
            gameState: ack.gameState || null,
            playerView: ack.playerView || null,
            roomPreview: ack.roomPreview || null,
            deadlineAt: null,
          };
        }
        if (ack.ok) {
          if (ack.series) this.onSeries?.(ack.series);
          if ('deadlineAt' in ack) this.onDeadline?.(ack.deadlineAt ?? null);
          if ('blitzClock' in ack) this.onBlitzClock?.(ack.blitzClock ?? null);
          return {
            ok: true,
            stale: false,
            reason: null,
            gameId: ack.gameId ?? null,
            seq: ack.seq ?? null,
            gameState: ack.gameState || null,
            playerView: ack.playerView || null,
            deadlineAt: ack.deadlineAt ?? null,
            blitzClock: ack.blitzClock ?? null,
          };
        }
        const err = new Error(ack.error || `Sync failed (${ack.status || 'ws'})`);
        if (Number.isInteger(ack.status)) err.status = ack.status;
        throw err;
      } catch (err) {
        if (this.destroyed) throw err;
        // Only fall through to HTTP on transport/timeout failures (not explicit server 4xx errors)
        if (!/^ws_/.test(String(err?.message || ''))) throw err;
      }
    }

    if (this.destroyed) throw new Error('ws_destroyed');
    const result = await sendRoomActions(this.roomId, this.playerIndex, payload, { compact: true });
    if (this.destroyed) throw new Error('ws_destroyed');
    if (result.ok) {
      if (result.series) this.onSeries?.(result.series);
      if (result.hasDeadline) this.onDeadline?.(result.deadlineAt);
      if (result.hasBlitzClock) this.onBlitzClock?.(result.blitzClock);
    }
    return {
      ok: result.ok,
      stale: result.stale,
      reason: result.reason,
      gameId: result.gameId ?? null,
      seq: result.seq ?? null,
      gameState: result.gameState,
      playerView: result.playerView || null,
      roomPreview: result.roomPreview || null,
      deadlineAt: result.deadlineAt,
      blitzClock: result.blitzClock ?? null,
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
      window.removeEventListener('pageshow', this._onPageShow);
      window.removeEventListener('online', this._onOnline);
      window.removeEventListener('offline', this._onOffline);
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
  { baseGameId, baseSeq, actions, finalGameId, finalSeq, notify = null },
  { compact = false } = {}
) {
  const body = JSON.stringify({
    baseGameId,
    baseSeq,
    actions,
    finalGameId,
    finalSeq,
    byPlayer: playerIndex,
    notify,
    ...(compact ? { compact: true } : {}),
  });
  const opts = {
    method: 'POST',
    headers: seatHeaders(roomId, playerIndex, { 'Content-Type': 'application/json' }),
    body,
  };
  // Let small moves finish uploading even if the user immediately locks their phone or closes the tab
  if (body.length <= MAX_KEEPALIVE_BYTES) {
    opts.keepalive = true;
  }
  const res = await fetchWithTimeout(
    `${WORKER_ORIGIN}/room/${encodeURIComponent(roomId)}/move`,
    opts,
    MOVE_FETCH_TIMEOUT_MS
  );
  const data = await res.json().catch(() => null);
  if (data?.seatToken) storeSeatToken(roomId, playerIndex, data.seatToken);
  if (res.status === 409) {
    return {
      ok: false,
      stale: true,
      reason: data?.reason,
      gameState: data?.gameState || null,
      playerView: data?.playerView || null,
      roomPreview: data?.roomPreview || null,
      deadlineAt: null,
    };
  }
  if (!res.ok) {
    const err = new Error(data?.error || `Sync failed (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return {
    ok: true,
    gameId: data?.gameId ?? data?.playerView?.gameId ?? data?.gameState?.gameId ?? null,
    seq: data?.seq ?? data?.playerView?.seq ?? data?.gameState?.seq ?? null,
    gameState: data?.gameState || null,
    playerView: data?.playerView || null,
    series: data?.series || null,
    hasDeadline: Boolean(data && 'deadlineAt' in data),
    deadlineAt: data?.deadlineAt ?? null,
    hasBlitzClock: Boolean(data && 'blitzClock' in data),
    blitzClock: data?.blitzClock ?? null,
  };
}

/** A finished game from a room's archive (for replays). Resolves the state or null. */
/** A shared replay by its random id (no room code needed). */
export async function fetchReplay(replayId) {
  try {
    const res = await fetchWithTimeout(`${WORKER_ORIGIN}/replay/${encodeURIComponent(replayId)}`);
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
    const res = await fetchWithTimeout(`${WORKER_ORIGIN}/room/${encodeURIComponent(roomId)}/share/${encodeURIComponent(gameId)}`, {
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
    const res = await fetchWithTimeout(`${WORKER_ORIGIN}/room/${encodeURIComponent(roomId)}/game/${encodeURIComponent(gameId)}`);
    if (!res.ok) return null;
    const data = await res.json();
    return data?.gameState || null;
  } catch {
    return null;
  }
}
