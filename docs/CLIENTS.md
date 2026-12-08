# Connecting AI Clients & Supervising Synrex

Synrex is a **client-agnostic Personal Agent Execution Runtime (V2.1)**. Your machines, isolated Git worktrees, durable `systemd` tasks, persistent `WorkflowRuntime`, local CLI workers, and external MCP mounts live on your own infrastructure.

---

## Host Compatibility Matrix (Honest Expectations)

| Host / Entrypoint | Recommended Role | Notes |
| :--- | :--- | :--- |
| **Synrex Execution & Approval Cockpit (`/console`)** | **Primary mobile & desktop supervision** | Dispatch governed V2.1 `workflow_run` jobs using host subscription CLIs (zero API key), inspect DeliveryCards & colorized diffs, approve/reject L2 gates, and monitor leases. |
| **ChatGPT (Custom MCP) / Claude Desktop / Claude Code / Codex CLI / Cursor** | **Tier-1 Interactive Planning & MCP Hosts** | Reliable multi-turn MCP tool execution for planning, inspection, and dispatching `workflow_run` or local subagents across hosts. |
| **Open WebUI / LibreChat / Built-in BYO-API Tab** | **Optional BYO-API Fallback** | Runs full 20-tool routed MCP loops with your own OpenAI, Anthropic, Gemini, or local Ollama/vLLM endpoints. |
| **Google Gemini (Connected Apps)** | **Tier-2 Constrained Host (Coarse Dispatch Only)** | Google currently enforces strict per-call confirmations on non-read-only external MCP tools and mobile OAuth verification limits. **Do not run fine-grained multi-step file/shell loops from Gemini Connected Apps**; instead use a single coarse `workflow_run(action="start")` call or supervise directly from Synrex Cockpit (which can drive local `antigravity` / `agy` CLI natively without cloud confirmation popups). |

---

## 1. Synrex Execution & Approval Cockpit (Zero External Client or API Key)

1. Start Synrex (`synrex serve` or `docker compose -f docker-compose.demo.yml up --build`).
2. Open `http://127.0.0.1:7676/console` (or your HTTPS Console URL) and sign in with your owner password.
3. Click **`+ Dispatch Run`** to launch a governed V2.1 workflow:
   - Runs inside an **isolated Git worktree** by default (never mutating your main branch).
   - Uses your host's logged-in subscription CLI worker (`codex`, `claude`, `antigravity`) via `devspace-agentd` — no metered API key required.
   - Enforces scope guardrails (`maxDiffFiles`, `maxDiffLines`, `allowedPaths`), runs verification commands, optionally triggers heterogeneous Critic review (`Worker ≠ Critic`), and pauses at L2 approval gates when requested.
4. For optional BYO-API chat turns wired directly into Synrex's 20 routed MCP tools, switch to the secondary **BYO-API** tab.

---

## 2. ChatGPT, Claude Desktop, Codex CLI, Cursor, Open WebUI / LibreChat

- **Streamable HTTP MCP Endpoint:** `https://<your-synrex-domain>/mcp` (or `http://127.0.0.1:7676/mcp` locally)
- **Auth:** Single-owner OAuth 2.1 (if new-client registration is locked, open a temporary window in Console → **More ▾ → Enrollment**, complete sign-in once, then lock again).
- **Best practice to prevent model degradation:** Use the chat host for architecture, trade-offs, and final acceptance; delegate substantial multi-file coding loops via `workflow_run` or local subagents so rapid inner-loop tool calls stay local and zero-latency.

---

## 3. Google Gemini (Connected Apps) — Practical Guidance

Synrex automatically detects Gemini Connected Apps clients, cleans incompatible JSON Schema constructs (`cleanGeminiSchema`), and flattens structured handles into `content[0].text`. However, because Gemini's platform layer prompts frequently on external mutations and restricts mobile OAuth linking:
- Prefer **single-shot coarse delegation** (`workflow_run(action="start")`) over step-by-step remote editing;
- Inspect progress, diffs, and L2 approvals from the **Synrex Cockpit** on your phone.
