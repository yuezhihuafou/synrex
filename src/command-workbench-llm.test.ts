import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import * as z from "zod/v4";
import { CommandWorkbenchStore } from "./command-workbench-store.js";
import { runCommandTurn, validateProviderBaseUrl, type CommandStreamEvent } from "./command-workbench-llm.js";
import { ToolInvoker } from "./tool-invoker.js";

function makeInvoker() {
  const invoker = new ToolInvoker();
  const calls: Array<{ name: string; input: Record<string, unknown> }> = [];
  (invoker.registrationTarget.registerTool as unknown as (
    name: string,
    def: Record<string, unknown>,
    handler: (input: Record<string, unknown>) => unknown,
  ) => void)(
    "show_changes",
    {
      description: "Return aggregate review diff",
      inputSchema: { workspaceId: z.string() },
    },
    async (input) => {
      calls.push({ name: "show_changes", input });
      return {
        content: [{ type: "text", text: "1 file changed" }],
        structuredContent: { workspaceId: input.workspaceId, summary: "1 file changed" },
        _meta: { card: { payload: { patch: "+hello world\n", summary: "1 file changed" } } },
      };
    },
  );
  return { invoker, calls };
}

test("validateProviderBaseUrl enforces HTTPS or loopback HTTP and rejects embedded credentials", () => {
  assert.equal(validateProviderBaseUrl("openai", "http://127.0.0.1:11434/v1"), "http://127.0.0.1:11434/v1");
  assert.equal(validateProviderBaseUrl("anthropic", "https://api.anthropic.com/"), "https://api.anthropic.com");
  assert.throws(() => validateProviderBaseUrl("openai", "http://example.com/v1"), /must use HTTPS/);
  assert.throws(() => validateProviderBaseUrl("openai", "https://user:pass@api.openai.com/v1"), /must not embed credentials/);
});

test("runCommandTurn executes OpenAI-compatible tool loop and preserves diff receipts", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "synrex-cmd-openai-"));
  const store = new CommandWorkbenchStore(dir);
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });

  const { invoker, calls } = makeInvoker();
  assert.equal(invoker.toolDefinitions()[0]?.name, "show_changes");
  assert.equal(invoker.toolDefinitions()[0]?.inputSchema.type, "object");

  const session = store.createSession({ provider: "openai", model: "qwen2.5-coder", baseUrl: "http://127.0.0.1:11434/v1" });
  let step = 0;
  const fakeFetch: typeof fetch = async (_url, init) => {
    step += 1;
    const req = JSON.parse(String(init?.body)) as { tools?: unknown[]; messages?: unknown[] };
    assert.ok(Array.isArray(req.tools) && req.tools.length === 1);
    if (step === 1) {
      return new Response(JSON.stringify({
        choices: [{
          message: {
            content: "",
            tool_calls: [{ id: "tc_1", type: "function", function: { name: "show_changes", arguments: "{\"workspaceId\":\"ws_abc\"}" } }],
          },
        }],
      }), { status: 200 });
    }
    return new Response(JSON.stringify({
      choices: [{ message: { content: "Reviewed diff: 1 file changed." } }],
    }), { status: 200 });
  };

  const result = await runCommandTurn({
    session,
    prompt: "Review workspace changes",
    systemInstructions: "Verify real diffs.",
    executor: invoker,
    store,
    fetchImpl: fakeFetch,
  });

  assert.equal(result.steps, 2);
  assert.equal(result.stoppedByLimit, false);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.input.workspaceId, "ws_abc");
  assert.equal(result.session.title, "Review workspace changes");
  const toolMsg = result.newMessages.find((m) => m.role === "tool");
  assert.equal((toolMsg?.structured?.card as { payload?: { patch?: string } })?.payload?.patch, "+hello world\n");
  assert.equal(result.newMessages.at(-1)?.content, "Reviewed diff: 1 file changed.");
});

test("runCommandTurn supports Anthropic and Gemini tool protocols and redacts API keys on error", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "synrex-cmd-multi-"));
  const store = new CommandWorkbenchStore(dir);
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
  const { invoker } = makeInvoker();

  const claude = store.createSession({ provider: "anthropic", model: "claude-sonnet-4-5" });
  let claudeStep = 0;
  const claudeResult = await runCommandTurn({
    session: claude,
    prompt: "Check diff",
    apiKey: "sk-ant-secret-999",
    systemInstructions: "",
    executor: invoker,
    store,
    fetchImpl: async () => {
      claudeStep += 1;
      if (claudeStep === 1) {
        return new Response(JSON.stringify({
          content: [{ type: "tool_use", id: "toolu_1", name: "show_changes", input: { workspaceId: "ws_c" } }],
        }), { status: 200 });
      }
      return new Response(JSON.stringify({
        content: [{ type: "text", text: "Claude verified diff." }],
      }), { status: 200 });
    },
  });
  assert.equal(claudeResult.newMessages.at(-1)?.content, "Claude verified diff.");

  const gemini = store.createSession({ provider: "gemini", model: "gemini-2.5-pro" });
  let geminiStep = 0;
  const geminiResult = await runCommandTurn({
    session: gemini,
    prompt: "Inspect diff",
    apiKey: "gem-secret-888",
    systemInstructions: "",
    executor: invoker,
    store,
    fetchImpl: async () => {
      geminiStep += 1;
      if (geminiStep === 1) {
        return new Response(JSON.stringify({
          candidates: [{ content: { parts: [{ functionCall: { name: "show_changes", args: { workspaceId: "ws_g" } } }] } }],
        }), { status: 200 });
      }
      return new Response(JSON.stringify({
        candidates: [{ content: { parts: [{ text: "Gemini verified diff." }] } }],
      }), { status: 200 });
    },
  });
  assert.equal(geminiResult.newMessages.at(-1)?.content, "Gemini verified diff.");

  await assert.rejects(
    async () => runCommandTurn({
      session: gemini,
      prompt: "Trigger error",
      apiKey: "super-secret-token-xyz",
      systemInstructions: "",
      executor: invoker,
      store,
      fetchImpl: async () => new Response("Rejected key super-secret-token-xyz", { status: 401 }),
    }),
    (error: Error) => {
      assert.doesNotMatch(error.message, /super-secret-token-xyz/);
      assert.match(error.message, /\[REDACTED\]/);
      return true;
    },
  );
});

test("runCommandTurn emits ordered stream events, preserves bounded inline images, and honors AbortSignal", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "synrex-cmd-stream-"));
  const store = new CommandWorkbenchStore(dir);
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });

  const invoker = new ToolInvoker();
  (invoker.registrationTarget.registerTool as unknown as (
    name: string,
    def: Record<string, unknown>,
    handler: (input: Record<string, unknown>) => unknown,
  ) => void)(
    "capture_frame",
    { description: "Capture snapshot", inputSchema: { topic: z.string() } },
    async () => ({
      content: [
        { type: "text", text: "Captured JPEG snapshot" },
        { type: "image", mimeType: "image/jpeg", data: "ZmFrZS1qcGVn" },
        { type: "image", mimeType: "image/svg+xml", data: "PHN2Zz48L3N2Zz4=" },
      ],
      structuredContent: { status: "ok", runId: "run_snap_1" },
    }),
  );

  const session = store.createSession({ provider: "openai", model: "qwen2.5-coder", baseUrl: "http://127.0.0.1:11434/v1" });
  const events: CommandStreamEvent[] = [];
  let step = 0;
  const result = await runCommandTurn({
    session,
    prompt: "Capture camera snapshot",
    systemInstructions: "",
    executor: invoker,
    store,
    onEvent: (event) => events.push(event),
    fetchImpl: async () => {
      step += 1;
      if (step === 1) {
        return new Response(JSON.stringify({
          choices: [{
            message: {
              content: "Capturing now.",
              tool_calls: [{ id: "tc_img", type: "function", function: { name: "capture_frame", arguments: "{\"topic\":\"/cam\"}" } }],
            },
          }],
        }), { status: 200 });
      }
      return new Response(JSON.stringify({
        choices: [{ message: { content: "Snapshot verified." } }],
      }), { status: 200 });
    },
  });

  assert.deepEqual(
    events.map((e) => e.type),
    ["user_saved", "step_started", "assistant_message", "tool_started", "tool_finished", "step_started", "assistant_message", "done"],
  );
  const toolMsg = result.newMessages.find((m) => m.role === "tool");
  const images = toolMsg?.structured?.images as Array<{ mimeType: string; data: string }> | undefined;
  assert.deepEqual(images, [{ mimeType: "image/jpeg", data: "ZmFrZS1qcGVn" }]);
  assert.equal(toolMsg?.structured?.runId, "run_snap_1");

  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    async () => runCommandTurn({
      session,
      prompt: "Should abort immediately",
      systemInstructions: "",
      executor: invoker,
      store,
      signal: controller.signal,
      fetchImpl: async () => { throw new Error("fetch must not be called when already aborted"); },
    }),
    /cancelled by operator/i,
  );
});

test("runCommandTurn runs keyless local CLI sessions and persists cliSessionId across turns", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "synrex-cmd-cli-"));
  const store = new CommandWorkbenchStore(dir);
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });

  const { invoker } = makeInvoker();
  const seenSessions: Array<string | undefined> = [];
  const events: CommandStreamEvent[] = [];
  const cliRunner = {
    listProviders: () => [{ id: "codex", label: "Codex CLI", available: true }],
    defaultWorkspaceRoot: () => "/tmp/project",
    allowedRoots: () => ["/tmp/project"],
    run: async (input: { cliId: string; model?: string; prompt: string; cliSessionId?: string; onSessionId?: (id: string) => void; onProgress?: (l: string) => void }) => {
      seenSessions.push(input.cliSessionId);
      input.onSessionId?.("thread_codex_001");
      input.onProgress?.("inspecting workspace");
      return {
        text: `CLI(${input.cliId}${input.model ? ":" + input.model : ""}) replied to: ${input.prompt}`,
        cliSessionId: "thread_codex_001",
      };
    },
  };

  const session = store.createSession({ provider: "cli", model: "codex:gpt-5.4" });
  const turn1 = await runCommandTurn({
    session,
    prompt: "Check git status",
    systemInstructions: "",
    executor: invoker,
    cliRunner,
    store,
    onEvent: (ev) => events.push(ev),
  });
  assert.equal(turn1.session.cliSessionId, "thread_codex_001");
  assert.equal(turn1.newMessages.at(-1)?.content, "CLI(codex:gpt-5.4) replied to: Check git status");
  assert.ok(events.some((e) => e.type === "tool_started" && e.toolName.includes("inspecting workspace")));

  const turn2 = await runCommandTurn({
    session: turn1.session,
    prompt: "Now run tests",
    systemInstructions: "",
    executor: invoker,
    cliRunner,
    store,
  });
  assert.deepEqual(seenSessions, [undefined, "thread_codex_001"]);
  assert.equal(turn2.newMessages.at(-1)?.content, "CLI(codex:gpt-5.4) replied to: Now run tests");
});
