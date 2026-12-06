import { createHash, randomUUID } from "node:crypto";
import { createWriteStream, existsSync } from "node:fs";
import { readFile, realpath, rename, unlink, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { resolveShellCommand } from "./process-platform.js";
import { pruneRunStore } from "./compact-runtime/retention.js";
import type { DurableTaskState, DurableTaskStatus } from "./durable-task-model.js";
import { commitDurableTaskState } from "./durable-task-state.js";
import { recordTaskTrace, type TaskTraceContext } from "./task-trace.js";
import { errorCategory } from "./trace-stages.js";

const TASK_HEARTBEAT_MS = 5_000;

export interface DurableTaskRequest {
  schemaVersion: 2;
  taskId: string;
  runId: string;
  workspaceId: string;
  requestId?: string;
  unitName?: string;
  command: string;
  cwd: string;
  root: string;
  runRoot: string;
  outputPath: string;
  taskPath: string;
  metaPath: string;
  notificationPath: string;
  activePath: string;
  startedAt: string;
  ttlMs: number | null;
  env: Record<string, string>;
  trace?: TaskTraceContext;
}

export interface DurableTaskRunnerOptions {
  writeTaskState?: (taskPath: string, value: DurableTaskState) => Promise<void | DurableTaskState>;
}

async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  const temporary = path + ".tmp-" + process.pid + "-" + randomUUID();
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, path);
}

async function writeCompletionNotification(
  request: DurableTaskRequest,
  status: "completed" | "cancelled" | "failed",
  statusMessage: string,
): Promise<void> {
  const latest = JSON.parse(await readFile(request.taskPath, "utf8")) as DurableTaskState;
  const authoritativeStatus = ["completed", "failed", "cancelled"].includes(latest.status)
    ? latest.status as "completed" | "failed" | "cancelled" : status;
  await writeJsonAtomic(request.notificationPath, {
    schemaVersion: 1,
    taskId: request.taskId,
    root: request.root,
    runId: request.runId,
    status: authoritativeStatus,
    statusMessage: latest.statusMessage ?? statusMessage,
    lastUpdatedAt: new Date().toISOString(),
  });
}

function countNewlines(buffer: Buffer): number {
  let total = 0;
  for (let index = 0; index < buffer.length; index += 1) {
    if (buffer[index] === 0x0a) total += 1;
  }
  return total;
}

export async function runDurableTask(
  requestPath: string,
  options: DurableTaskRunnerOptions = {},
): Promise<number> {
  const request = JSON.parse(await readFile(requestPath, "utf8")) as DurableTaskRequest;
  const trace = (event: import("./diagnostic-trace.js").DiagnosticEvent, fields: Record<string, unknown> = {}) =>
    recordTaskTrace(path.dirname(request.taskPath), event, { ...request.trace, taskId: request.taskId, runId: request.runId, ...fields });
  trace("task_runner_started", { queuedMs: Math.max(0, Date.now() - Date.parse(request.startedAt)) });
  await unlink(requestPath).catch(() => undefined);

  const startedAtMs = Date.parse(request.startedAt);
  const hash = createHash("sha256");
  let bytes = 0;
  let newlines = 0;
  let lastByte: number | null = null;
  let lastActivityAtMs = Number.isFinite(startedAtMs) ? startedAtMs : Date.now();
  let childPid: number | undefined;
  let requestedSignal: NodeJS.Signals | undefined;
  let digest: string | undefined;
  let outputEnded = false;
  let outputBackpressured = false;
  let stateWriteChain = Promise.resolve();
  const output = createWriteStream(request.outputPath, { flags: "a", mode: 0o600 });
  const outputSources: Array<{ pause(): unknown; resume(): unknown }> = [];
  const cancelPath = path.join(path.dirname(request.taskPath), "cancel.requested");

  const state = async (
    status: DurableTaskStatus,
    extra: Partial<DurableTaskState> = {},
  ): Promise<DurableTaskState> => {
    const now = Date.now();
    const value = {
      schemaVersion: 2,
      taskId: request.taskId,
      status,
      statusMessage: status === "working" ? "Command is running." : undefined,
      createdAt: request.startedAt,
      lastUpdatedAt: new Date(now).toISOString(),
      ttlMs: request.ttlMs,
      workspaceId: request.workspaceId,
      requestId: request.requestId,
      runId: request.runId,
      command: request.command,
      cwd: request.cwd,
      root: request.root,
      outputPath: request.outputPath,
      lastActivityAt: new Date(lastActivityAtMs).toISOString(),
      runnerPid: process.pid,
      childPid,
      unitName: request.unitName,
      outputBytes: bytes,
      outputLines: bytes === 0 ? 0 : newlines + (lastByte === 0x0a ? 0 : 1),
      ...extra,
    } satisfies DurableTaskState;
    const writeTaskState = options.writeTaskState
      ?? commitDurableTaskState;
    const writeAttempt = stateWriteChain
      .catch(() => undefined)
      .then(async () => await writeTaskState(request.taskPath, value)
        ?? JSON.parse(await readFile(request.taskPath, "utf8")) as DurableTaskState);
    stateWriteChain = writeAttempt.then(() => undefined, () => undefined);
    return writeAttempt;
  };

  const append = (chunk: Buffer): void => {
    if (chunk.length === 0 || outputEnded) return;
    if (bytes === 0) trace("task_first_output", { elapsedMs: Math.max(0, Date.now() - startedAtMs) });
    const accepted = output.write(chunk);
    hash.update(chunk);
    bytes += chunk.length;
    newlines += countNewlines(chunk);
    lastByte = chunk[chunk.length - 1] ?? lastByte;
    lastActivityAtMs = Date.now();
    if (!accepted && !outputBackpressured) {
      outputBackpressured = true;
      for (const source of outputSources) source.pause();
      output.once("drain", () => {
        outputBackpressured = false;
        if (outputEnded) return;
        for (const source of outputSources) source.resume();
      });
    }
  };

  const endOutput = async (): Promise<void> => {
    if (outputEnded) return;
    outputEnded = true;
    await new Promise<void>((resolve, reject) => {
      output.end((error?: Error | null) => error ? reject(error) : resolve());
    });
  };

  const finalHash = (): string => {
    digest ??= hash.digest("hex");
    return digest;
  };

  const cancelBeforeLaunch = async (): Promise<number> => {
      await endOutput();
      const finishedAtMs = Date.now();
      const finishedAt = new Date(finishedAtMs).toISOString();
      const message = "Task cancelled before command launch.";
      await writeJsonAtomic(request.metaPath, {
        schemaVersion: 1,
        runId: request.runId,
        command: request.command,
        cwd: request.cwd,
        root: request.root,
        startedAt: request.startedAt,
        finishedAt,
        durationMs: Math.max(0, finishedAtMs - (Number.isFinite(startedAtMs) ? startedAtMs : finishedAtMs)),
        isError: true,
        exitCode: null,
        signal: "SIGTERM",
        outputBytes: 0,
        outputLines: 0,
        sha256: finalHash(),
        outputPath: request.outputPath,
        logError: null,
        recoveredUpstreamFullOutput: false,
        upstreamFullOutputPath: null,
      });
      await state("cancelled", {
        statusMessage: message,
        finishedAt,
        exitCode: null,
        signal: "SIGTERM",
        outputBytes: 0,
        outputLines: 0,
      });
      await writeCompletionNotification(request, "cancelled", message)
        .then(() => trace("task_notification", { outcome: "ok" }), (error) => trace("task_notification", { outcome: "error", errorCategory: errorCategory(error) }));
      trace("task_finished", { outcome: "error", errorCategory: "cancelled", signal: "SIGTERM", outputBytes: 0 });
      await unlink(request.activePath).catch(() => undefined);
      return 143;
  };

  try {
    if (existsSync(cancelPath)) return cancelBeforeLaunch();
    const launchState = await state("working", { statusMessage: "Starting command." });
    // Reconciliation or launch failure may already have terminalized a queued
    // task. A refused state transition must also prevent the command's effects.
    if (launchState.status !== "working") {
      await endOutput();
      trace("task_finished", { outcome: "error", errorCategory: "launch_already_terminal", status: launchState.status });
      return launchState.exitCode ?? launchState.result?.exitCode
        ?? (launchState.status === "completed" ? 0 : launchState.status === "cancelled" ? 143 : 1);
    }
    const shell = resolveShellCommand(request.command, process.platform, request.env);
    const { spawn } = await import("node:child_process");
    // The manager may request cancellation while the initial state write awaits I/O.
    // Keep the final check immediately adjacent to the synchronous spawn.
    if (existsSync(cancelPath)) return cancelBeforeLaunch();
    const spawnOptions = {
      cwd: request.cwd,
      env: request.env,
      stdio: ["ignore", "pipe", "pipe"] as ["ignore", "pipe", "pipe"],
      windowsHide: true,
    };
    // Let Node pass the raw command string to cmd.exe with its required outer quotes.
    const child = process.platform === "win32"
      ? spawn(request.command, { ...spawnOptions, shell: shell.executable })
      : spawn(shell.executable, shell.args, spawnOptions);
    childPid = child.pid;
    trace("task_spawned", { elapsedMs: Math.max(0, Date.now() - startedAtMs) });
    if (child.stdout) outputSources.push(child.stdout);
    if (child.stderr) outputSources.push(child.stderr);
    child.stdout?.on("data", (chunk: Buffer) => append(chunk));
    child.stderr?.on("data", (chunk: Buffer) => append(chunk));

    const completion = new Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      child.once("error", (error) => {
        append(Buffer.from(`${error.message}\n`, "utf8"));
      });
      child.once("close", (exitCode, signal) => resolve({ exitCode, signal }));
    });

    const forwardSignal = (signal: NodeJS.Signals) => {
      requestedSignal = signal;
      child.kill(signal);
    };
    const onTerm = () => forwardSignal("SIGTERM");
    const onInt = () => forwardSignal("SIGINT");
    process.once("SIGTERM", onTerm);
    process.once("SIGINT", onInt);
    await state("working");

    const heartbeat = setInterval(() => {
      void state("working").catch(() => undefined);
    }, TASK_HEARTBEAT_MS);
    heartbeat.unref();

    const result = await completion;

    clearInterval(heartbeat);
    process.off("SIGTERM", onTerm);
    process.off("SIGINT", onInt);
    await endOutput();

    const finishedAtMs = Date.now();
    const signal = result.signal ?? requestedSignal ?? null;
    const exitCode = result.exitCode;
    const finalStatus: DurableTaskStatus = signal
      ? "cancelled"
      : "completed";
    const outputLines = bytes === 0 ? 0 : newlines + (lastByte === 0x0a ? 0 : 1);
    const meta = {
      schemaVersion: 1,
      runId: request.runId,
      command: request.command,
      cwd: request.cwd,
      root: request.root,
      startedAt: request.startedAt,
      finishedAt: new Date(finishedAtMs).toISOString(),
      durationMs: Math.max(0, finishedAtMs - (Number.isFinite(startedAtMs) ? startedAtMs : finishedAtMs)),
      isError: Boolean(signal) || exitCode !== 0,
      exitCode,
      signal,
      outputBytes: bytes,
      outputLines,
      sha256: finalHash(),
      outputPath: request.outputPath,
      logError: null,
      recoveredUpstreamFullOutput: false,
      upstreamFullOutputPath: null,
    };
    await writeJsonAtomic(request.metaPath, meta);
    const terminalMessage = signal
      ? `Command cancelled by ${signal}.`
      : exitCode === 0
        ? "Command completed successfully."
        : `Command completed with exit code ${exitCode ?? "unknown"}.`;
    await state(finalStatus, {
      statusMessage: terminalMessage,
      finishedAt: meta.finishedAt,
      exitCode,
      signal,
      outputBytes: bytes,
      outputLines,
      result: signal
        ? undefined
        : {
            isError: exitCode !== 0,
            runId: request.runId,
            exitCode,
            signal,
            outputBytes: bytes,
            outputLines,
          },
    });
    trace("task_finished", { durationMs: meta.durationMs, outcome: meta.isError ? "error" : "ok", exitCode,
      signal, outputBytes: bytes, errorCategory: signal ? "cancelled" : exitCode !== 0 ? "command_exit" : undefined });
    await writeCompletionNotification(request, finalStatus, terminalMessage)
      .then(() => trace("task_notification", { outcome: "ok" }), (error) => trace("task_notification", { outcome: "error", errorCategory: errorCategory(error) }));
    await unlink(request.activePath).catch(() => undefined);
    await pruneRunStore({
      root: request.runRoot,
      now: finishedAtMs,
      protectRunId: request.runId,
    }).catch(() => undefined);
    return exitCode ?? (signal ? 128 : 1);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    trace("task_finished", { outcome: "error", errorCategory: errorCategory(error), durationMs: Math.max(0, Date.now() - startedAtMs) });
    append(Buffer.from(`${message}\n`, "utf8"));
    await endOutput().catch(() => undefined);
    const finishedAtMs = Date.now();
    const outputLines = bytes === 0 ? 0 : newlines + (lastByte === 0x0a ? 0 : 1);
    await writeJsonAtomic(request.metaPath, {
      schemaVersion: 1,
      runId: request.runId,
      command: request.command,
      cwd: request.cwd,
      root: request.root,
      startedAt: request.startedAt,
      finishedAt: new Date(finishedAtMs).toISOString(),
      durationMs: Math.max(0, finishedAtMs - (Number.isFinite(startedAtMs) ? startedAtMs : finishedAtMs)),
      isError: true,
      exitCode: 1,
      signal: null,
      outputBytes: bytes,
      outputLines,
      sha256: finalHash(),
      outputPath: request.outputPath,
      logError: null,
      recoveredUpstreamFullOutput: false,
      upstreamFullOutputPath: null,
    });
    await state("failed", {
      statusMessage: message,
      finishedAt: new Date(finishedAtMs).toISOString(),
      exitCode: 1,
      signal: null,
      outputBytes: bytes,
      outputLines,
      error: {
        code: -32603,
        message,
        data: { runId: request.runId },
      },
    }).catch(() => undefined);
    await writeCompletionNotification(request, "failed", message)
      .then(() => trace("task_notification", { outcome: "ok" }), (error) => trace("task_notification", { outcome: "error", errorCategory: errorCategory(error) }));
    await unlink(request.activePath).catch(() => undefined);
    return 1;
  }
}

async function isMainModule(): Promise<boolean> {
  if (!process.argv[1]) return false;
  try {
    const modulePath = await realpath(fileURLToPath(import.meta.url));
    const entrypointPath = await realpath(process.argv[1]);
    return modulePath === entrypointPath;
  } catch {
    return false;
  }
}

if (await isMainModule()) {
  const requestPath = process.argv[2];
  if (!requestPath) {
    console.error("usage: durable-task-runner <request.json>");
    process.exit(2);
  }
  process.exit(await runDurableTask(requestPath));
}
