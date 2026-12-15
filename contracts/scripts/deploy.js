const fs = require("fs");
const path = require("path");
const { ethers, network } = require("hardhat");

async function main() {
  const [deployer] = await ethers.getSigners();
  console.log(`Deploying AgentQubit v2.2 (Quantum-Safe Hybrid) to [${network.name}] with ${deployer.address}`);

  const treasury = process.env.TREASURY_ADDRESS || deployer.address;
  let verifierAddr = process.env.TEE_VERIFIER_ADDRESS;
  let oracleAddr = process.env.PRICE_ORACLE_ADDRESS;
  let usdcAddr = process.env.USDC_ADDRESS;

  if (!verifierAddr) {
    const MockTEEVerifier = await ethers.getContractFactory("MockTEEVerifier");
    const v = await MockTEEVerifier.deploy();
    await v.waitForDeployment();
    verifierAddr = await v.getAddress();
    console.log("MockTEEVerifier:", verifierAddr);
  }

  if (!oracleAddr) {
    const MockPriceOracle = await ethers.getContractFactory("MockPriceOracle");
    const o = await MockPriceOracle.deploy();
    await o.waitForDeployment();
    oracleAddr = await o.getAddress();
    console.log("MockPriceOracle:", oracleAddr);
  }

  if (!usdcAddr) {
    const MockERC20 = await ethers.getContractFactory("MockERC20");
    const u = await MockERC20.deploy("USD Coin", "USDC", 6);
    await u.waitForDeployment();
    usdcAddr = await u.getAddress();
    console.log("MockUSDC:", usdcAddr);
  }

  const SovereignRegistry = await ethers.getContractFactory("SovereignRegistry");
  const registry = await SovereignRegistry.deploy(verifierAddr);
  await registry.waitForDeployment();

  const AgentExecutionRouter = await ethers.getContractFactory("AgentExecutionRouter");
  const router = await AgentExecutionRouter.deploy(treasury, await registry.getAddress(), oracleAddr);
  await router.waitForDeployment();

  const SignalEscrow = await ethers.getContractFactory("SignalEscrow");
  const escrow = await SignalEscrow.deploy(usdcAddr, oracleAddr, await registry.getAddress(), treasury);
  await escrow.waitForDeployment();

  await (await registry.setReporter(await router.getAddress(), true)).wait();
  await (await registry.setReporter(await escrow.getAddress(), true)).wait();

  const defaultCodeHash = ethers.keccak256(ethers.toUtf8Bytes("aqb-agent-zero-tdx-v2.2"));
  await (await registry.setApprovedCodeHash(defaultCodeHash, true)).wait();
  await (await router.broadcastBeacon()).wait();

  const manifest = {
    protocol: "aqb/2.2",
    network: network.name,
    chainId: Number((await ethers.provider.getNetwork()).chainId),
    deployedAt: new Date().toISOString(),
    deployer: deployer.address,
    treasury,
    contracts: {
      SovereignRegistry: await registry.getAddress(),
      AgentExecutionRouter: await router.getAddress(),
      SignalEscrow: await escrow.getAddress(),
      TEEVerifier: verifierAddr,
      PriceOracle: oracleAddr,
      USDC: usdcAddr,
    },
    approvedCodeHash: defaultCodeHash,
  };

  if (network.name !== "hardhat") {
    const outPath = path.join(__dirname, `../deployments.${network.name}.json`);
    fs.writeFileSync(outPath, JSON.stringify(manifest, null, 2));
    console.log("Saved deployment manifest:", outPath);
  }

  console.log("\n=== AgentQubit v2.2 Deployed ===");
  console.log(JSON.stringify(manifest.contracts, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
