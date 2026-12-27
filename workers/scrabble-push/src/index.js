// Cloudflare Worker + SQLite Durable Object for zach.se/scrabble
// Provides:
// - Live Phoenix.Presence-style room WebSocket presence (with hibernatable PING auto-response)
// - Durable async game state: clients send action logs, the server replays them through the shared
//   game engine and stores only its own verified result
// - WebRTC call signaling relay (CALL_*)
// - Native RFC 8291/8292 Web Push notifications when opponent is absent/offline

import { DurableObject } from 'cloudflare:workers';
import { sendWebPush, isValidPushSubscription, isCryptographicallyValidPushSubscription } from './webpush.js';
import { loadDictionaries, loadedDictionary } from './dictionary.js';
import { lexiconOf } from '../../../legacy/scrabble/js/lexicons.js';
import { applyActions, cleanName, MAX_ACTIONS_PER_SYNC } from '../../../legacy/scrabble/js/replay.js';
import { createGame, applyTimeout, serializeForPlayer } from '../../../legacy/scrabble/js/game.js';
import {
  corsHeaders,
  isAllowedOrigin,
  safePlayerKey,
  sanitizeRelayData,
  sanitizeActionsForBroadcast,
  buildNotificationPayload,
  buildServerMoveNotify,
  updateRoomSeries,
  formatPublicRoomSeries,
  extractHiscoreEvent,
  recordGlobalHiscores,
  formatPublicHiscores,
  registerPushPlayer,
  unregisterPushPlayer,
  listPushPlayers,
  checkPingRateLimit,
  checkDeliverRateLimit,
  buildPingPayload,
  sha256Hex,
  SEAT_TOKEN_RE,
  generateSeatToken,
  verifySeatToken,
  ROOM_ID_PATTERN,
  ROOM_ID_RE,
  nextArchiveIndex,
  HOUR_MS,
  REMINDER_LEAD_HOURS,
  startTurnClock,
  turnDeadline,
  nextAlarmAt,
  dueTimerEvent,
  blitzActive,
  startBlitzClock,
  blitzDeadlineAt,
  advanceBlitzClock,
  GAME_ID_RE,
  REPLAY_TTL_MS,
  newReplayId,
  replayCopy,
  hasClientDealtGame,
} from './room-logic.js';

const GLOBAL_HISCORES_DO_NAME = '__GLOBAL_HISCORES__';
const GLOBAL_PUSH_DIR_DO_NAME = '__PUSH_DIRECTORY__';
const ROOM_ROUTE_RE = new RegExp(`^/room/(${ROOM_ID_PATTERN})/(ws|state|move|push-sub|ping|invite|(?:game|share)/[A-Za-z0-9_-]{1,64})$`);
const REPLAY_ROUTE_RE = /^\/replay\/([A-Za-z0-9_-]{22})$/;
const MAX_MOVE_BODY_BYTES = 64 * 1024;
const MIGRATED_MESSAGE = 'This room moved to the new Scrabble. Reload the page to keep playing.';
const MAX_PUSH_SUB_BODY_BYTES = 4 * 1024;
const MAX_WS_MESSAGE_BYTES = 16 * 1024;
const MAX_SOCKETS_PER_SEAT = 6;
const DEFAULT_PLAYER_NAMES = new Set(['P1', 'P2', 'Player 1', 'Player 2']);
const ROOM_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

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
  let text = '';
  try {
    if (request.body?.getReader) {
      const reader = request.body.getReader();
      const chunks = [];
      let total = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          try { await reader.cancel(); } catch { /* ignore */ }
          return { ok: false, status: 413, error: 'Payload too large' };
        }
        chunks.push(value);
      }
      const combined = new Uint8Array(total);
      let offset = 0;
      for (const c of chunks) {
        combined.set(c, offset);
        offset += c.byteLength;
      }
      text = textDecoder.decode(combined);
    } else {
      text = await request.text();
      if (textEncoder.encode(text).byteLength > maxBytes) {
        return { ok: false, status: 413, error: 'Payload too large' };
      }
    }
  } catch {
    return { ok: false, status: 400, error: 'Invalid body' };
  }
  try {
    return { ok: true, data: JSON.parse(text) };
  } catch {
    return { ok: false, status: 400, error: 'Invalid JSON' };
  }
}

function withCors(doRes, cors) {
  const merged = new Headers(doRes.headers);
  for (const [k, v] of Object.entries(cors)) merged.set(k, v);
  return new Response(doRes.body, { status: doRes.status, headers: merged });
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin') || '';
    const cors = corsHeaders(origin, env.ALLOWED_ORIGINS);
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: cors });
    }

    // Block cross-site simple-request CSRF on all state-changing POST endpoints
    if (request.method === 'POST') {
      if (origin && !isAllowedOrigin(origin, env.ALLOWED_ORIGINS)) {
        return jsonResponse({ error: 'Origin not allowed' }, 403, cors);
      }
      const ct = (request.headers.get('Content-Type') || '').split(';')[0].trim().toLowerCase();
      if (ct !== 'application/json') {
        return jsonResponse({ error: 'Content-Type must be application/json' }, 415, cors);
      }
    }

    const url = new URL(request.url);
    if (url.pathname === '/health') {
      return jsonResponse({ ok: true, vapidPublicKey: env.VAPID_PUBLIC_KEY }, 200, cors);
    }

    if (url.pathname === '/hiscores' && request.method === 'GET') {
      const stub = env.SCRABBLE_ROOMS.get(env.SCRABBLE_ROOMS.idFromName(GLOBAL_HISCORES_DO_NAME));
      return withCors(await stub.fetch(new Request('https://internal/__hiscores', { method: 'GET' })), cors);
    }

    // Public push directory routes. Pings are NOT public: they go through a room (see /invite).
    if (
      (url.pathname === '/push/players' && request.method === 'GET') ||
      (url.pathname === '/push/register' && request.method === 'POST')
    ) {
      const stub = env.SCRABBLE_ROOMS.get(env.SCRABBLE_ROOMS.idFromName(GLOBAL_PUSH_DIR_DO_NAME));
      return withCors(await stub.fetch(request), cors);
    }

    // Shared replays: one Durable Object per replay, keyed by a random id that is not the room code
    const replayMatch = url.pathname.match(REPLAY_ROUTE_RE);
    if (replayMatch && request.method === 'GET') {
      const stub = env.SCRABBLE_ROOMS.get(env.SCRABBLE_ROOMS.idFromName(`replay:${replayMatch[1]}`));
      return withCors(await stub.fetch(new Request('https://internal/__replay', { method: 'GET' })), cors);
    }

    // Routes: /room/:roomId/{ws,state,move,push-sub,ping,invite,game/:gameId,share/:gameId}
    const match = url.pathname.match(ROOM_ROUTE_RE);
    if (!match) {
      return jsonResponse({ error: 'Not found' }, 404, cors);
    }

    const [, roomId, action] = match;
    if (action === 'ws' && !isAllowedOrigin(origin, env.ALLOWED_ORIGINS)) {
      return jsonResponse({ error: 'Origin not allowed' }, 403, cors);
    }
    const stub = env.SCRABBLE_ROOMS.get(env.SCRABBLE_ROOMS.idFromName(roomId.toUpperCase()));

    const doRes = await stub.fetch(request);
    if (action === 'ws' && doRes.status === 101) {
      return doRes;
    }
    return withCors(doRes, cors);
  },
};

export class ScrabbleRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx = ctx;
    this.env = env;
    this.singletonMarked = false;
    this.migrated = false;
    this._pendingShares = new Map();
    this._dirLock = Promise.resolve();

    // Reply to client keepalive pings at the edge without waking this hibernated Durable Object
    if (typeof WebSocketRequestResponsePair !== 'undefined') {
      this.ctx.setWebSocketAutoResponse(
        new WebSocketRequestResponsePair('{"type":"PING"}', '{"type":"PONG"}')
      );
    }
  }

  // Length of an "hour" for move timers. DEV_HOUR_MS shortens it for local end-to-end tests only
  // (wrangler dev --var DEV_HOUR_MS:2000); production never sets it.
  _hourMs() {
    const dev = Number(this.env.DEV_HOUR_MS);
    return Number.isFinite(dev) && dev > 0 ? dev : HOUR_MS;
  }

  async _turnDeadline(state = undefined) {
    const [gameState, clock] = await Promise.all([
      state === undefined ? this.ctx.storage.get('gameState') : state,
      this.ctx.storage.get('turnClock'),
    ]);
    return turnDeadline(gameState, clock, this._hourMs());
  }

  async _deadlineAt(state = undefined) {
    return (await this._turnDeadline(state))?.deadlineAt ?? null;
  }

  async _blitzDeadline(state = undefined) {
    const [gameState, blitzClock] = await Promise.all([
      state === undefined ? this.ctx.storage.get('gameState') : state,
      this.ctx.storage.get('blitzClock'),
    ]);
    return blitzDeadlineAt(gameState, blitzClock);
  }

  _formatBlitzClock(state, blitzClock, now = Date.now()) {
    if (!blitzActive(state) || !blitzClock || blitzClock.gameId !== state.gameId || blitzClock.seq !== state.seq) {
      return null;
    }
    return {
      clocksMs: state.clocksMs.slice(0, 2),
      startedAt: blitzClock.startedAt,
      turn: state.turn,
      serverNow: now,
    };
  }

  _roomPreview(state) {
    if (!state) return null;
    return {
      gameId: state.gameId,
      roomId: state.roomId,
      seq: state.seq,
      mode: state.mode,
      lexicon: lexiconOf(state),
      turnLimitHours: state.turnLimitHours || 0,
      blitzMinutes: state.blitzMinutes || 0,
      guestJoined: Boolean(state.guestJoined),
      status: state.status,
      hostName: state.players?.[0]?.name || 'P1',
    };
  }

  async _verifySeat(seatIndex, token, seatHashes) {
    if (!seatHashes || !seatHashes[seatIndex]) return true; // legacy or unbound seat
    return verifySeatToken(token, seatHashes[seatIndex]);
  }

  // One alarm serves the move timer (reminder, forfeit), blitz clock flag, and room expiry: always the earliest due
  async _scheduleAlarm() {
    const [deadline, blitzAt, expiresAt] = await Promise.all([
      this._turnDeadline(),
      this._blitzDeadline(),
      this.ctx.storage.get('expiresAt'),
    ]);
    const at = nextAlarmAt(deadline, Number.isFinite(expiresAt) ? expiresAt : Date.now() + ROOM_TTL_MS, blitzAt);
    await this.ctx.storage.setAlarm(at);
  }

  async _touchTtl() {
    await this.ctx.storage.put('expiresAt', Date.now() + ROOM_TTL_MS);
    await this._scheduleAlarm();
  }

  // Global singletons (high scores, push directory) must never be evicted: mark them, and cancel any
  // alarm that could have been scheduled on them before room ids were restricted.
  async _markSingleton() {
    if (this.singletonMarked) return;
    this.singletonMarked = true;
    if (!(await this.ctx.storage.get('singleton'))) {
      await this.ctx.storage.put('singleton', true);
    }
    await this.ctx.storage.deleteAlarm();
  }

  async alarm() {
    if (await this.ctx.storage.get('singleton')) return;
    const now = Date.now();
    const migratedAt = await this.ctx.storage.get('migratedAt');
    if (migratedAt) {
      // Moved to the new worker: no timers or notifications here, just delete the copy once it is old
      if (now >= migratedAt + ROOM_TTL_MS) await this.ctx.storage.deleteAll();
      else await this.ctx.storage.setAlarm(migratedAt + ROOM_TTL_MS);
      return;
    }
    const [state, blitzClock] = await Promise.all([
      this.ctx.storage.get('gameState'),
      this.ctx.storage.get('blitzClock'),
    ]);
    const deadline = await this._turnDeadline(state ?? null);
    let event = dueTimerEvent(deadline, now);
    const blitzAt = blitzDeadlineAt(state ?? null, blitzClock);
    if (!event && Number.isFinite(blitzAt) && now >= blitzAt) {
      event = 'blitz_timeout';
    }
    if (event === 'timeout' || event === 'blitz_timeout') {
      const toFlag = event === 'blitz_timeout' && Array.isArray(state?.clocksMs)
        ? { ...state, clocksMs: state.clocksMs.map((ms, i) => (i === state.turn ? 0 : ms)) }
        : state;
      await this._applyTimeout(toFlag);
    } else if (event === 'remind') {
      const clock = await this.ctx.storage.get('turnClock');
      await this.ctx.storage.put('turnClock', { ...clock, reminded: true });
      const opponent = state.players[1 - state.turn]?.name || 'your opponent';
      const targetName = state.players[state.turn]?.name || '';
      const reminderBody = state.pendingEndGame
        ? `${REMINDER_LEAD_HOURS} hours left to accept or challenge the final move`
        : `${REMINDER_LEAD_HOURS} hours left before you forfeit`;
      await this._notifyOpponentIfAbsent(state.roomId, state.turn, {
        title: `Your move vs ${opponent}`,
        body: reminderBody,
      }, 'turn', targetName);
    }

    // Old rooms (before move timers) have no expiresAt: their only alarm was expiry
    const expiresAt = await this.ctx.storage.get('expiresAt');
    if (!event && (!Number.isFinite(expiresAt) || now >= expiresAt)) {
      // Only evict abandoned rooms with no active sockets
      if (this.ctx.getWebSockets().length > 0) {
        await this._touchTtl();
        return;
      }
      await this.ctx.storage.deleteAll();
      return;
    }
    await this._scheduleAlarm();
  }

  // The player to move ran out of time: they forfeit (unless only pendingEndGame acceptance remained).
  async _applyTimeout(state) {
    const loser = state.turn;
    const res = applyTimeout(state, loser);
    if (!res.ok) {
      await this.ctx.storage.delete('turnClock');
      return;
    }
    const roomId = state.roomId;
    const isForfeit = res.state.endSummary?.reason === 'timeout';
    await this._commitState(roomId, res.state, null, null, { recordHiscores: !isForfeit });
    const [loserName, winnerName] = [state.players[loser].name, state.players[1 - loser].name];
    if (isForfeit) {
      await this._notifyOpponentIfAbsent(roomId, 1 - loser, {
        title: `You win vs ${loserName}`,
        body: `${loserName} ran out of time`,
      }, 'update', winnerName);
      await this._notifyOpponentIfAbsent(roomId, loser, {
        title: `Time's up vs ${winnerName}`,
        body: 'You ran out of time and forfeited the game',
      }, 'update', loserName);
    } else {
      const [s0, s1] = res.state.endSummary?.finalScores || [res.state.players[0].score, res.state.players[1].score];
      await this._notifyOpponentIfAbsent(roomId, 1 - loser, {
        title: `Game over vs ${loserName}`,
        body: `Final score ${s0}–${s1}`,
      }, 'update', winnerName);
      await this._notifyOpponentIfAbsent(roomId, loser, {
        title: `Game over vs ${winnerName}`,
        body: `Final score ${s0}–${s1}`,
      }, 'update', loserName);
    }
  }

  _getPresenceMap(excludeWs = null) {
    const map = { 0: 'offline', 1: 'offline' };
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === excludeWs) continue;
      if (typeof ws.readyState === 'number' && ws.readyState !== WebSocket.READY_STATE_OPEN) continue;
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

  _broadcastPresence(excludeWs = null) {
    this._broadcast({ type: 'ROOM_PRESENCE', presence: this._getPresenceMap(excludeWs) }, excludeWs);
  }

  _sendPush(subscription, payload) {
    return sendWebPush({
      subscription,
      payload,
      vapidPublicKey: this.env.VAPID_PUBLIC_KEY,
      vapidPrivateJwk: this.env.VAPID_PRIVATE_JWK,
      vapidSubject: this.env.VAPID_SUBJECT || 'mailto:z@chdenton.com',
    });
  }

  async _notifyOpponentIfAbsent(roomId, opponentIndex, notifyInfo, kind = 'turn', fallbackName = '') {
    const presence = this._getPresenceMap();
    if (presence[opponentIndex] === 'present') {
      return { pushed: false, reason: 'opponent_present' };
    }

    const payload = buildNotificationPayload(roomId, notifyInfo, kind);
    const sub = await this.ctx.storage.get(`sub:${opponentIndex}`);
    if (!sub) {
      // Fall back to the global push directory if the player enabled notifications from the lobby
      if (fallbackName && !DEFAULT_PLAYER_NAMES.has(fallbackName)) {
        try {
          const res = await this._directoryStub().fetch(
            new Request('https://internal/__push/deliver', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ toName: fallbackName, payload }),
            })
          );
          const data = await res.json().catch(() => null);
          return data || { pushed: res.ok, status: res.status };
        } catch {
          return { pushed: false, reason: 'directory_error' };
        }
      }
      return { pushed: false, reason: 'no_subscription' };
    }
    if (!isValidPushSubscription(sub)) {
      await this.ctx.storage.delete(`sub:${opponentIndex}`);
      return { pushed: false, reason: 'invalid_subscription' };
    }
    if (!this.env.VAPID_PRIVATE_JWK || !this.env.VAPID_PUBLIC_KEY) {
      return { pushed: false, reason: 'vapid_unconfigured' };
    }

    try {
      const result = await this._sendPush(sub, payload);
      if (result.expired) {
        const latest = await this.ctx.storage.get(`sub:${opponentIndex}`);
        if (latest?.endpoint === sub.endpoint) {
          await this.ctx.storage.delete(`sub:${opponentIndex}`);
        }
      }
      return { pushed: result.ok, status: result.status };
    } catch (err) {
      return { pushed: false, error: err?.message || 'push_failed' };
    }
  }

  // Store a verified state, update series/hiscores, broadcast it, and push the opponent if away.
  // byPlayer null: a server-made change (move timer), broadcast to both players.
  async _commitState(roomId, nextState, byPlayer, notify, { recordHiscores, steps = null, delta = null, excludeWs = null, actionSig = null, seatHashes = undefined }) {
    const now = Date.now();
    const clock = startTurnClock(nextState, now);
    const blitzClock = startBlitzClock(nextState, now);
    const expiresAt = now + ROOM_TTL_MS;
    const statesToProcess = Array.isArray(steps) && steps.length > 0 ? steps : [nextState];

    const [storedSeries, storedSeatHashes] = await Promise.all([
      this.ctx.storage.get('roomSeries'),
      seatHashes === undefined ? this.ctx.storage.get('seatHashes') : seatHashes,
    ]);
    const activeSeatHashes = seatHashes !== undefined ? seatHashes : storedSeatHashes;
    const redactedRoom = Boolean(activeSeatHashes && (activeSeatHashes[0] || activeSeatHashes[1]));
    let series = storedSeries;
    let seriesChanged = false;
    const hiscoreEvents = [];

    for (const st of statesToProcess) {
      if (st.status === 'finished') await this._archiveGame(st);
      const upd = updateRoomSeries(series, st);
      series = upd.series;
      if (upd.changed) seriesChanged = true;
      if (recordHiscores) {
        const ev = extractHiscoreEvent(st);
        if (ev) hiscoreEvents.push(ev);
      }
    }

    const batch = { gameState: nextState, expiresAt, lastActionSig: actionSig };
    if (clock) batch.turnClock = clock;
    if (blitzClock) batch.blitzClock = blitzClock;
    if (seriesChanged) batch.roomSeries = series;
    if (seatHashes !== undefined) batch.seatHashes = seatHashes;
    await this.ctx.storage.put(batch);
    if (!clock) await this.ctx.storage.delete('turnClock');
    if (!blitzClock) await this.ctx.storage.delete('blitzClock');

    const publicSeries = formatPublicRoomSeries(series);
    const deadline = turnDeadline(nextState, clock, this._hourMs());
    const deadlineAt = deadline?.deadlineAt ?? null;
    const blitzAt = blitzDeadlineAt(nextState, blitzClock);
    const publicBlitzClock = this._formatBlitzClock(nextState, blitzClock, now);
    const alarmAt = nextAlarmAt(deadline, expiresAt, blitzAt);
    await this.ctx.storage.setAlarm(alarmAt);

    // Broadcast per-seat redacted STATE_SYNC for v56+ secure rooms (never leaking bag or opponent rack!),
    // or compact ACTION_SYNC deltas for legacy unredacted v2 rooms.
    const canSendDelta = Boolean(
      !redactedRoom &&
      delta &&
      Array.isArray(delta.actions) &&
      delta.actions.length > 0 &&
      delta.actions.every((a) => a.type !== 'NEW_GAME' && a.type !== 'CHALLENGE')
    );
    const cleanDeltaActions = canSendDelta ? sanitizeActionsForBroadcast(delta.actions) : null;
    const deltaRaw = cleanDeltaActions && cleanDeltaActions.length === delta.actions.length
      ? JSON.stringify({
          type: 'ACTION_SYNC',
          baseGameId: delta.baseGameId,
          baseSeq: delta.baseSeq,
          actions: cleanDeltaActions,
          finalGameId: nextState.gameId,
          finalSeq: nextState.seq,
          byPlayer,
          series: publicSeries,
          deadlineAt,
          blitzClock: publicBlitzClock,
        })
      : null;
    let fullRaw = null;
    const viewRawBySeat = [null, null];
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === excludeWs) continue;
      const att = ws.deserializeAttachment() || {};
      const seat = att.playerIndex === 1 ? 1 : 0;
      let payload;
      if (redactedRoom || Number(att.proto) >= 3) {
        if (seat === 1 && nextState.guestJoined === false && !activeSeatHashes?.[1]) {
          payload = JSON.stringify({
            type: 'STATE_SYNC',
            roomPreview: this._roomPreview(nextState),
            series: publicSeries,
            deadlineAt,
            blitzClock: publicBlitzClock,
          });
        } else {
          payload = viewRawBySeat[seat] || (viewRawBySeat[seat] = JSON.stringify({
            type: 'STATE_SYNC',
            playerView: serializeForPlayer(nextState, seat),
            series: publicSeries,
            deadlineAt,
            blitzClock: publicBlitzClock,
          }));
        }
      } else {
        payload = deltaRaw && Number(att.proto) >= 2
          ? deltaRaw
          : (fullRaw || (fullRaw = JSON.stringify({ type: 'STATE_SYNC', gameState: nextState, series: publicSeries, deadlineAt, blitzClock: publicBlitzClock })));
      }
      try {
        ws.send(payload);
      } catch {
        // Ignore dead socket; webSocketClose cleans up
      }
    }

    if (hiscoreEvents.length > 0) {
      const globalStub = this.env.SCRABBLE_ROOMS.get(this.env.SCRABBLE_ROOMS.idFromName(GLOBAL_HISCORES_DO_NAME));
      this.ctx.waitUntil(
        (async () => {
          for (const ev of hiscoreEvents) {
            await globalStub
              .fetch(
                new Request('https://internal/__hiscores/record', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify(ev),
                })
              )
              .catch(() => {});
          }
        })()
      );
    }

    const serverNotify = notify && byPlayer !== null
      ? buildServerMoveNotify(nextState, byPlayer, delta?.actions)
      : null;
    const push = { pushed: false, reason: serverNotify ? 'queued' : 'no_notify' };
    if (serverNotify) {
      const opponentIdx = 1 - byPlayer;
      const opponentName = nextState.guestJoined !== false ? (nextState.players?.[opponentIdx]?.name || '') : '';
      const theirTurn = nextState.status === 'playing' && nextState.turn === opponentIdx;
      this.ctx.waitUntil(
        this._notifyOpponentIfAbsent(roomId, opponentIdx, serverNotify, theirTurn ? 'turn' : 'update', opponentName).catch(() => {})
      );
    }
    return { publicSeries, push, deadlineAt, blitzClock: publicBlitzClock };
  }

  // Shared move verification & commit used by both HTTP POST /move and WebSocket MOVE frames
  async _processMove(roomId, byPlayer, body, { excludeWs = null, compact = false, seatToken = '', proto = 2 } = {}) {
    if (byPlayer !== 0 && byPlayer !== 1) {
      return { status: 400, data: { error: 'Invalid byPlayer' } };
    }
    const { baseGameId = null, baseSeq = 0, finalGameId = null, finalSeq = null, actions } = body || {};
    const hasServerDeal = Array.isArray(actions) && actions.some((a) => a?.type === 'NEW_GAME' && a.serverDeal === true);
    if (
      (baseGameId !== null && typeof baseGameId !== 'string') ||
      !Number.isSafeInteger(baseSeq) ||
      (!hasServerDeal && (typeof finalGameId !== 'string' || !Number.isSafeInteger(finalSeq))) ||
      !Array.isArray(actions) ||
      actions.length === 0 ||
      actions.length > MAX_ACTIONS_PER_SYNC
    ) {
      return { status: 400, data: { error: 'Invalid move request' } };
    }
    // Only the server deals: a client-built bag would let its sender see or stack every draw
    if (hasClientDealtGame(actions)) {
      return { status: 400, data: { error: 'New games must be dealt by the server' } };
    }

    const presentedToken = typeof seatToken === 'string' && seatToken
      ? seatToken
      : (typeof body?.seatToken === 'string' ? body.seatToken : '');

    // Preload dictionaries BEFORE the authoritative read+verify+write so DecompressionStream
    // cannot open a TOCTOU window between checking `baseMatches` and committing `gameState`.
    const peek = (await this.ctx.storage.get('gameState')) || null;
    const lexicons = [];
    let curMode = peek?.mode || null;
    let curLex = peek ? lexiconOf(peek) : null;
    for (const a of actions) {
      if (a?.type === 'NEW_GAME') {
        curMode = a.serverDeal ? (a.mode || 'auto') : (a.state?.mode || 'auto');
        curLex = a.serverDeal ? lexiconOf({ lexicon: a.lexicon }) : lexiconOf(a.state);
      } else if (a?.type === 'CHALLENGE' || (a?.type === 'PLAY' && curMode !== 'challenge')) {
        if (curLex) lexicons.push(curLex);
      }
    }
    if (lexicons.length > 0) {
      try {
        await loadDictionaries(lexicons);
      } catch {
        return { status: 503, data: { error: 'Dictionary unavailable' } };
      }
    }

    // Precompute deterministic action signature before authoritative read+verify+write
    const actionSig = await sha256Hex(JSON.stringify({ byPlayer, baseGameId, baseSeq, actions }));

    // Re-read authoritative state after async dictionary load (no non-storage awaits until write)
    const [current, lastActionSig, storedSeatHashes, currentBlitzClock] = await Promise.all([
      this.ctx.storage.get('gameState'),
      this.ctx.storage.get('lastActionSig'),
      this.ctx.storage.get('seatHashes'),
      this.ctx.storage.get('blitzClock'),
    ]).then(([g, s, sh, bc]) => [g || null, s || null, sh || null, bc || null]);

    // Enforce per-seat cryptographic token whenever the seat is bound
    if (storedSeatHashes?.[byPlayer]) {
      if (!(await verifySeatToken(presentedToken, storedSeatHashes[byPlayer]))) {
        return { status: 403, data: { error: 'Unauthorized seat' } };
      }
    }

    const redacted = Boolean(storedSeatHashes && (storedSeatHashes[0] || storedSeatHashes[1])) || proto >= 3 || hasServerDeal;
    const statePayload = (st) => {
      if (!st) return { gameState: null, playerView: null };
      if (redacted) {
        if (byPlayer === 1 && st.guestJoined === false && !storedSeatHashes?.[1]) {
          return { roomPreview: this._roomPreview(st) };
        }
        return { playerView: serializeForPlayer(st, byPlayer) };
      }
      return { gameState: st };
    };
    const conflict = (reason, extra = {}) => ({
      status: 409,
      data: { ok: false, stale: true, reason, ...statePayload(current), presence: this._getPresenceMap(), ...extra },
    });

    // Idempotent retry: only treat as duplicate when the exact same action batch produced `current`
    if (current && lastActionSig && lastActionSig === actionSig && (hasServerDeal || (current.gameId === finalGameId && current.seq === finalSeq))) {
      const [roomSeries, deadlineAt] = await Promise.all([
        this.ctx.storage.get('roomSeries'),
        this._deadlineAt(current),
      ]);
      const data = {
        ok: true,
        duplicate: true,
        gameId: current.gameId,
        seq: current.seq,
        series: formatPublicRoomSeries(roomSeries),
        presence: this._getPresenceMap(),
        deadlineAt,
        blitzClock: this._formatBlitzClock(current, currentBlitzClock),
      };
      if (!compact || redacted) Object.assign(data, statePayload(current));
      return { status: 200, data };
    }
    const baseMatches =
      baseGameId === null ? !current : Boolean(current && current.gameId === baseGameId && current.seq === baseSeq);
    if (!baseMatches) return conflict('base_mismatch');

    // Enforce Blitz clock before applying a move on an active blitz game
    const now = Date.now();
    let workingCurrent = current;
    const isGameplayAction = actions.some((a) => ['PLAY', 'SWAP', 'PASS', 'CHALLENGE', 'ACCEPT_END'].includes(a?.type));
    if (workingCurrent && isGameplayAction && blitzActive(workingCurrent)) {
      const adv = advanceBlitzClock(workingCurrent, currentBlitzClock, now);
      if (adv.expired) {
        const flagged = { ...workingCurrent, clocksMs: adv.clocksMs };
        await this._applyTimeout(flagged);
        const latest = await this.ctx.storage.get('gameState');
        return {
          status: 409,
          data: { ok: false, stale: true, reason: 'timeout', ...statePayload(latest), presence: this._getPresenceMap() },
        };
      }
      workingCurrent = { ...workingCurrent, clocksMs: adv.clocksMs };
    }

    // Resolve server-side CSPRNG bag dealing for v56+ NEW_GAME actions
    const resolvedActions = actions.map((a) => {
      if (a?.type !== 'NEW_GAME' || !a.serverDeal) return a;
      const isRematch = Boolean(workingCurrent);
      const prevFirst = workingCurrent?.history?.[0]?.playerIndex ?? 0;
      const dealt = createGame({
        roomId: roomId.toUpperCase(),
        hostName: isRematch ? workingCurrent.players[0].name : cleanName(a.hostName, 'P1'),
        guestName: isRematch ? workingCurrent.players[1].name : 'P2',
        mode: isRematch ? workingCurrent.mode : (a.mode === 'challenge' ? 'challenge' : 'auto'),
        lexicon: isRematch ? lexiconOf(workingCurrent) : lexiconOf({ lexicon: a.lexicon }),
        turnLimitHours: isRematch ? (workingCurrent.turnLimitHours || 0) : (a.turnLimitHours || 0),
        blitzMinutes: isRematch ? (workingCurrent.blitzMinutes || 0) : (a.blitzMinutes || 0),
        startingPlayer: isRematch ? (1 - prevFirst) : null,
      });
      dealt.guestJoined = isRematch ? Boolean(workingCurrent.guestJoined) : false;
      return {
        type: 'NEW_GAME',
        state: dealt,
        ...(isRematch ? { prevGameId: a.prevGameId } : {}),
      };
    });

    const res = applyActions(workingCurrent, resolvedActions, { dictionaries: loadedDictionary, roomId, byPlayer });
    if (!res.ok) return conflict('rejected', { error: res.error, index: res.index });
    if (!hasServerDeal && (res.state.gameId !== finalGameId || res.state.seq !== finalSeq)) {
      return conflict('result_mismatch');
    }

    // Bind seat auth tokens on room creation (seat 0) and first join (seat 1)
    let nextSeatHashes = undefined;
    let issuedSeatToken = null;
    const isInitialCreate = !current && resolvedActions[0]?.type === 'NEW_GAME';
    const isFirstJoin = Boolean(current && current.guestJoined === false && resolvedActions.some((a) => a?.type === 'JOIN'));
    if (isInitialCreate && (SEAT_TOKEN_RE.test(presentedToken) || hasServerDeal)) {
      const tok = SEAT_TOKEN_RE.test(presentedToken) ? presentedToken : generateSeatToken();
      nextSeatHashes = { 0: await sha256Hex(tok), 1: null };
      if (!SEAT_TOKEN_RE.test(presentedToken)) issuedSeatToken = tok;
    } else if (isFirstJoin && storedSeatHashes && !storedSeatHashes[1]) {
      const tok = SEAT_TOKEN_RE.test(presentedToken) ? presentedToken : generateSeatToken();
      nextSeatHashes = { 0: storedSeatHashes[0], 1: await sha256Hex(tok) };
      if (!SEAT_TOKEN_RE.test(presentedToken)) issuedSeatToken = tok;
    }

    const { publicSeries, push, deadlineAt, blitzClock: publicBlitzClock } = await this._commitState(roomId, res.state, byPlayer, body.notify, {
      recordHiscores: true,
      steps: res.steps,
      delta: { baseGameId, baseSeq, actions: resolvedActions },
      excludeWs,
      actionSig,
      ...(nextSeatHashes !== undefined ? { seatHashes: nextSeatHashes } : {}),
    });
    const isNowRedacted = redacted || Boolean(nextSeatHashes);
    const data = {
      ok: true,
      gameId: res.state.gameId,
      seq: res.state.seq,
      series: publicSeries,
      presence: this._getPresenceMap(),
      push,
      deadlineAt,
      blitzClock: publicBlitzClock,
      ...(issuedSeatToken ? { seatToken: issuedSeatToken } : {}),
    };
    if (isNowRedacted) {
      data.playerView = serializeForPlayer(res.state, byPlayer);
    } else if (!compact) {
      data.gameState = res.state;
    }
    return { status: 200, data };
  }

  // Keep finished games (last 20) for replays; deleted with the room when it expires. Shared replay
  // copies live in their own objects (see share/) and expire on their own.
  async _archiveGame(state) {
    const { ids, evict } = nextArchiveIndex(await this.ctx.storage.get('archiveIds'), state.gameId);
    await this.ctx.storage.put(`archive:${state.gameId}`, state);
    await this.ctx.storage.put('archiveIds', ids);
    if (evict.length) await this.ctx.storage.delete(evict.flatMap((id) => [`archive:${id}`, `replayId:${id}`]));
  }

  async _finishedGame(gameId) {
    if (!GAME_ID_RE.test(gameId)) return null;
    const archived = await this.ctx.storage.get(`archive:${gameId}`);
    if (archived) return archived;
    // Rooms that finished a game before archiving existed still hold it as the current state
    const current = await this.ctx.storage.get('gameState');
    return current?.gameId === gameId && current.status === 'finished' ? current : null;
  }

  _directoryStub() {
    return this.env.SCRABBLE_ROOMS.get(this.env.SCRABBLE_ROOMS.idFromName(GLOBAL_PUSH_DIR_DO_NAME));
  }

  // Load push directory from per-player keys (migrating legacy monolithic `pushDirectory` once).
  async _loadDirectory() {
    const legacy = await this.ctx.storage.get('pushDirectory');
    if (legacy?.players && typeof legacy.players === 'object') {
      const entries = Object.entries(legacy.players).filter(([k]) => safePlayerKey(k));
      if (entries.length) {
        const batch = {};
        for (const [k, v] of entries) batch[`push:${k}`] = v;
        await this.ctx.storage.put(batch);
      }
      await this.ctx.storage.delete('pushDirectory');
    }
    const map = await this.ctx.storage.list({ prefix: 'push:' });
    const players = {};
    for (const [storageKey, rec] of map.entries()) {
      const k = storageKey.slice(5);
      if (safePlayerKey(k)) players[k] = rec;
    }
    return { players };
  }

  async _handleDirectory(request, url) {
    await this._markSingleton();

    if (url.pathname === '/push/players' && request.method === 'GET') {
      const dir = await this._loadDirectory();
      return jsonResponse({ players: listPushPlayers(dir) }, 200);
    }

    if (url.pathname === '/push/register' && request.method === 'POST') {
      const parsed = await readJsonBounded(request, MAX_PUSH_SUB_BODY_BYTES);
      if (!parsed.ok) return jsonResponse({ error: parsed.error }, parsed.status);
      const body = parsed.data || {};

      if (body.subscription !== null && !(await isCryptographicallyValidPushSubscription(body.subscription))) {
        return jsonResponse({ error: 'Invalid or disallowed PushSubscription' }, 400);
      }

      // Serialize directory read-modify-write so async SHA-256 hashing cannot interleave concurrent mutations
      const runSerialized = (fn) => {
        const next = this._dirLock.then(fn, fn);
        this._dirLock = next.catch(() => {});
        return next;
      };

      return runSerialized(async () => {
        if (body.subscription === null) {
          const current = await this._loadDirectory();
          const res = await unregisterPushPlayer(current, {
            name: body.name,
            ownerKey: body.ownerKey,
            endpoint: body.endpoint,
          });
          if (!res.ok) return jsonResponse({ ok: false, reason: res.reason }, 403);
          if (res.changed && res.key) await this.ctx.storage.delete(`push:${res.key}`);
          return jsonResponse({ ok: true, subscribed: false }, 200);
        }
        const cleanSub = {
          endpoint: body.subscription.endpoint,
          keys: {
            p256dh: body.subscription.keys.p256dh,
            auth: body.subscription.keys.auth,
          },
        };
        const current = await this._loadDirectory();
        const res = await registerPushPlayer(current, {
          name: body.name,
          subscription: cleanSub,
          ownerKey: body.ownerKey,
        });
        if (!res.ok) {
          const status = res.reason === 'name_taken' ? 409 : res.reason === 'directory_full' ? 507 : 400;
          return jsonResponse({ ok: false, reason: res.reason }, status);
        }
        // Write only this player's key (and remove any stale key evicted by registerPushPlayer)
        const prevKeys = Object.keys(current.players);
        for (const k of prevKeys) {
          if (!Object.prototype.hasOwnProperty.call(res.dir.players, k)) {
            await this.ctx.storage.delete(`push:${k}`);
          }
        }
        await this.ctx.storage.put(`push:${res.key}`, res.dir.players[res.key]);
        return jsonResponse({ ok: true, subscribed: true, ownerKey: res.ownerKey }, 200);
      });
    }

    // Internal only (the top-level router never forwards /__ paths): called by a room DO, which
    // supplies the sender name from its own stored game state.
    if (url.pathname === '/__push/ping' && request.method === 'POST') {
      const parsed = await readJsonBounded(request, 2048);
      if (!parsed.ok) return jsonResponse({ error: parsed.error }, parsed.status);
      const { toName, fromName, roomId, kind } = parsed.data || {};
      if (typeof roomId !== 'string' || !ROOM_ID_RE.test(roomId)) {
        return jsonResponse({ error: 'Invalid roomId' }, 400);
      }
      const targetKey = safePlayerKey(toName);
      if (!targetKey) return jsonResponse({ error: 'Invalid target player' }, 400);

      // Ensure any legacy monolithic directory is migrated before single-key lookup
      if (await this.ctx.storage.get('pushDirectory')) await this._loadDirectory();
      const storageKey = `push:${targetKey}`;
      const rec = await this.ctx.storage.get(storageKey);
      if (!rec || !isValidPushSubscription(rec.subscription)) {
        return jsonResponse({ ok: false, pushed: false, reason: 'not_subscribed' }, 404);
      }

      const now = Date.now();
      const rl = checkPingRateLimit(rec, now);
      if (!rl.allowed) {
        return jsonResponse(
          { ok: false, pushed: false, reason: rl.reason, retryAfterSec: rl.retryAfterSec },
          429
        );
      }
      if (!this.env.VAPID_PRIVATE_JWK || !this.env.VAPID_PUBLIC_KEY) {
        return jsonResponse({ ok: false, pushed: false, reason: 'vapid_unconfigured' }, 503);
      }

      // Persist rate limit BEFORE awaiting external push fetch to prevent concurrent bypass
      const sub = rec.subscription;
      await this.ctx.storage.put(storageKey, {
        ...rec,
        lastPingAt: now,
        pingTimestamps: [...rl.recent, now],
      });

      try {
        const result = await this._sendPush(sub, buildPingPayload({ fromName, roomId, kind: kind || 'invite' }));
        if (result.expired) {
          const latest = await this.ctx.storage.get(storageKey);
          if (latest?.subscription?.endpoint === sub.endpoint) {
            await this.ctx.storage.delete(storageKey);
          }
          return jsonResponse({ ok: false, pushed: false, reason: 'subscription_expired' }, 410);
        }
        return jsonResponse({ ok: result.ok, pushed: result.ok, status: result.status }, result.ok ? 200 : 502);
      } catch (err) {
        return jsonResponse({ ok: false, pushed: false, error: err?.message || 'push_failed' }, 502);
      }
    }

    // Internal only: deliver a turn/rematch/game-over notification to a player registered in the
    // global directory when the room itself doesn't have a per-room push subscription yet.
    if (url.pathname === '/__push/deliver' && request.method === 'POST') {
      const parsed = await readJsonBounded(request, 4096);
      if (!parsed.ok) return jsonResponse({ error: parsed.error }, parsed.status);
      const { toName, payload } = parsed.data || {};
      const targetKey = safePlayerKey(toName);
      if (!targetKey || !payload || typeof payload !== 'object') {
        return jsonResponse({ pushed: false, reason: 'invalid_request' }, 400);
      }
      if (await this.ctx.storage.get('pushDirectory')) await this._loadDirectory();
      const storageKey = `push:${targetKey}`;
      const rec = await this.ctx.storage.get(storageKey);
      if (!rec || !isValidPushSubscription(rec.subscription)) {
        return jsonResponse({ pushed: false, reason: 'not_subscribed' }, 404);
      }
      if (!this.env.VAPID_PRIVATE_JWK || !this.env.VAPID_PUBLIC_KEY) {
        return jsonResponse({ pushed: false, reason: 'vapid_unconfigured' }, 503);
      }
      const now = Date.now();
      const rl = checkDeliverRateLimit(rec, now);
      if (!rl.allowed) {
        return jsonResponse({ pushed: false, reason: rl.reason, retryAfterSec: rl.retryAfterSec }, 429);
      }
      await this.ctx.storage.put(storageKey, {
        ...rec,
        deliverTimestamps: [...rl.recent, now],
      });
      const sub = rec.subscription;
      try {
        const result = await this._sendPush(sub, payload);
        if (result.expired) {
          const latest = await this.ctx.storage.get(storageKey);
          if (latest?.subscription?.endpoint === sub.endpoint) {
            await this.ctx.storage.delete(storageKey);
          }
          return jsonResponse({ pushed: false, reason: 'subscription_expired' }, 410);
        }
        return jsonResponse({ pushed: result.ok, status: result.status }, result.ok ? 200 : 502);
      } catch (err) {
        return jsonResponse({ pushed: false, error: err?.message || 'push_failed' }, 502);
      }
    }

    return jsonResponse({ error: 'Not found' }, 404);
  }

  async _isMigrated() {
    if (this.migrated) return true;
    if (await this.ctx.storage.get('migratedAt')) this.migrated = true;
    return Boolean(this.migrated);
  }

  // Everything the new worker needs to carry this room over. With { freeze: true } the room becomes
  // read-only here (moves, timers and sockets stop) and its data is deleted after ROOM_TTL_MS.
  // Idempotent: a frozen room still exports, so the new worker can retry a failed import.
  async _exportRoom(request) {
    const parsed = await readJsonBounded(request, 1024);
    const freeze = Boolean(parsed.ok && parsed.data?.freeze);
    const stored = await this.ctx.storage.get([
      'gameState', 'seatHashes', 'roomSeries', 'turnClock', 'blitzClock', 'expiresAt', 'archiveIds', 'sub:0', 'sub:1',
    ]);
    const gameState = stored.get('gameState') || null;
    if (!gameState) return jsonResponse({ ok: true, exists: false }, 200);

    const archiveIds = Array.isArray(stored.get('archiveIds')) ? stored.get('archiveIds') : [];
    const archived = archiveIds.length
      ? await this.ctx.storage.get(archiveIds.flatMap((id) => [`archive:${id}`, `replayId:${id}`]))
      : new Map();
    const archives = [];
    const replayIds = {};
    for (const id of archiveIds) {
      const st = archived.get(`archive:${id}`);
      if (st) archives.push(st);
      const rid = archived.get(`replayId:${id}`);
      if (typeof rid === 'string') replayIds[id] = rid;
    }
    const subs = {};
    for (const i of [0, 1]) {
      const sub = stored.get(`sub:${i}`);
      if (sub) subs[i] = sub;
    }

    if (freeze && !(await this._isMigrated())) {
      const now = Date.now();
      await this.ctx.storage.put('migratedAt', now);
      this.migrated = true;
      await this.ctx.storage.setAlarm(now + ROOM_TTL_MS);
      for (const ws of this.ctx.getWebSockets()) {
        try {
          ws.close(4410, 'Room moved');
        } catch {
          // ignore
        }
      }
    }

    return jsonResponse({
      ok: true,
      exists: true,
      gameState,
      seatHashes: stored.get('seatHashes') || null,
      roomSeries: stored.get('roomSeries') || null,
      turnClock: stored.get('turnClock') || null,
      blitzClock: stored.get('blitzClock') || null,
      expiresAt: stored.get('expiresAt') ?? null,
      subs,
      archives,
      replayIds,
    }, 200);
  }

  async fetch(request) {
    const url = new URL(request.url);

    // Internal singleton routes for global ongoing scoreboard & high scores
    if (url.pathname === '/__hiscores' && request.method === 'GET') {
      await this._markSingleton();
      const board = await this.ctx.storage.get('globalHiscores');
      return jsonResponse(formatPublicHiscores(board), 200);
    }
    if (url.pathname === '/__hiscores/record' && request.method === 'POST') {
      await this._markSingleton();
      const parsed = await readJsonBounded(request, 8 * 1024);
      if (!parsed.ok) return jsonResponse({ error: parsed.error }, parsed.status);
      const current = await this.ctx.storage.get('globalHiscores');
      const { board, changed } = recordGlobalHiscores(current, parsed.data);
      if (changed) {
        await this.ctx.storage.put('globalHiscores', board);
      }
      return jsonResponse({ ok: true }, 200);
    }

    if (url.pathname.startsWith('/push/') || url.pathname === '/__push/ping' || url.pathname === '/__push/deliver') {
      return this._handleDirectory(request, url);
    }

    // Internal routes of a shared-replay object (reached only from the worker and from a room)
    if (url.pathname === '/__replay' && request.method === 'GET') {
      const replay = await this.ctx.storage.get('replay');
      return replay ? jsonResponse({ ok: true, gameState: replay }, 200)
        : jsonResponse({ ok: false, error: 'Replay not found' }, 404);
    }
    if (url.pathname === '/__replay/put' && request.method === 'POST') {
      const parsed = await readJsonBounded(request, MAX_MOVE_BODY_BYTES * 4);
      if (!parsed.ok) return jsonResponse({ error: parsed.error }, parsed.status);
      const expiresAt = Date.now() + REPLAY_TTL_MS;
      await this.ctx.storage.put({ replay: parsed.data, expiresAt });
      await this.ctx.storage.setAlarm(expiresAt);
      return jsonResponse({ ok: true }, 200);
    }

    // Migration to the zach-games worker. Internal routes: the public worker never forwards these paths,
    // so they are reachable only through a Durable Object binding (the new worker binds this class).
    if (url.pathname === '/__export' && request.method === 'POST') {
      return this._exportRoom(request);
    }
    if (url.pathname === '/__export/hiscores' && request.method === 'GET') {
      await this._markSingleton();
      return jsonResponse({ ok: true, board: (await this.ctx.storage.get('globalHiscores')) || null }, 200);
    }
    // The push signing key, for the new worker (it signs for the same subscriptions). Cloudflare secrets
    // cannot be read back, so it is handed over here, to the binding only, instead of being re-entered.
    if (url.pathname === '/__export/vapid' && request.method === 'GET') {
      return jsonResponse({ ok: true, privateJwk: this.env.VAPID_PRIVATE_JWK || null }, 200);
    }
        if (url.pathname === '/__export/push' && request.method === 'GET') {
      await this._markSingleton();
      return jsonResponse({ ok: true, players: (await this._loadDirectory()).players }, 200);
    }

    const match = url.pathname.match(ROOM_ROUTE_RE);
    if (!match) return jsonResponse({ error: 'Not found' }, 404);
    const [, roomId, action] = match;

    // A room that moved to the new worker is read-only here: old clients are told to reload
    if (await this._isMigrated()) {
      return jsonResponse({ error: MIGRATED_MESSAGE, moved: true }, 410);
    }

    // 1. Live Room WebSocket (Hibernatable)
    if (action === 'ws') {
      if ((request.headers.get('Upgrade') || '').toLowerCase() !== 'websocket') {
        return jsonResponse({ error: 'Expected WebSocket upgrade' }, 426);
      }
      const playerIndex = url.searchParams.get('player') === '1' ? 1 : 0;
      const present = url.searchParams.get('present') !== '0';
      const rawV = Number(url.searchParams.get('v') || 1);
      const proto = rawV >= 3 ? 3 : rawV === 2 ? 2 : 1;
      const clientGameId = url.searchParams.get('gameId') || '';
      const clientSeq = Number(url.searchParams.get('seq') || 0);
      const seatToken = url.searchParams.get('token') || request.headers.get('X-Seat-Token') || '';

      const stored = await this.ctx.storage.get(['gameState', 'roomSeries', 'turnClock', 'blitzClock', 'seatHashes']);
      const gameState = stored.get('gameState') || null;
      const roomSeries = stored.get('roomSeries');
      const turnClock = stored.get('turnClock');
      const blitzClock = stored.get('blitzClock');
      const seatHashes = stored.get('seatHashes') || null;

      if (seatHashes?.[playerIndex]) {
        if (!(await verifySeatToken(seatToken, seatHashes[playerIndex]))) {
          return jsonResponse({ error: 'Unauthorized seat' }, 403);
        }
      }

      // Cap concurrent sockets per seat to prevent connection exhaustion
      const sameSeat = this.ctx.getWebSockets().filter((s) => (s.deserializeAttachment() || {}).playerIndex === playerIndex);
      if (sameSeat.length >= MAX_SOCKETS_PER_SEAT) {
        for (const old of sameSeat.slice(0, sameSeat.length - MAX_SOCKETS_PER_SEAT + 1)) {
          try { old.close(1008, 'Too many connections'); } catch { /* ignore */ }
        }
      }

      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      this.ctx.acceptWebSocket(server);
      server.serializeAttachment({ playerIndex, present, proto, roomId, seatToken: SEAT_TOKEN_RE.test(seatToken) ? seatToken : '' });

      // Pre-warm the room's lexicon dictionary in the background so the next move has 0ms cold-start
      if (gameState && gameState.mode !== 'challenge') {
        this.ctx.waitUntil(loadDictionaries([lexiconOf(gameState)]).catch(() => {}));
      }
      const presence = this._getPresenceMap();
      const deadlineAt = turnDeadline(gameState, turnClock, this._hourMs())?.deadlineAt ?? null;
      const publicBlitzClock = this._formatBlitzClock(gameState, blitzClock);
      const redactedRoom = Boolean(seatHashes && (seatHashes[0] || seatHashes[1])) || proto >= 3;
      const isUnchanged = Boolean(
        proto >= 2 &&
        gameState &&
        clientGameId &&
        gameState.gameId === clientGameId &&
        gameState.seq === clientSeq
      );
      let initPayload;
      if (isUnchanged) {
        initPayload = {
          type: 'ROOM_INIT',
          unchanged: true,
          gameId: gameState.gameId,
          seq: gameState.seq,
          series: formatPublicRoomSeries(roomSeries),
          presence,
          deadlineAt,
          blitzClock: publicBlitzClock,
        };
      } else if (redactedRoom) {
        const unjoinedGuest = Boolean(gameState && playerIndex === 1 && gameState.guestJoined === false && !seatHashes?.[1]);
        initPayload = {
          type: 'ROOM_INIT',
          ...(unjoinedGuest
            ? { roomPreview: this._roomPreview(gameState) }
            : { playerView: gameState ? serializeForPlayer(gameState, playerIndex) : null }),
          series: formatPublicRoomSeries(roomSeries),
          presence,
          deadlineAt,
          blitzClock: publicBlitzClock,
        };
      } else {
        initPayload = {
          type: 'ROOM_INIT',
          gameState: gameState || null,
          series: formatPublicRoomSeries(roomSeries),
          presence,
          deadlineAt,
          blitzClock: publicBlitzClock,
        };
      }
      try {
        server.send(JSON.stringify(initPayload));
      } catch { /* ignore */ }

      this._broadcastPresence();
      return new Response(null, { status: 101, webSocket: client });
    }

    // 2. GET latest durable room state + series
    // Finished game for replays (public once the game is over: racks are revealed at the end anyway)
    if (action.startsWith('game/') && request.method === 'GET') {
      const game = await this._finishedGame(action.slice(5));
      return game ? jsonResponse({ ok: true, gameState: game }, 200)
        : jsonResponse({ ok: false, error: 'Game not found' }, 404);
    }

    // Make (or reuse) the shareable replay link for a finished game of this room
    if (action.startsWith('share/') && request.method === 'POST') {
      const gameId = action.slice(6);
      const game = await this._finishedGame(gameId);
      if (!game) return jsonResponse({ ok: false, error: 'Game not found' }, 404);
      let pending = this._pendingShares.get(gameId);
      if (!pending) {
        pending = (async () => {
          try {
            let replayId = await this.ctx.storage.get(`replayId:${gameId}`);
            if (replayId) {
              const checkStub = this.env.SCRABBLE_ROOMS.get(this.env.SCRABBLE_ROOMS.idFromName(`replay:${replayId}`));
              const exists = await checkStub.fetch(new Request('https://internal/__replay', { method: 'GET' })).catch(() => null);
              if (exists) {
                try { await exists.body?.cancel(); } catch { /* ignore */ }
              }
              if (exists?.ok) return { ok: true, replayId };
            }
            replayId = newReplayId();
            const stub = this.env.SCRABBLE_ROOMS.get(this.env.SCRABBLE_ROOMS.idFromName(`replay:${replayId}`));
            const res = await stub.fetch(new Request('https://internal/__replay/put', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(replayCopy(game)),
            }));
            try { await res.body?.cancel(); } catch { /* ignore */ }
            if (!res.ok) return { ok: false, error: 'Could not save replay', status: 502 };
            await this.ctx.storage.put(`replayId:${gameId}`, replayId);
            return { ok: true, replayId };
          } catch {
            return { ok: false, error: 'Could not save replay', status: 502 };
          }
        })();
        this._pendingShares.set(gameId, pending);
        pending.finally(() => {
          if (this._pendingShares.get(gameId) === pending) this._pendingShares.delete(gameId);
        });
      }
      const result = await pending;
      return result.ok
        ? jsonResponse({ ok: true, replayId: result.replayId }, 200)
        : jsonResponse({ ok: false, error: result.error }, result.status || 502);
    }

    if (action === 'state' && request.method === 'GET') {
      const stored = await this.ctx.storage.get(['gameState', 'roomSeries', 'turnClock', 'blitzClock', 'seatHashes']);
      const gameState = stored.get('gameState') || null;
      const roomSeries = stored.get('roomSeries');
      const turnClock = stored.get('turnClock');
      const blitzClock = stored.get('blitzClock');
      const seatHashes = stored.get('seatHashes') || null;
      const deadlineAt = turnDeadline(gameState, turnClock, this._hourMs())?.deadlineAt ?? null;
      const publicBlitzClock = this._formatBlitzClock(gameState, blitzClock);
      const clientGameId = url.searchParams.get('gameId') || '';
      const clientSeq = Number(url.searchParams.get('seq') || 0);
      const playerParam = url.searchParams.get('player');
      const playerIndex = playerParam === '1' ? 1 : playerParam === '0' ? 0 : null;
      const seatToken = request.headers.get('X-Seat-Token') || url.searchParams.get('token') || '';
      const redactedRoom = Boolean(seatHashes && (seatHashes[0] || seatHashes[1]));

      if (redactedRoom) {
        if (playerIndex === null) {
          if (gameState && gameState.guestJoined === false && !seatHashes?.[1]) {
            return jsonResponse({
              roomPreview: this._roomPreview(gameState),
              series: formatPublicRoomSeries(roomSeries),
              presence: this._getPresenceMap(),
              deadlineAt,
              blitzClock: publicBlitzClock,
            }, 200);
          }
          return jsonResponse({ error: 'Unauthorized seat' }, 403);
        }
        if (seatHashes?.[playerIndex]) {
          if (!(await verifySeatToken(seatToken, seatHashes[playerIndex]))) {
            return jsonResponse({ error: 'Unauthorized seat' }, 403);
          }
        }
      }

      if (gameState && clientGameId && gameState.gameId === clientGameId && gameState.seq === clientSeq) {
        return jsonResponse({
          unchanged: true,
          gameId: gameState.gameId,
          seq: gameState.seq,
          series: formatPublicRoomSeries(roomSeries),
          presence: this._getPresenceMap(),
          deadlineAt,
          blitzClock: publicBlitzClock,
        }, 200);
      }
      if (redactedRoom) {
        const unjoinedGuest = Boolean(gameState && playerIndex === 1 && gameState.guestJoined === false && !seatHashes?.[1]);
        return jsonResponse({
          ...(unjoinedGuest
            ? { roomPreview: this._roomPreview(gameState) }
            : { playerView: gameState ? serializeForPlayer(gameState, playerIndex) : null }),
          series: formatPublicRoomSeries(roomSeries),
          presence: this._getPresenceMap(),
          deadlineAt,
          blitzClock: publicBlitzClock,
        }, 200);
      }
      return jsonResponse({
        gameState: gameState || null,
        series: formatPublicRoomSeries(roomSeries),
        presence: this._getPresenceMap(),
        deadlineAt,
        blitzClock: publicBlitzClock,
      }, 200);
    }

    // 3. POST PushSubscription for a player (with strict SSRF & key validation)
    if (action === 'push-sub' && request.method === 'POST') {
      const parsed = await readJsonBounded(request, MAX_PUSH_SUB_BODY_BYTES);
      if (!parsed.ok) return jsonResponse({ error: parsed.error }, parsed.status);

      const body = parsed.data;
      if (body?.playerIndex !== 0 && body?.playerIndex !== 1) {
        return jsonResponse({ error: 'Invalid playerIndex' }, 400);
      }
      const playerIndex = body.playerIndex;
      const seatHashes = await this.ctx.storage.get('seatHashes');
      if (seatHashes?.[playerIndex]) {
        const tok = request.headers.get('X-Seat-Token') || '';
        if (!(await verifySeatToken(tok, seatHashes[playerIndex]))) {
          return jsonResponse({ error: 'Unauthorized seat' }, 403);
        }
      }
      const playerName = typeof body?.playerName === 'string' ? body.playerName.trim() : '';
      const ownerKey = typeof body?.ownerKey === 'string' ? body.ownerKey : undefined;
      const callerEndpoint = typeof body?.endpoint === 'string' ? body.endpoint : undefined;

      // Mirror into the global directory (ownership rules apply there); never forward server-stored endpoints
      const mirrorToDirectory = async (subOrNull) => {
        if (!playerName) return { ownerKey: null, nameTaken: false };
        try {
          const res = await this._directoryStub().fetch(
            new Request('https://internal/push/register', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                name: playerName,
                subscription: subOrNull,
                ownerKey,
                endpoint: subOrNull === null ? callerEndpoint : undefined,
              }),
            })
          );
          const data = await res.json().catch(() => null);
          return { ownerKey: data?.ownerKey || null, nameTaken: res.status === 409 };
        } catch {
          return { ownerKey: null, nameTaken: false };
        }
      };

      if (body?.subscription === null) {
        await this.ctx.storage.delete(`sub:${playerIndex}`);
        await mirrorToDirectory(null);
        return jsonResponse({ ok: true, subscribed: false }, 200);
      }
      if (!(await isCryptographicallyValidPushSubscription(body?.subscription))) {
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
      const { ownerKey: issuedKey, nameTaken } = await mirrorToDirectory(cleanSub);
      return jsonResponse({ ok: true, subscribed: true, ownerKey: issuedKey, nameTaken }, 200);
    }

    // 3b. POST ping opponent in this room (nudge / rematch). Sender name comes from stored state.
    if (action === 'ping' && request.method === 'POST') {
      const parsed = await readJsonBounded(request, 2048);
      if (!parsed.ok) return jsonResponse({ error: parsed.error }, parsed.status);
      if (parsed.data?.byPlayer !== 0 && parsed.data?.byPlayer !== 1) {
        return jsonResponse({ error: 'Invalid byPlayer' }, 400);
      }
      const byPlayer = parsed.data.byPlayer;
      const opponentIndex = 1 - byPlayer;
      const kind = parsed.data?.kind === 'rematch' ? 'rematch' : 'nudge';
      const [gameState, seatHashes] = await Promise.all([
        this.ctx.storage.get('gameState'),
        this.ctx.storage.get('seatHashes'),
      ]);
      if (seatHashes?.[byPlayer]) {
        const tok = request.headers.get('X-Seat-Token') || '';
        if (!(await verifySeatToken(tok, seatHashes[byPlayer]))) {
          return jsonResponse({ error: 'Unauthorized seat' }, 403);
        }
      }
      if (!gameState) return jsonResponse({ ok: false, pushed: false, reason: 'no_game' }, 404);
      const fromName = gameState.players?.[byPlayer]?.name;
      const toName = gameState.players?.[opponentIndex]?.name;

      const sub = await this.ctx.storage.get(`sub:${opponentIndex}`);
      if (!sub || !isValidPushSubscription(sub)) {
        if (sub) await this.ctx.storage.delete(`sub:${opponentIndex}`);
        // Fall back to the global directory if the opponent enabled pings from the lobby
        if (toName && !DEFAULT_PLAYER_NAMES.has(toName)) {
          return this._pingViaDirectory({ toName, fromName, roomId, kind });
        }
        return jsonResponse({ ok: false, pushed: false, reason: 'no_subscription' }, 404);
      }

      const now = Date.now();
      const rlKey = `pingRl:${opponentIndex}`;
      const rlRec = (await this.ctx.storage.get(rlKey)) || { lastPingAt: 0, pingTimestamps: [] };
      const rl = checkPingRateLimit(rlRec, now);
      if (!rl.allowed) {
        return jsonResponse(
          { ok: false, pushed: false, reason: rl.reason, retryAfterSec: rl.retryAfterSec },
          429
        );
      }
      if (!this.env.VAPID_PRIVATE_JWK || !this.env.VAPID_PUBLIC_KEY) {
        return jsonResponse({ ok: false, pushed: false, reason: 'vapid_unconfigured' }, 503);
      }

      // Persist rate limit BEFORE awaiting external push fetch to prevent concurrent bypass
      await this.ctx.storage.put(rlKey, { lastPingAt: now, pingTimestamps: [...rl.recent, now] });

      try {
        const result = await this._sendPush(sub, buildPingPayload({ fromName, roomId, kind }));
        if (result.expired) {
          const latest = await this.ctx.storage.get(`sub:${opponentIndex}`);
          if (latest?.endpoint === sub.endpoint) {
            await this.ctx.storage.delete(`sub:${opponentIndex}`);
          }
          return jsonResponse({ ok: false, pushed: false, reason: 'subscription_expired' }, 410);
        }
        return jsonResponse({ ok: result.ok, pushed: result.ok, status: result.status }, result.ok ? 200 : 502);
      } catch (err) {
        return jsonResponse({ ok: false, pushed: false, error: err?.message || 'push_failed' }, 502);
      }
    }

    // 3c. POST invite a directory player to this (open) room. Sender is this room's host.
    if (action === 'invite' && request.method === 'POST') {
      const parsed = await readJsonBounded(request, 2048);
      if (!parsed.ok) return jsonResponse({ error: parsed.error }, parsed.status);
      const [gameState, seatHashes] = await Promise.all([
        this.ctx.storage.get('gameState'),
        this.ctx.storage.get('seatHashes'),
      ]);
      if (seatHashes?.[0]) {
        const tok = request.headers.get('X-Seat-Token') || '';
        if (!(await verifySeatToken(tok, seatHashes[0]))) {
          return jsonResponse({ error: 'Unauthorized seat' }, 403);
        }
      }
      if (!gameState) return jsonResponse({ ok: false, pushed: false, reason: 'no_game' }, 404);
      if (gameState.guestJoined !== false) {
        return jsonResponse({ ok: false, pushed: false, reason: 'room_full' }, 409);
      }
      return this._pingViaDirectory({
        toName: parsed.data?.toName,
        fromName: gameState.players?.[0]?.name,
        roomId,
        kind: 'invite',
      });
    }

    // 4. POST action log: replay through the shared engine, store only the verified result
    if (action === 'move' && request.method === 'POST') {
      const parsed = await readJsonBounded(request, MAX_MOVE_BODY_BYTES);
      if (!parsed.ok) return jsonResponse({ error: parsed.error }, parsed.status);
      const body = parsed.data || {};
      const seatToken = request.headers.get('X-Seat-Token') || '';
      const out = await this._processMove(roomId, body.byPlayer, body, {
        compact: Boolean(body.compact),
        seatToken,
        proto: seatToken ? 3 : 2,
      });
      return jsonResponse(out.data, out.status);
    }

    return jsonResponse({ error: 'Method not allowed' }, 405);
  }

  async _pingViaDirectory({ toName, fromName, roomId, kind }) {
    const res = await this._directoryStub().fetch(
      new Request('https://internal/__push/ping', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ toName, fromName, roomId, kind }),
      })
    );
    return new Response(res.body, { status: res.status, headers: { 'Content-Type': 'application/json' } });
  }

  async webSocketMessage(ws, message) {
    if (await this._isMigrated()) return;
    if (typeof message === 'string' && message.length > MAX_MOVE_BODY_BYTES) return;
    const rawLen = typeof message === 'string' ? textEncoder.encode(message).byteLength : message?.byteLength || 0;
    if (rawLen > MAX_MOVE_BODY_BYTES) return;
    let msg;
    try {
      msg = JSON.parse(typeof message === 'string' ? message : textDecoder.decode(message));
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;

    const att = ws.deserializeAttachment() || { playerIndex: 0, present: true, proto: 1 };

    if (msg.type === 'PING') {
      try { ws.send(JSON.stringify({ type: 'PONG' })); } catch { /* ignore */ }
      return;
    }

    if (msg.type === 'PRESENCE') {
      const nextPresent = Boolean(msg.present);
      if (att.present === nextPresent) return;
      ws.serializeAttachment({
        ...att,
        present: nextPresent,
      });
      this._broadcastPresence();
      return;
    }

    // Fast path: submit move actions directly over the already-open WebSocket (0 TCP/TLS/CORS RTTs)
    if (msg.type === 'MOVE' && typeof att.roomId === 'string') {
      const out = await this._processMove(att.roomId, att.playerIndex, msg, {
        excludeWs: ws,
        compact: true,
        seatToken: att.seatToken || msg.seatToken || '',
        proto: Number(att.proto) || 2,
      });
      try {
        ws.send(JSON.stringify({ type: 'MOVE_ACK', id: msg.id ?? null, status: out.status, ...out.data }));
      } catch { /* ignore */ }
      return;
    }

    if (rawLen > MAX_WS_MESSAGE_BYTES) return;

    // Relay peer call signals (CALL_*) and binary board-activity pulses (ACTIVITY) directly to the other player
    if (msg.type === 'RELAY') {
      const clean = sanitizeRelayData(msg.data);
      if (clean) {
        this._broadcast(
          { type: 'RELAY', from: att.playerIndex, data: clean },
          ws,
          1 - att.playerIndex
        );
      }
    }
  }

  async webSocketClose(ws) {
    try { ws.close(); } catch { /* ignore */ }
    this._broadcastPresence(ws);
  }

  async webSocketError(ws) {
    try { ws.close(); } catch { /* ignore */ }
    this._broadcastPresence(ws);
  }
}
