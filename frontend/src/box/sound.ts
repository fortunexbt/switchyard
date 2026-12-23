// The sounds of the box, made from scratch: struck bells, iron levers, a lock that won't give.
// Nothing plays until someone turns it on. The bell codes are the ones signalmen use.

import type { Sound } from "./signalbox.ts";

/** Beats, with a pause between groups: 2-1 is "train out of section", 6 is "obstruction danger". */
const CODES: Partial<Record<Sound, number[]>> = { admit: [2], end: [2, 1], stop: [6], approve: [1] };

export class Bells {
  private context: AudioContext | null = null;
  private out: GainNode | null = null;
  private busyUntil = 0;

  get on(): boolean {
    return this.context?.state === "running";
  }

  async toggle(): Promise<boolean> {
    if (!this.context) {
      this.context = new AudioContext();
      this.out = this.context.createGain();
      this.out.gain.value = 0.32;
      this.out.connect(this.context.destination);
      await this.context.resume();
    } else if (this.on) await this.context.suspend();
    else await this.context.resume();
    if (this.on) this.play("approve");
    return this.on;
  }

  play(sound: Sound): void {
    if (!this.context || !this.on) return;
    const now = this.context.currentTime;
    if (sound === "throw" || sound === "stop") this.iron(now, 0.9, 78);
    if (sound === "lock") {
      this.iron(now, 1, 118);
      this.iron(now + 0.07, 0.45, 150);
    }
    const code = CODES[sound];
    // A bell that is still ringing its last code isn't struck again, unless it is an emergency.
    if (!code || (now < this.busyUntil && sound !== "stop")) return;
    let at = now + 0.12;
    for (const beats of code) {
      for (let beat = 0; beat < beats; beat += 1, at += 0.2) this.bell(at);
      at += 0.28;
    }
    this.busyUntil = at;
  }

  private bell(at: number): void {
    const { context, out } = this;
    for (const [ratio, level, length] of [
      [1, 0.5, 1.1],
      [2.01, 0.28, 0.8],
      [2.76, 0.24, 0.55],
      [5.4, 0.12, 0.25],
    ] as const) {
      const tone = context!.createOscillator();
      const gain = context!.createGain();
      tone.frequency.value = 1180 * ratio;
      gain.gain.setValueAtTime(0, at);
      gain.gain.linearRampToValueAtTime(level * 0.5, at + 0.002);
      gain.gain.exponentialRampToValueAtTime(0.0001, at + length);
      tone.connect(gain).connect(out!);
      tone.start(at);
      tone.stop(at + length);
    }
  }

  private iron(at: number, level: number, pitch: number): void {
    const { context, out } = this;
    const thump = context!.createOscillator();
    const body = context!.createGain();
    thump.type = "triangle";
    thump.frequency.setValueAtTime(pitch * 1.8, at);
    thump.frequency.exponentialRampToValueAtTime(pitch * 0.55, at + 0.12);
    body.gain.setValueAtTime(level, at);
    body.gain.exponentialRampToValueAtTime(0.0001, at + 0.2);
    thump.connect(body).connect(out!);
    thump.start(at);
    thump.stop(at + 0.22);

    const length = Math.floor(context!.sampleRate * 0.06);
    const noise = context!.createBuffer(1, length, context!.sampleRate);
    const data = noise.getChannelData(0);
    for (let i = 0; i < length; i += 1) data[i] = (Math.random() * 2 - 1) * (1 - i / length) ** 3;
    const source = context!.createBufferSource();
    source.buffer = noise;
    const band = context!.createBiquadFilter();
    band.type = "bandpass";
    band.frequency.value = pitch * 17;
    band.Q.value = 1.2;
    source.connect(band).connect(body);
    source.start(at);
  }
}
