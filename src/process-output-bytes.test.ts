import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { ProcessSessionManager } from "./process-sessions.js";

test("process pipes preserve original bytes while decoding split UTF-8 independently per stream", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "synrex-pipe-bytes-"));
  const manager = new ProcessSessionManager({ runRoot: root });
  t.after(async () => { await manager.shutdown(); await rm(root, { recursive: true, force: true }); });
  const script = join(root, "emit.cjs");
  // Advance only after the host has observed each chunk. This makes UTF-8
  // boundaries deterministic instead of relying on arbitrary pipe batching.
  const chunks = [["stdout", [0xe7]], ["stderr", [0xf0, 0x9f]],
    ["stdout", [0xbb, 0x93, 0xe6, 0x9e, 0x9c, 10]], ["stderr", [0x98, 0x80, 10]], ["stdout", [0xe7]]] as const;
  await writeFile(script, `const chunks=${JSON.stringify(chunks)}; let n=0;
function next(){if(n===chunks.length){process.stdin.destroy();return;}
const [stream, bytes]=chunks[n++];process[stream].write(Buffer.from(bytes));}
process.stdin.on('data', next);next();\n`);
  let snapshot = await manager.start({ workspaceId: "ws_bytes", workspaceRoot: root, cwd: root,
    command: `${JSON.stringify(process.execPath)} ${JSON.stringify(script)}`, yieldTimeMs: 100 });
  const sessionId = snapshot.sessionId!;
  assert.ok(sessionId);
  const previews = [snapshot.output];
  let bytes = 0;
  for (const [, chunk] of chunks) {
    bytes += chunk.length;
    for (let attempt = 0; attempt < 100 && snapshot.outputBytes < bytes; attempt++) {
      await delay(10);
      snapshot = await manager.write({ workspaceId: "ws_bytes", sessionId, yieldTimeMs: 0 });
      previews.push(snapshot.output);
    }
    assert.equal(snapshot.outputBytes, bytes, "raw byte count cannot depend on decoder replacement characters");
    snapshot = await manager.write({ workspaceId: "ws_bytes", sessionId, chars: "\n", yieldTimeMs: 100 });
    previews.push(snapshot.output);
  }
  if (snapshot.running) {
    snapshot = await manager.write({ workspaceId: "ws_bytes", sessionId, yieldTimeMs: 1000 });
    previews.push(snapshot.output);
  }
  assert.equal(snapshot.running, false);
  assert.equal(snapshot.exitCode, 0);
  assert.equal(previews.join(""), "结果\n😀\n�", "only the intentionally incomplete final byte needs a display replacement");
  const run = snapshot.runId;
  const runDir = join(root, `${run.slice(4, 8)}-${run.slice(8, 10)}-${run.slice(10, 12)}`, run);
  const expected = Buffer.from(chunks.flatMap(([, values]) => [...values]));
  assert.deepEqual(await readFile(join(runDir, "output.log")), expected);
  const meta = JSON.parse(await readFile(join(runDir, "meta.json"), "utf8"));
  assert.equal(meta.outputBytes, expected.length);
  assert.equal(meta.outputLines, 3);
  assert.equal(meta.sha256, createHash("sha256").update(expected).digest("hex"));
  assert.equal(meta.logError, null);
});
