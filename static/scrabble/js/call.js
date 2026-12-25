// Dedicated WebRTC Video & Voice Call Manager (signaled over the active room session)

const RTC_CONFIG = Object.freeze({
  iceServers: [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun2.l.google.com:19302' },
    { urls: 'stun:stun3.l.google.com:19302' },
    { urls: 'stun:stun4.l.google.com:19302' },
  ],
});

const CALL_RING_TIMEOUT_MS = 30000;
const PIP_MAX_VIDEO_BITRATE = 240000; // 240 kbps: crisp for a 98px PiP, friendly to slow cellular
const ICE_DISCONNECT_GRACE_MS = 4000;

export class MediaCallManager {
  constructor({ sendSignal, onStateChange, onLocalStream, onRemoteStream, onRemoteMediaState, onError, isPolite = false }) {
    this.sendSignal = sendSignal;
    this.onStateChange = onStateChange;
    this.onLocalStream = onLocalStream;
    this.onRemoteStream = onRemoteStream;
    this.onRemoteMediaState = onRemoteMediaState;
    this.onError = onError;
    this.isPolite = isPolite;

    this.state = 'idle'; // idle | calling | incoming | connecting | active
    this.pc = null;
    this.videoSender = null;
    this.videoTransceiver = null;
    this.localStream = null;
    this.remoteStream = null;
    this.audioEnabled = true;
    this.videoEnabled = true;
    this.remoteMedia = { audio: true, video: true };
    this.isInitiator = false;
    this.makingOffer = false;
    this.togglingVideo = false;
    this.ringTimer = null;
    this.iceRestartTimer = null;
    this.iceRestartAttempted = false;
    this.queuedIce = [];
    // Bumped by cleanup(): an awaited getUserMedia that resolves after its call ended is discarded
    this.gen = 0;
    this.acquiring = false;
  }

  _stopStream(stream) {
    for (const t of stream?.getTracks?.() || []) {
      try { t.stop(); } catch { /* ignore */ }
    }
  }

  /**
   * Acquire media for the current call generation. Returns null (and releases the camera/mic)
   * if the call was ended, declined, or replaced while the permission prompt was open.
   */
  async _acquireForCall({ video }) {
    const gen = this.gen;
    this.acquiring = true;
    try {
      const stream = await this._acquireMedia({ video });
      if (gen !== this.gen) {
        this._stopStream(stream);
        return null;
      }
      return stream;
    } finally {
      if (gen === this.gen) this.acquiring = false;
    }
  }

  _setState(next) {
    if (this.state === next) return;
    this.state = next;
    this.onStateChange?.(next);
  }

  _clearRingTimer() {
    if (this.ringTimer) {
      clearTimeout(this.ringTimer);
      this.ringTimer = null;
    }
  }

  async _acquireMedia({ video }) {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('Camera/mic requires HTTPS');
    }
    const constraints = {
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
      video: video
        ? {
            facingMode: 'user',
            width: { ideal: 360, max: 640 },
            height: { ideal: 480, max: 640 },
            frameRate: { ideal: 24, max: 30 },
          }
        : false,
    };

    try {
      return await navigator.mediaDevices.getUserMedia(constraints);
    } catch (err) {
      // If camera unavailable/denied, try audio-only fallback automatically
      if (video) {
        this.videoEnabled = false;
        return await navigator.mediaDevices.getUserMedia({ audio: constraints.audio, video: false });
      }
      throw err;
    }
  }

  async startCall({ video = true } = {}) {
    if (this.state !== 'idle' || this.acquiring) return;
    this.isInitiator = true;
    this.audioEnabled = true;
    this.videoEnabled = video;
    const gen = this.gen;
    try {
      const stream = await this._acquireForCall({ video });
      if (!stream) return;
      if (gen !== this.gen || this.state !== 'idle') {
        // An incoming call took over while we were asking for permission
        this._stopStream(stream);
        return;
      }
      this.localStream = stream;
      this.videoEnabled = this.localStream.getVideoTracks().length > 0;
      this.onLocalStream?.(this.localStream);
      this._setState('calling');
      if (this.sendSignal('CALL_INVITE', { video: this.videoEnabled }) === false) {
        this.cleanup();
        this.onError?.('Not connected to room');
        return;
      }

      this._clearRingTimer();
      this.ringTimer = setTimeout(() => {
        if (this.state === 'calling') {
          this.onError?.('No answer');
          this.endCall(true);
        }
      }, CALL_RING_TIMEOUT_MS);
    } catch (err) {
      if (gen !== this.gen) return;
      this.cleanup();
      this.onError?.(err?.message || 'Mic/camera permission denied');
    }
  }

  async acceptIncoming({ video = true } = {}) {
    if (this.state !== 'incoming' || this.acquiring) return;
    this.isInitiator = false;
    this.audioEnabled = true;
    this.videoEnabled = video;
    const gen = this.gen;
    try {
      const stream = await this._acquireForCall({ video });
      if (!stream) return;
      if (gen !== this.gen || this.state !== 'incoming') {
        this._stopStream(stream);
        return;
      }
      this.localStream = stream;
      this.videoEnabled = this.localStream.getVideoTracks().length > 0;
      this.onLocalStream?.(this.localStream);
      this._setState('connecting');
      this._createPc();
      if (this.sendSignal('CALL_ACCEPT', { video: this.videoEnabled }) === false) {
        this.cleanup();
        this.onError?.('Not connected to room');
        return;
      }
      this.sendSignal('CALL_MEDIA_STATE', { audio: this.audioEnabled, video: this.videoEnabled });
      this._startConnectTimer();
    } catch (err) {
      if (gen !== this.gen) return;
      this.declineIncoming();
      this.onError?.(err?.message || 'Mic/camera permission denied');
    }
  }

  declineIncoming() {
    if (this.state === 'incoming') {
      this.sendSignal('CALL_DECLINE', {});
    }
    this.cleanup();
  }

  endCall(notifyPeer = true) {
    if (notifyPeer && this.state !== 'idle') {
      this.sendSignal('CALL_END', {});
    }
    this.cleanup();
  }

  toggleAudio() {
    if (!this.localStream) return false;
    this.audioEnabled = !this.audioEnabled;
    for (const t of this.localStream.getAudioTracks()) {
      t.enabled = this.audioEnabled;
    }
    this.sendSignal('CALL_MEDIA_STATE', { audio: this.audioEnabled, video: this.videoEnabled });
    return this.audioEnabled;
  }

  async toggleVideo() {
    if (!this.localStream || this.togglingVideo) return this.videoEnabled;
    this.togglingVideo = true;
    const gen = this.gen;

    // Turning video OFF: stop camera hardware so the device camera LED turns off
    if (this.videoEnabled) {
      try {
        for (const t of this.localStream.getVideoTracks()) {
          try { t.stop(); } catch { /* ignore */ }
          this.localStream.removeTrack(t);
        }
        this.videoEnabled = false;
        if (this.videoSender) {
          try { await this.videoSender.replaceTrack(null); } catch { /* ignore */ }
        }
        if (gen !== this.gen) return false;
        this.onLocalStream?.(this.localStream);
        this.sendSignal('CALL_MEDIA_STATE', { audio: this.audioEnabled, video: false });
        return false;
      } finally {
        if (gen === this.gen) this.togglingVideo = false;
      }
    }

    // Turning video ON: re-acquire camera and reuse existing video sender/transceiver (or add + renegotiate)
    try {
      const camStream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: 'user',
          width: { ideal: 360, max: 640 },
          height: { ideal: 480, max: 640 },
          frameRate: { ideal: 24, max: 30 },
        },
      });
      const camTrack = camStream.getVideoTracks()[0];
      if (!camTrack) {
        this._stopStream(camStream);
        return false;
      }

      // Call ended or restarted while camera permission was pending
      if (gen !== this.gen || !this.localStream || this.state === 'idle') {
        this._stopStream(camStream);
        return false;
      }

      // Stop any stale video tracks before attaching the fresh one
      for (const t of this.localStream.getVideoTracks()) {
        try { t.stop(); } catch { /* ignore */ }
        this.localStream.removeTrack(t);
      }

      this.localStream.addTrack(camTrack);
      this.videoEnabled = true;
      this.onLocalStream?.(this.localStream);

      if (this.pc) {
        const pc = this.pc;
        let needsOffer = false;
        if (this.videoSender) {
          if (this.videoTransceiver && this.videoTransceiver.direction === 'recvonly') {
            this.videoTransceiver.direction = 'sendrecv';
            needsOffer = true;
          }
          await this.videoSender.replaceTrack(camTrack);
          if (gen !== this.gen || this.pc !== pc) return false;
          this._capVideoBitrate(this.videoSender);
          if (this.videoTransceiver && this.videoTransceiver.currentDirection && this.videoTransceiver.currentDirection !== 'sendrecv') {
            needsOffer = true;
          }
        } else {
          this.videoSender = pc.addTrack(camTrack, this.localStream);
          this._capVideoBitrate(this.videoSender);
          needsOffer = true;
        }
        if (needsOffer) {
          if (pc.signalingState === 'stable') {
            await this._enqueueSignal(gen, () => this._sendOffer());
          } else {
            this._pendingRenegotiation = true;
          }
        }
      }
      if (gen !== this.gen) return false;
      this.sendSignal('CALL_MEDIA_STATE', { audio: this.audioEnabled, video: true });
      return true;
    } catch {
      if (gen === this.gen) this.onError?.('Camera unavailable');
      return false;
    } finally {
      if (gen === this.gen) this.togglingVideo = false;
    }
  }

  _capVideoBitrate(sender) {
    if (!sender || typeof sender.getParameters !== 'function' || typeof sender.setParameters !== 'function') return;
    try {
      const params = sender.getParameters();
      if (!params.encodings || params.encodings.length === 0) params.encodings = [{}];
      params.encodings[0].maxBitrate = PIP_MAX_VIDEO_BITRATE;
      sender.setParameters(params).catch(() => {});
    } catch { /* ignore */ }
  }

  _clearIceRestartTimer() {
    if (this.iceRestartTimer) {
      clearTimeout(this.iceRestartTimer);
      this.iceRestartTimer = null;
    }
  }

  _startConnectTimer() {
    this._clearConnectTimer();
    const gen = this.gen;
    this.connectTimer = setTimeout(() => {
      this.connectTimer = null;
      if (gen === this.gen && this.state === 'connecting') {
        this.onError?.('Could not connect call');
        this.endCall(true);
      }
    }, 20000);
  }

  _clearConnectTimer() {
    if (this.connectTimer) {
      clearTimeout(this.connectTimer);
      this.connectTimer = null;
    }
  }

  _enqueueSignal(gen, fn) {
    const prev = this._signalChain || Promise.resolve();
    const next = prev.then(async () => {
      if (gen !== this.gen) return;
      await fn();
    });
    this._signalChain = next.catch(() => {});
    return next;
  }

  _createPc() {
    const preIce = this.queuedIce.slice();
    this._closePc();
    this.queuedIce = preIce;
    const pc = new RTCPeerConnection(RTC_CONFIG);
    this.pc = pc;
    this.remoteStream = new MediaStream();

    if (this.localStream) {
      for (const track of this.localStream.getTracks()) {
        const sender = pc.addTrack(track, this.localStream);
        if (track.kind === 'video') {
          this.videoSender = sender;
          this._capVideoBitrate(sender);
        }
      }
    }
    // Ensure a video m-line exists even for audio-only callers so a video-enabled peer can send video
    if (!this.videoSender && typeof pc.addTransceiver === 'function') {
      try {
        this.videoTransceiver = pc.addTransceiver('video', { direction: 'recvonly' });
        this.videoSender = this.videoTransceiver.sender;
      } catch { /* ignore */ }
    }

    pc.ontrack = (evt) => {
      if (this.pc !== pc) return;
      if (!this.remoteStream) this.remoteStream = new MediaStream();
      if (evt.track && !this.remoteStream.getTracks().includes(evt.track)) {
        this.remoteStream.addTrack(evt.track);
      }
      this.onRemoteStream?.(this.remoteStream);
    };

    pc.onicecandidate = (evt) => {
      if (evt.candidate && this.pc === pc) {
        this.sendSignal('CALL_ICE', {
          candidate: evt.candidate.toJSON ? evt.candidate.toJSON() : evt.candidate,
        });
      }
    };

    pc.oniceconnectionstatechange = () => {
      if (this.pc !== pc) return;
      const st = pc.iceConnectionState;
      if (st === 'connected' || st === 'completed') {
        this._clearRingTimer();
        this._clearConnectTimer();
        this._clearIceRestartTimer();
        this.iceRestartAttempted = false;
        this._setState('active');
      } else if (st === 'checking') {
        this._clearIceRestartTimer();
      } else if (st === 'disconnected') {
        // Give brief cellular handoffs 4s to self-heal before trying an ICE restart
        this._clearIceRestartTimer();
        this.iceRestartTimer = setTimeout(() => {
          this.iceRestartTimer = null;
          if (this.pc === pc && pc.iceConnectionState === 'disconnected' && !this.iceRestartAttempted && this.isInitiator) {
            this.iceRestartAttempted = true;
            this._enqueueSignal(this.gen, () => this._sendOffer({ iceRestart: true })).catch(() => {});
          }
        }, ICE_DISCONNECT_GRACE_MS);
      } else if (st === 'failed') {
        this._clearIceRestartTimer();
        if (!this.iceRestartAttempted && this.isInitiator && pc.signalingState === 'stable') {
          this.iceRestartAttempted = true;
          this._enqueueSignal(this.gen, () => this._sendOffer({ iceRestart: true })).catch(() => {
            this.onError?.('Media connection failed (NAT/firewall)');
            this.endCall(true);
          });
          return;
        }
        if (!this.isInitiator && !this.iceRestartAttempted) {
          // Give the initiator time to send an ICE restart offer before tearing down both sides
          this.iceRestartAttempted = true;
          this.iceRestartTimer = setTimeout(() => {
            this.iceRestartTimer = null;
            if (this.pc === pc && pc.iceConnectionState === 'failed') {
              this.onError?.('Media connection failed (NAT/firewall)');
              this.endCall(true);
            }
          }, 6000);
          return;
        }
        this.onError?.('Media connection failed (NAT/firewall)');
        this.endCall(true);
      }
    };

    return pc;
  }

  async _sendOffer(options = {}) {
    const pc = this.pc;
    const gen = this.gen;
    if (!pc || pc.signalingState !== 'stable') return;
    this.makingOffer = true;
    try {
      const offer = await pc.createOffer(options);
      if (gen !== this.gen || this.pc !== pc || pc.signalingState !== 'stable') return;
      await pc.setLocalDescription(offer);
      if (gen !== this.gen || this.pc !== pc) return;
      this.sendSignal('CALL_OFFER', { sdp: pc.localDescription.sdp });
    } finally {
      this.makingOffer = false;
    }
  }

  async _flushIce() {
    if (!this.pc || !this.pc.remoteDescription) return;
    const list = this.queuedIce.splice(0);
    for (const c of list) {
      try {
        await this.pc.addIceCandidate(c);
      } catch { /* ignore */ }
    }
  }

  async handleSignal(type, payload) {
    if (type === 'CALL_INVITE') {
      if (this.state === 'idle') {
        if (this.acquiring) {
          // Our call never went out (still at the permission prompt): drop it and take theirs
          this.gen += 1;
          this.acquiring = false;
        }
      } else if (this.state === 'calling') {
        // Glare: both invites are in flight. The impolite peer keeps its call; the polite one yields.
        if (!this.isPolite) return;
        this._clearRingTimer();
        this._stopStream(this.localStream);
        this.localStream = null;
        this.onLocalStream?.(null);
        this.gen += 1;
      } else {
        this.sendSignal('CALL_DECLINE', { busy: true });
        return;
      }
      this.remoteMedia = { audio: true, video: Boolean(payload?.video) };
      this.onRemoteMediaState?.(this.remoteMedia);
      this._setState('incoming');
      return;
    }

    if (type === 'CALL_ACCEPT') {
      if (this.state !== 'calling') return;
      this._clearRingTimer();
      this.remoteMedia = { audio: true, video: Boolean(payload?.video) };
      this.onRemoteMediaState?.(this.remoteMedia);
      this._setState('connecting');
      this._createPc();
      this._startConnectTimer();
      this.sendSignal('CALL_MEDIA_STATE', { audio: this.audioEnabled, video: this.videoEnabled });
      const gen = this.gen;
      try {
        await this._enqueueSignal(gen, () => this._sendOffer());
      } catch {
        if (gen === this.gen) this.endCall(true);
      }
      return;
    }

    if (type === 'CALL_DECLINE') {
      this._clearRingTimer();
      if (this.state === 'calling') {
        this.onError?.(payload?.busy ? 'Opponent is busy' : 'Call declined');
      }
      this.cleanup();
      return;
    }

    if (type === 'CALL_END') {
      this.cleanup();
      return;
    }

    if (type === 'CALL_MEDIA_STATE') {
      this.remoteMedia = {
        audio: payload?.audio !== false,
        video: Boolean(payload?.video),
      };
      this.onRemoteMediaState?.(this.remoteMedia);
      return;
    }

    if (type === 'CALL_OFFER') {
      if (this.state !== 'connecting' && this.state !== 'active') return;
      if (typeof payload?.sdp !== 'string' || !payload.sdp) return;
      const gen = this.gen;
      return this._enqueueSignal(gen, async () => {
        if (this.state !== 'connecting' && this.state !== 'active') return;
        if (!this.pc) this._createPc();
        const pc = this.pc;
        this._clearIceRestartTimer();
        try {
          // Perfect Negotiation glare handling for simultaneous camera upgrades
          const offerCollision = this.makingOffer || pc.signalingState !== 'stable';
          if (offerCollision) {
            if (!this.isPolite) return;
            if (pc.signalingState !== 'stable') {
              await pc.setLocalDescription({ type: 'rollback' });
              if (gen !== this.gen || this.pc !== pc) return;
            }
          }
          await pc.setRemoteDescription({ type: 'offer', sdp: payload.sdp });
          if (gen !== this.gen || this.pc !== pc) return;
          await this._flushIce();
          if (gen !== this.gen || this.pc !== pc) return;
          const answer = await pc.createAnswer();
          if (gen !== this.gen || this.pc !== pc) return;
          await pc.setLocalDescription(answer);
          if (gen !== this.gen || this.pc !== pc) return;
          this.sendSignal('CALL_ANSWER', { sdp: pc.localDescription.sdp });
          if (this._pendingRenegotiation && pc.signalingState === 'stable') {
            this._pendingRenegotiation = false;
            await this._sendOffer();
          }
        } catch {
          if (gen === this.gen) this.endCall(true);
        }
      });
    }

    if (type === 'CALL_ANSWER') {
      if (typeof payload?.sdp !== 'string' || !payload.sdp) return;
      const gen = this.gen;
      return this._enqueueSignal(gen, async () => {
        const pc = this.pc;
        if (!pc || pc.signalingState !== 'have-local-offer') return;
        try {
          await pc.setRemoteDescription({ type: 'answer', sdp: payload.sdp });
          if (gen !== this.gen || this.pc !== pc) return;
          await this._flushIce();
          if (gen === this.gen && this.pc === pc && this._pendingRenegotiation && pc.signalingState === 'stable') {
            this._pendingRenegotiation = false;
            await this._sendOffer();
          }
        } catch {
          if (gen === this.gen) this.endCall(true);
        }
      });
    }

    if (type === 'CALL_ICE') {
      if (this.state === 'idle' || !payload?.candidate) return;
      if (!this.pc || !this.pc.remoteDescription) {
        if (this.queuedIce.length < 100) this.queuedIce.push(payload.candidate);
        return;
      }
      try {
        await this.pc.addIceCandidate(payload.candidate);
      } catch { /* ignore */ }
    }
  }

  _closePc() {
    this._clearConnectTimer();
    this._clearIceRestartTimer();
    this.iceRestartAttempted = false;
    this._pendingRenegotiation = false;
    this.queuedIce = [];
    this.videoSender = null;
    this.videoTransceiver = null;
    this.makingOffer = false;
    if (this.pc) {
      this.pc.ontrack = null;
      this.pc.onicecandidate = null;
      this.pc.oniceconnectionstatechange = null;
      try { this.pc.close(); } catch { /* ignore */ }
      this.pc = null;
    }
  }

  cleanup() {
    this.gen += 1;
    this.acquiring = false;
    this.togglingVideo = false;
    this._clearRingTimer();
    this._closePc();
    if (this.localStream) {
      for (const t of this.localStream.getTracks()) {
        try { t.stop(); } catch { /* ignore */ }
      }
      this.localStream = null;
    }
    this.remoteStream = null;
    this.audioEnabled = true;
    this.videoEnabled = true;
    this.remoteMedia = { audio: true, video: true };
    this.onLocalStream?.(null);
    this.onRemoteStream?.(null);
    this._setState('idle');
  }
}
