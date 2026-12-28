import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { createLocalServer, type LegacyRule } from "./local-server.js";

const RULE_SET = {
  version: 1,
  rules: [
    {
      id: "styling/design-tokens",
      category: "styling",
      severity: "block",
      instruction: "Use the project's CSS variable tokens instead of raw hex values.",
      extensions: [".tsx"],
      priority: 50,
      tags: ["design-system", "colors"],
      check: {
        type: "required_token",
        tokenSet: "test",
        tokenMap: { "#ff0000": "var(--danger)" },
        message: "Use the token instead of the raw hex.",
      },
    },
    {
      id: "architecture/no-direct-fetch",
      category: "architecture",
      severity: "block",
      instruction:
        "Components must not call fetch directly; go through a server action or data layer.",
      extensions: [".tsx"],
      includePattern: "src/components/",
      check: {
        type: "forbidden_pattern",
        pattern: "\\bfetch\\(",
        message: "Move data fetching behind a server action.",
      },
    },
    {
      id: "styling/warn-inline-style",
      category: "styling",
      severity: "warn",
      instruction: "Prefer Tailwind utilities over inline style props.",
      extensions: [".tsx"],
      check: {
        type: "forbidden_pattern",
        pattern: "style=\\{\\{",
        message: "Avoid inline styles.",
      },
    },
    {
      id: "testing/no-focused-tests",
      category: "testing",
      severity: "block",
      instruction: "Never commit focused .only tests.",
      extensions: [".test.ts"],
      check: {
        type: "forbidden_pattern",
        pattern: "\\.only\\s*\\(",
        message: "Remove focused test markers.",
      },
    },
    {
      id: "architecture/advisory",
      category: "architecture",
      instruction: "Keep components small and focused.",
    },
  ],
};

const LEGACY_RULES: LegacyRule[] = [
  {
    _id: "legacy-1",
    name: "How to add a page",
    content: "Step-by-step guide for adding pages",
    skillsContent: "# Adding a Page\n\n1. Create route",
    category: "skills",
    priority: 50,
    isActive: true,
  },
  {
    _id: "legacy-2",
    name: "No console.log",
    content: "Do not use console.log in production code",
    category: "quality",
    priority: 10,
    pattern: "console\\.log\\(",
    severity: "error",
    isActive: true,
  },
];

let fixtureDir: string;

function writeFixture(): string {
  const dir = mkdtempSync(join(tmpdir(), "prism-local-server-"));
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({
      name: "acme-app",
      description: "Acme demo project",
      packageManager: "pnpm@9.1.0",
      scripts: {
        dev: "next dev",
        build: "next build",
        test: "vitest run",
        lint: "eslint .",
        typecheck: "tsc --noEmit",
      },
      dependencies: { next: "16.0.0", react: "19.0.0" },
      devDependencies: { tailwindcss: "4.0.0", typescript: "5.9.0" },
    }),
  );
  writeFileSync(join(dir, "tsconfig.json"), "{}");
  mkdirSync(join(dir, ".prism"), { recursive: true });
  writeFileSync(join(dir, ".prism", "rules.json"), JSON.stringify(RULE_SET));
  mkdirSync(join(dir, "src", "components"), { recursive: true });
  writeFileSync(
    join(dir, "src", "components", "Button.tsx"),
    [
      "export function Button() {",
      "  const accent = '#ff0000';",
      "  fetch('/api/click');",
      "  return <button style={{ color: accent }}>Go</button>;",
      "}",
    ].join("\n"),
  );
  writeFileSync(
    join(dir, "src", "focused.test.ts"),
    "describe('x', () => {\n  it.only('works', () => {});\n});\n",
  );
  return dir;
}

async function connect(
  clientName: string,
  cwd: string,
  legacyRules: LegacyRule[] = LEGACY_RULES,
) {
  const server = createLocalServer({ cwd, legacyRules, version: "1.3.0-test" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: clientName, version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { client, server };
}

function resultText(result: CallToolResult): string {
  return result.content
    .filter((item): item is { type: "text"; text: string } => item.type === "text")
    .map((item) => item.text)
    .join("\n");
}

function resultJson(result: CallToolResult): Record<string, unknown> {
  return JSON.parse(resultText(result)) as Record<string, unknown>;
}

describe("local MCP server (project rules)", () => {
  let client: Client;
  let server: Awaited<ReturnType<typeof connect>>["server"];

  beforeAll(async () => {
    fixtureDir = writeFixture();
    const connected = await connect("test-client", fixtureDir);
    client = connected.client;
    server = connected.server;
  });

  afterAll(async () => {
    await client.close();
    await server.close();
    rmSync(fixtureDir, { recursive: true, force: true });
  });

  it("initializes with instructions, capabilities and package version", () => {
    expect(client.getServerVersion()).toEqual({
      name: "prism-context-engine",
      version: "1.3.0-test",
    });
    expect(client.getInstructions()).toContain("get_context");
    const caps = client.getServerCapabilities();
    expect(caps?.tools).toBeDefined();
    expect(caps?.resources).toBeDefined();
    expect(caps?.prompts).toBeDefined();
  });

  it("lists modern tools with read-only annotations", async () => {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    expect(names).toEqual(
      expect.arrayContaining([
        "get_context",
        "get_architectural_rules",
        "list_rules",
        "prism_check",
        "prism_check_file",
        "prism_fix",
        "list_skills",
      ]),
    );
    const checkTool = tools.find((t) => t.name === "prism_check");
    expect(checkTool?.annotations?.readOnlyHint).toBe(true);
    expect(checkTool?.annotations?.destructiveHint).toBe(false);
    const rulesTool = tools.find((t) => t.name === "get_architectural_rules");
    const schema = rulesTool?.inputSchema as { required?: string[] };
    expect(schema.required ?? []).not.toContain("task");
  });

  it("serves prism:// resources including context, rules and single rules", async () => {
    const { resources } = await client.listResources();
    const uris = resources.map((r) => r.uri);
    expect(uris).toEqual(
      expect.arrayContaining([
        "prism://context",
        "prism://rules",
        "prism://rules.json",
        "prism://project",
      ]),
    );

    const context = await client.readResource({ uri: "prism://context" });
    const contextText = (context.contents[0] as { text?: string }).text ?? "";
    expect(contextText).toContain("Acme demo project");
    expect(contextText).toContain("pnpm dev");
    expect(contextText).toContain("styling/design-tokens");

    const rules = await client.readResource({ uri: "prism://rules" });
    expect((rules.contents[0] as { text?: string }).text).toContain(
      "testing/no-focused-tests",
    );

    const rulesJson = await client.readResource({ uri: "prism://rules.json" });
    const parsed = JSON.parse(
      (rulesJson.contents[0] as { text?: string }).text ?? "{}",
    ) as { rules: Array<{ id: string }> };
    expect(parsed.rules).toHaveLength(5);

    const single = await client.readResource({
      uri: `prism://rules/${encodeURIComponent("styling/design-tokens")}`,
    });
    const singleText = (single.contents[0] as { text?: string }).text ?? "";
    expect(singleText).toContain("# styling/design-tokens");
    expect(singleText).toContain("required_token");

    await expect(
      client.readResource({ uri: "prism://rules/does-not-exist" }),
    ).rejects.toThrow();
  });

  it("provides list/get prompts for common agent workflows", async () => {
    const { prompts } = await client.listPrompts();
    const names = prompts.map((p) => p.name);
    expect(names).toEqual(
      expect.arrayContaining([
        "prism-task-context",
        "prism-check-file",
        "prism-review",
      ]),
    );
    const prompt = await client.getPrompt({
      name: "prism-task-context",
      arguments: { task: "build a settings page" },
    });
    expect(prompt.messages).toHaveLength(1);
    const content = prompt.messages[0]?.content as { type: string; text?: string };
    expect(content.type).toBe("text");
    expect(content.text).toContain("get_context");
    expect(content.text).toContain("build a settings page");
    await expect(
      client.getPrompt({ name: "unknown-prompt", arguments: {} }),
    ).rejects.toThrow();
  });

  it("get_context returns project stack, commands and rules (markdown + json)", async () => {
    const md = await client.callTool({ name: "get_context", arguments: {} });
    const text = resultText(md as CallToolResult);
    expect(text).toContain("Acme demo project");
    expect(text).toContain("pnpm build");
    expect(text).toContain("Use the project's CSS variable tokens");
    expect(text).toContain("Self-check");

    const json = await client.callTool({
      name: "get_context",
      arguments: { format: "json", task: "style the button colors" },
    });
    const payload = resultJson(json as CallToolResult);
    expect(payload.rulesPath).toContain("rules.json");
    expect((payload.meta as { provider: string }).provider).toBe("test-client");
    expect(
      (payload.meta as { returnedRules: number }).returnedRules,
    ).toBeGreaterThan(0);
  });

  it("get_context respects a tiny token budget but still returns a rule", async () => {
    const result = await client.callTool({
      name: "get_context",
      arguments: { task: "design tokens", maxTokens: 1 },
    });
    const text = resultText(result as CallToolResult);
    expect(text).toContain("styling/design-tokens");
    expect(text).toContain("Showing 1 of 5 rules");
  });

  it("get_architectural_rules supports filtering and v1 rules", async () => {
    const result = await client.callTool({
      name: "get_architectural_rules",
      arguments: { task: "testing focused tests", format: "json" },
    });
    const payload = resultJson(result as CallToolResult);
    const rules = payload.rules as Array<{ id: string }>;
    expect(rules[0]?.id).toBe("testing/no-focused-tests");

    const filtered = await client.callTool({
      name: "get_architectural_rules",
      arguments: { category: "testing", format: "json" },
    });
    const filteredPayload = resultJson(filtered as CallToolResult);
    expect((filteredPayload.rules as Array<{ id: string }>).map((r) => r.id)).toEqual([
      "testing/no-focused-tests",
    ]);
  });

  it("list_rules returns structured rules with filter support", async () => {
    const result = (await client.callTool({
      name: "list_rules",
      arguments: {},
    })) as CallToolResult;
    const payload = resultJson(result);
    expect(payload.count).toBe(5);
    expect(payload.source).toContain("rules.json");
    expect(JSON.stringify(result.structuredContent)).toContain(
      "styling/design-tokens",
    );

    const filtered = resultJson(
      (await client.callTool({
        name: "list_rules",
        arguments: { category: "styling", severity: "warn" },
      })) as CallToolResult,
    );
    expect(filtered.count).toBe(1);
  });

  it("prism_check_file runs the v1 engine (extensions, include filters, severities)", async () => {
    const result = (await client.callTool({
      name: "prism_check_file",
      arguments: { filePath: "src/components/Button.tsx" },
    })) as CallToolResult;
    const payload = resultJson(result);
    expect(payload.status).toBe("fail");
    expect(payload.source).toBe("project");
    expect(payload.blocking).toBe(2);
    expect(payload.warnings).toBe(1);
    expect(payload.checkedRules).toBe(5);
    const violations = payload.violations as Array<{
      ruleId: string;
      severity: string;
      line: number;
      replacement?: string;
    }>;
    expect(violations.map((v) => v.ruleId)).toEqual(
      expect.arrayContaining([
        "styling/design-tokens",
        "architecture/no-direct-fetch",
        "styling/warn-inline-style",
      ]),
    );
    const tokenViolation = violations.find(
      (v) => v.ruleId === "styling/design-tokens",
    );
    expect(tokenViolation?.replacement).toBe("var(--danger)");
    expect(result.structuredContent).toBeDefined();
  });

  it("supports compound extensions through prism_check (foo.test.ts)", async () => {
    const result = (await client.callTool({
      name: "prism_check",
      arguments: { filePath: "src/focused.test.ts" },
    })) as CallToolResult;
    const payload = resultJson(result);
    expect(payload.status).toBe("fail");
    const violations = payload.violations as Array<{ ruleId: string }>;
    expect(violations.some((v) => v.ruleId === "testing/no-focused-tests")).toBe(
      true,
    );
  });

  it("prism_check code-only applies common-extension rules and returns block results", async () => {
    const result = (await client.callTool({
      name: "prism_check",
      arguments: { code: "const c = '#ff0000';" },
    })) as CallToolResult;
    const payload = resultJson(result);
    expect(payload.status).toBe("fail");
    expect(payload.source).toBe("project");
    const violations = payload.violations as Array<{ ruleId: string }>;
    expect(violations.map((v) => v.ruleId)).toContain("styling/design-tokens");
  });

  it("warn-only findings pass, errors return isError", async () => {
    const result = (await client.callTool({
      name: "prism_check_folder",
      arguments: {},
    })) as CallToolResult;
    expect(result.isError).toBe(true);

    const missing = (await client.callTool({
      name: "prism_check",
      arguments: {},
    })) as CallToolResult;
    expect(missing.isError).toBe(true);

    const warnOnly = (await client.callTool({
      name: "prism_check",
      arguments: {
        filePath: "src/components/Button.tsx",
        ruleIds: ["styling/warn-inline-style"],
      },
    })) as CallToolResult;
    const payload = resultJson(warnOnly);
    expect(payload.status).toBe("pass");
    expect(payload.warnings).toBe(1);
    expect(payload.blocking).toBe(0);
  });

  it("prism_fix applies explicit replacement suggestions", async () => {
    const result = (await client.callTool({
      name: "prism_fix",
      arguments: {
        violation: {
          ruleId: "styling/design-tokens",
          ruleName: "styling/design-tokens",
          line: 2,
          column: 18,
          matchedText: "#ff0000",
          offending: "#ff0000",
          replacement: "var(--danger)",
        },
        code: "const accent = '#ff0000';",
      },
    })) as CallToolResult;
    const payload = resultJson(result);
    expect(payload.correctedCode).toBe("const accent = 'var(--danger)';");
    expect(payload.confidence).toBe(0.95);
  });
});

describe("local MCP server (glob extension snippet check)", () => {
  it("applies glob extension rules to code-only prism_check snippets", async () => {
    const dir = mkdtempSync(join(tmpdir(), "prism-local-server-glob-"));
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ name: "glob-app", packageManager: "pnpm@9.1.0" }),
    );
    mkdirSync(join(dir, ".prism"), { recursive: true });
    writeFileSync(
      join(dir, ".prism", "rules.json"),
      JSON.stringify({
        version: 1,
        rules: [
          {
            id: "styling/no-raw-hex-glob",
            category: "styling",
            severity: "block",
            instruction: "Use tokens.",
            extensions: ["*.tsx"],
            check: {
              type: "required_token",
              tokenSet: "colors",
              tokenMap: { "#ff0000": "var(--danger)" },
            },
          },
        ],
      }),
    );
    const { client, server } = await connect("glob-client", dir, []);
    try {
      const result = (await client.callTool({
        name: "prism_check",
        arguments: { code: "export const c = '#ff0000';" },
      })) as CallToolResult;
      const payload = resultJson(result);
      expect(payload.status).toBe("fail");
      const violations = payload.violations as Array<{ ruleId: string }>;
      expect(violations.map((v) => v.ruleId)).toContain(
        "styling/no-raw-hex-glob",
      );
    } finally {
      await client.close();
      await server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("local MCP server (legacy cache fallback)", () => {
  it("falls back to legacy cached pattern rules and skills when no project rules exist", async () => {
    const dir = mkdtempSync(join(tmpdir(), "prism-local-server-legacy-"));
    try {
      const { client, server } = await connect("legacy-client", dir);
      try {
        const tools = await client.listTools();
        expect(tools.tools.map((t) => t.name)).toContain("list_skills");

        const skills = (await client.callTool({
          name: "list_skills",
          arguments: {},
        })) as CallToolResult;
        expect(resultJson(skills).count).toBe(1);

        const skill = (await client.callTool({
          name: "get_skill",
          arguments: { skillId: "legacy-1" },
        })) as CallToolResult;
        expect(resultText(skill)).toContain("# Adding a Page");

        const check = (await client.callTool({
          name: "prism_check",
          arguments: { code: "console.log('x');" },
        })) as CallToolResult;
        const payload = resultJson(check);
        expect(payload.status).toBe("fail");
        expect(payload.source).toBe("legacy-cache");
        expect(payload.violations).toHaveLength(1);

        const context = (await client.callTool({
          name: "get_context",
          arguments: {},
        })) as CallToolResult;
        expect(resultText(context)).toContain("No `.prism/rules.json`");
      } finally {
        await client.close();
        await server.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("handles zero-length patterns without hanging", async () => {
    const dir = mkdtempSync(join(tmpdir(), "prism-local-server-loop-"));
    try {
      const { client, server } = await connect("loop-client", dir, [
        {
          _id: "empty-pattern",
          name: "Empty pattern",
          content: "Matches everything",
          pattern: ".*",
          severity: "error",
          isActive: true,
        },
      ]);
      try {
        const result = (await client.callTool({
          name: "prism_check",
          arguments: { code: "abc" },
        })) as CallToolResult;
        expect(resultJson(result).violations).toBeDefined();
      } finally {
        await client.close();
        await server.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
