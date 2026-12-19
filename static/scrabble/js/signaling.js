// Encrypted, multi-broker public room signaling over MQTT-over-WSS + same-origin BroadcastChannel

import { MqttWsClient } from './mqtt.js';

export const PUBLIC_MQTT_BROKERS = Object.freeze([
  'wss://broker.emqx.io:8084/mqtt',
  'wss://broker.hivemq.com:8884/mqtt',
]);

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export function generateRoomCode() {
  const rand = new Uint8Array(8);
  crypto.getRandomValues(rand);
  let out = '';
  for (let i = 0; i < 8; i++) {
    if (i === 4) out += '-';
    out += CODE_ALPHABET[rand[i] % CODE_ALPHABET.length];
  }
  return out;
}

export function normalizeRoomCode(input) {
  if (!input || typeof input !== 'string') return '';
  let str = input.trim();

  // Extract from full URL if pasted
  const hashMatch = str.match(/[#?&]room=([A-Za-z0-9_-]+)/i);
  if (hashMatch) str = hashMatch[1];

  const clean = str.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!clean) return '';
  if (clean.length === 8) {
    return `${clean.slice(0, 4)}-${clean.slice(4)}`;
  }
  return clean.slice(0, 24);
}

export function getRoomFromLocation(loc = window.location) {
  const hash = (loc.hash || '').replace(/^#/, '');
  if (hash) {
    const params = new URLSearchParams(hash);
    const r = params.get('room');
    if (r) return normalizeRoomCode(r);
  }
  const search = (loc.search || '').replace(/^\?/, '');
  if (search) {
    const params = new URLSearchParams(search);
    const r = params.get('room');
    if (r) return normalizeRoomCode(r);
  }
  return '';
}

export function buildRoomUrl(roomId, loc = window.location) {
  const base = `${loc.origin}${loc.pathname}`;
  return `${base}#room=${encodeURIComponent(normalizeRoomCode(roomId))}`;
}

export function generatePeerId() {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function toHex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

// Pure-JS SHA-256 fallback for non-secure HTTP contexts (e.g. Tailscale/LAN IP dev servers)
function sha256Fallback(data) {
  const K = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ];
  const bitLen = data.length * 8;
  const padLen = ((56 - ((data.length + 1) % 64)) + 64) % 64;
  const buf = new Uint8Array(data.length + 1 + padLen + 8);
  buf.set(data);
  buf[data.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(buf.length - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(buf.length - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
  let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
  const w = new Uint32Array(64);
  const rotr = (x, n) => (x >>> n) | (x << (32 - n));

  for (let i = 0; i < buf.length; i += 64) {
    for (let t = 0; t < 16; t++) w[t] = view.getUint32(i + t * 4, false);
    for (let t = 16; t < 64; t++) {
      const s0 = rotr(w[t - 15], 7) ^ rotr(w[t - 15], 18) ^ (w[t - 15] >>> 3);
      const s1 = rotr(w[t - 2], 17) ^ rotr(w[t - 2], 19) ^ (w[t - 2] >>> 10);
      w[t] = (w[t - 16] + s0 + w[t - 7] + s1) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let t = 0; t < 64; t++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + K[t] + w[t]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + temp1) >>> 0;
      d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }
  const out = new Uint8Array(32);
  const ov = new DataView(out.buffer);
  [h0, h1, h2, h3, h4, h5, h6, h7].forEach((val, idx) => ov.setUint32(idx * 4, val, false));
  return out;
}

/**
 * Derive an opaque MQTT topic hash and a 256-bit AES-GCM key from the roomId.
 * Falls back gracefully when crypto.subtle is unavailable (e.g. plain-HTTP LAN/Tailscale IP).
 */
export async function deriveRoomCrypto(roomId) {
  const norm = normalizeRoomCode(roomId);
  const topicInput = textEncoder.encode(`zach.se/scrabble/v1/topic:${norm}`);
  const isBrowserHttp =
    typeof window !== 'undefined' && window.location?.protocol === 'http:';
  const subtle = !isBrowserHttp ? globalThis.crypto?.subtle : null;

  if (!subtle) {
    const topicDigest = sha256Fallback(topicInput);
    return {
      topic: `zach-scrabble-v1/${toHex(topicDigest).slice(0, 32)}`,
      key: null,
    };
  }

  const topicDigest = new Uint8Array(await subtle.digest('SHA-256', topicInput));
  const keyDigest = await subtle.digest(
    'SHA-256',
    textEncoder.encode(`zach.se/scrabble/v1/key:${norm}`)
  );
  const key = await subtle.importKey(
    'raw',
    keyDigest,
    { name: 'AES-GCM' },
    false,
    ['encrypt', 'decrypt']
  );

  return {
    topic: `zach-scrabble-v1/${toHex(topicDigest).slice(0, 32)}`,
    key,
  };
}

export async function encryptSignalPayload(key, obj) {
  const plain = textEncoder.encode(JSON.stringify(obj));
  if (!key || !globalThis.crypto?.subtle) {
    const out = new Uint8Array(1 + plain.length);
    out[0] = 0x00; // Plain HTTP fallback envelope
    out.set(plain, 1);
    return out;
  }
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plain)
  );
  const combined = new Uint8Array(1 + iv.length + cipher.length);
  combined[0] = 0x01; // AES-256-GCM envelope
  combined.set(iv, 1);
  combined.set(cipher, 1 + iv.length);
  return combined;
}

export async function decryptSignalPayload(key, bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 2) return null;
  try {
    const version = bytes[0];
    if (version === 0x00) {
      return JSON.parse(textDecoder.decode(bytes.subarray(1)));
    }
    if (version === 0x01 && key && globalThis.crypto?.subtle && bytes.length >= 14) {
      const iv = bytes.subarray(1, 13);
      const cipher = bytes.subarray(13);
      const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, cipher);
      return JSON.parse(textDecoder.decode(plain));
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Multi-broker encrypted signaling channel for a single room.
 * Uses public MQTT-over-WSS relays in parallel + same-origin BroadcastChannel.
 */
export class RoomSignaling {
  constructor(roomId, peerId, { brokers = PUBLIC_MQTT_BROKERS, onMessage, onStatus } = {}) {
    this.roomId = normalizeRoomCode(roomId);
    this.peerId = peerId;
    this.brokers = brokers;
    this.onMessage = onMessage;
    this.onStatus = onStatus;

    this.topic = null;
    this.key = null;
    this.clients = [];
    this.bc = null;
    this.seenIds = new Set();
    this.closed = false;
    this.connectedBrokers = 0;
    this.pendingOutgoing = [];
  }

  async open() {
    if (this.closed) return;
    const derived = await deriveRoomCrypto(this.roomId);
    if (this.closed) return;
    this.topic = derived.topic;
    this.key = derived.key;

    // 1. Same-origin BroadcastChannel fast-path (great for local multi-tab play)
    if (typeof BroadcastChannel !== 'undefined') {
      try {
        this.bc = new BroadcastChannel(`scrabble-bc-${this.topic}`);
        this.bc.onmessage = (evt) => {
          if (evt.data instanceof Uint8Array) {
            this._handleIncomingBytes(evt.data);
          } else if (evt.data instanceof ArrayBuffer) {
            this._handleIncomingBytes(new Uint8Array(evt.data));
          }
        };
      } catch {
        this.bc = null;
      }
    }

    // 2. Connect to public MQTT-over-WSS brokers in parallel
    for (let i = 0; i < this.brokers.length; i++) {
      const url = this.brokers[i];
      const client = new MqttWsClient(url, {
        clientId: `zscr_${this.peerId}_${i}_${Math.floor(Math.random() * 9999)}`,
        topic: this.topic,
        onConnect: () => {
          if (this.closed) return;
          this.connectedBrokers++;
          this._emitStatus();
          // Flush queued messages on newly connected broker
          for (const bytes of this.pendingOutgoing) {
            client.publish(this.topic, bytes);
          }
        },
        onMessage: (_topic, payload) => {
          if (this.closed) return;
          this._handleIncomingBytes(payload);
        },
        onClose: (_c, wasConnected) => {
          if (wasConnected) {
            this.connectedBrokers = Math.max(0, this.connectedBrokers - 1);
            this._emitStatus();
          }
        },
      });
      this.clients.push(client);
      client.connect();
    }

    this._emitStatus();
  }

  _emitStatus() {
    this.onStatus?.({
      connectedBrokers: this.connectedBrokers,
      totalBrokers: this.brokers.length,
    });
  }

  async send(type, payload = {}) {
    if (this.closed || !this.topic) return;
    const msgId = `${this.peerId}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
    const envelope = {
      id: msgId,
      from: this.peerId,
      type,
      payload,
    };
    const encrypted = await encryptSignalPayload(this.key, envelope);
    if (this.closed) return;

    this._markSeen(msgId);

    // Send on BroadcastChannel
    try {
      this.bc?.postMessage(encrypted);
    } catch {
      // Ignore
    }

    // Publish to all currently connected MQTT brokers
    let sentAny = false;
    for (const client of this.clients) {
      if (client.publish(this.topic, encrypted)) {
        sentAny = true;
      }
    }

    if (!sentAny) {
      // Buffer briefly until first broker connects (cap at 12)
      this.pendingOutgoing.push(encrypted);
      if (this.pendingOutgoing.length > 12) this.pendingOutgoing.shift();
    }
  }

  async _handleIncomingBytes(bytes) {
    if (this.closed || !this.topic) return;
    const msg = await decryptSignalPayload(this.key, bytes);
    if (!msg || !msg.id || !msg.from || msg.from === this.peerId) return;
    if (this.seenIds.has(msg.id)) return;
    this._markSeen(msg.id);
    this.onMessage?.(msg);
  }

  _markSeen(id) {
    this.seenIds.add(id);
    if (this.seenIds.size > 500) {
      const first = this.seenIds.values().next().value;
      this.seenIds.delete(first);
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.pendingOutgoing = [];
    for (const client of this.clients) {
      client.close();
    }
    this.clients = [];
    try {
      this.bc?.close();
    } catch {
      // Ignore
    }
    this.bc = null;
  }
}
