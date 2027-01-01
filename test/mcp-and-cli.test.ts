import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  handleMcpRequestAsync,
  PREFIXLOCK_MCP_TOOLS,
  PREFIXLOCK_VERSION
} from "../src/index.js";

const cliPath = path.resolve(import.meta.dir, "..", "dist", "cli.js");

describe("PrefixLock MCP Server & CLI", () => {
  test("initialize and tools/list expose 5 strict schemas", async () => {
    const initRes = await handleMcpRequestAsync({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26" }
    });
    const initResult = initRes?.result as Record<string, unknown>;
    expect((initResult["serverInfo"] as Record<string, unknown>)["version"]).toBe(PREFIXLOCK_VERSION);

    const listRes = await handleMcpRequestAsync({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list"
    });
    const listResult = listRes?.result as { tools: typeof PREFIXLOCK_MCP_TOOLS };
    expect(listResult.tools.length).toBe(5);
    for (const tool of listResult.tools) {
      expect(tool.inputSchema.additionalProperties).toBe(false);
    }
  });

  test("diff_tool_schemas and estimate_prefix_tax MCP tools return accurate structured results", async () => {
    const before = JSON.stringify({
      tools: [
        {
          name: "read_file",
          description: "Read file",
          inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] }
        }
      ]
    });
    const after = JSON.stringify({
      tools: [
        {
          name: "read_file",
          description: "Read file safely",
          inputSchema: {
            type: "object",
            properties: { path: { type: "string" }, encoding: { type: "string" } },
            required: ["path", "encoding"]
          }
        }
      ]
    });

    const diffRes = await handleMcpRequestAsync({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "diff_tool_schemas", arguments: { beforeJson: before, afterJson: after } }
    });
    const diffOut = diffRes?.result as { isError: boolean; structuredContent: { passed: boolean; counts: { breaking: number; cache_bust: number } } };
    expect(diffOut.isError).toBe(false);
    expect(diffOut.structuredContent.passed).toBe(false);
    expect(diffOut.structuredContent.counts.breaking).toBe(1);
    expect(diffOut.structuredContent.counts.cache_bust).toBe(1);

    const taxRes = await handleMcpRequestAsync({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "estimate_prefix_tax", arguments: { payloadJson: after } }
    });
    const taxOut = taxRes?.result as { isError: boolean; structuredContent: { totalTools: number; totalTokens: number } };
    expect(taxOut.isError).toBe(false);
    expect(taxOut.structuredContent.totalTools).toBe(1);
    expect(taxOut.structuredContent.totalTokens).toBeGreaterThan(20);
  });

  test("CLI demo and diff --markdown / --html run end to end", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "prefixlock-cli-"));
    try {
      const htmlPath = path.join(tmpDir, "demo.html");
      const demo = spawnSync(process.execPath, [cliPath, "demo", "--html", htmlPath], {
        encoding: "utf8"
      });
      expect(demo.status).toBe(0);
      expect(demo.stdout).toContain("PrefixLock Contract Check [FAIL]");
      expect(demo.stdout).toContain("PrefixLock Cassette Replay [FAIL]");
      expect(fs.existsSync(htmlPath)).toBe(true);

      const beforePath = path.join(tmpDir, "before.json");
      const afterPath = path.join(tmpDir, "after.json");
      fs.writeFileSync(
        beforePath,
        JSON.stringify([{ name: "ping", description: "Ping", inputSchema: { type: "object" } }]),
        "utf8"
      );
      fs.writeFileSync(
        afterPath,
        JSON.stringify([
          { name: "ping", description: "Ping", inputSchema: { type: "object" } },
          { name: "pong", description: "Pong", inputSchema: { type: "object" } }
        ]),
        "utf8"
      );
      const diffOk = spawnSync(process.execPath, [cliPath, "diff", beforePath, afterPath, "--markdown"], {
        encoding: "utf8"
      });
      expect(diffOk.status).toBe(0);
      expect(diffOk.stdout).toContain("## PrefixLock Contract Gate: PASSED");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
