#!/usr/bin/env node
import { runServer } from './server.js';
import { runBridgeClient } from './bridge-client.js';

function parseFlag(argv: string[], flag: string): string | null {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === flag) {
      const next = argv[i + 1];
      // A following flag (e.g. `--db --bridge-config x`) is not a value.
      return next && !next.startsWith('-') ? next : null;
    }
    if (arg && arg.startsWith(`${flag}=`)) {
      const value = arg.slice(flag.length + 1);
      return value || null;
    }
  }
  return null;
}

function parseDbPath(argv: string[]): string | null {
  return parseFlag(argv, '--db') ?? process.env.WHISPERGOD_DB ?? null;
}

const argv = process.argv.slice(2);

// Bridge mode: proxy to the running app's local agent bridge.
const bridgeConfig = parseFlag(argv, '--bridge-config');
if (bridgeConfig) {
  runBridgeClient(bridgeConfig);
} else {
  const dbPath = parseDbPath(argv);
  if (!dbPath) {
    process.stderr.write('whispergod-mcp: pass --db <path>, set WHISPERGOD_DB, or pass --bridge-config <path>\n');
    process.exit(1);
  }
  try {
    const { openStore } = await import('./store.js');
    const store = openStore(dbPath);
    // Release the SQLite handle (and WAL/-shm access) on a clean shutdown.
    const shutdown = (): void => {
      try {
        store.close();
      } catch {
        /* ignore */
      }
      process.exit(0);
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
    runServer(store);
  } catch (err) {
    process.stderr.write(`whispergod-mcp: failed to open database at ${dbPath}: ${(err as Error).message}\n`);
    process.exit(1);
  }
}

