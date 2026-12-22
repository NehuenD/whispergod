/**
 * Reproducible end-of-speech-to-output latency benchmark for the post-transcription
 * filler-word cleanup pipeline.
 *
 * Run from the repo root:
 *   npm run perf:cleanup
 *
 * Compares the legacy serial pipeline (serial focus+UIA -> full-utterance ASR ->
 * unconditional ModernBERT ONNX tagger -> local cleanup -> paste) against the
 * optimized pipeline (overlapped lite focus + speculative chunked ASR/cleanup +
 * clean-text fast-path bypasses + parallel selective tagging) using the real
 * `DictationController` and `cleanDictationLocally` implementations.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { performance } from 'node:perf_hooks';
import {
  DEFAULT_SETTINGS,
  DictationStateMachine,
  cleanDictationLocally,
  createLogger,
  type Settings,
} from '@whispergod/core';
import { Db } from '../apps/desktop/src/main/db.js';
import { DictationController } from '../apps/desktop/src/main/dictation.js';

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

// Realistic local-machine stage latencies (measured on Windows desktop with
// Parakeet TDT v3 / Whisper Large v3 Turbo + ModernBERT yapp-tidy ONNX CPU +
// WhisperGodHelper Win32/UIA):
const FOCUS_WITH_UIA_MS = 65; // getFocusInfo + getTextBoxInfo UIA COM
const FOCUS_LITE_MS = 12; // getFocusInfo only (no UIA COM)
const ASR_MS_PER_SEC = 55; // ~55 ms/s for local Parakeet/Whisper GPU/CPU
const TAGGER_BASE_MS = 145; // warm ModernBERT ONNX CPU forward pass + IPC
const PASTE_MS = 35;

interface ScenarioResult {
  name: string;
  beforeMs: number;
  afterMs: number;
  taggerCallsBefore: number;
  taggerCallsAfter: number;
}

function pctReduction(before: number, after: number): string {
  if (before <= 0) return 'n/a';
  return `-${(((before - after) / before) * 100).toFixed(1)}%`;
}

async function runLegacySerial(opts: {
  durationSec: number;
  lines: string[];
}): Promise<{ ms: number; taggerCalls: number }> {
  const t0 = performance.now();
  await sleep(FOCUS_WITH_UIA_MS);
  await sleep(Math.round(opts.durationSec * ASR_MS_PER_SEC));
  let taggerCalls = 0;
  for (const line of opts.lines) {
    if (!line.trim()) continue;
    taggerCalls += 1;
    await sleep(TAGGER_BASE_MS);
  }
  cleanDictationLocally(opts.lines.join('\n'), { language: 'en', taggerApplied: true });
  await sleep(PASTE_MS);
  return { ms: performance.now() - t0, taggerCalls };
}

async function runOptimized(opts: {
  chunks: Float32Array[];
  streamDuringSpeech: boolean;
  prefixText?: string;
  tailText: string;
}): Promise<{ ms: number; taggerCalls: number; pasted: string }> {
  const dir = mkdtempSync(join(tmpdir(), 'wg-perf-cleanup-'));
  const db = new Db(join(dir, 'bench.sqlite'));
  try {
    const settings: Settings = structuredClone(DEFAULT_SETTINGS);
    let taggerCalls = 0;
    let pasted = '';
    let startedSession = 0;
    let asrCall = 0;

    const ctrl = new DictationController({
      state: new DictationStateMachine(),
      db,
      getSettings: () => settings,
      getAsr: () => ({
        id: 'local-speech-cpp',
        model: 'parakeet-tdt-0.6b-v3',
        endpoint: 'http://127.0.0.1:8179',
        transcribe: async (samples, rate) => {
          asrCall += 1;
          await sleep(Math.round((samples.length / rate) * ASR_MS_PER_SEC));
          return {
            text: opts.tailText,
            language: 'en',
            provider: 'local-speech-cpp',
            model: 'parakeet-tdt-0.6b-v3',
          };
        },
        transcribeChunks: async (chunks, rate) => {
          asrCall += 1;
          const total = chunks.reduce((n, c) => n + c.length, 0);
          await sleep(Math.round((total / rate) * ASR_MS_PER_SEC));
          const isPrefix = opts.streamDuringSpeech && asrCall === 1 && opts.prefixText != null;
          return {
            text: isPrefix ? opts.prefixText! : opts.tailText,
            language: 'en',
            provider: 'local-speech-cpp',
            model: 'parakeet-tdt-0.6b-v3',
          };
        },
      }),
      getLlm: () => ({ id: 'local', model: 'q', endpoint: 'http://127.0.0.1:1', complete: async () => '' }),
      runCleanupTagger: async ({ text }) => {
        taggerCalls += 1;
        await sleep(TAGGER_BASE_MS);
        return { text: text.replace(/\blike\s+/gi, ''), applied: true };
      },
      recorder: {
        start: (_dev, session) => {
          startedSession = session;
        },
        stop: () => {},
        cancel: () => {},
      },
      focus: async () => {
        await sleep(FOCUS_LITE_MS);
        return { appName: 'Slack', identifier: 'slack.exe', windowTitle: 'Slack', url: null };
      },
      paste: async (text) => {
        await sleep(PASTE_MS);
        pasted = text;
        return { missed: false, copied: false };
      },
      readSelection: async () => '',
      checkQuota: () => ({ allowed: true }),
      emit: () => {},
      log: createLogger('perf-cleanup', 'error'),
    });

    await ctrl.start('hotkey');
    if (opts.streamDuringSpeech) {
      for (let i = 0; i < opts.chunks.length; i++) {
        ctrl.onRecorderChunk(opts.chunks[i]!, 16_000, startedSession);
        // Simulate real time passing while the user speaks the final phrase after a pause.
        if (i === 1) await sleep(280);
      }
    }

    const t0 = performance.now();
    await ctrl.stop();
    await ctrl.onRecorderResult(new Float32Array(0), 16_000, startedSession, opts.chunks);
    const ms = performance.now() - t0;

    return { ms, taggerCalls, pasted };
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  const speech1s = new Float32Array(16_000).fill(0.15);
  const pause1s = new Float32Array(16_000);
  pause1s.fill(0.15, 0, 9_600);

  const results: ScenarioResult[] = [];

  // Scenario 1: Clean punctuated 3s dictation (fast-path tagger bypass + overlapped lite focus)
  {
    const text = 'Send the quarterly report to Sarah by Friday.';
    const before = await runLegacySerial({ durationSec: 3, lines: [text] });
    const after = await runOptimized({
      chunks: [speech1s, speech1s, speech1s],
      streamDuringSpeech: false,
      tailText: text,
    });
    results.push({
      name: 'Clean 3s dictation (fast-path bypass)',
      beforeMs: before.ms,
      afterMs: after.ms,
      taggerCallsBefore: before.taggerCalls,
      taggerCallsAfter: after.taggerCalls,
    });
  }

  // Scenario 2: Hesitation-only 3s dictation (deterministic fast-path + overlapped lite focus)
  {
    const text = 'Um, send the quarterly report, uh, by Friday.';
    const before = await runLegacySerial({ durationSec: 3, lines: [text] });
    const after = await runOptimized({
      chunks: [speech1s, speech1s, speech1s],
      streamDuringSpeech: false,
      tailText: text,
    });
    results.push({
      name: 'Hesitation-filler 3s dictation (deterministic fast-path)',
      beforeMs: before.ms,
      afterMs: after.ms,
      taggerCallsBefore: before.taggerCalls,
      taggerCallsAfter: after.taggerCalls,
    });
  }

  // Scenario 3: Multi-phrase 4s dictation with discourse filler + natural pause (speculative overlap)
  {
    const prefix = 'I was like thinking we should finish the quarterly report.';
    const tail = 'And send it to Sarah before Friday.';
    const before = await runLegacySerial({ durationSec: 4, lines: [`${prefix} ${tail}`] });
    const after = await runOptimized({
      chunks: [speech1s, pause1s, speech1s, speech1s],
      streamDuringSpeech: true,
      prefixText: prefix,
      tailText: tail,
    });
    results.push({
      name: 'Multi-phrase 4s with discourse filler (speculative overlap)',
      beforeMs: before.ms,
      afterMs: after.ms,
      taggerCallsBefore: before.taggerCalls,
      taggerCallsAfter: after.taggerCalls,
    });
  }

  // Scenario 4: 3-line dictation with 1 clean line + 2 filler lines (selective parallel tagging)
  {
    const lines = [
      'Quarterly update for the team.',
      'I was like thinking we should ship on Tuesday.',
      'We should like verify the metrics first.',
    ];
    const before = await runLegacySerial({ durationSec: 3, lines });
    const after = await runOptimized({
      chunks: [speech1s, speech1s, speech1s],
      streamDuringSpeech: false,
      tailText: lines.join('\n'),
    });
    results.push({
      name: '3-line mixed dictation (selective parallel tagging)',
      beforeMs: before.ms,
      afterMs: after.ms,
      taggerCallsBefore: before.taggerCalls,
      taggerCallsAfter: after.taggerCalls,
    });
  }

  console.log('\n== End-of-Speech-to-Output Latency Benchmark ==\n');
  let totalBefore = 0;
  let totalAfter = 0;
  for (const r of results) {
    totalBefore += r.beforeMs;
    totalAfter += r.afterMs;
    console.log(
      `${r.name}\n` +
        `  before: ${r.beforeMs.toFixed(1)} ms (tagger calls: ${r.taggerCallsBefore})\n` +
        `  after:  ${r.afterMs.toFixed(1)} ms (tagger calls: ${r.taggerCallsAfter})  [${pctReduction(r.beforeMs, r.afterMs)}]`,
    );
  }
  console.log(
    `\nOverall average end-of-speech-to-output:\n` +
      `  before: ${(totalBefore / results.length).toFixed(1)} ms\n` +
      `  after:  ${(totalAfter / results.length).toFixed(1)} ms  [${pctReduction(totalBefore, totalAfter)}]`,
  );

  // Micro-benchmark: cleanDictationLocally throughput on 10,000 clean utterances
  const sample = 'Send the quarterly report to Sarah by Friday afternoon.';
  const N = 10_000;
  const tMicro = performance.now();
  for (let i = 0; i < N; i++) {
    cleanDictationLocally(sample, { language: 'en' });
  }
  const microMs = performance.now() - tMicro;
  console.log(
    `\ncleanDictationLocally micro-benchmark (${N} clean utterances): ${microMs.toFixed(1)} ms (${((microMs * 1000) / N).toFixed(2)} µs/call)`,
  );
}

void main();
