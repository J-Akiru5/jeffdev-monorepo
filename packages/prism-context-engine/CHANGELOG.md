# Changelog - Prism Context Engine CLI

All notable changes to the Prism CLI will be documented in this file.

## [1.3.0] - 2026-12-28

### Added

- **Native agent context files.** `prism init` and `prism pull` now compile the project context and rules into files today's coding agents load automatically: `AGENTS.md`, `CLAUDE.md`, `.cursor/rules/prism.mdc`, `.github/copilot-instructions.md`, `GEMINI.md`, and `.devin/rules/prism.md`. Shared files use managed `<!-- prism:context:start -->` / `<!-- prism:context:end -->` blocks so hand-written instructions are preserved; frontmatter files are generated for Cursor and Devin. `prism init --no-context` / `prism pull --no-context` opt out.
- **`prism export`** — regenerate agent instruction files on demand. Supports `--target agents,claude,cursor,copilot,gemini,devin|all`, `--dry-run`, `--json`, and `--check` (CI drift check; exit 1 when a file is missing or stale).
- **`prism context`** — print the compact project brief (project metadata, stack, package-manager commands, rules, self-check) as Markdown or `--json`, with `--task` relevance ranking and `--max-tokens` budgeting.
- **Modern local MCP server for `prism serve`.** Uses the SDK's protocol negotiation (up to MCP `2025-11-25`), exposes server `instructions`, reads `.prism/rules.json` live from the project (local-first; `.prism/rules.json` wins over spawning the monorepo full server, pass `--full` to force it), and falls back to the legacy `~/.prism/rules/rules.json` cache only when no project rules exist.
- **MCP resources, prompts and structured tools.** `prism://context`, `prism://rules`, `prism://rules.json`, `prism://project`, and `prism://rules/{ruleId}` resources; `prism-task-context`, `prism-check-file`, and `prism-review` prompts; `get_context`, `list_rules`, `prism_check_file`, and `list_skills` tools alongside the existing tools, with read-only annotations and `structuredContent` for check/rule JSON.
- **Modern agent MCP setup.** `prism setup` (alias for `prism ide-setup`) now writes correct, merged MCP configs for Claude Code (`.mcp.json`), Cursor (`.cursor/mcp.json`), VS Code/Copilot (`.vscode/mcp.json`), OpenCode (`opencode.json`), Codex CLI (`.codex/config.toml` or global), Gemini CLI (`.gemini/settings.json`), Windsurf/Devin (`.devin/mcp_config.json`), Claude Desktop and Copilot CLI. Supports `--yes`, `--dry-run`, `--json`, `--scope project|global`, and `--agents`. No cloud login required.
- **Richer hook payload support.** `prism check --hook` now understands Codex `apply_patch` (Add/Update/Delete File, `@@` hunks, pure insertions, multi-file patches) plus unified diffs, generic edit/write tool aliases (`write_file`, `edit_file`, `replace`, `str_replace_editor`, `create_file`), field aliases (`path`, `filePath`, camelCase old/new, `oldText`/`newText`, `replaceAll`, content aliases), and CWD aliases (`workspace_roots`, `project_dir`).
- **Rule schema extensions.** Rules accept optional `includePattern`/`excludePattern` path regexes, `tags`, and `priority`. Rules support inline `prism-disable-next-line`, `prism-disable-line`, and `prism-disable-file` directives with rule IDs or `*`/`all`.
- **`prism check --json`** for machine-readable standalone results with `status`, counts, findings, and read errors. `prism init` now adds `.prism/activity.log` to `.gitignore`.

### Changed

- Upgraded `@modelcontextprotocol/sdk` to `1.26.0` (matches the workspace lockfile).
- `prism login --token <token>` now validates and persists credentials to `~/.prism/config.json` and `~/.prism/token`; browser opening uses validated http/https URLs via argv (no shell interpolation).
- `prism doctor` is local-first aware: reads the package version safely on Node 20, uses `PRISM_API_URL`, recognizes both `PRISM_API_KEY` and tokens without printing any token characters, checks live `.prism/rules.json`, and verifies actual per-agent MCP config paths.
- `prism status` no longer prints token prefixes.
- README now documents the modern agent workflow, file outputs, MCP surfaces, and accurate command behavior.

### Fixed

- **Compound extension rules now fire.** Rules with `.test.ts`/`.spec.tsx` extensions (including the demo `testing/no-focused-tests`) match files correctly; `*.test.ts` globs are supported. Default extensions now include Python, Go, Rust, Ruby, PHP, Java/Kotlin, Swift, Dart, C/C++, shell, SQL and GraphQL.
- **`findRulesPath` no longer treats the user's home `.prism/rules.json` (global cache) as a project rule set**; added an optional `stopDir` boundary.
- MCP `prism_check` no longer hangs on zero-length regex matches and runs the same rule engine as `prism check` for project rules.
- Full MCP server startup no longer deadlocks when the child exits 0 during handshake; stdin is only relayed after a server is ready.
- `.env` loading for the MCP server now only copies allowlisted Prism/provider keys (never `NODE_OPTIONS`, `PATH`, etc.).
- Delta sync now merges incoming rules/projects/brands/components into the existing cache by id/slug instead of overwriting the cache with only the delta.
- `prism init` hook help text mirrors the current Claude matcher constants.
- `prism serve` honors `CLAUDE_PROJECT_DIR` / `PRISM_PROJECT_DIR` for both local-first detection and the local MCP server's project root.
- Path-scoped rule regexes (`includePattern`/`excludePattern`, including `required_import.includePattern`) now match project-root-relative paths even when callers pass absolute paths (CLI, hooks, MCP).
- Codex `apply_patch` / unified-diff hunks handle pure insertions (line numbers or anchor) and line-clean deletions, and isolate per-file failures so one failed file does not disable checking other files in the same patch.
- Invalid `.prism/rules.json` files surface parse errors in `prism context` / `prism export` / `prism init` instead of being treated as "no rules"; `prism export` fails closed (exit 2) without touching files.
- Context block markers embedded in project/rule text are neutralized; managed-block replacement uses the final end marker.
- Codex TOML: validates the existing `[mcp_servers.prism]` section (command/args) and reports invalid sections instead of assuming healthy, and the lightweight TOML validator ignores brackets inside multiline strings.
- `prism login` exits non-zero when a token cannot be saved; `~/.prism/config.json` is written atomically with `0600` permissions (directory `0700` where supported); Windows browser launch uses `explorer.exe` argv (no cmd shell).
- `prism_check` code-only checks now recognize glob extension rules (e.g. `*.tsx`).

### Security

- Prevented arbitrary `.env` key injection into spawned MCP server processes.
- Project-local `.env` files may only supply allowlisted credentials; endpoint/routing overrides (`PRISM_API_URL`, `*_ENDPOINT`, `SUPABASE_URL`, `MONGODB_URI`, etc.) are only loaded from the user-owned `~/.prism/.env`.
- Removed shell-based browser launching in `prism login`.
- Masked credentials in `doctor`/`status` output.
- Hardened credential storage permissions for `~/.prism/config.json` and `~/.prism/token`.

## [1.1.2] - 2026-05-30

### 🐛 Bug Fixes

- **Fixed `import.meta.dirname` crash on Node 20** — replaced with `fileURLToPath` + `dirname` polyfill for compatibility with Node 20 LTS
- **Synced Commander version string** — `prism --version` now correctly shows the package version instead of stale `1.0.3`
- Fixed MCP Server README Quick Start commands referencing wrong package name
- Fixed stale Clerk references in Engine settings page

### ✨ Improvements

- Added MIT LICENSE file for npm publishing
- Added `.gitignore` to `apps/prism-mcp-server/` with stale artifact patterns
- Renamed package directory from `prism-cli` to `prism-context-engine` for consistency with npm package name
- Updated CI workflow and AGENTS.md to reflect new directory name
- Created reusable `ComingSoon` component for unfinished features
- Replaced AI Skill Generator `alert()` stub with ComingSoon page
- Updated PayPal checkout route to show "coming soon" message instead of error
- Cleaned stale compiled artifacts from `apps/prism-mcp-server/src/lib/`
- Updated MCP server `tsconfig.json` to exclude test files from build output
- Cleaned dead `VideoTranscriptSchema` import from integration test
- Removed unused `eventsource` and `@types/eventsource` dependencies

### 🧪 Testing

- Added 14 new tests for `serve.ts` covering full server decision logic, lite server startup, and edge cases
- Total CLI tests: 44 passing (up from 26)
- MCP Server tests: 132 passing (cleaned dead tests)

---

## [1.1.1] - 2026-05-30

---

## [1.1.0] - 2026-05-19

### ✨ New Commands

**Projects** (`prism projects`)

- `list` — List your projects with stack/design system info
- `view <slug>` — View project details, rules, and videos
- `create` — Interactive project creation
- `delete <slug>` — Delete a project with confirmation

**Brands** (`prism brands`)

- `list` — List your brand profiles
- `view <slug>` — View full brand details (colors, typography, voice)
- `create` — 5-step interactive brand creation wizard
- `export <slug>` — Export brand as cursor/windsurf/vscode/claude/css/tailwind rules
- `delete <slug>` — Delete a brand

**AI Kitchen** (`prism generate`)

- Generate React/Next.js/React Native components via Gemini AI
- Options: `--prompt`, `--design`, `--stack`, `--rules`, `--output`

**Marketplace** (`prism marketplace`)

- `list` — Browse and search public rule sets
- `install <id>` — Install a marketplace rule set

**Analytics** (`prism analytics`)

- View usage stats with progress bars: projects, rules, components, AI generations
- Shows tier limits and reset date

**API Keys** (`prism api-keys`)

- `list` — List your API keys
- `create` — Generate a new API key (shown once, copy immediately)
- `revoke <id>` — Revoke an existing API key

### 🔧 Enhanced Commands

**Rules** (`prism rules`)

- `list` — List rules with category grouping
- `create` — Create a new rule (interactive or via options)
- `edit <id>` — Edit an existing rule
- `delete <id>` — Delete a rule

**Sync** (`prism sync`)

- Now syncs projects, brands, and components to local cache in addition to rules
- Cache files: `~/.prism/{rules,projects,brands,components}.json`

### 🔧 Technical

- Added `--json` flag to all commands for programmatic/VS Code consumption
- New shared `apiFetch` helper for REST API communication
- All commands support both interactive mode and option-based mode

---

## [1.0.3] - 2026-01-03

### ✨ Features

- Context Rule Templates for Next.js, React, and React Native
- Design System Rules: 8-bit nostalgia, glassmorphic, bare minimum, JD Studio
- Interactive CLI with Commander.js

---

## [0.1.0] - 2025-12-31

### Initial Release

- Basic CLI structure with connect, login, init, sync, serve, rules commands
- MCP protocol support via stdio proxy
- IDE auto-detection (Cursor, Windsurf, VS Code, Claude Desktop)

---

Format: [Keep a Changelog](https://keepachangelog.com/en/1.0.0/)
