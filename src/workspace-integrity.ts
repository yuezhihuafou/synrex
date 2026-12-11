import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readlinkSync } from "node:fs";
import { join } from "node:path";

export function integrityGit(root: string, ...args: string[]): string {
  return execFileSync("git", ["-C", root, ...args], {
    encoding: "utf8", timeout: 5_000, maxBuffer: 8 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

// Deliberate cache boundary; never delete or traverse dependency/build caches.
const caches = new Set([".git", "node_modules", ".venv", "dist", "build"]);
export function ignoredFiles(root: string): string[] {
  return integrityGit(root, "ls-files", "--others", "--ignored", "--exclude-standard", "-z",
    "--", ".", ...[...caches].map(name => `:(exclude,glob)**/${name}/**`))
    .split("\0").filter(file => file && !file.split("/").some(part => caches.has(part))).sort();
}

export function contentDigest(root: string, files: string[]): string {
  if (files.length > 4096) throw new Error("Workspace snapshot file limit exceeded");
  const hash = createHash("sha256");
  let bytes = 0;
  for (const file of [...files].sort()) {
    const full = join(root, file);
    const st = lstatSync(full);
    bytes += st.size;
    if (bytes > 32 * 1024 * 1024) throw new Error("Workspace snapshot byte limit exceeded");
    if (!st.isFile() && !st.isSymbolicLink()) throw new Error(`Unsupported workspace entry: ${file}`);
    const data = st.isSymbolicLink() ? Buffer.from(readlinkSync(full)) : readFileSync(full);
    hash.update(JSON.stringify([file, st.mode, data.length]));
    hash.update(data);
  }
  return hash.digest("hex");
}

export function ignoredDigest(root: string): string {
  return contentDigest(root, ignoredFiles(root));
}

export function councilFingerprint(root: string): string {
  const hash = createHash("sha256");
  for (const args of [["rev-parse", "HEAD"], ["status", "--porcelain", "-z"],
    ["diff", "--binary"], ["diff", "--cached", "--binary"]]) hash.update(integrityGit(root, ...args));
  hash.update(contentDigest(root, integrityGit(root, "ls-files", "--others", "--exclude-standard", "-z").split("\0").filter(Boolean)));
  hash.update(ignoredDigest(root));
  return hash.digest("hex");
}
