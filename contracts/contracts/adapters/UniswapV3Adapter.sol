// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface IERC20Minimal {
    function transferFrom(address from, address to, uint256 value) external returns (bool);
    function approve(address spender, uint256 value) external returns (bool);
    function balanceOf(address account) external view returns (uint256);
}

/// @notice Minimal Uniswap V3 SwapRouter02 interface deployed on Base Mainnet (0x2626664c2603336E57B271c5C0b26F421741e481)
///         and Base Sepolia (0x94cC0AaC535CCDB3C01d6787D6413C739ae12bc4).
interface ISwapRouter02 {
    struct ExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        uint24 fee;
        address recipient;
        uint256 amountIn;
        uint256 amountOutMinimum;
        uint160 sqrtPriceLimitX96;
    }

    function exactInputSingle(ExactInputSingleParams calldata params) external payable returns (uint256 amountOut);
}

/// @title UniswapV3Adapter — Production Base DEX Adapter for AgentExecutionRouter
/// @notice Bridges AgentExecutionRouter.executeSafeSwap directly into Uniswap V3 SwapRouter02 on Base.
contract UniswapV3Adapter {
    ISwapRouter02 public immutable swapRouter;
    uint24 public immutable defaultPoolFee; // e.g. 500 (0.05%) for WETH/USDC on Base

    error ZeroAddress();
    error TransferFailed();

    constructor(address _swapRouter, uint24 _defaultPoolFee) {
        if (_swapRouter == address(0)) revert ZeroAddress();
        swapRouter = ISwapRouter02(_swapRouter);
        defaultPoolFee = _defaultPoolFee == 0 ? 500 : _defaultPoolFee;
    }

    function swapExactIn(
        address tokenIn,
        address tokenOut,
        uint256 amountIn,
        uint256 minAmountOut,
        address recipient
    ) external returns (uint256 amountOut) {
        if (!IERC20Minimal(tokenIn).transferFrom(msg.sender, address(this), amountIn)) revert TransferFailed();
        IERC20Minimal(tokenIn).approve(address(swapRouter), amountIn);

        amountOut = swapRouter.exactInputSingle(
            ISwapRouter02.ExactInputSingleParams({
                tokenIn: tokenIn,
                tokenOut: tokenOut,
                fee: defaultPoolFee,
                recipient: recipient,
                amountIn: amountIn,
                amountOutMinimum: minAmountOut,
                sqrtPriceLimitX96: 0
            })
        );
    }
}
