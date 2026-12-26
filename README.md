# AgentWFY Gemini / Antigravity Provider Plugin

Google Gemini provider for [AgentWFY](https://agentwfy.com) powered by Google's official **Antigravity CLI (`agy acp`)** for **Google AI Pro / Ultra** subscriptions — using the same isolated-profile `--login` and Agent Client Protocol (ACP) architecture as [T3 Code](https://github.com/pingdotgg/t3code).

## Requirements

- [AgentWFY](https://agentwfy.com) desktop app
- [Antigravity CLI (`agy`)](https://antigravity.google/docs/getting-started) 1.5+ installed (auto-detected on `PATH` / `~/.local/bin/agy`, or set custom path in settings)
- Google AI Pro or Google AI Ultra subscription

## Install

Open the Plugins view in AgentWFY and install `dist/gemini-provider.plugins.awfy`.

## Features

- **Google AI Pro / Ultra Sign-in** — Uses `agy acp --login` with Google's official `antigravity.google/oauth-callback` page; no Google Cloud Project ID or API key needed.
- **Isolated Credentials** — Stores AgentWFY's Antigravity profile separately from your terminal/IDE.
- **Live Model & Thinking Discovery** — Automatically discovers all models and per-model thinking levels available on your Google AI Pro / Ultra account.
- **Streaming & Thinking** — Streams `agent_message_chunk` and `agent_thought_chunk` deltas in real time.
- **`execJs` MCP Bridge** — Bridges AgentWFY's `execJs` tool (including multimodal image outputs) directly into `agy acp` via stdio MCP.
- **Session Resume** — Persists the ACP `sessionId` and resumes conversations cleanly.

## Settings

After installing, select **"Gemini / Antigravity (Google AI Pro)"** as your provider and open settings to:

1. **Log in** — Click **Log in with Google**, complete sign-in in your browser, copy the code (or full URL) from the `antigravity.google/oauth-callback` page, and paste it back.
2. **Pick a model & thinking level** — Loaded live from your account.
3. **Display options** — Optionally hide thinking messages or intermediate steps.

## Build & Test

```bash
node build.mjs
npm test
```

The package is written to `dist/gemini-provider.plugins.awfy`.

## License

MIT
