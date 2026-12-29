# Compact runtime and persistent deployment

This personal fork keeps the upstream DevSpace MCP server and adds bounded
model-facing command output while preserving full execution logs locally.

## Command output behavior

Both supported command surfaces are covered:

- the Claude-style `bash` tool in `src/pi-tools.ts`
- the process-based `exec_command` / `write_stdin` tools

Full output is stored locally under:

```text
~/.local/share/devspace/runs/YYYY-MM-DD/<runId>/
```

Long-running process sessions keep the same `runId` across `write_stdin` polls.
The MCP-visible result uses a **Compact Wire v3** receipt: only fields needed
for the next decision are returned by default, while complete execution state
and output stay local behind `runId` / `taskId` handles.

This is deliberately independent of tool-call count. Agents may inspect and
verify as often as needed; the optimization target is model-context bytes per
call, not fewer calls.

On the Codex-compatible tool surface, command and poll wait budgets are managed
by Synrex instead of exposed as model-controlled arguments. Non-interactive
commands use a durable local runner when the built runner is available. A long
durable command returns after a short bounded wait with a high-entropy `taskId`
plus the local `runId`, continues outside the Synrex server process, and keeps
writing `task.json`, `output.log`, and finally `meta.json` under the same run
directory. On Linux with a working user systemd manager the runner is launched
as a separate transient user service, so restarting Synrex does not stop the
command.

The local task lifecycle mirrors the MCP Tasks extension. The compatibility
tools `task_get`, `task_update`, and `task_cancel` correspond to `tasks/get`,
`tasks/update`, and `tasks/cancel` while the connected host does not advertise
`io.modelcontextprotocol/tasks`. `task_update` is currently a reserved
compatibility surface: the shell runner has no structured input channel and
therefore does not claim to resume `input_required` work. Task states retain
the extension vocabulary `working`, `input_required`, `completed`,
`cancelled`, and `failed` for wire/history compatibility. Durable
local state still stores timestamps, TTL, output counters, and detailed errors.
Default `task_get` responses expose only a compact receipt plus a semantic
`revision`; pass `detail=true` when full metadata is actually needed. A command
that exits non-zero is still `completed` with `isError=true`; `failed` is
reserved for task/infrastructure failures.

For ChatGPT conversations, Synrex remembers the last semantic revision it
returned for each task. Repeated `task_get` calls are not suppressed or blocked;
when nothing meaningful changed they return an `unchanged` receipt instead of
repeating the full state. Heartbeats alone do not change the semantic revision.
New task IDs use compact 64-bit random handles; older UUID-form task IDs remain
readable for compatibility.

Terminal tasks write a small completion notification scoped to the workspace
root. Re-opening the same project from a later conversation surfaces only the
pending task handle and terminal state; `task_get` resolves the rest. Calling
`task_get` on a terminal task acknowledges its notification. There is
deliberately no task-list operation.

`devspace-log meta <runId>` is the compact status view. While a durable task is
running, it projects the useful state from `task.json`; after completion it
projects the useful fields from `meta.json`. Use `devspace-log meta-full
<runId>` only when command/cwd/path/PID/hash-level diagnostics are needed.

Interactive/TTY commands keep the existing process-session path and may return
a `sessionId`. `process_status` is non-blocking for those sessions, and
`write_stdin` remains available for actual process interaction, Ctrl-C, PTY
resize, and compatibility output collection. An empty compatibility poll
returns immediately.

Additional output can be requested with:

```text
devspace-log read <runId> <start> <count>
devspace-log tail <runId> [lines]
devspace-log grep <runId> <pattern>
devspace-log bytes <runId> <offset> <length>
devspace-log meta <runId>
devspace-log meta-full <runId>
```

`exec_command` handles these `devspace-log` forms internally; they are not
external executables that must be installed on the host.

## Retention

By default, run logs are retained for up to 30 days and the store targets a
2 GiB maximum. The limits can be changed with:

```text
DEVSPACE_COMPACT_LOG_RETENTION_DAYS
DEVSPACE_COMPACT_LOG_MAX_BYTES
```

Cleanup operates on individual runs, oldest first. The run that just completed
is protected from its own cleanup pass, so a single run larger than the byte
limit may temporarily exceed the limit; older runs are removed first.

## Persistent user service

For a **first installation only**, with no existing `devspace.service`:

```bash
bash deploy/install-user-service.sh
```

The installer refuses to run when an existing user service is present or
active. For a fresh installation, it installs dependencies, builds `dist/`,
writes a concrete `~/.config/systemd/user/devspace.service`, stops the old
transient compact service, and enables/starts the persistent service. It is
**not an upgrade tool** for an existing single-owner installation; use a
verified pinned release with state backup and automatic rollback instead.

**Historical workflow, no longer valid for the pinned single-owner service:**
an earlier setup reloaded every source change with the following command:

```bash
pnpm deploy:live
```

**Do not execute that command.** It is now disabled. The authoritative coordinator
service executes a separately pinned immutable release; restarting it from a
mutable checkout would break source provenance and rollback guarantees.
Run `pnpm release:source-check` only when preparing a reproducible, Git-clean
candidate. A dirty checkout must fail this gate. Run the candidate through
`scripts/probe-reliable-release.ts` with disposable state and a real
authenticated OAuth/MCP request, then back up owner state and promote via the
reviewed `deploy/activate-owner-release.sh` procedure. A passing source build
does not authorize a production cutover.

The existing live check can be run independently with `pnpm schema:probe-live`.
It prints the tool mode, exact tool list, and a bounded schema fingerprint; it
creates and removes its short-lived OAuth probe client automatically.

On the first install, an existing service unit is preserved as:

```text
~/.config/systemd/user/devspace.service.pre-personal-fork
```

The Cloudflare Tunnel remains a separate service. Use
`deploy/systemd/cloudflared-devspace.service.example` as the version-controlled
unit template; keep the tunnel token out of Git.

## Rollback

If the installer saved a pre-fork service, restore and restart it with:

```bash
bash deploy/rollback-user-service.sh
```

The repository is marked as a private npm package to prevent accidentally
publishing the personal fork under the upstream package identity.

Do not commit `~/.devspace/auth.json`, Cloudflare tokens, generated
`node_modules/`, `dist/`, or local run logs.
