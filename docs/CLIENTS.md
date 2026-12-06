# Connecting AI Clients to Synrex

Synrex is **client-agnostic**. Your machines, isolated Git worktrees, durable `systemd` tasks, local CLI agents, and external MCP mounts live on your own infrastructure—you can drive them from **Synrex's built-in Command Workbench** or **any MCP-capable client**.

---

## 1. Built-in Command Workbench (Zero External Client Required)

Every Synrex server includes a standalone owner Web Console with a built-in **Command** tab:

1. Start Synrex (`synrex serve` or `docker compose -f docker-compose.demo.yml up --build`).
2. Open `http://127.0.0.1:7676/console` (or your HTTPS Console URL) and sign in with your owner password.
3. Open the **Command** tab, create one or more parallel sessions, and select a provider:
   - **OpenAI / OpenAI-compatible** (OpenAI, DeepSeek, OpenRouter, vLLM, Ollama, LiteLLM)
   - **Anthropic** (Claude Messages API)
   - **Google Gemini** (Generative Language API)
4. Supply your API key in the browser (kept in memory only, never persisted to disk) or configure `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` / `GEMINI_API_KEY` / `SYNREX_COMMAND_API_KEY` in the Synrex service environment.

Tool calls execute directly through Synrex's in-process `MultiNodeRouter` and `ToolInvoker`—giving you full multi-host routing, isolated worktrees, durable tasks, `show_changes` diff cards, and local Codex/Claude delegation without relying on any third-party web chat platform.

---

## 2. Open WebUI / LibreChat (Self-Hosted BYO-API Frontends)

If you already run **Open WebUI** or **LibreChat** with your own API keys or local Ollama/vLLM models:

1. Ensure Synrex is reachable over HTTP loopback (local Docker network) or HTTPS.
2. Add Synrex's `/mcp` endpoint as a Streamable HTTP MCP server in Open WebUI (Settings → External Tools → MCP) or LibreChat (`librechat.yaml` `mcpServers`).
3. Authenticate using Synrex's OAuth 2.1 flow (unlock a temporary enrollment window in Console → **Enrollment** if enrollment is locked).

---

## 3. Claude Desktop, Cursor, and Local MCP Clients

For desktop MCP clients that support remote Streamable HTTP MCP servers with OAuth:
- **Endpoint URL:** `https://<your-synrex-domain>/mcp` (or `http://127.0.0.1:7676/mcp` for local testing)
- Complete the single-owner OAuth browser consent screen once; Synrex issues scoped bearer + refresh tokens stored in local SQLite.

---

## 4. ChatGPT (Developer Mode / Custom MCP Connector)

1. Expose Synrex over HTTPS (e.g., Cloudflare Tunnel or Tailscale Funnel).
2. In ChatGPT Settings → Apps & Connectors → Developer Mode, create a custom MCP connector pointing to `https://<your-synrex-domain>/mcp`.
3. Open the Console **Enrollment** tab briefly if new client registration is locked, complete OAuth login, then lock enrollment again.

---

## 5. Google Gemini (Connected Apps)

Synrex includes native Gemini Connected Apps OAuth linking and Gemini MCP schema flattening:
1. Expose Synrex over HTTPS.
2. Register `https://<your-synrex-domain>/mcp` in Gemini Connected Apps.
3. Complete owner OAuth linking; Synrex automatically detects the Gemini client profile and adapts tool schemas and response payloads while preserving all coordinator `workspaceId` / `taskId` handles.
