/**
 * context command — print the Prism project context for agents.
 *
 * `prism context` renders the same compact brief that `prism init` writes
 * into AGENTS.md/CLAUDE.md and that the MCP `prism://context` resource
 * serves. Useful for agents that can run shell commands but do not speak MCP.
 */

import chalk from "chalk";
import { resolve } from "path";
import {
  buildProjectContext,
  contextToJson,
  renderContextMarkdown,
  selectRulesForTask,
} from "../rules/context.js";

export interface ContextOptions {
  path?: string;
  task?: string;
  maxTokens?: number | string;
  json?: boolean;
  /** Internal test override. */
  cwd?: string;
}

export async function contextCommand(
  options: ContextOptions = {},
): Promise<void> {
  const cwd = resolve(options.cwd ?? process.cwd(), options.path ?? ".");
  const base = buildProjectContext(cwd);
  const maxTokensRaw = Number(options.maxTokens ?? 4000);
  const maxTokens =
    Number.isFinite(maxTokensRaw) && maxTokensRaw > 0 ? maxTokensRaw : 4000;

  const allRules = base.ruleSet?.rules ?? [];
  const selected = selectRulesForTask(allRules, options.task, maxTokens);
  const selectedContext = {
    ...base,
    ruleSet: base.ruleSet
      ? { version: base.ruleSet.version, rules: selected.rules }
      : null,
    ruleCount: selected.rules.length,
  };

  if (options.json) {
    const payload = {
      ...contextToJson(selectedContext),
      meta: {
        task: options.task ?? null,
        totalRules: allRules.length,
        returnedRules: selected.rules.length,
        truncated: selected.truncated,
        usedTokens: selected.usedTokens,
      },
    };
    console.log(JSON.stringify(payload, null, 2));
    return;
  }

  const markdown = renderContextMarkdown(selectedContext);
  console.log(markdown);
  if (selected.truncated) {
    console.error(
      chalk.dim(
        `Showing ${selected.rules.length} of ${allRules.length} rules within ${maxTokens} tokens. Increase --max-tokens or omit --task for all rules.`,
      ),
    );
  }
  if (!base.rulesPath) {
    console.error(
      chalk.yellow(
        "No .prism/rules.json found in this directory tree. Run `prism init` to generate one.",
      ),
    );
  } else if (base.rulesError) {
    console.error(
      chalk.red(`prism context: .prism/rules.json could not be parsed: ${base.rulesError}`),
    );
    process.exitCode = 2;
  }
}
