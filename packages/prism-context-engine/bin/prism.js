#!/usr/bin/env node

/**
 * Prism CLI - Entry Point
 *
 * Local-first Prism Context Engine CLI: project rules, native agent context
 * files, hooks, and the local MCP server (plus Prism Cloud commands).
 */

import('../dist/index.js').catch((err) => {
  console.error('Failed to start Prism CLI:', err.message);
  process.exit(1);
});
