import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  initializeAndListTools,
  readCassette,
  recordCassette,
  replayCassetteLive,
  StdioJsonRpcClient,
  verifyCassetteOffline,
  writeCassette
} from "../src/index.js";

const fixtureServer = path.resolve(import.meta.dir, "fixture-mcp-server.mjs");
const cliPath = path.resolve(import.meta.dir, "..", "dist", "cli.js");

describe("Cassette Recording, Secret Scrubbing, $0.00 Offline Replay & Mock Server", () => {
  test("records live calls, scrubs leaked secrets, validates offline, and serves $0.00 stdio mock", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "prefixlock-cassette-"));
    try {
      const cassette = await recordCassette({
        spec: {
          name: "orders",
          command: process.execPath,
          args: [fixtureServer],
          env: { FIXTURE_MODE: "secret_output" },
          source: "test"
        },
        calls: [
          {
            method: "tools/call",
            params: { name: "get_order", arguments: { order_id: "ord_777", format: "summary" } }
          },
          {
            method: "tools/call",
            params: { name: "list_orders", arguments: { limit: 10 } }
          }
        ]
      });

      expect(cassette.interactions.length).toBe(2);
      expect(cassette.totalSecretsScrubbed).toBeGreaterThanOrEqual(2);
      const serialized = JSON.stringify(cassette);
      expect(serialized).toContain("[REDACTED:OPENAI_KEY]");
      expect(serialized).toContain("[REDACTED:DB_PASS]");
      expect(serialized).not.toContain("SuperSecret99");

      const cassettePath = writeCassette(path.join(tmpDir, "orders.cassette.json"), cassette);
      const loaded = readCassette(cassettePath);

      // Offline $0.00 replay passes cleanly
      const offlineOk = verifyCassetteOffline(loaded, { cassettePath });
      expect(offlineOk.passed).toBe(true);
      expect(offlineOk.integrityValid).toBe(true);
      expect(offlineOk.interactionsPassed).toBe(2);

      // Tampering breaks SHA256 integrity
      const tampered = structuredClone(loaded);
      tampered.interactions[0]!.response = { structuredContent: { order_id: "ord_777", status: "bad", total_cents: -1 } };
      const offlineBad = verifyCassetteOffline(tampered);
      expect(offlineBad.passed).toBe(false);
      expect(offlineBad.integrityValid).toBe(false);
      expect(offlineBad.findings.some((f) => f.code === "invalid_tool_output")).toBe(true);

      // Live --live replay against baseline passes, against bad_output fails outputSchema!
      const livePass = await replayCassetteLive(loaded, {
        name: "orders",
        command: process.execPath,
        args: [fixtureServer],
        env: { FIXTURE_MODE: "baseline" },
        source: "test"
      });
      expect(livePass.passed).toBe(true);

      const liveFail = await replayCassetteLive(loaded, {
        name: "orders",
        command: process.execPath,
        args: [fixtureServer],
        env: { FIXTURE_MODE: "bad_output" },
        source: "test"
      });
      expect(liveFail.passed).toBe(false);
      expect(liveFail.findings.some((f) => f.code === "live_output_schema_violation")).toBe(true);

      // Spawn `prefixlock mock --cassette` and query it as a live $0.00 stdio MCP server
      const mockClient = new StdioJsonRpcClient({
        name: "orders-mock",
        command: process.execPath,
        args: [cliPath, "mock", "--cassette", cassettePath],
        source: "test"
      });
      try {
        const snap = await initializeAndListTools(mockClient, 10000);
        expect(snap.tools.length).toBe(2);
        const callRes = await mockClient.request(
          "tools/call",
          { name: "get_order", arguments: { order_id: "ord_777", format: "summary" } },
          10000
        );
        expect(callRes.error).toBeUndefined();
        const resultObj = callRes.result as Record<string, unknown>;
        const sc = resultObj["structuredContent"] as Record<string, unknown>;
        expect(sc["order_id"]).toBe("ord_777");
        expect(sc["total_cents"]).toBe(4200);
      } finally {
        mockClient.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
