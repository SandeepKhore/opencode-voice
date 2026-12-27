/**
 * Whisper.cpp local STT provider.
 *
 * Implements the STTProvider interface by packaging microphone PCM audio as
 * WAV files and invoking local `whisper-cli` (or `main`) for offline
 * speech-to-text inference.
 *
 * With `chunkSeconds` set, audio is cut at pauses and transcribed in the
 * background while recording continues, so finalize() only has to wait for
 * the last chunk.
 */

import { execFile } from "child_process";
import { rm, writeFile, mkdtemp } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import type { STTProvider, STTOptions } from "./stt-provider";
import type { STTEvent } from "./stt-events";
import {
  STTConnectionError,
  STTTimeoutError,
} from "../errors/voice-errors";
import { stripNonSpeech } from "../ui/transcript";
import { AudioChunker } from "../voice/audio-chunker";

const INFERENCE_TIMEOUT_MS = 60_000;

/** How much of the previous segment's text to pass along as context. */
const MAX_CONTEXT_CHARS = 200;

/** Some whisper.cpp versions return nothing for audio under one second. */
const MIN_AUDIO_MS = 1_100;

interface Segment {
  /** Audio still to be transcribed; null once done. */
  pcm: Buffer | null;
  text?: string;
}

/** State of one recording, so a cancelled one can't touch the next. */
interface Run {
  readonly abort: AbortController;
  /** Null when chunking is off. */
  readonly chunker: AudioChunker | null;
  /** Collected audio when chunking is off. */
  audio: Buffer[];
  readonly segments: Segment[];
  /** How many segments have been emitted. */
  emitted: number;
  /** Background transcription; never rejects. */
  queue: Promise<void>;
}

export class WhisperCppProvider implements STTProvider {
  private _isConnected = false;
  private listeners: Set<(event: STTEvent) => void> = new Set();
  private run: Run | null = null;
  private options: STTOptions | null = null;
  private whisperPath = "whisper-cli";
  private modelPath = "models/ggml-base.en.bin";

  get isConnected(): boolean {
    return this._isConnected;
  }

  async connect(options: STTOptions): Promise<void> {
    this.run?.abort.abort();
    this.options = options;
    this.whisperPath = options.whisperPath || process.env.WHISPER_PATH || "whisper-cli";
    this.modelPath = options.modelPath || process.env.WHISPER_MODEL_PATH || "models/ggml-base.en.bin";
    this.run = {
      abort: new AbortController(),
      chunker: options.chunkSeconds
        ? new AudioChunker(options.chunkSeconds, options.sampleRate)
        : null,
      audio: [],
      segments: [],
      emitted: 0,
      queue: Promise.resolve(),
    };
    this._isConnected = true;
    this.emit({ type: "connected" });
  }

  async sendAudio(audio: Buffer): Promise<void> {
    const run = this.run;
    if (!this._isConnected || !run) {
      throw new STTConnectionError("Cannot send audio: not connected");
    }
    if (!run.chunker) {
      run.audio.push(audio);
      return;
    }

    for (const pcm of run.chunker.push(audio)) {
      const index = run.segments.push({ pcm }) - 1;
      // One at a time: parallel whisper processes would fight over the CPU.
      // Failures keep their audio and are retried in finalize().
      run.queue = run.queue.then(() => this.transcribe(run, index)).catch(() => {});
    }
  }

  async finalize(): Promise<void> {
    const run = this.run;
    if (!this._isConnected || !run) return;

    const rest = run.chunker ? run.chunker.flush() : Buffer.concat(run.audio);
    run.audio = [];
    if (rest && rest.length > 0) run.segments.push({ pcm: rest });

    if (run.segments.length === 0) {
      this.emit({ type: "final", text: "" });
      return;
    }

    try {
      await run.queue;
      // What's left: chunks that failed while recording, and the last one
      for (let index = 0; index < run.segments.length; index++) {
        if (run.segments[index].text === undefined) await this.transcribe(run, index);
      }
    } catch (err) {
      if (run.abort.signal.aborted) return; // Cancelled, not failed
      const error = err instanceof Error ? err : new Error(String(err));
      this.emit({ type: "error", error });
      throw error;
    }
  }

  async disconnect(): Promise<void> {
    // Kills whisper-cli if it is still working on a cancelled recording
    this.run?.abort.abort();
    this.run = null;
    this._isConnected = false;
    this.emit({ type: "disconnected" });
  }

  onEvent(callback: (event: STTEvent) => void): () => void {
    this.listeners.add(callback);
    return () => {
      this.listeners.delete(callback);
    };
  }

  // ── Private ────────────────────────────────────────────────

  private emit(event: STTEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Don't crash provider on bad listener
      }
    }
  }

  /** Transcribe one segment, then emit every result that is next in order. */
  private async transcribe(run: Run, index: number): Promise<void> {
    run.abort.signal.throwIfAborted();
    const segment = run.segments[index];
    if (!segment.pcm) return;

    const sampleRate = this.options?.sampleRate ?? 16000;
    const wav = createWavBuffer(padToMinimum(segment.pcm, sampleRate), sampleRate, 1, 16);
    // The preceding words keep spelling and punctuation consistent
    const context = (run.segments[index - 1]?.text ?? "").slice(-MAX_CONTEXT_CHARS);

    const tempDir = await mkdtemp(join(tmpdir(), "whisper-opencode-"));
    let output: string;
    try {
      const wavPath = join(tempDir, "input.wav");
      await writeFile(wavPath, wav);
      output = await this.runWhisperCli(wavPath, context, run.abort.signal);
    } finally {
      await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
    run.abort.signal.throwIfAborted();

    // Per segment, so a noisy pause can't leave "(wind blowing)" mid-sentence
    segment.text = stripNonSpeech(output);
    segment.pcm = null;

    while (run.segments[run.emitted]?.text !== undefined) {
      this.emit({ type: "final", text: run.segments[run.emitted++].text! });
    }
  }

  private runWhisperCli(
    wavPath: string,
    context: string,
    signal: AbortSignal,
  ): Promise<string> {
    return new Promise((resolve, reject) => {
      const args = [
        "-m",
        this.modelPath,
        "-f",
        wavPath,
        "-nt", // no timestamps
      ];

      if (this.options?.language) {
        args.push("-l", this.options.language);
      }

      if (context) {
        args.push("--prompt", context);
      }

      const proc = execFile(
        this.whisperPath,
        args,
        { timeout: INFERENCE_TIMEOUT_MS, signal },
        (error, stdout, stderr) => {
          if (error) {
            const msg = stderr || stdout || error.message;
            if (msg.includes("ENOENT") || error.code === "ENOENT") {
              reject(
                new STTConnectionError(
                  `whisper-cli binary not found at "${this.whisperPath}". Install whisper.cpp or set WHISPER_PATH.`,
                ),
              );
            } else if (error.killed) {
              reject(new STTTimeoutError("Whisper.cpp inference timed out"));
            } else {
              reject(new STTConnectionError(`Whisper.cpp failed: ${msg}`));
            }
            return;
          }

          // Return stdout transcript text
          resolve(stdout.trim());
        },
      );

      proc.on("error", (err) => {
        if ((err as any).code === "ENOENT") {
          reject(
            new STTConnectionError(
              `whisper-cli binary not found at "${this.whisperPath}". Install whisper.cpp or set WHISPER_PATH.`,
            ),
          );
        } else {
          reject(new STTConnectionError(`Whisper.cpp spawn error: ${err.message}`));
        }
      });
    });
  }
}

function padToMinimum(pcm: Buffer, sampleRate: number): Buffer {
  const missing = Math.ceil((sampleRate * MIN_AUDIO_MS) / 1000) * 2 - pcm.length;
  return missing > 0 ? Buffer.concat([pcm, Buffer.alloc(missing)]) : pcm;
}

/**
 * Creates a standard 44-byte WAV header prepended to raw PCM audio data.
 */
export function createWavBuffer(
  pcmData: Buffer,
  sampleRate = 16000,
  numChannels = 1,
  bitsPerSample = 16,
): Buffer {
  const byteRate = (sampleRate * numChannels * bitsPerSample) / 8;
  const blockAlign = (numChannels * bitsPerSample) / 8;
  const dataSize = pcmData.length;
  const chunkSize = 36 + dataSize;

  const header = Buffer.alloc(44);

  // RIFF header
  header.write("RIFF", 0);
  header.writeUInt32LE(chunkSize, 4);
  header.write("WAVE", 8);

  // fmt subchunk
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16); // Subchunk1Size (16 for PCM)
  header.writeUInt16LE(1, 20); // AudioFormat (1 for PCM)
  header.writeUInt16LE(numChannels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);

  // data subchunk
  header.write("data", 36);
  header.writeUInt32LE(dataSize, 40);

  return Buffer.concat([header, pcmData]);
}
