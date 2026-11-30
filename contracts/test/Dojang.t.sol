// SPDX-License-Identifier: MIT
pragma solidity 0.8.34;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IERC1271} from "@openzeppelin/contracts/interfaces/IERC1271.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {Dojang} from "../src/Dojang.sol";
import {IPermit2, IV3Factory, IV3Pool} from "../src/interfaces/IExternal.sol";
import {Base, IPermit2Full} from "./Base.t.sol";

/// @dev A minimal contract wallet: it accepts whatever its signer key signed.
contract Wallet is IERC1271 {
    address immutable SIGNER;

    constructor(address signer) {
        SIGNER = signer;
    }

    function isValidSignature(bytes32 hash, bytes calldata signature) external view returns (bytes4) {
        return ECDSA.recover(hash, signature) == SIGNER ? IERC1271.isValidSignature.selector : bytes4(0);
    }
}

contract DojangTest is Base {
    using SafeERC20 for IERC20;

    // ------------------------------------------------------------ the basic promise

    function test_fill_movesFundsWalletToWallet() public {
        Dojang.Mandate memory m = _mandate(USDT, WBTC, 100e6);
        uint256 usdtBefore = _bal(USDT, owner);
        uint256 wbtcBefore = _bal(WBTC, owner);

        (uint256 ownerOut, uint256 fee) = _fill(keeper, m, 100e6, 30);

        assertEq(usdtBefore - _bal(USDT, owner), 100e6, "owner paid exactly the amount sold");
        assertEq(_bal(WBTC, owner) - wbtcBefore, ownerOut, "owner received the proceeds");
        assertEq(_bal(WBTC, keeper), fee, "keeper received the fee");
        assertEq(fee, (ownerOut + fee) * 30 / 10_000, "fee is 0.30% of what was bought");
        assertGt(ownerOut, 0);
        // 100 USDT buys roughly 0.00165 WBTC at this block; a wide sanity range guards the decimals.
        assertGt(ownerOut, 100_000);
        assertLt(ownerOut, 250_000);
        _assertHoldsNothing();
        (uint256 spent, uint64 last) = dojang.budgetOf(owner, m.series, USDT);
        assertEq(spent, 100e6);
        assertEq(last, block.timestamp);
    }

    function test_fill_worksForEveryPoolAndDirection() public {
        address[3] memory assets = [WBTC, WETH, WHSK];
        uint256[3] memory sellAsset = [uint256(0.001e8), 0.05 ether, 500 ether];
        for (uint256 i = 0; i < 3; i++) {
            Dojang.Mandate memory buy = _mandate(USDT, assets[i], 50e6);
            buy.series = 10 + i;
            (uint256 got,) = _fill(keeper, buy, 50e6, 0);
            assertGt(got, 0);

            Dojang.Mandate memory sell = _mandate(assets[i], USDT, sellAsset[i]);
            sell.series = 20 + i;
            uint256 before = _bal(USDT, owner);
            (uint256 usdt,) = _fill(keeper, sell, sellAsset[i], 0);
            assertEq(_bal(USDT, owner) - before, usdt);
            assertGt(usdt, 20e6);
            assertLt(usdt, 120e6);
        }
        _assertHoldsNothing();
    }

    function test_hashMandate_matchesFieldByFieldEip712() public view {
        Dojang.Mandate memory m = _mandate(USDT, WBTC, 123e6);
        m.agent = agent;
        m.minSellPerFill = 7;
        m.minInterval = 3600;
        m.startRateE18 = 11;
        m.endRateE18 = 9;
        m.triggerKind = 1;
        m.triggerTick = -64_000;
        m.version = 5;
        bytes memory head = abi.encode(
            dojang.MANDATE_TYPEHASH(),
            m.owner,
            m.agent,
            m.sellToken,
            m.buyToken,
            m.poolFee,
            m.maxSell,
            m.maxSellPerFill,
            m.minSellPerFill,
            m.minInterval,
            m.validAfter
        );
        bytes memory tail = abi.encode(
            m.validUntil,
            m.startRateE18,
            m.endRateE18,
            m.twapWindow,
            m.maxTwapSlipTicks,
            m.triggerKind,
            m.triggerTick,
            m.maxFeeBps,
            m.series,
            m.version,
            m.intentHash
        );
        bytes32 domain = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("Dojang"),
                keccak256("1"),
                block.chainid,
                address(dojang)
            )
        );
        bytes32 expected = keccak256(abi.encodePacked("\x19\x01", domain, keccak256(bytes.concat(head, tail))));
        assertEq(dojang.hashMandate(m), expected);
        assertEq(block.chainid, 177);
    }

    // ------------------------------------------------------------ signatures

    function test_revert_whenAnyFieldIsChangedAfterSigning() public {
        Dojang.Mandate memory m = _mandate(USDT, WBTC, 100e6);
        bytes memory sig = _sign(m);
        m.maxSell = 1_000e6;
        vm.prank(keeper);
        vm.expectRevert(Dojang.BadSignature.selector);
        dojang.fill(m, sig, 100e6, 0, 0);
    }

    function test_revert_whenSignedBySomeoneElse() public {
        Dojang.Mandate memory m = _mandate(USDT, WBTC, 100e6);
        bytes memory sig = _signWith(m, 0xB0B);
        vm.prank(keeper);
        vm.expectRevert(Dojang.BadSignature.selector);
        dojang.fill(m, sig, 100e6, 0, 0);
    }

    function test_revert_whenSignatureIsForAnotherDeployment() public {
        Dojang other = new Dojang(IPermit2(PERMIT2), IV3Factory(FACTORY));
        Dojang.Mandate memory m = _mandate(USDT, WBTC, 100e6);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(ownerKey, other.hashMandate(m));
        vm.prank(keeper);
        vm.expectRevert(Dojang.BadSignature.selector);
        dojang.fill(m, abi.encodePacked(r, s, v), 100e6, 0, 0);
    }

    function test_contractWallet_signsThroughErc1271() public {
        Wallet wallet = new Wallet(owner);
        _fund(address(wallet), USDT, 500e6);
        _allow(address(wallet), USDT, 500e6);

        Dojang.Mandate memory m = _mandate(USDT, WETH, 200e6);
        m.owner = address(wallet);
        (uint256 out,) = _fill(keeper, m, 200e6, 0);
        assertEq(_bal(WETH, address(wallet)), out);
        assertEq(_bal(USDT, address(wallet)), 300e6);

        bytes memory bad = _signWith(m, 0xB0B);
        vm.prank(keeper);
        vm.expectRevert(Dojang.BadSignature.selector);
        dojang.fill(m, bad, 1e6, 0, 0);
    }

    // ------------------------------------------------------------ who may execute

    function test_agentMandate_onlyTheAgentExecutes() public {
        Dojang.Mandate memory m = _mandate(USDT, WBTC, 100e6);
        m.agent = agent;
        bytes memory sig = _sign(m);

        vm.prank(keeper);
        vm.expectRevert(Dojang.NotAuthorized.selector);
        dojang.fill(m, sig, 50e6, 0, 0);

        vm.prank(agent);
        dojang.fill(m, sig, 50e6, 0, 0);
    }

    function test_stopLoss_anyoneExecutesOnceThePoolTwapCrosses() public {
        // Sell 0.005 WBTC for USDT if the pool's 30-minute average price falls 3% from here.
        (int24 twapNow,) = dojang.poolTicks(WBTC, USDT, FEE, 1800);
        Dojang.Mandate memory m = _mandate(WBTC, USDT, 0.005e8);
        m.agent = agent;
        m.triggerKind = dojang.TRIGGER_AT_OR_BELOW();
        m.triggerTick = twapNow - 300;
        m.maxTwapSlipTicks = 0;
        m.startRateE18 = m.endRateE18 = _rate(0.005e8, _quote(WBTC, USDT, 0.005e8)) * 90 / 100; // floor 10% under
        bytes memory sig = _sign(m);

        vm.prank(keeper);
        vm.expectPartialRevert(Dojang.TriggerNotMet.selector);
        dojang.fill(m, sig, 0.005e8, 0, 0);

        // The market drops: someone sells 0.03 WBTC into the pool, and half an hour passes.
        _push(WBTC, USDT, 0.03e8);
        _skip(1);
        vm.prank(keeper);
        vm.expectPartialRevert(Dojang.TriggerNotMet.selector); // one block of a low price does not move a 30-minute TWAP
        dojang.fill(m, sig, 0.005e8, 0, 0);

        _skip(1800);
        (int24 twapLater,) = dojang.poolTicks(WBTC, USDT, FEE, 1800);
        assertLt(twapLater, m.triggerTick);
        uint256 before = _bal(USDT, owner);
        vm.prank(keeper);
        (uint256 out,) = dojang.fill(m, sig, 0.005e8, 0, 0);
        assertEq(_bal(USDT, owner) - before, out);
    }

    function test_stopLoss_theAgentMayActBeforeTheTrigger() public {
        (int24 twapNow,) = dojang.poolTicks(WBTC, USDT, FEE, 1800);
        Dojang.Mandate memory m = _mandate(WBTC, USDT, 0.005e8);
        m.agent = agent;
        m.triggerKind = dojang.TRIGGER_AT_OR_BELOW();
        m.triggerTick = twapNow - 300;
        m.maxTwapSlipTicks = 300; // selling 0.005 WBTC moves this thin pool about 1.3%
        bytes memory sig = _sign(m);

        vm.prank(keeper);
        vm.expectPartialRevert(Dojang.TriggerNotMet.selector);
        dojang.fill(m, sig, 0.005e8, 0, 0);

        uint256 before = _bal(USDT, owner);
        vm.prank(agent);
        (uint256 out,) = dojang.fill(m, sig, 0.005e8, 0, 0);
        assertEq(_bal(USDT, owner) - before, out);
    }

    function test_trigger_atOrAbove() public {
        (int24 twapNow,) = dojang.poolTicks(WBTC, USDT, FEE, 1800);
        Dojang.Mandate memory m = _mandate(WBTC, USDT, 0.005e8);
        m.triggerKind = dojang.TRIGGER_AT_OR_ABOVE();
        m.triggerTick = twapNow + 200;
        m.maxTwapSlipTicks = 1_000;
        bytes memory sig = _sign(m);
        vm.prank(keeper);
        vm.expectPartialRevert(Dojang.TriggerNotMet.selector);
        dojang.fill(m, sig, 0.005e8, 0, 0);

        _push(USDT, WBTC, 2_000e6); // buying pressure lifts WBTC
        _skip(1800);
        vm.prank(keeper);
        dojang.fill(m, sig, 0.005e8, 0, 0);
    }

    // ------------------------------------------------------------ price protection

    function test_limit_ownerNeverGetsLessThanTheSignedRate() public {
        uint256 market = _rate(100e6, _quote(USDT, WBTC, 100e6));
        Dojang.Mandate memory m = _mandate(USDT, WBTC, 100e6);
        m.maxTwapSlipTicks = 0;

        m.startRateE18 = m.endRateE18 = market * 1001 / 1000; // 0.1% better than the pool gives
        bytes memory sig = _sign(m);
        vm.prank(keeper);
        vm.expectPartialRevert(Dojang.BelowLimit.selector);
        dojang.fill(m, sig, 100e6, 0, 0);

        m.startRateE18 = m.endRateE18 = market * 999 / 1000;
        (uint256 out,) = _fill(keeper, m, 100e6, 0);
        assertGe(out * 1e18, 100e6 * m.startRateE18);
    }

    function test_executorFloor_tightensTheMandateAndNeverLoosensIt() public {
        uint256 quote = _quote(USDT, WBTC, 100e6);
        Dojang.Mandate memory m = _mandate(USDT, WBTC, 200e6);
        m.maxSellPerFill = 100e6;
        bytes memory sig = _sign(m);

        // The executor promises one unit more than the pool gives: nothing moves.
        vm.startPrank(keeper);
        vm.expectRevert(abi.encodeWithSelector(Dojang.BelowLimit.selector, quote, quote + 1));
        dojang.fill(m, sig, 100e6, 0, quote + 1);
        (uint256 out,) = dojang.fill(m, sig, 100e6, 0, quote);
        vm.stopPrank();
        assertEq(out, quote);

        // A promise below the mandate's own floor changes nothing: the mandate's floor still applies.
        Dojang.Mandate memory floored = _mandate(USDT, WBTC, 100e6);
        floored.series = 2;
        floored.startRateE18 = floored.endRateE18 = _rate(100e6, quote) * 2;
        bytes memory sigF = _sign(floored);
        vm.prank(keeper);
        vm.expectPartialRevert(Dojang.BelowLimit.selector);
        dojang.fill(floored, sigF, 100e6, 0, 1);
    }

    function test_limit_countsTheExecutorFeeAgainstTheOwnerFloor() public {
        uint256 market = _rate(100e6, _quote(USDT, WBTC, 100e6));
        Dojang.Mandate memory m = _mandate(USDT, WBTC, 100e6);
        m.startRateE18 = m.endRateE18 = market * 9990 / 10_000; // 10 bps of room
        bytes memory sig = _sign(m);
        vm.prank(keeper);
        vm.expectPartialRevert(Dojang.BelowLimit.selector);
        dojang.fill(m, sig, 100e6, 30, 0); // a 30 bps fee would eat through the floor
        vm.prank(keeper);
        dojang.fill(m, sig, 100e6, 5, 0);
    }

    function test_decayingRate_fillsOnlyOnceTheRateReachesTheMarket() public {
        uint256 market = _rate(100e6, _quote(USDT, WBTC, 100e6));
        Dojang.Mandate memory m = _mandate(USDT, WBTC, 100e6);
        m.maxTwapSlipTicks = 0;
        m.startRateE18 = market * 102 / 100;
        m.endRateE18 = market * 98 / 100;
        m.validUntil = m.validAfter + 4000;
        bytes memory sig = _sign(m);

        assertEq(dojang.rateAt(m, m.validAfter), m.startRateE18);
        assertEq(dojang.rateAt(m, m.validUntil), m.endRateE18);
        assertApproxEqAbs(dojang.rateAt(m, m.validAfter + 2000), market, market / 1e9);

        _skip(1000); // rate is still 1% above the market
        vm.prank(keeper);
        vm.expectPartialRevert(Dojang.BelowLimit.selector);
        dojang.fill(m, sig, 100e6, 0, 0);

        _skip(1100); // just past the crossing
        vm.prank(keeper);
        (uint256 out,) = dojang.fill(m, sig, 100e6, 0, 0);
        assertGe(out * 1e18, 100e6 * dojang.rateAt(m, block.timestamp));
    }

    function test_twapBand_blocksAFillAtAPushedPrice() public {
        Dojang.Mandate memory m = _mandate(USDT, WBTC, 100e6);
        m.agent = agent; // even the named agent cannot get around the band
        m.maxTwapSlipTicks = 50; // 0.5%
        bytes memory sig = _sign(m);

        uint256 snap = vm.snapshotState();
        vm.prank(agent);
        (uint256 fair,) = dojang.fill(m, sig, 100e6, 0, 0);
        vm.revertToState(snap);

        // Same block: the price of WBTC is pushed up 5% right before the owner's buy.
        _push(USDT, WBTC, 1_200e6);
        vm.prank(agent);
        vm.expectPartialRevert(Dojang.TwapBandExceeded.selector);
        dojang.fill(m, sig, 100e6, 0, 0);

        // Without the band the same fill would have gone through at a visibly worse price.
        Dojang.Mandate memory loose = _mandate(USDT, WBTC, 100e6);
        loose.maxTwapSlipTicks = 0;
        loose.startRateE18 = loose.endRateE18 = 1;
        loose.series = 2;
        (uint256 robbed,) = _fill(keeper, loose, 100e6, 0);
        assertLt(robbed, fair * 97 / 100);
    }

    function test_revert_whenAMandateHasNoPriceProtection() public {
        Dojang.Mandate memory m = _mandate(USDT, WBTC, 100e6);
        m.maxTwapSlipTicks = 0;
        bytes memory sig = _sign(m);
        vm.prank(keeper);
        vm.expectRevert(Dojang.Unprotected.selector);
        dojang.fill(m, sig, 100e6, 0, 0);

        m.startRateE18 = 1e15; // a floor that decays to nothing is no floor
        sig = _sign(m);
        vm.prank(keeper);
        vm.expectRevert(Dojang.Unprotected.selector);
        dojang.fill(m, sig, 100e6, 0, 0);

        m.startRateE18 = 0;
        m.maxTwapSlipTicks = 1_001; // a band wider than about 10% is no band either
        sig = _sign(m);
        vm.prank(keeper);
        vm.expectRevert(Dojang.Unprotected.selector);
        dojang.fill(m, sig, 100e6, 0, 0);
    }

    // ------------------------------------------------------------ size, pace, time

    function test_budget_capsTotalAndPerFill() public {
        Dojang.Mandate memory m = _mandate(USDT, WBTC, 100e6);
        m.maxSellPerFill = 40e6;
        m.minSellPerFill = 30e6;
        bytes memory sig = _sign(m);

        vm.startPrank(keeper);
        vm.expectRevert(Dojang.BadAmount.selector);
        dojang.fill(m, sig, 41e6, 0, 0); // above the per-fill cap
        vm.expectRevert(Dojang.BadAmount.selector);
        dojang.fill(m, sig, 10e6, 0, 0); // below the per-fill floor
        vm.expectRevert(Dojang.BadAmount.selector);
        dojang.fill(m, sig, 0, 0, 0);

        dojang.fill(m, sig, 40e6, 0, 0);
        dojang.fill(m, sig, 40e6, 0, 0);
        vm.expectRevert(abi.encodeWithSelector(Dojang.BudgetExceeded.selector, 20e6));
        dojang.fill(m, sig, 30e6, 0, 0);
        dojang.fill(m, sig, 20e6, 0, 0); // the remainder may be smaller than the floor
        vm.expectRevert(abi.encodeWithSelector(Dojang.BudgetExceeded.selector, 0));
        dojang.fill(m, sig, 1, 0, 0);
        vm.stopPrank();

        assertEq(_bal(USDT, owner), 10_000e6 - 100e6);
    }

    function test_interval_spacesFills() public {
        Dojang.Mandate memory m = _mandate(USDT, WBTC, 100e6);
        m.maxSellPerFill = 25e6;
        m.minInterval = 3600;
        bytes memory sig = _sign(m);

        vm.startPrank(keeper);
        dojang.fill(m, sig, 25e6, 0, 0);
        uint256 next = block.timestamp + 3600;
        vm.expectRevert(abi.encodeWithSelector(Dojang.TooSoon.selector, next));
        dojang.fill(m, sig, 25e6, 0, 0);
        vm.stopPrank();

        _skip(3599);
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(Dojang.TooSoon.selector, next));
        dojang.fill(m, sig, 25e6, 0, 0);

        _skip(1);
        vm.prank(keeper);
        dojang.fill(m, sig, 25e6, 0, 0);
    }

    function test_validityWindow() public {
        Dojang.Mandate memory m = _mandate(USDT, WBTC, 100e6);
        m.validAfter = uint64(block.timestamp + 100);
        m.validUntil = uint64(block.timestamp + 200);
        bytes memory sig = _sign(m);

        vm.prank(keeper);
        vm.expectRevert(Dojang.NotYetValid.selector);
        dojang.fill(m, sig, 10e6, 0, 0);

        _skip(100);
        vm.prank(keeper);
        dojang.fill(m, sig, 10e6, 0, 0);

        _skip(101);
        vm.prank(keeper);
        vm.expectRevert(Dojang.Expired.selector);
        dojang.fill(m, sig, 10e6, 0, 0);
    }

    function test_fee_isCappedByTheMandateAndByTheContract() public {
        Dojang.Mandate memory m = _mandate(USDT, WBTC, 100e6);
        m.maxFeeBps = 20;
        bytes memory sig = _sign(m);
        vm.prank(keeper);
        vm.expectRevert(Dojang.FeeTooHigh.selector);
        dojang.fill(m, sig, 10e6, 21, 0);

        m.maxFeeBps = 101; // above the contract's own ceiling of 1%
        sig = _sign(m);
        vm.prank(keeper);
        vm.expectRevert(Dojang.BadMandate.selector);
        dojang.fill(m, sig, 10e6, 0, 0);
    }

    // ------------------------------------------------------------ replacing and revoking

    function test_newVersion_replacesTheOldOneAndKeepsTheBudget() public {
        Dojang.Mandate memory v0 = _mandate(USDT, WBTC, 100e6);
        bytes memory sig0 = _sign(v0);
        vm.prank(keeper);
        dojang.fill(v0, sig0, 40e6, 0, 0);

        Dojang.Mandate memory v1 = _mandate(USDT, WBTC, 100e6);
        v1.version = 1;
        v1.maxSellPerFill = 10e6;
        bytes memory sig1 = _sign(v1);

        vm.expectEmit(true, true, false, true);
        emit Dojang.Activated(owner, v1.series, 1, dojang.hashMandate(v1));
        dojang.activate(v1, sig1); // sent by a stranger: the owner pays no gas

        vm.startPrank(keeper);
        vm.expectRevert(Dojang.Superseded.selector);
        dojang.fill(v0, sig0, 10e6, 0, 0);
        vm.expectRevert(Dojang.BadAmount.selector);
        dojang.fill(v1, sig1, 40e6, 0, 0); // the new per-fill cap applies
        dojang.fill(v1, sig1, 10e6, 0, 0);
        vm.stopPrank();

        (uint256 spent,) = dojang.budgetOf(owner, v1.series, USDT);
        assertEq(spent, 50e6, "the series budget carries over");
        vm.expectRevert(Dojang.Superseded.selector);
        dojang.activate(v1, sig1);
    }

    function test_fillingANewerVersion_alsoRetiresTheOldOne() public {
        Dojang.Mandate memory v0 = _mandate(USDT, WBTC, 100e6);
        Dojang.Mandate memory v3 = _mandate(USDT, WBTC, 100e6);
        v3.version = 3;
        _fill(keeper, v3, 10e6, 0);
        assertEq(dojang.liveVersion(owner, v0.series), 3);
        bytes memory sig0 = _sign(v0);
        vm.prank(keeper);
        vm.expectRevert(Dojang.Superseded.selector);
        dojang.fill(v0, sig0, 10e6, 0, 0);
    }

    function test_cancelWithASignature_noGasForTheOwner() public {
        Dojang.Mandate memory v0 = _mandate(USDT, WBTC, 100e6);
        bytes memory sig0 = _sign(v0);
        Dojang.Mandate memory tombstone = _mandate(USDT, WBTC, 0);
        tombstone.version = 1;
        bytes memory sigT = _sign(tombstone);

        vm.prank(agent);
        dojang.activate(tombstone, sigT);

        vm.startPrank(keeper);
        vm.expectRevert(Dojang.Superseded.selector);
        dojang.fill(v0, sig0, 10e6, 0, 0);
        vm.expectRevert(abi.encodeWithSelector(Dojang.BudgetExceeded.selector, 0));
        dojang.fill(tombstone, sigT, 1, 0, 0);
        vm.stopPrank();
    }

    function test_revoke_killsTheSeriesForGood() public {
        Dojang.Mandate memory v0 = _mandate(USDT, WBTC, 100e6);
        Dojang.Mandate memory v9 = _mandate(USDT, WBTC, 100e6);
        v9.version = 9;
        bytes memory sig0 = _sign(v0);
        bytes memory sig9 = _sign(v9);

        vm.prank(owner);
        dojang.revoke(v0.series);

        vm.startPrank(keeper);
        vm.expectRevert(Dojang.Superseded.selector);
        dojang.fill(v0, sig0, 10e6, 0, 0);
        vm.expectRevert(Dojang.Superseded.selector);
        dojang.fill(v9, sig9, 10e6, 0, 0);
        vm.expectRevert(Dojang.Superseded.selector);
        dojang.activate(v9, sig9);
        vm.stopPrank();

        // other series of the same owner are untouched
        Dojang.Mandate memory other = _mandate(USDT, WBTC, 100e6);
        other.series = 2;
        _fill(keeper, other, 10e6, 0);
    }

    function test_revert_activateWithABadSignature() public {
        Dojang.Mandate memory v1 = _mandate(USDT, WBTC, 100e6);
        v1.version = 1;
        bytes memory bad = _signWith(v1, 0xB0B);
        vm.expectRevert(Dojang.BadSignature.selector);
        dojang.activate(v1, bad);
    }

    function test_highestVersionIsReservedForRevocation() public {
        // Revoking marks a series with the highest version number, so no mandate may carry that number:
        // otherwise it could run once on a fresh series, or survive a revocation.
        Dojang.Mandate memory top = _mandate(USDT, WBTC, 100e6);
        top.version = type(uint256).max;
        bytes memory sig = _sign(top);
        vm.prank(keeper);
        vm.expectRevert(Dojang.BadMandate.selector);
        dojang.fill(top, sig, 10e6, 0, 0);
        vm.expectRevert(Dojang.BadMandate.selector);
        dojang.activate(top, sig);

        vm.prank(owner);
        dojang.revoke(top.series);
        vm.prank(keeper);
        vm.expectRevert(Dojang.BadMandate.selector);
        dojang.fill(top, sig, 10e6, 0, 0);
    }

    function test_seriesCarriesOneMandateAtATime() public {
        Dojang.Mandate memory a = _mandate(USDT, WBTC, 100e6);
        Dojang.Mandate memory b = _mandate(USDT, WETH, 100e6); // same series, same version, other terms
        bytes memory sigA = _sign(a);
        bytes memory sigB = _sign(b);

        vm.startPrank(keeper);
        dojang.fill(a, sigA, 10e6, 0, 0);
        assertEq(dojang.liveDigest(owner, a.series), dojang.hashMandate(a));
        vm.expectRevert(Dojang.Superseded.selector);
        dojang.fill(b, sigB, 10e6, 0, 0);
        dojang.fill(a, sigA, 10e6, 0, 0);
        vm.stopPrank();
    }

    function test_activate_canChooseTheFirstMandateOfAFreshSeries() public {
        // Two mandates signed for the same new series. Putting one in force settles which one it is,
        // before either has executed.
        Dojang.Mandate memory a = _mandate(USDT, WBTC, 100e6);
        Dojang.Mandate memory b = _mandate(USDT, WETH, 100e6);
        bytes memory sigA = _sign(a);
        bytes memory sigB = _sign(b);

        vm.expectEmit(true, true, false, true);
        emit Dojang.Activated(owner, b.series, 0, dojang.hashMandate(b));
        dojang.activate(b, sigB);
        assertEq(dojang.liveDigest(owner, b.series), dojang.hashMandate(b));

        vm.expectRevert(Dojang.Superseded.selector); // already in force
        dojang.activate(b, sigB);
        vm.expectRevert(Dojang.Superseded.selector); // the series is taken
        dojang.activate(a, sigA);
        vm.startPrank(keeper);
        vm.expectRevert(Dojang.Superseded.selector);
        dojang.fill(a, sigA, 10e6, 0, 0);
        dojang.fill(b, sigB, 10e6, 0, 0);
        vm.stopPrank();
    }

    function test_signedCancellation_alsoStopsAnotherMandateOfItsVersion() public {
        Dojang.Mandate memory v0 = _mandate(USDT, WBTC, 100e6);
        _fill(keeper, v0, 10e6, 0);

        // The owner signs a replacement and, later, a cancellation with the same version number.
        Dojang.Mandate memory replacement = _mandate(USDT, WBTC, 500e6);
        replacement.version = 1;
        Dojang.Mandate memory cancellation = _mandate(USDT, WBTC, 0);
        cancellation.version = 1;
        bytes memory sigR = _sign(replacement);
        bytes memory sigC = _sign(cancellation);

        dojang.activate(cancellation, sigC);
        vm.prank(keeper);
        vm.expectRevert(Dojang.Superseded.selector);
        dojang.fill(replacement, sigR, 10e6, 0, 0);
        vm.expectRevert(Dojang.Superseded.selector);
        dojang.activate(replacement, sigR);
    }

    // ------------------------------------------------------------ the pool oracle is used only when needed

    function test_floorOnlyMandate_neverReadsThePoolHistory() public {
        Dojang.Mandate memory m = _mandate(USDT, WBTC, 100e6);
        m.maxTwapSlipTicks = 0;
        m.startRateE18 = m.endRateE18 = _rate(100e6, _quote(USDT, WBTC, 100e6)) * 99 / 100;
        m.twapWindow = 4_000_000_000; // far longer than the pool has existed: reading it would revert
        _fill(keeper, m, 100e6, 0);
    }

    function test_agentActingAheadOfATrigger_neverReadsThePoolHistory() public {
        Dojang.Mandate memory m = _mandate(WBTC, USDT, 0.001e8);
        m.agent = agent;
        m.maxTwapSlipTicks = 0;
        m.startRateE18 = m.endRateE18 = _rate(0.001e8, _quote(WBTC, USDT, 0.001e8)) * 95 / 100;
        m.triggerKind = dojang.TRIGGER_AT_OR_BELOW();
        m.triggerTick = 1;
        m.twapWindow = 4_000_000_000;
        bytes memory sig = _sign(m);

        vm.prank(keeper);
        vm.expectRevert(); // the pool cannot answer for that window, so nobody else gets in
        dojang.fill(m, sig, 0.001e8, 0, 0);
        vm.prank(agent);
        dojang.fill(m, sig, 0.001e8, 0, 0);
    }

    function test_risingRate_roundsUpForTheOwner() public view {
        Dojang.Mandate memory m = _mandate(USDT, WBTC, 100e6);
        m.startRateE18 = 1;
        m.endRateE18 = 2;
        m.validUntil = m.validAfter + 1000;
        assertEq(dojang.rateAt(m, m.validAfter + 1), 2);
        assertEq(dojang.rateAt(m, m.validAfter + 500), 2);
        m.startRateE18 = 2;
        m.endRateE18 = 1;
        assertEq(dojang.rateAt(m, m.validAfter + 500), 2);
        assertEq(dojang.rateAt(m, m.validAfter + 999), 2);
        assertEq(dojang.rateAt(m, m.validUntil), 1);
    }

    // ------------------------------------------------------------ the Permit2 allowance

    function test_permit2Allowance_isTheOuterLimit() public {
        _allow(owner, USDT, 30e6); // the owner's allowance to Dojang: 30 USDT in total
        Dojang.Mandate memory m = _mandate(USDT, WBTC, 100e6);
        bytes memory sig = _sign(m);

        vm.startPrank(keeper);
        vm.expectRevert(); // Permit2: InsufficientAllowance
        dojang.fill(m, sig, 31e6, 0, 0);
        dojang.fill(m, sig, 30e6, 0, 0);
        vm.expectRevert();
        dojang.fill(m, sig, 1e6, 0, 0);
        vm.stopPrank();
        (uint160 left,,) = IPermit2(PERMIT2).allowance(owner, USDT, address(dojang));
        assertEq(left, 0);
    }

    function test_permit2Allowance_expires() public {
        vm.prank(owner);
        IPermit2Full(PERMIT2).approve(USDT, address(dojang), 500e6, uint48(block.timestamp + 3600));
        Dojang.Mandate memory m = _mandate(USDT, WBTC, 100e6);
        bytes memory sig = _sign(m);
        vm.prank(keeper);
        dojang.fill(m, sig, 10e6, 0, 0);
        _skip(3601);
        vm.prank(keeper);
        vm.expectRevert(); // Permit2: AllowanceExpired
        dojang.fill(m, sig, 10e6, 0, 0);
    }

    function test_fillWithPermit_ownerSendsNoTransactionForTheAllowance() public {
        vm.prank(owner);
        IPermit2Full(PERMIT2).approve(USDT, address(dojang), 0, 0); // start with no allowance
        (IPermit2.PermitSingle memory permit, bytes memory permitSig) = _signPermit(USDT, 200e6, 0);
        Dojang.Mandate memory m = _mandate(USDT, WBTC, 100e6);
        bytes memory sig = _sign(m);

        vm.prank(keeper);
        vm.expectRevert(); // no allowance yet
        dojang.fill(m, sig, 50e6, 0, 0);

        vm.prank(keeper);
        dojang.fillWithPermit(m, sig, 50e6, 0, 0, permit, permitSig);
        (uint160 left,,) = IPermit2(PERMIT2).allowance(owner, USDT, address(dojang));
        assertEq(left, 150e6);

        // Submitting the same permit again fails inside Permit2 and must not block the fill.
        vm.prank(keeper);
        dojang.fillWithPermit(m, sig, 50e6, 0, 0, permit, permitSig);
    }

    function test_fillWithPermit_passesOnOnlyAnAllowanceForThisContract() public {
        // The owner once signed an allowance for someone else. Handing it to fillWithPermit must not
        // put it in force as a side effect.
        (IPermit2.PermitSingle memory other, bytes memory otherSig) = _signPermitFor(USDT, 200e6, 0, keeper);
        Dojang.Mandate memory m = _mandate(USDT, WBTC, 100e6);
        bytes memory sig = _sign(m);
        vm.prank(keeper);
        dojang.fillWithPermit(m, sig, 50e6, 0, 0, other, otherSig); // runs on the standing allowance
        (uint160 theirs,,) = IPermit2(PERMIT2).allowance(owner, USDT, keeper);
        assertEq(theirs, 0);
    }

    function test_fillWithPermit_survivesAFrontRunPermit() public {
        vm.prank(owner);
        IPermit2Full(PERMIT2).approve(USDT, address(dojang), 0, 0);
        (IPermit2.PermitSingle memory permit, bytes memory permitSig) = _signPermit(USDT, 200e6, 0);
        Dojang.Mandate memory m = _mandate(USDT, WBTC, 100e6);
        bytes memory sig = _sign(m);

        vm.prank(whale);
        IPermit2(PERMIT2).permit(owner, permit, permitSig);
        vm.prank(keeper);
        dojang.fillWithPermit(m, sig, 50e6, 0, 0, permit, permitSig);
    }

    // ------------------------------------------------------------ nothing else can move funds

    function test_revert_callbackCalledDirectly() public {
        vm.expectRevert(Dojang.NotPool.selector);
        dojang.uniswapV3SwapCallback(int256(100e6), -1, "");
        vm.prank(_pool(USDT, WBTC));
        vm.expectRevert(Dojang.NotPool.selector); // even the real pool, outside a fill
        dojang.uniswapV3SwapCallback(int256(100e6), -1, "");
    }

    function test_revert_whenThePoolDoesNotExist() public {
        Dojang.Mandate memory m = _mandate(USDT, WBTC, 100e6);
        m.poolFee = 500;
        bytes memory sig = _sign(m);
        vm.prank(keeper);
        vm.expectRevert(Dojang.NoPool.selector);
        dojang.fill(m, sig, 10e6, 0, 0);
    }

    function test_revert_malformedMandates() public {
        Dojang.Mandate memory m = _mandate(USDT, WBTC, 100e6);
        m.validUntil = m.validAfter;
        _expectBadMandate(m);

        m = _mandate(USDT, WBTC, 100e6);
        m.triggerKind = 3;
        _expectBadMandate(m);

        m = _mandate(USDT, WBTC, 100e6);
        m.twapWindow = 299;
        _expectBadMandate(m);
    }

    function testFuzz_ownerAlwaysGetsTheFloorAndTheContractKeepsNothing(uint256 amount, uint16 feeBps, uint16 roomBps)
        public
    {
        amount = bound(amount, 1e6, 2_000e6);
        feeBps = uint16(bound(feeBps, 0, 100));
        roomBps = uint16(bound(roomBps, 0, 300));
        uint256 market = _rate(amount, _quote(USDT, WETH, amount));

        Dojang.Mandate memory m = _mandate(USDT, WETH, amount);
        m.maxFeeBps = 100;
        m.maxTwapSlipTicks = 0;
        m.startRateE18 = m.endRateE18 = market * (10_000 - roomBps) / 10_000;
        bytes memory sig = _sign(m);
        uint256 usdtBefore = _bal(USDT, owner);
        uint256 wethBefore = _bal(WETH, owner);

        vm.prank(keeper);
        try dojang.fill(m, sig, amount, feeBps, 0) returns (uint256 ownerOut, uint256 fee) {
            assertEq(usdtBefore - _bal(USDT, owner), amount);
            assertEq(_bal(WETH, owner) - wethBefore, ownerOut);
            assertEq(_bal(WETH, keeper), fee);
            assertGe(ownerOut * 1e18, amount * m.startRateE18);
            assertLe(fee * 10_000, (ownerOut + fee) * feeBps);
        } catch (bytes memory reason) {
            assertEq(bytes4(reason), Dojang.BelowLimit.selector, "the only acceptable failure");
            assertEq(_bal(USDT, owner), usdtBefore);
            assertEq(_bal(WETH, owner), wethBefore);
        }
        _assertHoldsNothing();
    }

    // ------------------------------------------------------------ helpers

    function _expectBadMandate(Dojang.Mandate memory m) internal {
        bytes memory sig = _sign(m);
        vm.prank(keeper);
        vm.expectRevert(Dojang.BadMandate.selector);
        dojang.fill(m, sig, 10e6, 0, 0);
    }

    function _assertHoldsNothing() internal view {
        assertEq(_bal(USDT, address(dojang)), 0);
        assertEq(_bal(WBTC, address(dojang)), 0);
        assertEq(_bal(WETH, address(dojang)), 0);
        assertEq(_bal(WHSK, address(dojang)), 0);
    }

    function _signPermit(address token, uint160 amount, uint48 nonce)
        internal
        view
        returns (IPermit2.PermitSingle memory permit, bytes memory signature)
    {
        return _signPermitFor(token, amount, nonce, address(dojang));
    }

    function _signPermitFor(address token, uint160 amount, uint48 nonce, address spender)
        internal
        view
        returns (IPermit2.PermitSingle memory permit, bytes memory signature)
    {
        permit.details = IPermit2.PermitDetails(token, amount, uint48(block.timestamp + 7 days), nonce);
        permit.spender = spender;
        permit.sigDeadline = block.timestamp + 1 hours;
        bytes32 detailsHash = keccak256(
            abi.encode(
                keccak256("PermitDetails(address token,uint160 amount,uint48 expiration,uint48 nonce)"), permit.details
            )
        );
        bytes32 structHash = keccak256(
            abi.encode(
                keccak256(
                    "PermitSingle(PermitDetails details,address spender,uint256 sigDeadline)PermitDetails(address token,uint160 amount,uint48 expiration,uint48 nonce)"
                ),
                detailsHash,
                permit.spender,
                permit.sigDeadline
            )
        );
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", IPermit2Full(PERMIT2).DOMAIN_SEPARATOR(), structHash));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(ownerKey, digest);
        signature = abi.encodePacked(r, s, v);
    }
}
