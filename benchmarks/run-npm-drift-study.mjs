import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildPrefixLockfile,
  diffPrefixContracts,
  probeServerContract
} from "../dist/index.js";

const tmpFsRoot = fs.mkdtempSync(path.join(os.tmpdir(), "prefixlock-fs-bench-"));

const pairs = [
  {
    id: "server-filesystem",
    pkg: "@modelcontextprotocol/server-filesystem",
    before: "2025.7.29",
    after: "2.6.0",
    extraArgs: [tmpFsRoot]
  },
  {
    id: "server-memory",
    pkg: "@modelcontextprotocol/server-memory",
    before: "2025.8.4",
    after: "2.2.4",
    extraArgs: []
  },
  {
    id: "server-sequential-thinking",
    pkg: "@modelcontextprotocol/server-sequential-thinking",
    before: "2025.11.25",
    after: "2.2.2",
    extraArgs: []
  },
  {
    id: "server-everything",
    pkg: "@modelcontextprotocol/server-everything",
    before: "2025.9.24",
    after: "2.5.1",
    extraArgs: []
  },
  {
    id: "context7-mcp",
    pkg: "@upstash/context7-mcp",
    before: "2.0.1",
    after: "4.9.22",
    extraArgs: []
  },
  {
    id: "chrome-devtools-mcp",
    pkg: "chrome-devtools-mcp",
    before: "0.10.1",
    after: "1.17.0",
    extraArgs: []
  },
  {
    id: "playwright-mcp",
    pkg: "@playwright/mcp",
    before: "0.0.33",
    after: "0.0.88",
    extraArgs: []
  },
  {
    id: "mcp-server-chart",
    pkg: "@antv/mcp-server-chart",
    before: "0.5.1",
    after: "0.9.10",
    extraArgs: []
  },
  {
    id: "agentshunt",
    pkg: "agentshunt",
    before: "0.6.0",
    after: "0.8.0",
    extraArgs: ["mcp"]
  }
];

const results = [];
const webPresets = [];

try {
  for (const item of pairs) {
    console.log(`Benchmarking ${item.pkg}: ${item.before} -> ${item.after} ...`);
    try {
      const beforeSrv = await probeServerContract(
        {
          name: item.id,
          command: "npx",
          args: ["-y", `${item.pkg}@${item.before}`, ...item.extraArgs],
          source: `npm:${item.pkg}@${item.before}`
        },
        { runs: 1, timeoutMs: 45000 }
      );
      const afterSrv = await probeServerContract(
        {
          name: item.id,
          command: "npx",
          args: ["-y", `${item.pkg}@${item.after}`, ...item.extraArgs],
          source: `npm:${item.pkg}@${item.after}`
        },
        { runs: 1, timeoutMs: 45000 }
      );

      const beforeLock = buildPrefixLockfile({ servers: [beforeSrv] });
      const afterLock = buildPrefixLockfile({ servers: [afterSrv] });
      const diff = diffPrefixContracts(beforeLock, afterLock, { failOn: "breaking" });

      const entry = {
        id: item.id,
        package: item.pkg,
        beforeVersion: item.before,
        afterVersion: item.after,
        status: "ok",
        beforeTools: beforeSrv.toolCount,
        afterTools: afterSrv.toolCount,
        beforeTokens: beforeSrv.totalTokens,
        afterTokens: afterSrv.totalTokens,
        tokenDelta: diff.tokenDelta,
        tokenDeltaPct: diff.tokenDeltaPct,
        beforeOutputSchemaPct: beforeSrv.outputSchemaSharePct,
        afterOutputSchemaPct: afterSrv.outputSchemaSharePct,
        counts: diff.counts,
        firstInvalidatedTokenOffset: diff.firstInvalidatedTokenOffset,
        estimated20TurnOpusPenaltyUsd: diff.estimated20TurnOpusPenaltyUsd,
        topFindings: diff.findings.slice(0, 12).map((f) => ({
          severity: f.severity,
          code: f.code,
          tool: f.tool,
          path: f.path,
          message: f.message
        }))
      };
      results.push(entry);

      if (["server-filesystem", "server-memory", "context7-mcp", "chrome-devtools-mcp", "agentshunt"].includes(item.id)) {
        webPresets.push({
          id: item.id,
          label: `${item.pkg} (${item.before} -> ${item.after})`,
          before: {
            serverInfo: beforeSrv.serverInfo,
            instructions: beforeSrv.instructions,
            tools: beforeSrv.rawToolOrder
              .map((name) => beforeSrv.tools.find((t) => t.name === name))
              .filter(Boolean)
              .map((t) => ({
                name: t.name,
                description: t.description,
                inputSchema: t.inputSchema,
                ...(t.outputSchema ? { outputSchema: t.outputSchema } : {})
              }))
          },
          after: {
            serverInfo: afterSrv.serverInfo,
            instructions: afterSrv.instructions,
            tools: afterSrv.rawToolOrder
              .map((name) => afterSrv.tools.find((t) => t.name === name))
              .filter(Boolean)
              .map((t) => ({
                name: t.name,
                description: t.description,
                inputSchema: t.inputSchema,
                ...(t.outputSchema ? { outputSchema: t.outputSchema } : {})
              }))
          }
        });
      }

      console.log(
        `  OK: tools ${entry.beforeTools}->${entry.afterTools}, tokens ${entry.beforeTokens}->${entry.afterTokens} (${entry.tokenDeltaPct >= 0 ? "+" : ""}${entry.tokenDeltaPct}%), breaking=${entry.counts.breaking}, cache_bust=${entry.counts.cache_bust}, additive=${entry.counts.safe_additive}`
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.log(`  ERR: ${msg}`);
      results.push({
        id: item.id,
        package: item.pkg,
        beforeVersion: item.before,
        afterVersion: item.after,
        status: "error",
        error: msg
      });
    }
  }
} finally {
  fs.rmSync(tmpFsRoot, { recursive: true, force: true });
}

const outDir = path.resolve("benchmarks");
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(
  path.join(outDir, "npm-mcp-version-drift.json"),
  `${JSON.stringify({ generatedAt: new Date().toISOString(), pairs: results }, null, 2)}\n`,
  "utf8"
);
fs.writeFileSync(
  path.join(outDir, "web-presets.json"),
  `${JSON.stringify(webPresets, null, 2)}\n`,
  "utf8"
);
console.log("BENCHMARK_DONE", results.filter((r) => r.status === "ok").length, "of", results.length, "succeeded");
