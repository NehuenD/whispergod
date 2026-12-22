import { spawnSync } from 'node:child_process';

// Some shells (and agent harnesses) export ELECTRON_RUN_AS_NODE=1, which makes
// Electron start as plain Node and crash at boot ("requestSingleInstanceLock of
// undefined"). Drop it for every child we spawn.
delete process.env.ELECTRON_RUN_AS_NODE;

const mode = process.argv[2] ?? 'dev';
const isWindows = process.platform === 'win32';

/** Run an npm command, inheriting stdio, and exit on failure. */
function run(args, extraEnv = {}) {
  // .cmd shims need cmd.exe on Windows; using shell:true with an args array
  // triggers a Node deprecation warning, so invoke cmd.exe explicitly.
  const command = isWindows ? 'cmd.exe' : 'npm';
  const commandArgs = isWindows ? ['/d', '/s', '/c', 'npm', ...args] : args;
  const result = spawnSync(command, commandArgs, {
    stdio: 'inherit',
    env: { ...process.env, ...extraEnv },
  });
  if (result.error) {
    console.error(result.error.message);
    process.exit(1);
  }
  if (result.status !== 0) process.exit(result.status ?? 1);
}

run(['run', 'helper:build']);
if (mode === 'smoke') {
  run(['run', 'build']);
  run(['run', 'preview', '-w', '@whispergod/desktop'], { WHISPERGOD_SMOKE_EXIT_MS: '6000' });
} else {
  run(['run', 'dev', '-w', '@whispergod/desktop']);
}
