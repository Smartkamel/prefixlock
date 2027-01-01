import crypto from "node:crypto";
import {
  estimate20TurnCostUsd,
  estimateJsonTokens,
  estimateTextTokens,
  extractSortedEnvKeys,
  roundPct,
  sanitizeCommandPreview
} from "./tokens.js";
import type {
  ContractBudget,
  LockedServerContract,
  LockedSystemPrompt,
  LockedToolContract,
  McpServerSpec,
  PrefixLockfile
} from "./types.js";
import { LOCKFILE_SCHEMA_VERSION, PREFIXLOCK_VERSION } from "./version.js";

export function sha256Hex(input: string): string {
  return crypto.createHash("sha256").update(input, "utf8").digest("hex");
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Recursively canonicalizes JSON / JSON Schema values for stable hashing and diffing:
 * - Sorts object keys lexicographically
 * - Deduplicates and sorts `required` string arrays
 * - Sorts primitive JSON Schema `type` union arrays
 * - Preserves `enum` and tuple array order
 * - Omits `undefined` object properties
 */
export function canonicalizeValue(node: unknown, parentKey?: string): unknown {
  if (Array.isArray(node)) {
    if (parentKey === "required" && node.every((item) => typeof item === "string")) {
      return Array.from(new Set(node as string[])).sort((a, b) => a.localeCompare(b));
    }
    if (parentKey === "type" && node.every((item) => typeof item === "string")) {
      return Array.from(new Set(node as string[])).sort((a, b) => a.localeCompare(b));
    }
    return node.map((item) => canonicalizeValue(item));
  }
  if (isPlainObject(node)) {
    const out: Record<string, unknown> = {};
    const keys = Object.keys(node).sort((a, b) => a.localeCompare(b));
    for (const key of keys) {
      const val = node[key];
      if (val === undefined) continue;
      out[key] = canonicalizeValue(val, key);
    }
    return out;
  }
  return node;
}

export function canonicalizeJson(value: unknown): string {
  return JSON.stringify(canonicalizeValue(value));
}

export function buildLockedToolContract(rawTool: Record<string, unknown>): LockedToolContract {
  const name = typeof rawTool["name"] === "string" ? rawTool["name"] : "unnamed_tool";
  const description = typeof rawTool["description"] === "string" ? rawTool["description"] : "";

  const rawInput = isPlainObject(rawTool["inputSchema"])
    ? rawTool["inputSchema"]
    : { type: "object", properties: {} };
  const inputSchema = canonicalizeValue(rawInput) as Record<string, unknown>;

  const rawOutput = isPlainObject(rawTool["outputSchema"]) ? rawTool["outputSchema"] : undefined;
  const outputSchema = rawOutput
    ? (canonicalizeValue(rawOutput) as Record<string, unknown>)
    : undefined;

  const rawAnnotations = isPlainObject(rawTool["annotations"]) ? rawTool["annotations"] : undefined;
  const annotations = rawAnnotations
    ? (canonicalizeValue(rawAnnotations) as Record<string, unknown>)
    : undefined;

  const descriptionTokens = estimateTextTokens(description);
  const inputSchemaTokens = estimateJsonTokens(inputSchema);
  const outputSchemaTokens = outputSchema ? estimateJsonTokens(outputSchema) : 0;
  const canonicalToolPayload: Record<string, unknown> = {
    name,
    description,
    inputSchema
  };
  if (outputSchema) canonicalToolPayload["outputSchema"] = outputSchema;
  if (annotations) canonicalToolPayload["annotations"] = annotations;

  const totalTokens = estimateJsonTokens(canonicalToolPayload);
  const inputSchemaSha256 = sha256Hex(JSON.stringify(inputSchema));
  const outputSchemaSha256 = outputSchema ? sha256Hex(JSON.stringify(outputSchema)) : undefined;
  const toolSha256 = sha256Hex(JSON.stringify(canonicalToolPayload));

  return {
    name,
    description,
    inputSchema,
    ...(outputSchema ? { outputSchema } : {}),
    ...(annotations ? { annotations } : {}),
    totalTokens,
    descriptionTokens,
    inputSchemaTokens,
    outputSchemaTokens,
    inputSchemaSha256,
    ...(outputSchemaSha256 ? { outputSchemaSha256 } : {}),
    toolSha256
  };
}

export interface BuildServerContractInput {
  spec: Pick<McpServerSpec, "name" | "command" | "args" | "env" | "source">;
  serverInfo?: { name: string; version: string };
  instructions?: string;
  rawTools: Array<Record<string, unknown>>;
  deterministicWireOrder: boolean;
  runsCompleted: number;
}

export function buildLockedServerContract(input: BuildServerContractInput): LockedServerContract {
  const instructions = input.instructions ?? "";
  const instructionsTokens = estimateTextTokens(instructions);
  const instructionsSha256 = sha256Hex(instructions);

  const rawToolOrder = input.rawTools.map((t) =>
    typeof t["name"] === "string" ? t["name"] : "unnamed_tool"
  );
  const tools = input.rawTools
    .map((t) => buildLockedToolContract(t))
    .sort((a, b) => a.name.localeCompare(b.name));

  let descriptionTokens = 0;
  let inputSchemaTokens = 0;
  let outputSchemaTokens = 0;
  let toolsTokens = 0;
  for (const tool of tools) {
    descriptionTokens += tool.descriptionTokens;
    inputSchemaTokens += tool.inputSchemaTokens;
    outputSchemaTokens += tool.outputSchemaTokens;
    toolsTokens += tool.totalTokens;
  }

  const totalTokens = toolsTokens + instructionsTokens;
  const outputSchemaSharePct =
    totalTokens > 0 ? roundPct((outputSchemaTokens / totalTokens) * 100) : 0;

  const serverSha256 = sha256Hex(
    JSON.stringify({
      name: input.spec.name,
      instructionsSha256,
      tools: tools.map((t) => ({ name: t.name, toolSha256: t.toolSha256 }))
    })
  );

  return {
    name: input.spec.name,
    source: input.spec.source,
    commandPreview: sanitizeCommandPreview(input.spec.command, input.spec.args),
    envKeys: extractSortedEnvKeys(input.spec.env),
    ...(input.serverInfo ? { serverInfo: input.serverInfo } : {}),
    instructions,
    instructionsTokens,
    instructionsSha256,
    toolCount: tools.length,
    totalTokens,
    toolsTokens,
    descriptionTokens,
    inputSchemaTokens,
    outputSchemaTokens,
    outputSchemaSharePct,
    rawToolOrder,
    deterministicWireOrder: input.deterministicWireOrder,
    runsCompleted: input.runsCompleted,
    serverSha256,
    cost20Turn: estimate20TurnCostUsd(totalTokens),
    tools
  };
}

export function buildLockedSystemPrompt(text: string, source: string): LockedSystemPrompt {
  const normalized = text.replace(/\r\n/g, "\n");
  const preview =
    normalized.length > 160 ? `${normalized.slice(0, 157)}...` : normalized;
  return {
    source,
    tokens: estimateTextTokens(normalized),
    sha256: sha256Hex(normalized),
    preview
  };
}

export function buildPrefixLockfile(params: {
  servers: LockedServerContract[];
  systemPrompt?: LockedSystemPrompt;
  budget?: ContractBudget;
  generatedAt?: string;
}): PrefixLockfile {
  const sortedServers = [...params.servers].sort((a, b) => a.name.localeCompare(b.name));
  let totalTools = 0;
  let totalTokens = params.systemPrompt?.tokens ?? 0;
  let totalOutputSchemaTokens = 0;

  for (const server of sortedServers) {
    totalTools += server.toolCount;
    totalTokens += server.totalTokens;
    totalOutputSchemaTokens += server.outputSchemaTokens;
  }

  const outputSchemaSharePct =
    totalTokens > 0 ? roundPct((totalOutputSchemaTokens / totalTokens) * 100) : 0;

  const prefixSha256 = sha256Hex(
    JSON.stringify({
      systemSha256: params.systemPrompt?.sha256 ?? null,
      servers: sortedServers.map((s) => ({
        name: s.name,
        serverSha256: s.serverSha256,
        rawToolOrder: s.rawToolOrder
      }))
    })
  );

  return {
    schemaVersion: LOCKFILE_SCHEMA_VERSION,
    prefixlockVersion: PREFIXLOCK_VERSION,
    generatedAt: params.generatedAt ?? new Date().toISOString(),
    prefixSha256,
    totalServers: sortedServers.length,
    totalTools,
    totalTokens,
    totalOutputSchemaTokens,
    outputSchemaSharePct,
    cost20Turn: estimate20TurnCostUsd(totalTokens),
    ...(params.budget ? { budget: params.budget } : {}),
    ...(params.systemPrompt ? { systemPrompt: params.systemPrompt } : {}),
    servers: sortedServers
  };
}
