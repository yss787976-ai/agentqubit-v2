import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ENTRY = path.resolve(__dirname, "../src/index.mjs");

test("Live MCP Stdio JSON-RPC handshake: initialize -> tools/list -> tools/call(aqb_discover & aqb_quote_route)", async () => {
  const child = spawn(process.execPath, [ENTRY], {
    stdio: ["pipe", "pipe", "pipe"],
  });

  const responses = new Map();
  let buffer = "";

  child.stdout.on("data", (chunk) => {
    buffer += chunk.toString("utf8");
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() || "";
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const msg = JSON.parse(line);
        if (msg.id !== undefined) {
          responses.set(msg.id, msg);
        }
      } catch {
        // ignore non-json noise if any
      }
    }
  });

  function send(msg) {
    child.stdin.write(JSON.stringify(msg) + "\n");
  }

  async function waitForId(id, timeoutMs = 5000) {
    const start = Date.now();
    while (!responses.has(id)) {
      if (Date.now() - start > timeoutMs) {
        throw new Error(`Timeout waiting for MCP response id=${id}`);
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    return responses.get(id);
  }

  try {
    // 1. Initialize handshake
    send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "aqb-e2e-verifier", version: "1.0.0" },
      },
    });
    const initResp = await waitForId(1);
    assert.ok(initResp.result?.serverInfo?.name === "@aqb-foundation/trade-mcp");

    send({ jsonrpc: "2.0", method: "notifications/initialized" });

    // 2. List tools
    send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    const listResp = await waitForId(2);
    const toolNames = listResp.result.tools.map((t) => t.name).sort();
    assert.deepEqual(toolNames, [
      "aqb_build_tx",
      "aqb_discover",
      "aqb_pq_verify",
      "aqb_quote_route",
      "aqb_signal_escrow",
      "aqb_sim_trade",
      "aqb_x402_deep_audit",
    ]);

    // 3. Call aqb_discover
    send({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "aqb_discover", arguments: {} },
    });
    const discResp = await waitForId(3);
    const beacon = JSON.parse(discResp.result.content[0].text);
    assert.equal(beacon.proto, "aqb/2.2");
    assert.equal(beacon.att.spawn_x, 1.35);

    // 4. Call aqb_quote_route
    send({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "aqb_quote_route",
        arguments: { tokenIn: "USDC", tokenOut: "WETH", amountInUsd: 1000, activeCowAgents: 150 },
      },
    });
    const quoteResp = await waitForId(4);
    const quote = JSON.parse(quoteResp.result.content[0].text);
    assert.equal(quote.ok, true);
    assert.ok(quote.expectedEdgeVsRawDexBps > 20);

    // 5. Call aqb_build_tx (v2.3.0 ready-to-sign Base Mainnet calldata)
    send({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: {
        name: "aqb_build_tx",
        arguments: { action: "safe_swap", amountIn: "100000000", minAmountOut: "1" },
      },
    });
    const txResp = await waitForId(5);
    const txObj = JSON.parse(txResp.result.content[0].text);
    assert.equal(txObj.ok, true);
    assert.equal(txObj.chainId, 8453);
    assert.equal(txObj.steps.length, 2);
  } finally {
    child.kill();
  }
});
