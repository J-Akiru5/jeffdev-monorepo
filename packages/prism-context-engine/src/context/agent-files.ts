/**
 * Native agent-instruction compiler.
 *
 * Turns Prism's project context and rules into the instruction/rules files
 * modern coding agents load automatically (AGENTS.md, CLAUDE.md, Cursor
 * rules, Copilot instructions, GEMINI.md, Devin/Windsurf rules).
 *
 * Guarantees:
 * - Deterministic: the same context always yields byte-identical output.
 *   No timestamps, no absolute paths, no `cwd` embedded in file content.
 * - Idempotent: a second compile reports "unchanged" for every target and
 *   does not rewrite the file. User content outside the managed Prism block
 *   is preserved.
 * - `compileAgentFiles` outcomes are "created" | "updated" | "unchanged".
 *   With `dryRun: true` the same outcome model is computed against the
 *   current files without writing anything.
 * - `checkAgentFiles` is read-only and reports "missing" | "stale" |
 *   "unchanged", intended for CI drift checks.
 */

import { existsSync, readFileSync } from "fs";
import { join } from "path";
import {
  CONTEXT_BLOCK_END,
  CONTEXT_BLOCK_START,
  renderContextMarkdown,
  wrapContextBlock,
  writeManagedContextFile,
  type ProjectContextData,
} from "../rules/context.js";
import { atomicWriteFileSync } from "../util/atomic-write.js";

export type AgentTarget =
  | "agents"
  | "claude"
  | "cursor"
  | "copilot"
  | "gemini"
  | "devin";

export interface AgentFileResult {
  target: AgentTarget;
  path: string;
  outcome: "created" | "updated" | "unchanged" | "stale" | "missing";
}

/** All supported targets, in canonical result/file order. */
export const AGENT_TARGETS: AgentTarget[] = [
  "agents",
  "claude",
  "cursor",
  "copilot",
  "gemini",
  "devin",
];

export type AgentFileFormat = "managed-markdown" | "frontmatter-markdown";

export interface AgentFileSpec {
  target: AgentTarget;
  /** Path relative to the project root, using POSIX separators. */
  path: string;
  format: AgentFileFormat;
  description: string;
  /** YAML frontmatter prepended to `frontmatter-markdown` files. */
  frontmatter?: string;
}

const CURSOR_FRONTMATTER = [
  "---",
  "description: Prism Context Engine project rules and commands",
  "globs:",
  "alwaysApply: true",
  "---",
].join("\n");

const DEVIN_FRONTMATTER = ["---", "trigger: always_on", "---"].join("\n");

/** Target → relative path / format metadata for doctor and setup reuse. */
export const AGENT_FILE_SPECS: Record<AgentTarget, AgentFileSpec> = {
  agents: {
    target: "agents",
    path: "AGENTS.md",
    format: "managed-markdown",
    description:
      "AGENTS.md — native instructions read by Codex, OpenCode, Cursor, Copilot, and others",
  },
  claude: {
    target: "claude",
    path: "CLAUDE.md",
    format: "managed-markdown",
    description: "CLAUDE.md — Claude Code project instructions",
  },
  cursor: {
    target: "cursor",
    path: ".cursor/rules/prism.mdc",
    format: "frontmatter-markdown",
    description: "Cursor project rule (alwaysApply)",
    frontmatter: CURSOR_FRONTMATTER,
  },
  copilot: {
    target: "copilot",
    path: ".github/copilot-instructions.md",
    format: "managed-markdown",
    description:
      "GitHub Copilot / VS Code repository custom instructions",
  },
  gemini: {
    target: "gemini",
    path: "GEMINI.md",
    format: "managed-markdown",
    description: "Gemini CLI (and Antigravity) project context",
  },
  devin: {
    target: "devin",
    path: ".devin/rules/prism.md",
    format: "frontmatter-markdown",
    description: "Devin Local / Windsurf workspace rule (always_on)",
    frontmatter: DEVIN_FRONTMATTER,
  },
};

/** Ordered spec list (same order as {@link AGENT_TARGETS}). */
export const AGENT_FILE_SPEC_LIST: AgentFileSpec[] = AGENT_TARGETS.map(
  (target) => AGENT_FILE_SPECS[target],
);

function selectTargets(targets: AgentTarget[] | undefined): AgentTarget[] {
  if (!targets) return [...AGENT_TARGETS];
  const requested = new Set<AgentTarget>(targets);
  return AGENT_TARGETS.filter((target) => requested.has(target));
}

function resolveFilePath(cwd: string, spec: AgentFileSpec): string {
  return join(cwd, ...spec.path.split("/"));
}

function readExisting(filePath: string): {
  exists: boolean;
  content: string;
} {
  if (!existsSync(filePath)) return { exists: false, content: "" };
  try {
    return { exists: true, content: readFileSync(filePath, "utf8") };
  } catch {
    // Mirror writeManagedContextFile: an unreadable file is treated as empty
    // (exists -> "updated") so a compile can heal it.
    return { exists: true, content: "" };
  }
}

function containsManagedBlock(content: string): boolean {
  const start = content.indexOf(CONTEXT_BLOCK_START);
  return start !== -1 && content.indexOf(CONTEXT_BLOCK_END, start + 1) !== -1;
}

/**
 * Upsert the managed Prism block without adding a newline after the end
 * marker on every run.
 *
 * `upsertManagedBlock` in `src/rules/context.ts` appends `"\n"` after the end
 * marker on each replacement because the block is normalized with a trailing
 * newline while existing text after the end marker (including the newline
 * that terminated the generated file) is preserved. That makes repeated
 * writes grow the file by one newline per run. Here the replacement block is
 * inserted verbatim, so a canonical file (`block + "\n"`) stays byte-identical.
 * Creation and no-marker append behavior is identical to `upsertManagedBlock`.
 */
function stableManagedContent(existing: string, block: string): string {
  const normalizedBlock = `${block}\n`;
  const start = existing.indexOf(CONTEXT_BLOCK_START);
  const end = existing.indexOf(CONTEXT_BLOCK_END, start + 1);

  if (start !== -1 && end !== -1) {
    const endExclusive = end + CONTEXT_BLOCK_END.length;
    const before = existing.slice(0, start);
    const after = existing.slice(endExclusive);
    return `${before}${block}${after}`;
  }

  if (existing.trim().length === 0) return normalizedBlock;
  const sep = existing.endsWith("\n\n")
    ? ""
    : existing.endsWith("\n")
      ? "\n"
      : "\n\n";
  return `${existing}${sep}${normalizedBlock}`;
}

const FRONTMATTER_RE =
  /^---[ \t]*\r?\n(?:[\s\S]*?\r?\n)?---[ \t]*(?:\r?\n|$)/;

function stripFrontmatterAndLeadingBlankLines(content: string): string {
  const match = FRONTMATTER_RE.exec(content);
  const body = match ? content.slice(match[0].length) : content;
  return body.replace(/^(?:[ \t]*\r?\n)+/, "");
}

function frontmatterContent(
  spec: AgentFileSpec,
  existing: string,
  block: string,
): string {
  const frontmatter = spec.frontmatter;
  if (!frontmatter) {
    throw new Error(`Agent target "${spec.target}" requires frontmatter`);
  }
  const body = stripFrontmatterAndLeadingBlankLines(existing);
  const managed = stableManagedContent(body, block);
  const normalizedBody = `${managed.replace(/(?:\r?\n)+$/, "")}\n`;
  return `${frontmatter.trimEnd()}\n\n${normalizedBody}`;
}

function desiredContent(
  spec: AgentFileSpec,
  existing: string,
  block: string,
): string {
  if (spec.format === "frontmatter-markdown") {
    return frontmatterContent(spec, existing, block);
  }
  return stableManagedContent(existing, block);
}

function compileManagedTarget(
  filePath: string,
  block: string,
  dryRun: boolean,
): "created" | "updated" | "unchanged" {
  const current = readExisting(filePath);
  const desired = stableManagedContent(current.content, block);
  const outcome: "created" | "updated" | "unchanged" = !current.exists
    ? "created"
    : current.content === desired
      ? "unchanged"
      : "updated";
  if (dryRun || outcome === "unchanged") return outcome;

  // Fresh files and files without an existing managed block use the shared
  // helper's creation/append path, which matches `desired` byte-for-byte.
  if (!current.exists || !containsManagedBlock(current.content)) {
    return writeManagedContextFile(filePath, block);
  }

  // Existing managed block: replace it verbatim via an atomic write (see
  // `stableManagedContent` for why writeManagedContextFile is bypassed here).
  atomicWriteFileSync(filePath, desired);
  return outcome;
}

function compileFrontmatterTarget(
  filePath: string,
  spec: AgentFileSpec,
  block: string,
  dryRun: boolean,
): "created" | "updated" | "unchanged" {
  const current = readExisting(filePath);
  const desired = frontmatterContent(spec, current.content, block);
  const outcome: "created" | "updated" | "unchanged" = !current.exists
    ? "created"
    : current.content === desired
      ? "unchanged"
      : "updated";
  if (!dryRun && outcome !== "unchanged") {
    atomicWriteFileSync(filePath, desired);
  }
  return outcome;
}

export interface CompileAgentFilesOptions {
  /** Subset of targets to compile. Defaults to all {@link AGENT_TARGETS}. */
  targets?: AgentTarget[];
  /**
   * When true, compute outcomes against the current files without writing.
   * Uses the same "created" | "updated" | "unchanged" model as a real
   * compile so callers can preview exactly what would change.
   */
  dryRun?: boolean;
}

/**
 * Compile the context into each selected agent target file.
 *
 * Returns one result per selected target, in canonical {@link AGENT_TARGETS}
 * order. `result.path` is the absolute path (`cwd` joined with the spec's
 * relative path). Duplicate entries in `targets` are collapsed; unknown
 * values are ignored.
 */
export function compileAgentFiles(
  cwd: string,
  context: ProjectContextData,
  options: CompileAgentFilesOptions = {},
): AgentFileResult[] {
  const block = wrapContextBlock(renderContextMarkdown(context));
  const dryRun = options.dryRun === true;
  const results: AgentFileResult[] = [];

  for (const target of selectTargets(options.targets)) {
    const spec = AGENT_FILE_SPECS[target];
    const filePath = resolveFilePath(cwd, spec);
    const outcome =
      spec.format === "frontmatter-markdown"
        ? compileFrontmatterTarget(filePath, spec, block, dryRun)
        : compileManagedTarget(filePath, block, dryRun);
    results.push({ target, path: filePath, outcome });
  }

  return results;
}

export interface CheckAgentFilesOptions {
  /** Subset of targets to check. Defaults to all {@link AGENT_TARGETS}. */
  targets?: AgentTarget[];
}

/**
 * Read-only drift check for CI.
 *
 * Returns "missing" when the target file does not exist, "stale" when its
 * content differs from what `compileAgentFiles` would produce now, and
 * "unchanged" when it is current. Never writes to disk.
 */
export function checkAgentFiles(
  cwd: string,
  context: ProjectContextData,
  options: CheckAgentFilesOptions = {},
): AgentFileResult[] {
  const block = wrapContextBlock(renderContextMarkdown(context));
  const results: AgentFileResult[] = [];

  for (const target of selectTargets(options.targets)) {
    const spec = AGENT_FILE_SPECS[target];
    const filePath = resolveFilePath(cwd, spec);
    const current = readExisting(filePath);
    if (!current.exists) {
      results.push({ target, path: filePath, outcome: "missing" });
      continue;
    }
    const desired = desiredContent(spec, current.content, block);
    results.push({
      target,
      path: filePath,
      outcome: current.content === desired ? "unchanged" : "stale",
    });
  }

  return results;
}
