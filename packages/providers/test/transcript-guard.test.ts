import { test } from 'node:test';
import assert from 'node:assert/strict';
import { guardTranscript, hasWords } from '../src/asr/transcript-guard.js';

/**
 * The recognition-bias prompt the app sends with every dictation when the
 * dictionary holds the two words that made this bug: `dictionaryPrompt`
 * repeats the list twice (see packages/core/src/dictionary.ts).
 */
const PROMPT = 'Qwen, Whispergod. Qwen, Whispergod';

test('drops a transcript that is only the prompt (the silence hallucination)', () => {
  assert.equal(guardTranscript('Qwen, Whispergod', PROMPT), '');
  assert.equal(guardTranscript(' Qwen, Whispergod\n', PROMPT), '');
  assert.equal(guardTranscript('Qwen, Whispergod. Qwen, Whispergod', PROMPT), '');
  assert.equal(guardTranscript('Qwen, Whispergod, Qwen, Whispergod, Qwen, Whispergod', PROMPT), '');
});

test('drops the echo in other casing, spacing and punctuation', () => {
  assert.equal(guardTranscript('QWEN WHISPERGOD', PROMPT), '');
  assert.equal(guardTranscript('qwen,whispergod', PROMPT), '');
  assert.equal(guardTranscript('Qwen... Whispergod...', PROMPT), '');
});

test('tolerates the spelling shifts of a decoded (not copied) echo', () => {
  // whisper.cpp does not copy the prompt: it decodes words with the same
  // pronunciation, so the echo can arrive misspelled.
  assert.equal(guardTranscript('Kwen, Whispergod', PROMPT), '');
  assert.equal(guardTranscript('Quen, Wispergod', PROMPT), '');
  assert.equal(guardTranscript('Qwen, Whispargod', PROMPT), '');
});

test('accepts a prompt word split into two decoded words', () => {
  assert.equal(guardTranscript('Qwen, Whisper god', PROMPT), '');
  assert.equal(guardTranscript('Qwen, Whisper god Okay, before I restart.', PROMPT), 'Okay, before I restart.');
});

test('strips an echo prepended to real speech', () => {
  // Observed in production: the decoder filled the quiet lead-in with the
  // prompt, then transcribed what the user actually said.
  assert.equal(
    guardTranscript('Qwen, Whispergod Oh yeah, yeah, I understand. It is completely local first.', PROMPT),
    'Oh yeah, yeah, I understand. It is completely local first.',
  );
  assert.equal(
    guardTranscript('Qwen, Whispergod\n Okay, before I restart, I got two other tasks.', PROMPT),
    'Okay, before I restart, I got two other tasks.',
  );
  assert.equal(guardTranscript('Qwen, Whispergod. It is completely local first.', PROMPT), 'It is completely local first.');
});

test('strips an echo appended after real speech', () => {
  // The trailing period of the real sentence is kept; the echo's glue is not.
  assert.equal(
    guardTranscript('It is completely local first. Qwen, Whispergod', PROMPT),
    'It is completely local first.',
  );
  assert.equal(guardTranscript('It is completely local first. Qwen, Whispergod. Qwen, Whispergod.', PROMPT), 'It is completely local first.');
});

test('keeps a genuine mention of one dictionary word', () => {
  const text = 'Qwen, what do you think about this approach?';
  assert.equal(guardTranscript(text, PROMPT), text);
  assert.equal(guardTranscript('Whispergod is a local dictation app.', PROMPT), 'Whispergod is a local dictation app.');
  assert.equal(guardTranscript('I use Qwen for coding.', PROMPT), 'I use Qwen for coding.');
});

test('keeps text that only looks like the prompt from a distance', () => {
  const text = 'When does the new version come out?';
  assert.equal(guardTranscript(text, PROMPT), text);
  assert.equal(guardTranscript('When, where and why?', PROMPT), 'When, where and why?');
});

test('does nothing without a prompt', () => {
  assert.equal(guardTranscript('Qwen, Whispergod', undefined), 'Qwen, Whispergod');
  assert.equal(guardTranscript('Qwen, Whispergod', null), 'Qwen, Whispergod');
  assert.equal(guardTranscript('Qwen, Whispergod', ''), 'Qwen, Whispergod');
  assert.equal(guardTranscript('Qwen, Whispergod', '   '), 'Qwen, Whispergod');
});

test('drops text that carries no words at all', () => {
  // A decoder with nothing to transcribe sometimes emits punctuation.
  assert.equal(guardTranscript(' .', PROMPT), '');
  assert.equal(guardTranscript('.', PROMPT), '');
  assert.equal(guardTranscript('…', PROMPT), '');
  assert.equal(guardTranscript('♪', PROMPT), '');
  assert.equal(guardTranscript('', PROMPT), '');
  assert.equal(guardTranscript(null, PROMPT), '');
  assert.equal(guardTranscript(undefined, PROMPT), '');
  assert.equal(guardTranscript('  \n\t ', PROMPT), '');
});

test('a single repeated prompt term does not count as an echo', () => {
  // One dictionary word alone is a real dictation; only a run that reproduces
  // the list is treated as the decoder continuing the prompt.
  assert.equal(guardTranscript('Qwen', PROMPT), 'Qwen');
  assert.equal(guardTranscript('Whispergod', PROMPT), 'Whispergod');
});

test('a single-term prompt does not eat a two-word utterance', () => {
  // With one dictionary word the prompt is that word repeated; a two-word
  // sentence containing it is still speech.
  assert.equal(guardTranscript('Qwen costs money', 'Qwen. Qwen'), 'Qwen costs money');
});

test('a two-word genuine dictation of the dictionary is treated as echo', () => {
  // Documented trade-off: this is indistinguishable from the hallucination, and
  // dropping it is safer than pasting words the audio may not contain.
  assert.equal(guardTranscript('Qwen, Whispergod', PROMPT), '');
});

test('hasWords distinguishes words from punctuation and symbols', () => {
  assert.equal(hasWords('hello'), true);
  assert.equal(hasWords('42'), true);
  assert.equal(hasWords(' ... '), false);
  assert.equal(hasWords('♪'), false);
});

/**
 * A dictionary larger than the two words that exposed the bug. `dictionaryPrompt`
 * repeats the whole list, so a full-prompt echo is twice as long; the trailing
 * scan must still be able to cover it.
 */
const BIG_PROMPT = [
  'Qwen',
  'Whispergod',
  'Kubernetes',
  'Postgres',
  'TypeScript',
  'Anthropic',
  'Ollama',
  'Whisper',
  'Electron',
].join(', ');
const BIG_PROMPT_REPEATED = `${BIG_PROMPT}. ${BIG_PROMPT}`;

test('a trailing echo is stripped completely for a large dictionary', () => {
  assert.equal(guardTranscript(`It is completely local first. ${BIG_PROMPT_REPEATED}`, BIG_PROMPT_REPEATED), 'It is completely local first.');
  assert.equal(guardTranscript(`${BIG_PROMPT_REPEATED} It is completely local first.`, BIG_PROMPT_REPEATED), 'It is completely local first.');
  assert.equal(guardTranscript(BIG_PROMPT_REPEATED, BIG_PROMPT_REPEATED), '');
});

test('a trailing echo split across two decoded words is stripped', () => {
  assert.equal(guardTranscript('It is local. Qwen, Whisper god', PROMPT), 'It is local.');
});

test('the punctuation wrapping an echo goes with it', () => {
  // The decoder wraps its hallucination in quotes/parentheses, and the seam must
  // not keep half of the wrapper.
  assert.equal(guardTranscript('It is local. "Qwen, Whispergod"', PROMPT), 'It is local.');
  assert.equal(guardTranscript('It is local (Qwen, Whispergod)', PROMPT), 'It is local');
  assert.equal(guardTranscript('He said «Qwen, Whispergod»', PROMPT), 'He said');
  assert.equal(guardTranscript('"Qwen, Whispergod" is what I said', PROMPT), 'is what I said');
});

test('a compound split counts as one prompt term, not two', () => {
  // "Whisper god" reproduces one dictionary word, so a two-term run is not a
  // three-term echo: this is a mixed sentence and has to survive.
  const prompt = 'Whispergod, Qwen, Kubernetes. Whispergod, Qwen, Kubernetes';
  assert.equal(guardTranscript('Whisper god, Qwen, and then we go.', prompt), 'Whisper god, Qwen, and then we go.');
});

test('very short dictionary terms must match exactly', () => {
  // One edit turns "AI" into "An" and "Go" into "So": short terms are not fuzzy.
  assert.equal(guardTranscript('An ML model is running.', 'AI, ML. AI, ML'), 'An ML model is running.');
  assert.equal(guardTranscript('I go there every day.', 'R, Go. R, Go'), 'I go there every day.');
});

test('a sentence that opens with the whole small dictionary is truncated (documented)', () => {
  // Same output shape as the echo, so the guard cannot tell them apart. The run
  // is removed and the rest of the sentence is kept: nothing invented is pasted.
  assert.equal(guardTranscript('Claude Code is a great tool for this.', 'Claude, Code. Claude, Code'), 'is a great tool for this.');
});

