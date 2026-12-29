import assert from "node:assert/strict";
import test from "node:test";
import { evaluateOwnerRootLeases, isTrustedOwnerPolicyMetadata } from "./owner-root-leases.js";
import { join, resolve } from "node:path";

const home = resolve("test-owner-home");
const root = join(home, "app", "rules");
const sibling = resolve("test-sibling");
const now = Date.parse("2026-12-29T00:00:00Z");
const context = { nodeAlias: "test-node", uid: 1000, home, now };
const lease = { root, issuedAt: "2026-12-28T23:59:00Z", expiresAt: "2026-12-29T01:00:00Z" };
const input = { version: 1, nodeAlias: context.nodeAlias, uid: context.uid, leases: [lease] };
const dirs = (p: string) => [home, root, sibling, join(home, ".ssh")].includes(p) ? p : undefined;

test("exact independently approved directory is active only during its lease", () => {
  assert.deepEqual(evaluateOwnerRootLeases(input, context, dirs), [root]);
  assert.deepEqual(evaluateOwnerRootLeases(input, {...context, now: Date.parse(lease.expiresAt)}, dirs), []);
  assert.deepEqual(evaluateOwnerRootLeases({...input, leases: []}, context, dirs), []);
});
test("wrong node, wrong user, malformed or excessive lifetime fail closed", () => {
  for (const p of [
    {...input, nodeAlias:"other"}, {...input, uid: 99},
    {...input, leases:[{...lease, expiresAt:"2027-01-01T00:00:00Z"}]},
    {...input, leases:[{...lease, issuedAt:"invalid"}]},
    {...input, leases:[{...lease, root:"relative"}]},
    {...input, leases:[{...lease, root:sibling}]},
    {...input, leases:[{...lease, root:home}]},
    {...input, leases:[{...lease, root:join(home,".ssh")}]},
  ]) assert.deepEqual(evaluateOwnerRootLeases(p,context,dirs),[]);
  assert.deepEqual(evaluateOwnerRootLeases(input,{...context,uid:0},dirs),[]);
});
test("a directory that no longer resolves exactly cannot be authorized", () => {
  assert.deepEqual(evaluateOwnerRootLeases(input,context,p=>p===home?home:sibling),[]);
  assert.deepEqual(evaluateOwnerRootLeases(input,context,p=>p===home?home:undefined),[]);
});

test("non-administrator or writable policy paths are never trusted", () => {
  assert.equal(isTrustedOwnerPolicyMetadata({uid:0,mode:0o644}),true);
  assert.equal(isTrustedOwnerPolicyMetadata({uid:1000,mode:0o644}),false);
  assert.equal(isTrustedOwnerPolicyMetadata({uid:0,mode:0o664}),false);
  assert.equal(isTrustedOwnerPolicyMetadata({uid:0,mode:0o666}),false);
});
