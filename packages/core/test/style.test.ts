import { test } from 'node:test';
import assert from 'node:assert/strict';
import { STARTER_STYLES, STYLE_CATEGORIES } from '../src/style.js';

const CATEGORY_IDS = new Set(STYLE_CATEGORIES.map((c) => c.id));

test('every starter style is filed under a real category', () => {
  for (const style of STARTER_STYLES) {
    assert.ok(style.category, `${style.name} has no category`);
    assert.ok(CATEGORY_IDS.has(style.category), `${style.name} has an unknown category ${style.category}`);
  }
});

test('every starter style has a prompt', () => {
  for (const style of STARTER_STYLES) {
    assert.ok(style.prompt.trim().length > 0, `${style.name} has no prompt`);
  }
});

test('the categories are the four the Styles page offers', () => {
  assert.deepEqual(
    STYLE_CATEGORIES.map((c) => c.id),
    ['personal', 'work', 'email', 'other'],
  );
});
