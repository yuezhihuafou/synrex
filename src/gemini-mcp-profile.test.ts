import assert from "node:assert/strict";
import test from "node:test";
import { cleanGeminiSchema, flattenGeminiToolResult, geminiServerInstructions, geminiToolDescription, finishGeminiCommand } from "./gemini-mcp-profile.js";

test("Gemini guidance triggers execution from natural language while preserving host and authority constraints", () => {
  const shared = "GPT owns requirements. Follow project instructions. Commands are not sandboxed.";
  const instructions = geminiServerInstructions(shared, "codex");
  assert.match(instructions, /Use Synrex proactively/);
  assert.match(instructions, /not just when the user explicitly names Synrex/);
  assert.match(instructions, /修改文件或PPT/);
  assert.match(instructions, /reuse the returned workspaceId/i);
  assert.match(instructions, /never resubmit a possibly executed operation/i);
  assert.match(instructions, /do not bypass client confirmations/);
  assert.match(instructions, /Gemini owns requirements/);
  assert.doesNotMatch(instructions, /GPT owns requirements/);
  assert.equal(geminiServerInstructions(shared, "claude"), shared);
});

test("Gemini tool descriptions provide intent and keep safety-relevant original behavior", () => {
  const original = "Run commands. Commands are not sandboxed.";
  const description = geminiToolDescription("exec_command", original);
  assert.match(description, /build, test, generate deliverables/);
  assert.match(description, /taskId/);
  assert.ok(description.endsWith(original));
  assert.equal(geminiToolDescription("external_tool", "Original description"), "Original description");
});

test("Gemini schema cleanup flattens object and literal unions and removes unsafe numeric limits", () => {
  const cleaned = cleanGeminiSchema({
    title: "",
    properties: {
      review: {
        anyOf: [
          { type: "object", properties: { available: { const: true, type: "boolean" }, note: { type: "string" } }, required: ["available"] },
          { type: "object", properties: { available: { const: false, type: "boolean" }, reason: { type: "string" } }, required: ["available"] },
        ],
      },
      offset: { type: "integer", maximum: Number.MAX_SAFE_INTEGER },
      revision: { type: "integer", maximum: 9.00719925474099e15 },
    },
    additionalProperties: {},
  }) as Record<string, any>;
  const review = cleaned.properties.review;
  assert.equal(review.type, "object");
  assert.deepEqual(review.properties.available.enum, [true, false]);
  assert.deepEqual(review.required, ["available"]);
  assert.equal("maximum" in cleaned.properties.offset, false);
  assert.equal("maximum" in cleaned.properties.revision, false);
  assert.equal("additionalProperties" in cleaned, false);
  assert.equal("title" in cleaned, false);
  assert.doesNotMatch(JSON.stringify(cleaned), /"anyOf"|9007199254740991|9\.00719925474099e\+15/);
});

test("Gemini result flattening mirrors structuredContent into exactly one text block", () => {
  const result = flattenGeminiToolResult({
    content: [{ type: "text", text: "Opened workspace." }, { type: "text", text: "Execution node: gateway." }],
    structuredContent: { workspaceId: "ws_test", root: "/tmp/project" },
    isError: false,
  }) as any;
  assert.equal(result.content.length, 1);
  assert.equal(result.content[0].type, "text");
  assert.match(result.content[0].text, /Opened workspace\./);
  assert.match(result.content[0].text, /Execution node: gateway\./);
  assert.match(result.content[0].text, /"workspaceId":"ws_test"/);
  assert.deepEqual(result.structuredContent, { workspaceId: "ws_test", root: "/tmp/project" });
  assert.equal(result.isError, false);
});

test("Gemini receives stable continuation identifiers before a long tool result", () => {
  const log = "x".repeat(100_000);
  const result = flattenGeminiToolResult({
    content: [{ type: "text", text: log }],
    structuredContent: { workspaceId: "ws_test", taskId: "task_test", status: "working", result: log },
    isError: false,
  }) as any;
  assert.match(result.content[0].text.slice(0, 200), /"workspaceId":"ws_test","taskId":"task_test","status":"working"/);
  assert.ok(result.content[0].text.includes(log));
  assert.equal(result.structuredContent.result, log);
});

test("Gemini observes a short durable command once without replaying the write", async () => {
  const first = { content: [{ type: "text", text: "Initial output" }], structuredContent: { taskId: "task_example", running: true, runId: "run_example" } };
  const calls: unknown[] = [];
  const extra = { requestId: "request_example" };
  const result = await finishGeminiCommand(first, { workspaceId: "ws_example" }, extra, async (args, context) => {
    calls.push([args, context]);
    return { content: [{ type: "text", text: "Verified output" }], structuredContent: { taskId: "task_example", status: "completed", exitCode: 0 } };
  }, 100) as any;
  assert.deepEqual(calls, [[{ workspaceId: "ws_example", taskId: "task_example" }, extra]]);
  assert.equal(result.structuredContent.running, false);
  assert.equal(result.structuredContent.exitCode, 0);
  assert.equal(result.structuredContent.initialReceipt, first.structuredContent);
  assert.match(JSON.stringify(result.content), /Verified output/);
  assert.match(JSON.stringify(result.content), /Initial output/);
});

test("Gemini keeps its original task receipt on timeout, mismatch or failed observation", async () => {
  const first = { content: [{ type: "text", text: "Accepted" }], structuredContent: { taskId: "task_example", running: true } };
  const input = { workspaceId: "ws_example" };
  assert.equal(await finishGeminiCommand(first, input, {}, async () => { throw new Error("offline"); }, 10), first);
  assert.equal(await finishGeminiCommand(first, input, {}, async () => ({ structuredContent: { taskId: "other", status: "completed" } }), 10), first);
  assert.equal(await finishGeminiCommand(first, input, {}, () => new Promise(() => {}), 10, 1), first);
  assert.equal(await finishGeminiCommand(first, input, {}, async () => { throw new Error("must not call"); }, 4_001), first);
});
