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
  hasClientDealtGame,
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
  const origWS = globalThis.WebSocket;
  globalThis.WebSocket = FakeWS;
  try {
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
  } finally {
    if (origWS === undefined) delete globalThis.WebSocket;
    else globalThis.WebSocket = origWS;
  }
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
    assert.equal(/from\s+['"]\.\.?\/[^'"]+\?v=/.test(src) || /import\(\s*['"][^'"]+\?v=/.test(src), false, f);
  }
  const html = fs.readFileSync(path.join(ROOT, 'static/scrabble/index.html'), 'utf8');
  const sw = fs.readFileSync(path.join(ROOT, 'static/scrabble/sw.js'), 'utf8');
  const versions = new Set([...html.matchAll(/\?v=(\d+)/g)].map((m) => m[1]));
  const cacheVersion = sw.match(/zach-scrabble-v(\d+)/)?.[1] || sw.match(/CACHE_VERSION\s*=\s*['"](\d+)['"]/)?.[1];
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
  assert.ok(out.includes('d_1') && out.includes('d_2') && out.includes('&lt;'));
});

test('poor connections: fetchWithTimeout aborts stalled calls, sendRoomActions sets keepalive, WS probes on resume', async () => {
  const { fetchWithTimeout, sendRoomActions, CloudRoomSession } = await import('../../static/scrabble/js/cloud-room.js');

  const origFetch = globalThis.fetch;
  try {
    // 1. Stalled fetch aborts cleanly at timeout
    let aborted = false;
    globalThis.fetch = (_url, opts) => new Promise((_resolve, reject) => {
      opts.signal.addEventListener('abort', () => {
        aborted = true;
        reject(new DOMException('Aborted', 'AbortError'));
      });
    });
    await assert.rejects(() => fetchWithTimeout('https://example.test/hang', {}, 25), /Abort/);
    assert.equal(aborted, true);

    // 2. Normal move commits set keepalive: true so locking the phone doesn't drop the move
    let seenOpts = null;
    globalThis.fetch = async (_url, opts) => {
      seenOpts = opts;
      return { ok: true, status: 200, json: async () => ({ gameState: null }) };
    };
    const res = await sendRoomActions('ABCD-EFGH', 0, {
      baseGameId: 'g1', baseSeq: 1, actions: [{ type: 'PASS', playerIndex: 0 }], finalGameId: 'g1', finalSeq: 2,
    });
    assert.equal(res.ok, true);
    assert.equal(seenOpts.keepalive, true);
    assert.ok(seenOpts.signal);
  } finally {
    globalThis.fetch = origFetch;
  }

  // 3. CloudRoomSession sets connectTimer while handshaking, clears it on open, and probes open sockets on resume
  const sockets = [];
  class FakeWS {
    static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
    constructor(url) { this.url = url; this.readyState = 0; this.sent = []; sockets.push(this); }
    send(m) { this.sent.push(m); }
    close() { this.readyState = 3; }
  }
  const origWS = globalThis.WebSocket;
  globalThis.WebSocket = FakeWS;
  try {
    const room = new CloudRoomSession({ roomId: 'WXYZ-1234', playerIndex: 1, isPresent: () => true });
    room.start();
    assert.ok(room.connectTimer, 'handshake timeout active while CONNECTING');
    const ws = sockets[0];
    ws.readyState = 1;
    ws.onopen();
    assert.equal(room.connectTimer, null, 'handshake timeout cleared on open');

    room.probeOrReconnect();
    assert.equal(ws.sent.includes('{"type":"PING"}'), true, 'open socket probed immediately with PING');
    assert.ok(room.pongTimer, 'pong deadline armed for probe');

    // Receiving any message cancels the pong deadline
    ws.onmessage({ data: '{"type":"PONG"}' });
    assert.equal(room.pongTimer, null);

    // Forced reconnect replaces socket immediately
    room.probeOrReconnect({ forceReconnect: true });
    assert.equal(sockets.length, 2);
    room.destroy();
  } finally {
    if (origWS === undefined) delete globalThis.WebSocket;
    else globalThis.WebSocket = origWS;
  }
});

test('board-ui: ghost touch pointers on iOS cannot block pan or pinch zoom-out', async () => {
  const { BoardUI } = await import('../../static/scrabble/js/board-ui.js');
  // Minimal mock of BoardUI prototype methods without full DOM
  const ui = Object.create(BoardUI.prototype);
  ui.boardSize = 360;
  ui.scale = 2.0;
  ui.tx = -120;
  ui.ty = -120;
  ui.pointers = new Map();
  ui.pinchStart = null;
  ui.pan = null;
  ui.drag = null;
  ui.pending = [];
  ui.momentumRaf = null;
  ui.animTimer = null;
  ui.viewportEl = { getBoundingClientRect: () => ({ left: 0, top: 0, width: 360, height: 360 }) };
  ui.gridEl = { getBoundingClientRect: () => ({ left: -120, top: -120, right: 600, bottom: 600, width: 720, height: 720 }) };
  ui.canvasEl = { style: {}, classList: { add() {}, remove() {} } };
  ui.zoomToggleBtn = null;
  ui._startMomentum = () => {};

  // Simulate a dropped pointerup leaving a stale ghost touch pointer in ui.pointers
  ui.pointers.set(99, { x: 100, y: 100, time: Date.now() - 5000 });

  // Starting a new primary 1-finger touch must evict the ghost pointer and enter pan mode
  ui._onBoardPointerDown({
    button: 0,
    pointerId: 101,
    pointerType: 'touch',
    isPrimary: true,
    clientX: 180,
    clientY: 180,
    target: { closest: () => null },
  });
  assert.equal(ui.pointers.size, 1);
  assert.equal(ui.pinchStart, null);
  assert.ok(ui.pan && ui.pan.pointerId === 101, '1-finger pan activates cleanly despite prior ghost pointer');

  // Adding a second finger starts pinch-zoom and pinching inward zooms back out
  ui._onBoardPointerDown({
    button: 0,
    pointerId: 102,
    pointerType: 'touch',
    isPrimary: false,
    clientX: 280,
    clientY: 180,
    target: { closest: () => null },
  });
  assert.equal(ui.pointers.size, 2);
  assert.ok(ui.pinchStart);

  // Move fingers closer together (distance 100 -> 50 => scale 2.0 -> 1.0)
  ui._onGlobalPointerMove({ pointerId: 102, clientX: 230, clientY: 180, preventDefault() {} });
  assert.equal(ui.scale, 1);

  // toggleZoom resets zoom and clears any lingering pointer state
  ui.scale = 2.0;
  ui.toggleZoom();
  assert.equal(ui.scale, 1);
  assert.equal(ui.pointers.size, 0);

  // No custom touch listeners that fight browser pointer events (gesture* only blocks iOS page zoom)
  const src = fs.readFileSync(path.join(ROOT, 'static/scrabble/js/board-ui.js'), 'utf8');
  assert.equal(/addEventListener\(\s*['"](touchstart|touchmove|touchend|touchcancel)['"]/.test(src), false);

  // Lifting one finger after a pinch hands the other finger over to panning
  const down = (id, x, y, isPrimary) => ui._onBoardPointerDown({ button: 0, pointerId: id, pointerType: 'touch', isPrimary, clientX: x, clientY: y, target: { closest: () => null } });
  const move = (id, x, y) => ui._onGlobalPointerMove({ pointerId: id, clientX: x, clientY: y, preventDefault() {} });
  const up = (id, x, y) => ui._onGlobalPointerUp({ pointerId: id, clientX: x, clientY: y });
  ui.resetZoom(false);
  down(201, 130, 180, true); down(202, 230, 180, false);
  move(201, 80, 180); move(202, 280, 180);
  assert.equal(ui.scale, 1.85);
  up(201, 80, 180);
  assert.ok(ui.pan && ui.pan.pointerId === 202, 'remaining finger pans after a pinch');
  const txBefore = ui.tx;
  move(202, 300, 180);
  assert.equal(ui.tx, txBefore + 20);
  up(202, 300, 180);

  // A pinch that barely zooms snaps back to 1x, whether both fingers lift together or one at a time
  for (const order of [[301, 302], [302, 301]]) {
    ui.resetZoom(false);
    down(301, 130, 180, true); down(302, 230, 180, false);
    move(301, 126, 180); move(302, 234, 180);
    assert.ok(ui.scale > 1 && ui.scale < 1.15);
    up(order[0], 130, 180); up(order[1], 230, 180);
    assert.equal(ui.scale, 1);
  }
});

test('low-latency moves: WS MOVE fast-path, HTTP compact fallback, and CORS preflight caching', async () => {
  const { CloudRoomSession } = await import('../../static/scrabble/js/cloud-room.js');
  const { corsHeaders } = await import('../../workers/scrabble-push/src/room-logic.js');

  // 1. CORS caches preflights for 24h instead of default 5s
  const cors = corsHeaders('https://zach.se', 'https://zach.se');
  assert.equal(cors['Access-Control-Max-Age'], '86400');

  const sockets = [];
  class FakeWS {
    static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
    constructor(url) { this.url = url; this.readyState = 0; this.sent = []; sockets.push(this); }
    send(m) { this.sent.push(m); }
    close() { this.readyState = 3; }
  }
  const origWS = globalThis.WebSocket;
  const origFetch = globalThis.fetch;
  globalThis.WebSocket = FakeWS;
  try {
    let fetchCalls = 0;
    globalThis.fetch = async (_url, opts) => {
      fetchCalls++;
      const parsed = JSON.parse(opts.body);
      assert.equal(parsed.compact, true);
      return { ok: true, status: 200, json: async () => ({ ok: true, gameId: 'g1', seq: 3 }) };
    };

    const actionsReceived = [];
    const room = new CloudRoomSession({
      roomId: 'JUNG-LE01',
      playerIndex: 0,
      isPresent: () => true,
      getVersion: () => ({ gameId: 'g1', seq: 2 }),
      onActionSync: (d) => actionsReceived.push(d),
    });
    room.start();
    try {
      const ws = sockets[0];
      assert.match(ws.url, /v=3&gameId=g1&seq=2/, 'WS connect includes proto v3 and local version for unchanged ROOM_INIT');
      ws.readyState = 1;
      ws.onopen();

      // 2. Fast-path: sendActions goes over the open WS with 0 HTTP fetches
      const p = room.sendActions({
        baseGameId: 'g1', baseSeq: 2, actions: [{ type: 'PASS', playerIndex: 0 }], finalGameId: 'g1', finalSeq: 3,
      });
      const sentMove = JSON.parse(ws.sent[0]);
      assert.equal(sentMove.type, 'MOVE');
      ws.onmessage({ data: JSON.stringify({ type: 'MOVE_ACK', id: sentMove.id, status: 200, ok: true, gameId: 'g1', seq: 3 }) });
      const ack = await p;
      assert.equal(ack.ok, true);
      assert.equal(ack.seq, 3);
      assert.equal(fetchCalls, 0, 'open WS move requires zero HTTP round trips');

      // 3. ACTION_SYNC delta delivered to callback
      ws.onmessage({ data: JSON.stringify({ type: 'ACTION_SYNC', baseGameId: 'g1', baseSeq: 3, actions: [{ type: 'PASS', playerIndex: 1 }], finalGameId: 'g1', finalSeq: 4, byPlayer: 1 }) });
      assert.equal(actionsReceived.length, 1);
      assert.equal(actionsReceived[0].finalSeq, 4);

      // 4. If WS drops mid-move, sendActions falls back seamlessly to compact HTTP POST
      const p2 = room.sendActions({
        baseGameId: 'g1', baseSeq: 2, actions: [{ type: 'PASS', playerIndex: 0 }], finalGameId: 'g1', finalSeq: 3,
      });
      ws.onclose();
      const ack2 = await p2;
      assert.equal(ack2.ok, true);
      assert.equal(fetchCalls, 1, 'dropped WS falls back cleanly to compact HTTP POST');
    } finally {
      room.destroy();
    }
  } finally {
    globalThis.fetch = origFetch;
    if (origWS === undefined) delete globalThis.WebSocket;
    else globalThis.WebSocket = origWS;
  }
});

test('presence & move activity: sanitizeRelayData strips extra ACTIVITY fields and blocks unknown relays', async () => {
  const { sanitizeRelayData } = await import('../../workers/scrabble-push/src/room-logic.js');
  assert.deepEqual(
    sanitizeRelayData({ type: 'ACTIVITY', payload: { placing: true, letters: 'QUIZ', row: 7 } }),
    { type: 'ACTIVITY', payload: { placing: true } },
    'strips any extra fields so opponent never sees tile counts, letters, or positions'
  );
  assert.deepEqual(
    sanitizeRelayData({ type: 'ACTIVITY', payload: { placing: false } }),
    { type: 'ACTIVITY', payload: { placing: false } }
  );
  assert.equal(sanitizeRelayData({ type: 'ARBITRARY', payload: {} }), null);
  assert.equal(sanitizeRelayData({ type: 'CALL_UNKNOWN', payload: {} }), null);
  assert.deepEqual(
    sanitizeRelayData({ type: 'CALL_OFFER', payload: { sdp: 'v=0' }, extra: 1 }),
    { type: 'CALL_OFFER', payload: { sdp: 'v=0' } }
  );
});

test('review fixes: challenge 6-scoreless-turns, malformed placements, rematch guestJoined, JOIN on finished', async () => {
  const { applyPlay, applyChallenge, acceptPendingEndGame, seededRng } = await import('../../static/scrabble/js/game.js');
  const { validateAndScoreMove } = await import('../../static/scrabble/js/rules.js');

  // 1. Malformed placement elements must fail cleanly without throwing
  const g0 = fresh();
  assert.equal(validateAndScoreMove(g0.board, [null]).valid, false);
  assert.equal(applyPlay(g0, 0, [null], dict).ok, false);
  assert.equal(applyAction(g0, { type: 'PLAY', playerIndex: 0, placements: [null] }, { dictionary: dict }).ok, false);

  // 2. Challenge Mode: 5 scoreless turns -> 0-pt two-blank play sets pendingEndGame with scoreless_turns
  const g1 = createGame({ roomId: 'CHAL-ZERO', mode: 'challenge', rng: seededRng('cz') });
  g1.guestJoined = true;
  g1.turn = 0;
  g1.consecutiveScorelessTurns = 5;
  const all = [...g1.players[0].rack, ...g1.players[1].rack, ...g1.bag];
  const blanks = all.filter((t) => t.isBlank);
  const rest = all.filter((t) => !t.isBlank);
  g1.players[0].rack = [...blanks, ...rest.slice(0, 5)];
  g1.players[1].rack = rest.slice(5, 12);
  g1.bag = rest.slice(12);
  const p = applyPlay(g1, 0, [
    { row: 7, col: 7, tileId: blanks[0].id, assignedLetter: 'Z' },
    { row: 7, col: 8, tileId: blanks[1].id, assignedLetter: 'A' },
  ], dict);
  assert.equal(p.ok, true);
  assert.equal(p.state.pendingEndGame, true);
  assert.equal(p.state.pendingEndReason, 'scoreless_turns');
  assert.equal(validateGameState(p.state), true);
  const acc = acceptPendingEndGame(p.state, 1);
  assert.equal(acc.ok, true);
  assert.equal(acc.state.status, 'finished');
  assert.equal(acc.state.endSummary.reason, 'scoreless_turns');

  // 3. Challenge Mode: 4 scoreless turns -> 0-pt valid play (5) -> failed challenge (6) ends game
  const g2 = clone(g1);
  g2.consecutiveScorelessTurns = 4;
  const p2 = applyPlay(g2, 0, [
    { row: 7, col: 7, tileId: blanks[0].id, assignedLetter: 'Z' },
    { row: 7, col: 8, tileId: blanks[1].id, assignedLetter: 'A' },
  ], dict);
  assert.equal(p2.state.pendingEndGame, false);
  const ch = applyChallenge(p2.state, 1, dict);
  assert.equal(ch.ok, true);
  assert.equal(ch.succeeded, false);
  assert.equal(ch.state.consecutiveScorelessTurns, 6);
  assert.equal(ch.state.status, 'finished');
  assert.equal(ch.state.endSummary.reason, 'scoreless_turns');

  // 4. Rematch preserves guestJoined and JOIN rejects finished games
  const finished = acc.state;
  const rematchState = createGame({ roomId: finished.roomId, rng: seededRng('rematch') });
  rematchState.guestJoined = false; // malicious attempt to reset guestJoined
  const remRes = applyAction(finished, { type: 'NEW_GAME', prevGameId: finished.gameId, state: rematchState }, { roomId: finished.roomId });
  assert.equal(remRes.ok, true);
  assert.equal(remRes.state.guestJoined, true);

  const finUnjoined = clone(finished);
  finUnjoined.guestJoined = false;
  assert.equal(applyAction(finUnjoined, { type: 'JOIN', name: 'Bob' }, { byPlayer: 1 }).ok, false);
});

test('review fixes: lexicons prototype safety, study nearMiss LCG balance, worker helpers', async () => {
  const { lexiconFile, lexiconLabel } = await import('../../static/scrabble/js/lexicons.js');
  const { nearMiss } = await import('../../static/scrabble/js/study.js');
  const {
    sanitizeActionsForBroadcast,
    buildServerMoveNotify,
    checkDeliverRateLimit,
    DELIVER_HOURLY_LIMIT,
    recordGlobalHiscores,
  } = await import('../../workers/scrabble-push/src/room-logic.js');

  assert.equal(lexiconFile('toString'), 'words.gz');
  assert.equal(lexiconLabel('constructor'), 'Collins');

  // Study nearMiss should mutate both positions roughly evenly on 2-letter words
  let pos0 = 0, pos1 = 0;
  for (const w of dict.words) {
    if (w.length !== 2) continue;
    const f = nearMiss(w, dict);
    if (!f) continue;
    if (f[0] !== w[0]) pos0++;
    else pos1++;
  }
  assert.ok(pos0 > 35 && pos1 > 35, `balanced 2-letter mutations (pos0=${pos0}, pos1=${pos1})`);

  // sanitizeActionsForBroadcast strips extra properties
  const clean = sanitizeActionsForBroadcast([
    { type: 'PLAY', placements: [{ row: 7, col: 7, tileId: 1, extra: 'drop' }], evil: true },
    { type: 'PASS', extra: 'drop' },
  ]);
  assert.deepEqual(clean, [
    { type: 'PLAY', placements: [{ row: 7, col: 7, tileId: 1 }] },
    { type: 'PASS' },
  ]);

  // buildServerMoveNotify ignores unjoined games and derives server copy
  const g = fresh();
  g.guestJoined = false;
  assert.equal(buildServerMoveNotify(g, 0, [{ type: 'NEW_GAME' }]), null);
  g.guestJoined = true;
  const note = buildServerMoveNotify(g, 1, [{ type: 'JOIN', name: 'Bob' }]);
  assert.match(note.title, /joined Scrabble/);

  // Deliver rate limit caps hourly fallback notifications
  const now = 1_000_000;
  const fullRec = { deliverTimestamps: Array.from({ length: DELIVER_HOURLY_LIMIT }, () => now - 1000) };
  assert.equal(checkDeliverRateLimit(fullRec, now).allowed, false);

  // recordGlobalHiscores does not dirty storage for sub-cutoff word plays
  let board = null;
  for (let i = 0; i < 15; i++) {
    board = recordGlobalHiscores(board, { gameId: `g${i}`, seq: 2, lexicon: 'nwl', wordPlay: { id: `g${i}:2`, word: 'QUIZ', score: 50 + i, playerName: 'A' } }, now + i).board;
  }
  const lowRes = recordGlobalHiscores(board, { gameId: 'low', seq: 2, lexicon: 'nwl', wordPlay: { id: 'low:2', word: 'ZA', score: 11, playerName: 'B' } }, now + 99);
  assert.equal(lowRes.changed, false);
});

test('review fixes: CloudRoomSession reconnect state + destroy abort & OnlineMode sync edge cases', async () => {
  const { CloudRoomSession } = await import('../../static/scrabble/js/cloud-room.js');
  const { OnlineMode } = await import('../../static/scrabble/js/app/online-mode.js');
  const origWS = globalThis.WebSocket;
  const origFetch = globalThis.fetch;
  let fetchCount = 0;
  const sockets = [];
  class FakeWS {
    static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
    constructor(url) { this.url = url; this.readyState = 0; this.sent = []; sockets.push(this); }
    send(m) { this.sent.push(m); }
    close() { this.readyState = 3; }
  }
  globalThis.WebSocket = FakeWS;
  globalThis.fetch = async () => { fetchCount++; return { ok: true, status: 200, json: async () => ({ ok: true }) }; };
  try {
    const states = [];
    const room = new CloudRoomSession({
      roomId: 'SYNC-1234',
      playerIndex: 0,
      isPresent: () => true,
      onConnectionChange: (s) => states.push(s),
    });
    room.start();
    const ws = sockets[0];
    ws.readyState = 1;
    ws.onopen();
    assert.equal(room.state, 'connected');
    room._onOffline();
    assert.equal(room.state, 'reconnecting');
    // Receiving PONG recovers back to connected
    ws.onmessage({ data: JSON.stringify({ type: 'PONG' }) });
    assert.equal(room.state, 'connected');

    // Destroying during an in-flight WS move must NOT fall back to HTTP POST
    const pending = room.sendActions({ baseGameId: 'g1', baseSeq: 1, actions: [{ type: 'PASS' }], finalGameId: 'g1', finalSeq: 2 });
    room.destroy();
    await assert.rejects(() => pending, /ws_/);
    assert.equal(fetchCount, 0);

    // OnlineMode: ROOM_INIT { unchanged: true } keeps & flushes outbox matching meta
    const app = Object.create(OnlineMode.prototype);
    let flushed = 0;
    app.outbox = { baseGameId: 'g1', baseSeq: 5, actions: [{ type: 'PASS' }] };
    app.canonicalState = { gameId: 'g1', seq: 6 };
    app._flushOutbox = () => { flushed++; };
    app._refreshCurrentRoom = () => { throw new Error('should not force refresh'); };
    app._handleRoomInit(null, { unchanged: true, gameId: 'g1', seq: 5 });
    assert.equal(flushed, 1);
    assert.ok(app.outbox !== null, 'outbox preserved on ROOM_INIT unchanged');

    // OnlineMode: Guest auto-joins when NEW_GAME arrives via STATE_SYNC (_handleIncomingState)
    const guestApp = Object.create(OnlineMode.prototype);
    const queued = [];
    guestApp.role = 'guest';
    guestApp.myName = 'Bob';
    guestApp.canonicalState = null;
    guestApp.outbox = null;
    guestApp._queueOnlineAction = (a) => queued.push(a);
    guestApp._presentOnlineState = () => {};
    guestApp._applySyncedState = () => { throw new Error('should queue JOIN first'); };
    const hostFresh = fresh();
    hostFresh.guestJoined = false;
    guestApp._handleIncomingState(hostFresh);
    assert.equal(queued.length, 1);
    assert.equal(queued[0].type, 'JOIN');
  } finally {
    globalThis.fetch = origFetch;
    if (origWS === undefined) delete globalThis.WebSocket;
    else globalThis.WebSocket = origWS;
  }
});

test('review fixes: board-ui pointercancel never commits drag, pinch snap-back & immediate isPrimary eviction', async () => {
  const { BoardUI } = await import('../../static/scrabble/js/board-ui.js');
  const ui = Object.create(BoardUI.prototype);
  ui.boardSize = 360;
  ui.scale = 1.01;
  ui.tx = -5;
  ui.ty = -5;
  ui.pointers = new Map();
  ui.pinchStart = null;
  ui.pan = null;
  ui.drag = null;
  ui.pending = [];
  ui.momentumRaf = null;
  ui.animTimer = null;
  ui.viewportEl = { getBoundingClientRect: () => ({ left: 0, top: 0, width: 360, height: 360 }) };
  ui.gridEl = { getBoundingClientRect: () => ({ left: -5, top: -5, right: 358, bottom: 358, width: 363, height: 363 }) };
  ui.canvasEl = { style: {}, classList: { add() {}, remove() {} } };
  ui.ghostEl = { style: {}, classList: { add() {}, remove() {} } };
  ui.zoomToggleBtn = null;
  ui._startMomentum = () => {};
  ui._clearHoverPreview = () => {};
  ui.renderBoard = () => {};
  ui.renderRack = () => {};

  // 1. Immediate eviction of recent ghost touch (<2.5s old) on new primary touch
  ui.pointers.set(77, { x: 50, y: 50, time: Date.now() - 200 });
  ui._onBoardPointerDown({ button: 0, pointerId: 78, pointerType: 'touch', isPrimary: true, clientX: 180, clientY: 180, target: { closest: () => null } });
  assert.equal(ui.pointers.size, 1);
  assert.equal(ui.pinchStart, null);

  // 2. pointercancel cancels active drag instead of dropping
  let dropped = false;
  ui._finishTileDrop = () => { dropped = true; };
  ui.drag = { pointerId: 90, active: true, source: 'rack', tile: { id: 1 }, sourceEl: null, holdTimer: null };
  ui._onGlobalPointerCancel({ pointerId: 90 });
  assert.equal(dropped, false);
  assert.equal(ui.drag, null);

  // 3. Lifting finger 1 of a tiny pinch (scale 1.01) hands off to pan and snaps to 1x on finger 2 lift
  ui.pointers.clear();
  ui.pointers.set(1, { x: 100, y: 180, time: Date.now() });
  ui.pointers.set(2, { x: 200, y: 180, time: Date.now() });
  ui.pinchStart = { dist: 100, midX: 150, midY: 180, scale: 1, tx: 0, ty: 0 };
  ui.scale = 1.01;
  ui._onGlobalPointerUp({ pointerId: 1, clientX: 100, clientY: 180 });
  assert.ok(ui.pan && ui.pan.fromPinch === true);
  ui._onGlobalPointerUp({ pointerId: 2, clientX: 200, clientY: 180 });
  assert.equal(ui.scale, 1);
});

test('v55 mobile UX: board drop-to-swap, tap-to-type auto-zoom, and ascending sound', async () => {
  const { sanitizeRelayData } = await import('../../workers/scrabble-push/src/room-logic.js');
  const { BoardUI } = await import('../../static/scrabble/js/board-ui.js');
  const { SoundFX } = await import('../../static/scrabble/js/app/sound.js');

  // 1. Unknown/removed REACTION relays are rejected
  assert.equal(sanitizeRelayData({ type: 'REACTION', payload: { emoji: '🔥' } }), null);
  assert.equal(sanitizeRelayData({ type: 'REACTION', payload: { emoji: '<script>' } }), null);

  // 2. BoardUI: drop-to-swap two pending board tiles & tap-to-type auto-zoom + reset on clearPending
  const ui = Object.create(BoardUI.prototype);
  ui.boardSize = 360;
  ui.scale = 1;
  ui.tx = 0;
  ui.ty = 0;
  ui.pointers = new Map();
  ui.pinchStart = null;
  ui.pan = null;
  ui.drag = null;
  ui.board = Array.from({ length: 15 }, () => Array(15).fill(null));
  ui.myRack = [
    { id: 1, letter: 'A', points: 1, isBlank: false },
    { id: 2, letter: 'B', points: 3, isBlank: false },
  ];
  ui.pending = [
    { row: 7, col: 7, tile: ui.myRack[0] },
    { row: 7, col: 8, tile: ui.myRack[1] },
  ];
  ui.lastTap = { time: 0, x: 0, y: 0 };
  ui.momentumRaf = null;
  ui.animTimer = null;
  ui._autoZoomedForCursor = false;
  ui.viewportEl = { getBoundingClientRect: () => ({ left: 0, top: 0, width: 360, height: 360 }) };
  ui.gridEl = { getBoundingClientRect: () => ({ left: 0, top: 0, right: 360, bottom: 360, width: 360, height: 360 }) };
  ui.rackEl = { getBoundingClientRect: () => ({ left: 0, top: 420, right: 360, bottom: 480 }) };
  ui.canvasEl = { style: {}, classList: { add() {}, remove() {} } };
  ui.ghostEl = { style: {}, classList: { add() {}, remove() {} } };
  ui.loupeEl = null;
  ui.zoomToggleBtn = null;
  ui.renderBoard = () => {};
  ui.renderRack = () => {};
  const sounds = [];
  ui.onTileSound = (k, step) => sounds.push([k, step]);

  // Drag pending tile (7,7) onto pending tile (7,8) -> swaps positions
  ui._finishTileDrop(
    { source: 'board', fromRow: 7, fromCol: 7, tile: ui.myRack[0] },
    { row: 7, col: 8 },
    180,
    180
  );
  assert.equal(ui._pendingAt(7, 8).tile.id, 1);
  assert.equal(ui._pendingAt(7, 7).tile.id, 2);
  assert.deepEqual(sounds[0], ['place', 2]);

  // Tap empty cell (5,5) at 1x -> auto-zooms to 1.65x for tap-to-type, clearPending resets back to 1x
  ui._handleBoardCellTap(5, 5, 132, 132);
  assert.equal(ui.scale, 1.65);
  assert.equal(ui._autoZoomedForCursor, true);
  ui.clearPending();
  assert.equal(ui.scale, 1);
  assert.equal(ui._autoZoomedForCursor, false);

  // 3. SoundFX ascending pitch across steps 1..7 + react sound
  const freqs = [];
  const fakeCtx = {
    state: 'running',
    currentTime: 0,
    destination: {},
    createOscillator: () => ({
      type: '',
      frequency: {
        setValueAtTime: (f) => freqs.push(f),
        exponentialRampToValueAtTime: () => {},
      },
      connect: () => {},
      start: () => {},
      stop: () => {},
    }),
    createGain: () => ({
      gain: { setValueAtTime: () => {}, exponentialRampToValueAtTime: () => {} },
      connect: () => {},
    }),
  };
  const sfx = new SoundFX();
  sfx.muted = false;
  sfx.ctx = fakeCtx;
  for (let step = 1; step <= 7; step++) sfx.play('place', step);
  for (let i = 1; i < freqs.length; i++) {
    assert.ok(freqs[i] > freqs[i - 1], `step ${i + 1} pitch rises (${freqs[i - 1]} -> ${freqs[i]})`);
  }
});

test('v57 pillars: inline AI parity + leave equity, wood SFX + sortRack, blitz clocks, seat auth & redaction', async () => {
  const { generateAllLegalMoves, evaluateLeave } = await import('../../static/scrabble/js/ai.js');
  const { validateAndScoreMove } = await import('../../static/scrabble/js/rules.js');
  const { applyPlay, serializeForPlayer, seededRng } = await import('../../static/scrabble/js/game.js');
  const { validatePlayerView } = await import('../../static/scrabble/js/state-schema.js');
  const { applyOptimisticOnlineAction } = await import('../../static/scrabble/js/replay.js');
  const { BoardUI } = await import('../../static/scrabble/js/board-ui.js');
  const { SoundFX } = await import('../../static/scrabble/js/app/sound.js');
  const {
    corsHeaders,
    generateSeatToken,
    verifySeatToken,
    sha256Hex,
    blitzActive,
    startBlitzClock,
    advanceBlitzClock,
    blitzDeadlineAt,
    nextAlarmAt,
  } = await import('../../workers/scrabble-push/src/room-logic.js');

  // 1. Pillar 1: Inline AI move scoring matches validateAndScoreMove 100% + evaluateLeave sanity
  const rng = seededRng('v57-parity');
  let st = Object.assign(createGame({ roomId: 'PARI-TY57', rng }), { guestJoined: true });
  let checked = 0;
  for (let ply = 0; ply < 8 && st.status === 'playing'; ply++) {
    const rack = st.players[st.turn].rack;
    const byId = new Map(rack.map((t) => [t.id, t]));
    const moves = generateAllLegalMoves(st.board, rack, dict, { timeBudgetMs: 500, bagLength: st.bag.length });
    assert.ok(moves.length > 0);
    for (const m of moves.slice(0, 25)) {
      const full = m.placements.map((p) => {
        const base = byId.get(p.tileId);
        return { row: p.row, col: p.col, tile: base.isBlank ? { ...base, assignedLetter: p.assignedLetter } : base };
      });
      const v = validateAndScoreMove(st.board, full, { dictionary: dict, checkWords: true });
      assert.equal(v.valid, true);
      assert.equal(m.score, v.totalScore);
      assert.equal(typeof m.equity, 'number');
      checked++;
    }
    st = applyPlay(st, st.turn, moves[0].placements, dict).state;
  }
  assert.ok(checked >= 50);
  // Blank & S leaves strongly positive; Q-without-U negative; endgame going-out bonus positive
  assert.ok(evaluateLeave([{ letter: '_', isBlank: true, points: 0 }], 40) > 20);
  assert.ok(evaluateLeave([{ letter: 'S', isBlank: false, points: 1 }], 40) > 5);
  assert.ok(evaluateLeave([{ letter: 'Q', isBlank: false, points: 10 }], 40) < -4);
  assert.ok(
    evaluateLeave([{ letter: 'Q', isBlank: false, points: 10 }, { letter: 'U', isBlank: false, points: 1 }], 40) >
    evaluateLeave([{ letter: 'Q', isBlank: false, points: 10 }], 40)
  );
  assert.equal(evaluateLeave([], 0), 14);
  assert.ok(evaluateLeave([{ letter: 'Z', isBlank: false, points: 10 }], 0) < -10);

  // 2. Pillar 3: BoardUI.sortRack (vc & az, blanks last) + SoundFX wood clacks ('shuffle', 'draw')
  const ui = Object.create(BoardUI.prototype);
  ui.myRack = [
    { id: 1, letter: 'Z', points: 10, isBlank: false },
    { id: 2, letter: '_', points: 0, isBlank: true },
    { id: 3, letter: 'O', points: 1, isBlank: false },
    { id: 4, letter: 'B', points: 3, isBlank: false },
    { id: 5, letter: 'A', points: 1, isBlank: false },
  ];
  ui.selectedRackTileId = null;
  let flipRequested = false;
  ui.renderRack = (opts) => { flipRequested = Boolean(opts?.flip); };
  ui.onRackReorder = () => {};
  assert.equal(ui.sortRack(), 'vc');
  assert.equal(flipRequested, true);
  assert.deepEqual(ui.myRack.map((t) => t.letter), ['A', 'O', 'B', 'Z', '_']);
  assert.equal(ui.sortRack(), 'az');
  assert.deepEqual(ui.myRack.map((t) => t.letter), ['A', 'B', 'O', 'Z', '_']);

  let noiseClicks = 0;
  const fakeAudio = {
    state: 'running',
    sampleRate: 44100,
    currentTime: 0,
    destination: {},
    createBuffer: (_ch, len, sr) => ({ sampleRate: sr, getChannelData: () => new Float32Array(len) }),
    createBufferSource: () => ({
      buffer: null,
      connect: () => {},
      start: () => { noiseClicks++; },
      stop: () => {},
    }),
    createBiquadFilter: () => ({
      type: '',
      frequency: { setValueAtTime: () => {} },
      Q: { setValueAtTime: () => {} },
      connect: () => {},
    }),
    createOscillator: () => ({
      type: '',
      frequency: { setValueAtTime: () => {}, exponentialRampToValueAtTime: () => {} },
      connect: () => {},
      start: () => {},
      stop: () => {},
    }),
    createGain: () => ({
      gain: { setValueAtTime: () => {}, exponentialRampToValueAtTime: () => {} },
      connect: () => {},
    }),
  };
  const sfx = new SoundFX();
  sfx.muted = false;
  sfx.ctx = fakeAudio;
  sfx.play('place', 2);
  sfx.play('shuffle');
  sfx.play('draw');
  assert.equal(noiseClicks, 6, 'place(1) + shuffle(3) + draw(2) synthesize 6 wooden noise transients');

  // 3. Pillar 4: Live Blitz Chess Clocks schema + deduction + flag-fall alarm
  const blitz = Object.assign(createGame({ roomId: 'BLIT-Z005', blitzMinutes: 5, turnLimitHours: 24, rng: seededRng('bl') }), {
    guestJoined: true,
  });
  assert.equal(blitz.blitzMinutes, 5);
  assert.equal(blitz.turnLimitHours, 0, 'blitz clock disables async turn timer');
  assert.deepEqual(blitz.clocksMs, [300000, 300000]);
  assert.equal(validateGameState(blitz), true);
  assert.equal(validatePlayerView(serializeForPlayer(blitz, 0)), true);
  assert.equal(validateGameState({ ...blitz, blitzMinutes: 7 }), false);
  assert.equal(validateGameState({ ...blitz, clocksMs: [-1, 100] }), false);

  assert.equal(blitzActive(blitz), true);
  const bc = startBlitzClock(blitz, 10000);
  const adv1 = advanceBlitzClock(blitz, bc, 25000);
  assert.equal(adv1.expired, false);
  assert.equal(adv1.clocksMs[blitz.turn], 285000);
  assert.equal(adv1.clocksMs[1 - blitz.turn], 300000);
  const advExp = advanceBlitzClock(blitz, bc, 310000);
  assert.equal(advExp.expired, true);
  assert.equal(advExp.timedOutIndex, blitz.turn);
  const bDead = blitzDeadlineAt(blitz, bc);
  assert.equal(bDead, 310000);
  assert.equal(nextAlarmAt(null, 999999, bDead), 310000);

  // 4. Pillar 5: Seat auth tokens, CORS X-Seat-Token, redaction & optimistic online actions
  const cors = corsHeaders('https://zach.se', 'https://zach.se');
  assert.match(cors['Access-Control-Allow-Headers'], /X-Seat-Token/);
  const tok = generateSeatToken();
  const hash = await sha256Hex(tok);
  assert.equal(await verifySeatToken(tok, hash), true);
  assert.equal(await verifySeatToken('0'.repeat(48), hash), false);
  assert.equal(await verifySeatToken('not-hex!', hash), false);

  const pv0 = serializeForPlayer(blitz, 0);
  assert.equal('bag' in pv0, false, 'playerView never leaks bag');
  assert.equal(pv0.players[1].rack, undefined, 'playerView never leaks opponent rack');
  assert.equal(validatePlayerView(pv0), true);

  // Optimistic PASS on redacted playerView without canonicalState/bag
  const activeSeat = blitz.turn;
  const activeView = serializeForPlayer(blitz, activeSeat);
  const optPass = applyOptimisticOnlineAction(activeView, { type: 'PASS', playerIndex: activeSeat }, { dictionary: dict });
  assert.equal(optPass.ok, true);
  assert.equal(optPass.view.turn, 1 - activeSeat);
  assert.equal(optPass.view.seq, activeView.seq + 1);
  assert.equal(validatePlayerView(optPass.view), true);
});

test('server only accepts server-dealt games, so neither player can stack a rematch bag', () => {
  // The engine itself accepts any fresh game with a valid tile set, whatever the bag order...
  const g = createGame({ roomId: 'ABCD' });
  const t = g.turn;
  const passes = Array.from({ length: 6 }, (_, i) => ({ type: 'PASS', playerIndex: i % 2 ? 1 - t : t }));
  const finished = applyActions(g, passes, {}).state;
  assert.equal(finished.status, 'finished');
  const stacked = createGame({ roomId: 'ABCD', startingPlayer: 1 });
  const all = [...stacked.players[0].rack, ...stacked.players[1].rack, ...stacked.bag];
  const rank = (x) => (x.isBlank ? 0 : x.letter === 'S' ? 1 : 2);
  all.sort((a, b) => rank(a) - rank(b));
  stacked.players[1].rack = all.slice(0, 7);
  stacked.players[0].rack = all.slice(7, 14);
  stacked.bag = all.slice(14);
  const rematch = { type: 'NEW_GAME', state: stacked, prevGameId: finished.gameId };
  const res = applyActions(finished, [rematch], { roomId: 'ABCD', byPlayer: 1 });
  assert.equal(res.ok, true);
  assert.equal(res.state.players[1].rack.filter((x) => x.isBlank).length, 2);

  // ...so the worker must refuse every NEW_GAME the client dealt, at creation and at rematch.
  assert.equal(hasClientDealtGame([rematch]), true);
  assert.equal(hasClientDealtGame([{ type: 'NEW_GAME', state: stacked }]), true);
  assert.equal(hasClientDealtGame([{ type: 'NEW_GAME', serverDeal: 'yes', state: stacked }]), true);
  assert.equal(hasClientDealtGame([{ type: 'PASS', playerIndex: 0 }, rematch]), true);
  assert.equal(hasClientDealtGame([{ type: 'NEW_GAME', serverDeal: true, prevGameId: finished.gameId }]), false);
  assert.equal(hasClientDealtGame([{ type: 'NEW_GAME', serverDeal: true, hostName: 'A', mode: 'auto' }]), false);
  assert.equal(hasClientDealtGame([{ type: 'PLAY', playerIndex: 0, placements: [] }, { type: 'PASS', playerIndex: 1 }]), false);
  assert.equal(hasClientDealtGame(null), false);
});
