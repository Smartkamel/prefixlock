import fs from "node:fs";
import path from "node:path";
import {
  buildLockedServerContract,
  buildPrefixLockfile,
  canonicalizeJson,
  isPlainObject,
  sha256Hex
} from "./canonical.js";
import {
  initializeAndListTools,
  StdioJsonRpcClient
} from "./probe.js";
import { diffPrefixContracts } from "./schema-diff.js";
import { scrubValueSecrets } from "./tokens.js";
import type {
  CassetteCallSpec,
  CassetteInteraction,
  CassetteReplayReport,
  CassetteValidationFinding,
  McpCassette,
  McpServerSpec,
  PrefixLockfile
} from "./types.js";
import { validateAgainstJsonSchema } from "./validator.js";
import { CASSETTE_SCHEMA_VERSION, PREFIXLOCK_VERSION } from "./version.js";

function computeCassetteDigest(cassette: Omit<McpCassette, "cassetteSha256">): string {
  return sha256Hex(
    canonicalizeJson({
      schemaVersion: cassette.schemaVersion,
      serverSha256: cassette.server.serverSha256,
      rawToolOrder: cassette.server.rawToolOrder,
      interactions: cassette.interactions.map((i) => ({
        index: i.index,
        method: i.method,
        toolName: i.toolName ?? null,
        requestSha256: i.requestSha256,
        response: i.response ?? null,
        error: i.error ?? null,
        isError: i.isError ?? false
      }))
    })
  );
}

export function readCassette(filePath: string): McpCassette {
  const resolved = path.resolve(filePath);
  const raw = JSON.parse(fs.readFileSync(resolved, "utf8")) as unknown;
  if (
    !isPlainObject(raw) ||
    typeof raw["schemaVersion"] !== "number" ||
    !isPlainObject(raw["server"]) ||
    !Array.isArray(raw["interactions"])
  ) {
    throw new Error(`Invalid PrefixLock cassette file at "${resolved}"`);
  }
  return raw as unknown as McpCassette;
}

export function writeCassette(filePath: string, cassette: McpCassette): string {
  const resolved = path.resolve(filePath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  fs.writeFileSync(resolved, `${JSON.stringify(cassette, null, 2)}\n`, "utf8");
  return resolved;
}

export async function recordCassette(options: {
  spec: McpServerSpec;
  calls?: CassetteCallSpec[];
  scrub?: boolean;
  timeoutMs?: number;
}): Promise<McpCassette> {
  const timeoutMs = options.timeoutMs ?? 25000;
  const scrub = options.scrub ?? true;
  const client = new StdioJsonRpcClient(options.spec);

  try {
    const snap = await initializeAndListTools(client, timeoutMs);
    const server = buildLockedServerContract({
      spec: options.spec,
      ...(snap.serverInfo ? { serverInfo: snap.serverInfo } : {}),
      instructions: snap.instructions,
      rawTools: snap.tools,
      deterministicWireOrder: true,
      runsCompleted: 1
    });

    const callList: CassetteCallSpec[] =
      options.calls && options.calls.length > 0
        ? options.calls
        : [
            { method: "tools/list", params: {} },
            ...("resources" in snap.capabilities ? [{ method: "resources/list", params: {} }] : []),
            ...("prompts" in snap.capabilities ? [{ method: "prompts/list", params: {} }] : [])
          ];

    const interactions: CassetteInteraction[] = [];
    let totalSecretsScrubbed = 0;

    for (let idx = 0; idx < callList.length; idx += 1) {
      const call = callList[idx]!;
      const rawParams = call.params ?? {};
      const rpcRes = await client.request(call.method, rawParams, timeoutMs);

      const scrubbedReq = scrub ? scrubValueSecrets(rawParams) : { value: rawParams, count: 0 };
      const scrubbedRes =
        rpcRes.result !== undefined && scrub
          ? scrubValueSecrets(rpcRes.result)
          : { value: rpcRes.result, count: 0 };
      const scrubbedErr =
        rpcRes.error !== undefined && scrub
          ? scrubValueSecrets(rpcRes.error)
          : { value: rpcRes.error, count: 0 };

      const secretsScrubbed = scrubbedReq.count + scrubbedRes.count + scrubbedErr.count;
      totalSecretsScrubbed += secretsScrubbed;

      const reqParamsObj = isPlainObject(scrubbedReq.value) ? scrubbedReq.value : {};
      const toolName =
        call.method === "tools/call" && typeof reqParamsObj["name"] === "string"
          ? reqParamsObj["name"]
          : undefined;
      const isError =
        isPlainObject(scrubbedRes.value) && scrubbedRes.value["isError"] === true
          ? true
          : undefined;

      interactions.push({
        index: idx,
        method: call.method,
        ...(toolName ? { toolName } : {}),
        requestParams: reqParamsObj,
        requestSha256: sha256Hex(canonicalizeJson({ method: call.method, params: reqParamsObj })),
        ...(scrubbedRes.value !== undefined ? { response: scrubbedRes.value } : {}),
        ...(isPlainObject(scrubbedErr.value)
          ? {
              error: {
                code: typeof scrubbedErr.value["code"] === "number" ? scrubbedErr.value["code"] : -32000,
                message:
                  typeof scrubbedErr.value["message"] === "string"
                    ? scrubbedErr.value["message"]
                    : "RPC error",
                ...(scrubbedErr.value["data"] !== undefined ? { data: scrubbedErr.value["data"] } : {})
              }
            }
          : {}),
        ...(isError ? { isError } : {}),
        durationMs: rpcRes.durationMs,
        secretsScrubbed
      });
    }

    const base: Omit<McpCassette, "cassetteSha256"> = {
      schemaVersion: CASSETTE_SCHEMA_VERSION,
      prefixlockVersion: PREFIXLOCK_VERSION,
      recordedAt: new Date().toISOString(),
      server,
      capabilities: snap.capabilities,
      totalSecretsScrubbed,
      interactions
    };

    return {
      ...base,
      cassetteSha256: computeCassetteDigest(base)
    };
  } finally {
    client.close();
  }
}

function extractStructuredPayload(response: unknown): unknown {
  if (!isPlainObject(response)) return undefined;
  if ("structuredContent" in response && response["structuredContent"] !== undefined) {
    return response["structuredContent"];
  }
  if (Array.isArray(response["content"])) {
    const firstText = response["content"].find(
      (item) => isPlainObject(item) && item["type"] === "text" && typeof item["text"] === "string"
    );
    if (isPlainObject(firstText) && typeof firstText["text"] === "string") {
      const trimmed = firstText["text"].trim();
      if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
        try {
          return JSON.parse(trimmed) as unknown;
        } catch {
          return undefined;
        }
      }
    }
  }
  return undefined;
}

function compareResponseShape(
  expected: unknown,
  actual: unknown,
  pathStr = "$"
): string[] {
  if (expected === null || actual === null) {
    return (expected === null) === (actual === null)
      ? []
      : [`${pathStr}: nullability changed`];
  }
  if (Array.isArray(expected) || Array.isArray(actual)) {
    if (!Array.isArray(expected) || !Array.isArray(actual)) {
      return [`${pathStr}: array shape changed`];
    }
    if (expected.length > 0 && actual.length > 0) {
      return compareResponseShape(expected[0], actual[0], `${pathStr}[0]`);
    }
    return [];
  }
  if (isPlainObject(expected) && isPlainObject(actual)) {
    const diffs: string[] = [];
    for (const key of Object.keys(expected)) {
      if (!(key in actual)) {
        diffs.push(`${pathStr}.${key}: expected key missing in live response`);
      } else {
        diffs.push(...compareResponseShape(expected[key], actual[key], `${pathStr}.${key}`));
      }
    }
    return diffs;
  }
  if (typeof expected !== typeof actual) {
    return [`${pathStr}: primitive type changed from ${typeof expected} to ${typeof actual}`];
  }
  return [];
}

export function verifyCassetteOffline(
  cassette: McpCassette,
  options: { lockfile?: PrefixLockfile; cassettePath?: string } = {}
): CassetteReplayReport {
  const findings: CassetteValidationFinding[] = [];
  const { cassetteSha256, ...rest } = cassette;
  const expectedDigest = computeCassetteDigest(rest);
  const integrityValid = cassetteSha256 === expectedDigest;

  if (!integrityValid) {
    findings.push({
      severity: "error",
      code: "cassette_integrity_mismatch",
      message: `Cassette digest mismatch (recorded ${cassetteSha256.slice(0, 12)}, computed ${expectedDigest.slice(0, 12)})`
    });
  }

  let contractDiff = undefined;
  if (options.lockfile) {
    const matchingBaseline = options.lockfile.servers.find((s) => s.name === cassette.server.name);
    if (!matchingBaseline) {
      findings.push({
        severity: "error",
        code: "server_missing_in_lockfile",
        message: `Cassette server "${cassette.server.name}" does not exist in lockfile`
      });
    } else {
      const baseLock = buildPrefixLockfile({ servers: [matchingBaseline] });
      const candLock = buildPrefixLockfile({ servers: [cassette.server] });
      contractDiff = diffPrefixContracts(baseLock, candLock, { failOn: "breaking" });
      if (!contractDiff.passed) {
        findings.push({
          severity: "error",
          code: "lockfile_contract_broken",
          message: `Cassette server "${cassette.server.name}" has ${contractDiff.counts.breaking} breaking change(s) against lockfile`
        });
      }
    }
  }

  const toolsByName = new Map(cassette.server.tools.map((t) => [t.name, t]));
  let interactionsPassed = 0;

  for (const interaction of cassette.interactions) {
    let ok = true;
    if (interaction.method === "tools/call") {
      const toolName =
        interaction.toolName ??
        (typeof interaction.requestParams["name"] === "string"
          ? interaction.requestParams["name"]
          : undefined);
      if (!toolName) {
        findings.push({
          severity: "error",
          interactionIndex: interaction.index,
          code: "missing_tool_name",
          message: `Interaction #${interaction.index} is tools/call without a tool name`
        });
        ok = false;
      } else {
        const tool = toolsByName.get(toolName);
        if (!tool) {
          findings.push({
            severity: "error",
            interactionIndex: interaction.index,
            toolName,
            code: "unknown_tool",
            message: `Interaction #${interaction.index} calls undeclared tool "${toolName}"`
          });
          ok = false;
        } else {
          const args = isPlainObject(interaction.requestParams["arguments"])
            ? interaction.requestParams["arguments"]
            : {};
          const inputErrors = validateAgainstJsonSchema(args, tool.inputSchema, "arguments");
          for (const err of inputErrors) {
            findings.push({
              severity: "error",
              interactionIndex: interaction.index,
              toolName,
              code: "invalid_tool_input",
              message: `Interaction #${interaction.index} (${toolName}): ${err}`
            });
            ok = false;
          }

          if (tool.outputSchema && !interaction.error && !interaction.isError) {
            const payload = extractStructuredPayload(interaction.response);
            if (payload === undefined) {
              findings.push({
                severity: "error",
                interactionIndex: interaction.index,
                toolName,
                code: "missing_structured_output",
                message: `Interaction #${interaction.index} (${toolName}) declares outputSchema but returned no structured JSON payload`
              });
              ok = false;
            } else {
              const outErrors = validateAgainstJsonSchema(payload, tool.outputSchema, "output");
              for (const err of outErrors) {
                findings.push({
                  severity: "error",
                  interactionIndex: interaction.index,
                  toolName,
                  code: "invalid_tool_output",
                  message: `Interaction #${interaction.index} (${toolName}): ${err}`
                });
                ok = false;
              }
            }
          }
        }
      }
    }
    if (ok) interactionsPassed += 1;
  }

  const hasErrors = findings.some((f) => f.severity === "error");
  return {
    mode: "offline",
    passed: !hasErrors,
    exitCode: hasErrors ? 1 : 0,
    ...(options.cassettePath ? { cassettePath: options.cassettePath } : {}),
    integrityValid,
    interactionsChecked: cassette.interactions.length,
    interactionsPassed,
    ...(contractDiff ? { contractDiff } : {}),
    findings
  };
}

export async function replayCassetteLive(
  cassette: McpCassette,
  spec: McpServerSpec,
  options: { timeoutMs?: number; cassettePath?: string } = {}
): Promise<CassetteReplayReport> {
  const timeoutMs = options.timeoutMs ?? 25000;
  const findings: CassetteValidationFinding[] = [];
  const { cassetteSha256, ...rest } = cassette;
  const integrityValid = cassetteSha256 === computeCassetteDigest(rest);
  if (!integrityValid) {
    findings.push({
      severity: "error",
      code: "cassette_integrity_mismatch",
      message: "Cassette SHA256 integrity check failed before live replay"
    });
  }

  const client = new StdioJsonRpcClient(spec);
  let interactionsPassed = 0;
  let contractDiff = undefined;

  try {
    const snap = await initializeAndListTools(client, timeoutMs);
    const liveServer = buildLockedServerContract({
      spec,
      ...(snap.serverInfo ? { serverInfo: snap.serverInfo } : {}),
      instructions: snap.instructions,
      rawTools: snap.tools,
      deterministicWireOrder: true,
      runsCompleted: 1
    });

    contractDiff = diffPrefixContracts(
      buildPrefixLockfile({ servers: [cassette.server] }),
      buildPrefixLockfile({ servers: [liveServer] }),
      { failOn: "breaking" }
    );
    if (!contractDiff.passed) {
      findings.push({
        severity: "error",
        code: "live_contract_breaking_change",
        message: `Live server "${spec.name}" introduced ${contractDiff.counts.breaking} breaking schema change(s) vs cassette`
      });
    }

    const liveTools = new Map(liveServer.tools.map((t) => [t.name, t]));

    for (const interaction of cassette.interactions) {
      let ok = true;
      const liveRes = await client.request(
        interaction.method,
        interaction.requestParams,
        timeoutMs
      );

      if (Boolean(interaction.error) !== Boolean(liveRes.error)) {
        findings.push({
          severity: "error",
          interactionIndex: interaction.index,
          ...(interaction.toolName ? { toolName: interaction.toolName } : {}),
          code: "rpc_error_mismatch",
          message: `Interaction #${interaction.index} (${interaction.method}) RPC error state changed (recorded=${Boolean(interaction.error)}, live=${Boolean(liveRes.error)})`
        });
        ok = false;
      }

      if (interaction.method === "tools/call" && interaction.toolName && !liveRes.error) {
        const liveIsError = isPlainObject(liveRes.result) && liveRes.result["isError"] === true;
        if (Boolean(interaction.isError) !== liveIsError) {
          findings.push({
            severity: "error",
            interactionIndex: interaction.index,
            toolName: interaction.toolName,
            code: "tool_is_error_mismatch",
            message: `Interaction #${interaction.index} (${interaction.toolName}) isError flag changed (recorded=${Boolean(interaction.isError)}, live=${liveIsError})`
          });
          ok = false;
        }

        const liveTool = liveTools.get(interaction.toolName);
        if (liveTool?.outputSchema && !liveIsError) {
          const livePayload = extractStructuredPayload(liveRes.result);
          if (livePayload === undefined) {
            findings.push({
              severity: "error",
              interactionIndex: interaction.index,
              toolName: interaction.toolName,
              code: "live_missing_structured_output",
              message: `Live interaction #${interaction.index} (${interaction.toolName}) returned no structured payload for outputSchema`
            });
            ok = false;
          } else {
            const schemaErrors = validateAgainstJsonSchema(
              livePayload,
              liveTool.outputSchema,
              "live_output"
            );
            for (const err of schemaErrors) {
              findings.push({
                severity: "error",
                interactionIndex: interaction.index,
                toolName: interaction.toolName,
                code: "live_output_schema_violation",
                message: `Live interaction #${interaction.index} (${interaction.toolName}): ${err}`
              });
              ok = false;
            }
          }
        }

        const recPayload = extractStructuredPayload(interaction.response);
        const livePayload = extractStructuredPayload(liveRes.result);
        if (recPayload !== undefined && livePayload !== undefined) {
          const shapeDiffs = compareResponseShape(recPayload, livePayload, "output");
          for (const d of shapeDiffs) {
            findings.push({
              severity: "error",
              interactionIndex: interaction.index,
              toolName: interaction.toolName,
              code: "live_response_shape_drift",
              message: `Live interaction #${interaction.index} (${interaction.toolName}): ${d}`
            });
            ok = false;
          }
        }
      }

      if (ok) interactionsPassed += 1;
    }
  } finally {
    client.close();
  }

  const hasErrors = findings.some((f) => f.severity === "error");
  return {
    mode: "live",
    passed: !hasErrors,
    exitCode: hasErrors ? 1 : 0,
    ...(options.cassettePath ? { cassettePath: options.cassettePath } : {}),
    integrityValid,
    interactionsChecked: cassette.interactions.length,
    interactionsPassed,
    ...(contractDiff ? { contractDiff } : {}),
    findings
  };
}

export function formatCassetteReplayTerminal(report: CassetteReplayReport): string {
  const tag = report.passed ? "PASS" : "FAIL";
  const lines: string[] = [
    `PrefixLock Cassette Replay [${tag}] (mode: ${report.mode}, cost: $0.00)`,
    `Integrity: ${report.integrityValid ? "VALID" : "INVALID"} | Interactions: ${report.interactionsPassed}/${report.interactionsChecked} passed`
  ];
  if (report.findings.length > 0) {
    lines.push("");
    for (const f of report.findings) {
      lines.push(`  [${f.severity.toUpperCase()}] (${f.code}) ${f.message}`);
    }
  }
  return lines.join("\n");
}

/**
 * Serves a recorded `.cassette.json` as a $0.00 deterministic stdio MCP mock server.
 * Supports both NDJSON and Content-Length framing so any MCP client can connect in CI.
 */
export function serveCassetteMock(cassette: McpCassette): void {
  const exactMap = new Map<string, CassetteInteraction[]>();
  const toolFallbackMap = new Map<string, CassetteInteraction[]>();

  for (const interaction of cassette.interactions) {
    const reqKey = sha256Hex(
      canonicalizeJson({ method: interaction.method, params: interaction.requestParams })
    );
    const list = exactMap.get(reqKey) ?? [];
    list.push(interaction);
    exactMap.set(reqKey, list);

    if (interaction.method === "tools/call" && interaction.toolName) {
      const fb = toolFallbackMap.get(interaction.toolName) ?? [];
      fb.push(interaction);
      toolFallbackMap.set(interaction.toolName, fb);
    }
  }

  const exactCursor = new Map<string, number>();
  const fallbackCursor = new Map<string, number>();
  let useContentLength = false;
  let buffer = Buffer.alloc(0);

  const sendResponse = (payload: Record<string, unknown>): void => {
    const body = JSON.stringify(payload);
    if (useContentLength) {
      const bytes = Buffer.byteLength(body, "utf8");
      process.stdout.write(`Content-Length: ${bytes}\r\n\r\n${body}`);
    } else {
      process.stdout.write(`${body}\n`);
    }
  };

  const handleMessage = (raw: unknown): void => {
    if (!isPlainObject(raw)) return;
    const method = typeof raw["method"] === "string" ? raw["method"] : "";
    const id = raw["id"] as string | number | null | undefined;
    const params = isPlainObject(raw["params"]) ? raw["params"] : {};

    // Notifications carry no id
    if (id === undefined) return;

    if (method === "initialize") {
      const reqVer = typeof params["protocolVersion"] === "string" ? params["protocolVersion"] : "2025-03-26";
      sendResponse({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: reqVer,
          capabilities: { tools: {}, ...cassette.capabilities },
          serverInfo: cassette.server.serverInfo ?? {
            name: `${cassette.server.name}-mock`,
            version: PREFIXLOCK_VERSION
          },
          ...(cassette.server.instructions ? { instructions: cassette.server.instructions } : {})
        }
      });
      return;
    }

    if (method === "ping") {
      sendResponse({ jsonrpc: "2.0", id, result: {} });
      return;
    }

    if (method === "tools/list") {
      // Serve tools in exact recorded wire order for faithful cache behavior
      const byName = new Map(cassette.server.tools.map((t) => [t.name, t]));
      const ordered = cassette.server.rawToolOrder
        .map((n) => byName.get(n))
        .filter((t): t is NonNullable<typeof t> => t !== undefined)
        .map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: t.inputSchema,
          ...(t.outputSchema ? { outputSchema: t.outputSchema } : {}),
          ...(t.annotations ? { annotations: t.annotations } : {})
        }));
      sendResponse({ jsonrpc: "2.0", id, result: { tools: ordered } });
      return;
    }

    const reqKey = sha256Hex(canonicalizeJson({ method, params }));
    const exactList = exactMap.get(reqKey);
    let matched: CassetteInteraction | undefined;

    if (exactList && exactList.length > 0) {
      const idx = exactCursor.get(reqKey) ?? 0;
      matched = exactList[Math.min(idx, exactList.length - 1)];
      exactCursor.set(reqKey, idx + 1);
    } else if (method === "tools/call" && typeof params["name"] === "string") {
      const fbList = toolFallbackMap.get(params["name"]);
      if (fbList && fbList.length > 0) {
        const idx = fallbackCursor.get(params["name"]) ?? 0;
        matched = fbList[Math.min(idx, fbList.length - 1)];
        fallbackCursor.set(params["name"], idx + 1);
      }
    }

    if (!matched) {
      sendResponse({
        jsonrpc: "2.0",
        id,
        error: {
          code: -32601,
          message: `No recorded cassette interaction matched method "${method}"`
        }
      });
      return;
    }

    if (matched.error) {
      sendResponse({ jsonrpc: "2.0", id, error: matched.error });
    } else {
      sendResponse({ jsonrpc: "2.0", id, result: matched.response ?? {} });
    }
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
        try {
          handleMessage(JSON.parse(body));
        } catch {
          // Ignore malformed request frames
        }
        continue;
      }

      const nl = buffer.indexOf("\n");
      if (nl === -1) return;
      const line = buffer.subarray(0, nl).toString("utf8").trim();
      buffer = buffer.subarray(nl + 1);
      if (!line) continue;
      try {
        handleMessage(JSON.parse(line));
      } catch {
        // Ignore malformed NDJSON frames
      }
    }
  });
}
