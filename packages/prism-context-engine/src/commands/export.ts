/**
 * export command — compile Prism context into native agent instruction files.
 *
 * Targets: AGENTS.md, CLAUDE.md, .cursor/rules/prism.mdc,
 * .github/copilot-instructions.md, GEMINI.md, .devin/rules/prism.md.
 *
 *   prism export                 write/update all agent files
 *   prism export --check         CI drift check (exit 1 on missing/stale)
 *   prism export --dry-run       preview without writing
 *   prism export --target cursor,claude
 */

import chalk from "chalk";
import { resolve } from "path";
import {
  AGENT_TARGETS,
  checkAgentFiles,
  compileAgentFiles,
  type AgentFileResult,
  type AgentTarget,
} from "../context/agent-files.js";
import { buildProjectContext } from "../rules/context.js";

export interface ExportCommandOptions {
  target?: string;
  check?: boolean;
  dryRun?: boolean;
  json?: boolean;
  path?: string;
  /** Internal test override. */
  cwd?: string;
}

export function parseTargets(raw: string | undefined): AgentTarget[] | null {
  if (!raw || raw.trim() === "" || raw.trim().toLowerCase() === "all") {
    return [...AGENT_TARGETS];
  }
  const requested = raw
    .split(",")
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean);
  const invalid = requested.filter(
    (part) => !AGENT_TARGETS.includes(part as AgentTarget),
  );
  if (invalid.length > 0) return null;
  return AGENT_TARGETS.filter((target) => requested.includes(target));
}

export async function exportAgentFiles(
  options: ExportCommandOptions = {},
): Promise<void> {
  const cwd = resolve(options.cwd ?? process.cwd(), options.path ?? ".");
  const targets = parseTargets(options.target);
  if (!targets) {
    const message = `Unknown target. Valid targets: all, ${AGENT_TARGETS.join(", ")}`;
    if (options.json) console.log(JSON.stringify({ error: message }));
    else console.error(chalk.red(`prism export: ${message}`));
    process.exitCode = 2;
    return;
  }

  const context = buildProjectContext(cwd);
  if (context.rulesError) {
    const message = `Cannot export agent files: .prism/rules.json could not be parsed (${context.rulesError}). Left files untouched.`;
    if (options.json) console.log(JSON.stringify({ error: message }));
    else console.error(chalk.red(`prism export: ${message}`));
    process.exitCode = 2;
    return;
  }
  let results: AgentFileResult[];
  if (options.check) {
    results = checkAgentFiles(cwd, context, { targets });
  } else {
    results = compileAgentFiles(cwd, context, {
      targets,
      dryRun: options.dryRun === true,
    });
  }

  const hasDrift =
    options.check &&
    results.some((r) => r.outcome === "missing" || r.outcome === "stale");

  if (options.json) {
    console.log(
      JSON.stringify(
        {
          mode: options.check ? "check" : options.dryRun ? "dry-run" : "write",
          rulesPath: context.rulesPath,
          ruleCount: context.ruleCount,
          results,
        },
        null,
        2,
      ),
    );
  } else if (options.check) {
    for (const r of results) {
      const marker =
        r.outcome === "unchanged"
          ? chalk.green("✓")
          : r.outcome === "missing"
            ? chalk.red("✗")
            : chalk.yellow("!");
      console.log(`${marker} ${r.outcome.padEnd(9)} ${r.path}`);
    }
    console.log(
      hasDrift
        ? chalk.yellow(
            "\nPrism agent files are stale. Run `prism export` to regenerate them.",
          )
        : chalk.green("\nPrism agent files are up to date."),
    );
  } else {
    for (const r of results) {
      const marker = r.outcome === "unchanged" ? chalk.dim("•") : chalk.green("✓");
      console.log(`${marker} ${r.outcome.padEnd(9)} ${r.path}`);
    }
    console.log(
      chalk.dim(
        `\n${results.length} agent file(s) ${options.dryRun ? "would be processed" : "processed"}.`,
      ),
    );
  }

  if (hasDrift) process.exitCode = 1;
}
