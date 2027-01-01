# PrefixLock

[![npm version](https://img.shields.io/npm/v/prefixlock.svg)](https://www.npmjs.com/package/prefixlock)
[![CI](https://github.com/Smartkamel/prefixlock/actions/workflows/ci.yml/badge.svg)](https://github.com/Smartkamel/prefixlock/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Zero Production Dependencies](https://img.shields.io/badge/dependencies-0-brightgreen.svg)](package.json)
[![PrefixLock MCP server](https://glama.ai/mcp/servers/Smartkamel/prefixlock/badges/score.svg)](https://glama.ai/mcp/servers/Smartkamel/prefixlock)
[![Indexed on TensorBlock MCP Index](https://mcp-index.tensorblock.co/v1/servers/github-smartkamel-prefixlock-6915a369/badge.svg)](https://www.tensorblock.co/mcp/servers/github-smartkamel-prefixlock-6915a369)


**Lockfile, semantic JSON Schema breaking change gate, and `$0.00` offline cassette replay runner for MCP servers and AI coding agent prompt prefixes.**

When teams run `npx -y <mcp-server>` or upgrade MCP dependencies in Claude Code, Cursor, or CI pipelines, three silent regressions slip past normal unit tests:

* **Breaking tool schema changes:** A server removes a tool, adds a newly `required` input parameter, narrows an `enum`, tightens `minLength`/`minimum`, or breaks its `outputSchema`.
* **Silent prompt cache invalidation:** A server reorders `tools/list`, mutates `instructions`, or rewrites description prose near the top of the prompt prefix, invalidating Anthropic/OpenAI prompt caches and multiplying 20 turn session cost by up to `7.94x`.
* **Unnoticed token tax bloat:** Adding verbose `outputSchema` payloads or nested `inputSchema` objects silently doubles or quadruples per turn prefix tokens with zero change to tool count.

`PrefixLock` locks your prompt prefix (`CLAUDE.md`/`AGENTS.md` plus canonical sorted MCP `tools/list` schemas and wire order) into `prefixlock.json`, blocks regressions in CI via GitHub Action or CLI, and records secret scrubbed `.cassette.json` fixtures for `$0.00` offline verification and deterministic stdio mock serving.

* **Interactive browser contract diff lab (100% client side):** [smartkamel.github.io/prefixlock](https://smartkamel.github.io/prefixlock/)
* **Hugging Face Space (client side playground):** [huggingface.co/spaces/smartkamel/prefixlock](https://huggingface.co/spaces/smartkamel/prefixlock)

![Cross version MCP token drift and breaking schema changes across 9 popular npm packages](docs/prefixlock-benchmark.png)

## Real Empirical Study: 9 Popular npm MCP Upgrades

Using `prefixlock` against live published npm releases (`benchmarks/run-npm-drift-study.mjs`, raw output in [`benchmarks/npm-mcp-version-drift.json`](benchmarks/npm-mcp-version-drift.json)), we compared an earlier stable release against current `latest` across 9 keyless npm MCP servers:

| MCP Package | Versions Diffed | Tools | Tokens / Turn | Token Delta | `outputSchema` Share | Breaking | Cache Bust | Safe Additive |
| :--- | :--- | :--- | :--- | ---: | :--- | ---: | ---: | ---: |
| `@antv/mcp-server-chart` | `0.5.1` -> `0.9.10` | `15` -> `27` | `5,208` -> `15,760` | **`+202.6%`** | `0.0%` -> `0.0%` | `4` | `15` | `47` |
| `chrome-devtools-mcp` | `0.10.1` -> `1.17.0` | `26` -> `38` | `4,190` -> `10,085` | **`+140.7%`** | `0.0%` -> `0.0%` | **`48`** | `30` | `49` |
| `@modelcontextprotocol/server-filesystem` | `2025.7.29` -> `2.6.0` | `14` -> `18` | `1,415` -> `5,871` | **`+314.9%`** | `0.0%` -> `16.2%` | **`17`** | `26` | `13` |
| `@playwright/mcp` | `0.0.33` -> `0.0.88` | `24` -> `25` | `3,306` -> `5,758` | **`+74.2%`** | `0.0%` -> `0.0%` | **`23`** | `15` | `30` |
| `@modelcontextprotocol/server-memory` | `2025.8.4` -> `2.2.4` | `9` -> `9` | `974` -> `4,081` | **`+319.0%`** | `0.0%` -> **`38.6%`** | `1` | `21` | `5` |
| `@modelcontextprotocol/server-everything` | `2025.9.24` -> `2.5.1` | `10` -> `16` | `1,343` -> `3,558` | **`+164.9%`** | `7.4%` -> `5.6%` | `9` | `2` | `15` |
| `@upstash/context7-mcp` | `2.0.1` -> `4.9.22` | `2` -> `2` | `943` -> `1,990` | **`+111.0%`** | `0.0%` -> `0.0%` | `0` | `7` | `2` |
| `agentshunt` | `0.6.0` -> `0.8.0` | `5` -> `6` | `994` -> `1,181` | `+18.8%` | `0.0%` -> `0.0%` | `0` | `0` | `2` |
| `@modelcontextprotocol/server-sequential-thinking` | `2025.11.25` -> `2.2.2` | `1` -> `1` | `1,167` -> `729` | **`-37.5%`** | `9.3%` -> `15.2%` | `0` | `1` | `3` |
| **Combined (9 servers)** | | `106` -> `142` | `19,540` -> `49,013` | **`+150.8%`** | | **`102`** | **`117`** | **`166`** |

Key takeaways from the benchmark:

* **6 of 9 upgrades (`66.7%`) introduced breaking schema changes** (`102` breaking findings total), including removed tools, newly required parameters, and narrowed enums or constraints.
* **Tool count stayed flat while token tax tripled:** `@modelcontextprotocol/server-memory` kept `9` tools yet grew **`+319.0%`** (`974` -> `4,081` tokens/turn) primarily from adding `outputSchema` (`38.6%` of its total budget) and expanding descriptions. `@upstash/context7-mcp` stayed at `2` tools while more than doubling (`+111.0%`).
* **Unpinned `npx -y` silently added `+29,473` tokens/turn** across the 9 servers (`19,540` -> `49,013` tokens/turn).

## Quick Start

Run the zero config offline demo (writes a self contained dark mode `prefixlock-report.html`):

```bash
npx prefixlock demo
```

Lock your local MCP servers (auto discovers `.mcp.json`, `.cursor/mcp.json`, `~/.claude.json`, and `claude_desktop_config.json`) plus your system prompt:

```bash
# Generate prefixlock.json with 2 spawn wire ordering determinism checks
npx prefixlock lock --system-file CLAUDE.md --out prefixlock.json

# Verify live servers or a candidate snapshot against prefixlock.json in CI
npx prefixlock check --lockfile prefixlock.json --fail-on breaking --markdown

# Enforce strict prompt cache protection and token growth budgets
npx prefixlock check --lockfile prefixlock.json --fail-on cache-bust --max-tokens 12000 --max-token-delta 500

# Compare any two lockfiles or raw tools/list JSON files offline
npx prefixlock diff before.json after.json --html prefixlock-report.html
```

## `$0.00` Deterministic Cassette Record, Replay & Mock Server

Record real MCP calls once (automatically scrubbing API keys, JWTs, PEM keys, and database credentials before saving), then validate contracts offline or serve a deterministic stdio mock in CI at `$0.00` API cost:

```bash
# 1. Record a secret scrubbed cassette from a live stdio MCP server
npx prefixlock record --cassette fixtures/orders.cassette.json --calls fixtures/calls.json -- node server.js

# 2. Verify SHA256 integrity, inputSchema arguments, outputSchema payloads, and lockfile compatibility offline ($0.00)
npx prefixlock replay --cassette fixtures/orders.cassette.json --lockfile prefixlock.json

# 3. Replay recorded inputs live against an upgraded server build to catch response shape or outputSchema regressions
npx prefixlock replay --cassette fixtures/orders.cassette.json --live -- node server-v2.js

# 4. Serve the recorded cassette as a <5ms deterministic stdio MCP mock server for agent CI tests
npx prefixlock mock --cassette fixtures/orders.cassette.json
```

## GitHub Action (`Smartkamel/prefixlock@v0`)

Drop PrefixLock into pull request CI to publish a Markdown contract diff straight into `$GITHUB_STEP_SUMMARY` and block breaking schema changes or token spikes:

```yaml
name: MCP Contract Gate
on: [pull_request]

jobs:
  prefixlock:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: Smartkamel/prefixlock@v0
        with:
          lockfile: prefixlock.json
          config: .mcp.json
          fail-on: breaking
          max-token-delta: "500"
```

## Local Stdio MCP Server (`prefixlock mcp`)

Attach PrefixLock directly to Claude Code, Cursor, or any MCP client (`io.github.Smartkamel/prefixlock` on the Official MCP Registry, listed on [Glama MCP Directory and Inspector](https://glama.ai/mcp/servers/Smartkamel/prefixlock)):

```bash
claude mcp add prefixlock -- npx -y prefixlock mcp
```

Exposed tools (5 offline / local tools with strict `additionalProperties: false` schemas):

* `lock_mcp_prefix`: Generate a canonical `PrefixLockfile` preview or write `prefixlock.json` from local configs or JSON snapshots.
* `check_prefix_contract`: Check live local MCP servers or candidate JSON against `prefixlock.json`.
* `diff_tool_schemas`: Semantically compare two serialized `tools/list` JSON payloads or lockfiles and classify `BREAKING`, `CACHE_BUST`, `BUDGET_EXCEEDED`, and `SAFE_ADDITIVE` findings.
* `validate_cassette`: Verify a `.cassette.json` fixture offline at `$0.00` cost.
* `estimate_prefix_tax`: Calculate per turn token breakdown (`inputSchema`, `outputSchema`, descriptions, instructions) and 20 turn Opus and Sonnet warm vs broken order USD costs.

## Security & Lockfile Hygiene

`prefixlock.json` is safe to commit to Git:

* Never stores raw environment variable values from `.mcp.json` (records sorted `envKeys` names only).
* Automatically redacts API keys, GitHub tokens, AWS keys, JWTs, PEM blocks, and database URL passwords from `commandPreview` and recorded `.cassette.json` interactions.
* Zero production dependencies (`"dependencies": {}`), strict TypeScript (`strict: true`, `noUncheckedIndexedAccess: true`), and zero network calls from PrefixLock itself.

## License

MIT. See [LICENSE](LICENSE).
