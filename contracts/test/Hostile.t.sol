// SPDX-License-Identifier: MIT
pragma solidity 0.8.34;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {Dojang} from "../src/Dojang.sol";
import {Base} from "./Base.t.sol";

interface IFactoryCreate {
    function createPool(address tokenA, address tokenB, uint24 fee) external returns (address pool);
}

interface IPoolSetup {
    function token0() external view returns (address);
    function token1() external view returns (address);
    function initialize(uint160 sqrtPriceX96) external;
    function mint(address recipient, int24 tickLower, int24 tickUpper, uint128 amount, bytes calldata data)
        external
        returns (uint256 amount0, uint256 amount1);
}

/// @dev A token that can be told to misbehave in one way at a time.
contract OddToken is ERC20 {
    address shortChanged; // transfers to this address arrive 10% short
    address overCharged; // transfers from this address cost it 10% more than the amount sent
    address reenterWhenPaying; // on a transfer to this address, call back into `target`
    address target;
    bytes reentry;
    bool public reentryWasBlocked;

    constructor() ERC20("Odd", "ODD") {
        _mint(msg.sender, 1e30);
    }

    function misbehave(address shortChanged_, address overCharged_) external {
        shortChanged = shortChanged_;
        overCharged = overCharged_;
    }

    function arm(address target_, bytes calldata reentry_, address reenterWhenPaying_) external {
        target = target_;
        reentry = reentry_;
        reenterWhenPaying = reenterWhenPaying_;
    }

    function _update(address from, address to, uint256 value) internal override {
        if (from != address(0) && to == shortChanged) {
            super._update(from, address(0xdead), value / 10);
            value -= value / 10;
        }
        if (from != address(0) && from == overCharged) super._update(from, address(0xdead), value / 10);
        super._update(from, to, value);
        if (to != address(0) && to == reenterWhenPaying) {
            (bool ok, bytes memory answer) = target.call(reentry);
            reentryWasBlocked = !ok && bytes4(answer) == ReentrancyGuardTransient.ReentrancyGuardReentrantCall.selector;
        }
    }
}

contract LiquidityProvider {
    function seed(address pool, uint128 liquidity) external {
        IPoolSetup(pool).mint(address(this), -887_220, 887_220, liquidity, "");
    }

    function uniswapV3MintCallback(uint256 amount0Owed, uint256 amount1Owed, bytes calldata) external {
        IERC20(IPoolSetup(msg.sender).token0()).transfer(msg.sender, amount0Owed);
        IERC20(IPoolSetup(msg.sender).token1()).transfer(msg.sender, amount1Owed);
    }
}

/// @dev Tokens that do not behave. A real pool is created for one on the forked HSKSwap factory.
contract HostileTokenTest is Base {
    OddToken odd;

    function setUp() public override {
        super.setUp();
        odd = new OddToken();
        address pool = IFactoryCreate(FACTORY).createPool(address(odd), WHSK, FEE);
        IPoolSetup(pool).initialize(2 ** 96); // one ODD for one WHSK
        LiquidityProvider lp = new LiquidityProvider();
        odd.transfer(address(lp), 1e24);
        _fund(address(lp), WHSK, 1e24);
        lp.seed(pool, 1e23);

        odd.transfer(owner, 1_000 ether);
        _allow(owner, address(odd), type(uint160).max);
    }

    /// @dev The new pool has no history, so these mandates carry a floor 2% under the going rate.
    function _floored(address sell, address buy, uint256 amount) internal view returns (Dojang.Mandate memory m) {
        m = _mandate(sell, buy, amount);
        m.maxTwapSlipTicks = 0;
        m.twapWindow = 0;
        m.startRateE18 = m.endRateE18 = 0.98e18;
        m.series = 77;
    }

    function test_wellBehaved_fillsOnTheNewPool() public {
        Dojang.Mandate memory buy = _floored(WHSK, address(odd), 10 ether);
        (uint256 out,) = _fill(keeper, buy, 10 ether, 0);
        assertGt(out, 9.9 ether);
    }

    function test_revert_whenTheBoughtTokenArrivesShort() public {
        odd.misbehave(owner, address(0));
        Dojang.Mandate memory buy = _floored(WHSK, address(odd), 10 ether);
        bytes memory sig = _sign(buy);
        uint256 whskBefore = _bal(WHSK, owner);
        vm.prank(keeper);
        vm.expectPartialRevert(Dojang.BelowLimit.selector);
        dojang.fill(buy, sig, 10 ether, 0, 0);
        assertEq(_bal(WHSK, owner), whskBefore, "nothing left the wallet");
    }

    function test_revert_whenTheBoughtTokenArrivesShortEvenAboveTheFloor() public {
        // A floor far below the market: the 10% cut would still clear it. The fill must fail anyway,
        // because the owner did not receive what the fill says it paid.
        odd.misbehave(owner, address(0));
        Dojang.Mandate memory buy = _floored(WHSK, address(odd), 10 ether);
        buy.startRateE18 = buy.endRateE18 = 0.5e18;
        bytes memory sig = _sign(buy);
        vm.prank(keeper);
        vm.expectPartialRevert(Dojang.BelowLimit.selector);
        dojang.fill(buy, sig, 10 ether, 0, 0);
    }

    function test_revert_whenTheSoldTokenTakesMoreThanTheAmount() public {
        odd.misbehave(address(0), owner);
        Dojang.Mandate memory sell = _floored(address(odd), WHSK, 10 ether);
        bytes memory sig = _sign(sell);
        uint256 oddBefore = odd.balanceOf(owner);
        vm.prank(keeper);
        vm.expectRevert(Dojang.Overdrawn.selector);
        dojang.fill(sell, sig, 10 ether, 0, 0);
        assertEq(odd.balanceOf(owner), oddBefore);
    }

    function test_tokenCannotReenterAFill() public {
        Dojang.Mandate memory buy = _floored(WHSK, address(odd), 10 ether);
        bytes memory sig = _sign(buy);
        // While the owner is being paid, the token tries to execute the same mandate again.
        odd.arm(address(dojang), abi.encodeCall(Dojang.fill, (buy, sig, 1 ether, 0, 0)), owner);
        vm.prank(keeper);
        dojang.fill(buy, sig, 5 ether, 0, 0);
        assertTrue(odd.reentryWasBlocked());
        (uint256 spent,) = dojang.budgetOf(owner, buy.series, WHSK);
        assertEq(spent, 5 ether, "only the outer fill counted");
    }
}
