import { describe, it, expect } from "vitest";
import { resolve } from "path";
import {
  cleanResult,
  extractCwd,
  extractFilePath,
  extractProposedContent,
  extractProposedEdits,
  resolveHookMode,
  shouldBlockStop,
  type HookEvent,
} from "./check.js";
import { formatActivityLine } from "../rules/activity.js";

describe("extractFilePath", () => {
  it("reads the Claude Code nested shape (tool_input.file_path)", () => {
    const event = {
      hook_event_name: "PostToolUse",
      tool_name: "Write",
      tool_input: { file_path: "src/components/Button.tsx" },
    };
    expect(extractFilePath(event)).toBe("src/components/Button.tsx");
  });

  it("reads the Cursor top-level shape (file_path)", () => {
    const event = { file_path: "src/components/Button.tsx" };
    expect(extractFilePath(event)).toBe("src/components/Button.tsx");
  });

  it("reads the top-level camelCase shape (filePath)", () => {
    const event = { filePath: "src/components/Button.tsx" };
    expect(extractFilePath(event)).toBe("src/components/Button.tsx");
  });

  it("reads the Antigravity nested shape (toolCall.args.filePath)", () => {
    const event = {
      toolCall: {
        name: "edit_file",
        args: { filePath: "src/components/Button.tsx", oldText: "a", newText: "b" },
      },
      stepIdx: 0,
    };
    expect(extractFilePath(event)).toBe("src/components/Button.tsx");
  });

  it("reads the Antigravity PascalCase arg (toolCall.args.FilePath)", () => {
    const event = {
      toolCall: { name: "edit_file", args: { FilePath: "src/a.ts" } },
    };
    expect(extractFilePath(event)).toBe("src/a.ts");
  });

  it("reads the Antigravity snake_case arg (toolCall.args.file_path)", () => {
    const event = {
      toolCall: { name: "write_file", args: { file_path: "src/a.ts" } },
    };
    expect(extractFilePath(event)).toBe("src/a.ts");
  });

  it("reads a plain path arg (toolCall.args.path)", () => {
    const event = {
      toolCall: { name: "edit_file", args: { path: "src/a.ts" } },
    };
    expect(extractFilePath(event)).toBe("src/a.ts");
  });

  it("returns null when no path-bearing field exists", () => {
    const event = { toolCall: { name: "list_dir", args: { DirectoryPath: "src" } } };
    expect(extractFilePath(event)).toBeNull();
  });

  it("returns null on empty or non-string path values", () => {
    expect(extractFilePath({ toolCall: { name: "edit_file", args: { filePath: "" } } })).toBeNull();
    expect(extractFilePath({ toolCall: { name: "edit_file", args: { filePath: 42 } } })).toBeNull();
    expect(extractFilePath({ toolCall: { name: "edit_file", args: {} } })).toBeNull();
    expect(extractFilePath({})).toBeNull();
  });
});

describe("resolveHookMode", () => {
  it("maps Claude Code snake_case event names", () => {
    expect(resolveHookMode({ hook_event_name: "PreToolUse" })).toBe("pre");
    expect(resolveHookMode({ hook_event_name: "PostToolUse" })).toBe("post");
    expect(resolveHookMode({ hook_event_name: "Stop" })).toBe("stop");
  });

  it("maps camelCase event names (Antigravity shape)", () => {
    expect(resolveHookMode({ hookEventName: "PreToolUse" })).toBe("pre");
  });

  it("defaults to post when the payload has no event name (legacy)", () => {
    expect(resolveHookMode({ file_path: "src/a.ts" })).toBe("post");
  });
});

describe("shouldBlockStop (loop guard)", () => {
  it("blocks while stop_hook_active is false or absent", () => {
    expect(shouldBlockStop({})).toBe(true);
    expect(shouldBlockStop({ stop_hook_active: false })).toBe(true);
  });

  it("never blocks again once stop_hook_active is true", () => {
    expect(shouldBlockStop({ stop_hook_active: true })).toBe(false);
  });
});

describe("extractProposedContent", () => {
  const writeEvent = (content: string): HookEvent => ({
    tool_name: "Write",
    tool_input: { file_path: "src/Button.tsx", content },
  });

  const editEvent = (extra: Record<string, unknown>): HookEvent => ({
    tool_name: "Edit",
    tool_input: { file_path: "src/Button.tsx", ...extra },
  });

  const multiEditEvent = (edits: unknown[]): HookEvent => ({
    tool_name: "MultiEdit",
    tool_input: { file_path: "src/Button.tsx", edits },
  });

  it("Write: uses tool_input.content without reading the target file", () => {
    const result = extractProposedContent(
      writeEvent("const color = '#ef4444';"),
      () => {
        throw new Error("must not read the target for Write");
      },
    );
    expect(result).toEqual({ ok: true, content: "const color = '#ef4444';" });
  });

  it("Edit: applies old_string -> new_string to the current contents", () => {
    const result = extractProposedContent(
      editEvent({ old_string: "bbb", new_string: "ccc" }),
      () => "aaa\nbbb\nccc\n",
    );
    expect(result).toEqual({ ok: true, content: "aaa\nccc\nccc\n" });
  });

  it("Edit: honors replace_all", () => {
    const result = extractProposedContent(
      editEvent({ old_string: "x", new_string: "y", replace_all: true }),
      () => "x x x",
    );
    expect(result).toEqual({ ok: true, content: "y y y" });
  });

  it("Edit: fails open when old_string is not present", () => {
    const result = extractProposedContent(
      editEvent({ old_string: "nope", new_string: "y" }),
      () => "aaa",
    );
    expect(result).toEqual({ ok: false, reason: "old-string-not-found" });
  });

  it("Edit: fails open on an empty old_string", () => {
    const result = extractProposedContent(
      editEvent({ old_string: "", new_string: "y" }),
      () => "aaa",
    );
    expect(result).toEqual({ ok: false, reason: "empty-old-string" });
  });

  it("Edit: fails open when the base file is unreadable", () => {
    const result = extractProposedContent(
      editEvent({ old_string: "a", new_string: "b" }),
      () => {
        throw new Error("ENOENT");
      },
    );
    expect(result).toEqual({ ok: false, reason: "file-unreadable" });
  });

  it("MultiEdit: applies edits in order against the running content", () => {
    const result = extractProposedContent(
      multiEditEvent([
        { old_string: "a", new_string: "X" },
        { old_string: "X", new_string: "Y" },
        { old_string: "b", new_string: "B", replace_all: true },
      ]),
      () => "a\nb b\n",
    );
    expect(result).toEqual({ ok: true, content: "Y\nB B\n" });
  });

  it("MultiEdit: fails open when any edit cannot be applied", () => {
    const result = extractProposedContent(
      multiEditEvent([
        { old_string: "a", new_string: "X" },
        { old_string: "gone", new_string: "Z" },
      ]),
      () => "a",
    );
    expect(result).toEqual({ ok: false, reason: "old-string-not-found" });
  });

  it("returns explicit reasons for missing payload pieces", () => {
    expect(extractProposedContent({})).toEqual({
      ok: false,
      reason: "missing-tool-input",
    });
    expect(extractProposedContent({ tool_input: { content: "x" } })).toEqual({
      ok: false,
      reason: "missing-file-path",
    });
    expect(
      extractProposedContent({ tool_input: { file_path: "src/a.ts" } }),
    ).toEqual({ ok: false, reason: "no-proposed-content" });
  });
});

describe("cleanResult (activity.log token for a semantic fail-open)", () => {
  it("keeps CLEAN for a genuine pass (no skip reason)", () => {
    expect(cleanResult()).toBe("CLEAN");
  });

  it("renders each fail-open cause as its own distinguishable token", () => {
    expect(cleanResult("429-RATE-LIMIT")).toBe("SKIPPED 429-RATE-LIMIT");
    expect(cleanResult("TIMEOUT")).toBe("SKIPPED TIMEOUT");
    expect(cleanResult("NETWORK-ERROR")).toBe("SKIPPED NETWORK-ERROR");
    expect(cleanResult("MALFORMED-RESPONSE")).toBe(
      "SKIPPED MALFORMED-RESPONSE",
    );
    expect(cleanResult("EMPTY-RESPONSE")).toBe("SKIPPED EMPTY-RESPONSE");
    expect(cleanResult("HTTP-503")).toBe("SKIPPED HTTP-503");
  });

  it("never collapses a skipped semantic check into CLEAN", () => {
    const reasons = [
      "429-RATE-LIMIT",
      "TIMEOUT",
      "NETWORK-ERROR",
      "MALFORMED-RESPONSE",
    ] as const;
    for (const reason of reasons) {
      const token = cleanResult(reason);
      expect(token).not.toBe("CLEAN");
      expect(token).toContain(reason);
    }
  });

  it("produces a distinct full activity.log line for a rate limit", () => {
    const line = formatActivityLine(
      "pre",
      "src/Button.tsx",
      cleanResult("429-RATE-LIMIT"),
      new Date("2026-09-22T00:00:00.000Z"),
    );
    expect(line).toBe(
      "2026-09-22T00:00:00.000Z\tpre\tsrc/Button.tsx\tSKIPPED 429-RATE-LIMIT",
    );
  });
});

describe("modern agent payload compatibility", () => {
  it("reads top-level and nested file-path aliases", () => {
    expect(extractFilePath({ path: "src/a.ts" })).toBe("src/a.ts");
    expect(extractFilePath({ tool_input: { path: "src/a.ts" } })).toBe(
      "src/a.ts",
    );
    expect(extractFilePath({ tool_input: { target_file: "src/a.ts" } })).toBe(
      "src/a.ts",
    );
    expect(extractFilePath({ tool_input: { targetFile: "src/a.ts" } })).toBe(
      "src/a.ts",
    );
    expect(extractFilePath({ tool_input: { filePath: "src/a.ts" } })).toBe(
      "src/a.ts",
    );
    expect(extractFilePath({ tool_input: { file: "src/a.ts" } })).toBe(
      "src/a.ts",
    );
    expect(extractFilePath({ target_file: "src/a.ts" })).toBe("src/a.ts");
    expect(extractFilePath({ file: "src/a.ts" })).toBe("src/a.ts");
  });

  it("keeps path precedence: tool_input → top-level → toolCall.args", () => {
    expect(
      extractFilePath({
        tool_input: { file_path: "nested.ts" },
        file_path: "top.ts",
        toolCall: { args: { filePath: "args.ts" } },
      }),
    ).toBe("nested.ts");
    expect(
      extractFilePath({
        path: "top.ts",
        toolCall: { args: { filePath: "args.ts" } },
      }),
    ).toBe("top.ts");
    expect(
      extractFilePath({ toolCall: { args: { path: "args.ts" } } }),
    ).toBe("args.ts");
  });

  it("extracts cwd aliases in documented precedence", () => {
    expect(extractCwd({ cwd: "/repo" })).toBe("/repo");
    expect(extractCwd({ workspace_roots: ["/repo", "/other"] })).toBe("/repo");
    expect(extractCwd({ workspace_roots: [42, "/second"] })).toBe("/second");
    expect(extractCwd({ project_dir: "/project" })).toBe("/project");
    expect(extractCwd({ projectDir: "/project/camel" })).toBe("/project/camel");
    expect(extractCwd({ root: "/root" })).toBe("/root");
    expect(extractCwd({ cwd: "/first", project_dir: "/second" })).toBe(
      "/first",
    );
    expect(extractCwd({})).toBeNull();
  });

  it("accepts content aliases as full writes without reading the target", () => {
    const aliases = ["content", "contents", "text", "file_text", "new_content"];
    for (const alias of aliases) {
      const input: Record<string, unknown> = { file_path: "src/a.ts" };
      input[alias] = "export const x = 1;";
      const result = extractProposedContent(
        { tool_name: "Write", tool_input: input },
        () => {
          throw new Error("must not read the target for a write");
        },
      );
      expect(result).toEqual({ ok: true, content: "export const x = 1;" });
    }
  });

  it("reads top-level path + content aliases", () => {
    expect(
      extractProposedContent({ path: "src/a.ts", content: "const a = 1;" }),
    ).toEqual({ ok: true, content: "const a = 1;" });
    expect(
      extractProposedContent({ filePath: "src/a.ts", text: "const a = 2;" }),
    ).toEqual({ ok: true, content: "const a = 2;" });
  });

  it("accepts camelCase/snake_case edit aliases and replaceAll", () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ oldString: "a", newString: "b" }, "b a"],
      [{ old_str: "a", new_str: "b" }, "b a"],
      [{ oldText: "a", newText: "b" }, "b a"],
      [{ old_text: "a", new_text: "b" }, "b a"],
      [{ search: "a", replace: "b" }, "b a"],
      [{ oldString: "a", newString: "b", replaceAll: true }, "b b"],
      [{ old_string: "a", new_string: "b", replace_all: true }, "b b"],
    ];
    for (const [fields, expected] of cases) {
      const result = extractProposedContent(
        { tool_input: { file_path: "src/a.ts", ...fields } },
        () => "a a",
      );
      expect(result).toEqual({ ok: true, content: expected });
    }
  });

  it("applies aliases inside edits[] arrays", () => {
    const result = extractProposedContent(
      {
        tool_input: {
          file_path: "src/a.ts",
          edits: [
            { oldText: "a", newText: "X" },
            { oldString: "X", newString: "Y", replaceAll: true },
            { search: "b", replace: "B" },
          ],
        },
      },
      () => "a b b",
    );
    expect(result).toEqual({ ok: true, content: "Y B b" });
  });

  it("reads the Antigravity toolCall.args pre-edit shape", () => {
    const result = extractProposedContent(
      {
        toolCall: {
          name: "edit_file",
          args: {
            filePath: "src/a.ts",
            oldText: "a",
            newText: "b",
            replaceAll: true,
          },
        },
      },
      () => "a a",
    );
    expect(result).toEqual({ ok: true, content: "b b" });
  });

  it("still fails open on empty old text and missing old text", () => {
    expect(
      extractProposedContent(
        { tool_input: { file_path: "src/a.ts", oldText: "", newText: "b" } },
        () => "a",
      ),
    ).toEqual({ ok: false, reason: "empty-old-string" });
    expect(
      extractProposedContent(
        { tool_input: { file_path: "src/a.ts", oldText: "gone", newText: "b" } },
        () => "a",
      ),
    ).toEqual({ ok: false, reason: "old-string-not-found" });
  });

  it("resolves relative paths against event cwd when present", () => {
    const seen: string[] = [];
    const root = "repo-root";
    const result = extractProposedContent(
      {
        cwd: root,
        tool_input: {
          file_path: "src/a.ts",
          old_string: "a",
          new_string: "b",
        },
      },
      (path) => {
        seen.push(path);
        return "a";
      },
    );
    expect(result).toEqual({ ok: true, content: "b" });
    expect(seen[0]).toBe(resolve(root, "src/a.ts"));
  });

  it("keeps the original relative path when no cwd is present", () => {
    const seen: string[] = [];
    extractProposedContent(
      {
        tool_input: {
          file_path: "src/a.ts",
          old_string: "a",
          new_string: "b",
        },
      },
      (path) => {
        seen.push(path);
        return "a";
      },
    );
    expect(seen[0]).toBe("src/a.ts");
  });
});

describe("extractProposedEdits — Codex apply_patch", () => {
  const patchEvent = (patch: string, toolName = "apply_patch"): HookEvent => ({
    hook_event_name: "PreToolUse",
    tool_name: toolName,
    tool_input: { command: patch },
  });

  const addPatch = [
    "*** Begin Patch",
    "*** Add File: src/new.ts",
    "+export const a = 1;",
    "+export const b = 2;",
    "*** End Patch",
  ].join("\n");

  it("parses Add File into stripped added lines", () => {
    const result = extractProposedEdits(patchEvent(addPatch), () => {
      throw new Error("Add File must not read the target");
    });
    expect(result).toEqual({
      ok: true,
      edits: [
        {
          filePath: "src/new.ts",
          content: "export const a = 1;\nexport const b = 2;\n",
        },
      ],
    });
  });

  it("parses Update File hunks and applies them to the current content", () => {
    const patch = [
      "*** Begin Patch",
      "*** Update File: src/mod.ts",
      "@@",
      " const a = 1;",
      "-const b = 2;",
      "+const b = 20;",
      " const c = 3;",
      "*** End Patch",
    ].join("\n");
    const result = extractProposedEdits(
      patchEvent(patch),
      () => "const a = 1;\nconst b = 2;\nconst c = 3;\n",
    );
    expect(result).toEqual({
      ok: true,
      edits: [
        {
          filePath: "src/mod.ts",
          content: "const a = 1;\nconst b = 20;\nconst c = 3;\n",
        },
      ],
    });
  });

  it("applies multiple hunks to one file sequentially", () => {
    const patch = [
      "*** Begin Patch",
      "*** Update File: src/multi.ts",
      "@@",
      " line1",
      "-line2",
      "+TWO",
      " line3",
      "@@",
      " line3",
      "-line4",
      "+FOUR",
      " line5",
      "*** End of File",
      "*** End Patch",
    ].join("\n");
    const result = extractProposedEdits(
      patchEvent(patch),
      () => "line1\nline2\nline3\nline4\nline5\n",
    );
    expect(result).toEqual({
      ok: true,
      edits: [
        {
          filePath: "src/multi.ts",
          content: "line1\nTWO\nline3\nFOUR\nline5\n",
        },
      ],
    });
  });

  it("parses Delete File with empty content", () => {
    const patch = [
      "*** Begin Patch",
      "*** Delete File: src/old.ts",
      "*** End Patch",
    ].join("\n");
    const result = extractProposedEdits(patchEvent(patch));
    expect(result).toEqual({
      ok: true,
      edits: [{ filePath: "src/old.ts", content: "", deleted: true }],
    });
  });

  it("handles multi-file patches (Add + Update)", () => {
    const patch = [
      "*** Begin Patch",
      "*** Add File: src/new.ts",
      "+export const n = 1;",
      "*** Update File: src/mod.ts",
      "@@",
      "-const b = 2;",
      "+const b = 20;",
      "*** End Patch",
    ].join("\n");
    const result = extractProposedEdits(patchEvent(patch), (path) => {
      expect(path).toBe("src/mod.ts");
      return "const b = 2;\n";
    });
    expect(result).toEqual({
      ok: true,
      edits: [
        { filePath: "src/new.ts", content: "export const n = 1;\n" },
        { filePath: "src/mod.ts", content: "const b = 20;\n" },
      ],
    });
  });

  it("accepts all documented patch-text containers", () => {
    const events: HookEvent[] = [
      { tool_name: "apply_patch", tool_input: { patch: addPatch } },
      { tool_name: "apply_patch", tool_input: { input: addPatch } },
      { tool_name: "apply_patch", tool_input: { text: addPatch } },
      { tool_name: "apply_patch", tool_input: addPatch },
    ];
    for (const event of events) {
      const result = extractProposedEdits(event);
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.edits[0]?.filePath).toBe("src/new.ts");
        expect(result.edits[0]?.content).toContain("export const a = 1;");
      }
    }
  });

  it("resolves Update File read paths against event cwd", () => {
    const patch = [
      "*** Begin Patch",
      "*** Update File: src/mod.ts",
      "@@",
      "-a",
      "+b",
      "*** End Patch",
    ].join("\n");
    const seen: string[] = [];
    const result = extractProposedEdits(
      {
        cwd: "repo-root",
        tool_name: "apply_patch",
        tool_input: { command: patch },
      },
      (path) => {
        seen.push(path);
        return "a\n";
      },
    );
    expect(result).toEqual({
      ok: true,
      edits: [{ filePath: "src/mod.ts", content: "b\n" }],
    });
    expect(seen[0]).toBe(resolve("repo-root", "src/mod.ts"));
  });

  it("fails open with explicit reasons", () => {
    expect(
      extractProposedEdits({ tool_name: "apply_patch", tool_input: {} }),
    ).toEqual({ ok: false, reason: "missing-patch" });
    expect(
      extractProposedEdits(
        patchEvent("this is not a patch", "apply_patch"),
      ),
    ).toEqual({ ok: false, reason: "malformed-patch" });
    const updatePatch = [
      "*** Begin Patch",
      "*** Update File: src/mod.ts",
      "@@",
      "-gone",
      "+new",
      "*** End Patch",
    ].join("\n");
    expect(
      extractProposedEdits(patchEvent(updatePatch), () => {
        throw new Error("ENOENT");
      }),
    ).toEqual({ ok: false, reason: "file-unreadable" });
    expect(
      extractProposedEdits(patchEvent(updatePatch), () => "present\n"),
    ).toEqual({ ok: false, reason: "old-string-not-found" });
  });

  it("extractProposedContent picks the matching patch edit or the first", () => {
    const patch = [
      "*** Begin Patch",
      "*** Add File: src/a.ts",
      "+const a = 1;",
      "*** Add File: src/b.ts",
      "+const b = 2;",
      "*** End Patch",
    ].join("\n");
    expect(
      extractProposedContent({ ...patchEvent(patch), file_path: "src/b.ts" }),
    ).toEqual({ ok: true, content: "const b = 2;\n" });
    expect(extractProposedContent(patchEvent(patch))).toEqual({
      ok: true,
      content: "const a = 1;\n",
    });
  });

  it("supports standard unified diffs as a bonus", () => {
    const patch = [
      "--- a/src/mod.ts",
      "+++ b/src/mod.ts",
      "@@ -1,3 +1,3 @@",
      " const a = 1;",
      "-const b = 2;",
      "+const b = 20;",
      " const c = 3;",
    ].join("\n");
    const result = extractProposedEdits(
      patchEvent(patch, "patch"),
      () => "const a = 1;\nconst b = 2;\nconst c = 3;\n",
    );
    expect(result).toEqual({
      ok: true,
      edits: [
        {
          filePath: "src/mod.ts",
          content: "const a = 1;\nconst b = 20;\nconst c = 3;\n",
        },
      ],
    });

    const newFileDiff = [
      "--- /dev/null",
      "+++ b/src/created.ts",
      "@@ -0,0 +1,1 @@",
      "+const created = true;",
    ].join("\n");
    expect(extractProposedEdits(patchEvent(newFileDiff, "patch"))).toEqual({
      ok: true,
      edits: [
        {
          filePath: "src/created.ts",
          content: "const created = true;\n",
        },
      ],
    });
  });

  it("does not reinterpret a normal Write whose content looks like a diff", () => {
    const diffLookingContent = [
      "--- a/file",
      "+++ b/file",
      "@@ -1 +1 @@",
      "-old",
      "+new",
    ].join("\n");
    const result = extractProposedContent({
      tool_name: "Write",
      tool_input: {
        file_path: "src/fixture.diff",
        content: diffLookingContent,
      },
    });
    expect(result).toEqual({ ok: true, content: diffLookingContent });
  });
});