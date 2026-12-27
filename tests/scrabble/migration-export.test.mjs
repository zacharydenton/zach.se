// The routes the new zach-games worker uses to carry rooms over (see games/scrabble/src/worker/legacy.ts
// in the games repo): /__export and its freeze, which turns a moved room read-only here.
// Run: node --import ./tests/scrabble/stubs/register.mjs --test tests/scrabble/migration-export.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import worker, { ScrabbleRoom } from '../../workers/scrabble-push/src/index.js';
import { createGame } from '../../legacy/scrabble/js/game.js';

const DAY = 24 * 60 * 60 * 1000;

function fakeCtx() {
  const map = new Map();
  const sockets = [];
  const ctx = {
    map,
    sockets,
    alarmAt: null,
    storage: {
      async get(k) {
        if (Array.isArray(k)) return new Map(k.filter((x) => map.has(x)).map((x) => [x, structuredClone(map.get(x))]));
        return map.has(k) ? structuredClone(map.get(k)) : undefined;
      },
      async put(k, v) {
        if (typeof k === 'string') map.set(k, structuredClone(v));
        else for (const [key, val] of Object.entries(k)) map.set(key, structuredClone(val));
      },
      async delete(k) {
        return Array.isArray(k) ? k.filter((x) => map.delete(x)).length : map.delete(k);
      },
      async deleteAll() {
        map.clear();
      },
      async setAlarm(at) {
        ctx.alarmAt = at;
      },
      async getAlarm() {
        return ctx.alarmAt;
      },
      async deleteAlarm() {
        ctx.alarmAt = null;
      },
    },
    getWebSockets: () => sockets,
    acceptWebSocket: (ws) => sockets.push(ws),
    waitUntil: () => {},
  };
  return ctx;
}

async function seededRoom() {
  const ctx = fakeCtx();
  const state = Object.assign(createGame({ roomId: 'ABCD1234', hostName: 'Ann', guestName: 'Bo', turnLimitHours: 24 }), { guestJoined: true });
  const archived = Object.assign(createGame({ roomId: 'ABCD1234' }), { status: 'finished' });
  await ctx.storage.put({
    gameState: state,
    seatHashes: { 0: 'a'.repeat(64), 1: 'b'.repeat(64) },
    roomSeries: { names: ['Ann', 'Bo'], wins: [1, 0] },
    turnClock: { gameId: state.gameId, seq: state.seq, startedAt: 1, reminded: false },
    expiresAt: Date.now() + DAY,
    'sub:1': { endpoint: 'https://fcm.googleapis.com/x', keys: { p256dh: 'p', auth: 'a' } },
    archiveIds: [archived.gameId],
    [`archive:${archived.gameId}`]: archived,
    [`replayId:${archived.gameId}`]: 'R'.repeat(22),
  });
  const room = new ScrabbleRoom(ctx, {});
  return { ctx, room, state, archived };
}

const exportRoom = (room, freeze) =>
  room.fetch(new Request('https://internal/__export', { method: 'POST', body: JSON.stringify({ freeze }) }));

test('export returns the whole room, and an empty object says so', async () => {
  const { room, state, archived } = await seededRoom();
  const res = await exportRoom(room, false);
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.exists, true);
  assert.deepEqual(data.gameState.board, state.board);
  assert.equal(data.seatHashes[1], 'b'.repeat(64));
  assert.deepEqual(data.roomSeries.wins, [1, 0]);
  assert.equal(data.turnClock.gameId, state.gameId);
  assert.ok(data.subs[1] && !data.subs[0]);
  assert.deepEqual(data.archives.map((a) => a.gameId), [archived.gameId]);
  assert.deepEqual(data.replayIds, { [archived.gameId]: 'R'.repeat(22) });

  const empty = await exportRoom(new ScrabbleRoom(fakeCtx(), {}), true);
  assert.deepEqual(await empty.json(), { ok: true, exists: false });
});

test('a frozen room is read-only, closes its sockets, runs no timers, and deletes itself after 30 days', async () => {
  const { ctx, room } = await seededRoom();
  const closed = [];
  const sent = [];
  ctx.sockets.push({
    close: (code) => closed.push(code),
    send: (m) => sent.push(m),
    serializeAttachment: () => {},
    deserializeAttachment: () => ({ playerIndex: 0, present: true, roomId: 'ABCD1234', seatToken: 'a'.repeat(48), proto: 2 }),
  });

  // Without freeze nothing changes
  await exportRoom(room, false);
  assert.equal(ctx.map.has('migratedAt'), false);
  assert.notEqual((await room.fetch(new Request('https://x/room/ABCD1234/state'))).status, 410);

  await exportRoom(room, true);
  const migratedAt = ctx.map.get('migratedAt');
  assert.ok(migratedAt);
  assert.deepEqual(closed, [4410]);
  assert.equal(ctx.alarmAt, migratedAt + 30 * DAY);

  // Every room route answers 410 with the moved flag, so old clients can tell people to reload
  for (const [path, init] of [
    ['/room/ABCD1234/state', {}],
    ['/room/ABCD1234/move', { method: 'POST', body: '{}' }],
    ['/room/ABCD1234/push-sub', { method: 'POST', body: '{}' }],
    ['/room/ABCD1234/invite', { method: 'POST', body: '{}' }],
  ]) {
    const res = await room.fetch(new Request(`https://x${path}`, init));
    assert.equal(res.status, 410, path);
    assert.equal((await res.json()).moved, true);
  }
  // A fresh instance (after eviction) still knows
  assert.equal((await new ScrabbleRoom(ctx, {}).fetch(new Request('https://x/room/ABCD1234/state'))).status, 410);

  // Socket messages are ignored, timers do not fire (the move timer is long overdue)
  const before = structuredClone([...ctx.map]);
  for (const m of [{ type: 'PING' }, { type: 'MOVE', id: 1, baseGameId: 'x', baseSeq: 0, actions: [{ type: 'PASS' }] }]) {
    await room.webSocketMessage(ctx.sockets[0], JSON.stringify(m));
  }
  assert.deepEqual(sent, []); // not even a PONG or MOVE_ACK
  await room.alarm();
  assert.deepEqual([...ctx.map], before);
  assert.equal(ctx.alarmAt, migratedAt + 30 * DAY);

  // A second export still works (the new worker retries failed imports) and does not refreeze
  const again = await (await exportRoom(room, true)).json();
  assert.equal(again.exists, true);
  assert.equal(ctx.map.get('migratedAt'), migratedAt);

  // Once due, the alarm deletes the copy
  ctx.map.set('migratedAt', Date.now() - 31 * DAY);
  await room.alarm();
  assert.equal(ctx.map.size, 0);
});

test('the export routes cannot be reached through the public worker', async () => {
  const reached = [];
  const ns = {
    idFromName: (n) => n,
    get: (name) => ({ fetch: async (req) => (reached.push([name, new URL(req.url).pathname]), new Response('{}')) }),
  };
  const env = { SCRABBLE_ROOMS: ns, ALLOWED_ORIGINS: 'https://zach.se' };
  for (const path of ['/__export', '/__export/hiscores', '/__export/push', '/__export/vapid', '/room/ABCD1234/__export', '/room/ABCD1234/../__export']) {
    for (const method of ['GET', 'POST']) {
      const res = await worker.fetch(
        new Request(`https://w${path}`, { method, headers: { 'Content-Type': 'application/json' }, ...(method === 'POST' ? { body: '{}' } : {}) }),
        env,
      );
      assert.equal(res.status, 404, `${method} ${path}`);
    }
  }
  // Only the fixed internal URLs reach a singleton; none of them is an export route
  await worker.fetch(new Request('https://w/hiscores'), env);
  await worker.fetch(new Request('https://w/push/players'), env);
  assert.ok(reached.every(([, p]) => !p.startsWith('/__export')), JSON.stringify(reached));
});

test('the push signing key is handed to the binding as-is', async () => {
  const room = new ScrabbleRoom(fakeCtx(), { VAPID_PRIVATE_JWK: '{"kty":"EC","d":"test"}' });
  const res = await room.fetch(new Request('https://internal/__export/vapid'));
  assert.deepEqual(await res.json(), { ok: true, privateJwk: '{"kty":"EC","d":"test"}' });
  const none = await new ScrabbleRoom(fakeCtx(), {}).fetch(new Request('https://internal/__export/vapid'));
  assert.equal((await none.json()).privateJwk, null);
});
