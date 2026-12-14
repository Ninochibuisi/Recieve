// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.30;

import {IWETH, ISwapRouter02, OneAtATime, RecievrFee, SafeToken} from "./Common.sol";

/// Paying from a connected wallet, in one transaction.
///
/// The customer's own transaction takes their coin, converts it if needed and
/// pays the merchant directly, with Recievr's 0.5% fee split off in the same
/// step. If any part fails, the whole payment reverts and the customer keeps
/// their coin. This contract never holds anything between transactions and
/// has no owner, no upgrade and no way to withdraw.
contract RecievrRouter is RecievrFee, OneAtATime {
    using SafeToken for address;

    struct Payment {
        bytes32 ref; // the checkout this pays, from the server
        address merchant; // where the money goes
        address token; // what the merchant receives
        uint256 amount; // what the merchant is owed before the fee
        uint256 deadline; // the quote's end, unix seconds
    }

    address public immutable treasury;
    address public immutable swapRouter;
    address public immutable weth;

    /// Each payment can be made once. A second attempt reverts, so a double click can't charge twice.
    /// The key is the whole payment, not the checkout alone: a stranger who copies a checkout's ref
    /// from a pending transaction can't block it by paying a token amount to themselves first.
    mapping(bytes32 => bool) public paid;

    function paymentKey(Payment calldata p) public pure returns (bytes32) {
        return keccak256(abi.encode(p.ref, p.merchant, p.token, p.amount));
    }

    event Paid(bytes32 indexed ref, address indexed payer, address indexed merchant, address token, uint256 merchantAmount, uint256 feeAmount);

    constructor(address treasury_, address swapRouter_, address weth_) {
        require(treasury_ != address(0) && swapRouter_ != address(0) && weth_ != address(0), "missing address");
        treasury = treasury_;
        swapRouter = swapRouter_;
        weth = weth_;
    }

    /// Pay in the token the merchant receives: straight from the customer to the merchant and the fee.
    function pay(Payment calldata p) external oneAtATime {
        _open(p);
        (uint256 net, uint256 fee) = _split(p.amount);
        p.token.pull(msg.sender, p.merchant, net);
        if (fee > 0) p.token.pull(msg.sender, treasury, fee);
        emit Paid(p.ref, msg.sender, p.merchant, p.token, net, fee);
    }

    /// Pay with another coin. `tokenIn` zero means the network's own coin, sent as value.
    /// The conversion must return at least `p.amount`, or nothing happens.
    function payWithSwap(Payment calldata p, address tokenIn, uint256 amountIn, bytes calldata path) external payable oneAtATime {
        _open(p);
        require(amountIn > 0, "nothing to pay");
        address from = tokenIn == address(0) ? weth : tokenIn;
        require(from != p.token, "use pay");
        _checkPath(path, from, p.token);
        if (tokenIn == address(0)) {
            require(msg.value == amountIn, "wrong value");
            IWETH(weth).deposit{value: amountIn}();
        } else {
            require(msg.value == 0, "no value with tokens");
            from.pull(msg.sender, address(this), amountIn);
        }
        from.allow(swapRouter, amountIn);
        uint256 out = ISwapRouter02(swapRouter).exactInput(
            ISwapRouter02.ExactInputParams({path: path, recipient: address(this), amountIn: amountIn, amountOutMinimum: p.amount})
        );
        from.allow(swapRouter, 0);
        require(out >= p.amount, "too little received");
        (uint256 net, uint256 fee) = _split(out);
        p.token.send(p.merchant, net);
        if (fee > 0) p.token.send(treasury, fee);
        emit Paid(p.ref, msg.sender, p.merchant, p.token, net, fee);
    }

    function _open(Payment calldata p) private {
        require(block.timestamp <= p.deadline, "price expired");
        require(p.merchant != address(0) && p.token != address(0) && p.amount > 0, "bad payment");
        bytes32 key = paymentKey(p);
        require(!paid[key], "already paid");
        paid[key] = true;
    }
}
