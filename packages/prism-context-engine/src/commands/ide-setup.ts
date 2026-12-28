/**
 * ide-setup / setup command — configure Prism's local MCP server for modern
 * coding agents.
 *
 * Local-first: no login or token is required. Writes only merged, idempotent
 * MCP entries (default `npx -y @prism-engine/cli serve`) and never secrets.
 *
 * Default non-interactive targets (--yes / --json / --dry-run) are the core
 * project agents (Claude Code, Cursor, VS Code, OpenCode, Codex, Gemini CLI)
 * plus detected optional agents, and global-only agents (Claude Desktop,
 * Copilot CLI) only when their config directory already exists.
 */

import chalk from "chalk";
import {
  SUPPORTED_AGENTS,
  detectAgents,
  getAgentSpec,
  getAgentTarget,
  installAgentMcpConfigs,
  type AgentId,
  type AgentInstallResult,
  type AgentScope,
} from "../agents/index.js";
import { promptYesNo } from "../util/prompt.js";

const CORE_PROJECT_AGENTS: readonly AgentId[] = [
  "claude-code",
  "cursor",
  "vscode",
  "opencode",
  "codex",
  "gemini-cli",
];

const OPTIONAL_PROJECT_AGENTS: readonly AgentId[] = ["windsurf"];
const GLOBAL_OPTIONAL_AGENTS: readonly AgentId[] = [
  "claude-desktop",
  "copilot-cli",
];

export interface IdeSetupOptions {
  yes?: boolean;
  json?: boolean;
  dryRun?: boolean;
  scope?: AgentScope;
  agents?: string[];
  cwd?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  /** Force interactive prompting (defaults to stdin TTY when --yes/--json/--dry-run are absent). */
  interactive?: boolean;
}

function normalizeRequestedAgents(
  agents: string[] | undefined,
): string[] | undefined {
  if (!agents) return undefined;
  const cleaned = agents.map((agent) => agent.trim()).filter(Boolean);
  return cleaned.length > 0 ? cleaned : undefined;
}

function defaultAgentSelection(
  cwd: string,
  options: IdeSetupOptions,
): string[] {
  const detected = new Set(
    detectAgents(cwd, {
      homeDir: options.homeDir,
      env: options.env,
      platform: options.platform,
    }),
  );

  if (options.scope === "global") {
    // Only touch global configs for agents that are actually present.
    return SUPPORTED_AGENTS.filter((agent) => detected.has(agent));
  }

  const selected: string[] = [...CORE_PROJECT_AGENTS];
  for (const agent of OPTIONAL_PROJECT_AGENTS) {
    if (detected.has(agent)) selected.push(agent);
  }
  if (options.scope !== "project") {
    for (const agent of GLOBAL_OPTIONAL_AGENTS) {
      if (detected.has(agent)) selected.push(agent);
    }
  }
  return selected;
}

/**
 * CLI entry point. Kept returning Promise<void> so commander's action handler
 * type stays compatible; use runIdeSetup() when you need the result objects.
 */
export async function ideSetup(options: IdeSetupOptions = {}): Promise<void> {
  await runIdeSetup(options);
}

/** Programmatic entry point that returns structured install results. */
export async function runIdeSetup(
  options: IdeSetupOptions = {},
): Promise<AgentInstallResult[]> {
  const cwd = options.cwd ?? process.cwd();
  const explicitAgents = normalizeRequestedAgents(options.agents);
  const interactive =
    options.interactive ??
    (!options.yes &&
      !options.json &&
      !options.dryRun &&
      Boolean(process.stdin.isTTY));

  let targets = explicitAgents ?? defaultAgentSelection(cwd, options);

  if (!options.json) {
    if (options.dryRun) {
      console.log(chalk.bold("◈ Prism Context Engine — Agent Setup (dry run)\n"));
    } else {
      console.log(chalk.bold("◈ Prism Context Engine — Agent Setup\n"));
    }
  }

  if (interactive && targets.length > 0) {
    if (!options.json) {
      console.log("Choose which agents to configure:\n");
    }
    const accepted: string[] = [];
    for (const target of targets) {
      const spec = getAgentSpec(target);
      const label = spec ? spec.name : target;
      const targetInfo = spec
        ? getAgentTarget(target, options.scope, cwd, {
            homeDir: options.homeDir,
            env: options.env,
            platform: options.platform,
          })
        : null;
      const where = targetInfo
        ? ` (${targetInfo.scope}: ${targetInfo.path})`
        : "";
      const ok = await promptYesNo(
        `Configure Prism MCP for ${label}${where}?`,
        true,
      );
      if (ok) accepted.push(target);
    }
    targets = accepted;
  }

  if (targets.length === 0) {
    const empty: AgentInstallResult[] = [];
    if (options.json) {
      console.log(JSON.stringify({ results: empty }, null, 2));
      return empty;
    }
    console.log(chalk.yellow("No agents selected."));
    console.log(
      chalk.dim(`Supported agents: ${SUPPORTED_AGENTS.join(", ")}`),
    );
    console.log(
      chalk.dim("Pass --agents <id,id> to choose explicit targets."),
    );
    return empty;
  }

  const results = installAgentMcpConfigs(cwd, {
    agents: targets,
    scope: options.scope,
    homeDir: options.homeDir,
    env: options.env,
    platform: options.platform,
    dryRun: options.dryRun,
  });

  if (options.json) {
    console.log(JSON.stringify({ results }, null, 2));
    return results;
  }

  for (const result of results) {
    const label = getAgentSpec(result.agent)?.name ?? result.agent;
    switch (result.outcome) {
      case "created":
        console.log(
          `  ${chalk.green("✓")} ${options.dryRun ? "Would create" : "Created"} ${result.path} ${chalk.dim(`(${label}, ${result.scope})`)}`,
        );
        break;
      case "updated":
        console.log(
          `  ${chalk.green("✓")} ${options.dryRun ? "Would update" : "Updated"} ${result.path} ${chalk.dim(`(${label}, ${result.scope})`)}`,
        );
        break;
      case "unchanged":
        console.log(
          `  ${chalk.dim("•")} ${label} already configured ${chalk.dim(result.path)}`,
        );
        break;
      case "skipped":
        console.log(
          `  ${chalk.yellow("⚠")} Skipped ${label}: ${result.message ?? "skipped"}${result.path ? ` ${chalk.dim(result.path)}` : ""}`,
        );
        break;
      case "invalid-json":
      case "invalid-toml":
        console.log(
          `  ${chalk.red("✗")} ${label}: ${result.message ?? "invalid config"}${result.path ? ` ${chalk.dim(result.path)}` : ""}`,
        );
        break;
      case "unsupported":
        console.log(
          `  ${chalk.dim("-")} ${label}: ${result.message ?? "unsupported"}`,
        );
        break;
    }
  }

  const changed = results.some(
    (result) => result.outcome === "created" || result.outcome === "updated",
  );

  if (options.dryRun) {
    console.log(chalk.dim("\nDry run — no files were written."));
  } else if (changed) {
    console.log(chalk.green("\n✓ Agent MCP setup complete."));
    console.log(
      chalk.dim("  Restart your agent(s) so they pick up the new MCP config."),
    );
  }

  console.log(
    chalk.dim(
      "  Local-first: no login is required for local rules. Run `prism init` to generate .prism/rules.json.",
    ),
  );
  console.log(
    chalk.dim(
      "  Cloud sync is optional: run `prism login --token <token>` only if you use Prism Cloud.",
    ),
  );
  console.log("");

  return results;
}
