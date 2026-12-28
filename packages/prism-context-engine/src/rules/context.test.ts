import { describe, it, expect, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import {
  buildProjectContext,
  contextToJson,
  renderContextMarkdown,
  renderRuleSetMarkdown,
  selectRulesForTask,
  upsertManagedBlock,
  writeManagedContextFile,
  wrapContextBlock,
  CONTEXT_BLOCK_START,
  CONTEXT_BLOCK_END,
} from "./context.js";

const RULES = {
  version: 1,
  rules: [
    {
      id: "styling/design-tokens",
      category: "styling",
      severity: "block",
      instruction: "Use the project's CSS variables instead of raw hex colors.",
      extensions: [".tsx"],
      priority: 10,
      tags: ["colors"],
      check: {
        type: "required_token",
        tokenSet: "colors",
        tokenMap: { "#ff0000": "var(--danger)" },
      },
    },
    {
      id: "testing/no-focused-tests",
      category: "testing",
      severity: "warn",
      instruction: "Never commit focused tests.",
      extensions: [".test.ts"],
      check: { type: "forbidden_pattern", pattern: "\\.only\\(" },
    },
    {
      id: "architecture/no-db-in-components",
      category: "architecture",
      severity: "block",
      instruction: "Components must not import database clients directly.",
      extensions: [".tsx"],
      includePattern: "^src/components/",
      excludePattern: "server\\.tsx$",
      tags: ["database", "components"],
      check: { type: "banned_import", specifiers: ["@supabase/supabase-js"] },
    },
    {
      id: "architecture/advisory",
      category: "architecture",
      instruction: "Keep components small and readable.",
    },
  ],
};

const dirs: string[] = [];

function makeProject(label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `prism-context-${label}-`));
  dirs.push(dir);
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({
      name: "acme-web",
      description: "Acme web application",
      packageManager: "pnpm@9.1.0",
      scripts: {
        dev: "next dev",
        build: "next build",
        test: "vitest run",
        lint: "eslint .",
        typecheck: "tsc --noEmit",
        format: "prettier --write .",
      },
      dependencies: { next: "16.0.0", react: "19.0.0" },
      devDependencies: { tailwindcss: "4.0.0", typescript: "5.9.0" },
    }),
  );
  writeFileSync(join(dir, "tsconfig.json"), "{}");
  mkdirSync(join(dir, ".prism"), { recursive: true });
  writeFileSync(join(dir, ".prism", "rules.json"), JSON.stringify(RULES));
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("buildProjectContext", () => {
  it("collects project metadata, stack, package-manager commands and local rules", () => {
    const dir = makeProject("build");
    const context = buildProjectContext(dir);
    expect(context.name).toBe("acme-web");
    expect(context.description).toBe("Acme web application");
    expect(context.packageManager).toBe("pnpm");
    expect(context.stack).toEqual(
      expect.arrayContaining(["Next.js", "React", "Tailwind CSS", "TypeScript"]),
    );
    expect(context.rulesPath).toBe(join(dir, ".prism", "rules.json"));
    expect(context.ruleCount).toBe(4);
    expect(context.commands.map((c) => c.command)).toEqual([
      "pnpm dev",
      "pnpm build",
      "pnpm test",
      "pnpm lint",
      "pnpm typecheck",
      "pnpm format",
    ]);
  });

  it("handles projects with no rules or package.json gracefully", () => {
    const dir = mkdtempSync(join(tmpdir(), "prism-context-empty-"));
    dirs.push(dir);
    writeFileSync(join(dir, "go.mod"), "module example.com/app\n");
    const context = buildProjectContext(dir);
    expect(context.ruleSet).toBeNull();
    expect(context.rulesPath).toBeNull();
    expect(context.ruleCount).toBe(0);
    expect(context.stack).toContain("Go");
    expect(context.commands).toEqual([]);
  });
});

describe("renderContextMarkdown", () => {
  it("renders a deterministic agent brief with project, stack, commands, rules and self-check", () => {
    const context = buildProjectContext(makeProject("render"));
    const first = renderContextMarkdown(context);
    const second = renderContextMarkdown(context);
    expect(first).toBe(second);
    expect(first).toContain("**Project:** acme-web — Acme web application");
    expect(first).toContain("**Stack:**");
    expect(first).toContain("`pnpm dev` — dev");
    expect(first).toContain("**Rules (4):**");
    expect(first).toContain(
      "- **block** `styling/design-tokens` (styling; .tsx) — Use the project's CSS variables",
    );
    expect(first).toContain("advisory (no automatic check)");
    expect(first).toContain("testing/no-focused-tests");
    expect(first).toContain("`npx @prism-engine/cli check <file>`");
  });

  it("tells the user how to initialize when no rules exist", () => {
    const dir = mkdtempSync(join(tmpdir(), "prism-context-norules-"));
    dirs.push(dir);
    const md = renderContextMarkdown(buildProjectContext(dir));
    expect(md).toContain("No `.prism/rules.json` rule set is configured yet");
    expect(md).toContain("prism init");
  });

  it("renders the rule-set resource with include/exclude/tags/check metadata", () => {
    const context = buildProjectContext(makeProject("rules-md"));
    const md = renderRuleSetMarkdown(context.ruleSet);
    expect(md).toContain("# Prism Rules");
    expect(md).toContain("architecture/no-db-in-components");
    expect(md).toContain("`^src/components/`");
    expect(md).toContain("`server\\.tsx$`");
    expect(md).toContain("tags: database, components");
    expect(md).toContain("check: `banned_import`");
  });
});

describe("selectRulesForTask", () => {
  const rules = RULES.rules as unknown as Parameters<
    typeof selectRulesForTask
  >[0];

  it("ranks task-relevant rules first deterministically", () => {
    const selected = selectRulesForTask(rules, "database client in components", 4000);
    expect(selected.rules[0]?.id).toBe("architecture/no-db-in-components");
    expect(selected.truncated).toBe(false);
  });

  it("respects token budget and always returns at least one rule", () => {
    const selected = selectRulesForTask(rules, "colors", 1);
    expect(selected.rules).toHaveLength(1);
    expect(selected.rules[0]?.id).toBe("styling/design-tokens");
    expect(selected.truncated).toBe(true);
  });

  it("orders by priority when no task is given", () => {
    const selected = selectRulesForTask(rules, undefined, 4000);
    expect(selected.rules[0]?.id).toBe("styling/design-tokens");
    expect(selected.rules.map((r) => r.id)).toContain("architecture/advisory");
  });
});

describe("managed block helpers", () => {
  const block = wrapContextBlock("## Prism Context Engine\n\nHello");

  it("wraps content in start/end markers", () => {
    expect(block.startsWith(CONTEXT_BLOCK_START)).toBe(true);
    expect(block.endsWith(CONTEXT_BLOCK_END)).toBe(true);
  });

  it("inserts into empty content and appends to user content without markers", () => {
    expect(upsertManagedBlock("", block)).toBe(`${block}\n`);
    const withUser = "# My agents\n\nCustom instructions.\n";
    const merged = upsertManagedBlock(withUser, block);
    expect(merged.startsWith(withUser)).toBe(true);
    expect(merged).toContain(CONTEXT_BLOCK_START);
    expect(merged.endsWith(`${block}\n`)).toBe(true);
  });

  it("replaces an existing managed block in place and is idempotent", () => {
    const original = `# Header\n\n${block}\n\n## Footer\nkeep me`;
    const updatedBlock = wrapContextBlock("## Prism Context Engine\n\nUpdated");
    const updated = upsertManagedBlock(original, updatedBlock);
    expect(updated).toContain("# Header");
    expect(updated).toContain("## Footer\nkeep me");
    expect(updated).toContain("Updated");
    expect(updated).not.toContain("Hello");
    expect(upsertManagedBlock(updated, updatedBlock)).toBe(updated);
  });

  it("writeManagedContextFile creates, preserves, updates and reports unchanged", () => {
    const dir = mkdtempSync(join(tmpdir(), "prism-context-write-"));
    dirs.push(dir);
    const path = join(dir, "AGENTS.md");
    expect(writeManagedContextFile(path, block)).toBe("created");
    expect(readFileSync(path, "utf8")).toBe(`${block}\n`);
    expect(writeManagedContextFile(path, block)).toBe("unchanged");

    writeFileSync(path, `# Custom\n\n${block}\n`);
    expect(writeManagedContextFile(path, block)).toBe("unchanged");
    expect(readFileSync(path, "utf8")).toBe(`# Custom\n\n${block}\n`);

    const updated = wrapContextBlock("new content");
    expect(writeManagedContextFile(path, updated)).toBe("updated");
    expect(readFileSync(path, "utf8")).toContain("new content");
    expect(readFileSync(path, "utf8")).toContain("# Custom");

    const dedicated = join(dir, "nested", "prism.md");
    expect(
      writeManagedContextFile(dedicated, "full generated file", {
        markers: false,
      }),
    ).toBe("created");
    expect(readFileSync(dedicated, "utf8")).toBe("full generated file\n");
  });

  it("neutralizes marker text embedded in rendered content", () => {
    const hostile = wrapContextBlock(`before ${CONTEXT_BLOCK_END} after`);
    expect(hostile.split(CONTEXT_BLOCK_END).length - 1).toBe(1);
    expect(hostile).toContain("prism:context.end");
    const updated = wrapContextBlock("replacement");
    const replaced = upsertManagedBlock(hostile + "\n# Footer\n", updated);
    expect(replaced).toContain("# Footer");
    expect(replaced.split(CONTEXT_BLOCK_END).length - 1).toBe(1);
    expect(upsertManagedBlock(replaced, updated)).toBe(replaced);
  });

  it("contextToJson exposes project, rules and rule count", () => {
    const context = buildProjectContext(makeProject("json"));
    const json = contextToJson(context);
    expect(json.ruleCount).toBe(4);
    expect((json.project as { name: string }).name).toBe("acme-web");
    const ruleList = json.rules as Array<{ id: string; severity: string }>;
    expect(ruleList[0]?.id).toBe("styling/design-tokens");
    expect(ruleList[0]?.severity).toBe("block");
  });
});
