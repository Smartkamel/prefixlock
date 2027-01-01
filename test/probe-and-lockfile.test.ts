import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  checkAgainstLockfile,
  discoverMcpConfigServers,
  generateLockfile,
  probeServerContract,
  readLockfile,
  writeLockfile
} from "../src/index.js";

const fixtureServer = path.resolve(import.meta.dir, "fixture-mcp-server.mjs");

describe("Live Stdio Probing, Discovery & Lockfile Verification", () => {
  test("probes live stdio MCP server across 2 runs and detects deterministic vs unstable order", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "prefixlock-probe-"));
    const counterFile = path.join(tmpDir, "count.txt");
    try {
      const stable = await probeServerContract(
        {
          name: "orders",
          command: process.execPath,
          args: [fixtureServer],
          env: { FIXTURE_MODE: "baseline" },
          source: "test"
        },
        { runs: 2 }
      );
      expect(stable.toolCount).toBe(2);
      expect(stable.deterministicWireOrder).toBe(true);
      expect(stable.rawToolOrder).toEqual(["get_order", "list_orders"]);
      expect(stable.serverInfo?.version).toBe("1.0.0");

      const unstable = await probeServerContract(
        {
          name: "orders",
          command: process.execPath,
          args: [fixtureServer],
          env: { FIXTURE_MODE: "unstable", FIXTURE_COUNTER_FILE: counterFile },
          source: "test"
        },
        { runs: 2 }
      );
      expect(unstable.deterministicWireOrder).toBe(false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("discovers .mcp.json, writes prefixlock.json, and catches breaking upgrades", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "prefixlock-lock-"));
    try {
      const sysPath = path.join(tmpDir, "CLAUDE.md");
      fs.writeFileSync(sysPath, "Always verify schemas before deploying.\n", "utf8");

      const mcpJsonPath = path.join(tmpDir, ".mcp.json");
      fs.writeFileSync(
        mcpJsonPath,
        JSON.stringify({
          mcpServers: {
            orders: {
              command: process.execPath,
              args: [fixtureServer],
              env: { FIXTURE_MODE: "baseline" }
            }
          }
        }),
        "utf8"
      );

      const discovered = discoverMcpConfigServers({ cwd: tmpDir, homeDir: tmpDir });
      expect(discovered.length).toBe(1);
      expect(discovered[0]!.name).toBe("orders");

      const lock = await generateLockfile({
        cwd: tmpDir,
        homeDir: tmpDir,
        systemFilePath: "CLAUDE.md",
        runs: 2
      });
      const lockPath = writeLockfile(path.join(tmpDir, "prefixlock.json"), lock);
      const reloaded = readLockfile(lockPath);
      expect(reloaded.prefixSha256).toBe(lock.prefixSha256);
      expect(reloaded.systemPrompt?.source).toBe("CLAUDE.md");

      // Clean check passes
      const passRes = await checkAgainstLockfile(lockPath, { cwd: tmpDir, homeDir: tmpDir, runs: 1 });
      expect(passRes.report.passed).toBe(true);
      expect(passRes.report.exactMatch).toBe(true);

      // Breaking server upgrade fails check
      const failRes = await checkAgainstLockfile(
        lockPath,
        {
          cwd: tmpDir,
          servers: [
            {
              name: "orders",
              command: process.execPath,
              args: [fixtureServer],
              env: { FIXTURE_MODE: "breaking" },
              source: "test"
            }
          ],
          runs: 1
        },
        { failOn: "breaking" }
      );
      expect(failRes.report.passed).toBe(false);
      expect(failRes.report.counts.breaking).toBeGreaterThanOrEqual(4);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
