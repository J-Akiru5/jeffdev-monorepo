import { describe, it, expect, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { findAgentMcpStatus, installAgentMcpConfigs } from "./index.js";

const dirs: string[] = [];

function makeTmp(label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `prism-toml-${label}-`));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("Codex TOML hardening", () => {
  it("reports an existing prism section without a command as invalid and leaves it untouched", () => {
    const cwd = makeTmp("cwd");
    const home = makeTmp("home");
    mkdirSync(join(cwd, ".codex"), { recursive: true });
    const existing = '[mcp_servers.prism]\nargs = ["serve"]\n';
    writeFileSync(join(cwd, ".codex", "config.toml"), existing);

    const options = {
      agents: ["codex"],
      homeDir: home,
      env: {},
      platform: "linux" as const,
    };
    const [install] = installAgentMcpConfigs(cwd, options);
    expect(install?.outcome).toBe("invalid-toml");
    expect(install?.message).toContain("missing a command");

    const [status] = findAgentMcpStatus(cwd, options);
    expect(status?.status).toBe("invalid");
  });

  it("accepts a valid custom prism table as configured", () => {
    const cwd = makeTmp("valid");
    const home = makeTmp("home");
    mkdirSync(join(cwd, ".codex"), { recursive: true });
    writeFileSync(
      join(cwd, ".codex", "config.toml"),
      '[mcp_servers.prism]\ncommand = "prism"\nargs = ["serve"]\n',
    );
    const options = {
      agents: ["codex"],
      homeDir: home,
      env: {},
      platform: "linux" as const,
    };
    const [status] = findAgentMcpStatus(cwd, options);
    expect(status?.status).toBe("configured");
    const [install] = installAgentMcpConfigs(cwd, options);
    expect(install?.outcome).toBe("unchanged");
  });

  it("does not reject a TOML file with multiline strings containing bracket text", () => {
    const cwd = makeTmp("multiline");
    const home = makeTmp("home");
    mkdirSync(join(cwd, ".codex"), { recursive: true });
    const existing = [
      'instructions = """',
      "[this is not a table header",
      "still inside the string",
      '"""',
      "",
    ].join("\n");
    writeFileSync(join(cwd, ".codex", "config.toml"), existing);

    const [install] = installAgentMcpConfigs(cwd, {
      agents: ["codex"],
      homeDir: home,
      env: {},
      platform: "linux",
    });
    expect(install?.outcome).toBe("updated");
    const [status] = findAgentMcpStatus(cwd, {
      agents: ["codex"],
      homeDir: home,
      env: {},
      platform: "linux",
    });
    expect(status?.status).toBe("configured");
  });
});
