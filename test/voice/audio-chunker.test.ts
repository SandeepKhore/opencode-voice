/**
 * Tests for AudioChunker.
 */

import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { AudioChunker } from "../../src/voice/audio-chunker";

const RATE = 16000;

/** Tone (or near-silence) of the given length. */
function audio(seconds: number, amplitude: number): Buffer {
  const samples = Math.round(seconds * RATE);
  const buf = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) {
    buf.writeInt16LE(Math.round(amplitude * Math.sin(i * 0.2)), i * 2);
  }
  return buf;
}
const speech = (s: number) => audio(s, 8000);
const silence = (s: number) => audio(s, 80);
const seconds = (b: Buffer) => b.length / 2 / RATE;

describe("AudioChunker", () => {
  test("cuts in the first pause after 80% of the target", () => {
    const chunker = new AudioChunker(10, RATE);
    const chunks = chunker.push(
      Buffer.concat([speech(4), silence(0.5), speech(5), silence(0.5), speech(3)]),
    );
    assert.strictEqual(chunks.length, 1);
    assert.ok(seconds(chunks[0]) > 9.5 && seconds(chunks[0]) < 10, `${seconds(chunks[0])}`);
  });

  test("without a pause, cuts at the quietest spot before the limit", () => {
    const chunker = new AudioChunker(10, RATE);
    const chunks = chunker.push(Buffer.concat([speech(11), audio(0.1, 3000), speech(5)]));
    assert.strictEqual(chunks.length, 1);
    assert.ok(Math.abs(seconds(chunks[0]) - 11.05) < 0.05, `${seconds(chunks[0])}`);
  });

  test("detects pauses on a quiet microphone", () => {
    const chunker = new AudioChunker(10, RATE);
    const chunks = chunker.push(Buffer.concat([audio(9, 300), audio(0.5, 5), audio(2, 300)]));
    assert.strictEqual(chunks.length, 1);
    assert.ok(seconds(chunks[0]) < 9.5);
  });

  test("loses no audio and stays sample-aligned with odd-sized input", () => {
    const input = Buffer.concat([speech(9), silence(0.5), speech(20), silence(0.4), speech(2.013)]);
    const chunker = new AudioChunker(10, RATE);
    const out: Buffer[] = [];
    for (let i = 0; i < input.length; i += 1237) {
      out.push(...chunker.push(input.subarray(i, i + 1237)));
    }
    const rest = chunker.flush();
    if (rest) out.push(rest);

    assert.ok(out.length > 2);
    assert.ok(out.every((chunk) => chunk.length % 2 === 0));
    assert.ok(Buffer.concat(out).equals(input));
  });

  test("drops a silent tail but keeps a short final word", () => {
    const start = Buffer.concat([speech(9), silence(0.4)]);

    const silent = new AudioChunker(10, RATE);
    assert.strictEqual(silent.push(start).length, 1);
    silent.push(silence(0.6));
    assert.strictEqual(silent.flush(), null);

    const word = new AudioChunker(10, RATE);
    word.push(start);
    word.push(Buffer.concat([speech(0.25), silence(0.3)]));
    assert.ok(word.flush());
  });

  test("flush of an empty chunker is null", () => {
    assert.strictEqual(new AudioChunker(10, RATE).flush(), null);
  });
});
