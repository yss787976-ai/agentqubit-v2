// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice Lightweight mocks for zero-cost local & Base Sepolia testing.
contract MockERC20 {
    string public name;
    string public symbol;
    uint8 public decimals;
    uint256 public totalSupply;

    // Optional hidden transfer tax to test Honeypot / Tax guard in AgentExecutionRouter
    uint16 public hiddenTaxBps;

    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    constructor(string memory _name, string memory _symbol, uint8 _decimals) {
        name = _name;
        symbol = _symbol;
        decimals = _decimals;
    }

    function setHiddenTaxBps(uint16 _bps) external {
        hiddenTaxBps = _bps;
    }

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
        totalSupply += amount;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        return _transfer(msg.sender, to, amount);
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        uint256 allowed = allowance[from][msg.sender];
        require(allowed >= amount, "ALLOWANCE");
        if (allowed != type(uint256).max) {
            allowance[from][msg.sender] = allowed - amount;
        }
        return _transfer(from, to, amount);
    }

    function _transfer(address from, address to, uint256 amount) internal returns (bool) {
        require(balanceOf[from] >= amount, "BALANCE");
        balanceOf[from] -= amount;
        uint256 tax = (amount * hiddenTaxBps) / 10000;
        balanceOf[to] += (amount - tax);
        return true;
    }
}

contract MockTEEVerifier {
    /// @dev Testnet / local verifier: quote encodes (bool valid, bytes32 codeHash, address reportWallet)
    ///      On Base Mainnet this contract is replaced by Automata On-Chain TDX DCAP Verifier / Phala dstack Verifier.
    function verifyAttestation(bytes calldata quote)
        external
        pure
        returns (bool valid, bytes32 codeHash, address reportWallet)
    {
        return abi.decode(quote, (bool, bytes32, address));
    }
}

contract MockPriceOracle {
    mapping(address => mapping(address => uint256)) public prices;

    function setPrice(address baseToken, address quoteToken, uint256 price1e18) external {
        prices[baseToken][quoteToken] = price1e18;
    }

    function getPrice(address baseToken, address quoteToken) external view returns (uint256) {
        return prices[baseToken][quoteToken];
    }
}

contract MockDexAdapter {
    mapping(address => mapping(address => uint256)) public rate1e18;

    function setRate(address tokenIn, address tokenOut, uint256 _rate1e18) external {
        rate1e18[tokenIn][tokenOut] = _rate1e18;
    }

    function swapExactIn(
        address tokenIn,
        address tokenOut,
        uint256 amountIn,
        uint256 minAmountOut,
        address recipient
    ) external returns (uint256 amountOut) {
        require(MockERC20(tokenIn).transferFrom(msg.sender, address(this), amountIn), "IN_FAIL");
        uint256 r = rate1e18[tokenIn][tokenOut];
        require(r > 0, "NO_RATE");
        amountOut = (amountIn * r) / 1e18;
        require(amountOut >= minAmountOut, "DEX_SLIPPAGE");
        require(MockERC20(tokenOut).transfer(recipient, amountOut), "OUT_FAIL");
    }
}
