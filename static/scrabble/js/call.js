// Dedicated WebRTC Video & Voice Call Manager (signaled over the active game session)

import { RTC_CONFIG } from './rtc.js?v=11';

export class MediaCallManager {
  constructor({ sendSignal, onStateChange, onLocalStream, onRemoteStream, onRemoteMediaState, onError }) {
    this.sendSignal = sendSignal;
    this.onStateChange = onStateChange;
    this.onLocalStream = onLocalStream;
    this.onRemoteStream = onRemoteStream;
    this.onRemoteMediaState = onRemoteMediaState;
    this.onError = onError;

    this.state = 'idle'; // idle | calling | incoming | connecting | active
    this.pc = null;
    this.localStream = null;
    this.remoteStream = null;
    this.audioEnabled = true;
    this.videoEnabled = true;
    this.remoteMedia = { audio: true, video: true };
    this.isInitiator = false;
    this.queuedIce = [];
  }

  _setState(next) {
    if (this.state === next) return;
    this.state = next;
    this.onStateChange?.(next);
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
    if (this.state !== 'idle') return;
    this.isInitiator = true;
    this.audioEnabled = true;
    this.videoEnabled = video;
    try {
      this.localStream = await this._acquireMedia({ video });
      this.videoEnabled = this.localStream.getVideoTracks().length > 0;
      this.onLocalStream?.(this.localStream);
      this._setState('calling');
      this.sendSignal('CALL_INVITE', { video: this.videoEnabled });
    } catch (err) {
      this.cleanup();
      this.onError?.(err?.message || 'Mic/camera permission denied');
    }
  }

  async acceptIncoming({ video = true } = {}) {
    if (this.state !== 'incoming') return;
    this.isInitiator = false;
    this.audioEnabled = true;
    this.videoEnabled = video;
    try {
      this.localStream = await this._acquireMedia({ video });
      this.videoEnabled = this.localStream.getVideoTracks().length > 0;
      this.onLocalStream?.(this.localStream);
      this._setState('connecting');
      this._createPc();
      this.sendSignal('CALL_ACCEPT', { video: this.videoEnabled });
      this.sendSignal('CALL_MEDIA_STATE', { audio: this.audioEnabled, video: this.videoEnabled });
    } catch (err) {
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
    if (!this.localStream) return false;
    const videoTracks = this.localStream.getVideoTracks();

    if (videoTracks.length > 0) {
      this.videoEnabled = !this.videoEnabled;
      for (const t of videoTracks) {
        t.enabled = this.videoEnabled;
      }
      this.sendSignal('CALL_MEDIA_STATE', { audio: this.audioEnabled, video: this.videoEnabled });
      return this.videoEnabled;
    }

    // Call started voice-only -> upgrade by adding camera track and renegotiating
    try {
      const camStream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'user', width: { ideal: 360 }, height: { ideal: 480 }, frameRate: { ideal: 24 } },
      });
      const camTrack = camStream.getVideoTracks()[0];
      if (!camTrack) return false;
      this.localStream.addTrack(camTrack);
      this.videoEnabled = true;
      this.onLocalStream?.(this.localStream);

      if (this.pc) {
        this.pc.addTrack(camTrack, this.localStream);
        await this._sendOffer();
      }
      this.sendSignal('CALL_MEDIA_STATE', { audio: this.audioEnabled, video: true });
      return true;
    } catch {
      this.onError?.('Camera unavailable');
      return false;
    }
  }

  _createPc() {
    this._closePc();
    const pc = new RTCPeerConnection(RTC_CONFIG);
    this.pc = pc;
    this.remoteStream = new MediaStream();

    if (this.localStream) {
      for (const track of this.localStream.getTracks()) {
        pc.addTrack(track, this.localStream);
      }
    }

    pc.ontrack = (evt) => {
      if (this.pc !== pc) return;
      if (evt.streams && evt.streams[0]) {
        this.remoteStream = evt.streams[0];
      } else {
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
        this._setState('active');
      } else if (st === 'failed') {
        this.onError?.('Media connection failed (NAT/firewall)');
        this.endCall(true);
      }
    };

    return pc;
  }

  async _sendOffer() {
    if (!this.pc) return;
    const offer = await this.pc.createOffer();
    await this.pc.setLocalDescription(offer);
    this.sendSignal('CALL_OFFER', { sdp: this.pc.localDescription.sdp });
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
      if (this.state !== 'idle') {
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
      this.remoteMedia = { audio: true, video: Boolean(payload?.video) };
      this.onRemoteMediaState?.(this.remoteMedia);
      this._setState('connecting');
      this._createPc();
      this.sendSignal('CALL_MEDIA_STATE', { audio: this.audioEnabled, video: this.videoEnabled });
      try {
        await this._sendOffer();
      } catch {
        this.endCall(true);
      }
      return;
    }

    if (type === 'CALL_DECLINE') {
      if (this.state === 'calling') {
        this.onError?.('Call declined');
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
      if (this.state === 'idle') return;
      if (!this.pc) this._createPc();
      try {
        await this.pc.setRemoteDescription({ type: 'offer', sdp: payload.sdp });
        await this._flushIce();
        const answer = await this.pc.createAnswer();
        await this.pc.setLocalDescription(answer);
        this.sendSignal('CALL_ANSWER', { sdp: this.pc.localDescription.sdp });
      } catch {
        this.endCall(true);
      }
      return;
    }

    if (type === 'CALL_ANSWER') {
      if (!this.pc || this.pc.signalingState !== 'have-local-offer') return;
      try {
        await this.pc.setRemoteDescription({ type: 'answer', sdp: payload.sdp });
        await this._flushIce();
      } catch {
        this.endCall(true);
      }
      return;
    }

    if (type === 'CALL_ICE') {
      if (!payload?.candidate) return;
      if (!this.pc || !this.pc.remoteDescription) {
        this.queuedIce.push(payload.candidate);
        return;
      }
      try {
        await this.pc.addIceCandidate(payload.candidate);
      } catch { /* ignore */ }
    }
  }

  _closePc() {
    this.queuedIce = [];
    if (this.pc) {
      this.pc.ontrack = null;
      this.pc.onicecandidate = null;
      this.pc.oniceconnectionstatechange = null;
      try { this.pc.close(); } catch { /* ignore */ }
      this.pc = null;
    }
  }

  cleanup() {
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
