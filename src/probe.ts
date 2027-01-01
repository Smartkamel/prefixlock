import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildLockedServerContract, canonicalizeJson, isPlainObject } from "./canonical.js";
import type { LockedServerContract, McpServerSpec } from "./types.js";
import { PREFIXLOCK_VERSION } from "./version.js";

export interface StdioProbeSnapshot {
  serverInfo?: { name: string; version: string };
  capabilities: Record<string, unknown>;
  instructions: string;
  tools: Array<Record<string, unknown>>;
  durationMs: number;
}

export interface JsonRpcCallResult {
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
  durationMs: number;
}

function quoteWindowsArg(arg: string): string {
  if (arg.length === 0) return '""';
  if (!/[\s"&|<>^()]/.test(arg)) return arg;
  return `"${arg.replace(/"/g, '\\"')}"`;
}

function resolveWindowsExecutable(cmd: string): string {
  if (cmd.includes("\\") || cmd.includes("/") || path.extname(cmd)) {
    return cmd;
  }
  const pathEnv = process.env["PATH"] ?? "";
  const pathext = (process.env["PATHEXT"] ?? ".EXE;.CMD;.BAT;.COM")
    .split(";")
    .filter(Boolean);
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const ext of pathext) {
      const candidate = path.join(dir, cmd + ext);
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
  }
  return cmd;
}

export function spawnStdioProcess(spec: McpServerSpec): ChildProcess {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...(spec.env ?? {})
  };
  const cwd = spec.cwd ?? process.cwd();
  if (process.platform !== "win32") {
    return spawn(spec.command, spec.args, {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"]
    });
  }
  const resolved = resolveWindowsExecutable(spec.command);
  const lower = resolved.toLowerCase();
  if (lower.endsWith(".cmd") || lower.endsWith(".bat")) {
    const comspec = process.env["ComSpec"] || "cmd.exe";
    const commandLine = [resolved, ...spec.args].map(quoteWindowsArg).join(" ");
    return spawn(comspec, ["/d", "/s", "/c", `"${commandLine}"`], {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsVerbatimArguments: true
    });
  }
  return spawn(resolved, spec.args, {
    cwd,
    env,
    stdio: ["pipe", "pipe", "pipe"]
  });
}

export function terminateChildTree(child: ChildProcess): void {
  try {
    child.stdin?.end();
  } catch {
    // Process stdin may already be closed
  }
  if (!child.pid || child.exitCode !== null) return;
  try {
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
        stdio: "ignore",
        timeout: 4000
      });
    } else {
      child.kill("SIGTERM");
    }
  } catch {
    try {
      child.kill();
    } catch {
      // Child already exited
    }
  }
}

export class StdioJsonRpcClient {
  private readonly child: ChildProcess;
  private buffer: Buffer = Buffer.alloc(0);
  private nextId = 1;
  private readonly pending = new Map<
    number,
    {
      resolve: (msg: Record<string, unknown>) => void;
      reject: (err: Error) => void;
      timer: NodeJS.Timeout;
    }
  >();
  private stderrChunks: string[] = [];
  private closed = false;

  constructor(spec: McpServerSpec) {
    this.child = spawnStdioProcess(spec);

    this.child.stdout?.on("data", (chunk: Buffer) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      this.drainBuffer();
    });

    this.child.stderr?.on("data", (chunk: Buffer) => {
      if (this.stderrChunks.length < 30) {
        this.stderrChunks.push(chunk.toString("utf8").slice(0, 600));
      }
    });

    this.child.on("error", (err) => {
      this.failAll(new Error(`Failed to spawn MCP server "${spec.name}": ${err.message}`));
    });

    this.child.on("exit", (code, signal) => {
      this.closed = true;
      const tail = this.stderrChunks.join("").trim().slice(-240);
      this.failAll(
        new Error(
          `MCP server "${spec.name}" exited unexpectedly (code=${code ?? "null"}, signal=${signal ?? "null"})${tail ? `: ${tail}` : ""}`
        )
      );
    });
  }

  private failAll(err: Error): void {
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(err);
      this.pending.delete(id);
    }
  }

  private handleMessage(msg: unknown): void {
    if (!isPlainObject(msg)) return;
    const id = msg["id"];
    if (typeof id !== "number") return;
    const entry = this.pending.get(id);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.pending.delete(id);
    entry.resolve(msg);
  }

  private drainBuffer(): void {
    while (this.buffer.length > 0) {
      // Trim leading whitespace before inspecting header vs JSON line
      const headerMatch = /^Content-Length:\s*(\d+)\r?\n/i.exec(
        this.buffer.subarray(0, Math.min(this.buffer.length, 256)).toString("latin1")
      );
      if (headerMatch) {
        const sepIdx = this.buffer.indexOf("\r\n\r\n");
        const lfSepIdx = sepIdx === -1 ? this.buffer.indexOf("\n\n") : -1;
        const headerEnd = sepIdx !== -1 ? sepIdx + 4 : lfSepIdx !== -1 ? lfSepIdx + 2 : -1;
        if (headerEnd === -1) return;
        const contentLen = Number.parseInt(headerMatch[1] ?? "0", 10);
        if (this.buffer.length < headerEnd + contentLen) return;
        const body = this.buffer.subarray(headerEnd, headerEnd + contentLen).toString("utf8");
        this.buffer = this.buffer.subarray(headerEnd + contentLen);
        try {
          this.handleMessage(JSON.parse(body));
        } catch {
          // Ignore malformed non JSON framed payloads
        }
        continue;
      }

      const newlineIdx = this.buffer.indexOf("\n");
      if (newlineIdx === -1) return;
      const line = this.buffer.subarray(0, newlineIdx).toString("utf8").trim();
      this.buffer = this.buffer.subarray(newlineIdx + 1);
      if (!line) continue;
      if (line.startsWith("{")) {
        try {
          this.handleMessage(JSON.parse(line));
        } catch {
          // Ignore non JSON log lines printed to stdout by third party servers
        }
      }
    }
  }

  public request(
    method: string,
    params: Record<string, unknown> | undefined,
    timeoutMs: number
  ): Promise<JsonRpcCallResult> {
    if (this.closed) {
      return Promise.reject(new Error(`Cannot send "${method}": stdio process is closed`));
    }
    const id = this.nextId;
    this.nextId += 1;
    const startedAt = Date.now();
    const payload = JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      ...(params !== undefined ? { params } : {})
    });

    return new Promise<JsonRpcCallResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for ${method}`));
      }, timeoutMs);

      this.pending.set(id, {
        resolve: (msg) => {
          const durationMs = Date.now() - startedAt;
          if (isPlainObject(msg["error"])) {
            const errObj = msg["error"];
            resolve({
              error: {
                code: typeof errObj["code"] === "number" ? errObj["code"] : -32000,
                message: typeof errObj["message"] === "string" ? errObj["message"] : "RPC error",
                ...(errObj["data"] !== undefined ? { data: errObj["data"] } : {})
              },
              durationMs
            });
            return;
          }
          resolve({ result: msg["result"], durationMs });
        },
        reject,
        timer
      });

      this.child.stdin?.write(`${payload}\n`);
    });
  }

  public notify(method: string, params?: Record<string, unknown>): void {
    if (this.closed) return;
    const payload = JSON.stringify({
      jsonrpc: "2.0",
      method,
      ...(params !== undefined ? { params } : {})
    });
    this.child.stdin?.write(`${payload}\n`);
  }

  public close(): void {
    this.closed = true;
    this.failAll(new Error("StdioJsonRpcClient closed"));
    terminateChildTree(this.child);
  }
}

export async function initializeAndListTools(
  client: StdioJsonRpcClient,
  timeoutMs: number
): Promise<StdioProbeSnapshot> {
  const startedAt = Date.now();
  const initRes = await client.request(
    "initialize",
    {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "prefixlock", version: PREFIXLOCK_VERSION }
    },
    timeoutMs
  );
  if (initRes.error) {
    throw new Error(`initialize failed (${initRes.error.code}): ${initRes.error.message}`);
  }
  const initResult = isPlainObject(initRes.result) ? initRes.result : {};
  const rawServerInfo = isPlainObject(initResult["serverInfo"]) ? initResult["serverInfo"] : undefined;
  const serverInfo =
    rawServerInfo && typeof rawServerInfo["name"] === "string"
      ? {
          name: rawServerInfo["name"],
          version: typeof rawServerInfo["version"] === "string" ? rawServerInfo["version"] : "unknown"
        }
      : undefined;
  const capabilities = isPlainObject(initResult["capabilities"]) ? initResult["capabilities"] : {};
  const instructions = typeof initResult["instructions"] === "string" ? initResult["instructions"] : "";

  client.notify("notifications/initialized", {});

  const allTools: Array<Record<string, unknown>> = [];
  let cursor: string | undefined;
  let pages = 0;
  while (pages < 20) {
    pages += 1;
    const listRes = await client.request(
      "tools/list",
      cursor ? { cursor } : {},
      timeoutMs
    );
    if (listRes.error) {
      throw new Error(`tools/list failed (${listRes.error.code}): ${listRes.error.message}`);
    }
    const pageObj = isPlainObject(listRes.result) ? listRes.result : {};
    const pageTools = Array.isArray(pageObj["tools"]) ? pageObj["tools"].filter(isPlainObject) : [];
    allTools.push(...pageTools);
    cursor = typeof pageObj["nextCursor"] === "string" && pageObj["nextCursor"].length > 0
      ? pageObj["nextCursor"]
      : undefined;
    if (!cursor) break;
  }

  return {
    ...(serverInfo ? { serverInfo } : {}),
    capabilities,
    instructions,
    tools: allTools,
    durationMs: Date.now() - startedAt
  };
}

export async function probeServerOnce(
  spec: McpServerSpec,
  timeoutMs = 25000
): Promise<StdioProbeSnapshot> {
  const client = new StdioJsonRpcClient(spec);
  try {
    return await initializeAndListTools(client, timeoutMs);
  } finally {
    client.close();
  }
}

export async function probeServerContract(
  spec: McpServerSpec,
  options: { runs?: number; timeoutMs?: number } = {}
): Promise<LockedServerContract> {
  const runs = Math.max(1, Math.min(5, options.runs ?? 2));
  const timeoutMs = options.timeoutMs ?? 25000;
  const snapshots: StdioProbeSnapshot[] = [];

  for (let i = 0; i < runs; i += 1) {
    snapshots.push(await probeServerOnce(spec, timeoutMs));
  }

  const first = snapshots[0]!;
  const firstOrder = first.tools.map((t) => (typeof t["name"] === "string" ? t["name"] : "unnamed"));
  let deterministicWireOrder = true;
  for (let i = 1; i < snapshots.length; i += 1) {
    const order = snapshots[i]!.tools.map((t) => (typeof t["name"] === "string" ? t["name"] : "unnamed"));
    if (canonicalizeJson(order) !== canonicalizeJson(firstOrder)) {
      deterministicWireOrder = false;
      break;
    }
  }

  return buildLockedServerContract({
    spec,
    ...(first.serverInfo ? { serverInfo: first.serverInfo } : {}),
    instructions: first.instructions,
    rawTools: first.tools,
    deterministicWireOrder,
    runsCompleted: snapshots.length
  });
}

function parseMcpConfigObject(raw: unknown, source: string): McpServerSpec[] {
  if (!isPlainObject(raw)) return [];
  const container = isPlainObject(raw["mcpServers"]) ? raw["mcpServers"] : raw;
  const out: McpServerSpec[] = [];

  for (const [name, entry] of Object.entries(container)) {
    if (!isPlainObject(entry)) continue;
    if (typeof entry["command"] !== "string" || entry["command"].trim().length === 0) continue;
    const args = Array.isArray(entry["args"])
      ? entry["args"].filter((a): a is string => typeof a === "string")
      : [];
    const env: Record<string, string> = {};
    if (isPlainObject(entry["env"])) {
      for (const [k, v] of Object.entries(entry["env"])) {
        if (typeof v === "string") env[k] = v;
      }
    }
    const cwd = typeof entry["cwd"] === "string" ? entry["cwd"] : undefined;
    out.push({
      name,
      command: entry["command"],
      args,
      ...(Object.keys(env).length > 0 ? { env } : {}),
      ...(cwd ? { cwd } : {}),
      source
    });
  }
  return out;
}

export function discoverMcpConfigServers(options: {
  configPath?: string;
  cwd?: string;
  homeDir?: string;
} = {}): McpServerSpec[] {
  const cwd = options.cwd ?? process.cwd();
  const home = options.homeDir ?? os.homedir();

  const candidates: string[] = [];
  if (options.configPath) {
    candidates.push(path.resolve(cwd, options.configPath));
  } else {
    candidates.push(
      path.join(cwd, ".mcp.json"),
      path.join(cwd, ".cursor", "mcp.json"),
      path.join(home, ".claude.json"),
      path.join(home, ".cursor", "mcp.json")
    );
    if (process.platform === "win32" && process.env["APPDATA"]) {
      candidates.push(path.join(process.env["APPDATA"], "Claude", "claude_desktop_config.json"));
    } else if (process.platform === "darwin") {
      candidates.push(
        path.join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json")
      );
    } else {
      candidates.push(path.join(home, ".config", "Claude", "claude_desktop_config.json"));
    }
  }

  const seenNames = new Set<string>();
  const specs: McpServerSpec[] = [];

  for (const filePath of candidates) {
    if (!fs.existsSync(filePath)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
      const found = parseMcpConfigObject(parsed, filePath);
      for (const spec of found) {
        if (seenNames.has(spec.name)) continue;
        seenNames.add(spec.name);
        specs.push(spec);
      }
    } catch {
      // Skip unreadable or non standard config files cleanly
    }
  }

  return specs;
}
