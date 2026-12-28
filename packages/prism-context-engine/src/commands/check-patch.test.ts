import { describe, it, expect } from "vitest";
import { extractProposedEdits, type HookEvent } from "./check.js";

describe("apply_patch / unified diff hardening", () => {
  it("applies pure-insertion unified diff hunks using @@ line numbers", () => {
    const patch = [
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -1,0 +2,2 @@",
      "+const one = 1;",
      "+const two = 2;",
    ].join("\n");
    const event: HookEvent = {
      hook_event_name: "PreToolUse",
      tool_name: "apply_patch",
      tool_input: { command: patch },
    };
    const result = extractProposedEdits(event, () => "const zero = 0;\n");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.edits[0]?.content).toBe(
      "const zero = 0;\nconst one = 1;\nconst two = 2;\n",
    );
  });

  it("inserts at the top for -0,0 unified insert hunks", () => {
    const patch = [
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -0,0 +1,1 @@",
      "+// header",
    ].join("\n");
    const result = extractProposedEdits(
      { tool_name: "apply_patch", tool_input: { command: patch } },
      () => "export const x = 1;\n",
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.edits[0]?.content).toBe("// header\nexport const x = 1;\n");
    }
  });

  it("removes deleted lines cleanly without leaving blank lines", () => {
    const patch = [
      "*** Begin Patch",
      "*** Update File: src/a.ts",
      "@@",
      "-foo",
      "*** End Patch",
    ].join("\n");
    const result = extractProposedEdits(
      { tool_name: "apply_patch", tool_input: { command: patch } },
      () => "a\nfoo\nb\n",
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.edits[0]?.content).toBe("a\nb\n");
    }
  });

  it("supports Codex pure-insertion hunks anchored to a context line", () => {
    const patch = [
      "*** Begin Patch",
      "*** Update File: src/a.ts",
      "@@ const a = 1;",
      "+const inserted = true;",
      "*** End Patch",
    ].join("\n");
    const result = extractProposedEdits(
      { tool_name: "apply_patch", tool_input: { command: patch } },
      () => "const a = 1;\nconst b = 2;\n",
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.edits[0]?.content).toBe(
        "const a = 1;\nconst inserted = true;\nconst b = 2;\n",
      );
    }
  });

  it("isolates one failed file so other files in the patch are still checked", () => {
    const patch = [
      "*** Begin Patch",
      "*** Update File: src/broken.ts",
      "@@",
      "-does not exist",
      "+replacement",
      "*** Add File: src/new.ts",
      "+export const x = 1;",
      "*** End Patch",
    ].join("\n");
    const result = extractProposedEdits(
      { tool_name: "apply_patch", tool_input: { command: patch } },
      () => "const other = 0;\n",
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.edits).toEqual([
      { filePath: "src/new.ts", content: "export const x = 1;\n" },
    ]);
  });

  it("still reports the failure when no file in the patch can be applied", () => {
    const patch = [
      "*** Begin Patch",
      "*** Update File: src/broken.ts",
      "@@",
      "-does not exist",
      "+replacement",
      "*** End Patch",
    ].join("\n");
    const result = extractProposedEdits(
      { tool_name: "apply_patch", tool_input: { command: patch } },
      () => "const other = 0;\n",
    );
    expect(result).toEqual({ ok: false, reason: "old-string-not-found" });
  });
});
