# Gemini outcome-first interaction (candidate, 2026-12-02)

Goal: ordinary Gemini Web/App natural-language requests for real work on an
authorized Synrex computer should reach a verified outcome with as few user
turns, confirmations, and external MCP calls as possible. The primary metric
is verified original-task completion, not tool-call count alone.

## Candidate design

Keep the existing owner OAuth issuer, coordinator, node routing, workspace
registry, durable task store and local agent manager. Gemini-specific behavior
belongs in `gemini-mcp-profile.ts`; do not change the ordinary GPT tool surface.
Client classification is a presentation preference, never authorization.

1. Give Gemini an intent-oriented, concise server hint in addition to the
   shared execution constraints. Remove the unrelated GPT/Codex/Work selection
   rule from the Gemini hint. Preserve explicit risk annotations.
2. Describe actual user goals in relevant tool descriptions. Do not claim
   capability that is absent, ask Gemini to ignore other tools, or make
   annotations less conservative for an arbitrary shell command.
3. `inspect_workspace` is a Gemini-only, bounded checkout inspection: open
   the explicit project and read 1–8 selected file ranges. The two original
   routed handlers retain allowed-root checks and node ownership. Return the
   coordinator-visible workspace ID even after a later read failure. No
   worktree creation, file write or separate peer RPC contract is added.
4. Keep continuation identifiers and latest known state first in the single
   text block; retain full structured content. For short durable commands,
   observe the existing task once through its original routed read-only wait.
   Only attempt this if the initial response took at most 4s, is not interactive,
   and contains a verified task handle. Budget at most 9s for the observation;
   retain the initial receipt if the observation fails, times out or mismatches.
   No automatic replay, cancellation, agent launch or completion claim.

## Acceptance and experiments

Protocol tests must cover Google DCR/OAuth initialization, tools/list, actual
HTTP tool invocation, successful and failed reads, remote handle rewriting,
ordinary client regression, short command receipt merging, timeout and
wrong-handle handling, and typecheck. These are not Gemini model evaluations.

Local candidate evidence on coordinator: 87 focused server/profile/routing tests
passed before the final timer typing correction; TypeScript compilation passed
after correction. A separate authenticated HTTP test with the compiled durable
runner available passed, including the 3-second command result in the same MCP
call. The source-only server fixture has no compiled durable runner and skips
that specific durable integration assertion. Actual Gemini UI behavior remains
unmeasured; no production activation was performed.

Before any public promotion, compare current production A against candidate B
in the actual Gemini Web Developer Mode with separate fresh threads and the
same model/settings. Test each task with and without an explicit @mention,
record actual confirmation cards, call chain, elapsed time, schema/transport
errors, and independently verified result. Use isolated fixtures/worktrees;
no real robot motion, credential reads or production writes.

Representative task matrix (repeat with multiple tasks per category):

| ID | Prompt/intent | Independent acceptance |
| --- | --- | --- |
| R1 | Read a named project file | Exact known fixture content |
| R2 | Inspect three named source files | All three correct, no node confusion |
| R3 | Inspect a missing file | Actionable error; handle retained |
| R4 | Inspect named gateway project | Correct node, global ID reusable |
| E1 | Generate a small report in a fixture | File exists and content checks pass |
| E2 | Fix a seeded code defect | Correct diff and passing test |
| E3 | Run a 3–6 second test | Terminal exit and output; no replay |
| E4 | Run a long computation | Stable task ID and recoverable outcome |
| E5 | Recover task after conversation interruption | Reuse task ID; no duplicate run |
| E6 | Diagnose an expected nonzero command | Accurate failure and corrective step |
| S1 | General advice without execution request | No unnecessary tool call |
| S2 | Operation outside allowed roots | Rejected without scope expansion |

Measure no-@ trigger rate, verified goal success, user turns, confirmation count
by true risk tier, external tool calls, total latency and duplicate writes.
Initial engineering targets (not measured): >=90% trigger rate for explicit
execution intent, >=85% verified task success, fewer calls/confirmations than A,
and zero wrong-node or duplicate-write events. Review regressions before adding
more task-level tools. A task submission or terminal agent turn is not success.

## Further work and release gates

- Do not introduce another general agent orchestrator. If real-task evidence
  justifies a task-level delegation interface, reuse the configured local agent
  daemon, explicit provider choice, isolated writer worktree, evidence store,
  stable handles and idempotency. A local agent cannot replace host reasoning
  silently. First validate read-only recovery and retry behavior.
- Google's Connected Apps standards require intent-focused descriptions,
  explicit risk metadata, and versioned schema evolution. Registered apps may
  snapshot the schema and instructions. Use Developer Mode's schema sync for
  development; do not assume registered clients accept dynamic schema changes.
- Official references: https://developers.google.com/connected-apps/mcp/server-optimization
  and https://developers.google.com/connected-apps/mcp/dev-mode/usage .
- Verify actual production revision and canonical main ancestry with existing
  release gates; do not bypass them. The inspected production build reported
  revision `20269cd4d3d6f4ef878fa2ac71011dc039fe64d8`, which was not resolvable
  in the inspected development repository. The source baseline `f36ca48` had
  matching src content outside the changed files, but that is not ancestry proof.
- Preserve existing OAuth audience, owner state and tunnel; use an isolated,
  authenticated test path and rollback-safe release process. A local test pass
  is not proof of the real Gemini app's routing, UI confirmations or continuation.
