import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  activeScratchpadTab,
  createScratchpadDoc,
  joinScratchpadImages,
  parseScratchpadDoc,
  scratchpadImageIds,
  scratchpadImageId,
  serializeScratchpadDoc,
  splitScratchpadImages,
} from '../src/scratchpad.js';

test('a fresh document has one active tab', () => {
  const doc = createScratchpadDoc('2026-01-01T00:00:00.000Z');
  assert.equal(doc.tabs.length, 1);
  assert.equal(doc.activeId, doc.tabs[0]!.id);
  assert.equal(activeScratchpadTab(doc).content, '');
});

test('a legacy plain string migrates to a single tab', () => {
  const doc = parseScratchpadDoc('buy milk\ncall the dentist');
  assert.equal(doc.tabs.length, 1);
  assert.equal(doc.tabs[0]!.content, 'buy milk\ncall the dentist');
  assert.equal(activeScratchpadTab(doc).id, doc.activeId);
});

test('a valid envelope round-trips', () => {
  const doc = {
    version: 1 as const,
    tabs: [
      { id: 'a', title: 'Ideas', content: 'one', updatedAt: '2026-01-01T00:00:00.000Z' },
      { id: 'b', title: 'Tasks', content: 'two', updatedAt: '2026-01-02T00:00:00.000Z' },
    ],
    activeId: 'b',
  };
  const parsed = parseScratchpadDoc(serializeScratchpadDoc(doc));
  assert.deepEqual(parsed, doc);
});

test('an envelope with an unknown activeId falls back to the first tab', () => {
  const doc = parseScratchpadDoc(
    JSON.stringify({ v: 1, tabs: [{ id: 'a', title: 'A', content: '', updatedAt: '' }], activeId: 'zzz' }),
  );
  assert.equal(doc.activeId, 'a');
});

test('malformed JSON and empty envelopes fall back to a legacy tab', () => {
  const broken = parseScratchpadDoc('{ not json');
  assert.equal(broken.tabs.length, 1);
  assert.equal(broken.tabs[0]!.content, '{ not json');

  const noTabs = parseScratchpadDoc(JSON.stringify({ v: 1, tabs: [], activeId: 'x' }));
  assert.equal(noTabs.tabs.length, 1);
});

test('JSON that is not an envelope is preserved as legacy text', () => {
  const raw = JSON.stringify({ hello: 'world' });
  const doc = parseScratchpadDoc(raw);
  assert.equal(doc.tabs.length, 1);
  assert.equal(doc.tabs[0]!.content, raw);
});

test('activeScratchpadTab never returns undefined for an empty document', () => {
  const tab = activeScratchpadTab({ version: 1, tabs: [], activeId: 'x' });
  assert.equal(tab.content, '');
});

test('an inline image is split out of the text and keeps a marker', () => {
  const dataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==';
  const { content, images } = splitScratchpadImages(`before\n\n![shot](${dataUrl})\n\nafter`);
  assert.equal(images.length, 1);
  assert.equal(images[0]!.dataUrl, dataUrl);
  assert.ok(!content.includes('base64'));
  assert.match(content, /!\[shot\]\(wg-image:[a-f0-9]{16}\)/);
  assert.ok(content.includes('before'));
  assert.ok(content.includes('after'));
});

test('the same image pasted twice is stored once', () => {
  const dataUrl = 'data:image/png;base64,AAAA';
  const { images } = splitScratchpadImages(`![a](${dataUrl}) and ![b](${dataUrl})`);
  assert.equal(images.length, 1);
});

test('an image id is stable for the same bytes', () => {
  const dataUrl = 'data:image/png;base64,AAAA';
  assert.equal(scratchpadImageId(dataUrl), scratchpadImageId(dataUrl));
  assert.notEqual(scratchpadImageId(dataUrl), scratchpadImageId('data:image/png;base64,BBBB'));
});

test('the stored images are put back into the text', () => {
  const dataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==';
  const { content, images } = splitScratchpadImages(`![shot](${dataUrl})`);
  const byId = Object.fromEntries(images.map((i) => [i.id, i.dataUrl]));
  assert.equal(joinScratchpadImages(content, byId), `![shot](${dataUrl})`);
  // A marker whose image is gone is left as it is rather than losing the text.
  assert.equal(joinScratchpadImages(content, {}), content);
});

test('the referenced image ids are listed for a stored document', () => {
  const dataUrl = 'data:image/png;base64,AAAA';
  const { content, images } = splitScratchpadImages(`![a](${dataUrl})`);
  assert.deepEqual(scratchpadImageIds(content), [images[0]!.id]);
  assert.deepEqual(scratchpadImageIds('no images here'), []);
});
