const fs = require("fs");
const path = require("path");
const { ethers, network } = require("hardhat");

const BASE_WETH = "0x4200000000000000000000000000000000000006";
const BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const CHAINLINK_ETH_USD_BASE = "0x71041dddad3595F9CEd3DcCFBe3D1F4b0a16Bb70";

async function main() {
  const [deployer] = await ethers.getSigners();
  console.log(`Deploying ChainlinkOracleAdapter to [${network.name}] with ${deployer.address}`);

  const Factory = await ethers.getContractFactory("ChainlinkOracleAdapter");
  const adapter = await Factory.deploy(BASE_WETH, BASE_USDC, CHAINLINK_ETH_USD_BASE);
  await adapter.waitForDeployment();
  const addr = await adapter.getAddress();
  console.log("ChainlinkOracleAdapter:", addr);

  // Live trustless read right after deployment!
  const price1e18 = await adapter.getPrice(BASE_WETH, BASE_USDC);
  const priceUsd = Number(ethers.formatUnits(price1e18, 18));
  console.log(`LIVE CHAINLINK ETH/USD READ: $${priceUsd.toFixed(2)} (1e18=${price1e18})`);

  // Update deployments.base.json
  const manifestPath = path.join(__dirname, "../deployments.base.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  manifest.contracts.ChainlinkOracleAdapter = addr;
  manifest.contracts.ChainlinkEthUsdFeed = CHAINLINK_ETH_USD_BASE;
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  console.log("Updated deployments.base.json");

  // Auto-verify on Sourcify v2 (Base Mainnet 8453)
  const biDir = path.join(__dirname, "../artifacts/build-info");
  const files = fs
    .readdirSync(biDir)
    .filter((f) => f.endsWith(".json"))
    .map((f) => ({ f, m: fs.statSync(path.join(biDir, f)).mtimeMs }))
    .sort((a, b) => b.m - a.m);

  for (const { f } of files) {
    const bi = JSON.parse(fs.readFileSync(path.join(biDir, f), "utf8"));
    if (bi.input?.sources?.["contracts/adapters/ChainlinkOracleAdapter.sol"]) {
      const r = await fetch(`https://sourcify.dev/server/v2/verify/8453/${addr}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          stdJsonInput: bi.input,
          compilerVersion: bi.solcLongVersion,
          contractIdentifier: "contracts/adapters/ChainlinkOracleAdapter.sol:ChainlinkOracleAdapter",
        }),
      });
      console.log("SOURCIFY_SUBMIT:", r.status, await r.text());
      await new Promise((res) => setTimeout(res, 5000));
      const chk = await fetch(`https://sourcify.dev/server/v2/contract/8453/${addr}`);
      const cj = await chk.json().catch(() => ({}));
      console.log("SOURCIFY_STATUS:", chk.status, "match:", cj.match);
      break;
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
