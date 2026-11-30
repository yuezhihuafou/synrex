import * as z from "zod/v4";
import type { McpRegistrationTarget } from "./mcp-modern-server.js";

type JsonRecord = Record<string, any>;

function cleanDescription(value: string): string {
  return value
    .replace(/ChatGPT project identity is not inferred\.?/gi, "")
    .replace(/Only if the user explicitly selected Synrex:\s*/gi, "")
    .replace(/Do not use as a fallback for Codex or generic coding\.?/gi, "")
    .replace(/Chat may use Synrex normally; Codex and Work use native tools locally and Synrex for remote hosts when needed\.?/gi, "")
    .replace(/\b(?:on )?six-tool clients\b/gi, "")
    .replace(/\s{2,}/g, " ")
    .trim();
}

function isEmptyObject(value: unknown): boolean {
  return Boolean(value && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value as Record<string, unknown>).length === 0);
}

/** Remove schema constructs that Gemini Function Calling rejects or mishandles. */
export function cleanGeminiSchema(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(cleanGeminiSchema);
  if (!value || typeof value !== "object") return value;

  const result: JsonRecord = {};
  for (const [key, item] of Object.entries(value as JsonRecord)) {
    if (key === "title" && item === "") continue;
    if (key === "maximum" && typeof item === "number" && item >= Number.MAX_SAFE_INTEGER - 2) continue;
    if (key === "additionalProperties" && isEmptyObject(item)) continue;
    if (key === "description" && typeof item === "string") result[key] = cleanDescription(item);
    else result[key] = cleanGeminiSchema(item);
  }

  if (Array.isArray(result.anyOf)) {
    const branches = result.anyOf as JsonRecord[];
    delete result.anyOf;
    if (branches.length > 0 && branches.every((branch) => branch.type === "object" || branch.properties)) {
      const properties: JsonRecord = {};
      for (const branch of branches) {
        for (const [name, property] of Object.entries(branch.properties ?? {})) {
          const previous = properties[name];
          properties[name] = previous === undefined
            ? property
            : cleanGeminiSchema({ anyOf: [previous, property] });
        }
      }
      const required = (branches[0]?.required ?? [])
        .filter((name: string) => branches.every((branch) => branch.required?.includes(name)));
      Object.assign(result, {
        type: "object",
        properties,
        ...(required.length > 0 ? { required } : {}),
      });
    } else {
      const values = branches.flatMap((branch) => branch.enum
        ?? (Object.hasOwn(branch, "const") ? [branch.const] : []));
      if (values.length > 0 && branches.every((branch) => branch.enum || Object.hasOwn(branch, "const"))) {
        result.enum = [...new Set(values)];
        if (values.every((item) => typeof item === "string")) result.type = "string";
        else if (values.every((item) => typeof item === "boolean")) result.type = "boolean";
        else if (values.every((item) => typeof item === "number")) result.type = "number";
      } else {
        const types = [...new Set(branches.map((branch) => branch.type).filter(Boolean))];
        if (types.length === 1) result.type = types[0];
      }
    }
  }

  if (Object.hasOwn(result, "const")) {
    result.enum = [result.const];
    delete result.const;
  }
  return result;
}

function geminiToolSchema(raw: any, toolName: string, direction: "input" | "output"): any {
  if (!raw) return raw;
  const schema = raw["~standard"] ? raw : z.object(raw);
  const standard = schema["~standard"];
  const dictionaryField = direction === "input"
    ? toolName === "project" ? "args"
      : toolName === "task_update" ? "inputResponses" : undefined
    : undefined;

  const jsonSchema = (io: "input" | "output", options: unknown) => {
    const generated = standard.jsonSchema[io](options);
    const cleaned = cleanGeminiSchema(generated) as JsonRecord;
    if (dictionaryField && cleaned.properties?.[dictionaryField]) {
      cleaned.properties[dictionaryField] = {
        type: "string",
        description: "JSON-encoded object. Supply a JSON string such as {}.",
      };
    }
    return cleaned;
  };

  return {
    "~standard": {
      ...standard,
      jsonSchema: {
        input: (options: unknown) => jsonSchema("input", options),
        output: (options: unknown) => jsonSchema("output", options),
      },
      validate(value: unknown) {
        let normalized = value;
        if (dictionaryField && value && typeof value === "object" && !Array.isArray(value)) {
          const record = value as JsonRecord;
          if (typeof record[dictionaryField] === "string") {
            try {
              normalized = { ...record, [dictionaryField]: JSON.parse(record[dictionaryField]) };
            } catch {
              return { issues: [{ message: `${dictionaryField} must contain a valid JSON object string` }] };
            }
          }
        }
        return standard.validate(normalized);
      },
    },
  };
}

/**
 * Gemini's current MCP connector reads only content[0].text. Keep the original
 * structuredContent for MCP-aware clients while mirroring it into one text
 * block for Gemini. This wrapper is applied after multi-node routing so IDs
 * have already been rewritten to their coordinator-visible values.
 */
export function flattenGeminiToolResult(result: unknown): unknown {
  if (!result || typeof result !== "object" || Array.isArray(result)) return result;
  const value = result as JsonRecord;
  const blocks = Array.isArray(value.content) ? value.content : [];
  const text = blocks.map((block: JsonRecord) => block?.type === "text"
    ? String(block.text ?? "")
    : JSON.stringify(block)).filter(Boolean);
  if (value.structuredContent !== undefined) {
    text.push(`Structured result (JSON):\n${JSON.stringify(value.structuredContent)}`);
  }
  return {
    ...value,
    content: [{ type: "text", text: text.join("\n\n") }],
  };
}

export function withGeminiMcpProfile(target: McpRegistrationTarget): McpRegistrationTarget {
  return {
    registerTool: ((name: string, definition: JsonRecord, handler: (...args: any[]) => any) => {
      const annotations = definition.annotations && typeof definition.annotations === "object"
        ? { ...definition.annotations }
        : undefined;
      if (annotations?.title === "") delete annotations.title;
      const adapted: JsonRecord = {
        ...definition,
        ...(definition.description !== undefined
          ? { description: cleanDescription(String(definition.description)) }
          : {}),
        ...(annotations ? { annotations } : {}),
        inputSchema: geminiToolSchema(definition.inputSchema, name, "input"),
        outputSchema: geminiToolSchema(definition.outputSchema, name, "output"),
      };
      return (target.registerTool as any)(name, adapted, async (...args: any[]) =>
        flattenGeminiToolResult(await handler(...args)));
    }) as McpRegistrationTarget["registerTool"],
    registerResource: target.registerResource.bind(target),
  };
}
