import { describe, it, expect } from "vitest";
import { isAllowedEnvKey } from "./serve.js";

describe("serve env allowlist", () => {
  it("allows Prism and supported provider keys", () => {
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
      expect(isAllowedEnvKey(key), key).toBe(true);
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
      expect(isAllowedEnvKey(key), key).toBe(false);
    }
  });
});
