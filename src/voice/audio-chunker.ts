/**
 * Splits a live 16-bit mono PCM stream into chunks that can be transcribed
 * independently, preferring to cut in pauses so words stay intact.
 *
 * Levels are judged relative to the speaker's own loudness rather than an
 * absolute threshold, so quiet and noisy microphones both work.
 */

const BYTES_PER_SAMPLE = 2;
const FRAME_MS = 20;

/** A pause must last this long to be a cut point. */
const PAUSE_FRAMES = 300 / FRAME_MS;

/** Window used to find the quietest spot when no pause turns up. */
const QUIET_WINDOW_FRAMES = 100 / FRAME_MS;

/** Frames below this fraction of the speech level count as silence. */
const SILENCE_RATIO = 0.15;

/** A chunk with fewer louder-than-silence frames than this has no speech. */
const MIN_SPEECH_FRAMES = 100 / FRAME_MS;

export class AudioChunker {
  private readonly frameBytes: number;
  private readonly minFrames: number;
  private readonly maxFrames: number;

  private frames: Buffer[] = [];
  private levels: number[] = [];
  private remainder: Buffer = Buffer.alloc(0);
  /** Loudest speech level of any chunk so far. */
  private speechLevel = 0;

  /**
   * @param targetSeconds Approximate chunk length. Cuts happen at the first
   *   pause after 80% of it, and are forced at 150%.
   */
  constructor(targetSeconds: number, sampleRate: number) {
    this.frameBytes = Math.round((sampleRate * FRAME_MS) / 1000) * BYTES_PER_SAMPLE;
    const targetFrames = (targetSeconds * 1000) / FRAME_MS;
    this.minFrames = Math.round(targetFrames * 0.8);
    this.maxFrames = Math.round(targetFrames * 1.5);
  }

  /** Add audio of any length; returns the chunks it completed, if any. */
  push(audio: Buffer): Buffer[] {
    const data = Buffer.concat([this.remainder, audio]);
    const chunks: Buffer[] = [];

    let offset = 0;
    for (; offset + this.frameBytes <= data.length; offset += this.frameBytes) {
      const frame = data.subarray(offset, offset + this.frameBytes);
      this.frames.push(frame);
      this.levels.push(rms(frame));

      const cut = this.findCut();
      if (cut > 0) {
        const chunk = this.take(cut);
        if (chunk) chunks.push(chunk);
      }
    }
    this.remainder = data.subarray(offset);
    return chunks;
  }

  /** Take whatever is left. Null if there is nothing but silence. */
  flush(): Buffer | null {
    if (this.remainder.length >= BYTES_PER_SAMPLE) {
      const whole = this.remainder.length - (this.remainder.length % BYTES_PER_SAMPLE);
      const frame = this.remainder.subarray(0, whole);
      this.frames.push(frame);
      this.levels.push(rms(frame));
    }
    this.remainder = Buffer.alloc(0);
    return this.frames.length > 0 ? this.take(this.frames.length) : null;
  }

  // ── Private ────────────────────────────────────────────────

  /** Frame index to cut at, or 0 to keep collecting. */
  private findCut(): number {
    const count = this.frames.length;
    if (count < this.minFrames) return 0;

    const threshold = speechLevelOf(this.levels) * SILENCE_RATIO;
    if (this.levels.slice(-PAUSE_FRAMES).every((level) => level <= threshold)) {
      // Middle of the pause, leaving a little silence on both sides
      return count - Math.floor(PAUSE_FRAMES / 2);
    }

    return count >= this.maxFrames ? this.quietestFrame() : 0;
  }

  private quietestFrame(): number {
    let best = this.levels.length;
    let bestSum = Infinity;
    for (let i = this.minFrames; i + QUIET_WINDOW_FRAMES <= this.levels.length; i++) {
      const sum = this.levels
        .slice(i, i + QUIET_WINDOW_FRAMES)
        .reduce((total, level) => total + level, 0);
      if (sum < bestSum) {
        bestSum = sum;
        best = i + Math.floor(QUIET_WINDOW_FRAMES / 2);
      }
    }
    return best;
  }

  /**
   * Remove the first `count` frames and return them as one buffer, or null
   * if they are silent: Whisper invents text ("Thank you.") for silence.
   */
  private take(count: number): Buffer | null {
    const frames = this.frames.splice(0, count);
    const levels = this.levels.splice(0, count);

    this.speechLevel = Math.max(this.speechLevel, speechLevelOf(levels));
    const threshold = this.speechLevel * SILENCE_RATIO;
    const speechFrames = levels.filter((level) => level > threshold).length;

    return speechFrames < Math.min(MIN_SPEECH_FRAMES, levels.length)
      ? null
      : Buffer.concat(frames);
  }
}

/** 90th percentile, so one click or bump doesn't set the level. */
function speechLevelOf(levels: number[]): number {
  const sorted = [...levels].sort((a, b) => a - b);
  return sorted[Math.floor((sorted.length - 1) * 0.9)] ?? 0;
}

function rms(frame: Buffer): number {
  let sum = 0;
  for (let i = 0; i + 1 < frame.length; i += BYTES_PER_SAMPLE) {
    const sample = frame.readInt16LE(i);
    sum += sample * sample;
  }
  return Math.sqrt(sum / (frame.length / BYTES_PER_SAMPLE));
}
