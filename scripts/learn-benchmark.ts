/**
 * The learn benchmark: replay the user's own corrections through the learn gate.
 *
 * The plan names a method for choosing the learn threshold and the decision
 * model: replay the dictated-and-edited pairs through the heuristic and each
 * decision model and report precision, recall, cost and p50 latency. The
 * shipped default (a threshold of 0.8) was unvalidated; this is the harness
 * that validates it.
 *
 * The ground truth is the user's own dictionary: the entries the gate learned
 * and the user kept (`source: "learned"`). A term the gate proposes that is
 * not in that set is a false positive - the gate would have polluted the
 * dictionary with a term the user never accepted. A term in that set the gate
 * does not propose again is a false negative - the gate would not relearn it.
 *
 * Usage:
 *   npm run learn:benchmark -- path/to/export.json
 *   npm run learn:benchmark -- path/to/export.json --model typesafe/jev-1.13
 *
 * The export is the JSON bundle the app writes (Settings → Data and Privacy →
 * Export my data). With `--model`, the decision provider is used as well as
 * the local heuristic; it needs OPENROUTER_API_KEY in the environment (or a
 * `.env` file at the repo root) and hits the network.
 */
import { existsSync, readFileSync } from 'node:fs';
import { learn, type LearnedPair } from '../packages/core/src/learn.js';
import { OpenRouterDecisionProvider } from '../packages/providers/src/decisions/openrouter.js';
import type { DecisionProvider } from '../packages/core/src/decisions.js';
import type { DictionaryEntry, HistoryRecord } from '../packages/core/src/types.js';

/** One replayed correction: what was pasted and what the field ended up as. */
interface Pair {
  dictated: string;
  edited: string;
  app: string | null;
  language: string | undefined;
}

interface ExportBundle {
  history?: HistoryRecord[];
  dictionary?: DictionaryEntry[];
  settings?: { asr?: { language?: string } };
}

interface Metrics {
  label: string;
  pairs: number;
  proposed: number;
  matched: number;
  truth: number;
  precision: number;
  recall: number;
  p50LatencyMs: number;
  /** The number of remote gate calls the configuration made. */
  gateCalls: number;
  /** The cost the provider reported, in USD. */
  costUsd: number;
}

/** The key of a learned term: the written form and what it was heard as. */
function keyOf(pair: LearnedPair): string {
  return `${pair.phrase.trim().toLowerCase()}<-${pair.observedSource.trim().toLowerCase()}`;
}

/** The pairs to replay: the history rows the user edited after the paste. */
function pairsFrom(bundle: ExportBundle): Pair[] {
  const language = bundle.settings?.asr?.language;
  const out: Pair[] = [];
  for (const row of bundle.history ?? []) {
    const edited = (row.editedText ?? '').trim();
    const dictated = (row.formattedText || row.asrText || '').trim();
    if (!edited || !dictated) continue;
    if (edited === dictated) continue;
    out.push({ dictated, edited, app: row.app ?? null, language });
  }
  return out;
}

/** The terms the user actually kept: the learned entries of their dictionary. */
function truthFrom(bundle: ExportBundle): Set<string> {
  const out = new Set<string>();
  for (const entry of bundle.dictionary ?? []) {
    if (entry.source !== 'learned') continue;
    const phrase = (entry.replacement ?? entry.phrase).trim();
    const observed = (entry.observedSource ?? '').trim();
    if (!phrase || !observed) continue;
    out.add(`${phrase.toLowerCase()}<-${observed.toLowerCase()}`);
  }
  return out;
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index]!;
}

async function run(
  label: string,
  pairs: Pair[],
  truth: Set<string>,
  inner?: DecisionProvider,
): Promise<Metrics> {
  const latencies: number[] = [];
  const proposed = new Set<string>();
  let gateCalls = 0;
  let costUsd = 0;

  // The provider is wrapped so the cost it reports is counted: the learn
  // module does not surface it.
  const provider: DecisionProvider | undefined = inner
    ? {
        id: inner.id,
        model: inner.model,
        endpoint: inner.endpoint,
        async decide(input) {
          const result = await inner.decide(input);
          costUsd += result.cost ?? 0;
          return result;
        },
      }
    : undefined;

  for (const pair of pairs) {
    const started = Date.now();
    const result = await learn({
      dictated: pair.dictated,
      edited: pair.edited,
      provider,
      app: pair.app ?? undefined,
      language: pair.language,
    });
    latencies.push(Date.now() - started);
    if (provider) gateCalls += 1;
    for (const learned of result.pairs) proposed.add(keyOf(learned));
  }

  let matched = 0;
  for (const key of proposed) {
    if (truth.has(key)) matched += 1;
  }
  return {
    label,
    pairs: pairs.length,
    proposed: proposed.size,
    matched,
    truth: truth.size,
    precision: proposed.size > 0 ? matched / proposed.size : 0,
    recall: truth.size > 0 ? matched / truth.size : 0,
    p50LatencyMs: percentile(latencies, 50),
    gateCalls,
    costUsd,
  };
}

function report(metrics: Metrics): void {
  const pct = (n: number): string => `${(n * 100).toFixed(1)}%`;
  console.log(`\n${metrics.label}`);
  console.log(`  pairs replayed   ${metrics.pairs}`);
  console.log(`  terms proposed   ${metrics.proposed}`);
  console.log(`  terms the user kept  ${metrics.truth} (matched ${metrics.matched})`);
  console.log(`  precision        ${pct(metrics.precision)}`);
  console.log(`  recall           ${pct(metrics.recall)}`);
  console.log(`  p50 latency      ${metrics.p50LatencyMs} ms`);
  if (metrics.gateCalls > 0) {
    console.log(`  gate calls       ${metrics.gateCalls}`);
    console.log(`  reported cost    $${metrics.costUsd.toFixed(4)}`);
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const file = args.find((a) => !a.startsWith('--'));
  if (!file) {
    console.error('usage: npm run learn:benchmark -- <export.json> [--model <decision-model>]');
    process.exitCode = 1;
    return;
  }
  if (!existsSync(file)) {
    console.error(`no such file: ${file}`);
    process.exitCode = 1;
    return;
  }

  const bundle = JSON.parse(readFileSync(file, 'utf8')) as ExportBundle;
  const pairs = pairsFrom(bundle);
  const truth = truthFrom(bundle);
  if (pairs.length === 0) {
    console.error('The export has no corrected dictations to replay.');
    process.exitCode = 1;
    return;
  }
  console.log(`Replaying ${pairs.length} corrected dictation(s) from ${file}`);
  console.log(`The user kept ${truth.size} learned term(s).`);

  report(await run('Local heuristic (the shipped default)', pairs, truth));

  const modelIndex = args.indexOf('--model');
  const model = modelIndex >= 0 ? args[modelIndex + 1] : undefined;
  if (model) {
    if (existsSync('.env')) {
      try {
        process.loadEnvFile('.env');
      } catch (err) {
        console.warn(`could not load .env: ${(err as Error).message}`);
      }
    }
    const apiKey = process.env.OPENROUTER_API_KEY?.trim();
    if (!apiKey) {
      console.error('OPENROUTER_API_KEY is not set; skipping the decision model.');
      return;
    }
    const provider = new OpenRouterDecisionProvider({ baseUrl: 'https://openrouter.ai', apiKey, model });
    const metrics = await run(`Decision model (${model})`, pairs, truth, provider);
    report(metrics);
  }
}

void main();
