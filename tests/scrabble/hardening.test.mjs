// Regression tests for the security & robustness fixes: state validation, server-side replay,
// room-id isolation, push-directory ownership, AI search, socket/media races, LAN codec, versions.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createEmptyBoard } from '../../static/scrabble/js/constants.js';
import { Dictionary, gunzipToString, decodeFrontCoded } from '../../static/scrabble/js/dictionary.js';
import { createGame, serializeForPlayer, applySwap } from '../../static/scrabble/js/game.js';
import { validateGameState, isFreshGame, validatePlayerView } from '../../static/scrabble/js/state-schema.js';
import { applyAction, applyActions } from '../../static/scrabble/js/replay.js';
import { generateAllLegalMoves, chooseAiAction } from '../../static/scrabble/js/ai.js';
import { encodeLanSignal, decodeLanSignal } from '../../static/scrabble/js/lan-rtc.js';
import {
  ROOM_ID_RE,
  registerPushPlayer,
  unregisterPushPlayer,
  listPushPlayers,
} from '../../workers/scrabble-push/src/room-logic.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');
const dict = new Dictionary(
  decodeFrontCoded(await gunzipToString(new Uint8Array(fs.readFileSync(path.join(ROOT, 'static/scrabble/data/words.gz')))))
);

const clone = (x) => JSON.parse(JSON.stringify(x));
const fresh = (roomId = 'ABCD-EFGH') => Object.assign(createGame({ roomId }), { guestJoined: true });

test('state schema: accepts real games, rejects markup, wrong points, and duplicate tiles', () => {
  const g = fresh();
  assert.equal(validateGameState(g), true);
  assert.equal(isFreshGame(g), true);

  const xss = clone(g);
  xss.board[7][7] = { ...xss.bag.pop(), letter: '<img src=x onerror=alert(1)>' };
  assert.equal(validateGameState(xss), false);

  const badPts = clone(g);
  badPts.players[0].rack[0].points = 99;
  assert.equal(validateGameState(badPts), false);

  const dup = clone(g);
  dup.bag[0] = clone(dup.players[0].rack[0]);
  assert.equal(validateGameState(dup), false);

  const missing = clone(g);
  missing.bag.pop();
  assert.equal(validateGameState(missing), false);

  const badName = clone(g);
  badName.players[0].score = '<b>1</b>';
  assert.equal(validateGameState(badName), false);

  const view = clone(serializeForPlayer(g, 1));
  assert.equal(validatePlayerView(view), true);
  view.myRack[0].letter = '<svg/onload=alert(1)>';
  assert.equal(validatePlayerView(view), false);
});

test('replay: legal actions verify; forged moves, double joins and early rematches are rejected', () => {
  const g = Object.assign(createGame({ roomId: 'ABCD-EFGH' }), { guestJoined: false });
  const created = applyActions(null, [{ type: 'NEW_GAME', state: g }], { roomId: 'abcd-efgh' });
  assert.equal(created.ok, true);
  assert.equal(applyActions(null, [{ type: 'NEW_GAME', state: g }], { roomId: 'OTHER-ROOM' }).ok, false);

  const joined = applyAction(created.state, { type: 'JOIN', name: 'Bob\u0000\n<x>' });
  assert.equal(joined.ok, true);
  assert.equal(joined.state.players[1].name, 'Bob <x>');
  assert.equal(applyAction(joined.state, { type: 'JOIN', name: 'Eve' }).ok, false);

  let s = joined.state;
  const ai = chooseAiAction(s, s.turn, dict, 'hard');
  const play = applyActions(s, [{ type: 'PLAY', playerIndex: s.turn, placements: ai.placements }], { dictionary: dict });
  assert.equal(play.ok, true);
  s = play.state;

  // Tile from the opponent's rack
  const stolen = s.players[1 - s.turn].rack[0];
  assert.equal(applyAction(s, { type: 'PLAY', playerIndex: s.turn, placements: [{ row: 7, col: 8, tileId: stolen.id }] }, { dictionary: dict }).ok, false);
  // Out of turn
  assert.equal(applyAction(s, { type: 'PASS', playerIndex: 1 - s.turn }).ok, false);
  // Rematch before the game is finished
  const next = Object.assign(createGame({ roomId: 'ABCD-EFGH' }), { guestJoined: true });
  assert.equal(applyAction(s, { type: 'NEW_GAME', state: next, prevGameId: s.gameId }).ok, false);
  // Unknown / malformed actions
  assert.equal(applyActions(s, []).ok, false);
  assert.equal(applyAction(s, { type: 'SET_SCORE', score: 999 }).ok, false);
  assert.equal(applyAction(s, { type: 'PLAY', playerIndex: s.turn, placements: 'nope' }, { dictionary: dict }).ok, false);
});

test('replay: swaps and challenges are deterministic (client result === server result)', () => {
  const g = fresh();
  const ids = g.players[g.turn].rack.slice(0, 4).map((t) => t.id);
  const a = applyAction(clone(g), { type: 'SWAP', playerIndex: g.turn, tileIds: ids });
  const b = applyAction(clone(g), { type: 'SWAP', playerIndex: g.turn, tileIds: ids });
  assert.equal(a.ok, true);
  assert.equal(JSON.stringify(a.state), JSON.stringify(b.state));
  // ...and matches calling the engine directly with its default (seeded) rng
  assert.equal(JSON.stringify(applySwap(clone(g), g.turn, ids).state), JSON.stringify(a.state));
});

test('room ids can never address the singleton Durable Objects', () => {
  assert.equal(ROOM_ID_RE.test('ABCD-EFGH'), true);
  assert.equal(ROOM_ID_RE.test('__global_hiscores__'), false);
  assert.equal(ROOM_ID_RE.test('__push_directory__'), false);
  assert.equal(ROOM_ID_RE.test('_ABC'), false);
});

test('push directory: names are owned by key or endpoint', async () => {
  const subA = { endpoint: 'https://fcm.googleapis.com/fcm/send/aaa', keys: { p256dh: 'x', auth: 'y' } };
  const subB = { endpoint: 'https://fcm.googleapis.com/fcm/send/bbb', keys: { p256dh: 'x', auth: 'y' } };

  const first = await registerPushPlayer(null, { name: 'Zach', subscription: subA }, 1000);
  assert.equal(first.ok, true);
  assert.match(first.ownerKey, /^[0-9a-f]{48}$/);
  assert.equal(JSON.stringify(first.dir).includes(first.ownerKey), false, 'only the hash is stored');

  // Another device can't take the name without the key
  const hijack = await registerPushPlayer(first.dir, { name: 'zach', subscription: subB });
  assert.deepEqual([hijack.ok, hijack.reason], [false, 'name_taken']);
  // Same endpoint may re-register (and gets a fresh key)
  const again = await registerPushPlayer(first.dir, { name: 'Zach', subscription: subA });
  assert.equal(again.ok, true);
  // The key moves the name to a new device and is kept
  const moved = await registerPushPlayer(again.dir, { name: 'Zach', subscription: subB, ownerKey: again.ownerKey });
  assert.equal(moved.ok, true);
  assert.equal(moved.ownerKey, again.ownerKey);

  // Unregister needs the key or the bound endpoint
  assert.equal((await unregisterPushPlayer(moved.dir, { name: 'Zach' })).ok, false);
  assert.equal((await unregisterPushPlayer(moved.dir, { name: 'Zach', endpoint: subA.endpoint })).ok, false);
  const byEndpoint = await unregisterPushPlayer(moved.dir, { name: 'Zach', endpoint: subB.endpoint });
  assert.equal(byEndpoint.ok, true);
  assert.deepEqual(listPushPlayers(byEndpoint.dir), []);
  const byKey = await unregisterPushPlayer(moved.dir, { name: 'Zach', ownerKey: again.ownerKey });
  assert.equal(byKey.ok, true);

  // Records from before ownership keys existed are claimable once
  const legacy = { players: { zach: { name: 'Zach', subscription: subA, updatedAt: 1 } } };
  assert.equal((await registerPushPlayer(legacy, { name: 'Zach', subscription: subB })).ok, true);
});

test('AI: hard finds opening bingos with default options (no move cap bias)', () => {
  const mk = (s) => [...s].map((ch, i) => ({
    id: 90 + i,
    letter: ch,
    points: ch === '_' ? 0 : ({ Z: 10, Q: 10 }[ch] || 1),
    isBlank: ch === '_',
  }));
  const board = createEmptyBoard();
  for (const [rack, minScore] of [['_ZAERST', 100], ['__QAIER', 90]]) {
    const moves = generateAllLegalMoves(board, mk(rack), dict);
    assert.ok(moves.length > 2500, `${rack}: full move list (${moves.length})`);
    const pick = chooseAiAction({ board, players: [{}, { rack: mk(rack) }], bag: new Array(80) }, 1, dict, 'hard');
    assert.equal(pick.type, 'play');
    assert.ok(pick.score >= minScore, `${rack}: hard picked ${pick.word} ${pick.score}`);
  }
});

test('cloud room: events from a replaced WebSocket never clobber the current one', async () => {
  const sockets = [];
  class FakeWS {
    static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
    constructor(url) { this.url = url; this.readyState = 0; this.sent = []; sockets.push(this); }
    send(m) { this.sent.push(m); }
    close() { this.readyState = 3; }
  }
  globalThis.WebSocket = FakeWS;
  const { CloudRoomSession } = await import('../../static/scrabble/js/cloud-room.js');
  const room = new CloudRoomSession({ roomId: 'ABCD-EFGH', playerIndex: 0, isPresent: () => true });
  room.start();
  const first = sockets[0];
  first.readyState = 2; // closing
  room._handleVisibility(); // reconnect while the old socket is still closing
  const second = sockets[1];
  assert.ok(second && room.ws === second);
  first.onclose?.(); // late close from the old socket (handlers were detached)
  assert.equal(room.ws, second);
  // A CONNECTING socket is left alone (no duplicate sockets)
  room._handleVisibility();
  assert.equal(sockets.length, 2);
  second.readyState = 1;
  second.onopen();
  second.onclose();
  assert.equal(room.ws, null);
  assert.ok(room.reconnectTimer);
  room.destroy();
  delete globalThis.WebSocket;
});

test('call: ending a call during the permission prompt releases the camera', async () => {
  const stopped = [];
  let release;
  const fakeStream = {
    getTracks: () => [{ kind: 'video', stop: () => stopped.push('video') }, { kind: 'audio', stop: () => stopped.push('audio') }],
    getVideoTracks: () => [{}],
    getAudioTracks: () => [{}],
  };
  Object.defineProperty(globalThis, 'navigator', {
    value: { mediaDevices: { getUserMedia: () => new Promise((r) => { release = () => r(fakeStream); }) } },
    configurable: true,
  });
  const { MediaCallManager } = await import('../../static/scrabble/js/call.js');
  const signals = [];
  const call = new MediaCallManager({ sendSignal: (t) => signals.push(t) });

  const p = call.startCall({ video: true });
  call.startCall({ video: true }); // double tap while acquiring is ignored
  call.endCall(true); // user/peer ends before permission resolves
  release();
  await p;
  assert.deepEqual(stopped.sort(), ['audio', 'video']);
  assert.equal(call.localStream, null);
  assert.equal(call.state, 'idle');
  assert.equal(signals.includes('CALL_INVITE'), false);
});

test('LAN codec: round-trips a DataChannel SDP and rejects SDP injection', () => {
  const fp = Array.from({ length: 32 }, (_, i) => i.toString(16).padStart(2, '0').toUpperCase()).join(':');
  const sdp = [
    'v=0', 'a=ice-ufrag:abcd', 'a=ice-pwd:0123456789abcdefghijkl+/', `a=fingerprint:sha-256 ${fp}`,
    'a=mid:0', 'a=setup:actpass', 'a=sctp-port:5000',
    'a=candidate:1 1 udp 2122260223 192.168.1.20 50000 typ host',
    'a=candidate:2 1 udp 2122260223 4f2c1a9e-1111-2222-3333-444455556666.local 50001 typ host',
  ].join('\r\n');
  const code = encodeLanSignal({ role: 'offer', sdp, name: 'Ann', mode: 'challenge' });
  const dec = decodeLanSignal(code);
  assert.equal(dec.role, 'offer');
  assert.equal(dec.name, 'Ann');
  assert.equal(dec.mode, 'challenge');
  assert.equal(dec.candidates.length, 2);
  assert.match(dec.sdp, /a=fingerprint:sha-256 00:01:02/);

  const parts = code.split('|');
  const inject = (i, v) => { const p = parts.slice(); p[i] = v; return p.join('|'); };
  assert.throws(() => decodeLanSignal(inject(2, 'abcd\r\na=evil')));
  assert.throws(() => decodeLanSignal(inject(5, '0\r\nm=audio')));
  assert.throws(() => decodeLanSignal(inject(7, '5000 x')));
  // Bogus candidate hosts are dropped, not spliced into the SDP
  const d2 = decodeLanSignal(inject(8, 'evil\r\nhost:1,10.0.0.2:9'));
  assert.deepEqual(d2.candidates, [{ ip: '10.0.0.2', port: 9 }]);
});

test('versions: modules import without query strings; index.html and the SW cache share one version', () => {
  const jsDir = path.join(ROOT, 'static/scrabble/js');
  const modules = fs.readdirSync(jsDir, { recursive: true })
    .filter((n) => n.endsWith('.js') && !n.startsWith('vendor'))
    .map((n) => n.split(path.sep).join('/'));
  for (const f of modules) {
    const src = fs.readFileSync(path.join(jsDir, f), 'utf8');
    assert.equal(/from\s+['"]\.\/[^'"]+\?v=/.test(src) || /import\(\s*['"][^'"]+\?v=/.test(src), false, f);
  }
  const html = fs.readFileSync(path.join(ROOT, 'static/scrabble/index.html'), 'utf8');
  const sw = fs.readFileSync(path.join(ROOT, 'static/scrabble/sw.js'), 'utf8');
  const versions = new Set([...html.matchAll(/\?v=(\d+)/g)].map((m) => m[1]));
  const cacheVersion = sw.match(/zach-scrabble-v(\d+)/)?.[1];
  assert.equal(versions.size, 1);
  assert.equal([...versions][0], cacheVersion);
  // Every local module is precached
  for (const f of modules) {
    assert.ok(sw.includes(`'./js/${f}'`), `sw.js precaches ${f}`);
  }
});
