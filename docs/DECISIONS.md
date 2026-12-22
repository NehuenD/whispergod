# Architectural Decisions

This document records the core architectural principles behind **whispergod**.

## D1 — Local-first, single-user architecture

whispergod is a local-first desktop application with no central backend, no
accounts, no telemetry, and no cloud sync.

- All persistence lives in a local SQLite database (`whispergod.sqlite` via
  Node's built-in `node:sqlite`) and `config.json` inside Electron's
  `userData` directory.
- Network calls go only to endpoints explicitly configured by the user (local
  servers such as `whisper.cpp`, `speech.cpp`, or Ollama, or user-supplied API
  keys for OpenAI-compatible / OpenRouter providers), plus on-demand model and
  runtime downloads initiated from Settings.

## D2 — Pluggable ASR & formatting pipelines

Speech-to-text and post-transcription cleanup are decoupled behind small provider
contracts in `packages/providers` and `packages/core`:

- **ASR (`AsrProvider`)**: supports local `whisper.cpp`, local `speech.cpp`
  (Parakeet TDT / Qwen3-ASR), and any OpenAI-compatible `/audio/transcriptions`
  endpoint, with optional automatic failover to a secondary provider.
- **Cleanup / Formatting**: defaults to **Fast Local** mode (deterministic
  EN/ES filler/stutter removal and inverse text normalization, optionally paired
  with the local `yapp-tidy` ModernBERT ONNX tagger inside the native helper),
  while supporting **Hybrid** and **Generative LLM** modes (`LlmProvider`) for
  custom writing styles and transforms.

## D3 — Native Windows helper over stdio JSON-lines

OS-level capabilities that Electron cannot perform reliably (low-level
hold-to-talk keyboard hooks, Caps Lock suppression, foreground window/UIA
inspection, format-preserving clipboard paste, and in-process ONNX inference)
live in `apps/helper` (`WhisperGodHelper.exe`).

- Electron main communicates with the helper over newline-delimited JSON on
  `stdin`/`stdout`, versioned by `HELPER_PROTOCOL_VERSION` in
  `packages/helper-protocol`.
- When the helper is unavailable, the desktop app degrades gracefully to
  Electron `globalShortcut` (toggle-only) and a PowerShell clipboard fallback.

## D4 — Local MCP integration

External agents integrate locally through `apps/mcp` over stdio or a local
authenticated named pipe/socket bridge (`apps/desktop/src/main/bridge.ts`),
providing read-only/scoped access to meetings, notes, and dictations without
exposing a network-facing API.
