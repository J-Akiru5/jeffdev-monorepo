/**
 * check command — the Pass
 *
 * Local enforcement of .prism/rules.json against files an agent writes.
 *
 *   prism check <files...>   lint mode — prints findings, exit 1 on blocks
 *   prism check --hook       agent hook mode — reads a Claude Code (or
 *                            Cursor/Antigravity/Codex) hook event JSON from
 *                            stdin and dispatches on the event name:
 *                              PreToolUse  — reconstruct the PROPOSED content
 *                                            (Write content / Edit old→new /
 *                                            MultiEdit edits in order /
 *                                            apply_patch patch hunks), check
 *                                            it, and exit 2 to halt the write
 *                                            before it lands on disk
 *                              PostToolUse — re-check the file read from disk
 *                                            (safety net; cannot undo a write)
 *                              Stop        — check session-changed files (from
 *                                            transcript_path, with a source-dir
 *                                            fallback) and exit 2 to refuse
 *                                            session end while blocks remain
 *
 * Hook mode fails open: missing/malformed rules, unreadable files, engine
 * errors and kill switch (PRISM_DISABLE=1) all exit 0 without blocking.
 * Anything unexpected during PreToolUse extraction (unknown tool shape,
 * old_string not found, unreadable base file) also exits 0 — never guess.
 *
 * Every invocation appends one line to .prism/activity.log (observability
 * only; a logging failure never changes the exit behavior).
 *
 * Semantic layer (opt-in, PRISM_GEMINI_CHECK=1 + key): when the deterministic
 * regex engine finds no blocking violations, a Gemini call (default
 * gemini-3.6-flash, 12s hard cap, tunable via PRISM_GEMINI_TIMEOUT_MS) checks
 * the same content for intent-level violations regex cannot see. It is
 * strictly additive and itself fails open — any error/timeout falls back to
 * the deterministic result alone. The Stop gate is deterministic-only: one
 * model call per changed file could exceed the hook timeout.
 */

import chalk from "chalk";
import { existsSync, readFileSync, readdirSync, statSync } from "fs";
import { dirname, extname, join, resolve } from "path";
import { findRulesPath, loadRuleSet } from "../rules/parse.js";
import {
  applicableExtensions,
  checkContent,
  isFileApplicable,
} from "../rules/engine.js";
import {
  formatHookClaudeCode,
  formatHookForAgent,
  formatPretty,
  normalizeHookFormat,
  type HookFormat,
} from "../rules/format.js";
import type { Finding, RuleSet } from "../rules/types.js";
import {
  runSemanticCheck,
  semanticEnabled,
  type SemanticSkipReason,
} from "../rules/semantic.js";
import {
  appendActivity,
  formatActivityLine,
  resolveActivityLogPath,
  type ActivityEvent,
} from "../rules/activity.js";
import { changedFilesFromTranscript } from "../rules/transcript.js";

const MAX_STDIN_BYTES = 1024 * 1024;
const HOOK_TOOL_PATTERN = /write|edit|patch|create|replace|notebook/i;
const SINGLE_FILE_EDIT_TOOLS = new Set([
  "write",
  "edit",
  "multiedit",
  "notebookedit",
  "writefile",
  "editfile",
  "createfile",
  "strreplaceeditor",
]);
/** Tools that never propose file content. Everything else is attempted
 *  defensively for PreToolUse (extraction failures simply exit 0). */
const READ_ONLY_TOOL_PATTERN =
  /^(?:read|view|bash|shell|grep|rg|ripgrep|glob|list|ls|find|webfetch|websearch|notebookread|todo|task)/i;
/** Safety bound for the Stop fallback source-dir walk. */
const STOP_SCAN_FILE_CAP = 500;

const PATH_KEYS = [
  "file_path",
  "filePath",
  "path",
  "target_file",
  "targetFile",
  "file",
] as const;
/** Path keys Antigravity's file-edit tools may use inside toolCall.args.
 *  The docs' own payload examples use PascalCase keys (e.g. DirectoryPath
 *  for list_dir), so both casings are accepted defensively. */
const TOOL_CALL_PATH_KEYS = [
  "filePath",
  "FilePath",
  "file_path",
  "path",
  "file",
] as const;
const CONTENT_KEYS = [
  "content",
  "contents",
  "text",
  "file_text",
  "new_content",
] as const;
const OLD_STRING_KEYS = [
  "old_string",
  "oldString",
  "old_str",
  "oldText",
  "old_text",
  "search",
] as const;
const NEW_STRING_KEYS = [
  "new_string",
  "newString",
  "new_str",
  "newText",
  "new_text",
  "replace",
] as const;
const REPLACE_ALL_KEYS = ["replace_all", "replaceAll"] as const;
const PATCH_TEXT_KEYS = ["command", "patch", "input", "text"] as const;
const INPUT_SIGNAL_KEYS: readonly string[] = [
  ...PATH_KEYS,
  ...CONTENT_KEYS,
  ...OLD_STRING_KEYS,
  ...NEW_STRING_KEYS,
  ...REPLACE_ALL_KEYS,
  "edits",
  "command",
  "patch",
  "input",
];

interface CheckOptions {
  rules?: string;
  hook?: boolean;
  format?: string;
  json?: boolean;
}

export interface HookToolInput {
  file_path?: unknown;
  filePath?: unknown;
  path?: unknown;
  target_file?: unknown;
  targetFile?: unknown;
  file?: unknown;
  content?: unknown;
  contents?: unknown;
  text?: unknown;
  file_text?: unknown;
  new_content?: unknown;
  old_string?: unknown;
  oldString?: unknown;
  old_str?: unknown;
  oldText?: unknown;
  old_text?: unknown;
  search?: unknown;
  new_string?: unknown;
  newString?: unknown;
  new_str?: unknown;
  newText?: unknown;
  new_text?: unknown;
  replace?: unknown;
  replace_all?: unknown;
  replaceAll?: unknown;
  edits?: unknown;
  command?: unknown;
  patch?: unknown;
  input?: unknown;
}

/**
 * Hook event payloads differ per agent. Claude Code nests the path under
 * tool_input; Cursor sends file_path at the top level (its hooks.json
 * auto-mapping of .claude settings also emits Cursor's shape); Antigravity
 * 2.0 nests it under toolCall.args (camelCase keys); Codex sends apply_patch
 * with the patch text in tool_input.command (or tool_input itself as a
 * string). Accepting the superset keeps the Claude Code contract
 * byte-identical while making one formatter serve every agent.
 */
export interface HookEvent {
  tool_name?: unknown;
  hook_event_name?: unknown;
  hookEventName?: unknown;
  tool_input?: HookToolInput | string;
  file_path?: unknown;
  filePath?: unknown;
  path?: unknown;
  target_file?: unknown;
  targetFile?: unknown;
  file?: unknown;
  content?: unknown;
  contents?: unknown;
  text?: unknown;
  file_text?: unknown;
  new_content?: unknown;
  old_string?: unknown;
  oldString?: unknown;
  old_str?: unknown;
  oldText?: unknown;
  old_text?: unknown;
  search?: unknown;
  new_string?: unknown;
  newString?: unknown;
  new_str?: unknown;
  newText?: unknown;
  new_text?: unknown;
  replace?: unknown;
  replace_all?: unknown;
  replaceAll?: unknown;
  edits?: unknown;
  command?: unknown;
  patch?: unknown;
  input?: unknown;
  cwd?: unknown;
  workspace_roots?: unknown;
  project_dir?: unknown;
  projectDir?: unknown;
  root?: unknown;
  transcript_path?: unknown;
  stop_hook_active?: unknown;
  toolCall?: { name?: unknown; args?: Record<string, unknown> };
}

function objectRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function firstNonEmptyString(
  value: unknown,
  keys: readonly string[],
): string | null {
  const record = objectRecord(value);
  if (!record) return null;
  for (const key of keys) {
    const field = record[key];
    if (typeof field === "string" && field.length > 0) return field;
  }
  return null;
}

export function extractFilePath(event: HookEvent): string | null {
  // Precedence: nested tool_input, then top-level aliases, then toolCall.args.
  return (
    firstNonEmptyString(event.tool_input, PATH_KEYS) ??
    firstNonEmptyString(event, PATH_KEYS) ??
    firstNonEmptyString(event.toolCall?.args, TOOL_CALL_PATH_KEYS)
  );
}

function extractToolName(event: HookEvent): string | null {
  if (typeof event.tool_name === "string" && event.tool_name.length > 0)
    return event.tool_name;
  if (
    typeof event.toolCall?.name === "string" &&
    event.toolCall.name.length > 0
  )
    return event.toolCall.name;
  return null;
}

export function extractHookEventName(event: HookEvent): string | null {
  if (typeof event.hook_event_name === "string") return event.hook_event_name;
  if (typeof event.hookEventName === "string") return event.hookEventName;
  return null;
}

/**
 * Working directory for an event. Minimal agent payloads differ: Claude
 * nests `cwd`, some send `workspace_roots` (first string wins), others use
 * project-dir / root keys.
 */
export function extractCwd(event: HookEvent): string | null {
  if (typeof event.cwd === "string" && event.cwd.length > 0) return event.cwd;
  const roots = event.workspace_roots;
  if (Array.isArray(roots)) {
    for (const root of roots) {
      if (typeof root === "string" && root.length > 0) return root;
    }
  } else if (typeof roots === "string" && roots.length > 0) {
    return roots;
  }
  for (const value of [event.project_dir, event.projectDir, event.root]) {
    if (typeof value === "string" && value.length > 0) return value;
  }
  return null;
}

export type HookMode = "pre" | "post" | "stop";

/** Claude Code sends snake_case `hook_event_name`; Antigravity's shape is
 *  camelCase. Legacy payloads (and Cursor's afterFileEdit mapping) had no
 *  event name at all and behaved as post-write checks — keep that default. */
export function resolveHookMode(event: HookEvent): HookMode {
  const name = extractHookEventName(event);
  if (!name) return "post";
  const lower = name.toLowerCase();
  if (lower.includes("stop")) return "stop";
  if (lower.includes("pre")) return "pre";
  return "post";
}

/** The Stop loop guard: once a Stop hook has already blocked in this stop
 *  cycle, Claude Code sets stop_hook_active. Never block again on that flag
 *  or the session can never end. */
export function shouldBlockStop(event: HookEvent): boolean {
  return event.stop_hook_active !== true;
}

export type ProposedExtraction =
  | { ok: true; content: string }
  | { ok: false; reason: string };

export interface ProposedEdit {
  filePath: string;
  content: string;
  /** Present only for apply_patch Delete File entries (nothing to lint). */
  deleted?: boolean;
}

export type ProposedEditsExtraction =
  | { ok: true; edits: ProposedEdit[] }
  | { ok: false; reason: string };

interface StringField {
  found: boolean;
  value: string;
}

function inputSources(event: HookEvent): Record<string, unknown>[] {
  const sources: Record<string, unknown>[] = [];
  const toolInput = objectRecord(event.tool_input);
  if (toolInput) sources.push(toolInput);
  const args = objectRecord(event.toolCall?.args);
  if (args) sources.push(args);
  sources.push(event as unknown as Record<string, unknown>);
  return sources;
}

function findFirstString(
  sources: Record<string, unknown>[],
  keys: readonly string[],
): StringField {
  for (const source of sources) {
    for (const key of keys) {
      const value = source[key];
      if (typeof value === "string") return { found: true, value };
    }
  }
  return { found: false, value: "" };
}

function findFirstArray(
  sources: Record<string, unknown>[],
  keys: readonly string[],
): unknown[] | null {
  for (const source of sources) {
    for (const key of keys) {
      const value = source[key];
      if (Array.isArray(value)) return value;
    }
  }
  return null;
}

function findFirstBoolean(
  sources: Record<string, unknown>[],
  keys: readonly string[],
): boolean {
  for (const source of sources) {
    for (const key of keys) {
      const value = source[key];
      if (typeof value === "boolean") return value;
    }
  }
  return false;
}

function hasRecognizedTopLevelInput(event: HookEvent): boolean {
  const top = event as unknown as Record<string, unknown>;
  for (const key of INPUT_SIGNAL_KEYS) {
    const value = top[key];
    if (typeof value === "string" || Array.isArray(value)) return true;
    if (
      typeof value === "boolean" &&
      (key === "replace_all" || key === "replaceAll")
    )
      return true;
  }
  return false;
}

function hasAnyInput(event: HookEvent): boolean {
  if (event.tool_input !== undefined && event.tool_input !== null) return true;
  if (objectRecord(event.toolCall?.args)) return true;
  return hasRecognizedTopLevelInput(event);
}

function resolveForFs(filePath: string, cwd: string | null): string {
  return cwd ? resolve(cwd, filePath) : resolve(filePath);
}

/**
 * Reconstruct the content a PreToolUse event is about to write:
 *  - Write      → content (or aliases) without reading the target file
 *  - Edit       → read current contents, apply old→new (alias fields)
 *  - MultiEdit  → read current contents, apply edits[] in order
 *  - apply_patch → parse patch text (single or multi-file)
 * Every ambiguous or unreadable case returns a reason instead of guessing;
 * the caller logs it and fails open (exit 0).
 */
export function extractProposedContent(
  event: HookEvent,
  readFile: (path: string) => string = (path) => readFileSync(path, "utf8"),
): ProposedExtraction {
  if (isPatchEvent(event)) {
    const patch = extractPatchEdits(event, readFile);
    if (!patch.ok) return patch;
    if (patch.edits.length === 0) {
      return { ok: false, reason: "no-proposed-content" };
    }
    const target = extractFilePath(event);
    const match = target
      ? patch.edits.find(
          (edit) =>
            edit.filePath === target ||
            edit.filePath.replace(/\\/g, "/") === target.replace(/\\/g, "/"),
        )
      : undefined;
    return { ok: true, content: (match ?? patch.edits[0]!).content };
  }
  return extractSingleProposedContent(event, readFile);
}

/**
 * Reconstruct every file edit a PreToolUse event proposes. For apply_patch
 * this can be multiple files; for single-file shapes it wraps the same
 * extraction as extractProposedContent.
 */
export function extractProposedEdits(
  event: HookEvent,
  readFile: (path: string) => string = (path) => readFileSync(path, "utf8"),
): ProposedEditsExtraction {
  if (isPatchEvent(event)) return extractPatchEdits(event, readFile);
  const extraction = extractSingleProposedContent(event, readFile);
  if (!extraction.ok) return extraction;
  const filePath = extractFilePath(event);
  if (!filePath) return { ok: false, reason: "missing-file-path" };
  return { ok: true, edits: [{ filePath, content: extraction.content }] };
}

function extractSingleProposedContent(
  event: HookEvent,
  readFile: (path: string) => string,
): ProposedExtraction {
  if (!hasAnyInput(event)) {
    return { ok: false, reason: "missing-tool-input" };
  }
  const filePath = extractFilePath(event);
  if (!filePath) return { ok: false, reason: "missing-file-path" };

  const sources = inputSources(event);
  const cwd = extractCwd(event);
  // Preserve the original path for callers/tests when no cwd is present;
  // resolve relative to the event cwd when the agent supplies one.
  const readPath = cwd ? resolve(cwd, filePath) : filePath;

  // Write: proposed content is in the payload — never read the target.
  const contentField = findFirstString(sources, CONTENT_KEYS);
  if (contentField.found) {
    return { ok: true, content: contentField.value };
  }

  // MultiEdit: edits[] applied in order against the current file contents.
  const edits = findFirstArray(sources, ["edits"]);
  if (edits) {
    let content: string;
    try {
      content = readFile(readPath);
    } catch {
      return { ok: false, reason: "file-unreadable" };
    }
    for (const rawEdit of edits) {
      const applied = applyEdit(content, rawEdit);
      if (!applied.ok) return applied;
      content = applied.content;
    }
    return { ok: true, content };
  }

  // Edit: single old → new against the current contents.
  const oldField = findFirstString(sources, OLD_STRING_KEYS);
  const newField = findFirstString(sources, NEW_STRING_KEYS);
  if (oldField.found || newField.found) {
    let content: string;
    try {
      content = readFile(readPath);
    } catch {
      return { ok: false, reason: "file-unreadable" };
    }
    return applyEditFields(
      content,
      oldField,
      newField,
      findFirstBoolean(sources, REPLACE_ALL_KEYS),
    );
  }

  return { ok: false, reason: "no-proposed-content" };
}

function applyEdit(content: string, rawEdit: unknown): ProposedExtraction {
  const edit = objectRecord(rawEdit);
  if (!edit) {
    return { ok: false, reason: "malformed-edit" };
  }
  const oldField = findFirstString([edit], OLD_STRING_KEYS);
  const newField = findFirstString([edit], NEW_STRING_KEYS);
  if (!oldField.found || !newField.found) {
    return { ok: false, reason: "malformed-edit" };
  }
  return applyEditFields(
    content,
    oldField,
    newField,
    findFirstBoolean([edit], REPLACE_ALL_KEYS),
  );
}

function applyEditFields(
  content: string,
  oldField: StringField,
  newField: StringField,
  replaceAll: boolean,
): ProposedExtraction {
  if (!oldField.found || !newField.found) {
    return { ok: false, reason: "malformed-edit" };
  }
  const oldString = oldField.value;
  const newString = newField.value;
  if (oldString === "") return { ok: false, reason: "empty-old-string" };
  const index = content.indexOf(oldString);
  if (index === -1) return { ok: false, reason: "old-string-not-found" };
  if (replaceAll) {
    return {
      ok: true,
      content: content.split(oldString).join(newString),
    };
  }
  return {
    ok: true,
    content:
      content.slice(0, index) +
      newString +
      content.slice(index + oldString.length),
  };
}

// ---------------------------------------------------------------------------
// Codex apply_patch / unified diff support
// ---------------------------------------------------------------------------

type PatchAction = "add" | "update" | "delete";

interface PatchHunk {
  oldLines: string[];
  newLines: string[];
  anchor?: string;
  /** 1-based starting line from a unified diff @@ header (optional). */
  oldStart?: number;
}

type ParsedFilePatch =
  | { action: "add"; filePath: string; content: string }
  | { action: "delete"; filePath: string }
  | { action: "update"; filePath: string; hunks: PatchHunk[] };

function normalizeToolName(name: string): string {
  return name.trim().toLowerCase().replace(/[_-]/g, "");
}

function isPatchToolName(name: string | null): boolean {
  if (!name) return false;
  const normalized = normalizeToolName(name);
  return normalized === "applypatch" || normalized === "patch";
}

function extractPatchText(event: HookEvent): string | null {
  if (typeof event.tool_input === "string") {
    return event.tool_input.length > 0 ? event.tool_input : null;
  }
  const sources: Record<string, unknown>[] = [];
  const input = objectRecord(event.tool_input);
  if (input) sources.push(input);
  const args = objectRecord(event.toolCall?.args);
  if (args) sources.push(args);
  sources.push(event as unknown as Record<string, unknown>);
  for (const source of sources) {
    for (const key of PATCH_TEXT_KEYS) {
      const value = source[key];
      if (typeof value === "string" && value.length > 0) return value;
    }
  }
  return null;
}

function looksLikeUnifiedDiff(text: string): boolean {
  return (
    /(^|\n)@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/.test(text) &&
    /(^|\n)(--- |\+\+\+ )/.test(text)
  );
}

function looksLikeCodexPatch(text: string): boolean {
  return /\*\*\* (?:Begin Patch|Add File:|Update File:|Delete File:)/.test(
    text,
  );
}

function looksLikePatchText(text: string): boolean {
  return looksLikeCodexPatch(text) || looksLikeUnifiedDiff(text);
}

function isPatchEvent(event: HookEvent): boolean {
  const toolName = extractToolName(event);
  if (isPatchToolName(toolName)) return true;
  if (
    toolName &&
    SINGLE_FILE_EDIT_TOOLS.has(normalizeToolName(toolName))
  ) {
    return false;
  }
  const text = extractPatchText(event);
  return text !== null && looksLikePatchText(text);
}

function extractPatchEdits(
  event: HookEvent,
  readFile: (path: string) => string,
): ProposedEditsExtraction {
  const patchText = extractPatchText(event);
  if (!patchText) return { ok: false, reason: "missing-patch" };
  const parsed = parsePatchText(patchText);
  if (!parsed.ok) return parsed;
  if (parsed.files.length === 0) {
    return { ok: false, reason: "no-proposed-content" };
  }

  const cwd = extractCwd(event);
  const pending = new Map<string, string>();
  const edits: ProposedEdit[] = [];
  let firstError: string | null = null;
  const pathKey = (p: string) => p.replace(/\\/g, "/");

  for (const file of parsed.files) {
    if (file.action === "add") {
      edits.push({ filePath: file.filePath, content: file.content });
      pending.set(pathKey(file.filePath), file.content);
      continue;
    }
    if (file.action === "delete") {
      edits.push({ filePath: file.filePath, content: "", deleted: true });
      pending.delete(pathKey(file.filePath));
      continue;
    }
    const key = pathKey(file.filePath);
    let content: string;
    if (pending.has(key)) {
      content = pending.get(key)!;
    } else {
      const readPath = cwd ? resolve(cwd, file.filePath) : file.filePath;
      try {
        content = readFile(readPath);
      } catch {
        // Isolate failures per file: one unreadable file must not disable
        // checking the other files in the same patch.
        if (!firstError) firstError = "file-unreadable";
        continue;
      }
    }
    let fileFailed = false;
    for (const hunk of file.hunks) {
      const applied = applyPatchHunk(content, hunk);
      if (!applied.ok) {
        if (!firstError) firstError = applied.reason;
        fileFailed = true;
        break;
      }
      content = applied.content;
    }
    if (fileFailed) continue;
    pending.set(key, content);
    edits.push({ filePath: file.filePath, content });
  }
  if (edits.length === 0 && firstError) {
    return { ok: false, reason: firstError };
  }
  return { ok: true, edits };
}

function applyPatchHunk(
  content: string,
  hunk: PatchHunk,
): ProposedExtraction {
  const normalized = content.replace(/\r\n/g, "\n");
  const hadTrailingNewline = normalized.endsWith("\n");
  const body = hadTrailingNewline ? normalized.slice(0, -1) : normalized;
  const lines = body.length === 0 ? [] : body.split("\n");

  const finish = (nextLines: string[]): ProposedExtraction => {
    if (nextLines.length === 0) return { ok: true, content: "" };
    return {
      ok: true,
      content:
        nextLines.join("\n") + (hadTrailingNewline ? "\n" : ""),
    };
  };

  // Pure insertion hunk (no old lines): use unified-diff line numbers or an
  // anchor line; with neither, append at end of file.
  if (hunk.oldLines.length === 0) {
    if (hunk.newLines.length === 0) return { ok: true, content: normalized };
    let insertIndex = lines.length;
    if (hunk.oldStart !== undefined) {
      insertIndex = Math.min(Math.max(hunk.oldStart, 0), lines.length);
    } else if (hunk.anchor) {
      const anchorIndex = lines.findIndex((line) =>
        line.includes(hunk.anchor!),
      );
      insertIndex = anchorIndex >= 0 ? anchorIndex + 1 : lines.length;
    }
    const next = [...lines];
    next.splice(insertIndex, 0, ...hunk.newLines);
    return finish(next);
  }

  const oldLines = hunk.oldLines;
  let searchStart = 0;
  if (hunk.anchor) {
    const anchorIndex = lines.findIndex((line) =>
      line.includes(hunk.anchor!),
    );
    if (anchorIndex >= 0) searchStart = anchorIndex;
  }

  const findLineMatch = (start: number): number => {
    const limit = lines.length - oldLines.length;
    for (let i = start; i <= limit; i++) {
      let matches = true;
      for (let j = 0; j < oldLines.length; j++) {
        if (lines[i + j] !== oldLines[j]) {
          matches = false;
          break;
        }
      }
      if (matches) return i;
    }
    return -1;
  };

  let index = findLineMatch(searchStart);
  if (index === -1 && searchStart > 0) index = findLineMatch(0);
  if (index === -1 && hunk.oldStart !== undefined) {
    const hinted = Math.max(hunk.oldStart - 1, 0);
    index = findLineMatch(hinted);
  }

  if (index !== -1) {
    const next = [...lines];
    next.splice(index, oldLines.length, ...hunk.newLines);
    return finish(next);
  }

  // Fallback for partial-line old text (not a line-complete hunk).
  const oldText = oldLines.join("\n");
  const newText = hunk.newLines.join("\n");
  if (oldText.length > 0 && normalized.includes(oldText)) {
    return { ok: true, content: normalized.replace(oldText, newText) };
  }
  return { ok: false, reason: "old-string-not-found" };
}

function isCodexSectionBoundary(line: string): boolean {
  const trimmed = line.trim();
  return (
    trimmed === "*** End Patch" ||
    line.startsWith("*** Add File:") ||
    line.startsWith("*** Update File:") ||
    line.startsWith("*** Delete File:")
  );
}

function parseCodexPatch(
  text: string,
): { ok: true; files: ParsedFilePatch[] } | { ok: false; reason: string } {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const beginIndex = lines.findIndex(
    (line) => line.trim() === "*** Begin Patch",
  );
  if (beginIndex === -1) return { ok: false, reason: "malformed-patch" };

  const files: ParsedFilePatch[] = [];
  let endFound = false;
  let i = beginIndex + 1;
  while (i < lines.length) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (trimmed === "") {
      i++;
      continue;
    }
    if (trimmed === "*** End Patch") {
      endFound = true;
      i++;
      break;
    }
    if (line.startsWith("*** Add File:")) {
      const filePath = line.slice("*** Add File:".length).trim();
      if (!filePath) return { ok: false, reason: "missing-file-path" };
      i++;
      const section: string[] = [];
      while (i < lines.length && !isCodexSectionBoundary(lines[i]!)) {
        section.push(lines[i]!);
        i++;
      }
      const contentLines: string[] = [];
      for (const raw of trimTrailingBlankLines(section)) {
        if (raw.trim() === "*** End of File") continue;
        if (raw.startsWith("+")) {
          contentLines.push(raw.slice(1));
        } else if (raw === "") {
          contentLines.push("");
        } else {
          return { ok: false, reason: "malformed-patch" };
        }
      }
      const content =
        contentLines.length > 0 ? `${contentLines.join("\n")}\n` : "";
      files.push({ action: "add", filePath, content });
      continue;
    }
    if (line.startsWith("*** Update File:")) {
      const filePath = line.slice("*** Update File:".length).trim();
      if (!filePath) return { ok: false, reason: "missing-file-path" };
      i++;
      const section: string[] = [];
      while (i < lines.length && !isCodexSectionBoundary(lines[i]!)) {
        section.push(lines[i]!);
        i++;
      }
      const hunksResult = parseCodexUpdateHunks(trimTrailingBlankLines(section));
      if (!hunksResult.ok) return hunksResult;
      if (hunksResult.hunks.length === 0) {
        return { ok: false, reason: "malformed-patch" };
      }
      files.push({ action: "update", filePath, hunks: hunksResult.hunks });
      continue;
    }
    if (line.startsWith("*** Delete File:")) {
      const filePath = line.slice("*** Delete File:".length).trim();
      if (!filePath) return { ok: false, reason: "missing-file-path" };
      i++;
      while (i < lines.length && !isCodexSectionBoundary(lines[i]!)) {
        const cur = lines[i]!.trim();
        if (cur !== "" && cur !== "*** End of File") {
          return { ok: false, reason: "malformed-patch" };
        }
        i++;
      }
      files.push({ action: "delete", filePath });
      continue;
    }
    if (line.startsWith("*** End of File")) {
      i++;
      continue;
    }
    return { ok: false, reason: "malformed-patch" };
  }

  if (!endFound) return { ok: false, reason: "malformed-patch" };
  return { ok: true, files };
}

function trimTrailingBlankLines(lines: string[]): string[] {
  let end = lines.length;
  while (end > 0 && lines[end - 1] === "") end--;
  return lines.slice(0, end);
}

function parseCodexUpdateHunks(
  lines: string[],
): { ok: true; hunks: PatchHunk[] } | { ok: false; reason: string } {
  const hunks: PatchHunk[] = [];
  let current: PatchHunk | null = null;
  const flush = () => {
    if (
      current &&
      (current.oldLines.length > 0 || current.newLines.length > 0)
    ) {
      hunks.push(current);
    }
    current = null;
  };

  for (const line of lines) {
    if (line.trim() === "*** End of File") continue;
    if (line.startsWith("*** Move to:")) continue;
    if (line.startsWith("@@")) {
      flush();
      const anchor = line.slice(2).trim();
      current = {
        oldLines: [],
        newLines: [],
        ...(anchor ? { anchor } : {}),
      };
      continue;
    }
    if (!current) {
      if (
        line.startsWith(" ") ||
        line.startsWith("-") ||
        line.startsWith("+") ||
        line === ""
      ) {
        current = { oldLines: [], newLines: [] };
      } else {
        return { ok: false, reason: "malformed-patch" };
      }
    }
    const hunk = current!;
    if (line.startsWith(" ")) {
      const body = line.slice(1);
      hunk.oldLines.push(body);
      hunk.newLines.push(body);
    } else if (line.startsWith("-")) {
      hunk.oldLines.push(line.slice(1));
    } else if (line.startsWith("+")) {
      hunk.newLines.push(line.slice(1));
    } else if (line === "") {
      hunk.oldLines.push("");
      hunk.newLines.push("");
    } else {
      return { ok: false, reason: "malformed-patch" };
    }
  }
  flush();
  return { ok: true, hunks };
}

function stripDiffHeaderPath(raw: string): string {
  let value = raw.split("\t")[0]!.trim();
  const spaceTimestamp = value.search(/\s+\d{4}-\d{2}-\d{2}T/);
  if (spaceTimestamp >= 0) value = value.slice(0, spaceTimestamp).trim();
  if (value === "/dev/null") return value;
  if (value.startsWith("a/") || value.startsWith("b/")) {
    value = value.slice(2);
  }
  return value;
}

function parseUnifiedDiff(
  text: string,
): { ok: true; files: ParsedFilePatch[] } | { ok: false; reason: string } {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const files: ParsedFilePatch[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.startsWith("--- ")) {
      i++;
      continue;
    }
    const oldHeader = stripDiffHeaderPath(line.slice(4));
    i++;
    if (i >= lines.length || !lines[i]!.startsWith("+++ ")) {
      return { ok: false, reason: "malformed-patch" };
    }
    const newHeader = stripDiffHeaderPath(lines[i]!.slice(4));
    i++;
    const isNew = oldHeader === "/dev/null";
    const isDelete = newHeader === "/dev/null";
    const filePath = isNew ? newHeader : oldHeader;
    if (!filePath || filePath === "/dev/null") {
      return { ok: false, reason: "missing-file-path" };
    }

    const hunks: PatchHunk[] = [];
    const addedLines: string[] = [];
    let current: PatchHunk | null = null;
    while (i < lines.length) {
      const cur = lines[i]!;
      if (
        cur.startsWith("--- ") &&
        i + 1 < lines.length &&
        lines[i + 1]!.startsWith("+++ ")
      ) {
        break;
      }
      if (cur.startsWith("@@")) {
        if (current) hunks.push(current);
        current = { oldLines: [], newLines: [] };
        const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(cur);
        if (header) {
          current.oldStart = parseInt(header[1]!, 10);
        }
        i++;
        continue;
      }
      if (cur.startsWith("\\ No newline")) {
        i++;
        continue;
      }
      if (cur.startsWith(" ")) {
        const body = cur.slice(1);
        current?.oldLines.push(body);
        current?.newLines.push(body);
        i++;
        continue;
      }
      if (cur === "") {
        current?.oldLines.push("");
        current?.newLines.push("");
        i++;
        continue;
      }
      if (cur.startsWith("-")) {
        current?.oldLines.push(cur.slice(1));
        i++;
        continue;
      }
      if (cur.startsWith("+")) {
        const body = cur.slice(1);
        current?.newLines.push(body);
        addedLines.push(body);
        i++;
        continue;
      }
      break;
    }
    if (current) hunks.push(current);

    if (isNew) {
      const content =
        addedLines.length > 0 ? `${addedLines.join("\n")}\n` : "";
      files.push({ action: "add", filePath, content });
    } else if (isDelete) {
      files.push({ action: "delete", filePath });
    } else {
      if (hunks.length === 0) {
        return { ok: false, reason: "malformed-patch" };
      }
      files.push({ action: "update", filePath, hunks });
    }
  }
  if (files.length === 0) return { ok: false, reason: "malformed-patch" };
  return { ok: true, files };
}

function parsePatchText(
  text: string,
): { ok: true; files: ParsedFilePatch[] } | { ok: false; reason: string } {
  if (/\*\*\* Begin Patch/.test(text)) return parseCodexPatch(text);
  if (looksLikeUnifiedDiff(text)) return parseUnifiedDiff(text);
  return { ok: false, reason: "malformed-patch" };
}

interface PatchTarget {
  action: PatchAction;
  filePath: string;
}

/** Lightweight path scan for PostToolUse, where the patch has already been
 *  applied and hunks can no longer be validated against the old contents. */
function listPatchTargets(event: HookEvent): PatchTarget[] {
  const text = extractPatchText(event);
  if (!text) return [];
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const out: PatchTarget[] = [];
  for (const line of lines) {
    if (line.startsWith("*** Add File:")) {
      const filePath = line.slice("*** Add File:".length).trim();
      if (filePath) out.push({ action: "add", filePath });
    } else if (line.startsWith("*** Update File:")) {
      const filePath = line.slice("*** Update File:".length).trim();
      if (filePath) out.push({ action: "update", filePath });
    } else if (line.startsWith("*** Delete File:")) {
      const filePath = line.slice("*** Delete File:".length).trim();
      if (filePath) out.push({ action: "delete", filePath });
    }
  }
  if (out.length > 0) return out;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (
      line.startsWith("--- ") &&
      i + 1 < lines.length &&
      lines[i + 1]!.startsWith("+++ ")
    ) {
      const oldPath = stripDiffHeaderPath(line.slice(4));
      const newPath = stripDiffHeaderPath(lines[i + 1]!.slice(4));
      i++;
      if (oldPath === "/dev/null" && newPath && newPath !== "/dev/null") {
        out.push({ action: "add", filePath: newPath });
      } else if (newPath === "/dev/null" && oldPath && oldPath !== "/dev/null") {
        out.push({ action: "delete", filePath: oldPath });
      } else if (newPath) {
        out.push({ action: "update", filePath: newPath });
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Hook mode
// ---------------------------------------------------------------------------

export async function check(
  files: string[],
  options: CheckOptions = {},
): Promise<void> {
  if (options.hook) {
    await runHook(options.format);
    return;
  }
  runStandalone(files, options.rules, options.json === true);
}

async function runHook(formatFlag?: string): Promise<void> {
  if (process.env.PRISM_DISABLE === "1") return;

  const format = normalizeHookFormat(formatFlag);

  const event = (await readStdinJson()) as HookEvent | null;
  if (!event) return;

  try {
    const mode = resolveHookMode(event);
    if (mode === "stop") {
      runStopHook(event, format);
      return;
    }
    if (mode === "pre") {
      await runPreToolUse(event, format);
      return;
    }
    await runPostToolUse(event, format);
  } catch {
    // Fail open on anything unexpected — same contract as every skip path.
  }
}

function isReadOnlyTool(name: string): boolean {
  return READ_ONLY_TOOL_PATTERN.test(name.trim());
}

async function runPreToolUse(
  event: HookEvent,
  format: HookFormat,
): Promise<void> {
  const toolName = extractToolName(event);
  // Skip clearly read-only tools; every other tool (including the known edit
  // aliases and unknown tools with reconstructable payloads) is attempted.
  // Extraction failures below always exit 0.
  if (toolName !== null && isReadOnlyTool(toolName)) return;

  const cwd = extractCwd(event);
  const singleFilePath = extractFilePath(event);
  const patchEvent = isPatchEvent(event);

  // Preserve the existing single-file flow (and activity.log tokens) for
  // Claude Code Write/Edit/MultiEdit and single-file agent payloads.
  if (singleFilePath && !patchEvent) {
    let rulesPath: string;
    let ruleSet: RuleSet;
    try {
      const found = findRulesPath(
        dirname(resolveForFs(singleFilePath, cwd)),
      );
      if (!found) {
        console.error("[prism] check skipped: no .prism/rules.json found");
        logHookEvent(
          resolveActivityLogPath(null, cwd),
          "pre",
          singleFilePath,
          "SKIPPED no-rules",
        );
        return;
      }
      rulesPath = found;
      ruleSet = loadRuleSet(rulesPath);
    } catch (err) {
      console.error(`[prism] check skipped: ${errorMessage(err)}`);
      return;
    }

    const logPath = resolveActivityLogPath(rulesPath, cwd);

    if (!isFileApplicable(singleFilePath, ruleSet)) {
      logHookEvent(logPath, "pre", singleFilePath, "SKIPPED not-applicable");
      return;
    }

    const proposed = extractProposedContent(event);
    if (!proposed.ok) {
      logHookEvent(
        logPath,
        "pre",
        singleFilePath,
        `SKIPPED ${proposed.reason}`,
      );
      return;
    }

    let checkResult: BlockingCheckResult;
    try {
      checkResult = await collectBlockingFindings(
        singleFilePath,
        proposed.content,
        ruleSet,
        dirname(dirname(rulesPath)),
      );
    } catch (err) {
      console.error(`[prism] check skipped: engine error: ${errorMessage(err)}`);
      logHookEvent(logPath, "pre", singleFilePath, "SKIPPED engine-error");
      return;
    }

    if (checkResult.blocks.length === 0) {
      logHookEvent(
        logPath,
        "pre",
        singleFilePath,
        cleanResult(checkResult.semanticSkipReason),
      );
      return;
    }

    logHookEvent(
      logPath,
      "pre",
      singleFilePath,
      blockedResult(checkResult.blocks),
    );
    writeHookCorrection(format, singleFilePath, checkResult.blocks);
    return;
  }

  if (!patchEvent) return;

  // apply_patch / multi-file patch flow.
  const editsResult = extractProposedEdits(event);
  if (!editsResult.ok) {
    logPreExtractionFailure(singleFilePath, cwd, editsResult.reason);
    return;
  }
  if (editsResult.edits.length === 0) return;

  const blockedSections: string[] = [];
  for (const edit of editsResult.edits) {
    const filePath = edit.filePath;
    if (edit.deleted) {
      logDeletedSkip(filePath, cwd);
      continue;
    }
    let rulesPath: string;
    let ruleSet: RuleSet;
    try {
      const found = findRulesPath(dirname(resolveForFs(filePath, cwd)));
      if (!found) {
        console.error("[prism] check skipped: no .prism/rules.json found");
        logHookEvent(
          resolveActivityLogPath(null, cwd),
          "pre",
          filePath,
          "SKIPPED no-rules",
        );
        continue;
      }
      rulesPath = found;
      ruleSet = loadRuleSet(rulesPath);
    } catch (err) {
      console.error(`[prism] check skipped: ${errorMessage(err)}`);
      continue;
    }

    const logPath = resolveActivityLogPath(rulesPath, cwd);
    if (!isFileApplicable(filePath, ruleSet)) {
      logHookEvent(logPath, "pre", filePath, "SKIPPED not-applicable");
      continue;
    }

    let checkResult: BlockingCheckResult;
    try {
      checkResult = await collectBlockingFindings(
        filePath,
        edit.content,
        ruleSet,
        dirname(dirname(rulesPath)),
      );
    } catch (err) {
      console.error(`[prism] check skipped: engine error: ${errorMessage(err)}`);
      logHookEvent(logPath, "pre", filePath, "SKIPPED engine-error");
      continue;
    }

    if (checkResult.blocks.length === 0) {
      logHookEvent(
        logPath,
        "pre",
        filePath,
        cleanResult(checkResult.semanticSkipReason),
      );
      continue;
    }

    logHookEvent(
      logPath,
      "pre",
      filePath,
      blockedResult(checkResult.blocks),
    );
    blockedSections.push(renderCorrection(format, filePath, checkResult.blocks));
  }

  if (blockedSections.length > 0) {
    process.stderr.write(`${blockedSections.join("\n\n")}\n`);
    process.exitCode = 2;
  }
}

function logDeletedSkip(filePath: string, cwd: string | null): void {
  try {
    const found = findRulesPath(dirname(resolveForFs(filePath, cwd)));
    if (!found) return;
    const logPath = resolveActivityLogPath(found, cwd);
    logHookEvent(logPath, "pre", filePath, "SKIPPED deleted");
  } catch {
    // fail open — logging only
  }
}

function logPreExtractionFailure(
  filePath: string | null,
  cwd: string | null,
  reason: string,
): void {
  try {
    const start = filePath
      ? dirname(resolveForFs(filePath, cwd))
      : cwd ?? process.cwd();
    const found = findRulesPath(start);
    if (!found) return;
    const logPath = resolveActivityLogPath(found, cwd);
    logHookEvent(logPath, "pre", filePath ?? "-", `SKIPPED ${reason}`);
  } catch {
    // fail open — logging only
  }
}

function shouldConsiderPostEvent(
  toolName: string | null,
  eventName: string | null,
): boolean {
  if (toolName !== null) {
    if (isReadOnlyTool(toolName)) return false;
    return HOOK_TOOL_PATTERN.test(toolName);
  }
  if (eventName !== null) {
    if (isReadOnlyTool(eventName)) return false;
    if (HOOK_TOOL_PATTERN.test(eventName)) return true;
    if (/^posttooluse$/i.test(eventName)) return true;
    return false;
  }
  // Legacy payloads had no event name or tool name and defaulted to post.
  return true;
}

async function runPostToolUse(
  event: HookEvent,
  format: HookFormat,
): Promise<void> {
  const toolName = extractToolName(event);
  const eventName = extractHookEventName(event);
  if (!shouldConsiderPostEvent(toolName, eventName)) return;

  const cwd = extractCwd(event);
  const filePath = extractFilePath(event);
  const patchEvent = isPatchEvent(event);

  if (filePath && !patchEvent) {
    const section = await checkPostFile(filePath, cwd, format);
    if (section !== null) writeSection(section);
    return;
  }

  if (!patchEvent) return;

  const targets = listPatchTargets(event);
  const seen = new Set<string>();
  const files: string[] = [];
  for (const target of targets) {
    if (target.action === "delete") continue;
    const key = resolveForFs(target.filePath, cwd);
    if (seen.has(key)) continue;
    seen.add(key);
    files.push(target.filePath);
  }
  if (files.length === 0) return;

  if (files.length === 1) {
    const section = await checkPostFile(files[0]!, cwd, format);
    if (section !== null) writeSection(section);
    return;
  }

  const sections: string[] = [];
  for (const file of files) {
    const section = await checkPostFile(file, cwd, format);
    if (section !== null) sections.push(section);
  }
  if (sections.length > 0) {
    process.stderr.write(`${sections.join("\n\n")}\n`);
    process.exitCode = 2;
  }
}

async function checkPostFile(
  filePath: string,
  cwd: string | null,
  format: HookFormat,
): Promise<string | null> {
  let rulesPath: string;
  let ruleSet: RuleSet;
  try {
    const found = findRulesPath(dirname(resolveForFs(filePath, cwd)));
    if (!found) {
      console.error("[prism] check skipped: no .prism/rules.json found");
      logHookEvent(
        resolveActivityLogPath(null, cwd),
        "post",
        filePath,
        "SKIPPED no-rules",
      );
      return null;
    }
    rulesPath = found;
    ruleSet = loadRuleSet(rulesPath);
  } catch (err) {
    console.error(`[prism] check skipped: ${errorMessage(err)}`);
    return null;
  }

  const logPath = resolveActivityLogPath(rulesPath, cwd);

  if (!isFileApplicable(filePath, ruleSet)) {
    logHookEvent(logPath, "post", filePath, "SKIPPED not-applicable");
    return null;
  }

  let content: string;
  try {
    content = readFileSync(resolveForFs(filePath, cwd), "utf8");
  } catch {
    console.error("[prism] check skipped: edited file is not readable");
    logHookEvent(logPath, "post", filePath, "SKIPPED file-unreadable");
    return null;
  }

  let checkResult: BlockingCheckResult;
  try {
    checkResult = await collectBlockingFindings(
      filePath,
      content,
      ruleSet,
      dirname(dirname(rulesPath)),
    );
  } catch (err) {
    console.error(`[prism] check skipped: engine error: ${errorMessage(err)}`);
    logHookEvent(logPath, "post", filePath, "SKIPPED engine-error");
    return null;
  }

  if (checkResult.blocks.length === 0) {
    logHookEvent(
      logPath,
      "post",
      filePath,
      cleanResult(checkResult.semanticSkipReason),
    );
    return null;
  }

  logHookEvent(logPath, "post", filePath, blockedResult(checkResult.blocks));
  return renderCorrection(format, filePath, checkResult.blocks);
}

/**
 * Stop gate: deterministic-only (semantic calls per changed file could
 * exceed the hook timeout) over the files this session edited, derived from
 * the transcript with a source-dir walk as fallback. Any violation keeps
 * the session open with the standard per-file correction output.
 */
function runStopHook(event: HookEvent, format: HookFormat): void {
  const cwd = extractCwd(event) ?? process.cwd();

  let rulesPath: string | null = null;
  let ruleSet: RuleSet | null = null;
  try {
    rulesPath = findRulesPath(cwd);
    if (rulesPath) ruleSet = loadRuleSet(rulesPath);
  } catch {
    return;
  }

  const logPath = resolveActivityLogPath(rulesPath, cwd);

  if (!shouldBlockStop(event)) {
    logHookEvent(logPath, "stop", "-", "SKIPPED stop-hook-active");
    return;
  }
  if (!ruleSet) {
    logHookEvent(logPath, "stop", "-", "SKIPPED no-rules");
    return;
  }

  const applicable = applicableExtensions(ruleSet);
  const transcriptPath = extractTranscriptPath(event);
  let source: "transcript" | "scan" = "transcript";
  let candidates = transcriptPath
    ? changedFilesFromTranscript(transcriptPath)
    : [];
  candidates = dedupeApplicableExisting(candidates, ruleSet, cwd);
  if (candidates.length === 0) {
    source = "scan";
    candidates = scanSourceDir(
      process.env.PRISM_STOP_SCAN_DIR ?? cwd,
      applicable,
    ).filter((file) => isFileApplicable(file, ruleSet));
  }
  candidates = candidates.slice(0, STOP_SCAN_FILE_CAP);

  const stopRoot = rulesPath ? dirname(dirname(rulesPath)) : undefined;
  const byFile = new Map<string, Finding[]>();
  for (const file of candidates) {
    let content: string;
    const resolvedFile = resolveForFs(file, cwd);
    try {
      content = readFileSync(resolvedFile, "utf8");
    } catch {
      continue;
    }
    let findings: Finding[];
    try {
      findings = checkContent(resolvedFile, content, ruleSet, stopRoot);
    } catch {
      continue;
    }
    const blocks = findings.filter((f) => f.severity === "block");
    if (blocks.length > 0) byFile.set(file, blocks);
  }

  if (byFile.size === 0) {
    logHookEvent(logPath, "stop", describeFiles(candidates, source), "CLEAN");
    return;
  }

  const ruleIds = [
    ...new Set([...byFile.values()].flat().map((f) => f.ruleId)),
  ];
  logHookEvent(
    logPath,
    "stop",
    describeFiles([...byFile.keys()], source),
    `BLOCKED ${ruleIds.join(",")}`,
  );

  const sections = [...byFile.entries()].map(([file, blocks]) =>
    renderCorrection(format, file, blocks),
  );
  process.stderr.write(`${sections.join("\n\n")}\n`);
  process.exitCode = 2;
}

interface BlockingCheckResult {
  blocks: Finding[];
  /** Set when the semantic layer was attempted and failed open (429, timeout,
   *  network, malformed response). Used only to decide what activity.log
   *  records — never to change blocking or exit behavior. */
  semanticSkipReason?: SemanticSkipReason;
}

/**
 * Regex first; the semantic layer only when the deterministic pass found no
 * blocking violations (same order the hook has always used). Semantic
 * findings are returned as-is — its own parser already maps them to the
 * ruleset's severities, and the layer never throws.
 */
async function collectBlockingFindings(
  filePath: string,
  content: string,
  ruleSet: RuleSet,
  rootDir?: string,
): Promise<BlockingCheckResult> {
  const findings = checkContent(filePath, content, ruleSet, rootDir);
  const blocks = findings.filter((f) => f.severity === "block");
  if (blocks.length > 0) return { blocks };
  if (!semanticEnabled()) return { blocks: [] };

  let semanticSkipReason: SemanticSkipReason | undefined;
  const semanticFindings = await runSemanticCheck(filePath, content, ruleSet, {
    onSkip: (reason) => {
      semanticSkipReason = reason;
    },
  });
  if (semanticFindings.length > 0) return { blocks: semanticFindings };
  return { blocks: [], semanticSkipReason };
}

function extractTranscriptPath(event: HookEvent): string | null {
  return typeof event.transcript_path === "string" &&
    event.transcript_path.length > 0
    ? event.transcript_path
    : null;
}

function dedupeApplicableExisting(
  files: string[],
  ruleSet: RuleSet,
  cwd: string,
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const file of files) {
    const key = resolveForFs(file, cwd);
    if (seen.has(key)) continue;
    seen.add(key);
    if (!isFileApplicable(file, ruleSet)) continue;
    if (!existsSync(key)) continue;
    out.push(file);
  }
  return out;
}

function scanSourceDir(dir: string, applicable: Set<string>): string[] {
  const out = new Set<string>();
  walkDir(resolve(dir), applicable, out);
  return [...out].sort();
}

function describeFiles(files: string[], source: string): string {
  if (files.length === 0) return `${source}:none`;
  const head = files.slice(0, 3).join(";");
  return files.length > 3 ? `${head};+${files.length - 3} more` : head;
}

/** Activity-log token for a pass with no blocking findings. When the
 *  semantic layer was attempted and failed open (rate limit, timeout,
 *  network, malformed response), the skip reason replaces CLEAN so a
 *  degraded check is never mistaken for a genuine pass. Logging only —
 *  exit codes and corrections are unaffected. */
export function cleanResult(semanticSkipReason?: SemanticSkipReason): string {
  return semanticSkipReason ? `SKIPPED ${semanticSkipReason}` : "CLEAN";
}

function blockedResult(blocks: Finding[]): string {
  const ids = [...new Set(blocks.map((block) => block.ruleId))];
  return `BLOCKED ${ids.join(",")}`;
}

function logHookEvent(
  logPath: string | null,
  event: ActivityEvent,
  file: string,
  result: string,
): void {
  appendActivity(logPath, formatActivityLine(event, file, result));
}

function renderCorrection(
  format: HookFormat,
  filePath: string,
  blocks: Finding[],
): string {
  return format === "claude-code"
    ? formatHookClaudeCode(filePath, blocks)
    : formatHookForAgent(format, filePath, blocks);
}

function writeSection(section: string): void {
  process.stderr.write(`${section}\n`);
  process.exitCode = 2;
}

function writeHookCorrection(
  format: HookFormat,
  filePath: string,
  blocks: Finding[],
): void {
  writeSection(renderCorrection(format, filePath, blocks));
}

function runStandalone(
  files: string[],
  rulesOverride?: string,
  json = false,
): void {
  if (files.length === 0) {
    if (json) {
      console.log(
        JSON.stringify({
          status: "error",
          error: "no files given",
          files: [],
          readErrors: [],
        }),
      );
    } else {
      console.error(chalk.red("prism check: no files given."));
      console.error("Usage: prism check <file|dir...> [--rules <path>]");
    }
    process.exitCode = 2;
    return;
  }

  let ruleSet: RuleSet;
  let projectRoot: string | undefined;
  try {
    const rulesPath = rulesOverride ?? findRulesPath(process.cwd());
    if (!rulesPath) {
      throw new Error(
        "no .prism/rules.json found (searched upward from the current directory)",
      );
    }
    projectRoot = dirname(dirname(rulesPath));
    ruleSet = loadRuleSet(rulesPath);
  } catch (err) {
    if (json) {
      console.log(
        JSON.stringify({
          status: "error",
          error: errorMessage(err),
          files: [],
          readErrors: [],
        }),
      );
    } else {
      console.error(chalk.red(`prism check: ${errorMessage(err)}`));
    }
    process.exitCode = 2;
    return;
  }

  const allowed = applicableExtensions(ruleSet);
  const targets = expandTargets(files, allowed);

  const byFile = new Map<string, Finding[]>();
  const readErrors: string[] = [];
  let blocks = 0;
  let warns = 0;

  for (const target of targets) {
    let content: string;
    try {
      content = readFileSync(target, "utf8");
    } catch (err) {
      readErrors.push(`cannot read ${target}: ${errorMessage(err)}`);
      continue;
    }
    const findings = checkContent(target, content, ruleSet, projectRoot);
    if (findings.length === 0) continue;
    byFile.set(target, findings);
    blocks += findings.filter((f) => f.severity === "block").length;
    warns += findings.filter((f) => f.severity === "warn").length;
  }

  if (json) {
    console.log(
      JSON.stringify(
        {
          status:
            readErrors.length > 0
              ? "error"
              : blocks > 0
                ? "fail"
                : "pass",
          blocks,
          warnings: warns,
          checkedFiles: targets.length,
          files: [...byFile.entries()].map(([file, findings]) => ({
            file,
            findings,
          })),
          readErrors,
        },
        null,
        2,
      ),
    );
  } else {
    console.log(formatPretty(byFile, blocks, warns));
  }
  for (const error of readErrors) {
    console.error(chalk.red(`prism check: ${error}`));
  }
  if (readErrors.length > 0) {
    process.exitCode = 2;
  } else if (blocks > 0) {
    process.exitCode = 1;
  }
}

function expandTargets(inputs: string[], allowedExt: Set<string>): string[] {
  const out = new Set<string>();
  for (const input of inputs) {
    const resolved = resolve(input);
    let stats;
    try {
      stats = statSync(resolved);
    } catch {
      out.add(resolved);
      continue;
    }
    if (stats.isDirectory()) {
      walkDir(resolved, allowedExt, out);
    } else if (allowedExt.has(extname(resolved).toLowerCase())) {
      out.add(resolved);
    }
  }
  return [...out].sort();
}

function walkDir(dir: string, allowedExt: Set<string>, out: Set<string>): void {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkDir(full, allowedExt, out);
    } else if (allowedExt.has(extname(full).toLowerCase())) {
      out.add(full);
    }
  }
}

async function readStdinJson(): Promise<HookEvent | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > MAX_STDIN_BYTES) return null;
    chunks.push(buf);
  }
  if (chunks.length === 0) return null;
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as HookEvent;
  } catch {
    return null;
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
