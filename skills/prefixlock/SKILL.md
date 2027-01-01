---
name: prefixlock
description: Lock MCP tool schemas and prompt prefixes in prefixlock.json, detect breaking JSON Schema changes and prompt cache busts in CI, and record or replay zero cost offline MCP cassettes.
---

# PrefixLock Agent Skill

Use `prefixlock` whenever upgrading MCP servers, editing system prompts (`CLAUDE.md`, `AGENTS.md`), reviewing tool schema PRs, or writing deterministic zero cost CI tests for coding agents.

## Core Commands

```bash
# Lock local MCP servers (.mcp.json, .cursor/mcp.json, ~/.claude.json) plus optional system prompt
npx prefixlock lock --system-file CLAUDE.md --out prefixlock.json

# Gate CI against breaking schema changes, token budget growth, or wire order cache busts
npx prefixlock check --lockfile prefixlock.json --fail-on breaking --markdown

# Diff any two prefixlock.json or raw tools/list JSON snapshots offline
npx prefixlock diff before.json after.json --html diff.html

# Record secret scrubbed MCP interactions into a portable cassette
npx prefixlock record --cassette fixtures/server.cassette.json --calls calls.json -- node server.js

# Verify cassette integrity and JSON Schema conformance at $0.00 offline
npx prefixlock replay --cassette fixtures/server.cassette.json --lockfile prefixlock.json

# Serve a recorded cassette as a $0.00 deterministic stdio MCP mock server in CI
npx prefixlock mock --cassette fixtures/server.cassette.json
```

## Severity Classification

* `BREAKING`: Removed server or tool, newly required input parameter, narrowed input type or enum, tightened numeric or string bounds, removed property on closed object, or broken `outputSchema` contract.
* `CACHE_BUST`: Changed `tools/list` wire ordering, unstable order across cold spawns, edited system prompt, edited server `instructions`, or edited tool description prose. Includes exact `firstInvalidatedTokenOffset` and 20 turn Opus and Sonnet cost penalty.
* `BUDGET_EXCEEDED`: Exceeded `maxTotalTokens`, `maxServerTokens`, `maxToolTokens`, `maxOutputSchemaPct`, or `maxTokenDelta`.
* `SAFE_ADDITIVE`: Newly added optional parameter, relaxed required field, widened input enum or type, or newly added tool within budget.

## Local Stdio MCP Server

Attach `prefixlock` directly to Claude Code or Cursor to expose 5 offline tools (`lock_mcp_prefix`, `check_prefix_contract`, `diff_tool_schemas`, `validate_cassette`, `estimate_prefix_tax`):

```bash
claude mcp add prefixlock -- npx -y prefixlock mcp
```
