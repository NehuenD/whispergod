import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  encodeWav,
  encodeWavChunks,
  peakAmplitude,
  peakAmplitudeChunks,
  resampleLinear,
} from '../src/audio/wav.js';

test('encodeWav writes a valid RIFF/WAVE header', () => {
  const samples = new Float32Array(1600); // 100 ms @ 16 kHz
  const wav = encodeWav(samples, 16000);
  const view = new DataView(wav.buffer);
  const ascii = (o: number, n: number) => String.fromCharCode(...new Uint8Array(wav.buffer, o, n));
  assert.equal(ascii(0, 4), 'RIFF');
  assert.equal(ascii(8, 4), 'WAVE');
  assert.equal(ascii(12, 4), 'fmt ');
  assert.equal(ascii(36, 4), 'data');
  assert.equal(view.getUint16(22, true), 1, 'mono');
  assert.equal(view.getUint32(24, true), 16000, 'sample rate');
  assert.equal(view.getUint32(28, true), 16000 * 2, 'byte rate');
  assert.equal(view.getUint16(32, true), 2, 'block align');
  assert.equal(view.getUint16(34, true), 16, 'bits per sample');
  assert.equal(view.getUint32(40, true), samples.length * 2, 'data size');
  assert.equal(wav.length, 44 + samples.length * 2);
});

test('encodeWav encodes PCM samples and clamps out-of-range values', () => {
  const wav = encodeWav(new Float32Array([0.5, 1.5, -1.5]), 16000);
  const view = new DataView(wav.buffer);
  assert.equal(view.getInt16(44, true), 16383, '0.5 -> 16383');
  assert.equal(view.getInt16(46, true), 32767, 'clamps values > 1');
  assert.equal(view.getInt16(48, true), -32768, 'clamps values < -1');
});

test('resampleLinear changes length by the ratio', () => {
  const input = new Float32Array(1000);
  assert.equal(resampleLinear(input, 48000, 16000).length, 333);
  assert.equal(resampleLinear(input, 16000, 16000).length, 1000);
});

test('resampleLinear reuses the input when the rate does not change (no copy)', () => {
  const input = new Float32Array(16_000);
  // The recorder already emits 16 kHz; returning a fresh slice here copied the
  // whole utterance on every dictation.
  assert.equal(resampleLinear(input, 16000, 16000), input);
  const empty = new Float32Array(0);
  assert.equal(resampleLinear(empty, 48000, 16000), empty);
  // A bad rate degrades gracefully to the input instead of a copy.
  assert.equal(resampleLinear(input, 0, 16000), input);
});

test('encodeWavChunks is byte-identical to encoding the joined array', () => {
  const chunks = [
    new Float32Array([0, 0.1, -0.2, 1]),
    new Float32Array([-1, 0.5, 0.25]),
    new Float32Array(0),
    new Float32Array([0.333, -0.333]),
  ];
  const joined = new Float32Array(chunks.reduce((n, c) => n + c.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.length;
  }
  const viaChunks = encodeWavChunks(chunks, 16000);
  const viaJoin = encodeWav(joined, 16000);
  assert.equal(viaChunks.length, viaJoin.length);
  assert.deepEqual(Buffer.from(viaChunks), Buffer.from(viaJoin));
});

test('peakAmplitudeChunks matches peakAmplitude over the joined blocks', () => {
  const chunks = [new Float32Array([0.1, -0.4]), new Float32Array([0.9, 0.2]), new Float32Array(0)];
  assert.ok(Math.abs(peakAmplitudeChunks(chunks) - 0.9) < 1e-6);
  assert.equal(peakAmplitudeChunks([]), 0);
});

test('peakAmplitude reflects signal energy', () => {
  const silence = new Float32Array(128);
  assert.equal(peakAmplitude(silence), 0);
  const loud = new Float32Array(128).fill(0.5);
  assert.equal(peakAmplitude(loud), 0.5);
});

test('encodeWav produces exact PCM values across varying buffers', () => {
  const samples = new Float32Array([-1, -0.5, 0, 0.25, 1]);
  const wav = encodeWav(samples, 48000);
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  assert.equal(view.getInt16(44, true), -32768);
  assert.equal(view.getInt16(46, true), -16384);
  assert.equal(view.getInt16(48, true), 0);
  assert.equal(view.getInt16(50, true), 8191);
  assert.equal(view.getInt16(52, true), 32767);
});
