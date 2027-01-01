import { canonicalizeJson, isPlainObject } from "./canonical.js";
import { estimate20TurnCostUsd, roundPct, roundUsd } from "./tokens.js";
import type {
  CheckPolicyOptions,
  ContractBudget,
  ContractDiffReport,
  DriftFinding,
  DriftSeverity,
  FailOnPolicy,
  LockedServerContract,
  LockedToolContract,
  PrefixLockfile
} from "./types.js";
import { PREFIXLOCK_VERSION } from "./version.js";

function normalizeTypes(raw: unknown): string[] | null {
  if (typeof raw === "string") return [raw];
  if (Array.isArray(raw)) {
    const valid = raw.filter((v): v is string => typeof v === "string");
    return valid.length > 0 ? Array.from(new Set(valid)).sort() : null;
  }
  return null;
}

/**
 * Checks whether every value accepted by `prevTypes` is still accepted by `nextTypes`.
 * Note: JSON Schema `number` accepts `integer`, so `integer -> number` is a widening
 * whereas `number -> integer` is a breaking narrowing.
 */
function isTypeCompatibleForInput(prevTypes: string[], nextTypes: string[]): boolean {
  for (const prev of prevTypes) {
    if (nextTypes.includes(prev)) continue;
    if (prev === "integer" && nextTypes.includes("number")) continue;
    return false;
  }
  return true;
}

function getRequiredSet(schema: Record<string, unknown>): Set<string> {
  if (!Array.isArray(schema["required"])) return new Set();
  return new Set(schema["required"].filter((v): v is string => typeof v === "string"));
}

function getProperties(schema: Record<string, unknown>): Record<string, Record<string, unknown>> {
  if (!isPlainObject(schema["properties"])) return {};
  const out: Record<string, Record<string, unknown>> = {};
  for (const [k, v] of Object.entries(schema["properties"])) {
    if (isPlainObject(v)) out[k] = v;
  }
  return out;
}

function compareInputSchemas(
  prev: Record<string, unknown>,
  next: Record<string, unknown>,
  server: string,
  tool: string,
  path: string,
  findings: DriftFinding[]
): void {
  // 1. Type compatibility (contravariant for inputs: narrowing breaks callers, widening is safe)
  const prevTypes = normalizeTypes(prev["type"]);
  const nextTypes = normalizeTypes(next["type"]);
  if (prevTypes && nextTypes && canonicalizeJson(prevTypes) !== canonicalizeJson(nextTypes)) {
    if (!isTypeCompatibleForInput(prevTypes, nextTypes)) {
      findings.push({
        severity: "breaking",
        code: "input_type_narrowed",
        server,
        tool,
        path,
        message: `Input schema type at ${path} changed incompatibly from [${prevTypes.join(", ")}] to [${nextTypes.join(", ")}]`,
        before: prevTypes,
        after: nextTypes
      });
    } else {
      findings.push({
        severity: "safe_additive",
        code: "input_type_widened",
        server,
        tool,
        path,
        message: `Input schema type at ${path} widened from [${prevTypes.join(", ")}] to [${nextTypes.join(", ")}]`,
        before: prevTypes,
        after: nextTypes
      });
    }
  }

  // 2. Enum compatibility
  const prevEnum = Array.isArray(prev["enum"]) ? prev["enum"] : null;
  const nextEnum = Array.isArray(next["enum"]) ? next["enum"] : null;
  if (prevEnum && nextEnum) {
    const prevSet = new Set(prevEnum.map((v) => canonicalizeJson(v)));
    const nextSet = new Set(nextEnum.map((v) => canonicalizeJson(v)));
    const removed = prevEnum.filter((v) => !nextSet.has(canonicalizeJson(v)));
    const added = nextEnum.filter((v) => !prevSet.has(canonicalizeJson(v)));
    if (removed.length > 0) {
      findings.push({
        severity: "breaking",
        code: "input_enum_narrowed",
        server,
        tool,
        path,
        message: `Input enum at ${path} removed allowed value(s): ${removed.map((v) => JSON.stringify(v)).join(", ")}`,
        before: prevEnum,
        after: nextEnum
      });
    }
    if (added.length > 0) {
      findings.push({
        severity: "safe_additive",
        code: "input_enum_widened",
        server,
        tool,
        path,
        message: `Input enum at ${path} added allowed value(s): ${added.map((v) => JSON.stringify(v)).join(", ")}`,
        before: prevEnum,
        after: nextEnum
      });
    }
  } else if (!prevEnum && nextEnum) {
    findings.push({
      severity: "breaking",
      code: "input_enum_narrowed",
      server,
      tool,
      path,
      message: `Input at ${path} added restrictive enum constraint (${nextEnum.length} allowed values)`,
      before: null,
      after: nextEnum
    });
  } else if (prevEnum && !nextEnum) {
    findings.push({
      severity: "safe_additive",
      code: "input_enum_widened",
      server,
      tool,
      path,
      message: `Input at ${path} removed enum restriction`,
      before: prevEnum,
      after: null
    });
  }

  // 3. Numeric / string / array bounds
  const lowerBounds: Array<{ key: string; label: string }> = [
    { key: "minimum", label: "minimum" },
    { key: "minLength", label: "minLength" },
    { key: "minItems", label: "minItems" }
  ];
  for (const bound of lowerBounds) {
    const a = typeof prev[bound.key] === "number" ? (prev[bound.key] as number) : undefined;
    const b = typeof next[bound.key] === "number" ? (next[bound.key] as number) : undefined;
    if ((a === undefined && b !== undefined) || (a !== undefined && b !== undefined && b > a)) {
      findings.push({
        severity: "breaking",
        code: "input_constraint_tightened",
        server,
        tool,
        path,
        message: `Input ${bound.label} at ${path} tightened from ${a ?? "unbounded"} to ${b}`,
        before: a ?? null,
        after: b
      });
    } else if ((a !== undefined && b === undefined) || (a !== undefined && b !== undefined && b < a)) {
      findings.push({
        severity: "safe_additive",
        code: "input_constraint_relaxed",
        server,
        tool,
        path,
        message: `Input ${bound.label} at ${path} relaxed from ${a} to ${b ?? "unbounded"}`,
        before: a,
        after: b ?? null
      });
    }
  }

  const upperBounds: Array<{ key: string; label: string }> = [
    { key: "maximum", label: "maximum" },
    { key: "maxLength", label: "maxLength" },
    { key: "maxItems", label: "maxItems" }
  ];
  for (const bound of upperBounds) {
    const a = typeof prev[bound.key] === "number" ? (prev[bound.key] as number) : undefined;
    const b = typeof next[bound.key] === "number" ? (next[bound.key] as number) : undefined;
    if ((a === undefined && b !== undefined) || (a !== undefined && b !== undefined && b < a)) {
      findings.push({
        severity: "breaking",
        code: "input_constraint_tightened",
        server,
        tool,
        path,
        message: `Input ${bound.label} at ${path} tightened from ${a ?? "unbounded"} to ${b}`,
        before: a ?? null,
        after: b
      });
    } else if ((a !== undefined && b === undefined) || (a !== undefined && b !== undefined && b > a)) {
      findings.push({
        severity: "safe_additive",
        code: "input_constraint_relaxed",
        server,
        tool,
        path,
        message: `Input ${bound.label} at ${path} relaxed from ${a} to ${b ?? "unbounded"}`,
        before: a,
        after: b ?? null
      });
    }
  }

  // 4. Property description changes invalidate prompt cache
  if (
    typeof prev["description"] === "string" &&
    typeof next["description"] === "string" &&
    prev["description"] !== next["description"]
  ) {
    findings.push({
      severity: "cache_bust",
      code: "description_changed",
      server,
      tool,
      path,
      message: `Schema description changed at ${path}`,
      before: prev["description"],
      after: next["description"]
    });
  } else if (
    (typeof prev["description"] === "string") !== (typeof next["description"] === "string")
  ) {
    findings.push({
      severity: "cache_bust",
      code: "description_changed",
      server,
      tool,
      path,
      message: `Schema description added or removed at ${path}`,
      before: prev["description"] ?? null,
      after: next["description"] ?? null
    });
  }

  // 5. Object required & properties
  const prevReq = getRequiredSet(prev);
  const nextReq = getRequiredSet(next);
  const prevProps = getProperties(prev);
  const nextProps = getProperties(next);
  const nextClosed = next["additionalProperties"] === false;

  for (const key of nextReq) {
    if (!prevReq.has(key)) {
      findings.push({
        severity: "breaking",
        code: "required_param_added",
        server,
        tool,
        path: `${path}.${key}`,
        message: `Required input parameter "${key}" added at ${path}`,
        before: false,
        after: true
      });
    }
  }

  for (const key of prevReq) {
    if (!nextReq.has(key) && key in nextProps) {
      findings.push({
        severity: "safe_additive",
        code: "required_param_relaxed",
        server,
        tool,
        path: `${path}.${key}`,
        message: `Previously required parameter "${key}" is now optional at ${path}`,
        before: true,
        after: false
      });
    }
  }

  for (const key of Object.keys(prevProps)) {
    const childPath = `${path}.${key}`;
    if (!(key in nextProps)) {
      if (nextClosed || prevReq.has(key)) {
        findings.push({
          severity: "breaking",
          code: "closed_input_property_removed",
          server,
          tool,
          path: childPath,
          message: `Input property "${key}" removed at ${path}${nextClosed ? " (additionalProperties is false)" : " (was required)"}`,
          before: prevProps[key],
          after: null
        });
      } else {
        findings.push({
          severity: "cache_bust",
          code: "schema_metadata_changed",
          server,
          tool,
          path: childPath,
          message: `Optional input property "${key}" removed from schema at ${path}`,
          before: prevProps[key],
          after: null
        });
      }
    } else {
      compareInputSchemas(prevProps[key]!, nextProps[key]!, server, tool, childPath, findings);
    }
  }

  for (const key of Object.keys(nextProps)) {
    if (!(key in prevProps) && !nextReq.has(key)) {
      findings.push({
        severity: "safe_additive",
        code: "optional_param_added",
        server,
        tool,
        path: `${path}.${key}`,
        message: `Optional input parameter "${key}" added at ${path}`,
        before: null,
        after: nextProps[key]
      });
    }
  }

  // 6. Array items
  if (isPlainObject(prev["items"]) && isPlainObject(next["items"])) {
    compareInputSchemas(
      prev["items"],
      next["items"],
      server,
      tool,
      `${path}[]`,
      findings
    );
  }
}

function compareOutputSchemas(
  prev: Record<string, unknown> | undefined,
  next: Record<string, unknown> | undefined,
  server: string,
  tool: string,
  path: string,
  findings: DriftFinding[]
): void {
  if (!prev && !next) return;
  if (!prev && next) {
    findings.push({
      severity: "cache_bust",
      code: "schema_metadata_changed",
      server,
      tool,
      path,
      message: `Tool "${tool}" added outputSchema (increases prompt prefix tokens)`
    });
    return;
  }
  if (prev && !next) {
    findings.push({
      severity: "breaking",
      code: "output_required_removed",
      server,
      tool,
      path,
      message: `Tool "${tool}" removed declared outputSchema`
    });
    return;
  }
  if (!prev || !next) return;

  // Covariant output checks: removing required output fields or changing types breaks consumers
  const prevTypes = normalizeTypes(prev["type"]);
  const nextTypes = normalizeTypes(next["type"]);
  if (prevTypes && nextTypes && canonicalizeJson(prevTypes) !== canonicalizeJson(nextTypes)) {
    // Output narrowing (e.g. [string, null] -> string) is safe for consumers; widening/changing breaks
    const consumerSafe = isTypeCompatibleForInput(nextTypes, prevTypes);
    if (!consumerSafe) {
      findings.push({
        severity: "breaking",
        code: "output_type_changed",
        server,
        tool,
        path,
        message: `Output schema type at ${path} changed incompatibly from [${prevTypes.join(", ")}] to [${nextTypes.join(", ")}]`,
        before: prevTypes,
        after: nextTypes
      });
    }
  }

  const prevReq = getRequiredSet(prev);
  const nextReq = getRequiredSet(next);
  const prevProps = getProperties(prev);
  const nextProps = getProperties(next);

  for (const key of prevReq) {
    if (!nextReq.has(key)) {
      findings.push({
        severity: "breaking",
        code: "output_required_removed",
        server,
        tool,
        path: `${path}.${key}`,
        message: `Required output field "${key}" was removed or made optional at ${path}`
      });
    }
  }

  for (const key of Object.keys(prevProps)) {
    if (!(key in nextProps)) {
      findings.push({
        severity: "breaking",
        code: "output_required_removed",
        server,
        tool,
        path: `${path}.${key}`,
        message: `Output field "${key}" removed at ${path}`
      });
    } else {
      compareOutputSchemas(
        prevProps[key],
        nextProps[key],
        server,
        tool,
        `${path}.${key}`,
        findings
      );
    }
  }

  if (isPlainObject(prev["items"]) && isPlainObject(next["items"])) {
    compareOutputSchemas(prev["items"], next["items"], server, tool, `${path}[]`, findings);
  }
}

function computeFirstInvalidatedTokenOffset(
  baseline: PrefixLockfile,
  candidate: PrefixLockfile
): number | null {
  let offset = 0;

  // 1. System prompt sits at token offset 0
  const baseSys = baseline.systemPrompt;
  const candSys = candidate.systemPrompt;
  if ((baseSys?.sha256 ?? null) !== (candSys?.sha256 ?? null)) {
    return 0;
  }
  offset += baseSys?.tokens ?? 0;

  // 2. Servers in canonical server order, tools in raw wire order
  const maxServers = Math.max(baseline.servers.length, candidate.servers.length);
  for (let i = 0; i < maxServers; i += 1) {
    const bSrv = baseline.servers[i];
    const cSrv = candidate.servers[i];
    if (!bSrv || !cSrv || bSrv.name !== cSrv.name) {
      return offset;
    }

    // Server instructions come before its tools
    if (bSrv.instructionsSha256 !== cSrv.instructionsSha256) {
      return offset;
    }
    offset += bSrv.instructionsTokens;

    const bToolMap = new Map<string, LockedToolContract>(bSrv.tools.map((t) => [t.name, t]));
    const cToolMap = new Map<string, LockedToolContract>(cSrv.tools.map((t) => [t.name, t]));
    const maxTools = Math.max(bSrv.rawToolOrder.length, cSrv.rawToolOrder.length);
    for (let j = 0; j < maxTools; j += 1) {
      const bName = bSrv.rawToolOrder[j];
      const cName = cSrv.rawToolOrder[j];
      if (!bName || !cName || bName !== cName) {
        return offset;
      }
      const bTool = bToolMap.get(bName);
      const cTool = cToolMap.get(cName);
      if (!bTool || !cTool || bTool.toolSha256 !== cTool.toolSha256) {
        return offset;
      }
      offset += bTool.totalTokens;
    }
  }

  return null;
}

function evaluateBudgets(
  baseline: PrefixLockfile,
  candidate: PrefixLockfile,
  budget: ContractBudget | undefined,
  findings: DriftFinding[]
): void {
  if (!budget) return;

  if (budget.maxTotalTokens !== undefined && candidate.totalTokens > budget.maxTotalTokens) {
    findings.push({
      severity: "budget_exceeded",
      code: "total_token_budget_exceeded",
      message: `Total prefix tokens (${candidate.totalTokens}) exceeded maxTotalTokens budget (${budget.maxTotalTokens})`,
      before: budget.maxTotalTokens,
      after: candidate.totalTokens,
      tokenDelta: candidate.totalTokens - budget.maxTotalTokens
    });
  }

  if (
    budget.maxOutputSchemaPct !== undefined &&
    candidate.outputSchemaSharePct > budget.maxOutputSchemaPct
  ) {
    findings.push({
      severity: "budget_exceeded",
      code: "output_schema_share_exceeded",
      message: `Combined outputSchema share (${candidate.outputSchemaSharePct}%) exceeded maxOutputSchemaPct (${budget.maxOutputSchemaPct}%)`,
      before: budget.maxOutputSchemaPct,
      after: candidate.outputSchemaSharePct
    });
  }

  const delta = candidate.totalTokens - baseline.totalTokens;
  if (budget.maxTokenDelta !== undefined && delta > budget.maxTokenDelta) {
    findings.push({
      severity: "budget_exceeded",
      code: "token_growth_exceeded",
      message: `Prefix grew by +${delta} tokens, exceeding maxTokenDelta (+${budget.maxTokenDelta})`,
      before: baseline.totalTokens,
      after: candidate.totalTokens,
      tokenDelta: delta
    });
  }

  if (budget.maxTokenGrowthPct !== undefined && baseline.totalTokens > 0) {
    const pct = roundPct((delta / baseline.totalTokens) * 100);
    if (pct > budget.maxTokenGrowthPct) {
      findings.push({
        severity: "budget_exceeded",
        code: "token_growth_exceeded",
        message: `Prefix grew by +${pct}%, exceeding maxTokenGrowthPct (+${budget.maxTokenGrowthPct}%)`,
        before: baseline.totalTokens,
        after: candidate.totalTokens,
        tokenDelta: delta
      });
    }
  }

  for (const srv of candidate.servers) {
    if (budget.maxServerTokens !== undefined && srv.totalTokens > budget.maxServerTokens) {
      findings.push({
        severity: "budget_exceeded",
        code: "server_token_budget_exceeded",
        server: srv.name,
        message: `Server "${srv.name}" uses ${srv.totalTokens} tokens/turn, exceeding maxServerTokens (${budget.maxServerTokens})`,
        before: budget.maxServerTokens,
        after: srv.totalTokens,
        tokenDelta: srv.totalTokens - budget.maxServerTokens
      });
    }
    if (
      budget.maxOutputSchemaPct !== undefined &&
      srv.outputSchemaSharePct > budget.maxOutputSchemaPct
    ) {
      findings.push({
        severity: "budget_exceeded",
        code: "output_schema_share_exceeded",
        server: srv.name,
        message: `Server "${srv.name}" outputSchema share (${srv.outputSchemaSharePct}%) exceeded maxOutputSchemaPct (${budget.maxOutputSchemaPct}%)`,
        before: budget.maxOutputSchemaPct,
        after: srv.outputSchemaSharePct
      });
    }
    if (budget.maxToolTokens !== undefined) {
      for (const tool of srv.tools) {
        if (tool.totalTokens > budget.maxToolTokens) {
          findings.push({
            severity: "budget_exceeded",
            code: "tool_token_budget_exceeded",
            server: srv.name,
            tool: tool.name,
            message: `Tool "${tool.name}" on "${srv.name}" uses ${tool.totalTokens} tokens/turn, exceeding maxToolTokens (${budget.maxToolTokens})`,
            before: budget.maxToolTokens,
            after: tool.totalTokens,
            tokenDelta: tool.totalTokens - budget.maxToolTokens
          });
        }
      }
    }
  }
}

function shouldFail(counts: Record<DriftSeverity, number>, policy: FailOnPolicy): boolean {
  switch (policy) {
    case "none":
      return false;
    case "breaking":
      return counts.breaking > 0 || counts.budget_exceeded > 0;
    case "budget":
      return counts.budget_exceeded > 0;
    case "cache-bust":
      return counts.breaking > 0 || counts.cache_bust > 0 || counts.budget_exceeded > 0;
    case "any":
      return (
        counts.breaking > 0 ||
        counts.cache_bust > 0 ||
        counts.budget_exceeded > 0 ||
        counts.safe_additive > 0
      );
  }
}

export function diffPrefixContracts(
  baseline: PrefixLockfile,
  candidate: PrefixLockfile,
  options: CheckPolicyOptions = {}
): ContractDiffReport {
  const findings: DriftFinding[] = [];
  const failOn: FailOnPolicy = options.failOn ?? "breaking";

  // 1. System prompt drift
  if ((baseline.systemPrompt?.sha256 ?? null) !== (candidate.systemPrompt?.sha256 ?? null)) {
    findings.push({
      severity: "cache_bust",
      code: "system_prompt_changed",
      message: `System prompt hash changed (${baseline.systemPrompt?.tokens ?? 0} -> ${candidate.systemPrompt?.tokens ?? 0} tokens); invalidates entire prompt cache at offset 0`,
      before: baseline.systemPrompt?.sha256 ?? null,
      after: candidate.systemPrompt?.sha256 ?? null,
      tokenDelta: (candidate.systemPrompt?.tokens ?? 0) - (baseline.systemPrompt?.tokens ?? 0)
    });
  }

  // 2. Compare servers
  const baseServers = new Map<string, LockedServerContract>(
    baseline.servers.map((s) => [s.name, s])
  );
  const candServers = new Map<string, LockedServerContract>(
    candidate.servers.map((s) => [s.name, s])
  );

  for (const [name, bSrv] of baseServers) {
    const cSrv = candServers.get(name);
    if (!cSrv) {
      findings.push({
        severity: "breaking",
        code: "server_removed",
        server: name,
        message: `MCP server "${name}" (${bSrv.toolCount} tools) was removed`,
        tokenDelta: -bSrv.totalTokens
      });
      continue;
    }

    if (!cSrv.deterministicWireOrder) {
      findings.push({
        severity: "cache_bust",
        code: "unstable_spawn_order",
        server: name,
        message: `Server "${name}" returned non deterministic tools/list ordering across ${cSrv.runsCompleted} spawns`
      });
    }

    // Wire-order drift check when tool set is identical or overlapping
    const baseOrder = bSrv.rawToolOrder;
    const candOrder = cSrv.rawToolOrder;
    const sharedBaseOrder = baseOrder.filter((t) => candOrder.includes(t));
    const sharedCandOrder = candOrder.filter((t) => baseOrder.includes(t));
    if (
      sharedBaseOrder.length > 1 &&
      canonicalizeJson(sharedBaseOrder) !== canonicalizeJson(sharedCandOrder)
    ) {
      findings.push({
        severity: "cache_bust",
        code: "raw_order_drifted",
        server: name,
        message: `Server "${name}" changed wire order of tools/list (${sharedBaseOrder.slice(0, 4).join(", ")} -> ${sharedCandOrder.slice(0, 4).join(", ")})`,
        before: sharedBaseOrder,
        after: sharedCandOrder
      });
    }

    // Server instructions drift
    if (bSrv.instructionsSha256 !== cSrv.instructionsSha256) {
      findings.push({
        severity: "cache_bust",
        code: "instructions_changed",
        server: name,
        message: `Server "${name}" instructions changed (${bSrv.instructionsTokens} -> ${cSrv.instructionsTokens} tokens)`,
        tokenDelta: cSrv.instructionsTokens - bSrv.instructionsTokens
      });
    }

    // Tool-by-tool semantic comparison
    const bTools = new Map<string, LockedToolContract>(bSrv.tools.map((t) => [t.name, t]));
    const cTools = new Map<string, LockedToolContract>(cSrv.tools.map((t) => [t.name, t]));

    for (const [toolName, bTool] of bTools) {
      const cTool = cTools.get(toolName);
      if (!cTool) {
        findings.push({
          severity: "breaking",
          code: "tool_removed",
          server: name,
          tool: toolName,
          message: `Tool "${toolName}" was removed from server "${name}"`,
          tokenDelta: -bTool.totalTokens
        });
        continue;
      }

      if (bTool.toolSha256 === cTool.toolSha256) continue;

      const beforeCount = findings.length;

      if (bTool.description !== cTool.description) {
        findings.push({
          severity: "cache_bust",
          code: "description_changed",
          server: name,
          tool: toolName,
          message: `Tool "${toolName}" description edited (${bTool.descriptionTokens} -> ${cTool.descriptionTokens} tokens)`,
          tokenDelta: cTool.descriptionTokens - bTool.descriptionTokens
        });
      }

      if (bTool.inputSchemaSha256 !== cTool.inputSchemaSha256) {
        compareInputSchemas(
          bTool.inputSchema,
          cTool.inputSchema,
          name,
          toolName,
          "input",
          findings
        );
      }

      if (bTool.outputSchemaSha256 !== cTool.outputSchemaSha256) {
        compareOutputSchemas(
          bTool.outputSchema,
          cTool.outputSchema,
          name,
          toolName,
          "output",
          findings
        );
      }

      if (findings.length === beforeCount) {
        findings.push({
          severity: "cache_bust",
          code: "schema_metadata_changed",
          server: name,
          tool: toolName,
          message: `Tool "${toolName}" schema metadata or annotations changed`,
          tokenDelta: cTool.totalTokens - bTool.totalTokens
        });
      }
    }

    for (const [toolName, cTool] of cTools) {
      if (!bTools.has(toolName)) {
        findings.push({
          severity: "safe_additive",
          code: "tool_added",
          server: name,
          tool: toolName,
          message: `Tool "${toolName}" added to server "${name}" (+${cTool.totalTokens} tokens/turn)`,
          tokenDelta: cTool.totalTokens
        });
      }
    }
  }

  for (const [name, cSrv] of candServers) {
    if (!baseServers.has(name)) {
      findings.push({
        severity: "safe_additive",
        code: "server_added",
        server: name,
        message: `MCP server "${name}" added (${cSrv.toolCount} tools, +${cSrv.totalTokens} tokens/turn)`,
        tokenDelta: cSrv.totalTokens
      });
    }
  }

  // 3. Budget checks (merge lockfile budget with CLI override budget)
  const mergedBudget: ContractBudget | undefined =
    baseline.budget || options.budget
      ? {
          ...(baseline.budget ?? {}),
          ...(options.budget ?? {})
        }
      : undefined;
  evaluateBudgets(baseline, candidate, mergedBudget, findings);

  // 4. Summarize severities and prompt cache invalidation impact
  const counts: Record<DriftSeverity, number> = {
    breaking: 0,
    cache_bust: 0,
    budget_exceeded: 0,
    safe_additive: 0
  };
  for (const f of findings) {
    counts[f.severity] += 1;
  }

  const firstInvalidatedTokenOffset = computeFirstInvalidatedTokenOffset(baseline, candidate);
  const invalidatedPrefixTokens =
    firstInvalidatedTokenOffset === null
      ? 0
      : Math.max(0, candidate.totalTokens - firstInvalidatedTokenOffset);

  const invalidatedCost = estimate20TurnCostUsd(invalidatedPrefixTokens);
  const estimated20TurnOpusPenaltyUsd = roundUsd(
    Math.max(0, invalidatedCost.opus20TurnBrokenOrderUsd - invalidatedCost.opus20TurnWarmUsd)
  );
  const estimated20TurnSonnetPenaltyUsd = roundUsd(
    Math.max(0, invalidatedCost.sonnet20TurnBrokenOrderUsd - invalidatedCost.sonnet20TurnWarmUsd)
  );

  const tokenDelta = candidate.totalTokens - baseline.totalTokens;
  const tokenDeltaPct =
    baseline.totalTokens > 0 ? roundPct((tokenDelta / baseline.totalTokens) * 100) : 0;

  const failed = shouldFail(counts, failOn);

  return {
    generatedAt: new Date().toISOString(),
    prefixlockVersion: PREFIXLOCK_VERSION,
    passed: !failed,
    exitCode: failed ? 1 : 0,
    failOn,
    baselinePrefixSha256: baseline.prefixSha256,
    candidatePrefixSha256: candidate.prefixSha256,
    exactMatch:
      baseline.prefixSha256 === candidate.prefixSha256 &&
      findings.length === 0,
    baselineTokens: baseline.totalTokens,
    candidateTokens: candidate.totalTokens,
    tokenDelta,
    tokenDeltaPct,
    baselineTools: baseline.totalTools,
    candidateTools: candidate.totalTools,
    baselineOutputSchemaPct: baseline.outputSchemaSharePct,
    candidateOutputSchemaPct: candidate.outputSchemaSharePct,
    firstInvalidatedTokenOffset,
    invalidatedPrefixTokens,
    estimated20TurnOpusPenaltyUsd,
    estimated20TurnSonnetPenaltyUsd,
    counts,
    findings
  };
}

export function formatDiffTerminal(report: ContractDiffReport): string {
  const lines: string[] = [];
  const statusTag = report.passed ? "PASS" : "FAIL";
  const sign = report.tokenDelta >= 0 ? "+" : "";
  lines.push(`PrefixLock Contract Check [${statusTag}] (policy: --fail-on ${report.failOn})`);
  lines.push(
    `Prefix Tokens: ${report.baselineTokens.toLocaleString()} -> ${report.candidateTokens.toLocaleString()} (${sign}${report.tokenDelta.toLocaleString()}, ${sign}${report.tokenDeltaPct}%) | Tools: ${report.baselineTools} -> ${report.candidateTools}`
  );
  lines.push(
    `OutputSchema Share: ${report.baselineOutputSchemaPct}% -> ${report.candidateOutputSchemaPct}% | Prefix SHA256: ${report.candidatePrefixSha256.slice(0, 12)}`
  );
  if (report.firstInvalidatedTokenOffset !== null) {
    lines.push(
      `Prompt Cache Break Offset: token #${report.firstInvalidatedTokenOffset.toLocaleString()} (${report.invalidatedPrefixTokens.toLocaleString()} trailing prefix tokens invalidated | 20 turn penalty: +$${report.estimated20TurnOpusPenaltyUsd.toFixed(4)} Opus / +$${report.estimated20TurnSonnetPenaltyUsd.toFixed(4)} Sonnet)`
    );
  } else {
    lines.push("Prompt Cache Prefix: INTACT (0 invalidated tokens)");
  }
  lines.push(
    `Findings: ${report.counts.breaking} BREAKING | ${report.counts.cache_bust} CACHE_BUST | ${report.counts.budget_exceeded} BUDGET | ${report.counts.safe_additive} SAFE_ADDITIVE`
  );

  if (report.findings.length > 0) {
    lines.push("");
    for (const f of report.findings) {
      const tag = f.severity.toUpperCase();
      const scope = [f.server, f.tool, f.path].filter(Boolean).join(" :: ");
      lines.push(`  [${tag}] ${scope ? `${scope} -> ` : ""}${f.message}`);
    }
  }
  return lines.join("\n");
}

export function formatDiffMarkdown(report: ContractDiffReport): string {
  const sign = report.tokenDelta >= 0 ? "+" : "";
  const status = report.passed ? "PASSED" : "FAILED";
  const lines: string[] = [
    `## PrefixLock Contract Gate: ${status}`,
    "",
    "| Metric | Baseline | Candidate | Delta |",
    "| :--- | ---: | ---: | ---: |",
    `| Prompt Prefix Tokens | \`${report.baselineTokens.toLocaleString()}\` | \`${report.candidateTokens.toLocaleString()}\` | \`${sign}${report.tokenDelta.toLocaleString()} (${sign}${report.tokenDeltaPct}%)\` |`,
    `| Total MCP Tools | \`${report.baselineTools}\` | \`${report.candidateTools}\` | \`${report.candidateTools - report.baselineTools >= 0 ? "+" : ""}${report.candidateTools - report.baselineTools}\` |`,
    `| \`outputSchema\` Share | \`${report.baselineOutputSchemaPct}%\` | \`${report.candidateOutputSchemaPct}%\` | \`${roundPct(report.candidateOutputSchemaPct - report.baselineOutputSchemaPct) >= 0 ? "+" : ""}${roundPct(report.candidateOutputSchemaPct - report.baselineOutputSchemaPct)}%\` |`,
    `| First Cache Break Offset | \`${report.firstInvalidatedTokenOffset === null ? "Intact" : `Token ${report.firstInvalidatedTokenOffset.toLocaleString()}`}\` | \`${report.invalidatedPrefixTokens.toLocaleString()} tok invalidated\` | \`+$${report.estimated20TurnOpusPenaltyUsd.toFixed(4)} Opus / 20 turns\` |`,
    "",
    `**Summary:** \`${report.counts.breaking}\` breaking, \`${report.counts.cache_bust}\` cache bust, \`${report.counts.budget_exceeded}\` budget, \`${report.counts.safe_additive}\` safe additive (policy \`${report.failOn}\`).`
  ];

  if (report.findings.length > 0) {
    lines.push("", "| Severity | Scope | Code | Detail |", "| :--- | :--- | :--- | :--- |");
    for (const f of report.findings.slice(0, 60)) {
      const scope = [f.server, f.tool, f.path].filter(Boolean).join(" / ") || "prefix";
      const safeMsg = f.message.replace(/\|/g, "\\|");
      lines.push(`| \`${f.severity.toUpperCase()}\` | \`${scope}\` | \`${f.code}\` | ${safeMsg} |`);
    }
    if (report.findings.length > 60) {
      lines.push("", `*Showing first 60 of ${report.findings.length} total findings.*`);
    }
  }
  return lines.join("\n");
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function formatDiffHtml(report: ContractDiffReport, title = "PrefixLock Contract Diff Report"): string {
  const sign = report.tokenDelta >= 0 ? "+" : "";
  const statusColor = report.passed ? "#10B981" : "#EF4444";
  const statusLabel = report.passed ? "CONTRACT PASSED" : "CONTRACT FAILED";
  const safeOffset = report.firstInvalidatedTokenOffset ?? report.candidateTokens;
  const intactPct =
    report.candidateTokens > 0
      ? Math.min(100, Math.max(0, Math.round((safeOffset / report.candidateTokens) * 100)))
      : 100;

  const rowsHtml =
    report.findings.length === 0
      ? `<tr><td colspan="4" class="empty">Zero contract changes detected. Prompt prefix and tool schemas match the lockfile exactly.</td></tr>`
      : report.findings
          .map((f) => {
            const scope = [f.server, f.tool, f.path].filter(Boolean).join(" / ") || "prefix";
            return `<tr>
              <td><span class="badge sev-${f.severity}">${escapeHtml(f.severity.toUpperCase())}</span></td>
              <td class="mono">${escapeHtml(scope)}</td>
              <td class="mono muted">${escapeHtml(f.code)}</td>
              <td>${escapeHtml(f.message)}</td>
            </tr>`;
          })
          .join("\n");

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(title)}</title>
<style>
  :root {
    --bg: #0B0F17;
    --panel: #111827;
    --border: #1F2937;
    --text: #F8FAFC;
    --muted: #94A3B8;
    --accent: #38BDF8;
    --breaking: #EF4444;
    --cache: #F59E0B;
    --budget: #A855F7;
    --safe: #10B981;
  }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: ui-sans-serif, system-ui, -apple-system, Segoe UI, sans-serif; background: var(--bg); color: var(--text); line-height: 1.5; padding: 32px 20px; }
  .wrap { max-width: 1120px; margin: 0 auto; }
  header { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 16px; margin-bottom: 24px; border-bottom: 1px solid var(--border); padding-bottom: 18px; }
  h1 { margin: 0; font-size: 22px; letter-spacing: -0.01em; }
  .sub { color: var(--muted); font-size: 13px; margin-top: 4px; }
  .status { font-weight: 700; font-size: 12px; padding: 6px 12px; border-radius: 999px; border: 1px solid ${statusColor}; color: ${statusColor}; background: rgba(255,255,255,0.03); }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: 14px; margin-bottom: 22px; }
  .card { background: var(--panel); border: 1px solid var(--border); border-radius: 10px; padding: 16px; }
  .card .label { color: var(--muted); font-size: 12px; text-transform: uppercase; letter-spacing: 0.04em; }
  .card .val { font-size: 24px; font-weight: 700; margin-top: 6px; }
  .card .hint { font-size: 12px; color: var(--muted); margin-top: 4px; }
  .bar-panel { background: var(--panel); border: 1px solid var(--border); border-radius: 10px; padding: 16px; margin-bottom: 22px; }
  .bar-track { height: 18px; border-radius: 999px; background: #1E293B; overflow: hidden; display: flex; margin: 10px 0; }
  .bar-intact { background: var(--safe); height: 100%; width: ${intactPct}%; }
  .bar-broken { background: var(--cache); height: 100%; width: ${100 - intactPct}%; }
  table { width: 100%; border-collapse: collapse; background: var(--panel); border: 1px solid var(--border); border-radius: 10px; overflow: hidden; }
  th, td { text-align: left; padding: 11px 14px; border-bottom: 1px solid var(--border); font-size: 13px; vertical-align: top; }
  th { color: var(--muted); font-weight: 600; background: #0F172A; font-size: 12px; text-transform: uppercase; letter-spacing: 0.04em; }
  .mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; }
  .muted { color: var(--muted); }
  .badge { display: inline-block; padding: 2px 8px; border-radius: 6px; font-weight: 700; font-size: 11px; }
  .sev-breaking { background: rgba(239,68,68,0.16); color: #FCA5A5; }
  .sev-cache_bust { background: rgba(245,158,11,0.16); color: #FCD34D; }
  .sev-budget_exceeded { background: rgba(168,85,247,0.18); color: #D8B4FE; }
  .sev-safe_additive { background: rgba(16,185,129,0.16); color: #6EE7B7; }
  .empty { text-align: center; color: var(--muted); padding: 28px; }
  footer { margin-top: 22px; color: var(--muted); font-size: 12px; display: flex; justify-content: space-between; flex-wrap: wrap; gap: 8px; }
  a { color: var(--accent); text-decoration: none; }
</style>
</head>
<body>
<div class="wrap">
  <header>
    <div>
      <h1>${escapeHtml(title)}</h1>
      <div class="sub">Policy: <code>--fail-on ${escapeHtml(report.failOn)}</code> | Baseline <code>${escapeHtml(report.baselinePrefixSha256.slice(0, 12))}</code> vs Candidate <code>${escapeHtml(report.candidatePrefixSha256.slice(0, 12))}</code></div>
    </div>
    <div class="status">${statusLabel}</div>
  </header>

  <section class="grid">
    <div class="card">
      <div class="label">Prefix Tokens / Turn</div>
      <div class="val">${report.candidateTokens.toLocaleString()}</div>
      <div class="hint">${sign}${report.tokenDelta.toLocaleString()} (${sign}${report.tokenDeltaPct}%) from ${report.baselineTokens.toLocaleString()}</div>
    </div>
    <div class="card">
      <div class="label">Breaking Findings</div>
      <div class="val" style="color:${report.counts.breaking > 0 ? "#FCA5A5" : "#6EE7B7"}">${report.counts.breaking}</div>
      <div class="hint">${report.counts.budget_exceeded} budget | ${report.counts.safe_additive} safe additive</div>
    </div>
    <div class="card">
      <div class="label">Cache Bust Findings</div>
      <div class="val" style="color:${report.counts.cache_bust > 0 ? "#FCD34D" : "#6EE7B7"}">${report.counts.cache_bust}</div>
      <div class="hint">First break: ${report.firstInvalidatedTokenOffset === null ? "None" : `token #${report.firstInvalidatedTokenOffset.toLocaleString()}`}</div>
    </div>
    <div class="card">
      <div class="label">20 Turn Opus Cache Penalty</div>
      <div class="val">+$${report.estimated20TurnOpusPenaltyUsd.toFixed(4)}</div>
      <div class="hint">Sonnet: +$${report.estimated20TurnSonnetPenaltyUsd.toFixed(4)} | outputSchema ${report.candidateOutputSchemaPct}%</div>
    </div>
  </section>

  <section class="bar-panel">
    <div class="label" style="color:var(--muted);font-size:12px;text-transform:uppercase;letter-spacing:0.04em;">Prompt Cache Prefix Integrity Bar (${intactPct}% preserved before first mutation)</div>
    <div class="bar-track"><div class="bar-intact"></div><div class="bar-broken"></div></div>
    <div class="sub">Preserved prefix: <strong>${safeOffset.toLocaleString()} tokens</strong> | Invalidated suffix: <strong>${report.invalidatedPrefixTokens.toLocaleString()} tokens</strong></div>
  </section>

  <table>
    <thead>
      <tr>
        <th style="width:140px;">Severity</th>
        <th style="width:240px;">Scope</th>
        <th style="width:210px;">Code</th>
        <th>Detail</th>
      </tr>
    </thead>
    <tbody>
      ${rowsHtml}
    </tbody>
  </table>

  <footer>
    <span>Generated by PrefixLock v${escapeHtml(report.prefixlockVersion)} (${escapeHtml(report.generatedAt)})</span>
    <span><a href="https://github.com/Smartkamel/prefixlock">github.com/Smartkamel/prefixlock</a></span>
  </footer>
</div>
</body>
</html>`;
}
