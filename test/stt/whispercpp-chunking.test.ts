/**
 * Tests for chunked transcription, using a stand-in whisper-cli that logs
 * its arguments and answers "part<N>" for its Nth call.
 */

import { describe, test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WhisperCppProvider } from "../../src/stt/whispercpp-provider";

const RATE = 16000;

function tone(seconds: number, amplitude = 8000): Buffer {
  const buf = Buffer.alloc(Math.round(seconds * RATE) * 2);
  for (let i = 0; i < buf.length / 2; i++) {
    buf.writeInt16LE(Math.round(amplitude * Math.sin(i * 0.2)), i * 2);
  }
  return buf;
}
/** Nine seconds of speech and a pause: exactly one chunk. */
const sentence = () => Buffer.concat([tone(9), tone(0.4, 50)]);

async function until(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("WhisperCppProvider chunking", { skip: process.platform === "win32" }, () => {
  let dir: string;
  let temp: string;
  let originalTmp: string | undefined;
  let provider: WhisperCppProvider;
  let finals: string[];
  let errors: Error[];

  const calls = (): string[] => {
    const log = join(dir, "calls");
    return existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
  };

  /** `body` runs with $n set to the call number. */
  const connect = async (body: string, chunkSeconds = 10): Promise<void> => {
    const cli = join(dir, "whisper-cli");
    writeFileSync(cli, `#!/bin/sh\necho "$*" >> "${dir}/calls"\nn=$(wc -l < "${dir}/calls" | tr -d ' ')\n${body}\n`);
    chmodSync(cli, 0o755);
    await provider.connect({
      model: "base.en",
      language: "en",
      sampleRate: RATE,
      interimResults: false,
      apiKey: "local",
      whisperPath: cli,
      modelPath: "model.bin",
      chunkSeconds,
    });
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "voice-test-"));
    temp = join(dir, "tmp");
    mkdirSync(temp);
    originalTmp = process.env.TMPDIR;
    process.env.TMPDIR = temp;

    provider = new WhisperCppProvider();
    finals = [];
    errors = [];
    provider.onEvent((event) => {
      if (event.type === "final") finals.push(event.text);
      if (event.type === "error") errors.push(event.error);
    });
  });

  afterEach(async () => {
    await provider.disconnect();
    if (originalTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = originalTmp;
    rmSync(dir, { recursive: true, force: true });
  });

  test("transcribes while recording, in order, with context", async () => {
    await connect('echo "part$n"');
    await provider.sendAudio(sentence());
    await until(() => finals.length === 1); // before finalize()

    await provider.sendAudio(sentence());
    await provider.sendAudio(tone(2));
    await provider.finalize();

    assert.deepStrictEqual(finals, ["part1", "part2", "part3"]);
    assert.ok(!calls()[0].includes("--prompt"));
    assert.ok(calls()[1].endsWith("--prompt part1"));
    assert.ok(calls()[2].endsWith("--prompt part2"));
    assert.deepStrictEqual(readdirSync(temp), [], "temp files left behind");
  });

  test("retries a chunk that failed while recording and keeps the order", async () => {
    await connect('[ "$n" = 1 ] && exit 1\necho "part$n"');
    await provider.sendAudio(sentence());
    await provider.sendAudio(sentence());
    await until(() => calls().length === 2);
    await provider.sendAudio(tone(2));
    await provider.finalize();

    // Call 1 failed; call 3 is its retry, so it comes first
    assert.deepStrictEqual(finals, ["part3", "part2", "part4"]);
    assert.deepStrictEqual(errors, []);
  });

  test("reports an error when the retry fails too", async () => {
    await connect("exit 1");
    await provider.sendAudio(sentence());
    await assert.rejects(() => provider.finalize(), /Whisper.cpp failed/);
    assert.strictEqual(errors.length, 1);
    assert.deepStrictEqual(readdirSync(temp), []);
  });

  test("cancelling kills whisper-cli and emits nothing", async () => {
    await connect("exec sleep 30");
    await provider.sendAudio(sentence());
    await provider.sendAudio(tone(2));
    await until(() => calls()[0] !== undefined);

    const started = Date.now();
    const finalized = provider.finalize();
    await provider.disconnect();
    await finalized;

    assert.ok(Date.now() - started < 5000);
    assert.deepStrictEqual(finals, []);
    assert.deepStrictEqual(errors, []);
    assert.strictEqual(calls().length, 1);
    await until(() => readdirSync(temp).length === 0);
  });

  test("drops noise tags per chunk", async () => {
    await connect('[ "$n" = 1 ] && echo "(wind blowing)" || echo "part$n"');
    await provider.sendAudio(sentence());
    await provider.sendAudio(tone(2));
    await provider.finalize();
    assert.deepStrictEqual(finals, ["", "part2"]);
  });

  test("chunkSeconds 0 transcribes once on finalize", async () => {
    await connect('echo "part$n"', 0);
    await provider.sendAudio(sentence());
    await provider.sendAudio(sentence());
    assert.strictEqual(calls().length, 0);
    await provider.finalize();
    assert.deepStrictEqual(finals, ["part1"]);
  });
});
