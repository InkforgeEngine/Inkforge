class SoundEngine {
  private ctx: AudioContext | null = null;
  public enabled = true;

  private ensureContext(): AudioContext | null {
    if (!this.enabled) return null;
    if (typeof window === 'undefined') return null;
    if (!this.ctx) {
      const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      if (AudioCtx) {
        this.ctx = new AudioCtx();
      }
    }
    if (this.ctx && this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {});
    }
    return this.ctx;
  }

  playTone(
    frequency: number,
    duration: number,
    options: { type?: OscillatorType; volume?: number; delay?: number } = {},
  ) {
    if (!Number.isFinite(frequency) || !Number.isFinite(duration) || duration <= 0) return;
    const ctx = this.ensureContext();
    if (!ctx) return;

    const now = ctx.currentTime + Math.max(0, options.delay ?? 0);
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = options.type ?? 'triangle';
    osc.frequency.setValueAtTime(Math.max(20, frequency), now);

    gain.gain.setValueAtTime(0.001, now);
    gain.gain.linearRampToValueAtTime(Math.max(0, Math.min(1, options.volume ?? 0.06)), now + 0.015);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + duration);

    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + duration + 0.02);
  }

  playSequence(notes: readonly { frequency: number; duration: number; type?: OscillatorType; volume?: number }[], spacing = 0.08) {
    notes.forEach((note, index) => {
      this.playTone(note.frequency, note.duration, {
        type: note.type,
        volume: note.volume,
        delay: index * Math.max(0, spacing),
      });
    });
  }

  /** Play a spatially attenuated tone using distance rolloff and optional stereo panning. */
  playPositionalTone(
    pos: { x: number; y: number; z: number },
    listener: { x: number; y: number; z: number; yaw?: number },
    frequency: number,
    duration: number,
    options: { type?: OscillatorType; volume?: number; maxDistance?: number } = {},
  ) {
    if (!Number.isFinite(frequency) || !Number.isFinite(duration) || duration <= 0) return;
    const dx = pos.x - listener.x;
    const dy = pos.y - listener.y;
    const dz = pos.z - listener.z;
    const dist = Math.hypot(dx, dy, dz);
    const maxDist = Math.max(1, options.maxDistance ?? 36);
    if (dist >= maxDist) return;
    const falloff = Math.max(0, 1 - dist / maxDist);
    const volume = Math.max(0, Math.min(1, (options.volume ?? 0.14) * falloff * falloff));
    if (volume < 0.002) return;
    const ctx = this.ensureContext();
    if (!ctx) return;

    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = options.type ?? 'triangle';
    osc.frequency.setValueAtTime(Math.max(20, frequency), now);
    gain.gain.setValueAtTime(0.001, now);
    gain.gain.linearRampToValueAtTime(volume, now + 0.015);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + duration);

    if (typeof ctx.createStereoPanner === 'function') {
      const panner = ctx.createStereoPanner();
      const yaw = listener.yaw ?? 0;
      const rightX = Math.cos(yaw);
      const rightZ = -Math.sin(yaw);
      const norm = dist > 0.001 ? dist : 1;
      const pan = Math.max(-1, Math.min(1, (dx * rightX + dz * rightZ) / norm));
      panner.pan.setValueAtTime(pan, now);
      osc.connect(gain);
      gain.connect(panner);
      panner.connect(ctx.destination);
    } else {
      osc.connect(gain);
      gain.connect(ctx.destination);
    }
    osc.start(now);
    osc.stop(now + duration + 0.02);
  }
}

export const soundEngine = new SoundEngine();
