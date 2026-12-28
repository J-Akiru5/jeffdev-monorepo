import { describe, it, expect, afterEach, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { check } from "./check.js";

const dirs: string[] = [];
const originalExitCode = process.exitCode;

function makeFixture(): { dir: string; rules: string; file: string } {
  const dir = mkdtempSync(join(tmpdir(), "prism-check-json-"));
  dirs.push(dir);
  mkdirSync(join(dir, ".prism"), { recursive: true });
  const rules = join(dir, ".prism", "rules.json");
  writeFileSync(
    rules,
    JSON.stringify({
      version: 1,
      rules: [
        {
          id: "styling/design-tokens",
          category: "styling",
          severity: "block",
          instruction: "Use tokens.",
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
  const file = join(dir, "Button.tsx");
  writeFileSync(file, "export const c = '#ff0000';\n");
  return { dir, rules, file };
}

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = originalExitCode;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("prism check --json", () => {
  it("prints structured findings and sets exit code 1 on block violations", async () => {
    const { rules, file } = makeFixture();
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    });
    process.exitCode = undefined;

    await check([file], { rules, json: true });

    const payload = JSON.parse(logs.join("\n")) as {
      status: string;
      blocks: number;
      warnings: number;
      checkedFiles: number;
      files: Array<{ file: string; findings: Array<{ ruleId: string }> }>;
    };
    expect(payload.status).toBe("fail");
    expect(payload.blocks).toBe(1);
    expect(payload.warnings).toBe(0);
    expect(payload.checkedFiles).toBe(1);
    expect(payload.files[0]?.findings[0]?.ruleId).toBe("styling/design-tokens");
    expect(process.exitCode).toBe(1);
  });

  it("returns pass JSON for a clean file", async () => {
    const { dir, rules } = makeFixture();
    const clean = join(dir, "Clean.tsx");
    writeFileSync(clean, "export const c = 'var(--danger)';\n");
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    });
    process.exitCode = undefined;

    await check([clean], { rules, json: true });
    const payload = JSON.parse(logs.join("\n")) as { status: string; blocks: number };
    expect(payload.status).toBe("pass");
    expect(payload.blocks).toBe(0);
    expect(process.exitCode ?? 0).toBe(0);
  });
});
