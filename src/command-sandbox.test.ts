import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { prepareSandboxedCommand, probeCommandSandbox, SandboxUnavailableError, sandboxCommandLine } from "./command-sandbox.js";
import { createDefaultCommandExecutor } from "./workflow-runtime.js";

test("none passes through unchanged without probing", () => {
  const env = { TOKEN: "unchanged" }; const args = ["-c", "true"];
  const plan = prepareSandboxedCommand({ command: "/bin/sh", args, env, workspaceRoot: "/missing", probe: () => { throw Error("unexpected"); } });
  assert.equal(plan.command, "/bin/sh"); assert.equal(plan.args, args); assert.equal(plan.env, env); assert.equal(plan.sandboxed, false);
});

test("explicit sandbox rejects unsupported platform, missing bwrap, unsafe roots and cwd", t => {
  const root = mkdtempSync(join(tmpdir(), "sandbox-test-")); t.after(() => rmSync(root, { recursive: true, force: true }));
  const base = { command: "/bin/true", args: [], workspaceRoot: root, profile: "bwrap-readonly" as const };
  assert.throws(() => prepareSandboxedCommand({ ...base, platform: "darwin" }), SandboxUnavailableError);
  assert.throws(() => prepareSandboxedCommand({ ...base, probe: () => ({ available: false, reason: "missing bwrap" }) }), /missing bwrap/);
  for (const workspaceRoot of ["/", "/home", userInfo().homedir, "/nonexistent-sandbox-root"]) assert.throws(() => prepareSandboxedCommand({ ...base, workspaceRoot }), SandboxUnavailableError);
  assert.throws(() => prepareSandboxedCommand({ ...base, cwd: "/" }), /cwd/);
});

test("injected capability probe: mount plan, secret filtering, stable digest and shell serialization", t => {
  const root = mkdtempSync(join(tmpdir(), "sandbox-plan-")); mkdirSync(join(root, ".git"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const options = { command: "/bin/sh", args: ["-c", "echo '$HOME'"], workspaceRoot: root,
    profile: "bwrap-workspace-write" as const, env: { OPENAI_API_KEY: "secret", SSH_AUTH_SOCK: "/secret", LD_PRELOAD: "/evil" },
    probe: () => ({ available: true, bwrapPath: "/usr/bin/bwrap" }) };
  const plan = prepareSandboxedCommand(options);
  assert.equal(plan.evidence.configDigest, prepareSandboxedCommand(options).evidence.configDigest);
  assert.ok(plan.args.includes("--unshare-net")); assert.ok(plan.args.includes("--unshare-pid"));
  assert.ok(plan.args.includes("--clearenv"));
  assert.ok(plan.args.join(" ").includes(`--ro-bind ${root}/.git ${root}/.git`));
  assert.ok(plan.args.join(" ").includes(`--bind ${root} ${root}`));
  assert.equal(plan.env.OPENAI_API_KEY, undefined);
  assert.ok(!sandboxCommandLine(plan).includes("secret"));
  assert.notEqual(plan.evidence.configDigest, prepareSandboxedCommand({ ...options, network: "host" }).evidence.configDigest);
});

test("real bwrap rejects writes outside workspace and to .git", t => {
  const probe = probeCommandSandbox("bwrap-workspace-write");
  if (!probe.available) return t.skip(`Real nested bwrap unavailable; injected plan tests run: ${probe.reason}`);
  const root = mkdtempSync(join(tmpdir(), "sandbox-real-")); const workspace = join(root, "workspace");
  mkdirSync(workspace); mkdirSync(join(workspace, ".git")); writeFileSync(join(root, "outside"), "keep");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const plan = prepareSandboxedCommand({ command: "/bin/sh", args: ["-c", `echo yes > '${workspace}/ok'; echo bad > '${root}/outside'; echo bad > '${workspace}/.git/bad'`], workspaceRoot: workspace, profile: "bwrap-workspace-write" });
  const result = spawnSync(plan.command, plan.args, { env: plan.env, encoding: "utf8" });
  assert.notEqual(result.status, 0); assert.equal(readFileSync(join(workspace, "ok"), "utf8"), "yes\n");
  assert.equal(readFileSync(join(root, "outside"), "utf8"), "keep");
});

test("direct and durable execution both refuse invalid sandbox before executing", async () => {
  let starts = 0;
  const durable = { available: true, start: async () => { starts++; throw Error("must not execute"); }, get: async () => { throw Error("unused"); }, cancel: async () => { throw Error("unused"); } };
  for (const executor of [createDefaultCommandExecutor(), createDefaultCommandExecutor(durable)]) {
    await assert.rejects(executor.run({ command: "touch /tmp/never", cwd: "/", workspaceRoot: "/", workspaceId: "ws", signal: new AbortController().signal, sandboxProfile: "bwrap-readonly" }), SandboxUnavailableError);
  }
  assert.equal(starts, 0);
});
