/**
 * Modern coding-agent MCP config adapters.
 *
 * Writes Prism's local-first MCP server entry into each agent's native config
 * format while preserving everything else in the file. No credentials or
 * secrets are written into agent configs — Prism's local rules engine needs
 * none, and cloud auth is read from the user's environment / ~/.prism.
 *
 * All file writes are optional (dryRun), merged, idempotent, and atomic.
 * Malformed existing files are left untouched and reported as invalid.
 */

import { existsSync, readFileSync } from "fs";
import { homedir } from "os";
import { delimiter, dirname, join } from "path";
import { atomicWriteFileSync } from "../util/atomic-write.js";

// ── Types ────────────────────────────────────────────────────────────────────

export type AgentId =
  | "claude-code"
  | "cursor"
  | "vscode"
  | "copilot-cli"
  | "opencode"
  | "codex"
  | "gemini-cli"
  | "windsurf"
  | "claude-desktop";

export type AgentScope = "project" | "global";

export type AgentConfigFormat =
  | "json-mcp-servers"
  | "json-vscode-servers"
  | "json-opencode"
  | "toml-codex";

export interface AgentPathContext {
  cwd: string;
  homeDir: string;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
}

export interface AgentSpec {
  id: AgentId;
  name: string;
  format: AgentConfigFormat;
  scopes: readonly AgentScope[];
  defaultScope: AgentScope;
  /** Project config path, relative to the project root. */
  projectPath?: string;
  /** Absolute global config path, resolved from home/env/platform. */
  globalPath?: (ctx: AgentPathContext) => string;
  /** Human-readable detection hints for docs/doctor. */
  detectionHints: readonly string[];
  /** Whether the agent appears to be present for this project/user. */
  detect: (ctx: AgentPathContext) => boolean;
}

export interface AgentTarget {
  agent: AgentId;
  name: string;
  scope: AgentScope;
  path: string;
  format: AgentConfigFormat;
}

export interface PrismMcpServer {
  command: string;
  args: string[];
}

export type AgentInstallOutcome =
  | "created"
  | "updated"
  | "unchanged"
  | "skipped"
  | "invalid-json"
  | "invalid-toml"
  | "unsupported";

export interface AgentInstallResult {
  agent: AgentId;
  path: string;
  scope: AgentScope;
  outcome: AgentInstallOutcome;
  message?: string;
}

export interface InstallAgentMcpOptions {
  agents?: readonly string[];
  scope?: AgentScope;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  dryRun?: boolean;
  server?: { command: string; args: string[] };
}

export interface AgentMcpStatusOptions {
  agents?: readonly string[];
  scope?: AgentScope;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}

export interface AgentMcpStatusEntry {
  agent: AgentId;
  name: string;
  scope: AgentScope;
  path: string;
  status: "configured" | "missing" | "invalid";
  detected: boolean;
  message?: string;
}

// ── Default MCP server definition ────────────────────────────────────────────

export const DEFAULT_PRISM_MCP_COMMAND = "npx";
export const DEFAULT_PRISM_MCP_ARGS: readonly string[] = [
  "-y",
  "@prism-engine/cli",
  "serve",
];

/**
 * Return a fresh copy of the default Prism MCP server entry. Tests or callers
 * can override command/args (for example pointing at a locally built binary)
 * without mutating shared state.
 */
export function defaultPrismMcpServer(
  overrides: Partial<PrismMcpServer> = {},
): PrismMcpServer {
  return {
    command: overrides.command ?? DEFAULT_PRISM_MCP_COMMAND,
    args: [...(overrides.args ?? DEFAULT_PRISM_MCP_ARGS)],
  };
}

function normalizeServer(
  server: { command: string; args: string[] } | undefined,
): PrismMcpServer {
  if (!server) return defaultPrismMcpServer();
  return { command: server.command, args: [...server.args] };
}

// ── Path / detection helpers ─────────────────────────────────────────────────

function xdgConfigHome(ctx: AgentPathContext): string {
  return ctx.env.XDG_CONFIG_HOME || join(ctx.homeDir, ".config");
}

function appDataDir(ctx: AgentPathContext): string {
  return ctx.env.APPDATA || join(ctx.homeDir, "AppData", "Roaming");
}

function vscodeUserDir(ctx: AgentPathContext): string {
  if (ctx.platform === "win32") {
    return join(appDataDir(ctx), "Code", "User");
  }
  if (ctx.platform === "darwin") {
    return join(ctx.homeDir, "Library", "Application Support", "Code", "User");
  }
  return join(xdgConfigHome(ctx), "Code", "User");
}

function cursorAppDir(ctx: AgentPathContext): string {
  if (ctx.platform === "win32") return join(appDataDir(ctx), "Cursor");
  if (ctx.platform === "darwin") {
    return join(ctx.homeDir, "Library", "Application Support", "Cursor");
  }
  return join(xdgConfigHome(ctx), "Cursor");
}

function windsurfAppDir(ctx: AgentPathContext): string {
  if (ctx.platform === "win32") return join(appDataDir(ctx), "Windsurf");
  if (ctx.platform === "darwin") {
    return join(ctx.homeDir, "Library", "Application Support", "Windsurf");
  }
  return join(xdgConfigHome(ctx), "Windsurf");
}

function claudeDesktopConfigPath(ctx: AgentPathContext): string {
  if (ctx.platform === "win32") {
    return join(appDataDir(ctx), "Claude", "claude_desktop_config.json");
  }
  if (ctx.platform === "darwin") {
    return join(
      ctx.homeDir,
      "Library",
      "Application Support",
      "Claude",
      "claude_desktop_config.json",
    );
  }
  return join(xdgConfigHome(ctx), "Claude", "claude_desktop_config.json");
}

function codexHome(ctx: AgentPathContext): string {
  return ctx.env.CODEX_HOME || join(ctx.homeDir, ".codex");
}

function opencodeGlobalDir(ctx: AgentPathContext): string {
  return join(xdgConfigHome(ctx), "opencode");
}

function pathExists(...paths: string[]): boolean {
  return paths.some((p) => existsSync(p));
}

function isBinaryOnPath(ctx: AgentPathContext, name: string): boolean {
  const pathValue = ctx.env.PATH ?? ctx.env.Path ?? "";
  if (!pathValue) return false;
  const dirs = pathValue
    .split(delimiter)
    .map((d) => d.replace(/^"|"$/g, ""))
    .filter(Boolean);
  const candidates =
    ctx.platform === "win32"
      ? [
          name,
          ...(ctx.env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM")
            .split(";")
            .filter(Boolean)
            .map((ext) => `${name}${ext}`),
        ]
      : [name];
  for (const dir of dirs) {
    for (const candidate of candidates) {
      try {
        if (existsSync(join(dir, candidate))) return true;
      } catch {
        /* ignore malformed PATH entries */
      }
    }
  }
  return false;
}

// ── Adapter table ────────────────────────────────────────────────────────────

export const AGENT_ADAPTERS: readonly AgentSpec[] = [
  {
    id: "claude-code",
    name: "Claude Code",
    format: "json-mcp-servers",
    scopes: ["project", "global"],
    defaultScope: "project",
    projectPath: ".mcp.json",
    globalPath: (ctx) => join(ctx.homeDir, ".claude.json"),
    detectionHints: ["~/.claude/", "~/.claude.json", ".claude/", ".mcp.json"],
    detect: (ctx) =>
      pathExists(
        join(ctx.cwd, ".claude"),
        join(ctx.cwd, ".mcp.json"),
        join(ctx.homeDir, ".claude"),
        join(ctx.homeDir, ".claude.json"),
      ) || isBinaryOnPath(ctx, "claude"),
  },
  {
    id: "cursor",
    name: "Cursor",
    format: "json-mcp-servers",
    scopes: ["project", "global"],
    defaultScope: "project",
    projectPath: ".cursor/mcp.json",
    globalPath: (ctx) => join(ctx.homeDir, ".cursor", "mcp.json"),
    detectionHints: ["~/.cursor/", ".cursor/"],
    detect: (ctx) =>
      pathExists(
        join(ctx.cwd, ".cursor"),
        join(ctx.homeDir, ".cursor"),
        cursorAppDir(ctx),
      ) || isBinaryOnPath(ctx, "cursor"),
  },
  {
    id: "vscode",
    name: "VS Code",
    format: "json-vscode-servers",
    scopes: ["project", "global"],
    defaultScope: "project",
    projectPath: ".vscode/mcp.json",
    globalPath: (ctx) => join(vscodeUserDir(ctx), "mcp.json"),
    detectionHints: [".vscode/", "Code/User/"],
    detect: (ctx) =>
      pathExists(join(ctx.cwd, ".vscode"), vscodeUserDir(ctx)) ||
      isBinaryOnPath(ctx, "code"),
  },
  {
    id: "copilot-cli",
    name: "GitHub Copilot CLI",
    format: "json-mcp-servers",
    scopes: ["global"],
    defaultScope: "global",
    globalPath: (ctx) => join(ctx.homeDir, ".copilot", "mcp-config.json"),
    detectionHints: ["~/.copilot/"],
    detect: (ctx) =>
      pathExists(join(ctx.homeDir, ".copilot")) ||
      isBinaryOnPath(ctx, "copilot"),
  },
  {
    id: "opencode",
    name: "OpenCode",
    format: "json-opencode",
    scopes: ["project", "global"],
    defaultScope: "project",
    projectPath: "opencode.json",
    globalPath: (ctx) => join(opencodeGlobalDir(ctx), "opencode.json"),
    detectionHints: ["opencode.json", "opencode.jsonc", "~/.config/opencode/"],
    detect: (ctx) =>
      pathExists(
        join(ctx.cwd, "opencode.json"),
        join(ctx.cwd, "opencode.jsonc"),
        opencodeGlobalDir(ctx),
      ) || isBinaryOnPath(ctx, "opencode"),
  },
  {
    id: "codex",
    name: "Codex CLI",
    format: "toml-codex",
    scopes: ["project", "global"],
    defaultScope: "project",
    projectPath: ".codex/config.toml",
    globalPath: (ctx) => join(codexHome(ctx), "config.toml"),
    detectionHints: [".codex/config.toml", "~/.codex/config.toml", "$CODEX_HOME"],
    detect: (ctx) =>
      pathExists(join(ctx.cwd, ".codex"), codexHome(ctx)) ||
      isBinaryOnPath(ctx, "codex"),
  },
  {
    id: "gemini-cli",
    name: "Gemini CLI",
    format: "json-mcp-servers",
    scopes: ["project", "global"],
    defaultScope: "project",
    projectPath: ".gemini/settings.json",
    globalPath: (ctx) => join(ctx.homeDir, ".gemini", "settings.json"),
    detectionHints: [".gemini/", "~/.gemini/"],
    detect: (ctx) =>
      pathExists(join(ctx.cwd, ".gemini"), join(ctx.homeDir, ".gemini")) ||
      isBinaryOnPath(ctx, "gemini"),
  },
  {
    id: "windsurf",
    name: "Windsurf / Devin",
    format: "json-mcp-servers",
    scopes: ["project", "global"],
    defaultScope: "project",
    projectPath: ".devin/mcp_config.json",
    globalPath: (ctx) =>
      join(ctx.homeDir, ".codeium", "windsurf", "mcp_config.json"),
    detectionHints: [".devin/", "~/.codeium/windsurf/"],
    detect: (ctx) =>
      pathExists(
        join(ctx.cwd, ".devin"),
        join(ctx.homeDir, ".codeium", "windsurf"),
        windsurfAppDir(ctx),
      ) || isBinaryOnPath(ctx, "windsurf"),
  },
  {
    id: "claude-desktop",
    name: "Claude Desktop",
    format: "json-mcp-servers",
    scopes: ["global"],
    defaultScope: "global",
    globalPath: (ctx) => claudeDesktopConfigPath(ctx),
    detectionHints: ["Claude/claude_desktop_config.json"],
    detect: (ctx) => pathExists(dirname(claudeDesktopConfigPath(ctx))),
  },
];

const AGENT_BY_ID = new Map<string, AgentSpec>(
  AGENT_ADAPTERS.map((spec) => [spec.id, spec]),
);

const AGENT_ALIASES: Readonly<Record<string, AgentId>> = {
  claude: "claude-code",
  "claude-code": "claude-code",
  cursor: "cursor",
  vscode: "vscode",
  "vs-code": "vscode",
  copilot: "copilot-cli",
  "github-copilot": "copilot-cli",
  "copilot-cli": "copilot-cli",
  opencode: "opencode",
  codex: "codex",
  "codex-cli": "codex",
  gemini: "gemini-cli",
  "gemini-cli": "gemini-cli",
  windsurf: "windsurf",
  devin: "windsurf",
  "claude-desktop": "claude-desktop",
};

/** Canonical agent ids, in table order, for docs/CLI --targets validation. */
export const SUPPORTED_AGENTS: readonly AgentId[] = AGENT_ADAPTERS.map(
  (spec) => spec.id,
);

export function getAgentSpec(id: string): AgentSpec | undefined {
  const normalized = AGENT_ALIASES[id.trim().toLowerCase()] ?? id.trim().toLowerCase();
  return AGENT_BY_ID.get(normalized);
}

function resolveRequestedAgents(
  agents: readonly string[] | undefined,
): Array<{ raw: string; spec: AgentSpec | undefined }> {
  if (!agents || agents.length === 0) {
    return AGENT_ADAPTERS.map((spec) => ({ raw: spec.id, spec }));
  }
  return agents.map((raw) => ({ raw, spec: getAgentSpec(raw) }));
}

function buildContext(
  cwd: string,
  options: {
    homeDir?: string;
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
  },
): AgentPathContext {
  return {
    cwd,
    homeDir: options.homeDir ?? homedir(),
    env: options.env ?? process.env,
    platform: options.platform ?? process.platform,
  };
}

function resolveSpecPath(
  spec: AgentSpec,
  scope: AgentScope,
  ctx: AgentPathContext,
): string | null {
  if (scope === "project") {
    return spec.projectPath ? join(ctx.cwd, spec.projectPath) : null;
  }
  return spec.globalPath ? spec.globalPath(ctx) : null;
}

/** Resolve the MCP config target (path/format) for an agent and scope. */
export function getAgentTarget(
  agent: string,
  scope: AgentScope | undefined,
  cwd: string,
  options: {
    homeDir?: string;
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
  } = {},
): AgentTarget | null {
  const spec = getAgentSpec(agent);
  if (!spec) return null;
  const ctx = buildContext(cwd, options);
  const resolvedScope = scope ?? spec.defaultScope;
  if (!spec.scopes.includes(resolvedScope)) return null;
  const path = resolveSpecPath(spec, resolvedScope, ctx);
  if (!path) return null;
  return {
    agent: spec.id,
    name: spec.name,
    scope: resolvedScope,
    path,
    format: spec.format,
  };
}

/** Names of agents that appear to be installed/present in this project or home. */
export function detectAgents(
  cwd: string,
  options: Omit<AgentMcpStatusOptions, "agents" | "scope"> = {},
): AgentId[] {
  const ctx = buildContext(cwd, options);
  return AGENT_ADAPTERS.filter((spec) => spec.detect(ctx)).map(
    (spec) => spec.id,
  );
}

// ── JSON helpers ─────────────────────────────────────────────────────────────

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function jsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    return a.every((value, index) => jsonEqual(value, b[index]));
  }
  if (isPlainObject(a)) {
    if (!isPlainObject(b)) return false;
    const aKeys = Object.keys(a);
    const bKeys = Object.keys(b);
    if (aKeys.length !== bKeys.length) return false;
    return aKeys.every(
      (key) =>
        Object.prototype.hasOwnProperty.call(b, key) &&
        jsonEqual(a[key], b[key]),
    );
  }
  return false;
}

function desiredJsonEntry(
  format: Exclude<AgentConfigFormat, "toml-codex">,
  server: PrismMcpServer,
): Record<string, unknown> {
  switch (format) {
    case "json-vscode-servers":
      return {
        type: "stdio",
        command: server.command,
        args: [...server.args],
      };
    case "json-opencode":
      return {
        type: "local",
        command: [server.command, ...server.args],
        enabled: true,
      };
    case "json-mcp-servers":
    default:
      return {
        command: server.command,
        args: [...server.args],
      };
  }
}

function containerKeys(format: Exclude<AgentConfigFormat, "toml-codex">): string[] {
  switch (format) {
    case "json-vscode-servers":
      return ["servers"];
    case "json-opencode":
      return ["mcp", "servers"];
    case "json-mcp-servers":
    default:
      return ["mcpServers"];
  }
}

function opencodeJsoncPath(filePath: string): string {
  return filePath.replace(/\.json$/i, ".jsonc");
}

function getOrCreateContainer(
  root: Record<string, unknown>,
  keys: string[],
): Record<string, unknown> | { error: string } {
  let current = root;
  for (const key of keys) {
    const existing = current[key];
    if (existing === undefined) {
      const created: Record<string, unknown> = {};
      current[key] = created;
      current = created;
    } else if (isPlainObject(existing)) {
      current = existing;
    } else {
      return { error: `Expected "${key}" to be an object` };
    }
  }
  return current;
}

function installJsonConfig(
  filePath: string,
  format: Exclude<AgentConfigFormat, "toml-codex">,
  server: PrismMcpServer,
  dryRun: boolean,
): { outcome: AgentInstallOutcome; message?: string } {
  const existed = existsSync(filePath);

  // OpenCode: never create opencode.json when the user has opencode.jsonc.
  if (format === "json-opencode" && !existed) {
    const jsoncPath = opencodeJsoncPath(filePath);
    if (existsSync(jsoncPath)) {
      return {
        outcome: "skipped",
        message: `Found ${jsoncPath}; JSONC files are not modified automatically. Add mcp.servers.prism manually.`,
      };
    }
  }

  let root: Record<string, unknown> = {};
  if (existed) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(filePath, "utf8"));
    } catch {
      return {
        outcome: "invalid-json",
        message: `Existing file is not valid JSON — left untouched.`,
      };
    }
    if (!isPlainObject(parsed)) {
      return {
        outcome: "invalid-json",
        message: "Existing config root is not a JSON object — left untouched.",
      };
    }
    root = parsed;
  }

  const container = getOrCreateContainer(root, containerKeys(format));
  if ("error" in container) {
    return {
      outcome: "invalid-json",
      message: `${container.error} — left untouched.`,
    };
  }

  const desired = desiredJsonEntry(format, server);
  if (jsonEqual(container.prism, desired)) {
    return { outcome: "unchanged" };
  }

  container.prism = desired;
  if (!dryRun) {
    atomicWriteFileSync(filePath, `${JSON.stringify(root, null, 2)}\n`);
  }
  return { outcome: existed ? "updated" : "created" };
}

// ── TOML helpers (Codex CLI) ─────────────────────────────────────────────────

const CODEX_PRISM_HEADER_RE =
  /^\[[ \t]*mcp_servers[ \t]*\.[ \t]*(?:prism|"prism"|'prism')[ \t]*\][ \t]*(?:#.*)?$/;

function tomlString(value: string): string {
  // JSON string escaping is valid TOML basic-string syntax for the values we
  // emit (and JSON.stringify never emits the disallowed "\/" escape).
  return JSON.stringify(value);
}

function hasCodexPrismSection(content: string): boolean {
  return content
    .split(/\r?\n/)
    .some((line) => CODEX_PRISM_HEADER_RE.test(line.trim()));
}

/**
 * Lightweight TOML sanity check without a TOML dependency. Catches the
 * malformed table headers / duplicate prism tables we care about; valid TOML
 * is never rejected.
 */
function validateTomlLite(content: string): string | null {
  const lines = content.split(/\r?\n/);
  let prismHeaders = 0;
  let inMultiline: '"""' | "'''" | null = null;
  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i] ?? "";
    const trimmed = rawLine.trim();
    if (inMultiline) {
      if (trimmed.includes(inMultiline)) inMultiline = null;
      continue;
    }
    if (trimmed.length === 0 || trimmed.startsWith("#")) continue;
    for (const delimiter of ['"""', "'''"] as const) {
      const occurrences = trimmed.split(delimiter).length - 1;
      if (occurrences % 2 === 1) inMultiline = delimiter;
    }
    if (inMultiline) continue;
    if (trimmed.startsWith("[")) {
      const isArrayTable = /^\[\[[^[\]]+\]\]\s*(?:#.*)?$/.test(trimmed);
      const isTable = /^\[[^[\]]+\]\s*(?:#.*)?$/.test(trimmed);
      if (!isArrayTable && !isTable) {
        return `Malformed TOML table header on line ${i + 1}`;
      }
      if (CODEX_PRISM_HEADER_RE.test(trimmed)) {
        prismHeaders++;
        if (prismHeaders > 1) {
          return "Duplicate [mcp_servers.prism] table";
        }
      }
    }
  }
  return null;
}

function extractCodexPrismSection(content: string): string | null {
  const lines = content.split(/\r?\n/);
  let inside = false;
  const section: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!inside) {
      if (CODEX_PRISM_HEADER_RE.test(trimmed)) {
        inside = true;
        section.push(line);
      }
      continue;
    }
    if (/^\[/.test(trimmed)) break;
    section.push(line);
  }
  return inside ? section.join("\n") : null;
}

function validateCodexPrismSection(section: string): string | null {
  const hasCommand =
    /^\s*command\s*=\s*(?:"[^"]+"|'[^']+')\s*(?:#.*)?$/m.test(section);
  if (!hasCommand) return "[mcp_servers.prism] is missing a command";
  const argsMatch =
    /^\s*args\s*=\s*\[([\s\S]*?)\]\s*(?:#.*)?$/m.exec(section);
  if (!argsMatch) return "[mcp_servers.prism] is missing args";
  const strings = argsMatch[1]!.match(/(?:"[^"]*"|'[^']*')/g) ?? [];
  if (strings.length === 0) return "[mcp_servers.prism] args is empty";
  return null;
}

function installTomlConfig(
  filePath: string,
  server: PrismMcpServer,
  dryRun: boolean,
): { outcome: AgentInstallOutcome; message?: string } {
  const existed = existsSync(filePath);
  let existing = "";
  if (existed) {
    try {
      existing = readFileSync(filePath, "utf8");
    } catch (err) {
      return {
        outcome: "invalid-toml",
        message: `Could not read existing file: ${(err as Error).message}`,
      };
    }
    const validationError = validateTomlLite(existing);
    if (validationError) {
      return {
        outcome: "invalid-toml",
        message: `${validationError} — left untouched.`,
      };
    }
    if (hasCodexPrismSection(existing)) {
      const section = extractCodexPrismSection(existing);
      const sectionError = section
        ? validateCodexPrismSection(section)
        : "missing [mcp_servers.prism]";
      if (sectionError) {
        return {
          outcome: "invalid-toml",
          message: `${sectionError} — left untouched.`,
        };
      }
      return { outcome: "unchanged" };
    }
  }

  const eol = existing.includes("\r\n") ? "\r\n" : "\n";
  const block = [
    "[mcp_servers.prism]",
    `command = ${tomlString(server.command)}`,
    `args = [${server.args.map(tomlString).join(", ")}]`,
  ].join(eol) + eol;

  let content: string;
  if (!existed || existing.trim().length === 0) {
    content = block;
  } else if (!/\r?\n$/.test(existing)) {
    content = existing + eol + eol + block;
  } else if (!/(?:\r?\n){2}$/.test(existing)) {
    content = existing + eol + block;
  } else {
    content = existing + block;
  }

  if (!dryRun) {
    atomicWriteFileSync(filePath, content);
  }
  return { outcome: existed ? "updated" : "created" };
}

// ── Install ──────────────────────────────────────────────────────────────────

/**
 * Install Prism's MCP server entry into each agent's native config.
 *
 * - `agents` omitted/empty: all adapters in the table.
 * - `scope` omitted: per-agent default (project for project-capable agents,
 *   global for global-only agents such as Claude Desktop).
 * - `dryRun: true`: computes/report the planned outcome without writing.
 * - `homeDir`/`env`/`platform` let tests run hermetically.
 */
export function installAgentMcpConfigs(
  cwd: string,
  options: InstallAgentMcpOptions = {},
): AgentInstallResult[] {
  const ctx = buildContext(cwd, options);
  const server = normalizeServer(options.server);
  const dryRun = options.dryRun === true;
  const results: AgentInstallResult[] = [];

  for (const { raw, spec } of resolveRequestedAgents(options.agents)) {
    if (!spec) {
      results.push({
        agent: raw as AgentId,
        path: "",
        scope: options.scope ?? "project",
        outcome: "unsupported",
        message: `Unknown agent "${raw}". Supported: ${SUPPORTED_AGENTS.join(", ")}`,
      });
      continue;
    }

    const scope = options.scope ?? spec.defaultScope;
    if (!spec.scopes.includes(scope)) {
      results.push({
        agent: spec.id,
        path: "",
        scope,
        outcome: "unsupported",
        message: `${spec.name} only supports ${spec.scopes.join("/")} configuration`,
      });
      continue;
    }

    const path = resolveSpecPath(spec, scope, ctx);
    if (!path) {
      results.push({
        agent: spec.id,
        path: "",
        scope,
        outcome: "unsupported",
        message: `No ${scope} config path available for ${spec.name}`,
      });
      continue;
    }

    const res =
      spec.format === "toml-codex"
        ? installTomlConfig(path, server, dryRun)
        : installJsonConfig(path, spec.format, server, dryRun);
    results.push({
      agent: spec.id,
      path,
      scope,
      outcome: res.outcome,
      ...(res.message ? { message: res.message } : {}),
    });
  }

  return results;
}

// ── Status (read-only) ───────────────────────────────────────────────────────

function hasValidCommand(entry: Record<string, unknown>): boolean {
  const command = entry.command;
  if (typeof command === "string") return command.trim().length > 0;
  if (Array.isArray(command)) {
    return (
      command.length > 0 &&
      typeof command[0] === "string" &&
      command[0].trim().length > 0
    );
  }
  return false;
}

function isValidPrismEntry(entry: unknown): entry is Record<string, unknown> {
  return isPlainObject(entry) && hasValidCommand(entry);
}

function inspectJsonStatus(
  filePath: string,
  format: Exclude<AgentConfigFormat, "toml-codex">,
): { status: "configured" | "missing" | "invalid"; message?: string } {
  if (!existsSync(filePath)) {
    if (format === "json-opencode") {
      const jsoncPath = opencodeJsoncPath(filePath);
      if (existsSync(jsoncPath)) {
        return {
          status: "missing",
          message: `${jsoncPath} exists; JSONC is not checked automatically`,
        };
      }
    }
    return { status: "missing" };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return { status: "invalid", message: "Invalid JSON" };
  }
  if (!isPlainObject(parsed)) {
    return { status: "invalid", message: "Config root must be a JSON object" };
  }

  if (format === "json-opencode") {
    const mcp = parsed.mcp;
    if (mcp === undefined) return { status: "missing" };
    if (!isPlainObject(mcp)) {
      return { status: "invalid", message: '"mcp" must be an object' };
    }
    const servers = mcp.servers;
    if (servers !== undefined && !isPlainObject(servers)) {
      return { status: "invalid", message: '"mcp.servers" must be an object' };
    }
    const entry = isPlainObject(servers) ? servers.prism : undefined;
    if (isValidPrismEntry(entry)) return { status: "configured" };
    if (entry !== undefined && !isPlainObject(entry)) {
      return {
        status: "invalid",
        message: '"mcp.servers.prism" must be an object',
      };
    }
    // Older OpenCode configs placed servers directly under mcp.
    if (isValidPrismEntry(mcp.prism)) {
      return { status: "configured", message: "Legacy mcp.prism entry" };
    }
    return { status: "missing" };
  }

  const key = containerKeys(format)[0]!;
  const container = parsed[key];
  if (container === undefined) return { status: "missing" };
  if (!isPlainObject(container)) {
    return { status: "invalid", message: `"${key}" must be an object` };
  }
  const entry = container.prism;
  if (entry === undefined) return { status: "missing" };
  if (!isValidPrismEntry(entry)) {
    return {
      status: "invalid",
      message: '"prism" entry must be an object with a command',
    };
  }
  return { status: "configured" };
}

function inspectTomlStatus(
  filePath: string,
): { status: "configured" | "missing" | "invalid"; message?: string } {
  if (!existsSync(filePath)) return { status: "missing" };
  let content: string;
  try {
    content = readFileSync(filePath, "utf8");
  } catch (err) {
    return {
      status: "invalid",
      message: `Could not read config: ${(err as Error).message}`,
    };
  }
  const validationError = validateTomlLite(content);
  if (validationError) return { status: "invalid", message: validationError };
  if (hasCodexPrismSection(content)) {
    const section = extractCodexPrismSection(content);
    const sectionError = section
      ? validateCodexPrismSection(section)
      : "missing [mcp_servers.prism]";
    if (sectionError) return { status: "invalid", message: sectionError };
    return { status: "configured" };
  }
  return { status: "missing" };
}

interface ScopeStatus {
  scope: AgentScope;
  path: string;
  status: "configured" | "missing" | "invalid";
  message?: string;
}

function inspectScope(
  spec: AgentSpec,
  scope: AgentScope,
  ctx: AgentPathContext,
): ScopeStatus {
  if (!spec.scopes.includes(scope)) {
    return {
      scope,
      path: "",
      status: "missing",
      message: `${spec.name} does not support ${scope} configuration`,
    };
  }
  const path = resolveSpecPath(spec, scope, ctx);
  if (!path) {
    return {
      scope,
      path: "",
      status: "missing",
      message: `No ${scope} config path available`,
    };
  }
  const res =
    spec.format === "toml-codex"
      ? inspectTomlStatus(path)
      : inspectJsonStatus(path, spec.format);
  return { scope, path, ...res };
}

/**
 * Read-only MCP configuration status for each agent. When `scope` is omitted,
 * the agent's default scope is checked first and the other supported scope is
 * used as a fallback (so a globally-configured agent still reports configured
 * from a project check).
 */
export function findAgentMcpStatus(
  cwd: string,
  options: AgentMcpStatusOptions = {},
): AgentMcpStatusEntry[] {
  const ctx = buildContext(cwd, options);
  const entries: AgentMcpStatusEntry[] = [];

  for (const { raw, spec } of resolveRequestedAgents(options.agents)) {
    if (!spec) {
      entries.push({
        agent: raw as AgentId,
        name: raw,
        scope: options.scope ?? "project",
        path: "",
        status: "missing",
        detected: false,
        message: `Unknown agent "${raw}"`,
      });
      continue;
    }

    const detected = spec.detect(ctx);

    if (options.scope) {
      const res = inspectScope(spec, options.scope, ctx);
      entries.push({
        agent: spec.id,
        name: spec.name,
        detected,
        ...res,
      });
      continue;
    }

    const scopes: AgentScope[] = [
      spec.defaultScope,
      ...spec.scopes.filter((s) => s !== spec.defaultScope),
    ];
    let configured: ScopeStatus | null = null;
    let invalid: ScopeStatus | null = null;
    let defaultStatus: ScopeStatus | null = null;
    for (const scope of scopes) {
      const res = inspectScope(spec, scope, ctx);
      if (scope === spec.defaultScope) defaultStatus = res;
      if (res.status === "configured") {
        configured = res;
        break;
      }
      if (res.status === "invalid" && !invalid) invalid = res;
    }
    const chosen = configured ?? invalid ?? defaultStatus!;
    entries.push({
      agent: spec.id,
      name: spec.name,
      detected,
      ...chosen,
    });
  }

  return entries;
}
