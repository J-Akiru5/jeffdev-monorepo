import { describe, it, expect } from "vitest";
import { readFileSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";
import { checkContent, applicableExtensions } from "./engine.js";
import { parseRuleSet } from "./parse.js";
import type { PrismRule, RuleSet } from "./types.js";

function ruleSet(rules: PrismRule[]): RuleSet {
  return { version: 1, rules };
}

const hexRule: PrismRule = {
  id: "styling/no-hex",
  category: "styling",
  severity: "block",
  check: { type: "forbidden_pattern", pattern: "#[0-9a-fA-F]{6}\\b" },
};

const dbRule: PrismRule = {
  id: "architecture/no-db-in-components",
  category: "architecture",
  severity: "block",
  extensions: [".tsx"],
  check: { type: "banned_import", specifiers: ["@syntaxure-labs/db"] },
};

describe("inline disable directives", () => {
  it("prism-disable-line suppresses matching rule on the same line", () => {
    const content =
      'const a = "#112233"; // prism-disable-line styling/no-hex\n' +
      'const b = "#445566";';
    const findings = checkContent("src/a.tsx", content, ruleSet([hexRule]));
    expect(findings.map((f) => f.line)).toEqual([2]);
  });

  it("prism-disable-next-line suppresses matching rule on the following line", () => {
    const content =
      "// prism-disable-next-line styling/no-hex\n" +
      'const a = "#112233";\n' +
      'const b = "#445566";';
    const findings = checkContent("src/a.tsx", content, ruleSet([hexRule]));
    expect(findings.map((f) => f.line)).toEqual([3]);
  });

  it("works inside JSX block comments and strips comment closers", () => {
    const content =
      'import { db } from "@syntaxure-labs/db"; ' +
      "{/* prism-disable-line architecture/no-db-in-components */}";
    expect(
      checkContent("src/Card.tsx", content, ruleSet([dbRule])),
    ).toHaveLength(0);
  });

  it("accepts comma- and whitespace-separated rule ids", () => {
    const both =
      'import { db } from "@syntaxure-labs/db"; const c = "#112233"; ' +
      "// prism-disable-line styling/no-hex, architecture/no-db-in-components";
    expect(
      checkContent("src/Card.tsx", both, ruleSet([hexRule, dbRule])),
    ).toHaveLength(0);

    const spaced =
      'import { db } from "@syntaxure-labs/db"; const c = "#112233"; ' +
      "// prism-disable-line styling/no-hex architecture/no-db-in-components";
    expect(
      checkContent("src/Card.tsx", spaced, ruleSet([hexRule, dbRule])),
    ).toHaveLength(0);
  });

  it("supports * and all wildcards", () => {
    const star =
      "// prism-disable-next-line *\n" +
      'import { db } from "@syntaxure-labs/db"; const c = "#112233";';
    expect(
      checkContent("src/Card.tsx", star, ruleSet([hexRule, dbRule])),
    ).toHaveLength(0);

    const all =
      'const c = "#112233"; // prism-disable-line all';
    expect(checkContent("src/a.tsx", all, ruleSet([hexRule]))).toHaveLength(0);
  });

  it("keeps rule ids case-sensitive while keyword matching is case-insensitive", () => {
    const content =
      'const a = "#112233"; // PRISM-DISABLE-LINE styling/NO-HEX\n' +
      'const b = "#445566"; // prism-disable-line styling/no-hex';
    const findings = checkContent("src/a.tsx", content, ruleSet([hexRule]));
    expect(findings.map((f) => f.line)).toEqual([1]);
  });

  it("only suppresses the named rule on that line", () => {
    const content =
      'import { db } from "@syntaxure-labs/db"; const c = "#112233"; ' +
      "// prism-disable-line styling/no-hex";
    const findings = checkContent(
      "src/Card.tsx",
      content,
      ruleSet([hexRule, dbRule]),
    );
    expect(findings.map((f) => f.ruleId)).toEqual([
      "architecture/no-db-in-components",
    ]);
  });

  it("prism-disable-file disables a specific rule or all rules for the file", () => {
    const specific =
      "// prism-disable-file styling/no-hex\n" +
      'import { db } from "@syntaxure-labs/db";\n' +
      'const a = "#112233";';
    const specificFindings = checkContent(
      "src/Card.tsx",
      specific,
      ruleSet([hexRule, dbRule]),
    );
    expect(specificFindings.map((f) => f.ruleId)).toEqual([
      "architecture/no-db-in-components",
    ]);

    const wildcard =
      "// prism-disable-file *\n" +
      'import { db } from "@syntaxure-labs/db";\n' +
      'const a = "#112233";';
    expect(
      checkContent("src/Card.tsx", wildcard, ruleSet([hexRule, dbRule])),
    ).toHaveLength(0);
  });

  it("only honors prism-disable-file within the first three lines", () => {
    const onLine3 =
      "const a = 1;\n" +
      "const b = 2;\n" +
      "// prism-disable-file styling/no-hex\n" +
      'const c = "#112233";';
    expect(
      checkContent("src/a.tsx", onLine3, ruleSet([hexRule])),
    ).toHaveLength(0);

    const onLine4 =
      "const a = 1;\n" +
      "const b = 2;\n" +
      "const c = 3;\n" +
      "// prism-disable-file styling/no-hex\n" +
      'const d = "#112233";';
    expect(
      checkContent("src/a.tsx", onLine4, ruleSet([hexRule])).map((f) => f.line),
    ).toEqual([5]);
  });

  it("ignores a directive with no rule ids", () => {
    const content =
      "// prism-disable-next-line\n" +
      'const a = "#112233";';
    const findings = checkContent("src/a.tsx", content, ruleSet([hexRule]));
    expect(findings.map((f) => f.line)).toEqual([2]);
  });
});

describe("examples/pass-demo regression", () => {
  const HERE = dirname(fileURLToPath(import.meta.url));
  const rulesPath = join(
    HERE,
    "..",
    "..",
    "examples",
    "pass-demo",
    ".prism",
    "rules.json",
  );
  const ruleSet = parseRuleSet(readFileSync(rulesPath, "utf8"));

  it("testing/no-focused-tests fires on compound .test.ts/.spec.ts extensions", () => {
    for (const file of [
      "src/foo.test.ts",
      "src/foo.test.tsx",
      "src/foo.spec.ts",
      "src/foo.spec.tsx",
    ]) {
      const findings = checkContent(file, "it.only('x', () => {});\n", ruleSet);
      expect(
        findings.some((f) => f.ruleId === "testing/no-focused-tests"),
        file,
      ).toBe(true);
    }
    const nonTest = checkContent(
      "src/foo.ts",
      "it.only('x', () => {});\n",
      ruleSet,
    );
    expect(
      nonTest.some((f) => f.ruleId === "testing/no-focused-tests"),
    ).toBe(false);
    // Walkers filter by extname(), so compound extensions must map to their
    // base extension (".test.ts" -> ".ts").
    expect(applicableExtensions(ruleSet).has(".ts")).toBe(true);
    expect(applicableExtensions(ruleSet).has(".tsx")).toBe(true);
  });
});
