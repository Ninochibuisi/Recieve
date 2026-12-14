// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.30;

/// Pen-test only. Never deployed outside a local chain.

/// Emits the exact event the real router emits, without moving any money.
contract FakeRouter {
    event Paid(bytes32 indexed ref, address indexed payer, address indexed merchant, address token, uint256 merchantAmount, uint256 feeAmount);

    function fire(bytes32 ref, address merchant, address token, uint256 merchantAmount, uint256 feeAmount) external {
        emit Paid(ref, msg.sender, merchant, token, merchantAmount, feeAmount);
    }
}

/// A worthless token that calls itself USD Coin, with 6 decimals like the real one.
contract FakeUSDC {
    string public constant name = "USD Coin";
    string public constant symbol = "USDC";
    uint8 public constant decimals = 6;
    mapping(address => uint256) public balanceOf;

    event Transfer(address indexed from, address indexed to, uint256 value);

    function mint(address to, uint256 v) external {
        balanceOf[to] += v;
        emit Transfer(address(0), to, v);
    }

    function transfer(address to, uint256 v) external returns (bool) {
        balanceOf[msg.sender] -= v;
        balanceOf[to] += v;
        emit Transfer(msg.sender, to, v);
        return true;
    }
}
