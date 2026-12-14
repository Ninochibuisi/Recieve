// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.30;

/// Test-only stand-ins. Never deployed.
contract MockToken {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    bool public immutable returnsNothing; // behaves like USDT
    uint8 public decimals = 18;

    function setDecimals(uint8 d) external {
        decimals = d;
    }

    event Transfer(address indexed from, address indexed to, uint256 value);

    constructor(bool returnsNothing_) {
        returnsNothing = returnsNothing_;
    }

    function mint(address to, uint256 v) external {
        balanceOf[to] += v;
        emit Transfer(address(0), to, v);
    }

    function _move(address from, address to, uint256 v) internal {
        require(balanceOf[from] >= v, "balance");
        balanceOf[from] -= v;
        balanceOf[to] += v;
        emit Transfer(from, to, v);
    }

    function transfer(address to, uint256 v) external returns (bool) {
        _move(msg.sender, to, v);
        if (returnsNothing) assembly { return(0, 0) }
        return true;
    }

    function transferFrom(address from, address to, uint256 v) external returns (bool) {
        require(allowance[from][msg.sender] >= v, "allowance");
        allowance[from][msg.sender] -= v;
        _move(from, to, v);
        if (returnsNothing) assembly { return(0, 0) }
        return true;
    }

    function approve(address s, uint256 v) external returns (bool) {
        if (returnsNothing) require(v == 0 || allowance[msg.sender][s] == 0, "usdt: reset first");
        allowance[msg.sender][s] = v;
        if (returnsNothing) assembly { return(0, 0) }
        return true;
    }

    function deposit() external payable {
        balanceOf[msg.sender] += msg.value;
        emit Transfer(address(0), msg.sender, msg.value);
    }
}

/// A Chainlink-style feed whose answer and age the test sets.
contract MockFeed {
    uint8 public immutable decimals;
    int256 public answer;
    uint256 public startedAt;
    uint256 public updatedAt;

    constructor(uint8 d) {
        decimals = d;
    }

    function set(int256 a, uint256 started, uint256 updated) external {
        answer = a;
        startedAt = started;
        updatedAt = updated;
    }

    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80) {
        return (1, answer, startedAt, updatedAt, 1);
    }
}

/// An exchange that pays `rateNum / rateDen` of the last token per unit of the first.
contract MockSwapRouter {
    struct ExactInputParams {
        bytes path;
        address recipient;
        uint256 amountIn;
        uint256 amountOutMinimum;
    }

    uint256 public rateNum = 1;
    uint256 public rateDen = 1;

    function setRate(uint256 n, uint256 d) external {
        rateNum = n;
        rateDen = d;
    }

    function exactInput(ExactInputParams calldata p) external payable returns (uint256 out) {
        address tokenIn = address(bytes20(p.path[0:20]));
        address tokenOut = address(bytes20(p.path[p.path.length - 20:]));
        MockToken(tokenIn).transferFrom(msg.sender, address(this), p.amountIn);
        out = (p.amountIn * rateNum) / rateDen;
        require(out >= p.amountOutMinimum, "Too little received");
        MockToken(tokenOut).transfer(p.recipient, out);
    }
}
