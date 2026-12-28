import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  AGENT_ADAPTERS,
  SUPPORTED_AGENTS,
  defaultPrismMcpServer,
  findAgentMcpStatus,
  getAgentTarget,
  installAgentMcpConfigs,
} from "./agent-adapters.js";

const dirs: string[] = [];

function makeTmp(label: string): string {
  const dir = join(
    tmpdir(),
    `prism-agents-${label}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
  mkdirSync(dir, { recursive: true });
  dirs.push(dir);
  return dir;
}

function readJson(path: string): Record<string, any> {
  return JSON.parse(readFileSync(path, "utf8")) as Record<string, any>;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("agent adapter specs", () => {
  it("exposes canonical ids and fresh default server objects", () => {
    expect(SUPPORTED_AGENTS).toEqual(AGENT_ADAPTERS.map((spec) => spec.id));
    expect(SUPPORTED_AGENTS).toContain("claude-code");
    expect(SUPPORTED_AGENTS).toContain("cursor");
    expect(SUPPORTED_AGENTS).toContain("vscode");
    expect(SUPPORTED_AGENTS).toContain("opencode");
    expect(SUPPORTED_AGENTS).toContain("codex");
    expect(SUPPORTED_AGENTS).toContain("gemini-cli");
    expect(SUPPORTED_AGENTS).toContain("windsurf");
    expect(SUPPORTED_AGENTS).toContain("claude-desktop");

    const first = defaultPrismMcpServer();
    expect(first).toEqual({
      command: "npx",
      args: ["-y", "@prism-engine/cli", "serve"],
    });
    first.args.push("mutated");
    expect(defaultPrismMcpServer().args).toEqual([
      "-y",
      "@prism-engine/cli",
      "serve",
    ]);
  });
});

describe("installAgentMcpConfigs — project JSON adapters", () => {
  it("writes each JSON format, preserves existing content, and is idempotent", () => {
    const cwd = makeTmp("project");
    const home = makeTmp("home");

    mkdirSync(join(cwd, ".cursor"), { recursive: true });
    writeFileSync(
      join(cwd, ".cursor", "mcp.json"),
      JSON.stringify({
        mcpServers: {
          other: { command: "node", args: ["other.js"] },
        },
        cursorSetting: true,
      }),
    );
    mkdirSync(join(cwd, ".vscode"), { recursive: true });
    writeFileSync(
      join(cwd, ".vscode", "mcp.json"),
      JSON.stringify({
        inputs: [{ id: "x", type: "promptString" }],
        servers: { other: { type: "stdio", command: "node" } },
      }),
    );
    writeFileSync(
      join(cwd, "opencode.json"),
      JSON.stringify({
        $schema: "https://opencode.ai/config.json",
        theme: "dark",
        mcp: {
          servers: { other: { type: "local", command: ["node", "x.js"] } },
        },
      }),
    );
    mkdirSync(join(cwd, ".gemini"), { recursive: true });
    writeFileSync(
      join(cwd, ".gemini", "settings.json"),
      JSON.stringify({
        theme: "GitHub",
        mcpServers: { other: { command: "node", args: ["g.js"] } },
      }),
    );

    const options = {
      agents: [
        "claude-code",
        "cursor",
        "vscode",
        "opencode",
        "codex",
        "gemini-cli",
        "windsurf",
      ],
      scope: "project" as const,
      homeDir: home,
      env: {},
      platform: "linux" as const,
    };

    const first = installAgentMcpConfigs(cwd, options);
    expect(first.every((r) => !r.path || r.path.startsWith(cwd))).toBe(true);

    // Claude Code: .mcp.json
    expect(first.find((r) => r.agent === "claude-code")?.outcome).toBe(
      "created",
    );
    const claude = readJson(join(cwd, ".mcp.json"));
    expect(claude.mcpServers.prism).toEqual({
      command: "npx",
      args: ["-y", "@prism-engine/cli", "serve"],
    });

    // Cursor: existing server + keys preserved, prism updated to canonical
    expect(first.find((r) => r.agent === "cursor")?.outcome).toBe("updated");
    const cursor = readJson(join(cwd, ".cursor", "mcp.json"));
    expect(cursor.mcpServers.other).toEqual({
      command: "node",
      args: ["other.js"],
    });
    expect(cursor.cursorSetting).toBe(true);
    expect(cursor.mcpServers.prism).toEqual({
      command: "npx",
      args: ["-y", "@prism-engine/cli", "serve"],
    });

    // VS Code: servers.prism with type stdio; settings.json untouched/not used
    expect(first.find((r) => r.agent === "vscode")?.outcome).toBe("updated");
    const vscode = readJson(join(cwd, ".vscode", "mcp.json"));
    expect(vscode.inputs).toHaveLength(1);
    expect(vscode.servers.other).toEqual({ type: "stdio", command: "node" });
    expect(vscode.servers.prism).toEqual({
      type: "stdio",
      command: "npx",
      args: ["-y", "@prism-engine/cli", "serve"],
    });
    expect(existsSync(join(cwd, ".vscode", "settings.json"))).toBe(false);

    // OpenCode: mcp.servers.prism local shape; other keys preserved
    expect(first.find((r) => r.agent === "opencode")?.outcome).toBe("updated");
    const opencode = readJson(join(cwd, "opencode.json"));
    expect(opencode.$schema).toBe("https://opencode.ai/config.json");
    expect(opencode.theme).toBe("dark");
    expect(opencode.mcp.servers.other).toEqual({
      type: "local",
      command: ["node", "x.js"],
    });
    expect(opencode.mcp.servers.prism).toEqual({
      type: "local",
      command: ["npx", "-y", "@prism-engine/cli", "serve"],
      enabled: true,
    });

    // Gemini CLI: mcpServers.prism merged; other keys preserved
    expect(first.find((r) => r.agent === "gemini-cli")?.outcome).toBe(
      "updated",
    );
    const gemini = readJson(join(cwd, ".gemini", "settings.json"));
    expect(gemini.theme).toBe("GitHub");
    expect(gemini.mcpServers.other).toEqual({
      command: "node",
      args: ["g.js"],
    });
    expect(gemini.mcpServers.prism).toEqual({
      command: "npx",
      args: ["-y", "@prism-engine/cli", "serve"],
    });

    // Windsurf / Devin Local: project .devin/mcp_config.json
    expect(first.find((r) => r.agent === "windsurf")?.outcome).toBe("created");
    expect(
      readJson(join(cwd, ".devin", "mcp_config.json")).mcpServers.prism,
    ).toEqual({
      command: "npx",
      args: ["-y", "@prism-engine/cli", "serve"],
    });

    // Codex: TOML block
    expect(first.find((r) => r.agent === "codex")?.outcome).toBe("created");
    const codex = readFileSync(join(cwd, ".codex", "config.toml"), "utf8");
    expect(codex).toContain("[mcp_servers.prism]");
    expect(codex).toContain('command = "npx"');
    expect(codex).toContain('args = ["-y", "@prism-engine/cli", "serve"]');

    // No secrets in any generated config
    const generated = [
      join(cwd, ".mcp.json"),
      join(cwd, ".cursor", "mcp.json"),
      join(cwd, ".vscode", "mcp.json"),
      join(cwd, "opencode.json"),
      join(cwd, ".gemini", "settings.json"),
      join(cwd, ".devin", "mcp_config.json"),
      join(cwd, ".codex", "config.toml"),
    ].map((p) => readFileSync(p, "utf8"));
    for (const content of generated) {
      expect(content).not.toMatch(/PRISM_TOKEN|PRISM_API_KEY|MONGODB_URI/);
    }

    // Idempotent second run
    const snapshot = new Map(
      generated.map((content, i) => [i, content] as const),
    );
    const second = installAgentMcpConfigs(cwd, options);
    expect(second.every((r) => r.outcome === "unchanged")).toBe(true);
    generated.forEach((content, i) => {
      expect(content).toBe(snapshot.get(i));
    });
  });

  it("supports a custom server command/args override", () => {
    const cwd = makeTmp("custom-server");
    const [result] = installAgentMcpConfigs(cwd, {
      agents: ["claude-code"],
      homeDir: makeTmp("home"),
      env: {},
      platform: "linux",
      server: { command: "prism", args: ["serve", "--offline"] },
    });
    expect(result.outcome).toBe("created");
    expect(readJson(join(cwd, ".mcp.json")).mcpServers.prism).toEqual({
      command: "prism",
      args: ["serve", "--offline"],
    });
  });

  it("leaves malformed JSON untouched and reports invalid-json", () => {
    const cwd = makeTmp("invalid-json");
    const home = makeTmp("home");
    const broken = '{ "mcpServers": ';
    writeFileSync(join(cwd, ".mcp.json"), broken);

    mkdirSync(join(cwd, ".gemini"), { recursive: true });
    const badShape = '{ "mcpServers": [] }';
    writeFileSync(join(cwd, ".gemini", "settings.json"), badShape);

    const results = installAgentMcpConfigs(cwd, {
      agents: ["claude-code", "gemini-cli"],
      homeDir: home,
      env: {},
      platform: "linux",
    });

    const claude = results.find((r) => r.agent === "claude-code")!;
    expect(claude.outcome).toBe("invalid-json");
    expect(readFileSync(join(cwd, ".mcp.json"), "utf8")).toBe(broken);

    const gemini = results.find((r) => r.agent === "gemini-cli")!;
    expect(gemini.outcome).toBe("invalid-json");
    expect(readFileSync(join(cwd, ".gemini", "settings.json"), "utf8")).toBe(
      badShape,
    );
  });

  it("handles OpenCode JSONC by skipping instead of corrupting or shadowing it", () => {
    const cwd = makeTmp("opencode-jsonc");
    const home = makeTmp("home");
    const jsonc =
      '{\n  // user comment\n  "mcp": { "servers": {} },\n}\n';
    writeFileSync(join(cwd, "opencode.jsonc"), jsonc);

    const [result] = installAgentMcpConfigs(cwd, {
      agents: ["opencode"],
      homeDir: home,
      env: {},
      platform: "linux",
    });
    expect(result.outcome).toBe("skipped");
    expect(result.message).toMatch(/opencode\.jsonc/);
    expect(existsSync(join(cwd, "opencode.json"))).toBe(false);
    expect(readFileSync(join(cwd, "opencode.jsonc"), "utf8")).toBe(jsonc);

    const [status] = findAgentMcpStatus(cwd, {
      agents: ["opencode"],
      homeDir: home,
      env: {},
      platform: "linux",
    });
    expect(status.status).toBe("missing");
    expect(status.message).toMatch(/opencode\.jsonc/);
  });

  it("dryRun reports planned outcomes without writing files", () => {
    const cwd = makeTmp("dry-run");
    const home = makeTmp("home");
    writeFileSync(join(cwd, ".mcp.json"), "{}");

    const results = installAgentMcpConfigs(cwd, {
      agents: ["claude-code", "cursor", "codex", "claude-desktop"],
      homeDir: home,
      env: {},
      platform: "linux",
      dryRun: true,
    });

    expect(results.find((r) => r.agent === "claude-code")?.outcome).toBe(
      "updated",
    );
    expect(results.find((r) => r.agent === "cursor")?.outcome).toBe("created");
    expect(results.find((r) => r.agent === "codex")?.outcome).toBe("created");
    expect(
      results.find((r) => r.agent === "claude-desktop")?.outcome,
    ).toBe("created");

    expect(readFileSync(join(cwd, ".mcp.json"), "utf8")).toBe("{}");
    expect(existsSync(join(cwd, ".cursor", "mcp.json"))).toBe(false);
    expect(existsSync(join(cwd, ".codex", "config.toml"))).toBe(false);
    expect(
      existsSync(join(home, ".config", "Claude", "claude_desktop_config.json")),
    ).toBe(false);
  });
});

describe("installAgentMcpConfigs — Codex TOML", () => {
  it("appends the prism table while preserving existing TOML content", () => {
    const cwd = makeTmp("codex-toml");
    const home = makeTmp("home");
    mkdirSync(join(cwd, ".codex"), { recursive: true });
    const existing = [
      'model = "gpt-5"',
      "",
      "[mcp_servers.other]",
      'command = "node"',
      'args = ["other.js"]',
      "",
    ].join("\n");
    writeFileSync(join(cwd, ".codex", "config.toml"), existing);

    const options = {
      agents: ["codex"],
      homeDir: home,
      env: {},
      platform: "linux" as const,
    };
    const [first] = installAgentMcpConfigs(cwd, options);
    expect(first.outcome).toBe("updated");
    const content = readFileSync(join(cwd, ".codex", "config.toml"), "utf8");
    expect(content.startsWith(existing)).toBe(true);
    expect(content).toContain("[mcp_servers.other]");
    expect(content).toContain("[mcp_servers.prism]");
    expect(content).toContain('command = "npx"');
    expect(content).toContain('args = ["-y", "@prism-engine/cli", "serve"]');

    const [second] = installAgentMcpConfigs(cwd, options);
    expect(second.outcome).toBe("unchanged");
    expect(readFileSync(join(cwd, ".codex", "config.toml"), "utf8")).toBe(
      content,
    );
  });

  it("does not duplicate an existing custom prism section", () => {
    const cwd = makeTmp("codex-existing-prism");
    const home = makeTmp("home");
    mkdirSync(join(cwd, ".codex"), { recursive: true });
    const existing =
      '[mcp_servers.prism]\ncommand = "prism"\nargs = ["serve"]\n';
    writeFileSync(join(cwd, ".codex", "config.toml"), existing);

    const [result] = installAgentMcpConfigs(cwd, {
      agents: ["codex"],
      homeDir: home,
      env: {},
      platform: "linux",
    });
    expect(result.outcome).toBe("unchanged");
    expect(readFileSync(join(cwd, ".codex", "config.toml"), "utf8")).toBe(
      existing,
    );
  });

  it("leaves malformed TOML untouched and reports invalid-toml", () => {
    const cwd = makeTmp("codex-invalid");
    const home = makeTmp("home");
    mkdirSync(join(cwd, ".codex"), { recursive: true });
    const broken = '[mcp_servers.prism\ncommand = "npx"\n';
    writeFileSync(join(cwd, ".codex", "config.toml"), broken);

    const [result] = installAgentMcpConfigs(cwd, {
      agents: ["codex"],
      homeDir: home,
      env: {},
      platform: "linux",
    });
    expect(result.outcome).toBe("invalid-toml");
    expect(readFileSync(join(cwd, ".codex", "config.toml"), "utf8")).toBe(
      broken,
    );
  });
});

describe("installAgentMcpConfigs — scopes and platform paths", () => {
  it("resolves global paths from injected homeDir/env/platform", () => {
    const cwd = makeTmp("global");
    const home = makeTmp("home");
    const xdg = join(home, "xdg");
    const env = { XDG_CONFIG_HOME: xdg };

    const results = installAgentMcpConfigs(cwd, {
      agents: ["cursor", "vscode", "codex", "claude-desktop"],
      scope: "global",
      homeDir: home,
      env,
      platform: "linux",
    });

    const byAgent = new Map(results.map((r) => [r.agent, r]));
    expect(byAgent.get("cursor")?.path).toBe(join(home, ".cursor", "mcp.json"));
    expect(byAgent.get("vscode")?.path).toBe(
      join(xdg, "Code", "User", "mcp.json"),
    );
    expect(byAgent.get("codex")?.path).toBe(
      join(home, ".codex", "config.toml"),
    );
    expect(byAgent.get("claude-desktop")?.path).toBe(
      join(xdg, "Claude", "claude_desktop_config.json"),
    );
    for (const r of results) {
      expect(r.outcome).toBe("created");
      expect(existsSync(r.path)).toBe(true);
    }

    // VS Code global uses servers.<name> with type stdio, not settings.json
    const vscode = readJson(join(xdg, "Code", "User", "mcp.json"));
    expect(vscode.servers.prism.type).toBe("stdio");
  });

  it("honors CODEX_HOME, APPDATA on win32, and claude-desktop as global-only", () => {
    const cwd = makeTmp("env-paths");
    const home = makeTmp("home");
    const codexHome = join(home, "custom-codex");
    const appdata = join(home, "AppData", "Roaming");

    const [codex] = installAgentMcpConfigs(cwd, {
      agents: ["codex"],
      scope: "global",
      homeDir: home,
      env: { CODEX_HOME: codexHome },
      platform: "linux",
    });
    expect(codex.path).toBe(join(codexHome, "config.toml"));
    expect(existsSync(codex.path)).toBe(true);

    const [desktop] = installAgentMcpConfigs(cwd, {
      agents: ["claude-desktop"],
      homeDir: home,
      env: { APPDATA: appdata },
      platform: "win32",
    });
    expect(desktop.scope).toBe("global");
    expect(desktop.path).toBe(
      join(appdata, "Claude", "claude_desktop_config.json"),
    );
    expect(existsSync(desktop.path)).toBe(true);

    const [unsupported] = installAgentMcpConfigs(cwd, {
      agents: ["claude-desktop"],
      scope: "project",
      homeDir: home,
      env: {},
      platform: "linux",
    });
    expect(unsupported.outcome).toBe("unsupported");

    expect(
      getAgentTarget("claude-desktop", "project", cwd, {
        homeDir: home,
        env: {},
        platform: "linux",
      }),
    ).toBeNull();
  });

  it("reports unknown agents as unsupported", () => {
    const cwd = makeTmp("unknown");
    const [result] = installAgentMcpConfigs(cwd, {
      agents: ["not-a-real-agent"],
      homeDir: makeTmp("home"),
      env: {},
      platform: "linux",
    });
    expect(result.outcome).toBe("unsupported");
    expect(result.message).toMatch(/Unknown agent/);
  });
});

describe("findAgentMcpStatus", () => {
  it("reports configured/missing/invalid, detection, and global fallback", () => {
    const cwd = makeTmp("status");
    const home = makeTmp("home");

    writeFileSync(
      join(cwd, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          prism: { command: "npx", args: ["-y", "@prism-engine/cli", "serve"] },
        },
      }),
    );
    mkdirSync(join(cwd, ".gemini"), { recursive: true });
    writeFileSync(join(cwd, ".gemini", "settings.json"), "{ broken");
    mkdirSync(join(home, ".cursor"), { recursive: true });
    writeFileSync(
      join(home, ".cursor", "mcp.json"),
      JSON.stringify({
        mcpServers: { prism: { command: "npx", args: ["serve"] } },
      }),
    );

    const baseOptions = {
      homeDir: home,
      env: {},
      platform: "linux" as const,
    };

    // Default scope: project first, then global fallback finds Cursor's global config.
    const statuses = findAgentMcpStatus(cwd, {
      agents: ["claude-code", "cursor", "gemini-cli", "opencode"],
      ...baseOptions,
    });
    const byAgent = new Map(statuses.map((s) => [s.agent, s]));

    expect(byAgent.get("claude-code")).toMatchObject({
      status: "configured",
      scope: "project",
      path: join(cwd, ".mcp.json"),
      detected: true,
    });
    expect(byAgent.get("cursor")).toMatchObject({
      status: "configured",
      scope: "global",
      path: join(home, ".cursor", "mcp.json"),
      detected: true,
    });
    expect(byAgent.get("gemini-cli")).toMatchObject({
      status: "invalid",
      detected: true,
    });
    expect(byAgent.get("opencode")).toMatchObject({
      status: "missing",
      detected: false,
    });

    // Explicit project scope reports Cursor as missing in the project.
    const projectOnly = findAgentMcpStatus(cwd, {
      agents: ["cursor"],
      scope: "project",
      ...baseOptions,
    });
    expect(projectOnly[0]).toMatchObject({
      status: "missing",
      scope: "project",
      path: join(cwd, ".cursor", "mcp.json"),
    });

    // Codex malformed TOML is invalid
    mkdirSync(join(cwd, ".codex"), { recursive: true });
    writeFileSync(join(cwd, ".codex", "config.toml"), "[mcp_servers.prism\n");
    const codexStatus = findAgentMcpStatus(cwd, {
      agents: ["codex"],
      ...baseOptions,
    })[0];
    expect(codexStatus.status).toBe("invalid");
  });
});
