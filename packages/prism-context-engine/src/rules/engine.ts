import { readFileSync } from "fs";
import { basename, extname, isAbsolute, relative } from "path";
import { ruleSeverity } from "./parse.js";
import type {
  CheckBlock,
  Finding,
  PrismRule,
  RuleSet,
} from "./types.js";

const DEFAULT_EXTENSIONS = [
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".css",
  ".scss",
  ".html",
  ".vue",
  ".svelte",
  ".py",
  ".rb",
  ".php",
  ".go",
  ".rs",
  ".java",
  ".kt",
  ".kts",
  ".swift",
  ".dart",
  ".cs",
  ".c",
  ".h",
  ".cpp",
  ".hpp",
  ".sh",
  ".bash",
  ".sql",
  ".graphql",
  ".gql",
  ".prisma",
];

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Whether a file matches a rule's `extensions` list. Supports compound
 * extensions (`.test.ts` matches `foo.test.ts`, not `foo.ts`) and simple
 * globs (`*.test.ts`). Matching is case-insensitive and path-separator
 * agnostic.
 */
export function fileMatchesExtensions(
  filePath: string,
  extensions: string[],
): boolean {
  const normalizedPath = filePath.replace(/\\/g, "/").toLowerCase();
  return extensions.some((raw) => {
    let ext = raw.trim().toLowerCase();
    if (!ext) return false;
    if (!ext.startsWith(".") && !ext.startsWith("*") && !ext.startsWith("?")) {
      ext = `.${ext}`;
    }
    if (ext.includes("*") || ext.includes("?")) {
      const regexSource =
        "^" +
        escapeRegex(ext)
          .replace(/\\\*/g, ".*")
          .replace(/\\\?/g, ".") +
        "$";
      return new RegExp(regexSource).test(normalizedPath);
    }
    return normalizedPath.endsWith(ext);
  });
}

/** Base extension used for directory walking (`*.test.ts` → `.ts`).
 *  Returns null for wildcard-only extensions with no literal suffix so the
 *  caller can fall back to the default extension set. */
function baseExtension(ext: string): string | null {
  const lowered = ext.trim().toLowerCase();
  if (!lowered) return null;
  const match = /(\.[a-z0-9]+)$/.exec(lowered);
  if (match) return match[1]!;
  if (lowered.includes("*") || lowered.includes("?")) return null;
  return lowered.startsWith(".") ? lowered : `.${lowered}`;
}

export function applicableExtensions(ruleSet: RuleSet): Set<string> {
  const set = new Set<string>();
  for (const rule of ruleSet.rules) {
    if (!rule.check) continue;
    if (rule.extensions && rule.extensions.length > 0) {
      for (const ext of rule.extensions) {
        const base = baseExtension(ext);
        if (base !== null) {
          set.add(base);
        } else {
          for (const fallback of DEFAULT_EXTENSIONS) set.add(fallback);
        }
      }
    } else {
      for (const ext of DEFAULT_EXTENSIONS) set.add(ext);
    }
  }
  return set;
}

/** Evaluates optional include/exclude regexes against the normalized,
 *  forward-slash path. Invalid regexes fail open (rule skipped) so a
 *  hand-constructed rule can never crash or block a scan. */
function pathFiltersAllow(
  rule: PrismRule,
  filePath: string,
  rootDir?: string,
): boolean {
  const candidates = pathPatternCandidates(filePath, rootDir);
  if (rule.includePattern) {
    let include: RegExp;
    try {
      include = new RegExp(rule.includePattern);
    } catch {
      return false;
    }
    if (!candidates.some((candidate) => include.test(candidate))) return false;
  }
  if (rule.excludePattern) {
    let exclude: RegExp;
    try {
      exclude = new RegExp(rule.excludePattern);
    } catch {
      return false;
    }
    if (candidates.some((candidate) => exclude.test(candidate))) return false;
  }
  return true;
}

export function isFileApplicable(filePath: string, ruleSet: RuleSet): boolean {
  const ext = extname(filePath).toLowerCase();
  return ruleSet.rules.some((rule) => {
    if (!rule.check) return false;
    if (rule.extensions && rule.extensions.length > 0) {
      return ruleAppliesToPath(rule, filePath);
    }
    if (!DEFAULT_EXTENSIONS.includes(ext)) return false;
    return pathFiltersAllow(rule, filePath);
  });
}

function normalizeMatchPath(filePath: string): string {
  return filePath.replace(/\\/g, "/").replace(/^\.\//, "");
}

function pathPatternCandidates(filePath: string, rootDir?: string): string[] {
  const raw = normalizeMatchPath(filePath);
  const candidates: string[] = [];
  if (rootDir && isAbsolute(filePath)) {
    const rel = relative(rootDir, filePath).replace(/\\/g, "/");
    if (rel && !rel.startsWith("..") && !isAbsolute(rel)) {
      candidates.push(rel);
    }
  }
  candidates.push(raw);
  return candidates;
}

function testPathPattern(
  pattern: string,
  filePath: string,
  rootDir?: string,
): boolean {
  let regex: RegExp;
  try {
    regex = new RegExp(pattern);
  } catch {
    return false;
  }
  return pathPatternCandidates(filePath, rootDir).some((candidate) =>
    regex.test(candidate),
  );
}

/** Whether a rule applies to a specific file: extension + optional path
 *  include/exclude regexes. When `rootDir` (the project root containing
 *  `.prism/`) is provided, absolute paths are also tested in root-relative
 *  form so portable patterns like `^src/components/` work in CLI/hook/MCP
 *  usage as well as in unit tests. Invalid regexes fail open. */
export function ruleAppliesToPath(
  rule: PrismRule,
  filePath: string,
  rootDir?: string,
): boolean {
  if (
    rule.extensions &&
    rule.extensions.length > 0 &&
    !fileMatchesExtensions(filePath, rule.extensions)
  ) {
    return false;
  }
  return pathFiltersAllow(rule, filePath, rootDir);
}

export function checkFile(filePath: string, ruleSet: RuleSet): Finding[] {
  const content = readFileSync(filePath, "utf8");
  return checkContent(filePath, content, ruleSet);
}

// ---------------------------------------------------------------------------
// Inline disable directives. Comment-syntax agnostic: directives are parsed
// from raw line text, so `//`, `/* ... */`, `{/* ... */}`, `#`, `--`, etc.
// all work without per-language parsing.
//
//   prism-disable-line <ids...>        same line (1-based)
//   prism-disable-next-line <ids...>   following line
//   prism-disable-file <ids...>        whole file (first 3 lines only)
//
// Ids are whitespace/comma separated and case-sensitive. `*` or `all`
// disables every rule (keyword matching itself is case-insensitive).
// ---------------------------------------------------------------------------

const DISABLE_DIRECTIVE_SOURCE = "\\bprism-disable-(next-line|line|file)\\b";
const DISABLE_FILE_MAX_LINE = 3;

interface DisableSet {
  all: boolean;
  rules: Set<string>;
}

interface FileSuppressions {
  file: DisableSet;
  lines: Map<number, DisableSet>;
}

function emptyDisableSet(): DisableSet {
  return { all: false, rules: new Set() };
}

function mergeDirectiveTargets(target: DisableSet, segment: string): void {
  // Strip common comment closers (`*/`, `*/}`, `-->`) before tokenizing.
  const cleaned = segment
    .replace(/\*\/\}/g, " ")
    .replace(/\*\//g, " ")
    .replace(/-->/g, " ");
  for (const token of cleaned.split(/[\s,]+/)) {
    if (!token) continue;
    if (token === "*" || token.toLowerCase() === "all") {
      target.all = true;
    } else {
      target.rules.add(token);
    }
  }
}

function buildSuppressions(lines: string[]): FileSuppressions {
  const file = emptyDisableSet();
  const lineMap = new Map<number, DisableSet>();
  const getLineSet = (lineNumber: number): DisableSet => {
    let set = lineMap.get(lineNumber);
    if (!set) {
      set = emptyDisableSet();
      lineMap.set(lineNumber, set);
    }
    return set;
  };

  for (let i = 0; i < lines.length; i++) {
    const lineText = lines[i] ?? "";
    if (!/prism-disable-/i.test(lineText)) continue;
    const regex = new RegExp(DISABLE_DIRECTIVE_SOURCE, "gi");
    const matches = [...lineText.matchAll(regex)];
    for (let j = 0; j < matches.length; j++) {
      const match = matches[j]!;
      const kind = (match[1] ?? "").toLowerCase();
      const start = (match.index ?? 0) + match[0].length;
      const end =
        j + 1 < matches.length
          ? (matches[j + 1]!.index ?? lineText.length)
          : lineText.length;
      const segment = lineText.slice(start, end);
      if (kind === "file") {
        if (i < DISABLE_FILE_MAX_LINE) {
          mergeDirectiveTargets(file, segment);
        }
      } else if (kind === "next-line") {
        mergeDirectiveTargets(getLineSet(i + 2), segment);
      } else if (kind === "line") {
        mergeDirectiveTargets(getLineSet(i + 1), segment);
      }
    }
  }
  return { file, lines: lineMap };
}

function isSuppressed(
  suppressions: FileSuppressions,
  finding: Finding,
): boolean {
  if (suppressions.file.all || suppressions.file.rules.has(finding.ruleId)) {
    return true;
  }
  const line = suppressions.lines.get(finding.line);
  return Boolean(line && (line.all || line.rules.has(finding.ruleId)));
}

export function checkContent(
  filePath: string,
  content: string,
  ruleSet: RuleSet,
  rootDir?: string,
): Finding[] {
  const findings: Finding[] = [];
  const lines = content.split(/\r?\n/);
  const suppressions = buildSuppressions(lines);
  if (suppressions.file.all) return findings;
  for (const rule of ruleSet.rules) {
    const check = rule.check;
    if (!check) continue;
    if (suppressions.file.rules.has(rule.id)) continue;
    let applies = false;
    try {
      applies = ruleAppliesToPath(rule, filePath, rootDir);
    } catch {
      applies = false;
    }
    if (!applies) continue;
    const ruleFindings: Finding[] = [];
    try {
      scanRule(filePath, lines, rule, check, ruleFindings, rootDir);
    } catch {
      // Hand-constructed rules can carry an uncompilable regex or bad
      // flags; fail open by skipping that rule and continuing with others.
      continue;
    }
    for (const finding of ruleFindings) {
      if (!isSuppressed(suppressions, finding)) findings.push(finding);
    }
  }
  return findings;
}

function baseMessage(rule: PrismRule, check: CheckBlock): string {
  return (
    check.message ??
    rule.instruction ??
    `violates ${rule.category} rule ${rule.id}`
  );
}

function pushFinding(
  filePath: string,
  rule: PrismRule,
  check: CheckBlock,
  line: number,
  offending: string,
  replacement: string | undefined,
  findings: Finding[],
): void {
  findings.push({
    ruleId: rule.id,
    severity: ruleSeverity(rule),
    category: rule.category,
    file: filePath,
    line,
    offending,
    ...(replacement !== undefined ? { replacement } : {}),
    message: baseMessage(rule, check),
  });
}

function scanRule(
  filePath: string,
  lines: string[],
  rule: PrismRule,
  check: CheckBlock,
  findings: Finding[],
  rootDir?: string,
): void {
  switch (check.type) {
    case "forbidden_pattern":
      scanForbiddenPattern(filePath, lines, rule, check, findings);
      break;
    case "required_token":
      scanRequiredToken(filePath, lines, rule, check, findings);
      break;
    case "banned_import":
      scanBannedImport(filePath, lines, rule, check, findings);
      break;
    case "arbitrary_value":
      scanArbitraryValue(filePath, lines, rule, check, findings);
      break;
    case "naming_pattern":
      scanNamingPattern(filePath, rule, check, findings);
      break;
    case "file_placement":
      scanFilePlacement(filePath, rule, check, findings);
      break;
    case "required_import":
      scanRequiredImport(filePath, lines, rule, check, findings, rootDir);
      break;
  }
}

function forEachMatch(
  lines: string[],
  regex: RegExp,
  onMatch: (line: number, match: RegExpExecArray) => boolean,
): void {
  for (let i = 0; i < lines.length; i++) {
    const lineText = lines[i] ?? "";
    regex.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(lineText)) !== null) {
      const keepGoing = onMatch(i + 1, match);
      if (match.index === regex.lastIndex) regex.lastIndex++;
      if (!keepGoing) return;
    }
  }
}

function scanForbiddenPattern(
  filePath: string,
  lines: string[],
  rule: PrismRule,
  check: Extract<CheckBlock, { type: "forbidden_pattern" }>,
  findings: Finding[],
): void {
  const flags = check.flags?.includes("g") ? check.flags : `${check.flags ?? ""}g`;
  const regex = new RegExp(check.pattern, flags);
  const allowlist = new Set(
    (check.allowlist ?? []).map((a) => a.trim().toLowerCase()),
  );
  forEachMatch(lines, regex, (line, match) => {
    const text = match[0];
    if (allowlist.has(text.trim().toLowerCase())) return true;
    pushFinding(filePath, rule, check, line, text, check.fix, findings);
    return true;
  });
}

function scanRequiredToken(
  filePath: string,
  lines: string[],
  rule: PrismRule,
  check: Extract<CheckBlock, { type: "required_token" }>,
  findings: Finding[],
): void {
  const keys = Object.keys(check.tokenMap).sort((a, b) => b.length - a.length);
  const regex = new RegExp(keys.map(escapeRegex).join("|"), "gi");
  const lookup = new Map(
    keys.map((key) => [key.toLowerCase(), check.tokenMap[key]]),
  );
  forEachMatch(lines, regex, (line, match) => {
    const raw = match[0];
    const replacement = lookup.get(raw.toLowerCase());
    if (replacement === undefined) return true;
    pushFinding(filePath, rule, check, line, raw, replacement, findings);
    return true;
  });
}

function looksLikeImportLine(line: string): boolean {
  return /\b(?:import|require|export)\b/.test(line);
}

function scanBannedImport(
  filePath: string,
  lines: string[],
  rule: PrismRule,
  check: Extract<CheckBlock, { type: "banned_import" }>,
  findings: Finding[],
): void {
  const alternatives = check.specifiers.map((specifier) => {
    const escaped = escapeRegex(specifier);
    const withSubpaths = `${escaped}(?:/[\\w.\\-]+)*`;
    return [
      `\\bfrom\\s*["']${withSubpaths}["']`,
      `\\bimport\\s*\\(\\s*["']${withSubpaths}["']`,
      `\\brequire\\s*\\(\\s*["']${withSubpaths}["']`,
      `\\bimport\\s+["']${withSubpaths}["']`,
    ].join("|");
  });
  const regex = new RegExp(`(?:${alternatives.join("|")})`, "g");
  for (let i = 0; i < lines.length; i++) {
    if (!looksLikeImportLine(lines[i] ?? "")) continue;
    const lineText = lines[i] ?? "";
    regex.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(lineText)) !== null) {
      pushFinding(filePath, rule, check, i + 1, match[0], undefined, findings);
      if (match.index === regex.lastIndex) regex.lastIndex++;
    }
  }
}

function scanArbitraryValue(
  filePath: string,
  lines: string[],
  rule: PrismRule,
  check: Extract<CheckBlock, { type: "arbitrary_value" }>,
  findings: Finding[],
): void {
  const props = [...check.properties].sort((a, b) => b.length - a.length);
  const regex = new RegExp(
    `(?<![\\w-])(?:${props.map(escapeRegex).join("|")})-\\[[^\\]\\s]+\\]`,
    "g",
  );
  forEachMatch(lines, regex, (line, match) => {
    pushFinding(filePath, rule, check, line, match[0], undefined, findings);
    return true;
  });
}

// ---------------------------------------------------------------------------
// Phase 4 breadth: path-aware check types. These run once per FILE (not per
// line) and receive the file path the caller passed in — absolute in hook
// mode, as-given in standalone mode.
// ---------------------------------------------------------------------------

/** Line number reported for whole-file violations (naming/placement). */
const WHOLE_FILE_LINE = 1;

function scanNamingPattern(
  filePath: string,
  rule: PrismRule,
  check: Extract<CheckBlock, { type: "naming_pattern" }>,
  findings: Finding[],
): void {
  const base = basename(filePath);
  const dot = base.lastIndexOf(".");
  const stem = dot > 0 ? base.slice(0, dot) : base;
  let regex: RegExp;
  try {
    regex = new RegExp(check.pattern);
  } catch {
    // An invalid pattern must never crash a scan — fail open like every
    // other engine error path.
    return;
  }
  if (!regex.test(stem)) {
    pushFinding(
      filePath,
      rule,
      check,
      WHOLE_FILE_LINE,
      base,
      undefined,
      findings,
    );
  }
}

function normalizePathForMatch(p: string): string {
  return p.replace(/\\/g, "/").toLowerCase();
}

/** Case-PRESERVING separator normalization for user-supplied regexes
 *  (includePattern etc.) — their patterns are case-sensitive by design. */
function normalizeSeparators(p: string): string {
  return p.replace(/\\/g, "/");
}

function scanFilePlacement(
  filePath: string,
  rule: PrismRule,
  check: Extract<CheckBlock, { type: "file_placement" }>,
  findings: Finding[],
): void {
  const base = basename(filePath);
  let regex: RegExp;
  try {
    regex = new RegExp(check.matchPattern);
  } catch {
    return;
  }
  if (!regex.test(base)) return;

  const normalized = normalizePathForMatch(filePath);
  const dir = normalizePathForMatch(check.directory).replace(/\/+$/, "");
  // Match either "<dir>/..." or a path ending exactly at ".../<dir>/<file>"
  // so relative and absolute callers behave identically.
  const ok =
    normalized.startsWith(`${dir}/`) || normalized.includes(`/${dir}/`);
  if (!ok) {
    pushFinding(
      filePath,
      rule,
      check,
      WHOLE_FILE_LINE,
      base,
      undefined,
      findings,
    );
  }
}

function looksLikeImportPath(line: string, specifier: string): boolean {
  const escaped = escapeRegex(specifier);
  const regex = new RegExp(
    `\\b(?:from|import|require)\\s*\\(?\\s*["']${escaped}(?:/[\\w.\\-]+)*["']`,
  );
  return regex.test(line);
}

function scanRequiredImport(
  filePath: string,
  lines: string[],
  rule: PrismRule,
  check: Extract<CheckBlock, { type: "required_import" }>,
  findings: Finding[],
  rootDir?: string,
): void {
  // Optional path scoping (e.g. pytest only in test files). Non-matching
  // paths skip the rule entirely.
  if (
    check.includePattern &&
    !testPathPattern(check.includePattern, filePath, rootDir)
  ) {
    return;
  }

  // Union matcher across import syntaxes. A Go file never matches the
  // Python/JS patterns and vice versa, so trying all three on every covered
  // file is safe and keeps the rule shape language-agnostic.
  for (const line of lines) {
    if (
      looksLikeImportPath(line, check.specifier) ||
      matchesPythonImport(line, check.specifier) ||
      matchesGoImport(line, check.specifier)
    ) {
      return;
    }
  }
  pushFinding(
    filePath,
    rule,
    check,
    WHOLE_FILE_LINE,
    check.specifier,
    undefined,
    findings,
  );
}

/**
 * Python imports (unquoted): `import X`, `import X as Y, Z as W`,
 * `from X import a` — including relative `from .pkg import x`.
 * A specifier is satisfied by the exact module or any submodule
 * (`import pkg.api` satisfies "pkg").
 */
export function matchesPythonImport(
  line: string,
  specifier: string,
): boolean {
  const plain = /^\s*import\s+(.+)$/.exec(line);
  if (plain) {
    return plain[1]!
      .split(",")
      .map((part) => part.trim().split(/\s+as\s+/)[0]!.trim())
      .some((name) => name === specifier || name.startsWith(`${specifier}.`));
  }
  const from = /^\s*from\s+([\w.]+)\s+import\b/.exec(line);
  if (from) {
    const mod = from[1]!;
    return mod === specifier || mod.startsWith(`${specifier}.`);
  }
  return false;
}

/**
 * Go imports (quoted paths): `import "fmt"`, aliased `m "pkg"`, and lines
 * inside an import (...) block — each block line carries its quoted path.
 */
export function matchesGoImport(line: string, specifier: string): boolean {
  // Line-anchored: bare `import "x"`, an import-block interior line
  // (`    "x"` or `    alias "x"`), trailing comment allowed.
  const anchored =
    /^\s*(?:import\s+)?(?:[\w./-]+\s+)?"([^"]+)"\s*(?:\/\/.*)?$/.exec(line);
  if (!anchored) return false;
  const path = anchored[1]!;
  return path === specifier || path.startsWith(`${specifier}/`);
}
