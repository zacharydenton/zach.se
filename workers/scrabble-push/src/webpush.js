// Zero-dependency Web Push (RFC 8292 VAPID + RFC 8291 aes128gcm) using native Web Crypto API

const te = new TextEncoder();

const ALLOWED_PUSH_EXACT_HOSTS = new Set([
  'fcm.googleapis.com',
  'android.googleapis.com',
  'updates.push.services.mozilla.com',
  'web.push.apple.com',
]);

const ALLOWED_PUSH_HOST_SUFFIXES = [
  '.push.services.mozilla.com',
  '.push.apple.com',
  '.notify.windows.com',
];

const MAX_WEBPUSH_PLAINTEXT_BYTES = 3900;

export function base64UrlEncode(bytes) {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let bin = '';
  for (let i = 0; i < arr.length; i++) bin += String.fromCharCode(arr[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function base64UrlDecode(str) {
  if (typeof str !== 'string' || !/^[A-Za-z0-9_-]+={0,2}$/.test(str)) {
    throw new Error('Invalid base64url string');
  }
  const bare = str.replace(/=+$/, '');
  const pad = '='.repeat((4 - (bare.length % 4)) % 4);
  const b64 = (bare + pad).replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/**
 * Strict SSRF guard: only allow HTTPS endpoints on known browser Web Push hosts.
 */
export function isAllowedPushEndpoint(endpoint) {
  if (typeof endpoint !== 'string' || endpoint.length === 0 || endpoint.length > 2048) {
    return false;
  }
  let url;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:') return false;
  if (url.username || url.password || url.port) return false;

  const host = url.hostname.toLowerCase();
  if (ALLOWED_PUSH_EXACT_HOSTS.has(host)) return true;
  return ALLOWED_PUSH_HOST_SUFFIXES.some(
    (suffix) => host.endsWith(suffix) && host.length > suffix.length
  );
}

/**
 * Validate PushSubscription endpoint allowlist and P-256 / auth key byte lengths.
 */
export function isValidPushSubscription(sub) {
  if (!sub || typeof sub !== 'object') return false;
  if (!isAllowedPushEndpoint(sub.endpoint)) return false;
  if (!sub.keys || typeof sub.keys.p256dh !== 'string' || typeof sub.keys.auth !== 'string') {
    return false;
  }
  try {
    const p256dh = base64UrlDecode(sub.keys.p256dh);
    const auth = base64UrlDecode(sub.keys.auth);
    if (p256dh.length !== 65 || p256dh[0] !== 0x04) return false;
    if (auth.length !== 16) return false;
    return true;
  } catch {
    return false;
  }
}

/**
 * Verify that `sub` is both structurally valid and has a genuine P-256 curve point.
 */
export async function isCryptographicallyValidPushSubscription(sub) {
  if (!isValidPushSubscription(sub)) return false;
  try {
    const p256dh = base64UrlDecode(sub.keys.p256dh);
    await crypto.subtle.importKey('raw', p256dh, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
    return true;
  } catch {
    return false;
  }
}

const vapidKeyCache = new Map();

async function getVapidPrivateKey(privateKeyJwk) {
  const jwk = typeof privateKeyJwk === 'string' ? JSON.parse(privateKeyJwk) : privateKeyJwk;
  // Key cache by public coordinates rather than retaining the plaintext private scalar `d`
  const cacheKey = jwk?.x && jwk?.y ? `${jwk.x}.${jwk.y}` : 'default';
  let key = vapidKeyCache.get(cacheKey);
  if (!key) {
    key = await crypto.subtle.importKey(
      'jwk',
      jwk,
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['sign']
    );
    if (vapidKeyCache.size >= 4) vapidKeyCache.clear();
    vapidKeyCache.set(cacheKey, key);
  }
  return key;
}
function concatBytes(...arrays) {
  let total = 0;
  for (const a of arrays) total += a.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const a of arrays) {
    out.set(a, offset);
    offset += a.length;
  }
  return out;
}

async function hmacSha256(keyBytes, dataBytes) {
  const key = await crypto.subtle.importKey(
    'raw',
    keyBytes,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, dataBytes));
}

/**
 * Create a VAPID Authorization header (RFC 8292) for a push endpoint.
 */
export async function createVapidAuthHeader({ endpoint, subject, publicKeyB64, privateKeyJwk }) {
  const aud = new URL(endpoint).origin;
  const exp = Math.floor(Date.now() / 1000) + 12 * 3600;

  const headerB64 = base64UrlEncode(te.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const payloadB64 = base64UrlEncode(te.encode(JSON.stringify({ aud, exp, sub: subject })));
  const signingInput = `${headerB64}.${payloadB64}`;

  const privKey = await getVapidPrivateKey(privateKeyJwk);

  // Web Crypto ECDSA produces raw 64-byte IEEE P1363 (r || s), matching ES256 JWT
  const sig = new Uint8Array(
    await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privKey, te.encode(signingInput))
  );
  const jwt = `${signingInput}.${base64UrlEncode(sig)}`;
  return `vapid t=${jwt}, k=${publicKeyB64}`;
}

/**
 * Encrypt a Web Push payload using RFC 8291 (aes128gcm content encoding).
 */
export async function encryptWebPushPayload(subscription, payloadObj) {
  if (!isValidPushSubscription(subscription)) {
    throw new Error('Invalid PushSubscription');
  }
  const uaPublicBytes = base64UrlDecode(subscription.keys.p256dh);
  const authSecretBytes = base64UrlDecode(subscription.keys.auth);
  const plaintext = te.encode(typeof payloadObj === 'string' ? payloadObj : JSON.stringify(payloadObj));

  if (plaintext.length > MAX_WEBPUSH_PLAINTEXT_BYTES) {
    throw new Error('Web Push payload exceeds RFC 8188 single-record size limit');
  }

  const uaPublicKey = await crypto.subtle.importKey(
    'raw',
    uaPublicBytes,
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    []
  );

  // Ephemeral application server ECDH keypair + 16-byte salt
  const asKeyPair = await crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveBits']
  );
  const asPublicBytes = new Uint8Array(await crypto.subtle.exportKey('raw', asKeyPair.publicKey));
  const salt = crypto.getRandomValues(new Uint8Array(16));

  // Shared ECDH secret
  const ecdhSecret = new Uint8Array(
    await crypto.subtle.deriveBits({ name: 'ECDH', public: uaPublicKey }, asKeyPair.privateKey, 256)
  );

  // RFC 8291 Section 3.3: IKM = HKDF(salt=auth_secret, ikm=ecdh_secret, info="WebPush: info\0" || ua_pub || as_pub, L=32)
  const prkKey = await hmacSha256(authSecretBytes, ecdhSecret);
  const keyInfo = concatBytes(te.encode('WebPush: info\0'), uaPublicBytes, asPublicBytes, new Uint8Array([1]));
  const ikm = await hmacSha256(prkKey, keyInfo);

  // RFC 8291 Section 3.4: CEK (16 bytes) and Nonce (12 bytes)
  const prk = await hmacSha256(salt, ikm);
  const cek = (await hmacSha256(prk, concatBytes(te.encode('Content-Encoding: aes128gcm\0'), new Uint8Array([1])))).slice(0, 16);
  const nonce = (await hmacSha256(prk, concatBytes(te.encode('Content-Encoding: nonce\0'), new Uint8Array([1])))).slice(0, 12);

  // RFC 8188 record: plaintext || 0x02 (final record delimiter)
  const padded = concatBytes(plaintext, new Uint8Array([2]));
  const aesKey = await crypto.subtle.importKey('raw', cek, { name: 'AES-GCM' }, false, ['encrypt']);
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, aesKey, padded)
  );

  // RFC 8188 header: salt(16) || rs(4, BE=4096) || idlen(1=65) || asPublicBytes(65) || ciphertext
  const rsBytes = new Uint8Array(4);
  new DataView(rsBytes.buffer).setUint32(0, 4096, false);

  return concatBytes(salt, rsBytes, new Uint8Array([asPublicBytes.length]), asPublicBytes, ciphertext);
}

/**
 * Send a Web Push message to a PushSubscription endpoint.
 * Returns { ok, status, expired }.
 */
export async function sendWebPush({ subscription, payload, vapidPublicKey, vapidPrivateJwk, vapidSubject }) {
  if (!isValidPushSubscription(subscription)) {
    return { ok: false, status: 0, expired: true };
  }

  let body;
  try {
    body = await encryptWebPushPayload(subscription, payload);
  } catch (err) {
    if (err?.name === 'DataError') return { ok: false, status: 0, expired: true };
    throw err;
  }
  const authHeader = await createVapidAuthHeader({
    endpoint: subscription.endpoint,
    subject: vapidSubject,
    publicKeyB64: vapidPublicKey,
    privateKeyJwk: vapidPrivateJwk,
  });

  const res = await fetch(subscription.endpoint, {
    method: 'POST',
    redirect: 'manual',
    signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(5000) : undefined,
    headers: {
      Authorization: authHeader,
      'Content-Encoding': 'aes128gcm',
      'Content-Type': 'application/octet-stream',
      TTL: '86400',
      Urgency: 'high',
    },
    body,
  });

  try {
    await res.body?.cancel();
  } catch { /* ignore */ }
  const expired = res.status === 404 || res.status === 410;
  return { ok: res.ok, status: res.status, expired };
}
