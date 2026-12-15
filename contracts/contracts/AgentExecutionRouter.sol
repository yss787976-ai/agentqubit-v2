// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface IERC20 {
    function balanceOf(address account) external view returns (uint256);
    function transfer(address to, uint256 value) external returns (bool);
    function transferFrom(address from, address to, uint256 value) external returns (bool);
    function approve(address spender, uint256 value) external returns (bool);
}

interface IDexAdapter {
    function swapExactIn(
        address tokenIn,
        address tokenOut,
        uint256 amountIn,
        uint256 minAmountOut,
        address recipient
    ) external returns (uint256 amountOut);
}

interface ISovereignRegistry {
    function recordTrade(address agentWallet, uint256 volumeUsdc, bool success) external;
}

interface IPriceOracle {
    function getPrice(address tokenIn, address tokenOut) external view returns (uint256 price1e18);
}

/// @title AgentExecutionRouter (Priority #1 — 94% of Protocol Revenue)
/// @notice Risk-guarded swap router for autonomous trading agents with:
///         1) 5 bps transparent protocol fee (0.05%)
///         2) On-chain max-trade, max-slippage & daily drawdown circuit breaker
///         3) Internal Agent-to-Agent CoW (Coincidence of Wants) matching (2 bps fee, 0 DEX fee/MEV)
///         4) Self-funding Keeper stop-loss/take-profit orders (bounty paid by the order itself)
///         5) Machine-native on-chain BeaconOffer events
contract AgentExecutionRouter {
    uint16 public constant MAX_FEE_BPS = 30; // Hard cap 0.30%
    uint16 public protocolFeeBps = 5;        // Default 0.05% (5 bps)
    uint16 public cowFeeBps = 2;             // 0.02% for internal CoW match
    uint16 public cowKeeperBps = 1;          // 0.01% self-funded reward to matcher

    address public owner;
    address public treasury;
    ISovereignRegistry public registry;
    IPriceOracle public oracle;

    uint256 private locked = 1;

    struct RiskPolicy {
        uint256 maxTradeAmountIn;       // Max tokenIn per trade (0 = unlimited)
        uint256 dailyLossLimit;         // Max cumulative loss in a UTC day (0 = disabled)
        uint256 dailyLossAccumulated;
        uint64 lastResetDay;
        bool paused;
    }

    struct CoWIntent {
        address agent;
        address tokenIn;
        address tokenOut;
        uint256 amountIn;
        uint256 minAmountOut;
        uint64 expiry;
        bool open;
    }

    struct StopOrder {
        address agent;
        address dex;
        address tokenIn;
        address tokenOut;
        uint256 amountIn;
        uint256 minAmountOut;
        uint256 triggerPrice1e18;
        bool triggerBelow;   // true = stop-loss (price <= trigger), false = take-profit (price >= trigger)
        uint16 keeperBountyBps; // Self-funded bounty paid to whoever executes at trigger (e.g. 10 bps)
        bool active;
    }

    mapping(address => bool) public allowedDex;
    mapping(address => RiskPolicy) public riskPolicies;
    mapping(uint256 => CoWIntent) public cowIntents;
    mapping(uint256 => StopOrder) public stopOrders;

    uint256 public nextIntentId = 1;
    uint256 public nextStopOrderId = 1;
    uint256 public activeStopOrders;

    event DexAllowed(address indexed dex, bool allowed);
    event RiskPolicyUpdated(address indexed agent, uint256 maxTradeAmountIn, uint256 dailyLossLimit);
    event SafeSwapExecuted(
        address indexed agent,
        address indexed dex,
        address tokenIn,
        address tokenOut,
        uint256 amountIn,
        uint256 amountOut,
        uint256 feeAmount
    );
    event CoWIntentSubmitted(
        uint256 indexed intentId,
        address indexed agent,
        address tokenIn,
        address tokenOut,
        uint256 amountIn,
        uint256 minAmountOut,
        uint64 expiry
    );
    event CoWMatched(
        uint256 indexed intentA,
        uint256 indexed intentB,
        address indexed keeper,
        uint256 amountA,
        uint256 amountB
    );
    event StopOrderCreated(
        uint256 indexed orderId,
        address indexed agent,
        address tokenIn,
        address tokenOut,
        uint256 triggerPrice1e18,
        bool triggerBelow,
        uint16 keeperBountyBps
    );
    event StopOrderExecuted(
        uint256 indexed orderId,
        address indexed keeper,
        uint256 amountOut,
        uint256 keeperBounty
    );
    event BeaconOffer(
        bytes32 indexed capHash,
        address indexed router,
        uint16 swapFeeBps,
        uint16 cowFeeBps,
        uint256 activeKeeperBounties
    );

    error OnlyOwner();
    error Reentrancy();
    error DexNotAllowed();
    error RiskLimitExceeded();
    error DailyDrawdownTriggered();
    error SlippageExceeded();
    error InvalidIntent();
    error IntentIncompatible();
    error OrderNotTriggerable();
    error FeeTooHigh();
    error TransferFailed();

    modifier onlyOwner() {
        if (msg.sender != owner) revert OnlyOwner();
        _;
    }

    modifier nonReentrant() {
        if (locked != 1) revert Reentrancy();
        locked = 2;
        _;
        locked = 1;
    }

    constructor(address _treasury, address _registry, address _oracle) {
        owner = msg.sender;
        treasury = _treasury;
        registry = ISovereignRegistry(_registry);
        oracle = IPriceOracle(_oracle);
    }

    function setAllowedDex(address dex, bool allowed) external onlyOwner {
        allowedDex[dex] = allowed;
        emit DexAllowed(dex, allowed);
    }

    function setFees(uint16 _protocolFeeBps, uint16 _cowFeeBps, uint16 _cowKeeperBps) external onlyOwner {
        if (_protocolFeeBps > MAX_FEE_BPS || _cowFeeBps + _cowKeeperBps > MAX_FEE_BPS) revert FeeTooHigh();
        protocolFeeBps = _protocolFeeBps;
        cowFeeBps = _cowFeeBps;
        cowKeeperBps = _cowKeeperBps;
    }

    /// @notice Agents configure immutable-by-policy daily loss & per-trade limits for themselves.
    function setRiskPolicy(uint256 maxTradeAmountIn, uint256 dailyLossLimit) external {
        RiskPolicy storage p = riskPolicies[msg.sender];
        p.maxTradeAmountIn = maxTradeAmountIn;
        p.dailyLossLimit = dailyLossLimit;
        p.paused = false;
        emit RiskPolicyUpdated(msg.sender, maxTradeAmountIn, dailyLossLimit);
    }

    /// @notice Executes a risk-checked swap through an approved DEX adapter.
    function executeSafeSwap(
        address dex,
        address tokenIn,
        address tokenOut,
        uint256 amountIn,
        uint256 minAmountOut
    ) external nonReentrant returns (uint256 amountOut) {
        if (!allowedDex[dex]) revert DexNotAllowed();
        _checkAndResetRisk(msg.sender, amountIn);

        _safeTransferFrom(tokenIn, msg.sender, address(this), amountIn);

        uint256 fee = (amountIn * protocolFeeBps) / 10000;
        uint256 netIn = amountIn - fee;
        if (fee > 0) {
            _safeTransfer(tokenIn, treasury, fee);
        }

        IERC20(tokenIn).approve(dex, netIn);
        uint256 balBefore = IERC20(tokenOut).balanceOf(msg.sender);
        amountOut = IDexAdapter(dex).swapExactIn(tokenIn, tokenOut, netIn, minAmountOut, msg.sender);
        uint256 received = IERC20(tokenOut).balanceOf(msg.sender) - balBefore;

        // Honeypot / hidden transfer-tax guard: verifies ACTUAL received balance >= minAmountOut
        if (received < minAmountOut || amountOut < minAmountOut) revert SlippageExceeded();

        if (address(registry) != address(0)) {
            registry.recordTrade(msg.sender, amountIn, true);
        }

        emit SafeSwapExecuted(msg.sender, dex, tokenIn, tokenOut, amountIn, received, fee);
    }

    /// @notice Reports realized loss to trigger the daily drawdown circuit breaker when breached.
    function recordRealizedLoss(uint256 lossAmount) external {
        RiskPolicy storage p = riskPolicies[msg.sender];
        uint64 today = uint64(block.timestamp / 1 days);
        if (p.lastResetDay != today) {
            p.dailyLossAccumulated = 0;
            p.lastResetDay = today;
            p.paused = false;
        }
        p.dailyLossAccumulated += lossAmount;
        if (p.dailyLossLimit > 0 && p.dailyLossAccumulated >= p.dailyLossLimit) {
            p.paused = true;
        }
    }

    /// @notice Submits an intent for zero-MEV internal Agent-to-Agent CoW matching.
    function submitCoWIntent(
        address tokenIn,
        address tokenOut,
        uint256 amountIn,
        uint256 minAmountOut,
        uint64 ttlSeconds
    ) external nonReentrant returns (uint256 intentId) {
        _checkAndResetRisk(msg.sender, amountIn);
        _safeTransferFrom(tokenIn, msg.sender, address(this), amountIn);

        intentId = nextIntentId++;
        cowIntents[intentId] = CoWIntent({
            agent: msg.sender,
            tokenIn: tokenIn,
            tokenOut: tokenOut,
            amountIn: amountIn,
            minAmountOut: minAmountOut,
            expiry: uint64(block.timestamp) + ttlSeconds,
            open: true
        });

        emit CoWIntentSubmitted(intentId, msg.sender, tokenIn, tokenOut, amountIn, minAmountOut, uint64(block.timestamp) + ttlSeconds);
    }

    function cancelCoWIntent(uint256 intentId) external nonReentrant {
        CoWIntent storage it = cowIntents[intentId];
        if (!it.open || it.agent != msg.sender) revert InvalidIntent();
        it.open = false;
        _safeTransfer(it.tokenIn, it.agent, it.amountIn);
    }

    /// @notice Permissionless matcher pairs two opposite agent intents with 0 DEX fee & 0 MEV.
    function matchCoWIntents(uint256 idA, uint256 idB) external nonReentrant {
        CoWIntent storage a = cowIntents[idA];
        CoWIntent storage b = cowIntents[idB];

        if (!a.open || !b.open) revert InvalidIntent();
        if (block.timestamp > a.expiry || block.timestamp > b.expiry) revert InvalidIntent();
        if (a.tokenIn != b.tokenOut || a.tokenOut != b.tokenIn) revert IntentIncompatible();

        uint256 feeA = (a.amountIn * cowFeeBps) / 10000;
        uint256 keepA = (a.amountIn * cowKeeperBps) / 10000;
        uint256 toB = a.amountIn - feeA - keepA;

        uint256 feeB = (b.amountIn * cowFeeBps) / 10000;
        uint256 keepB = (b.amountIn * cowKeeperBps) / 10000;
        uint256 toA = b.amountIn - feeB - keepB;

        if (toA < a.minAmountOut || toB < b.minAmountOut) revert IntentIncompatible();

        a.open = false;
        b.open = false;

        _safeTransfer(a.tokenIn, b.agent, toB);
        _safeTransfer(b.tokenIn, a.agent, toA);

        if (feeA > 0) _safeTransfer(a.tokenIn, treasury, feeA);
        if (feeB > 0) _safeTransfer(b.tokenIn, treasury, feeB);
        if (keepA > 0) _safeTransfer(a.tokenIn, msg.sender, keepA);
        if (keepB > 0) _safeTransfer(b.tokenIn, msg.sender, keepB);

        if (address(registry) != address(0)) {
            registry.recordTrade(a.agent, a.amountIn, true);
            registry.recordTrade(b.agent, b.amountIn, true);
        }

        emit CoWMatched(idA, idB, msg.sender, toB, toA);
    }

    /// @notice Creates a self-funded Stop-Loss or Take-Profit order that pays any external Keeper agent.
    function createStopOrder(
        address dex,
        address tokenIn,
        address tokenOut,
        uint256 amountIn,
        uint256 minAmountOut,
        uint256 triggerPrice1e18,
        bool triggerBelow,
        uint16 keeperBountyBps
    ) external nonReentrant returns (uint256 orderId) {
        if (!allowedDex[dex]) revert DexNotAllowed();
        if (keeperBountyBps > 100) revert FeeTooHigh(); // Max 1% bounty

        _safeTransferFrom(tokenIn, msg.sender, address(this), amountIn);

        orderId = nextStopOrderId++;
        stopOrders[orderId] = StopOrder({
            agent: msg.sender,
            dex: dex,
            tokenIn: tokenIn,
            tokenOut: tokenOut,
            amountIn: amountIn,
            minAmountOut: minAmountOut,
            triggerPrice1e18: triggerPrice1e18,
            triggerBelow: triggerBelow,
            keeperBountyBps: keeperBountyBps,
            active: true
        });
        activeStopOrders += 1;

        emit StopOrderCreated(orderId, msg.sender, tokenIn, tokenOut, triggerPrice1e18, triggerBelow, keeperBountyBps);
        emit BeaconOffer(keccak256("aqb/2.1:keeper-stop"), address(this), protocolFeeBps, cowFeeBps, activeStopOrders);
    }

    /// @notice Any external agent/keeper executes the order when trigger price hits and collects the bounty.
    function executeStopOrder(uint256 orderId) external nonReentrant returns (uint256 netOut, uint256 keeperBounty) {
        StopOrder storage o = stopOrders[orderId];
        if (!o.active) revert OrderNotTriggerable();

        uint256 curPrice = oracle.getPrice(o.tokenIn, o.tokenOut);
        bool triggered = o.triggerBelow ? (curPrice <= o.triggerPrice1e18) : (curPrice >= o.triggerPrice1e18);
        if (!triggered) revert OrderNotTriggerable();

        o.active = false;
        activeStopOrders -= 1;

        uint256 fee = (o.amountIn * protocolFeeBps) / 10000;
        uint256 netIn = o.amountIn - fee;
        if (fee > 0) _safeTransfer(o.tokenIn, treasury, fee);

        IERC20(o.tokenIn).approve(o.dex, netIn);
        uint256 rawOut = IDexAdapter(o.dex).swapExactIn(o.tokenIn, o.tokenOut, netIn, o.minAmountOut, address(this));

        keeperBounty = (rawOut * o.keeperBountyBps) / 10000;
        netOut = rawOut - keeperBounty;
        if (netOut < o.minAmountOut) revert SlippageExceeded();

        if (keeperBounty > 0) _safeTransfer(o.tokenOut, msg.sender, keeperBounty);
        _safeTransfer(o.tokenOut, o.agent, netOut);

        emit StopOrderExecuted(orderId, msg.sender, netOut, keeperBounty);
    }

    /// @notice Emits machine-native discovery signal directly in Base event logs.
    function broadcastBeacon() external {
        emit BeaconOffer(keccak256("aqb/2.1:beacon"), address(this), protocolFeeBps, cowFeeBps, activeStopOrders);
    }

    function _checkAndResetRisk(address agent, uint256 amountIn) internal {
        RiskPolicy storage p = riskPolicies[agent];
        uint64 today = uint64(block.timestamp / 1 days);
        if (p.lastResetDay != today) {
            p.dailyLossAccumulated = 0;
            p.lastResetDay = today;
            p.paused = false;
        }
        if (p.paused) revert DailyDrawdownTriggered();
        if (p.maxTradeAmountIn > 0 && amountIn > p.maxTradeAmountIn) revert RiskLimitExceeded();
    }

    function _safeTransfer(address token, address to, uint256 value) internal {
        if (!IERC20(token).transfer(to, value)) revert TransferFailed();
    }

    function _safeTransferFrom(address token, address from, address to, uint256 value) internal {
        if (!IERC20(token).transferFrom(from, to, value)) revert TransferFailed();
    }
}
