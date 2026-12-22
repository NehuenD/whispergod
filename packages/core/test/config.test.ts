import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  sanitizeSettings,
  findShortcutConflicts,
  isSafeAccelerator,
  mergeSettings,
  loadSettings,
  saveSettings,
  MemoryKvStore,
  DEFAULT_SETTINGS,
} from '../src/config.js';

test('loadSettings returns the defaults when the store is empty', () => {
  const loaded = loadSettings(new MemoryKvStore());
  assert.deepEqual(loaded, sanitizeSettings(structuredClone(DEFAULT_SETTINGS)));
});

test('saveSettings then loadSettings round-trips the settings', () => {
  const store = new MemoryKvStore();
  const settings = structuredClone(DEFAULT_SETTINGS);
  settings.sounds = false;
  settings.llm.model = 'qwen3.5:2b';
  settings.shortcuts.undo = 'CommandOrControl+Alt+U';
  saveSettings(store, settings);
  const loaded = loadSettings(store);
  assert.equal(loaded.sounds, false);
  assert.equal(loaded.llm.model, 'qwen3.5:2b');
  assert.equal(loaded.shortcuts.undo, 'CommandOrControl+Alt+U');
});

test('loadSettings merges a partial stored blob over the defaults', () => {
  const store = new MemoryKvStore();
  store.set('settings', { sounds: false });
  const loaded = loadSettings(store);
  assert.equal(loaded.sounds, false);
  assert.equal(loaded.formatting.enabled, DEFAULT_SETTINGS.formatting.enabled);
});

test('loadSettings sanitises what it reads back', () => {
  const store = new MemoryKvStore();
  store.set('settings', { llm: { temperature: 99 } });
  assert.equal(loadSettings(store).llm.temperature, 2);
});

test('MemoryKvStore dump exposes what was written', () => {
  const store = new MemoryKvStore();
  store.set('a', 1);
  assert.deepEqual(store.dump(), { a: 1 });
  assert.equal(store.get('missing', 'fallback'), 'fallback');
});
import { sanitizeSettings, describeShortcutConflicts, findShortcutConflicts, isSafeAccelerator, mergeSettings, DEFAULT_SETTINGS } from '../src/config.js';

test('sanitizeSettings keeps true-default booleans when undefined', () => {
  const s = sanitizeSettings({} as never);
  assert.equal(s.formatting.enabled, true);
  assert.equal(s.formatting.removeFillers, true);
  assert.equal(s.formatting.punctuate, true);
  assert.equal(s.formatting.applyDictionary, true);
  assert.equal(s.sounds, true);
  assert.equal(s.clipboardFallback, true);
});

test('sanitizeSettings preserves explicit false and other defaults', () => {
  const s = sanitizeSettings({ formatting: { enabled: false }, sounds: false } as never);
  assert.equal(s.formatting.enabled, false);
  assert.equal(s.sounds, false);
  assert.equal(s.formatting.removeFillers, true);
  assert.equal(s.captureContext, false);
  assert.equal(s.llm.fallback.enabled, false);
});

test('sanitizeSettings preserves an explicit clipboardFallback=false', () => {
  assert.equal(sanitizeSettings({ clipboardFallback: false } as never).clipboardFallback, false);
  assert.equal(sanitizeSettings({} as never).clipboardFallback, true);
});

test('findShortcutConflicts reports duplicate accelerators', () => {
  const s = structuredClone(DEFAULT_SETTINGS);
  s.shortcuts.undo = 'CommandOrControl+Alt+V';
  assert.deepEqual(findShortcutConflicts(s), ['CommandOrControl+Alt+V']);
});

test('findShortcutConflicts is case-insensitive', () => {
  const s = structuredClone(DEFAULT_SETTINGS);
  s.shortcuts.undo = 'commandorcontrol+alt+v';
  assert.deepEqual(findShortcutConflicts(s), ['commandorcontrol+alt+v']);
});

test('findShortcutConflicts ignores empty accelerators', () => {
  const s = structuredClone(DEFAULT_SETTINGS);
  s.shortcuts.undo = '';
  s.shortcuts.copyLast = '   ';
  assert.deepEqual(findShortcutConflicts(s), []);
});

test('describeShortcutConflicts names the actions and the one that wins', () => {
  const s = structuredClone(DEFAULT_SETTINGS);
  // The same accelerator as paste-last: undo is registered first, so it wins.
  s.shortcuts.undo = 'CommandOrControl+Alt+V';
  const conflicts = describeShortcutConflicts(s);
  assert.equal(conflicts.length, 1);
  assert.equal(conflicts[0]?.accelerator, 'CommandOrControl+Alt+V');
  assert.equal(conflicts[0]?.winner, 'undo');
  assert.deepEqual(conflicts[0]?.actions, ['undo', 'pasteLast']);
});

test('describeShortcutConflicts reports no conflict when the accelerators differ', () => {
  const s = structuredClone(DEFAULT_SETTINGS);
  assert.deepEqual(describeShortcutConflicts(s), []);
});

test('isSafeAccelerator requires a modifier or a function key', () => {
  assert.equal(isSafeAccelerator('CommandOrControl+Shift+Space'), true);
  assert.equal(isSafeAccelerator('Alt+Space'), true);
  assert.equal(isSafeAccelerator('F8'), true);
  assert.equal(isSafeAccelerator('F24'), true);
  assert.equal(isSafeAccelerator('Escape'), false);
  assert.equal(isSafeAccelerator('A'), false);
  assert.equal(isSafeAccelerator('Space'), false);
  assert.equal(isSafeAccelerator(''), false);
});

test('isSafeAccelerator allows Caps Lock on its own', () => {
  assert.equal(isSafeAccelerator('CapsLock'), true);
  assert.equal(isSafeAccelerator('capslock'), true);
});

test('isSafeAccelerator rejects a bare modifier and a modifier-only chord', () => {
  assert.equal(isSafeAccelerator('Alt'), false);
  assert.equal(isSafeAccelerator('Shift'), false);
  assert.equal(isSafeAccelerator('CommandOrControl+Shift'), false);
  assert.equal(isSafeAccelerator('CommandOrControl++'), false);
});

test('isSafeAccelerator rejects AltGr chords (unrepresentable, would grab plain Alt)', () => {
  assert.equal(isSafeAccelerator('AltGr+E'), false);
});

test('findShortcutConflicts treats modifier aliases as the same accelerator', () => {
  const s = structuredClone(DEFAULT_SETTINGS);
  s.shortcuts.undo = 'Ctrl+Alt+V';
  s.shortcuts.pasteLast = 'Control+Alt+V';
  assert.equal(findShortcutConflicts(s).length, 1);
  const s2 = structuredClone(DEFAULT_SETTINGS);
  s2.shortcuts.undo = 'CmdOrCtrl+Alt+V';
  s2.shortcuts.pasteLast = 'CommandOrControl+Alt+V';
  assert.equal(findShortcutConflicts(s2).length, 1);
});

test('sanitizeSettings clamps out-of-range numeric fields', () => {
  const s = sanitizeSettings({
    asr: { localWhisperCpp: { port: -5, threads: -3 } },
    llm: { maxTokens: -1, temperature: 99 },
    formatting: { timeoutMs: -100 },
  } as never);
  assert.equal(s.asr.localWhisperCpp.port, 1);
  assert.equal(s.asr.localWhisperCpp.threads, 0);
  assert.equal(s.llm.maxTokens, 1);
  assert.equal(s.llm.temperature, 2);
  // A zero (or negative) timeout would abort every formatting call before it
  // could answer, so it is clamped up to the minimum instead of accepted.
  assert.equal(s.formatting.timeoutMs, 1000);
});

test('sanitizeSettings refuses a persisted zero formatting timeout', () => {
  // The bug: a stored zero survived a load/save round trip and every
  // dictation then fell back to the raw ASR text without saying so.
  const zero = sanitizeSettings({ formatting: { timeoutMs: 0 } } as never);
  assert.equal(zero.formatting.timeoutMs, 1000);
  // A value inside the range is kept as given.
  const ok = sanitizeSettings({ formatting: { timeoutMs: 4500 } } as never);
  assert.equal(ok.formatting.timeoutMs, 4500);
  // And it survives another round trip.
  assert.equal(sanitizeSettings(zero as never).formatting.timeoutMs, 1000);
});

test('sanitizeSettings rejects an array voiceProfile', () => {
  const s = sanitizeSettings({ voiceProfile: ['not', 'a', 'profile'] } as never);
  assert.equal(s.voiceProfile, null);
});

test('sanitizeSettings keeps a plain-object voiceProfile', () => {
  const s = sanitizeSettings({ voiceProfile: { headline: 'hi' } } as never);
  assert.equal(s.voiceProfile?.headline, 'hi');
});

test('mergeSettings ignores prototype-hijacking keys', () => {
  const merged = mergeSettings({}, JSON.parse('{"__proto__":{"isAdmin":true},"role":"user"}'));
  assert.equal((merged as Record<string, unknown>).role, 'user');
  assert.equal((merged as Record<string, unknown>).isAdmin, undefined);
  assert.equal(Object.getPrototypeOf(merged), Object.prototype);
  assert.equal(({} as { isAdmin?: unknown }).isAdmin, undefined);
});

test('mergeSettings also drops constructor and prototype keys', () => {
  const merged = mergeSettings(
    {},
    JSON.parse('{"constructor":{"x":1},"prototype":{"y":2},"ok":true}'),
  );
  assert.equal((merged as Record<string, unknown>).ok, true);
  assert.equal((merged as Record<string, unknown>).prototype, undefined);
  assert.equal(Object.getPrototypeOf(merged), Object.prototype);
});

test('coerceBool rejects non-boolean strings and keeps the default', () => {
  const s = sanitizeSettings({
    captureContext: 'false',
    policy: { blockAppsEnabled: 'false', scratchpadLocked: 'false', auditEnabled: 'false' },
  } as never);
  assert.equal(s.captureContext, false); // default false, not coerced truthy
  assert.equal(s.policy.blockAppsEnabled, false); // default false, not coerced truthy
  assert.equal(s.policy.scratchpadLocked, false); // default false, not coerced truthy
  assert.equal(s.policy.auditEnabled, true); // default true preserved
});

test('coerceBool rejects the string "true" but accepts a real boolean', () => {
  const rejected = sanitizeSettings({ captureContext: 'true' } as never);
  assert.equal(rejected.captureContext, false);
  const accepted = sanitizeSettings({ captureContext: true, sounds: false } as never);
  assert.equal(accepted.captureContext, true);
  assert.equal(accepted.sounds, false);
});

test('sanitizeSettings fills the decisions block with defaults', () => {
  const s = sanitizeSettings({} as never);
  assert.equal(s.decisions.enabled, false);
  assert.equal(s.decisions.provider, 'openrouter');
  assert.equal(s.decisions.baseUrl, 'https://openrouter.ai');
  assert.equal(s.decisions.model, 'typesafe/jev-1.13');
  assert.equal(s.decisions.learnThreshold, 0.8);
  assert.equal(s.decisions.observeWindowMs, 60000);
  // The observation is local, so it is on by default; the decision layer
  // (which sends text off-device) is not.
  assert.equal(s.decisions.observe, true);
});

test('the decisions block carries no flags that nothing reads', () => {
  // `applyDictionary` and `routing` were documented and sanitised but read by
  // no consumer, so they were a setting that looked real and did nothing.
  const s = sanitizeSettings({} as never);
  assert.equal('applyDictionary' in s.decisions, false);
  assert.equal('routing' in s.decisions, false);
});

test('sanitizeSettings coerces decisions and clamps the learn threshold', () => {
  const s = sanitizeSettings({
    decisions: { enabled: true, provider: 'bogus', model: 'inception/mercury-decide', apiKey: 'sk-or-x', learnThreshold: 5 },
  } as never);
  assert.equal(s.decisions.enabled, true);
  assert.equal(s.decisions.provider, 'openrouter'); // invalid enum falls back
  assert.equal(s.decisions.model, 'inception/mercury-decide');
  assert.equal(s.decisions.apiKey, 'sk-or-x');
  assert.equal(s.decisions.learnThreshold, 1); // clamped to [0,1]
});

test('sanitizeSettings clamps a negative learn threshold to zero', () => {
  const s = sanitizeSettings({ decisions: { learnThreshold: -3 } } as never);
  assert.equal(s.decisions.learnThreshold, 0);
});

test('sanitizeSettings falls back when the decisions block is not an object', () => {
  const s = sanitizeSettings({ decisions: ['nope'] } as never);
  assert.equal(s.decisions.enabled, false);
  assert.equal(s.decisions.model, 'typesafe/jev-1.13');
});

test('sanitizeSettings fills the audio block with defaults', () => {
  const s = sanitizeSettings({} as never);
  assert.equal(s.audio.muteWhileDictating, true);
  assert.deepEqual(s.audio.excludeApps, []);
});

test('sanitizeSettings coerces the audio block', () => {
  const s = sanitizeSettings({
    audio: { muteWhileDictating: false, excludeApps: ['zoom', 'teams', 42, null] },
  } as never);
  assert.equal(s.audio.muteWhileDictating, false);
  assert.deepEqual(s.audio.excludeApps, ['zoom', 'teams']);
});

test('sanitizeSettings rejects a non-boolean muteWhileDictating', () => {
  const s = sanitizeSettings({ audio: { muteWhileDictating: 'false' } } as never);
  assert.equal(s.audio.muteWhileDictating, true);
});

test('sanitizeSettings defaults and coerces llm.keepAlive', () => {
  const d = sanitizeSettings({} as never);
  assert.equal(d.llm.keepWarm, true);
  assert.equal(d.llm.keepAlive, '30m');
  assert.equal(sanitizeSettings({ llm: { keepAlive: '1h' } } as never).llm.keepAlive, '1h');
  // A non-string value falls back to the default rather than leaking junk.
  assert.equal(sanitizeSettings({ llm: { keepAlive: 42 } } as never).llm.keepAlive, '30m');
});

test('sanitizeSettings refuses a keep-alive window the server would not understand', () => {
  assert.equal(sanitizeSettings({ llm: { keepAlive: 'banana' } } as never).llm.keepAlive, '30m');
  assert.equal(sanitizeSettings({ llm: { keepAlive: '30 minutes' } } as never).llm.keepAlive, '30m');
  // The windows a local server does understand are kept.
  assert.equal(sanitizeSettings({ llm: { keepAlive: '45s' } } as never).llm.keepAlive, '45s');
  assert.equal(sanitizeSettings({ llm: { keepAlive: '0' } } as never).llm.keepAlive, '0');
  assert.equal(sanitizeSettings({ llm: { keepAlive: '-1' } } as never).llm.keepAlive, '-1');
});

test('sanitizeSettings keeps the UI language, and only a plausible tag', () => {
  assert.equal(sanitizeSettings({} as never).uiLocale, 'en');
  assert.equal(sanitizeSettings({ uiLocale: 'es' } as never).uiLocale, 'es');
  assert.equal(sanitizeSettings({ uiLocale: 'es-419' } as never).uiLocale, 'es-419');
  // A hand-edited file cannot put something unusable in the settings.
  assert.equal(sanitizeSettings({ uiLocale: 'not a locale' } as never).uiLocale, 'en');
  assert.equal(sanitizeSettings({ uiLocale: 42 } as never).uiLocale, 'en');
});

test('the default push-to-talk is Caps Lock and the toggle keeps the old chord', () => {
  assert.equal(DEFAULT_SETTINGS.shortcuts.pushToTalk, 'CapsLock');
  assert.equal(DEFAULT_SETTINGS.shortcuts.toggle, 'CommandOrControl+Shift+Space');
});

test('the default shortcuts include popo, scratchpad, lens and the numbered polish prompts', () => {
  const s = DEFAULT_SETTINGS.shortcuts;
  assert.equal(s.popo, 'CommandOrControl+Alt+P');
  assert.equal(s.scratchpad, 'CommandOrControl+Alt+S');
  assert.equal(s.lens, 'CommandOrControl+Alt+Space');
  assert.equal(s.polishPrompts.length, 6);
  assert.equal(s.polishPrompts[0]?.action, 'fixGrammar');
  assert.equal(s.polishPrompts[0]?.keys, 'CommandOrControl+1');
});

test('the default shortcuts do not conflict with each other', () => {
  assert.deepEqual(findShortcutConflicts(structuredClone(DEFAULT_SETTINGS)), []);
});

test('standby is off by default and has its own shortcut', () => {
  assert.equal(DEFAULT_SETTINGS.standby, false);
  assert.equal(DEFAULT_SETTINGS.shortcuts.standby, 'CommandOrControl+Alt+X');
});

test('sanitizeSettings keeps a stored standby, and only as a boolean', () => {
  assert.equal(sanitizeSettings({ standby: true } as never).standby, true);
  // A hand-edited string "false" must not re-arm the hotkeys silently.
  assert.equal(sanitizeSettings({ standby: 'false' } as never).standby, false);
  assert.equal(sanitizeSettings({} as never).standby, false);
});

test('sanitizeSettings fills the new shortcut actions with their defaults', () => {
  const s = sanitizeSettings({} as never);
  assert.equal(s.shortcuts.popo, 'CommandOrControl+Alt+P');
  assert.equal(s.shortcuts.lens, 'CommandOrControl+Alt+Space');
  assert.equal(s.shortcuts.polishPrompts.length, 6);
});

test('sanitizeSettings drops a polish prompt with an unknown action', () => {
  const s = sanitizeSettings({
    shortcuts: { polishPrompts: [{ keys: 'CommandOrControl+7', action: 'nope' }, { keys: '', action: 'shorten' }] },
  } as never);
  assert.deepEqual(s.shortcuts.polishPrompts, []);
});

test('findShortcutConflicts reports a polish prompt that collides with an action', () => {
  const s = structuredClone(DEFAULT_SETTINGS);
  s.shortcuts.polishPrompts[0] = { keys: 'CommandOrControl+Alt+Z', action: 'fixGrammar' };
  assert.deepEqual(findShortcutConflicts(s), ['CommandOrControl+Alt+Z']);
});

test('sanitizeSettings defaults the performance settings to the optimised values', () => {
  const s = sanitizeSettings({} as never);
  // 0 = auto (local 4k / remote 32k) rather than a hardcoded model window.
  assert.equal(s.llm.contextTokens, 0);
  assert.equal(s.formatting.skipTrivial, true);
  assert.equal(s.chat.focusedSources, true);
  assert.equal(s.chat.historyTurns, 6);
  assert.equal(s.meetings.audioSampleRate, 16_000);
  assert.equal(s.meetings.chunkedSummary, true);
  // Retention is opt-in: the old "keep everything" behaviour by default.
  assert.equal(s.retentionDays, 0);
});

test('sanitizeSettings clamps the performance settings into usable ranges', () => {
  const s = sanitizeSettings({
    llm: { contextTokens: -5 },
    chat: { historyTurns: 999 },
    meetings: { audioSampleRate: 44_100 },
    retentionDays: 99_999,
    formatting: { skipTrivial: 'yes' },
  } as never);
  assert.equal(s.llm.contextTokens, 0);
  assert.equal(s.chat.historyTurns, 50);
  // An unsupported rate falls back to the optimised one, never to a rate the
  // capture pipeline cannot produce.
  assert.equal(s.meetings.audioSampleRate, 16_000);
  assert.equal(s.retentionDays, 3650);
  assert.equal(s.formatting.skipTrivial, true);
});

test('sanitizeSettings keeps an explicit 48 kHz meeting capture', () => {
  assert.equal(sanitizeSettings({ meetings: { audioSampleRate: 48_000 } } as never).meetings.audioSampleRate, 48_000);
});

test('sanitizeSettings round-trips disabling the chat source window', () => {
  assert.equal(sanitizeSettings({ chat: { focusedSources: false } } as never).chat.focusedSources, false);
});

// ---------------------------------------------------------------------------
// The second local ASR engine (speech.cpp: Parakeet / Qwen3-ASR)
// ---------------------------------------------------------------------------

test('sanitizeSettings fills the speech.cpp engine defaults', () => {
  const s = sanitizeSettings({} as never);
  assert.deepEqual(s.asr.localSpeechCpp, {
    binaryPath: '',
    modelPath: '',
    // A second port, so both local servers can be up at once.
    port: 8179,
    threads: 0,
    extraArgs: [],
  });
});

test('sanitizeSettings clamps the speech.cpp engine numbers', () => {
  const s = sanitizeSettings({
    asr: { localSpeechCpp: { port: 70000, threads: -1, extraArgs: [1, '--device', 'cpu'] } },
  } as never);
  assert.equal(s.asr.localSpeechCpp.port, 65535);
  assert.equal(s.asr.localSpeechCpp.threads, 0);
  assert.deepEqual(s.asr.localSpeechCpp.extraArgs, ['--device', 'cpu']);
});

test('sanitizeSettings accepts the speech.cpp provider and rejects unknown ids', () => {
  const speech = sanitizeSettings({ asr: { provider: 'local-speech-cpp' } } as never);
  assert.equal(speech.asr.provider, 'local-speech-cpp');
  const bad = sanitizeSettings({ asr: { provider: 'parakeet' } } as never);
  assert.equal(bad.asr.provider, DEFAULT_SETTINGS.asr.provider);
  // The whisper engine is still accepted.
  const whisper = sanitizeSettings({ asr: { provider: 'local-whisper-cpp' } } as never);
  assert.equal(whisper.asr.provider, 'local-whisper-cpp');
});

test('mergeSettings isolates untouched nested objects and overrides deeply', () => {
  const merged = mergeSettings(DEFAULT_SETTINGS, {
    asr: { language: 'es' },
    shortcuts: { toggle: 'CommandOrControl+Shift+L' },
  } as Partial<typeof DEFAULT_SETTINGS>);

  assert.equal(merged.asr.language, 'es');
  assert.equal(merged.asr.provider, DEFAULT_SETTINGS.asr.provider);
  assert.equal(merged.shortcuts.toggle, 'CommandOrControl+Shift+L');
  assert.equal(merged.shortcuts.pushToTalk, DEFAULT_SETTINGS.shortcuts.pushToTalk);

  // Untouched nested objects must not share references with DEFAULT_SETTINGS.
  assert.notEqual(merged.llm, DEFAULT_SETTINGS.llm);
  assert.notEqual(merged.asr.localWhisperCpp, DEFAULT_SETTINGS.asr.localWhisperCpp);
  assert.notEqual(merged.asr.localWhisperCpp.extraArgs, DEFAULT_SETTINGS.asr.localWhisperCpp.extraArgs);

  const origLlmModel = DEFAULT_SETTINGS.llm.model;
  merged.llm.model = 'mutated-model';
  merged.asr.localWhisperCpp.extraArgs.push('--mutated');
  assert.equal(DEFAULT_SETTINGS.llm.model, origLlmModel);
  assert.deepEqual(DEFAULT_SETTINGS.asr.localWhisperCpp.extraArgs, []);
});

test('formatting defaults to Fast Local mode with taggerEnabled and validates modes', () => {
  assert.equal(DEFAULT_SETTINGS.formatting.mode, 'local');
  assert.equal(DEFAULT_SETTINGS.formatting.taggerEnabled, true);

  assert.equal(sanitizeSettings({ formatting: { mode: 'hybrid' } } as never).formatting.mode, 'hybrid');
  assert.equal(sanitizeSettings({ formatting: { mode: 'llm' } } as never).formatting.mode, 'llm');
  assert.equal(sanitizeSettings({ formatting: { mode: 'bogus' } } as never).formatting.mode, 'local');
  assert.equal(sanitizeSettings({ formatting: { taggerEnabled: false } } as never).formatting.taggerEnabled, false);
});
