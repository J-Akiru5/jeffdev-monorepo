import { chmodSync, existsSync, mkdirSync, readFileSync } from "fs";
import { join } from "path";
import { homedir } from "os";
import { atomicWriteFileSync } from "./util/atomic-write.js";

const CONFIG_DIR = join(homedir(), ".prism");
const CONFIG_FILE = join(CONFIG_DIR, "config.json");

export interface PrismConfig {
  token?: string;
  apiUrl?: string;
  lastSync?: string;
}

export function loadConfig(): PrismConfig {
  try {
    if (existsSync(CONFIG_FILE)) {
      return JSON.parse(readFileSync(CONFIG_FILE, "utf-8")) as PrismConfig;
    }
  } catch {
    // ignore corrupt config
  }
  return {};
}

export function saveConfig(partial: Partial<PrismConfig>): void {
  const config = { ...loadConfig(), ...partial };
  if (!existsSync(CONFIG_DIR)) {
    mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  }
  try {
    chmodSync(CONFIG_DIR, 0o700);
  } catch {
    /* POSIX permissions unavailable (e.g. Windows) */
  }
  atomicWriteFileSync(CONFIG_FILE, JSON.stringify(config, null, 2));
  try {
    chmodSync(CONFIG_FILE, 0o600);
  } catch {
    /* ignore */
  }
}

export function isAuthenticated(): boolean {
  return !!(process.env.PRISM_TOKEN || loadConfig().token);
}
