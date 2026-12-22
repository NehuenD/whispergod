import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chunkTranscript, transcriptText } from '../src/meeting.js';
import { classifyInputDevices, isVirtualInputDevice, transcriptText } from '../src/meeting.js';
import type { MeetingSegment } from '../src/meeting.js';

function seg(partial: Partial<MeetingSegment> & { startMs: number; text: string }): MeetingSegment {
  return {
    id: `s${partial.startMs}`,
    meetingId: 'm1',
    startMs: partial.startMs,
    endMs: partial.startMs + 1000,
    text: partial.text,
    isFinal: partial.isFinal ?? true,
    speaker: partial.speaker ?? null,
  };
}

test('transcriptText prefixes speakers and orders by startMs', () => {
  const out = transcriptText([
    seg({ startMs: 2000, text: 'second', speaker: 'Others' }),
    seg({ startMs: 1000, text: 'first', speaker: 'You' }),
    seg({ startMs: 3000, text: 'third', speaker: null }),
  ]);
  assert.equal(out, 'You: first\nOthers: second\nthird');
});

test('transcriptText drops non-final and empty segments', () => {
  const out = transcriptText([
    seg({ startMs: 0, text: 'dropped', isFinal: false }),
    seg({ startMs: 1, text: '   ' }),
    seg({ startMs: 2, text: 'kept' }),
  ]);
  assert.equal(out, 'kept');
});

test('chunkTranscript keeps a short transcript whole', () => {
  assert.deepEqual(chunkTranscript('one\ntwo', 1000), ['one\ntwo']);
});

test('chunkTranscript splits on line boundaries and keeps every line', () => {
  const text = 'aaaa\nbbbb\ncccc\ndddd';
  const chunks = chunkTranscript(text, 10);
  assert.ok(chunks.length > 1);
  for (const chunk of chunks) assert.ok(chunk.length <= 10);
  assert.equal(chunks.join('\n'), text);
});

test('chunkTranscript cuts a line that is longer than the budget', () => {
  const chunks = chunkTranscript('x'.repeat(25), 10);
  assert.equal(chunks.length, 3);
  assert.equal(chunks.join(''), 'x'.repeat(25));
});

test('chunkTranscript drops blank lines', () => {
  // A blank line carries nothing, so it is not worth a line of its own.
  assert.deepEqual(chunkTranscript('one\n\n\ntwo', 1000), ['one\ntwo']);
  assert.deepEqual(chunkTranscript('   \n  ', 1000), []);
});
test('a loopback input device is recognised by its name', () => {
  assert.equal(isVirtualInputDevice('Stereo Mix (Realtek(R) Audio)'), true);
  assert.equal(isVirtualInputDevice('CABLE Output (VB-Audio Virtual Cable)'), true);
  assert.equal(isVirtualInputDevice('VoiceMeeter Output'), true);
  assert.equal(isVirtualInputDevice('OBS Virtual Camera'), true);
});

test('a real microphone is not treated as virtual', () => {
  assert.equal(isVirtualInputDevice('MacBook Pro Microphone'), false);
  assert.equal(isVirtualInputDevice('Microphone (2- USB Audio Device)'), false);
  assert.equal(isVirtualInputDevice(''), false);
});

test('classifyInputDevices flags the loopback devices and keeps them listed', () => {
  const out = classifyInputDevices([
    { id: 'a', label: 'MacBook Pro Microphone' },
    { id: 'b', label: 'Stereo Mix' },
  ]);
  assert.equal(out.length, 2);
  assert.equal(out[0]?.isVirtual, false);
  assert.equal(out[1]?.isVirtual, true);
});
