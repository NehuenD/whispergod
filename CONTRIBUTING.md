# Contributing to whispergod

Thank you for your interest in contributing to **whispergod**!

## Development Setup

### Prerequisites

- **Node.js >= 22.6** (Node 24 recommended)
- **.NET SDK 10** (for building `apps/helper` on Windows)
- **Windows 10/11 (x64)** for running the full desktop app and native helper

### Getting Started

```bash
git clone <your-fork-url>
cd whispergod
npm install
npm run helper:build
npm run dev
```

## Verification Before Opening a Pull Request

Please ensure the workspace passes typechecking, tests, and builds cleanly:

```bash
npm run typecheck
npm test
npx tsx --test apps/desktop/test/*.test.ts apps/desktop/test/*.test.tsx
npm run helper:build
npm run build:mcp
npm run build
```

## Code Conventions

- Keep changes scoped and focused; follow existing package boundaries:
  - `packages/core`: pure domain logic, state machines, settings, text/cleanup
    utilities (no Electron or Node-native UI dependencies)
  - `packages/prompt`: prompt builders and output validation guards
  - `packages/providers`: ASR, LLM, audio WAV encoding, and decision providers
  - `packages/ui`: shared React components, CSS tokens, and i18n
  - `packages/helper-protocol`: typed contract between main and `apps/helper`
  - `apps/desktop`: Electron main, preload, and renderer processes
  - `apps/helper`: C#/.NET 10 Windows native helper
  - `apps/mcp`: local Model Context Protocol server
- Never commit secrets, `.env` files, personal paths, model weights, or
  runtime databases.
- Add or update unit tests for new behavior or bug fixes.

## License

By contributing, you agree that your contributions will be licensed under the
[MIT License](LICENSE).
