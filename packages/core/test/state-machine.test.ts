import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DictationStateMachine } from '../src/state-machine.js';

test('full happy path: start -> stop -> succeed', () => {
  const sm = new DictationStateMachine();
  const seen: string[] = [];
  sm.subscribe((s) => seen.push(s.status));

  const session = sm.start();
  assert.equal(sm.state.status, 'listening');
  assert.ok(sm.isActive);

  sm.stop();
  assert.equal(sm.state.status, 'processing');

  sm.succeed();
  assert.equal(sm.state.status, 'idle');
  assert.equal(sm.state.error, null);
  assert.ok(seen.includes('listening') && seen.includes('processing'));
  assert.equal(session, 1);
});

test('cancel dismisses and reset returns to idle', () => {
  const sm = new DictationStateMachine();
  sm.start();
  sm.cancel();
  assert.equal(sm.state.status, 'dismissed');
  sm.reset();
  assert.equal(sm.state.status, 'idle');
});

test('fail records the error and session increments per start', () => {
  const sm = new DictationStateMachine();
  sm.start();
  sm.fail('mic gone');
  assert.equal(sm.state.status, 'error');
  assert.equal(sm.state.error, 'mic gone');
  sm.reset();
  assert.equal(sm.start(), 2);
});

test('a retry moves through retrying back into processing', () => {
  const sm = new DictationStateMachine();
  const seen: string[] = [];
  sm.subscribe((s) => seen.push(s.status));
  sm.start();
  sm.stop();
  assert.equal(sm.state.status, 'processing');

  sm.retry();
  assert.equal(sm.state.status, 'retrying');
  sm.resumeProcessing();
  assert.equal(sm.state.status, 'processing');
  assert.deepEqual(seen.filter((s) => s === 'retrying' || s === 'processing'), ['processing', 'retrying', 'processing']);
});

test('cancelling an idle session is not a transition', () => {
  const sm = new DictationStateMachine();
  const seen: string[] = [];
  sm.subscribe((s) => seen.push(s.status));
  sm.cancel();
  assert.equal(sm.state.status, 'idle');
  assert.deepEqual(seen, []);
});

test('an unknown transition is refused instead of applied', () => {
  const sm = new DictationStateMachine();
  sm.start();
  sm.stop();
  assert.equal(sm.state.status, 'processing');

  const warnings: string[] = [];
  const original = console.warn;
  console.warn = (message?: unknown): void => {
    warnings.push(String(message));
  };
  try {
    // `processing` may not go straight back to `initializing`: the transition
    // table is the contract, so the move is refused - and reported.
    sm.start();
  } finally {
    console.warn = original;
  }
  assert.equal(sm.state.status, 'processing');
  assert.ok(warnings.length >= 1);
  for (const warning of warnings) assert.match(warning, /invalid transition/);
});
