/**
 * Voice plugin configuration schema.
 *
 * The configuration is intentionally extensible for future providers
 * and features (VAD, toggle mode, etc.) while keeping the V1 surface
 * minimal.
 */

export type VoiceMode = "push-to-talk" | "toggle";

export interface STTConfig {
  /** GGML model name for local Whisper inference. */
  readonly model: string;

  /** BCP-47 language code. */
  readonly language: string;

  /** Whether to receive interim (partial) transcription results. */
  readonly interimResults: boolean;

  /** Path to whisper-cli / main binary. */
  readonly whisperPath?: string;

  /** Path to GGML model .bin file. */
  readonly modelPath?: string;

  /** Approximate length of chunks transcribed while recording. 0 disables. */
  readonly chunkSeconds: number;
}

export interface AudioConfig {
  /** Sample rate in Hz (whisper.cpp uses 16000). */
  readonly sampleRate: number;

  /** Number of audio channels (1 = mono). */
  readonly channels: number;
}

export interface VADConfig {
  /** Whether VAD is enabled. V2 feature — always false in V1. */
  readonly enabled: false;
}

export interface VoiceConfig {
  /** Master enable/disable switch. */
  readonly enabled: boolean;

  /** Interaction mode. */
  readonly mode: VoiceMode;

  /** Hotkey string, e.g. "ctrl+space". */
  readonly hotkey: string;

  /** Speech-to-text configuration. */
  readonly stt: STTConfig;

  /** Audio capture configuration. */
  readonly audio: AudioConfig;

  /** Voice activity detection. V2 placeholder. */
  readonly vad: VADConfig;

  /** Whether to auto-submit the transcript (disabled by default). */
  readonly autoSubmit: boolean;
}

export const DEFAULT_CONFIG: VoiceConfig = {
  enabled: true,
  mode: "push-to-talk",
  hotkey: "ctrl",
  stt: {
    model: "base.en",
    language: "en",
    interimResults: true,
    modelPath: "models/ggml-base.en.bin",
    chunkSeconds: 10,
  },
  audio: {
    sampleRate: 16000,
    channels: 1,
  },
  vad: {
    enabled: false,
  },
  autoSubmit: false,
} as const;
