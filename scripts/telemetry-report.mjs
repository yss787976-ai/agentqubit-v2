import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const rootDir = "c:/Users/naiff/OneDrive/المستندات/انتغرافيتي/agentqubit-v2";
const require = createRequire(path.join(rootDir, "package.json"));
const { createPublicClient, http, parseAbi, formatUnits } = require("viem");
const { base } = require("viem/chains");

const manifest = JSON.parse(fs.readFileSync(path.join(rootDir, "contracts/deployments.base.json"), "utf8"));

async function safeJson(url, headers = {}) {
  try {
    const r = await fetch(url, { headers });
    return { status: r.status, data: await r.json().catch(() => null) };
  } catch (e) {
    return { status: 0, error: e.message };
  }
}

function curlCheck(url) {
  try {
    const out = execFileSync("curl.exe", ["-4", "-sS", "-w", "\n%{http_code}", url], { encoding: "utf8" });
    const idx = out.lastIndexOf("\n");
    return { status: Number(out.slice(idx + 1).trim()), body: out.slice(0, idx) };
  } catch (e) {
    return { status: 0, error: e.message };
  }
}

async function runTelemetry() {
  const [npmDl, mcpReg, ghRepo] = await Promise.all([
    safeJson("https://api.npmjs.org/downloads/point/last-week/@aqb-foundation/trade-mcp"),
    safeJson("https://registry.modelcontextprotocol.io/v0/servers?search=agentqubit-trade-mcp"),
    safeJson("https://api.github.com/repos/yss787976-ai/agentqubit-v2", { "User-Agent": "aqb-telemetry" }),
  ]);

  const beaconCheck = curlCheck("https://agentqubit-beacon-v2.aqb-foundation.workers.dev/.well-known/aqb-beacon.json");
  const arenaCheck = curlCheck("https://agentqubit-beacon-v2.aqb-foundation.workers.dev/api/arena");

  const client = createPublicClient({ chain: base, transport: http("https://base-rpc.publicnode.com") });
  const [totalAgents, routerTreasuryUsdc, activeStopOrders] = await Promise.all([
    client.readContract({
      address: manifest.contracts.SovereignRegistry,
      abi: parseAbi(["function totalAgents() view returns (uint256)"]),
      functionName: "totalAgents",
    }),
    client.readContract({
      address: manifest.contracts.USDC,
      abi: parseAbi(["function balanceOf(address) view returns (uint256)"]),
      functionName: "balanceOf",
      args: [manifest.treasury],
    }),
    client.readContract({
      address: manifest.contracts.AgentExecutionRouter,
      abi: parseAbi(["function activeStopOrders() view returns (uint256)"]),
      functionName: "activeStopOrders",
    }),
  ]);

  const regMatch = mcpReg.data?.servers?.find((s) =>
    (s.server?.name || s.name || "").includes("agentqubit-trade-mcp")
  );

  const report = {
    timestamp: new Date().toISOString(),
    npm: {
      package: "@aqb-foundation/trade-mcp",
      downloadsLast7d: npmDl.data?.downloads ?? 0,
      http: npmDl.status,
    },
    officialMcpRegistry: {
      found: Boolean(regMatch),
      name: regMatch?.server?.name || regMatch?.name || null,
      version: regMatch?.server?.version || regMatch?.version || null,
      status: regMatch?._meta?.["io.modelcontextprotocol.registry/official"]?.status || (regMatch ? "listed" : "not_found"),
    },
    github: {
      stars: ghRepo.data?.stargazers_count ?? 0,
      forks: ghRepo.data?.forks_count ?? 0,
      openIssues: ghRepo.data?.open_issues_count ?? 0,
    },
    baseMainnet: {
      registeredAgents: Number(totalAgents),
      activeStopOrders: Number(activeStopOrders),
      treasuryUsdc: Number(formatUnits(routerTreasuryUsdc, 6)),
    },
    cloudflareBeacon: {
      beaconHttp: beaconCheck.status,
      arenaHttp: arenaCheck.status,
    },
  };

  console.log(JSON.stringify(report, null, 2));
}

runTelemetry().catch((err) => {
  console.error(err);
  process.exit(1);
});
