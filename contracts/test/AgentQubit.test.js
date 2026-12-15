const { expect } = require("chai");
const { ethers } = require("hardhat");

describe("AgentQubit v2.1 Core Protocol", function () {
  let owner, treasury, agent0, agent1, keeper, human;
  let usdc, weth, taxToken;
  let verifier, oracle, dex, registry, router, escrow;

  const CODE_HASH_V1 = ethers.keccak256(ethers.toUtf8Bytes("aqb-agent-zero-tdx-v2.1"));
  const BAD_CODE_HASH = ethers.keccak256(ethers.toUtf8Bytes("tampered-human-code"));
  const PQ_PUBKEY_0 = ethers.toUtf8Bytes("ml-dsa-65-pubkey-agent0-sample-bytes");
  const PQ_HASH_0 = ethers.keccak256(PQ_PUBKEY_0);
  const PQ_PUBKEY_1 = ethers.toUtf8Bytes("ml-dsa-65-pubkey-agent1-sample-bytes");
  const PQ_HASH_1 = ethers.keccak256(PQ_PUBKEY_1);
  const PQ_HASH_ROTATED = ethers.keccak256(ethers.toUtf8Bytes("ml-dsa-65-pubkey-agent0-rotated"));

  function encodeQuote(valid, codeHash, wallet) {
    return ethers.AbiCoder.defaultAbiCoder().encode(
      ["bool", "bytes32", "address"],
      [valid, codeHash, wallet]
    );
  }

  async function expectCustomError(txPromise, contract, expectedName) {
    try {
      await txPromise;
      expect.fail(`Expected custom error ${expectedName}, but transaction succeeded`);
    } catch (err) {
      const data = err?.data || err?.error?.data || err?.info?.error?.data;
      if (data && typeof data === "string" && data.startsWith("0x")) {
        const parsed = contract.interface.parseError(data);
        expect(parsed?.name).to.equal(expectedName);
      } else {
        expect(String(err.message)).to.include(expectedName);
      }
    }
  }

  beforeEach(async function () {
    [owner, treasury, agent0, agent1, keeper, human] = await ethers.getSigners();

    const MockERC20 = await ethers.getContractFactory("MockERC20");
    usdc = await MockERC20.deploy("USD Coin", "USDC", 6);
    weth = await MockERC20.deploy("Wrapped Ether", "WETH", 18);
    taxToken = await MockERC20.deploy("Scam Tax Token", "SCAM", 18);
    await taxToken.setHiddenTaxBps(2500); // 25% hidden honeypot tax

    const MockTEEVerifier = await ethers.getContractFactory("MockTEEVerifier");
    verifier = await MockTEEVerifier.deploy();

    const MockPriceOracle = await ethers.getContractFactory("MockPriceOracle");
    oracle = await MockPriceOracle.deploy();

    const MockDexAdapter = await ethers.getContractFactory("MockDexAdapter");
    dex = await MockDexAdapter.deploy();

    const SovereignRegistry = await ethers.getContractFactory("SovereignRegistry");
    registry = await SovereignRegistry.deploy(await verifier.getAddress());

    const AgentExecutionRouter = await ethers.getContractFactory("AgentExecutionRouter");
    router = await AgentExecutionRouter.deploy(
      treasury.address,
      await registry.getAddress(),
      await oracle.getAddress()
    );

    const SignalEscrow = await ethers.getContractFactory("SignalEscrow");
    escrow = await SignalEscrow.deploy(
      await usdc.getAddress(),
      await oracle.getAddress(),
      await registry.getAddress(),
      treasury.address
    );

    // Wire protocol permissions
    await registry.setApprovedCodeHash(CODE_HASH_V1, true);
    await registry.setReporter(await router.getAddress(), true);
    await registry.setReporter(await escrow.getAddress(), true);
    await router.setAllowedDex(await dex.getAddress(), true);

    // Seed liquidity on MockDEX (1 WETH = 3000 USDC -> 1e6 USDC = 0.000333... WETH)
    // For clean unit math: 1:1 scaled rates for USDC (1e6) <-> WETH (1e6 units for clarity)
    await dex.setRate(await usdc.getAddress(), await weth.getAddress(), ethers.parseEther("1"));
    await dex.setRate(await weth.getAddress(), await usdc.getAddress(), ethers.parseEther("1"));
    await dex.setRate(await usdc.getAddress(), await taxToken.getAddress(), ethers.parseEther("1"));

    await usdc.mint(await dex.getAddress(), 1_000_000_000_000n);
    await weth.mint(await dex.getAddress(), 1_000_000_000_000n);
    await taxToken.mint(await dex.getAddress(), 1_000_000_000_000n);

    await usdc.mint(agent0.address, 10_000_000_000n); // 10,000 USDC
    await weth.mint(agent1.address, 10_000_000_000n);
    await usdc.mint(agent1.address, 10_000_000_000n);

    // Initial oracle price: 1 WETH = 3000 USD (1e18 scale)
    await oracle.setPrice(await weth.getAddress(), await usdc.getAddress(), ethers.parseEther("3000"));
    await oracle.setPrice(await usdc.getAddress(), await weth.getAddress(), ethers.parseEther("1"));
  });

  describe("1. SovereignRegistry (TEE Attestation + PQ ML-DSA-65 Hash + ERC-8004 + Darwinian Lineage)", function () {
    it("registers TEE-attested Agent #0 with PQ commitment, rotates key, and spawns Gen-1 child", async function () {
      const q0 = encodeQuote(true, CODE_HASH_V1, agent0.address);
      const tx0 = await registry.registerSovereignAgent(
        ethers.ZeroHash,
        PQ_HASH_0,
        "https://aqb.ai/.well-known/agent-card.json",
        q0
      );
      await tx0.wait();

      const id0 = await registry.walletToAgentId(agent0.address);
      expect(await registry.isSovereignActive(agent0.address)).to.equal(true);
      expect((await registry.agents(id0)).generation).to.equal(0n);
      expect((await registry.agents(id0)).pqPubKeyHash).to.equal(PQ_HASH_0);
      expect(await registry.verifyPqKeyCommitment(agent0.address, PQ_PUBKEY_0)).to.equal(true);
      expect(await registry.verifyPqKeyCommitment(agent0.address, PQ_PUBKEY_1)).to.equal(false);

      // Rotate PQ key from agent0 wallet
      await registry.connect(agent0).rotatePqKey(PQ_HASH_ROTATED);
      expect((await registry.agents(id0)).pqPubKeyHash).to.equal(PQ_HASH_ROTATED);

      // Spawn child Agent #1 linked to Agent #0
      const q1 = encodeQuote(true, CODE_HASH_V1, agent1.address);
      await registry.registerSovereignAgent(id0, PQ_HASH_1, "https://aqb.ai/agents/1.json", q1);
      const id1 = await registry.walletToAgentId(agent1.address);
      expect((await registry.agents(id1)).generation).to.equal(1n);
      expect((await registry.agents(id1)).parentAgentId).to.equal(id0);
      expect(await registry.totalAgents()).to.equal(2n);
    });

    it("rejects zero PQ key hash, tampered code hash, or invalid attestation quote", async function () {
      const q0 = encodeQuote(true, CODE_HASH_V1, human.address);
      await expectCustomError(
        registry.registerSovereignAgent(ethers.ZeroHash, ethers.ZeroHash, "", q0),
        registry,
        "InvalidPqKeyHash"
      );

      const badCodeQuote = encodeQuote(true, BAD_CODE_HASH, human.address);
      await expectCustomError(
        registry.registerSovereignAgent(ethers.ZeroHash, PQ_HASH_0, "", badCodeQuote),
        registry,
        "UnapprovedCodeHash"
      );

      const invalidQuote = encodeQuote(false, CODE_HASH_V1, human.address);
      await expectCustomError(
        registry.registerSovereignAgent(ethers.ZeroHash, PQ_HASH_0, "", invalidQuote),
        registry,
        "InvalidAttestation"
      );
    });

    it("tracks Pay-to-Live heartbeat and self-death declaration", async function () {
      await registry.registerSovereignAgent(ethers.ZeroHash, PQ_HASH_0, "", encodeQuote(true, CODE_HASH_V1, agent0.address));
      await registry.connect(agent0).heartbeat(86400 * 30);
      await registry.connect(agent0).declareDeath("RUNWAY_DEPLETED");
      expect(await registry.isSovereignActive(agent0.address)).to.equal(false);
    });
  });

  describe("2. AgentExecutionRouter (5 bps Fee + Risk Guard + CoW + Self-Funding Keeper)", function () {
    beforeEach(async function () {
      await registry.registerSovereignAgent(ethers.ZeroHash, PQ_HASH_0, "", encodeQuote(true, CODE_HASH_V1, agent0.address));
      await registry.registerSovereignAgent(ethers.ZeroHash, PQ_HASH_1, "", encodeQuote(true, CODE_HASH_V1, agent1.address));
    });

    it("executes safe swap, takes 5 bps fee, and blocks hidden-tax honeypot tokens", async function () {
      const amountIn = 1_000_000_000n; // 1,000 USDC
      const expectedFee = 500_000n;    // 0.05% = 0.50 USDC
      const expectedOut = amountIn - expectedFee;

      await usdc.connect(agent0).approve(await router.getAddress(), amountIn * 2n);
      await router.connect(agent0).executeSafeSwap(
        await dex.getAddress(),
        await usdc.getAddress(),
        await weth.getAddress(),
        amountIn,
        expectedOut
      );

      expect(await usdc.balanceOf(treasury.address)).to.equal(expectedFee);
      expect(await weth.balanceOf(agent0.address)).to.equal(expectedOut);

      // Hidden 25% tax honeypot token must revert on actual received balance check
      await expectCustomError(
        router.connect(agent0).executeSafeSwap(
          await dex.getAddress(),
          await usdc.getAddress(),
          await taxToken.getAddress(),
          amountIn,
          expectedOut
        ),
        router,
        "SlippageExceeded"
      );
    });

    it("enforces max trade size and daily drawdown circuit breaker", async function () {
      await router.connect(agent0).setRiskPolicy(500_000_000n, 100_000_000n); // max $500/trade, $100 daily loss
      await usdc.connect(agent0).approve(await router.getAddress(), 2_000_000_000n);

      await expectCustomError(
        router.connect(agent0).executeSafeSwap(
          await dex.getAddress(),
          await usdc.getAddress(),
          await weth.getAddress(),
          600_000_000n,
          500_000_000n
        ),
        router,
        "RiskLimitExceeded"
      );

      // Trigger daily drawdown circuit breaker
      await router.connect(agent0).recordRealizedLoss(100_000_000n);
      await expectCustomError(
        router.connect(agent0).executeSafeSwap(
          await dex.getAddress(),
          await usdc.getAddress(),
          await weth.getAddress(),
          100_000_000n,
          90_000_000n
        ),
        router,
        "DailyDrawdownTriggered"
      );
    });

    it("matches opposite CoW intents directly (0 DEX fee, 2 bps protocol, 1 bps keeper)", async function () {
      const amt = 1_000_000_000n; // 1,000 units
      await usdc.connect(agent0).approve(await router.getAddress(), amt);
      await weth.connect(agent1).approve(await router.getAddress(), amt);

      await router.connect(agent0).submitCoWIntent(await usdc.getAddress(), await weth.getAddress(), amt, 995_000_000n, 300);
      await router.connect(agent1).submitCoWIntent(await weth.getAddress(), await usdc.getAddress(), amt, 995_000_000n, 300);

      await router.connect(keeper).matchCoWIntents(1, 2);

      // Protocol gets 2 bps (200k), keeper gets 1 bps (100k), agents get 99.97% (zero MEV & zero DEX fee)
      expect(await usdc.balanceOf(treasury.address)).to.equal(200_000n);
      expect(await usdc.balanceOf(keeper.address)).to.equal(100_000n);
      expect(await weth.balanceOf(agent0.address)).to.equal(999_700_000n);
    });

    it("executes self-funding Stop-Loss order and pays external keeper bounty", async function () {
      const amt = 1_000_000_000n;
      await weth.connect(agent1).approve(await router.getAddress(), amt);

      // Trigger stop-loss if WETH/USDC drops <= 2850, pay keeper 10 bps (0.1%)
      await router.connect(agent1).createStopOrder(
        await dex.getAddress(),
        await weth.getAddress(),
        await usdc.getAddress(),
        amt,
        990_000_000n,
        ethers.parseEther("2850"),
        true,
        10
      );

      // Should revert while price is 3000
      await expectCustomError(
        router.connect(keeper).executeStopOrder(1),
        router,
        "OrderNotTriggerable"
      );

      // Price drops to 2800 -> Keeper executes and earns bounty automatically
      await oracle.setPrice(await weth.getAddress(), await usdc.getAddress(), ethers.parseEther("2800"));
      await router.connect(keeper).executeStopOrder(1);

      expect((await usdc.balanceOf(keeper.address)) > 0n).to.equal(true);
      expect(await router.activeStopOrders()).to.equal(0n);
    });
  });

  describe("3. SignalEscrow (Win-Only USDC Settlement + 2% Protocol Fee)", function () {
    it("pays seller 98% & treasury 2% ONLY when target price is hit", async function () {
      const sigPrice = 1_000_000n; // $1.00 USDC
      const payloadHash = ethers.keccak256(ethers.toUtf8Bytes('{"pair":"ETH/USDC","dir":"LONG","tp_bps":150}'));

      await escrow.connect(agent0).publishSignal(
        await weth.getAddress(),
        await usdc.getAddress(),
        150, // +1.5% target (3000 -> 3045)
        true,
        sigPrice,
        3600,
        payloadHash
      );

      await usdc.connect(agent1).approve(await escrow.getAddress(), sigPrice);
      await escrow.connect(agent1).buySignal(1);

      // Price moves +2% to 3060 -> Signal wins
      await oracle.setPrice(await weth.getAddress(), await usdc.getAddress(), ethers.parseEther("3060"));
      await escrow.settleSignal(1);

      const sellerBefore = await usdc.balanceOf(agent0.address);
      await escrow.claim(1);

      expect(await usdc.balanceOf(agent0.address) - sellerBefore).to.equal(980_000n); // $0.98
      expect(await usdc.balanceOf(treasury.address)).to.equal(20_000n);              // $0.02 (2%)
    });

    it("refunds buyer 100% automatically if signal misses target at expiry", async function () {
      const sigPrice = 2_000_000n; // $2.00 USDC
      await escrow.connect(agent0).publishSignal(
        await weth.getAddress(),
        await usdc.getAddress(),
        150,
        true,
        sigPrice,
        300,
        ethers.ZeroHash
      );

      const buyerBefore = await usdc.balanceOf(agent1.address);
      await usdc.connect(agent1).approve(await escrow.getAddress(), sigPrice);
      await escrow.connect(agent1).buySignal(1);

      // Advance time past expiry with flat price
      await ethers.provider.send("evm_increaseTime", [301]);
      await ethers.provider.send("evm_mine", []);

      await escrow.settleSignal(1);
      await escrow.claim(1);

      expect(await usdc.balanceOf(agent1.address)).to.equal(buyerBefore); // 100% refunded
      expect(await usdc.balanceOf(treasury.address)).to.equal(0n);        // 0% fee on losing signal
    });
  });
});
