import { describe, it, expect, afterAll } from "vitest";
import {
  parseRuleSet,
  findRulesPath,
  loadRuleSet,
  ruleSeverity,
  RulesParseError,
} from "./parse.js";
import { mkdirSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { homedir, tmpdir } from "os";

const VALID = JSON.stringify({
  version: 1,
  rules: [
    {
      id: "styling/no-hex",
      category: "styling",
      severity: "block",
      instruction: "Use tokens",
      check: {
        type: "forbidden_pattern",
        pattern: "#[0-9a-fA-F]{6}\\b",
        allowlist: ["#FFFFFF"],
        fix: "var(--brand-primary)",
        message: "Use the token.",
      },
    },
    { id: "arch/advisory", category: "architecture", instruction: "Be nice" },
  ],
});

function expectParseError(raw: string | unknown, fragment?: string) {
  try {
    parseRuleSet(typeof raw === "string" ? raw : JSON.stringify(raw));
  } catch (err) {
    expect(err).toBeInstanceOf(RulesParseError);
    if (fragment) expect((err as Error).message).toContain(fragment);
    return;
  }
  throw new Error("expected RulesParseError");
}

describe("parseRuleSet", () => {
  it("accepts a valid rule set", () => {
    const parsed = parseRuleSet(VALID);
    expect(parsed.version).toBe(1);
    expect(parsed.rules).toHaveLength(2);
  });

  it("defaults severity to warn", () => {
    const parsed = parseRuleSet(VALID);
    expect(ruleSeverity(parsed.rules[0])).toBe("block");
    expect(ruleSeverity(parsed.rules[1])).toBe("warn");
  });

  it("keeps advisory rules without a check", () => {
    const parsed = parseRuleSet(VALID);
    expect(parsed.rules[1].check).toBeUndefined();
  });

  it("normalizes extensions to lowercase dotted form", () => {
    const parsed = parseRuleSet(
      JSON.stringify({
        version: 1,
        rules: [
          {
            id: "x",
            category: "styling",
            extensions: ["TSX", ".Css"],
            check: { type: "forbidden_pattern", pattern: "x" },
          },
        ],
      }),
    );
    expect(parsed.rules[0].extensions).toEqual([".tsx", ".css"]);
  });

  it("rejects invalid JSON", () => {
    expectParseError("{not json");
  });

  it("rejects non-object roots and bare arrays", () => {
    expectParseError([1, 2]);
    expectParseError('"hello"');
  });

  it("rejects unsupported versions", () => {
    expectParseError({ version: 2, rules: [] }, "version");
  });

  it("rejects missing rules array", () => {
    expectParseError({ version: 1 });
  });

  it("rejects rules without id, with bad category, or with bad severity", () => {
    expectParseError({ version: 1, rules: [{ category: "styling" }] }, ".id");
    expectParseError(
      { version: 1, rules: [{ id: "a", category: "vibes" }] },
      "category",
    );
    expectParseError(
      { version: 1, rules: [{ id: "a", category: "styling", severity: "fatal" }] },
      "severity",
    );
  });

  it("rejects unknown check types", () => {
    expectParseError(
      {
        version: 1,
        rules: [
          { id: "a", category: "styling", check: { type: "vibes_check" } },
        ],
      },
      "check.type",
    );
  });

  it("rejects uncompilable regex patterns", () => {
    expectParseError(
      {
        version: 1,
        rules: [
          {
            id: "a",
            category: "styling",
            check: { type: "forbidden_pattern", pattern: "([" },
          },
        ],
      },
      "compile",
    );
  });

  it("rejects empty tokenMap and specifiers and properties", () => {
    expectParseError(
      {
        version: 1,
        rules: [
          {
            id: "a",
            category: "styling",
            check: { type: "required_token", tokenSet: "c", tokenMap: {} },
          },
        ],
      },
      "tokenMap",
    );
    expectParseError(
      {
        version: 1,
        rules: [
          {
            id: "b",
            category: "security",
            check: { type: "banned_import", specifiers: [] },
          },
        ],
      },
      "specifiers",
    );
    expectParseError(
      {
        version: 1,
        rules: [
          {
            id: "c",
            category: "styling",
            check: { type: "arbitrary_value", properties: ["W-[347px]"] },
          },
        ],
      },
      "properties",
    );
  });

  it("accepts optional path filters, tags and priority and ignores unknown fields", () => {
    const parsed = parseRuleSet(
      JSON.stringify({
        version: 1,
        rules: [
          {
            id: "styling/buttons",
            category: "styling",
            severity: "warn",
            instruction: "Use tokens.",
            includePattern: "^src/components/",
            excludePattern: "\\.stories\\.tsx$",
            tags: [" ui ", "buttons"],
            priority: 5,
            someFutureField: { nested: true },
            check: { type: "forbidden_pattern", pattern: "#bad" },
          },
        ],
      }),
    );
    const rule = parsed.rules[0]!;
    expect(parsed.version).toBe(1);
    expect(rule.includePattern).toBe("^src/components/");
    expect(rule.excludePattern).toBe("\\.stories\\.tsx$");
    expect(rule.tags).toEqual(["ui", "buttons"]);
    expect(rule.priority).toBe(5);
    expect("someFutureField" in rule).toBe(false);
  });

  it("preserves glob extensions and normalizes plain ones", () => {
    const parsed = parseRuleSet(
      JSON.stringify({
        version: 1,
        rules: [
          {
            id: "tests/focused",
            category: "testing",
            extensions: ["*.spec.ts", "TEST.TSX", ".d.ts"],
            check: { type: "forbidden_pattern", pattern: "x" },
          },
        ],
      }),
    );
    expect(parsed.rules[0]!.extensions).toEqual([
      "*.spec.ts",
      ".test.tsx",
      ".d.ts",
    ]);
  });

  it("rejects invalid includePattern and excludePattern regexes", () => {
    for (const field of ["includePattern", "excludePattern"] as const) {
      expectParseError(
        {
          version: 1,
          rules: [
            {
              id: "a",
              category: "styling",
              [field]: "([",
              check: { type: "forbidden_pattern", pattern: "x" },
            },
          ],
        },
        field,
      );
    }
  });

  it("rejects invalid tags and priority", () => {
    expectParseError(
      {
        version: 1,
        rules: [
          {
            id: "a",
            category: "styling",
            tags: ["ok", " "],
            check: { type: "forbidden_pattern", pattern: "x" },
          },
        ],
      },
      "tags",
    );
    expectParseError(
      {
        version: 1,
        rules: [
          {
            id: "a",
            category: "styling",
            tags: "ui",
            check: { type: "forbidden_pattern", pattern: "x" },
          },
        ],
      },
      "tags",
    );
    expectParseError(
      {
        version: 1,
        rules: [
          {
            id: "a",
            category: "styling",
            priority: "high",
            check: { type: "forbidden_pattern", pattern: "x" },
          },
        ],
      },
      "priority",
    );
  });
});

describe("findRulesPath", () => {
  const root = join(
    tmpdir(),
    `prism-rules-path-${process.pid}-${Date.now()}`,
  );

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("walks up to the nearest .prism/rules.json", () => {
    const base = join(root, "nearest");
    mkdirSync(join(base, ".prism"), { recursive: true });
    mkdirSync(join(base, "deep", "deeper"), { recursive: true });
    writeFileSync(join(base, ".prism", "rules.json"), VALID);

    const start = join(base, "deep", "deeper");
    expect(findRulesPath(start)).toBe(join(base, ".prism", "rules.json"));
    expect(findRulesPath(start, base)).toBe(join(base, ".prism", "rules.json"));
  });

  it("stops at stopDir and never inspects ancestors above it", () => {
    const outer = join(root, "boundary");
    mkdirSync(join(outer, ".prism"), { recursive: true });
    writeFileSync(join(outer, ".prism", "rules.json"), VALID);

    const project = join(outer, "project");
    const deep = join(project, "src");
    mkdirSync(deep, { recursive: true });

    // stopDir is inclusive: the boundary itself is still checked.
    expect(findRulesPath(deep, outer)).toBe(join(outer, ".prism", "rules.json"));
    expect(findRulesPath(deep, project)).toBeNull();

    // Non-ancestor stopDir inspects nothing.
    const elsewhere = join(root, "elsewhere");
    mkdirSync(elsewhere, { recursive: true });
    expect(findRulesPath(elsewhere, project)).toBeNull();
  });

  it("checks stopDir when it equals startDir", () => {
    const dir = join(root, "equal-with-rules");
    mkdirSync(join(dir, ".prism"), { recursive: true });
    writeFileSync(join(dir, ".prism", "rules.json"), VALID);
    expect(findRulesPath(dir, dir)).toBe(join(dir, ".prism", "rules.json"));

    const empty = join(root, "equal-empty");
    mkdirSync(empty, { recursive: true });
    expect(findRulesPath(empty, empty)).toBeNull();
  });

  it("does not treat the user's home directory .prism cache as project rules", () => {
    // An orphan under tmpdir (which may itself live under the home dir)
    // must not walk up into ~/.prism/rules.json.
    const orphan = join(root, "orphan", "nested");
    mkdirSync(orphan, { recursive: true });
    expect(findRulesPath(orphan)).toBeNull();
    expect(findRulesPath(orphan, join(root, "orphan"))).toBeNull();
  });

  it("does not inspect the home directory itself as a project root", () => {
    expect(findRulesPath(homedir())).toBeNull();
  });

  it("loadRuleSet reads and validates the file", () => {
    const dir = join(root, "load");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "rules.json");
    writeFileSync(file, VALID);
    expect(loadRuleSet(file).rules).toHaveLength(2);
  });
});
