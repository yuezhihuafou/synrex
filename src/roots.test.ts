import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { assertAllowedPath, expandHomePath, resolveAllowedPath } from "./roots.js";
import test from "node:test";
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { AccessDeniedError, assertCanonicalAllowedPath, canonicalizeAllowedRoots, browseAllowedWorkspaces } from "./roots.js";

test("canonical browse contains traversal, sibling prefixes and symlinks; detects projects without executing metadata", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "browse-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "root"), sibling = join(dir, "root-other");
  for (const p of [root, sibling, join(root, "git"), join(root, "ros"), join(root, "plain"), join(root, "..valid"), join(root, "git", "nested"), join(root, "git", "nested", "deep"), join(root, ".hidden"), join(root, "node_modules")]) mkdirSync(p, { recursive: true });
  writeFileSync(join(root, "git", ".git"), "gitdir: /outside/never-read");
  writeFileSync(join(root, "ros", "package.xml"), '<!DOCTYPE package SYSTEM "file:///etc/passwd"><package></package>');
  writeFileSync(join(root, "plain", "package.xml"), "not a package");
  symlinkSync(sibling, join(root, "escape"), "dir");
  symlinkSync(join(root, "git"), join(root, "internal-link"), "dir");
  assert.deepEqual(canonicalizeAllowedRoots([root, root, join(dir, "missing")]), [realpathSync(root)]);
  for (const bad of [join(root, ".."), sibling, join(root, "escape")]) assert.throws(() => assertCanonicalAllowedPath(bad, [root]), AccessDeniedError);
  assert.equal(assertCanonicalAllowedPath(join(root, "..valid"), [root]), join(root, "..valid"));
  const result = browseAllowedWorkspaces({ allowedRoots: [root] });
  assert.equal(result.currentRoot, null);
  assert.equal(result.entries[0]?.path, root);
  assert.equal(result.entries.find((e) => e.name === "git")?.isGitRepo, true);
  assert.equal(result.entries.find((e) => e.name === "ros")?.isRos2Pkg, true);
  assert.equal(result.entries.find((e) => e.name === "plain")?.isRos2Pkg, false);
  assert.ok(result.entries.some((e) => e.name === "nested"));
  for (const name of ["deep", "escape", "internal-link", ".hidden", "node_modules"]) assert.ok(!result.entries.some((e) => e.name === name));
  assert.deepEqual(browseAllowedWorkspaces({ allowedRoots: [], query: "" }).entries, []);
  assert.deepEqual(browseAllowedWorkspaces({ allowedRoots: [root], query: "RoS" }).entries.map((e) => e.name), ["ros"]);
  assert.equal(browseAllowedWorkspaces({ allowedRoots: [root], root }).parentPath, null);
  assert.equal(browseAllowedWorkspaces({ allowedRoots: [root], root: join(root, "git") }).parentPath, root);
  assert.throws(() => browseAllowedWorkspaces({ allowedRoots: [root], root: join(root, "escape") }), AccessDeniedError);
  const limited = browseAllowedWorkspaces({ allowedRoots: [root], maxEntries: 2 });
  assert.equal(limited.entries.length, 2);
  assert.equal(limited.truncated, true);
  assert.ok(!browseAllowedWorkspaces({ allowedRoots: [root], depth: 1 }).entries.some((e) => e.name === "nested"));
  writeFileSync(join(root, "plain", "package.xml"), " ".repeat(4096) + "<package/>");
  assert.equal(browseAllowedWorkspaces({ allowedRoots: [root], query: "plain" }).entries[0]?.isRos2Pkg, false);
  symlinkSync(join(root, "ros", "package.xml"), join(root, "git", "package.xml"));
  assert.equal(browseAllowedWorkspaces({ allowedRoots: [root], root: join(root, "git") }).entries[0]?.isRos2Pkg, false);
  for (let i = 0; i < 170; i++) mkdirSync(join(root, `dir-${i}`));
  const capped = browseAllowedWorkspaces({ allowedRoots: [root], maxEntries: 1000 });
  assert.equal(capped.entries.length, 160);
  assert.equal(capped.truncated, true);
  let clock = 0;
  t.mock.method(Date, "now", () => clock += 100);
  assert.equal(browseAllowedWorkspaces({ allowedRoots: [root], timeoutMs: 1 }).truncated, true);
});

const home = homedir();

assert.equal(expandHomePath("~"), home);
assert.equal(expandHomePath("~/personal/devspace"), resolve(home, "personal", "devspace"));
assert.equal(expandHomePath("~user/project"), "~user/project");
assert.equal(expandHomePath("$HOME/project"), "$HOME/project");

assert.equal(
  assertAllowedPath("~/personal/devspace", [join(home, "personal")]),
  resolve(home, "personal", "devspace"),
);

assert.equal(
  assertAllowedPath("~/personal/devspace", ["~/personal"]),
  resolve(home, "personal", "devspace"),
);

assert.equal(
  resolveAllowedPath("~/file.txt", "/workspace", ["/workspace"]),
  resolve("/workspace", "~/file.txt"),
);

if (process.platform === "win32") {
  assert.throws(
    () => assertAllowedPath("C:\\Users\\Administrator", ["G:\\Projects\\Dev\\Github\\devspace"]),
    /Path is outside allowed roots/,
  );
}
