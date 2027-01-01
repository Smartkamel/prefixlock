import fs from "node:fs";
import path from "node:path";
import {
  buildLockedServerContract,
  buildLockedSystemPrompt,
  buildPrefixLockfile,
  isPlainObject
} from "./canonical.js";
import { discoverMcpConfigServers, probeServerContract } from "./probe.js";
import { diffPrefixContracts } from "./schema-diff.js";
import type {
  CheckPolicyOptions,
  ContractBudget,
  ContractDiffReport,
  LockedServerContract,
  LockedSystemPrompt,
  McpServerSpec,
  PrefixLockfile
} from "./types.js";

export interface LockOptions {
  configPath?: string;
  fromJsonPath?: string;
  serverName?: string;
  servers?: McpServerSpec[];
  systemFilePath?: string;
  budget?: ContractBudget;
  runs?: number;
  timeoutMs?: number;
  cwd?: string;
  homeDir?: string;
}

export function parseLockfileOrToolsPayload(
  raw: unknown,
  fallbackServerName = "default",
  source = "json"
): PrefixLockfile {
  // 1. Already a PrefixLockfile
  if (
    isPlainObject(raw) &&
    typeof raw["schemaVersion"] === "number" &&
    Array.isArray(raw["servers"])
  ) {
    return raw as unknown as PrefixLockfile;
  }

  // 2. Multi-server tools dump: { servers: [{ name, tools, instructions?, serverInfo? }] }
  if (isPlainObject(raw) && Array.isArray(raw["servers"])) {
    const servers: LockedServerContract[] = [];
    for (const item of raw["servers"]) {
      if (!isPlainObject(item)) continue;
      const name = typeof item["name"] === "string" ? item["name"] : fallbackServerName;
      const tools = Array.isArray(item["tools"]) ? item["tools"].filter(isPlainObject) : [];
      const instructions = typeof item["instructions"] === "string" ? item["instructions"] : "";
      const serverInfo = isPlainObject(item["serverInfo"]) && typeof item["serverInfo"]["name"] === "string"
        ? {
            name: item["serverInfo"]["name"],
            version: typeof item["serverInfo"]["version"] === "string" ? item["serverInfo"]["version"] : "unknown"
          }
        : undefined;
      servers.push(
        buildLockedServerContract({
          spec: { name, command: "json", args: [], source },
          ...(serverInfo ? { serverInfo } : {}),
          instructions,
          rawTools: tools,
          deterministicWireOrder: true,
          runsCompleted: 1
        })
      );
    }
    const systemPrompt =
      typeof raw["systemPrompt"] === "string"
        ? buildLockedSystemPrompt(raw["systemPrompt"], source)
        : undefined;
    return buildPrefixLockfile({
      servers,
      ...(systemPrompt ? { systemPrompt } : {})
    });
  }

  // 3. Single tools/list response: { tools: [...], instructions?, serverInfo? }
  if (isPlainObject(raw) && Array.isArray(raw["tools"])) {
    const tools = raw["tools"].filter(isPlainObject);
    const instructions = typeof raw["instructions"] === "string" ? raw["instructions"] : "";
    const serverInfo = isPlainObject(raw["serverInfo"]) && typeof raw["serverInfo"]["name"] === "string"
      ? {
          name: raw["serverInfo"]["name"],
          version: typeof raw["serverInfo"]["version"] === "string" ? raw["serverInfo"]["version"] : "unknown"
        }
      : undefined;
    const server = buildLockedServerContract({
      spec: { name: fallbackServerName, command: "json", args: [], source },
      ...(serverInfo ? { serverInfo } : {}),
      instructions,
      rawTools: tools,
      deterministicWireOrder: true,
      runsCompleted: 1
    });
    return buildPrefixLockfile({ servers: [server] });
  }

  // 4. Bare array of tool definitions
  if (Array.isArray(raw)) {
    const tools = raw.filter(isPlainObject);
    const server = buildLockedServerContract({
      spec: { name: fallbackServerName, command: "json", args: [], source },
      instructions: "",
      rawTools: tools,
      deterministicWireOrder: true,
      runsCompleted: 1
    });
    return buildPrefixLockfile({ servers: [server] });
  }

  throw new Error(
    `Unsupported contract JSON format in "${source}". Expected PrefixLockfile, { tools: [...] }, or tool array.`
  );
}

export function loadLockfileOrToolsJson(
  filePath: string,
  fallbackServerName?: string
): PrefixLockfile {
  const resolved = path.resolve(filePath);
  const raw = JSON.parse(fs.readFileSync(resolved, "utf8")) as unknown;
  const derivedName = fallbackServerName ?? path.basename(resolved, path.extname(resolved));
  return parseLockfileOrToolsPayload(raw, derivedName, resolved);
}

export function readLockfile(filePath: string): PrefixLockfile {
  const resolved = path.resolve(filePath);
  const raw = JSON.parse(fs.readFileSync(resolved, "utf8")) as unknown;
  if (
    !isPlainObject(raw) ||
    typeof raw["schemaVersion"] !== "number" ||
    !Array.isArray(raw["servers"])
  ) {
    throw new Error(`Invalid PrefixLockfile at "${resolved}"`);
  }
  return raw as unknown as PrefixLockfile;
}

export function writeLockfile(filePath: string, lockfile: PrefixLockfile): string {
  const resolved = path.resolve(filePath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  fs.writeFileSync(resolved, `${JSON.stringify(lockfile, null, 2)}\n`, "utf8");
  return resolved;
}

export async function generateLockfile(options: LockOptions = {}): Promise<PrefixLockfile> {
  const cwd = options.cwd ?? process.cwd();
  let systemPrompt: LockedSystemPrompt | undefined;
  if (options.systemFilePath) {
    const resolvedSys = path.resolve(cwd, options.systemFilePath);
    const content = fs.readFileSync(resolvedSys, "utf8");
    systemPrompt = buildLockedSystemPrompt(content, path.relative(cwd, resolvedSys) || resolvedSys);
  }

  if (options.fromJsonPath) {
    const parsed = loadLockfileOrToolsJson(
      path.resolve(cwd, options.fromJsonPath),
      options.serverName
    );
    return buildPrefixLockfile({
      servers: parsed.servers,
      ...(systemPrompt ? { systemPrompt } : parsed.systemPrompt ? { systemPrompt: parsed.systemPrompt } : {}),
      ...(options.budget ? { budget: options.budget } : {})
    });
  }

  const specs =
    options.servers && options.servers.length > 0
      ? options.servers
      : discoverMcpConfigServers({
          ...(options.configPath ? { configPath: options.configPath } : {}),
          cwd,
          ...(options.homeDir ? { homeDir: options.homeDir } : {})
        });

  if (specs.length === 0) {
    throw new Error(
      "No MCP servers found. Provide --server <name> -- <cmd...>, --config <file>, or --from-json <file>."
    );
  }

  const lockedServers: LockedServerContract[] = [];
  for (const spec of specs) {
    const contract = await probeServerContract(spec, {
      ...(options.runs !== undefined ? { runs: options.runs } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {})
    });
    lockedServers.push(contract);
  }

  return buildPrefixLockfile({
    servers: lockedServers,
    ...(systemPrompt ? { systemPrompt } : {}),
    ...(options.budget ? { budget: options.budget } : {})
  });
}

export async function checkAgainstLockfile(
  lockfilePath: string,
  lockOptions: LockOptions,
  policy: CheckPolicyOptions = {}
): Promise<{
  baseline: PrefixLockfile;
  candidate: PrefixLockfile;
  report: ContractDiffReport;
}> {
  const baseline = readLockfile(lockfilePath);
  const candidate = await generateLockfile({
    ...lockOptions,
    ...(lockOptions.systemFilePath
      ? {}
      : baseline.systemPrompt && fs.existsSync(path.resolve(lockOptions.cwd ?? process.cwd(), baseline.systemPrompt.source))
        ? { systemFilePath: baseline.systemPrompt.source }
        : {})
  });
  const report = diffPrefixContracts(baseline, candidate, policy);
  return { baseline, candidate, report };
}
