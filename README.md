# AI Gateway

**A keyless AI gateway that drives a real chat website in a persistent browser — and exposes it through a polished dark UI plus OpenAI, Anthropic, Responses and Ollama compatible APIs with streaming and tool calling.**

`v3.1.0` · Node.js 18+ · Windows, macOS, Linux · Docker/systemd VPS kit

[github.com/gc1dk/chatgpt-proxy](https://github.com/gc1dk/chatgpt-proxy)

![AI Gateway chat UI](docs/chat.png)

> **Unofficial project.** Not affiliated with, endorsed by, or supported by OpenAI or any other provider. It drives the public web UI with a normal browser session. It does not bypass authentication, paywalls, quotas or rate limits.

---

## Contents

- [What it does](#what-it-does)
- [Feature tour](#feature-tour)
- [How it works](#how-it-works)
- [Requirements](#requirements)
- [Quick start](#quick-start)
- [Deploy on a VPS](#deploy-on-a-vps)
- [First run, login and guest mode](#first-run-login-and-guest-mode)
- [Configuration](#configuration)
- [Using the web UI](#using-the-web-ui)
- [API overview](#api-overview)
- [Authentication](#authentication)
- [OpenAI Chat Completions](#openai-chat-completions)
- [Tool calling](#tool-calling)
- [OpenAI Responses API](#openai-responses-api)
- [Anthropic Messages API](#anthropic-messages-api)
- [Ollama API](#ollama-api)
- [CLI and IDE setup](#cli-and-ide-setup)
- [Context, tokens and auto-compaction](#context-tokens-and-auto-compaction)
- [Testing](#testing)
- [Project layout](#project-layout)
- [Troubleshooting](#troubleshooting)
- [Limitations and fair use](#limitations-and-fair-use)
- [Security](#security)
- [Credits](#credits)
- [License](#license)

---

## What it does

AI Gateway sits between your tools and a live browser tab:

- A persistent Playwright browser opens `https://chatgpt.com/` with a mobile user agent.
- Every chat gets its own live tab, so the upstream site keeps real conversational memory.
- A small Express server queues requests, streams replies over SSE, persists chats, tracks tokens and exposes compatible protocol endpoints.
- Tool calling is emulated in the prompt: tool schemas are injected, the model is asked to answer with a structured sentinel, and the gateway parses that answer back into OpenAI, Anthropic or Responses wire formats.
- Context is automatically summarized and compacted before it overflows, with the savings shown in the UI.

No API keys are used. Guest mode works without an account; an optional login can be configured for a better experience.

---

## Feature tour

### Chat UI

- Dark, responsive, mobile-first layout with a collapsible sidebar and safe-area support.
- Streaming replies with Markdown, syntax highlighting, copy and download buttons.
- Stop generation, regenerate, message copy.
- Image attachments by file picker, drag-and-drop or clipboard paste.
- Voice dictation where the browser supports the Web Speech API.
- Chat search, pin, rename, delete, Markdown export.
- Command palette (`Ctrl/Cmd+K`), keyboard shortcuts (`?`), theme toggle.
- Installable PWA with an offline application shell; API traffic is never cached.
- Built-in API panel with copyable curl examples for OpenAI, Anthropic and Ollama, a streaming test and a two-step tool-calling test.

### Engine

- Persistent browser profile (`./profile`) so cookies and login survive restarts.
- Launch order: Microsoft Edge → Google Chrome → bundled Playwright Chromium.
- One browser context, one live page per chat, bounded page count, idle eviction.
- Request queue with per-chat cancellation, retries for empty replies and basic rate-limit backoff.
- Guest mode by default; optional `CHATGPT_EMAIL` / `CHATGPT_PASSWORD` login.
- Mock engine (`ENGINE_MOCK=1`) that needs no browser and no network — used by all tests.

### Deployment

- Docker Compose stack with a persistent `/data` volume, healthcheck, log rotation and Caddy automatic HTTPS.
- Bare-metal systemd installer for Debian/Ubuntu with Chromium dependencies and sandboxing.
- Optional VNC login flow for headless hosts, so a real browser can complete a sign-in or challenge once.
- Update, backup, restore, uninstall and post-deploy smoke scripts under `vps/`.
- Full VPS guide: [`vps/README.md`](vps/README.md).

### Context and accounting

- Context ring in the composer: used tokens, budget, percentage, compaction count.
- All-time **Tokens Used** and **Tokens Saved** cards in the sidebar and popover.
- Automatic rolling-summary compaction at 90% of a 96k-token budget.
- Manual “Compact now” action.
- Per-client persistence in `chats.json`, `settings.json` and `usage.json`.

### API compatibility

| Protocol | What is supported |
| --- | --- |
| **OpenAI Chat Completions** | Streaming, tools, parallel tool calls, `tool_choice`, legacy `functions`, vision, JSON mode / JSON schema, stop sequences, `max_tokens`, usage chunks |
| **OpenAI legacy Completions** | `POST /v1/completions` |
| **OpenAI Responses** | Streaming events, function calls, `previous_response_id` chaining, `GET /v1/responses/:id`, input-token counting |
| **Anthropic Messages** | Text, images, tools (`tool_use` / `tool_result`), streaming events, `count_tokens` |
| **Ollama** | `/api/tags`, `/api/show`, `/api/chat`, `/api/generate`, `/api/ps`, `/api/version`; embeddings return a clear `501` |
| **Operations** | `/health`, `/v1/models`, `/api/status`, `/api/meta`, `/api/usage`, `/api/context`, `/api/export` |

Any requested model ID is accepted and echoed back to the client. The upstream site always serves the model the gateway advertises: **GPT-6**. The response header `X-Model-Served: gpt-6` states what actually ran.

---

## How it works

```text
┌───────────────────────────────────────────────────────────────┐
│  Browser UI · Codex · Claude Code · Cline · SDKs · curl       │
└───────────────────────────────┬───────────────────────────────┘
                                │  OpenAI / Anthropic / Responses / Ollama
                                ▼
┌───────────────────────────────────────────────────────────────┐
│  Express gateway (server.js, tools.js, context.js)            │
│  auth · queue · sessions · tool protocol · compaction · SSE   │
└───────────────────────────────┬───────────────────────────────┘
                                │  Playwright
                                ▼
┌───────────────────────────────────────────────────────────────┐
│  Persistent Edge / Chrome / Chromium (profile/)               │
│  one live mobile tab per conversation                         │
└───────────────────────────────┬───────────────────────────────┘
                                ▼
                    https://chatgpt.com/
```

The driver reads the mobile transcript (`ol[data-conversation-transcript] > li[data-message-role]`), polls the assistant message while it streams, and detects “Stop generating”, empty replies and login pages. A new tab is seeded with a bounded memory summary when live state is unavailable.

### Tool-call emulation

There is no native function-calling endpoint on the driven website. The gateway:

1. Serializes tool definitions into the prompt with a strict protocol.
2. Asks for a single sentinel line: `<<<TOOL_CALL>>>{"tool_calls":[...]}`.
3. Tolerantly parses sentinel, fenced JSON, raw JSON and several flat/OpenAI-shaped variants.
4. Converts the result into `tool_calls` (OpenAI), `tool_use` (Anthropic) or `function_call` items (Responses).
5. Sends tool results back as normal conversation messages on the next request.

The model decides whether to call a tool. `tool_choice: "required"` and Anthropic `tool_choice: {"type":"any"}` strongly instruct it to do so, and the gateway retries once when the model answers without the required call.

### Session continuity

Stateless API clients resend the full conversation on every turn. The gateway fingerprints the prefix it already delivered to a live tab:

- **Matching prefix** → send only the new tail as a delta prompt.
- **Mismatch or new session** → close the old tab and send a complete, self-contained prompt in a fresh context.

This makes requests correct even when clients change history, while still preserving live-tab speed for the common case. Set `user`, `conversation_id`, `session_id`, `x-session-id` or `x-conversation-id` to keep a client on the same session. Responses API clients can chain with `previous_response_id` instead.

---

## Requirements

- **Node.js 18 or newer** (Node 20+ recommended).
- **Microsoft Edge, Google Chrome, or Playwright Chromium.**
  - Windows and macOS usually already have Edge or Chrome.
  - On a bare Linux box: `npm run install:browser`.
  - For a Linux VPS, use the ready-made [Docker or systemd deployment](#deploy-on-a-vps).
- **Internet access** to the driven site.
- Optional: a ChatGPT account for signed-in mode. Guest mode needs no account.

The test suite needs no browser when `ENGINE_MOCK=1`; the UI test needs a browser to render the page.

---

## Quick start

### Windows

Double-click **`run.bat`**, or from PowerShell:

```powershell
npm install
npm start
```

Then open <http://localhost:3000>.

### macOS / Linux

```bash
npm install
npm start
```

Or use the helper:

```bash
./run.sh
```

The server prints its local URL (and LAN URLs when `HOST` is not loopback). The first API request or UI message can take longer while the browser starts and the site loads.

To open the UI from a phone on the same Wi-Fi, set `HOST=0.0.0.0` in `.env` **and set `AUTH_TOKEN` first** — the server refuses to bind a non-loopback address without a token. The UI stores chats and drives your browser session, so it must not be open to everyone on the network. Restart and browse to the printed LAN URL.

### First launch in a visible browser

The browser is headless by default. To sign in, solve a bot check, or watch what the driver is doing, start once with `HEADED=1`:

```powershell
# PowerShell
$env:HEADED=1
npm start

# cmd.exe
set HEADED=1 && npm start
```

```bash
# macOS / Linux
HEADED=1 npm start
```

Finish the login or challenge in the window, then restart normally. The `profile/` directory keeps the session. Close any other program using that profile first.

---

## Deploy on a VPS

The [`vps/`](vps/) folder contains everything needed for a small always-on Linux server. Both deployment paths keep the browser profile, chats and usage across restarts and updates.

| Path | Best for | What it installs |
| --- | --- | --- |
| **Docker Compose** | Most VPS users | Gateway + Chromium in an image, Caddy with automatic HTTPS, persistent named volume |
| **systemd** | Hosts without Docker | Node 22 if needed, Chromium libraries, hardened `ai-gateway` service, Caddy or nginx in front |

Read [`vps/README.md`](vps/README.md) before exposing a public URL. The short version:

### Docker Compose

```bash
# on the VPS, from the project root
cd vps
cp .env.example .env
chmod 600 .env
openssl rand -hex 32          # paste into AUTH_TOKEN
nano .env                     # set DOMAIN and AUTH_TOKEN
bash preflight.sh
docker compose up -d --build
docker compose exec gateway node vps/smoke.js
```

Point a DNS A/AAAA record at the VPS and open ports 80/443. Caddy obtains TLS automatically. The gateway port is not published; only Caddy is public.

### systemd

```bash
sudo bash vps/install.sh
sudo nano /etc/ai-gateway.env
sudo systemctl restart ai-gateway
```

The installer creates `/opt/ai-gateway`, `/var/lib/ai-gateway`, `/etc/ai-gateway.env` with a random auth token, and the `ai-gateway` unit. Put Caddy or nginx in front with the provided configs. Re-running the installer updates the app and keeps all data.

### Signing in on a headless server

Guest mode often works, but datacenter IPs are challenged more aggressively. Both deployment paths include a VNC login flow:

```bash
# systemd
sudo apt install -y xvfb x11vnc
sudo bash vps/headed-login.sh
# then tunnel: ssh -L 5900:127.0.0.1:5900 user@vps
```

For Docker, use the `login` profile:

```bash
docker compose stop gateway
docker compose --profile login \
  -f docker-compose.yml -f docker-compose.login.yml \
  run --rm --build --service-ports login
```

Connect a VNC viewer to `127.0.0.1:5900` through the SSH tunnel, sign in, then `Ctrl+C` and `docker compose up -d gateway`. VNC is published on loopback only.

### VPS operations

```bash
# Docker
cd vps && bash backup.sh && bash update.sh

# systemd
sudo bash vps/backup-host.sh
sudo bash vps/install.sh
```

The deployment guide covers sizing (2 GB minimum, 4 GB recommended), `NO_SANDBOX` on restricted kernels, Caddy and nginx configs, token rotation, backup/restore, monitoring, security hardening and troubleshooting.

---

## First run, login and guest mode

- If `CHATGPT_EMAIL` and `CHATGPT_PASSWORD` are both empty, the driver uses **guest mode**. The site may allow only a handful of messages per session, may ask for a login, or may return empty replies.
- To log in automatically, set the credentials in `.env`. If the site requires two-factor authentication, a captcha, or an email code, run with `HEADED=1` and complete it by hand once.
- The profile is stored in `./profile` by default. Deleting that folder signs the gateway out.
- The gateway shows upstream limits as `429 rate_limited`, `403 blocked`, `504 timeout` or `empty_reply`. It does not try to evade them.

---

## Configuration

Copy `.env.example` to `.env` and edit. Real environment variables always win over the file.

```powershell
Copy-Item .env.example .env
```

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3000` | HTTP port |
| `HOST` | `127.0.0.1` | Bind address; use `0.0.0.0` for phone access on the LAN |
| `AUTH_TOKEN` | empty | Locks the UI and API when set |
| `CORS_ALLOW` | `0` | Set `1` to allow browser apps on other origins |
| `CHAT_ENGINE_URL` | `https://chatgpt.com/` | Upstream site |
| `HEADED` | `0` | Show the browser window |
| `NO_SANDBOX` | `0` | Set `1` to disable Chromium’s sandbox; the VPS templates default to `1` for container/kernel compatibility |
| `PROFILE` | `profile` | Persistent browser profile directory |
| `LOCALE` | `en-US` | Browser locale |
| `MAX_PAGES` | `6` | Maximum live tabs kept open |
| `USER_AGENT` | iPhone Safari | Override the mobile user agent |
| `CHATGPT_EMAIL` | empty | Optional login email |
| `CHATGPT_PASSWORD` | empty | Optional login password |
| `CONTEXT_BUDGET_TOKENS` | `96000` | Context budget used by the ring and compaction |
| `CONTEXT_TRIGGER` | `0.9` | Fraction of budget that triggers auto-compaction |
| `CONTEXT_KEEP_RATIO` | `0.38` | Share of the budget kept as the live tail |
| `COMPACT_INPUT_CHARS` | `240000` | Input cap for the summarization prompt |
| `MAX_PROMPT` | `200000` | Maximum characters in one upstream prompt |
| `TIMEOUT` | `300000` | Upstream reply timeout in milliseconds |
| `RATE_LIMIT_RETRIES` | `3` | Retries after an empty/rate-limited reply |
| `RATE_LIMIT_BASE_DELAY_MS` | `15000` | Base backoff delay |
| `API_MAX_MESSAGES` | `160` | Maximum messages sent to the engine per API call |
| `API_SESSION_TTL_MS` | `21600000` | Live API session idle lifetime (6 hours) |
| `API_SESSION_CAP` | `500` | Maximum retained API sessions / response records |
| `CHATS_FILE` | `chats.json` | Chat store path |
| `SETTINGS_FILE` | `settings.json` | Settings store path |
| `USAGE_FILE` | `usage.json` | Usage store path |
| `VERBOSE` | `0` | Verbose driver logs |
| `ENGINE_MOCK` | `0` | `1` runs the mock engine without a browser |
| `ENGINE_MOCK_TOOL` | empty | Tool name the mock engine should call |
| `ENGINE_MOCK_TOOL_ARGS` | empty | JSON arguments for the mock tool call |

Token counts are estimates (`characters / 4`), not the site’s real tokenizer. They are useful for budgets and trends, not billing.

---

## Using the web UI

1. Open <http://localhost:3000>.
2. Type a message and press **Enter** (`Shift+Enter` for a newline).
3. Watch the context ring as the conversation grows. Click it for used tokens, budget, compactions and all-time totals.
4. Use the sidebar to search, pin, rename, delete, export or reopen chats.
5. Open the **API** panel for ready-to-copy client snippets and live tests.
6. Install the PWA from the browser menu if you want a standalone window.

Useful shortcuts:

| Shortcut | Action |
| --- | --- |
| `Ctrl/Cmd + K` | Command palette |
| `Ctrl/Cmd + Shift + O` | New chat |
| `Ctrl/Cmd + /` | Focus composer |
| `?` | Show shortcuts |
| `Esc` | Close modal / sidebar |

If `AUTH_TOKEN` is set, the UI asks for it once and remembers it in local storage.

<p align="center">
  <img src="docs/mobile.png" width="330" alt="AI Gateway on a phone">
</p>

---

## API overview

Default base URL: `http://localhost:3000`

| Method | Path | Description |
| --- | --- | --- |
| `GET` | `/v1/models` | Model list (OpenAI shape) |
| `GET` | `/v1/models/:id` | Model metadata; aliases resolve to GPT-6 |
| `POST` | `/v1/chat/completions` | OpenAI Chat Completions |
| `POST` | `/v1/completions` | Legacy completions |
| `POST` | `/v1/responses` | OpenAI Responses API |
| `GET` | `/v1/responses/:id` | Stored response |
| `POST` | `/v1/responses/input_tokens` | Count input tokens |
| `POST` | `/v1/messages` | Anthropic Messages |
| `POST` | `/v1/messages/count_tokens` | Anthropic token count |
| `GET` | `/api/tags` | Ollama model list |
| `POST` | `/api/show` | Ollama model details |
| `POST` | `/api/chat` | Ollama chat |
| `POST` | `/api/generate` | Ollama generate |
| `GET` | `/api/ps` | Ollama running models |
| `GET` | `/api/version` | Ollama version |
| `POST` | `/api/embeddings` | `501` — not supported |
| `GET` | `/health` | Liveness, engine state, capabilities |
| `GET` | `/api/status` | Driver, queue and protocol status |
| `GET` | `/api/meta` | Machine-readable capabilities and endpoints |

Convenience aliases without the `/v1` prefix are also available for `/models`, `/chat/completions`, `/completions`, `/responses`, `/messages` and `/messages/count_tokens`.

![API panel with a completed tool-call round trip](docs/api.png)

---

## Authentication

With `AUTH_TOKEN` empty, everything is open. This is convenient on localhost and **dangerous on a LAN or public interface** — anyone who can reach the port can use your browser session and read your stored chats.

When `AUTH_TOKEN` is set, send any of:

```http
Authorization: Bearer YOUR_TOKEN
x-api-key: YOUR_TOKEN
api-key: YOUR_TOKEN
```

```bash
curl http://localhost:3000/v1/models \
  -H "Authorization: Bearer YOUR_TOKEN"
```

`x-client-id` optionally scopes chats and usage to a stable client name. Without it, API traffic shares the `api_local` scope; with `AUTH_TOKEN` set it shares a token-derived scope.

---

## OpenAI Chat Completions

### Basic request

```bash
curl http://localhost:3000/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{
    "model": "gpt-6",
    "messages": [
      {"role": "system", "content": "You are a terse, technical assistant."},
      {"role": "user", "content": "Explain SSE in two sentences."}
    ]
  }'
```

Response:

```json
{
  "id": "chatcmpl-...",
  "object": "chat.completion",
  "created": 1760000000,
  "model": "gpt-6",
  "system_fingerprint": "fp_gateway",
  "choices": [{
    "index": 0,
    "message": {"role": "assistant", "content": "Server-Sent Events ...", "refusal": null},
    "finish_reason": "stop",
    "logprobs": null
  }],
  "usage": {"prompt_tokens": 21, "completion_tokens": 26, "total_tokens": 47}
}
```

### Streaming

```bash
curl -N http://localhost:3000/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{
    "model": "gpt-6",
    "stream": true,
    "stream_options": {"include_usage": true},
    "messages": [{"role": "user", "content": "Count to five."}]
  }'
```

Streams standard `data: {...}` chunks and ends with `data: [DONE]`. Include `stream_options.include_usage` to receive a final usage-only chunk.

### Model aliases

Any model string is accepted. This lets tools that hard-code `gpt-4o`, `claude-sonnet-4`, or a local name work without editing their config:

```bash
curl http://localhost:3000/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"model":"gpt-4o","messages":[{"role":"user","content":"Hello"}]}'
```

The response echoes `"model": "gpt-4o"` and sets `X-Model-Served: gpt-6`.

### Vision

Send a base64 data URL in `image_url`:

```json
{
  "model": "gpt-6",
  "messages": [{
    "role": "user",
    "content": [
      {"type": "text", "text": "What is in this image?"},
      {"type": "image_url", "image_url": {"url": "data:image/png;base64,iVBORw0KGgo..."}}
    ]
  }]
}
```

The browser uploads up to four images per request. Remote `http(s)` image URLs are parsed but not fetched; use a data URL.

### JSON mode

```json
{
  "model": "gpt-6",
  "response_format": {"type": "json_object"},
  "messages": [{"role": "user", "content": "Return a JSON object with a and b."}]
}
```

`json_schema` is also accepted; the schema is injected into the prompt. This is prompt-level enforcement, not a hard constrained decoder.

### Continuity

Add `user` or `x-session-id` to reuse the same live tab across requests:

```bash
curl http://localhost:3000/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "x-session-id: my-cli-session" \
  -d '{"model":"gpt-6","messages":[{"role":"user","content":"Remember the number 42."}]}'
```

Without a session, each request still works: the gateway sends a complete prompt in a fresh context.

`temperature`, `top_p` and `seed` are accepted for client compatibility but are not forwarded: the driven website does not expose sampling controls. `stop` is applied to the returned text, and `max_tokens` truncates the returned text at an estimated character limit.

---

## Tool calling

Define tools exactly as you would for OpenAI:

```bash
curl http://localhost:3000/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{
    "model": "gpt-6",
    "messages": [{"role": "user", "content": "What is the weather in Paris?"}],
    "tools": [{
      "type": "function",
      "function": {
        "name": "get_weather",
        "description": "Get the current weather for a city",
        "parameters": {
          "type": "object",
          "properties": {"city": {"type": "string"}},
          "required": ["city"]
        }
      }
    }],
    "tool_choice": "auto"
  }'
```

When the model calls the tool, the assistant message contains:

```json
{
  "role": "assistant",
  "content": null,
  "tool_calls": [{
    "id": "call_...",
    "type": "function",
    "function": {
      "name": "get_weather",
      "arguments": "{\"city\":\"Paris\"}"
    }
  }]
}
```

and `finish_reason` is `"tool_calls"`. Append the assistant message and a tool result, then call again:

```json
{
  "model": "gpt-6",
  "messages": [
    {"role": "user", "content": "What is the weather in Paris?"},
    {"role": "assistant", "content": null, "tool_calls": [
      {"id": "call_...", "type": "function", "function": {"name": "get_weather", "arguments": "{\"city\":\"Paris\"}"}}
    ]},
    {"role": "tool", "tool_call_id": "call_...", "content": "{\"temp_c\":21,\"sky\":\"sunny\"}"}
  ],
  "tools": [ ... ]
}
```

Supported details:

- Multiple tool calls in one reply (parallel tool calls).
- `tool_choice`: `"auto"`, `"required"`, `"none"`, or `{"type":"function","function":{"name":"..."}}`.
- Legacy `functions` / `function_call` fields.
- Streaming tool-call deltas with stable indices, followed by `finish_reason: "tool_calls"`.
- Anthropic `tool_use` / `tool_result` blocks and `tool_choice` forms.
- Responses `function_call` items and `function_call_output` inputs.

Tool calling depends on the upstream model following the protocol. If it ignores the tool and answers in prose, the gateway returns the prose rather than inventing a call. Use `tool_choice: "required"` for a stronger nudge.

---

## OpenAI Responses API

Useful for Codex CLI and newer OpenAI SDKs.

### Basic

```bash
curl http://localhost:3000/v1/responses \
  -H "Content-Type: application/json" \
  -d '{
    "model": "gpt-6",
    "instructions": "You are a concise assistant.",
    "input": "Say hello in French."
  }'
```

The response is a `response` object with `output` items, `output_text` and `usage`.

### Streaming

```bash
curl -N http://localhost:3000/v1/responses \
  -H "Content-Type: application/json" \
  -d '{"model":"gpt-6","stream":true,"input":"Count to three."}'
```

Emits `response.created`, `response.in_progress`, `response.output_item.added`, `response.content_part.added`, `response.output_text.delta`, `response.output_text.done`, `response.content_part.done`, `response.output_item.done`, `response.completed` and keeps a monotonically increasing `sequence_number`.

### Chaining with `previous_response_id`

```bash
# first turn
curl http://localhost:3000/v1/responses \
  -H "Content-Type: application/json" \
  -d '{"model":"gpt-6","input":"Remember the code word: ORANGE."}'
# => {"id":"resp_abc...", ...}

# next turn
curl http://localhost:3000/v1/responses \
  -H "Content-Type: application/json" \
  -d '{"model":"gpt-6","previous_response_id":"resp_abc...","input":"What is the code word?"}'
```

The gateway stores the exact delivered messages per response ID (bounded and TTL-limited) and continues in the same live tab. Function-call follow-ups are supported with `function_call_output` items.

### Function calls

Request tools in Responses shape:

```json
{
  "model": "gpt-6",
  "input": "What is the weather in Paris?",
  "tools": [{
    "type": "function",
    "name": "get_weather",
    "description": "Get the current weather for a city",
    "parameters": {
      "type": "object",
      "properties": {"city": {"type": "string"}},
      "required": ["city"]
    },
    "strict": true
  }]
}
```

The output contains a `function_call` item with `call_id`, `name` and JSON `arguments`. Send the result back as:

```json
{
  "model": "gpt-6",
  "previous_response_id": "resp_...",
  "input": [{
    "type": "function_call_output",
    "call_id": "call_...",
    "output": "{\"temp_c\":21}"
  }]
}
```

`GET /v1/responses/:id` returns a stored response for the same client. `POST /v1/responses/input_tokens` estimates input tokens.

---

## Anthropic Messages API

```bash
curl http://localhost:3000/v1/messages \
  -H "Content-Type: application/json" \
  -H "anthropic-version: 2023-06-01" \
  -d '{
    "model": "gpt-6",
    "max_tokens": 1024,
    "system": "You are a concise assistant.",
    "messages": [{"role": "user", "content": "Say hello in French."}]
  }'
```

Response:

```json
{
  "id": "msg_...",
  "type": "message",
  "role": "assistant",
  "model": "gpt-6",
  "content": [{"type": "text", "text": "Bonjour."}],
  "stop_reason": "end_turn",
  "stop_sequence": null,
  "usage": {"input_tokens": 18, "output_tokens": 3}
}
```

Tool use:

- Request tools with `{"name", "description", "input_schema"}`.
- `tool_choice` accepts `{"type":"auto"}`, `{"type":"any"}`, `{"type":"tool","name":"..."}` and `{"type":"none"}`.
- Tool calls are returned as `{"type":"tool_use","id","name","input"}` blocks with `stop_reason: "tool_use"`.
- Send results back as `{"type":"tool_result","tool_use_id","content"}` blocks in the next user message.
- Images support base64 and URL sources; base64 is uploaded to the browser.
- Streaming uses `message_start`, `content_block_start`, `content_block_delta`, `content_block_stop`, `message_delta` and `message_stop`.
- `POST /v1/messages/count_tokens` returns `{"input_tokens": n}`.

---

## Ollama API

```bash
# list models
curl http://localhost:3000/api/tags

# chat
curl http://localhost:3000/api/chat \
  -H "Content-Type: application/json" \
  -d '{
    "model": "gpt-6",
    "stream": false,
    "messages": [{"role": "user", "content": "Hello"}]
  }'

# generate
curl http://localhost:3000/api/generate \
  -H "Content-Type: application/json" \
  -d '{"model":"gpt-6","prompt":"Hello","stream":false}'

# show
curl http://localhost:3000/api/show \
  -H "Content-Type: application/json" \
  -d '{"model":"gpt-6"}'
```

- The model appears as `gpt-6:latest`.
- `stream` defaults to `true`, as in Ollama. Streaming uses newline-delimited JSON.
- `tools` are accepted in Ollama function-tool shape.
- `options.temperature`, `options.num_predict` and `options.stop` are respected where they map to prompt behavior.
- `/api/embeddings` and `/v1/embeddings` return `501`: this gateway drives a chat site, not an embedding model.

Ollama-compatible SDKs and clients can use the host directly. The official Ollama CLI also expects model-pull and blob endpoints, so prefer API clients or point it at a real Ollama daemon when you need the full CLI workflow.

---

## CLI and IDE setup

| Client | Base URL | Notes |
| --- | --- | --- |
| **Codex CLI** | `http://localhost:3000/v1` | Use `wire_api = "responses"` |
| **Claude Code** | `http://localhost:3000` | Anthropic Messages; keep the `/v1` suffix off the base |
| **Cline / Roo Code** | `http://localhost:3000/v1` | OpenAI-compatible; model `gpt-6`; any API key if auth is off |
| **Continue** | `http://localhost:3000/v1` | `provider: openai`, model `gpt-6` |
| **OpenAI SDKs** | `http://localhost:3000/v1` | `apiKey: "not-needed"` when auth is off |
| **Anthropic SDKs** | `http://localhost:3000` | `baseURL` including `/v1` depends on the SDK |
| **Ollama clients** | `http://localhost:3000` | Native `/api/*` endpoints |

### Codex CLI

`~/.codex/config.toml`:

```toml
model = "gpt-6"
model_provider = "gateway"

[model_providers.gateway]
name = "AI Gateway"
base_url = "http://localhost:3000/v1"
env_key = "GATEWAY_API_KEY"
wire_api = "responses"
```

```powershell
$env:GATEWAY_API_KEY = "not-needed"   # or your AUTH_TOKEN
codex
```

### Claude Code

```bash
export ANTHROPIC_BASE_URL=http://localhost:3000
export ANTHROPIC_AUTH_TOKEN=not-needed   # or your AUTH_TOKEN
claude
```

If your version of Claude Code insists on `ANTHROPIC_API_KEY`, set it to the same value. When `AUTH_TOKEN` is empty, any non-empty value is accepted.

### Continue

```yaml
models:
  - name: GPT-6 via AI Gateway
    provider: openai
    model: gpt-6
    apiBase: http://localhost:3000/v1
    apiKey: not-needed
```

### OpenAI Python SDK

```python
from openai import OpenAI

client = OpenAI(base_url="http://localhost:3000/v1", api_key="not-needed")
reply = client.chat.completions.create(
    model="gpt-6",
    messages=[{"role": "user", "content": "Hello"}],
)
print(reply.choices[0].message.content)
```

### OpenAI Node SDK

```js
import OpenAI from 'openai';

const client = new OpenAI({ baseURL: 'http://localhost:3000/v1', apiKey: 'not-needed' });
const reply = await client.chat.completions.create({
  model: 'gpt-6',
  messages: [{ role: 'user', content: 'Hello' }],
});
console.log(reply.choices[0].message.content);
```

---

## Context, tokens and auto-compaction

- Budget: `CONTEXT_BUDGET_TOKENS` (default 96,000 estimated tokens).
- Trigger: `CONTEXT_TRIGGER` (default 90%).
- Tail retained: `CONTEXT_KEEP_RATIO` (default 38%).
- When triggered, older turns are summarized by the engine, replaced with a compact memory block, and the live tab is reseeded.
- **Tokens Saved** is the estimated difference between the old context and the compacted context; **Tokens Used** accumulates prompt and completion estimates per message.
- All-time totals persist in `usage.json`; per-chat usage appears in the context popover.
- `API_MAX_MESSAGES` caps pathological API histories while preserving system prompts and avoiding orphaned tool results.

Compaction is lossy by design. If a detail must survive, restate it after compaction or keep the conversation below the trigger.

---

## Testing

All protocol and UI tests run offline against the mock engine. They are isolated: each run uses a random port and its own `test/tmp/` stores, and never reads or writes `./profile`, `.env`, `chats.json`, `settings.json` or `usage.json`.

```bash
npm test             # API protocol suite (mock engine)
npm run test:api     # same suite
npm run test:ui      # Playwright UI smoke test (desktop + mobile)
npm run test:all     # both
npm run smoke        # deployment check against a running gateway (quick mode)
npm run test:live    # live smoke test; requires `npm start` in another terminal
```

The API suite currently runs **120 checks** and covers:

- Model catalog, aliases, metadata, capabilities and health flags.
- OpenAI chat completions, streaming, usage chunks, tools, `tool_choice` variants and model-alias echo.
- Stop sequences, data-URL vision requests, `X-Model-Served`, error shapes and usage accounting.
- Session continuity with prefix deltas and tool follow-ups.
- Responses API non-stream, streaming, `previous_response_id` chaining, function calls, retrieval and token counting.
- Anthropic Messages, tools, streaming events and `count_tokens`.
- Ollama tags, show, chat, generate, tool calls, `ps`, version and embeddings `501`.
- `AUTH_TOKEN` rejection/acceptance and `CORS_ALLOW` preflight behavior.

The UI suite checks the desktop shell, streaming chat, token counters, context popover, API panel tabs, the two-step tool-call demo, mobile sidebar, mobile modal fit and horizontal overflow. Screenshots are written to `test/ui-*.png`.

Live smoke test:

```powershell
npm start
# in another terminal
npm run test:live -- 3000 "Reply with exactly: pong"
```

Deployment smoke test (quick mode does not call the upstream):

```bash
node vps/smoke.js http://127.0.0.1:3000 "$AUTH_TOKEN"
node vps/smoke.js http://127.0.0.1:3000 "$AUTH_TOKEN" --full
```

`--full` adds a real non-streaming and streaming completion; it can fail independently when the upstream guest session is rate-limited. Inside the Docker stack, run `docker compose exec gateway node vps/smoke.js`.

Set `ENGINE_MOCK=1` to run the server without a browser or network.

---

## Project layout

```text
.
├── server.js             Express server, queues, API protocols, persistence
├── driver.js             Playwright driver, mobile selectors, mock engine
├── tools.js              Tool normalization, prompt protocol, parser, wire helpers
├── context.js            Token estimation, budgeting, compaction plans
├── models.js             GPT-6 catalog entry and SVG
├── env.js                Zero-dependency .env loader
├── public/
│   ├── index.html        UI shell and modals
│   ├── app.js            UI state, SSE streaming, API panel, service worker
│   ├── style.css         Dark theme, responsive layout
│   ├── manifest.webmanifest
│   ├── sw.js             Offline shell, API bypass
│   ├── icon.svg          App icon
│   ├── icon-192.png
│   ├── icon-512.png
│   └── vendor/           Vendored Markdown + highlight.js assets
├── test/
│   ├── api-test.js       Protocol test suite (mock engine)
│   ├── ui-test.js        Browser UI test (mock engine)
│   ├── make-icons.js     Renders PNG icons from icon.svg
│   └── smoke.js          Live SSE smoke test
├── docs/                 README screenshots
├── vps/                  Docker, systemd, Caddy/nginx, backups and VPS guide
├── .env.example
├── run.bat               Windows launcher
└── run.sh                macOS / Linux launcher
```

---

## Troubleshooting

**The browser does not start**

- Run with `HEADED=1` and read the driver log.
- Close other programs using `./profile` (another gateway instance, a browser launched with that profile).
- On Linux without Edge/Chrome: `npm run install:browser`.
- If Edge is installed in a non-standard place, install Chrome or the bundled Chromium.

**The site asks for a login or shows a challenge**

- Run once with `HEADED=1`, sign in or complete the challenge, then restart.
- Check `CHATGPT_EMAIL` / `CHATGPT_PASSWORD` if you expect automatic login.
- Delete `./profile` only if you are willing to sign in again.

**Empty replies or `empty_reply`**

- The upstream may be rate-limiting guests, or the page may have changed its DOM.
- Try `HEADED=1` and send a message manually in the window.
- Increase `RATE_LIMIT_RETRIES` / `RATE_LIMIT_BASE_DELAY_MS`, or sign in.
- If the site’s markup changed, update the selectors at the top of `driver.js`.

**“Model doesn't support tool calling” in an IDE**

- Confirm the client is pointed at `http://localhost:3000/v1`, not at the upstream site.
- Use model `gpt-6` (or any alias — the gateway accepts it).
- Open the UI API panel and run **Test tool calling**. If that round trip works, the gateway is fine and the IDE is using a different endpoint or an old model cache.
- Some clients require a non-empty API key even when `AUTH_TOKEN` is empty; set a dummy value.
- Use `tool_choice: "required"` if the model keeps answering in prose.

**Port already in use**

- Set `PORT=3001` in `.env` or the environment.
- On Windows: `Get-NetTCPConnection -LocalPort 3000` to find the process.

**Streaming stops midway**

- Check the server log and browser process. The upstream may have rate-limited or the tab may have crashed.
- Retry the request; the gateway re-seeds the conversation.

**Token counts look low or high**

- They are character-based estimates. The site’s tokenizer is not exposed. Use them for budgeting, not exact billing.

**PWA shows stale files**

- The service worker is network-first for the app shell, but you can unregister it in DevTools → Application → Service Workers and reload.

---

## Limitations and fair use

- **Not an official API.** The upstream site can change its DOM, rate limits, model routing or terms at any time.
- **No quota bypass.** Guest limits, login walls, captchas and rate limits are surfaced, not defeated. Heavy use may get the profile throttled or blocked.
- **Tool calling is emulated.** It is reliable when the model cooperates, but it is not native function calling. Very small models or strict schemas can fail.
- **Token counts are approximate.**
- **Context compaction is lossy.**
- **Single profile.** Only one gateway instance can use `./profile` at a time. A VPS deployment is single-tenant.
- **One browser context.** Requests are queued; parallel API calls serialize through the same driver.
- **No embeddings, audio transcription or image generation endpoints.**
- **Not affiliated with OpenAI, Anthropic, Ollama, Microsoft, Google or any client vendor.**

Use it for personal experimentation and local tooling. Respect the upstream site’s terms, your account, and applicable law.

---

## Security

- Set `AUTH_TOKEN` before binding to anything other than `127.0.0.1`; the server refuses to start otherwise. Anyone with access can spend your session, read chats and drive the browser.
- Keep `CORS_ALLOW=0` unless a browser app on another origin genuinely needs API access.
- Treat `profile/`, `chats.json`, `settings.json`, `usage.json` and `.env` as secrets. They are git-ignored.
- The gateway does not fetch arbitrary remote image URLs; uploads are data URLs. This avoids a trivial SSRF path, but the driven browser still loads the upstream site.
- Prompt injection is possible through any content the model reads. Tools run in the client, not in the gateway; validate tool arguments on your side.
- The gateway is a single-tenant service, not hardened multi-tenant infrastructure. For a public VPS, use the [`vps/`](vps/) stack: `AUTH_TOKEN`, Caddy/nginx with TLS, a firewall that exposes only 22/80/443, and the VNC login flow on loopback only. See the [security checklist](vps/README.md#security-checklist).

---

## Credits

Built and maintained by **Gc.idk (aka Gc1dk)** — [github.com/gc1dk](https://github.com/gc1dk).

Repository: [github.com/gc1dk/chatgpt-proxy](https://github.com/gc1dk/chatgpt-proxy)

---

## License

MIT. See [LICENSE](LICENSE).

This project is provided as-is, with no warranty and no affiliation with any model or website vendor.
