import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { KvStore } from '@whispergod/core';

/**
 * Tiny atomic JSON key/value store for settings.
 *
 * We avoid `electron-store` so the main process stays pure-ESM and dependency
 * free. Writes go to a temp file then rename, so a crash cannot corrupt config.
 */
export class JsonKvStore implements KvStore {
  private readonly path: string;
  private data: Record<string, unknown> = {};

  constructor(filePath: string) {
    this.path = filePath;
    mkdirSync(dirname(filePath), { recursive: true });
    if (!existsSync(filePath)) return;
    let raw: string;
    try {
      raw = readFileSync(filePath, 'utf8');
    } catch {
      return;
    }
    // Tolerate a UTF-8 BOM (some editors / PowerShell's Set-Content add one);
    // JSON.parse throws on it, which used to reset every setting to defaults.
    const text = raw.replace(/^\uFEFF/, '');
    try {
      const parsed = JSON.parse(text) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        this.data = parsed as Record<string, unknown>;
      } else {
        this.preserveCorrupt(text);
      }
    } catch {
      this.preserveCorrupt(text);
    }
  }

  /**
   * A config we cannot parse is preserved (never silently discarded) so a
   * malformed file cannot wipe the user's settings, and the path is logged.
   */
  private preserveCorrupt(text: string): void {
    try {
      const backup = `${this.path}.corrupt-${Date.now()}`;
      writeFileSync(backup, text, 'utf8');
      // eslint-disable-next-line no-console
      console.warn(`[store] ${this.path} could not be parsed; kept a copy at ${backup}`);
    } catch {
      /* best effort */
    }
  }

  get<T>(key: string, fallback: T): T {
    return key in this.data ? (this.data[key] as T) : fallback;
  }

  set<T>(key: string, value: T): void {
    this.data[key] = value;
    this.flush();
  }

  private flush(): void {
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.data, null, 2), 'utf8');
    renameSync(tmp, this.path);
  }

  static inUserData(userDataDir: string): JsonKvStore {
    return new JsonKvStore(join(userDataDir, 'config.json'));
  }
}
