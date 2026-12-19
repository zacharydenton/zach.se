// Cloudflare Worker + SQLite Durable Object for zach.se/scrabble
// Provides:
// - Live Phoenix.Presence-style room WebSocket presence
// - Durable async game state sync (play turns days apart while opponent is offline)
// - WebRTC call signaling relay (CALL_*)
// - Native RFC 8291/8292 Web Push notifications when opponent is absent/offline

import { DurableObject } from 'cloudflare:workers';
import { sendWebPush } from './webpush.js';

function corsHeaders(request, env) {
  const origin = request.headers.get('Origin') || '';
  const allowed = (env.ALLOWED_ORIGINS || 'https://zach.se').split(',').map((s) => s.trim());
  const allowOrigin = allowed.includes(origin) ? origin : allowed[0];
  return {
    'Access-Control-Allow-Origin': allowOrigin,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    Vary: 'Origin',
  };
}

function jsonResponse(data, status, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

export default {
  async fetch(request, env) {
    const cors = corsHeaders(request, env);
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: cors });
    }

    const url = new URL(request.url);
    if (url.pathname === '/health') {
      return jsonResponse({ ok: true, vapidPublicKey: env.VAPID_PUBLIC_KEY }, 200, cors);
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
    if (!this.env.VAPID_PRIVATE_JWK || !this.env.VAPID_PUBLIC_KEY) {
      return { pushed: false, reason: 'vapid_unconfigured' };
    }

    const payload = {
      title: notifyInfo?.title || 'Your turn in Scrabble',
      body: notifyInfo?.body || 'Open to play your move',
      url: notifyInfo?.url || `https://zach.se/scrabble/#room=${encodeURIComponent(roomId)}`,
      roomId,
    };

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

      // Send current room state & presence to the newly joined socket immediately
      const gameState = await this.ctx.storage.get('gameState');
      const presence = this._getPresenceMap();
      try {
        server.send(JSON.stringify({
          type: 'ROOM_INIT',
          gameState: gameState || null,
          presence,
        }));
      } catch { /* ignore */ }

      this._broadcastPresence();
      return new Response(null, { status: 101, webSocket: client });
    }

    // 2. GET latest durable room state
    if (action === 'state' && request.method === 'GET') {
      const gameState = await this.ctx.storage.get('gameState');
      return jsonResponse({
        gameState: gameState || null,
        presence: this._getPresenceMap(),
      }, 200);
    }

    // 3. POST PushSubscription for a player
    if (action === 'push-sub' && request.method === 'POST') {
      let body;
      try {
        body = await request.json();
      } catch {
        return jsonResponse({ error: 'Invalid JSON' }, 400);
      }
      const playerIndex = body?.playerIndex === 1 ? 1 : 0;
      if (body?.subscription === null) {
        await this.ctx.storage.delete(`sub:${playerIndex}`);
        return jsonResponse({ ok: true, subscribed: false }, 200);
      }
      if (!body?.subscription?.endpoint || !body?.subscription?.keys?.p256dh || !body?.subscription?.keys?.auth) {
        return jsonResponse({ error: 'Invalid PushSubscription' }, 400);
      }
      await this.ctx.storage.put(`sub:${playerIndex}`, body.subscription);
      return jsonResponse({ ok: true, subscribed: true }, 200);
    }

    // 4. POST durable game state sync (from either player in async mode) + conditional Web Push
    if (action === 'sync' && request.method === 'POST') {
      let body;
      try {
        body = await request.json();
      } catch {
        return jsonResponse({ error: 'Invalid JSON' }, 400);
      }
      const nextState = body?.gameState;
      const byPlayer = body?.byPlayer === 1 ? 1 : 0;
      if (!nextState || typeof nextState.seq !== 'number') {
        return jsonResponse({ error: 'Invalid gameState' }, 400);
      }

      const current = await this.ctx.storage.get('gameState');
      const isNewMatch = current && nextState.gameId && current.gameId !== nextState.gameId;
      if (current && !isNewMatch && nextState.seq < current.seq) {
        return jsonResponse({
          ok: false,
          stale: true,
          gameState: current,
          presence: this._getPresenceMap(),
        }, 409);
      }

      await this.ctx.storage.put('gameState', nextState);
      this._broadcast({ type: 'STATE_SYNC', gameState: nextState }, null, 1 - byPlayer);

      let pushResult = { pushed: false, reason: 'no_notify' };
      if (body?.notify) {
        pushResult = await this._notifyOpponentIfAbsent(roomId, 1 - byPlayer, body.notify);
      }

      return jsonResponse({
        ok: true,
        seq: nextState.seq,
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
      ws.serializeAttachment({
        playerIndex: att.playerIndex,
        present: Boolean(msg.present),
      });
      this._broadcastPresence();
      return;
    }

    // Relay peer messages (PLAYER_HELLO, CALL_*, REMATCH_REQ, etc.) directly to the other player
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
