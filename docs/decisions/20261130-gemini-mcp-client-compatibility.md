# Gemini MCP client compatibility

Status: implemented in the shared Synrex MCP coordinator.

## Problem

Google Gemini Connected Apps consumes only the first text content block for
some tool calls and accepts a narrower Function Calling JSON Schema subset.
The MCP tool annotations also need explicit `false` values: omitted safety
hints are interpreted conservatively and cause avoidable read confirmations.

## Decision

- Keep one public MCP/OAuth service and one Cloudflare ingress per deployed
  coordinator. Gemini is a client of the existing service, not a separate
  deployment or execution peer.
- Apply explicit read-only, internal-state-write, and destructive annotations
  at the shared tool-registration boundary for all clients.
- Identify Google Connected Apps from its registered `user_bound_custom-mcp`
  OAuth redirect URIs. Also recognize an explicit Gemini MCP client name for
  generic OAuth registrations. Client identity selects serialization only;
  it is not an authorization signal.
- Apply Gemini-specific schema cleanup and one-text-block result flattening
  after coordinator routing, preserving the original `structuredContent` and
  coordinator-visible workspace/task IDs.
- Keep file edits, task cancellation, arbitrary command execution, and mounted
  remote MCP invocation explicitly destructive. No safety boundary is relaxed.

## Compatibility and verification

ChatGPT, Claude, Codex, and unknown clients keep the existing result shape and
schema. The shared explicit annotations apply to every client. Tests cover
modern and stateless legacy HTTP requests, the real Google Connected Apps OAuth
registration flow, Gemini schema/result adaptation, and multi-node handle
rewriting. Production promotion remains a separate immutable release step.
