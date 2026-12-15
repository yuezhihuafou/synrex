import { randomBytes } from "node:crypto";
import { readBatch, validateBatchFiles } from "../batch-read.js";
import { waitForTaskChange } from "../durable-task-wait.js";
import { finalBarrierReceipt } from "../task-final-barrier.js";
import type { DurableTaskView } from "../durable-task-model.js";
import type { McpRegistrationTarget } from "../mcp-modern-server.js";
import { readRecoverableTaskIds, type MultiNodeRouter } from "./router.js";
import { pathWithinRoot, selectWorkspaceNode, type WorkspacePlacementRule } from "./placement.js";
import type { ControlPlaneStore } from "./store.js";
import { rewriteResultIdentities, rewriteResultIdentity } from "./result-identities.js";
import { hostWorkspaceResult, selectAdvertisedHostRoot } from "../host-workspace.js";

type ToolHandler = (input: Record<string, unknown>, extra: Record<string, unknown>) => unknown;

export function withMultiNodeRouting(
  target: McpRegistrationTarget,
  options: {
    router: MultiNodeRouter;
    store: ControlPlaneStore;
    localNodeId: string;
    placementRules?: readonly WorkspacePlacementRule[];
    projectBindings?: readonly { project: string; node: string; pathPrefix: string }[];
  },
): McpRegistrationTarget {
  return {
    registerTool: ((
      name: string,
      definition: unknown,
      handler: ToolHandler,
    ) => (target.registerTool as (...args: unknown[]) => unknown)(
      name,
      definition,
      async (input: Record<string, unknown>, extra: Record<string, unknown>) => {
        if (name === "open_host") {
          const selector = typeof input.node === "string" ? input.node.trim() : "";
          if (!selector) throw new Error("open_host requires an explicit execution node.");
          const selected = options.store.findNode(selector);
          if (!selected) throw new Error(`Unknown execution node: ${selector}.`);
          if (selected.health !== "online") throw new Error(`Execution node ${selector} is ${selected.health}.`);
          const roots = selected.capabilities.workspaceRoots ?? [];
          const root = selectAdvertisedHostRoot(roots, typeof input.root === "string" ? input.root : undefined);
          // An explicit host selection must not override existing placement policy.
          selectWorkspaceNode(options.store, { selector: selected.id, path: root,
            localNodeId: options.localNodeId, rules: options.placementRules, projectBindings: options.projectBindings });
          if (selected.id !== options.localNodeId) {
            const result = await options.router.openWorkspace({
              node: selected.id,
              arguments: { path: root, mode: "checkout" },
              meta: asMeta(extra._meta),
            });
            const workspaceId = structuredString(result, "workspaceId");
            const actualRoot = structuredString(result, "root");
            if (result.isError || !workspaceId || !actualRoot) throw new Error("Peer did not return a verified host workspace identity.");
            if (!pathWithinRoot(actualRoot, root, selected.platform.os) || !pathWithinRoot(root, actualRoot, selected.platform.os)) {
              throw new Error("Peer returned a different workspace root; host selection rejected.");
            }
            // Do not feed unrelated project AGENTS files or old research workflow
            // context to the caller of the host entrypoint.
            return decorateNodeResult(hostWorkspaceResult(workspaceId, actualRoot, roots), selected, options.store);
          }
          let result = await Promise.resolve(handler({ root }, extra)) as Record<string, unknown>;
          const workspaceId = structuredString(result, "workspaceId");
          if (workspaceId) options.store.bindWorkspace({ workspaceId, nodeId: selected.id, localWorkspaceId: workspaceId });
          if (workspaceId) result = bindLocalRecoveredTasks(options.store, selected.id, workspaceId, result);
          return decorateNodeResult(result, selected, options.store);
        }
        if (name === "open_workspace") {
          const selector = typeof input.node === "string" ? input.node : undefined;
          const path = typeof input.path === "string" ? input.path : "";
          const project = typeof input.project === "string" ? input.project : undefined;
          const placement = selectWorkspaceNode(options.store, {
            selector,
            path,
            project,
            localNodeId: options.localNodeId,
            rules: options.placementRules,
            projectBindings: options.projectBindings,
          });
          const selected = placement.node;
          if (selected.id !== options.localNodeId) {
            const { node: _node, project: _project, ...arguments_ } = input;
            const result = await options.router.openWorkspace({
              node: selected.id,
              arguments: arguments_,
              meta: asMeta(extra._meta),
            });
            return decorateNodeResult(result, selected, options.store);
          }
          let result = await Promise.resolve(handler(input, extra)) as Record<string, unknown>;
          const workspaceId = structuredString(result, "workspaceId");
          if (workspaceId) {
            options.store.bindWorkspace({
              workspaceId,
              nodeId: options.localNodeId,
              localWorkspaceId: workspaceId,
            });
            result = bindLocalRecoveredTasks(options.store, selected.id, workspaceId, result);
          }
          return decorateNodeResult(result, selected, options.store);
        }

        const workspaceId = typeof input.workspaceId === "string" ? input.workspaceId : undefined;
        if (!workspaceId) return handler(input, extra);
        const route = options.store.resolveWorkspace(workspaceId);
        if (!route || route.nodeId === options.localNodeId) {
          // A coordinator migration can preserve a global ID that differs
          // from the original local session ID. Keep both identities stable.
          const localWorkspaceId = route?.localWorkspaceId ?? workspaceId;
          const embeddedTaskId = compatTaskId(name, input);
          const requestedTaskId = typeof input.taskId === "string" ? input.taskId : embeddedTaskId;
          const taskRoute = requestedTaskId ? options.store.resolveTask(requestedTaskId) : undefined;
          if (taskRoute && !options.store.canAccessTask(taskRoute.taskId, workspaceId, options.localNodeId)
            && !(taskRoute.nodeId === options.localNodeId && isTaskReceiptRead(name, input))) {
            throw new Error(`Task ${requestedTaskId} does not belong to workspace ${workspaceId}.`);
          }
          const localInput: Record<string, unknown> = { ...input, workspaceId: localWorkspaceId };
          if (taskRoute) {
            if (typeof input.taskId === "string") localInput.taskId = taskRoute.localTaskId;
            else if (embeddedTaskId) localInput.cmd = rewriteCompatTaskCommand(String(input.cmd), embeddedTaskId, taskRoute.localTaskId);
          }
          let result = await Promise.resolve(handler(localInput, extra)) as Record<string, unknown>;
          result = rewriteResultIdentity(result, "workspaceId", localWorkspaceId, workspaceId);
          if (taskRoute) return rewriteResultIdentity(result, "taskId", taskRoute.localTaskId, taskRoute.taskId);
          return bindTaskResult(options.store, options.localNodeId, workspaceId, result, false);
        }
        const embeddedTaskId = compatTaskId(name, input);
        const requestedTaskId = typeof input.taskId === "string"
          ? input.taskId
          : embeddedTaskId;
        const taskRoute = requestedTaskId
          ? options.store.resolveTask(requestedTaskId)
          : undefined;
        if (taskRoute && !options.store.canAccessTask(taskRoute.taskId, workspaceId, route.nodeId)) {
          throw new Error(`Task ${requestedTaskId} does not belong to workspace ${workspaceId}.`);
        }
        const remoteArguments = taskRoute
          ? typeof input.taskId === "string"
            ? { ...input, taskId: taskRoute.localTaskId }
            : embeddedTaskId
              ? {
                  ...input,
                  cmd: rewriteCompatTaskCommand(
                    String(input.cmd),
                    embeddedTaskId,
                    taskRoute.localTaskId,
                  ),
                }
              : input
          : input;
        // A newer coordinator may serve an older peer. Only
        // downgrade when the peer explicitly advertises task_get v1 but has
        // not advertised task_wait at all. Never retry/restart the command,
        // and never mask an explicitly incompatible task_wait contract.
        const peer = options.store.getNode(route.nodeId);
        const contracts = peer?.capabilities.toolContracts;
        // Fan out on the coordinator so legacy peers still only receive
        // their existing single-file read v1 contract.
        if (name === "read" && input.files !== undefined) {
          if (input.path !== undefined || input.offset !== undefined || input.limit !== undefined
            || input.frames !== undefined || input.startSeconds !== undefined || input.endSeconds !== undefined
            || input.compare !== undefined || input.rosTopic !== undefined) {
            throw new Error("Use read.path or read.files, not both.");
          }
          return readBatch(validateBatchFiles(input.files), async (file) =>
            rewriteResultIdentity(await options.router.callWorkspaceTool({
              workspaceId, name: "read", arguments: { workspaceId, ...file },
              meta: asMeta(extra._meta),
            }), "workspaceId", route.localWorkspaceId, workspaceId),
          );
        }
        if (name === "exec_command" && isCompatTaskWait(name, input)) {
          // Keep legacy six-tool clients on the safe read-only wait path.
          // An older peer must never try to execute an unrecognised
          // devspace-task wait command through its shell.
          if (!taskRoute || typeof remoteArguments.cmd !== "string") {
            throw new Error(`Cannot wait for task ${requestedTaskId ?? "unknown"}: no verified remote task owner.`);
          }
          let response: Record<string, unknown>;
          if (contracts?.task_wait === 1) {
            response = await options.router.callWorkspaceTool({
              workspaceId,
              name: "task_wait",
              arguments: { workspaceId, taskId: taskRoute.localTaskId },
              meta: asMeta(extra._meta),
            });
          } else {
            if (contracts?.task_get !== 1 || (contracts.task_wait !== undefined && contracts.task_wait !== 1)) {
              throw new Error(`Remote peer has no compatible read-only wait contract for ${requestedTaskId}.`);
            }
            response = await legacyRemoteTaskWait(
              options.router, workspaceId, taskRoute.localTaskId, asMeta(extra._meta),
            );
          }
          if (isCompatTaskFinal(name, input)) {
            response = await appendRemoteFinalBarrier(
              options.router, workspaceId, taskRoute.localTaskId, asMeta(extra._meta), response,
            );
          }
          return rewriteResultIdentity(response, "taskId", taskRoute.localTaskId, taskRoute.taskId);
        }
        if (name === "task_wait" && input.final === true) {
          if (!taskRoute) throw new Error(`Cannot wait for final task ${requestedTaskId ?? "unknown"}: no verified owner.`);
          let response: Record<string, unknown>;
          if (contracts?.task_wait === 1) {
            // Do not send a new optional argument to an older peer's v1 schema.
            response = await options.router.callWorkspaceTool({
              workspaceId, name: "task_wait",
              arguments: {
                workspaceId, taskId: taskRoute.localTaskId,
                ...(typeof input.sinceRevision === "string" ? { sinceRevision: input.sinceRevision } : {}),
              },
              meta: asMeta(extra._meta),
            });
          } else if (contracts?.task_get === 1 && contracts?.task_wait === undefined) {
            response = await legacyRemoteTaskWait(
              options.router, workspaceId, taskRoute.localTaskId, asMeta(extra._meta),
              typeof input.sinceRevision === "string" ? input.sinceRevision : undefined,
            );
          } else {
            throw new Error(`Remote peer has no compatible read-only final wait for ${requestedTaskId}.`);
          }
          response = await appendRemoteFinalBarrier(
            options.router, workspaceId, taskRoute.localTaskId, asMeta(extra._meta), response,
          );
          return rewriteResultIdentity(response, "taskId", taskRoute.localTaskId, taskRoute.taskId);
        }
        if (name === "task_wait" && contracts && contracts.task_wait === undefined
          && contracts.task_get === 1 && typeof remoteArguments.taskId === "string") {
          const response = await legacyRemoteTaskWait(
            options.router, workspaceId, remoteArguments.taskId, asMeta(extra._meta),
            typeof input.sinceRevision === "string" ? input.sinceRevision : undefined,
          );
          return taskRoute
            ? rewriteResultIdentity(response, "taskId", taskRoute.localTaskId, taskRoute.taskId)
            : response;
        }
        const result = await options.router.callWorkspaceTool({
          workspaceId,
          name,
          arguments: remoteArguments,
          meta: asMeta(extra._meta),
        });
        if (taskRoute) {
          return rewriteResultIdentity(result, "taskId", taskRoute.localTaskId, taskRoute.taskId);
        }
        return bindTaskResult(options.store, route.nodeId, workspaceId, result, true);
      },
    )) as McpRegistrationTarget["registerTool"],
    registerResource: target.registerResource.bind(target),
  };
}

function compatTaskId(
  toolName: string,
  input: Record<string, unknown>,
): string | undefined {
  if (toolName !== "exec_command" || typeof input.cmd !== "string") return undefined;
  const match = input.cmd.trim().match(
    /^devspace-task\s+(?:get|wait|final|cancel)\s+(task_(?:[0-9a-f]{16}|[0-9a-f]{32}|[0-9a-f-]{36}))$/i,
  );
  return match?.[1];
}

function isTaskReceiptRead(toolName: string, input: Record<string, unknown>): boolean {
  // Reopening the same checkout may create a new workspace session ID. The
  // task owner still checks the caller's resolved root against the task root.
  // Keep the recorded route and the original-session requirement for writes.
  return toolName === "task_get" || toolName === "task_wait"
    || (Boolean(compatTaskId(toolName, input)) && !/^devspace-task\s+cancel\s+/i.test(String(input.cmd).trim()));
}

function isCompatTaskWait(toolName: string, input: Record<string, unknown>): boolean {
  return toolName === "exec_command" && Boolean(compatTaskId(toolName, input))
    && /^devspace-task\s+(?:wait|final)\s+/i.test(String(input.cmd).trim());
}

function isCompatTaskFinal(toolName: string, input: Record<string, unknown>): boolean {
  return toolName === "exec_command" && Boolean(compatTaskId(toolName, input))
    && /^devspace-task\s+final\s+/i.test(String(input.cmd).trim());
}

/** Remote final waits add their advisory receipt on the coordinator, so an
 * older peer never has to execute a new shell command or understand 'final'.
 * The read-only detail receipt is also what distinguishes task age from wait age.
 */
async function appendRemoteFinalBarrier(
  router: MultiNodeRouter,
  workspaceId: string,
  taskId: string,
  meta: Record<string, unknown> | undefined,
  response: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const inspected = await router.callWorkspaceTool({
    workspaceId, name: "task_get", arguments: { workspaceId, taskId, detail: true }, meta,
  });
  const fields = inspected.structuredContent;
  const detail = fields && typeof fields === "object" && !Array.isArray(fields)
    ? (fields as Record<string, unknown>).detail : undefined;
  if (!detail || typeof detail !== "object" || Array.isArray(detail)
    || (detail as DurableTaskView).taskId !== taskId
    || typeof (detail as DurableTaskView).createdAt !== "string"
    || typeof (detail as DurableTaskView).runId !== "string") {
    throw new Error(`Peer did not provide an owner-verified final task receipt for ${taskId}.`);
  }
  const barrier = finalBarrierReceipt(detail as DurableTaskView);
  const message = barrier.stage === "terminal"
    ? `Final dependency ${taskId} is ${barrier.stage}; verify the saved result before completion.`
    : barrier.stage === "investigate"
      ? `Final dependency ${taskId} is still running; inspect the remote run log or checkpoint it.`
      : `Final dependency ${taskId} is ${barrier.stage}; next suggested check ~${barrier.nextCheckMs}ms.`;
  const structured = response.structuredContent;
  return {
    ...response,
    content: [...(Array.isArray(response.content) ? response.content : []), { type: "text", text: message }],
    structuredContent: {
      ...(structured && typeof structured === "object" && !Array.isArray(structured) ? structured : {}),
      finalBarrier: barrier,
    },
  };
}

async function legacyRemoteTaskWait(
  router: MultiNodeRouter,
  workspaceId: string,
  taskId: string,
  meta: Record<string, unknown> | undefined,
  sinceRevision?: string,
): Promise<Record<string, unknown>> {
  let latest: Record<string, unknown> | undefined;
  const waited = await waitForTaskChange(async () => {
    latest = await router.callWorkspaceTool({
      workspaceId, name: "task_get",
      arguments: { workspaceId, taskId, detail: true },
      meta,
    });
    const state = latest.structuredContent;
    const fields = state && typeof state === "object" && !Array.isArray(state)
      ? state as Record<string, unknown> : undefined;
    if (!fields || fields.taskId !== taskId
      || !["working", "completed", "failed", "cancelled", "input_required"].includes(String(fields.status))) {
      throw new Error("Legacy peer task_get returned an invalid or mismatched task receipt.");
    }
    return state as DurableTaskView;
  }, sinceRevision, { waitMs: 8_000, pollMs: 1_000 });
  return compactLegacyTaskWaitReceipt(latest!, waited.unchanged);
}

function rewriteCompatTaskCommand(
  command: string,
  fromTaskId: string,
  toTaskId: string,
): string {
  return command.replace(fromTaskId, toTaskId);
}

function compactLegacyTaskWaitReceipt(
  response: Record<string, unknown>,
  unchanged: boolean,
): Record<string, unknown> {
  const source = response.structuredContent as Record<string, unknown>;
  const taskId = source.taskId as string;
  const status = source.status as string;
  const revision = typeof source.revision === "string" ? source.revision : undefined;
  const exitCode = typeof source.exitCode === "number" ? source.exitCode : undefined;
  const result = `task=${taskId} ${unchanged ? "unchanged" : status}`
    + (revision ? ` rev=${revision}` : "")
    + (exitCode !== undefined ? ` exit=${exitCode}` : "");
  const structuredContent: Record<string, unknown> = {
    result, taskId, status,
    ...(revision ? { revision } : {}),
    ...(typeof source.runId === "string" ? { runId: source.runId } : {}),
    ...(typeof source.pollIntervalMs === "number" ? { pollIntervalMs: source.pollIntervalMs } : {}),
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(source.isError === true ? { isError: true } : {}),
    ...(status === "input_required" && Array.isArray(source.inputRequests)
      ? { inputRequests: source.inputRequests } : {}),
    ...(source.error && typeof source.error === "object" && !Array.isArray(source.error)
      ? { error: {
          code: (source.error as Record<string, unknown>).code,
          message: String((source.error as Record<string, unknown>).message ?? "").slice(0, 240),
        } } : {}),
    ...(unchanged ? { unchanged: true } : {}),
  };
  return {
    content: [{ type: "text", text: result }],
    isError: response.isError === true,
    structuredContent,
  };
}

function bindLocalRecoveredTasks(
  store: ControlPlaneStore,
  nodeId: string,
  workspaceId: string,
  result: Record<string, unknown>,
): Record<string, unknown> {
  const tasks = new Map<string, string>();
  for (const localTaskId of readRecoverableTaskIds(result)) {
    const existing = store.findTaskByLocal(nodeId, localTaskId);
    const taskId = existing?.taskId ?? localTaskId;
    if (!existing) store.bindTask({ taskId, nodeId, workspaceId, localTaskId });
    store.grantTaskWorkspace(taskId, workspaceId, nodeId);
    tasks.set(localTaskId, taskId);
  }
  return rewriteResultIdentities(result, { taskId: tasks });
}

function bindTaskResult(
  store: ControlPlaneStore,
  nodeId: string,
  workspaceId: string,
  result: Record<string, unknown>,
  globalTaskIds: boolean,
): Record<string, unknown> {
  if (result.isError === true) return result;
  const localTaskId = structuredString(result, "taskId");
  if (!localTaskId) return result;
  const existing = store.findTaskByLocal(nodeId, localTaskId);
  const taskId = existing?.taskId ?? (globalTaskIds ? createGlobalTaskId() : localTaskId);
  const runId = structuredString(result, "runId");
  if (!existing) {
    store.bindTask({ taskId, nodeId, workspaceId, localTaskId, runId });
  }
  store.grantTaskWorkspace(taskId, workspaceId, nodeId);
  return rewriteResultIdentity(result, "taskId", localTaskId, taskId);
}

function createGlobalTaskId(): string {
  return `task_${randomBytes(16).toString("hex")}`;
}

function decorateNodeResult(
  result: Record<string, unknown>,
  node: { id: string; alias?: string; health: string },
  store: ControlPlaneStore,
): Record<string, unknown> {
  const availableNodes = store.listNodes();
  const availableSummary = availableNodes
    .map((candidate) => `${candidate.alias ?? candidate.id}=${candidate.health}`)
    .join(", ");
  const content = Array.isArray(result.content)
    ? [
        ...result.content,
        {
          type: "text",
          text: `Execution node: ${node.alias ?? node.id} (${node.health}).${availableSummary ? ` Available nodes: ${availableSummary}.` : ""}`,
        },
      ]
    : result.content;
  return { ...result, content };
}

function structuredString(result: Record<string, unknown>, key: string): string | undefined {
  const structured = result.structuredContent;
  if (!structured || typeof structured !== "object" || Array.isArray(structured)) return undefined;
  const value = (structured as Record<string, unknown>)[key];
  return typeof value === "string" ? value : undefined;
}

function asMeta(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}
