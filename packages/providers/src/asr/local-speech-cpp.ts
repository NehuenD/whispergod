import { spawn, type ChildProcess } from 'node:child_process';
import { basename } from 'node:path';
import { cpus } from 'node:os';
import { findAsrModelByFile, modelAcceptsPrompt, type Transcript } from '@whispergod/core';
import { AsrError, type AsrProvider, type TranscribeOptions } from './types.js';
import { OpenAiCompatibleAsr } from './openai-compatible.js';

export interface LocalSpeechCppConfig {
  /** Path to the speech.cpp binary (`speech` / `speech.exe`). */
  binaryPath: string;
  /** Path to a speech.cpp model file (.gguf), e.g. Qwen3-ASR-0.6B-Q8_0.gguf. */
  modelPath: string;
  port: number;
  threads: number;
  extraArgs?: string[];
  /** How long to wait for the server to become healthy. */
  startupTimeoutMs?: number;
}

/**
 * Local ASR backed by speech.cpp's `speech serve`.
 *
 * speech.cpp serves the GGUF conversions of NVIDIA Parakeet and Qwen3-ASR on
 * OpenAI's `/v1/audio/transcriptions` contract, so this class speaks to it
 * through the same client the cloud provider uses. The server names the model
 * it serves and refuses a request option the model does not implement, so the
 * client is told what not to send (see the constructor).
 */
export class LocalSpeechCppAsr implements AsrProvider {
  readonly id = 'local-speech-cpp';
  readonly model: string;
  readonly endpoint: string;

  private readonly cfg: Required<LocalSpeechCppConfig>;
  private child: ChildProcess | null = null;
  private readonly client: OpenAiCompatibleAsr;
  private readonly base: string;
  /** The server's root (health lives there, not under /v1). */
  private readonly root: string;
  /** Tail of the server's stderr, for a startup failure the user can act on. */
  private stderrTail = '';
  private ready: Promise<void> | null = null;

  constructor(cfg: LocalSpeechCppConfig) {
    this.cfg = {
      extraArgs: [],
      // Loading a model and warming its kernels takes seconds (and the first
      // Vulkan compile is slower), so allow more than whisper.cpp's 20 s.
      startupTimeoutMs: 60000,
      ...cfg,
    };
    this.root = `http://127.0.0.1:${this.cfg.port}`;
    this.base = `${this.root}/v1`;
    const catalog = this.cfg.modelPath ? findAsrModelByFile(basename(this.cfg.modelPath)) : undefined;
    this.model = catalog?.name ?? (this.cfg.modelPath ? basename(this.cfg.modelPath) : 'speech.cpp');
    this.endpoint = this.base;
    this.client = new OpenAiCompatibleAsr({
      baseUrl: this.base,
      // speech.cpp has no authentication and no API key.
      apiKey: '',
      model: '',
      // The server already names the model it serves; a `model` field that does
      // not match it is a 404, so leave it out.
      sendModel: false,
      // `temperature` is not a request option speech.cpp accepts; it answers
      // 400 "Unrecognized request argument".
      sendTemperature: false,
      // Parakeet (FastConformer TDT) has no prompt/vocabulary option and
      // refuses the request when one is sent; the whisper models and Qwen3-ASR
      // take one.
      sendPrompt: catalog ? modelAcceptsPrompt(catalog) : false,
    });
  }

  async transcribe(samples: Float32Array, sampleRate: number, opts: TranscribeOptions = {}): Promise<Transcript> {
    if (!this.cfg.binaryPath || !this.cfg.modelPath) {
      throw new AsrError(
        'Local speech.cpp is not configured. Set asr.localSpeechCpp.binaryPath and modelPath, or choose another speech-to-text engine.',
      );
    }
    await this.ensureRunning();
    const result = await this.client.transcribe(samples, sampleRate, opts);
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
        'Local speech.cpp is not configured. Set asr.localSpeechCpp.binaryPath and modelPath, or choose another speech-to-text engine.',
      );
    }
    await this.ensureRunning();
    const result = await this.client.transcribeChunks(chunks, sampleRate, opts);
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
   * Best-effort warmup: start the server now so the model and its kernels are
   * resident before the user's dictation. `speech serve` loads and warms the
   * model while it starts, so running it is the whole warmup.
   */
  async warm(): Promise<void> {
    if (!this.cfg.binaryPath || !this.cfg.modelPath) return;
    try {
      await this.ensureRunning();
    } catch {
      // Warmup must never surface as a user-visible error.
    }
  }

  private async start(): Promise<void> {
    const threads = this.cfg.threads > 0 ? this.cfg.threads : Math.max(1, cpus().length);
    const args = [
      'serve',
      this.cfg.modelPath,
      '--host',
      '127.0.0.1',
      '--port',
      String(this.cfg.port),
      // speech.cpp defaults to the machine's performance cores; pass a count
      // only when the user set one.
      ...(this.cfg.threads > 0 ? ['--threads', String(threads)] : []),
      ...this.cfg.extraArgs,
    ];

    let spawnError: Error | null = null;
    const child = spawn(this.cfg.binaryPath, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    this.child = child;
    this.stderrTail = '';
    child.on('error', (err) => {
      spawnError = err;
      if (this.child === child) this.child = null;
    });
    child.on('exit', () => {
      if (this.child === child) this.child = null;
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      // Keep only the tail: a startup failure is usually its last lines, and
      // an unbounded buffer would grow for as long as the server runs.
      this.stderrTail = (this.stderrTail + String(chunk)).slice(-4000);
    });
    // Drain stdout so the pipe buffer cannot stall the server.
    child.stdout?.on('data', () => {});

    let started = false;
    try {
      const deadline = Date.now() + this.cfg.startupTimeoutMs;
      while (Date.now() < deadline) {
        if (spawnError) {
          throw new AsrError(`Failed to start speech.cpp: ${(spawnError as Error).message}`);
        }
        if (this.child !== child || child.killed || child.exitCode != null) {
          throw new AsrError(`speech.cpp exited during startup.${this.stderrHint()}`);
        }
        if (await this.ping()) {
          started = true;
          return;
        }
        await delay(250);
      }
      throw new AsrError(
        `speech.cpp did not become ready within ${this.cfg.startupTimeoutMs}ms.${this.stderrHint()}`,
      );
    } finally {
      if (started) {
        this.stderrTail = '';
      } else {
        if (this.child === child) this.child = null;
        // Detach the failed attempt's listeners before killing it; a repeated
        // start against a broken binary used to leave one set per attempt.
        child.stdout?.removeAllListeners();
        child.stderr?.removeAllListeners();
        child.removeAllListeners();
        if (!child.killed && child.exitCode == null) child.kill();
      }
    }
  }

  /** The last line of the server's own error output, if it said anything. */
  private stderrHint(): string {
    const line = this.stderrTail
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean)
      .pop();
    return line ? ` ${line}` : '';
  }

  private async ping(): Promise<boolean> {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 1000);
    try {
      const res = await fetch(`${this.root}/health`, { signal: ac.signal });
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
    this.stderrTail = '';
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
