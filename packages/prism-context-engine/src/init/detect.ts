import { existsSync, readFileSync } from "fs";
import { join } from "path";

export type PackageManager = "pnpm" | "npm" | "yarn" | "bun";

export interface ProjectDetection {
  hasVue?: boolean;
  hasSvelte?: boolean;
  hasPackageJson: boolean;
  isNextjs: boolean;
  nextVersion?: string;
  router: "app" | "pages" | "both" | "none";
  hasTailwind: boolean;
  tailwindVersion?: string;
  tailwindMajor?: number;
  // Project metadata used by the agent-context renderer and MCP server.
  name?: string;
  description?: string;
  packageManager?: PackageManager;
  hasTypeScript?: boolean;
  frameworks?: string[];
  scripts?: Record<string, string>;
}

const LOCKFILES: Array<[PackageManager, string[]]> = [
  ["pnpm", ["pnpm-lock.yaml"]],
  ["yarn", ["yarn.lock"]],
  ["bun", ["bun.lock", "bun.lockb"]],
  ["npm", ["package-lock.json"]],
];

const JS_FRAMEWORK_PACKAGES: Array<[string, string]> = [
  ["next", "Next.js"],
  ["react", "React"],
  ["vue", "Vue"],
  ["nuxt", "Nuxt"],
  ["svelte", "Svelte"],
  ["@sveltejs/kit", "SvelteKit"],
  ["astro", "Astro"],
  ["@remix-run/react", "Remix"],
  ["react-native", "React Native"],
  ["expo", "Expo"],
  ["@angular/core", "Angular"],
  ["solid-js", "Solid"],
  ["express", "Express"],
  ["fastify", "Fastify"],
  ["hono", "Hono"],
  ["@nestjs/core", "NestJS"],
  ["tailwindcss", "Tailwind CSS"],
];

const NON_JS_MANIFESTS: Array<[string, string]> = [
  ["go.mod", "Go"],
  ["Cargo.toml", "Rust"],
  ["pyproject.toml", "Python"],
  ["requirements.txt", "Python"],
  ["composer.json", "PHP"],
  ["pubspec.yaml", "Dart/Flutter"],
  ["Gemfile", "Ruby"],
  ["pom.xml", "Java"],
  ["build.gradle", "Java/Kotlin"],
];

function readVersion(
  deps: Record<string, unknown> | undefined,
  name: string,
): string | undefined {
  const raw = deps?.[name];
  return typeof raw === "string" ? raw : undefined;
}

function majorVersion(range: string | undefined): number | undefined {
  if (!range) return undefined;
  const match = /(\d+)/.exec(range);
  return match ? parseInt(match[1]!, 10) : undefined;
}

function detectPackageManager(
  cwd: string,
  pkg: Record<string, unknown>,
): PackageManager | undefined {
  // The packageManager field is the most explicit declaration.
  if (typeof pkg.packageManager === "string") {
    const declared = pkg.packageManager.split("@")[0];
    if (declared === "pnpm" || declared === "yarn" || declared === "bun") {
      return declared;
    }
    if (declared === "npm") return "npm";
  }
  for (const [manager, files] of LOCKFILES) {
    if (files.some((file) => existsSync(join(cwd, file)))) return manager;
  }
  return undefined;
}

function detectFrameworks(
  deps: Record<string, unknown> | undefined,
  devDeps: Record<string, unknown> | undefined,
  cwd: string,
): string[] {
  const present = { ...(deps ?? {}), ...(devDeps ?? {}) };
  const found: string[] = [];
  for (const [pkgName, label] of JS_FRAMEWORK_PACKAGES) {
    if (pkgName in present && !found.includes(label)) found.push(label);
  }
  for (const [manifest, label] of NON_JS_MANIFESTS) {
    if (existsSync(join(cwd, manifest)) && !found.includes(label)) {
      found.push(label);
    }
  }
  if (!found.includes("TypeScript") && existsSync(join(cwd, "tsconfig.json"))) {
    found.push("TypeScript");
  }
  return found;
}

function readScripts(
  pkg: Record<string, unknown>,
): Record<string, string> | undefined {
  const raw = pkg.scripts;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const scripts: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === "string") scripts[key] = value;
  }
  return Object.keys(scripts).length > 0 ? scripts : undefined;
}

/**
 * Detect the project's stack from package.json and its own directory
 * layout — no network, no code execution. Missing/unreadable package.json
 * degrades to "nothing detected" rather than throwing, so `prism init`
 * can still fall through to the empty-case starter rules.json.
 */
export function detectProject(cwd: string): ProjectDetection {
  const frameworks = detectFrameworks(undefined, undefined, cwd);
  const pkgPath = join(cwd, "package.json");
  if (!existsSync(pkgPath)) {
    return {
      hasPackageJson: false,
      isNextjs: false,
      router: "none",
      hasTailwind: false,
      frameworks,
    };
  }

  let pkg: Record<string, unknown> = {};
  try {
    pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as Record<string, unknown>;
  } catch {
    return {
      hasPackageJson: true,
      isNextjs: false,
      router: "none",
      hasTailwind: false,
      frameworks,
    };
  }

  const deps = pkg.dependencies as Record<string, unknown> | undefined;
  const devDeps = pkg.devDependencies as Record<string, unknown> | undefined;
  const nextVersion = readVersion(deps, "next") ?? readVersion(devDeps, "next");
  const tailwindVersion =
    readVersion(deps, "tailwindcss") ?? readVersion(devDeps, "tailwindcss");

  const hasAppRouter =
    existsSync(join(cwd, "app")) || existsSync(join(cwd, "src", "app"));
  const hasPagesRouter =
    existsSync(join(cwd, "pages")) || existsSync(join(cwd, "src", "pages"));

  let router: ProjectDetection["router"] = "none";
  if (hasAppRouter && hasPagesRouter) router = "both";
  else if (hasAppRouter) router = "app";
  else if (hasPagesRouter) router = "pages";

  const hasTypeScript =
    readVersion(deps, "typescript") !== undefined ||
    readVersion(devDeps, "typescript") !== undefined ||
    existsSync(join(cwd, "tsconfig.json"));

  const detectedFrameworks = detectFrameworks(deps, devDeps, cwd);
  if (hasTypeScript && !detectedFrameworks.includes("TypeScript")) {
    detectedFrameworks.push("TypeScript");
  }

  return {
    hasPackageJson: true,
    isNextjs: nextVersion !== undefined,
    nextVersion,
    router,
    hasTailwind: tailwindVersion !== undefined,
    tailwindVersion,
    tailwindMajor: majorVersion(tailwindVersion),
    hasVue:
      readVersion(deps, "vue") !== undefined ||
      readVersion(devDeps, "vue") !== undefined,
    hasSvelte:
      readVersion(deps, "svelte") !== undefined ||
      readVersion(devDeps, "svelte") !== undefined,
    name: typeof pkg.name === "string" ? pkg.name : undefined,
    description:
      typeof pkg.description === "string" ? pkg.description : undefined,
    packageManager: detectPackageManager(cwd, pkg),
    hasTypeScript,
    frameworks: detectedFrameworks,
    scripts: readScripts(pkg),
  };
}
