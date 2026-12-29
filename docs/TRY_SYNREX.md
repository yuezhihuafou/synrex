# Quickstart — Try Synrex Safely

Get Synrex running on a disposable repository in a few minutes. All data, credentials, and execution stay on machines you control.

Synrex targets V3.0 as a **Headless-First Personal Agent Execution Bus + Human-in-the-Loop Cockpit**. Wave 1 is a source/test-verified candidate, not proof that an installed release or remote fleet includes these paths. This checkout is version `0.5.2`.

External native AI hosts (**Antigravity / Codex / Claude / ChatGPT / Gemini**) are the primary brains and entrypoints. Ordinary small changes on one machine use the host's native fast path with no additional Synrex workflow friction. Synrex supplies cross-model blind review, isolated execution, verifiable evidence, persistent multi-machine scheduling, Codex ephemeral/auto-archive thread hygiene, and safe delivery.

The Web Console (`/console`) is the **Human-in-the-Loop approval and delivery Cockpit, cross-host engineering ledger, public-facing showcase, and mobile emergency entrypoint**. Existing discussion and BYO-API surfaces remain available; expanding a chat application is not the product direction. MCP returns trusted `consoleUrl` deep links such as `/console?run=wfr_...` or `/console?council=cnc_...`. Opening a link only selects and reads state; it never dispatches, approves, merges or cleans up.

## Prerequisites

- **Linux** (primary supported OS; macOS and Windows work for portable peer setups)
- **Node.js** `>=22.19 <27`
- **pnpm** `11.25.0` (only needed when building from source)
- **Git** and a Bash-compatible shell

## 1. Install

### Try the disposable Docker demo

From a fresh directory with Docker Compose v2 or later:

```bash
git clone https://github.com/yuezhihuafou/synrex.git
cd synrex
docker compose -f docker-compose.demo.yml up --build -d --wait
docker compose -f docker-compose.demo.yml exec -T synrex-demo node scripts/demo.mjs password
```

Open [the local console](http://127.0.0.1:7676/console) and use the generated password. Keep it private. The container has a disposable Git fixture, no host project mounts and no inherited model keys. Set `SYNREX_DEMO_PORT` before starting if port 7676 is busy. Use that port when opening the console. Remove the demo with `docker compose -f docker-compose.demo.yml down`.

### Build from source

Use Node.js 22.19+ on the 22.x line or Node.js 24, Git, npm and a Bash-compatible shell. The build uses pnpm 11.25.0. If native prebuilds are unavailable, install Python 3 and your platform's C++ build tools.

```bash
git clone https://github.com/yuezhihuafou/synrex.git
cd synrex
npx --yes pnpm@11.25.0 install --frozen-lockfile
npx --yes pnpm@11.25.0 build
node dist/cli.js --version
node dist/cli.js init
node dist/cli.js serve
```

For a local trial, choose ChatGPT, set the allowed root to a disposable project, and use `http://127.0.0.1:7676` as the base URL. Keep the generated password private. Check `node dist/cli.js doctor --connect` in a second terminal. Cloud clients require a separate HTTPS setup. To put the `synrex` and legacy `devspace` commands on your PATH, run `npm link` from the built checkout.

### Install an immutable release

From a checkout of the published tag, the installer reads the version from that checkout's package.json. It needs Node.js, npm/npx, Git, curl and tar. No source build is required.

```bash
git clone --depth 1 --branch v0.5.2 https://github.com/yuezhihuafou/synrex.git synrex-release
cd synrex-release
node deploy/portable-install.mjs --plan
node deploy/portable-install.mjs --stage
node deploy/portable-install.mjs --activate
```

Use the launcher in the printed prefix's `bin` directory for `init`, `serve` and `doctor --connect`. Activation selects the portable version without restarting a running service.

## 2. Select your first workspace

For a disposable Git project, use the included `examples/public-demo` fixture. It contains an intentional failing boundary test. Keep production repositories out of this trial.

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

## 5. Try Vibe Presets on a disposable repository

Custom **Vibe Presets** are thin compositions of existing `WorkflowRunPolicy`, steps and guardrails, not a new state machine. Resolution order is **built-in preset < user configuration < per-run overrides**, subject to protected isolation, approval and strict-sandbox constraints. Configure `workflows.defaultPreset` / `workflows.presets`; use `preset` and `presetOverrides` for a run.

| Preset | Built-in policy | Council for a new plan | Critic | Command/verify sandbox |
| --- | --- | --- | --- | --- |
| `vibe-fast` | `direct` | Skip | None by default | `none` |
| `vibe-pro` | `guarded-coding` | `fast` | Heterogeneous | `none` |
| `vibe-strict` | `guarded-coding` | `full` | Heterogeneous | `bwrap-workspace-write` |

All three retain a single Codex Worker, verified isolated worktree and L2 delivery approval. An already frozen Council `ExecutionContract` skips repeated Council: dispatch its `councilId` via `workflow_run(action="council_dispatch")` or `action="start"`, with round/digest checks where supplied. A Council result alone does not start a Worker.

For example, after opening a disposable workspace on a Wave 1 source build:

```json
{
  "workspaceId": "<returned-workspace-id>",
  "action": "start",
  "preset": "vibe-pro",
  "payload": { "goal": "Fix the fixture within its agreed scope and verify the result" }
}
```

This starts a read-only Council. Inspect and freeze its contract, then dispatch its returned `councilId`; follow the returned `consoleUrl` for evidence and human delivery actions. The `wfr_...` and `cnc_...` notation in this guide abbreviates real opaque IDs, not literal request values.

The delivery actions exposed by MCP `workflow_run` are only `delivery_preview` and `delivery_export_patch`; merge and cleanup are not MCP actions. L2/L3 approval gates reject `mcp_agent` with `APPROVAL_REQUIRES_HUMAN_CONSOLE` and a trusted Console Deep Link. Humans complete L2 approval and explicit fast-forward merge / conservative cleanup in the owner-authenticated, same-origin-checked Console. L3 still requires independently enforceable authorization; a Console link is not that authorization.

`sandboxProfile` covers command/verification steps, **not the entire CLI Worker**. `vibe-fast` / `vibe-pro` default to `none`; `vibe-strict` defaults to `bwrap-workspace-write`, fails closed when unavailable, and cannot be downgraded by a preset override.

## Next Steps

- Review **[Security Model](SECURITY_MODEL.md)** before granting access to real repositories or production hosts.
- Add a second machine with **[Multi-Node Architecture](multi-node-architecture.md)**.
- Expose local `stdio` MCP tools across nodes with **[External MCP Mounts](MCP_MOUNTS.md)**.
- Delegate parallel work to local CLI agents with **[Local Agent Daemon](local-agent-daemon.md)**.
