/**
 * Login Command
 *
 * - `prism login --token <token>`: validate + persist a credential without any
 *   network or browser step.
 * - `prism login`: open the browser (safely, via spawn without a shell) so the
 *   user can complete authentication and copy a token, then save it with
 *   `prism login --token <token>`.
 *
 * Credentials are stored in both `~/.prism/config.json` (read by the API
 * client) and `~/.prism/token` (read by the legacy connect/login paths), with
 * restrictive permissions on POSIX where supported.
 */

import { spawn } from "child_process";
import { randomBytes } from "crypto";
import { chmodSync, existsSync, mkdirSync, renameSync, writeFileSync } from "fs";
import { homedir } from "os";
import { dirname, join } from "path";
import chalk from "chalk";
import ora from "ora";
import { saveConfig } from "../config.js";
import { getApiOptions } from "../api.js";

export interface LoginOptions {
  token?: string;
  /** Internal/test override for the home directory used for ~/.prism/token. */
  homeDir?: string;
  /** Internal/test override for config persistence. */
  saveConfigFn?: (partial: { token: string }) => void;
}

export interface BrowserLaunch {
  command: string;
  args: string[];
  options: { windowsVerbatimArguments?: boolean };
}

export interface PersistAuthTokenOptions {
  homeDir?: string;
  /** Internal/test override for `saveConfig`. */
  saveConfigFn?: (partial: { token: string }) => void;
}

/**
 * Validate and normalize a browser/auth URL. Only http and https URLs are
 * allowed, and characters that could break out of a quoted argument are
 * rejected.
 */
export function validateAuthUrl(input: string | URL): URL {
  let parsed: URL;
  try {
    parsed = input instanceof URL ? new URL(input.href) : new URL(input);
  } catch {
    throw new Error("Invalid authentication URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(
      `Unsupported URL protocol "${parsed.protocol}" (only http/https are allowed)`,
    );
  }
  if (!parsed.hostname) {
    throw new Error("Authentication URL must include a hostname");
  }
  if (/[\u0000-\u001f\u007f"]/.test(parsed.href)) {
    throw new Error("Authentication URL contains unsafe characters");
  }
  return parsed;
}

/**
 * Build the platform-specific browser-open command as an argv array (never a
 * shell string).
 */
export function buildBrowserCommand(
  url: URL,
  platform: NodeJS.Platform = process.platform,
): BrowserLaunch {
  const safeUrl = validateAuthUrl(url);
  if (platform === "win32") {
    // cmd.exe parses its own command line even when spawn() is used without a
    // shell; quoting the URL keeps metacharacters (&, |, ^) literal, and the
    // strict URL validation above guarantees no embedded quotes/control chars.
    return {
      command: "cmd",
      args: ["/c", "start", "", `"${safeUrl.href}"`],
      options: { windowsVerbatimArguments: true },
    };
  }
  if (platform === "darwin") {
    return { command: "open", args: [safeUrl.href], options: {} };
  }
  return { command: "xdg-open", args: [safeUrl.href], options: {} };
}

async function openSystemBrowser(rawUrl: string): Promise<void> {
  const url = validateAuthUrl(rawUrl);
  const launch = buildBrowserCommand(url);
  await new Promise<void>((resolve, reject) => {
    const child = spawn(launch.command, launch.args, {
      shell: false,
      stdio: "ignore",
      detached: process.platform !== "win32",
      windowsHide: true,
      ...launch.options,
    });
    child.once("error", (err) => reject(err));
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
  });
}

/** Validate a Prism credential (trimmed, non-empty, >= 8 chars, no whitespace). */
export function validateToken(rawToken: string): string {
  const token = rawToken.trim();
  if (token.length < 8) {
    throw new Error("Token looks too short — expected at least 8 characters");
  }
  if (/\s/.test(token)) {
    throw new Error("Token must not contain whitespace");
  }
  return token;
}

function writeSecretFile(filePath: string, content: string): void {
  const dir = dirname(filePath);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const tmpPath = `${filePath}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  writeFileSync(tmpPath, content, { encoding: "utf8", mode: 0o600 });
  try {
    chmodSync(tmpPath, 0o600);
  } catch {
    /* Windows / filesystems without POSIX permissions */
  }
  renameSync(tmpPath, filePath);
  try {
    chmodSync(filePath, 0o600);
  } catch {
    /* ignore */
  }
}

/**
 * Persist a credential to ~/.prism/config.json (via saveConfig) and
 * ~/.prism/token. Returns the token file path; never echoes the token.
 */
export function persistAuthToken(
  rawToken: string,
  options: PersistAuthTokenOptions = {},
): { tokenFile: string } {
  const token = validateToken(rawToken);
  const home = options.homeDir ?? homedir();
  const tokenFile = join(home, ".prism", "token");
  writeSecretFile(tokenFile, `${token}\n`);
  const save = options.saveConfigFn ?? saveConfig;
  save({ token });
  return { tokenFile };
}

export async function login(options: LoginOptions = {}): Promise<void> {
  if (options.token !== undefined) {
    try {
      persistAuthToken(options.token, {
        homeDir: options.homeDir,
        saveConfigFn: options.saveConfigFn,
      });
      console.log(chalk.green("✓ Saved Prism credential."));
      console.log(
        chalk.dim("  Stored in ~/.prism/config.json and ~/.prism/token."),
      );
      console.log(
        chalk.dim("  Run `prism status` to verify or `prism sync` to sync cloud rules."),
      );
    } catch (error) {
      console.error(
        chalk.red(`✗ Could not save credential: ${(error as Error).message}`),
      );
    }
    return;
  }

  const spinner = ora("Opening browser for authentication...").start();
  const apiUrl = getApiOptions().apiUrl.replace(/\/+$/, "");
  const authUrl = `${apiUrl}/auth/cli`;

  try {
    validateAuthUrl(authUrl);
  } catch (error) {
    spinner.fail("Invalid Prism API URL");
    console.error(chalk.red(`  ${(error as Error).message}`));
    console.log(
      chalk.dim("  Set PRISM_API_URL to a valid http(s) URL and try again."),
    );
    return;
  }

  let browserOpened = false;
  try {
    await openSystemBrowser(authUrl);
    browserOpened = true;
    spinner.succeed("Browser opened");
  } catch {
    spinner.fail("Failed to open browser");
    console.log(chalk.yellow(`\nManually visit: ${authUrl}`));
  }

  console.log(
    chalk.cyan(
      browserOpened
        ? "\n📋 Complete authentication in your browser."
        : "\n📋 Open the URL above to authenticate.",
    ),
  );
  console.log(chalk.dim("   Copy the token shown after signing in."));
  console.log(chalk.dim("   Then save it with: prism login --token <your-token>\n"));
}
