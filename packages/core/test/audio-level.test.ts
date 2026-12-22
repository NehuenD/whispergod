import { test } from 'node:test';
import assert from 'node:assert/strict';
import { levelFromRms, rmsOf } from '../src/audio-level.js';

test('a silent signal has no level', () => {
  assert.equal(levelFromRms(0), 0);
  assert.equal(rmsOf(new Float32Array(64)), 0);
});

test('a loud signal is near the top of the scale', () => {
  const loud = new Float32Array(64).fill(0.5);
  assert.ok(rmsOf(loud) > 0.49);
  assert.ok(levelFromRms(rmsOf(loud)) > 0.8);
});

test('the level rises with the signal', () => {
  const quiet = levelFromRms(rmsOf(new Float32Array(64).fill(0.01)));
  const loud = levelFromRms(rmsOf(new Float32Array(64).fill(0.5)));
  assert.ok(loud > quiet, `${loud} !> ${quiet}`);
});

test('the level never leaves 0..1', () => {
  assert.equal(levelFromRms(1), 1);
  assert.equal(levelFromRms(10), 1);
  assert.equal(levelFromRms(1e-9), 0);
  assert.equal(levelFromRms(Number.NaN), 0);
});
