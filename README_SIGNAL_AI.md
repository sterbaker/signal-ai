# Signal AI (macOS Desktop Fork)

A personal fork of [Signal Desktop](https://github.com/signalapp/Signal-Desktop) adding privacy-scoped, inline AI assistance directly inside Signal's reply and composer workflow.

## What's Added

- **Strict single-message / current-draft scope:** AI never has access to your chat history, SQLite database, or contacts. Only the single quoted message and/or current draft text is sent when you explicitly invoke an action.
- **Inline AI Composer Mode (no popup):**
  - Hover any message and click **✦** (or right-click → **Ask AI**) to open the inline AI bar docked directly above Signal's native quote and reply box while keeping the chat visible and scrollable.
  - Contextual 1-line **✦** hint chips appear automatically whenever you hit normal **Reply** or start typing a draft:
    - **Answer**, **Fact-check**, **Explain**, **Witty** on quoted messages.
    - **Fact-check my draft** (private non-destructive check with **Append to Draft** / **Replace Draft** / **Copy**).
    - **Answer with my angle** (uses your draft as the AI prompt for the quoted message).
    - **Answer my question** & **Polish draft** on standalone drafts.
- **Live Streaming Activity Swimlane:** Streams Gemini Interactions API (`stream: true`, `store: false`, `thinking_summaries: "auto"`) with real-time thought summaries, Google Search queries & sources, URL context fetches, token usage, elapsed timers, and **■ Stop** cancellation.
- **AI Attribution:** Replies are automatically prefixed with `✦ AI (<model>):` (toggleable per-reply and in Settings).
- **Pluggable Providers & Keychain Storage:**
  - **Gemini API** (Interactions API v1, `store: false`, default `gemini-4-hydrogen`, selectable `gemini-4-argon` / `gemini-4-neon` / `gemini-3.5-flash-lite`)
  - **Venice.ai** (OpenAI-compatible zero-retention API)
  - **Custom OpenAI-compatible** (e.g., local Ollama at `http://localhost:11434/v1`)
  - API keys are encrypted via Electron `safeStorage` (macOS Keychain) in Electron's main process (`app/AiService.main.ts`) and never exposed to the renderer.

## Architecture (Isolated for Easy 90-Day Rebases)

All AI code lives in isolated files:
- `app/AiService.main.ts` — Main-process IPC, Keychain key storage, PII redaction, and SSE streaming clients
- `ts/ai/AiComposerPanel.dom.tsx` — Inline AI composer panel, hint strip, and live activity swimlane
- `ts/ai/aiReplyBus.dom.ts` — Event bus connecting message hover actions to the inline composer
- `ts/ai/types.std.ts` — Shared TypeScript types and model presets
- `images/icons/v3/ai/sparkles.svg` — Hover action icon

Upstream Signal Desktop hooks are minimal (8 files): `app/main.main.ts`, `ts/window.d.ts`, `ts/windows/main/phase0-sandbox.sandbox.ts`, `ts/components/CompositionArea.dom.tsx`, `ts/components/conversation/TimelineMessage.dom.tsx`, `ts/components/conversation/MessageContextMenu.dom.tsx`, and `stylesheets/_modules.scss`.

## Local macOS Setup

1. Install dependencies & build assets:
   ```bash
   pnpm install
   pnpm run generate
   ```
2. Create a gitignored `config/local-development.json` copied from `config/production.json`, adding an isolated profile and disabling auto-updates:
   ```json
   {
     "storageProfile": "ai-dev",
     "updatesEnabled": false,
     "...": "copy serverUrl, storageUrl, cdn, sfuUrl, challengeUrl, serverPublicParams, etc. from config/production.json"
   }
   ```
3. Launch Signal AI:
   ```bash
   pnpm start
   ```
   Scan the QR code from Signal on your phone (*Settings → Linked Devices*).
4. Add your `GEMINI_API_KEY` or `VENICE_API_KEY` in the inline **⚙ Settings** panel (or export them in your shell environment).

## License

Licensed under [AGPL-3.0-only](LICENSE), matching upstream Signal Desktop. Signal and its trademarks belong to Signal Messenger, LLC; this repository is an unofficial personal fork.
