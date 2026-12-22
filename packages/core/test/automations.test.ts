import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  automationMatches,
  renderTemplate,
  sanitizeAutomationCondition,
  MAX_AUTOMATION_CONDITION_LENGTH,
  type Automation,
} from '../src/automations.js';

function automation(over: Partial<Automation>): Automation {
  return {
    id: 'a',
    name: 'A',
    enabled: true,
    trigger: 'dictation_completed',
    action: 'append_to_note',
    targetId: 'n1',
    condition: '',
    template: '{{text}}',
    createdAt: '',
    modifiedAt: '',
    ...over,
  };
}

test('automationMatches requires an enabled automation with the same trigger', () => {
  assert.equal(automationMatches(automation({}), { trigger: 'dictation_completed', text: 'x' }), true);
  assert.equal(automationMatches(automation({ enabled: false }), { trigger: 'dictation_completed', text: 'x' }), false);
  assert.equal(automationMatches(automation({ trigger: 'meeting_completed' }), { trigger: 'dictation_completed', text: 'x' }), false);
});

test('automationMatches applies the condition to the event text', () => {
  const event = { trigger: 'dictation_completed' as const, text: 'Remember to buy milk' };
  assert.equal(automationMatches(automation({ condition: 'milk' }), event), true);
  assert.equal(automationMatches(automation({ condition: 'bread' }), event), false);
});

test('automationMatches ignores the case of the condition', () => {
  const event = { trigger: 'dictation_completed' as const, text: 'Remember to buy MILK' };
  assert.equal(automationMatches(automation({ condition: 'milk' }), event), true);
  assert.equal(automationMatches(automation({ condition: 'MiLk' }), event), true);
});

test('automationMatches fires on every event when the condition is empty', () => {
  const event = { trigger: 'dictation_completed' as const, text: 'anything at all' };
  assert.equal(automationMatches(automation({ condition: '' }), event), true);
  assert.equal(automationMatches(automation({ condition: '   ' }), event), true);
});

test('automationMatches keeps the condition from widening a disabled rule', () => {
  const event = { trigger: 'dictation_completed' as const, text: 'milk' };
  assert.equal(automationMatches(automation({ enabled: false, condition: 'milk' }), event), false);
});

test('sanitizeAutomationCondition keeps a trimmed condition and drops everything else', () => {
  assert.equal(sanitizeAutomationCondition('  milk  '), 'milk');
  assert.equal(sanitizeAutomationCondition(''), '');
  assert.equal(sanitizeAutomationCondition(undefined), '');
  assert.equal(sanitizeAutomationCondition(42), '');
  assert.equal(sanitizeAutomationCondition({ toString: () => 'milk' }), '');
});

test('sanitizeAutomationCondition caps a condition at the accepted length', () => {
  const long = 'x'.repeat(MAX_AUTOMATION_CONDITION_LENGTH + 50);
  assert.equal(sanitizeAutomationCondition(long).length, MAX_AUTOMATION_CONDITION_LENGTH);
});

test('a sanitized condition still matches the text it was set for', () => {
  const condition = sanitizeAutomationCondition('  milk  ');
  const event = { trigger: 'dictation_completed' as const, text: 'Remember to buy milk' };
  assert.equal(automationMatches(automation({ condition }), event), true);
});

test('renderTemplate expands known placeholders', () => {
  const out = renderTemplate('- {{text}} ({{app}}) [{{title}}] {{date}}', {
    trigger: 'dictation_completed',
    text: 'hello',
    app: 'Slack',
    title: 'T',
  }, new Date(2026, 9, 12, 5, 0, 0));
  assert.equal(out, '- hello (Slack) [T] 2026-10-12');
});

test('renderTemplate leaves unknown placeholders intact and blanks missing values', () => {
  assert.equal(renderTemplate('{{text}}/{{app}}/{{nope}}', { trigger: 'dictation_completed', text: 'x' }), 'x//{{nope}}');
});

test('renderTemplate keeps $ replacement sequences in event text literal (C1)', () => {
  const text = `a$&b$$c$\`d$'e`;
  assert.equal(renderTemplate('{{text}}', { trigger: 'dictation_completed', text }), text);
  assert.equal(renderTemplate('x{{text}}y', { trigger: 'dictation_completed', text }), `xa$&b$$c$\`d$'ey`);
});

test('renderTemplate does not re-expand placeholders found in inserted values (C2)', () => {
  const out = renderTemplate('{{text}}|{{app}}', {
    trigger: 'dictation_completed',
    text: 'literal {{app}} and {{text}}',
    app: 'Slack',
  });
  assert.equal(out, 'literal {{app}} and {{text}}|Slack');
});

test('renderTemplate uses the local date, not UTC (C4)', () => {
  const d = new Date(2026, 9, 12, 23, 30, 0);
  const pad = (n: number): string => (n < 10 ? `0${n}` : String(n));
  const local = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const rendered = renderTemplate('{{date}}', { trigger: 'dictation_completed', text: 'x' }, d);
  assert.equal(rendered, local);
  const utc = d.toISOString().slice(0, 10);
  if (utc !== local) assert.notEqual(rendered, utc);
});
