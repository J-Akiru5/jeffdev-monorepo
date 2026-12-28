/**
 * doctor command — Prism health check
 *
 * Runs a series of checks across all Prism systems and prints a summary with
 * actionable fix instructions for anything that fails.
 *
 * Checks performed:
 *  1. Node.js version (must be >= 20)
 *  2. CLI version
 *  3. Credentials configured (PRISM_API_KEY / PRISM_TOKEN / saved token)
 *  4. Prism Cloud reachability (configured API URL)
 *  5. Credential validity (via API)
 *  6. Local rules cache (~/.prism/rules/rules.json)
 *  7. Local project rules (.prism/rules.json)
 *  8. Agent / IDE detection
 *  9. MCP config status per detected agent
 */

import chalk from "chalk";
import { existsSync, readFileSync } from "fs";
import { join } from "path";
import { homedir } from "os";
import { platform, version as nodeVersion } from "process";
import { getApiOptions } from "../api.js";
import { loadConfig } from "../config.js";
import { getPackageVersion } from "../version.js";
import { findRulesPath, loadRuleSet } from "../rules/parse.js";
import { findAgentMcpStatus } from "../agents/index.js";

type CheckStatus = "pass" | "warn" | "fail" | "skip";

interface CheckResult {
  name: string;
  status: CheckStatus;
  detail: string;
  fix?: string;
}

export interface DoctorOptions {
  json?: boolean;
  /** Internal/test overrides to keep checks hermetic. */
  cwd?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  skipNetwork?: boolean;
}

export async function doctor(options: DoctorOptions = {}): Promise<void> {
  const results: CheckResult[] = [];
  const cwd = options.cwd ?? process.cwd();
  const homeDir = options.homeDir ?? homedir();
  const prismDir = join(homeDir, ".prism");
  const env = options.env ?? process.env;

  // ── 1. Node.js version ────────────────────────────────────────────────────
  const versionParts = nodeVersion.replace("v", "").split(".").map(Number);
  const major = versionParts[0] ?? 0;
  results.push({
    name: "Node.js version",
    status: major >= 20 ? "pass" : "fail",
    detail: `${nodeVersion} (${platform})`,
    fix:
      major < 20
        ? "Install Node 20: https://nodejs.org or use `nvm install 20 && nvm use 20`"
        : undefined,
  });

  // ── 2. CLI version ────────────────────────────────────────────────────────
  results.push({
    name: "Prism CLI",
    status: "pass",
    detail: `v${getPackageVersion()}`,
  });

  // ── 3. Credentials configured ─────────────────────────────────────────────
  const apiOpts = getApiOptions();
  const apiUrl = (
    env.PRISM_API_URL ||
    apiOpts.apiUrl ||
    "https://prism.syntaxure.dev"
  ).replace(/\/+$/, "");

  const apiKeyEnv = env.PRISM_API_KEY?.trim();
  const tokenEnv = env.PRISM_TOKEN?.trim();
  const savedToken = options.env ? undefined : loadConfig().token?.trim();
  const credential = apiKeyEnv || tokenEnv || savedToken || "";
  const credentialLabel = apiKeyEnv
    ? "API key configured (PRISM_API_KEY)"
    : tokenEnv
      ? "token configured (PRISM_TOKEN)"
      : savedToken
        ? "token configured (~/.prism/config.json)"
        : null;

  results.push({
    name: "Credentials",
    status: credential ? "pass" : "warn",
    detail: credentialLabel ?? "not configured",
    fix: !credential
      ? "Run `prism login --token <token>` or set PRISM_API_KEY / PRISM_TOKEN. (Local rules work without cloud credentials.)"
      : undefined,
  });

  // ── 4. Prism Cloud reachability ───────────────────────────────────────────
  let cloudReachable = false;
  let cloudLatency = 0;
  if (!options.skipNetwork) {
    try {
      const start = Date.now();
      const res = await fetch(`${apiUrl}/api/health`, {
        signal: AbortSignal.timeout(5000),
      });
      cloudLatency = Date.now() - start;
      cloudReachable = res.ok;
    } catch {
      /* unreachable */
    }
  }
  results.push({
    name: "Prism Cloud",
    status: options.skipNetwork
      ? "skip"
      : cloudReachable
        ? "pass"
        : "warn",
    detail: options.skipNetwork
      ? `Network check skipped (${apiUrl})`
      : cloudReachable
        ? `healthy (${cloudLatency}ms) — ${apiUrl}`
        : `unreachable — ${apiUrl}`,
    fix:
      !options.skipNetwork && !cloudReachable
        ? "Check your internet connection, or use local-only mode with `prism serve --offline`."
        : undefined,
  });

  // ── 5. Credential validity ────────────────────────────────────────────────
  if (!credential) {
    results.push({
      name: "Credential validity",
      status: "skip",
      detail: "No credential to verify",
    });
  } else if (options.skipNetwork) {
    results.push({
      name: "Credential validity",
      status: "skip",
      detail: "Network check skipped",
    });
  } else if (!cloudReachable) {
    results.push({
      name: "Credential validity",
      status: "skip",
      detail: "Could not verify (Prism Cloud unreachable)",
    });
  } else {
    try {
      const res = await fetch(`${apiUrl}/api/api-keys/verify`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${credential}`,
        },
        body: JSON.stringify({ apiKey: credential }),
        signal: AbortSignal.timeout(5000),
      });
      const body = (await res.json().catch(() => ({}))) as {
        valid?: boolean;
        tier?: string;
      };
      if (typeof body.valid === "boolean") {
        results.push({
          name: "Credential validity",
          status: body.valid ? "pass" : "fail",
          detail: body.valid
            ? `Active — ${body.tier || "free"} plan`
            : "Credential rejected",
          fix: !body.valid
            ? "Generate a new key: Dashboard → Settings → API Keys. Update PRISM_API_KEY or run `prism login --token <token>`."
            : undefined,
        });
      } else {
        results.push({
          name: "Credential validity",
          status: "skip",
          detail: `Could not verify (unexpected response, HTTP ${res.status})`,
        });
      }
    } catch {
      results.push({
        name: "Credential validity",
        status: "skip",
        detail: "Could not verify (network error)",
      });
    }
  }

  // ── 6. Local cloud rules cache ────────────────────────────────────────────
  const rulesCache = join(prismDir, "rules", "rules.json");
  let cacheEntries = 0;
  let cacheSize = "0 B";
  let cacheAge = "never synced";

  if (existsSync(rulesCache)) {
    try {
      const raw = readFileSync(rulesCache, "utf-8");
      const rules = JSON.parse(raw) as unknown[];
      cacheEntries = Array.isArray(rules) ? rules.length : 0;
      const bytes = Buffer.byteLength(raw);
      cacheSize =
        bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`;
    } catch {
      /* corrupted */
    }

    const config = options.env ? {} : loadConfig();
    if (config.lastSync) {
      const age = Date.now() - new Date(config.lastSync).getTime();
      const hours = Math.floor(age / 3600000);
      cacheAge =
        hours < 1
          ? "less than 1 hour ago"
          : `${hours} hour${hours !== 1 ? "s" : ""} ago`;
    }
  }

  results.push({
    name: "Local rules cache",
    status:
      cacheEntries > 0 ? "pass" : existsSync(prismDir) ? "warn" : "fail",
    detail:
      cacheEntries > 0
        ? `${cacheEntries} rules — ${cacheSize} — synced ${cacheAge}`
        : "Empty — no rules cached",
    fix:
      cacheEntries === 0
        ? "Run `prism sync` to download your rules from the cloud (optional for local-only use)."
        : undefined,
  });

  // ── 7. Local project rules (.prism/rules.json) ────────────────────────────
  const rulesPath = findRulesPath(cwd);
  if (!rulesPath) {
    results.push({
      name: "Local rules",
      status: "warn",
      detail: `No .prism/rules.json found from ${cwd}`,
      fix: "Run `prism init` to generate local rules for this project.",
    });
  } else {
    try {
      const ruleSet = loadRuleSet(rulesPath);
      const count = ruleSet.rules.length;
      results.push({
        name: "Local rules",
        status: count > 0 ? "pass" : "warn",
        detail: `${count} rule${count === 1 ? "" : "s"} — ${rulesPath}`,
        fix:
          count === 0
            ? "Run `prism init --force` or add rules to .prism/rules.json."
            : undefined,
      });
    } catch (err) {
      results.push({
        name: "Local rules",
        status: "fail",
        detail: `Invalid .prism/rules.json at ${rulesPath}: ${(err as Error).message}`,
        fix: "Fix .prism/rules.json or run `prism init --force` to regenerate it.",
      });
    }
  }

  // ── 8 & 9. Agent detection and MCP config status ──────────────────────────
  const agentStatuses = findAgentMcpStatus(cwd, {
    homeDir,
    env,
    platform: options.platform,
  });
  const detected = agentStatuses.filter((entry) => entry.detected);
  const configured = detected.filter(
    (entry) => entry.status === "configured",
  );
  const missing = detected.filter((entry) => entry.status === "missing");
  const invalid = detected.filter((entry) => entry.status === "invalid");

  results.push({
    name: "IDE detection",
    status: detected.length > 0 ? "pass" : "warn",
    detail:
      detected.length > 0
        ? `Found: ${detected.map((entry) => entry.name).join(", ")}`
        : "No supported AI coding agents detected",
    fix:
      detected.length === 0
        ? "Run `prism setup --yes` to write project MCP configs for Claude Code, Cursor, VS Code, OpenCode, Codex and Gemini CLI."
        : undefined,
  });

  let mcpStatus: CheckStatus;
  let mcpDetail: string;
  let mcpFix: string | undefined;

  if (detected.length === 0) {
    mcpStatus = "warn";
    mcpDetail = "No detected agents to check";
    mcpFix =
      "Run `prism setup` (or `prism ide-setup`) to configure MCP configs.";
  } else if (configured.length === detected.length) {
    mcpStatus = "pass";
    mcpDetail = `Configured: ${configured.map((entry) => entry.name).join(", ")}`;
  } else {
    mcpStatus = configured.length > 0 ? "warn" : "fail";
    const parts: string[] = [];
    if (configured.length > 0) {
      parts.push(
        `Configured: ${configured.map((entry) => entry.name).join(", ")}`,
      );
    }
    if (missing.length > 0) {
      parts.push(`Missing: ${missing.map((entry) => entry.name).join(", ")}`);
    }
    if (invalid.length > 0) {
      parts.push(`Invalid: ${invalid.map((entry) => entry.name).join(", ")}`);
    }
    mcpDetail = parts.join(" · ");

    const fixes: string[] = [];
    if (missing.length > 0) {
      fixes.push(
        `Run \`prism setup\` (or \`prism ide-setup\`) to configure MCP for: ${missing.map((entry) => entry.name).join(", ")}.`,
      );
    }
    if (invalid.length > 0) {
      fixes.push(
        `Fix the invalid config file for: ${invalid.map((entry) => entry.name).join(", ")}.`,
      );
    }
    mcpFix = fixes.join(" ");
  }

  results.push({
    name: "MCP config",
    status: mcpStatus,
    detail: mcpDetail,
    fix: mcpFix,
  });

  // ── Output ─────────────────────────────────────────────────────────────────
  if (options.json) {
    console.log(JSON.stringify({ checks: results }, null, 2));
    return;
  }

  const iconFor = (s: CheckStatus) => {
    switch (s) {
      case "pass":
        return chalk.green("✅");
      case "warn":
        return chalk.yellow("⚠️ ");
      case "fail":
        return chalk.red("❌");
      case "skip":
        return chalk.dim("⊝ ");
    }
  };

  console.log(chalk.cyan("\n◈ Prism Doctor\n"));

  for (const r of results) {
    const icon = iconFor(r.status);
    const label = r.name.padEnd(25);
    const detail = chalk.dim(r.detail);
    console.log(`  ${icon} ${chalk.bold(label)} ${detail}`);
    if (r.fix) {
      console.log(`     ${chalk.yellow("→")} ${chalk.yellow(r.fix)}`);
    }
  }

  const passes = results.filter((r) => r.status === "pass").length;
  const total = results.filter((r) => r.status !== "skip").length;
  const allGood = passes === total;

  console.log("");
  if (allGood) {
    console.log(chalk.green(`  ✓ All checks passed (${passes}/${total})`));
  } else {
    const fails = results.filter((r) => r.status === "fail").length;
    const warns = results.filter((r) => r.status === "warn").length;
    console.log(
      `  ${chalk.bold(`${passes}/${total} checks passed`)} — ${fails > 0 ? chalk.red(`${fails} error${fails !== 1 ? "s" : ""}`) : ""}${fails > 0 && warns > 0 ? ", " : ""}${warns > 0 ? chalk.yellow(`${warns} warning${warns !== 1 ? "s" : ""}`) : ""}`,
    );
    if (results.some((r) => r.status === "fail" || r.status === "warn")) {
      console.log(
        chalk.dim(
          "\n  MCP config: run `prism setup` (or `prism ide-setup`).",
        ),
      );
      console.log(chalk.dim("  Local rules: run `prism init`."));
      console.log(chalk.dim("  Cloud cache: run `prism sync`."));
    }
  }
  console.log("");
}
