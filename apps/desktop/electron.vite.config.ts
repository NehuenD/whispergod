import { resolve } from 'node:path';
import { defineConfig, externalizeDepsPlugin } from 'electron-vite';
import react from '@vitejs/plugin-react';

const workspacePackages = [
  '@whispergod/core',
  '@whispergod/prompt',
  '@whispergod/providers',
  '@whispergod/helper-protocol',
];

export default defineConfig({
  main: {
    // Externalize node_modules, but bundle our own workspace packages (they ship
    // TypeScript source, not compiled JS).
    plugins: [externalizeDepsPlugin({ exclude: workspacePackages })],
    build: {
      rollupOptions: {
        input: { index: resolve(__dirname, 'src/main/index.ts') },
        external: ['node:sqlite'],
      },
    },
    resolve: {
      alias: {
        '@whispergod/core': resolve(__dirname, '../../packages/core/src/index.ts'),
        '@whispergod/prompt': resolve(__dirname, '../../packages/prompt/src/index.ts'),
        '@whispergod/providers': resolve(__dirname, '../../packages/providers/src/index.ts'),
        '@whispergod/helper-protocol': resolve(__dirname, '../../packages/helper-protocol/src/index.ts'),
      },
    },
  },
  preload: {
    plugins: [externalizeDepsPlugin({ exclude: workspacePackages })],
    build: {
      rollupOptions: { input: { index: resolve(__dirname, 'src/preload/index.ts') } },
    },
  },
  renderer: {
    plugins: [react()],
    build: {
      rollupOptions: {
        input: {
          hub: resolve(__dirname, 'src/renderer/hub/index.html'),
          status: resolve(__dirname, 'src/renderer/status/index.html'),
          recorder: resolve(__dirname, 'src/renderer/recorder/index.html'),
          meeting: resolve(__dirname, 'src/renderer/meeting/index.html'),
          overlay: resolve(__dirname, 'src/renderer/overlay/index.html'),
          contextMenu: resolve(__dirname, 'src/renderer/contextMenu/index.html'),
          feature_tour: resolve(__dirname, 'src/renderer/feature_tour/index.html'),
          accessibility_drop: resolve(__dirname, 'src/renderer/accessibility_drop/index.html'),
          scratchpad: resolve(__dirname, 'src/renderer/scratchpad/index.html'),
          lens: resolve(__dirname, 'src/renderer/lens/index.html'),
        },
      },
    },
    resolve: {
      alias: {
        '@whispergod/ui/tokens.css': resolve(__dirname, '../../packages/ui/src/tokens.css'),
        '@whispergod/ui/components.css': resolve(__dirname, '../../packages/ui/src/components.css'),
        '@whispergod/ui/surfaces.css': resolve(__dirname, '../../packages/ui/src/surfaces.css'),
        '@whispergod/core': resolve(__dirname, '../../packages/core/src/index.ts'),
        '@whispergod/ui': resolve(__dirname, '../../packages/ui/src/index.ts'),
      },
    },
  },
});
