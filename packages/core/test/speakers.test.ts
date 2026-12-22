import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  SpeakerTracker,
  signatureDistance,
  speakerLabel,
  voiceSignature,
} from '../src/speakers.js';

const RATE = 16_000;

/**
 * A synthetic voice: a fundamental with harmonics that roll off, shaped by the
 * formant-ish emphasis of the harmonics.
 */
function voice(fundamental: number, harmonics: number[], seconds = 1, rate = RATE): Float32Array {
  const count = Math.round(seconds * rate);
  const out = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    const t = i / rate;
    let value = 0;
    for (let h = 0; h < harmonics.length; h++) {
      const frequency = fundamental * (h + 1);
      if (frequency > rate / 2) break;
      value += (harmonics[h] ?? 0) * Math.sin(2 * Math.PI * frequency * t);
    }
    out[i] = value * 0.3;
  }
  return out;
}

test('voiceSignature returns a fixed-length vector', () => {
  const signature = voiceSignature(voice(120, [1, 0.5, 0.25]), RATE);
  assert.equal(signature.length, 10);
});

test('voiceSignature of silence is empty', () => {
  const signature = voiceSignature(new Float32Array(0), RATE);
  assert.equal(signature.length, 10);
  assert.ok(signature.every((value) => value === 0));
});

test('voiceSignature is stable for the same voice', () => {
  const a = voiceSignature(voice(120, [1, 0.5, 0.25]), RATE);
  const b = voiceSignature(voice(120, [1, 0.5, 0.25]), RATE);
  assert.ok(signatureDistance(a, b) < 0.05, `expected a near-identical signature, got ${signatureDistance(a, b)}`);
});

test('voiceSignature separates voices with a different pitch', () => {
  const low = voiceSignature(voice(110, [1, 0.4, 0.2]), RATE);
  const high = voiceSignature(voice(230, [1, 0.4, 0.2]), RATE);
  assert.ok(signatureDistance(low, high) > 0.15, `expected the voices to differ, got ${signatureDistance(low, high)}`);
});

test('voiceSignature separates voices with a different timbre', () => {
  const warm = voiceSignature(voice(150, [1, 0.9, 0.8, 0.7]), RATE);
  const bright = voiceSignature(voice(150, [1, 0.15, 0.05]), RATE);
  assert.ok(signatureDistance(warm, bright) > 0.15, `expected the timbres to differ, got ${signatureDistance(warm, bright)}`);
});

test('the tracker groups the same voice together and splits a different one', () => {
  const tracker = new SpeakerTracker();
  const a1 = voiceSignature(voice(110, [1, 0.4, 0.2]), RATE);
  const a2 = voiceSignature(voice(110, [1, 0.4, 0.2]), RATE);
  const b1 = voiceSignature(voice(230, [1, 0.4, 0.2]), RATE);

  const first = tracker.assign(a1);
  const second = tracker.assign(a2);
  const third = tracker.assign(b1);

  assert.equal(first, 0);
  assert.equal(second, 0, 'the same voice should stay in the same speaker');
  assert.notEqual(third, 0, 'a different voice should start a new speaker');
  assert.equal(tracker.size, 2);
});

test('the tracker labels speakers in order', () => {
  const tracker = new SpeakerTracker();
  assert.equal(speakerLabel(tracker.assign(voiceSignature(voice(110, [1]), RATE))), 'Speaker 1');
  assert.equal(speakerLabel(tracker.assign(voiceSignature(voice(230, [1]), RATE))), 'Speaker 2');
});

test('the tracker keeps a speaker stable as the recording goes on', () => {
  const tracker = new SpeakerTracker();
  const a = voiceSignature(voice(110, [1, 0.4, 0.2]), RATE);
  const b = voiceSignature(voice(230, [1, 0.4, 0.2]), RATE);
  const labels: number[] = [];
  for (const signature of [a, b, a, b, a]) labels.push(tracker.assign(signature));
  assert.deepEqual(labels, [0, 1, 0, 1, 0]);
});
