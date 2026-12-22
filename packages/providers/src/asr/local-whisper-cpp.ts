import { spawn, type ChildProcess } from 'node:child_process';
import { basename } from 'node:path';
import { cpus } from 'node:os';
import type { Transcript } from '@whispergod/core';
import { AsrError, type AsrProvider, type TranscribeOptions } from './types.js';
import { OpenAiCompatibleAsr } from './openai-compatible.js';

export interface LocalWhisperCppConfig {
  /** Path to the whisper.cpp server binary (e.g. whisper-server / whisper-server.exe). */
  binaryPath: string;
  /** Path to a GGUF model, e.g. ggml-large-v3-turbo.bin. */
  modelPath: string;
  port: number;
  threads: number;
  extraArgs?: string[];
  /** How long to wait for the server to become healthy. */
  startupTimeoutMs?: number;
}

/**
 * How long after the last model use a warm call may skip the 0.3 s tone pass.
 *
 * Below this the server process has just served a request and the model graph is
 * still resident (or its pages were just touched), so running a second
 * transcription only competes with the user's real dictation on the same
 * CPU-bound server (finding L9).
 */
export const WARM_TONE_MAX_IDLE_MS = 5 * 60_000;

/**
 * Local ASR backed by whisper.cpp's HTTP server.
 *
 * We own the process lifecycle and speak the OpenAI transcription contract to
 * it, so `LocalWhisperCppAsr` and `OpenAiCompatibleAsr` are interchangeable at
 * runtime.
 */
export class LocalWhisperCppAsr implements AsrProvider {
  readonly id = 'local-whisper-cpp';
  readonly model: string;
  readonly endpoint: string;

  private readonly cfg: Required<LocalWhisperCppConfig>;
  private child: ChildProcess | null = null;
  private readonly client: OpenAiCompatibleAsr;
  private readonly base: string;
  private ready: Promise<void> | null = null;
  /** When the model last served a request (real transcription or warm tone pass). */
  private lastModelUseAt: number | null = null;

  constructor(cfg: LocalWhisperCppConfig) {
    this.cfg = {
      extraArgs: [],
      startupTimeoutMs: 20000,
      ...cfg,
    };
    this.base = `http://127.0.0.1:${this.cfg.port}/v1`;
    this.model = this.cfg.modelPath ? basename(this.cfg.modelPath) : 'whisper.cpp';
    this.endpoint = this.base;
    this.client = new OpenAiCompatibleAsr({
      baseUrl: this.base,
      apiKey: 'local',
      model: 'whisper-1',
    });
  }

  async transcribe(samples: Float32Array, sampleRate: number, opts: TranscribeOptions = {}): Promise<Transcript> {
    if (!this.cfg.binaryPath || !this.cfg.modelPath) {
      throw new AsrError(
        'Local whisper.cpp is not configured. Set asr.localWhisperCpp.binaryPath and modelPath, or switch to an OpenAI-compatible cloud provider.',
      );
    }
    await this.ensureRunning();
    const result = await this.client.transcribe(samples, sampleRate, opts);
    // A real request just touched the model: a warm call in the next few
    // minutes can skip the tone pass.
    this.lastModelUseAt = Date.now();
    return { ...result, provider: this.id, model: this.model };
  }

  /** Streamed-chunk variant of {@link transcribe}: no joined copy is made. */
  async transcribeChunks(
    chunks: readonly Float32Array[],
    sampleRate: number,
    opts: TranscribeOptions = {},
  ): Promise<Transcript> {
    if (!this.cfg.binaryPath || !this.cfg.modelPath) {
      throw new AsrError(
        'Local whisper.cpp is not configured. Set asr.localWhisperCpp.binaryPath and modelPath, or switch to an OpenAI-compatible cloud provider.',
      );
    }
    await this.ensureRunning();
    const result = await this.client.transcribeChunks(chunks, sampleRate, opts);
    this.lastModelUseAt = Date.now();
    return { ...result, provider: this.id, model: this.model };
  }

  /** Start the server if it is not already running (idempotent). */
  async ensureRunning(): Promise<void> {
    if (this.ready) return this.ready;
    if (this.child && !this.child.killed) return;
    this.ready = this.start();
    try {
      await this.ready;
    } finally {
      this.ready = null;
    }
  }

  /**
   * Start the server if needed and, when the model may have gone cold, run one
   * tiny pass through it so its weights are resident again. The model file is
   * loaded with mmap and, with no `--mlock`, the OS can evict its pages during
   * idle even though the server process stays alive; the pass demands them back
   * before the user's next real dictation. Runs while the user is speaking, so
   * the cost overlaps with speech instead of blocking paste.
   *
   * The tone pass is only worth its 0.3 s of CPU when the server was just
   * started or the model has been idle for a while: on every dictation start it
   * used to compete with the user's real transcription on the same CPU-bound
   * server (finding L9). Within {@link WARM_TONE_MAX_IDLE_MS} of the last
   * request, warming only ensures the process is running. Best-effort.
   */
  async warm(): Promise<void> {
    if (!this.cfg.binaryPath || !this.cfg.modelPath) return;
    try {
      const wasRunning = this.isRunning();
      await this.ensureRunning();
      // A just-started (= just-spawned) server has nothing resident yet; a
      // running one only needs the pass when the last use was long enough ago
      // for the OS to have evicted the mmap'd weights.
      if (wasRunning && !this.isTonePassDue()) return;
      // Must be audible enough to clear the client's silence gate (peak >= 0.001)
      // so the request actually reaches the model instead of short-circuiting.
      const rate = 16000;
      await this.client.transcribe(getWarmToneBuffer(), rate, { language: 'en' });
      this.lastModelUseAt = Date.now();
    } catch {
      // Warmup must never surface as a user-visible error.
    }
  }

  private isRunning(): boolean {
    return this.child != null && !this.child.killed;
  }

  private isTonePassDue(now = Date.now()): boolean {
    return this.lastModelUseAt == null || now - this.lastModelUseAt > WARM_TONE_MAX_IDLE_MS;
  }

  private async start(): Promise<void> {
    const hasInferencePath = this.cfg.extraArgs.some(
      (a) => a === '--inference-path' || a.startsWith('--inference-path='),
    );
    // whisper.cpp is CPU-bound; 0 means "auto" (all logical processors).
    const threads = this.cfg.threads > 0 ? this.cfg.threads : Math.max(1, cpus().length);
    const args = [
      '-m',
      this.cfg.modelPath,
      '--host',
      '127.0.0.1',
      '--port',
      String(this.cfg.port),
      '-t',
      String(threads),
      ...(hasInferencePath ? [] : ['--inference-path', '/v1/audio/transcriptions']),
      ...this.cfg.extraArgs,
    ];

    let spawnError: Error | null = null;
    const child = spawn(this.cfg.binaryPath, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    this.child = child;
    child.on('error', (err) => {
      spawnError = err;
      if (this.child === child) this.child = null;
    });
    child.on('exit', () => {
      if (this.child === child) this.child = null;
    });
    // Drain output so the pipe buffer cannot stall the server.
    child.stdout?.on('data', () => {});
    child.stderr?.on('data', () => {});

    let started = false;
    try {
      const deadline = Date.now() + this.cfg.startupTimeoutMs;
      while (Date.now() < deadline) {
        if (spawnError) {
          throw new AsrError(`Failed to start whisper.cpp server: ${(spawnError as Error).message}`);
        }
        if (this.child !== child || child.killed || child.exitCode != null) {
          throw new AsrError('whisper.cpp server exited during startup');
        }
        if (await this.ping()) {
          started = true;
          return;
        }
        await delay(250);
      }
      throw new AsrError(`whisper.cpp server did not become ready within ${this.cfg.startupTimeoutMs}ms`);
    } finally {
      if (!started) {
        if (this.child === child) this.child = null;
        // A failed start used to kill the child but leave its error/exit and
        // stdio listeners attached; a user repeatedly retrying a broken binary
        // accumulated one listener set per attempt. Mirror `dispose()`.
        child.stdout?.removeAllListeners();
        child.stderr?.removeAllListeners();
        child.removeAllListeners();
        if (!child.killed && child.exitCode == null) child.kill();
      }
    }
  }

  private async ping(): Promise<boolean> {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 1000);
    try {
      const res = await fetch(`http://127.0.0.1:${this.cfg.port}/health`, { signal: ac.signal });
      // Consume the body so the connection is released rather than churning
      // (ping runs every 250 ms during cold start).
      await res.body?.cancel().catch(() => {});
      return res.ok;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  dispose(): void {
    const child = this.child;
    if (child) {
      this.child = null;
      child.stdout?.removeAllListeners();
      child.stderr?.removeAllListeners();
      child.removeAllListeners();
      if (!child.killed) child.kill();
    }
  }
}

let cachedWarmTone: Float32Array | null = null;

function getWarmToneBuffer(): Float32Array {
  if (!cachedWarmTone) {
    const rate = 16000;
    const frames = Math.round(0.3 * rate);
    const tone = new Float32Array(frames);
    for (let i = 0; i < frames; i += 1) tone[i] = 0.05 * Math.sin((2 * Math.PI * 440 * i) / rate);
    cachedWarmTone = tone;
  }
  return cachedWarmTone;
}

function delay(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
