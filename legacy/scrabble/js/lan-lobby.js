// LAN pairing screen controller: exchanges the compact WebRTC offer/answer by QR (or copy/paste)
// with zero servers, then hands the open DataChannel session to the app.
//
//   Host:  show offer QR  ->  scan guest's reply QR  ->  connected
//   Guest: scan host's QR ->  show reply QR           ->  connected

import { LanRtcSession, QrCameraScanner } from './lan-rtc.js';
import { renderQrSvg } from './qr.js';

export class LanLobby {
  constructor({ onConnected, onCancel, onToast }) {
    this.onConnected = onConnected;
    this.onCancel = onCancel;
    this.onToast = onToast;

    this.tabHost = document.getElementById('lan-tab-host');
    this.tabJoin = document.getElementById('lan-tab-join');
    this.stepLabel = document.getElementById('lan-step-label');
    this.qrPanel = document.getElementById('lan-qr-panel');
    this.qrWrap = document.getElementById('lan-qr-wrap');
    this.copyBtn = document.getElementById('lan-copy-btn');
    this.scanReplyBtn = document.getElementById('lan-next-scan-btn');
    this.scanPanel = document.getElementById('lan-scan-panel');
    this.scanVideo = document.getElementById('lan-scan-video');
    this.pasteForm = document.getElementById('lan-paste-form');
    this.codeInput = document.getElementById('lan-code-input');
    this.cancelBtn = document.getElementById('lan-cancel-btn');

    this.session = null;
    this.scanner = null;
    this.role = 'host';
    this.name = 'Player';
    this.mode = 'auto';
    this.hostOnly = false;
    this.currentCode = '';
    this.busy = false;
    this.attempt = 0; // bumped on every reset so stale async steps are ignored

    this.tabHost?.addEventListener('click', () => this._selectRole('host'));
    this.tabJoin?.addEventListener('click', () => this._selectRole('join'));
    this.copyBtn?.addEventListener('click', () => this._copyCode());
    this.scanReplyBtn?.addEventListener('click', () => this._startScanning());
    this.cancelBtn?.addEventListener('click', () => {
      this.close();
      this.onCancel?.();
    });
    this.pasteForm?.addEventListener('submit', (e) => {
      e.preventDefault();
      const code = (this.codeInput.value || '').trim();
      if (code) this._handleCode(code);
    });
  }

  /**
   * Open the pairing screen. `hostOnly` locks the host tab (resuming a saved LAN game as host).
   */
  open({ role = 'host', name = 'Player', mode = 'auto', hostOnly = false } = {}) {
    this.name = name;
    this.mode = mode;
    this.hostOnly = hostOnly;
    this.tabJoin?.classList.toggle('hidden', hostOnly);
    this._selectRole(hostOnly ? 'host' : role);
  }

  close() {
    this._reset();
  }

  _reset() {
    this.attempt += 1;
    this.busy = false;
    this.scanner?.stop();
    this.scanner = null;
    this.session?.destroy();
    this.session = null;
    this.currentCode = '';
    this.qrWrap.replaceChildren();
    this.codeInput.value = '';
    this.qrPanel.classList.add('hidden');
    this.scanPanel.classList.add('hidden');
    this.scanReplyBtn.classList.add('hidden');
    this.pasteForm.classList.add('hidden');
  }

  setStep(text) {
    this._setStep(text);
  }

  _setStep(text) {
    this.stepLabel.textContent = text;
  }

  _selectRole(role) {
    this.role = role;
    this.tabHost?.classList.toggle('active', role === 'host');
    this.tabJoin?.classList.toggle('active', role === 'join');
    this.tabHost?.setAttribute('aria-selected', String(role === 'host'));
    this.tabJoin?.setAttribute('aria-selected', String(role === 'join'));
    this._reset();
    this._newSession();
    if (role === 'host') this._startHost();
    else this._startJoin();
  }

  _newSession() {
    const attempt = this.attempt;
    this.session = new LanRtcSession({
      onOpen: () => {
        if (attempt !== this.attempt) return;
        this.scanner?.stop();
        const session = this.session;
        const info = { session, role: this.role === 'host' ? 'host' : 'guest', peerName: this.peerName, mode: this.mode };
        // Hand the live session over; the app now owns it (don't destroy it on reset)
        this.session = null;
        this._reset();
        this.onConnected?.(info);
      },
      onError: (msg) => {
        if (attempt !== this.attempt) return;
        this.busy = false;
        this._setStep(msg);
        this.onToast?.(msg);
        this.pasteForm.classList.remove('hidden');
        if (this.role === 'host' && this.currentCode) {
          this.qrPanel.classList.remove('hidden');
        }
      },
    });
  }

  async _startHost() {
    const attempt = this.attempt;
    this._setStep('Creating invite…');
    try {
      const code = await this.session.createOfferCode({ name: this.name, mode: this.mode });
      if (attempt !== this.attempt) return;
      this._showCode(code);
      this._setStep('Opponent: Join LAN and scan this');
      this.scanReplyBtn.classList.remove('hidden');
      this.pasteForm.classList.remove('hidden');
      this.codeInput.placeholder = 'Or paste reply code';
    } catch (err) {
      if (attempt !== this.attempt) return;
      this._setStep(err?.message || 'Could not create LAN invite');
    }
  }

  _startJoin() {
    this._setStep("Scan the host's code");
    this.pasteForm.classList.remove('hidden');
    this.codeInput.placeholder = 'Or paste LAN code';
    this._startScanning();
  }

  async _startScanning() {
    this.qrPanel.classList.add('hidden');
    this.scanPanel.classList.remove('hidden');
    this.scanner?.stop();
    const attempt = this.attempt;
    this.scanner = new QrCameraScanner({
      videoEl: this.scanVideo,
      onDetected: (code) => {
        if (attempt === this.attempt) this._handleCode(code);
      },
      onError: (msg) => {
        if (attempt !== this.attempt) return;
        this.scanPanel.classList.add('hidden');
        if (this.role === 'host' && this.currentCode) this.qrPanel.classList.remove('hidden');
        this._setStep(msg);
      },
    });
    await this.scanner.start();
  }

  async _handleCode(code) {
    if (this.busy || !this.session) return;
    this.busy = true;
    const attempt = this.attempt;
    this.scanner?.stop();
    this.scanPanel.classList.add('hidden');
    try {
      if (this.role === 'host') {
        const { guestName } = await this.session.acceptAnswerCode(code);
        if (attempt !== this.attempt) return;
        this.peerName = guestName;
        this.qrPanel.classList.add('hidden');
        this.pasteForm.classList.add('hidden');
        this._setStep('Connecting…');
      } else {
        const { answerCode, hostName, mode } = await this.session.acceptOfferAndCreateAnswerCode(code, { name: this.name });
        if (attempt !== this.attempt) return;
        this.peerName = hostName;
        this.mode = mode;
        this._showCode(answerCode);
        this.pasteForm.classList.add('hidden');
        this._setStep('Host: tap Scan reply and scan this');
      }
    } catch (err) {
      if (attempt !== this.attempt) return;
      this.busy = false;
      this._setStep(err?.message || 'Invalid LAN code');
      this.onToast?.('Invalid LAN code');
      if (this.role === 'host') {
        this.qrPanel.classList.remove('hidden');
      } else {
        this._startScanning();
      }
    }
  }

  _showCode(code) {
    this.currentCode = code;
    this.qrWrap.innerHTML = renderQrSvg(code, { size: 232 });
    this.qrPanel.classList.remove('hidden');
  }

  async _copyCode() {
    if (!this.currentCode) return;
    try {
      await navigator.clipboard.writeText(this.currentCode);
      this.onToast?.('Code copied');
    } catch {
      this.pasteForm.classList.remove('hidden');
      this.codeInput.value = this.currentCode;
      this.codeInput.select();
      this.onToast?.('Copy the code from the box');
    }
  }
}
