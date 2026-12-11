import assert from "node:assert/strict";
import test from "node:test";
import { compactPreview, compactPreviewWithMetadata } from "./output-policy.js";

test("compact previews distinguish omitted content from newline normalization", () => {
  for (const command of ["cat output", "rg output", "pnpm test"]) {
    const small = compactPreviewWithMetadata("alpha\r\nbeta\r\n", false, command);
    assert.deepEqual(small, { text: "alpha\nbeta", truncated: false });
    const long = Array.from({ length: 150 }, (_, i) => `line-${i}`).join("\n");
    const preview = compactPreviewWithMetadata(long, false, command);
    assert.equal(preview.truncated, true);
    assert.equal(preview.text, compactPreview(long, false, command));
    assert.ok(preview.text.length < long.length);
  }
});

test("compact previews flag character limits and preserve failure tail diagnostics", () => {
  const output = "结果".repeat(4000) + " END_DIAGNOSTIC";
  for (const isError of [false, true]) {
    const preview = compactPreviewWithMetadata(output, isError, "node task.js");
    assert.equal(preview.truncated, true);
    assert.ok(preview.text.endsWith("END_DIAGNOSTIC"));
    assert.equal(preview.text, compactPreview(output, isError, "node task.js"));
  }
  assert.deepEqual(compactPreviewWithMetadata("", false, "node task.js"), { text: "", truncated: false });
});
