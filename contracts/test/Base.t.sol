// SPDX-License-Identifier: MIT
pragma solidity 0.8.34;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Dojang} from "../src/Dojang.sol";
import {IPermit2, IV3Factory, IV3Pool} from "../src/interfaces/IExternal.sol";

interface IPermit2Full is IPermit2 {
    function approve(address token, address spender, uint160 amount, uint48 expiration) external;
    function DOMAIN_SEPARATOR() external view returns (bytes32);
}

/// @dev Trades straight against a pool with its own balance. Used to move the price in tests.
contract Swapper {
    using SafeERC20 for IERC20;

    function swap(address pool, address tokenIn, bool zeroForOne, uint256 amountIn) external {
        IV3Pool(pool)
            .swap(
                msg.sender,
                zeroForOne,
                int256(amountIn),
                zeroForOne ? 4295128740 : 1461446703485210103287273052203988822378723970341,
                abi.encode(tokenIn)
            );
    }

    function uniswapV3SwapCallback(int256 amount0Delta, int256 amount1Delta, bytes calldata data) external {
        address tokenIn = abi.decode(data, (address));
        IERC20(tokenIn).safeTransfer(msg.sender, uint256(amount0Delta > 0 ? amount0Delta : amount1Delta));
    }
}

/// @dev All tests run against real HSK Chain mainnet state at a fixed block: the real Permit2, the
///      real HSKSwap factory and pools, the real tokens. Only balances are conjured.
abstract contract Base is Test {
    using SafeERC20 for IERC20;

    address constant PERMIT2 = 0x000000000022D473030F116dDEE9F6B43aC78BA3;
    address constant FACTORY = 0x972cA9D1662F5e029cD18327D29026532E84c742;
    address constant USDT = 0xF1B50eD67A9e2CC94Ad3c477779E2d4cBfFf9029;
    address constant WBTC = 0x6119CA49a79f5825C8B345F8d7aC36B272565b14;
    address constant WETH = 0xefd4bC9afD210517803f293ABABd701CaeeCdfd0;
    address constant WHSK = 0xB210D2120d57b758EE163cFfb43e73728c471Cf1;
    uint24 constant FEE = 3000;
    uint256 constant FORK_BLOCK = 30_839_000;

    Dojang dojang;
    Swapper swapper;

    uint256 ownerKey = 0xA11CE;
    address owner = vm.addr(ownerKey);
    address agent = makeAddr("agent");
    address keeper = makeAddr("keeper");
    address whale = makeAddr("whale");

    function setUp() public virtual {
        vm.createSelectFork("hsk_mainnet", FORK_BLOCK);
        dojang = new Dojang(IPermit2(PERMIT2), IV3Factory(FACTORY));
        swapper = new Swapper();

        _fund(owner, USDT, 10_000e6);
        _fund(owner, WBTC, 1e8);
        _fund(owner, WETH, 10 ether);
        _fund(owner, WHSK, 100_000 ether);
        _allow(owner, USDT, type(uint160).max);
        _allow(owner, WBTC, type(uint160).max);
        _allow(owner, WETH, type(uint160).max);
        _allow(owner, WHSK, type(uint160).max);
    }

    // ---------------------------------------------------------------- helpers

    function _fund(address who, address token, uint256 amount) internal {
        deal(token, who, amount);
        assertEq(IERC20(token).balanceOf(who), amount, "deal failed");
    }

    /// @dev The one-time ERC-20 approval to Permit2, plus a Permit2 allowance for Dojang given on chain.
    function _allow(address who, address token, uint160 amount) internal {
        vm.startPrank(who);
        IERC20(token).forceApprove(PERMIT2, type(uint256).max);
        IPermit2Full(PERMIT2).approve(token, address(dojang), amount, uint48(block.timestamp + 30 days));
        vm.stopPrank();
    }

    /// @dev A mandate anyone may execute, protected by a 1% band around the 30-minute TWAP.
    function _mandate(address sell, address buy, uint256 maxSell) internal view returns (Dojang.Mandate memory m) {
        m.owner = owner;
        m.sellToken = sell;
        m.buyToken = buy;
        m.poolFee = FEE;
        m.maxSell = maxSell;
        m.maxSellPerFill = maxSell;
        m.validAfter = uint64(block.timestamp);
        m.validUntil = uint64(block.timestamp + 1 days);
        m.twapWindow = 1800;
        m.maxTwapSlipTicks = 100;
        m.maxFeeBps = 30;
        m.series = 1;
        m.intentHash = keccak256("test");
    }

    function _sign(Dojang.Mandate memory m) internal view returns (bytes memory) {
        return _signWith(m, ownerKey);
    }

    function _signWith(Dojang.Mandate memory m, uint256 key) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, dojang.hashMandate(m));
        return abi.encodePacked(r, s, v);
    }

    function _fill(address who, Dojang.Mandate memory m, uint256 amount, uint16 feeBps)
        internal
        returns (uint256 ownerOut, uint256 fee)
    {
        bytes memory sig = _sign(m);
        vm.prank(who);
        return dojang.fill(m, sig, amount, feeBps, 0);
    }

    /// @dev What a fill would return right now, without leaving a trace.
    function _quote(address sell, address buy, uint256 amount) internal returns (uint256 out) {
        uint256 snap = vm.snapshotState();
        Dojang.Mandate memory m = _mandate(sell, buy, amount);
        m.maxTwapSlipTicks = 0;
        m.startRateE18 = m.endRateE18 = 1; // any price
        m.series = 999_999;
        (out,) = _fill(keeper, m, amount, 0);
        vm.revertToState(snap);
    }

    function _rate(uint256 sold, uint256 bought) internal pure returns (uint256) {
        return bought * 1e18 / sold;
    }

    function _pool(address a, address b) internal view returns (address) {
        return IV3Factory(FACTORY).getPool(a, b, FEE);
    }

    /// @dev Someone else trades `amountIn` of tokenIn for tokenOut in the pool, moving its price.
    function _push(address tokenIn, address tokenOut, uint256 amountIn) internal {
        _fund(address(swapper), tokenIn, amountIn);
        vm.prank(whale);
        swapper.swap(_pool(tokenIn, tokenOut), tokenIn, tokenIn < tokenOut, amountIn);
    }

    function _skip(uint256 secs) internal {
        vm.warp(block.timestamp + secs);
        vm.roll(block.number + secs / 2);
    }

    function _bal(address token, address who) internal view returns (uint256) {
        return IERC20(token).balanceOf(who);
    }
}
