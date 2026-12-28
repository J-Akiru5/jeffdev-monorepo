import { describe, it, expect, afterEach, vi } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { exportAgentFiles, parseTargets } from "./export.js";

const dirs: string[] = [];
const originalExitCode = process.exitCode;
let logs: string[] = [];

function makeProject(): string {
  const dir = mkdtempSync(join(tmpdir(), "prism-export-"));
  dirs.push(dir);
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({
      name: "export-demo",
      packageManager: "pnpm@9.1.0",
      scripts: { dev: "next dev" },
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
      ],
    }),
  );
  return dir;
}

async function run(options: Parameters<typeof exportAgentFiles>[0]) {
  logs = [];
  vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    logs.push(args.map(String).join(" "));
  });
  vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    logs.push(args.map(String).join(" "));
  });
  await exportAgentFiles(options);
  return logs.join("\n");
}

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = originalExitCode;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("parseTargets", () => {
  it("returns all targets for all/empty and filters valid subsets", () => {
    expect(parseTargets(undefined)).toEqual([
      "agents",
      "claude",
      "cursor",
      "copilot",
      "gemini",
      "devin",
    ]);
    expect(parseTargets("all")).toHaveLength(6);
    expect(parseTargets("cursor,claude")).toEqual(["claude", "cursor"]);
    expect(parseTargets("cursor,nope")).toBeNull();
  });
});

describe("exportAgentFiles", () => {
  it("writes all agent files and is idempotent on a second run", async () => {
    const dir = makeProject();
    const first = JSON.parse(
      await run({ cwd: dir, json: true, target: "all" }),
    ) as { results: Array<{ outcome: string }> };
    expect(first.results).toHaveLength(6);
    expect(first.results.every((r) => r.outcome === "created")).toBe(true);
    expect(existsSync(join(dir, "AGENTS.md"))).toBe(true);
    expect(existsSync(join(dir, ".cursor", "rules", "prism.mdc"))).toBe(true);
    expect(readFileSync(join(dir, "AGENTS.md"), "utf8")).toContain(
      "styling/design-tokens",
    );

    const second = JSON.parse(
      await run({ cwd: dir, json: true, target: "all" }),
    ) as { results: Array<{ outcome: string }> };
    expect(second.results.every((r) => r.outcome === "unchanged")).toBe(true);
  });

  it("supports dry-run and target filtering without writing", async () => {
    const dir = makeProject();
    const output = JSON.parse(
      await run({
        cwd: dir,
        json: true,
        target: "claude",
        dryRun: true,
      }),
    ) as { mode: string; results: Array<{ target: string; outcome: string }> };
    expect(output.mode).toBe("dry-run");
    expect(output.results).toEqual([
      expect.objectContaining({ target: "claude", outcome: "created" }),
    ]);
    expect(existsSync(join(dir, "CLAUDE.md"))).toBe(false);
    expect(existsSync(join(dir, "AGENTS.md"))).toBe(false);
  });

  it("--check exits 1 for missing/stale files and 0 when current", async () => {
    const dir = makeProject();
    await run({ cwd: dir, target: "all" });
    process.exitCode = undefined;
    await run({ cwd: dir, check: true, json: true, target: "all" });
    expect(process.exitCode ?? 0).toBe(0);

    writeFileSync(join(dir, "AGENTS.md"), "# replaced\n");
    process.exitCode = undefined;
    await run({ cwd: dir, check: true, json: true, target: "agents" });
    expect(process.exitCode).toBe(1);
  });

  it("rejects unknown targets with exit code 2", async () => {
    const dir = makeProject();
    process.exitCode = undefined;
    const output = await run({ cwd: dir, target: "invalid", json: true });
    expect(process.exitCode).toBe(2);
    expect(output).toContain("Unknown target");
  });
});
