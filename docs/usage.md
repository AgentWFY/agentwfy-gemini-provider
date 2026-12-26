# plugin.gemini-provider

Google Gemini / Antigravity provider for AgentWFY. Uses your Google AI Pro / Ultra subscription through Google's official Antigravity CLI (`agy acp`), using the same isolated-profile sign-in and ACP protocol flow as T3 Code.

## Requirements

- Google's official Antigravity CLI (`agy` 1.5+, installable from `https://antigravity.google/docs/getting-started`)
- Google account with Google AI Pro or Google AI Ultra subscription

## Authentication

Open the provider settings view and click **Log in with Google**.

The plugin launches `agy acp --login` in an isolated AgentWFY profile directory and opens Google's official Antigravity sign-in page (`https://antigravity.google/oauth-callback`) in your browser. After signing in, copy the authorization code (or full URL) shown on the Antigravity page and paste it back into settings.

No Google Cloud Project ID or API key is required for personal Google AI Pro / Ultra accounts.

## Configuration

- **Model** — Automatically populated from the models available on your Google AI Pro / Ultra account (such as Gemini 4 Carbon, Gemini 4 Neon, Gemini 4 Argon, Gemini 4 Hydrogen, Gemini 3.8 Flash). Custom model IDs are also supported.
- **Thinking Level** — Dynamically populated from the selected model's supported thinking levels.
- **Antigravity CLI Path (optional)** — Leave empty to auto-detect `agy` on `PATH` or `~/.local/bin/agy`.
- **Hide Thinking** — Hide reasoning/thinking text from chat.
- **Hide Intermediate Steps** — Show only the final assistant response, hiding intermediate tool calls.

## How it works

- Runs `agy acp` over JSON-RPC stdio with an isolated `GEMINI_HOME` inside the plugin's assets directory so credentials stay separate from your terminal or IDE.
- Relays Cloud Code API requests (`--cloud_code_endpoint`) through a local HTTP/2 keepalive proxy (sending HTTP/2 `PING` frames every 15s while streaming and closing idle sessions after 30s) so long thinking pauses don't get reset by 60s TUN/VPN idle timeouts.
- Bridges AgentWFY's `execJs` tool to `agy acp` via an internal stdio MCP server backed by a local HTTP bridge.
- Appends AgentWFY's system prompt via Antigravity's native `_meta.antigravity.systemPrompt.append` extension and resumes ACP sessions across restarts.
