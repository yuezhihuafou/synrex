[![CI](https://github.com/yuezhihuafou/synrex/actions/workflows/ci.yml/badge.svg)](https://github.com/yuezhihuafou/synrex/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Release](https://github.com/yuezhihuafou/synrex/releases)](https://github.com/yuezhihuafou/synrex/releases)

# Synrex — Personal Multi-Host Execution Mesh & Chat-First Multi-CLI Runtime (V2.4)

**Connect any AI to all your machines. One lightweight self-hosted execution runtime (zero Kubernetes, zero Redis) for blind multi-CLI discussions (Codex / Antigravity / Claude), isolated Git worktrees with anti-spiral Reset-and-Retry, durable `systemd` jobs, remote MCP mounts, and a mobile-first Chat Workspace (`/console`).**

**[Website](https://yuezhihuafou.github.io/synrex/)** · **[V2.4 Architecture](docs/ARCHITECTURE_V2.4.md)** · **[Quickstart](docs/TRY_SYNREX.md)** · **[Connect Any Client](docs/CLIENTS.md)** · **[Documentation Map](docs/README.md)** · **[Multi-Node Architecture](docs/multi-node-architecture.md)** · **[External MCP Mounts](docs/MCP_MOUNTS.md)** · **[Security Model](docs/SECURITY_MODEL.md)**

---

## Why Synrex?

Most coding agents today (Claude Code, Codex CLI, Gemini CLI, Cursor) are **single-machine, single-vendor, session-bound** tools. They shine when you are sitting at one laptop working linearly on one task.

Power users quickly hit a different workflow — **Supervisory Engineering**:
- Running **5–10 parallel workstreams** across a workstation, a GPU box, a Windows desktop, and remote servers.
- Discussing architecture, trade-offs, and debugging with a high-level reasoning session — then **dispatching bounded local workers** (Codex, Claude, OpenCode, Pi, Antigravity, ACP) in isolated Git worktrees to execute the edits.
- Launching long builds, benchmarks, or training runs that must **survive disconnects, browser refreshes, and closed terminals**.
- Reaching local `stdio` MCP tools (desktop GUI automation, internal databases, lab/hardware sensors) on the exact machine that owns them.
- Refusing to lock all of your machines, workflows, and state into a single AI vendor or web chat UI.

**Synrex is not another coding agent and not tied to one chat provider.** It is a **self-hosted, single-owner MCP & OAuth execution fabric** that owns durable state, workspaces, worktrees, multi-host routing, external MCP mounts, local agent delegation, and an independent Web Console — so any MCP-capable AI frontend (ChatGPT, Gemini, Claude, desktop clients, API frontends, or CLI tools) becomes a replaceable steering wheel.

```mermaid
flowchart LR
    subgraph Reasoning["Reasoning Plane (Any MCP Client)"]
        C1["ChatGPT / Gemini / Claude"]
        C2["Desktop / API / CLI Clients"]
    end

    subgraph Control["Synrex Coordinator + Web Console (Self-Hosted)"]
        Auth["Single-Owner OAuth 2.1 + MCP"]
        Router["Multi-Node Router & Sticky Leases"]
        Console["Standalone Web Console (Tasks, Traces, Metrics)"]
        Gov["Architecture Guardrails & Learning Store"]
    end

    subgraph Mesh["Your Execution Mesh"]
        N1["Linux Workstation\nWorktrees · systemd Tasks · Serena/LSP"]
        N2["GPU / Compute Node\nDurable Builds · Local Codex/Claude/Pi"]
        N3["Windows / Peer Nodes\nRemote MCP Mounts (agent-desktop, etc.)"]
    end

    C1 & C2 --> Auth
    Auth --> Router
    Router --> N1 & N2 & N3
    Console -. "Independent UI (no chat required)" .- Control
```

---

## Core Capabilities

### 1. Client-Agnostic MCP Control Plane
- Works with **ChatGPT**, **Gemini** (Connected Apps & Gemini MCP profile), **Claude**, and **Codex** over standard MCP with single-owner OAuth 2.1.
- Adapts tool surfaces per host while keeping all workspaces, durable tasks, worktrees, and receipts consistent underneath.

### 2. Multi-Node Execution Mesh
- Connect a primary coordinator with optional Linux, GPU, and Windows execution peers.
- **Sticky workspace and task pinning**: workspaces never silently migrate when a node goes `offline` or `draining`, preventing accidental replay of non-idempotent side effects.
- **Explicit host administration (`open_host`)**: inspect and operate authorized nodes without inventing a fake project path, with an opt-in least-privilege Linux administration adapter (`deploy/admin/`).

### 3. Durable Tasks & Compact Runtime
- **Crash-proof execution**: long-running commands detach into durable runners (Linux `systemd --user` transient units) with stable `taskId` / `runId` handles, bounded `task_wait`, and a Completion Mailbox.
- **Context-economical output**: bounded previews keep model context high-signal while full logs remain persisted on disk for on-demand `read`, `tail`, `grep`, and byte-range inspection.
- **Honest failure semantics**: nonzero shell exits are returned as structured data rather than disguised as transport crashes; interrupted writes surface as indeterminate instead of blindly replaying.

### 4. Isolated Git Worktrees & Local Agent Orchestration
- **Concurrent safety**: parallel sessions operate in isolated Git worktrees backed by `WorkspaceOperationGate` and single-shot aggregate diff checkpoints (`show_changes`).
- **Meta-harness for local CLIs**: delegate bounded multi-file work to local **Codex, Claude Agent SDK, Pi, OpenCode, Antigravity, Grok, or ACP** drivers with shared Context Packs, isolated writer boundaries, and SQLite-backed event/git evidence.

### 5. Remote External MCP Mounts (`mcp_mount`)
- Mount up to 16 local `stdio` or Streamable HTTP MCP servers per execution node (e.g., headless multi-agent `agent-desktop`, databases, internal tools).
- Synrex routes `mcp_mount` calls to the node that owns the active `workspaceId`, turning your personal mesh into a secure, owner-configured remote MCP gateway.

### 6. Chat-First Multi-CLI Workspace, Blind Design Council & Standalone Web Console
- **Chat-first zero-API-key Workspace (`/console`)**: pick any discovered Git/ROS2 folder inside `allowedRoots` (or Brainstorm mode), run blind Fisher-Yates anonymized multi-AI discussions (`codex` + `antigravity` + `claude`) with live incremental replies and multi-round follow-ups, then 1-click hand off to an isolated Git worktree with Reset-and-Retry, heterogeneous Critic review, inline diffs, and L2 approval inside one thread.
- **Optional BYO-API Workbench (`BYO-API` tab)**: open parallel supervisory sessions using your own **OpenAI / OpenAI-compatible (Ollama, vLLM, DeepSeek, OpenRouter), Anthropic Claude, or Google Gemini** API keys wired directly into Synrex's `MultiNodeRouter` and `ToolInvoker`.
- **Deterministic architecture checks** (`.devspace-architecture.json`): compare observed module dependencies against versioned architecture intent, backed by optional Serena/LSP semantic navigation.
- **Standalone observability**: inspect live `systemd` task units, node health, contract compatibility, worktree retention, MCP token/throughput telemetry, OAuth enrollment, and causal traces even when no chat session is active.

---

## When to Use Synrex (Honest Comparison)

| Tool / Approach | Best For | Where Synrex Fits Differently |
| :--- | :--- | :--- |
| **Claude Code / Codex CLI / Gemini CLI** | Fast, zero-setup coding in a local terminal on a single machine | Synrex is **not** a replacement for local CLIs — it sits **above** them to orchestrate multiple machines, run durable `systemd` jobs, isolate concurrent workstreams, and connect any cloud/desktop AI client |
| **Paperclip / OpenAI Symphony / Composio `agent-orchestrator`** | Ticket-driven autonomous PR factories (Linear/Jira → bot queues → PRs) | Synrex is built for **interactive human-in-the-loop supervision across real machines** (Linux + GPU + Windows + lab hardware), not blind ticket factories |
| **Coder** | Enterprise Terraform/Kubernetes cloud dev environments | Synrex is a **single lightweight Node.js binary** for your real personal machines — zero Kubernetes, zero Terraform |
| **OpenClaw / Autonomous Agent Runtimes** | Always-on autonomous personal assistants running their own API-billed agent loop via IM channels | Synrex is **engineering-first**: isolated Git worktrees, `show_changes` diff cards, architecture guardrails, and fail-closed non-idempotent task receipts |
| **Plain MCP Shell / Single-Host MCP Gateways** | Exposing quick local tools on one machine | Synrex adds **multi-node sticky routing**, durable crash-proof processes, compact log retrieval, local subagent orchestration, and an independent observability Console |
| **Upstream `Waishnav/devspace`** | Minimal, lightweight single-host MCP coding bridge | Synrex preserves MIT attribution and compatible `devspace` CLI aliases while extending into multi-node routing, durable tasks, `mcp_mount`, Gemini support, governance, and Console |

> **If you only code linearly on one laptop inside one CLI, stick with Claude Code or Codex CLI.** Reach for Synrex when you manage multiple machines, parallel supervisory sessions, long-running jobs, local MCP tools across hosts, or multiple AI clients.

---

## Quickstart

### Requirements
- **Linux** (primary production & release-gated platform; macOS and Windows supported for portable execution peers)
- **Node.js** `>=22.19 <27`
- **pnpm** `11.25.0` (when building from source)
- **Git** and a Bash-compatible shell (`ffmpeg` optional for media/image inspection)

### Try in 60 Seconds with Docker (Zero Risk Sandbox)

```bash
docker compose -f docker-compose.demo.yml up --build
# Open http://127.0.0.1:7676/console (default demo password: synrex-demo-local)
```

### Install from Source (Development)

```bash
git clone https://github.com/yuezhihuafou/synrex.git
cd synrex
corepack enable
corepack prepare pnpm@11.25.0 --activate
pnpm install --frozen-lockfile
pnpm build
npm link
```

### Initialize and Run

```bash
synrex init       # Select allowed project roots and single-owner auth
synrex doctor     # Verify environment, roots, and discovery health
synrex serve      # Start the MCP + OAuth server and Web Console
```

> `devspace` remains a compatible legacy CLI alias pointing to the exact same configuration and runtime.

### Install an Immutable Release (Recommended for Persistent Hosts)

```bash
node deploy/portable-install.mjs --plan --version 0.4.6
node deploy/portable-install.mjs --stage --version 0.4.6
node deploy/portable-install.mjs --activate --version 0.4.6
```

See [Quickstart Guide](docs/TRY_SYNREX.md), [Setup Guide](docs/setup.md), and [Portable Deployment](docs/PORTABLE_DEPLOYMENT.md) for local testing, remote HTTPS exposure (Cloudflare Tunnel / Tailscale Funnel), persistent `systemd --user` services, and multi-node enrollment.

---

## Security & Trust Boundaries

Synrex is **single-owner, self-hosted software** — there is no vendor cloud, shared hub, or telemetry server.

- **Important:** Workspace shell commands (`exec_command` / `bash`) run with your local OS user's permissions and are **not** a kernel sandbox. Treat allowed project roots and execution accounts accordingly.
- **Built-in safeguards:** Single-owner OAuth 2.1 with explicit enrollment controls, `allowedRoots` path enforcement, fail-closed non-idempotent task semantics, root-owned opt-in least-privilege Linux admin policy (`deploy/admin/`), and read-only default diagnostics.

Read the full threat model and hardening checklist in **[docs/SECURITY_MODEL.md](docs/SECURITY_MODEL.md)** before exposing an endpoint to the internet.

---

## Development & Verification

```bash
pnpm install --frozen-lockfile
pnpm dev:seed            # Isolated checkout-local dev state
pnpm typecheck
pnpm test
pnpm architecture:check
pnpm build
```

See [docs/development.md](docs/development.md) and [docs/README.md](docs/README.md) for the full documentation map.

---

## Relationship to Upstream & License

Synrex is an independently maintained MIT-licensed derivative of [Waishnav/devspace](https://github.com/Waishnav/devspace), preserving original copyright notices in [`LICENSE`](LICENSE) and provenance in [`NOTICE`](NOTICE). It is not an official DevSpace release.
