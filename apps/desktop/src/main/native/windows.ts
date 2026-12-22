import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { clipboard } from 'electron';
import type { FocusInfo } from '@whispergod/helper-protocol';

/**
 * In-process Windows fallback for the OS interactions that will eventually live
 * in the native helper. It is intentionally small: paste + foreground-app
 * lookup only. Selection/AX reads come from the helper later.
 */

const isWindows = process.platform === 'win32';

const WORKER_PRELUDE = `
$ErrorActionPreference = 'SilentlyContinue'
$sig = @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public class WGWin {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
}
'@
Add-Type -TypeDefinition $sig | Out-Null
Add-Type -AssemblyName System.Windows.Forms
$wgSb = New-Object System.Text.StringBuilder 1024
`;

const FOCUS_COMMAND = `
$wgSb.Clear() | Out-Null
$h = [WGWin]::GetForegroundWindow()
[void][WGWin]::GetWindowText($h, $wgSb, 1024)
$procId = 0
[void][WGWin]::GetWindowThreadProcessId($h, [ref]$procId)
$p = Get-Process -Id $procId
[pscustomobject]@{
  title = $wgSb.ToString()
  pid = $procId
  process = $p.ProcessName
  path = $p.Path
} | ConvertTo-Json -Compress
`;

class PowerShellWorker {
  private child: ChildProcessWithoutNullStreams | null = null;
  private initialized = false;
  private stdoutBuf = '';
  private stderrBuf = '';
  private activeJob: { marker: string; timer: NodeJS.Timeout; resolve: (s: string) => void; reject: (e: Error) => void } | null = null;
  private queue: Promise<void> = Promise.resolve();
  private seq = 0;

  run(script: string, timeoutMs = 5000): Promise<string> {
    const task = this.queue.then(() => this.execOne({ script, timeoutMs }));
    this.queue = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  private execOne(opts: { script: string; timeoutMs: number }): Promise<string> {
    return new Promise((resolve, reject) => {
      const child = this.ensureChild();
      if (!child) {
        reject(new Error('Failed to start PowerShell worker'));
        return;
      }
      const id = ++this.seq;
      const marker = `__WG_DONE_${id}__`;
      const timer = setTimeout(() => {
        const job = this.activeJob;
        this.activeJob = null;
        this.resetChild();
        job?.reject(new Error('PowerShell timed out'));
      }, opts.timeoutMs);
      this.activeJob = { marker, timer, resolve, reject };
      this.stdoutBuf = '';
      this.stderrBuf = '';

      const prelude = this.initialized ? '' : `${WORKER_PRELUDE}\n`;
      this.initialized = true;
      const payload = `${prelude}try {\n${opts.script}\n} finally {\n[Console]::Out.WriteLine('${marker}')\n}\n`;
      try {
        child.stdin.write(payload);
      } catch (err) {
        this.activeJob = null;
        clearTimeout(timer);
        this.resetChild();
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private ensureChild(): ChildProcessWithoutNullStreams | null {
    if (this.child && !this.child.killed && this.child.exitCode === null) {
      return this.child;
    }
    this.resetChild();
    try {
      const child = spawn(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', '-'],
        { windowsHide: true },
      );
      this.child = child;
      this.initialized = false;
      child.stdout.on('data', (chunk: Buffer) => {
        if (this.child !== child || !this.activeJob) return;
        this.stdoutBuf += chunk.toString('utf8');
        const idx = this.stdoutBuf.indexOf(this.activeJob.marker);
        if (idx !== -1) {
          const out = this.stdoutBuf.slice(0, idx);
          this.stdoutBuf = '';
          this.stderrBuf = '';
          const job = this.activeJob;
          this.activeJob = null;
          clearTimeout(job.timer);
          job.resolve(out);
        }
      });
      child.stderr.on('data', (chunk: Buffer) => {
        if (this.child !== child || !this.activeJob) return;
        this.stderrBuf = (this.stderrBuf + chunk.toString('utf8')).slice(-2000);
      });
      child.on('error', (err) => {
        if (this.child !== child) return;
        const job = this.activeJob;
        this.activeJob = null;
        if (job) clearTimeout(job.timer);
        this.resetChild();
        job?.reject(err);
      });
      child.on('close', (code) => {
        if (this.child !== child) return;
        const job = this.activeJob;
        this.activeJob = null;
        if (job) clearTimeout(job.timer);
        const errTail = this.stderrBuf;
        this.resetChild();
        job?.reject(new Error(`PowerShell exited ${code}: ${errTail}`));
      });
      return child;
    } catch {
      this.resetChild();
      return null;
    }
  }

  private resetChild(): void {
    const child = this.child;
    this.child = null;
    this.initialized = false;
    this.stdoutBuf = '';
    this.stderrBuf = '';
    if (child) {
      child.stdout.removeAllListeners();
      child.stderr.removeAllListeners();
      child.removeAllListeners();
      try {
        if (!child.killed && child.exitCode === null) child.kill();
      } catch {
        /* ignore */
      }
    }
  }

  dispose(): void {
    const job = this.activeJob;
    this.activeJob = null;
    if (job) {
      clearTimeout(job.timer);
      job.reject(new Error('PowerShell worker disposed'));
    }
    this.resetChild();
  }
}

let psWorker: PowerShellWorker | null = null;

function runPowerShell(script: string, timeoutMs = 5000): Promise<string> {
  if (!psWorker) psWorker = new PowerShellWorker();
  return psWorker.run(script, timeoutMs);
}

/** Terminate the shared fallback PowerShell worker, if one was spawned. */
export function disposePowerShellWorker(): void {
  if (psWorker) {
    psWorker.dispose();
    psWorker = null;
  }
}

/**
 * Best-effort foreground app + window title.
 *
 * The URL is always null here: the fallback reads the foreground window with
 * the Win32 API and has no way of asking a browser for its address bar. Only
 * the native helper can report a URL.
 */
export async function getFocusInfo(): Promise<FocusInfo> {
  if (!isWindows) {
    return { appName: 'unknown', identifier: null, windowTitle: null, url: null };
  }
  try {
    const out = await runPowerShell(FOCUS_COMMAND);
    const parsed = JSON.parse(out.trim()) as { title?: string; process?: string; path?: string };
    return {
      appName: parsed.process ?? 'unknown',
      identifier: parsed.path ?? null,
      windowTitle: parsed.title ?? null,
      url: null,
    };
  } catch {
    return { appName: 'unknown', identifier: null, windowTitle: null, url: null };
  }
}

/** Send a literal shortcut string via SendKeys (e.g. "^v" = Ctrl+V). */
export async function pressKeys(keys: string): Promise<void> {
  if (!isWindows) throw new Error('pressKeys is only implemented on Windows');
  // Escape for a PowerShell single-quoted literal: a single quote is doubled.
  const literal = keys.replace(/'/g, "''");
  await runPowerShell(`[System.Windows.Forms.SendKeys]::SendWait('${literal}')`);
}

export interface WindowsPasteOptions {
  restoreClipboard?: boolean;
  /** ms to wait after pasting before restoring the clipboard (default 250). */
  restoreDelayMs?: number;
}

interface ClipboardFormat {
  format: string;
  buffer: Buffer;
}

const MAX_CLIPBOARD_FORMAT_BYTES = 4 * 1024 * 1024;
const MAX_CLIPBOARD_TOTAL_BYTES = 8 * 1024 * 1024;
const SKIPPED_HEAVY_FORMATS = new Set([
  'bitmap',
  'image/bmp',
  'deviceindependentbitmap',
  'dib',
  'cf_dib',
  'cf_dibv5',
  'enhancedmetafile',
  'metafilepict',
  'tiff',
  'image/tiff',
]);

/** Snapshot clipboard formats within bounded size limits so huge bitmaps/blobs never spike RSS. */
function snapshotClipboard(): ClipboardFormat[] {
  const snapshot: ClipboardFormat[] = [];
  let totalBytes = 0;
  for (const format of clipboard.availableFormats()) {
    if (totalBytes >= MAX_CLIPBOARD_TOTAL_BYTES) break;
    if (SKIPPED_HEAVY_FORMATS.has(format.toLowerCase())) continue;
    try {
      const buffer = clipboard.readBuffer(format);
      if (buffer.byteLength > MAX_CLIPBOARD_FORMAT_BYTES) continue;
      if (totalBytes + buffer.byteLength > MAX_CLIPBOARD_TOTAL_BYTES) continue;
      snapshot.push({ format, buffer });
      totalBytes += buffer.byteLength;
    } catch {
      // Some formats (e.g. owner-rendered) cannot be read; skip them.
    }
  }
  return snapshot;
}

/** Restore a snapshot, writing each format back and skipping the unreadable. */
function restoreClipboard(snapshot: ClipboardFormat[]): void {
  try {
    clipboard.clear();
  } catch {
    /* ignore */
  }
  for (const { format, buffer } of snapshot) {
    try {
      clipboard.writeBuffer(format, buffer);
    } catch {
      // Some formats cannot be written back; skip them.
    }
  }
}

/**
 * Paste text into the focused app by writing the clipboard and synthesizing
 * Ctrl+V. All previous clipboard formats are restored afterwards unless
 * disabled. NOTE: definitive paste verification needs the native helper; this
 * delay is only a heuristic for the in-process fallback.
 */
export async function pasteTextViaClipboard(text: string, opts: WindowsPasteOptions = {}): Promise<void> {
  const restore = opts.restoreClipboard !== false;
  const snapshot = restore ? snapshotClipboard() : [];
  try {
    clipboard.writeText(text);
    await pressKeys('^v');
  } finally {
    if (restore) {
      // Give the target app a moment to read the clipboard before restoring.
      await new Promise((r) => setTimeout(r, opts.restoreDelayMs ?? 250));
      restoreClipboard(snapshot);
    }
  }
}

/** Copy the current selection and return it (used by polish/command mode). */
export async function getSelectedTextViaCopy(): Promise<string> {
  const snapshot = snapshotClipboard();
  try {
    clipboard.writeText('');
    await pressKeys('^c');
    await new Promise((r) => setTimeout(r, 120));
    return clipboard.readText();
  } finally {
    restoreClipboard(snapshot);
  }
}
