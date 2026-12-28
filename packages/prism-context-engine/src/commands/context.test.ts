import { describe, it, expect, afterEach, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { contextCommand } from "./context.js";

const dirs: string[] = [];

function makeProject(): string {
  const dir = mkdtempSync(join(tmpdir(), "prism-context-cmd-"));
  dirs.push(dir);
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({
      name: "context-cmd-app",
      packageManager: "pnpm@9.1.0",
      scripts: { dev: "next dev", test: "vitest run" },
      dependencies: { next: "16.0.0" },
    }),
  );
  mkdirSync(join(dir, ".prism"), { recursive: true });
  writeFileSync(
    join(dir, ".prism", "rules.json"),
    JSON.stringify({
      version: 1,
      rules: [
        {
          id: "styling/design-tokens",
          category: "styling",
          severity: "block",
          instruction: "Use design tokens.",
          extensions: [".tsx"],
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
      ],
    }),
  );
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("contextCommand", () => {
  it("prints markdown context with commands and rules", async () => {
    const dir = makeProject();
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    });
    vi.spyOn(console, "error").mockImplementation(() => {});

    await contextCommand({ cwd: dir });
    const output = logs.join("\n");
    expect(output).toContain("**Project:** context-cmd-app");
    expect(output).toContain("`pnpm dev` — dev");
    expect(output).toContain("styling/design-tokens");
    expect(output).toContain("testing/no-focused-tests");
  });

  it("prints parseable JSON with meta and filters by task/budget", async () => {
    const dir = makeProject();
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    });

    await contextCommand({
      cwd: dir,
      task: "focused tests",
      maxTokens: 1,
      json: true,
    });
    const parsed = JSON.parse(logs.join("\n")) as {
      project: { name: string };
      rules: Array<{ id: string }>;
      meta: { totalRules: number; returnedRules: number; truncated: boolean };
    };
    expect(parsed.project.name).toBe("context-cmd-app");
    expect(parsed.rules[0]?.id).toBe("testing/no-focused-tests");
    expect(parsed.meta.totalRules).toBe(2);
    expect(parsed.meta.returnedRules).toBe(1);
    expect(parsed.meta.truncated).toBe(true);
  });
});
