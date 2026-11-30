import assert from "node:assert/strict";
import test from "node:test";
import { cleanGeminiSchema, flattenGeminiToolResult } from "./gemini-mcp-profile.js";

test("Gemini schema cleanup flattens object and literal unions and removes unsafe numeric limits", () => {
  const cleaned = cleanGeminiSchema({
    title: "",
    properties: {
      review: {
        anyOf: [
          { type: "object", properties: { available: { const: true, type: "boolean" }, note: { type: "string" } }, required: ["available"] },
          { type: "object", properties: { available: { const: false, type: "boolean" }, reason: { type: "string" } }, required: ["available"] },
        ],
      },
      offset: { type: "integer", maximum: Number.MAX_SAFE_INTEGER },
      revision: { type: "integer", maximum: 9.00719925474099e15 },
    },
    additionalProperties: {},
  }) as Record<string, any>;
  const review = cleaned.properties.review;
  assert.equal(review.type, "object");
  assert.deepEqual(review.properties.available.enum, [true, false]);
  assert.deepEqual(review.required, ["available"]);
  assert.equal("maximum" in cleaned.properties.offset, false);
  assert.equal("maximum" in cleaned.properties.revision, false);
  assert.equal("additionalProperties" in cleaned, false);
  assert.equal("title" in cleaned, false);
  assert.doesNotMatch(JSON.stringify(cleaned), /"anyOf"|9007199254740991|9\.00719925474099e\+15/);
});

test("Gemini result flattening mirrors structuredContent into exactly one text block", () => {
  const result = flattenGeminiToolResult({
    content: [{ type: "text", text: "Opened workspace." }, { type: "text", text: "Execution node: gateway." }],
    structuredContent: { workspaceId: "ws_test", root: "/tmp/project" },
    isError: false,
  }) as any;
  assert.equal(result.content.length, 1);
  assert.equal(result.content[0].type, "text");
  assert.match(result.content[0].text, /Opened workspace\./);
  assert.match(result.content[0].text, /Execution node: gateway\./);
  assert.match(result.content[0].text, /"workspaceId":"ws_test"/);
  assert.deepEqual(result.structuredContent, { workspaceId: "ws_test", root: "/tmp/project" });
  assert.equal(result.isError, false);
});
