import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";

export type CommandProvider = "cli" | "openai" | "anthropic" | "gemini";

export interface CommandSession {
  id: string;
  title: string;
  provider: CommandProvider;
  model: string;
  baseUrl?: string;
  nodeHint?: string;
  workspaceHint?: string;
  cliSessionId?: string;
  createdAt: string;
  updatedAt: string;
}

export interface CommandToolCallRecord {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface CommandMessage {
  id: number;
  sessionId: string;
  role: "user" | "assistant" | "tool";
  content: string;
  toolCalls?: CommandToolCallRecord[];
  toolName?: string;
  toolCallId?: string;
  toolArgs?: Record<string, unknown>;
  toolIsError?: boolean;
  structured?: Record<string, unknown>;
  createdAt: string;
}

const VALID_PROVIDERS = new Set<CommandProvider>(["cli", "openai", "anthropic", "gemini"]);

export function isCommandProvider(value: unknown): value is CommandProvider {
  return typeof value === "string" && VALID_PROVIDERS.has(value as CommandProvider);
}

export function defaultModelForProvider(provider: CommandProvider): string {
  if (provider === "cli") return "codex";
  if (provider === "anthropic") return "claude-sonnet-4-5";
  if (provider === "gemini") return "gemini-2.5-pro";
  return "gpt-4.1";
}

function parseJson<T>(raw: string | null): T | undefined {
  if (!raw) return undefined;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return undefined;
  }
}

export class CommandWorkbenchStore {
  private readonly db: Database.Database;

  constructor(stateDir: string) {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    this.db = new Database(path.join(stateDir, "command-workbench.db"));
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("foreign_keys = ON");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS command_sessions (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        base_url TEXT,
        node_hint TEXT,
        workspace_hint TEXT,
        cli_session_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS command_sessions_updated_idx
        ON command_sessions(updated_at DESC);
      CREATE TABLE IF NOT EXISTS command_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL REFERENCES command_sessions(id) ON DELETE CASCADE,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        tool_calls_json TEXT,
        tool_name TEXT,
        tool_call_id TEXT,
        tool_args_json TEXT,
        tool_is_error INTEGER NOT NULL DEFAULT 0,
        structured_json TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS command_messages_session_idx
        ON command_messages(session_id, id ASC);
    `);
    const cols = this.db.prepare("PRAGMA table_info(command_sessions)").all() as Array<{ name?: string }>;
    if (!cols.some((c) => c.name === "cli_session_id")) {
      this.db.exec("ALTER TABLE command_sessions ADD COLUMN cli_session_id TEXT");
    }
  }

  createSession(input: {
    title?: string;
    provider?: CommandProvider;
    model?: string;
    baseUrl?: string;
    nodeHint?: string;
    workspaceHint?: string;
  } = {}): CommandSession {
    const provider: CommandProvider = input.provider && isCommandProvider(input.provider)
      ? input.provider
      : "openai";
    const now = new Date().toISOString();
    const id = `cmd_${randomBytes(8).toString("hex")}`;
    const title = (input.title?.trim() || "New Supervisory Session").slice(0, 120);
    const model = (input.model?.trim() || defaultModelForProvider(provider)).slice(0, 120);
    const baseUrl = input.baseUrl?.trim() || undefined;
    const nodeHint = input.nodeHint?.trim() || undefined;
    const workspaceHint = input.workspaceHint?.trim() || undefined;
    this.db.prepare(`
      INSERT INTO command_sessions
        (id, title, provider, model, base_url, node_hint, workspace_hint, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, title, provider, model, baseUrl ?? null, nodeHint ?? null, workspaceHint ?? null, now, now);
    return { id, title, provider, model, baseUrl, nodeHint, workspaceHint, createdAt: now, updatedAt: now };
  }

  listSessions(limit = 50): CommandSession[] {
    const rows = this.db.prepare(`
      SELECT id, title, provider, model, base_url, node_hint, workspace_hint, cli_session_id, created_at, updated_at
      FROM command_sessions
      ORDER BY updated_at DESC
      LIMIT ?
    `).all(Math.max(1, Math.min(200, limit))) as Array<Record<string, string | null>>;
    return rows.map(rowToSession);
  }

  getSession(id: string): CommandSession | undefined {
    const row = this.db.prepare(`
      SELECT id, title, provider, model, base_url, node_hint, workspace_hint, cli_session_id, created_at, updated_at
      FROM command_sessions
      WHERE id = ?
    `).get(id) as Record<string, string | null> | undefined;
    return row ? rowToSession(row) : undefined;
  }

  updateSession(id: string, patch: {
    title?: string;
    provider?: CommandProvider;
    model?: string;
    baseUrl?: string | null;
    nodeHint?: string | null;
    workspaceHint?: string | null;
    cliSessionId?: string | null;
  }): CommandSession | undefined {
    const current = this.getSession(id);
    if (!current) return undefined;
    const next: CommandSession = {
      ...current,
      title: patch.title !== undefined ? (patch.title.trim() || current.title).slice(0, 120) : current.title,
      provider: patch.provider && isCommandProvider(patch.provider) ? patch.provider : current.provider,
      model: patch.model !== undefined ? (patch.model.trim() || current.model).slice(0, 120) : current.model,
      baseUrl: patch.baseUrl === null ? undefined : patch.baseUrl !== undefined ? (patch.baseUrl.trim() || undefined) : current.baseUrl,
      nodeHint: patch.nodeHint === null ? undefined : patch.nodeHint !== undefined ? (patch.nodeHint.trim() || undefined) : current.nodeHint,
      workspaceHint: patch.workspaceHint === null ? undefined : patch.workspaceHint !== undefined ? (patch.workspaceHint.trim() || undefined) : current.workspaceHint,
      cliSessionId: patch.cliSessionId === null ? undefined : patch.cliSessionId !== undefined ? (patch.cliSessionId.trim() || undefined) : current.cliSessionId,
      updatedAt: new Date().toISOString(),
    };
    this.db.prepare(`
      UPDATE command_sessions
      SET title = ?, provider = ?, model = ?, base_url = ?, node_hint = ?, workspace_hint = ?, cli_session_id = ?, updated_at = ?
      WHERE id = ?
    `).run(
      next.title,
      next.provider,
      next.model,
      next.baseUrl ?? null,
      next.nodeHint ?? null,
      next.workspaceHint ?? null,
      next.cliSessionId ?? null,
      next.updatedAt,
      id,
    );
    return next;
  }

  deleteSession(id: string): boolean {
    const result = this.db.prepare("DELETE FROM command_sessions WHERE id = ?").run(id);
    return result.changes > 0;
  }

  appendMessage(input: {
    sessionId: string;
    role: "user" | "assistant" | "tool";
    content: string;
    toolCalls?: CommandToolCallRecord[];
    toolName?: string;
    toolCallId?: string;
    toolArgs?: Record<string, unknown>;
    toolIsError?: boolean;
    structured?: Record<string, unknown>;
  }): CommandMessage {
    const now = new Date().toISOString();
    const info = this.db.prepare(`
      INSERT INTO command_messages
        (session_id, role, content, tool_calls_json, tool_name, tool_call_id, tool_args_json, tool_is_error, structured_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      input.sessionId,
      input.role,
      input.content,
      input.toolCalls ? JSON.stringify(input.toolCalls) : null,
      input.toolName ?? null,
      input.toolCallId ?? null,
      input.toolArgs ? JSON.stringify(input.toolArgs) : null,
      input.toolIsError ? 1 : 0,
      input.structured ? JSON.stringify(input.structured) : null,
      now,
    );
    this.db.prepare("UPDATE command_sessions SET updated_at = ? WHERE id = ?").run(now, input.sessionId);
    return {
      id: Number(info.lastInsertRowid),
      sessionId: input.sessionId,
      role: input.role,
      content: input.content,
      toolCalls: input.toolCalls,
      toolName: input.toolName,
      toolCallId: input.toolCallId,
      toolArgs: input.toolArgs,
      toolIsError: Boolean(input.toolIsError),
      structured: input.structured,
      createdAt: now,
    };
  }

  listMessages(sessionId: string, limit = 120): CommandMessage[] {
    const rows = this.db.prepare(`
      SELECT id, session_id, role, content, tool_calls_json, tool_name, tool_call_id,
             tool_args_json, tool_is_error, structured_json, created_at
      FROM (
        SELECT * FROM command_messages
        WHERE session_id = ?
        ORDER BY id DESC
        LIMIT ?
      )
      ORDER BY id ASC
    `).all(sessionId, Math.max(1, Math.min(400, limit))) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: Number(row.id),
      sessionId: String(row.session_id),
      role: row.role as "user" | "assistant" | "tool",
      content: String(row.content ?? ""),
      toolCalls: parseJson<CommandToolCallRecord[]>(row.tool_calls_json as string | null),
      toolName: (row.tool_name as string | null) ?? undefined,
      toolCallId: (row.tool_call_id as string | null) ?? undefined,
      toolArgs: parseJson<Record<string, unknown>>(row.tool_args_json as string | null),
      toolIsError: Boolean(row.tool_is_error),
      structured: parseJson<Record<string, unknown>>(row.structured_json as string | null),
      createdAt: String(row.created_at),
    }));
  }

  close(): void {
    this.db.close();
  }
}

function rowToSession(row: Record<string, string | null>): CommandSession {
  const provider = isCommandProvider(row.provider) ? row.provider : "openai";
  return {
    id: String(row.id),
    title: String(row.title),
    provider,
    model: String(row.model),
    baseUrl: row.base_url ?? undefined,
    nodeHint: row.node_hint ?? undefined,
    workspaceHint: row.workspace_hint ?? undefined,
    cliSessionId: row.cli_session_id ?? undefined,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}
