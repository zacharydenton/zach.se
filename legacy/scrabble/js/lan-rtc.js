// Serverless Offline LAN WebRTC DataChannel (zero internet, zero STUN/signaling server)
// Compacts RFC 8841 DataChannel SDP + local host ICE candidates into a ~160-char QR payload.

function bytesToB64Url(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64UrlToBytes(str) {
  const pad = '='.repeat((4 - (str.length % 4)) % 4);
  const b64 = (str + pad).replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function hexColonToBytes(hexColon) {
  const parts = hexColon.trim().split(':');
  if (parts.length !== 32) throw new Error('Invalid SHA-256 fingerprint');
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) {
    const v = parseInt(parts[i], 16);
    if (Number.isNaN(v)) throw new Error('Invalid hex in fingerprint');
    out[i] = v;
  }
  return out;
}

function bytesToHexColon(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0').toUpperCase()).join(':');
}

function isPrivateIpv4(ip) {
  return (
    ip.startsWith('192.168.') ||
    ip.startsWith('10.') ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(ip) ||
    ip.startsWith('169.254.')
  );
}

function isIpv4(ip) {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(ip);
}

const ICE_TOKEN_RE = /^[A-Za-z0-9+/]{4,256}$/;

// Candidate address: IPv4, IPv6 (hex + colons, optional zone-free), or an mDNS `.local` name
function isCandidateHost(ip) {
  if (isIpv4(ip)) return ip.split('.').every((o) => Number(o) <= 255);
  if (/^[0-9A-Fa-f:]{2,39}$/.test(ip) && ip.includes(':')) return true;
  return /^[A-Za-z0-9-]{1,63}\.local$/.test(ip);
}

function candidateRank(ip) {
  if (isPrivateIpv4(ip)) return 0;
  if (isIpv4(ip)) return 1;
  if (ip.endsWith('.local')) return 2;
  return 3; // IPv6
}

/**
 * Compact a DataChannel SDP + host ICE candidates into a short QR-friendly string (~150-220 chars).
 */
export function encodeLanSignal({ role, sdp, name = 'Player', mode = 'auto' }) {
  const lines = String(sdp || '').split(/\r?\n/);
  let ufrag = '';
  let pwd = '';
  let fp = '';
  let mid = '0';
  let setup = 'actpass';
  let sctpPort = '5000';
  const rawCands = [];

  for (const line of lines) {
    if (line.startsWith('a=ice-ufrag:')) ufrag = line.slice(12).trim();
    else if (line.startsWith('a=ice-pwd:')) pwd = line.slice(10).trim();
    else if (line.startsWith('a=fingerprint:sha-256 ')) fp = line.slice(22).trim();
    else if (line.startsWith('a=mid:')) mid = line.slice(6).trim();
    else if (line.startsWith('a=setup:')) setup = line.slice(8).trim();
    else if (line.startsWith('a=sctp-port:')) sctpPort = line.slice(12).trim();
    else if (line.startsWith('a=candidate:')) {
      // a=candidate:<foundation> <comp> <proto> <prio> <ip> <port> typ <type> ...
      const parts = line.slice(12).trim().split(/\s+/);
      const proto = (parts[2] || '').toLowerCase();
      const rawIp = parts[4] || '';
      const ip = rawIp.includes('%') ? rawIp.split('%')[0] : rawIp;
      const port = Number(parts[5]);
      const typIdx = parts.indexOf('typ');
      const typ = typIdx >= 0 ? parts[typIdx + 1] : '';
      if (
        proto === 'udp' &&
        (typ === 'host' || typ === 'srflx') &&
        ip &&
        isCandidateHost(ip) &&
        ip !== '127.0.0.1' &&
        ip !== '::1' &&
        ip !== '0.0.0.0' &&
        Number.isInteger(port) &&
        port > 0 &&
        port < 65536
      ) {
        rawCands.push({ ip, port });
      }
    }
  }

  if (!ufrag || !pwd || !fp) {
    throw new Error('Incomplete WebRTC SDP');
  }

  // Deduplicate and prioritize LAN IPv4 -> mDNS .local -> IPv6 (max 3 keeps QR super crisp)
  const seen = new Set();
  const cands = [];
  rawCands.sort((a, b) => candidateRank(a.ip) - candidateRank(b.ip));
  for (const c of rawCands) {
    const key = `${c.ip}:${c.port}`;
    if (seen.has(key)) continue;
    seen.add(key);
    cands.push(c.ip.includes(':') ? `[${c.ip}]:${c.port}` : `${c.ip}:${c.port}`);
    if (cands.length >= 3) break;
  }

  if (cands.length === 0) {
    throw new Error('No local network address found for LAN pairing');
  }

  const fpB64 = bytesToB64Url(hexColonToBytes(fp));
  const roleCode = role === 'answer' ? 'A' : 'O';
  const setupCode = setup === 'active' ? 'a' : setup === 'passive' ? 'p' : 'x';
  const safeName = String(name || 'Player').replace(/[|\r\n]/g, '').trim().slice(0, 16) || 'Player';
  const modeCode = mode === 'challenge' ? 'c' : 'a';

  return [
    'SL1',
    roleCode,
    ufrag,
    pwd,
    fpB64,
    mid,
    setupCode,
    sctpPort,
    cands.join(','),
    safeName,
    modeCode,
  ].join('|');
}

/**
 * Reconstruct a spec-compliant RFC 8841 DataChannel SDP from decoded compact fields.
 */
export function reconstructLanSdp({ ufrag, pwd, fpHex, mid = '0', setup = 'actpass', sctpPort = '5000', candidates = [] }) {
  const lines = [
    'v=0',
    'o=- 0 2 IN IP4 127.0.0.1',
    's=-',
    't=0 0',
    `a=group:BUNDLE ${mid}`,
    'a=msid-semantic: WMS',
    'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
    'c=IN IP4 0.0.0.0',
    `a=ice-ufrag:${ufrag}`,
    `a=ice-pwd:${pwd}`,
    'a=ice-options:trickle',
    `a=fingerprint:sha-256 ${fpHex}`,
    `a=setup:${setup}`,
    `a=mid:${mid}`,
    `a=sctp-port:${sctpPort}`,
    'a=max-message-size:262144',
  ];

  candidates.forEach((c, idx) => {
    const prio = 2122260223 - idx * 256;
    lines.push(`a=candidate:${idx + 1} 1 udp ${prio} ${c.ip} ${c.port} typ host`);
  });
  lines.push('a=end-of-candidates');

  return lines.join('\r\n') + '\r\n';
}

/**
 * Decode a compact SL1|... LAN QR/text code back into `{ role, name, mode, sdp, candidates }`.
 */
export function decodeLanSignal(raw) {
  const text = String(raw || '').trim();
  const parts = text.split('|');
  if (parts.length !== 11 || parts[0] !== 'SL1') {
    throw new Error('Invalid LAN code');
  }

  const [, roleCode, ufrag, pwd, fpB64, mid, setupCode, sctpPort, candsCsv, rawName, modeCode] = parts;
  if (roleCode !== 'O' && roleCode !== 'A') throw new Error('Invalid LAN role');
  if (!ufrag || !pwd || !fpB64) throw new Error('Missing ICE/DTLS fields');
  // Every field is spliced into SDP lines: allow only the token characters the specs permit
  if (!ICE_TOKEN_RE.test(ufrag) || !ICE_TOKEN_RE.test(pwd)) throw new Error('Invalid ICE credentials');
  if (!/^[A-Za-z0-9_-]{43}$/.test(fpB64)) throw new Error('Invalid fingerprint');
  if (mid && !/^[A-Za-z0-9_.-]{1,16}$/.test(mid)) throw new Error('Invalid mid');
  if (sctpPort && !/^\d{1,5}$/.test(sctpPort)) throw new Error('Invalid SCTP port');
  if (!['a', 'p', 'x'].includes(setupCode)) throw new Error('Invalid DTLS setup');
  const name = String(rawName || '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 16);

  const fpBytes = b64UrlToBytes(fpB64);
  if (fpBytes.length !== 32) throw new Error('Invalid fingerprint length');
  const fpHex = bytesToHexColon(fpBytes);

  const setup = setupCode === 'a' ? 'active' : setupCode === 'p' ? 'passive' : 'actpass';
  const candidates = [];
  if (candsCsv) {
    for (const token of candsCsv.split(',')) {
      const t = token.trim();
      if (!t) continue;
      let ip = '';
      let portStr = '';
      if (t.startsWith('[')) {
        const close = t.indexOf(']:');
        if (close > 1) {
          ip = t.slice(1, close);
          portStr = t.slice(close + 2);
        }
      } else {
        const colon = t.lastIndexOf(':');
        if (colon > 0) {
          ip = t.slice(0, colon);
          portStr = t.slice(colon + 1);
        }
      }
      const port = Number(portStr);
      if (isCandidateHost(ip) && /^\d{1,5}$/.test(portStr) && port > 0 && port < 65536) {
        candidates.push({ ip, port });
      }
    }
  }

  const sdp = reconstructLanSdp({
    ufrag,
    pwd,
    fpHex,
    mid: mid || '0',
    setup,
    sctpPort: sctpPort || '5000',
    candidates,
  });

  return {
    role: roleCode === 'A' ? 'answer' : 'offer',
    name: name || 'Player',
    mode: modeCode === 'c' ? 'challenge' : 'auto',
    candidates,
    sdp,
  };
}

/**
 * Wait briefly for local host ICE candidates without relying on any STUN/internet server.
 */
function waitForLocalIce(pc, { afterFirstMs = 550, maxWaitMs = 1800 } = {}) {
  return new Promise((resolve) => {
    if (pc.iceGatheringState === 'complete') {
      resolve();
      return;
    }
    let done = false;
    let firstTimer = null;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(maxTimer);
      if (firstTimer) clearTimeout(firstTimer);
      pc.removeEventListener('icegatheringstatechange', onGather);
      pc.removeEventListener('icecandidate', onCand);
      resolve();
    };
    const onGather = () => {
      if (pc.iceGatheringState === 'complete') finish();
    };
    const onCand = (e) => {
      if (!e.candidate) {
        finish();
      } else if (!firstTimer) {
        firstTimer = setTimeout(finish, afterFirstMs);
      }
    };
    const maxTimer = setTimeout(finish, maxWaitMs);
    pc.addEventListener('icegatheringstatechange', onGather);
    pc.addEventListener('icecandidate', onCand);
  });
}

/**
 * Direct peer-to-peer LAN WebRTC DataChannel session (zero STUN, zero internet).
 */
export class LanRtcSession {
  constructor({ onOpen, onMessage, onClose, onError }) {
    this.onOpen = onOpen;
    this.onMessage = onMessage;
    this.onClose = onClose;
    this.onError = onError;
    this.pc = null;
    this.dc = null;
    this.closed = false;
  }

  _initPc() {
    this._closePc();
    // Empty iceServers: gather only local LAN / Wi-Fi / Hotspot host candidates (100% offline)
    const pc = new RTCPeerConnection({ iceServers: [] });
    this.pc = pc;

    pc.oniceconnectionstatechange = () => {
      if (this.pc !== pc || this.closed) return;
      if (pc.iceConnectionState === 'failed') {
        if (this.opened) {
          this.onClose?.();
        } else {
          this.onError?.('LAN connection failed (ensure both devices are on the same Wi-Fi or hotspot)');
        }
      } else if (pc.iceConnectionState === 'disconnected' && !this.opened) {
        this.onError?.('LAN connection failed (ensure both devices are on the same Wi-Fi or hotspot)');
      }
    };
    return pc;
  }

  _bindDataChannel(dc) {
    this.dc = dc;
    this.opened = false;
    const fireOpen = () => {
      if (this.closed || this.opened || this.dc !== dc) return;
      this.opened = true;
      this.onOpen?.();
    };
    dc.onopen = fireOpen;
    dc.onmessage = (evt) => {
      if (this.closed) return;
      try {
        const msg = JSON.parse(evt.data);
        this.onMessage?.(msg);
      } catch { /* ignore */ }
    };
    dc.onclose = () => {
      if (!this.closed) this.onClose?.();
    };
    dc.onerror = () => {
      if (!this.closed) this.onError?.('LAN data channel error');
    };
    if (dc.readyState === 'open') {
      queueMicrotask(fireOpen);
    }
  }

  async createOfferCode({ name, mode = 'auto' }) {
    const pc = this._initPc();
    const dc = pc.createDataChannel('scrabble', { ordered: true });
    this._bindDataChannel(dc);

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await waitForLocalIce(pc);

    return encodeLanSignal({
      role: 'offer',
      sdp: pc.localDescription.sdp,
      name,
      mode,
    });
  }

  async acceptOfferAndCreateAnswerCode(offerCode, { name }) {
    const decoded = decodeLanSignal(offerCode);
    if (decoded.role !== 'offer') {
      throw new Error('Expected host invite QR/code');
    }

    const pc = this._initPc();
    pc.ondatachannel = (evt) => {
      if (this.pc === pc && evt.channel) {
        this._bindDataChannel(evt.channel);
      }
    };

    await pc.setRemoteDescription({ type: 'offer', sdp: decoded.sdp });
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    await waitForLocalIce(pc);

    const answerCode = encodeLanSignal({
      role: 'answer',
      sdp: pc.localDescription.sdp,
      name,
      mode: decoded.mode,
    });

    return {
      answerCode,
      hostName: decoded.name,
      mode: decoded.mode,
    };
  }

  async acceptAnswerCode(answerCode) {
    if (!this.pc) throw new Error('No active LAN offer');
    const decoded = decodeLanSignal(answerCode);
    if (decoded.role !== 'answer') {
      throw new Error('Expected guest reply QR/code');
    }
    await this.pc.setRemoteDescription({ type: 'answer', sdp: decoded.sdp });
    return { guestName: decoded.name };
  }

  send(type, payload = {}) {
    if (this.dc?.readyState !== 'open') return false;
    try {
      this.dc.send(JSON.stringify({ type, payload }));
      return true;
    } catch {
      return false;
    }
  }

  _closePc() {
    if (this.dc) {
      this.dc.onopen = null;
      this.dc.onmessage = null;
      this.dc.onclose = null;
      this.dc.onerror = null;
      try { this.dc.close(); } catch { /* ignore */ }
      this.dc = null;
    }
    if (this.pc) {
      this.pc.ondatachannel = null;
      this.pc.oniceconnectionstatechange = null;
      try { this.pc.close(); } catch { /* ignore */ }
      this.pc = null;
    }
  }

  destroy() {
    this.closed = true;
    this._closePc();
  }
}

/**
 * Offline-capable camera QR code scanner using native BarcodeDetector with vendored jsQR fallback.
 */
export class QrCameraScanner {
  constructor({ videoEl, onDetected, onError }) {
    this.videoEl = videoEl;
    this.onDetected = onDetected;
    this.onError = onError;
    this.stream = null;
    this.timer = null;
    this.running = false;
    this.canvas = null;
    this.ctx = null;
    this.detector = null;
    this.jsQrFn = null;
    this.gen = 0;
  }

  async start() {
    this.stop();
    const gen = this.gen;
    if (!navigator.mediaDevices?.getUserMedia) {
      this.onError?.('Camera unavailable — use Copy/Paste below');
      return false;
    }

    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: { ideal: 'environment' },
          width: { ideal: 640 },
          height: { ideal: 640 },
        },
        audio: false,
      });
    } catch {
      if (gen === this.gen) this.onError?.('Camera permission denied — use Copy/Paste below');
      return false;
    }
    if (gen !== this.gen) {
      // stop() was called (e.g. Back) while the permission prompt was open: release the camera
      for (const t of stream.getTracks()) {
        try { t.stop(); } catch { /* ignore */ }
      }
      return false;
    }
    this.stream = stream;

    this.videoEl.srcObject = this.stream;
    await this.videoEl.play().catch(() => {});

    // Prefer native BarcodeDetector when available; fall back to offline vendored jsQR (iOS Safari)
    if (typeof window !== 'undefined' && 'BarcodeDetector' in window) {
      try {
        const supported = await window.BarcodeDetector.getSupportedFormats();
        if (supported.includes('qr_code')) {
          this.detector = new window.BarcodeDetector({ formats: ['qr_code'] });
        }
      } catch {
        this.detector = null;
      }
    }

    if (!this.detector && !this.jsQrFn) {
      try {
        const mod = await import('./vendor/jsqr.js');
        this.jsQrFn = mod.default;
      } catch {
        if (gen !== this.gen) return false;
        this.onError?.('QR decoder unavailable — use Copy/Paste below');
        this.stop();
        return false;
      }
    }

    if (gen !== this.gen) return false;

    this.canvas = document.createElement('canvas');
    this.ctx = this.canvas.getContext('2d', { willReadFrequently: true });
    this.running = true;

    const scanFrame = async () => {
      if (!this.running || gen !== this.gen) return;
      try {
        const vw = this.videoEl.videoWidth;
        const vh = this.videoEl.videoHeight;
        if (vw > 0 && vh > 0) {
          let codeText = null;
          if (this.detector) {
            const found = await this.detector.detect(this.videoEl);
            if (!this.running || gen !== this.gen) return;
            if (found?.length > 0 && found[0].rawValue) {
              codeText = found[0].rawValue;
            }
          } else if (this.jsQrFn) {
            const maxDim = 480;
            const scale = Math.min(1, maxDim / Math.max(vw, vh));
            const w = Math.round(vw * scale);
            const h = Math.round(vh * scale);
            if (this.canvas.width !== w || this.canvas.height !== h) {
              this.canvas.width = w;
              this.canvas.height = h;
            }
            this.ctx.drawImage(this.videoEl, 0, 0, w, h);
            const img = this.ctx.getImageData(0, 0, w, h);
            const decoded = this.jsQrFn(img.data, w, h, { inversionAttempts: 'dontInvert' });
            if (decoded?.data) codeText = decoded.data;
          }

          if (codeText && codeText.startsWith('SL1|')) {
            this.stop();
            this.onDetected?.(codeText);
            return;
          }
        }
      } catch { /* ignore transient frame errors */ }

      if (this.running && gen === this.gen) {
        this.timer = setTimeout(scanFrame, 130);
      }
    };

    this.timer = setTimeout(scanFrame, 180);
    return true;
  }

  stop() {
    this.gen += 1;
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.stream) {
      for (const t of this.stream.getTracks()) {
        try { t.stop(); } catch { /* ignore */ }
      }
      this.stream = null;
    }
    if (this.videoEl) {
      this.videoEl.srcObject = null;
    }
  }
}
