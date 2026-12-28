/**
 * Project context rendering and managed-file helpers.
 *
 * Turns the project's own metadata (package.json, manifests, lockfiles) plus
 * `.prism/rules.json` into a compact, token-conscious Markdown brief that
 * modern coding agents read directly (AGENTS.md, CLAUDE.md, Cursor rules,
 * Copilot instructions) or fetch through the MCP server.
 */

import { existsSync, mkdirSync, readFileSync } from "fs";
import { dirname } from "path";
import { detectProject, type ProjectDetection } from "../init/detect.js";
import { atomicWriteFileSync } from "../util/atomic-write.js";
import { findRulesPath, loadRuleSet, ruleSeverity } from "./parse.js";
import type { PrismRule, RuleSet } from "./types.js";

export const CONTEXT_BLOCK_START = "<!-- prism:context:start -->";
export const CONTEXT_BLOCK_END = "<!-- prism:context:end -->";
const CONTEXT_BLOCK_NOTICE =
  "<!-- Managed by Prism Context Engine. Edits inside this block are overwritten. -->";

const MAX_INSTRUCTION_CHARS = 280;

const STOPWORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "that",
  "this",
  "from",
  "into",
  "when",
  "what",
  "your",
  "have",
  "will",
  "should",
  "about",
  "using",
  "make",
  "need",
  "want",
  "add",
  "update",
  "change",
  "create",
  "build",
  "fix",
  "file",
  "files",
  "code",
]);

function taskKeywords(task: string | undefined): string[] {
  if (!task) return [];
  return [
    ...new Set(
      task
        .toLowerCase()
        .split(/[^a-z0-9_/-]+/)
        .filter((w) => w.length > 2 && !STOPWORDS.has(w)),
    ),
  ];
}

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/** Score a rule's relevance to a task's keywords. Deterministic. */
export function ruleRelevanceScore(rule: PrismRule, keywords: string[]): number {
  if (keywords.length === 0) return 0;
  const id = rule.id.toLowerCase();
  const tags = (rule.tags ?? []).join(" ").toLowerCase();
  const instruction = (
    rule.instruction ??
    rule.check?.message ??
    ""
  ).toLowerCase();
  const checkText = rule.check
    ? `${rule.check.type} ${JSON.stringify(rule.check)}`.toLowerCase()
    : "";
  let score = 0;
  for (const kw of keywords) {
    if (id.includes(kw)) score += 5;
    if (tags.includes(kw)) score += 4;
    if (instruction.includes(kw)) score += 3;
    if (checkText.includes(kw)) score += 1;
    if (rule.category.includes(kw)) score += 1;
  }
  return score;
}

export function selectRulesForTask(
  rules: PrismRule[],
  task: string | undefined,
  maxTokens: number,
): { rules: PrismRule[]; usedTokens: number; truncated: boolean } {
  const keywords = taskKeywords(task);
  const indexed = rules.map((rule, index) => ({
    rule,
    index,
    score: ruleRelevanceScore(rule, keywords),
  }));

  if (keywords.length > 0) {
    indexed.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      const priorityDiff = (b.rule.priority ?? 0) - (a.rule.priority ?? 0);
      if (priorityDiff !== 0) return priorityDiff;
      return a.index - b.index;
    });
  } else {
    indexed.sort((a, b) => {
      const priorityDiff = (b.rule.priority ?? 0) - (a.rule.priority ?? 0);
      if (priorityDiff !== 0) return priorityDiff;
      return a.index - b.index;
    });
  }

  const kept: PrismRule[] = [];
  let usedTokens = 0;
  let truncated = false;
  const budget = Number.isFinite(maxTokens) && maxTokens > 0 ? maxTokens : 4000;
  for (const entry of indexed) {
    const line = renderRuleLine(entry.rule);
    const cost = estimateTokens(line);
    if (usedTokens + cost > budget) {
      if (kept.length === 0) {
        // Always return at least one rule so the caller sees something useful.
        kept.push(entry.rule);
        usedTokens += cost;
        truncated = indexed.length > 1;
        break;
      }
      truncated = true;
      continue;
    }
    kept.push(entry.rule);
    usedTokens += cost;
  }
  return { rules: kept, usedTokens, truncated };
}

function renderRuleLine(rule: PrismRule, maxChars = MAX_INSTRUCTION_CHARS): string {
  const instruction = truncate(
    normalizeWhitespace(
      rule.instruction ??
        rule.check?.message ??
        (rule.check ? `${rule.check.type} rule` : `Follow rule ${rule.id}`),
    ),
    maxChars,
  );
  const applies = describeRuleForDisplay(rule);
  return `- **${ruleSeverity(rule)}** \`${rule.id}\` (${rule.category}; ${applies}) — ${instruction}`;
}

export interface ContextCommand {
  name: string;
  command: string;
}

export interface ProjectContextData {
  root: string;
  rulesPath: string | null;
  ruleSet: RuleSet | null;
  /** Set when a `.prism/rules.json` exists but could not be parsed. */
  rulesError?: string;
  detection: ProjectDetection;
  name?: string;
  description?: string;
  stack: string[];
  packageManager?: string;
  commands: ContextCommand[];
  ruleCount: number;
}

const KEY_SCRIPTS = [
  "dev",
  "build",
  "start",
  "test",
  "test:unit",
  "test:e2e",
  "lint",
  "typecheck",
  "check-types",
  "format",
];

function commandForScript(
  script: string,
  manager: string | undefined,
): string {
  switch (manager) {
    case "pnpm":
      return `pnpm ${script}`;
    case "yarn":
      return `yarn ${script}`;
    case "bun":
      return `bun run ${script}`;
    case "npm":
      return `npm run ${script}`;
    default:
      return `npm run ${script}`;
  }
}

export function resolveCommands(detection: ProjectDetection): ContextCommand[] {
  const scripts = detection.scripts ?? {};
  const out: ContextCommand[] = [];
  for (const name of KEY_SCRIPTS) {
    const raw = scripts[name];
    if (typeof raw !== "string" || raw.trim().length === 0) continue;
    // `start` without a script is common and not useful as context.
    out.push({
      name,
      command: commandForScript(name, detection.packageManager),
    });
  }
  return out;
}

export function describeRuleAppliesTo(rule: PrismRule): string {
  if (rule.extensions && rule.extensions.length > 0) {
    return rule.extensions.join(", ");
  }
  if (rule.check) return "default code files";
  return "advisory (no automatic check)";
}

const describeRuleForDisplay = describeRuleAppliesTo;

/** Build the structured context used by the CLI, file exports and MCP. */
export interface BuildContextOptions {
  ruleSet?: RuleSet | null;
  rulesPath?: string | null;
  detection?: ProjectDetection;
}

export function buildProjectContext(
  cwd: string,
  options: BuildContextOptions = {},
): ProjectContextData {
  const detection = options.detection ?? detectProject(cwd);
  let rulesPath: string | null = options.rulesPath ?? null;
  let ruleSet: RuleSet | null = options.ruleSet ?? null;
  let rulesError: string | undefined;

  if (options.ruleSet === undefined) {
    if (!rulesPath) rulesPath = findRulesPath(cwd);
    if (rulesPath) {
      try {
        ruleSet = loadRuleSet(rulesPath);
      } catch (err) {
        ruleSet = null;
        rulesError =
          err instanceof Error ? err.message : String(err);
      }
    }
  }

  const stack = [...(detection.frameworks ?? [])];
  if (stack.length === 0) {
    if (detection.isNextjs) stack.push("Next.js");
    if (detection.hasTailwind) stack.push("Tailwind CSS");
    if (detection.hasTypeScript) stack.push("TypeScript");
  }

  return {
    root: cwd,
    rulesPath,
    ruleSet,
    ...(rulesError ? { rulesError } : {}),
    detection,
    name: detection.name,
    description: detection.description,
    stack,
    packageManager: detection.packageManager,
    commands: resolveCommands(detection),
    ruleCount: ruleSet?.rules.length ?? 0,
  };
}

function normalizeWhitespace(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function truncate(value: string, max: number): string {
  if (value.length <= max) return value;
  return `${value.slice(0, max - 1).trimEnd()}…`;
}

/** One-line human summary of a rule for agent context. */
export function summarizeRule(rule: PrismRule): string {
  const instruction =
    rule.instruction ??
    rule.check?.message ??
    (rule.check
      ? `${rule.check.type} rule ${rule.id}`
      : `Follow rule ${rule.id}`);
  return truncate(normalizeWhitespace(instruction), MAX_INSTRUCTION_CHARS);
}

export interface RenderContextOptions {
  /** Include the Prism heading/project summary block. Default true. */
  includeHeader?: boolean;
  /** Max characters per rule instruction (default 280). */
  maxInstructionChars?: number;
}

/**
 * Render the canonical Prism context as Markdown. Deterministic: same input
 * always yields byte-identical output so managed blocks only rewrite on real
 * changes.
 */
export function renderContextMarkdown(
  context: ProjectContextData,
  options: RenderContextOptions = {},
): string {
  const lines: string[] = [];
  if (options.includeHeader !== false) {
    lines.push("## Prism Context Engine", "");
  }

  const titleBits: string[] = [];
  if (context.name) titleBits.push(`**Project:** ${context.name}`);
  if (context.description) {
    titleBits.push(truncate(normalizeWhitespace(context.description), 200));
  }
  if (titleBits.length > 0) {
    lines.push(titleBits.join(" — "), "");
  }

  if (context.stack.length > 0) {
    lines.push(`**Stack:** ${context.stack.join(", ")}`, "");
  }

  if (context.commands.length > 0) {
    lines.push("**Commands:**", "");
    for (const cmd of context.commands) {
      lines.push(`- \`${cmd.command}\` — ${cmd.name}`);
    }
    lines.push("");
  }

  const rules = context.ruleSet?.rules ?? [];
  if (context.rulesError) {
    lines.push(
      `**Rules:** Could not parse \`.prism/rules.json\`: ${truncate(normalizeWhitespace(context.rulesError), 200)}`,
      "",
    );
  } else if (rules.length === 0) {
    lines.push(
      "**Rules:** No `.prism/rules.json` rule set is configured yet. Run `prism init` in this project to generate one.",
      "",
    );
  } else {
    lines.push(
      `**Rules (${rules.length}):** Follow these project rules when writing or editing code. Rules marked **block** stop edits in Prism hooks.`,
      "",
    );
    const maxChars = options.maxInstructionChars ?? MAX_INSTRUCTION_CHARS;
    for (const rule of rules) {
      lines.push(renderRuleLine(rule, maxChars));
    }
    lines.push("");
  }

  lines.push(
    "**Self-check:** before finishing, run `npx @prism-engine/cli check <file>` or use the Prism MCP server (`prism serve`).",
  );

  return lines.join("\n");
}

/** Markdown representation of just the rule set (for `prism://rules`). */
export function renderRuleSetMarkdown(ruleSet: RuleSet | null): string {
  if (!ruleSet || ruleSet.rules.length === 0) {
    return "# Prism Rules\n\nNo `.prism/rules.json` rule set is configured. Run `prism init` to generate one.\n";
  }
  const lines = [
    "# Prism Rules",
    "",
    `${ruleSet.rules.length} rule(s) from .prism/rules.json (v${ruleSet.version}).`,
    "",
  ];
  for (const rule of ruleSet.rules) {
    lines.push(renderRuleLine(rule));
    if (rule.includePattern) lines.push(`  - include: \`${rule.includePattern}\``);
    if (rule.excludePattern) lines.push(`  - exclude: \`${rule.excludePattern}\``);
    if (rule.tags && rule.tags.length > 0) {
      lines.push(`  - tags: ${rule.tags.join(", ")}`);
    }
    if (rule.check) {
      lines.push(`  - check: \`${rule.check.type}\``);
    }
  }
  return `${lines.join("\n")}\n`;
}

function neutralizeContextMarkers(text: string): string {
  return text
    .replaceAll(CONTEXT_BLOCK_START, "<!-- prism:context.start -->")
    .replaceAll(CONTEXT_BLOCK_END, "<!-- prism:context.end -->");
}

export function wrapContextBlock(markdown: string): string {
  return [
    CONTEXT_BLOCK_START,
    CONTEXT_BLOCK_NOTICE,
    neutralizeContextMarkers(markdown).trimEnd(),
    CONTEXT_BLOCK_END,
  ].join("\n");
}

/**
 * Insert or replace the managed Prism block in a shared file (AGENTS.md,
 * CLAUDE.md, ...). Existing user content outside the markers is preserved.
 */
export function upsertManagedBlock(existing: string, block: string): string {
  const start = existing.indexOf(CONTEXT_BLOCK_START);
  const end = existing.lastIndexOf(CONTEXT_BLOCK_END);
  const bareBlock = block.endsWith("\n") ? block.slice(0, -1) : block;

  if (start !== -1 && end > start) {
    const endExclusive = end + CONTEXT_BLOCK_END.length;
    const before = existing.slice(0, start);
    const after = existing.slice(endExclusive);
    // Preserve the separator/newline that already followed the block so
    // re-running the compiler is byte-idempotent.
    const sep = after.length === 0 || /^[\r\n]/.test(after) ? "" : "\n";
    return `${before}${bareBlock}${sep}${after}`;
  }

  const normalizedBlock = `${bareBlock}\n`;
  if (existing.trim().length === 0) return normalizedBlock;
  const sep = existing.endsWith("\n\n")
    ? ""
    : existing.endsWith("\n")
      ? "\n"
      : "\n\n";
  return `${existing}${sep}${normalizedBlock}`;
}

export type ManagedWriteOutcome = "created" | "updated" | "unchanged";

/** Idempotently write the managed Prism block into a shared file. */
export function writeManagedContextFile(
  filePath: string,
  block: string,
  options: { markers?: boolean } = {},
): ManagedWriteOutcome {
  const markers = options.markers !== false;
  const desired = markers ? block : block.endsWith("\n") ? block : `${block}\n`;
  const existed = existsSync(filePath);
  let existing = "";
  if (existed) {
    try {
      existing = readFileSync(filePath, "utf8");
    } catch {
      existing = "";
    }
  }
  const next = markers ? upsertManagedBlock(existing, block) : desired;
  if (existed && existing === next) return "unchanged";
  const parent = dirname(filePath);
  if (!existsSync(parent)) mkdirSync(parent, { recursive: true });
  atomicWriteFileSync(filePath, next);
  return existed ? "updated" : "created";
}

/** Format project context as JSON for `prism context --json` / MCP tools. */
export function contextToJson(context: ProjectContextData): Record<string, unknown> {
  return {
    root: context.root,
    rulesPath: context.rulesPath,
    ...(context.rulesError ? { rulesError: context.rulesError } : {}),
    project: {
      name: context.name ?? null,
      description: context.description ?? null,
      stack: context.stack,
      packageManager: context.packageManager ?? null,
      commands: context.commands,
    },
    rules: (context.ruleSet?.rules ?? []).map((rule) => ({
      id: rule.id,
      category: rule.category,
      severity: ruleSeverity(rule),
      instruction: rule.instruction ?? null,
      extensions: rule.extensions ?? null,
      checkType: rule.check?.type ?? null,
    })),
    ruleCount: context.ruleCount,
  };
}
