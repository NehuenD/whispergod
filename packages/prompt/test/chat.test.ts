import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMeetingChatMessages } from '../src/chat.js';
import { estimateTokens, flowTokenBudget, type ChatMessage, type ChatTurn, type Citation } from '@whispergod/core';

const cites: Citation[] = [
  {
    meetingId: 'm1',
    noteId: null,
    title: 'Budget sync',
    snippet: 'budget is 50k',
    text: 'The budget is 50k for Q3.',
    snippetStart: 4,
  },
];

/** A long document whose only useful sentence sits past the old 8 000-char head. */
function deepDocument(): { citation: Citation; text: string } {
  const head = `FIRST-ONLY-MARKER${'x'.repeat(6000)}`;
  const relevant = 'the launch date is March 3';
  const after = 'y'.repeat(3000);
  const text = `${head}${relevant}${after}`;
  return {
    text,
    citation: {
      meetingId: 'm1',
      noteId: null,
      title: 'Launch plan',
      snippet: `…${relevant}…`,
      text,
      snippetStart: text.indexOf('launch'),
    },
  };
}

function userTurn(content: string): ChatTurn {
  return { id: `u${content.length}`, threadId: 'th', role: 'user', content, citations: [], createdAt: '' };
}

function assistantTurn(content: string): ChatTurn {
  return { id: `a${content.length}`, threadId: 'th', role: 'assistant', content, citations: [], createdAt: '' };
}

/** The source-block body of each citation, with its `[n] title` header removed. */
function sourceBodies(msgs: ChatMessage[]): string[] {
  const last = msgs[msgs.length - 1]!.content;
  const sources = last.slice(last.indexOf('\n') + 1).split('\n\nQuestion:')[0]!;
  return sources.split(/\n\n(?=\[\d+\] )/).map((block) => block.replace(/^\[\d+\] [^\n]*\n/, ''));
}

test('buildMeetingChatMessages numbers sources and includes the question', () => {
  const msgs = buildMeetingChatMessages('what is the budget?', cites, []);
  assert.equal(msgs[0].role, 'system');
  const last = msgs[msgs.length - 1];
  assert.match(last.content, /\[1\] Budget sync/);
  assert.match(last.content, /what is the budget\?/);
});

test('the source carries the document around the match, not only the snippet', () => {
  const msgs = buildMeetingChatMessages('what is the budget?', cites, []);
  const last = msgs[msgs.length - 1];
  assert.match(last.content, /The budget is 50k for Q3\./);
});

test('buildMeetingChatMessages includes recent history and caps it at six turns', () => {
  const history = Array.from({ length: 10 }, (_, i) => userTurn(`msg ${i}`));
  const msgs = buildMeetingChatMessages('q', cites, history);
  assert.equal(msgs.length, 1 + 6 + 1);
  assert.equal(msgs[1].content, 'msg 4');
});

test('historyTurns caps the replay explicitly and 0 replays nothing', () => {
  const history = Array.from({ length: 10 }, (_, i) => userTurn(`msg ${i}`));
  assert.equal(buildMeetingChatMessages('q', cites, history, { historyTurns: 2 }).length, 4);
  assert.equal(buildMeetingChatMessages('q', cites, history, { historyTurns: 0 }).length, 2);
});

test('buildMeetingChatMessages handles no sources', () => {
  const msgs = buildMeetingChatMessages('q', [], []);
  assert.match(msgs[msgs.length - 1].content, /no relevant sources found/);
});

test('the citation markers of a replayed answer are stripped', () => {
  // The new source block numbers from [1] again, so the older markers would
  // point at the wrong sources.
  const msgs = buildMeetingChatMessages('q', cites, [assistantTurn('It is 50k [1].')]);
  assert.equal(msgs[1]?.content, 'It is 50k.');
});

test('focused sources (the default) window around the match instead of the head', () => {
  const { citation } = deepDocument();
  const msgs = buildMeetingChatMessages('when is the launch?', [citation], []);
  const sourceBlock = msgs[msgs.length - 1].content;
  assert.match(sourceBlock, /the launch date is March 3/);
  assert.doesNotMatch(sourceBlock, /FIRST-ONLY-MARKER/);
  const [body] = sourceBodies(msgs);
  assert.ok(body !== undefined);
  // A ~1 200-character window plus the two cut markers.
  assert.ok(body.length <= 1_202, `window was ${body.length} chars`);
  assert.ok(body.length >= 1_000, `window was ${body.length} chars`);
});

test('the three-argument call is exactly the focused default', () => {
  assert.deepEqual(buildMeetingChatMessages('q', cites, []), buildMeetingChatMessages('q', cites, [], {}));
});

test('focusedSources: false reproduces the legacy source block byte-for-byte', () => {
  const text = `${'HEAD '.repeat(2000)}LATE-MARKER`;
  const legacy: Citation[] = [
    { meetingId: 'm1', noteId: null, title: 'Long', snippet: 'snippet', text, snippetStart: 0 },
  ];
  const msgs = buildMeetingChatMessages('q', legacy, [], { focusedSources: false });
  assert.equal(msgs[msgs.length - 1].content, `Sources:\n[1] Long\n${text.slice(0, 8000)}\n\nQuestion: q`);
  assert.doesNotMatch(msgs[msgs.length - 1].content, /LATE-MARKER/);
});

test('focused sources fall back to the snippet when the offset is unknown', () => {
  const unknown: Citation[] = [
    {
      meetingId: 'm1',
      noteId: null,
      title: 'Stored',
      snippet: 'SNIPPET-ONLY-EXCERPT',
      text: 'x'.repeat(20_000),
    },
  ];
  const msgs = buildMeetingChatMessages('q', unknown, []);
  const last = msgs[msgs.length - 1].content;
  assert.match(last, /SNIPPET-ONLY-EXCERPT/);
  assert.deepEqual(sourceBodies(msgs), ['SNIPPET-ONLY-EXCERPT']);
});

test('a focus window is never shrunk below a useful size', () => {
  const muchHistory = Array.from({ length: 6 }, () => userTurn('z'.repeat(2000)));
  const msgs = buildMeetingChatMessages('q', [deepDocument().citation], muchHistory, {
    contextTokens: 1_024,
  });
  const [body] = sourceBodies(msgs);
  assert.ok(body !== undefined);
  assert.ok(body.length >= 400, `window was ${body.length} chars`);
  assert.ok(body.length <= 1_202, `window was ${body.length} chars`);
});

test('the per-citation window shrinks with the context window and the budget is shared', () => {
  const documents = Array.from({ length: 4 }, (_, i) => ({
    ...deepDocument().citation,
    meetingId: `m${i}`,
    title: `Doc ${i}`,
  }));
  const wide = sourceBodies(buildMeetingChatMessages('when is the launch?', documents, []));
  const narrow = sourceBodies(
    buildMeetingChatMessages('when is the launch?', documents, [], { contextTokens: 1_024 }),
  );
  assert.equal(wide.length, 4);
  assert.equal(narrow.length, 4);
  for (const [i, narrowBody] of narrow.entries()) {
    assert.ok(narrowBody!.length < wide[i]!.length, `citation ${i} was not shrunk`);
    assert.ok(narrowBody!.length >= 400, `citation ${i} was ${narrowBody!.length} chars`);
  }
  const total = narrow.reduce((sum, body) => sum + body.length, 0);
  assert.ok(total <= 1_024 * 4, `source block was ${total} chars for a 1 024-token window`);
});

test('a replayed assistant answer is compacted and its source list dropped', () => {
  const longAnswer = 'A'.repeat(2000);
  const history = [assistantTurn(`${longAnswer}\n\nSources:\n- [1] Budget sync\n- [2] Hiring`)];
  const msgs = buildMeetingChatMessages('q', cites, history);
  const replayed = msgs[1]!.content;
  assert.equal(replayed, `${'A'.repeat(800)}…`);
  assert.doesNotMatch(replayed, /Sources/);
});

test('a short replayed answer is kept whole (no ellipsis)', () => {
  const msgs = buildMeetingChatMessages('q', cites, [assistantTurn('It is 50k [1].')]);
  assert.equal(msgs[1]!.content, 'It is 50k.');
});

test('compaction does not touch replayed user turns', () => {
  const longQuestion = `question ${'q'.repeat(4000)}`;
  const msgs = buildMeetingChatMessages('q', cites, [userTurn(longQuestion)]);
  assert.equal(msgs[1]!.content, longQuestion);
});

/** A 4 096-token local chat budget, for asserting the whole prompt fits. */
function chatBudget(): { inputTokens: number; outputTokens: number } {
  return flowTokenBudget(
    { llm: { provider: 'local', contextTokens: 4_096, maxTokens: 1_024 } },
    'chat',
  );
}

/** A replay of 50 sizeable turns, as the Settings UI's 0–50 allows. */
function longHistory(): ChatTurn[] {
  return Array.from({ length: 50 }, (_, i) => userTurn(`turn-${i}-start ${'x'.repeat(600)}`));
}

test('the default six turns are not truncated by the token budget', () => {
  const msgs = buildMeetingChatMessages('q', cites, longHistory());
  assert.equal(msgs.length, 1 + 6 + 1);
  assert.match(msgs[msgs.length - 2]!.content, /turn-49-start/);
});

test('a 50-turn replay is truncated to the token budget, newest turns kept', () => {
  const msgs = buildMeetingChatMessages('q', cites, longHistory(), { historyTurns: 50 });
  const replayed = msgs.slice(1, -1);
  assert.ok(replayed.length < 50, `replayed ${replayed.length} turns`);
  assert.ok(replayed.length >= 1);
  // The newest turn survives, the oldest is dropped, and the kept turns are
  // the contiguous newest suffix.
  assert.match(replayed[replayed.length - 1]!.content, /turn-49-start/);
  assert.ok(!replayed.some((turn) => turn.content.includes('turn-0-start')));
  const indices = replayed.map((turn) => Number(/turn-(\d+)-start/.exec(turn.content)?.[1]));
  assert.deepEqual(
    indices,
    [...indices].sort((a, b) => a - b),
    'kept turns are not in order',
  );
  for (let i = 1; i < indices.length; i++) {
    assert.equal(indices[i], indices[i - 1]! + 1, 'kept turns are not contiguous');
  }
  // The whole prompt (system + history + sources + question) fits the budget.
  const promptTokens = msgs.reduce((sum, message) => sum + estimateTokens(message.content), 0);
  assert.ok(promptTokens <= chatBudget().inputTokens, `prompt was ${promptTokens} tokens`);
});

test('historyTurns: 0 replays no history even with a long thread', () => {
  const msgs = buildMeetingChatMessages('q', cites, longHistory(), { historyTurns: 0 });
  assert.equal(msgs.length, 2);
});

test('a single over-budget newest turn is truncated, not dropped', () => {
  const huge = `turn-0-start ${'z'.repeat(40_000)}`;
  const msgs = buildMeetingChatMessages('q', cites, [userTurn(huge)], { historyTurns: 1 });
  const replayed = msgs[1]!.content;
  assert.ok(replayed.startsWith('turn-0-start'));
  assert.ok(replayed.length < huge.length);
  const promptTokens = msgs.reduce((sum, message) => sum + estimateTokens(message.content), 0);
  assert.ok(promptTokens <= chatBudget().inputTokens, `prompt was ${promptTokens} tokens`);
});
