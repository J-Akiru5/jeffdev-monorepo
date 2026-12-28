import { describe, it, expect } from "vitest";
import { checkContent, ruleAppliesToPath } from "./engine.js";
import type { PrismRule } from "./types.js";

const componentRule: PrismRule = {
  id: "architecture/no-direct-fetch",
  category: "architecture",
  severity: "block",
  instruction: "No direct fetch in components.",
  extensions: [".tsx"],
  includePattern: "^src/components/",
  excludePattern: "^src/legacy/",
  check: {
    type: "forbidden_pattern",
    pattern: "\\bfetch\\(",
    message: "Use server actions.",
  },
};

const testOnlyImport: PrismRule = {
  id: "testing/require-setup",
  category: "testing",
  severity: "warn",
  instruction: "Tests must import setup.",
  extensions: [".ts"],
  check: {
    type: "required_import",
    specifier: "./setup",
    includePattern: "^src/.*\\.test\\.ts$",
  },
};

describe("path-scoped rules with absolute paths and project root", () => {
  const set = { version: 1, rules: [componentRule, testOnlyImport] };

  it("matches anchored include patterns against root-relative paths", () => {
    const file = "/repo/src/components/Button.tsx";
    const code = "export const x = fetch('/api');";
    expect(ruleAppliesToPath(componentRule, file, "/repo")).toBe(true);
    expect(ruleAppliesToPath(componentRule, file)).toBe(false);
    const findings = checkContent(file, code, set, "/repo");
    expect(findings.map((f) => f.ruleId)).toContain(
      "architecture/no-direct-fetch",
    );
  });

  it("applies excludePattern against root-relative paths", () => {
    const file = "/repo/src/legacy/Button.tsx";
    expect(ruleAppliesToPath(componentRule, file, "/repo")).toBe(false);
    const findings = checkContent(
      file,
      "export const x = fetch('/api');",
      set,
      "/repo",
    );
    expect(findings).toHaveLength(0);
  });

  it("supports root-relative includePattern for required_import", () => {
    const good = checkContent(
      "/repo/src/app/thing.test.ts",
      "import './setup';\n",
      set,
      "/repo",
    );
    expect(good.some((f) => f.ruleId === "testing/require-setup")).toBe(false);

    const missing = checkContent(
      "/repo/src/app/thing.test.ts",
      "export const x = 1;\n",
      set,
      "/repo",
    );
    expect(missing.some((f) => f.ruleId === "testing/require-setup")).toBe(true);

    const scopedOut = checkContent(
      "/repo/src/app/thing.ts",
      "export const x = 1;\n",
      set,
      "/repo",
    );
    expect(scopedOut.some((f) => f.ruleId === "testing/require-setup")).toBe(
      false,
    );
  });
});
