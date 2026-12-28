import { afterEach, describe, expect, it, vi } from "vitest";
import { status } from "./status.js";

const originalToken = process.env.PRISM_TOKEN;

afterEach(() => {
  if (originalToken === undefined) delete process.env.PRISM_TOKEN;
  else process.env.PRISM_TOKEN = originalToken;
});

describe("prism status secret masking", () => {
  it("never prints token prefixes or token contents in human output", async () => {
    const token = "prism-super-secret-token-123456789";
    process.env.PRISM_TOKEN = token;
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await status();
      const output = logSpy.mock.calls
        .map((call) => call.map((part) => String(part)).join(" "))
        .join("\n");
      expect(output).toMatch(/configured/);
      expect(output).not.toContain(token);
      expect(output).not.toContain(token.slice(0, 14));
      expect(output).not.toContain(token.slice(0, 8));
    } finally {
      logSpy.mockRestore();
    }
  });

  it("keeps JSON output boolean-only and free of token material", async () => {
    const token = "prism-json-secret-token-987654321";
    process.env.PRISM_TOKEN = token;
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await status({ json: true });
      const raw = logSpy.mock.calls
        .map((call) => call.map((part) => String(part)).join(" "))
        .join("\n");
      const parsed = JSON.parse(raw) as { authenticated: boolean };
      expect(parsed.authenticated).toBe(true);
      expect(raw).not.toContain(token);
      expect(raw).not.toContain(token.slice(0, 14));
      expect(raw).not.toMatch(/prism-json-secret/);
    } finally {
      logSpy.mockRestore();
    }
  });
});
