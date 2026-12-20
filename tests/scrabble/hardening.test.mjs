// Regression tests for the security & robustness fixes: state validation, server-side replay,
// room-id isolation, push-directory ownership, AI search, socket/media races, LAN codec, versions.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createEmptyBoard } from '../../static/scrabble/js/constants.js';
import { Dictionary, gunzipToString, decodeFrontCoded } from '../../static/scrabble/js/dictionary.js';
import { createGame, serializeForPlayer, applyPlay, applySwap, applyTimeout } from '../../static/scrabble/js/game.js';
import { validateGameState, isFreshGame, validatePlayerView } from '../../static/scrabble/js/state-schema.js';
import { applyAction, applyActions } from '../../static/scrabble/js/replay.js';
import { generateAllLegalMoves, chooseAiAction } from '../../static/scrabble/js/ai.js';
import { encodeLanSignal, decodeLanSignal } from '../../static/scrabble/js/lan-rtc.js';
import {
  ROOM_ID_RE,
  registerPushPlayer,
  unregisterPushPlayer,
  upsertPushPlayer,
  listPushPlayers,
  updateRoomSeries,
  recordGlobalHiscores,
  extractHiscoreEvent,
} from '../../workers/scrabble-push/src/room-logic.js';
import { execFileSync } from 'node:child_process';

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
  const origNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', {
    value: { mediaDevices: { getUserMedia: () => new Promise((r) => { release = () => r(fakeStream); }) } },
    configurable: true,
  });
  try {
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

    // CALL_OFFER must be ignored before the callee accepts (incoming) or caller gets CALL_ACCEPT (calling)
    let pcConstructed = false;
    const origPc = globalThis.RTCPeerConnection;
    globalThis.RTCPeerConnection = class { constructor() { pcConstructed = true; } };
    try {
      await call.handleSignal('CALL_INVITE', { video: true });
      assert.equal(call.state, 'incoming');
      await call.handleSignal('CALL_OFFER', { sdp: 'v=0' });
      assert.equal(pcConstructed, false);
      assert.equal(signals.includes('CALL_ANSWER'), false);
    } finally {
      if (origPc === undefined) delete globalThis.RTCPeerConnection;
      else globalThis.RTCPeerConnection = origPc;
      call.cleanup();
    }
  } finally {
    if (origNav) Object.defineProperty(globalThis, 'navigator', origNav);
    else delete globalThis.navigator;
  }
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

test('security: rejects forged tile distributions and cross-seat actions', () => {
  const g = fresh();
  // Swap an E for a second Z: unique IDs 0..99 intact, points match Z, but wrong letter counts
  const forged = clone(g);
  const target = forged.bag.find((t) => t.letter === 'E');
  target.letter = 'Z';
  target.points = 10;
  assert.equal(validateGameState(forged), false);
  assert.equal(isFreshGame(forged), false);

  // Action playerIndex must match authenticated byPlayer
  const passByOther = applyActions(g, [{ type: 'PASS', playerIndex: g.turn }], { byPlayer: 1 - g.turn });
  assert.equal(passByOther.ok, false);

  // NEW_GAME whitelists canonical fields (drops injected properties)
  const polluted = Object.assign(clone(g), { evilExtra: 'injected' });
  const created = applyAction(null, { type: 'NEW_GAME', state: polluted }, { roomId: 'ABCD-EFGH', byPlayer: 0 });
  assert.equal(created.ok, true);
  assert.equal('evilExtra' in created.state, false);
});

test('security: prototype-polluting player names cannot touch Object.prototype or crash leaderboards/directory', async () => {
  const badSub = {
    endpoint: 'https://fcm.googleapis.com/fcm/send/proto-test',
    keys: { p256dh: Buffer.from([4, ...new Uint8Array(64).fill(3)]).toString('base64url'), auth: Buffer.from(new Uint8Array(16).fill(2)).toString('base64url') },
  };
  for (const name of ['__proto__', 'constructor', 'prototype']) {
    const r = await registerPushPlayer(null, { name, subscription: badSub });
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'invalid_name');
  }
  // Built-in Object.prototype names like toString are handled via Object.hasOwn without crashing
  const okReg = await registerPushPlayer(null, { name: 'toString', subscription: badSub });
  assert.equal(okReg.ok, true);

  const g = fresh();
  g.status = 'finished';
  g.players[0].name = '__proto__';
  g.players[1].name = 'constructor';
  g.players[0].score = 200;
  g.players[1].score = 150;
  const ev = extractHiscoreEvent(g);
  const { board } = recordGlobalHiscores(null, ev, 1000);
  assert.equal(({}).wins, undefined);
  assert.equal(({}).games, undefined);
  assert.equal(Object.prototype.hasOwnProperty.call(board.players, '__proto__'), false);

  // Active push directory entries cannot be evicted by a burst of 100 new registrations
  let dir = null;
  const t0 = 1_700_000_000_000;
  for (let i = 0; i < 100; i++) {
    const u = upsertPushPlayer(dir, `User${i}`, badSub, t0 + i);
    assert.equal(u.ok, true);
    dir = u.dir;
  }
  const blocked = upsertPushPlayer(dir, 'Attacker101', badSub, t0 + 1000);
  assert.equal(blocked.ok, false);
  assert.equal(blocked.reason, 'directory_full');
  assert.equal(listPushPlayers(blocked.dir).length, 100);
});

test('scoring: timeout forfeit credits non-forfeiting player; negative final scores are recorded', () => {
  // Leading player times out -> opponent gets the room series win, no bestGame credited
  const g = fresh();
  g.players[0].score = 320;
  g.players[1].score = 110;
  g.turn = 0;
  const timedOut = applyTimeout(g, 0);
  assert.equal(timedOut.ok, true);
  assert.equal(timedOut.state.endSummary.winnerIndex, 1);
  const { series } = updateRoomSeries(null, timedOut.state);
  assert.deepEqual(series.wins, [0, 1]);
  assert.equal(series.bestGame, null);

  // Negative final score (e.g., 6 passes from start leaving rack penalties) still counts in series & hiscores
  const neg = fresh();
  neg.status = 'finished';
  neg.players[0].score = -12;
  neg.players[1].score = -25;
  neg.endSummary = { reason: 'scoreless_turns', wentOutIndex: null, adjustments: [-12, -25], winnerIndex: 0, finalScores: [-12, -25] };
  const sRes = updateRoomSeries(null, neg);
  assert.equal(sRes.series.gamesPlayed, 1);
  assert.deepEqual(sRes.series.wins, [1, 0]);
  const hRes = recordGlobalHiscores(null, extractHiscoreEvent(neg), 1000);
  assert.equal(hRes.board.countedGames.includes(neg.gameId), true);
});

test('AI: evaluates real-vs-blank placement swaps on repeated letters and deduplicates single-tile hooks', () => {
  // Empty board opening: FLUFF at (7,7..11) puts F at (7,7) DW, (7,10) plain, and (7,11) DL.
  // With 2 real F's and 1 blank, greedy puts the blank on (7,11) DL for (4+1+1+4+0)*2 = 20 pts;
  // optimal swaps the blank to (7,10) and puts a real F on (7,11) DL for (4+1+1+0+8)*2 = 28 pts.
  const board = createEmptyBoard();
  const rack = [
    { id: 1, letter: 'F', points: 4, isBlank: false },
    { id: 2, letter: 'L', points: 1, isBlank: false },
    { id: 3, letter: 'U', points: 1, isBlank: false },
    { id: 4, letter: 'F', points: 4, isBlank: false },
    { id: 5, letter: '_', points: 0, isBlank: true },
  ];
  const moves = generateAllLegalMoves(board, rack, dict, { timeBudgetMs: 2000 });
  const bestFluff = moves.filter((m) => m.word === 'FLUFF').sort((a, b) => b.score - a.score)[0];
  assert.ok(bestFluff, 'FLUFF found');
  assert.equal(bestFluff.score, 28, `Expected real F on (7,11) DL for 28 pts, got ${bestFluff.score}`);

  // Single-tile double-hook deduplication: place A at (7,7) and A at (6,8); placing T at (7,8) forms AT across AND AT down
  const b2 = createEmptyBoard();
  b2[7][7] = { id: 10, letter: 'A', points: 1, isBlank: false };
  b2[6][8] = { id: 11, letter: 'A', points: 1, isBlank: false };
  const r2 = [{ id: 12, letter: 'T', points: 1, isBlank: false }];
  const hookMoves = generateAllLegalMoves(b2, r2, dict, { timeBudgetMs: 1000 });
  const at78 = hookMoves.filter((m) => m.placements.length === 1 && m.placements[0].row === 7 && m.placements[0].col === 8);
  assert.equal(at78.length, 1, 'single-tile double-hook play emitted exactly once');
});

test('rules: zero-point two-blank play counts as a scoreless turn', () => {
  const g = fresh();
  g.turn = 0;
  g.consecutiveScorelessTurns = 5;
  const blanks = [...g.players[0].rack, ...g.players[1].rack, ...g.bag].filter((t) => t.isBlank);
  // Put both blanks into player 0's rack (valid state)
  for (const b of blanks) {
    if (!g.players[0].rack.some((t) => t.id === b.id)) {
      const donor = g.players[1].rack.some((t) => t.id === b.id) ? g.players[1].rack : g.bag;
      const idx = donor.findIndex((t) => t.id === b.id);
      const swapOut = g.players[0].rack.find((t) => !t.isBlank);
      g.players[0].rack = g.players[0].rack.filter((t) => t.id !== swapOut.id);
      donor.splice(idx, 1, swapOut);
      g.players[0].rack.push(b);
    }
  }
  const res = applyPlay(g, 0, [
    { row: 7, col: 7, tileId: blanks[0].id, assignedLetter: 'Z' },
    { row: 7, col: 8, tileId: blanks[1].id, assignedLetter: 'A' },
  ], dict);
  assert.equal(res.ok, true);
  assert.equal(res.moveResult.totalScore, 0);
  assert.equal(res.state.consecutiveScorelessTurns, 6);
  assert.equal(res.state.status, 'finished');
  assert.equal(res.state.endSummary.reason, 'scoreless_turns');
});

test('bin/katex.js: renders Pandoc 3.6 inline and display math without stripping characters', () => {
  const html = '<p><span class="math inline">d_1 &lt; d_2</span> and <span class="math display">\\sum_{i=1}^n i</span></p>';
  const out = execFileSync('node', [path.join(ROOT, 'bin/katex.js')], { input: html, encoding: 'utf8' });
  assert.match(out, /katex-html/);
  assert.equal(out.includes('katex-error'), false);
  assert.match(out, /d/);
});
