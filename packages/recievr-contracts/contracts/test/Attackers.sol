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

interface ILocal {
    function withdraw(uint256 amount) external;
    function sweepFees() external;
}

/// A dollar token that calls back into whoever is being paid, to try taking money out twice.
contract ReentrantToken {
    mapping(address => uint256) public balanceOf;
    address public target;
    bool public failed;

    function arm(address t) external {
        target = t;
    }

    function mint(address to, uint256 v) external {
        balanceOf[to] += v;
    }

    function depositInto(address local, uint256 v) external {
        (bool ok, ) = local.call(abi.encodeWithSignature("deposit(uint256)", v));
        require(ok, "deposit failed");
    }

    function withdrawFrom(address local, uint256 v) external {
        ILocal(local).withdraw(v);
    }

    function transferFrom(address from, address to, uint256 v) external returns (bool) {
        balanceOf[from] -= v;
        balanceOf[to] += v;
        return true;
    }

    function transfer(address to, uint256 v) external returns (bool) {
        balanceOf[msg.sender] -= v;
        balanceOf[to] += v;
        if (target != address(0)) {
            // This contract is itself the partner: withdrawing again from inside a withdrawal.
            (bool ok, ) = target.call(abi.encodeWithSelector(ILocal.withdraw.selector, v));
            failed = !ok;
        }
        return true;
    }
}

/// A coin that keeps 1% of every transfer.
contract CutToken {
    mapping(address => uint256) public balanceOf;

    function mint(address to, uint256 v) external {
        balanceOf[to] += v;
    }

    function approve(address, uint256) external pure returns (bool) {
        return true;
    }

    function transferFrom(address from, address to, uint256 v) external returns (bool) {
        balanceOf[from] -= v;
        balanceOf[to] += v - v / 100;
        return true;
    }
}

/// A coin that, while paying someone out, tries to settle another payment.
contract BackToken {
    mapping(address => uint256) public balanceOf;
    address public target;
    bytes32 public other;
    bool public blocked;

    function arm(address t, bytes32 k) external {
        target = t;
        other = k;
    }

    function mint(address to, uint256 v) external {
        balanceOf[to] += v;
    }

    function approve(address, uint256) external pure returns (bool) {
        return true;
    }

    function transferFrom(address from, address to, uint256 v) external returns (bool) {
        balanceOf[from] -= v;
        balanceOf[to] += v;
        return true;
    }

    function transfer(address to, uint256 v) external returns (bool) {
        if (target != address(0)) {
            (bool ok, ) = target.call(abi.encodeWithSignature("release(bytes32)", other));
            blocked = !ok;
        }
        balanceOf[msg.sender] -= v;
        balanceOf[to] += v;
        return true;
    }
}
