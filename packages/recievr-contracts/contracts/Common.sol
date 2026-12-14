// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.30;

interface IERC20 {
    function transfer(address to, uint256 value) external returns (bool);
    function transferFrom(address from, address to, uint256 value) external returns (bool);
    function approve(address spender, uint256 value) external returns (bool);
    function balanceOf(address who) external view returns (uint256);
}

/// A Chainlink price feed (answers in USD) or the network's sequencer-uptime feed.
interface IFeed {
    function latestRoundData() external view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound);
    function decimals() external view returns (uint8);
}

/// Uniswap SwapRouter02, exact input through a fixed route.
interface ISwapRouter02 {
    struct ExactInputParams {
        bytes path;
        address recipient;
        uint256 amountIn;
        uint256 amountOutMinimum;
    }

    function exactInput(ExactInputParams calldata params) external payable returns (uint256 amountOut);
}

interface IWETH {
    function deposit() external payable;
}

/// Token calls that also work with tokens that return nothing (USDT).
library SafeToken {
    function _call(address token, bytes memory data, string memory what) private {
        (bool ok, bytes memory ret) = token.call(data);
        require(ok && (ret.length == 0 || abi.decode(ret, (bool))), what);
        require(token.code.length > 0, "not a token");
    }

    function send(address token, address to, uint256 value) internal {
        _call(token, abi.encodeWithSelector(IERC20.transfer.selector, to, value), "transfer failed");
    }

    function pull(address token, address from, address to, uint256 value) internal {
        _call(token, abi.encodeWithSelector(IERC20.transferFrom.selector, from, to, value), "transfer failed");
    }

    function allow(address token, address spender, uint256 value) internal {
        _call(token, abi.encodeWithSelector(IERC20.approve.selector, spender, value), "approve failed");
    }
}

/// Recievr's fee: 0.5%, fixed in the code. Nobody, Recievr included, can raise it.
abstract contract RecievrFee {
    uint256 public constant FEE_BPS = 50;
    /// Who runs this, readable by anyone on the network. A label only: nothing checks it.
    string public constant site = "https://recievr.com";

    /// Same rounding as the server: the fee rounds down, the merchant gets the rest.
    function _split(uint256 gross) internal pure returns (uint256 net, uint256 fee) {
        fee = (gross * FEE_BPS) / 10_000;
        net = gross - fee;
    }

    /// A swap route must start with the token paid and end with the token the merchant receives.
    function _checkPath(bytes calldata path, address tokenIn, address tokenOut) internal pure {
        require(path.length >= 43 && (path.length - 20) % 23 == 0, "bad route");
        require(address(bytes20(path[0:20])) == tokenIn, "route starts elsewhere");
        require(address(bytes20(path[path.length - 20:])) == tokenOut, "route ends elsewhere");
    }
}

abstract contract OneAtATime {
    uint256 private _busy = 1;

    modifier oneAtATime() {
        require(_busy == 1, "busy");
        _busy = 2;
        _;
        _busy = 1;
    }
}
