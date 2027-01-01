#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import {
  formatCassetteReplayTerminal,
  readCassette,
  recordCassette,
  replayCassetteLive,
  serveCassetteMock,
  verifyCassetteOffline,
  writeCassette
} from "./cassette.js";
import { runDemo } from "./demo.js";
import {
  checkAgainstLockfile,
  generateLockfile,
  loadLockfileOrToolsJson,
  readLockfile,
  writeLockfile
} from "./lockfile.js";
import { startMcpStdioServer } from "./mcp.js";
import {
  diffPrefixContracts,
  formatDiffHtml,
  formatDiffMarkdown,
  formatDiffTerminal
} from "./schema-diff.js";
import type {
  CassetteCallSpec,
  ContractBudget,
  FailOnPolicy,
  McpServerSpec
} from "./types.js";
import { PREFIXLOCK_VERSION } from "./version.js";

function printHelp(): void {
  console.log(`PrefixLock v${PREFIXLOCK_VERSION}
Zero dependency MCP tool schema lockfile, prompt prefix contract gate, and offline cassette replay runner.

Usage:
  prefixlock lock [options] [-- <server-cmd...>]
  prefixlock check [options] [-- <server-cmd...>]
  prefixlock diff <before.json> <after.json> [options]
  prefixlock record --cassette <file.cassette.json> [options] -- <server-cmd...>
  prefixlock replay --cassette <file.cassette.json> [--lockfile <prefixlock.json>] [--live -- <server-cmd...>]
  prefixlock mock --cassette <file.cassette.json>
  prefixlock demo [--html <prefixlock-report.html>]
  prefixlock mcp

Options:
  --out <file>              Output path for prefixlock lock (default: prefixlock.json)
  --lockfile <file>         Baseline lockfile path (default: prefixlock.json)
  --config <file>           MCP JSON config path (.mcp.json, .cursor/mcp.json, claude_desktop_config.json)
  --from-json <file>        Read tools/list JSON or lockfile offline instead of spawning live servers
  --system-file <file>      Lock a system prompt file (e.g. CLAUDE.md or AGENTS.md) at offset 0
  --server <name>           Server label when probing a single command after --
  --runs <n>                Cold spawn repetitions for wire order determinism check (default: 2)
  --timeout <ms>            Per request RPC timeout in milliseconds (default: 25000)
  --fail-on <policy>        breaking | cache-bust | budget | any | none (default: breaking)
  --max-tokens <n>          Maximum allowed total prefix tokens per turn
  --max-server-tokens <n>   Maximum allowed tokens per single MCP server
  --max-tool-tokens <n>     Maximum allowed tokens per single tool
  --max-output-pct <n>      Maximum allowed outputSchema token percentage
  --max-token-delta <n>     Maximum allowed token growth vs baseline
  --calls <file.json>       JSON array of RPC calls ({ method, params }) for prefixlock record
  --no-scrub                Disable automatic secret redaction when recording cassettes
  --markdown                Output GitHub Flavored Markdown report (ideal for GITHUB_STEP_SUMMARY)
  --html <file>             Write a self contained dark mode HTML contract diff report
  --json                    Emit machine readable JSON output
  -v, --version             Print version
  -h, --help                Show help`);
}

interface ParsedArgs {
  command: string;
  positionals: string[];
  flags: Map<string, string | boolean>;
  passthrough: string[];
}

function parseCliArgs(argv: string[]): ParsedArgs {
  const dashDash = argv.indexOf("--");
  const mainArgs = dashDash === -1 ? argv : argv.slice(0, dashDash);
  const passthrough = dashDash === -1 ? [] : argv.slice(dashDash + 1);

  const flags = new Map<string, string | boolean>();
  const positionals: string[] = [];
  const valueFlags = new Set([
    "--out",
    "--lockfile",
    "--config",
    "--from-json",
    "--system-file",
    "--server",
    "--runs",
    "--timeout",
    "--fail-on",
    "--max-tokens",
    "--max-server-tokens",
    "--max-tool-tokens",
    "--max-output-pct",
    "--max-token-delta",
    "--cassette",
    "--calls",
    "--html"
  ]);

  for (let i = 0; i < mainArgs.length; i += 1) {
    const arg = mainArgs[i]!;
    if (arg.startsWith("-")) {
      if (valueFlags.has(arg)) {
        const next = mainArgs[i + 1];
        if (!next || next.startsWith("--")) {
          throw new Error(`Flag ${arg} requires a value`);
        }
        flags.set(arg, next);
        i += 1;
      } else {
        flags.set(arg, true);
      }
    } else {
      positionals.push(arg);
    }
  }

  const command = positionals[0] ?? "";
  return {
    command,
    positionals: positionals.slice(1),
    flags,
    passthrough
  };
}

function getStringFlag(flags: Map<string, string | boolean>, key: string): string | undefined {
  const v = flags.get(key);
  return typeof v === "string" ? v : undefined;
}

function getNumberFlag(flags: Map<string, string | boolean>, key: string): number | undefined {
  const v = getStringFlag(flags, key);
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isFinite(n)) {
    throw new Error(`Flag ${key} must be a valid number, got "${v}"`);
  }
  return n;
}

function buildBudgetFromFlags(flags: Map<string, string | boolean>): ContractBudget | undefined {
  const budget: ContractBudget = {};
  const maxTotalTokens = getNumberFlag(flags, "--max-tokens");
  const maxServerTokens = getNumberFlag(flags, "--max-server-tokens");
  const maxToolTokens = getNumberFlag(flags, "--max-tool-tokens");
  const maxOutputSchemaPct = getNumberFlag(flags, "--max-output-pct");
  const maxTokenDelta = getNumberFlag(flags, "--max-token-delta");

  if (maxTotalTokens !== undefined) budget.maxTotalTokens = maxTotalTokens;
  if (maxServerTokens !== undefined) budget.maxServerTokens = maxServerTokens;
  if (maxToolTokens !== undefined) budget.maxToolTokens = maxToolTokens;
  if (maxOutputSchemaPct !== undefined) budget.maxOutputSchemaPct = maxOutputSchemaPct;
  if (maxTokenDelta !== undefined) budget.maxTokenDelta = maxTokenDelta;

  return Object.keys(budget).length > 0 ? budget : undefined;
}

function buildAdhocServer(parsed: ParsedArgs): McpServerSpec[] | undefined {
  if (parsed.passthrough.length === 0) return undefined;
  const cmd = parsed.passthrough[0]!;
  const args = parsed.passthrough.slice(1);
  const name = getStringFlag(parsed.flags, "--server") ?? path.basename(cmd, path.extname(cmd));
  return [{ name, command: cmd, args, source: "cli" }];
}

function parseFailOn(flags: Map<string, string | boolean>): FailOnPolicy {
  const raw = getStringFlag(flags, "--fail-on") ?? "breaking";
  if (
    raw === "breaking" ||
    raw === "cache-bust" ||
    raw === "budget" ||
    raw === "any" ||
    raw === "none"
  ) {
    return raw;
  }
  throw new Error(`Invalid --fail-on value "${raw}". Expected breaking, cache-bust, budget, any, or none.`);
}

async function main(): Promise<void> {
  const parsed = parseCliArgs(process.argv.slice(2));
  if (parsed.flags.has("-v") || parsed.flags.has("--version")) {
    console.log(PREFIXLOCK_VERSION);
    return;
  }
  if (!parsed.command || parsed.command === "help" || parsed.flags.has("-h") || parsed.flags.has("--help")) {
    printHelp();
    return;
  }

  switch (parsed.command) {
    case "lock": {
      const outPath = getStringFlag(parsed.flags, "--out") ?? "prefixlock.json";
      const budget = buildBudgetFromFlags(parsed.flags);
      const servers = buildAdhocServer(parsed);
      const lockfile = await generateLockfile({
        ...(getStringFlag(parsed.flags, "--config") ? { configPath: getStringFlag(parsed.flags, "--config")! } : {}),
        ...(getStringFlag(parsed.flags, "--from-json") ? { fromJsonPath: getStringFlag(parsed.flags, "--from-json")! } : {}),
        ...(getStringFlag(parsed.flags, "--server") ? { serverName: getStringFlag(parsed.flags, "--server")! } : {}),
        ...(getStringFlag(parsed.flags, "--system-file") ? { systemFilePath: getStringFlag(parsed.flags, "--system-file")! } : {}),
        ...(getNumberFlag(parsed.flags, "--runs") !== undefined ? { runs: getNumberFlag(parsed.flags, "--runs")! } : {}),
        ...(getNumberFlag(parsed.flags, "--timeout") !== undefined ? { timeoutMs: getNumberFlag(parsed.flags, "--timeout")! } : {}),
        ...(servers ? { servers } : {}),
        ...(budget ? { budget } : {})
      });
      const written = writeLockfile(outPath, lockfile);
      if (parsed.flags.has("--json")) {
        console.log(JSON.stringify(lockfile, null, 2));
      } else {
        console.log(
          `Locked ${lockfile.totalServers} server(s), ${lockfile.totalTools} tool(s), ${lockfile.totalTokens.toLocaleString()} tokens/turn (${lockfile.outputSchemaSharePct}% outputSchema)`
        );
        console.log(
          `Opus 20 turn: $${lockfile.cost20Turn.opus20TurnWarmUsd.toFixed(4)} warm vs $${lockfile.cost20Turn.opus20TurnBrokenOrderUsd.toFixed(4)} broken order | prefixSha256=${lockfile.prefixSha256.slice(0, 12)}`
        );
        console.log(`Wrote ${written}`);
      }
      return;
    }

    case "check": {
      const lockfilePath = getStringFlag(parsed.flags, "--lockfile") ?? "prefixlock.json";
      const budget = buildBudgetFromFlags(parsed.flags);
      const servers = buildAdhocServer(parsed);
      const failOn = parseFailOn(parsed.flags);
      const { report } = await checkAgainstLockfile(
        lockfilePath,
        {
          ...(getStringFlag(parsed.flags, "--config") ? { configPath: getStringFlag(parsed.flags, "--config")! } : {}),
          ...(getStringFlag(parsed.flags, "--from-json") ? { fromJsonPath: getStringFlag(parsed.flags, "--from-json")! } : {}),
          ...(getStringFlag(parsed.flags, "--server") ? { serverName: getStringFlag(parsed.flags, "--server")! } : {}),
          ...(getStringFlag(parsed.flags, "--system-file") ? { systemFilePath: getStringFlag(parsed.flags, "--system-file")! } : {}),
          ...(getNumberFlag(parsed.flags, "--runs") !== undefined ? { runs: getNumberFlag(parsed.flags, "--runs")! } : {}),
          ...(getNumberFlag(parsed.flags, "--timeout") !== undefined ? { timeoutMs: getNumberFlag(parsed.flags, "--timeout")! } : {}),
          ...(servers ? { servers } : {})
        },
        { failOn, ...(budget ? { budget } : {}) }
      );

      const htmlOut = getStringFlag(parsed.flags, "--html");
      if (htmlOut) {
        fs.writeFileSync(path.resolve(htmlOut), formatDiffHtml(report), "utf8");
      }

      if (parsed.flags.has("--json")) {
        console.log(JSON.stringify(report, null, 2));
      } else if (parsed.flags.has("--markdown")) {
        console.log(formatDiffMarkdown(report));
      } else {
        console.log(formatDiffTerminal(report));
      }
      process.exitCode = report.exitCode;
      return;
    }

    case "diff": {
      const beforePath = parsed.positionals[0];
      const afterPath = parsed.positionals[1];
      if (!beforePath || !afterPath) {
        throw new Error("Usage: prefixlock diff <before.json> <after.json>");
      }
      const serverName = getStringFlag(parsed.flags, "--server");
      const before = loadLockfileOrToolsJson(beforePath, serverName ?? "server");
      const after = loadLockfileOrToolsJson(afterPath, serverName ?? "server");
      const budget = buildBudgetFromFlags(parsed.flags);
      const failOn = parseFailOn(parsed.flags);
      const report = diffPrefixContracts(before, after, {
        failOn,
        ...(budget ? { budget } : {})
      });

      const htmlOut = getStringFlag(parsed.flags, "--html");
      if (htmlOut) {
        fs.writeFileSync(path.resolve(htmlOut), formatDiffHtml(report), "utf8");
      }

      if (parsed.flags.has("--json")) {
        console.log(JSON.stringify(report, null, 2));
      } else if (parsed.flags.has("--markdown")) {
        console.log(formatDiffMarkdown(report));
      } else {
        console.log(formatDiffTerminal(report));
      }
      process.exitCode = report.exitCode;
      return;
    }

    case "record": {
      const cassettePath = getStringFlag(parsed.flags, "--cassette");
      if (!cassettePath) {
        throw new Error("Usage: prefixlock record --cassette <out.cassette.json> -- <server-cmd...>");
      }
      const servers = buildAdhocServer(parsed);
      if (!servers || servers.length === 0) {
        throw new Error("Provide a stdio server command after -- to record a cassette.");
      }
      const callsPath = getStringFlag(parsed.flags, "--calls");
      const calls = callsPath
        ? (JSON.parse(fs.readFileSync(path.resolve(callsPath), "utf8")) as CassetteCallSpec[])
        : undefined;
      const cassette = await recordCassette({
        spec: servers[0]!,
        ...(calls ? { calls } : {}),
        scrub: !parsed.flags.has("--no-scrub"),
        ...(getNumberFlag(parsed.flags, "--timeout") !== undefined ? { timeoutMs: getNumberFlag(parsed.flags, "--timeout")! } : {})
      });
      const written = writeCassette(cassettePath, cassette);
      if (parsed.flags.has("--json")) {
        console.log(JSON.stringify(cassette, null, 2));
      } else {
        console.log(
          `Recorded ${cassette.interactions.length} interaction(s) from "${cassette.server.name}" (${cassette.server.toolCount} tools, ${cassette.totalSecretsScrubbed} secret(s) scrubbed) -> ${written}`
        );
      }
      return;
    }

    case "replay": {
      const cassettePath = getStringFlag(parsed.flags, "--cassette") ?? parsed.positionals[0];
      if (!cassettePath) {
        throw new Error("Usage: prefixlock replay --cassette <in.cassette.json> [--lockfile prefixlock.json] [--live -- <cmd...>]");
      }
      const cassette = readCassette(cassettePath);
      const isLive = parsed.flags.has("--live");
      let report;
      if (isLive) {
        const servers = buildAdhocServer(parsed);
        if (!servers || servers.length === 0) {
          throw new Error("--live replay requires a stdio server command after --");
        }
        report = await replayCassetteLive(cassette, servers[0]!, {
          cassettePath,
          ...(getNumberFlag(parsed.flags, "--timeout") !== undefined ? { timeoutMs: getNumberFlag(parsed.flags, "--timeout")! } : {})
        });
      } else {
        const lockPath = getStringFlag(parsed.flags, "--lockfile");
        const lockfile = lockPath ? readLockfile(lockPath) : undefined;
        report = verifyCassetteOffline(cassette, {
          cassettePath,
          ...(lockfile ? { lockfile } : {})
        });
      }

      if (parsed.flags.has("--json")) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        console.log(formatCassetteReplayTerminal(report));
      }
      process.exitCode = report.exitCode;
      return;
    }

    case "mock": {
      const cassettePath = getStringFlag(parsed.flags, "--cassette") ?? parsed.positionals[0];
      if (!cassettePath) {
        throw new Error("Usage: prefixlock mock --cassette <in.cassette.json>");
      }
      const cassette = readCassette(cassettePath);
      serveCassetteMock(cassette);
      return;
    }

    case "demo": {
      const htmlPath = getStringFlag(parsed.flags, "--html") ?? "prefixlock-report.html";
      runDemo(htmlPath);
      return;
    }

    case "mcp": {
      startMcpStdioServer();
      return;
    }

    default:
      throw new Error(`Unknown command "${parsed.command}". Run "prefixlock --help" for usage.`);
  }
}

main().catch((err) => {
  const msg = err instanceof Error ? err.message : String(err);
  console.error(`prefixlock error: ${msg}`);
  process.exit(2);
});
