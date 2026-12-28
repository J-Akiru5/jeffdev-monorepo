import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";

const promptYesNoMock = vi.fn();
vi.mock("../util/prompt.js", () => ({
  promptYesNo: (...args: unknown[]) => promptYesNoMock(...args),
  promptText: vi.fn(),
}));

const { ideSetup, runIdeSetup } = await import("./ide-setup.js");

const dirs: string[] = [];
let logSpy: ReturnType<typeof vi.spyOn>;

function makeTmp(label: string): string {
  const dir = join(
    tmpdir(),
    `prism-ide-setup-${label}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
  mkdirSync(dir, { recursive: true });
  dirs.push(dir);
  return dir;
}

function loggedText(): string {
  return logSpy.mock.calls
    .map((call) => call.map((part) => String(part)).join(" "))
    .join("\n");
}

beforeEach(() => {
  logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  promptYesNoMock.mockReset();
});

afterEach(() => {
  logSpy.mockRestore();
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("prism ide-setup command", () => {
  it("writes core project agent configs non-interactively without requiring login, and never writes secrets", async () => {
    const cwd = makeTmp("project");
    const home = makeTmp("home");
    const env = { PRISM_TOKEN: "secret-token-should-never-be-written" };

    const results = await runIdeSetup({
      yes: true,
      cwd,
      homeDir: home,
      env,
      platform: "linux",
    });

    const agents = results.map((r) => r.agent);
    expect(agents).toEqual(
      expect.arrayContaining([
        "claude-code",
        "cursor",
        "vscode",
        "opencode",
        "codex",
        "gemini-cli",
      ]),
    );
    expect(agents).not.toContain("claude-desktop");
    expect(results.every((r) => r.outcome === "created")).toBe(true);

    expect(existsSync(join(cwd, ".mcp.json"))).toBe(true);
    expect(existsSync(join(cwd, ".cursor", "mcp.json"))).toBe(true);
    expect(existsSync(join(cwd, ".vscode", "mcp.json"))).toBe(true);
    expect(existsSync(join(cwd, "opencode.json"))).toBe(true);
    expect(existsSync(join(cwd, ".codex", "config.toml"))).toBe(true);
    expect(existsSync(join(cwd, ".gemini", "settings.json"))).toBe(true);

    // Non-authored optional agent configs are not created
    expect(existsSync(join(cwd, ".devin", "mcp_config.json"))).toBe(false);
    expect(
      existsSync(
        join(home, ".config", "Claude", "claude_desktop_config.json"),
      ),
    ).toBe(false);

    const vscode = JSON.parse(
      readFileSync(join(cwd, ".vscode", "mcp.json"), "utf8"),
    );
    expect(vscode.servers.prism).toEqual({
      type: "stdio",
      command: "npx",
      args: ["-y", "@prism-engine/cli", "serve"],
    });
    const opencode = JSON.parse(
      readFileSync(join(cwd, "opencode.json"), "utf8"),
    );
    expect(opencode.mcp.servers.prism).toEqual({
      type: "local",
      command: ["npx", "-y", "@prism-engine/cli", "serve"],
      enabled: true,
    });
    const codex = readFileSync(join(cwd, ".codex", "config.toml"), "utf8");
    expect(codex).toContain("[mcp_servers.prism]");
    expect(codex).toContain('command = "npx"');

    for (const result of results) {
      const content = readFileSync(result.path, "utf8");
      expect(content).not.toContain("PRISM_TOKEN");
      expect(content).not.toContain(env.PRISM_TOKEN);
    }

    expect(promptYesNoMock).not.toHaveBeenCalled();
  });

  it("preserves existing config and reports invalid JSON without clobbering it", async () => {
    const cwd = makeTmp("existing");
    const home = makeTmp("home");
    mkdirSync(join(cwd, ".cursor"), { recursive: true });
    writeFileSync(
      join(cwd, ".cursor", "mcp.json"),
      JSON.stringify({
        mcpServers: { other: { command: "node", args: ["other.js"] } },
      }),
    );
    const broken = '{ "mcpServers": ';
    writeFileSync(join(cwd, ".mcp.json"), broken);

    const results = await runIdeSetup({
      yes: true,
      agents: ["claude-code", "cursor"],
      cwd,
      homeDir: home,
      env: {},
      platform: "linux",
    });

    const byAgent = new Map(results.map((r) => [r.agent, r]));
    expect(byAgent.get("claude-code")?.outcome).toBe("invalid-json");
    expect(readFileSync(join(cwd, ".mcp.json"), "utf8")).toBe(broken);

    expect(byAgent.get("cursor")?.outcome).toBe("updated");
    const cursor = JSON.parse(
      readFileSync(join(cwd, ".cursor", "mcp.json"), "utf8"),
    );
    expect(cursor.mcpServers.other).toEqual({
      command: "node",
      args: ["other.js"],
    });
    expect(cursor.mcpServers.prism.command).toBe("npx");
  });

  it("filters by the agents option and supports global scope", async () => {
    const cwd = makeTmp("filter");
    const home = makeTmp("home");

    const projectResults = await runIdeSetup({
      yes: true,
      agents: ["cursor"],
      cwd,
      homeDir: home,
      env: {},
      platform: "linux",
    });
    expect(projectResults).toHaveLength(1);
    expect(projectResults[0].path).toBe(join(cwd, ".cursor", "mcp.json"));
    expect(existsSync(join(cwd, ".mcp.json"))).toBe(false);

    const globalResults = await runIdeSetup({
      yes: true,
      agents: ["cursor"],
      scope: "global",
      cwd,
      homeDir: home,
      env: {},
      platform: "linux",
    });
    expect(globalResults).toHaveLength(1);
    expect(globalResults[0].scope).toBe("global");
    expect(globalResults[0].path).toBe(join(home, ".cursor", "mcp.json"));
    expect(existsSync(join(home, ".cursor", "mcp.json"))).toBe(true);
  });

  it("dryRun writes nothing and json output is machine-readable", async () => {
    const cwd = makeTmp("dry-run");
    const home = makeTmp("home");

    const dryResults = await runIdeSetup({
      dryRun: true,
      agents: ["claude-code"],
      cwd,
      homeDir: home,
      env: {},
      platform: "linux",
    });
    expect(dryResults[0].outcome).toBe("created");
    expect(existsSync(join(cwd, ".mcp.json"))).toBe(false);

    logSpy.mockClear();
    const cwdJson = makeTmp("json");
    await runIdeSetup({
      json: true,
      agents: ["cursor"],
      cwd: cwdJson,
      homeDir: home,
      env: {},
      platform: "linux",
    });
    expect(logSpy).toHaveBeenCalledTimes(1);
    const parsed = JSON.parse(String(logSpy.mock.calls[0][0])) as {
      results: Array<{ agent: string; outcome: string; path: string }>;
    };
    expect(parsed.results).toHaveLength(1);
    expect(parsed.results[0]).toMatchObject({
      agent: "cursor",
      outcome: "created",
      path: join(cwdJson, ".cursor", "mcp.json"),
    });
  });

  it("prompts per agent when interactive and honors answers", async () => {
    const cwd = makeTmp("interactive");
    const home = makeTmp("home");
    promptYesNoMock
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);

    const results = await runIdeSetup({
      interactive: true,
      agents: ["claude-code", "cursor"],
      cwd,
      homeDir: home,
      env: {},
      platform: "linux",
    });

    expect(promptYesNoMock).toHaveBeenCalledTimes(2);
    expect(results.map((r) => r.agent)).toEqual(["claude-code"]);
    expect(existsSync(join(cwd, ".mcp.json"))).toBe(true);
    expect(existsSync(join(cwd, ".cursor", "mcp.json"))).toBe(false);
  });

  it("configures detected global-only Claude Desktop but skips it when absent", async () => {
    const cwd = makeTmp("claude-desktop");
    const home = makeTmp("home");
    mkdirSync(join(home, ".config", "Claude"), { recursive: true });

    const results = await runIdeSetup({
      yes: true,
      agents: ["claude-desktop"],
      cwd,
      homeDir: home,
      env: {},
      platform: "linux",
    });
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({
      agent: "claude-desktop",
      scope: "global",
      outcome: "created",
      path: join(home, ".config", "Claude", "claude_desktop_config.json"),
    });
    expect(existsSync(results[0].path)).toBe(true);

    // With default selection and no Claude dir, it is not included.
    const emptyHome = makeTmp("empty-home");
    const defaultResults = await runIdeSetup({
      yes: true,
      cwd: makeTmp("empty-project"),
      homeDir: emptyHome,
      env: {},
      platform: "linux",
    });
    expect(defaultResults.map((r) => r.agent)).not.toContain(
      "claude-desktop",
    );
  });

  it("ideSetup() remains a Promise<void> CLI entry point", async () => {
    const cwd = makeTmp("void-entry");
    const home = makeTmp("home");
    const result = await ideSetup({
      yes: true,
      agents: ["cursor"],
      cwd,
      homeDir: home,
      env: {},
      platform: "linux",
    });
    expect(result).toBeUndefined();
    expect(existsSync(join(cwd, ".cursor", "mcp.json"))).toBe(true);
  });
});
