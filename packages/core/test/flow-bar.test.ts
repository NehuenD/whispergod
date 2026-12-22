import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  FLOW_BAR_STATES,
  applyFlowBarDictation,
  applyFlowBarEvent,
  computeFlowBarView,
  flowBarAutoDismissMs,
  flowBarState,
  initialFlowBarModel,
  type FlowBarDictation,
  type FlowBarState,
} from '../src/flow-bar.js';

const dictation = (patch: Partial<FlowBarDictation>): FlowBarDictation => ({
  status: 'idle',
  recording: 'idle',
  ...patch,
});

test('the enum lists exactly the states the pipeline can enter', () => {
  assert.equal(FLOW_BAR_STATES.length, 11);
  assert.equal(new Set(FLOW_BAR_STATES).size, 11);
});

test('every state is reachable through the preview event', () => {
  for (const state of FLOW_BAR_STATES) {
    const model = applyFlowBarEvent(initialFlowBarModel(), { type: 'preview', state });
    assert.equal(flowBarState(model), state);
    const view = computeFlowBarView(model);
    assert.equal(view.state, state);
  }
});

test('every state is produced by a real event, not only by the preview', () => {
  const produced = new Set<FlowBarState>([
    flowBarState(applyFlowBarDictation(initialFlowBarModel(), dictation({ status: 'idle' }))),
    flowBarState(applyFlowBarDictation(initialFlowBarModel(), dictation({ status: 'dismissed' }))),
    flowBarState(applyFlowBarDictation(initialFlowBarModel(), dictation({ status: 'initializing' }))),
    flowBarState(
      applyFlowBarDictation(initialFlowBarModel(), dictation({ status: 'listening', recording: 'recording', trigger: 'hotkey' })),
    ),
    flowBarState(
      applyFlowBarDictation(initialFlowBarModel(), dictation({ status: 'listening', recording: 'recording', trigger: 'popo' })),
    ),
    flowBarState(applyFlowBarDictation(initialFlowBarModel(), dictation({ status: 'processing' }))),
    flowBarState(applyFlowBarEvent(initialFlowBarModel(), { type: 'polish', phase: 'start' })),
    flowBarState(applyFlowBarEvent(initialFlowBarModel(), { type: 'polish', phase: 'applied' })),
    flowBarState(applyFlowBarEvent(initialFlowBarModel(), { type: 'polish', phase: 'none' })),
    flowBarState(applyFlowBarEvent(initialFlowBarModel(), { type: 'polish', phase: 'failed' })),
    flowBarState(applyFlowBarEvent(initialFlowBarModel(), { type: 'auto-cleanup-completed' })),
    flowBarState(applyFlowBarDictation(initialFlowBarModel(), dictation({ status: 'error', error: 'x' }))),
  ]);
  for (const state of FLOW_BAR_STATES) {
    assert.ok(produced.has(state), `${state} is not produced by any production event`);
  }
});

test('dictation status maps onto the capture states', () => {
  const map = (d: FlowBarDictation): FlowBarState => flowBarState(applyFlowBarDictation(initialFlowBarModel(), d));
  assert.equal(map(dictation({ status: 'idle' })), 'resting');
  assert.equal(map(dictation({ status: 'initializing', recording: 'recording' })), 'initializing');
  assert.equal(map(dictation({ status: 'listening', recording: 'recording', trigger: 'ptt' })), 'active_ptt');
  assert.equal(map(dictation({ status: 'listening', recording: 'recording', trigger: 'hotkey' })), 'active_ptt');
  assert.equal(map(dictation({ status: 'listening', recording: 'recording', trigger: 'popo' })), 'active_popo');
  assert.equal(map(dictation({ status: 'processing', recording: 'compressing' })), 'processing');
  assert.equal(map(dictation({ status: 'stopping', recording: 'flushing' })), 'processing');
  assert.equal(map(dictation({ status: 'retrying', recording: 'compressing' })), 'processing');
  assert.equal(map(dictation({ status: 'error', recording: 'idle', error: 'boom' })), 'error');
  assert.equal(map(dictation({ status: 'dismissed' })), 'resting');
});

test('resting carries the last outcome as copy + tone', () => {
  const view = (d: FlowBarDictation) => computeFlowBarView(applyFlowBarDictation(initialFlowBarModel(), d));
  assert.equal(view(dictation({})).label, 'Ready');
  assert.equal(view(dictation({})).tone, 'neutral');
  assert.deepEqual(
    [view(dictation({ outcome: 'formatted' })).label, view(dictation({ outcome: 'formatted' })).tone],
    ['Pasted', 'success'],
  );
  assert.deepEqual(
    [view(dictation({ outcome: 'empty' })).label, view(dictation({ outcome: 'empty' })).tone],
    ['No speech detected', 'warning'],
  );
  assert.equal(view(dictation({ outcome: 'blocked', error: 'Policy' })).label, 'Blocked by policy');
  assert.equal(view(dictation({ outcome: 'blocked', error: 'Policy' })).detail, 'Policy');
  assert.equal(view(dictation({ outcome: 'dismissed' })).label, 'Cancelled');
});

test('a missed paste reports the clipboard fallback', () => {
  const view = (d: FlowBarDictation) => computeFlowBarView(applyFlowBarDictation(initialFlowBarModel(), d));
  const copied = dictation({ outcome: 'formatted', copiedToClipboard: true, text: 'hello' });
  assert.equal(view(copied).label, 'Copied to clipboard');
  assert.equal(view(copied).tone, 'success');
  assert.equal(view(copied).detail, 'hello');
  assert.equal(view(copied).sound, 'paste');
  assert.equal(view(dictation({ outcome: 'formatted' })).label, 'Pasted');
});

test('sounds are mapped per state', () => {
  const soundFor = (d: FlowBarDictation) => computeFlowBarView(applyFlowBarDictation(initialFlowBarModel(), d)).sound;
  assert.equal(soundFor(dictation({ status: 'listening', recording: 'recording', trigger: 'ptt' })), 'dictation-start');
  assert.equal(soundFor(dictation({ status: 'listening', recording: 'recording', trigger: 'popo' })), 'popo-lock');
  assert.equal(soundFor(dictation({ status: 'processing', recording: 'compressing' })), 'dictation-stop');
  assert.equal(soundFor(dictation({ outcome: 'formatted' })), 'paste');
  assert.equal(soundFor(dictation({ status: 'error', error: 'x' })), 'error');
  assert.equal(soundFor(dictation({})), null);
});

test('capture states keep the pill interactive between states', () => {
  const active = computeFlowBarView(applyFlowBarDictation(initialFlowBarModel(), dictation({ status: 'listening', recording: 'recording', trigger: 'ptt' })));
  assert.equal(active.showCancel, true);
  assert.equal(active.action?.id, 'finish');
  assert.equal(active.action?.label, 'Finish');
  assert.equal(active.waveform, 'live');
  assert.equal(active.showOptions, false);

  const locked = computeFlowBarView(applyFlowBarDictation(initialFlowBarModel(), dictation({ status: 'listening', recording: 'recording', trigger: 'popo' })));
  assert.equal(locked.action?.id, 'finish');

  const processing = computeFlowBarView(applyFlowBarDictation(initialFlowBarModel(), dictation({ status: 'processing', recording: 'compressing' })));
  assert.equal(processing.showCancel, false);
  assert.equal(processing.waveform, 'processing');

  const initializing = computeFlowBarView(applyFlowBarDictation(initialFlowBarModel(), dictation({ status: 'initializing', recording: 'recording' })));
  assert.equal(initializing.label, 'Starting…');
  assert.equal(initializing.showCancel, true);
});

test('the lock is offered while dictating and reports whether it is engaged', () => {
  const view = (d: FlowBarDictation) => computeFlowBarView(applyFlowBarDictation(initialFlowBarModel(), d));
  const listening = view(dictation({ status: 'listening', recording: 'recording', trigger: 'ptt' }));
  assert.equal(listening.showLock, true);
  assert.equal(listening.locked, false);

  const locked = view(dictation({ status: 'listening', recording: 'recording', trigger: 'popo' }));
  assert.equal(locked.showLock, true);
  assert.equal(locked.locked, true);
  assert.equal(locked.label, 'Listening · locked');
  assert.equal(locked.sound, 'popo-lock');

  // The lock is a capture-time control: it is not offered once the text is
  // on its way.
  assert.equal(view(dictation({ status: 'processing' })).showLock, false);
  assert.equal(view(dictation({ status: 'idle' })).showLock, false);
});

test('polish events drive the transient overlay', () => {
  let model = initialFlowBarModel();
  model = applyFlowBarEvent(model, { type: 'polish', phase: 'start' });
  assert.equal(flowBarState(model), 'polish_processing');
  model = applyFlowBarEvent(model, { type: 'polish', phase: 'applied' });
  assert.equal(flowBarState(model), 'polish_completed_action');
  assert.equal(computeFlowBarView(model).action?.id, 'undo');
  model = applyFlowBarEvent(model, { type: 'polish', phase: 'failed' });
  assert.equal(flowBarState(model), 'polish_failed');
  // The failed polish offers its own retry, not the dictation's.
  assert.equal(computeFlowBarView(model).action?.id, 'retry-polish');
  model = applyFlowBarEvent(model, { type: 'dismiss' });
  assert.equal(flowBarState(model), 'resting');
});

test('the automatic cleanup is confirmed in the bar', () => {
  const model = applyFlowBarEvent(initialFlowBarModel(), { type: 'auto-cleanup-completed' });
  assert.equal(flowBarState(model), 'auto_cleanup_completed');
  const view = computeFlowBarView(model);
  assert.equal(view.label, 'Cleaned up');
  assert.equal(view.tone, 'success');
  assert.equal(view.sound, 'success');
  assert.equal(flowBarAutoDismissMs('auto_cleanup_completed'), 4000);
});

test('a new dictation clears any transient overlay', () => {
  let model = applyFlowBarEvent(initialFlowBarModel(), { type: 'auto-cleanup-completed' });
  assert.equal(flowBarState(model), 'auto_cleanup_completed');
  model = applyFlowBarDictation(model, dictation({ status: 'listening', recording: 'recording', trigger: 'ptt' }));
  assert.equal(flowBarState(model), 'active_ptt');
});

test('auto-dismiss timers follow the documented timing', () => {
  assert.equal(flowBarAutoDismissMs('resting'), null);
  assert.equal(flowBarAutoDismissMs('active_ptt'), null);
  assert.equal(flowBarAutoDismissMs('active_popo'), null);
  assert.equal(flowBarAutoDismissMs('processing'), null);
  assert.equal(flowBarAutoDismissMs('initializing'), null);
  assert.equal(flowBarAutoDismissMs('polish_processing'), null);
  assert.equal(flowBarAutoDismissMs('polish_completed_action'), 8000);
  assert.equal(flowBarAutoDismissMs('polish_completed_na'), 4000);
  assert.equal(flowBarAutoDismissMs('polish_failed'), 6000);
  assert.equal(flowBarAutoDismissMs('error'), 8000);
});

test('a nudge carries a hint until the next dictation clears it', () => {
  let model = initialFlowBarModel();
  model = applyFlowBarEvent(model, { type: 'nudge', text: 'The paste did not land.' });
  assert.equal(model.nudge, 'The paste did not land.');
  model = applyFlowBarDictation(model, { status: 'listening', recording: 'recording' });
  assert.equal(model.nudge, null);
});

test('a dismiss clears the nudge', () => {
  let model = initialFlowBarModel();
  model = applyFlowBarEvent(model, { type: 'nudge', text: 'Try again.' });
  model = applyFlowBarEvent(model, { type: 'dismiss' });
  assert.equal(model.nudge, null);
});