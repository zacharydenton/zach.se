// Direct WebRTC DataChannel transport with Google STUN, trickle ICE,
// automatic mobile reconnect, and encrypted relay fallback for Symmetric NAT / CGNAT.

import { RoomSignaling, generatePeerId } from './signaling.js?v=5';

export const RTC_CONFIG = Object.freeze({
  iceServers: [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun2.l.google.com:19302' },
    { urls: 'stun:stun3.l.google.com:19302' },
    { urls: 'stun:stun4.l.google.com:19302' },
  ],
});

const HELLO_INTERVAL_MS = 1500;
const HEARTBEAT_INTERVAL_MS = 9000;
const HEARTBEAT_TIMEOUT_MS = 24000;
const ICE_FALLBACK_TIMEOUT_MS = 7000;

export class ScrabbleRtcSession {
  constructor({
    roomId,
    role, // 'host' | 'guest'
    onStateChange,
    onRelayStatus,
    onMessage,
  }) {
    this.roomId = roomId;
    this.role = role;
    this.peerId = generatePeerId();
    this.onStateChange = onStateChange;
    this.onRelayStatus = onRelayStatus;
    this.onMessage = onMessage;

    this.signaling = null;
    this.pc = null;
    this.dc = null;
    this.transport = 'none'; // 'none' | 'webrtc' | 'relay'
    this.state = 'idle'; // idle | waiting | connecting | connected | reconnecting | closed
    this.currentOfferId = null;
    this.remotePeerId = null;
    this.remoteAttempt = -1;
    this.localAttempt = 1;
    this.queuedIceByOffer = new Map();
    this.helloTimer = null;
    this.heartbeatTimer = null;
    this.disconnectGraceTimer = null;
    this.iceFallbackTimer = null;
    this.lastActivityAt = Date.now();
    this.destroyed = false;

    this._onVisibilityChange = this._handleVisibilityChange.bind(this);
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this._onVisibilityChange);
    }
  }

  async start() {
    if (this.destroyed) return;
    this._setState('waiting');
    await this._openSignaling();
  }

  _setState(next) {
    if (this.state === next) return;
    this.state = next;
    this.onStateChange?.(next);
  }

  async _openSignaling() {
    this._closeSignaling();
    this.signaling = new RoomSignaling(this.roomId, this.peerId, {
      onMessage: (msg) => this._handleSignal(msg),
      onStatus: (status) => this.onRelayStatus?.(status),
    });
    await this.signaling.open();
    if (this.destroyed) return;

    const sendHello = () => {
      if (this.destroyed || this.state === 'connected') return;
      this.signaling?.send('HELLO', { role: this.role, attempt: this.localAttempt });
    };
    sendHello();
    this.helloTimer = setInterval(sendHello, HELLO_INTERVAL_MS);
  }

  _stopHello() {
    if (this.helloTimer) {
      clearInterval(this.helloTimer);
      this.helloTimer = null;
    }
  }

  _closeSignaling() {
    this._stopHello();
    if (this.signaling) {
      this.signaling.close();
      this.signaling = null;
    }
  }

  _clearIceFallbackTimer() {
    if (this.iceFallbackTimer) {
      clearTimeout(this.iceFallbackTimer);
      this.iceFallbackTimer = null;
    }
  }

  _armIceFallbackTimer(targetPeerId) {
    this._clearIceFallbackTimer();
    this.iceFallbackTimer = setTimeout(() => {
      this.iceFallbackTimer = null;
      if (this.destroyed || this.state === 'connected') return;
      // Direct UDP hole-punching blocked (e.g. cellular Symmetric NAT) -> engage encrypted relay fallback
      this._activateRelayTransport(targetPeerId, true);
    }, ICE_FALLBACK_TIMEOUT_MS);
  }

  _activateRelayTransport(targetPeerId, notifyPeer) {
    if (this.destroyed || this.transport === 'webrtc') return;
    this._clearIceFallbackTimer();
    this._stopHello();
    this._resetPeerConnection();
    this.remotePeerId = targetPeerId;
    this.transport = 'relay';
    this.lastActivityAt = Date.now();
    if (notifyPeer && this.signaling) {
      this.signaling.send('RELAY_READY', { target: targetPeerId });
    }
    this._setState('connected');
    this._startHeartbeat();
  }

  async _handleSignal(msg) {
    if (this.destroyed) return;
    const { from, type, payload } = msg;

    // Encrypted relay-fallback application messages
    if (type === 'APP_MSG') {
      if (payload.target && payload.target !== this.peerId) return;
      this.lastActivityAt = Date.now();
      if (this.transport !== 'webrtc' && this.state !== 'connected') {
        this._activateRelayTransport(from, false);
      }
      const inner = payload.data;
      if (!inner) return;
      if (inner.type === '__PING') {
        this._sendInternal({ type: '__PONG' });
        return;
      }
      if (inner.type === '__PONG') return;
      this.onMessage?.(inner);
      return;
    }

    if (type === 'RELAY_READY') {
      if (payload.target && payload.target !== this.peerId) return;
      if (this.transport !== 'webrtc') {
        this._activateRelayTransport(from, false);
      }
      return;
    }

    if (type === 'HELLO') {
      const attempt = payload?.attempt ?? 0;
      if (this.role === 'host') {
        if (this.state === 'connected' && this.remotePeerId === from && attempt <= this.remoteAttempt) {
          return;
        }
        const isNewPeerOrAttempt =
          this.remotePeerId !== from ||
          attempt > this.remoteAttempt ||
          !this.pc ||
          this.pc.connectionState === 'failed' ||
          this.pc.connectionState === 'closed';
        if (isNewPeerOrAttempt && this.transport !== 'relay') {
          this.remotePeerId = from;
          this.remoteAttempt = attempt;
          await this._initiateOffer(from);
        } else if (this.transport === 'relay') {
          // Guest reloaded while host was on relay -> re-establish relay cleanly
          this.remotePeerId = from;
          this.remoteAttempt = attempt;
          this.signaling?.send('RELAY_READY', { target: from });
        }
      } else if (this.role === 'guest' && payload?.role === 'host' && this.state !== 'connected') {
        this.signaling?.send('HELLO', { role: 'guest', attempt: this.localAttempt });
      }
      return;
    }

    if (type === 'OFFER' && this.role === 'guest') {
      if (payload.target && payload.target !== this.peerId) return;
      if (this.state === 'connected' && this.transport === 'webrtc') return;
      this.remotePeerId = from;
      await this._acceptOffer(from, payload);
      return;
    }

    if (type === 'ANSWER' && this.role === 'host') {
      if (payload.target && payload.target !== this.peerId) return;
      if (!this.pc || payload.offerId !== this.currentOfferId) return;
      if (this.pc.signalingState !== 'have-local-offer') return;
      try {
        await this.pc.setRemoteDescription({ type: 'answer', sdp: payload.sdp });
        await this._flushRemoteIce(payload.offerId);
      } catch {
        // Fallback timer will handle if needed
      }
      return;
    }

    if (type === 'ICE') {
      if (payload.target && payload.target !== this.peerId) return;
      if (!payload.candidate || !payload.offerId) return;
      if (!this.pc || payload.offerId !== this.currentOfferId || !this.pc.remoteDescription) {
        let list = this.queuedIceByOffer.get(payload.offerId);
        if (!list) {
          list = [];
          this.queuedIceByOffer.set(payload.offerId, list);
          if (this.queuedIceByOffer.size > 8) {
            const oldest = this.queuedIceByOffer.keys().next().value;
            this.queuedIceByOffer.delete(oldest);
          }
        }
        list.push(payload.candidate);
        return;
      }
      try {
        await this.pc.addIceCandidate(payload.candidate);
      } catch {
        // Ignore stale ICE candidate
      }
    }
  }

  _resetPeerConnection() {
    this._clearIceFallbackTimer();
    if (this.disconnectGraceTimer) {
      clearTimeout(this.disconnectGraceTimer);
      this.disconnectGraceTimer = null;
    }
    if (this.dc) {
      this.dc.onopen = null;
      this.dc.onmessage = null;
      this.dc.onclose = null;
      this.dc.onerror = null;
      try { this.dc.close(); } catch { /* ignore */ }
      this.dc = null;
    }
    if (this.pc) {
      this.pc.onicecandidate = null;
      this.pc.oniceconnectionstatechange = null;
      this.pc.onconnectionstatechange = null;
      this.pc.ondatachannel = null;
      try { this.pc.close(); } catch { /* ignore */ }
      this.pc = null;
    }
  }

  _createPeerConnection(targetPeerId, offerId) {
    this._resetPeerConnection();
    this.currentOfferId = offerId;
    const pc = new RTCPeerConnection(RTC_CONFIG);
    this.pc = pc;

    pc.onicecandidate = (evt) => {
      if (evt.candidate && this.signaling && !this.destroyed) {
        this.signaling.send('ICE', {
          target: targetPeerId,
          offerId,
          candidate: evt.candidate.toJSON ? evt.candidate.toJSON() : evt.candidate,
        });
      }
    };

    const handleConnectionHealth = () => {
      if (this.destroyed || this.pc !== pc) return;
      const ice = pc.iceConnectionState;
      const conn = pc.connectionState;
      if (ice === 'failed' || conn === 'failed') {
        if (this.state !== 'connected') {
          this._activateRelayTransport(targetPeerId, true);
        } else {
          this._triggerReconnect();
        }
      } else if (conn === 'closed' && this.state === 'connected' && this.transport === 'webrtc') {
        this._triggerReconnect();
      } else if (ice === 'disconnected' || conn === 'disconnected') {
        if (!this.disconnectGraceTimer) {
          this.disconnectGraceTimer = setTimeout(() => {
            this.disconnectGraceTimer = null;
            if (
              !this.destroyed &&
              this.pc === pc &&
              (pc.iceConnectionState === 'disconnected' || pc.connectionState === 'disconnected')
            ) {
              this._triggerReconnect();
            }
          }, 6000);
        }
      } else if (ice === 'connected' || ice === 'completed' || conn === 'connected') {
        if (this.disconnectGraceTimer) {
          clearTimeout(this.disconnectGraceTimer);
          this.disconnectGraceTimer = null;
        }
      }
    };

    pc.oniceconnectionstatechange = handleConnectionHealth;
    pc.onconnectionstatechange = handleConnectionHealth;

    this._armIceFallbackTimer(targetPeerId);
    return pc;
  }

  _attachDataChannel(dc) {
    this.dc = dc;
    dc.onopen = () => {
      if (this.destroyed || this.dc !== dc) return;
      this._clearIceFallbackTimer();
      this.transport = 'webrtc';
      this.lastActivityAt = Date.now();
      this._setState('connected');
      // Direct P2P WebRTC is open — close public signaling sockets cleanly
      this._closeSignaling();
      this._startHeartbeat();
    };

    dc.onmessage = (evt) => {
      if (this.destroyed || this.dc !== dc) return;
      this.lastActivityAt = Date.now();
      let msg;
      try {
        msg = JSON.parse(evt.data);
      } catch {
        return;
      }
      if (msg.type === '__PING') {
        this._sendInternal({ type: '__PONG' });
        return;
      }
      if (msg.type === '__PONG') return;
      this.onMessage?.(msg);
    };

    dc.onclose = () => {
      if (this.destroyed || this.dc !== dc) return;
      if (this.transport === 'webrtc') {
        this._triggerReconnect();
      }
    };

    dc.onerror = () => {
      if (this.destroyed || this.dc !== dc) return;
      if (this.transport === 'webrtc' && dc.readyState !== 'open') {
        this._triggerReconnect();
      }
    };
  }

  async _initiateOffer(targetPeerId) {
    this._setState(this.state === 'reconnecting' ? 'reconnecting' : 'connecting');
    const offerId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const pc = this._createPeerConnection(targetPeerId, offerId);
    const dc = pc.createDataChannel('scrabble', { ordered: true });
    this._attachDataChannel(dc);

    try {
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      this.signaling?.send('OFFER', {
        target: targetPeerId,
        offerId,
        sdp: pc.localDescription.sdp,
      });
    } catch {
      this._resetPeerConnection();
    }
  }

  async _acceptOffer(hostPeerId, payload) {
    this._setState(this.state === 'reconnecting' ? 'reconnecting' : 'connecting');
    const pc = this._createPeerConnection(hostPeerId, payload.offerId);
    pc.ondatachannel = (evt) => {
      if (this.destroyed || this.pc !== pc) return;
      this._attachDataChannel(evt.channel);
    };

    try {
      await pc.setRemoteDescription({ type: 'offer', sdp: payload.sdp });
      await this._flushRemoteIce(payload.offerId);
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      this.signaling?.send('ANSWER', {
        target: hostPeerId,
        offerId: payload.offerId,
        sdp: pc.localDescription.sdp,
      });
    } catch {
      this._resetPeerConnection();
    }
  }

  async _flushRemoteIce(offerId) {
    if (!this.pc || !this.pc.remoteDescription) return;
    const queued = this.queuedIceByOffer.get(offerId);
    if (!queued || queued.length === 0) return;
    this.queuedIceByOffer.delete(offerId);
    for (const c of queued) {
      try {
        await this.pc.addIceCandidate(c);
      } catch {
        // Ignore
      }
    }
  }

  _startHeartbeat() {
    this._stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      if (this.destroyed || this.state !== 'connected') return;
      if (Date.now() - this.lastActivityAt > HEARTBEAT_TIMEOUT_MS) {
        this._triggerReconnect();
        return;
      }
      this._sendInternal({ type: '__PING' });
    }, HEARTBEAT_INTERVAL_MS);
  }

  _stopHeartbeat() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  _handleVisibilityChange() {
    if (this.destroyed || document.visibilityState !== 'visible') return;
    if (this.state === 'connected') {
      if (this.transport === 'webrtc') {
        if (!this.dc || this.dc.readyState !== 'open') {
          this._triggerReconnect();
        } else {
          this._sendInternal({ type: '__PING' });
        }
      } else if (this.transport === 'relay') {
        if (!this.signaling || this.signaling.connectedBrokers === 0) {
          this._triggerReconnect();
        } else {
          this._sendInternal({ type: '__PING' });
        }
      }
    } else if (this.state === 'waiting' || this.state === 'connecting' || this.state === 'reconnecting') {
      if (!this.signaling || this.signaling.connectedBrokers === 0) {
        this._openSignaling();
      } else {
        this.signaling.send('HELLO', { role: this.role, attempt: this.localAttempt });
      }
    }
  }

  _triggerReconnect() {
    if (this.destroyed || this.state === 'reconnecting') return;
    this._stopHeartbeat();
    this._resetPeerConnection();
    this.transport = 'none';
    this.remotePeerId = null;
    this.localAttempt += 1;
    this._setState('reconnecting');
    this._openSignaling();
  }

  _sendInternal(obj) {
    if (this.transport === 'webrtc') {
      if (!this.dc || this.dc.readyState !== 'open') return false;
      try {
        this.dc.send(JSON.stringify(obj));
        return true;
      } catch {
        return false;
      }
    }
    if (this.transport === 'relay' && this.signaling) {
      this.signaling.send('APP_MSG', { target: this.remotePeerId, data: obj });
      return true;
    }
    return false;
  }

  send(type, payload = {}) {
    return this._sendInternal({ type, payload });
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this._onVisibilityChange);
    }
    this._stopHeartbeat();
    this._closeSignaling();
    this._resetPeerConnection();
    this.transport = 'none';
    this._setState('closed');
  }
}
