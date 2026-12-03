// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.30;

import {ISwapRouter02, OneAtATime, RecieveFee, SafeToken} from "./Common.sol";

/// What one payment address is for. Its address is worked out from this in
/// advance, so the customer can pay before anything is deployed there.
struct Intent {
    bytes32 ref; // the checkout
    address merchant; // the only place the money can go
    address token; // what the merchant receives
}

/// One payment address, for one checkout (send from an exchange or any wallet).
///
/// Whatever arrives here can only go to the merchant, less Recieve's 0.5%
/// fee. Nobody holds a key to it: not Recieve, not the merchant. Recieve's
/// relayer only pays the network fee to push the money on, and chooses the
/// conversion's minimum price; the merchant can do both too, so a payment
/// never depends on Recieve staying online.
contract RecieveForwarder is RecieveFee {
    using SafeToken for address;

    address public immutable factory;
    address public immutable treasury;
    address public immutable swapRouter;

    /// keccak256(abi.encode(intent)), set once when this address is first used.
    bytes32 public intentHash;

    constructor(address treasury_, address swapRouter_) {
        factory = msg.sender;
        treasury = treasury_;
        swapRouter = swapRouter_;
    }

    modifier onlyFactory() {
        require(msg.sender == factory, "only through the factory");
        _;
    }

    function init(bytes32 h) external onlyFactory {
        require(intentHash == bytes32(0) && h != bytes32(0), "already set");
        intentHash = h;
    }

    function _check(Intent calldata i) private view {
        require(keccak256(abi.encode(i)) == intentHash, "not this address");
    }

    /// The merchant's token sitting here goes to the merchant and the fee.
    function flush(Intent calldata i) external onlyFactory returns (uint256 net, uint256 fee) {
        _check(i);
        uint256 bal = _bal(i.token);
        require(bal > 0, "nothing here");
        (net, fee) = _split(bal);
        i.token.send(i.merchant, net);
        if (fee > 0) i.token.send(treasury, fee);
    }

    /// Another token sitting here is converted, for at least `minOut`, then goes on the same way.
    function flushSwap(Intent calldata i, address tokenIn, bytes calldata path, uint256 minOut) external onlyFactory returns (uint256 amountIn, uint256 net, uint256 fee) {
        _check(i);
        require(tokenIn != i.token, "use flush");
        _checkPath(path, tokenIn, i.token);
        amountIn = _bal(tokenIn);
        require(amountIn > 0, "nothing here");
        tokenIn.allow(swapRouter, amountIn);
        uint256 out = ISwapRouter02(swapRouter).exactInput(
            ISwapRouter02.ExactInputParams({path: path, recipient: address(this), amountIn: amountIn, amountOutMinimum: minOut})
        );
        tokenIn.allow(swapRouter, 0);
        require(out >= minOut && out > 0, "too little received");
        (net, fee) = _split(out);
        i.token.send(i.merchant, net);
        if (fee > 0) i.token.send(treasury, fee);
    }

    /// A token with no conversion route: passed to the merchant as it is, less the fee.
    function rescue(Intent calldata i, address token) external onlyFactory returns (uint256 net, uint256 fee) {
        _check(i);
        uint256 bal = _bal(token);
        require(bal > 0, "nothing here");
        (net, fee) = _split(bal);
        token.send(i.merchant, net);
        if (fee > 0) token.send(treasury, fee);
    }

    function _bal(address token) private view returns (uint256) {
        (bool ok, bytes memory ret) = token.staticcall(abi.encodeWithSignature("balanceOf(address)", address(this)));
        require(ok && ret.length >= 32, "not a token");
        return abi.decode(ret, (uint256));
    }
}

/// Creates the one-time payment addresses and is the only way to move what
/// arrives at them. It holds nothing itself and has no owner.
contract RecieveForwarderFactory is OneAtATime {
    address public immutable implementation;
    address public immutable treasury;
    address public immutable relayer;

    event Forwarded(bytes32 indexed ref, address indexed merchant, address indexed forwarder, address token, uint256 merchantAmount, uint256 feeAmount, address tokenIn, uint256 amountIn);

    constructor(address treasury_, address swapRouter_, address relayer_) {
        require(treasury_ != address(0) && swapRouter_ != address(0) && relayer_ != address(0), "missing address");
        treasury = treasury_;
        relayer = relayer_;
        implementation = address(new RecieveForwarder(treasury_, swapRouter_));
    }

    function _salt(Intent calldata i) private pure returns (bytes32) {
        return keccak256(abi.encode(i));
    }

    function _initCode() private view returns (bytes memory) {
        return abi.encodePacked(hex"3d602d80600a3d3981f3363d3d373d3d3d363d73", implementation, hex"5af43d82803e903d91602b57fd5bf3");
    }

    /// The payment address for an intent, before or after it is deployed.
    function addressOf(Intent calldata i) public view returns (address) {
        bytes32 h = keccak256(abi.encodePacked(bytes1(0xff), address(this), _salt(i), keccak256(_initCode())));
        return address(uint160(uint256(h)));
    }

    function _deploy(Intent calldata i) private returns (RecieveForwarder f) {
        require(i.merchant != address(0) && i.token != address(0), "bad intent");
        address at = addressOf(i);
        if (at.code.length > 0) return RecieveForwarder(at);
        bytes memory code = _initCode();
        bytes32 salt = _salt(i);
        address made;
        assembly {
            made := create2(0, add(code, 0x20), mload(code), salt)
        }
        require(made == at, "deploy failed");
        RecieveForwarder(made).init(salt);
        return RecieveForwarder(made);
    }

    /// The merchant's own token arrived: anyone may push it on. It can only reach the merchant.
    function flush(Intent calldata i) external oneAtATime {
        RecieveForwarder f = _deploy(i);
        uint256 before = _bal(i.token, address(f));
        (uint256 net, uint256 fee) = f.flush(i);
        emit Forwarded(i.ref, i.merchant, address(f), i.token, net, fee, i.token, before);
    }

    /// Another token arrived: Recieve's relayer or the merchant converts it, choosing the minimum.
    function flushSwap(Intent calldata i, address tokenIn, bytes calldata path, uint256 minOut) external oneAtATime {
        require(msg.sender == relayer || msg.sender == i.merchant, "relayer or merchant only");
        RecieveForwarder f = _deploy(i);
        (uint256 amountIn, uint256 net, uint256 fee) = f.flushSwap(i, tokenIn, path, minOut);
        emit Forwarded(i.ref, i.merchant, address(f), i.token, net, fee, tokenIn, amountIn);
    }

    /// A token with no route: the merchant takes it as it is, less the fee.
    function rescue(Intent calldata i, address token) external oneAtATime {
        require(msg.sender == i.merchant, "merchant only");
        RecieveForwarder f = _deploy(i);
        (uint256 net, uint256 fee) = f.rescue(i, token);
        emit Forwarded(i.ref, i.merchant, address(f), token, net, fee, token, net + fee);
    }

    function _bal(address token, address who) private view returns (uint256) {
        (bool ok, bytes memory ret) = token.staticcall(abi.encodeWithSignature("balanceOf(address)", who));
        require(ok && ret.length >= 32, "not a token");
        return abi.decode(ret, (uint256));
    }
}
