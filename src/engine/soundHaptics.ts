import type { Move } from 'chess.js';

export type SoundEffect =
  | 'move'
  | 'capture'
  | 'castle'
  | 'check'
  | 'solve'
  | 'wrong'
  | 'tick'
  | 'swipe'
  | 'holdConfirm'
  | 'toggle';

const STORAGE_KEY = 'elo_go_upp_sound';

class ViennaAcousticEngine {
  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private noiseBuffer: AudioBuffer | null = null;
  private enabled: boolean = true;
  private tickAlt = false;
  private listeners = new Set<(enabled: boolean) => void>();

  constructor() {
    try {
      const saved = localStorage.getItem(STORAGE_KEY);
      if (saved === 'false') this.enabled = false;
    } catch {
      // ignore storage errors
    }
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  setEnabled(next: boolean): void {
    this.enabled = next;
    try {
      localStorage.setItem(STORAGE_KEY, String(next));
    } catch {
      // ignore
    }
    for (const cb of this.listeners) cb(next);
  }

  toggleEnabled(): boolean {
    const next = !this.enabled;
    this.setEnabled(next);
    if (next) this.play('toggle');
    return next;
  }

  onEnabledChange(cb: (enabled: boolean) => void): () => void {
    this.listeners.add(cb);
    cb(this.enabled);
    return () => {
      this.listeners.delete(cb);
    };
  }

  private ensureContext(): { ctx: AudioContext; out: GainNode; noise: AudioBuffer } | null {
    if (!this.enabled || typeof window === 'undefined') return null;

    if (!this.ctx) {
      const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AudioCtx) return null;
      const ctx = new AudioCtx();

      // Master bus: subtle warm room EQ + gentle compressor so wood transients feel studio-glued
      const comp = ctx.createDynamicsCompressor();
      comp.threshold.value = -14;
      comp.knee.value = 18;
      comp.ratio.value = 3;
      comp.attack.value = 0.002;
      comp.release.value = 0.08;

      const warmth = ctx.createBiquadFilter();
      warmth.type = 'lowshelf';
      warmth.frequency.value = 240;
      warmth.gain.value = 3.2;

      const master = ctx.createGain();
      master.gain.value = 0.78;

      master.connect(warmth);
      warmth.connect(comp);
      comp.connect(ctx.destination);

      // Generate organic pink-weighted noise buffer (0.3s) for wood/felt/parchment transients
      const len = Math.floor(ctx.sampleRate * 0.3);
      const buf = ctx.createBuffer(1, len, ctx.sampleRate);
      const data = buf.getChannelData(0);
      let b0 = 0, b1 = 0, b2 = 0;
      for (let i = 0; i < len; i++) {
        const white = Math.random() * 2 - 1;
        b0 = 0.997 * b0 + white * 0.029;
        b1 = 0.985 * b1 + white * 0.032;
        b2 = 0.950 * b2 + white * 0.048;
        data[i] = Math.max(-1, Math.min(1, (b0 + b1 + b2 + white * 0.18) * 1.4));
      }

      this.ctx = ctx;
      this.masterGain = master;
      this.noiseBuffer = buf;
    }

    if (this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => undefined);
    }

    if (!this.masterGain || !this.noiseBuffer) return null;
    return { ctx: this.ctx, out: this.masterGain, noise: this.noiseBuffer };
  }

  private jitter(base: number, ratio = 0.06): number {
    return base * (1 + (Math.random() * 2 - 1) * ratio);
  }

  vibrate(pattern: number | number[]): void {
    if (!this.enabled) return;
    try {
      if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
        navigator.vibrate(pattern);
      }
    } catch {
      // ignore unsupported platforms
    }
  }

  /**
   * Core physical wood piece impact on inlaid mahogany board:
   * Layer 1: Felt-damped transient noise burst
   * Layer 2: Mahogany table cavity pitch-drop thud
   * Layer 3: Subtle hardwood body knock
   */
  private triggerWoodThud(
    ctx: AudioContext,
    out: GainNode,
    noise: AudioBuffer,
    startTime: number,
    opts: { heavy?: boolean; clack?: boolean; gain?: number } = {}
  ): void {
    const heavy = opts.heavy ?? false;
    const gainScale = opts.gain ?? 1;

    // Layer 1: Felt + wood contact transient
    const nSrc = ctx.createBufferSource();
    nSrc.buffer = noise;
    const nFilter = ctx.createBiquadFilter();
    nFilter.type = 'bandpass';
    nFilter.frequency.value = this.jitter(opts.clack ? 1950 : heavy ? 980 : 1220, 0.09);
    nFilter.Q.value = opts.clack ? 2.4 : 1.5;

    const nEnv = ctx.createGain();
    nEnv.gain.setValueAtTime(0.0001, startTime);
    nEnv.gain.linearRampToValueAtTime((opts.clack ? 0.42 : 0.24) * gainScale, startTime + 0.002);
    nEnv.gain.exponentialRampToValueAtTime(0.0001, startTime + (opts.clack ? 0.022 : 0.028));

    nSrc.connect(nFilter);
    nFilter.connect(nEnv);
    nEnv.connect(out);
    nSrc.start(startTime);
    nSrc.stop(startTime + 0.045);

    // Layer 2: Solid mahogany board body resonance (pitch drop thump)
    const bodyOsc = ctx.createOscillator();
    bodyOsc.type = 'triangle';
    const startFreq = this.jitter(heavy ? 168 : 195, 0.06);
    const endFreq = this.jitter(heavy ? 64 : 84, 0.06);
    bodyOsc.frequency.setValueAtTime(startFreq, startTime);
    bodyOsc.frequency.exponentialRampToValueAtTime(endFreq, startTime + (heavy ? 0.055 : 0.04));

    const bodyLp = ctx.createBiquadFilter();
    bodyLp.type = 'lowpass';
    bodyLp.frequency.value = heavy ? 340 : 420;

    const bodyEnv = ctx.createGain();
    bodyEnv.gain.setValueAtTime(0.0001, startTime);
    bodyEnv.gain.linearRampToValueAtTime((heavy ? 0.62 : 0.44) * gainScale, startTime + 0.003);
    bodyEnv.gain.exponentialRampToValueAtTime(0.0001, startTime + (heavy ? 0.085 : 0.062));

    bodyOsc.connect(bodyLp);
    bodyLp.connect(bodyEnv);
    bodyEnv.connect(out);
    bodyOsc.start(startTime);
    bodyOsc.stop(startTime + 0.095);

    // Layer 3: Secondary boxwood mid-knock (gives weighted Staunton character)
    const woodOsc = ctx.createOscillator();
    woodOsc.type = 'sine';
    woodOsc.frequency.setValueAtTime(this.jitter(opts.clack ? 590 : 410, 0.07), startTime);
    woodOsc.frequency.exponentialRampToValueAtTime(this.jitter(220, 0.05), startTime + 0.024);

    const woodEnv = ctx.createGain();
    woodEnv.gain.setValueAtTime(0.0001, startTime);
    woodEnv.gain.linearRampToValueAtTime((opts.clack ? 0.28 : 0.14) * gainScale, startTime + 0.0015);
    woodEnv.gain.exponentialRampToValueAtTime(0.0001, startTime + 0.028);

    woodOsc.connect(woodEnv);
    woodEnv.connect(out);
    woodOsc.start(startTime);
    woodOsc.stop(startTime + 0.035);
  }

  play(effect: SoundEffect): void {
    const audio = this.ensureContext();
    if (!audio) return;
    const { ctx, out, noise } = audio;
    const t = ctx.currentTime;

    switch (effect) {
      case 'move': {
        this.triggerWoodThud(ctx, out, noise, t, { heavy: false, gain: 0.95 });
        this.vibrate(10);
        break;
      }

      case 'capture': {
        // Piece-hits-piece hardwood clack, followed 15ms later by heavy board placement
        this.triggerWoodThud(ctx, out, noise, t, { clack: true, gain: 0.85 });
        this.triggerWoodThud(ctx, out, noise, t + 0.016, { heavy: true, gain: 1.05 });
        this.vibrate([16, 22, 26]);
        break;
      }

      case 'castle': {
        // King lands, then Rook lands 90ms later
        this.triggerWoodThud(ctx, out, noise, t, { heavy: false, gain: 0.9 });
        this.triggerWoodThud(ctx, out, noise, t + 0.092, { heavy: true, gain: 0.95 });
        this.vibrate([10, 75, 14]);
        break;
      }

      case 'check': {
        // Firm weighted slam + dark muted brass detent overtone (not a bright bell!)
        this.triggerWoodThud(ctx, out, noise, t, { heavy: true, clack: true, gain: 1.05 });
        const partials = [293.66, 440, 622.25]; // dark D-minor / brass tension
        partials.forEach((freq, i) => {
          const osc = ctx.createOscillator();
          osc.type = 'triangle';
          osc.frequency.value = this.jitter(freq, 0.008);
          const lp = ctx.createBiquadFilter();
          lp.type = 'lowpass';
          lp.frequency.setValueAtTime(950, t);
          lp.frequency.exponentialRampToValueAtTime(280, t + 0.24);
          const env = ctx.createGain();
          env.gain.setValueAtTime(0.0001, t);
          env.gain.linearRampToValueAtTime(i === 0 ? 0.11 : 0.055, t + 0.006);
          env.gain.exponentialRampToValueAtTime(0.0001, t + 0.26);
          osc.connect(lp);
          lp.connect(env);
          env.connect(out);
          osc.start(t);
          osc.stop(t + 0.28);
        });
        this.vibrate([22, 28, 32]);
        break;
      }

      case 'solve': {
        // Mechanical BHB clock lever detent + warm low wood-cello fifth (D3 -> A3)
        this.triggerWoodThud(ctx, out, noise, t, { heavy: false, gain: 0.65 });
        const notes = [146.83, 220.0]; // warm deep D3 + A3
        notes.forEach((freq, i) => {
          const start = t + i * 0.055;
          const osc = ctx.createOscillator();
          osc.type = 'triangle';
          osc.frequency.value = freq;
          const lp = ctx.createBiquadFilter();
          lp.type = 'lowpass';
          lp.frequency.value = 540;
          const env = ctx.createGain();
          env.gain.setValueAtTime(0.0001, start);
          env.gain.linearRampToValueAtTime(0.14, start + 0.015);
          env.gain.exponentialRampToValueAtTime(0.0001, start + 0.34);
          osc.connect(lp);
          lp.connect(env);
          env.connect(out);
          osc.start(start);
          osc.stop(start + 0.36);
        });
        this.vibrate([12, 28, 16]);
        break;
      }

      case 'wrong': {
        // Heavy muted leather/mahogany double-block (zero buzzer!)
        const playDull = (offset: number, fStart: number, fEnd: number) => {
          const osc = ctx.createOscillator();
          osc.type = 'triangle';
          osc.frequency.setValueAtTime(fStart, t + offset);
          osc.frequency.exponentialRampToValueAtTime(fEnd, t + offset + 0.065);
          const lp = ctx.createBiquadFilter();
          lp.type = 'lowpass';
          lp.frequency.value = 220;
          const env = ctx.createGain();
          env.gain.setValueAtTime(0.0001, t + offset);
          env.gain.linearRampToValueAtTime(0.45, t + offset + 0.004);
          env.gain.exponentialRampToValueAtTime(0.0001, t + offset + 0.085);
          osc.connect(lp);
          lp.connect(env);
          env.connect(out);
          osc.start(t + offset);
          osc.stop(t + offset + 0.095);
        };
        playDull(0, 128, 62);
        playDull(0.075, 102, 50);
        this.vibrate([32, 26, 42]);
        break;
      }

      case 'tick': {
        // Authentic mechanical analog clock escapement tick / tock
        this.tickAlt = !this.tickAlt;
        const nSrc = ctx.createBufferSource();
        nSrc.buffer = noise;
        const bp = ctx.createBiquadFilter();
        bp.type = 'bandpass';
        bp.frequency.value = this.tickAlt ? 2950 : 2350;
        bp.Q.value = 4.5;
        const env = ctx.createGain();
        env.gain.setValueAtTime(0.0001, t);
        env.gain.linearRampToValueAtTime(0.18, t + 0.001);
        env.gain.exponentialRampToValueAtTime(0.0001, t + 0.011);
        nSrc.connect(bp);
        bp.connect(env);
        env.connect(out);
        nSrc.start(t);
        nSrc.stop(t + 0.015);
        this.vibrate(6);
        break;
      }

      case 'swipe': {
        // Parchment / leather card slide brush
        const nSrc = ctx.createBufferSource();
        nSrc.buffer = noise;
        const bp = ctx.createBiquadFilter();
        bp.type = 'bandpass';
        bp.frequency.setValueAtTime(520, t);
        bp.frequency.exponentialRampToValueAtTime(1180, t + 0.055);
        bp.Q.value = 1.2;
        const env = ctx.createGain();
        env.gain.setValueAtTime(0.0001, t);
        env.gain.linearRampToValueAtTime(0.14, t + 0.014);
        env.gain.exponentialRampToValueAtTime(0.0001, t + 0.068);
        nSrc.connect(bp);
        bp.connect(env);
        env.connect(out);
        nSrc.start(t);
        nSrc.stop(t + 0.08);
        this.vibrate(10);
        break;
      }

      case 'holdConfirm': {
        // Warm wax-seal press thump
        this.triggerWoodThud(ctx, out, noise, t, { heavy: true, gain: 0.78 });
        this.vibrate([26]);
        break;
      }

      case 'toggle': {
        // Subtle brass mechanical click
        const nSrc = ctx.createBufferSource();
        nSrc.buffer = noise;
        const bp = ctx.createBiquadFilter();
        bp.type = 'bandpass';
        bp.frequency.value = this.jitter(1650, 0.06);
        bp.Q.value = 3.2;
        const env = ctx.createGain();
        env.gain.setValueAtTime(0.0001, t);
        env.gain.linearRampToValueAtTime(0.13, t + 0.001);
        env.gain.exponentialRampToValueAtTime(0.0001, t + 0.012);
        nSrc.connect(bp);
        bp.connect(env);
        env.connect(out);
        nSrc.start(t);
        nSrc.stop(t + 0.018);
        this.vibrate(7);
        break;
      }
    }
  }
}

export const sfx = new ViennaAcousticEngine();

export function playChessMoveSound(mv: Pick<Move, 'captured' | 'flags'>, inCheck: boolean): void {
  if (inCheck) {
    sfx.play('check');
  } else if (mv.flags.includes('k') || mv.flags.includes('q')) {
    sfx.play('castle');
  } else if (mv.captured) {
    sfx.play('capture');
  } else {
    sfx.play('move');
  }
}
