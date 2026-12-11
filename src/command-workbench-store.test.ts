import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { CommandWorkbenchStore } from "./command-workbench-store.js";

test("CommandWorkbenchStore persists multi-session history, tool receipts, and cascades deletes", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "synrex-cmd-store-"));
  let store = new CommandWorkbenchStore(dir);
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  const s1 = store.createSession({ title: "GPU training debug", provider: "openai", model: "gpt-4.1", nodeHint: "gpu-4090" });
  const s2 = store.createSession({ provider: "anthropic" });
  assert.equal(s2.model, "claude-sonnet-4-5");
  assert.equal(store.listSessions().length, 2);

  store.appendMessage({ sessionId: s1.id, role: "user", content: "Inspect failing test" });
  store.appendMessage({
    sessionId: s1.id,
    role: "assistant",
    content: "",
    toolCalls: [{ id: "call_1", name: "open_workspace", arguments: { path: "/repo" } }],
  });
  store.appendMessage({
    sessionId: s1.id,
    role: "tool",
    content: "Workspace opened",
    toolName: "open_workspace",
    toolCallId: "call_1",
    toolArgs: { path: "/repo" },
    structured: { workspaceId: "ws_12345" },
  });
  store.appendMessage({ sessionId: s1.id, role: "assistant", content: "Opened ws_12345." });

  const updated = store.updateSession(s1.id, { baseUrl: "http://127.0.0.1:11434/v1", nodeHint: null });
  assert.equal(updated?.baseUrl, "http://127.0.0.1:11434/v1");
  assert.equal(updated?.nodeHint, undefined);

  store.close();
  store = new CommandWorkbenchStore(dir);

  const reloaded = store.listMessages(s1.id);
  assert.equal(reloaded.length, 4);
  assert.equal(reloaded[1]?.toolCalls?.[0]?.name, "open_workspace");
  assert.equal(reloaded[2]?.structured?.workspaceId, "ws_12345");

  assert.equal(store.deleteSession(s1.id), true);
  assert.equal(store.getSession(s1.id), undefined);
  assert.equal(store.listMessages(s1.id).length, 0);
});
