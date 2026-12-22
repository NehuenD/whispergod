import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderNoteMarkdown } from '../src/markdown.js';

test('headings, paragraphs and emphasis are rendered', () => {
  const html = renderNoteMarkdown('# Title\n\nSome **bold** and *italic* text.');
  assert.match(html, /<h1>Title<\/h1>/);
  assert.match(html, /<p>Some <strong>bold<\/strong> and <em>italic<\/em> text\.<\/p>/);
});

test('lists, quotes and code are rendered', () => {
  const html = renderNoteMarkdown('- one\n- two\n\n> quoted\n\n```\ncode <b>\n```');
  assert.match(html, /<ul><li>one<\/li><li>two<\/li><\/ul>/);
  assert.match(html, /<blockquote>quoted<\/blockquote>/);
  assert.match(html, /<pre><code>code &lt;b&gt;<\/code><\/pre>/);
});

test('the source can never inject markup', () => {
  const html = renderNoteMarkdown('<script>alert(1)</script>\n\n<img src=x onerror=y>');
  assert.doesNotMatch(html, /<script>/);
  assert.doesNotMatch(html, /<img/);
  assert.match(html, /&lt;script&gt;/);
});

test('only safe link schemes become links', () => {
  const html = renderNoteMarkdown('[ok](https://example.test) and [bad](javascript:alert(1))');
  assert.match(html, /<a href="https:\/\/example\.test" rel="noreferrer noopener">ok<\/a>/);
  // The unsafe link stays plain text: it never becomes an anchor.
  assert.doesNotMatch(html, /<a[^>]*javascript:/);
});

test('an empty note renders nothing', () => {
  assert.equal(renderNoteMarkdown(''), '');
  assert.equal(renderNoteMarkdown('   \n  '), '');
});
