# Quickstart — Try Synrex Safely

Get Synrex running on a disposable repository in a few minutes. All data, credentials, and execution stay on machines you control.

## Prerequisites

- **Linux** (primary supported OS; macOS and Windows work for portable peer setups)
- **Node.js** `>=22.19 <27`
- **pnpm** `11.25.0` (only needed when building from source)
- **Git** and a Bash-compatible shell

## 1. Install

### Option A: From Source
```bash
git clone https://github.com/yuezhihuafou/synrex.git
cd synrex
corepack enable
corepack prepare pnpm@11.25.0 --activate
pnpm install --frozen-lockfile
pnpm build
npm link
```

### Option B: Immutable Release Archive
```bash
node deploy/portable-install.mjs --plan --version 0.4.6
node deploy/portable-install.mjs --stage --version 0.4.6
node deploy/portable-install.mjs --activate --version 0.4.6
```

## 2. Initialize Against a Disposable Repo

Create or pick a disposable test directory first (such as `examples/public-demo`):

```bash
synrex init
synrex doctor
synrex serve
```

`synrex init` configures your permitted project roots (`allowedRoots`) and single-owner authentication. `synrex doctor` checks your environment, tool availability, and local endpoint health.

## 3. Connect Your AI Client

### Local / Loopback Testing (Fastest)
You can point any local MCP client (such as Claude Desktop, Codex CLI, or an MCP inspector) directly at your local endpoint (`http://127.0.0.1:7676/mcp`) without exposing anything to the internet.

### Remote Cloud AI Clients (ChatGPT, Gemini, Claude)
Remote clients require an HTTPS endpoint with valid TLS:
1. Expose your local Synrex port through a tunnel you control — for example:
   - **Quick evaluation**: `cloudflared tunnel --url http://127.0.0.1:7676` or **Tailscale Funnel** (`tailscale funnel 7676`).
   - **Persistent setup**: a named Cloudflare Tunnel or reverse proxy (see [Single-Owner Self-Hosted Operations](platform/SINGLE_OWNER_SELF_HOSTED.md)).
2. Register the HTTPS MCP URL in your AI client (ChatGPT Developer Mode / Connectors, Gemini Connected Apps, or Claude custom MCP connector) and complete the single-owner OAuth sign-in.

## 4. First End-to-End Exercise

1. Open the disposable fixture (`examples/public-demo`) via `open_workspace`.
2. Ask your AI client to inspect the failing test, apply a patch, re-run the test suite, and call `show_changes` to render the aggregate diff.
3. Try a longer command (e.g., `sleep 15 && echo done`) to see durable task detachment (`taskId` / `runId`) and open the **Web Console** in your browser to inspect live status and logs independently of the chat window.

## Next Steps

- Review **[Security Model](SECURITY_MODEL.md)** before granting access to real repositories or production hosts.
- Add a second machine with **[Multi-Node Architecture](multi-node-architecture.md)**.
- Expose local `stdio` MCP tools across nodes with **[External MCP Mounts](MCP_MOUNTS.md)**.
- Delegate parallel work to local CLI agents with **[Local Agent Daemon](local-agent-daemon.md)**.
