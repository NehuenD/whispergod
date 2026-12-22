import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_POLICY, checkBlocked, isAppBlocked, matchesPattern, type Policy } from '../src/policy.js';

function policy(overrides: Partial<Policy>): Policy {
  return { ...DEFAULT_POLICY, ...overrides };
}

test('matchesPattern does case-insensitive substring matching without a wildcard', () => {
  assert.equal(matchesPattern('slack', 'Slack'), true);
  assert.equal(matchesPattern('twitter.com', 'https://twitter.com/home'), true);
  assert.equal(matchesPattern('slack', 'Slackish Tools'), true);
  assert.equal(matchesPattern('slack', 'Discord'), false);
});

test('matchesPattern supports anchored globs with *', () => {
  assert.equal(matchesPattern('game*', 'GameBar'), true);
  assert.equal(matchesPattern('*://*.reddit.com/*', 'https://www.reddit.com/r/x'), true);
  assert.equal(matchesPattern('game*', 'mygame'), false);
});

test('matchesPattern rejects empty inputs', () => {
  assert.equal(matchesPattern('', 'Slack'), false);
  assert.equal(matchesPattern('slack', ''), false);
});

test('matchesPattern stays linear-time with many wildcards (no ReDoS)', () => {
  // A `.*`-joined RegExp backtracks catastrophically on this shape; the
  // glob matcher must reject it quickly.
  const pattern = `${'*a'.repeat(30)}*b`;
  const value = 'a'.repeat(20000);
  const start = process.hrtime.bigint();
  const result = matchesPattern(pattern, value);
  const elapsedMs = Number(process.hrtime.bigint() - start) / 1e6;
  assert.equal(result, false);
  assert.ok(elapsedMs < 1000, `expected <1000ms, took ${elapsedMs.toFixed(1)}ms`);
});

test('matchesPattern glob still matches across wildcards', () => {
  assert.equal(matchesPattern('a*b*c', 'axxbyyc'), true);
  assert.equal(matchesPattern('a*b*c', 'axxbyy'), false);
  assert.equal(matchesPattern('*', 'anything'), true);
});

test('isAppBlocked respects the enable flag', () => {
  assert.equal(isAppBlocked(policy({ blockAppsEnabled: true, blockApps: ['slack'] }), 'Slack'), true);
  assert.equal(isAppBlocked(policy({ blockAppsEnabled: false, blockApps: ['slack'] }), 'Slack'), false);
});

test('isAppBlocked handles a null app', () => {
  assert.equal(isAppBlocked(policy({ blockAppsEnabled: true, blockApps: ['slack'] }), null), false);
});

test('checkBlocked returns a reason for the first match', () => {
  const p = policy({ blockAppsEnabled: true, blockApps: ['slack'] });
  assert.deepEqual(checkBlocked(p, 'Slack', null), { blocked: true, reason: 'Blocked app: Slack' });
  assert.deepEqual(checkBlocked(p, 'Chrome', 'https://example.com'), { blocked: false, reason: null });
});

test('checkBlocked ignores the url: there is no url deny-list in a local product', () => {
  const p = policy({ blockAppsEnabled: true, blockApps: [] });
  assert.deepEqual(checkBlocked(p, 'Chrome', 'https://twitter.com/x'), { blocked: false, reason: null });
});
