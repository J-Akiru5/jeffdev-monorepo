import { describe, it, expect } from "vitest";
import { isAllowedEnvKey, resolveServeProjectDir } from "./serve.js";

describe("serve env allowlist", () => {
  it("allows Prism and supported provider keys from user-owned ~/.prism/.env", () => {
    for (const key of [
      "PRISM_TOKEN",
      "PRISM_API_KEY",
      "PRISM_API_URL",
      "GEMINI_API_KEY",
      "GOOGLE_GEMINI_API_KEY",
      "MONGODB_URI",
      "SUPABASE_SERVICE_ROLE_KEY",
      "NEXT_PUBLIC_SUPABASE_URL",
      "OPENAI_API_KEY",
      "ANTHROPIC_API_KEY",
    ]) {
      expect(isAllowedEnvKey(key, "user"), key).toBe(true);
    }
  });

  it("rejects arbitrary process-influencing keys from project .env files", () => {
    for (const key of [
      "NODE_OPTIONS",
      "PATH",
      "NODE_PATH",
      "LD_PRELOAD",
      "npm_config_script_shell",
      "COMPUTERNAME",
      "HOME",
    ]) {
      expect(isAllowedEnvKey(key, "user"), key).toBe(false);
      expect(isAllowedEnvKey(key, "project"), key).toBe(false);
    }
  });

  it("project .env may only supply credentials, never endpoint/routing overrides", () => {
    for (const key of [
      "GEMINI_API_KEY",
      "OPENAI_API_KEY",
      "ANTHROPIC_API_KEY",
      "PRISM_API_KEY",
    ]) {
      expect(isAllowedEnvKey(key, "project"), key).toBe(true);
    }
    for (const key of [
      "PRISM_API_URL",
      "AZURE_OPENAI_ENDPOINT",
      "SUPABASE_URL",
      "NEXT_PUBLIC_SUPABASE_URL",
      "MONGODB_URI",
      "COSMOS_ENDPOINT",
    ]) {
      expect(isAllowedEnvKey(key, "project"), key).toBe(false);
    }
  });
});

describe("resolveServeProjectDir", () => {
  it("prefers CLAUDE_PROJECT_DIR then PRISM_PROJECT_DIR then cwd", () => {
    expect(
      resolveServeProjectDir({
        CLAUDE_PROJECT_DIR: "/claude",
        PRISM_PROJECT_DIR: "/prism",
      }),
    ).toBe("/claude");
    expect(resolveServeProjectDir({ PRISM_PROJECT_DIR: "/prism" })).toBe(
      "/prism",
    );
    expect(resolveServeProjectDir({})).toBe(process.cwd());
  });
});
