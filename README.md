# whispergod

Local-first, voice-first writing layer for Windows. Hold a shortcut, speak, and clean text appears in whatever app you're focused on — no accounts, no cloud sync, and no telemetry.

<!-- Screenshots / demo GIFs coming soon -->

## Features

- **True hold-to-talk dictation** via a lightweight C#/.NET 10 native helper (`Ctrl+Shift+Space` or `CapsLock`), with automatic fallback if the helper isn't built.
- **Fast Local cleanup** — deterministic EN/ES filler/stutter removal + inverse text normalization, optionally paired with a local `yapp-tidy` ONNX tagger, for near-zero latency without an LLM.
- **Optional LLM formatting** — rewrite dictations with custom **My Voice** styles and per-app rules using Ollama, LM Studio, llama.cpp, or OpenRouter.
- **Personal dictionary, snippets & auto-learning** — bias recognition toward custom terms/contacts and learn corrections from your post-paste edits.
- **Notetaker & Hub** — record meetings (mic + Windows system audio) into transcripts, summaries, and action items, plus Screen Lens, Scratchpad, Tasks, Notes, Chat, Automations, and a local MCP server (`apps/mcp`).

## Requirements

- **Windows 10/11 (x64)**
- **Node.js >= 22.6** (Node 24 recommended)
- **.NET SDK 10** (for the native Windows helper)
- **Speech-to-text** — local `speech.cpp` (Parakeet TDT / Qwen3-ASR) or `whisper.cpp` (auto-installed from Settings), or any OpenAI-compatible `/audio/transcriptions` endpoint

## Quick Start

```bash
git clone https://github.com/NehuenD/whispergod.git
cd whispergod
npm install
npm run helper:build
npm run dev
```

Open **Settings** from the tray menu or Hub to install a local ASR runtime/model (or add a cloud endpoint).

### Useful Commands

```bash
npm run typecheck      # TypeScript check across all workspaces
npm test               # core, prompt, providers, and MCP unit tests
npm run build:mcp      # compile the local MCP server
npm run build          # production Vite bundle for @whispergod/desktop
npm run package        # publish helper + MCP + Windows installers (apps/desktop/dist)
```

## Privacy

- All data lives locally in Electron's `userData` directory (`whispergod.sqlite` and `config.json`).
- Dictation audio is held in memory only during transcription and immediately discarded.
- Nothing leaves your machine unless you explicitly configure a cloud endpoint.

## Docs & Contributing

- [Architecture Decisions](docs/DECISIONS.md)
- [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [Code of Conduct](CODE_OF_CONDUCT.md)

WhisperGod is free to use. If you'd like to support development, you can leave an optional tip on [Ko-fi](https://ko-fi.com/nehuend).

## License

[MIT](LICENSE)
