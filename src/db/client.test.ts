import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { databasePath, openReadOnlyDatabase, openExistingWritableDatabase } from "./client.js";

test("existing database entrypoints never provision or migrate; reader remains read-only", (t) => {
  const root = mkdtempSync(join(tmpdir(), "synrex-db-entry-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const open of [openReadOnlyDatabase, openExistingWritableDatabase]) {
    assert.throws(() => open(join(root, "missing")));
    assert.equal(existsSync(join(root, "missing")), false);
    assert.throws(() => open(root));
    assert.equal(existsSync(databasePath(root)), false);
  }
  const seed = new Database(databasePath(root));
  seed.exec("create table sentinel (value text); insert into sentinel values ('existing')");
  seed.close();
  const mode = statSync(databasePath(root)).mode;
  const reader = openReadOnlyDatabase(root, { timeoutMs: 13 });
  try {
    assert.deepEqual(reader.prepare("select * from sentinel").get(), { value: "existing" });
    assert.throws(() => reader.exec("insert into sentinel values ('forbidden')"), /readonly/i);
    assert.equal(reader.pragma("journal_mode", { simple: true }), "delete");
    assert.deepEqual(reader.prepare("select name from sqlite_master where type='table'").all(), [{ name: "sentinel" }]);
  } finally { reader.close(); }
  const writer = openExistingWritableDatabase(root, { timeoutMs: 17 });
  try {
    assert.equal(writer.pragma("busy_timeout", { simple: true }), 17);
    writer.exec("insert into sentinel values ('written')");
    assert.equal(writer.pragma("journal_mode", { simple: true }), "delete");
    assert.deepEqual(writer.prepare("select name from sqlite_master where type='table'").all(), [{ name: "sentinel" }]);
  } finally { writer.close(); }
  assert.equal(statSync(databasePath(root)).mode, mode);
  assert.equal(existsSync(`${databasePath(root)}-wal`), false);
});
