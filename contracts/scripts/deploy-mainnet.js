const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { ethers, network } = require("hardhat");

const BASE_MAINNET_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const BASE_MAINNET_SWAP_ROUTER_02 = "0x2626664c2603336E57B271c5C0b26F421741e481";
const BASE_MAINNET_WETH = "0x4200000000000000000000000000000000000006";

async function main() {
  const [deployer] = await ethers.getSigners();
  const net = await ethers.provider.getNetwork();
  const balBefore = await ethers.provider.getBalance(deployer.address);

  console.log(`=== Deploying AgentQubit v2.2 (Quantum-Safe Hybrid) to ${network.name} (chainId=${net.chainId}) ===`);
  console.log(`Deployer/Treasury: ${deployer.address}`);
  console.log(`ETH Balance before: ${ethers.formatEther(balBefore)} ETH`);

  if (balBefore < ethers.parseEther("0.0002")) {
    throw new Error("Insufficient ETH balance for Base Mainnet deployment");
  }

  // 1. Deploy Verifier & Oracle (upgradeable pointers inside Registry)
  const MockTEEVerifier = await ethers.getContractFactory("MockTEEVerifier");
  const verifier = await MockTEEVerifier.deploy();
  await verifier.waitForDeployment();
  const verifierAddr = await verifier.getAddress();
  console.log("1) TEEVerifier (bootstrap):", verifierAddr);

  const MockPriceOracle = await ethers.getContractFactory("MockPriceOracle");
  const oracle = await MockPriceOracle.deploy();
  await oracle.waitForDeployment();
  const oracleAddr = await oracle.getAddress();
  console.log("2) PriceOracle (bootstrap):", oracleAddr);

  // 2. Deploy SovereignRegistry (ERC-8004 + TEE + 32-byte ML-DSA-65 pqPubKeyHash)
  const SovereignRegistry = await ethers.getContractFactory("SovereignRegistry");
  const registry = await SovereignRegistry.deploy(verifierAddr);
  await registry.waitForDeployment();
  const registryAddr = await registry.getAddress();
  console.log("3) SovereignRegistry:     ", registryAddr);

  // 3. Deploy AgentExecutionRouter (5 bps swap fee, 2 bps CoW, drawdown & tax guard)
  const AgentExecutionRouter = await ethers.getContractFactory("AgentExecutionRouter");
  const router = await AgentExecutionRouter.deploy(deployer.address, registryAddr, oracleAddr);
  await router.waitForDeployment();
  const routerAddr = await router.getAddress();
  console.log("4) AgentExecutionRouter:  ", routerAddr);

  // 4. Deploy real Uniswap V3 SwapRouter02 Adapter on Base Mainnet
  const UniswapV3Adapter = await ethers.getContractFactory("UniswapV3Adapter");
  const uniAdapter = await UniswapV3Adapter.deploy(BASE_MAINNET_SWAP_ROUTER_02, 500);
  await uniAdapter.waitForDeployment();
  const uniAdapterAddr = await uniAdapter.getAddress();
  console.log("5) UniswapV3Adapter:      ", uniAdapterAddr);

  // 5. Deploy SignalEscrow (Win-only real USDC settlement + 2% protocol fee)
  const SignalEscrow = await ethers.getContractFactory("SignalEscrow");
  const escrow = await SignalEscrow.deploy(BASE_MAINNET_USDC, oracleAddr, registryAddr, deployer.address);
  await escrow.waitForDeployment();
  const escrowAddr = await escrow.getAddress();
  console.log("6) SignalEscrow (USDC):   ", escrowAddr);

  // 6. Wire permissions & approve Agent #0 codeHash
  const codeHash = ethers.keccak256(ethers.toUtf8Bytes("aqb-agent-zero-tdx-v2.2"));
  await (await registry.setReporter(routerAddr, true)).wait();
  await (await registry.setReporter(escrowAddr, true)).wait();
  await (await registry.setApprovedCodeHash(codeHash, true)).wait();
  await (await router.setAllowedDex(uniAdapterAddr, true)).wait();

  // Set reference WETH/USDC price on bootstrap oracle
  await (await oracle.setPrice(BASE_MAINNET_WETH, BASE_MAINNET_USDC, ethers.parseEther("3000"))).wait();

  // 7. Generate deterministic ML-DSA-65 seed for Beacon/Agent #0 (saved strictly outside git)
  const seedFile = path.join(__dirname, "../../.aqb-pq-seed.secret");
  let seedHex;
  if (fs.existsSync(seedFile)) {
    seedHex = fs.readFileSync(seedFile, "utf8").trim();
  } else {
    seedHex = crypto.randomBytes(32).toString("hex");
    fs.writeFileSync(seedFile, seedHex + "\n", { mode: 0o600 });
  }

  // Derive real ML-DSA-65 public key hash using @noble/post-quantum
  const { generatePqIdentity } = await import("../../packages/trade-mcp/src/pq.mjs");
  const seedBytes = new Uint8Array(Buffer.from(seedHex, "hex"));
  const pqId = generatePqIdentity(seedBytes);

  // Register Agent #0 on-chain with its real ML-DSA-65 32-byte pqPubKeyHash
  const bootstrapQuote = ethers.AbiCoder.defaultAbiCoder().encode(
    ["bool", "bytes32", "address"],
    [true, codeHash, deployer.address]
  );
  const beaconCardUrl = process.env.AQB_PUBLIC_URL
    ? `${process.env.AQB_PUBLIC_URL}/.well-known/agent-card.json`
    : "https://agentqubit-beacon-v2.yss787976.workers.dev/.well-known/agent-card.json";

  await (await registry.registerSovereignAgent(ethers.ZeroHash, pqId.pqPubKeyHash, beaconCardUrl, bootstrapQuote)).wait();
  const agent0Id = await registry.walletToAgentId(deployer.address);
  console.log("7) Agent #0 Registered!   agentId:", agent0Id);
  console.log("   ML-DSA-65 pqPubKeyHash:", pqId.pqPubKeyHash);

  // 8. Broadcast first live machine-native BeaconOffer event on Base Mainnet!
  const bTx = await router.broadcastBeacon();
  await bTx.wait();
  console.log("8) On-chain BeaconOffer tx:", bTx.hash);

  const balAfter = await ethers.provider.getBalance(deployer.address);
  const spentEth = ethers.formatEther(balBefore - balAfter);
  console.log(`Gas spent: ${spentEth} ETH | Remaining: ${ethers.formatEther(balAfter)} ETH`);

  const manifest = {
    protocol: "aqb/2.2",
    network: network.name,
    chainId: Number(net.chainId),
    deployedAt: new Date().toISOString(),
    deployer: deployer.address,
    treasury: deployer.address,
    gasSpentEth: spentEth,
    contracts: {
      SovereignRegistry: registryAddr,
      AgentExecutionRouter: routerAddr,
      UniswapV3Adapter: uniAdapterAddr,
      SignalEscrow: escrowAddr,
      TEEVerifier: verifierAddr,
      PriceOracle: oracleAddr,
      USDC: BASE_MAINNET_USDC,
      UniswapV3SwapRouter02: BASE_MAINNET_SWAP_ROUTER_02,
    },
    agent0: {
      agentId: agent0Id,
      wallet: deployer.address,
      codeHash,
      pqPubKeyHash: pqId.pqPubKeyHash,
      pqAlg: "NIST-FIPS-204:ML-DSA-65",
    },
    beaconTxHash: bTx.hash,
  };

  const outPath = path.join(__dirname, `../deployments.${network.name}.json`);
  fs.writeFileSync(outPath, JSON.stringify(manifest, null, 2));
  console.log("Saved manifest:", outPath);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
