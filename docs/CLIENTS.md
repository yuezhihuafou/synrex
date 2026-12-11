# Connecting AI Clients & Supervising Synrex

Synrex targets V3.0 as a **Headless-First Personal Agent Execution Bus + Human-in-the-Loop Cockpit**. Wave 1 is verified in source/tests only; remote deployment and real-client acceptance remain separate. Package version remains `0.5.0`.

External native AI hosts (**Antigravity / Codex / Claude / ChatGPT / Gemini**) are the primary brains and entrypoints. Ordinary small changes on one machine use the host's native fast path with no additional Synrex workflow friction. Synrex supplies cross-model blind review, isolated execution, verifiable evidence, persistent multi-machine scheduling, Codex ephemeral/auto-archive thread hygiene, and safe delivery.

The Web Console (`/console`) is the **Human-in-the-Loop approval and delivery Cockpit, cross-host engineering ledger, public-facing showcase, and mobile emergency entrypoint**. Existing discussion and BYO-API surfaces remain available; expanding a chat application is not the product direction. MCP returns trusted `consoleUrl` deep links such as `/console?run=wfr_...` or `/console?council=cnc_...`. Opening a link only selects and reads state; it never dispatches, approves, merges or cleans up.

---

## Host Compatibility Matrix (Honest Expectations)

| Host / Entrypoint | Recommended Role | Notes |
| :--- | :--- | :--- |
| **Synrex Cockpit (`/console`)** | **Human approval, delivery and cross-host ledger** | Open the trusted MCP deep link to read a run or Council, then explicitly approve or deliver as the authenticated owner. Also serves as showcase and mobile emergency entrypoint. |
| **Antigravity / Codex / Claude / ChatGPT / Gemini** | **Tier-1 Interactive Planning & MCP Hosts** | Reliable multi-turn MCP tool execution for planning, inspection, and dispatching `workflow_run` (including `action="council"`) or local subagents across hosts. |
| **Open WebUI / LibreChat / Built-in BYO-API Tab** | **Optional BYO-API Fallback** | Runs full 20-tool routed MCP loops with your own OpenAI, Anthropic, Gemini, or local Ollama/vLLM endpoints. |
| **Google Gemini (Connected Apps)** | **Tier-2 Constrained Host (Coarse Dispatch Only)** | Google currently enforces strict per-call confirmations on non-read-only external MCP tools and mobile OAuth verification limits. **Do not run fine-grained multi-step file/shell loops from Gemini Connected Apps**; instead use a single coarse `workflow_run(action="start" | "council")` call or supervise directly from Synrex `/console` (which drives local `antigravity` / `agy` CLI natively without cloud confirmation popups). |

---

## 1. Host-to-Cockpit handoff

1. Use your native AI host for reasoning and ordinary local edits. Connect MCP when Synrex execution capabilities are needed.
2. Start a run or read-only Council through `workflow_run`. Use an existing frozen contract without another Council.
3. Open the returned `consoleUrl` and sign in as owner. Loading the link reads state only.
4. Inspect evidence, approve the protected L2 gate, then explicitly request fast-forward merge or conservative cleanup in Console. Patch export is also available through MCP.

Custom **Vibe Presets** are thin compositions of existing `WorkflowRunPolicy`, steps and guardrails, not a new state machine. Resolution order is **built-in preset < user configuration < per-run overrides**, subject to protected isolation, approval and strict-sandbox constraints. Configure `workflows.defaultPreset` / `workflows.presets`; use `preset` and `presetOverrides` for a run.

| Preset | Built-in policy | Council for a new plan | Critic | Command/verify sandbox |
| --- | --- | --- | --- | --- |
| `vibe-fast` | `direct` | Skip | None by default | `none` |
| `vibe-pro` | `guarded-coding` | `fast` | Heterogeneous | `none` |
| `vibe-strict` | `guarded-coding` | `full` | Heterogeneous | `bwrap-workspace-write` |

All three retain a single Codex Worker, verified isolated worktree and L2 delivery approval. An already frozen Council `ExecutionContract` skips repeated Council: dispatch its `councilId` via `workflow_run(action="council_dispatch")` or `action="start"`, with round/digest checks where supplied. A Council result alone does not start a Worker.

The delivery actions exposed by MCP `workflow_run` are only `delivery_preview` and `delivery_export_patch`; merge and cleanup are not MCP actions. L2/L3 approval gates reject `mcp_agent` with `APPROVAL_REQUIRES_HUMAN_CONSOLE` and a trusted Console Deep Link. Humans complete L2 approval and explicit fast-forward merge / conservative cleanup in the owner-authenticated, same-origin-checked Console. L3 still requires independently enforceable authorization; a Console link is not that authorization.

`sandboxProfile` covers command/verification steps, **not the entire CLI Worker**. `vibe-fast` / `vibe-pro` default to `none`; `vibe-strict` defaults to `bwrap-workspace-write`, fails closed when unavailable, and cannot be downgraded by a preset override.

---

## 2. ChatGPT, Claude Desktop, Codex CLI, Cursor, Open WebUI / LibreChat

- **Streamable HTTP MCP Endpoint:** `https://<your-synrex-domain>/mcp` (or `http://127.0.0.1:7676/mcp` locally)
- **Auth:** Single-owner OAuth 2.1 (if new-client registration is locked, open a temporary window in Console → **More ▾ → Enrollment**, complete sign-in once, then lock again).
- **Best practice to prevent model degradation:** Use the chat host for architecture, trade-offs, and final acceptance; delegate substantial multi-file coding loops via `workflow_run` or local subagents so rapid inner-loop tool calls stay local; no latency or productivity improvement is claimed without measurement.

---

## 3. Google Gemini (Connected Apps) — Practical Guidance

Synrex automatically detects Gemini Connected Apps clients, cleans incompatible JSON Schema constructs (`cleanGeminiSchema`), and flattens structured handles into `content[0].text`. However, because Gemini's platform layer prompts frequently on external mutations and restricts mobile OAuth linking:
- Prefer **single-shot coarse delegation** (`workflow_run(action="start")`) over step-by-step remote editing;
- Inspect progress, diffs, and L2 approvals from the **Synrex Cockpit** on your phone.
