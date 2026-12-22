import type { Transcript } from '@whispergod/core';
import { AsrError, type AsrProvider, type TranscribeOptions } from './types.js';
import { guardTranscript } from './transcript-guard.js';
import { encodeWavChunks, peakAmplitudeChunks, resampleLinear } from '../audio/wav.js';

export interface OpenAiCompatibleAsrConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  /** Target sample rate for the encoder (whisper family expects 16 kHz). */
  sampleRate?: number;
  /** Extra headers, e.g. OpenRouter attribution. */
  headers?: Record<string, string>;
  /**
   * Whether to send the `model` form field (default true).
   *
   * speech.cpp names the model it serves and answers 404 for any other name, so
   * its request leaves the field out rather than guessing.
   */
  sendModel?: boolean;
  /**
   * Whether to send `temperature` (default true).
   *
   * speech.cpp refuses a request option the served model does not implement,
   * and temperature is not part of its contract.
   */
  sendTemperature?: boolean;
  /**
   * Whether to send `prompt` (default true).
   *
   * Parakeet has no vocabulary/context bias and refuses the request when a
   * prompt is present.
   */
  sendPrompt?: boolean;
}

/**
 * Speech-to-text over the OpenAI `/audio/transcriptions` contract.
 *
 * This one client covers every backend that implements that contract:
 *   - local:   whisper.cpp `whisper-server`, faster-whisper-server, speaches
 *   - cloud:   OpenAI, Groq, DeepInfra, Fireworks, Together
 * so switching between local and cloud is purely configuration.
 */
export class OpenAiCompatibleAsr implements AsrProvider {
  readonly id = 'openai-compatible';
  readonly model: string;
  readonly endpoint: string;
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly targetRate: number;
  private readonly headers: Record<string, string>;
  private readonly sendModel: boolean;
  private readonly sendTemperature: boolean;
  private readonly sendPrompt: boolean;

  constructor(cfg: OpenAiCompatibleAsrConfig) {
    this.baseUrl = cfg.baseUrl.replace(/\/+$/, '');
    this.apiKey = cfg.apiKey;
    this.model = cfg.model;
    this.endpoint = `${this.baseUrl}/audio/transcriptions`;
    this.targetRate = cfg.sampleRate ?? 16000;
    this.headers = cfg.headers ?? {};
    this.sendModel = cfg.sendModel !== false;
    this.sendTemperature = cfg.sendTemperature !== false;
    this.sendPrompt = cfg.sendPrompt !== false;
  }

  async transcribe(samples: Float32Array, sampleRate: number, opts: TranscribeOptions = {}): Promise<Transcript> {
    return this.transcribeChunks([samples], sampleRate, opts);
  }

  /**
   * Transcribe contiguous sample blocks without joining them first.
   *
   * The dictation pipeline holds the utterance as ~1 s chunks. Encoding those
   * chunks straight into the WAV buffer saves the 4-bytes-per-sample joined
   * array (19 MB for the five-minute cap) and keeps the peak flat as the
   * dictation grows. A caller that already has one array just passes `[samples]`
   * (see {@link transcribe}), so both entry points share one code path.
   */
  async transcribeChunks(
    chunks: readonly Float32Array[],
    sampleRate: number,
    opts: TranscribeOptions = {},
  ): Promise<Transcript> {
    let sampleCount = 0;
    for (const chunk of chunks) sampleCount += chunk.length;
    if (sampleCount === 0 || peakAmplitudeChunks(chunks) < 0.001) {
      if (opts.signal?.aborted) {
        throw new AsrError('ASR request aborted', undefined, false);
      }
      return {
        text: '',
        durationMs: sampleRate > 0 ? Math.round((sampleCount / sampleRate) * 1000) : 0,
        provider: this.id,
        model: this.model,
      };
    }

    const timeoutMs = opts.timeoutMs ?? 60000;
    // A rate change is rare (the recorder already emits the model rate), so it
    // may join once; the common path never allocates the joined array.
    const pcmChunks =
      sampleRate === this.targetRate
        ? chunks
        : [resampleLinear(joinChunks(chunks, sampleCount), sampleRate, this.targetRate)];
    // Encode once per captured utterance. A retryable failure retries the whole
    // request (and a fallback provider repeats it on another endpoint); without
    // this cache each attempt re-encoded 1.9–9.6 MB of WAV and copied it into a
    // Blob again. The key is the chunks array identity, which the controller
    // keeps for the whole retry, so the cache cannot outlive the dictation.
    const wav = encodeOnce(pcmChunks, this.targetRate);
    let pcmCount = 0;
    for (const chunk of pcmChunks) pcmCount += chunk.length;
    const durationMs = Math.round((pcmCount / this.targetRate) * 1000);

    const form = new FormData();
    form.append('file', new Blob([wav], { type: 'audio/wav' }), 'audio.wav');
    if (this.sendModel) form.append('model', this.model);
    form.append('response_format', 'verbose_json');
    if (opts.language && opts.language !== 'auto') form.append('language', opts.language);
    if (opts.prompt && this.sendPrompt) form.append('prompt', opts.prompt);
    if (opts.temperature != null && this.sendTemperature) form.append('temperature', String(opts.temperature));

    const ac = new AbortController();
    const onParentAbort = () => ac.abort(opts.signal?.reason);
    if (opts.signal) {
      if (opts.signal.aborted) {
        ac.abort(opts.signal.reason);
      } else {
        opts.signal.addEventListener('abort', onParentAbort, { once: true });
      }
    }
    const timer = setTimeout(() => ac.abort(new Error(`ASR request timed out after ${timeoutMs}ms`)), timeoutMs);

    let res: Response;
    let raw: unknown;
    try {
      try {
        res = await fetch(this.endpoint, {
          method: 'POST',
          headers: {
            ...(this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {}),
            ...this.headers,
          },
          body: form,
          signal: ac.signal,
        });
      } catch (err) {
        const aborted = (err as Error).name === 'AbortError' || (err as Error).name === 'TimeoutError';
        throw new AsrError(`ASR request failed: ${(err as Error).message}`, undefined, !aborted);
      }

      if (!res.ok) {
        const body = await safeText(res);
        throw new AsrError(`ASR HTTP ${res.status}: ${body.slice(0, 300)}`, res.status, res.status >= 500 || res.status === 429);
      }

      try {
        raw = await res.json();
      } catch (err) {
        throw new AsrError(`ASR response was not valid JSON: ${(err as Error).message}`, res.status, false);
      }
    } finally {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onParentAbort);
    }
    // Validate the shape: a proxy/misbehaving backend can return null, an array,
    // or non-string fields inside a 200, which would otherwise throw an opaque
    // TypeError below.
    if (typeof raw !== 'object' || raw === null) {
      throw new AsrError('ASR response was not a JSON object', res.status, false);
    }
    const json = raw as {
      text?: unknown;
      language?: unknown;
      duration?: unknown;
      segments?: unknown;
    };

    const segments = Array.isArray(json.segments)
      ? json.segments
          .filter((s): s is { start: number; end: number; text: string } => typeof s === 'object' && s !== null)
          .map((s) => ({
            startMs: Math.round(Number(s.start) * 1000),
            endMs: Math.round(Number(s.end) * 1000),
            text: normalizeTranscriptText(typeof s.text === 'string' ? s.text : ''),
          }))
      : undefined;

    const text = typeof json.text === 'string' ? normalizeTranscriptText(json.text) : '';
    const duration = typeof json.duration === 'number' && Number.isFinite(json.duration) ? json.duration : null;

    // A decoder that heard no speech continues the recognition-bias prompt
    // instead (the dictionary vocabulary this request was primed with), so the
    // prompt can come back as text the user never said. Drop it here, at the
    // one boundary every backend shares, rather than pasting it.
    const spoken = guardTranscript(
      text || segments?.map((s) => s.text).filter(Boolean).join(' ') || '',
      opts.prompt,
    );
    const spokenSegments = spoken
      ? segments
          ?.map((segment) => ({ ...segment, text: guardTranscript(segment.text, opts.prompt) }))
          .filter((segment) => segment.text)
      : undefined;

    return {
      text: spoken,
      language: typeof json.language === 'string' ? json.language : undefined,
      durationMs: duration != null ? Math.round(duration * 1000) : durationMs,
      provider: this.id,
      model: this.model,
      segments: spokenSegments && spokenSegments.length > 0 ? spokenSegments : undefined,
    };
  }
}

/**
 * Collapse a transcript to single-spaced text.
 *
 * whisper.cpp's server joins its decoder segments with newlines (and leaves a
 * leading space on each), so its `text` field arrives as hard-wrapped lines.
 * Every other OpenAI-compatible backend returns a single flowing string. The
 * segment breaks are an artifact of the decoder, not intended formatting, so we
 * fold all whitespace runs — including newlines — into one space. Intentional
 * paragraph breaks are the formatter's job (the LLM formatting step), never the
 * raw ASR fallback.
 */
export function normalizeTranscriptText(text: string | undefined | null): string {
  return (text ?? '').replace(/\s+/g, ' ').trim();
}

async function safeText(res: Response): Promise<string> {
  try {
    return await res.text();
  } catch {
    return '';
  }
}

/**
 * WAV bodies already encoded for a captured utterance.
 *
 * Keyed weakly by the caller's chunks array, so an entry lives exactly as long
 * as the dictation (the controller drops the array when the session ends). Both
 * the retry and a fallback provider on the same audio reuse the bytes.
 */
const encodedWavCache = new WeakMap<readonly Float32Array[], Map<number, Uint8Array<ArrayBuffer>>>();

function encodeOnce(chunks: readonly Float32Array[], sampleRate: number): Uint8Array<ArrayBuffer> {
  let byRate = encodedWavCache.get(chunks);
  if (!byRate) {
    byRate = new Map();
    encodedWavCache.set(chunks, byRate);
  }
  const cached = byRate.get(sampleRate);
  if (cached) return cached;
  const wav = encodeWavChunks(chunks, sampleRate);
  byRate.set(sampleRate, wav);
  return wav;
}

/** Join sample blocks into one array; used only when the rate must change. */
function joinChunks(chunks: readonly Float32Array[], total: number): Float32Array {
  if (chunks.length === 1) return chunks[0]!;
  const out = new Float32Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}
