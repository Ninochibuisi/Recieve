// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.30;

import {IERC20, OneAtATime, RecievrFee, SafeToken} from "./Common.sol";

/// Protected payments. The customer's money waits here until they say the
/// order arrived, or their time to object runs out.
///
/// Money leaves in two directions only: to the business the customer named,
/// less Recievr's 1%, or back to the customer who paid. Never anywhere else.
///
///  - The customer can pay the business early at any time.
///  - The business can give everything back at any time.
///  - Not sent in time: the customer gets everything back.
///  - Sent, and no objection in time: the business is paid.
///  - An objection stops the clock. The resolver, a separate group approval (a
///    Safe), splits the money between the two.
///  - If the resolver never decides, the customer gets it back after 60 days.
///
/// Recievr's desk can only say "sent" for a business that did so on its
/// dashboard. That starts the customer's clock and moves nothing.
///
/// No owner, no upgrade, no pause, and no function that sends money anywhere else.
contract RecievrHold is RecievrFee, OneAtATime {
    using SafeToken for address;

    /// The least and most time a customer can have to object once it's sent.
    uint256 public constant MIN_CHECK = 1 days;
    uint256 public constant MAX_CHECK = 30 days;
    /// The longest a business can take to send.
    uint256 public constant MAX_SEND = 60 days;
    /// Both sides get this long to settle it themselves before the resolver may decide.
    uint256 public constant TALK_TIME = 1 days;
    uint256 public constant LAST_RESORT = 60 days;

    address public immutable token;
    address public immutable treasury;
    address public immutable resolver;
    address public desk;

    enum State { None, Held, Sent, Disputed, Done }

    struct Hold {
        address payer;
        address merchant;
        uint128 amount;
        uint64 sendBy;
        uint64 checkTime;
        uint64 clock; // when it was sent, then when it was disputed
        State state;
        bytes32 ref;
    }

    mapping(bytes32 => Hold) public holds;
    /// Fees wait here and are swept, so a problem with the treasury address can never block a payment.
    uint256 public fees;

    event Protected(bytes32 indexed key, bytes32 indexed ref, address indexed merchant, address payer, uint256 amount, uint256 sendBy, uint256 checkTime);
    event Sent(bytes32 indexed key, uint256 objectBy);
    event Disputed(bytes32 indexed key);
    event Settled(bytes32 indexed key, bytes32 indexed ref, uint256 merchantAmount, uint256 feeAmount, uint256 returned);
    event DeskSet(address desk);

    constructor(address token_, address treasury_, address desk_, address resolver_) {
        require(token_ != address(0) && treasury_ != address(0) && desk_ != address(0) && resolver_ != address(0), "missing address");
        require(desk_ != resolver_, "desk can't decide");
        token = token_;
        treasury = treasury_;
        desk = desk_;
        resolver = resolver_;
    }

    /// One payer's payment for one checkout. Someone else using the same reference can't get in its way.
    function keyOf(address payer, bytes32 ref) public pure returns (bytes32) {
        return keccak256(abi.encode(payer, ref));
    }

    function pay(bytes32 ref, address merchant, uint256 amount, uint256 sendBy, uint256 checkTime) external oneAtATime returns (bytes32 key) {
        key = keyOf(msg.sender, ref);
        require(holds[key].state == State.None, "already paid");
        require(merchant != address(0) && merchant != address(this) && merchant != token && merchant != msg.sender, "bad merchant");
        require(amount > 0 && amount <= type(uint128).max, "bad amount");
        require(sendBy > block.timestamp && sendBy <= block.timestamp + MAX_SEND, "bad time to send");
        require(checkTime >= MIN_CHECK && checkTime <= MAX_CHECK, "bad time to check");
        holds[key] = Hold({payer: msg.sender, merchant: merchant, amount: uint128(amount), sendBy: uint64(sendBy), checkTime: uint64(checkTime), clock: 0, state: State.Held, ref: ref});
        uint256 before = IERC20(token).balanceOf(address(this));
        token.pull(msg.sender, address(this), amount);
        // A coin that takes a cut on the way in would leave this short for everyone else.
        require(IERC20(token).balanceOf(address(this)) - before == amount, "amount didn't arrive");
        emit Protected(key, ref, merchant, msg.sender, amount, sendBy, checkTime);
    }

    /// The business, or the desk for it: it's on its way. The customer's time to object starts now.
    function markSent(bytes32 key) external {
        Hold storage h = holds[key];
        require(msg.sender == h.merchant || msg.sender == desk, "not yours");
        require(h.state == State.Held, "not waiting");
        require(block.timestamp <= h.sendBy, "too late");
        h.state = State.Sent;
        h.clock = uint64(block.timestamp);
        emit Sent(key, block.timestamp + h.checkTime);
    }

    /// The customer: all good. Works at any point, a dispute included.
    function accept(bytes32 key) external oneAtATime {
        Hold storage h = holds[key];
        require(msg.sender == h.payer, "not yours");
        _settle(key, h, h.amount);
    }

    /// The business: give it all back. Works at any point, a dispute included.
    function giveBack(bytes32 key) external oneAtATime {
        Hold storage h = holds[key];
        require(msg.sender == h.merchant, "not yours");
        _settle(key, h, 0);
    }

    /// The customer: something's wrong. Stops the clock.
    function dispute(bytes32 key) external {
        Hold storage h = holds[key];
        require(msg.sender == h.payer, "not yours");
        require(h.state == State.Sent, "not sent yet");
        require(block.timestamp <= uint256(h.clock) + h.checkTime, "too late");
        h.state = State.Disputed;
        h.clock = uint64(block.timestamp);
        emit Disputed(key);
    }

    /// Time ran out. Anyone may send this; where the money goes is already decided.
    function release(bytes32 key) external oneAtATime {
        Hold storage h = holds[key];
        if (h.state == State.Held) {
            require(block.timestamp > h.sendBy, "still time to send");
            _settle(key, h, 0);
        } else if (h.state == State.Sent) {
            require(block.timestamp > uint256(h.clock) + h.checkTime, "still time to object");
            _settle(key, h, h.amount);
        } else {
            require(h.state == State.Disputed, "not open");
            require(block.timestamp > h.clock + LAST_RESORT, "waiting for a decision");
            _settle(key, h, 0);
        }
    }

    /// The resolver splits a disputed payment between its two sides.
    function resolve(bytes32 key, uint256 toMerchant) external oneAtATime {
        require(msg.sender == resolver, "resolver only");
        Hold storage h = holds[key];
        require(h.state == State.Disputed, "not in dispute");
        require(block.timestamp > h.clock + TALK_TIME, "they can still settle it");
        require(toMerchant <= h.amount, "more than was paid");
        _settle(key, h, toMerchant);
    }

    function setDesk(address desk_) external {
        require(msg.sender == resolver, "resolver only");
        require(desk_ != address(0) && desk_ != resolver, "desk can't decide");
        desk = desk_;
        emit DeskSet(desk_);
    }

    /// Collected fees go to the treasury and nowhere else. Anyone may send this.
    function sweepFees() external oneAtATime {
        uint256 f = fees;
        require(f > 0, "no fees");
        fees = 0;
        token.send(treasury, f);
    }

    /// The only way money leaves. The fee is taken from what the business gets, never from what goes back.
    function _settle(bytes32 key, Hold storage h, uint256 gross) private {
        require(h.state == State.Held || h.state == State.Sent || h.state == State.Disputed, "not open");
        h.state = State.Done;
        (uint256 net, uint256 fee) = _split(gross);
        uint256 back = h.amount - gross;
        fees += fee;
        if (net > 0) token.send(h.merchant, net);
        if (back > 0) token.send(h.payer, back);
        emit Settled(key, h.ref, net, fee, back);
    }
}
