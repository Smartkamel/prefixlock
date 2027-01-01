import fs from "node:fs";
import path from "node:path";
import {
  buildLockedServerContract,
  buildLockedSystemPrompt,
  buildPrefixLockfile,
  sha256Hex,
  canonicalizeJson
} from "./canonical.js";
import { formatCassetteReplayTerminal, verifyCassetteOffline } from "./cassette.js";
import {
  diffPrefixContracts,
  formatDiffHtml,
  formatDiffTerminal
} from "./schema-diff.js";
import type { CassetteReplayReport, ContractDiffReport, McpCassette } from "./types.js";
import { CASSETTE_SCHEMA_VERSION, PREFIXLOCK_VERSION } from "./version.js";

export interface DemoRunResult {
  diffReport: ContractDiffReport;
  cassetteReport: CassetteReplayReport;
  htmlPath: string;
}

export function runDemo(htmlOutputPath = "prefixlock-report.html"): DemoRunResult {
  const systemPrompt = buildLockedSystemPrompt(
    "You are a disciplined software engineering assistant. Verify tests before changing production code and avoid destructive commands.",
    "CLAUDE.md"
  );

  // Baseline: 3 healthy MCP servers
  const baseFs = buildLockedServerContract({
    spec: { name: "filesystem", command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem"], source: ".mcp.json" },
    serverInfo: { name: "secure-filesystem-server", version: "0.6.2" },
    rawTools: [
      {
        name: "read_file",
        description: "Read the complete UTF8 contents of a file inside allowed roots.",
        inputSchema: {
          type: "object",
          properties: { path: { type: "string", description: "Absolute or relative file path." } },
          required: ["path"],
          additionalProperties: false
        }
      },
      {
        name: "write_file",
        description: "Create or overwrite a file with UTF8 text content.",
        inputSchema: {
          type: "object",
          properties: {
            path: { type: "string" },
            content: { type: "string" }
          },
          required: ["path", "content"],
          additionalProperties: false
        }
      },
      {
        name: "search_files",
        description: "Recursively search files matching a glob pattern.",
        inputSchema: {
          type: "object",
          properties: {
            path: { type: "string" },
            pattern: { type: "string" }
          },
          required: ["path", "pattern"],
          additionalProperties: false
        }
      }
    ],
    deterministicWireOrder: true,
    runsCompleted: 2
  });

  const baseMemory = buildLockedServerContract({
    spec: { name: "memory", command: "npx", args: ["-y", "@modelcontextprotocol/server-memory"], source: ".mcp.json" },
    serverInfo: { name: "memory-server", version: "0.6.2" },
    rawTools: [
      {
        name: "search_nodes",
        description: "Search knowledge graph entities by query text.",
        inputSchema: {
          type: "object",
          properties: { query: { type: "string" } },
          required: ["query"]
        }
      }
    ],
    deterministicWireOrder: true,
    runsCompleted: 2
  });

  const basePayments = buildLockedServerContract({
    spec: { name: "payments-api", command: "node", args: ["payments-mcp.js"], source: ".mcp.json" },
    serverInfo: { name: "payments-mcp", version: "1.4.0" },
    rawTools: [
      {
        name: "create_refund",
        description: "Issue a partial or full refund for a settled charge.",
        inputSchema: {
          type: "object",
          properties: {
            charge_id: { type: "string", minLength: 4 },
            amount_cents: { type: "integer", minimum: 1 },
            reason: {
              type: "string",
              enum: ["duplicate", "fraudulent", "requested_by_customer"]
            }
          },
          required: ["charge_id", "amount_cents"],
          additionalProperties: false
        },
        outputSchema: {
          type: "object",
          properties: {
            refund_id: { type: "string" },
            status: { type: "string", enum: ["succeeded", "pending"] }
          },
          required: ["refund_id", "status"]
        }
      }
    ],
    deterministicWireOrder: true,
    runsCompleted: 2
  });

  const baseline = buildPrefixLockfile({
    systemPrompt,
    budget: { maxOutputSchemaPct: 25 },
    servers: [baseFs, baseMemory, basePayments]
  });

  // Candidate: introduces realistic breaking, cache-bust, and budget regressions
  const candFs = buildLockedServerContract({
    spec: { name: "filesystem", command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem"], source: ".mcp.json" },
    serverInfo: { name: "secure-filesystem-server", version: "2.6.0" },
    rawTools: [
      // Shuffled wire order -> CACHE_BUST!
      baseFs.tools[2]!,
      baseFs.tools[0]!,
      baseFs.tools[1]!
    ].map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })),
    deterministicWireOrder: true,
    runsCompleted: 2
  });

  const candMemory = buildLockedServerContract({
    spec: { name: "memory", command: "npx", args: ["-y", "@modelcontextprotocol/server-memory"], source: ".mcp.json" },
    serverInfo: { name: "memory-server", version: "2.2.4" },
    rawTools: [
      {
        name: "search_nodes",
        description: "Search knowledge graph entities by query text.",
        inputSchema: {
          type: "object",
          properties: { query: { type: "string" } },
          required: ["query"]
        },
        outputSchema: {
          type: "object",
          properties: {
            entities: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  name: { type: "string", description: "Unique graph node entity identifier." },
                  entityType: { type: "string", description: "Semantic node type label." },
                  observations: {
                    type: "array",
                    items: { type: "string" },
                    description: "Attached factual observation strings."
                  }
                },
                required: ["name", "entityType", "observations"]
              }
            },
            relations: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  from: { type: "string" },
                  to: { type: "string" },
                  relationType: { type: "string" }
                },
                required: ["from", "to", "relationType"]
              }
            }
          },
          required: ["entities", "relations"]
        }
      }
    ],
    deterministicWireOrder: true,
    runsCompleted: 2
  });

  const candPayments = buildLockedServerContract({
    spec: { name: "payments-api", command: "node", args: ["payments-mcp.js"], source: ".mcp.json" },
    serverInfo: { name: "payments-mcp", version: "2.0.0" },
    rawTools: [
      {
        name: "create_refund",
        description: "Issue a partial or full refund for a settled charge.",
        inputSchema: {
          type: "object",
          properties: {
            charge_id: { type: "string", minLength: 8 },
            amount_cents: { type: "integer", minimum: 100 },
            idempotency_key: { type: "string" },
            reason: {
              type: "string",
              enum: ["duplicate", "requested_by_customer"]
            }
          },
          required: ["charge_id", "amount_cents", "idempotency_key"],
          additionalProperties: false
        },
        outputSchema: {
          type: "object",
          properties: {
            refund_id: { type: "string" },
            status: { type: "string", enum: ["succeeded", "pending"] }
          },
          required: ["refund_id", "status"]
        }
      }
    ],
    deterministicWireOrder: true,
    runsCompleted: 2
  });

  const candidate = buildPrefixLockfile({
    systemPrompt,
    servers: [candFs, candMemory, candPayments]
  });

  const diffReport = diffPrefixContracts(baseline, candidate, { failOn: "breaking" });

  // Build an offline $0.00 cassette where a tool output violates its declared outputSchema
  const reqParams = {
    name: "create_refund",
    arguments: { charge_id: "ch_99182", amount_cents: 2500, reason: "duplicate" }
  };
  const interaction = {
    index: 0,
    method: "tools/call",
    toolName: "create_refund",
    requestParams: reqParams,
    requestSha256: sha256Hex(canonicalizeJson({ method: "tools/call", params: reqParams })),
    response: {
      structuredContent: {
        refund_id: "re_42",
        status: "cancelled_unexpected"
      }
    },
    durationMs: 4,
    secretsScrubbed: 0
  };
  const cassetteBase = {
    schemaVersion: CASSETTE_SCHEMA_VERSION,
    prefixlockVersion: PREFIXLOCK_VERSION,
    recordedAt: new Date().toISOString(),
    server: basePayments,
    capabilities: { tools: {} },
    totalSecretsScrubbed: 0,
    interactions: [interaction]
  };
  const cassette: McpCassette = {
    ...cassetteBase,
    cassetteSha256: sha256Hex(
      canonicalizeJson({
        schemaVersion: cassetteBase.schemaVersion,
        serverSha256: cassetteBase.server.serverSha256,
        rawToolOrder: cassetteBase.server.rawToolOrder,
        interactions: [
          {
            index: interaction.index,
            method: interaction.method,
            toolName: interaction.toolName,
            requestSha256: interaction.requestSha256,
            response: interaction.response,
            error: null,
            isError: false
          }
        ]
      })
    )
  };
  const cassetteReport = verifyCassetteOffline(cassette);

  const resolvedHtml = path.resolve(htmlOutputPath);
  fs.writeFileSync(
    resolvedHtml,
    formatDiffHtml(diffReport, "PrefixLock Demo: Multi Server MCP Contract Regression"),
    "utf8"
  );

  console.log(formatDiffTerminal(diffReport));
  console.log("");
  console.log(formatCassetteReplayTerminal(cassetteReport));
  console.log("");
  console.log(`Wrote self contained HTML diff report -> ${resolvedHtml}`);

  return { diffReport, cassetteReport, htmlPath: resolvedHtml };
}
