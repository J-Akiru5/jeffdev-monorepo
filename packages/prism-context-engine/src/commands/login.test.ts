import { EventEmitter } from "events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const saveConfigMock = vi.fn();
const spawnMock = vi.fn();

vi.mock("../config.js", () => ({
  saveConfig: (...args: unknown[]) => saveConfigMock(...args),
  loadConfig: () => ({}),
}));

vi.mock("child_process", () => ({
  spawn: (...args: unknown[]) => spawnMock(...args),
}));

const {
  buildBrowserCommand,
  login,
  persistAuthToken,
  validateAuthUrl,
  validateToken,
} = await import("./login.js");

const dirs: string[] = [];

function makeTmp(label: string): string {
  const dir = join(
    tmpdir(),
    `prism-login-${label}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
  mkdirSync(dir, { recursive: true });
  dirs.push(dir);
  return dir;
}

const originalApiUrl = process.env.PRISM_API_URL;

beforeEach(() => {
  saveConfigMock.mockReset();
  spawnMock.mockReset();
});

afterEach(() => {
  if (originalApiUrl === undefined) delete process.env.PRISM_API_URL;
  else process.env.PRISM_API_URL = originalApiUrl;
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("login URL validation and browser command", () => {
  it("accepts http/https URLs only", () => {
    expect(validateAuthUrl("https://prism.syntaxure.dev/auth/cli").href).toBe(
      "https://prism.syntaxure.dev/auth/cli",
    );
    expect(validateAuthUrl("http://localhost:3000/auth/cli").protocol).toBe(
      "http:",
    );
    expect(() => validateAuthUrl("javascript:alert(1)")).toThrow(/protocol/i);
    expect(() => validateAuthUrl("file:///etc/passwd")).toThrow(/protocol/i);
    expect(() => validateAuthUrl("ftp://example.com/x")).toThrow(/protocol/i);
    expect(() => validateAuthUrl("not a url")).toThrow(/Invalid/i);
  });

  it("builds argv-based browser commands without a shell string", () => {
    const url = validateAuthUrl("https://example.com/auth?x=1&y=2");

    const linux = buildBrowserCommand(url, "linux");
    expect(linux.command).toBe("xdg-open");
    expect(linux.args).toEqual([url.href]);

    const mac = buildBrowserCommand(url, "darwin");
    expect(mac.command).toBe("open");
    expect(mac.args).toEqual([url.href]);

    const win = buildBrowserCommand(url, "win32");
    expect(win.command).toBe("cmd");
    expect(win.args.slice(0, 3)).toEqual(["/c", "start", ""]);
    // URL is passed as its own quoted argv entry, preserving & literally.
    expect(win.args[3]).toBe(`"${url.href}"`);
    expect(win.options.windowsVerbatimArguments).toBe(true);
  });
});

describe("login token persistence", () => {
  it("validates tokens", () => {
    expect(validateToken("  abcdefgh1234  ")).toBe("abcdefgh1234");
    expect(() => validateToken("short")).toThrow(/too short/i);
    expect(() => validateToken("has space inside")).toThrow(/whitespace/i);
    expect(() => validateToken("   ")).toThrow(/too short/i);
  });

  it("saves the token to ~/.prism/token and config without echoing it", () => {
    const home = makeTmp("home");
    const tokenFile = persistAuthToken("  secret-token-123456  ", {
      homeDir: home,
      saveConfigFn: saveConfigMock,
    });

    expect(tokenFile.tokenFile).toBe(join(home, ".prism", "token"));
    expect(existsSync(tokenFile.tokenFile)).toBe(true);
    expect(readFileSync(tokenFile.tokenFile, "utf8")).toBe(
      "secret-token-123456\n",
    );
    expect(saveConfigMock).toHaveBeenCalledWith({ token: "secret-token-123456" });

    if (process.platform !== "win32") {
      expect(statSync(tokenFile.tokenFile).mode & 0o777).toBe(0o600);
    }
  });

  it("login({ token }) persists without printing the token", async () => {
    const home = makeTmp("login-token");
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await login({
        token: "token-from-page-98765",
        homeDir: home,
        saveConfigFn: saveConfigMock,
      });
      expect(saveConfigMock).toHaveBeenCalledWith({
        token: "token-from-page-98765",
      });
      expect(readFileSync(join(home, ".prism", "token"), "utf8")).toBe(
        "token-from-page-98765\n",
      );
      const output = logSpy.mock.calls
        .map((call) => call.map(String).join(" "))
        .join("\n");
      expect(output).toMatch(/Saved Prism credential/);
      expect(output).not.toContain("token-from-page-98765");
      expect(output).not.toContain("token-from");
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      logSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it("login({ token }) rejects an invalid token without saving", async () => {
    const home = makeTmp("login-invalid");
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await login({
        token: "short",
        homeDir: home,
        saveConfigFn: saveConfigMock,
      });
      expect(saveConfigMock).not.toHaveBeenCalled();
      expect(existsSync(join(home, ".prism", "token"))).toBe(false);
      expect(errorSpy).toHaveBeenCalled();
    } finally {
      logSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });
});

describe("login browser flow (spawn mocked)", () => {
  function mockSpawnSuccess() {
    spawnMock.mockImplementation(() => {
      const child = new EventEmitter() as EventEmitter & {
        unref: () => void;
      };
      child.unref = vi.fn();
      queueMicrotask(() => child.emit("spawn"));
      return child;
    });
  }

  it("spawns the browser opener with argv (no shell) and prints accurate instructions", async () => {
    process.env.PRISM_API_URL = "https://prism.example.test";
    mockSpawnSuccess();
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await login();
      expect(spawnMock).toHaveBeenCalledTimes(1);
      const [command, args, options] = spawnMock.mock.calls[0] as [
        string,
        string[],
        Record<string, unknown>,
      ];
      expect(options.shell).toBe(false);
      expect(Array.isArray(args)).toBe(true);
      expect(args.join(" ")).toContain("https://prism.example.test/auth/cli");
      expect(["cmd", "open", "xdg-open"]).toContain(command);
      const output = logSpy.mock.calls
        .map((call) => call.map(String).join(" "))
        .join("\n");
      expect(output).toContain("prism login --token");
    } finally {
      logSpy.mockRestore();
    }
  });

  it("refuses unsafe API URLs without spawning a process", async () => {
    process.env.PRISM_API_URL = "javascript:alert(1)";
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await login();
      expect(spawnMock).not.toHaveBeenCalled();
      expect(errorSpy).toHaveBeenCalled();
    } finally {
      logSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });
});
