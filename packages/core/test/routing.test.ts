import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CODING_AGENT_MATCH, isCodingAgent, resolveRoutingRule, type RoutingRule } from '../src/routing.js';

function rule(over: Partial<RoutingRule>): RoutingRule {
  return { id: 'r', match: 'cursor', styleId: 'code', mode: null, enabled: true, ...over };
}

test('isCodingAgent detects known editors/agents', () => {
  assert.equal(isCodingAgent('Cursor'), true);
  assert.equal(isCodingAgent('Visual Studio Code'), true);
  assert.equal(isCodingAgent('Windows Terminal'), true);
  assert.equal(isCodingAgent('Slack'), false);
  assert.equal(isCodingAgent(null), false);
});

test('isCodingAgent matches whole words, not substrings like "code" (C6)', () => {
  assert.equal(isCodingAgent('Barcode Scanner'), false);
  assert.equal(isCodingAgent('encoder'), false);
  assert.equal(isCodingAgent('Cursor'), true);
  assert.equal(isCodingAgent('Visual Studio Code'), true);
  assert.equal(isCodingAgent('VSCode'), true);
});

test('resolveRoutingRule returns the first enabled matching rule', () => {
  const rules = [rule({ id: 'a', match: 'slack', styleId: 'chat' }), rule({ id: 'b', match: 'cursor', styleId: 'code' })];
  assert.equal(resolveRoutingRule(rules, 'Cursor')?.id, 'b');
  assert.equal(resolveRoutingRule(rules, 'Slack')?.styleId, 'chat');
  assert.equal(resolveRoutingRule(rules, 'Terminal'), null);
});

test('resolveRoutingRule skips disabled rules and globs work', () => {
  const rules = [rule({ id: 'a', match: 'cursor', enabled: false }), rule({ id: 'b', match: 'code*', styleId: 'code' })];
  assert.equal(resolveRoutingRule(rules, 'Code - Insiders')?.id, 'b');
  assert.equal(resolveRoutingRule(rules, 'Cursor'), null);
});

test('resolveRoutingRule handles a null app', () => {
  assert.equal(resolveRoutingRule([rule({})], null), null);
});

test('the @coding-agent match covers every detected coding agent', () => {
  const rules = [rule({ id: 'agents', match: CODING_AGENT_MATCH, styleId: 'code' })];
  assert.equal(resolveRoutingRule(rules, 'Cursor')?.id, 'agents');
  assert.equal(resolveRoutingRule(rules, 'Visual Studio Code')?.id, 'agents');
  assert.equal(resolveRoutingRule(rules, 'Windows Terminal')?.id, 'agents');
  // It only covers the agents it detects.
  assert.equal(resolveRoutingRule(rules, 'Slack'), null);
});

test('a disabled @coding-agent rule is skipped', () => {
  const rules = [rule({ id: 'agents', match: CODING_AGENT_MATCH, enabled: false })];
  assert.equal(resolveRoutingRule(rules, 'Cursor'), null);
});
