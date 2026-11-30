import assert from "node:assert/strict";
import test from "node:test";
import { isCodexMcpClient, isGeminiMcpClient, SYNREX_EXPLICIT_SELECTION_RULE } from "./mcp-client-policy.js";

test("Codex-originated MCP identifiers are recognized regardless of machine", () => {
  for (const value of ["codex", "Codex CLI", "openai-codex/1.2", "Codex Desktop", "codex-code-mode"]) {
    assert.equal(isCodexMcpClient({ registeredName: value }), true, value);
    assert.equal(isCodexMcpClient({ userAgent: value }), true, value);
    assert.equal(isCodexMcpClient({ initializeClientName: value }), true, value);
  }
});

test("Gemini Connected Apps and explicit Gemini MCP clients select the Gemini profile", () => {
  assert.equal(isGeminiMcpClient({ googleConnectedApp: true, registeredName: "Google" }), true);
  for (const value of ["Gemini", "Google Gemini", "Gemini Connected Apps", "gemini-mcp/1.0"]) {
    assert.equal(isGeminiMcpClient({ clientName: value }), true, value);
    assert.equal(isGeminiMcpClient({ userAgent: value }), true, value);
    assert.equal(isGeminiMcpClient({ registeredName: value }), true, value);
  }
});

test("generic Google, ChatGPT, Claude and other MCP clients do not select Gemini", () => {
  for (const value of [undefined, "Google", "ChatGPT", "Claude Desktop", "Codex", "Synrex", "other-client"]) {
    assert.equal(isGeminiMcpClient({ registeredName: value, userAgent: value, clientName: value }), false, String(value));
  }
});

test("ordinary ChatGPT clients and incidental strings do not match Codex", () => {
  for (const value of [undefined, "ChatGPT", "Claude Desktop", "codexchange", "Synrex", "other-client"]) {
    assert.equal(isCodexMcpClient({ registeredName: value, userAgent: value }), false);
  }
  assert.match(SYNREX_EXPLICIT_SELECTION_RULE, /ordinary Chat, use Synrex normally/);
  assert.match(SYNREX_EXPLICIT_SELECTION_RULE, /official native tools for the current execution environment, not Synrex/);
  assert.match(SYNREX_EXPLICIT_SELECTION_RULE, /another authorized Synrex network host/);
});
