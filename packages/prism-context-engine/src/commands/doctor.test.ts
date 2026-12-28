import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { doctor } from "./doctor.js";

interface Check {
  name: string;
  status: "pass" | "warn" | "fail" | "skip";
  detail: string;
  fix?: string;
}

const dirs: string[] = [];

function makeTmp(label: string): string {
  const dir = join(
    tmpdir(),
    `prism-doctor-${label}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
  mkdirSync(dir, { recursive: true });
  dirs.push(dir);
  return dir;
}

async function runDoctor(options: {
  cwd: string;
  homeDir: string;
  env?: NodeJS.ProcessEnv;
}): Promise<{ raw: string; checks: Check[] }> {
  const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    await doctor({
      json: true,
      cwd: options.cwd,
      homeDir: options.homeDir,
      env: options.env ?? {},
      platform: "linux",
      skipNetwork: true,
    });
    const raw = logSpy.mock.calls
      .map((call) => call.map((part) => String(part)).join(" "))
      .join("\n");
    const parsed = JSON.parse(raw) as { checks: Check[] };
    return { raw, checks: parsed.checks };
  } finally {
    logSpy.mockRestore();
  }
}

function findCheck(checks: Check[], name: string): Check {
  const check = checks.find((entry) => entry.name === name);
  if (!check) throw new Error(`Missing check "${name}"`);
  return check;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("prism doctor", () => {
  it("keeps the { checks: [{ name, status, detail, fix? }] } JSON shape and reports the CLI version", async () => {
    const cwd = makeTmp("shape-cwd");
    const home = makeTmp("shape-home");
    const { checks } = await runDoctor({ cwd, homeDir: home });

    expect(Array.isArray(checks)).toBe(true);
    for (const check of checks) {
      expect(typeof check.name).toBe("string");
      expect(["pass", "warn", "fail", "skip"]).toContain(check.status);
      expect(typeof check.detail).toBe("string");
      if (check.fix !== undefined) expect(typeof check.fix).toBe("string");
    }

    expect(findCheck(checks, "Prism CLI").detail).toMatch(/^v\d+\.\d+\.\d+/);
    expect(findCheck(checks, "Prism Cloud").status).toBe("skip");
  });

  it("checks local .prism/rules.json: valid passes with count and path, invalid fails, missing warns", async () => {
    const home = makeTmp("rules-home");

    const validCwd = makeTmp("rules-valid");
    mkdirSync(join(validCwd, ".prism"), { recursive: true });
    const rulesPath = join(validCwd, ".prism", "rules.json");
    writeFileSync(
      rulesPath,
      JSON.stringify({
        version: 1,
        rules: [
          {
            id: "architecture/no-any",
            category: "architecture",
            instruction: "Avoid any",
          },
        ],
      }),
    );
    const valid = await runDoctor({ cwd: validCwd, homeDir: home });
    const validCheck = findCheck(valid.checks, "Local rules");
    expect(validCheck.status).toBe("pass");
    expect(validCheck.detail).toContain("1 rule");
    expect(validCheck.detail).toContain(rulesPath);

    const invalidCwd = makeTmp("rules-invalid");
    mkdirSync(join(invalidCwd, ".prism"), { recursive: true });
    writeFileSync(join(invalidCwd, ".prism", "rules.json"), "{ not json");
    const invalid = await runDoctor({ cwd: invalidCwd, homeDir: home });
    const invalidCheck = findCheck(invalid.checks, "Local rules");
    expect(invalidCheck.status).toBe("fail");
    expect(invalidCheck.fix).toContain("prism init");

    const missingCwd = makeTmp("rules-missing");
    const missing = await runDoctor({ cwd: missingCwd, homeDir: home });
    const missingCheck = findCheck(missing.checks, "Local rules");
    expect(missingCheck.status).toBe("warn");
    expect(missingCheck.fix).toContain("prism init");
  });

  it("never prints credentials — recognizes PRISM_API_KEY and PRISM_TOKEN and labels them accurately", async () => {
    const cwd = makeTmp("creds-cwd");
    const home = makeTmp("creds-home");

    const apiKey = "sk-live-super-secret-api-key-987654321";
    const withApiKey = await runDoctor({
      cwd,
      homeDir: home,
      env: { PRISM_API_KEY: apiKey },
    });
    const keyCheck = findCheck(withApiKey.checks, "Credentials");
    expect(keyCheck.status).toBe("pass");
    expect(keyCheck.detail).toMatch(/configured/i);
    expect(keyCheck.detail).toContain("PRISM_API_KEY");
    expect(withApiKey.raw).not.toContain(apiKey);
    expect(withApiKey.raw).not.toContain(apiKey.slice(0, 14));
    expect(findCheck(withApiKey.checks, "Credential validity").status).toBe(
      "skip",
    );

    const token = "prism-bearer-secret-token-123456789";
    const withToken = await runDoctor({
      cwd,
      homeDir: home,
      env: { PRISM_TOKEN: token },
    });
    const tokenCheck = findCheck(withToken.checks, "Credentials");
    expect(tokenCheck.status).toBe("pass");
    expect(tokenCheck.detail).toMatch(/configured/i);
    expect(tokenCheck.detail).toContain("PRISM_TOKEN");
    expect(withToken.raw).not.toContain(token);
    expect(withToken.raw).not.toContain(token.slice(0, 14));

    const none = await runDoctor({ cwd, homeDir: home, env: {} });
    const noneCheck = findCheck(none.checks, "Credentials");
    expect(noneCheck.detail).toMatch(/not configured/i);
  });

  it("uses modern agent MCP config status for detection and configuration checks", async () => {
    const cwd = makeTmp("agents-cwd");
    const home = makeTmp("agents-home");
    mkdirSync(join(cwd, ".cursor"), { recursive: true });
    writeFileSync(
      join(cwd, ".cursor", "mcp.json"),
      JSON.stringify({
        mcpServers: {
          prism: {
            command: "npx",
            args: ["-y", "@prism-engine/cli", "serve"],
          },
        },
      }),
    );

    const { checks } = await runDoctor({ cwd, homeDir: home });
    const detection = findCheck(checks, "IDE detection");
    expect(detection.status).toBe("pass");
    expect(detection.detail).toContain("Cursor");

    const mcp = findCheck(checks, "MCP config");
    expect(mcp.status).toBe("pass");
    expect(mcp.detail).toContain("Cursor");
  });

  it("uses prism setup/ide-setup fix text for MCP issues and prism init for local rules", async () => {
    const cwd = makeTmp("fix-cwd");
    const home = makeTmp("fix-home");
    mkdirSync(join(cwd, ".cursor"), { recursive: true });

    const { checks } = await runDoctor({ cwd, homeDir: home });
    const mcp = findCheck(checks, "MCP config");
    expect(mcp.status).toBe("fail");
    expect(mcp.fix).toMatch(/prism setup/);
    expect(mcp.fix).toMatch(/prism ide-setup/);
    expect(mcp.fix).not.toMatch(/prism init/);

    const localRules = findCheck(checks, "Local rules");
    expect(localRules.fix).toMatch(/prism init/);
  });
});
