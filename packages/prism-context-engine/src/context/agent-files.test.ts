import { describe, it, expect, afterEach } from "vitest";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "fs";
import { dirname, join } from "path";
import { tmpdir } from "os";
import {
  AGENT_FILE_SPECS,
  AGENT_TARGETS,
  checkAgentFiles,
  compileAgentFiles,
  type AgentFileResult,
  type AgentTarget,
} from "./agent-files.js";
import {
  CONTEXT_BLOCK_END,
  CONTEXT_BLOCK_START,
  buildProjectContext,
  type ProjectContextData,
} from "../rules/context.js";

const CURSOR_FRONTMATTER = [
  "---",
  "description: Prism Context Engine project rules and commands",
  "globs:",
  "alwaysApply: true",
  "---",
].join("\n");

const DEVIN_FRONTMATTER = ["---", "trigger: always_on", "---"].join("\n");

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTmpDir(label: string): string {
  const dir = join(
    tmpdir(),
    `prism-agent-files-${label}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
  mkdirSync(dir, { recursive: true });
  return dir;
}

function writeProjectFile(
  root: string,
  relative: string,
  content: string,
): string {
  const filePath = join(root, ...relative.split("/"));
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, "utf8");
  return filePath;
}

function readProjectFile(root: string, relative: string): string {
  return readFileSync(join(root, ...relative.split("/")), "utf8");
}

function byTarget(
  results: AgentFileResult[],
): Record<string, AgentFileResult> {
  return Object.fromEntries(results.map((result) => [result.target, result]));
}

function countOccurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

function makeFixture(label: string): {
  dir: string;
  context: ProjectContextData;
} {
  const dir = makeTmpDir(label);
  dirs.push(dir);
  writeProjectFile(
    dir,
    "package.json",
    JSON.stringify(
      {
        name: "fixture-app",
        description: "Fixture project for agent instruction compilation",
        packageManager: "pnpm@9.1.0",
        scripts: {
          dev: "next dev",
          build: "next build",
          test: "vitest run",
          lint: "eslint .",
          typecheck: "tsc --noEmit",
        },
        dependencies: { next: "^16.0.0", react: "^19.0.0" },
        devDependencies: { typescript: "^5.9.0", tailwindcss: "^4.0.0" },
      },
      null,
      2,
    ),
  );
  writeProjectFile(
    dir,
    ".prism/rules.json",
    JSON.stringify(
      {
        version: 1,
        rules: [
          {
            id: "architecture/named-exports",
            category: "architecture",
            severity: "warn",
            instruction:
              "Prefer named exports over default exports in shared modules.",
            tags: ["exports"],
          },
          {
            id: "security/no-dangerous-html",
            category: "security",
            severity: "block",
            instruction:
              "Never render unsanitized HTML with dangerouslySetInnerHTML.",
            extensions: [".tsx"],
            check: {
              type: "forbidden_pattern",
              pattern: "dangerouslySetInnerHTML",
              message: "Unsanitized HTML is not allowed.",
            },
          },
        ],
      },
      null,
      2,
    ),
  );
  return { dir, context: buildProjectContext(dir) };
}

describe("agent-instruction compiler", () => {
  it("exposes all six targets with correct relative paths and formats", () => {
    expect(AGENT_TARGETS).toEqual([
      "agents",
      "claude",
      "cursor",
      "copilot",
      "gemini",
      "devin",
    ]);
    expect(AGENT_FILE_SPECS.agents.path).toBe("AGENTS.md");
    expect(AGENT_FILE_SPECS.claude.path).toBe("CLAUDE.md");
    expect(AGENT_FILE_SPECS.cursor.path).toBe(".cursor/rules/prism.mdc");
    expect(AGENT_FILE_SPECS.copilot.path).toBe(
      ".github/copilot-instructions.md",
    );
    expect(AGENT_FILE_SPECS.gemini.path).toBe("GEMINI.md");
    expect(AGENT_FILE_SPECS.devin.path).toBe(".devin/rules/prism.md");

    expect(AGENT_FILE_SPECS.agents.format).toBe("managed-markdown");
    expect(AGENT_FILE_SPECS.claude.format).toBe("managed-markdown");
    expect(AGENT_FILE_SPECS.cursor.format).toBe("frontmatter-markdown");
    expect(AGENT_FILE_SPECS.copilot.format).toBe("managed-markdown");
    expect(AGENT_FILE_SPECS.gemini.format).toBe("managed-markdown");
    expect(AGENT_FILE_SPECS.devin.format).toBe("frontmatter-markdown");
    expect(AGENT_FILE_SPECS.cursor.frontmatter).toBe(CURSOR_FRONTMATTER);
    expect(AGENT_FILE_SPECS.devin.frontmatter).toBe(DEVIN_FRONTMATTER);
  });

  it("creates all six files with rule/command context and target-specific frontmatter", () => {
    const { dir, context } = makeFixture("create-all");

    const results = compileAgentFiles(dir, context);

    expect(results.map((result) => result.target)).toEqual(AGENT_TARGETS);
    expect(results.every((result) => result.outcome === "created")).toBe(true);
    for (const result of results) {
      const spec = AGENT_FILE_SPECS[result.target];
      expect(result.path).toBe(join(dir, ...spec.path.split("/")));
      expect(existsSync(result.path)).toBe(true);
    }

    const agents = readProjectFile(dir, "AGENTS.md");
    expect(agents.startsWith(`${CONTEXT_BLOCK_START}\n`)).toBe(true);
    expect(agents.endsWith(`${CONTEXT_BLOCK_END}\n`)).toBe(true);
    expect(countOccurrences(agents, CONTEXT_BLOCK_START)).toBe(1);
    expect(countOccurrences(agents, CONTEXT_BLOCK_END)).toBe(1);

    // Project metadata, commands, advisory + block rules from the real fixture.
    expect(agents).toContain("**Project:** fixture-app");
    expect(agents).toContain(
      "Fixture project for agent instruction compilation",
    );
    expect(agents).toContain(
      "**Stack:** Next.js, React, Tailwind CSS, TypeScript",
    );
    expect(agents).toContain("- `pnpm dev` — dev");
    expect(agents).toContain("- `pnpm test` — test");
    expect(agents).toContain("- `pnpm lint` — lint");
    expect(agents).toContain("- `pnpm typecheck` — typecheck");
    expect(agents).toContain(
      "- **warn** `architecture/named-exports` (architecture; advisory (no automatic check)) — Prefer named exports over default exports in shared modules.",
    );
    expect(agents).toContain(
      "- **block** `security/no-dangerous-html` (security; .tsx) — Never render unsanitized HTML with dangerouslySetInnerHTML.",
    );
    expect(agents).not.toContain(dir);

    // Shared managed-block targets all receive the same block.
    expect(readProjectFile(dir, "CLAUDE.md")).toBe(agents);
    expect(readProjectFile(dir, ".github/copilot-instructions.md")).toBe(
      agents,
    );
    expect(readProjectFile(dir, "GEMINI.md")).toBe(agents);

    const cursor = readProjectFile(dir, ".cursor/rules/prism.mdc");
    expect(cursor.startsWith(`${CURSOR_FRONTMATTER}\n\n${CONTEXT_BLOCK_START}\n`)).toBe(
      true,
    );
    expect(cursor.endsWith(`${CONTEXT_BLOCK_END}\n`)).toBe(true);
    expect(countOccurrences(cursor, CONTEXT_BLOCK_START)).toBe(1);
    expect(cursor).toContain("architecture/named-exports");
    expect(cursor).toContain("security/no-dangerous-html");
    expect(cursor).toContain("- `pnpm build` — build");
    expect(cursor).not.toContain(dir);

    const devin = readProjectFile(dir, ".devin/rules/prism.md");
    expect(devin.startsWith(`${DEVIN_FRONTMATTER}\n\n${CONTEXT_BLOCK_START}\n`)).toBe(
      true,
    );
    expect(devin.endsWith(`${CONTEXT_BLOCK_END}\n`)).toBe(true);
    expect(countOccurrences(devin, CONTEXT_BLOCK_START)).toBe(1);
    expect(devin).toContain("architecture/named-exports");
    expect(devin).toContain("security/no-dangerous-html");
    expect(devin).not.toContain(dir);
  });

  it("preserves pre-existing user content in shared managed files and stays idempotent", () => {
    const { dir, context } = makeFixture("preserve-shared");
    const originalAgents =
      "# Team instructions\n\nAlways run the linter before committing.\n";
    const originalClaude = "# Claude notes\n\nStay concise.";
    const originalCopilot =
      "# Copilot rules\n\nUse strict TypeScript.\n";
    const originalGemini = "# Gemini notes\n\nPrefer small diffs.\n";

    writeProjectFile(dir, "AGENTS.md", originalAgents);
    writeProjectFile(dir, "CLAUDE.md", originalClaude);
    writeProjectFile(dir, ".github/copilot-instructions.md", originalCopilot);
    writeProjectFile(dir, "GEMINI.md", originalGemini);

    const targets: AgentTarget[] = [
      "agents",
      "claude",
      "copilot",
      "gemini",
    ];
    const results = compileAgentFiles(dir, context, { targets });
    expect(results.every((result) => result.outcome === "updated")).toBe(true);

    const agents = readProjectFile(dir, "AGENTS.md");
    expect(agents.startsWith(originalAgents)).toBe(true);
    expect(agents).toContain(
      `Always run the linter before committing.\n\n${CONTEXT_BLOCK_START}`,
    );
    expect(countOccurrences(agents, CONTEXT_BLOCK_START)).toBe(1);
    expect(countOccurrences(agents, CONTEXT_BLOCK_END)).toBe(1);
    expect(agents).toContain("security/no-dangerous-html");

    const claude = readProjectFile(dir, "CLAUDE.md");
    expect(claude.startsWith(originalClaude)).toBe(true);
    expect(claude).toContain(
      `Stay concise.\n\n${CONTEXT_BLOCK_START}`,
    );
    expect(countOccurrences(claude, CONTEXT_BLOCK_START)).toBe(1);

    const copilot = readProjectFile(dir, ".github/copilot-instructions.md");
    expect(copilot.startsWith(originalCopilot)).toBe(true);
    expect(copilot).toContain(CONTEXT_BLOCK_START);
    expect(copilot).toContain("architecture/named-exports");

    const gemini = readProjectFile(dir, "GEMINI.md");
    expect(gemini.startsWith(originalGemini)).toBe(true);
    expect(gemini).toContain("architecture/named-exports");

    const snapshot: Record<string, string> = {
      agents,
      claude,
      copilot,
      gemini,
    };
    const again = compileAgentFiles(dir, context, { targets });
    expect(again.every((result) => result.outcome === "unchanged")).toBe(true);
    expect(readProjectFile(dir, "AGENTS.md")).toBe(snapshot.agents);
    expect(readProjectFile(dir, "CLAUDE.md")).toBe(snapshot.claude);
    expect(readProjectFile(dir, ".github/copilot-instructions.md")).toBe(
      snapshot.copilot,
    );
    expect(readProjectFile(dir, "GEMINI.md")).toBe(snapshot.gemini);

    const check = checkAgentFiles(dir, context, { targets });
    expect(check.every((result) => result.outcome === "unchanged")).toBe(true);
  });

  it("preserves user content in existing cursor/devin files and adopts them idempotently", () => {
    const { dir, context } = makeFixture("preserve-frontmatter");
    writeProjectFile(
      dir,
      ".cursor/rules/prism.mdc",
      "# Existing cursor instructions\n\n- Keep components server-first.\n",
    );
    writeProjectFile(
      dir,
      ".devin/rules/prism.md",
      "# Existing devin instructions\n\n- Ask before migrations.\n",
    );

    const targets: AgentTarget[] = ["cursor", "devin"];
    const first = compileAgentFiles(dir, context, { targets });
    expect(first.every((result) => result.outcome === "updated")).toBe(true);

    const cursor = readProjectFile(dir, ".cursor/rules/prism.mdc");
    expect(cursor.startsWith(`${CURSOR_FRONTMATTER}\n\n`)).toBe(true);
    expect(cursor).toContain("# Existing cursor instructions");
    expect(cursor).toContain("- Keep components server-first.");
    expect(cursor).toContain(CONTEXT_BLOCK_START);
    expect(cursor).toContain("architecture/named-exports");
    expect(countOccurrences(cursor, "alwaysApply: true")).toBe(1);
    expect(countOccurrences(cursor, CONTEXT_BLOCK_START)).toBe(1);
    expect(cursor.endsWith(`${CONTEXT_BLOCK_END}\n`)).toBe(true);

    const devin = readProjectFile(dir, ".devin/rules/prism.md");
    expect(devin.startsWith(`${DEVIN_FRONTMATTER}\n\n`)).toBe(true);
    expect(devin).toContain("# Existing devin instructions");
    expect(devin).toContain("- Ask before migrations.");
    expect(devin).toContain(CONTEXT_BLOCK_START);
    expect(devin).toContain("architecture/named-exports");
    expect(countOccurrences(devin, "trigger: always_on")).toBe(1);
    expect(countOccurrences(devin, CONTEXT_BLOCK_START)).toBe(1);
    expect(devin.endsWith(`${CONTEXT_BLOCK_END}\n`)).toBe(true);

    const second = compileAgentFiles(dir, context, { targets });
    expect(second.every((result) => result.outcome === "unchanged")).toBe(true);
    expect(readProjectFile(dir, ".cursor/rules/prism.mdc")).toBe(cursor);
    expect(readProjectFile(dir, ".devin/rules/prism.md")).toBe(devin);
    expect(
      checkAgentFiles(dir, context, { targets }).every(
        (result) => result.outcome === "unchanged",
      ),
    ).toBe(true);
  });

  it("updates stale managed blocks and replaces frontmatter while keeping body edits", () => {
    const { dir, context } = makeFixture("stale-update");
    compileAgentFiles(dir, context);

    writeProjectFile(
      dir,
      "AGENTS.md",
      `# Intro\n\n${CONTEXT_BLOCK_START}\nSTALE\n${CONTEXT_BLOCK_END}\n\n## Footer\nkeep footer\n`,
    );
    writeProjectFile(
      dir,
      ".cursor/rules/prism.mdc",
      `---\ndescription: custom cursor rule\ntrigger: manual\n---\n\n${CONTEXT_BLOCK_START}\nSTALE CURSOR\n${CONTEXT_BLOCK_END}\n\n## Cursor notes\nkeep cursor notes\n`,
    );
    writeProjectFile(
      dir,
      ".devin/rules/prism.md",
      `---\ntrigger: manual\n---\n\n# Devin notes\nalways keep\n`,
    );

    const targets: AgentTarget[] = ["agents", "cursor", "devin"];
    const results = compileAgentFiles(dir, context, { targets });
    expect(results.every((result) => result.outcome === "updated")).toBe(true);

    const agents = readProjectFile(dir, "AGENTS.md");
    expect(agents).not.toContain("STALE");
    expect(agents).toContain(`# Intro\n\n${CONTEXT_BLOCK_START}`);
    expect(agents).toContain("## Footer\nkeep footer");
    expect(agents).toContain("security/no-dangerous-html");
    expect(countOccurrences(agents, CONTEXT_BLOCK_START)).toBe(1);
    expect(countOccurrences(agents, CONTEXT_BLOCK_END)).toBe(1);
    expect(agents).not.toContain(`${CONTEXT_BLOCK_END}\n\n\n`);

    const cursor = readProjectFile(dir, ".cursor/rules/prism.mdc");
    expect(cursor.startsWith(`${CURSOR_FRONTMATTER}\n\n${CONTEXT_BLOCK_START}\n`)).toBe(
      true,
    );
    expect(cursor).not.toContain("custom cursor rule");
    expect(cursor).not.toContain("STALE CURSOR");
    expect(cursor).toContain("## Cursor notes\nkeep cursor notes");
    expect(cursor).toContain("security/no-dangerous-html");
    expect(countOccurrences(cursor, CONTEXT_BLOCK_START)).toBe(1);
    expect(countOccurrences(cursor, CONTEXT_BLOCK_END)).toBe(1);
    expect(cursor).not.toContain(`${CONTEXT_BLOCK_END}\n\n\n`);

    const devin = readProjectFile(dir, ".devin/rules/prism.md");
    expect(devin.startsWith(`${DEVIN_FRONTMATTER}\n\n`)).toBe(true);
    expect(devin).not.toContain("trigger: manual");
    expect(devin).toContain(`# Devin notes\nalways keep\n\n${CONTEXT_BLOCK_START}`);
    expect(devin).toContain("architecture/named-exports");
    expect(countOccurrences(devin, CONTEXT_BLOCK_START)).toBe(1);
    expect(countOccurrences(devin, CONTEXT_BLOCK_END)).toBe(1);

    const snapshot = { agents, cursor, devin };
    const again = compileAgentFiles(dir, context, { targets });
    expect(again.every((result) => result.outcome === "unchanged")).toBe(true);
    expect(readProjectFile(dir, "AGENTS.md")).toBe(snapshot.agents);
    expect(readProjectFile(dir, ".cursor/rules/prism.mdc")).toBe(
      snapshot.cursor,
    );
    expect(readProjectFile(dir, ".devin/rules/prism.md")).toBe(snapshot.devin);
  });

  it("is deterministic across directories and does not rewrite unchanged files", () => {
    const fixtureA = makeFixture("determinism-a");
    const fixtureB = makeFixture("determinism-b");

    compileAgentFiles(fixtureA.dir, fixtureA.context);
    compileAgentFiles(fixtureB.dir, fixtureB.context);

    for (const target of AGENT_TARGETS) {
      const relative = AGENT_FILE_SPECS[target].path;
      expect(readProjectFile(fixtureA.dir, relative)).toBe(
        readProjectFile(fixtureB.dir, relative),
      );
    }

    const fixedTime = new Date("2026-01-01T00:00:00.000Z");
    const mtimes = new Map<AgentTarget, number>();
    for (const target of AGENT_TARGETS) {
      const filePath = join(
        fixtureA.dir,
        ...AGENT_FILE_SPECS[target].path.split("/"),
      );
      utimesSync(filePath, fixedTime, fixedTime);
      mtimes.set(target, statSync(filePath).mtimeMs);
    }

    const second = compileAgentFiles(fixtureA.dir, fixtureA.context);
    expect(second.every((result) => result.outcome === "unchanged")).toBe(true);
    for (const target of AGENT_TARGETS) {
      const filePath = join(
        fixtureA.dir,
        ...AGENT_FILE_SPECS[target].path.split("/"),
      );
      expect(statSync(filePath).mtimeMs).toBe(mtimes.get(target));
    }
  });

  it("dryRun reports created/updated/unchanged without writing anything", () => {
    const { dir, context } = makeFixture("dry-run");

    const preview = compileAgentFiles(dir, context, { dryRun: true });
    expect(preview.map((result) => result.target)).toEqual(AGENT_TARGETS);
    expect(preview.every((result) => result.outcome === "created")).toBe(true);
    for (const result of preview) {
      expect(existsSync(result.path)).toBe(false);
    }
    expect(existsSync(join(dir, ".cursor"))).toBe(false);
    expect(existsSync(join(dir, ".devin"))).toBe(false);
    expect(existsSync(join(dir, ".github"))).toBe(false);

    const real = compileAgentFiles(dir, context);
    expect(real.every((result) => result.outcome === "created")).toBe(true);
    const snapshot: Record<string, string> = {};
    for (const target of AGENT_TARGETS) {
      const relative = AGENT_FILE_SPECS[target].path;
      snapshot[target] = readProjectFile(dir, relative);
    }

    const unchangedPreview = compileAgentFiles(dir, context, { dryRun: true });
    expect(
      unchangedPreview.every((result) => result.outcome === "unchanged"),
    ).toBe(true);

    // Drift: stale agents block, tampered cursor frontmatter, missing gemini.
    writeProjectFile(
      dir,
      "AGENTS.md",
      snapshot.agents.replace("security/no-dangerous-html", "STALE DRY RUN"),
    );
    writeProjectFile(
      dir,
      ".cursor/rules/prism.mdc",
      snapshot.cursor.replace("alwaysApply: true", "alwaysApply: false"),
    );
    rmSync(join(dir, "GEMINI.md"));

    const driftPreview = compileAgentFiles(dir, context, { dryRun: true });
    expect(
      driftPreview.map((result) => [result.target, result.outcome]),
    ).toEqual([
      ["agents", "updated"],
      ["claude", "unchanged"],
      ["cursor", "updated"],
      ["copilot", "unchanged"],
      ["gemini", "created"],
      ["devin", "unchanged"],
    ]);
    // Nothing was repaired by the dry run.
    expect(readProjectFile(dir, "AGENTS.md")).toContain("STALE DRY RUN");
    expect(readProjectFile(dir, ".cursor/rules/prism.mdc")).toContain(
      "alwaysApply: false",
    );
    expect(existsSync(join(dir, "GEMINI.md"))).toBe(false);

    const repaired = compileAgentFiles(dir, context);
    expect(
      repaired.map((result) => [result.target, result.outcome]),
    ).toEqual([
      ["agents", "updated"],
      ["claude", "unchanged"],
      ["cursor", "updated"],
      ["copilot", "unchanged"],
      ["gemini", "created"],
      ["devin", "unchanged"],
    ]);
    for (const target of AGENT_TARGETS) {
      const relative = AGENT_FILE_SPECS[target].path;
      expect(readProjectFile(dir, relative)).toBe(snapshot[target]);
    }
  });

  it("checkAgentFiles reports missing/stale/unchanged read-only", () => {
    const { dir, context } = makeFixture("check");

    const missing = checkAgentFiles(dir, context);
    expect(missing.map((result) => result.target)).toEqual(AGENT_TARGETS);
    expect(missing.every((result) => result.outcome === "missing")).toBe(true);
    for (const result of missing) {
      expect(existsSync(result.path)).toBe(false);
    }

    compileAgentFiles(dir, context);
    const clean = checkAgentFiles(dir, context);
    expect(clean.every((result) => result.outcome === "unchanged")).toBe(true);

    const agentsPath = writeProjectFile(
      dir,
      "AGENTS.md",
      readProjectFile(dir, "AGENTS.md").replace(
        "security/no-dangerous-html",
        "TAMPERED",
      ),
    );
    writeProjectFile(
      dir,
      ".cursor/rules/prism.mdc",
      readProjectFile(dir, ".cursor/rules/prism.mdc").replace(
        "alwaysApply: true",
        "alwaysApply: false",
      ),
    );
    rmSync(join(dir, "GEMINI.md"));

    const drifted = byTarget(checkAgentFiles(dir, context));
    expect(drifted.agents?.outcome).toBe("stale");
    expect(drifted.claude?.outcome).toBe("unchanged");
    expect(drifted.cursor?.outcome).toBe("stale");
    expect(drifted.copilot?.outcome).toBe("unchanged");
    expect(drifted.gemini?.outcome).toBe("missing");
    expect(drifted.devin?.outcome).toBe("unchanged");

    // Read-only: drift is not repaired.
    expect(readFileSync(agentsPath, "utf8")).toContain("TAMPERED");
    expect(existsSync(join(dir, "GEMINI.md"))).toBe(false);
    expect(readProjectFile(dir, ".cursor/rules/prism.mdc")).toContain(
      "alwaysApply: false",
    );

    const heal = compileAgentFiles(dir, context);
    expect(
      heal.map((result) => [result.target, result.outcome]),
    ).toEqual([
      ["agents", "updated"],
      ["claude", "unchanged"],
      ["cursor", "updated"],
      ["copilot", "unchanged"],
      ["gemini", "created"],
      ["devin", "unchanged"],
    ]);
    expect(
      checkAgentFiles(dir, context).every(
        (result) => result.outcome === "unchanged",
      ),
    ).toBe(true);
  });

  it("filters targets, collapses duplicates, and returns canonical order", () => {
    const { dir, context } = makeFixture("targets-subset");

    const results = compileAgentFiles(dir, context, {
      targets: ["gemini", "agents", "agents"],
    });
    expect(results.map((result) => result.target)).toEqual([
      "agents",
      "gemini",
    ]);
    expect(results.every((result) => result.outcome === "created")).toBe(true);
    expect(existsSync(join(dir, "AGENTS.md"))).toBe(true);
    expect(existsSync(join(dir, "GEMINI.md"))).toBe(true);
    expect(existsSync(join(dir, "CLAUDE.md"))).toBe(false);
    expect(existsSync(join(dir, ".cursor"))).toBe(false);
    expect(existsSync(join(dir, ".github"))).toBe(false);
    expect(existsSync(join(dir, ".devin"))).toBe(false);

    const second = compileAgentFiles(dir, context, {
      targets: ["gemini", "agents"],
    });
    expect(second.map((result) => result.target)).toEqual([
      "agents",
      "gemini",
    ]);
    expect(second.every((result) => result.outcome === "unchanged")).toBe(
      true,
    );

    const check = byTarget(
      checkAgentFiles(dir, context, { targets: ["gemini", "claude"] }),
    );
    expect(Object.keys(check)).toEqual(["claude", "gemini"]);
    expect(check.claude?.outcome).toBe("missing");
    expect(check.gemini?.outcome).toBe("unchanged");

    const empty = makeFixture("empty-targets");
    expect(
      compileAgentFiles(empty.dir, empty.context, { targets: [] }),
    ).toEqual([]);
    expect(checkAgentFiles(empty.dir, empty.context, { targets: [] })).toEqual(
      [],
    );
    expect(existsSync(join(empty.dir, "AGENTS.md"))).toBe(false);
    expect(existsSync(join(empty.dir, ".cursor"))).toBe(false);
  });
});
