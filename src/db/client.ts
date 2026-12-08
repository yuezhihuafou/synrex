import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import * as schema from "./schema.js";
import { migrateDatabase } from "./migrations.js";

export type SqliteDatabase = Database.Database;
export type AppDatabase = ReturnType<typeof createDrizzleDatabase>;

export interface DatabaseHandle {
  sqlite: SqliteDatabase;
  db: AppDatabase;
  close(): void;
}

export function databasePath(stateDir: string): string {
  return join(stateDir, "devspace.sqlite");
}

/** Borrow an existing owner database without provisioning or migrating it. */
export function openReadOnlyDatabase(stateDir: string, options: { timeoutMs?: number } = {}): SqliteDatabase {
  return new Database(databasePath(stateDir), {
    readonly: true, fileMustExist: true, timeout: options.timeoutMs ?? 5000,
  });
}

/** Existing-file writer; the caller owns its lifetime and optional feature tables. */
export function openExistingWritableDatabase(stateDir: string, options: { timeoutMs?: number } = {}): SqliteDatabase {
  const timeout = options.timeoutMs ?? 5000;
  const sqlite = new Database(databasePath(stateDir), { fileMustExist: true, timeout });
  try {
    sqlite.pragma(`busy_timeout = ${timeout}`);
    return sqlite;
  } catch (error) {
    sqlite.close();
    throw error;
  }
}

export function openDatabase(stateDir: string): DatabaseHandle {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  chmodSync(stateDir, 0o700);
  const path = databasePath(stateDir);
  const sqlite = new Database(path);
  chmodSync(path, 0o600);
  sqlite.pragma("journal_mode = WAL");
  sqlite.pragma("synchronous = NORMAL");
  sqlite.pragma("busy_timeout = 5000");
  sqlite.pragma("foreign_keys = ON");
  migrateDatabase(sqlite);

  return {
    sqlite,
    db: createDrizzleDatabase(sqlite),
    close: () => sqlite.close(),
  };
}

function createDrizzleDatabase(sqlite: SqliteDatabase) {
  return drizzle(sqlite, { schema });
}
