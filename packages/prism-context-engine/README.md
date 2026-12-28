# prism-context-engine

**Prism Context Engine CLI** — local-first context governance for modern coding agents. It generates a project rule set from your own code and design tokens, enforces those rules through agent hooks, serves them live over MCP, and compiles them into the instruction files today's agents read automatically (`AGENTS.md`, `CLAUDE.md`, Cursor rules, Copilot instructions, `GEMINI.md`, Devin/Windsurf rules).

## Installation

```bash
npm install -g @prism-engine/cli
```

Requires Node.js 20+.

## Quick Start — local, zero network, zero account

```bash
# 1. Generate .prism/rules.json from your project, write native agent
#    instruction files, and wire the Claude Code / Cursor / Antigravity hooks.
prism init

# 2. Write MCP configs for your coding agents (Claude Code, Cursor, VS Code,
#    OpenCode, Codex CLI, Gemini CLI, Windsurf/Devin, Claude Desktop).
prism setup --yes

# 3. Optional: print the compact project brief for an agent shell call.
prism context --task "add a settings page"

# 4. Start the local MCP server (stdio) — or let your agent spawn it.
prism serve

# 5. Check files in CI or from an agent. --json returns machine-readable output.
prism check --json src/components/Button.tsx
```

`prism init` never touches the network: it reads your own `package.json`, CSS/SCSS/tokens, Tailwind config, and workspace manifests. It:

1. Writes `.prism/rules.json` (v1 schema). Existing rules are preserved unless you pass `--force`.
2. Wires enforcement hooks into `.claude/settings.json` (PreToolUse + PostToolUse + Stop), `.cursor/hooks.json` (afterFileEdit), and `.agents/hooks.json` (Antigravity PostToolUse).
3. Compiles the rule set into native agent instruction files (see [Native agent files](#native-agent-files)). Shared files keep your existing content; only the managed Prism block is updated. Dedicated frontmatter files (Cursor `.mdc`, Devin rule) regenerate Prism's required frontmatter while preserving body content outside the managed block. Pass `--no-context` to skip this step.
4. Adds `.prism/activity.log` to `.gitignore`.

Generated severity policy: the auto-detected token rule ships at `block` (its matches are exact hex literals lifted from your own source, so hits are real), scoped to code files (`.tsx/.jsx/.ts/.js/.html`) so your tokens' own definition lines in CSS never self-flag. The arbitrary-Tailwind-brackets rule ships at `warn` (heuristic — it may flag scaffold code) and never stops an agent's write; promote it to `"block"` in `.prism/rules.json` once you trust it.

### Synced rules from Prism Cloud (optional)

```bash
prism login --token <your-token>   # or `prism login` to open the browser
prism pull                         # writes .prism/rules.json and refreshes agent context files
```

`prism pull` fails safe: network/auth/parse errors leave your existing `.prism/rules.json` untouched. Pass `--no-context` to skip regenerating agent instruction files.

## Native agent files

`prism init`, `prism pull`, and `prism export` generate:

| Target    | File                              | Format                                                                                  |
| --------- | --------------------------------- | --------------------------------------------------------------------------------------- |
| `agents`  | `AGENTS.md`                       | Managed block (read by Codex, OpenCode, Cursor, Copilot, Zed, Windsurf/Devin, and more) |
| `claude`  | `CLAUDE.md`                       | Managed block                                                                           |
| `cursor`  | `.cursor/rules/prism.mdc`         | Frontmatter (`alwaysApply: true`) + managed block                                       |
| `copilot` | `.github/copilot-instructions.md` | Managed block                                                                           |
| `gemini`  | `GEMINI.md`                       | Managed block                                                                           |
| `devin`   | `.devin/rules/prism.md`           | Frontmatter (`trigger: always_on`) + managed block                                      |

Shared files use `<!-- prism:context:start -->` / `<!-- prism:context:end -->` markers; everything outside the markers is left untouched. Frontmatter files (Cursor `.mdc`, Devin) are Prism-owned headers: their required frontmatter is regenerated, while body content outside the markers is preserved. The generated content is deterministic and idempotent, and includes the project name/description, detected stack, key package scripts, every rule (including advisory/no-check rules that hooks cannot enforce), and the self-check command.

```bash
prism export                              # update all agent files
prism export --target cursor,claude       # update a subset
prism export --dry-run                    # preview without writing
prism export --check                      # CI drift check (exit 1 if missing/stale)
```

## MCP server for coding agents

`prism serve` is **local-first**:

- If the project has a `.prism/rules.json` (found from `cwd`, `CLAUDE_PROJECT_DIR`, or `PRISM_PROJECT_DIR`), `prism serve` runs the built-in local MCP server against it — no cloud account or network needed. Project rules are read live, so edits to `.prism/rules.json` take effect immediately.
- If no local rules exist and the monorepo's full `prism-mcp-server` is available, it spawns that; otherwise it falls back to the legacy `~/.prism/rules/rules.json` cache. Pass `--full` to prefer the full server even when local rules exist, or `--offline` to force local mode.

The local server negotiates the MCP protocol through the official SDK (up to `2025-11-25`), advertises server `instructions`, and exposes:

**Tools** (read-only annotations where applicable):

- `get_context` — project stack/commands + task-ranked rules within a token budget (`task`, `path`, `maxTokens`, `format`)
- `get_architectural_rules` — legacy-compatible rules lookup (`task`, `category`, `tag`, `maxTokens`, `format`)
- `list_rules` — structured JSON rule list (`path`, `category`, `tag`, `severity`)
- `prism_check` — run the real v1 engine on `code` and/or a `filePath`; returns blocking/warning counts and line-level violations
- `prism_check_file` — check a file on disk
- `validate_code` — alias for `prism_check`
- `prism_fix` — applies explicit replacement suggestions or safe heuristic fixes
- `get_skill`, `list_skills` — cached skill guides from legacy synced rules
- `validate_code_pattern`, `repo_extract` — legacy/full-server compatibility

**Resources**: `prism://context`, `prism://rules`, `prism://rules.json`, `prism://project`, and the template `prism://rules/{ruleId}`.

**Prompts**: `prism-task-context`, `prism-check-file`, `prism-review`.

`prism setup --yes` writes MCP configs (merged, idempotent, no secrets) for:

| Agent                        | Config file                                                            |
| ---------------------------- | ---------------------------------------------------------------------- |
| Claude Code                  | `.mcp.json` (project) or `~/.claude.json` (global)                     |
| Cursor                       | `.cursor/mcp.json` (project) or `~/.cursor/mcp.json`                   |
| VS Code / Copilot            | `.vscode/mcp.json` (`servers.prism`, `type: stdio`)                    |
| OpenCode                     | `opencode.json` (`mcp.servers.prism`, `type: local`)                   |
| Codex CLI                    | `.codex/config.toml` or `~/.codex/config.toml` (`[mcp_servers.prism]`) |
| Gemini CLI                   | `.gemini/settings.json` (`mcpServers.prism`)                           |
| Windsurf / Devin             | `.devin/mcp_config.json`                                               |
| Claude Desktop / Copilot CLI | Global config paths (only when detected or explicitly requested)       |

Options: `--yes`, `--dry-run`, `--json`, `--scope project|global`, `--agents <comma list>`. Interactive mode without `--yes` prompts per detected agent. Malformed existing configs are reported and left untouched.

## Agent hooks and `prism check`

`prism check <files...>` is the CLI lint mode (exit 1 on blocking findings, exit 0 on warnings-only/clean, exit 2 on usage/config errors). `--json` prints machine-readable results. `--rules <path>` points at a specific rules file.

`prism check --hook` reads an agent hook event from stdin and fails open on any error or skip path:

- **Claude Code**: PreToolUse (`Write|Edit|MultiEdit`), PostToolUse (`Write|Edit`), Stop gate (checks session-changed files from the transcript, falling back to a source scan). Exit 2 + correction stderr.
- **Cursor**: `.cursor/hooks.json` `afterFileEdit` (stderr correction).
- **Antigravity**: `.agents/hooks.json` PostToolUse.
- **Codex CLI `apply_patch`**: Pre/PostToolUse payloads using `*** Begin Patch` Add/Update/Delete File sections and `@@` hunks (multi-file supported), plus standard unified diffs.
- **Generic tool payloads**: tool/file aliases (`write_file`, `edit_file`, `replace`, `str_replace_editor`, `create_file`, `apply_patch`), field aliases (`path`, `filePath`, `oldText`/`newText`, `replaceAll`, `contents`/`file_text`), and cwd aliases (`workspace_roots`, `project_dir`).

Rules support these optional fields in `.prism/rules.json`:

- `extensions`: simple (`.tsx`), compound (`.test.ts`), or glob (`*.spec.ts`) — compound extensions now match correctly.
- `includePattern` / `excludePattern`: path regexes (normalized to `/`, case-sensitive) scoped to the file path.
- `tags`, `priority`: used for filtering (`list_rules`, `get_architectural_rules`) and relevance ranking.
- Inline directives in any comment syntax: `prism-disable-next-line <id|*|all>`, `prism-disable-line <id|*>`, and `prism-disable-file <id|*>` (first 3 lines) — rule IDs may be space/comma separated.

Rule check types: `forbidden_pattern`, `required_token`, `banned_import`, `arbitrary_value`, `naming_pattern`, `file_placement`, `required_import` (JS/TS, Python, Go import syntaxes).

## Commands

| Command                                                                  | Description                                                                                                                                           |
| ------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `prism init`                                                             | Local onboarding: generate `.prism/rules.json`, write native agent files, wire hooks, gitignore the activity log. `--yes`, `--force`, `--no-context`. |
| `prism setup` / `prism ide-setup`                                        | Configure local MCP server for modern agents (see above). `--yes`, `--dry-run`, `--json`, `--scope`, `--agents`.                                      |
| `prism pull`                                                             | Fetch `.prism/rules.json` from Prism Cloud for your team and refresh agent files. Fails safe. `--project`, `--yes`, `--no-context`.                   |
| `prism context`                                                          | Print the compact project context (Markdown or `--json`) for an agent. `--task`, `--max-tokens`, `--path`.                                            |
| `prism export`                                                           | Compile agent instruction files. `--target`, `--check`, `--dry-run`, `--json`, `--path`.                                                              |
| `prism serve`                                                            | Start the MCP server over stdio (local-first). `--offline`, `--full`.                                                                                 |
| `prism check <files...>`                                                 | Enforce `.prism/rules.json`. `--hook`, `--format`, `--rules`, `--json`.                                                                               |
| `prism doctor`                                                           | Health check: Node, CLI, credentials (masked), cloud, cache, local `.prism/rules.json`, agent detection, MCP config status. `--json`.                 |
| `prism status`                                                           | Quick state snapshot (credentials masked). `--json`.                                                                                                  |
| `prism login`                                                            | Open the browser for authentication, or `--token <token>` to save a credential directly.                                                              |
| `prism sync`                                                             | Sync rules, projects, brands, components from Prism Cloud. `--full`, `--repo [path]`.                                                                 |
| `prism connect`                                                          | Legacy MCP proxy helper (URL scanning is not available in this build).                                                                                |
| `prism rules list\|create\|edit\|delete`                                 | Manage cloud rules (`--json`).                                                                                                                        |
| `prism projects list\|view\|create\|delete`                              | Manage projects (`--json`).                                                                                                                           |
| `prism brands list\|view\|create\|export\|delete`                        | Manage brand profiles and export brand rules (`--format cursor\|windsurf\|vscode\|claude\|css\|tailwind`).                                            |
| `prism marketplace list\|install`                                        | Browse/install rule sets.                                                                                                                             |
| `prism kitchen analyze\|preview\|trim\|history\|optimize`                | Experimental context-budget inspection helpers (read-only analysis; does not rewrite project rules).                                                  |
| `prism telemetry`, `prism analytics`, `prism api-keys`, `prism generate` | Cloud utilities (`--json` where supported).                                                                                                           |

## Environment Variables

| Variable                                   | Description                                                                                                          |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------- |
| `PRISM_API_KEY`                            | API key from the Prism dashboard (Settings → API Keys). Used by `prism pull`.                                        |
| `PRISM_TOKEN`                              | Auth token used by cloud commands (`prism login --token` saves both `~/.prism/config.json` and `~/.prism/token`).    |
| `PRISM_API_URL`                            | Override the Prism Cloud base URL (default `https://prism.syntaxure.dev`). Used by cloud commands and `prism login`. |
| `CLAUDE_PROJECT_DIR` / `PRISM_PROJECT_DIR` | Project root the local MCP server should use when spawned by an agent.                                               |
| `PRISM_DISABLE`                            | Set to `1` to disable `prism check --hook` enforcement (and the semantic layer).                                     |
| `PRISM_STOP_SCAN_DIR`                      | Directory the Stop hook scans when no transcript is available.                                                       |
| `PRISM_GEMINI_CHECK`                       | Set to `1` to opt in to the Gemini semantic check layer (plus `GEMINI_API_KEY` or `GOOGLE_GEMINI_API_KEY`).          |
| `PRISM_GEMINI_MODEL`                       | Semantic model override (default `gemini-3.6-flash`).                                                                |
| `PRISM_GEMINI_TIMEOUT_MS`                  | Semantic layer timeout in ms (1000–29000, default 12000).                                                            |
| `PRISM_GEMINI_DEBUG`                       | Set to `1` for semantic layer debug output.                                                                          |
| `MONGODB_URI`                              | Legacy full-server env (the full MCP server uses Supabase; the local server does not need it).                       |

When spawning the full MCP server, `~/.prism/.env` may supply allowlisted Prism/provider keys (`PRISM_*`, `SUPABASE_*`, `NEXT_PUBLIC_SUPABASE_*`, `GEMINI_*`, `GOOGLE_GEMINI_*`, `OPENAI_*`, `ANTHROPIC_*`, `AZURE_OPENAI_*`, `COSMOS_*`, `UPSTASH_*`, plus the specific provider keys in `serve.ts`). Project-local `.env` files (cwd, project dir, monorepo root) may only supply credentials (`*_API_KEY`, `PRISM_TOKEN`) — never endpoint/routing overrides such as `PRISM_API_URL`, `*_ENDPOINT`, `SUPABASE_URL` or `MONGODB_URI`, and never arbitrary keys like `NODE_OPTIONS` or `PATH`.

## Local Files

Global state (shared across all projects) lives in `~/.prism/`:

```
~/.prism/
  token              # Auth token saved by `prism login --token`
  config.json        # token, apiUrl, lastSync
  rules.json         # legacy synced rule cache
  rules/rules.json   # legacy cache used only when no .prism/rules.json exists
  telemetry.json     # Token usage events
  cache/             # LRU disk cache
```

Per-project state lives in the project itself:

```
.prism/
  rules.json         # v1 rule set — generated by `prism init`, fetched by `prism pull`,
                     # enforced by `prism check` / hooks, served by `prism serve`
  config.json        # optional — apiKey/apiUrl and synced projects for `prism pull`
  activity.log       # hook audit trail (added to .gitignore by `prism init`)
AGENTS.md            # managed Prism context block (+ your own instructions)
CLAUDE.md            # managed Prism context block
.cursor/rules/prism.mdc
.github/copilot-instructions.md
GEMINI.md
.devin/rules/prism.md
```

## License

Proprietary — © 2026 Syntaxure Labs. All rights reserved. (The LICENSE file and the package.json `license` field still say MIT and are pending an update.)
