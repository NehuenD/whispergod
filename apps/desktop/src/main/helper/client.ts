import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import { existsSync } from 'node:fs';
import type {
  CleanTextRequest,
  CleanTextResult,
  FocusInfo,
  HelperClient,
  HelperHotkeyEvent,
  HelperReadyEvent,
  HelperStatus,
  PasteRequest,
  PasteResult,
  TextBoxInfo,
  HotkeyBinding,
  EditObservationRequest,
  UpdateEditedTextEvent,
  SystemAudioSuppressRequest,
} from '@whispergod/helper-protocol';
import { HELPER_PROTOCOL_VERSION } from '@whispergod/helper-protocol';
import type { Logger } from '@whispergod/core';

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
  method: string;
}

interface HelperLine {
  id?: number;
  result?: unknown;
  error?: { message?: string };
  event?: string;
  [key: string]: unknown;
}

/**
 * Spawns the native helper and speaks the newline-delimited JSON protocol.
 * Requests are correlated by id; unsolicited lines are dispatched as events.
 */
export class NativeHelperClient implements HelperClient {
  private child: ChildProcessWithoutNullStreams | null = null;
  private reader: ReturnType<typeof createInterface> | null = null;
  private readonly pending = new Map<number, Pending>();
  private readonly cleanupWarms = new Map<string, Promise<void>>();
  private nextId = 1;
  private available = false;
  /** Why the helper is unavailable, when it is. */
  private statusReason: string | null = null;
  private readyInfo: HelperReadyEvent | null = null;
  private disposed = false;
  /** Bounded, back-off restart bookkeeping for an unexpected helper exit. */
  private restartAttempts = 0;
  private restartTimer: NodeJS.Timeout | null = null;
  private static readonly MAX_RESTART_ATTEMPTS = 5;

  private readonly hotkeySubs = new Set<(event: HelperHotkeyEvent) => void>();
  private readonly editedTextSubs = new Set<(event: UpdateEditedTextEvent) => void>();
  private readonly statusSubs = new Set<(status: HelperStatus) => void>();

  constructor(
    private readonly exePath: string | null,
    private readonly log: Logger,
  ) {}

  start(): void {
    if (this.disposed) return;
    // Idempotent: a live child is already running.
    if (this.child && this.child.exitCode === null) return;
    // Clean up a previous (exited) child and its listeners before respawning.
    this.cleanupChild();
    if (!this.exePath || !existsSync(this.exePath)) {
      this.log.warn('helper exe not found; falling back', { path: this.exePath });
      this.setStatus(false, 'helper-not-found');
      return;
    }
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(this.exePath, [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    } catch (err) {
      this.setStatus(false, (err as Error).message);
      return;
    }
    this.child = child;
    // B3: usable only once the helper announces itself via the `ready` event.
    this.available = false;

    const reader = createInterface({ input: child.stdout });
    this.reader = reader;
    reader.on('line', (line) => this.onLine(line));
    child.stderr?.on('data', (chunk: Buffer) => this.log.debug('helper.stderr', { text: chunk.toString().trim() }));
    // B1: an async EPIPE on stdin must not crash the process.
    child.stdin.on('error', (err: Error) => {
      this.log.warn('helper stdin error', { message: err.message });
      this.setStatus(false, `stdin:${err.message}`);
    });
    // B2: fail in-flight requests immediately instead of waiting for timeouts.
    child.on('error', (err) => {
      this.failPending(`helper process error: ${err.message}`);
      this.setStatus(false, err.message);
    });
    child.on('exit', (code) => {
      this.failPending(`helper exited: ${code ?? 'null'}`);
      this.setStatus(false, `exited:${code ?? 'null'}`);
      // Recover the low-level hook (true PTT, reliable paste, UIA) without
      // requiring an app restart. Bounded so a broken helper cannot loop.
      this.scheduleRestart();
    });

    this.log.info('helper spawned', { pid: child.pid });
  }

  /** Schedule a bounded, exponential-backoff respawn after an unexpected exit. */
  private scheduleRestart(): void {
    if (this.disposed || this.restartTimer) return;
    if (this.restartAttempts >= NativeHelperClient.MAX_RESTART_ATTEMPTS) {
      this.log.warn('helper restart budget exhausted; giving up', { attempts: this.restartAttempts });
      return;
    }
    const attempt = this.restartAttempts++;
    const delay = Math.min(30_000, 1_000 * 2 ** attempt);
    this.log.info('scheduling helper restart', { attempt, delay });
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      this.start();
    }, delay);
    this.restartTimer.unref?.();
  }

  /** Remove listeners and stop the current child process, if any. */
  private cleanupChild(): void {
    const child = this.child;
    if (!child) return;
    try {
      this.reader?.close();
    } catch {
      /* ignore */
    }
    this.reader = null;
    child.stdout.removeAllListeners();
    child.stderr?.removeAllListeners();
    child.stdin.removeAllListeners();
    child.removeAllListeners();
    if (child.exitCode === null) {
      try {
        child.kill();
      } catch {
        /* ignore */
      }
    }
    this.child = null;
  }

  /** Reject every in-flight request with the given reason and clear the map. */
  private failPending(reason: string): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error(reason));
    }
    this.pending.clear();
  }

  private onLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg: HelperLine;
    try {
      msg = JSON.parse(trimmed) as HelperLine;
    } catch {
      this.log.debug('helper sent non-JSON line', { line: trimmed.slice(0, 200) });
      return;
    }

    if (typeof msg.id === 'number') {
      const pending = this.pending.get(msg.id);
      if (!pending) return;
      this.pending.delete(msg.id);
      clearTimeout(pending.timer);
      if (msg.error) pending.reject(new Error(msg.error.message ?? `helper error in ${pending.method}`));
      else pending.resolve(msg.result);
      return;
    }

    if (msg.event === 'ready') {
      this.readyInfo = {
        pid: Number(msg.pid ?? 0),
        version: String(msg.version ?? ''),
        platform: String(msg.platform ?? ''),
        protocolVersion: Number(msg.protocolVersion ?? 0),
      };
      // A successful ready resets the restart budget.
      this.restartAttempts = 0;
      if (this.restartTimer) {
        clearTimeout(this.restartTimer);
        this.restartTimer = null;
      }
      this.log.info('helper ready', this.readyInfo);
      // The helper and the app must speak the same protocol. A skew used to be
      // undefined: the app would send methods the helper did not know and the
      // user would see "nothing happened". Now it is refused, and said.
      if (this.readyInfo.protocolVersion !== HELPER_PROTOCOL_VERSION) {
        this.log.warn('helper protocol mismatch', {
          helper: this.readyInfo.protocolVersion,
          app: HELPER_PROTOCOL_VERSION,
        });
        this.setStatus(false, `protocol-mismatch:${this.readyInfo.protocolVersion}`);
        return;
      }
      // B3: mark available before notifying status subscribers.
      this.setStatus(true);
      return;
    }
    if (msg.event === 'hotkey') {
      const event: HelperHotkeyEvent = {
        name: String(msg.name ?? ''),
        phase: msg.phase === 'up' ? 'up' : 'down',
      };
      for (const sub of this.hotkeySubs) sub(event);
      return;
    }
    if (msg.event === 'updateEditedText') {
      const distance = msg.editDistanceToDictated;
      const event: UpdateEditedTextEvent = {
        pasteId: String(msg.pasteId ?? ''),
        editedText: typeof msg.editedText === 'string' ? msg.editedText : null,
        editDistanceToDictated: typeof distance === 'number' && Number.isFinite(distance) ? distance : null,
        keystrokeCount: Number(msg.keystrokeCount ?? 0),
        endReason: String(msg.endReason ?? ''),
        atMs: Number(msg.atMs ?? 0),
        lastKeystroke: typeof msg.lastKeystroke === 'string' ? msg.lastKeystroke : null,
      };
      for (const sub of this.editedTextSubs) sub(event);
      return;
    }
  }

  private request<T>(method: string, params?: unknown, timeoutMs = 5000): Promise<T> {
    if (!this.child || !this.available || this.child.exitCode !== null) {
      return Promise.reject(new Error('helper unavailable'));
    }
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`helper request timed out: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer, method });
      try {
        this.child!.stdin.write(`${JSON.stringify({ id, method, params: params ?? {} })}\n`);
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(err as Error);
      }
    });
  }

  isAvailable(): boolean {
    return this.available && this.child !== null && this.child.exitCode === null;
  }

  /** The helper's current state, and why it is not available when it is not. */
  status(): HelperStatus {
    return { available: this.isAvailable(), reason: this.statusReason ?? undefined };
  }

  async isReady(): Promise<boolean> {
    try {
      await this.request('ping', {}, 1500);
      return true;
    } catch {
      return false;
    }
  }

  async getFocusInfo(): Promise<FocusInfo> {
    const info = await this.request<Partial<FocusInfo> | null>('getFocusInfo');
    return {
      appName: typeof info?.appName === 'string' ? info.appName : '',
      identifier: info?.identifier ?? null,
      windowTitle: info?.windowTitle ?? null,
      url: info?.url ?? null,
      textBoxContents: info?.textBoxContents ?? null,
      selection: info?.selection ?? null,
    };
  }

  async getTextBoxInfo(): Promise<TextBoxInfo | null> {
    const info = await this.request<Partial<TextBoxInfo> | null>('getTextBoxInfo');
    if (!info) return null;
    return {
      contents: info.contents ?? null,
      selectedText: info.selectedText ?? null,
      role: info.role ?? null,
      isEditable: info.isEditable ?? false,
      isTextTarget: info.isTextTarget ?? false,
      rect: info.rect ?? null,
      caretRect: info.caretRect ?? null,
    };
  }

  async getSelectedText(): Promise<string> {
    const result = await this.request<{ text?: string }>('getSelectedText', {}, 4000);
    return result?.text ?? '';
  }

  async pasteText(req: PasteRequest): Promise<PasteResult> {
    const result = await this.request<Partial<PasteResult>>(
      'pasteText',
      {
        text: req.text,
        restoreClipboard: req.restoreClipboard ?? true,
        keepClipboardOnMiss: req.keepClipboardOnMiss ?? false,
        ownerPid: req.ownerPid ?? 0,
        pasteId: req.pasteId,
      },
      8000,
    );
    return {
      ok: result?.ok === true,
      strategy: 'clipboard',
      verified: typeof result?.verified === 'boolean' ? result.verified : null,
      missed: result?.missed === true,
    };
  }

  async startEditObservation(req: EditObservationRequest): Promise<void> {
    await this.request('startEditObservation', {
      pasteId: req.pasteId,
      expectedText: req.expectedText,
      windowMs: req.windowMs,
      pollMs: req.pollMs,
    });
  }

  async stopEditObservation(): Promise<void> {
    await this.request('stopEditObservation', {});
  }

  async flushEditObservation(): Promise<void> {
    await this.request('flushEditObservation', {});
  }

  async setHotkeys(bindings: HotkeyBinding[]): Promise<void> {
    await this.request('setHotkeys', { bindings });
  }

  async suppressSystemAudio(req: SystemAudioSuppressRequest = {}): Promise<void> {
    await this.request('suppressSystemAudio', {
      excludeApps: req.excludeApps ?? [],
      excludePids: req.excludePids ?? [],
    });
  }

  async restoreSystemAudio(): Promise<void> {
    await this.request('restoreSystemAudio', {});
  }

  async cleanText(req: CleanTextRequest): Promise<CleanTextResult> {
    const res = await this.request<Partial<CleanTextResult>>(
      'cleanText',
      {
        text: req.text,
        modelDir: req.modelDir,
        removeFillers: req.removeFillers ?? true,
        punctuate: req.punctuate ?? true,
      },
      6000,
    );
    return {
      text: typeof res?.text === 'string' ? res.text : req.text,
      applied: res?.applied === true,
      deletedWords: typeof res?.deletedWords === 'number' ? res.deletedWords : 0,
      inferenceMs: typeof res?.inferenceMs === 'number' ? res.inferenceMs : 0,
      reason: res?.reason ?? null,
    };
  }

  warmCleanup(modelDir: string): Promise<void> {
    const pending = this.cleanupWarms.get(modelDir);
    if (pending) return pending;
    const warm = this.request('warmCleanup', { modelDir }, 15_000)
      .then(() => undefined)
      .finally(() => {
        this.cleanupWarms.delete(modelDir);
      });
    this.cleanupWarms.set(modelDir, warm);
    return warm;
  }

  async unloadCleanup(): Promise<void> {
    await this.request('unloadCleanup', {});
  }

  onHotkey(cb: (event: HelperHotkeyEvent) => void): () => void {
    this.hotkeySubs.add(cb);
    return () => this.hotkeySubs.delete(cb);
  }

  onEditedText(cb: (event: UpdateEditedTextEvent) => void): () => void {
    this.editedTextSubs.add(cb);
    return () => this.editedTextSubs.delete(cb);
  }

  onStatus(cb: (status: HelperStatus) => void): () => void {
    this.statusSubs.add(cb);
    return () => this.statusSubs.delete(cb);
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    try {
      if (this.child && this.child.exitCode === null) {
        await this.request('shutdown', {}, 1000).catch(() => undefined);
        this.child.kill();
      }
    } catch {
      /* ignore */
    }
    this.failPending('helper disposed');
    this.cleanupChild();
    this.readyInfo = null;
    this.hotkeySubs.clear();
    this.editedTextSubs.clear();
    this.statusSubs.clear();
    this.available = false;
  }

  private setStatus(available: boolean, reason?: string): void {
    this.available = available;
    this.statusReason = reason ?? null;
    const status: HelperStatus = { available, reason };
    for (const sub of this.statusSubs) sub(status);
  }
}
