import { readCassette, verifyCassetteOffline } from "./cassette.js";
import { isPlainObject } from "./canonical.js";
import {
  checkAgainstLockfile,
  generateLockfile,
  parseLockfileOrToolsPayload,
  readLockfile,
  writeLockfile
} from "./lockfile.js";
import { diffPrefixContracts, formatDiffMarkdown } from "./schema-diff.js";
import type { FailOnPolicy } from "./types.js";
import { PREFIXLOCK_VERSION } from "./version.js";

const SUPPORTED_PROTOCOL_VERSIONS = new Set(["2025-03-26", "2024-11-05"]);
const DEFAULT_PROTOCOL_VERSION = "2025-03-26";

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: {
    type: "object";
    properties: Record<string, unknown>;
    required?: string[];
    additionalProperties: false;
  };
}

export const PREFIXLOCK_MCP_TOOLS: McpToolDefinition[] = [
  {
    name: "lock_mcp_prefix",
    description:
      "Probe local MCP servers or a tools JSON snapshot and generate a canonical PrefixLock lockfile with SHA256 fingerprints, token counts, and wire ordering.",
    inputSchema: {
      type: "object",
      properties: {
        configPath: {
          type: "string",
          description: "Optional path to an MCP JSON config file (.mcp.json, .cursor/mcp.json, claude_desktop_config.json)."
        },
        fromJsonPath: {
          type: "string",
          description: "Optional path to an offline tools/list JSON file instead of spawning live servers."
        },
        systemFilePath: {
          type: "string",
          description: "Optional path to a system prompt file (such as CLAUDE.md or AGENTS.md) to lock alongside tool schemas."
        },
        runs: {
          type: "number",
          description: "Number of cold spawns per stdio server to verify wire ordering determinism (default: 2)."
        },
        outputPath: {
          type: "string",
          description: "Optional output path to write the resulting prefixlock.json file. Omit for dry run preview."
        }
      },
      additionalProperties: false
    }
  },
  {
    name: "check_prefix_contract",
    description:
      "Verify live local MCP servers or a candidate JSON snapshot against an existing prefixlock.json contract and report breaking changes, cache busts, and budget violations.",
    inputSchema: {
      type: "object",
      properties: {
        lockfilePath: {
          type: "string",
          description: "Path to the baseline prefixlock.json file (default: prefixlock.json)."
        },
        configPath: {
          type: "string",
          description: "Optional path to an MCP config file to probe."
        },
        fromJsonPath: {
          type: "string",
          description: "Optional path to a candidate tools/list JSON or lockfile for offline checking."
        },
        failOn: {
          type: "string",
          enum: ["breaking", "cache-bust", "budget", "any", "none"],
          description: "Failure policy threshold (default: breaking)."
        },
        maxTotalTokens: {
          type: "number",
          description: "Optional maximum allowed total prefix tokens per turn."
        },
        maxTokenDelta: {
          type: "number",
          description: "Optional maximum allowed token growth relative to the baseline lockfile."
        }
      },
      additionalProperties: false
    }
  },
  {
    name: "diff_tool_schemas",
    description:
      "Semantically compare two serialized tools/list JSON payloads or PrefixLock lockfiles to classify breaking schema changes, prompt cache busts, budget breaches, and safe additive edits.",
    inputSchema: {
      type: "object",
      properties: {
        beforeJson: {
          type: "string",
          description: "Baseline JSON string (PrefixLockfile, { tools: [...] }, or bare tool array)."
        },
        afterJson: {
          type: "string",
          description: "Candidate JSON string (PrefixLockfile, { tools: [...] }, or bare tool array)."
        },
        serverName: {
          type: "string",
          description: "Optional server name label when passing raw tool arrays (default: server)."
        },
        failOn: {
          type: "string",
          enum: ["breaking", "cache-bust", "budget", "any", "none"],
          description: "Failure policy threshold (default: breaking)."
        }
      },
      required: ["beforeJson", "afterJson"],
      additionalProperties: false
    }
  },
  {
    name: "validate_cassette",
    description:
      "Validate a recorded PrefixLock .cassette.json file offline at zero API cost, verifying SHA256 integrity, inputSchema arguments, outputSchema payloads, and optional lockfile compatibility.",
    inputSchema: {
      type: "object",
      properties: {
        cassettePath: {
          type: "string",
          description: "Path to the recorded .cassette.json file."
        },
        lockfilePath: {
          type: "string",
          description: "Optional path to prefixlock.json to also verify server contract compatibility."
        }
      },
      required: ["cassettePath"],
      additionalProperties: false
    }
  },
  {
    name: "estimate_prefix_tax",
    description:
      "Calculate per turn token tax, outputSchema share, and 20 turn Anthropic Opus and Sonnet warm vs broken order USD costs for a serialized MCP tools/list payload or lockfile.",
    inputSchema: {
      type: "object",
      properties: {
        payloadJson: {
          type: "string",
          description: "JSON string containing a PrefixLockfile, { tools: [...] }, or bare tool array."
        },
        serverName: {
          type: "string",
          description: "Optional server label for raw tool arrays (default: server)."
        }
      },
      required: ["payloadJson"],
      additionalProperties: false
    }
  }
];

function okToolResult(text: string, structured: unknown): Record<string, unknown> {
  return {
    content: [{ type: "text", text }],
    structuredContent: structured,
    isError: false
  };
}

function errorToolResult(message: string): Record<string, unknown> {
  return {
    content: [{ type: "text", text: `Error: ${message}` }],
    isError: true
  };
}

export async function handleMcpRequestAsync(
  req: JsonRpcRequest
): Promise<JsonRpcResponse | null> {
  const id = req.id;
  if (req.method === "notifications/initialized" || id === undefined) {
    return null;
  }

  if (req.method === "initialize") {
    const requested =
      isPlainObject(req.params) && typeof req.params["protocolVersion"] === "string"
        ? req.params["protocolVersion"]
        : DEFAULT_PROTOCOL_VERSION;
    const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requested)
      ? requested
      : DEFAULT_PROTOCOL_VERSION;
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion,
        capabilities: { tools: {} },
        serverInfo: {
          name: "prefixlock",
          version: PREFIXLOCK_VERSION
        }
      }
    };
  }

  if (req.method === "ping") {
    return { jsonrpc: "2.0", id, result: {} };
  }

  if (req.method === "tools/list") {
    return {
      jsonrpc: "2.0",
      id,
      result: { tools: PREFIXLOCK_MCP_TOOLS }
    };
  }

  if (req.method === "tools/call") {
    const params = isPlainObject(req.params) ? req.params : {};
    const toolName = typeof params["name"] === "string" ? params["name"] : "";
    const args = isPlainObject(params["arguments"]) ? params["arguments"] : {};

    try {
      switch (toolName) {
        case "lock_mcp_prefix": {
          const lockfile = await generateLockfile({
            ...(typeof args["configPath"] === "string" ? { configPath: args["configPath"] } : {}),
            ...(typeof args["fromJsonPath"] === "string" ? { fromJsonPath: args["fromJsonPath"] } : {}),
            ...(typeof args["systemFilePath"] === "string" ? { systemFilePath: args["systemFilePath"] } : {}),
            ...(typeof args["runs"] === "number" ? { runs: args["runs"] } : {})
          });
          let writtenPath: string | undefined;
          if (typeof args["outputPath"] === "string" && args["outputPath"].trim().length > 0) {
            writtenPath = writeLockfile(args["outputPath"], lockfile);
          }
          const summary = `Locked ${lockfile.totalServers} server(s), ${lockfile.totalTools} tool(s), ${lockfile.totalTokens.toLocaleString()} tokens/turn (${lockfile.outputSchemaSharePct}% outputSchema), prefixSha256=${lockfile.prefixSha256.slice(0, 12)}${writtenPath ? ` -> wrote ${writtenPath}` : " (preview)"}.`;
          return {
            jsonrpc: "2.0",
            id,
            result: okToolResult(summary, { lockfile, ...(writtenPath ? { writtenPath } : {}) })
          };
        }

        case "check_prefix_contract": {
          const lockfilePath =
            typeof args["lockfilePath"] === "string" ? args["lockfilePath"] : "prefixlock.json";
          const failOn = (typeof args["failOn"] === "string" ? args["failOn"] : "breaking") as FailOnPolicy;
          const budget = {
            ...(typeof args["maxTotalTokens"] === "number" ? { maxTotalTokens: args["maxTotalTokens"] } : {}),
            ...(typeof args["maxTokenDelta"] === "number" ? { maxTokenDelta: args["maxTokenDelta"] } : {})
          };
          const { report } = await checkAgainstLockfile(
            lockfilePath,
            {
              ...(typeof args["configPath"] === "string" ? { configPath: args["configPath"] } : {}),
              ...(typeof args["fromJsonPath"] === "string" ? { fromJsonPath: args["fromJsonPath"] } : {})
            },
            {
              failOn,
              ...(Object.keys(budget).length > 0 ? { budget } : {})
            }
          );
          return {
            jsonrpc: "2.0",
            id,
            result: okToolResult(formatDiffMarkdown(report), report)
          };
        }

        case "diff_tool_schemas": {
          const beforeJson = typeof args["beforeJson"] === "string" ? args["beforeJson"] : "";
          const afterJson = typeof args["afterJson"] === "string" ? args["afterJson"] : "";
          const serverName = typeof args["serverName"] === "string" ? args["serverName"] : "server";
          const failOn = (typeof args["failOn"] === "string" ? args["failOn"] : "breaking") as FailOnPolicy;
          const before = parseLockfileOrToolsPayload(JSON.parse(beforeJson), serverName, "before");
          const after = parseLockfileOrToolsPayload(JSON.parse(afterJson), serverName, "after");
          const report = diffPrefixContracts(before, after, { failOn });
          return {
            jsonrpc: "2.0",
            id,
            result: okToolResult(formatDiffMarkdown(report), report)
          };
        }

        case "validate_cassette": {
          const cassettePath = typeof args["cassettePath"] === "string" ? args["cassettePath"] : "";
          const cassette = readCassette(cassettePath);
          const lockfile =
            typeof args["lockfilePath"] === "string" ? readLockfile(args["lockfilePath"]) : undefined;
          const report = verifyCassetteOffline(cassette, {
            cassettePath,
            ...(lockfile ? { lockfile } : {})
          });
          const summary = `Cassette replay ${report.passed ? "PASSED" : "FAILED"} (${report.interactionsPassed}/${report.interactionsChecked} interactions passed, integrity=${report.integrityValid}, findings=${report.findings.length}).`;
          return {
            jsonrpc: "2.0",
            id,
            result: okToolResult(summary, report)
          };
        }

        case "estimate_prefix_tax": {
          const payloadJson = typeof args["payloadJson"] === "string" ? args["payloadJson"] : "";
          const serverName = typeof args["serverName"] === "string" ? args["serverName"] : "server";
          const lock = parseLockfileOrToolsPayload(JSON.parse(payloadJson), serverName, "payload");
          const summary = `${lock.totalTools} tool(s), ${lock.totalTokens.toLocaleString()} tokens/turn (${lock.outputSchemaSharePct}% outputSchema). Opus 20 turn: $${lock.cost20Turn.opus20TurnWarmUsd.toFixed(4)} warm vs $${lock.cost20Turn.opus20TurnBrokenOrderUsd.toFixed(4)} broken order.`;
          return {
            jsonrpc: "2.0",
            id,
            result: okToolResult(summary, {
              totalServers: lock.totalServers,
              totalTools: lock.totalTools,
              totalTokens: lock.totalTokens,
              totalOutputSchemaTokens: lock.totalOutputSchemaTokens,
              outputSchemaSharePct: lock.outputSchemaSharePct,
              cost20Turn: lock.cost20Turn,
              servers: lock.servers.map((s) => ({
                name: s.name,
                toolCount: s.toolCount,
                totalTokens: s.totalTokens,
                inputSchemaTokens: s.inputSchemaTokens,
                outputSchemaTokens: s.outputSchemaTokens,
                descriptionTokens: s.descriptionTokens,
                instructionsTokens: s.instructionsTokens,
                outputSchemaSharePct: s.outputSchemaSharePct
              }))
            })
          };
        }

        default:
          return {
            jsonrpc: "2.0",
            id,
            result: errorToolResult(`Unknown tool "${toolName}"`)
          };
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        jsonrpc: "2.0",
        id,
        result: errorToolResult(msg)
      };
    }
  }

  return {
    jsonrpc: "2.0",
    id,
    error: { code: -32601, message: `Method not found: ${req.method}` }
  };
}

export function startMcpStdioServer(): void {
  let buffer = Buffer.alloc(0);
  let useContentLength = false;

  const writeResponse = (res: JsonRpcResponse): void => {
    const body = JSON.stringify(res);
    if (useContentLength) {
      process.stdout.write(`Content-Length: ${Buffer.byteLength(body, "utf8")}\r\n\r\n${body}`);
    } else {
      process.stdout.write(`${body}\n`);
    }
  };

  const dispatch = (rawText: string): void => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      writeResponse({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error" }
      });
      return;
    }
    if (!isPlainObject(parsed) || typeof parsed["method"] !== "string") {
      return;
    }
    void handleMcpRequestAsync(parsed as unknown as JsonRpcRequest).then((res) => {
      if (res) writeResponse(res);
    });
  };

  process.stdin.on("data", (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length > 0) {
      const headerMatch = /^Content-Length:\s*(\d+)\r?\n/i.exec(
        buffer.subarray(0, Math.min(buffer.length, 256)).toString("latin1")
      );
      if (headerMatch) {
        useContentLength = true;
        const sepIdx = buffer.indexOf("\r\n\r\n");
        const lfSepIdx = sepIdx === -1 ? buffer.indexOf("\n\n") : -1;
        const headerEnd = sepIdx !== -1 ? sepIdx + 4 : lfSepIdx !== -1 ? lfSepIdx + 2 : -1;
        if (headerEnd === -1) return;
        const len = Number.parseInt(headerMatch[1] ?? "0", 10);
        if (buffer.length < headerEnd + len) return;
        const body = buffer.subarray(headerEnd, headerEnd + len).toString("utf8");
        buffer = buffer.subarray(headerEnd + len);
        dispatch(body);
        continue;
      }

      const nl = buffer.indexOf("\n");
      if (nl === -1) return;
      const line = buffer.subarray(0, nl).toString("utf8").trim();
      buffer = buffer.subarray(nl + 1);
      if (line) dispatch(line);
    }
  });
}
