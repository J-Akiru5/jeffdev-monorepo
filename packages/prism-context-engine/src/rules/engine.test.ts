import { describe, it, expect } from "vitest";
import {
  checkContent,
  applicableExtensions,
  isFileApplicable,
  fileMatchesExtensions,
} from "./engine.js";
import { parseRuleSet } from "./parse.js";
import { formatHookClaudeCode, formatFindingLine, formatPretty } from "./format.js";
import type { PrismRule, RuleSet } from "./types.js";

function ruleSet(rules: PrismRule[]): RuleSet {
  return { version: 1, rules };
}

describe("forbidden_pattern", () => {
  const rule: PrismRule = {
    id: "styling/no-hex",
    category: "styling",
    severity: "block",
    check: {
      type: "forbidden_pattern",
      pattern: "#[0-9a-fA-F]{6}\\b",
      allowlist: ["#FFFFFF"],
      fix: "var(--brand-primary)",
      message: "Use the design token, not a hex literal.",
    },
  };

  it("flags hex literals with line number and exact replacement", () => {
    const findings = checkContent(
      "src/Button.tsx",
      'export const c = {\n  bg: "#06b6d4",\n};',
      ruleSet([rule]),
    );
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      ruleId: "styling/no-hex",
      severity: "block",
      file: "src/Button.tsx",
      line: 2,
      offending: "#06b6d4",
      replacement: "var(--brand-primary)",
    });
  });

  it("honors the allowlist case-insensitively", () => {
    const findings = checkContent(
      "src/a.tsx",
      'const white = "#FFFFFF";\nconst whiteLow = "#ffffff";\nconst blue = "#3B82F6";',
      ruleSet([rule]),
    );
    expect(findings).toHaveLength(1);
    expect(findings[0].offending).toBe("#3B82F6");
  });

  it("finds every occurrence on one line", () => {
    const findings = checkContent(
      "f.tsx",
      'const pair = ["#111111", "#222222"];',
      ruleSet([rule]),
    );
    expect(findings).toHaveLength(2);
  });

  it("handles CRLF input", () => {
    const findings = checkContent(
      "f.tsx",
      'one\r\n"#ABCDEF"\r\nthree',
      ruleSet([rule]),
    );
    expect(findings[0].line).toBe(2);
  });
});

describe("required_token", () => {
  const rule: PrismRule = {
    id: "styling/brand-colors",
    category: "styling",
    severity: "block",
    instruction: "Brand colors must come from the token set.",
    check: {
      type: "required_token",
      tokenSet: "brand-colors",
      tokenMap: { "#06b6d4": "var(--brand-primary)" },
    },
  };

  it("maps raw values to their tokens exactly", () => {
    const findings = checkContent(
      "b.tsx",
      'background: "#06b6d4"',
      ruleSet([rule]),
    );
    expect(findings[0].replacement).toBe("var(--brand-primary)");
    expect(findings[0].offending).toBe("#06b6d4");
  });

  it("matches case-insensitively", () => {
    const findings = checkContent(
      "b.tsx",
      'background: "#06B6D4"',
      ruleSet([rule]),
    );
    expect(findings[0].replacement).toBe("var(--brand-primary)");
  });

  it("ignores colors outside the token map", () => {
    const findings = checkContent(
      "b.tsx",
      'background: "#123456"',
      ruleSet([rule]),
    );
    expect(findings).toHaveLength(0);
  });
});

describe("banned_import", () => {
  const rule: PrismRule = {
    id: "architecture/no-direct-db",
    category: "architecture",
    severity: "block",
    check: {
      type: "banned_import",
      specifiers: ["lodash", "@syntaxure-labs/db"],
    },
  };

  it.each([
    ['import _ from "lodash";', true],
    ['import _ from "lodash/fp";', true],
    ['const _ = require("lodash");', true],
    ['const x = await import("lodash");', true],
    ['import "lodash";', true],
    ['export { db } from "@syntaxure-labs/db";', true],
    ['import { getPrismDb } from "@syntaxure-labs/db/prism";', true],
  ])("flags %s", (line) => {
    expect(checkContent("f.ts", line, ruleSet([rule]))).toHaveLength(1);
  });

  it.each([
    ['// lodash is nice but we do not import it here', 0],
    ['import { chunk } from "lodash-es";', 0],
    ['const s = "from \\"lodash\\" in a string literal only";', 0],
  ])("does not flag %s", (line, count) => {
    expect(checkContent("f.ts", line, ruleSet([rule]))).toHaveLength(count);
  });
});

describe("arbitrary_value", () => {
  const rule: PrismRule = {
    id: "styling/no-arbitrary",
    category: "styling",
    severity: "warn",
    check: {
      type: "arbitrary_value",
      properties: ["w", "max-w", "text"],
    },
  };

  it("flags arbitrary values", () => {
    const findings = checkContent(
      "c.tsx",
      '<div class="w-[347px] text-[13px]">',
      ruleSet([rule]),
    );
    expect(findings.map((f) => f.offending)).toEqual([
      "w-[347px]",
      "text-[13px]",
    ]);
  });

  it("does not match scale utilities", () => {
    const findings = checkContent(
      "c.tsx",
      '<div class="w-full text-sm">',
      ruleSet([rule]),
    );
    expect(findings).toHaveLength(0);
  });

  it("does not double-match max-w as w", () => {
    const findings = checkContent(
      "c.tsx",
      '<div class="max-w-[600px]">',
      ruleSet([rule]),
    );
    expect(findings.map((f) => f.offending)).toEqual(["max-w-[600px]"]);
  });
});

describe("applicability", () => {
  it("per-rule extension gates apply", () => {
    const rule: PrismRule = {
      id: "t/only-css",
      category: "styling",
      extensions: [".css"],
      check: { type: "forbidden_pattern", pattern: "evil" },
    };
    const set = ruleSet([rule]);
    expect(isFileApplicable("a.css", set)).toBe(true);
    expect(isFileApplicable("a.tsx", set)).toBe(false);
    expect(applicableExtensions(set)).toEqual(new Set([".css"]));
  });

  it("default extensions cover common code files", () => {
    const rule: PrismRule = {
      id: "g/all",
      category: "styling",
      check: { type: "forbidden_pattern", pattern: "evil" },
    };
    const set = ruleSet([rule]);
    expect(isFileApplicable("a.tsx", set)).toBe(true);
    expect(isFileApplicable("a.py", set)).toBe(true);
    expect(isFileApplicable("a.go", set)).toBe(true);
    expect(isFileApplicable("a.rs", set)).toBe(true);
    expect(isFileApplicable("a.md", set)).toBe(false);
    const exts = applicableExtensions(set);
    expect(exts.has(".py")).toBe(true);
    expect(exts.has(".go")).toBe(true);
    expect(exts.has(".rs")).toBe(true);
    expect(exts.has(".md")).toBe(false);
  });
});

describe("compound extensions and path filters", () => {
  const compoundRule: PrismRule = {
    id: "testing/no-focused",
    category: "testing",
    severity: "warn",
    extensions: [".test.ts"],
    check: { type: "forbidden_pattern", pattern: "\\.only\\s*\\(" },
  };

  it("flags compound-extension files but not the base extension", () => {
    const set = ruleSet([compoundRule]);
    expect(
      checkContent("src/foo.test.ts", "it.only('x', () => {})", set),
    ).toHaveLength(1);
    expect(
      checkContent("src/foo.ts", "it.only('x', () => {})", set),
    ).toHaveLength(0);
    expect(
      checkContent("src/foo.test.tsx", "it.only('x', () => {})", set),
    ).toHaveLength(0);
    expect(isFileApplicable("foo.test.ts", set)).toBe(true);
    expect(isFileApplicable("src/foo.ts", set)).toBe(false);
  });

  it("applicableExtensions maps compound extensions to the base extension", () => {
    expect(applicableExtensions(ruleSet([compoundRule]))).toEqual(
      new Set([".ts"]),
    );
  });

  it("supports glob extensions directly and through parseRuleSet", () => {
    const globRule: PrismRule = {
      id: "testing/no-focused-glob",
      category: "testing",
      severity: "warn",
      extensions: ["*.spec.ts"],
      check: { type: "forbidden_pattern", pattern: "\\.only\\s*\\(" },
    };
    const set = ruleSet([globRule]);
    expect(fileMatchesExtensions("src/foo.spec.ts", ["*.spec.ts"])).toBe(true);
    expect(
      checkContent("src/foo.spec.ts", "it.only('x', () => {})", set),
    ).toHaveLength(1);
    expect(
      checkContent("src/foo.test.ts", "it.only('x', () => {})", set),
    ).toHaveLength(0);
    expect(applicableExtensions(set)).toEqual(new Set([".ts"]));

    // Regression: parser normalization must not prefix globs with a dot.
    const parsed = parseRuleSet(
      JSON.stringify({
        version: 1,
        rules: [
          {
            id: "testing/no-focused-parsed",
            category: "testing",
            extensions: ["*.spec.ts"],
            check: { type: "forbidden_pattern", pattern: "\\.only\\s*\\(" },
          },
        ],
      }),
    );
    expect(parsed.rules[0]!.extensions).toEqual(["*.spec.ts"]);
    expect(
      checkContent("src/foo.spec.ts", "it.only('x', () => {})", parsed),
    ).toHaveLength(1);
    expect(
      checkContent("src/foo.ts", "it.only('x', () => {})", parsed),
    ).toHaveLength(0);
  });

  it("includePattern matches forward- and back-slash normalized paths", () => {
    const rule: PrismRule = {
      id: "styling/components-only",
      category: "styling",
      extensions: [".tsx"],
      includePattern: "^src/components/",
      check: { type: "forbidden_pattern", pattern: "#bad" },
    };
    const set = ruleSet([rule]);
    expect(checkContent("src/components/Button.tsx", "#bad", set)).toHaveLength(1);
    expect(checkContent("src\\components\\Button.tsx", "#bad", set)).toHaveLength(1);
    expect(checkContent("src/pages/Home.tsx", "#bad", set)).toHaveLength(0);
    expect(isFileApplicable("src/components/Button.tsx", set)).toBe(true);
    expect(isFileApplicable("src/pages/Home.tsx", set)).toBe(false);
  });

  it("excludePattern skips matching paths", () => {
    const rule: PrismRule = {
      id: "styling/no-stories",
      category: "styling",
      extensions: [".tsx"],
      excludePattern: "(^|/)src/generated/|\\.stories\\.tsx$",
      check: { type: "forbidden_pattern", pattern: "#bad" },
    };
    const set = ruleSet([rule]);
    expect(checkContent("src/Button.tsx", "#bad", set)).toHaveLength(1);
    expect(checkContent("src\\Button.stories.tsx", "#bad", set)).toHaveLength(0);
    expect(checkContent("src\\generated\\Icon.tsx", "#bad", set)).toHaveLength(0);
    expect(isFileApplicable("src/Button.stories.tsx", set)).toBe(false);
  });

  it("fails open at scan time for invalid include/exclude regexes", () => {
    const badInclude: PrismRule = {
      id: "bad/include",
      category: "styling",
      includePattern: "([",
      check: { type: "forbidden_pattern", pattern: "#bad" },
    };
    const badExclude: PrismRule = {
      id: "bad/exclude",
      category: "styling",
      excludePattern: "([",
      check: { type: "forbidden_pattern", pattern: "#bad" },
    };
    expect(() =>
      checkContent("src/a.ts", "#bad", ruleSet([badInclude])),
    ).not.toThrow();
    expect(checkContent("src/a.ts", "#bad", ruleSet([badInclude]))).toHaveLength(0);
    expect(() =>
      checkContent("src/a.ts", "#bad", ruleSet([badExclude])),
    ).not.toThrow();
    expect(checkContent("src/a.ts", "#bad", ruleSet([badExclude]))).toHaveLength(0);
  });
});

describe("hardening hooks", () => {
  it("skips a hand-constructed rule with an uncompilable regex and keeps scanning others", () => {
    const badRule: PrismRule = {
      id: "bad/pattern",
      category: "styling",
      check: { type: "forbidden_pattern", pattern: "([" },
    };
    const goodRule: PrismRule = {
      id: "good/pattern",
      category: "styling",
      check: { type: "forbidden_pattern", pattern: "evil" },
    };
    const findings = checkContent("src/a.ts", "evil", ruleSet([badRule, goodRule]));
    expect(findings.map((f) => f.ruleId)).toEqual(["good/pattern"]);
  });

  it("terminates on zero-length-match patterns like ^ and .*", () => {
    const caret: PrismRule = {
      id: "h/caret",
      category: "styling",
      check: { type: "forbidden_pattern", pattern: "^" },
    };
    const dotStar: PrismRule = {
      id: "h/dotstar",
      category: "styling",
      check: { type: "forbidden_pattern", pattern: ".*" },
    };
    const caretFindings = checkContent("a.ts", "one\ntwo", ruleSet([caret]));
    expect(caretFindings.length).toBe(2);
    const starFindings = checkContent("a.ts", "one\ntwo", ruleSet([dotStar]));
    expect(starFindings.length).toBeGreaterThan(0);
    expect(starFindings.length).toBeLessThan(100);
  }, 1000);
});
