export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const LEVELS: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export interface Logger {
  debug(msg: string, meta?: unknown): void;
  info(msg: string, meta?: unknown): void;
  warn(msg: string, meta?: unknown): void;
  error(msg: string, meta?: unknown): void;
  child(scope: string): Logger;
}

  /**
   * Minimal structured logger.
   *
   * The sink is the console: there is no file sink, so the main process's logs
   * live only in the devtools output.
   */
export function createLogger(scope = 'app', minLevel: LogLevel = 'info'): Logger {
  const log = (level: LogLevel, msg: string, meta?: unknown) => {
    if (LEVELS[level] < LEVELS[minLevel]) return;
    const line = `[${new Date().toISOString()}] ${level.toUpperCase()} (${scope}) ${msg}`;
    if (meta === undefined) {
      // eslint-disable-next-line no-console
      console[level === 'debug' ? 'log' : level](line);
    } else {
      // eslint-disable-next-line no-console
      console[level === 'debug' ? 'log' : level](line, meta);
    }
  };
  return {
    debug: (m, meta) => log('debug', m, meta),
    info: (m, meta) => log('info', m, meta),
    warn: (m, meta) => log('warn', m, meta),
    error: (m, meta) => log('error', m, meta),
    child: (sub) => createLogger(`${scope}:${sub}`, minLevel),
  };
}
