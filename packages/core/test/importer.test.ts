import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseImport, parseDictionaryImport } from '../src/importer.js';

test('parseImport reads a JSON array of meetings', () => {
  const json = JSON.stringify([
    { title: 'Kickoff', transcript: 'hello world', summary: 's', action_items: 'do x' },
    { name: 'Standup', text: 'quick sync' },
  ]);
  const out = parseImport(json, 'export.json');
  assert.equal(out.length, 2);
  assert.equal(out[0]?.title, 'Kickoff');
  assert.equal(out[0]?.actionItems, 'do x');
  assert.equal(out[1]?.title, 'Standup');
});

test('parseImport reads a { meetings: [...] } wrapper', () => {
  const out = parseImport(JSON.stringify({ meetings: [{ title: 'A', transcript: 't' }] }), 'x.json');
  assert.equal(out.length, 1);
  assert.equal(out[0]?.title, 'A');
});

test('parseImport skips JSON entries without a transcript', () => {
  const out = parseImport(JSON.stringify([{ title: 'empty' }, { title: 'ok', transcript: 't' }]), 'x.json');
  assert.equal(out.length, 1);
  assert.equal(out[0]?.title, 'ok');
});

test('parseImport treats markdown with a leading # heading as title + transcript', () => {
  const out = parseImport('# Weekly sync\n\nWe discussed the roadmap.', 'notes.md');
  assert.equal(out.length, 1);
  assert.equal(out[0]?.title, 'Weekly sync');
  assert.match(out[0]?.transcript ?? '', /roadmap/);
});

test('parseImport falls back to the filename and full body for plain text', () => {
  const out = parseImport('just some text', 'my-meeting.txt');
  assert.equal(out[0]?.title, 'my-meeting');
  assert.equal(out[0]?.transcript, 'just some text');
});

test('parseImport returns nothing for empty content', () => {
  assert.deepEqual(parseImport('   ', 'x.txt'), []);
});

test('parseImport returns [] for empty or invalid-meeting JSON instead of fabricating (C3)', () => {
  assert.deepEqual(parseImport('[]', 'x.json'), []);
  assert.deepEqual(parseImport(JSON.stringify({ meetings: [] }), 'x.json'), []);
});

test('parseImport reports a file that yields no meeting instead of dropping it', () => {
  assert.throws(() => parseImport(JSON.stringify([{ title: 'no transcript' }]), 'x.json'), /No transcript could be read/);
  assert.throws(() => parseImport(JSON.stringify({ title: 'object without transcript' }), 'x.json'), /No transcript could be read/);
});

test('parseImport still falls back to text for JSON-looking content that fails to parse', () => {
  const out = parseImport('{ not valid json', 'notes.txt');
  assert.equal(out.length, 1);
  assert.equal(out[0]?.transcript, '{ not valid json');
});

test('parseImport reads a transcript that is an array of segments', () => {
  const json = JSON.stringify({
    meetings: [
      {
        title: 'Segment array style',
        createdAt: '2026-03-04T10:00:00.000Z',
        transcript: [
          { speaker: 'Ada', text: 'good morning' },
          { speaker: 'Grace', text: 'morning' },
        ],
        summary: 'a greeting',
        action_items: ['ship it'],
      },
    ],
  });
  const out = parseImport(json, 'export-array.json');
  assert.equal(out.length, 1);
  assert.equal(out[0]?.title, 'Segment array style');
  assert.equal(out[0]?.createdAt, '2026-03-04T10:00:00.000Z');
  assert.match(out[0]?.transcript ?? '', /Ada: good morning/);
  assert.match(out[0]?.transcript ?? '', /Grace: morning/);
  assert.equal(out[0]?.summary, 'a greeting');
  assert.equal(out[0]?.actionItems, 'ship it');
});

test('parseImport reads a meeting nested in a wrapper object', () => {
  const json = JSON.stringify({ meeting: { name: 'Nested', transcript: [{ text: 'hello' }] } });
  const out = parseImport(json, 'nested.json');
  assert.equal(out.length, 1);
  assert.equal(out[0]?.title, 'Nested');
  assert.equal(out[0]?.transcript, 'hello');
});

test('parseImport reads a transcript wrapped in a segments object', () => {
  const json = JSON.stringify([{ title: 'Segment object style', transcript: { segments: [{ text: 'one' }, { text: 'two' }] } }]);
  const out = parseImport(json, 'export-segments.json');
  assert.equal(out.length, 1);
  assert.equal(out[0]?.transcript, 'one\ntwo');
});

test('parseImport reads a list of transcripts under a wrapper key', () => {
  const json = JSON.stringify({ transcripts: [{ title: 'A', transcript: 'a' }, { title: 'B', transcript: 'b' }] });
  const out = parseImport(json, 'transcripts.json');
  assert.equal(out.length, 2);
  assert.deepEqual(out.map((m) => m.title), ['A', 'B']);
});

test('parseDictionaryImport reads a JSON array of rows', () => {
  const json = JSON.stringify([
    { phrase: 'btw', replacement: 'by the way' },
    { term: 'Qwen' },
  ]);
  const out = parseDictionaryImport(json, 'terms.json');
  assert.equal(out.length, 2);
  assert.equal(out[0]?.phrase, 'btw');
  assert.equal(out[0]?.replacement, 'by the way');
  assert.equal(out[1]?.phrase, 'Qwen');
  assert.equal(out[1]?.replacement, null);
});

test('parseDictionaryImport reads a list under a wrapper key', () => {
  const out = parseDictionaryImport(JSON.stringify({ terms: [{ phrase: 'a', written: 'b' }] }), 'x.json');
  assert.equal(out.length, 1);
  assert.equal(out[0]?.replacement, 'b');
});

test('parseDictionaryImport reads a list of plain strings', () => {
  const out = parseDictionaryImport(JSON.stringify(['alpha', 'beta']), 'x.json');
  assert.deepEqual(out.map((e) => e.phrase), ['alpha', 'beta']);
});

test('parseDictionaryImport marks a snippet row', () => {
  const out = parseDictionaryImport(JSON.stringify([{ phrase: 'my signature', replacement: 'Best', isSnippet: true }]), 'x.json');
  assert.equal(out[0]?.isSnippet, true);
});

test('parseDictionaryImport reads CSV with a header row', () => {
  const out = parseDictionaryImport('phrase,replacement\nbtw,by the way\nQwen,Qwen', 'terms.csv');
  assert.equal(out.length, 2);
  assert.equal(out[0]?.phrase, 'btw');
  assert.equal(out[0]?.replacement, 'by the way');
  assert.equal(out[1]?.phrase, 'Qwen');
});

test('parseDictionaryImport reads one term per line', () => {
  const out = parseDictionaryImport('btw\nQwen\n\n# a comment', 'terms.txt');
  assert.deepEqual(out.map((e) => e.phrase), ['btw', 'Qwen']);
  assert.equal(out[0]?.replacement, null);
});

test('parseDictionaryImport reads the arrow form', () => {
  const out = parseDictionaryImport('btw -> by the way', 'terms.txt');
  assert.equal(out[0]?.phrase, 'btw');
  assert.equal(out[0]?.replacement, 'by the way');
});

test('parseDictionaryImport collapses duplicate phrases', () => {
  const out = parseDictionaryImport('btw\nBTW', 'terms.txt');
  assert.equal(out.length, 1);
});

test('parseDictionaryImport reports a JSON file with no readable row', () => {
  assert.throws(() => parseDictionaryImport(JSON.stringify([{ note: 'no phrase' }]), 'x.json'), /No dictionary entries could be read/);
});