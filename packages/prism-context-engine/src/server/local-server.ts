/**
 * Local MCP server (formerly the "lite" fallback server).
 *
 * Local-first and zero-network: reads the project's `.prism/rules.json`
 * (v1 rule set) and the optional legacy `~/.prism/rules/rules.json` cache,
 * then exposes modern MCP surfaces to coding agents:
 *   - tools with annotations (context, rules, checking, fixes)
 *   - resources (`prism://context`, `prism://rules`, `prism://rules.json`)
 *   - prompts (guided context / check workflows)
 *   - server instructions + SDK protocol version negotiation
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ErrorCode,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListResourcesRequestSchema,
  ListResourceTemplatesRequestSchema,
  ListToolsRequestSchema,
  McpError,
  ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { readFileSync, statSync } from "fs";
import { dirname, resolve } from "path";
import {
  buildProjectContext,
  contextToJson,
  describeRuleAppliesTo,
  estimateTokens,
  renderContextMarkdown,
  renderRuleSetMarkdown,
  selectRulesForTask,
  type ProjectContextData,
} from "../rules/context.js";
import { checkContent, fileMatchesExtensions } from "../rules/engine.js";
import { findRulesPath, loadRuleSet, ruleSeverity } from "../rules/parse.js";
import type { Finding, PrismRule, RuleSet } from "../rules/types.js";
import { getPackageVersion } from "../version.js";

export interface LegacyRule {
  _id?: string;
  id?: string;
  slug?: string;
  name?: string;
  content?: string;
  category?: string;
  priority?: number;
  tags?: string[];
  skillsContent?: string;
  pattern?: string;
  severity?: string;
  isActive?: boolean;
}

export interface LocalServerOptions {
  cwd?: string;
  legacyRules?: LegacyRule[];
  version?: string;
}

export const LOCAL_SERVER_INSTRUCTIONS = [
  "Prism Context Engine supplies this project's coding rules and design constraints.",
  "Before editing code, call get_context with the task.",
  "Read prism://context or prism://rules for the full rule set when you need it.",
  "Before finishing, call prism_check (with code or filePath) or prism_check_file and fix every blocking violation.",
].join(" ");

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

function errorResult(message: string) {
  return {
    content: [{ type: "text" as const, text: message }],
    isError: true,
  };
}

function jsonResult(payload: Record<string, unknown>) {
  return {
    content: [
      { type: "text" as const, text: JSON.stringify(payload) },
    ],
    structuredContent: payload,
  };
}

export function createLocalServer(options: LocalServerOptions = {}): Server {
  const serverCwd =
    options.cwd ??
    process.env.CLAUDE_PROJECT_DIR ??
    process.env.PRISM_PROJECT_DIR ??
    process.cwd();
  const legacyRules = options.legacyRules ?? [];
  const version = options.version ?? getPackageVersion();

  const server = new Server(
    { name: "prism-context-engine", version },
    {
      capabilities: { tools: {}, resources: {}, prompts: {} },
      instructions: LOCAL_SERVER_INSTRUCTIONS,
    },
  );

  const clientName = (): string =>
    server.getClientVersion()?.name ?? "unknown";

  function resolveStartDir(pathArg?: unknown): string {
    if (typeof pathArg !== "string" || pathArg.trim() === "") return serverCwd;
    const candidate = resolve(serverCwd, pathArg);
    try {
      if (statSync(candidate).isFile()) return dirname(candidate);
    } catch {
      // Nonexistent or unreadable — treat it as a directory path below.
    }
    return candidate;
  }

  function resolveFile(pathArg: string): string {
    return resolve(serverCwd, pathArg);
  }

  function loadContextFrom(dir: string): {
    context: ProjectContextData;
    ruleSet: RuleSet | null;
    rulesPath: string | null;
  } {
    const rulesPath = findRulesPath(dir);
    let ruleSet: RuleSet | null = null;
    if (rulesPath) {
      try {
        ruleSet = loadRuleSet(rulesPath);
      } catch {
        ruleSet = null;
      }
    }
    const context = buildProjectContext(dir, { ruleSet, rulesPath });
    return { context, ruleSet, rulesPath };
  }

  function contextForPath(pathArg?: unknown) {
    const root = resolveStartDir(pathArg);
    return loadContextFrom(root);
  }

  // ── Tools ────────────────────────────────────────────────────────────────

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      {
        name: "get_context",
        title: "Get Prism project context",
        description:
          "Get this project's Prism context before coding: stack, commands, and the rules to follow. Provide `task` to rank the most relevant rules within maxTokens.",
        annotations: { ...READ_ONLY_ANNOTATIONS, title: "Get Prism context" },
        inputSchema: {
          type: "object" as const,
          properties: {
            task: {
              type: "string",
              description: "What you are about to implement or change",
            },
            path: {
              type: "string",
              description: "Optional project directory or file to scope rules to",
            },
            maxTokens: {
              type: "number",
              description: "Approximate token budget for rules (default 4000)",
              default: 4000,
            },
            format: {
              type: "string",
              enum: ["markdown", "json"],
              description: "Response format (default markdown)",
            },
          },
        },
      },
      {
        name: "get_architectural_rules",
        title: "Get architectural rules",
        description:
          'Fetch coding standards and design rules. Provide a "task" for relevance ranking, and optionally category, tag, or maxTokens.',
        annotations: { ...READ_ONLY_ANNOTATIONS, title: "Get architectural rules" },
        inputSchema: {
          type: "object" as const,
          properties: {
            task: {
              type: "string",
              description: "Describe what you're about to code",
            },
            maxTokens: {
              type: "number",
              description: "Max tokens (default 4000)",
              default: 4000,
            },
            projectId: { type: "string", description: "Optional project ID" },
            format: {
              type: "string",
              enum: ["markdown", "json"],
              description: "Response format",
            },
            category: { type: "string", description: "Filter by category" },
            tag: { type: "string", description: "Filter by tag" },
          },
        },
      },
      {
        name: "list_rules",
        title: "List Prism rules",
        description:
          "Return the project's rule set as structured JSON with IDs, severities, instructions, and check definitions.",
        annotations: { ...READ_ONLY_ANNOTATIONS, title: "List rules" },
        inputSchema: {
          type: "object" as const,
          properties: {
            path: { type: "string", description: "Optional project directory or file" },
            category: { type: "string" },
            tag: { type: "string" },
            severity: { type: "string", enum: ["block", "warn"] },
          },
        },
      },
      {
        name: "prism_check",
        title: "Check code against Prism rules",
        description:
          "Validate code or a file on disk against the project's Prism rules. Returns structured violations with line numbers and fixes.",
        annotations: { ...READ_ONLY_ANNOTATIONS, title: "Check code" },
        inputSchema: {
          type: "object" as const,
          properties: {
            code: { type: "string", description: "Source code to validate" },
            filePath: {
              type: "string",
              description: "Path of a file to check (reads from disk when `code` is omitted)",
            },
            ruleIds: {
              type: "array",
              items: { type: "string" },
              description: "Optional specific rule IDs",
            },
            projectId: { type: "string", description: "Optional project ID" },
            category: { type: "string", description: "Optional category filter" },
          },
        },
      },
      {
        name: "prism_check_file",
        title: "Check a file against Prism rules",
        description:
          "Read a file from disk and validate it against the project's Prism rules.",
        annotations: { ...READ_ONLY_ANNOTATIONS, title: "Check file" },
        inputSchema: {
          type: "object" as const,
          properties: {
            filePath: {
              type: "string",
              description: "Path of the file to check",
            },
            ruleIds: {
              type: "array",
              items: { type: "string" },
              description: "Optional specific rule IDs",
            },
            category: { type: "string", description: "Optional category filter" },
          },
          required: ["filePath"],
        },
      },
      {
        name: "validate_code",
        title: "Validate code (alias)",
        description: "Alias for prism_check.",
        annotations: { ...READ_ONLY_ANNOTATIONS, title: "Validate code" },
        inputSchema: {
          type: "object" as const,
          properties: {
            code: { type: "string", description: "Source code to validate" },
            filePath: { type: "string" },
            ruleIds: { type: "array", items: { type: "string" } },
            projectId: { type: "string" },
            category: { type: "string" },
          },
          required: ["code"],
        },
      },
      {
        name: "get_skill",
        title: "Get skill",
        description:
          "Fetch full skill content (procedural guide with code examples) from the cached rule set by ID or name.",
        annotations: { ...READ_ONLY_ANNOTATIONS, title: "Get skill" },
        inputSchema: {
          type: "object" as const,
          properties: {
            skillId: { type: "string", description: "Skill ID or name" },
          },
          required: ["skillId"],
        },
      },
      {
        name: "list_skills",
        title: "List skills",
        description: "List available cached skill guides.",
        annotations: { ...READ_ONLY_ANNOTATIONS, title: "List skills" },
        inputSchema: { type: "object" as const, properties: {} },
      },
      {
        name: "prism_fix",
        title: "Apply automatic fix",
        description:
          "Apply an automatic fix for a code violation found by prism_check.",
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
          title: "Fix violation",
        },
        inputSchema: {
          type: "object" as const,
          properties: {
            violation: {
              type: "object",
              description: "Violation object from prism_check",
              properties: {
                ruleId: { type: "string" },
                ruleName: { type: "string" },
                pattern: { type: "string" },
                message: { type: "string" },
                severity: { type: "string" },
                line: { type: "number" },
                column: { type: "number" },
                endLine: { type: "number" },
                endColumn: { type: "number" },
                matchedText: { type: "string" },
                offending: { type: "string" },
                replacement: { type: "string" },
                suggestion: { type: "string" },
              },
              required: ["ruleId", "ruleName", "line", "column", "matchedText"],
            },
            code: { type: "string", description: "Original source code" },
          },
          required: ["violation", "code"],
        },
      },
      {
        name: "repo_extract",
        title: "Extract rules from repo scan",
        description:
          "Analyze a repository scan report and generate architectural governance rules via AI (full server only).",
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
          title: "Extract repo rules",
        },
        inputSchema: {
          type: "object" as const,
          properties: {
            scan: {
              type: "object",
              description: "Repo scan report from `prism sync --repo`",
              properties: {
                root: { type: "string" },
                namingConventions: { type: "object" },
                imports: { type: "object" },
                structure: { type: "object" },
                configs: { type: "object" },
                summary: { type: "string" },
              },
            },
            model: { type: "string", description: "Optional model override" },
          },
          required: ["scan"],
        },
      },
      {
        name: "validate_code_pattern",
        title: "Validate code (legacy pattern check)",
        description:
          "Check if code follows project architectural rules (legacy pattern-based check).",
        annotations: { ...READ_ONLY_ANNOTATIONS, title: "Validate code pattern" },
        inputSchema: {
          type: "object" as const,
          properties: {
            code: { type: "string", description: "Code snippet to validate" },
            context: { type: "string", description: "File or feature context" },
            category: { type: "string", description: "Filter by category" },
          },
          required: ["code"],
        },
      },
    ],
  }));

  // ── Tool handlers ────────────────────────────────────────────────────────

  function handleGetContext(args: Record<string, unknown>) {
    const task = typeof args.task === "string" ? args.task : undefined;
    const format = args.format === "json" ? "json" : "markdown";
    const maxTokens =
      typeof args.maxTokens === "number" ? args.maxTokens : 4000;
    const { context, ruleSet, rulesPath } = contextForPath(args.path);
    const allRules = ruleSet?.rules ?? [];
    const selected = selectRulesForTask(allRules, task, maxTokens);
    const subset: RuleSet | null = ruleSet
      ? { version: ruleSet.version, rules: selected.rules }
      : null;
    const selectedContext: ProjectContextData = {
      ...context,
      ruleSet: subset,
      ruleCount: selected.rules.length,
    };

    if (format === "json") {
      const payload = {
        ...contextToJson(selectedContext),
        rulesPath,
        meta: {
          task,
          totalRules: allRules.length,
          returnedRules: selected.rules.length,
          truncated: selected.truncated,
          usedTokens: selected.usedTokens,
          provider: clientName(),
        },
      };
      return jsonResult(payload);
    }

    let text = renderContextMarkdown(selectedContext);
    if (selected.truncated) {
      text += `\n\n_Showing ${selected.rules.length} of ${allRules.length} rules within the token budget. Call list_rules or read prism://rules for the full set._`;
    }
    if (rulesPath) {
      text += `\n\n_Rules source: \`${rulesPath}\`._`;
    }
    return { content: [{ type: "text" as const, text }] };
  }

  function handleGetArchitecturalRules(args: Record<string, unknown>) {
    const task = typeof args.task === "string" ? args.task : undefined;
    const category =
      typeof args.category === "string" ? args.category : undefined;
    const tag = typeof args.tag === "string" ? args.tag : undefined;
    const format = args.format === "json" ? "json" : "markdown";
    const maxTokens =
      typeof args.maxTokens === "number" ? args.maxTokens : 4000;

    const { ruleSet, rulesPath } = contextForPath(undefined);

    if (ruleSet) {
      let filtered = ruleSet.rules;
      if (category) filtered = filtered.filter((r) => r.category === category);
      if (tag) filtered = filtered.filter((r) => (r.tags ?? []).includes(tag));
      const selected = selectRulesForTask(filtered, task, maxTokens);
      const total = filtered.length;
      if (selected.rules.length === 0) {
        return {
          content: [
            {
              type: "text" as const,
              text: "No rules found for the requested filters. Check .prism/rules.json or run `prism init`.",
            },
          ],
        };
      }
      if (format === "json") {
        return jsonResult({
          rules: selected.rules.map((r) => ({
            id: r.id,
            name: r.id,
            category: r.category,
            severity: ruleSeverity(r),
            priority: r.priority ?? 0,
            instruction: r.instruction ?? null,
            content: r.instruction ?? r.check?.message ?? "",
            check: r.check ?? null,
            extensions: r.extensions ?? null,
            tags: r.tags ?? [],
          })),
          meta: {
            task,
            returnedRules: selected.rules.length,
            totalRules: total,
            truncated: selected.truncated,
            tokenCount: selected.usedTokens,
            source: rulesPath,
            provider: clientName(),
          },
        });
      }
      const lines = [
        "# Prism Architectural Rules",
        "",
        `**Task:** "${task || "general"}"`,
        `**Rules:** ${selected.rules.length} of ${total} (${selected.usedTokens} tokens)`,
        "",
      ];
      for (const rule of selected.rules) {
        lines.push(
          `## ${rule.id}`,
          "",
          `**Severity:** ${ruleSeverity(rule)} | **Category:** ${rule.category} | **Applies to:** ${describeRuleAppliesTo(rule)}`,
          "",
          rule.instruction ?? rule.check?.message ?? "",
          "",
        );
        if (rule.includePattern) lines.push(`Include: \`${rule.includePattern}\``, "");
        if (rule.excludePattern) lines.push(`Exclude: \`${rule.excludePattern}\``, "");
      }
      if (selected.truncated) {
        lines.push(
          `_Showing ${selected.rules.length} of ${total} rules within the token budget._`,
        );
      }
      return { content: [{ type: "text" as const, text: lines.join("\n").trimEnd() }] };
    }

    // Legacy cache fallback (rules synced from the cloud before .prism/rules.json existed).
    let filtered = legacyRules.filter((r) => r.isActive !== false);
    if (category)
      filtered = filtered.filter((r) => r.category === category);
    if (tag) filtered = filtered.filter((r) => (r.tags || []).includes(tag));
    filtered.sort((a, b) => (a.priority || 50) - (b.priority || 50));

    if (filtered.length === 0) {
      return {
        content: [
          {
            type: "text" as const,
            text: "No rules found. Run `prism init` to generate .prism/rules.json or `prism sync` to populate the cache.",
          },
        ],
      };
    }

    const keywordList = task
      ? task
          .toLowerCase()
          .split(/\s+/)
          .filter((w) => w.length > 3)
      : [];
    const scored = filtered.map((r) => {
      let score = 0;
      if (keywordList.length > 0) {
        const haystack = `${r.name ?? ""} ${r.content ?? ""}`.toLowerCase();
        for (const kw of keywordList) {
          if (haystack.includes(kw)) score += 1;
        }
      }
      return { ...r, score };
    });
    if (task) scored.sort((a, b) => b.score - a.score);

    let used = 0;
    const kept: typeof scored = [];
    for (const r of scored) {
      const tok = estimateTokens(r.content || "");
      if (used + tok <= maxTokens || kept.length < 3) {
        used += tok;
        kept.push(r);
      }
    }

    if (format === "json") {
      return jsonResult({
        rules: kept.map((r) => ({
          id: r._id || r.id || r.slug,
          name: r.name,
          priority: r.priority,
          category: r.category,
          content: r.content,
          score: r.score,
        })),
        meta: {
          task,
          returnedRules: kept.length,
          totalRules: filtered.length,
          tokenCount: used,
          provider: clientName(),
        },
      });
    }
    const text = `# Prism Architectural Rules\n\n**Task:** "${task || "general"}"\n**Rules:** ${kept.length} of ${filtered.length} (${used} tokens)\n\n${kept
      .map(
        (r) =>
          `## ${r.name}\n\n**Priority:** ${r.priority || 50} | **Category:** ${r.category || "general"}\n\n${r.content}`,
      )
      .join("\n\n---\n\n")}`;
    return { content: [{ type: "text" as const, text }] };
  }

  function handleListRules(args: Record<string, unknown>) {
    const { context, ruleSet, rulesPath } = contextForPath(args.path);
    const category =
      typeof args.category === "string" ? args.category : undefined;
    const tag = typeof args.tag === "string" ? args.tag : undefined;
    const severity =
      typeof args.severity === "string" ? args.severity : undefined;

    if (!ruleSet) {
      return jsonResult({
        source: null,
        count: 0,
        rules: [],
        note: "No .prism/rules.json found for this project. Run `prism init`.",
      });
    }

    let rules = ruleSet.rules;
    if (category) rules = rules.filter((r) => r.category === category);
    if (tag) rules = rules.filter((r) => (r.tags ?? []).includes(tag));
    if (severity) rules = rules.filter((r) => ruleSeverity(r) === severity);

    return jsonResult({
      source: rulesPath,
      ruleSetVersion: context.ruleSet?.version ?? null,
      count: rules.length,
      total: context.ruleSet?.rules.length ?? 0,
      rules: rules.map((r) => ({
        id: r.id,
        category: r.category,
        severity: ruleSeverity(r),
        instruction: r.instruction ?? null,
        extensions: r.extensions ?? null,
        includePattern: r.includePattern ?? null,
        excludePattern: r.excludePattern ?? null,
        tags: r.tags ?? [],
        priority: r.priority ?? null,
        check: r.check ?? null,
      })),
    });
  }

  function checkLegacy(
    code: string,
    args: Record<string, unknown>,
  ): Record<string, unknown> {
    const ruleIds = Array.isArray(args.ruleIds)
      ? (args.ruleIds as unknown[]).filter(
          (x): x is string => typeof x === "string",
        )
      : undefined;
    const category =
      typeof args.category === "string" ? args.category : undefined;
    let patternRules = legacyRules.filter(
      (r) => r.pattern && r.isActive !== false,
    );
    if (ruleIds && ruleIds.length > 0) {
      patternRules = patternRules.filter((r) =>
        ruleIds.includes((r._id || r.id || r.slug) as string),
      );
    }
    if (category) {
      patternRules = patternRules.filter((r) => r.category === category);
    }
    if (patternRules.length === 0) {
      return {
        status: "pass",
        violations: [],
        checkedRules: 0,
        blocking: 0,
        warnings: 0,
        source: "none",
        note: "No pattern rules in local cache. Run `prism init` or `prism sync` to populate.",
      };
    }
    const violations: Array<Record<string, unknown>> = [];
    for (const rule of patternRules) {
      const matchRuleId = rule._id || rule.id || rule.slug;
      try {
        const regex = new RegExp(rule.pattern!, "g");
        let match: RegExpExecArray | null;
        while ((match = regex.exec(code)) !== null) {
          const idx = match.index;
          const before = code.slice(0, idx);
          const lines = before.split("\n");
          const severity =
            rule.severity === "error" || rule.severity === "block"
              ? "block"
              : "warn";
          violations.push({
            ruleId: matchRuleId,
            ruleName: rule.name,
            pattern: rule.pattern,
            message: rule.content,
            severity,
            line: lines.length,
            column: (lines[lines.length - 1] || "").length + 1,
            endLine: lines.length,
            endColumn:
              (lines[lines.length - 1] || "").length + match[0].length + 1,
            matchedText: match[0],
            offending: match[0],
            suggestion: `Fix for "${rule.name}"`,
          });
          if (match.index === regex.lastIndex) regex.lastIndex++;
        }
      } catch {
        /* invalid regex — fail open */
      }
    }
    const blocking = violations.filter((v) => v.severity === "block").length;
    return {
      status: blocking > 0 ? "fail" : "pass",
      violations,
      checkedRules: patternRules.length,
      blocking,
      warnings: violations.length - blocking,
      source: "legacy-cache",
    };
  }

  /**
   * Check a code snippet when the caller did not provide a `filePath`.
   * Extension-gated rules still apply if they target common web code files;
   * path-scoped and file-name-only checks are skipped because there is no
   * real path to evaluate them against.
   */
  function checkSnippetAgainstRules(
    code: string,
    rules: PrismRule[],
  ): Finding[] {
    const commonExtensions = new Set([
      ".ts",
      ".tsx",
      ".js",
      ".jsx",
      ".mjs",
      ".cjs",
      ".vue",
      ".svelte",
      ".html",
      ".css",
      ".scss",
    ]);
    const eligible: PrismRule[] = [];
    for (const rule of rules) {
      if (rule.includePattern || rule.excludePattern) continue;
      if (
        rule.check &&
        (rule.check.type === "naming_pattern" ||
          rule.check.type === "file_placement")
      ) {
        continue;
      }
      if (
        rule.extensions &&
        rule.extensions.length > 0 &&
        !Array.from(commonExtensions).some((ext) =>
          fileMatchesExtensions(`snippet${ext}`, rule.extensions!),
        )
      ) {
        continue;
      }
      eligible.push({ ...rule, extensions: undefined });
    }
    return checkContent("snippet.tsx", code, {
      version: 1,
      rules: eligible,
    });
  }

  function handleCheck(args: Record<string, unknown>) {
    const codeArg = typeof args.code === "string" ? args.code : undefined;
    const filePathArg =
      typeof args.filePath === "string" ? args.filePath : undefined;

    if (codeArg === undefined && !filePathArg) {
      return errorResult("Error: provide `code` or `filePath`.");
    }

    const hasRealFile = Boolean(filePathArg);
    const effectivePath = filePathArg ? resolveFile(filePathArg) : null;
    let code = codeArg;
    if (code === undefined && effectivePath) {
      try {
        code = readFileSync(effectivePath, "utf8");
      } catch (err) {
        return errorResult(
          `Error: cannot read ${effectivePath}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    if (code === undefined) {
      return errorResult("Error: no code to check.");
    }

    const dir = effectivePath ? dirname(effectivePath) : resolveStartDir(undefined);
    const local = loadContextFrom(dir);
    let ruleSet = local.ruleSet;
    let rulesPath = local.rulesPath;
    let sourceType: "project" | "legacy-cache" = "project";
    if (!ruleSet) {
      // Fall back to rules from cwd, then legacy cache.
      const cwdLocal = loadContextFrom(resolveStartDir(undefined));
      if (cwdLocal.ruleSet) {
        ruleSet = cwdLocal.ruleSet;
        rulesPath = cwdLocal.rulesPath;
      } else {
        sourceType = "legacy-cache";
      }
    }

    if (!ruleSet) {
      return jsonResult({
        ...checkLegacy(code, args),
        filePath: effectivePath,
      });
    }

    const ruleIds = Array.isArray(args.ruleIds)
      ? (args.ruleIds as unknown[]).filter(
          (x): x is string => typeof x === "string",
        )
      : undefined;
    const category =
      typeof args.category === "string" ? args.category : undefined;
    let rules = ruleSet.rules;
    if (ruleIds && ruleIds.length > 0) {
      rules = rules.filter((r) => ruleIds.includes(r.id));
    }
    if (category) rules = rules.filter((r) => r.category === category);

    const projectRoot = rulesPath ? dirname(dirname(rulesPath)) : undefined;
    const findings: Finding[] = effectivePath
      ? checkContent(
          effectivePath,
          code,
          { version: ruleSet.version, rules },
          projectRoot,
        )
      : checkSnippetAgainstRules(code, rules);
    const violations = findings.map((f) => ({
      ...f,
      ruleName: f.ruleId,
      matchedText: f.offending,
      suggestion: f.replacement
        ? `Replace '${f.offending}' with '${f.replacement}'.`
        : `Remove '${f.offending}'.`,
    }));
    const blocking = violations.filter((v) => v.severity === "block").length;
    const payload = {
      status: blocking > 0 ? "fail" : "pass",
      filePath: effectivePath,
      rulesPath,
      source: sourceType,
      checkedRules: rules.length,
      blocking,
      warnings: violations.length - blocking,
      violations,
    };
    return jsonResult(payload);
  }

  function handlePrismFix(args: Record<string, unknown>) {
    const violation = args.violation as Record<string, unknown> | undefined;
    const fixCode = args.code as string | undefined;
    if (!violation || !fixCode) {
      return jsonResult({
        correctedCode: fixCode || "",
        appliedRule: "",
        confidence: 0,
        changes: [],
      });
    }

    const matchedText =
      (violation.matchedText as string) || (violation.offending as string) || "";
    const ruleName = (violation.ruleName as string) || "";
    const pattern = (violation.pattern as string) || "";
    const explicitReplacement =
      typeof violation.replacement === "string" && violation.replacement
        ? violation.replacement
        : undefined;
    let correctedCode = fixCode;
    let confidence = 0;
    const changes: Array<{ line: number; from: string; to: string }> = [];

    if (explicitReplacement && matchedText) {
      correctedCode = fixCode.split(matchedText).join(explicitReplacement);
      confidence = 0.95;
      changes.push({
        line: (violation.line as number) || 0,
        from: matchedText,
        to: explicitReplacement,
      });
    } else if (
      pattern.includes("../../apps/") ||
      pattern.includes("../apps/") ||
      matchedText.includes("../../apps/")
    ) {
      const fixed = matchedText.replace(/\.\.\/\.\.\/apps\/\w+/g, "@repo");
      correctedCode = fixCode.replace(matchedText, fixed);
      confidence = 0.95;
      changes.push({
        line: (violation.line as number) || 0,
        from: matchedText,
        to: fixed,
      });
    } else if (
      pattern.includes("style={") ||
      matchedText.includes("style={{")
    ) {
      correctedCode = fixCode.replace(
        /style=\{\{[^}]*\}\}/g,
        "{/* TODO: Replace with Tailwind classes */}",
      );
      confidence = 0.6;
      changes.push({
        line: (violation.line as number) || 0,
        from: matchedText,
        to: "{/* TODO: Tailwind */}",
      });
    } else if (
      pattern.includes("console.") ||
      matchedText.includes("console.")
    ) {
      correctedCode = fixCode.replace(
        /console\.(log|warn|error|debug|info)\([^)]*\);?/g,
        (m) => `// ${m.trim()}`,
      );
      confidence = 0.9;
      changes.push({
        line: (violation.line as number) || 0,
        from: matchedText,
        to: `// ${matchedText}`,
      });
    } else {
      const codeLines = fixCode.split("\n");
      const targetLine = ((violation.line as number) || 1) - 1;
      if (targetLine >= 0 && targetLine < codeLines.length) {
        const original = codeLines[targetLine];
        if (original !== undefined) {
          codeLines[targetLine] = `${original} // FIXME: ${ruleName}`;
          correctedCode = codeLines.join("\n");
          confidence = 0.3;
          changes.push({
            line: (violation.line as number) || 0,
            from: original,
            to: codeLines[targetLine] as string,
          });
        }
      }
    }

    return jsonResult({
      correctedCode,
      appliedRule: ruleName,
      confidence,
      changes,
    });
  }

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: rawArgs } = request.params;
    const args = (rawArgs || {}) as Record<string, unknown>;

    switch (name) {
      case "get_context":
        return handleGetContext(args);
      case "get_architectural_rules":
        return handleGetArchitecturalRules(args);
      case "list_rules":
        return handleListRules(args);
      case "prism_check":
      case "validate_code":
        return handleCheck(args);
      case "prism_check_file": {
        const filePath =
          typeof args.filePath === "string" ? args.filePath : undefined;
        if (!filePath) return errorResult("Error: filePath is required.");
        return handleCheck({ ...args, filePath, code: undefined });
      }
      case "prism_fix":
        return handlePrismFix(args);
      case "get_skill": {
        const skillId = args.skillId as string;
        if (!skillId)
          return errorResult("Error: skillId is required.");
        const doc = legacyRules.find(
          (r) =>
            r._id === skillId ||
            r.id === skillId ||
            r.slug === skillId ||
            (r.name || "").toLowerCase().includes(skillId.toLowerCase()),
        );
        if (!doc)
          return errorResult(`Skill "${skillId}" not found.`);
        const skillContent = doc.skillsContent || doc.content || "";
        return {
          content: [
            {
              type: "text" as const,
              text: `# ${doc.name}\n\n${skillContent}`,
            },
          ],
        };
      }
      case "list_skills": {
        const skills = legacyRules
          .filter((r) => r.skillsContent)
          .map((r) => ({
            id: r._id || r.id || r.slug,
            name: r.name,
            category: r.category,
          }));
        return jsonResult({ skills, count: skills.length });
      }
      case "repo_extract":
        return errorResult(
          "repo_extract requires the full MCP server with AI provider access. Run without --offline.",
        );
      case "validate_code_pattern": {
        const code = typeof args.code === "string" ? args.code : undefined;
        if (!code) return errorResult("No code provided.");
        const patternRules = legacyRules.filter(
          (r) => r.pattern && r.isActive !== false,
        );
        const v: string[] = [];
        for (const rule of patternRules) {
          try {
            if (new RegExp(rule.pattern!, "gi").test(code)) {
              v.push(
                `${rule.severity === "error" ? "❌" : "⚠️"} **${rule.name}**: ${rule.content ?? ""}`,
              );
            }
          } catch {
            /* skip */
          }
        }
        const text =
          v.length === 0
            ? "✅ No violations detected."
            : `# Code Validation Report\n\n${v.join("\n\n")}`;
        return { content: [{ type: "text" as const, text }] };
      }
      default:
        return errorResult(`Unknown tool: ${name}`);
    }
  });

  // ── Resources ────────────────────────────────────────────────────────────

  server.setRequestHandler(ListResourcesRequestSchema, async () => ({
    resources: [
      {
        uri: "prism://context",
        name: "Prism project context",
        title: "Prism project context",
        description:
          "Compact Markdown brief with project stack, commands, and rules — ideal for agent context.",
        mimeType: "text/markdown",
      },
      {
        uri: "prism://rules",
        name: "Prism rules",
        title: "Prism rules (Markdown)",
        description: "All project rules with severities and check types.",
        mimeType: "text/markdown",
      },
      {
        uri: "prism://rules.json",
        name: "Prism rules JSON",
        title: "Prism rules (JSON)",
        description: "The raw v1 .prism/rules.json rule set.",
        mimeType: "application/json",
      },
      {
        uri: "prism://project",
        name: "Prism project metadata",
        title: "Prism project metadata",
        description: "Detected stack, package manager, scripts, and rules summary.",
        mimeType: "application/json",
      },
    ],
  }));

  server.setRequestHandler(ListResourceTemplatesRequestSchema, async () => ({
    resourceTemplates: [
      {
        uriTemplate: "prism://rules/{ruleId}",
        name: "Prism rule",
        title: "Single Prism rule",
        description: "One rule by its ID, with full details and check definition.",
        mimeType: "text/markdown",
      },
    ],
  }));

  server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    const uri = request.params.uri;
    const { context, ruleSet } = loadContextFrom(serverCwd);

    if (uri === "prism://context") {
      return {
        contents: [
          {
            uri,
            mimeType: "text/markdown",
            text: renderContextMarkdown(context),
          },
        ],
      };
    }
    if (uri === "prism://rules") {
      return {
        contents: [
          {
            uri,
            mimeType: "text/markdown",
            text: renderRuleSetMarkdown(ruleSet),
          },
        ],
      };
    }
    if (uri === "prism://rules.json") {
      return {
        contents: [
          {
            uri,
            mimeType: "application/json",
            text: JSON.stringify(
              ruleSet ?? { version: 1, rules: [] },
              null,
              2,
            ),
          },
        ],
      };
    }
    if (uri === "prism://project") {
      return {
        contents: [
          {
            uri,
            mimeType: "application/json",
            text: JSON.stringify(contextToJson(context), null, 2),
          },
        ],
      };
    }
    if (uri.startsWith("prism://rules/")) {
      const ruleId = decodeURIComponent(uri.slice("prism://rules/".length));
      const rule: PrismRule | undefined = ruleSet?.rules.find(
        (r) => r.id === ruleId,
      );
      if (!rule) {
        throw new McpError(ErrorCode.InvalidParams, `Unknown Prism rule: ${ruleId}`);
      }
      const lines = [
        `# ${rule.id}`,
        "",
        `- **Severity:** ${ruleSeverity(rule)}`,
        `- **Category:** ${rule.category}`,
        `- **Applies to:** ${describeRuleAppliesTo(rule)}`,
      ];
      if (rule.includePattern) lines.push(`- **Include:** \`${rule.includePattern}\``);
      if (rule.excludePattern) lines.push(`- **Exclude:** \`${rule.excludePattern}\``);
      if (rule.tags && rule.tags.length > 0) {
        lines.push(`- **Tags:** ${rule.tags.join(", ")}`);
      }
      lines.push("");
      if (rule.instruction) lines.push(rule.instruction, "");
      if (rule.check) {
        lines.push("## Check", "", "```json", JSON.stringify(rule.check, null, 2), "```");
      }
      return {
        contents: [
          {
            uri,
            mimeType: "text/markdown",
            text: lines.join("\n"),
          },
        ],
      };
    }
    throw new McpError(ErrorCode.InvalidParams, `Unknown resource: ${uri}`);
  });

  // ── Prompts ──────────────────────────────────────────────────────────────

  server.setRequestHandler(ListPromptsRequestSchema, async () => ({
    prompts: [
      {
        name: "prism-task-context",
        title: "Load Prism context for a task",
        description:
          "Ask the agent to load the project's Prism context for a task before writing code.",
        arguments: [
          {
            name: "task",
            description: "The task you are about to work on",
            required: true,
          },
        ],
      },
      {
        name: "prism-check-file",
        title: "Check a file against Prism rules",
        description:
          "Ask the agent to validate a file with Prism and fix blocking findings.",
        arguments: [
          {
            name: "filePath",
            description: "Path to the file to check",
            required: true,
          },
        ],
      },
      {
        name: "prism-review",
        title: "Review changes with Prism",
        description:
          "Ask the agent to check its changed files against the project rules before finishing.",
        arguments: [
          {
            name: "files",
            description: "Optional comma-separated list of changed files",
            required: false,
          },
        ],
      },
    ],
  }));

  server.setRequestHandler(GetPromptRequestSchema, async (request) => {
    const { name, arguments: rawArgs } = request.params;
    const args = (rawArgs ?? {}) as Record<string, string | undefined>;

    if (name === "prism-task-context") {
      const task = args.task ?? "";
      return {
        description: "Load Prism context before coding",
        messages: [
          {
            role: "user" as const,
            content: {
              type: "text" as const,
              text: `Before editing code for this task, call the Prism \`get_context\` tool with task: "${task}". Follow every rule returned, including blocking rules.`,
            },
          },
        ],
      };
    }
    if (name === "prism-check-file") {
      const filePath = args.filePath ?? "";
      return {
        description: "Check a file with Prism",
        messages: [
          {
            role: "user" as const,
            content: {
              type: "text" as const,
              text: `Check \`${filePath}\` with the Prism \`prism_check_file\` tool. If there are blocking violations, fix them and re-check until it passes.`,
            },
          },
        ],
      };
    }
    if (name === "prism-review") {
      const files = args.files?.trim();
      return {
        description: "Review changes with Prism",
        messages: [
          {
            role: "user" as const,
            content: {
              type: "text" as const,
              text: files
                ? `Before finishing, call \`prism_check\` on these changed files: ${files}. Fix every blocking violation.`
                : "Before finishing, call the Prism `get_context` tool for this task and run `prism_check` on every file you changed. Fix every blocking violation.",
            },
          },
        ],
      };
    }
    throw new McpError(ErrorCode.InvalidParams, `Unknown prompt: ${name}`);
  });

  return server;
}
