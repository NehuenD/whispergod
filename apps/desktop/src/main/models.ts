import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  createWriteStream,
} from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { app } from 'electron';
import {
  CLEANUP_MODELS,
  SPEECH_CPP_RELEASES_LIST_API,
  WHISPER_CPP_RELEASES_LIST_API,
  asrModelUrl,
  cleanupModelFileUrl,
  findAsrModel,
  findAsrModelByFile,
  findCleanupModel,
  isModelMagicForEngine,
  modelEngine,
  recommendedModelIdFor,
  speechRuntimeAssetPattern,
  speechServerBinaryName,
  whisperRuntimeAssetNames,
  whisperServerBinaryName,
  type AsrEngineId,
  type CleanupModel,
  type WhisperRuntimeVariant,
} from '@whispergod/core';
import type { DownloadedModel, ModelProgress, RuntimeStatus, SpeechRuntimeStatus } from '../shared/ipc.js';

/** How long a GPU probe result is reused before it is taken again. */
const GPU_CACHE_MS = 30_000;

/** The last GPU probe and when it was taken. */
let gpuCache: { at: number; value: { nvidia: boolean; name: string | null } } | null = null;

/** The probe that is in flight, so it is not started twice. */
let gpuProbe: Promise<{ nvidia: boolean; name: string | null }> | null = null;

/**
 * Detect a usable NVIDIA GPU via nvidia-smi (best effort, no shell).
 *
 * The probe runs in the background and its answer is cached: `nvidia-smi` on a
 * machine with a stale driver can hang for seconds, and the settings screen
 * asks for the status on every mount and after every download. Running it
 * synchronously blocked the whole main process for that time.
 */
function detectNvidiaGpu(): Promise<{ nvidia: boolean; name: string | null }> {
  const cached = gpuCache;
  if (cached && Date.now() - cached.at < GPU_CACHE_MS) return Promise.resolve(cached.value);
  if (gpuProbe) return gpuProbe;
  gpuProbe = new Promise<{ nvidia: boolean; name: string | null }>((resolve) => {
    let settled = false;
    const finish = (value: { nvidia: boolean; name: string | null }): void => {
      if (settled) return;
      settled = true;
      gpuCache = { at: Date.now(), value };
      gpuProbe = null;
      resolve(value);
    };
    try {
      const child = spawn('nvidia-smi', ['--query-gpu=name', '--format=csv,noheader'], {
        windowsHide: true,
      });
      let out = '';
      child.stdout?.on('data', (chunk) => {
        out += String(chunk);
      });
      // A wedged nvidia-smi must not hold the answer forever.
      const timer = setTimeout(() => {
        try {
          child.kill();
        } catch {
          /* ignore */
        }
        finish({ nvidia: false, name: null });
      }, 4000);
      timer.unref?.();
      child.on('error', () => {
        clearTimeout(timer);
        finish({ nvidia: false, name: null });
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (code !== 0 || !out) {
          finish({ nvidia: false, name: null });
          return;
        }
        const name = out.split(/\r?\n/).map((s) => s.trim()).find(Boolean) ?? null;
        finish(name ? { nvidia: true, name } : { nvidia: false, name: null });
      });
    } catch {
      finish({ nvidia: false, name: null });
    }
  });
  return gpuProbe;
}

/** Read the first four bytes of a file, or null when it cannot be read. */
function modelMagic(path: string): Uint8Array | null {
  try {
    const fd = openSync(path, 'r');
    try {
      const buf = Buffer.alloc(4);
      const n = readSync(fd, buf, 0, 4, 0);
      return n === 4 ? new Uint8Array(buf) : null;
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

/**
 * Whether a file is a model the given local runtime can load.
 *
 * whisper.cpp reads the legacy GGML container and GGUF; speech.cpp reads GGUF
 * alone. A file that is not a model is refused with a clear message, instead of
 * being handed to the server, which fails with something far less useful.
 */
export function isModelFileForEngine(path: string, engine: AsrEngineId): boolean {
  const magic = modelMagic(path);
  return magic != null && isModelMagicForEngine(engine, magic);
}

function ensureDir(dir: string): void {
  mkdirSync(dir, { recursive: true });
}

/**
 * Hash a file in fixed-size chunks.
 *
 * `readFileSync` materialises the whole file as one Buffer; the cleanup model
 * is ~157 MiB, so hashing it spiked memory by that much right when the download
 * completed. A 256 KiB window keeps the extra peak at ~256 KiB and produces the
 * same digest.
 */
function sha256File(path: string): string {
  const hash = createHash('sha256');
  const fd = openSync(path, 'r');
  const buffer = Buffer.allocUnsafe(256 * 1024);
  try {
    for (;;) {
      const read = readSync(fd, buffer, 0, buffer.length, null);
      if (read <= 0) break;
      hash.update(buffer.subarray(0, read));
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest('hex');
}

/**
 * Owns the on-disk model store and both managed local runtimes.
 *
 * Everything lives under the app's userData dir: model files in `models/`,
 * `runtime/whisper/` for the downloaded whisper-server, and `runtime/speech/`
 * for speech.cpp's `speech` binary. Downloads stream to a `.part` file and are
 * only promoted after the model magic validates.
 */
export class ModelManager {
  readonly modelsDir: string;
  private readonly runtimeRoot: string;
  private readonly speechRuntimeRoot: string;
  private readonly active = new Map<string, AbortController>();
  private runtimeInstalling = false;
  private speechRuntimeInstalling = false;

  constructor(
    private readonly emit: (progress: ModelProgress) => void,
    /** A user-configured whisper-server path, if any. */
    private readonly configuredBinary: () => string,
    /** A user-configured speech.cpp binary path, if any. */
    private readonly configuredSpeechBinary: () => string,
  ) {
    const base = app.getPath('userData');
    this.modelsDir = join(base, 'models');
    this.runtimeRoot = join(base, 'runtime', 'whisper');
    this.speechRuntimeRoot = join(base, 'runtime', 'speech');
    ensureDir(this.modelsDir);
    ensureDir(this.runtimeRoot);
    ensureDir(this.speechRuntimeRoot);
  }

  pathFor(id: string): string {
    const cleanup = findCleanupModel(id);
    if (cleanup) return this.cleanupDir(cleanup.id);
    const model = findAsrModel(id);
    // Unknown ids are never interpolated verbatim: a renderer-supplied id such
    // as "../../foo" would otherwise escape modelsDir and let remove() delete an
    // arbitrary .bin file. Fall back to a sanitized single-segment name and
    // assert containment as defense in depth.
    const file = model?.file ?? `ggml-${safeId(id)}.bin`;
    const path = join(this.modelsDir, file);
    if (!isInside(this.modelsDir, path)) throw new Error(`Invalid model id: ${id}`);
    return path;
  }

  /** Directory for a cleanup model (e.g. `yapp-tidy`). */
  cleanupDir(id: string): string {
    const cleanRoot = join(this.modelsDir, 'cleanup');
    const dir = join(cleanRoot, safeId(id));
    if (!isInside(cleanRoot, dir)) throw new Error(`Invalid cleanup model id: ${id}`);
    return dir;
  }

  /** Returns the on-disk directory for a downloaded cleanup model, or null if incomplete. */
  cleanupModelDir(id: string): string | null {
    const model = findCleanupModel(id);
    if (!model) return null;
    return this.cleanupFilesSize(model) > 0 ? this.cleanupDir(model.id) : null;
  }

  private cleanupFilesSize(model: CleanupModel): number {
    const dir = this.cleanupDir(model.id);
    let total = 0;
    for (const file of model.files) {
      const p = join(dir, file.name);
      try {
        const st = statSync(p);
        if (!st.isFile() || st.size <= 0) return 0;
        total += st.size;
      } catch {
        return 0;
      }
    }
    return total;
  }

  /** Downloaded models that validate as a container one of the runtimes loads. */
  list(): DownloadedModel[] {
    const out = this.scan();
    for (const cm of CLEANUP_MODELS) {
      const sizeBytes = this.cleanupFilesSize(cm);
      if (sizeBytes > 0) out.push({ id: cm.id, path: this.cleanupDir(cm.id), sizeBytes });
    }
    return out;
  }

  private scan(): DownloadedModel[] {
    let names: string[] = [];
    try {
      names = readdirSync(this.modelsDir);
    } catch {
      return [];
    }
    const out: DownloadedModel[] = [];
    for (const file of names) {
      // Both family extensions are listed: whisper.cpp models are .bin (and
      // .gguf), speech.cpp models are .gguf.
      if (!file.endsWith('.bin') && !file.endsWith('.gguf')) continue;
      const path = join(this.modelsDir, file);
      const magic = modelMagic(path);
      if (magic == null) continue;
      // A file is listed when either runtime could load it; the catalog names
      // the engine for the models the app downloaded.
      if (!isModelMagicForEngine('whisper-cpp', magic) && !isModelMagicForEngine('speech-cpp', magic)) continue;
      let sizeBytes = 0;
      try {
        sizeBytes = statSync(path).size;
      } catch {
        continue;
      }
      const model = findAsrModelByFile(file);
      out.push({ id: model?.id ?? file.replace(/^ggml-/, '').replace(/\.(bin|gguf)$/i, ''), path, sizeBytes });
    }
    return out;
  }

  isDownloaded(id: string): boolean {
    const cleanup = findCleanupModel(id);
    if (cleanup) return this.cleanupFilesSize(cleanup) > 0;
    const model = findAsrModel(id);
    const engine = model ? modelEngine(model) : 'whisper-cpp';
    return isModelFileForEngine(this.pathFor(id), engine);
  }

  async download(id: string): Promise<DownloadedModel> {
    const cleanup = findCleanupModel(id);
    if (cleanup) return this.downloadCleanup(cleanup);
    const model = findAsrModel(id);
    if (!model) throw new Error(`Unknown model: ${id}`);
    const engine = modelEngine(model);
    const dest = this.pathFor(id);
    if (isModelFileForEngine(dest, engine)) return { id, path: dest, sizeBytes: statSync(dest).size };
    if (this.active.has(id)) throw new Error('This model is already downloading.');

    const controller = new AbortController();
    this.active.set(id, controller);
    const part = `${dest}.part`;
    try {
      await downloadToFile(asrModelUrl(model), part, (received, total) => {
        this.emit({ id, phase: 'downloading', receivedBytes: received, totalBytes: total });
      }, controller.signal);
      if (!isModelFileForEngine(part, engine)) {
        throw new Error(
          engine === 'speech-cpp'
            ? 'Downloaded file is not a speech.cpp GGUF model.'
            : 'Downloaded file is not a valid whisper.cpp model.',
        );
      }
      renameSync(part, dest);
      const sizeBytes = statSync(dest).size;
      this.emit({ id, phase: 'done', receivedBytes: sizeBytes, totalBytes: sizeBytes });
      return { id, path: dest, sizeBytes };
    } catch (err) {
      safeRm(part);
      if (controller.signal.aborted) {
        this.emit({ id, phase: 'cancelled' });
        throw new Error('Download cancelled.');
      }
      this.emit({ id, phase: 'error', message: (err as Error).message });
      throw err;
    } finally {
      this.active.delete(id);
    }
  }

  private async downloadCleanup(model: CleanupModel): Promise<DownloadedModel> {
    const dir = this.cleanupDir(model.id);
    const existingSize = this.cleanupFilesSize(model);
    if (existingSize > 0) return { id: model.id, path: dir, sizeBytes: existingSize };
    if (this.active.has(model.id)) throw new Error('This model is already downloading.');

    ensureDir(dir);
    const controller = new AbortController();
    this.active.set(model.id, controller);
    const totalExpected = model.files.reduce((sum, f) => sum + (f.size ?? 0), 0);
    const partPaths: Array<{ part: string; dest: string }> = [];

    try {
      let completedBytes = 0;
      for (const file of model.files) {
        const dest = join(dir, file.name);
        const part = `${dest}.part`;
        partPaths.push({ part, dest });
        const fileExpected = file.size ?? 0;
        await downloadToFile(
          cleanupModelFileUrl(model, file.name),
          part,
          (received, reportedTotal) => {
            const total = totalExpected > 0 ? totalExpected : completedBytes + reportedTotal;
            this.emit({
              id: model.id,
              phase: 'downloading',
              receivedBytes: completedBytes + received,
              totalBytes: total,
            });
          },
          controller.signal,
        );
        if (file.sha256 && sha256File(part) !== file.sha256.toLowerCase()) {
          throw new Error(`Checksum mismatch on downloaded ${file.name}.`);
        }
        completedBytes += fileExpected || statSync(part).size;
      }
      for (const { part, dest } of partPaths) renameSync(part, dest);
      const sizeBytes = this.cleanupFilesSize(model);
      this.emit({ id: model.id, phase: 'done', receivedBytes: sizeBytes, totalBytes: sizeBytes });
      return { id: model.id, path: dir, sizeBytes };
    } catch (err) {
      for (const { part } of partPaths) safeRm(part);
      if (controller.signal.aborted) {
        this.emit({ id: model.id, phase: 'cancelled' });
        throw new Error('Download cancelled.');
      }
      this.emit({ id: model.id, phase: 'error', message: (err as Error).message });
      throw err;
    } finally {
      this.active.delete(model.id);
    }
  }

  cancel(id: string): void {
    this.active.get(id)?.abort();
  }

  /** Abort every in-flight download (called on app quit). */
  dispose(): void {
    for (const controller of this.active.values()) controller.abort();
    this.active.clear();
  }

  remove(id: string): void {
    this.cancel(id);
    const cleanup = findCleanupModel(id);
    if (cleanup) {
      try {
        rmSync(this.cleanupDir(cleanup.id), { recursive: true, force: true });
      } catch {
        /* ignore */
      }
      return;
    }
    safeRm(this.pathFor(id));
    safeRm(`${this.pathFor(id)}.part`);
  }

  // --- runtime -------------------------------------------------------------

  /** Where the managed whisper-server lives once installed, if it exists. */
  managedBinary(): string | null {
    const path = this.findBinary(this.runtimeRoot);
    return path;
  }

  runtimeStatus(): Promise<RuntimeStatus> {
    return detectNvidiaGpu().then((gpu) => {
      const configured = this.configuredBinary().trim();
      if (configured && existsSync(configured)) {
        return { installed: true, path: configured, source: 'configured', variant: this.variantOf(configured), gpu };
      }
      const managed = this.managedBinary();
      if (managed) {
        return { installed: true, path: managed, source: 'managed', variant: this.variantOf(managed), gpu };
      }
      const onPath = which(whisperServerBinaryName(process.platform));
      if (onPath) {
        return { installed: true, path: onPath, source: 'path', variant: 'custom', gpu };
      }
      return { installed: false, path: null, source: 'none', variant: 'custom', gpu };
    });
  }

  /**
   * The whisper-server to actually run: the configured one, the managed one,
   * or one found on PATH.
   *
   * The runtime card reported "Installed" for the managed runtime and for a
   * server on PATH, but the ASR provider was built from the settings alone,
   * so it refused to start with "Local whisper.cpp is not configured". The
   * settings stay the explicit override; this is what is used when they say
   * nothing.
   */
  resolveBinary(): string | null {
    const configured = this.configuredBinary().trim();
    if (configured && existsSync(configured)) return configured;
    const managed = this.managedBinary();
    if (managed) return managed;
    return which(whisperServerBinaryName(process.platform));
  }

  /**
   * The model to use when the settings name none: the recommended model of the
   * engine when it is on disk, otherwise the first model of that engine.
   */
  defaultModelPath(engine: AsrEngineId = 'whisper-cpp'): string | null {
    const models = this.scan().filter((m) => {
      const model = findAsrModel(m.id);
      // A file no catalog row names predates the second engine: it can only be a
      // whisper model.
      return model ? modelEngine(model) === engine : engine === 'whisper-cpp';
    });
    if (models.length === 0) return null;
    const recommended = models.find((m) => m.id === recommendedModelIdFor(engine));
    return (recommended ?? models[0]!).path;
  }

  /**
   * Which managed build a binary belongs to.
   *
   * The managed runtime keeps each variant in its own directory, so the
   * directory names the build. A binary the user pointed at themselves cannot
   * be classified, and is reported as custom rather than guessed at.
   */
  private variantOf(binaryPath: string): 'cpu' | 'cuda' | 'custom' {
    const normalized = binaryPath.replace(/\\/g, '/').toLowerCase();
    if (normalized.includes('/cuda/')) return 'cuda';
    if (normalized.includes('/cpu/')) return 'cpu';
    return 'custom';
  }

  async installRuntime(variant: WhisperRuntimeVariant = 'cpu'): Promise<string> {
    if (this.runtimeInstalling) throw new Error('The runtime is already installing.');
    const assets = whisperRuntimeAssetNames(process.platform, variant);
    if (assets.length === 0) throw new Error(`Automatic runtime install is not supported on ${process.platform}.`);
    const dest = join(this.runtimeRoot, variant);
    ensureDir(dest);
    // Skip the (large) download when this variant is already present. The CPU
    // variant also accepts a legacy install extracted straight into runtimeRoot.
    const existing =
      this.findBinary(dest) ?? (variant === 'cpu' ? this.findBinary(join(this.runtimeRoot, 'Release')) : null);
    if (existing) return existing;
    this.runtimeInstalling = true;
    const zip = join(this.runtimeRoot, `${variant}.zip`);
    try {
      this.emit({ id: 'runtime', phase: 'installing-runtime', message: variant });
      const url = await resolveReleaseAsset(assets);
      await downloadToFile(url, zip, (received, total) => {
        this.emit({ id: 'runtime', phase: 'installing-runtime', receivedBytes: received, totalBytes: total });
      });
      this.emit({ id: 'runtime', phase: 'extracting' });
      await extractZip(zip, dest);
      safeRm(zip);
      const binary = this.findBinary(dest);
      if (!binary) throw new Error('The downloaded runtime did not contain whisper-server.');
      this.emit({ id: 'runtime', phase: 'runtime-done', message: binary });
      return binary;
    } catch (err) {
      safeRm(zip);
      this.emit({ id: 'runtime', phase: 'error', message: (err as Error).message });
      throw err;
    } finally {
      this.runtimeInstalling = false;
    }
  }

  // --- speech.cpp runtime --------------------------------------------------

  /** Where the managed speech.cpp binary lives once installed, if it exists. */
  managedSpeechBinary(): string | null {
    return this.findBinary(this.speechRuntimeRoot, speechServerBinaryName(process.platform));
  }

  /** Whether the speech.cpp runtime is usable, and where it came from. */
  speechRuntimeStatus(): SpeechRuntimeStatus {
    const configured = this.configuredSpeechBinary().trim();
    if (configured && existsSync(configured)) {
      return { installed: true, path: configured, source: 'configured' };
    }
    const managed = this.managedSpeechBinary();
    if (managed) return { installed: true, path: managed, source: 'managed' };
    const onPath = which(speechServerBinaryName(process.platform));
    if (onPath) return { installed: true, path: onPath, source: 'path' };
    return { installed: false, path: null, source: 'none' };
  }

  /**
   * The speech binary to actually run: the configured one, the managed one, or
   * one found on PATH. The settings stay the explicit override.
   */
  resolveSpeechBinary(): string | null {
    const status = this.speechRuntimeStatus();
    return status.installed ? status.path : null;
  }

  /**
   * Install the managed speech.cpp build.
   *
   * Upstream publishes a single Windows x64 archive that renders through
   * Vulkan, which current GPU drivers install; there is no CPU build to choose.
   */
  async installSpeechRuntime(): Promise<string> {
    if (this.speechRuntimeInstalling) throw new Error('The speech.cpp runtime is already installing.');
    const pattern = speechRuntimeAssetPattern(process.platform);
    if (!pattern) throw new Error(`Automatic speech.cpp install is not supported on ${process.platform}.`);
    const dest = join(this.speechRuntimeRoot, 'vulkan');
    ensureDir(dest);
    const existing = this.findBinary(dest, speechServerBinaryName(process.platform));
    if (existing) return existing;
    this.speechRuntimeInstalling = true;
    const zip = join(this.speechRuntimeRoot, 'speech.zip');
    try {
      this.emit({ id: 'speech-runtime', phase: 'installing-runtime', message: 'speech.cpp' });
      const url = await resolveReleaseAssetByPattern(SPEECH_CPP_RELEASES_LIST_API, pattern);
      await downloadToFile(url, zip, (received, total) => {
        this.emit({ id: 'speech-runtime', phase: 'installing-runtime', receivedBytes: received, totalBytes: total });
      });
      this.emit({ id: 'speech-runtime', phase: 'extracting' });
      await extractZip(zip, dest);
      safeRm(zip);
      const binary = this.findBinary(dest, speechServerBinaryName(process.platform));
      if (!binary) throw new Error('The downloaded speech.cpp archive did not contain speech.exe.');
      this.emit({ id: 'speech-runtime', phase: 'runtime-done', message: binary });
      return binary;
    } catch (err) {
      safeRm(zip);
      this.emit({ id: 'speech-runtime', phase: 'error', message: (err as Error).message });
      throw err;
    } finally {
      this.speechRuntimeInstalling = false;
    }
  }

  private findBinary(dir: string, name = whisperServerBinaryName(process.platform)): string | null {
    const stack = [dir];
    let guard = 0;
    while (stack.length && guard++ < 500) {
      const current = stack.pop()!;
      let entries: string[] = [];
      try {
        entries = readdirSync(current);
      } catch {
        continue;
      }
      for (const entry of entries) {
        const full = join(current, entry);
        try {
          if (statSync(full).isDirectory()) stack.push(full);
          else if (entry.toLowerCase() === name.toLowerCase()) return full;
        } catch {
          /* ignore */
        }
      }
    }
    return null;
  }
}

/** A filesystem-safe single path segment for an unknown model id. */
function safeId(id: string): string {
  const cleaned = id.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '');
  return cleaned.slice(0, 120) || 'model';
}

/** True when `path` resolves inside `dir` (no `..` escape). */
function isInside(dir: string, path: string): boolean {
  const rel = relative(dir, path);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

function safeRm(path: string): void {
  try {
    rmSync(path, { force: true });
  } catch {
    /* ignore */
  }
}

interface ReleaseAsset {
  name?: string;
  browser_download_url?: string;
}
interface Release {
  tag_name?: string;
  draft?: boolean;
  prerelease?: boolean;
  assets?: ReleaseAsset[];
}

/**
 * Recent releases of a runtime, most preferred first.
 *
 * The newest stable releases often ship no build assets, and asset names drift
 * (`whisper-bin-x64.zip` vs `whisper-bin-win-cpu-x64.zip`), so versioned stable
 * releases are searched first, then other non-prereleases, then nightlies.
 */
async function fetchOrderedReleases(apiUrl: string, label: string): Promise<Release[]> {
  const res = await fetch(apiUrl, {
    headers: { accept: 'application/vnd.github+json', 'user-agent': 'whispergod' },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`Could not query ${label} releases (HTTP ${res.status}).`);
  const json = (await res.json()) as Release[];
  const releases = Array.isArray(json) ? json.filter((r) => !r.draft) : [];
  const stable = releases.filter((r) => !r.prerelease);
  const versioned = stable.filter((r) => /^v\d/.test(r.tag_name ?? ''));
  return [
    ...versioned,
    ...stable.filter((r) => !versioned.includes(r)),
    ...releases.filter((r) => r.prerelease),
  ];
}

/** Find a whisper.cpp release asset by name, most preferred release first. */
async function resolveReleaseAsset(assetNames: readonly string[]): Promise<string> {
  const ordered = await fetchOrderedReleases(WHISPER_CPP_RELEASES_LIST_API, 'whisper.cpp');
  for (const release of ordered) {
    for (const name of assetNames) {
      const asset = (release.assets ?? []).find((a) => a.name === name);
      if (asset?.browser_download_url) return asset.browser_download_url;
    }
  }
  throw new Error(`No whisper.cpp release provides ${assetNames.join(' or ')}.`);
}

/**
 * Find the newest release asset whose name matches `pattern`.
 *
 * speech.cpp names its archives `speech-<version>-<platform>-<arch>-<backend>.zip`,
 * so the version is matched rather than pinned: a new release needs no code
 * change here.
 */
async function resolveReleaseAssetByPattern(apiUrl: string, pattern: RegExp): Promise<string> {
  const ordered = await fetchOrderedReleases(apiUrl, 'speech.cpp');
  for (const release of ordered) {
    const asset = (release.assets ?? []).find((a) => typeof a.name === 'string' && pattern.test(a.name));
    if (asset?.browser_download_url) return asset.browser_download_url;
  }
  throw new Error(`No speech.cpp release provides an archive matching ${pattern}.`);
}

async function downloadToFile(
  url: string,
  dest: string,
  onProgress: (received: number, total: number) => void,
  signal?: AbortSignal,
): Promise<void> {
  const res = await fetch(url, { signal });
  if (!res.ok || !res.body) throw new Error(`Download failed (HTTP ${res.status}).`);
  const total = Number(res.headers.get('content-length') ?? 0);
  const out = createWriteStream(dest);
  const reader = res.body.getReader();
  let received = 0;
  let lastEmit = 0;
  // Without an 'error' listener, a write failure (disk full, EACCES) throws
  // from the EventEmitter and kills the main process; capture it and reject the
  // promise instead so the caller can clean up the .part file.
  let streamError: Error | null = null;
  const onError = (err: Error) => {
    streamError = err;
  };
  out.on('error', onError);
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        if (streamError) throw streamError;
        received += value.byteLength;
        const view = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
        if (!out.write(view)) {
          await new Promise<void>((resolve, reject) => {
            const onDrain = () => {
              cleanup();
              resolve();
            };
            const onFail = (err: Error) => {
              cleanup();
              reject(err);
            };
            const cleanup = () => {
              out.removeListener('drain', onDrain);
              out.removeListener('error', onFail);
            };
            out.on('drain', onDrain);
            out.on('error', onFail);
          });
        }
        const now = Date.now();
        if (now - lastEmit > 120) {
          lastEmit = now;
          onProgress(received, total);
        }
      }
    }
    await new Promise<void>((resolve, reject) => {
      const onErr = (err: Error) => {
        out.removeListener('error', onErr);
        reject(err);
      };
      out.once('error', onErr);
      out.end(() => {
        out.removeListener('error', onErr);
        resolve();
      });
    });
  } catch (err) {
    out.destroy();
    await reader.cancel().catch(() => {});
    throw err;
  } finally {
    out.removeListener('error', onError);
  }
  if (streamError) throw streamError;
  onProgress(received, total);
}

async function extractZip(zip: string, dest: string): Promise<void> {
  // Prefer bsdtar (ships with Windows 10+ and handles zip); fall back to PowerShell.
  const ok = await run('tar', ['-xf', zip, '-C', dest], 120_000);
  if (ok) return;
  const ps = await run(
    'powershell',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `Expand-Archive -LiteralPath '${zip.replace(/'/g, "''")}' -DestinationPath '${dest.replace(/'/g, "''")}' -Force`,
    ],
    120_000,
  );
  if (!ps) throw new Error('Could not extract the runtime archive (tar/PowerShell both failed).');
}

/** Run a helper process, killing it (and failing) if it exceeds `timeoutMs`. */
function run(cmd: string, args: string[], timeoutMs = 120_000): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    let child: ChildProcess | null = null;
    const finish = (value: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child?.removeAllListeners();
      resolve(value);
    };
    try {
      child = spawn(cmd, args, { stdio: 'ignore', windowsHide: true });
    } catch {
      resolve(false);
      return;
    }
    const timer = setTimeout(() => {
      try {
        if (child && !child.killed && child.exitCode == null) child.kill();
      } catch {
        /* ignore */
      }
      finish(false);
    }, timeoutMs);
    child.on('error', () => finish(false));
    child.on('exit', (code) => finish(code === 0));
  });
}

/** Minimal PATH lookup for a bare command name (Windows uses PATHEXT). */
function which(cmd: string): string | null {
  const path = process.env.PATH ?? '';
  const exts = (process.platform === 'win32' ? (process.env.PATHEXT ?? '.EXE').split(';') : [''])
    .map((e) => e.trim())
    .filter(Boolean);
  for (const dir of path.split(process.platform === 'win32' ? ';' : ':')) {
    if (!dir) continue;
    for (const ext of exts) {
      const full = join(dir, cmd.toLowerCase().endsWith(ext.toLowerCase()) ? cmd : cmd + ext);
      try {
        if (statSync(full).isFile()) return full;
      } catch {
        /* not a file */
      }
    }
  }
  return null;
}
