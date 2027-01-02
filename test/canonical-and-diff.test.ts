import { describe, expect, test } from "bun:test";
import {
  buildLockedServerContract,
  buildLockedSystemPrompt,
  buildPrefixLockfile,
  canonicalizeJson,
  diffPrefixContracts,
  formatDiffHtml,
  formatDiffMarkdown,
  formatDiffTerminal,
  sanitizeCommandPreview,
  scrubSecrets
} from "../src/index.js";

function makeLock(
  tools: Array<Record<string, unknown>>,
  opts: {
    serverName?: string;
    instructions?: string;
    systemPrompt?: string;
    budget?: { maxTotalTokens?: number; maxOutputSchemaPct?: number; maxTokenDelta?: number };
    deterministicWireOrder?: boolean;
  } = {}
) {
  const srv = buildLockedServerContract({
    spec: {
      name: opts.serverName ?? "orders",
      command: "node",
      args: ["server.js"],
      env: { API_SECRET: "super-secret-value", REGION: "us-east-1" },
      source: ".mcp.json"
    },
    instructions: opts.instructions ?? "",
    rawTools: tools,
    deterministicWireOrder: opts.deterministicWireOrder ?? true,
    runsCompleted: 2
  });
  return buildPrefixLockfile({
    servers: [srv],
    ...(opts.systemPrompt ? { systemPrompt: buildLockedSystemPrompt(opts.systemPrompt, "CLAUDE.md") } : {}),
    ...(opts.budget ? { budget: opts.budget } : {})
  });
}

describe("Canonicalization & Secret Hygiene", () => {
  test("canonicalizeJson ignores object key order and required array order", () => {
    const a = {
      type: "object",
      required: ["b", "a"],
      properties: {
        z: { type: ["string", "null"] },
        a: { type: "number" }
      }
    };
    const b = {
      properties: {
        a: { type: "number" },
        z: { type: ["null", "string"] }
      },
      required: ["a", "b", "a"],
      type: "object"
    };
    expect(canonicalizeJson(a)).toBe(canonicalizeJson(b));
  });

  test("lockfile stores only sorted envKeys and redacts CLI argument secrets", () => {
    const lock = makeLock([{ name: "ping", description: "Ping", inputSchema: { type: "object" } }]);
    expect(lock.servers[0]!.envKeys).toEqual(["API_SECRET", "REGION"]);
    expect(JSON.stringify(lock)).not.toContain("super-secret-value");

    const fakeToken = ["sk", "ant", "api03", "abcdefghijklmnopqrstuvwxyz"].join("-");
    const preview = sanitizeCommandPreview("npx", [
      "-y",
      "my-mcp",
      "--token",
      fakeToken,
      "postgres://user:myPass123@host:5432/app"
    ]);
    expect(preview).toContain("[REDACTED:ANTHROPIC_KEY]");
    expect(preview).toContain("[REDACTED:DB_PASS]");
    expect(preview).not.toContain(fakeToken);
    expect(preview).not.toContain("myPass123");
  });

  test("scrubSecrets redacts JWT, GitHub PAT, AWS key, and PEM blocks", () => {
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyXzEyMyJ9.signaturepart123456";
    const aws = "AKIAIOSFODNN7EXAMPLE";
    const res = scrubSecrets(`Authorization: Bearer ${jwt} aws=${aws}`);
    expect(res.count).toBeGreaterThanOrEqual(2);
    expect(res.text).not.toContain(jwt);
    expect(res.text).not.toContain(aws);
  });
});

describe("Semantic JSON Schema Breaking Change & Cache Bust Diffing", () => {
  test("detects all breaking input and output schema changes", () => {
    const base = makeLock([
      {
        name: "create_refund",
        description: "Refund a charge.",
        inputSchema: {
          type: "object",
          properties: {
            charge_id: { type: "string", minLength: 4 },
            amount: { type: ["number", "string"], minimum: 1, maximum: 1000 },
            reason: { type: "string", enum: ["duplicate", "fraud", "customer"] },
            legacy_note: { type: "string" }
          },
          required: ["charge_id", "amount"],
          additionalProperties: false
        },
        outputSchema: {
          type: "object",
          properties: {
            id: { type: "string" },
            status: { type: "string" }
          },
          required: ["id", "status"]
        }
      },
      {
        name: "delete_draft",
        description: "Delete a draft.",
        inputSchema: { type: "object", properties: {} }
      }
    ]);

    const cand = makeLock([
      {
        name: "create_refund",
        description: "Refund a charge.",
        inputSchema: {
          type: "object",
          properties: {
            charge_id: { type: "string", minLength: 10 },
            amount: { type: "integer", minimum: 5, maximum: 500 },
            reason: { type: "string", enum: ["duplicate", "customer"] },
            idempotency_key: { type: "string" }
          },
          required: ["charge_id", "amount", "idempotency_key"],
          additionalProperties: false
        },
        outputSchema: {
          type: "object",
          properties: {
            id: { type: ["string", "number"] }
          },
          required: ["id"]
        }
      }
    ]);

    const report = diffPrefixContracts(base, cand, { failOn: "breaking" });
    expect(report.passed).toBe(false);
    expect(report.exitCode).toBe(1);
    const codes = new Set(report.findings.map((f) => f.code));
    expect(codes.has("tool_removed")).toBe(true);
    expect(codes.has("required_param_added")).toBe(true);
    expect(codes.has("closed_input_property_removed")).toBe(true);
    expect(codes.has("input_type_narrowed")).toBe(true);
    expect(codes.has("input_enum_narrowed")).toBe(true);
    expect(codes.has("input_constraint_tightened")).toBe(true);
    expect(codes.has("output_required_removed")).toBe(true);
    expect(codes.has("output_type_changed")).toBe(true);
  });

  test("classifies pure wire order shuffle as CACHE_BUST with exact token offset", () => {
    const t1 = { name: "alpha", description: "Alpha tool", inputSchema: { type: "object", properties: {} } };
    const t2 = { name: "beta", description: "Beta tool", inputSchema: { type: "object", properties: {} } };
    const base = makeLock([t1, t2], { systemPrompt: "System instructions here." });
    const cand = makeLock([t2, t1], { systemPrompt: "System instructions here." });

    const breakingOnly = diffPrefixContracts(base, cand, { failOn: "breaking" });
    expect(breakingOnly.passed).toBe(true);
    expect(breakingOnly.counts.cache_bust).toBe(1);
    expect(breakingOnly.findings[0]!.code).toBe("raw_order_drifted");
    expect(breakingOnly.firstInvalidatedTokenOffset).toBe(base.systemPrompt!.tokens);
    expect(breakingOnly.invalidatedPrefixTokens).toBeGreaterThan(0);

    const strictCache = diffPrefixContracts(base, cand, { failOn: "cache-bust" });
    expect(strictCache.passed).toBe(false);
    expect(strictCache.exitCode).toBe(1);
  });

  test("reports shared tool wire reorder alongside added and removed tools in one report", () => {
    const alpha = { name: "alpha", description: "Alpha tool", inputSchema: { type: "object", properties: {} } };
    const beta = { name: "beta", description: "Beta tool", inputSchema: { type: "object", properties: {} } };
    const gamma = { name: "gamma", description: "Gamma tool", inputSchema: { type: "object", properties: {} } };
    const delta = { name: "delta", description: "Delta tool", inputSchema: { type: "object", properties: {} } };

    const base = makeLock([alpha, beta, gamma]);
    const reorderedWithMembershipChange = makeLock([beta, alpha, delta]);
    const combined = diffPrefixContracts(base, reorderedWithMembershipChange, { failOn: "breaking" });

    expect(combined.passed).toBe(false);
    const orderFinding = combined.findings.find((f) => f.code === "raw_order_drifted");
    expect(orderFinding).toBeDefined();
    expect(orderFinding!.before).toEqual(["alpha", "beta"]);
    expect(orderFinding!.after).toEqual(["beta", "alpha"]);
    expect(combined.findings.some((f) => f.code === "tool_removed" && f.tool === "gamma")).toBe(true);
    expect(combined.findings.some((f) => f.code === "tool_added" && f.tool === "delta")).toBe(true);

    // When membership changes without reordering shared tools, raw_order_drifted must stay silent
    const preservedSharedOrder = makeLock([alpha, delta, beta]);
    const membershipOnly = diffPrefixContracts(base, preservedSharedOrder, { failOn: "breaking" });
    expect(membershipOnly.findings.some((f) => f.code === "raw_order_drifted")).toBe(false);
    expect(membershipOnly.findings.some((f) => f.code === "tool_removed" && f.tool === "gamma")).toBe(true);
    expect(membershipOnly.findings.some((f) => f.code === "tool_added" && f.tool === "delta")).toBe(true);
  });

  test("classifies safe additive schema evolution without failing breaking gate", () => {
    const base = makeLock([
      {
        name: "search",
        description: "Search records.",
        inputSchema: {
          type: "object",
          properties: {
            query: { type: "string", minLength: 3 },
            limit: { type: "integer", maximum: 50 },
            sort: { type: "string", enum: ["asc"] }
          },
          required: ["query", "limit"]
        }
      }
    ]);

    const cand = makeLock([
      {
        name: "search",
        description: "Search records.",
        inputSchema: {
          type: "object",
          properties: {
            query: { type: "string", minLength: 1 },
            limit: { type: "number", maximum: 200 },
            sort: { type: "string", enum: ["asc", "desc"] },
            cursor: { type: "string" }
          },
          required: ["query"]
        }
      },
      {
        name: "get_stats",
        description: "Return counts.",
        inputSchema: { type: "object", properties: {} }
      }
    ]);

    const report = diffPrefixContracts(base, cand, { failOn: "breaking" });
    expect(report.passed).toBe(true);
    expect(report.counts.breaking).toBe(0);
    expect(report.counts.safe_additive).toBeGreaterThanOrEqual(5);
  });

  test("enforces token and outputSchema budgets and formats Terminal, Markdown, and HTML", () => {
    const base = makeLock(
      [{ name: "ping", description: "Ping", inputSchema: { type: "object", properties: {} } }],
      { budget: { maxTotalTokens: 100, maxTokenDelta: 20 } }
    );
    const cand = makeLock([
      { name: "ping", description: "Ping", inputSchema: { type: "object", properties: {} } },
      {
        name: "heavy_tool",
        description: "A very long description ".repeat(20),
        inputSchema: { type: "object", properties: { payload: { type: "string" } } }
      }
    ]);

    const report = diffPrefixContracts(base, cand, { failOn: "breaking" });
    expect(report.passed).toBe(false);
    expect(report.counts.budget_exceeded).toBeGreaterThanOrEqual(2);

    const term = formatDiffTerminal(report);
    const md = formatDiffMarkdown(report);
    const html = formatDiffHtml(report);
    expect(term).toContain("[FAIL]");
    expect(md).toContain("## PrefixLock Contract Gate: FAILED");
    expect(html).toContain("CONTRACT FAILED");
    expect(html).toContain("Prompt Cache Prefix Integrity Bar");
  });
});
