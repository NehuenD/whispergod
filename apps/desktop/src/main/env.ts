import { existsSync, readFileSync } from 'node:fs';

/**
 * Load a local `.env` file so secrets (e.g. OPENROUTER_API_KEY) can stay out of
 * persisted settings and out of source.
 *
 * `process.loadEnvFile` does not overwrite variables already present in the
 * environment, so real environment values take precedence over the file. When
 * that API is unavailable (older Node), a minimal parser is used so a `.env`
 * is never silently ignored. The first existing candidate is loaded; its path
 * is returned, or null if none existed.
 */
export function loadDotEnv(candidates: readonly string[]): string | null {
  for (const file of candidates) {
    try {
      if (!existsSync(file)) continue;
      if (typeof process.loadEnvFile === 'function') {
        process.loadEnvFile(file);
      } else {
        loadEnvFileManual(file);
      }
      return file;
    } catch {
      // Unreadable or malformed file: try the next candidate.
    }
  }
  return null;
}

/**
 * Minimal `.env` parser used only when `process.loadEnvFile` is missing.
 * Existing `process.env` values win (matching the built-in's behavior).
 */
function loadEnvFileManual(file: string): void {
  const text = readFileSync(file, 'utf8');
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const withoutExport = line.startsWith('export ') ? line.slice(7).trim() : line;
    const eq = withoutExport.indexOf('=');
    if (eq <= 0) continue;
    const key = withoutExport.slice(0, eq).trim();
    if (!key || key in process.env) continue;
    let value = withoutExport.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    process.env[key] = value;
  }
}
