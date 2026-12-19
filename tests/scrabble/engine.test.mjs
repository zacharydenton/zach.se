import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  BOARD_SIZE,
  PREMIUM,
  getPremium,
  createTileBag,
  createEmptyBoard,
  getLetterPoints,
} from '../../static/scrabble/js/constants.js';
import {
  Dictionary,
  gunzipToString,
  decodeFrontCoded,
} from '../../static/scrabble/js/dictionary.js';
import {
  validateAndScoreMove,
  findInvalidWords,
} from '../../static/scrabble/js/rules.js';
import {
  createGame,
  applyPlay,
  applySwap,
  applyPass,
  applyChallenge,
  acceptPendingEndGame,
  serializeForPlayer,
} from '../../static/scrabble/js/game.js';
import {
  MQTT_PACKET,
  encodeConnect,
  encodeSubscribe,
  encodePublish,
  encodeRemainingLength,
  decodeRemainingLength,
  decodePackets,
} from '../../static/scrabble/js/mqtt.js';
import {
  normalizeRoomCode,
  deriveRoomCrypto,
  encryptSignalPayload,
  decryptSignalPayload,
} from '../../static/scrabble/js/signaling.js';
import { generateQrMatrix, renderQrSvg } from '../../static/scrabble/js/qr.js';
import { extractWordsAtCell } from '../../static/scrabble/js/definitions.js';
import {
  base64UrlEncode,
  base64UrlDecode,
  createVapidAuthHeader,
  encryptWebPushPayload,
} from '../../workers/scrabble-push/src/webpush.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORDS_GZ_PATH = path.resolve(__dirname, '../../static/scrabble/data/words.gz');

function makeTile(id, letter, assignedLetter = undefined) {
  const isBlank = letter === '_';
  const t = { id, letter, points: isBlank ? 0 : getLetterPoints(letter), isBlank };
  if (isBlank && assignedLetter) t.assignedLetter = assignedLetter;
  return t;
}

// Deterministic LCG RNG for repeatable tests
function makeRng(seed = 42) {
  let s = seed >>> 0;
  return () => {
    s = (1664525 * s + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

let loadedDict;

test('Dictionary: decompresses words.gz and validates SOWPODS words', async () => {
  const rawGz = await fs.readFile(WORDS_GZ_PATH);
  const encoded = await gunzipToString(new Uint8Array(rawGz));
  const words = decodeFrontCoded(encoded);
  loadedDict = new Dictionary(words);

  assert.ok(loadedDict.isLoaded());
  assert.ok(loadedDict.size > 250000, `Expected >250k words, got ${loadedDict.size}`);
  for (const valid of ['AA', 'QI', 'ZA', 'XI', 'DA', 'FE', 'SCRABBLE', 'QUARTZ', 'COLOUR', 'COLOR']) {
    assert.equal(loadedDict.isValidWord(valid), true, `Expected ${valid} to be valid`);
  }
  for (const invalid of ['ZZZZZ', 'QXJ', 'A', 'NOTAREALWORDXYZ']) {
    assert.equal(loadedDict.isValidWord(invalid), false, `Expected ${invalid} to be invalid`);
  }
});

test('Constants: official 100-tile distribution and 61 premium squares', () => {
  const bag = createTileBag();
  assert.equal(bag.length, 100);
  const blanks = bag.filter((t) => t.isBlank);
  assert.equal(blanks.length, 2);
  assert.equal(blanks[0].points, 0);

  let tw = 0, dw = 0, tl = 0, dl = 0, center = 0;
  for (let r = 0; r < BOARD_SIZE; r++) {
    for (let c = 0; c < BOARD_SIZE; c++) {
      const p = getPremium(r, c);
      if (p === PREMIUM.TW) tw++;
      else if (p === PREMIUM.DW) dw++;
      else if (p === PREMIUM.TL) tl++;
      else if (p === PREMIUM.DL) dl++;
      else if (p === PREMIUM.CENTER) center++;
    }
  }
  assert.equal(tw, 8);
  assert.equal(dw, 16);
  assert.equal(tl, 12);
  assert.equal(dl, 24);
  assert.equal(center, 1);
});

test('Rules: first move validation and center DW scoring', () => {
  const board = createEmptyBoard();

  // Must cover center
  const offCenter = validateAndScoreMove(board, [
    { row: 0, col: 0, tile: makeTile(1, 'Q') },
    { row: 0, col: 1, tile: makeTile(2, 'I') },
  ]);
  assert.equal(offCenter.valid, false);

  // Must be at least 2 letters
  const singleCenter = validateAndScoreMove(board, [
    { row: 7, col: 7, tile: makeTile(1, 'A') },
  ]);
  assert.equal(singleCenter.valid, false);

  // Valid first move: QI on (7,7)-(7,8) -> (10 + 1) * 2 (center DW) = 22
  const firstMove = validateAndScoreMove(board, [
    { row: 7, col: 7, tile: makeTile(1, 'Q') },
    { row: 7, col: 8, tile: makeTile(2, 'I') },
  ]);
  assert.equal(firstMove.valid, true);
  assert.equal(firstMove.totalScore, 22);
  assert.deepEqual(firstMove.words.map((w) => w.word), ['QI']);
});

test('Rules: cross-words, multipliers only on new tiles, blank tiles, and Bingo +50', () => {
  const board = createEmptyBoard();
  // Commit CAT at (7,7)-(7,9)
  board[7][7] = makeTile(1, 'C');
  board[7][8] = makeTile(2, 'A');
  board[7][9] = makeTile(3, 'T');

  // Place S at (7,10) and O at (8,10) -> Wait: same column (col 10) forms SO (vertical) AND CATS (horizontal cross-word)
  // (7,10) is normal, (8,10) is normal
  const move = validateAndScoreMove(board, [
    { row: 7, col: 10, tile: makeTile(4, 'S') },
    { row: 8, col: 10, tile: makeTile(5, 'O') },
  ]);
  assert.equal(move.valid, true);
  // SO = 1+1 = 2; CATS = 3+1+1+1 = 6 (center DW NOT re-applied!) -> total 8
  assert.equal(move.totalScore, 8);
  assert.deepEqual(move.words.map((w) => w.word).sort(), ['CATS', 'SO']);

  // Single tile hooking both horizontally and vertically:
  // Put E at (8,9) -> below T(7,9) forms TE (vertical), left of O(8,10) forms EO? wait let's put O at (8,10) committed
  board[7][10] = makeTile(4, 'S');
  board[8][10] = makeTile(5, 'O');
  // Place T at (8,9): horizontal TO (1+1=2), vertical TT (1+1=2) -> both extracted without double counting
  const single = validateAndScoreMove(board, [
    { row: 8, col: 9, tile: makeTile(6, 'T') },
  ]);
  assert.equal(single.valid, true);
  assert.equal(single.words.length, 2);

  // Blank tile on TW square (0,0): scores 0 for blank itself, still multiplies word by 3!
  const b2 = createEmptyBoard();
  b2[0][1] = makeTile(10, 'A');
  b2[0][2] = makeTile(11, 'T');
  const blankTw = validateAndScoreMove(b2, [
    { row: 0, col: 0, tile: makeTile(12, '_', 'C') },
  ]);
  assert.equal(blankTw.valid, true);
  // Blank(0) + A(1) + T(1) = 2, multiplied by TW(3) = 6
  assert.equal(blankTw.totalScore, 6);
  assert.equal(blankTw.words[0].word, 'CAT');

  // 7-tile Bingo on empty board: QUARTZ + blank Y (QUARTZY) on (7,5)..(7,11)
  // (7,7)=CENTER(DW), (7,11)=DL -> blank Y on (7,11) still 0*2=0
  const b3 = createEmptyBoard();
  const bingo = validateAndScoreMove(b3, [
    { row: 7, col: 5, tile: makeTile(20, 'Q') }, // 10
    { row: 7, col: 6, tile: makeTile(21, 'U') }, // 1
    { row: 7, col: 7, tile: makeTile(22, 'A') }, // 1 (DW)
    { row: 7, col: 8, tile: makeTile(23, 'R') }, // 1
    { row: 7, col: 9, tile: makeTile(24, 'T') }, // 1
    { row: 7, col: 10, tile: makeTile(25, 'Z') }, // 10
    { row: 7, col: 11, tile: makeTile(26, '_', 'Y') }, // 0 (DL)
  ]);
  assert.equal(bingo.valid, true);
  assert.equal(bingo.isBingo, true);
  // (10+1+1+1+1+10+0)*2 + 50 = 48 + 50 = 98
  assert.equal(bingo.totalScore, 98);
  assert.equal(findInvalidWords(bingo.words, loadedDict).length, 0);
});

test('Game Engine: Auto-validate, Swap, Pass endgame, and Guest serialization privacy', () => {
  const rng = makeRng(123);
  let state = createGame({
    roomId: 'TEST-1234',
    hostName: 'Zach',
    guestName: 'Alex',
    mode: 'auto',
    startingPlayer: 0,
    rng,
  });

  assert.equal(state.bag.length, 86);
  assert.equal(state.players[0].rack.length, 7);
  assert.equal(state.players[1].rack.length, 7);

  // Guest serialization must NOT expose Host rack or raw tile bag
  const guestView = serializeForPlayer(state, 1);
  assert.equal(guestView.bag, undefined);
  assert.equal(guestView.bagCount, 86);
  assert.equal(guestView.players[0].rack, undefined);
  assert.equal(guestView.players[0].rackCount, 7);
  assert.equal(guestView.myRack.length, 7);

  // Force known tiles into Host rack for deterministic play test
  state.players[0].rack[0] = makeTile(200, 'Z');
  state.players[0].rack[1] = makeTile(201, 'A');
  state.players[0].rack[2] = makeTile(202, 'X');

  // Auto-validate rejects nonsense word ZAX? Wait: ZAX is a real Scrabble word! Use ZXZ
  state.players[0].rack[2] = makeTile(202, 'Z');
  const badRes = applyPlay(
    state,
    0,
    [
      { row: 7, col: 7, tileId: 200 },
      { row: 7, col: 8, tileId: 202 },
    ],
    loadedDict,
    rng
  );
  assert.equal(badRes.ok, false);
  assert.match(badRes.error, /Not in dictionary/);

  // Valid play ZA -> (10+1)*2 = 22
  const okRes = applyPlay(
    state,
    0,
    [
      { row: 7, col: 7, tileId: 200 },
      { row: 7, col: 8, tileId: 201 },
    ],
    loadedDict,
    rng
  );
  assert.equal(okRes.ok, true);
  state = okRes.state;
  assert.equal(state.players[0].score, 22);
  assert.equal(state.players[0].rack.length, 7);
  assert.equal(state.bag.length, 84);
  assert.equal(state.turn, 1);

  // Swap 2 tiles on player 1's turn: must not draw back same tile IDs
  const swapIds = [state.players[1].rack[0].id, state.players[1].rack[1].id];
  const swapRes = applySwap(state, 1, swapIds, rng);
  assert.equal(swapRes.ok, true);
  state = swapRes.state;
  for (const oldId of swapIds) {
    assert.equal(state.players[1].rack.some((t) => t.id === oldId), false);
  }
  assert.equal(state.bag.length, 84);
  assert.equal(state.consecutiveScorelessTurns, 1);

  // 5 more passes -> 6 consecutive scoreless turns -> game finished
  for (let i = 0; i < 5; i++) {
    const passRes = applyPass(state, state.turn);
    assert.equal(passRes.ok, true);
    state = passRes.state;
  }
  assert.equal(state.status, 'finished');
  assert.equal(state.endSummary.reason, 'scoreless_turns');
});

test('Game Engine: Challenge Mode (both successful and failed challenges + pending endgame)', () => {
  const rng = makeRng(999);
  let state = createGame({
    roomId: 'CHAL-0001',
    hostName: 'Host',
    guestName: 'Guest',
    mode: 'challenge',
    startingPlayer: 0,
    rng,
  });

  // Give host two Zs to bluff "ZZ"
  state.players[0].rack[0] = makeTile(300, 'Z');
  state.players[0].rack[1] = makeTile(301, 'Z');
  const bluffRes = applyPlay(
    state,
    0,
    [
      { row: 7, col: 7, tileId: 300 },
      { row: 7, col: 8, tileId: 301 },
    ],
    loadedDict,
    rng
  );
  assert.equal(bluffRes.ok, true);
  state = bluffRes.state;
  assert.equal(state.players[0].score, 40);
  assert.equal(state.lastMove.challengeable, true);

  // Guest challenges -> succeeds! Board reverted, score 0, tiles returned, bag restored to 86, Guest keeps turn
  const chalWin = applyChallenge(state, 1, loadedDict, rng);
  assert.equal(chalWin.ok, true);
  assert.equal(chalWin.succeeded, true);
  state = chalWin.state;
  assert.equal(state.board[7][7], null);
  assert.equal(state.players[0].score, 0);
  assert.equal(state.bag.length, 86);
  assert.equal(state.players[0].rack.some((t) => t.id === 300), true);
  assert.equal(state.turn, 1);

  // Guest plays valid word QI
  state.players[1].rack[0] = makeTile(400, 'Q');
  state.players[1].rack[1] = makeTile(401, 'I');
  const validPlay = applyPlay(
    state,
    1,
    [
      { row: 7, col: 7, tileId: 400 },
      { row: 7, col: 8, tileId: 401 },
    ],
    loadedDict,
    rng
  );
  assert.equal(validPlay.ok, true);
  state = validPlay.state;
  assert.equal(state.turn, 0);

  // Host challenges valid word -> fails, Host loses turn back to Guest!
  const chalLose = applyChallenge(state, 0, loadedDict, rng);
  assert.equal(chalLose.ok, true);
  assert.equal(chalLose.succeeded, false);
  state = chalLose.state;
  assert.equal(state.board[7][7].letter, 'Q');
  assert.equal(state.turn, 1);

  // Pending endgame in challenge mode: empty bag and 1 tile left on Guest rack
  state.bag = [];
  state.players[1].rack = [makeTile(402, 'S')];
  const outRes = applyPlay(state, 1, [{ row: 7, col: 9, tileId: 402 }], loadedDict, rng);
  assert.equal(outRes.ok, true);
  assert.equal(outRes.state.pendingEndGame, true);
  assert.equal(outRes.state.status, 'playing');

  // Host accepts pending end game -> game finishes & Guest receives Host's remaining rack points
  const hostRackPts = outRes.state.players[0].rack.reduce((s, t) => s + t.points, 0);
  const preGuestScore = outRes.state.players[1].score;
  const accRes = acceptPendingEndGame(outRes.state, 0);
  assert.equal(accRes.ok, true);
  assert.equal(accRes.state.status, 'finished');
  assert.equal(accRes.state.players[1].score, preGuestScore + hostRackPts);
});

test('MQTT codec: encodes and decodes CONNECT, SUBSCRIBE, and multi-byte PUBLISH packets', () => {
  // Variable-length encoding round-trip
  for (const n of [0, 127, 128, 16383, 16384, 250000]) {
    const enc = new Uint8Array(encodeRemainingLength(n));
    const dec = decodeRemainingLength(enc, 0);
    assert.equal(dec.value, n);
    assert.equal(dec.bytesRead, enc.length);
  }

  const conn = encodeConnect({ clientId: 'test-client-1', keepAlive: 30 });
  assert.equal(conn[0], 0x10);

  const sub = encodeSubscribe(1, 'zach-scrabble-v1/abc');
  assert.equal(sub[0], 0x82);

  // Publish large payload (>200 bytes to test multi-byte remaining length) + split across chunks
  const payload = new Uint8Array(300).map((_, i) => i & 0xff);
  const pub = encodePublish('zach-scrabble-v1/room1', payload);

  // Feed partial chunk first
  const part1 = decodePackets(pub.subarray(0, 50));
  assert.equal(part1.packets.length, 0);
  assert.equal(part1.remainder.length, 50);

  // Feed complete packet
  const full = decodePackets(pub);
  assert.equal(full.packets.length, 1);
  assert.equal(full.remainder.length, 0);
  assert.equal(full.packets[0].type, MQTT_PACKET.PUBLISH);
  assert.equal(full.packets[0].topic, 'zach-scrabble-v1/room1');
  assert.deepEqual(full.packets[0].payload, payload);
});

test('Signaling crypto & room normalization: AES-GCM round-trip and wrong-room rejection', async () => {
  assert.equal(normalizeRoomCode('https://zach.se/scrabble/#room=k7mx9p2q'), 'K7MX-9P2Q');
  assert.equal(normalizeRoomCode(' abcd-1234 '), 'ABCD-1234');

  const c1 = await deriveRoomCrypto('K7MX-9P2Q');
  const c2 = await deriveRoomCrypto('k7mx9p2q');
  const other = await deriveRoomCrypto('DIFF-9999');

  assert.equal(c1.topic, c2.topic);
  assert.notEqual(c1.topic, other.topic);

  const sample = { id: 'm1', from: 'p1', type: 'OFFER', payload: { sdp: 'v=0\r\n' } };
  const encrypted = await encryptSignalPayload(c1.key, sample);
  const decrypted = await decryptSignalPayload(c2.key, encrypted);
  assert.deepEqual(decrypted, sample);

  // Wrong room key must fail cleanly returning null
  const wrong = await decryptSignalPayload(other.key, encrypted);
  assert.equal(wrong, null);
});

test('QR generator: produces valid square matrix and SVG for room URL', () => {
  const url = 'https://zach.se/scrabble/#room=K7MX-9P2Q';
  const matrix = generateQrMatrix(url);
  assert.ok(matrix.length >= 25);
  assert.equal(matrix.length, matrix[0].length);
  // Top-left finder pattern corner check (7x7 black border)
  assert.equal(matrix[0][0], 1);
  assert.equal(matrix[0][6], 1);
  assert.equal(matrix[1][1], 0);
  assert.equal(matrix[3][3], 1);

  const svg = renderQrSvg(url, { size: 180 });
  assert.match(svg, /^<svg /);
  assert.match(svg, /<\/svg>$/);
});

test('Definitions: extractWordsAtCell finds intersecting horizontal and vertical words', () => {
  const board = createEmptyBoard();
  board[7][7] = makeTile(1, 'Q');
  board[7][8] = makeTile(2, 'I');
  board[8][8] = makeTile(3, 'N');

  const atQ = extractWordsAtCell(board, 7, 7);
  assert.deepEqual(atQ.map((w) => w.word), ['QI']);

  const atI = extractWordsAtCell(board, 7, 8);
  assert.deepEqual(atI.map((w) => w.word), ['QI', 'IN']);
});

test('WebPush RFC 8291 + 8292: VAPID JWT verifies and aes128gcm payload decrypts cleanly', async () => {
  // 1. Generate VAPID keypair and verify ES256 JWT signature
  const vapidKp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const vapidPubRaw = new Uint8Array(await crypto.subtle.exportKey('raw', vapidKp.publicKey));
  const vapidPrivJwk = await crypto.subtle.exportKey('jwk', vapidKp.privateKey);
  const vapidPubB64 = base64UrlEncode(vapidPubRaw);

  const auth = await createVapidAuthHeader({
    endpoint: 'https://fcm.googleapis.com/fcm/send/test-token',
    subject: 'mailto:z@chdenton.com',
    publicKeyB64: vapidPubB64,
    privateKeyJwk: vapidPrivJwk,
  });
  const m = auth.match(/^vapid t=([^,]+), k=(.+)$/);
  assert.ok(m, 'VAPID header format');
  assert.equal(m[2], vapidPubB64);
  const [hB64, pB64, sB64] = m[1].split('.');
  const verified = await crypto.subtle.verify(
    { name: 'ECDSA', hash: 'SHA-256' },
    vapidKp.publicKey,
    base64UrlDecode(sB64),
    new TextEncoder().encode(`${hB64}.${pB64}`)
  );
  assert.equal(verified, true);

  // 2. Generate simulated browser PushSubscription ECDH keypair + auth secret, encrypt & decrypt!
  const uaKp = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const uaPubRaw = new Uint8Array(await crypto.subtle.exportKey('raw', uaKp.publicKey));
  const authSecret = crypto.getRandomValues(new Uint8Array(16));
  const sub = {
    endpoint: 'https://fcm.googleapis.com/fcm/send/abc',
    keys: { p256dh: base64UrlEncode(uaPubRaw), auth: base64UrlEncode(authSecret) },
  };

  const payload = { title: 'Zach played QUARTZ (+48)', body: 'Zach 48 – 32 Bot', url: 'https://zach.se/scrabble/#room=TEST-1234' };
  const body = await encryptWebPushPayload(sub, payload);

  // Parse RFC 8188 header
  const salt = body.subarray(0, 16);
  const rs = new DataView(body.buffer, body.byteOffset + 16, 4).getUint32(0, false);
  const idLen = body[20];
  assert.equal(rs, 4096);
  assert.equal(idLen, 65);
  const asPubRaw = body.subarray(21, 21 + 65);
  const ciphertext = body.subarray(21 + 65);

  // Browser-side ECDH + HKDF + AES-128-GCM decrypt
  const asPubKey = await crypto.subtle.importKey('raw', asPubRaw, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: asPubKey }, uaKp.privateKey, 256));
  const hmac = async (k, d) => {
    const key = await crypto.subtle.importKey('raw', k, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    return new Uint8Array(await crypto.subtle.sign('HMAC', key, d));
  };
  const te = new TextEncoder();
  const prkKey = await hmac(authSecret, shared);
  const info = new Uint8Array([...te.encode('WebPush: info\0'), ...uaPubRaw, ...asPubRaw, 1]);
  const ikm = await hmac(prkKey, info);
  const prk = await hmac(salt, ikm);
  const cek = (await hmac(prk, new Uint8Array([...te.encode('Content-Encoding: aes128gcm\0'), 1]))).slice(0, 16);
  const nonce = (await hmac(prk, new Uint8Array([...te.encode('Content-Encoding: nonce\0'), 1]))).slice(0, 12);
  const aesKey = await crypto.subtle.importKey('raw', cek, { name: 'AES-GCM' }, false, ['decrypt']);
  const decrypted = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce }, aesKey, ciphertext));

  assert.equal(decrypted[decrypted.length - 1], 2); // RFC 8188 delimiter
  const parsed = JSON.parse(new TextDecoder().decode(decrypted.subarray(0, decrypted.length - 1)));
  assert.deepEqual(parsed, payload);
});
