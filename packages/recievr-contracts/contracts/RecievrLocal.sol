// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.30;

import {IERC20, OneAtATime, RecievrFee, SafeToken} from "./Common.sol";

/// Paying with local money. The customer sends a bank or mobile transfer to a
/// partner in their country; the partner's dollars, locked here beforehand, go
/// to the business.
///
/// Money leaves in two ways only: to the business named in an order the
/// partner signed, less Recievr's 1%, or back to the partner's own wallet.
///
///  - Nothing is reserved without the partner's signature on that exact order.
///  - The partner's second signature, saying the transfer arrived, pays the business.
///  - Recievr's desk can only mark an order "the customer says they paid". That
///    keeps the dollars from going back to the partner. It moves nothing.
///  - When a marked order isn't confirmed, the resolver picks one of the two
///    ways out. The resolver is a separate group approval (a Safe), not the desk.
///  - If nobody ever decides, the dollars go back to the partner after 30 days.
///
/// No owner, no upgrade, no pause, and no function that sends money anywhere else.
contract RecievrLocal is RecievrFee, OneAtATime {
    using SafeToken for address;

    /// Set aside on top of each order. A partner found to have kept a customer's transfer loses it to the business.
    uint256 public constant PENALTY_BPS = 500;
    /// The longest a customer can be given to pay.
    uint256 public constant MAX_PAY_TIME = 1 hours;
    /// After the time to pay ends, how long the desk still has to mark a late payment.
    uint256 public constant MARK_GRACE = 10 minutes;
    /// How long a partner has to confirm a marked order before the resolver may decide.
    uint256 public constant ANSWER_TIME = 30 minutes;
    /// With no decision by then, a marked order's dollars go back to the partner.
    uint256 public constant LAST_RESORT = 30 days;

    address public immutable token;
    address public immutable treasury;
    address public immutable resolver;
    /// Recievr's desk key. The resolver can replace it if it leaks.
    address public desk;

    struct Partner {
        address signer; // signs orders and confirmations; a working key that can be replaced
        uint128 free; // can be reserved or withdrawn
        uint128 held; // reserved for orders, penalty included
        uint128 maxOrder; // the partner's own limits, so a stolen working key can only take so much
        uint128 maxDay;
        uint64 day;
        uint128 usedToday;
    }

    struct Order {
        bytes32 ref; // the checkout this pays
        address partner; // whose dollars
        address merchant; // the only place they can go
        uint256 amount; // before the 1% fee
        uint256 payBy; // when the customer's time ends, unix seconds
        bytes32 terms; // hash of the local amount, currency and account agreed, for a dispute
    }

    enum State { None, Reserved, Marked, Paid, Returned }

    struct Held {
        address partner;
        address merchant;
        uint128 amount;
        uint128 penalty;
        uint64 payBy;
        uint64 markedAt;
        State state;
        bytes32 ref;
    }

    mapping(address => Partner) public partners;
    mapping(bytes32 => Held) public orders;
    /// Fees wait here and are swept, so a problem with the treasury address can never block a payment.
    uint256 public fees;

    bytes32 private constant ORDER_TYPE = keccak256("Order(bytes32 ref,address partner,address merchant,uint256 amount,uint256 payBy,bytes32 terms)");
    bytes32 private constant RECEIVED_TYPE = keccak256("Received(bytes32 order)");

    /// The same event the router emits, so a checkout reads both the same way. `payer` is the partner.
    event Paid(bytes32 indexed ref, address indexed payer, address indexed merchant, address token, uint256 merchantAmount, uint256 feeAmount);
    event Reserved(bytes32 indexed order, bytes32 indexed ref, address indexed partner, address merchant, uint256 amount, uint256 payBy, bytes32 terms);
    event Marked(bytes32 indexed order);
    event Returned(bytes32 indexed order);
    event Resolved(bytes32 indexed order, bool toMerchant);
    event Deposited(address indexed partner, uint256 amount);
    event Withdrawn(address indexed partner, uint256 amount);
    event SignerSet(address indexed partner, address signer, uint256 maxOrder, uint256 maxDay);
    event DeskSet(address desk);

    constructor(address token_, address treasury_, address desk_, address resolver_) {
        require(token_ != address(0) && treasury_ != address(0) && desk_ != address(0) && resolver_ != address(0), "missing address");
        require(desk_ != resolver_, "desk can't decide");
        token = token_;
        treasury = treasury_;
        desk = desk_;
        resolver = resolver_;
    }

    /* ---------- the partner's own money ---------- */

    function deposit(uint256 amount) external oneAtATime {
        uint256 before = IERC20(token).balanceOf(address(this));
        token.pull(msg.sender, address(this), amount);
        uint256 got = IERC20(token).balanceOf(address(this)) - before;
        require(got > 0 && got <= type(uint128).max, "nothing deposited");
        partners[msg.sender].free += uint128(got);
        emit Deposited(msg.sender, got);
    }

    /// Anything not reserved, at any time, to the partner's own wallet. Nobody can stop it.
    function withdraw(uint256 amount) external oneAtATime {
        Partner storage p = partners[msg.sender];
        require(amount > 0 && amount <= p.free, "not free");
        p.free -= uint128(amount);
        token.send(msg.sender, amount);
        emit Withdrawn(msg.sender, amount);
    }

    /// The working key and its limits. A zero signer stops new orders at once.
    function setSigner(address signer, uint128 maxOrder, uint128 maxDay) external {
        require(signer != msg.sender, "use a separate key");
        Partner storage p = partners[msg.sender];
        p.signer = signer;
        p.maxOrder = maxOrder;
        p.maxDay = maxDay;
        emit SignerSet(msg.sender, signer, maxOrder, maxDay);
    }

    /* ---------- an order ---------- */

    function domain() public view returns (bytes32) {
        return keccak256(abi.encode(keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"), keccak256("Recievr Local"), keccak256("1"), block.chainid, address(this)));
    }

    function orderKey(Order calldata o) public view returns (bytes32) {
        return keccak256(abi.encodePacked(hex"1901", domain(), keccak256(abi.encode(ORDER_TYPE, o.ref, o.partner, o.merchant, o.amount, o.payBy, o.terms))));
    }

    function receivedDigest(bytes32 key) public view returns (bytes32) {
        return keccak256(abi.encodePacked(hex"1901", domain(), keccak256(abi.encode(RECEIVED_TYPE, key))));
    }

    /// Sets a partner's dollars aside for one order. Anyone may send it in, but only the partner's signature makes it valid.
    function reserve(Order calldata o, bytes calldata sig) external returns (bytes32 key) {
        key = orderKey(o);
        require(orders[key].state == State.None, "already used");
        require(o.payBy > block.timestamp && o.payBy <= block.timestamp + MAX_PAY_TIME, "bad time to pay");
        require(o.merchant != address(0) && o.merchant != address(this) && o.merchant != token && o.merchant != o.partner, "bad merchant");
        require(o.amount > 0 && o.amount <= type(uint120).max, "bad amount");
        Partner storage p = partners[o.partner];
        _signedBy(p.signer, key, sig);
        uint64 today = uint64(block.timestamp / 1 days);
        if (p.day != today) {
            p.day = today;
            p.usedToday = 0;
        }
        uint128 amount = uint128(o.amount);
        require(amount <= p.maxOrder, "over the order limit");
        p.usedToday += amount;
        require(p.usedToday <= p.maxDay, "over the day's limit");
        uint128 penalty = uint128((o.amount * PENALTY_BPS) / 10_000);
        require(p.free >= amount + penalty, "not enough free");
        p.free -= amount + penalty;
        p.held += amount + penalty;
        orders[key] = Held({partner: o.partner, merchant: o.merchant, amount: amount, penalty: penalty, payBy: uint64(o.payBy), markedAt: 0, state: State.Reserved, ref: o.ref});
        emit Reserved(key, o.ref, o.partner, o.merchant, o.amount, o.payBy, o.terms);
    }

    /// The partner says the customer's transfer arrived: the business is paid. Works late and in a dispute too.
    function confirm(bytes32 key, bytes calldata sig) external oneAtATime {
        Held storage h = orders[key];
        require(h.state == State.Reserved || h.state == State.Marked, "not open");
        // The partner's own wallet can always confirm, whatever happened to the working key.
        if (msg.sender != h.partner) _signedBy(partners[h.partner].signer, receivedDigest(key), sig);
        _pay(h, false);
    }

    /// The desk: this customer says they paid. The dollars now wait for the partner or the resolver.
    function mark(bytes32 key) external {
        require(msg.sender == desk, "desk only");
        Held storage h = orders[key];
        require(h.state == State.Reserved, "not open");
        require(block.timestamp <= h.payBy + MARK_GRACE, "too late");
        h.state = State.Marked;
        h.markedAt = uint64(block.timestamp);
        emit Marked(key);
    }

    /// Nobody said they paid in time: the partner's dollars are free again. Anyone may send this.
    function release(bytes32 key) external {
        Held storage h = orders[key];
        if (h.state == State.Reserved) require(block.timestamp > h.payBy + MARK_GRACE, "still time to pay");
        else if (h.state == State.Marked) require(block.timestamp > h.markedAt + LAST_RESORT, "waiting for a decision");
        else revert("not open");
        _return(key, h);
    }

    /// The resolver decides a marked order the partner hasn't confirmed: one way out or the other, nothing else.
    function resolve(bytes32 key, bool toMerchant) external oneAtATime {
        require(msg.sender == resolver, "resolver only");
        Held storage h = orders[key];
        require(h.state == State.Marked, "not in dispute");
        require(block.timestamp > h.markedAt + ANSWER_TIME, "the partner can still answer");
        emit Resolved(key, toMerchant);
        if (toMerchant) _pay(h, true);
        else _return(key, h);
    }

    /* ---------- housekeeping ---------- */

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

    function _pay(Held storage h, bool penalised) private {
        h.state = State.Paid;
        (uint256 net, uint256 fee) = _split(h.amount);
        Partner storage p = partners[h.partner];
        p.held -= h.amount + h.penalty;
        fees += fee;
        uint256 extra = 0;
        if (penalised) extra = h.penalty;
        else p.free += h.penalty;
        token.send(h.merchant, net + extra);
        emit Paid(h.ref, h.partner, h.merchant, token, net, fee);
    }

    function _return(bytes32 key, Held storage h) private {
        h.state = State.Returned;
        Partner storage p = partners[h.partner];
        p.held -= h.amount + h.penalty;
        p.free += h.amount + h.penalty;
        emit Returned(key);
    }

    function _signedBy(address signer, bytes32 digest, bytes calldata sig) private pure {
        require(signer != address(0) && sig.length == 65, "not signed by the partner");
        bytes32 r = bytes32(sig[0:32]);
        bytes32 s = bytes32(sig[32:64]);
        // One valid form per signature.
        require(uint256(s) <= 0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0, "not signed by the partner");
        require(ecrecover(digest, uint8(sig[64]), r, s) == signer, "not signed by the partner");
    }
}
