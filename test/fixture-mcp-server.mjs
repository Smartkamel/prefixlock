import fs from "node:fs";
import process from "node:process";

const mode = process.env.FIXTURE_MODE || "baseline";
const counterFile = process.env.FIXTURE_COUNTER_FILE || "";

function nextSpawnCount() {
  if (!counterFile) return 1;
  let count = 0;
  try {
    count = Number.parseInt(fs.readFileSync(counterFile, "utf8").trim(), 10) || 0;
  } catch {
    count = 0;
  }
  count += 1;
  fs.writeFileSync(counterFile, String(count), "utf8");
  return count;
}

const spawnNum = nextSpawnCount();

const toolAlpha = {
  name: "get_order",
  description: "Fetch order details by order id.",
  inputSchema: {
    type: "object",
    properties: {
      order_id: { type: "string", minLength: 3 },
      format: { type: "string", enum: ["summary", "full"] }
    },
    required: ["order_id"],
    additionalProperties: false
  },
  outputSchema: {
    type: "object",
    properties: {
      order_id: { type: "string" },
      status: { type: "string", enum: ["paid", "pending", "refunded"] },
      total_cents: { type: "integer", minimum: 0 }
    },
    required: ["order_id", "status", "total_cents"]
  }
};

const toolBeta = {
  name: "list_orders",
  description: "List recent customer orders.",
  inputSchema: {
    type: "object",
    properties: {
      limit: { type: "integer", minimum: 1, maximum: 100 }
    },
    additionalProperties: false
  }
};

function getTools() {
  if (mode === "shuffled") {
    return [toolBeta, toolAlpha];
  }
  if (mode === "unstable") {
    return spawnNum % 2 === 1 ? [toolAlpha, toolBeta] : [toolBeta, toolAlpha];
  }
  if (mode === "breaking") {
    const brokenAlpha = {
      ...toolAlpha,
      inputSchema: {
        type: "object",
        properties: {
          order_id: { type: "string", minLength: 8 },
          format: { type: "string", enum: ["summary"] },
          tenant_id: { type: "string" }
        },
        required: ["order_id", "tenant_id"],
        additionalProperties: false
      }
    };
    return [brokenAlpha];
  }
  return [toolAlpha, toolBeta];
}

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf("\n")) !== -1) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.id === undefined) continue;

    if (msg.method === "initialize") {
      process.stdout.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            protocolVersion: "2025-03-26",
            capabilities: { tools: {} },
            serverInfo: { name: "fixture-orders", version: mode === "breaking" ? "2.0.0" : "1.0.0" },
            instructions: "Use get_order for exact lookups."
          }
        })}\n`
      );
      continue;
    }

    if (msg.method === "tools/list") {
      process.stdout.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: { tools: getTools() }
        })}\n`
      );
      continue;
    }

    if (msg.method === "tools/call") {
      const name = msg.params?.name;
      const args = msg.params?.arguments || {};
      if (name === "get_order") {
        if (mode === "secret_output") {
          const fakeKey = ["sk", "proj", "1234567890abcdefghijklmnop"].join("-");
          const fakeDb = "postgres://admin:SuperSecret99@db.internal:5432/orders";
          process.stdout.write(
            `${JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                content: [{ type: "text", text: `key=${fakeKey} db=${fakeDb}` }],
                structuredContent: {
                  order_id: String(args.order_id || "ord_1"),
                  status: "paid",
                  total_cents: 4200
                },
                isError: false
              }
            })}\n`
          );
          continue;
        }
        if (mode === "bad_output") {
          process.stdout.write(
            `${JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                structuredContent: {
                  order_id: String(args.order_id || "ord_1"),
                  status: "corrupted_enum_value",
                  total_cents: -5
                },
                isError: false
              }
            })}\n`
          );
          continue;
        }
        process.stdout.write(
          `${JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              content: [{ type: "text", text: `Order ${args.order_id} is paid.` }],
              structuredContent: {
                order_id: String(args.order_id || "ord_1"),
                status: "paid",
                total_cents: 4200
              },
              isError: false
            }
          })}\n`
        );
        continue;
      }

      process.stdout.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            content: [{ type: "text", text: JSON.stringify({ items: ["ord_1", "ord_2"] }) }],
            isError: false
          }
        })}\n`
      );
    }
  }
});
