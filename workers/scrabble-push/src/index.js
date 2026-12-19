// Cloudflare Worker + SQLite Durable Object for zach.se/scrabble
// Provides:
// - Live Phoenix.Presence-style room WebSocket presence (with hibernatable PING auto-response)
// - Durable async game state sync (play turns days apart while opponent is offline)
// - WebRTC call signaling relay (CALL_*)
// - Native RFC 8291/8292 Web Push notifications when opponent is absent/offline

import { DurableObject } from 'cloudflare:workers';
import { sendWebPush, isValidPushSubscription } from './webpush.js';
import {
  corsHeaders,
  isValidGameState,
  evaluateSyncConflict,
  buildNotificationPayload,
  updateRoomSeries,
  formatPublicRoomSeries,
  extractHiscoreEvent,
  recordGlobalHiscores,
  formatPublicHiscores,
} from './room-logic.js';

const GLOBAL_HISCORES_DO_NAME = '__GLOBAL_HISCORES__';
const MAX_SYNC_BODY_BYTES = 64 * 1024;
const MAX_PUSH_SUB_BODY_BYTES = 4 * 1024;
const ROOM_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const textEncoder = new TextEncoder();

function jsonResponse(data, status, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

async function readJsonBounded(request, maxBytes) {
  const contentLength = Number(request.headers.get('Content-Length') || 0);
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    return { ok: false, status: 413, error: 'Payload too large' };
  }
  let text;
  try {
    text = await request.text();
  } catch {
    return { ok: false, status: 400, error: 'Invalid body' };
  }
  if (textEncoder.encode(text).byteLength > maxBytes) {
    return { ok: false, status: 413, error: 'Payload too large' };
  }
  try {
    return { ok: true, data: JSON.parse(text) };
  } catch {
    return { ok: false, status: 400, error: 'Invalid JSON' };
  }
}

export default {
  async fetch(request, env) {
    const cors = corsHeaders(request.headers.get('Origin') || '', env.ALLOWED_ORIGINS);
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: cors });
    }

    const url = new URL(request.url);
    if (url.pathname === '/health') {
      return jsonResponse({ ok: true, vapidPublicKey: env.VAPID_PUBLIC_KEY }, 200, cors);
    }

    if (url.pathname === '/hiscores' && request.method === 'GET') {
      const id = env.SCRABBLE_ROOMS.idFromName(GLOBAL_HISCORES_DO_NAME);
      const stub = env.SCRABBLE_ROOMS.get(id);
      const doRes = await stub.fetch(new Request('https://internal/__hiscores', { method: 'GET' }));
      const merged = new Headers(doRes.headers);
      for (const [k, v] of Object.entries(cors)) merged.set(k, v);
      return new Response(doRes.body, { status: doRes.status, headers: merged });
    }

    // Routes: /room/:roomId/{ws,state,sync,push-sub}
    const match = url.pathname.match(/^\/room\/([A-Za-z0-9_-]{4,32})\/(ws|state|sync|push-sub)$/);
    if (!match) {
      return jsonResponse({ error: 'Not found' }, 404, cors);
    }

    const [, roomId, action] = match;
    const id = env.SCRABBLE_ROOMS.idFromName(roomId.toUpperCase());
    const stub = env.SCRABBLE_ROOMS.get(id);

    const doRes = await stub.fetch(request);
    if (action === 'ws' && doRes.status === 101) {
      return doRes;
    }

    const merged = new Headers(doRes.headers);
    for (const [k, v] of Object.entries(cors)) merged.set(k, v);
    return new Response(doRes.body, { status: doRes.status, headers: merged });
  },
};

export class ScrabbleRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx = ctx;
    this.env = env;

    // Reply to client keepalive pings at the edge without waking this hibernated Durable Object
    if (typeof WebSocketRequestResponsePair !== 'undefined') {
      this.ctx.setWebSocketAutoResponse(
        new WebSocketRequestResponsePair('{"type":"PING"}', '{"type":"PONG"}')
      );
    }
  }

  async _touchTtl() {
    await this.ctx.storage.setAlarm(Date.now() + ROOM_TTL_MS);
  }

  async alarm() {
    // Only evict abandoned rooms with no active sockets
    if (this.ctx.getWebSockets().length > 0) {
      await this._touchTtl();
      return;
    }
    await this.ctx.storage.deleteAll();
  }

  _getPresenceMap() {
    const map = { 0: 'offline', 1: 'offline' };
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment() || {};
      const idx = att.playerIndex;
      if (idx !== 0 && idx !== 1) continue;
      if (att.present) {
        map[idx] = 'present';
      } else if (map[idx] === 'offline') {
        map[idx] = 'away';
      }
    }
    return map;
  }

  _broadcast(msg, excludeWs = null, onlyPlayerIndex = null) {
    const raw = JSON.stringify(msg);
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === excludeWs) continue;
      if (onlyPlayerIndex !== null) {
        const att = ws.deserializeAttachment() || {};
        if (att.playerIndex !== onlyPlayerIndex) continue;
      }
      try {
        ws.send(raw);
      } catch {
        // Ignore dead socket; webSocketClose cleans up
      }
    }
  }

  _broadcastPresence() {
    this._broadcast({ type: 'ROOM_PRESENCE', presence: this._getPresenceMap() });
  }

  async _notifyOpponentIfAbsent(roomId, opponentIndex, notifyInfo) {
    const presence = this._getPresenceMap();
    if (presence[opponentIndex] === 'present') {
      return { pushed: false, reason: 'opponent_present' };
    }

    const sub = await this.ctx.storage.get(`sub:${opponentIndex}`);
    if (!sub) {
      return { pushed: false, reason: 'no_subscription' };
    }
    if (!isValidPushSubscription(sub)) {
      await this.ctx.storage.delete(`sub:${opponentIndex}`);
      return { pushed: false, reason: 'invalid_subscription' };
    }
    if (!this.env.VAPID_PRIVATE_JWK || !this.env.VAPID_PUBLIC_KEY) {
      return { pushed: false, reason: 'vapid_unconfigured' };
    }

    const payload = buildNotificationPayload(roomId, notifyInfo);

    try {
      const result = await sendWebPush({
        subscription: sub,
        payload,
        vapidPublicKey: this.env.VAPID_PUBLIC_KEY,
        vapidPrivateJwk: this.env.VAPID_PRIVATE_JWK,
        vapidSubject: this.env.VAPID_SUBJECT || 'mailto:z@chdenton.com',
      });
      if (result.expired) {
        await this.ctx.storage.delete(`sub:${opponentIndex}`);
      }
      return { pushed: result.ok, status: result.status };
    } catch (err) {
      return { pushed: false, error: err?.message || 'push_failed' };
    }
  }

  async fetch(request) {
    const url = new URL(request.url);

    // Internal singleton routes for global ongoing scoreboard & high scores
    if (url.pathname === '/__hiscores' && request.method === 'GET') {
      const board = await this.ctx.storage.get('globalHiscores');
      return jsonResponse(formatPublicHiscores(board), 200);
    }
    if (url.pathname === '/__hiscores/record' && request.method === 'POST') {
      const parsed = await readJsonBounded(request, 8 * 1024);
      if (!parsed.ok) return jsonResponse({ error: parsed.error }, parsed.status);
      const current = await this.ctx.storage.get('globalHiscores');
      const { board, changed } = recordGlobalHiscores(current, parsed.data);
      if (changed) {
        await this.ctx.storage.put('globalHiscores', board);
      }
      return jsonResponse({ ok: true }, 200);
    }

    const match = url.pathname.match(/^\/room\/([A-Za-z0-9_-]{4,32})\/(ws|state|sync|push-sub)$/);
    if (!match) return jsonResponse({ error: 'Not found' }, 404);
    const [, roomId, action] = match;

    // 1. Live Room WebSocket (Hibernatable)
    if (action === 'ws') {
      if (request.headers.get('Upgrade') !== 'websocket') {
        return jsonResponse({ error: 'Expected WebSocket upgrade' }, 426);
      }
      const playerIndex = url.searchParams.get('player') === '1' ? 1 : 0;
      const present = url.searchParams.get('present') !== '0';

      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      this.ctx.acceptWebSocket(server);
      server.serializeAttachment({ playerIndex, present });

      // Send current room state, ongoing series, & presence to the newly joined socket immediately
      const [gameState, roomSeries] = await Promise.all([
        this.ctx.storage.get('gameState'),
        this.ctx.storage.get('roomSeries'),
      ]);
      const presence = this._getPresenceMap();
      try {
        server.send(JSON.stringify({
          type: 'ROOM_INIT',
          gameState: gameState || null,
          series: formatPublicRoomSeries(roomSeries),
          presence,
        }));
      } catch { /* ignore */ }

      this._broadcastPresence();
      return new Response(null, { status: 101, webSocket: client });
    }

    // 2. GET latest durable room state + series
    if (action === 'state' && request.method === 'GET') {
      const [gameState, roomSeries] = await Promise.all([
        this.ctx.storage.get('gameState'),
        this.ctx.storage.get('roomSeries'),
      ]);
      return jsonResponse({
        gameState: gameState || null,
        series: formatPublicRoomSeries(roomSeries),
        presence: this._getPresenceMap(),
      }, 200);
    }

    // 3. POST PushSubscription for a player (with strict SSRF & key validation)
    if (action === 'push-sub' && request.method === 'POST') {
      const parsed = await readJsonBounded(request, MAX_PUSH_SUB_BODY_BYTES);
      if (!parsed.ok) return jsonResponse({ error: parsed.error }, parsed.status);

      const body = parsed.data;
      const playerIndex = body?.playerIndex === 1 ? 1 : 0;
      if (body?.subscription === null) {
        await this.ctx.storage.delete(`sub:${playerIndex}`);
        return jsonResponse({ ok: true, subscribed: false }, 200);
      }
      if (!isValidPushSubscription(body?.subscription)) {
        return jsonResponse({ error: 'Invalid or disallowed PushSubscription' }, 400);
      }
      const cleanSub = {
        endpoint: body.subscription.endpoint,
        keys: {
          p256dh: body.subscription.keys.p256dh,
          auth: body.subscription.keys.auth,
        },
      };
      await this.ctx.storage.put(`sub:${playerIndex}`, cleanSub);
      await this._touchTtl();
      return jsonResponse({ ok: true, subscribed: true }, 200);
    }

    // 4. POST durable game state sync (from either player in async mode) + conditional Web Push
    if (action === 'sync' && request.method === 'POST') {
      const parsed = await readJsonBounded(request, MAX_SYNC_BODY_BYTES);
      if (!parsed.ok) return jsonResponse({ error: parsed.error }, parsed.status);

      const body = parsed.data;
      const nextState = body?.gameState;
      const byPlayer = body?.byPlayer === 1 ? 1 : 0;
      const prevGameId = typeof body?.prevGameId === 'string' ? body.prevGameId : null;

      if (!isValidGameState(nextState)) {
        return jsonResponse({ error: 'Invalid gameState' }, 400);
      }

      const current = await this.ctx.storage.get('gameState');
      const check = evaluateSyncConflict(current, nextState, prevGameId);
      if (check.conflict) {
        return jsonResponse({
          ok: false,
          stale: true,
          reason: check.reason,
          gameState: current,
          presence: this._getPresenceMap(),
        }, 409);
      }

      await this.ctx.storage.put('gameState', nextState);

      // Update per-room ongoing series scoreboard
      const existingSeries = await this.ctx.storage.get('roomSeries');
      const { series, changed: seriesChanged } = updateRoomSeries(existingSeries, nextState);
      if (seriesChanged) {
        await this.ctx.storage.put('roomSeries', series);
      }
      const publicSeries = formatPublicRoomSeries(series);

      await this._touchTtl();
      this._broadcast(
        { type: 'STATE_SYNC', gameState: nextState, series: publicSeries },
        null,
        1 - byPlayer
      );

      // Forward qualifying plays & finished games to the global hiscores Durable Object
      const hiscoreEvent = extractHiscoreEvent(nextState);
      if (hiscoreEvent) {
        const globalId = this.env.SCRABBLE_ROOMS.idFromName(GLOBAL_HISCORES_DO_NAME);
        const globalStub = this.env.SCRABBLE_ROOMS.get(globalId);
        this.ctx.waitUntil(
          globalStub
            .fetch(
              new Request('https://internal/__hiscores/record', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(hiscoreEvent),
              })
            )
            .catch(() => {})
        );
      }

      let pushResult = { pushed: false, reason: 'no_notify' };
      if (body?.notify) {
        pushResult = await this._notifyOpponentIfAbsent(roomId, 1 - byPlayer, body.notify);
      }

      return jsonResponse({
        ok: true,
        seq: nextState.seq,
        series: publicSeries,
        presence: this._getPresenceMap(),
        push: pushResult,
      }, 200);
    }

    return jsonResponse({ error: 'Method not allowed' }, 405);
  }

  async webSocketMessage(ws, message) {
    let msg;
    try {
      msg = JSON.parse(typeof message === 'string' ? message : new TextDecoder().decode(message));
    } catch {
      return;
    }

    const att = ws.deserializeAttachment() || { playerIndex: 0, present: true };

    if (msg.type === 'PING') {
      try { ws.send(JSON.stringify({ type: 'PONG' })); } catch { /* ignore */ }
      return;
    }

    if (msg.type === 'PRESENCE') {
      const nextPresent = Boolean(msg.present);
      if (att.present === nextPresent) return;
      ws.serializeAttachment({
        playerIndex: att.playerIndex,
        present: nextPresent,
      });
      this._broadcastPresence();
      return;
    }

    // Relay peer messages (CALL_*, etc.) directly to the other player
    if (msg.type === 'RELAY') {
      this._broadcast(
        { type: 'RELAY', from: att.playerIndex, data: msg.data },
        ws,
        1 - att.playerIndex
      );
    }
  }

  async webSocketClose(ws) {
    try { ws.close(); } catch { /* ignore */ }
    this._broadcastPresence();
  }

  async webSocketError(ws) {
    try { ws.close(); } catch { /* ignore */ }
    this._broadcastPresence();
  }
}
