import * as z from "zod/v4";
import type { McpRegistrationTarget } from "./mcp-modern-server.js";

type ToolHandler = (input: unknown, extra: Record<string, unknown>) => unknown;

export interface RegisteredToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

function toJsonSchema(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== "object") {
    return { type: "object", properties: {} };
  }
  try {
    const schema = raw instanceof z.ZodType
      ? raw
      : z.object(raw as Record<string, z.ZodType>);
    const converted = z.toJSONSchema(schema, { unrepresentable: "any" }) as Record<string, unknown>;
    const { $schema: _ignored, ...rest } = converted;
    return rest;
  } catch {
    return { type: "object", properties: {} };
  }
}

export class ToolInvoker {
  private readonly handlers = new Map<string, ToolHandler>();
  private readonly definitions = new Map<string, RegisteredToolDefinition>();

  readonly registrationTarget: McpRegistrationTarget = {
    registerTool: ((
      name: string,
      definition: Record<string, unknown>,
      handler: ToolHandler,
    ) => {
      if (this.handlers.has(name)) throw new Error(`Tool already registered: ${name}`);
      this.handlers.set(name, handler);
      const description = typeof definition?.description === "string" ? definition.description : "";
      this.definitions.set(name, {
        name,
        description,
        inputSchema: toJsonSchema(definition?.inputSchema),
      });
      return {};
    }) as McpRegistrationTarget["registerTool"],
    registerResource: (() => ({})) as unknown as McpRegistrationTarget["registerResource"],
  };

  has(name: string): boolean {
    return this.handlers.has(name);
  }

  /** Advertise the exact local tool surface, never inferred remote features. */
  registeredToolNames(): string[] {
    return [...this.handlers.keys()].sort();
  }

  toolDefinitions(): RegisteredToolDefinition[] {
    return [...this.definitions.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  async call(
    name: string,
    input: Record<string, unknown>,
    meta?: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const handler = this.handlers.get(name);
    if (!handler) throw new Error(`Unknown node-runtime tool: ${name}`);
    const result = await handler(input, {
      _meta: meta,
      signal: AbortSignal.timeout(10 * 60_000),
    });
    if (!result || typeof result !== "object" || Array.isArray(result)) {
      throw new Error(`Tool ${name} returned a non-object result.`);
    }
    return result as Record<string, unknown>;
  }
}
