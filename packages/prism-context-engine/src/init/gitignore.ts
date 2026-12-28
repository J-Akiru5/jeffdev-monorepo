import { existsSync, readFileSync } from "fs";
import { join } from "path";
import { atomicWriteFileSync } from "../util/atomic-write.js";

export type GitignoreOutcome = "created" | "updated" | "unchanged";

/**
 * Ensure a single line exists in the project's `.gitignore`. Creates the
 * file when missing, preserves all existing content, and leaves the file
 * untouched when the entry is already present.
 */
export function ensureGitignoreEntry(
  cwd: string,
  entry: string,
): GitignoreOutcome {
  const path = join(cwd, ".gitignore");
  const normalizedEntry = entry.trim();
  if (!normalizedEntry) return "unchanged";

  if (!existsSync(path)) {
    atomicWriteFileSync(path, `${normalizedEntry}\n`);
    return "created";
  }

  const existing = readFileSync(path, "utf8");
  const lines = existing.split(/\r?\n/).map((line) => line.trim());
  if (lines.includes(normalizedEntry)) return "unchanged";

  const sep = existing.length === 0 ? "" : existing.endsWith("\n") ? "" : "\n";
  atomicWriteFileSync(path, `${existing}${sep}${normalizedEntry}\n`);
  return "updated";
}
