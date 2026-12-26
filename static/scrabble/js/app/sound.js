import { MUTE_KEY } from './util.js';

export const HAPTICS_KEY = 'zach_scrabble_haptics';

// Android/Chrome use navigator.vibrate patterns. iOS Safari has no vibration API, but toggling a
// native <input type="checkbox" switch> (iOS 18+) plays the system haptic, so iOS gets ticks instead.
const HAPTICS = {
  place: { vibrate: 10, ticks: 1 },
  snap: { vibrate: 4, ticks: 0 },
  remove: { vibrate: 6, ticks: 1 },
  submit: { vibrate: [12, 22, 14], ticks: 2, gap: 110 },
  bingo: { vibrate: [14, 22, 14, 22, 24], ticks: 4, gap: 85 },
  error: { vibrate: [18, 28, 18], ticks: 3, gap: 45 },
  turn: { vibrate: [10, 40, 10], ticks: 2, gap: 140 },
  react: { vibrate: 8, ticks: 1 },
};

const isIos = typeof navigator !== 'undefined' &&
  (/iP(hone|ad|od)/.test(navigator.userAgent || '') ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1));

function iosTick() {
  try {
    const label = document.createElement('label');
    label.ariaHidden = 'true';
    label.style.display = 'none';
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.setAttribute('switch', '');
    label.appendChild(input);
    document.head.appendChild(label);
    label.click();
    label.remove();
  } catch { /* unsupported */ }
}

export class SoundFX {
  constructor() {
    this.ctx = null;
    try {
      this.muted = localStorage.getItem(MUTE_KEY) === '1';
    } catch {
      this.muted = false;
    }
    try {
      this.hapticsOn = localStorage.getItem(HAPTICS_KEY) !== '0';
    } catch {
      this.hapticsOn = true;
    }
  }

  setHaptics(on) {
    this.hapticsOn = Boolean(on);
    try { localStorage.setItem(HAPTICS_KEY, this.hapticsOn ? '1' : '0'); } catch { /* ignore */ }
  }

  /** Haptic feedback; independent of the sound mute so silent mode still feels the board. */
  haptic(kind) {
    if (!this.hapticsOn) return;
    const h = HAPTICS[kind];
    if (!h) return;
    if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
      try { navigator.vibrate(h.vibrate); } catch { /* ignore */ }
      return;
    }
    if (!isIos || !h.ticks) return;
    iosTick();
    for (let i = 1; i < h.ticks; i++) setTimeout(iosTick, i * (h.gap || 100));
  }

  toggleMute() {
    this.muted = !this.muted;
    try { localStorage.setItem(MUTE_KEY, this.muted ? '1' : '0'); } catch { /* ignore */ }
    return this.muted;
  }

  _ensureCtx() {
    if (this.muted) return null;
    if (!this.ctx && typeof AudioContext !== 'undefined') {
      try {
        this.ctx = new AudioContext();
      } catch {
        return null;
      }
    }
    if (this.ctx && this.ctx.state !== 'running') {
      try {
        this.ctx.resume().catch(() => {});
      } catch { /* ignore */ }
    }
    return this.ctx;
  }

  play(kind, step = 1) {
    this.haptic(kind);

    const ctx = this._ensureCtx();
    if (!ctx) return;
    if (ctx.state !== 'running') {
      const issuedAt = Date.now();
      try {
        ctx.resume().then(() => {
          if (!this.muted && ctx.state === 'running' && Date.now() - issuedAt < 250) {
            this._playTone(ctx, kind, step);
          }
        }).catch(() => {});
      } catch { /* ignore */ }
      return;
    }
    this._playTone(ctx, kind, step);
  }

  _playTone(ctx, kind, step = 1) {
    const now = ctx.currentTime;
    if (kind === 'place' || kind === 'select') {
      // Crisp wooden click transient + warm low body; ascending pentatonic cadence across placements 1..7
      const PLACE_PITCHES = [360, 404, 453, 508, 570, 640, 720];
      const idx = Math.max(0, Math.min(PLACE_PITCHES.length - 1, (Number(step) || 1) - 1));
      const startFreq = kind === 'place' ? PLACE_PITCHES[idx] : 520;
      const endFreq = kind === 'place' ? Math.round(startFreq * 0.37) : 210;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(startFreq, now);
      osc.frequency.exponentialRampToValueAtTime(endFreq, now + 0.042);
      gain.gain.setValueAtTime(kind === 'place' ? 0.095 : 0.065, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.046);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now);
      osc.stop(now + 0.05);
    } else if (kind === 'react') {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(440, now);
      osc.frequency.exponentialRampToValueAtTime(780, now + 0.065);
      gain.gain.setValueAtTime(0.06, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.08);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now);
      osc.stop(now + 0.085);
    } else if (kind === 'remove') {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(300, now);
      osc.frequency.exponentialRampToValueAtTime(190, now + 0.04);
      gain.gain.setValueAtTime(0.05, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.045);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now);
      osc.stop(now + 0.05);
    } else if (kind === 'error') {
      [210, 165].forEach((freq, idx) => {
        const o = ctx.createOscillator();
        const g = ctx.createGain();
        o.type = 'triangle';
        o.frequency.setValueAtTime(freq, now + idx * 0.075);
        g.gain.setValueAtTime(0.07, now + idx * 0.075);
        g.gain.exponentialRampToValueAtTime(0.001, now + idx * 0.075 + 0.09);
        o.connect(g);
        g.connect(ctx.destination);
        o.start(now + idx * 0.075);
        o.stop(now + idx * 0.075 + 0.1);
      });
    } else if (kind === 'bingo') {
      [523.25, 659.25, 783.99, 1046.5].forEach((freq, idx) => {
        const o = ctx.createOscillator();
        const g = ctx.createGain();
        o.type = 'sine';
        o.frequency.setValueAtTime(freq, now + idx * 0.075);
        g.gain.setValueAtTime(0.075, now + idx * 0.075);
        g.gain.exponentialRampToValueAtTime(0.001, now + idx * 0.075 + 0.26);
        o.connect(g);
        g.connect(ctx.destination);
        o.start(now + idx * 0.075);
        o.stop(now + idx * 0.075 + 0.28);
      });
    } else if (kind === 'submit' || kind === 'turn') {
      const notes = kind === 'submit' ? [523.25, 659.25] : [440, 587.33];
      notes.forEach((freq, idx) => {
        const o = ctx.createOscillator();
        const g = ctx.createGain();
        o.type = 'sine';
        o.frequency.setValueAtTime(freq, now + idx * 0.085);
        g.gain.setValueAtTime(0.07, now + idx * 0.085);
        g.gain.exponentialRampToValueAtTime(0.001, now + idx * 0.085 + 0.22);
        o.connect(g);
        g.connect(ctx.destination);
        o.start(now + idx * 0.085);
        o.stop(now + idx * 0.085 + 0.24);
      });
    }
  }
}
