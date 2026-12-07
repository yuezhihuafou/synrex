import { randomBytes } from "node:crypto";
import type {
  CommandMessage,
  CommandProvider,
  CommandSession,
  CommandToolCallRecord,
  CommandWorkbenchStore,
} from "./command-workbench-store.js";
import type { RegisteredToolDefinition } from "./tool-invoker.js";

export interface CommandToolExecutor {
  toolDefinitions(): RegisteredToolDefinition[];
  call(name: string, input: Record<string, unknown>, meta?: Record<string, unknown>): Promise<Record<string, unknown>>;
}

export type CommandStreamEvent =
  | { type: "user_saved"; session: CommandSession; message: CommandMessage }
  | { type: "step_started"; step: number; maxSteps: number }
  | { type: "assistant_message"; message: CommandMessage }
  | { type: "tool_started"; step: number; toolCallId: string; toolName: string; arguments: Record<string, unknown> }
  | { type: "tool_finished"; step: number; message: CommandMessage }
  | { type: "done"; result: CommandTurnResult }
  | { type: "error"; error: string };

export interface CommandCliProviderInfo {
  id: string;
  label: string;
  available: boolean;
  defaultModel?: string;
  reason?: string;
}

export interface CommandCliRunInput {
  cliId: string;
  model?: string;
  prompt: string;
  workspaceRoot?: string;
  cliSessionId?: string;
  signal?: AbortSignal;
  onSessionId?: (sessionId: string) => void;
  onProgress?: (label: string) => void;
}

export interface CommandCliRunResult {
  text: string;
  cliSessionId?: string | null;
  usage?: Record<string, unknown>;
}

export interface CommandCliRunner {
  listProviders(): CommandCliProviderInfo[];
  defaultWorkspaceRoot(): string;
  allowedRoots(): string[];
  run(input: CommandCliRunInput): Promise<CommandCliRunResult>;
}

export interface CommandTurnInput {
  session: CommandSession;
  prompt: string;
  apiKey?: string;
  maxSteps?: number;
  maxWallMs?: number;
  systemInstructions: string;
  executor: CommandToolExecutor;
  cliRunner?: CommandCliRunner;
  store: CommandWorkbenchStore;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  onEvent?: (event: CommandStreamEvent) => void;
}

export interface CommandTurnResult {
  session: CommandSession;
  newMessages: CommandMessage[];
  steps: number;
  stoppedByLimit: boolean;
}

interface ProviderTurnResponse {
  text: string;
  toolCalls: CommandToolCallRecord[];
}

const MAX_TOOL_OUTPUT_CHARS = 14_000;
const MAX_INLINE_IMAGES = 3;
const MAX_INLINE_IMAGE_BASE64_CHARS = 350_000;
const DEFAULT_MAX_STEPS = 8;
const HARD_MAX_STEPS = 32;
const DEFAULT_MAX_WALL_MS = 15 * 60_000;

export function resolveEnvApiKey(provider: CommandProvider, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (provider === "cli") return undefined;
  if (provider === "anthropic") return env.ANTHROPIC_API_KEY?.trim() || env.SYNREX_COMMAND_API_KEY?.trim() || undefined;
  if (provider === "gemini") return env.GEMINI_API_KEY?.trim() || env.GOOGLE_API_KEY?.trim() || env.SYNREX_COMMAND_API_KEY?.trim() || undefined;
  return env.OPENAI_API_KEY?.trim() || env.SYNREX_COMMAND_API_KEY?.trim() || undefined;
}

export function envProviderAvailability(env: NodeJS.ProcessEnv = process.env): Record<Exclude<CommandProvider, "cli">, boolean> {
  return {
    openai: Boolean(resolveEnvApiKey("openai", env)),
    anthropic: Boolean(resolveEnvApiKey("anthropic", env)),
    gemini: Boolean(resolveEnvApiKey("gemini", env)),
  };
}

export function parseCliModelSpec(spec: string): { cliId: string; model?: string } {
  const trimmed = spec.trim();
  const idx = trimmed.indexOf(":");
  if (idx <= 0) return { cliId: trimmed || "codex" };
  const cliId = trimmed.slice(0, idx).trim() || "codex";
  const model = trimmed.slice(idx + 1).trim() || undefined;
  return { cliId, model };
}

export function validateProviderBaseUrl(provider: CommandProvider, raw?: string): string {
  const fallback = provider === "anthropic"
    ? "https://api.anthropic.com"
    : provider === "gemini"
      ? "https://generativelanguage.googleapis.com"
      : "https://api.openai.com/v1";
  const value = (raw?.trim() || fallback).replace(/\/+$/, "");
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error("Invalid provider base URL.");
  }
  const loopback = parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "::1";
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && loopback)) {
    throw new Error("Provider base URL must use HTTPS (or HTTP loopback for local Ollama/vLLM).");
  }
  if (parsed.username || parsed.password) {
    throw new Error("Provider base URL must not embed credentials.");
  }
  return value;
}

function isLoopbackUrl(url: string): boolean {
  try {
    const { hostname } = new URL(url);
    return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "::1";
  } catch {
    return false;
  }
}

export function redactKey(message: string, apiKey?: string): string {
  if (!apiKey || apiKey.length < 6) return message;
  return message.split(apiKey).join("[REDACTED]");
}

function extractToolText(result: Record<string, unknown>): string {
  const parts: string[] = [];
  if (Array.isArray(result.content)) {
    for (const block of result.content) {
      if (block && typeof block === "object" && (block as { type?: unknown }).type === "text") {
        const text = (block as { text?: unknown }).text;
        if (typeof text === "string" && text.trim()) parts.push(text);
      }
    }
  }
  const combined = parts.join("\n").trim()
    || (result.structuredContent ? JSON.stringify(result.structuredContent, null, 2) : JSON.stringify(result));
  if (combined.length <= MAX_TOOL_OUTPUT_CHARS) return combined;
  return `${combined.slice(0, MAX_TOOL_OUTPUT_CHARS)}\n... [truncated for model context]`;
}

function extractInlineImages(result: Record<string, unknown>): Array<{ mimeType: string; data: string }> {
  if (!Array.isArray(result.content)) return [];
  const images: Array<{ mimeType: string; data: string }> = [];
  for (const block of result.content) {
    if (images.length >= MAX_INLINE_IMAGES) break;
    if (!block || typeof block !== "object") continue;
    const item = block as { type?: unknown; mimeType?: unknown; data?: unknown };
    if (item.type !== "image" || typeof item.mimeType !== "string" || typeof item.data !== "string") continue;
    if (!/^image\/(?:jpeg|png|webp)$/i.test(item.mimeType)) continue;
    if (item.data.length === 0 || item.data.length > MAX_INLINE_IMAGE_BASE64_CHARS) continue;
    images.push({ mimeType: item.mimeType.toLowerCase(), data: item.data });
  }
  return images;
}

function compactStructuredReceipt(result: Record<string, unknown>): Record<string, unknown> | undefined {
  const structured = result.structuredContent;
  const meta = result._meta as Record<string, unknown> | undefined;
  const receipt: Record<string, unknown> = {};
  if (structured && typeof structured === "object" && !Array.isArray(structured)) {
    const fields = structured as Record<string, unknown>;
    for (const key of ["workspaceId", "taskId", "runId", "status", "exitCode", "node", "root", "mode", "reviewRef", "summary"]) {
      if (fields[key] !== undefined) receipt[key] = fields[key];
    }
  }
  const card = meta?.card as Record<string, unknown> | undefined;
  if (card && typeof card === "object") {
    receipt.card = card;
  }
  const images = extractInlineImages(result);
  if (images.length > 0) {
    receipt.images = images;
  }
  return Object.keys(receipt).length > 0 ? receipt : undefined;
}

function buildSystemPrompt(session: CommandSession, baseInstructions: string): string {
  const hints = [
    session.nodeHint ? `Preferred execution node hint: ${session.nodeHint}.` : "",
    session.workspaceHint ? `Preferred workspace path hint: ${session.workspaceHint}.` : "",
  ].filter(Boolean).join(" ");
  return [
    "You are operating inside the Synrex Command Workbench (an owner-authenticated multi-host execution plane).",
    "Use the available Synrex tools directly to inspect, plan, edit in isolated worktrees, delegate bounded work to local CLI agents, run durable tasks, and verify real outcomes with receipts and show_changes.",
    hints,
    baseInstructions,
  ].filter(Boolean).join("\n\n");
}

function sanitizeSchemaForGemini(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sanitizeSchemaForGemini);
  if (!value || typeof value !== "object") return value;
  const input = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, nested] of Object.entries(input)) {
    if (key === "$schema" || key === "additionalProperties" || key === "default" || key === "const") continue;
    if (key === "type" && Array.isArray(nested)) {
      out.type = nested.find((item) => item !== "null") ?? "string";
      continue;
    }
    out[key] = sanitizeSchemaForGemini(nested);
  }
  if (!out.type && out.properties) out.type = "object";
  return out;
}

async function callOpenAi(
  baseUrl: string,
  apiKey: string | undefined,
  model: string,
  systemPrompt: string,
  history: CommandMessage[],
  tools: RegisteredToolDefinition[],
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<ProviderTurnResponse> {
  const messages: Array<Record<string, unknown>> = [{ role: "system", content: systemPrompt }];
  for (const msg of history) {
    if (msg.role === "user") {
      messages.push({ role: "user", content: msg.content });
    } else if (msg.role === "assistant") {
      messages.push({
        role: "assistant",
        content: msg.content || null,
        ...(msg.toolCalls?.length
          ? {
              tool_calls: msg.toolCalls.map((call) => ({
                id: call.id,
                type: "function",
                function: { name: call.name, arguments: JSON.stringify(call.arguments) },
              })),
            }
          : {}),
      });
    } else if (msg.role === "tool" && msg.toolCallId) {
      messages.push({
        role: "tool",
        tool_call_id: msg.toolCallId,
        content: msg.content,
      });
    }
  }
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;
  const response = await fetchImpl(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      model,
      messages,
      ...(tools.length
        ? {
            tools: tools.map((tool) => ({
              type: "function",
              function: {
                name: tool.name,
                description: tool.description.slice(0, 1024),
                parameters: tool.inputSchema,
              },
            })),
          }
        : {}),
    }),
    signal,
  });
  const body = await response.text();
  if (!response.ok) {
    throw new Error(`OpenAI-compatible provider returned HTTP ${response.status}: ${redactKey(body.slice(0, 320), apiKey)}`);
  }
  const parsed = JSON.parse(body) as {
    choices?: Array<{
      message?: {
        content?: string | null;
        tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }>;
      };
    }>;
  };
  const message = parsed.choices?.[0]?.message;
  const toolCalls: CommandToolCallRecord[] = (message?.tool_calls ?? [])
    .filter((call) => typeof call.function?.name === "string" && call.function.name)
    .map((call) => {
      let args: Record<string, unknown> = {};
      if (typeof call.function?.arguments === "string" && call.function.arguments.trim()) {
        try {
          const decoded = JSON.parse(call.function.arguments) as unknown;
          if (decoded && typeof decoded === "object" && !Array.isArray(decoded)) {
            args = decoded as Record<string, unknown>;
          }
        } catch {
          args = {};
        }
      }
      return {
        id: call.id || `call_${randomBytes(6).toString("hex")}`,
        name: call.function!.name!,
        arguments: args,
      };
    });
  return { text: message?.content ?? "", toolCalls };
}

async function callAnthropic(
  baseUrl: string,
  apiKey: string | undefined,
  model: string,
  systemPrompt: string,
  history: CommandMessage[],
  tools: RegisteredToolDefinition[],
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<ProviderTurnResponse> {
  const messages: Array<{ role: "user" | "assistant"; content: unknown }> = [];
  for (const msg of history) {
    if (msg.role === "user") {
      messages.push({ role: "user", content: msg.content });
    } else if (msg.role === "assistant") {
      const blocks: Array<Record<string, unknown>> = [];
      if (msg.content) blocks.push({ type: "text", text: msg.content });
      for (const call of msg.toolCalls ?? []) {
        blocks.push({ type: "tool_use", id: call.id, name: call.name, input: call.arguments });
      }
      if (blocks.length) messages.push({ role: "assistant", content: blocks });
    } else if (msg.role === "tool" && msg.toolCallId) {
      const block = {
        type: "tool_result",
        tool_use_id: msg.toolCallId,
        content: msg.content,
        ...(msg.toolIsError ? { is_error: true } : {}),
      };
      const previous = messages.at(-1);
      if (previous && previous.role === "user" && Array.isArray(previous.content)) {
        (previous.content as Array<Record<string, unknown>>).push(block);
      } else {
        messages.push({ role: "user", content: [block] });
      }
    }
  }
  const response = await fetchImpl(`${baseUrl}/v1/messages`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "anthropic-version": "2023-06-01",
      ...(apiKey ? { "x-api-key": apiKey } : {}),
    },
    body: JSON.stringify({
      model,
      max_tokens: 4096,
      system: systemPrompt,
      messages,
      ...(tools.length
        ? {
            tools: tools.map((tool) => ({
              name: tool.name,
              description: tool.description.slice(0, 1024),
              input_schema: tool.inputSchema,
            })),
          }
        : {}),
    }),
    signal,
  });
  const body = await response.text();
  if (!response.ok) {
    throw new Error(`Anthropic provider returned HTTP ${response.status}: ${redactKey(body.slice(0, 320), apiKey)}`);
  }
  const parsed = JSON.parse(body) as {
    content?: Array<{ type?: string; text?: string; id?: string; name?: string; input?: unknown }>;
  };
  const texts: string[] = [];
  const toolCalls: CommandToolCallRecord[] = [];
  for (const block of parsed.content ?? []) {
    if (block.type === "text" && typeof block.text === "string") texts.push(block.text);
    if (block.type === "tool_use" && typeof block.name === "string") {
      const args = block.input && typeof block.input === "object" && !Array.isArray(block.input)
        ? block.input as Record<string, unknown>
        : {};
      toolCalls.push({
        id: block.id || `toolu_${randomBytes(6).toString("hex")}`,
        name: block.name,
        arguments: args,
      });
    }
  }
  return { text: texts.join("\n").trim(), toolCalls };
}

async function callGemini(
  baseUrl: string,
  apiKey: string | undefined,
  model: string,
  systemPrompt: string,
  history: CommandMessage[],
  tools: RegisteredToolDefinition[],
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<ProviderTurnResponse> {
  const contents: Array<{ role: "user" | "model"; parts: Array<Record<string, unknown>> }> = [];
  for (const msg of history) {
    if (msg.role === "user") {
      contents.push({ role: "user", parts: [{ text: msg.content }] });
    } else if (msg.role === "assistant") {
      const parts: Array<Record<string, unknown>> = [];
      if (msg.content) parts.push({ text: msg.content });
      for (const call of msg.toolCalls ?? []) {
        parts.push({ functionCall: { name: call.name, args: call.arguments } });
      }
      if (parts.length) contents.push({ role: "model", parts });
    } else if (msg.role === "tool" && msg.toolName) {
      const part = {
        functionResponse: {
          name: msg.toolName,
          response: { output: msg.content, isError: Boolean(msg.toolIsError) },
        },
      };
      const previous = contents.at(-1);
      if (previous && previous.role === "user" && previous.parts.every((p) => "functionResponse" in p)) {
        previous.parts.push(part);
      } else {
        contents.push({ role: "user", parts: [part] });
      }
    }
  }
  const url = `${baseUrl}/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const response = await fetchImpl(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(apiKey ? { "x-goog-api-key": apiKey } : {}),
    },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: systemPrompt }] },
      contents,
      ...(tools.length
        ? {
            tools: [{
              functionDeclarations: tools.map((tool) => ({
                name: tool.name,
                description: tool.description.slice(0, 1024),
                parameters: sanitizeSchemaForGemini(tool.inputSchema),
              })),
            }],
          }
        : {}),
    }),
    signal,
  });
  const body = await response.text();
  if (!response.ok) {
    throw new Error(`Gemini provider returned HTTP ${response.status}: ${redactKey(body.slice(0, 320), apiKey)}`);
  }
  const parsed = JSON.parse(body) as {
    candidates?: Array<{
      content?: {
        parts?: Array<{ text?: string; functionCall?: { name?: string; args?: unknown } }>;
      };
    }>;
  };
  const texts: string[] = [];
  const toolCalls: CommandToolCallRecord[] = [];
  for (const part of parsed.candidates?.[0]?.content?.parts ?? []) {
    if (typeof part.text === "string" && part.text) texts.push(part.text);
    if (part.functionCall && typeof part.functionCall.name === "string") {
      const args = part.functionCall.args && typeof part.functionCall.args === "object" && !Array.isArray(part.functionCall.args)
        ? part.functionCall.args as Record<string, unknown>
        : {};
      toolCalls.push({
        id: `gcall_${randomBytes(6).toString("hex")}`,
        name: part.functionCall.name,
        arguments: args,
      });
    }
  }
  return { text: texts.join("\n").trim(), toolCalls };
}

export async function runCommandTurn(input: CommandTurnInput): Promise<CommandTurnResult> {
  const prompt = input.prompt.trim();
  if (!prompt) throw new Error("Prompt must not be empty.");

  if (input.session.provider === "cli") {
    return runLocalCliCommandTurn(input, prompt);
  }

  const baseUrl = validateProviderBaseUrl(input.session.provider, input.session.baseUrl);
  const apiKey = input.apiKey?.trim() || resolveEnvApiKey(input.session.provider);
  if (!apiKey && !(input.session.provider === "openai" && isLoopbackUrl(baseUrl))) {
    throw new Error(`Missing API key for provider "${input.session.provider}". Provide one in the Workbench or configure the server environment variable.`);
  }
  const maxSteps = Math.max(1, Math.min(HARD_MAX_STEPS, Math.trunc(input.maxSteps ?? DEFAULT_MAX_STEPS)));
  const maxWallMs = Math.max(10_000, Math.min(2 * 60 * 60_000, Math.trunc(input.maxWallMs ?? DEFAULT_MAX_WALL_MS)));
  const startedAt = Date.now();
  const fetchImpl = input.fetchImpl ?? globalThis.fetch;
  const tools = input.executor.toolDefinitions();
  const systemPrompt = buildSystemPrompt(input.session, input.systemInstructions);

  const newMessages: CommandMessage[] = [];
  let session = input.session;
  const existing = input.store.listMessages(session.id);
  if (existing.length === 0 && session.title === "New Supervisory Session") {
    const autoTitle = prompt.replace(/\s+/g, " ").slice(0, 56);
    session = input.store.updateSession(session.id, { title: autoTitle }) ?? session;
  }

  const userMessage = input.store.appendMessage({
    sessionId: session.id,
    role: "user",
    content: prompt,
  });
  newMessages.push(userMessage);
  input.onEvent?.({ type: "user_saved", session, message: userMessage });
  const history = [...existing, userMessage];

  let steps = 0;
  let stoppedByLimit = false;
  while (steps < maxSteps) {
    if (input.signal?.aborted) throw new Error("Turn cancelled by operator.");
    if (Date.now() - startedAt > maxWallMs) {
      stoppedByLimit = true;
      const wallMsg = input.store.appendMessage({
        sessionId: session.id,
        role: "assistant",
        content: `Reached the turn wall-clock budget (${Math.round(maxWallMs / 1000)}s). Inspect the receipts above or send a follow-up message to continue.`,
      });
      newMessages.push(wallMsg);
      history.push(wallMsg);
      input.onEvent?.({ type: "assistant_message", message: wallMsg });
      break;
    }
    steps += 1;
    input.onEvent?.({ type: "step_started", step: steps, maxSteps });
    const turn = input.session.provider === "anthropic"
      ? await callAnthropic(baseUrl, apiKey, session.model, systemPrompt, history, tools, fetchImpl, input.signal)
      : input.session.provider === "gemini"
        ? await callGemini(baseUrl, apiKey, session.model, systemPrompt, history, tools, fetchImpl, input.signal)
        : await callOpenAi(baseUrl, apiKey, session.model, systemPrompt, history, tools, fetchImpl, input.signal);

    const assistantMessage = input.store.appendMessage({
      sessionId: session.id,
      role: "assistant",
      content: turn.text,
      toolCalls: turn.toolCalls.length ? turn.toolCalls : undefined,
    });
    newMessages.push(assistantMessage);
    history.push(assistantMessage);
    input.onEvent?.({ type: "assistant_message", message: assistantMessage });

    if (turn.toolCalls.length === 0) break;

    for (const call of turn.toolCalls) {
      if (input.signal?.aborted) throw new Error("Turn cancelled by operator.");
      input.onEvent?.({
        type: "tool_started",
        step: steps,
        toolCallId: call.id,
        toolName: call.name,
        arguments: call.arguments,
      });
      let content = "";
      let isError = false;
      let structured: Record<string, unknown> | undefined;
      try {
        const result = await input.executor.call(call.name, call.arguments, {
          conversationId: `workbench_${session.id}`,
          conversationTitle: session.title,
        });
        content = extractToolText(result);
        isError = Boolean(result.isError);
        structured = compactStructuredReceipt(result);
      } catch (error) {
        isError = true;
        content = redactKey(error instanceof Error ? error.message : String(error), apiKey);
      }
      const toolMessage = input.store.appendMessage({
        sessionId: session.id,
        role: "tool",
        content,
        toolName: call.name,
        toolCallId: call.id,
        toolArgs: call.arguments,
        toolIsError: isError,
        structured,
      });
      newMessages.push(toolMessage);
      history.push(toolMessage);
      input.onEvent?.({ type: "tool_finished", step: steps, message: toolMessage });
    }

    if (steps === maxSteps) {
      stoppedByLimit = true;
      const limitMessage = input.store.appendMessage({
        sessionId: session.id,
        role: "assistant",
        content: `Reached the per-turn tool step budget (${maxSteps}). Inspect the receipts above or send a follow-up message to continue.`,
      });
      newMessages.push(limitMessage);
      history.push(limitMessage);
      input.onEvent?.({ type: "assistant_message", message: limitMessage });
    }
  }

  const latest = input.store.getSession(session.id) ?? session;
  const finalResult: CommandTurnResult = { session: latest, newMessages, steps, stoppedByLimit };
  input.onEvent?.({ type: "done", result: finalResult });
  return finalResult;
}

async function runLocalCliCommandTurn(input: CommandTurnInput, prompt: string): Promise<CommandTurnResult> {
  if (!input.cliRunner) {
    throw new Error("Local CLI runner is unavailable on this server instance.");
  }
  const { cliId, model } = parseCliModelSpec(input.session.model);
  const newMessages: CommandMessage[] = [];
  let session = input.session;
  const existing = input.store.listMessages(session.id);
  if (existing.length === 0 && session.title === "New Supervisory Session") {
    const autoTitle = prompt.replace(/\s+/g, " ").slice(0, 56);
    session = input.store.updateSession(session.id, { title: autoTitle }) ?? session;
  }

  const userMessage = input.store.appendMessage({
    sessionId: session.id,
    role: "user",
    content: prompt,
  });
  newMessages.push(userMessage);
  input.onEvent?.({ type: "user_saved", session, message: userMessage });

  if (input.signal?.aborted) throw new Error("Turn cancelled by operator.");
  input.onEvent?.({ type: "step_started", step: 1, maxSteps: 1 });
  const toolCallId = `cli_${randomBytes(6).toString("hex")}`;
  const workspaceRoot = session.workspaceHint?.trim() || input.cliRunner.defaultWorkspaceRoot();
  input.onEvent?.({
    type: "tool_started",
    step: 1,
    toolCallId,
    toolName: `${cliId} CLI`,
    arguments: { workspaceRoot, ...(model ? { model } : {}) },
  });

  const cliResult = await input.cliRunner.run({
    cliId,
    model,
    prompt,
    workspaceRoot,
    cliSessionId: session.cliSessionId,
    signal: input.signal,
    onSessionId: (sid) => {
      session = input.store.updateSession(session.id, { cliSessionId: sid }) ?? session;
    },
    onProgress: (label) => {
      input.onEvent?.({
        type: "tool_started",
        step: 1,
        toolCallId,
        toolName: `${cliId} · ${label}`,
        arguments: { workspaceRoot },
      });
    },
  });

  if (cliResult.cliSessionId && cliResult.cliSessionId !== session.cliSessionId) {
    session = input.store.updateSession(session.id, { cliSessionId: cliResult.cliSessionId }) ?? session;
  }

  const assistantMessage = input.store.appendMessage({
    sessionId: session.id,
    role: "assistant",
    content: cliResult.text,
  });
  newMessages.push(assistantMessage);
  input.onEvent?.({ type: "assistant_message", message: assistantMessage });

  const latest = input.store.getSession(session.id) ?? session;
  const finalResult: CommandTurnResult = { session: latest, newMessages, steps: 1, stoppedByLimit: false };
  input.onEvent?.({ type: "done", result: finalResult });
  return finalResult;
}
