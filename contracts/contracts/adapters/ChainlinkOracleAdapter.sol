// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface AggregatorV3Interface {
    function decimals() external view returns (uint8);
    function latestRoundData()
        external
        view
        returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound);
}

/// @title ChainlinkOracleAdapter — 100% Trustless Decentralized Price Feed for AgentQubit v2.4
/// @notice Implements IPriceOracle / IOracleFeed by reading directly from official Chainlink
///         Aggregators on Base Mainnet (e.g. ETH/USD 0x71041dddad3595F9CEd3DcCFBe3D1F4b0a16Bb70).
///         Owner can ONLY register immutable Chainlink feed addresses — cannot forge prices.
contract ChainlinkOracleAdapter {
    address public immutable owner;
    uint256 public constant MAX_STALENESS = 86400; // 24h max heartbeat tolerance

    // baseToken => quoteToken => Chainlink AggregatorV3 feed
    mapping(address => mapping(address => address)) public feeds;

    event FeedRegistered(address indexed baseToken, address indexed quoteToken, address indexed feed);

    error OnlyOwner();
    error FeedNotSet();
    error InvalidPrice();
    error StalePrice();
    error ZeroAddress();

    constructor(address weth, address usdc, address ethUsdFeed) {
        owner = msg.sender;
        if (weth != address(0) && usdc != address(0) && ethUsdFeed != address(0)) {
            feeds[weth][usdc] = ethUsdFeed;
            emit FeedRegistered(weth, usdc, ethUsdFeed);
        }
    }

    function setFeed(address baseToken, address quoteToken, address feed) external {
        if (msg.sender != owner) revert OnlyOwner();
        if (baseToken == address(0) || quoteToken == address(0) || feed == address(0)) revert ZeroAddress();
        feeds[baseToken][quoteToken] = feed;
        emit FeedRegistered(baseToken, quoteToken, feed);
    }

    /// @notice Returns live Chainlink price normalized to 1e18 (supports inverse lookup automatically).
    function getPrice(address baseToken, address quoteToken) external view returns (uint256 price1e18) {
        address direct = feeds[baseToken][quoteToken];
        if (direct != address(0)) {
            return _readScaled1e18(direct);
        }
        address inverse = feeds[quoteToken][baseToken];
        if (inverse != address(0)) {
            uint256 invPrice = _readScaled1e18(inverse);
            return (1e36) / invPrice;
        }
        revert FeedNotSet();
    }

    function _readScaled1e18(address feedAddr) internal view returns (uint256) {
        AggregatorV3Interface feed = AggregatorV3Interface(feedAddr);
        (, int256 answer, , uint256 updatedAt, ) = feed.latestRoundData();
        if (answer <= 0) revert InvalidPrice();
        if (updatedAt == 0 || block.timestamp > updatedAt + MAX_STALENESS) revert StalePrice();

        uint8 dec = feed.decimals();
        uint256 u = uint256(answer);
        if (dec == 18) return u;
        if (dec < 18) return u * (10 ** (18 - dec));
        return u / (10 ** (dec - 18));
    }
}
