// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface IERC20Token {
    function transfer(address to, uint256 value) external returns (bool);
    function transferFrom(address from, address to, uint256 value) external returns (bool);
}

interface IOracleFeed {
    function getPrice(address baseToken, address quoteToken) external view returns (uint256 price1e18);
}

interface IRegistryReputation {
    function recordSignalOutcome(address agentWallet, bool won) external;
}

/// @title SignalEscrow — Performance-Linked Agent-to-Agent Alpha Marketplace
/// @notice Seller agents list verifiable trading signals priced in USDC.
///         Buyer agents escrow USDC. Seller is ONLY paid (98%, 2% protocol fee) if
///         the on-chain oracle confirms the target direction & move before expiry.
///         Otherwise buyer gets 100% automatic refund.
contract SignalEscrow {
    uint16 public constant PROTOCOL_FEE_BPS = 200; // 2% on WINNING signals only

    IERC20Token public immutable usdc;
    IOracleFeed public immutable oracle;
    IRegistryReputation public immutable registry;
    address public immutable treasury;

    uint256 private locked = 1;

    struct Signal {
        address seller;
        address baseToken;
        address quoteToken;
        uint256 refPrice1e18;
        uint16 targetMoveBps;   // e.g. 150 = +1.5% move required
        bool isLong;            // true = price must rise >= target, false = price must fall >= target
        uint256 priceUsdc;      // Escrow fee paid on win only
        uint64 expiry;
        bytes32 payloadHash;    // Hash of compact machine-native signal payload
        bool settled;
        bool won;
    }

    struct Purchase {
        address buyer;
        uint256 signalId;
        bool claimed;
    }

    uint256 public nextSignalId = 1;
    uint256 public nextPurchaseId = 1;

    mapping(uint256 => Signal) public signals;
    mapping(uint256 => Purchase) public purchases;
    mapping(uint256 => uint256) public signalEscrowTotal;

    event SignalPublished(
        uint256 indexed signalId,
        address indexed seller,
        address baseToken,
        bool isLong,
        uint16 targetMoveBps,
        uint256 priceUsdc,
        uint64 expiry,
        bytes32 payloadHash
    );
    event SignalPurchased(uint256 indexed purchaseId, uint256 indexed signalId, address indexed buyer, uint256 amountUsdc);
    event SignalSettled(uint256 indexed signalId, bool won, uint256 finalPrice1e18);
    event PurchaseClaimed(uint256 indexed purchaseId, address indexed recipient, uint256 payout, uint256 protocolFee);

    error Reentrancy();
    error InvalidSignal();
    error SignalExpired();
    error SignalNotReadyToSettle();
    error AlreadySettled();
    error AlreadyClaimed();
    error TransferFailed();

    modifier nonReentrant() {
        if (locked != 1) revert Reentrancy();
        locked = 2;
        _;
        locked = 1;
    }

    constructor(address _usdc, address _oracle, address _registry, address _treasury) {
        usdc = IERC20Token(_usdc);
        oracle = IOracleFeed(_oracle);
        registry = IRegistryReputation(_registry);
        treasury = _treasury;
    }

    function publishSignal(
        address baseToken,
        address quoteToken,
        uint16 targetMoveBps,
        bool isLong,
        uint256 priceUsdc,
        uint64 durationSeconds,
        bytes32 payloadHash
    ) external returns (uint256 signalId) {
        if (targetMoveBps == 0 || priceUsdc == 0 || durationSeconds < 60) revert InvalidSignal();

        uint256 refPrice = oracle.getPrice(baseToken, quoteToken);
        require(refPrice > 0, "NO_ORACLE_PRICE");

        signalId = nextSignalId++;
        uint64 expiry = uint64(block.timestamp) + durationSeconds;

        signals[signalId] = Signal({
            seller: msg.sender,
            baseToken: baseToken,
            quoteToken: quoteToken,
            refPrice1e18: refPrice,
            targetMoveBps: targetMoveBps,
            isLong: isLong,
            priceUsdc: priceUsdc,
            expiry: expiry,
            payloadHash: payloadHash,
            settled: false,
            won: false
        });

        emit SignalPublished(signalId, msg.sender, baseToken, isLong, targetMoveBps, priceUsdc, expiry, payloadHash);
    }

    function buySignal(uint256 signalId) external nonReentrant returns (uint256 purchaseId) {
        Signal storage s = signals[signalId];
        if (s.seller == address(0) || s.settled) revert InvalidSignal();
        if (block.timestamp >= s.expiry) revert SignalExpired();

        if (!usdc.transferFrom(msg.sender, address(this), s.priceUsdc)) revert TransferFailed();

        purchaseId = nextPurchaseId++;
        purchases[purchaseId] = Purchase({
            buyer: msg.sender,
            signalId: signalId,
            claimed: false
        });
        signalEscrowTotal[signalId] += s.priceUsdc;

        emit SignalPurchased(purchaseId, signalId, msg.sender, s.priceUsdc);
    }

    /// @notice Anyone can settle early if target price is already hit, or after expiry to finalize loss.
    function settleSignal(uint256 signalId) external returns (bool won) {
        Signal storage s = signals[signalId];
        if (s.seller == address(0)) revert InvalidSignal();
        if (s.settled) revert AlreadySettled();

        uint256 curPrice = oracle.getPrice(s.baseToken, s.quoteToken);
        bool targetHit;
        if (s.isLong) {
            uint256 targetPrice = (s.refPrice1e18 * (10000 + s.targetMoveBps)) / 10000;
            targetHit = curPrice >= targetPrice;
        } else {
            uint256 targetPrice = (s.refPrice1e18 * (10000 - s.targetMoveBps)) / 10000;
            targetHit = curPrice <= targetPrice;
        }

        if (!targetHit && block.timestamp < s.expiry) {
            revert SignalNotReadyToSettle();
        }

        s.settled = true;
        s.won = targetHit;
        won = targetHit;

        if (address(registry) != address(0)) {
            registry.recordSignalOutcome(s.seller, targetHit);
        }

        emit SignalSettled(signalId, targetHit, curPrice);
    }

    /// @notice Releases escrowed USDC to seller (minus 2% fee) if won, or 100% refund to buyer if lost.
    function claim(uint256 purchaseId) external nonReentrant {
        Purchase storage p = purchases[purchaseId];
        if (p.buyer == address(0)) revert InvalidSignal();
        if (p.claimed) revert AlreadyClaimed();

        Signal storage s = signals[p.signalId];
        if (!s.settled) revert SignalNotReadyToSettle();

        p.claimed = true;

        if (s.won) {
            uint256 fee = (s.priceUsdc * PROTOCOL_FEE_BPS) / 10000;
            uint256 payout = s.priceUsdc - fee;
            if (fee > 0 && !usdc.transfer(treasury, fee)) revert TransferFailed();
            if (!usdc.transfer(s.seller, payout)) revert TransferFailed();
            emit PurchaseClaimed(purchaseId, s.seller, payout, fee);
        } else {
            if (!usdc.transfer(p.buyer, s.priceUsdc)) revert TransferFailed();
            emit PurchaseClaimed(purchaseId, p.buyer, s.priceUsdc, 0);
        }
    }
}
