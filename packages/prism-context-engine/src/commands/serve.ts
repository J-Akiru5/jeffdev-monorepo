/**
 * Serve Command — Full MCP Server for IDE Integration
 *
 * Spawns the full Prism MCP server (prism-mcp-server) as a child process
 * and transparently relays stdin/stdout for MCP JSON-RPC communication.
 *
 * The full server connects to Cosmos DB and includes:
 *   - Smart context selection (Gemini embeddings)
 *   - All 9+ tools (get_architectural_rules, prism_check, prism_fix, etc.)
 *   - LRU caching (memory + disk)
 *   - Client detection (Cursor, Windsurf, VS Code, Claude, etc.)
 *   - Platform formatting
 *   - Token counting + telemetry
 *
 * Falls back to local JSON cache if the full server can't start (offline mode).
 *
 * Usage:
 *   prism serve              # Full MCP server with DB (if MONGODB_URI is set)
 *   prism serve --offline    # Local-only mode (reads ~/.prism/rules.json)
 */

import chalk from "chalk";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { spawn, type ChildProcess } from "child_process";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import { homedir } from "os";
import { readFileSync, existsSync, writeFileSync, mkdirSync } from "fs";
import {
  createLocalServer,
  type LegacyRule,
} from "../server/local-server.js";
import { findRulesPath } from "../rules/parse.js";
import { getPackageVersion } from "../version.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const PRISM_DIR = join(homedir(), ".prism");
const RULES_CACHE = join(PRISM_DIR, "rules", "rules.json");
const MCP_SERVER_SCRIPT = join(
  __dirname,
  "..",
  "..",
  "..",
  "..",
  "apps",
  "prism-mcp-server",
  "src",
  "index.ts",
);

// Try to find the built JS version first
const MCP_SERVER_BUILT = join(
  __dirname,
  "..",
  "..",
  "..",
  "..",
  "apps",
  "prism-mcp-server",
  "dist",
  "index.js",
);

// --- Env loading ---
// Only Prism/cloud-provider keys are copied from local .env files into the
// server process. Loading arbitrary keys (NODE_OPTIONS, PATH, ...) from a
// project .env would let a repo influence the spawned Node process.
//
// Trust boundary: the user-owned `~/.prism/.env` may set endpoints and keys.
// Project-local `.env` files (cwd, project dir, monorepo root) come from the
// repository being opened, so they may only supply credentials — never
// routing/endpoint overrides such as PRISM_API_URL, *_ENDPOINT, *_BASE_URL or
// Supabase/Mongo URLs that could redirect existing credentials elsewhere.
const USER_ENV_KEY_ALLOWLIST = new Set([
  "MONGODB_URI",
  "GEMINI_API_KEY",
  "GOOGLE_GEMINI_API_KEY",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "AZURE_OPENAI_API_KEY",
  "AZURE_OPENAI_ENDPOINT",
]);
const USER_ENV_KEY_PREFIXES = [
  "PRISM_",
  "SUPABASE_",
  "NEXT_PUBLIC_SUPABASE_",
  "GEMINI_",
  "GOOGLE_GEMINI_",
  "OPENAI_",
  "ANTHROPIC_",
  "AZURE_OPENAI_",
  "COSMOS_",
  "UPSTASH_",
];
const PROJECT_ENV_KEY_ALLOWLIST = new Set([
  "PRISM_API_KEY",
  "PRISM_TOKEN",
  "GEMINI_API_KEY",
  "GOOGLE_GEMINI_API_KEY",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "AZURE_OPENAI_API_KEY",
]);

export type EnvKeySource = "user" | "project";

export function isAllowedEnvKey(
  key: string,
  source: EnvKeySource = "user",
): boolean {
  if (source === "project") return PROJECT_ENV_KEY_ALLOWLIST.has(key);
  if (USER_ENV_KEY_ALLOWLIST.has(key)) return true;
  return USER_ENV_KEY_PREFIXES.some((prefix) => key.startsWith(prefix));
}

/** Project root the local MCP server should serve. Honors CLAUDE_PROJECT_DIR
 *  and PRISM_PROJECT_DIR set by agent harnesses, else cwd. */
export function resolveServeProjectDir(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const claudeDir = env.CLAUDE_PROJECT_DIR?.trim();
  if (claudeDir) return claudeDir;
  const prismDir = env.PRISM_PROJECT_DIR?.trim();
  if (prismDir) return prismDir;
  return process.cwd();
}

function loadEnvFile(): void {
  const projectDir = resolveServeProjectDir();
  const envSources: Array<{ path: string; source: EnvKeySource }> = [
    { path: join(homedir(), ".prism", ".env"), source: "user" }, // user-local
    { path: join(process.cwd(), ".env"), source: "project" }, // project-local
    { path: join(projectDir, ".env"), source: "project" },
    { path: join(__dirname, "..", "..", "..", "..", ".env"), source: "project" }, // monorepo root
  ];
  for (const { path: envPath, source } of envSources) {
    if (!existsSync(envPath)) continue;
    try {
      const content = readFileSync(envPath, "utf-8");
      for (const line of content.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("#")) continue;
        const eqIdx = trimmed.indexOf("=");
        if (eqIdx === -1) continue;
        const key = trimmed.slice(0, eqIdx).trim();
        if (!isAllowedEnvKey(key, source)) continue;
        let val = trimmed.slice(eqIdx + 1).trim();
        if (
          (val.startsWith('"') && val.endsWith('"')) ||
          (val.startsWith("'") && val.endsWith("'"))
        )
          val = val.slice(1, -1);
        if (!process.env[key]) process.env[key] = val;
      }
    } catch {
      /* skip inaccessible files */
    }
  }
}
loadEnvFile();

interface ServeOptions {
  port?: string;
  offline?: boolean;
  /** Use the full cloud-connected server even when local project rules exist. */
  full?: boolean;
}

export async function serve(options: ServeOptions): Promise<void> {
  console.error(chalk.cyan(`◈ Prism MCP Server v${getPackageVersion()}`));
  console.error(
    chalk.dim(
      `  Env: ${process.env.MONGODB_URI || process.env.PRISM_TOKEN ? "cloud configured" : "local mode"}`,
    ),
  );

  if (options.offline) {
    await runLiteServer();
    return;
  }

  // Local-first: when the project has .prism/rules.json, serve it directly.
  // This works offline, ships with the npm CLI, and keeps project rules the
  // source of truth for modern coding agents.
  if (!options.full) {
    let localRulesPath: string | null = null;
    try {
      localRulesPath = findRulesPath(resolveServeProjectDir());
    } catch {
      localRulesPath = null;
    }
    if (localRulesPath) {
      console.error(
        chalk.dim(`  Local rules found: ${localRulesPath} — using local MCP server.`),
      );
      await runLiteServer();
      return;
    }
  }

  // --- Try full MCP server when available (cloud/DB features) ---
  const fullServer = await tryFullServer();
  if (fullServer) {
    // Keep-alive: wait for the child process to exit
    await new Promise<void>((resolve) => {
      fullServer.on("exit", (code) => {
        console.error(chalk.dim(`  MCP server exited (code ${code})`));
        resolve();
      });
    });
    return;
  }
  console.error(
    chalk.yellow(
      "  ⚠ Full MCP server unavailable, falling back to local cache.",
    ),
  );
  console.error(chalk.dim("    Run `prism sync` to populate the cache."));

  // --- Fallback: local server (project rules + cache) ---
  await runLiteServer();
}

/**
 * Try to spawn the full prism-mcp-server as a child process.
 * Relays stdin/stdout/stderr transparently.
 */
async function tryFullServer(): Promise<ChildProcess | null> {
  const scriptPath = existsSync(MCP_SERVER_BUILT)
    ? MCP_SERVER_BUILT
    : MCP_SERVER_SCRIPT;
  if (!existsSync(scriptPath)) {
    console.error(chalk.dim(`  MCP server not found at: ${scriptPath}`));
    return null;
  }

  // Detect how to run it
  let cmd: string, args: string[];
  if (scriptPath.endsWith(".ts")) {
    // Use tsx for TypeScript source
    cmd = process.execPath;
    // Find tsx CLI
    const tsxPaths = [
      join(
        __dirname,
        "..",
        "..",
        "..",
        "..",
        "node_modules",
        ".pnpm",
        "tsx@4.21.0",
        "node_modules",
        "tsx",
        "dist",
        "cli.mjs",
      ),
      join(
        __dirname,
        "..",
        "..",
        "..",
        "..",
        "node_modules",
        "tsx",
        "dist",
        "cli.mjs",
      ),
    ];
    const tsxPath = tsxPaths.find((p) => existsSync(p));
    if (!tsxPath) {
      console.error(
        chalk.dim(
          "  tsx runtime not found — MCP server requires build. Run `pnpm build`",
        ),
      );
      return null;
    }
    args = [tsxPath, scriptPath, "--standalone"];
  } else {
    cmd = process.execPath;
    args = [scriptPath, "--standalone"];
  }

  try {
    console.error(chalk.dim(`  Starting full MCP server...`));
    const child = spawn(cmd, args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env },
      cwd: join(
        __dirname,
        "..",
        "..",
        "..",
        "..",
        "apps",
        "prism-mcp-server",
      ),
    });

    // Wait for readiness (or early exit) BEFORE relaying stdin. process.stdin
    // stays paused so any MCP initialize bytes buffer until we know which
    // server will handle them.
    child.stderr!.on("data", (data: Buffer) => {
      process.stderr.write(data);
    });

    const started = await new Promise<boolean>((resolve) => {
      let settled = false;
      let stderrSeen = "";
      const onProbeData = (data: Buffer) => {
        stderrSeen += data.toString();
        if (stderrSeen.includes("Server connected and ready")) finish(true);
      };
      const finish = (value: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        child.stderr!.off("data", onProbeData);
        resolve(value);
      };
      // A child that neither exits nor reports ready within the handshake
      // window is not considered ready; fall back to the local server instead
      // of leaving a hung MCP handshake in place.
      const timeout = setTimeout(() => finish(false), 5000);
      child.stderr!.on("data", onProbeData);
      child.on("error", () => finish(false));
      child.on("exit", () => {
        // Any exit during startup means the child is not serving. Resolve
        // false even for code 0 instead of waiting on the full timeout.
        finish(false);
      });
    });

    if (!started) {
      console.error(
        chalk.dim(
          `  MCP server did not start${child.exitCode !== null ? ` (exit ${child.exitCode})` : ""}`,
        ),
      );
      try {
        child.kill();
      } catch {
        /* already exited */
      }
      return null;
    }

    // Relay stdout (JSON-RPC responses) and stdin (requests) now.
    child.stdout!.on("data", (data: Buffer) => {
      process.stdout.write(data);
    });
    process.stdin.on("data", (data: Buffer) => {
      child.stdin!.write(data);
    });
    process.stdin.resume();

    const cleanup = () => {
      child.kill();
    };
    process.on("SIGINT", cleanup);
    process.on("SIGTERM", cleanup);

    return child;
  } catch (e) {
    console.error(
      chalk.dim(
        `  Failed to start full MCP server: ${e instanceof Error ? e.message : e}`,
      ),
    );
    return null;
  }
}

/**
 * Local MCP server — reads the project's `.prism/rules.json` live plus any
 * legacy cached rules in `~/.prism/rules/rules.json`.
 */
async function runLiteServer(): Promise<void> {
  const rules: LegacyRule[] = [];
  const cacheDir = join(PRISM_DIR, "rules");

  if (existsSync(RULES_CACHE)) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(RULES_CACHE, "utf-8"));
      if (Array.isArray(parsed)) {
        rules.push(...(parsed as LegacyRule[]));
        console.error(chalk.dim(`  Loaded ${rules.length} rules from cache`));
      } else {
        console.error(chalk.dim("  Loaded 0 rules from cache"));
      }
    } catch {
      console.error(
        chalk.yellow("  ⚠ Cache corrupted, starting with empty rule set."),
      );
    }
  }

  // Ensure cache directory exists (legacy upgrade path; harmless otherwise).
  if (!existsSync(cacheDir)) {
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(RULES_CACHE, JSON.stringify(rules, null, 2));
  }

  const server = createLocalServer({
    cwd: resolveServeProjectDir(),
    legacyRules: rules,
    version: getPackageVersion(),
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(
    chalk.green("✓ Prism MCP Server running (local mode — project rules + cache)"),
  );
  console.error(
    chalk.dim(
      `  Cached rules: ${rules.length} | Project rules are read live from .prism/rules.json`,
    ),
  );
}
