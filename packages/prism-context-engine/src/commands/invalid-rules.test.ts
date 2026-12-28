import { describe, it, expect, afterEach, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { buildProjectContext, renderContextMarkdown } from "../rules/context.js";
import { contextCommand } from "./context.js";
import { exportAgentFiles } from "./export.js";

const dirs: string[] = [];
const originalExitCode = process.exitCode;

function makeBrokenProject(): string {
  const dir = mkdtempSync(join(tmpdir(), "prism-invalid-rules-"));
  dirs.push(dir);
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name: "broken-rules-app" }),
  );
  mkdirSync(join(dir, ".prism"), { recursive: true });
  writeFileSync(join(dir, ".prism", "rules.json"), "{ this is not valid json");
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = originalExitCode;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("invalid .prism/rules.json handling", () => {
  it("surfaces the parse error in project context and rendered markdown", () => {
    const dir = makeBrokenProject();
    const context = buildProjectContext(dir);
    expect(context.rulesError).toBeTruthy();
    expect(context.ruleSet).toBeNull();
    const md = renderContextMarkdown(context);
    expect(md).toContain("Could not parse `.prism/rules.json`");
  });

  it("prism export fails closed and leaves agent files untouched", async () => {
    const dir = makeBrokenProject();
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    });
    process.exitCode = undefined;

    await exportAgentFiles({ cwd: dir, json: true });

    expect(process.exitCode).toBe(2);
    expect(logs.join("\n")).toContain("could not be parsed");
    expect(existsSync(join(dir, "AGENTS.md"))).toBe(false);
    expect(existsSync(join(dir, "CLAUDE.md"))).toBe(false);
  });

  it("prism context reports parse errors and exits 2", async () => {
    const dir = makeBrokenProject();
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    process.exitCode = undefined;

    await contextCommand({ cwd: dir });

    expect(process.exitCode).toBe(2);
    expect(logs.join("\n")).toContain("Could not parse `.prism/rules.json`");
  });
});
