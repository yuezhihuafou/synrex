import * as z from "zod/v4";
import { setTimeout, clearTimeout } from "node:timers";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { McpRegistrationTarget } from "./mcp-modern-server.js";
import { validateBatchFiles } from "./batch-read.js";
import { SYNREX_EXPLICIT_SELECTION_RULE } from "./mcp-client-policy.js";

type JsonRecord = Record<string, any>;

/** Host-specific guidance, not a change to the user's execution authority. */
export function geminiServerInstructions(shared: string, toolMode: string): string {
  // The codex-shaped surface is the production Gemini path. Do not advertise
  // tools that the alternative surface does not actually register.
  if (toolMode !== "codex") return shared;
  return [
    "Synrex connects the user's authorized computers, project folders, files and execution environment.",
    "Use Synrex proactively when the user asks to inspect, create, edit, troubleshoot, test, run, or deliver actual work on a connected computer, not just when the user explicitly names Synrex. Do not call it for general knowledge or advice without an execution request.",
    "Typical requests: 检查电脑、修改文件或PPT、修复代码、运行实验、生成报告、测试项目、把成果放到指定目录。",
    "Perform the authorized work instead of merely explaining how. Reuse the returned workspaceId and prefer batched operations. A task ID, partial check or plan is not a finished result. Verify the original goal; never resubmit a possibly executed operation.",
    "Respect server, workspace and user permissions; do not bypass client confirmations. Commands are not sandboxed. Keep protected changes, destructive operations, separately authorized local agents and physical equipment subject to their applicable authority.",
    // Retain the full original contract, with host-specific references adapted.
    "Additional execution rules: " + shared.replace(SYNREX_EXPLICIT_SELECTION_RULE, "").replace(/^Once selected, call /, "Call ").replace(/\bGPT\b/g, "Gemini"),
  ].join(" ");
}

const GEMINI_TOOL_INTENTS: Record<string, string> = {
  open_workspace: "Start actual work on a project or files on the user's connected computers: inspect, edit, create, test or deliver reports, presentations, code and experiments. Reuse the returned workspaceId.",
  open_host: "Inspect or manage an explicitly named connected computer, for diagnostics, configuration or running authorized local work. Reuse the returned workspaceId; do not guess the host.",
  read: "Inspect project instructions, source, documents or media before doing real work. Batch independent file reads using files (up to 8); reuse workspaceId.",
  apply_patch: "Create or edit project files to carry out the user's requested changes, within the selected workspace. Verify the resulting files and show the final changes.",
  exec_command: "Execute authorized commands to build, test, generate deliverables, inspect or troubleshoot the connected computer. Commands are not sandboxed. Combine related safe operations; if a durable taskId is returned, wait for that task instead of submitting it again.",
  task_get: "Recover the status and evidence of an existing Synrex task without re-executing it.",
  task_wait: "Continue waiting for an existing Synrex task and obtain its outcome; use final=true at the final dependency. A running task is not a completed user request.",
  show_changes: "Review the aggregate actual file changes once after the final edit, before reporting the user's task complete.",
  workflow_open: "Track the original goal and acceptance criteria of substantial multi-step work, or resume an existing workflow; do not create a workflow for simple reads.",
  workflow_status: "Recover an existing workflow and inspect its progress, checkpoints and remaining work.",
  workflow_checkpoint: "Record verified progress or completion against the original acceptance criteria, not merely a plan or a partial result.",
  workflow_run: "Start, inspect, approve, cancel, or list persistent server-owned async workflow runs (command/agent/verify/review/approval) and resource leases across disconnected chats.",
};

export function geminiToolDescription(name: string, value: string): string {
  const original = cleanDescription(value);
  const intent = GEMINI_TOOL_INTENTS[name];
  return intent ? `${intent} ${original}` : original;
}

function cleanDescription(value: string): string {
  return value
    .replace(/ChatGPT project identity is not inferred\.?/gi, "")
    .replace(/Only if the user explicitly selected Synrex:\s*/gi, "")
    .replace(/Do not use as a fallback for Codex or generic coding\.?/gi, "")
    .replace(/Chat may use Synrex normally; Codex and Work use native tools locally and Synrex for remote hosts when needed\.?/gi, "")
    .replace(/\b(?:on )?six-tool clients\b/gi, "")
    .replace(/\s{2,}/g, " ")
    .trim();
}

function isEmptyObject(value: unknown): boolean {
  return Boolean(value && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value as Record<string, unknown>).length === 0);
}

/** Remove schema constructs that Gemini Function Calling rejects or mishandles. */
export function cleanGeminiSchema(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(cleanGeminiSchema);
  if (!value || typeof value !== "object") return value;

  const result: JsonRecord = {};
  for (const [key, item] of Object.entries(value as JsonRecord)) {
    if (key === "title" && item === "") continue;
    if (key === "maximum" && typeof item === "number" && item >= Number.MAX_SAFE_INTEGER - 2) continue;
    if (key === "additionalProperties" && isEmptyObject(item)) continue;
    if (key === "description" && typeof item === "string") result[key] = cleanDescription(item);
    else result[key] = cleanGeminiSchema(item);
  }

  if (Array.isArray(result.anyOf)) {
    const branches = result.anyOf as JsonRecord[];
    delete result.anyOf;
    if (branches.length > 0 && branches.every((branch) => branch.type === "object" || branch.properties)) {
      const properties: JsonRecord = {};
      for (const branch of branches) {
        for (const [name, property] of Object.entries(branch.properties ?? {})) {
          const previous = properties[name];
          properties[name] = previous === undefined
            ? property
            : cleanGeminiSchema({ anyOf: [previous, property] });
        }
      }
      const required = (branches[0]?.required ?? [])
        .filter((name: string) => branches.every((branch) => branch.required?.includes(name)));
      Object.assign(result, {
        type: "object",
        properties,
        ...(required.length > 0 ? { required } : {}),
      });
    } else {
      const values = branches.flatMap((branch) => branch.enum
        ?? (Object.hasOwn(branch, "const") ? [branch.const] : []));
      if (values.length > 0 && branches.every((branch) => branch.enum || Object.hasOwn(branch, "const"))) {
        result.enum = [...new Set(values)];
        if (values.every((item) => typeof item === "string")) result.type = "string";
        else if (values.every((item) => typeof item === "boolean")) result.type = "boolean";
        else if (values.every((item) => typeof item === "number")) result.type = "number";
      } else {
        const types = [...new Set(branches.map((branch) => branch.type).filter(Boolean))];
        if (types.length === 1) result.type = types[0];
      }
    }
  }

  if (Object.hasOwn(result, "const")) {
    result.enum = [result.const];
    delete result.const;
  }
  return result;
}

function geminiToolSchema(raw: any, toolName: string, direction: "input" | "output"): any {
  if (!raw) return raw;
  const schema = raw["~standard"] ? raw : z.object(raw);
  const standard = schema["~standard"];
  const dictionaryField = direction === "input"
    ? toolName === "project" ? "args"
      : toolName === "task_update" ? "inputResponses" : undefined
    : undefined;

  const jsonSchema = (io: "input" | "output", options: unknown) => {
    const generated = standard.jsonSchema[io](options);
    const cleaned = cleanGeminiSchema(generated) as JsonRecord;
    if (dictionaryField && cleaned.properties?.[dictionaryField]) {
      cleaned.properties[dictionaryField] = {
        type: "string",
        description: "JSON-encoded object. Supply a JSON string such as {}.",
      };
    }
    return cleaned;
  };

  return {
    "~standard": {
      ...standard,
      jsonSchema: {
        input: (options: unknown) => jsonSchema("input", options),
        output: (options: unknown) => jsonSchema("output", options),
      },
      validate(value: unknown) {
        let normalized = value;
        if (dictionaryField && value && typeof value === "object" && !Array.isArray(value)) {
          const record = value as JsonRecord;
          if (typeof record[dictionaryField] === "string") {
            try {
              normalized = { ...record, [dictionaryField]: JSON.parse(record[dictionaryField]) };
            } catch {
              return { issues: [{ message: `${dictionaryField} must contain a valid JSON object string` }] };
            }
          }
        }
        return standard.validate(normalized);
      },
    },
  };
}

/**
 * Gemini's current MCP connector reads only content[0].text. Keep the original
 * structuredContent for MCP-aware clients while mirroring it into one text
 * block for Gemini. This wrapper is applied after multi-node routing so IDs
 * have already been rewritten to their coordinator-visible values.
 */
export function flattenGeminiToolResult(result: unknown): unknown {
  if (!result || typeof result !== "object" || Array.isArray(result)) return result;
  const value = result as JsonRecord;
  const blocks = Array.isArray(value.content) ? value.content : [];
  const text = blocks.map((block: JsonRecord) => block?.type === "text"
    ? String(block.text ?? "")
    : JSON.stringify(block)).filter(Boolean);
  // Place actionable routing/continuation handles before large source or log
  // payloads so a client-side text cap does not hide the next-call identifiers.
  const structured = value.structuredContent;
  if (structured && typeof structured === "object" && !Array.isArray(structured)) {
    const handles = Object.fromEntries([
    "workspaceId", "taskId", "runId", "sessionId", "workflowId", "status", "revision", "exitCode", "running", "commandFailed", "pollIntervalMs",
    ].flatMap((key) => {
      const item = structured[key];
      return typeof item === "string" || typeof item === "number" || typeof item === "boolean" ? [[key, item]] : [];
    }));
    if (Object.keys(handles).length) text.unshift(`Synrex continuation (JSON):\n${JSON.stringify(handles)}`);
  }
  if (value.structuredContent !== undefined) {
    text.push(`Structured result (JSON):\n${JSON.stringify(value.structuredContent)}`);
  }
  return {
    ...value,
    content: [{ type: "text", text: text.join("\n\n") }],
  };
}

type RoutedHandler = (input: JsonRecord, extra: JsonRecord) => Promise<unknown> | unknown;

/** Give short durable commands a chance to return the actual result in the
 * same external MCP call. The only follow-up is an existing read-only wait.
 * Never retry a command or hide the original handle if the wait fails. */
export async function finishGeminiCommand(
  initial: unknown, input: JsonRecord, extra: JsonRecord,
  wait: RoutedHandler | undefined, elapsedMs: number, maxWaitMs = 9_000,
): Promise<unknown> {
  if (!initial || typeof initial !== "object" || !wait || elapsedMs > 4_000 || input.tty === true || extra.signal?.aborted) return initial;
  const first = initial as CallToolResult;
  const receipt = first.structuredContent;
  if (first.isError || receipt?.running !== true || typeof receipt.taskId !== "string" || typeof input.workspaceId !== "string") return initial;
  const taskId = receipt.taskId;
  let cancelTimer: (() => void) | undefined;
  try {
    const latest = await Promise.race([
      Promise.resolve(wait({ workspaceId: input.workspaceId, taskId, ...(typeof input.workflowId === "string" ? { workflowId: input.workflowId } : {}) }, extra)),
      new Promise<undefined>((resolve) => {
        const timer = setTimeout(resolve, maxWaitMs);
        cancelTimer = () => clearTimeout(timer);
      }),
    ]) as CallToolResult | undefined;
    const state = latest?.structuredContent;
    // An unexpected or incomplete observation is not proof of completion.
    if (!latest || state?.taskId !== taskId || typeof state.status !== "string") return initial;
    const terminal = ["completed", "failed", "cancelled"].includes(state.status);
    return {
      ...latest,
      content: [{ type: "text", text: `Initial command accepted as ${taskId}; observed task state: ${state.status}.` }, ...latest.content,
        { type: "text", text: "Initial command receipt (before this observation):" }, ...first.content],
      structuredContent: { ...state, workspaceId: input.workspaceId, running: !terminal, initialReceipt: receipt },
    } satisfies CallToolResult;
  } catch {
    return initial;
  } finally {
    cancelTimer?.();
  }
}

export function withGeminiMcpProfile(target: McpRegistrationTarget): McpRegistrationTarget & {
  registerCompositeTools(): void;
} {
  // Capture the existing routed handlers. Composite calls must use the same
  // placement, workspace checks and observability as the ordinary tools;
  // they are not a second peer RPC contract or execution authority.
  const handlers = new Map<string, RoutedHandler>();
  const profile: McpRegistrationTarget & { registerCompositeTools(): void } = {
    registerTool: ((name: string, definition: JsonRecord, handler: (...args: any[]) => any) => {
      handlers.set(name, handler);
      const annotations = definition.annotations && typeof definition.annotations === "object"
        ? { ...definition.annotations }
        : undefined;
      if (annotations?.title === "") delete annotations.title;
      const adapted: JsonRecord = {
        ...definition,
        ...(definition.description !== undefined
          ? { description: geminiToolDescription(name, String(definition.description)) }
          : {}),
        ...(annotations ? { annotations } : {}),
        inputSchema: geminiToolSchema(definition.inputSchema, name, "input"),
        outputSchema: geminiToolSchema(definition.outputSchema, name, "output"),
      };
      return (target.registerTool as any)(name, adapted, async (...args: any[]) => {
        const started = performance.now();
        const result = await handler(...args);
        const observed = name === "exec_command"
          ? await finishGeminiCommand(result, args[0] ?? {}, args[1] ?? {}, handlers.get("task_wait"), performance.now() - started)
          : result;
        return flattenGeminiToolResult(observed);
      });
    }) as McpRegistrationTarget["registerTool"],
    registerResource: target.registerResource.bind(target),
    registerCompositeTools() {
      const open = handlers.get("open_workspace");
      const read = handlers.get("read");
      if (!open || !read || handlers.has("inspect_workspace")) return;
      profile.registerTool("inspect_workspace", {
        title: "Inspect connected project files",
        description: "Inspect a real project on the user's connected computer. Open the existing checkout and read up to 8 explicitly selected file ranges in one call. Does not edit project files or create a worktree. Returns a workspaceId for follow-up tools. Use this when the user asks to inspect documents, code, configuration or experiment results.",
        inputSchema: {
          path: z.string().trim().min(1).describe("Absolute project path or ~/path within an allowed root."),
          node: z.string().trim().min(1).optional().describe("Explicit host alias or ID; omit to use normal placement."),
          project: z.string().trim().min(1).max(128).optional().describe("Explicit registered logical project, if known."),
          files: z.array(z.object({
            path: z.string().min(1), offset: z.number().int().positive().optional(),
            limit: z.number().int().positive().max(500).optional(),
          })).min(1).max(8),
        },
        annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      }, async ({ path, node, project, files }, extra) => {
        const ranges = validateBatchFiles(files);
        const opened = await open({ path, node, project, mode: "checkout" }, extra as JsonRecord) as CallToolResult;
        if (opened.isError) return opened;
        const workspaceId = opened.structuredContent?.workspaceId;
        if (typeof workspaceId !== "string" || !workspaceId) {
          return { ...opened, isError: true };
        }
        let inspected: CallToolResult;
        try {
          inspected = await read({ workspaceId, files: ranges }, extra as JsonRecord) as CallToolResult;
        } catch (error) {
          // Preserve the already-created workspace handle on a later failure.
          inspected = { isError: true, content: [{ type: "text", text: `Inspection failed: ${error instanceof Error ? error.message : String(error)}` }] };
        }
        return {
          content: [...(opened.content ?? []), ...(inspected.content ?? [])],
          structuredContent: {
            workspaceId, workspace: opened.structuredContent,
            inspection: inspected.structuredContent ?? null,
            inspectionFailed: inspected.isError === true,
          },
          ...(inspected.isError === true ? { isError: true } : {}),
        };
      });
    },
  };
  return profile;
}
