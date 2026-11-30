// SPDX-License-Identifier: MIT
pragma solidity 0.8.34;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {IPermit2, IV3Factory, IV3Pool} from "./interfaces/IExternal.sol";

/// @title Dojang: signed trading mandates settled on HSKSwap
/// @notice A trading agent normally asks you to deposit into a vault it controls. Dojang asks for a
///         signature instead. The owner signs a Mandate (EIP-712) that says what may be sold for what,
///         how much, how often, at what price and until when, and gives this contract a capped,
///         expiring Permit2 allowance. The tokens stay in the owner's wallet. For each execution the
///         contract pulls exactly the amount being sold, swaps it in the HSKSwap pool and sends the
///         proceeds straight back to the owner, all in one transaction. If any term of the mandate
///         is not met, the transaction reverts and nothing moves.
///
///         Who may execute:
///         - `agent` set, no trigger: only the agent, when it decides to (inside the mandate's limits).
///         - `agent` zero, no trigger: anyone, as soon as the terms can be met (limit orders,
///           scheduled buys).
///         - a trigger set: the agent, if one is named, as above; anyone else only once the pool's own
///           time-weighted price has crossed the trigger. A stop-loss therefore still works if the
///           agent is offline.
///
///         A series, an id the owner picks, carries one mandate at a time. Signing a higher version
///         replaces it, a version of zero size cancels it, and `revoke` ends the series for good.
///
///         There is no owner, no admin, no upgrade path and no pause. A fill leaves nothing behind in
///         this contract. The most a broken or hostile executor can take is bounded twice: by the
///         mandate, enforced here, and by the Permit2 allowance, enforced by Permit2.
///
///         Limits of what is enforced here, stated plainly:
///         - Price terms are checked against the HSKSwap pool named in the mandate. The band and the
///           trigger use that pool's own time-weighted price, which is only as honest as the pool is
///           liquid and traded. A price floor (`startRateE18`, `endRateE18`) does not depend on it.
///         - The contract rejects a mandate with no price protection at all. It cannot tell whether
///           a floor that was signed is a sensible one.
///         - Tokens must move the amount they are told to. The owner's balances are measured around
///           each fill, so a token that takes a cut makes the fill revert rather than short the owner.
contract Dojang is EIP712, ReentrancyGuardTransient {
    using SafeERC20 for IERC20;

    /// @notice What the owner signs.
    /// @dev Every member is a static type, so the ABI encoding of the struct is exactly the EIP-712
    ///      `encodeData`. Rates and ticks are in raw token units ("buy token per sell token").
    struct Mandate {
        address owner; // wallet the sold tokens come from and the bought tokens go to
        address agent; // the only address that may execute at will; zero means nobody has that right
        address sellToken;
        address buyToken;
        uint24 poolFee; // fee tier of the HSKSwap pool to trade in
        uint256 maxSell; // total sellToken this mandate series may sell
        uint256 maxSellPerFill; // most that one execution may sell
        uint256 minSellPerFill; // least that one execution may sell (the final remainder may be smaller)
        uint32 minInterval; // seconds that must pass between executions
        uint64 validAfter;
        uint64 validUntil;
        uint256 startRateE18; // owner must receive >= sold * rate / 1e18; the rate moves linearly
        uint256 endRateE18; //   from startRate at validAfter to endRate at validUntil
        uint32 twapWindow; // seconds of pool history used for the band and the trigger
        uint24 maxTwapSlipTicks; // after the swap the pool may be at most this many ticks worse than its TWAP; 0 = off
        uint8 triggerKind; // 0 none, 1 TWAP at or below triggerTick, 2 TWAP at or above triggerTick
        int24 triggerTick; // tick of the buy-per-sell price
        uint16 maxFeeBps; // most the executor may keep, in basis points of the bought tokens
        uint256 series; // owner-chosen id; a mandate with a higher version replaces lower ones of its series
        uint256 version;
        bytes32 intentHash; // hash of the plain-language instruction the agent is asked to follow
    }

    /// @dev Spending record of one (owner, series, sellToken).
    struct Budget {
        uint192 spent;
        uint64 lastFill;
    }

    /// @dev Working values of one fill. Kept in memory to spare the stack.
    struct Outcome {
        address pool;
        bool zeroForOne;
        int256 twapSum; // sum of the buy-per-sell tick over the window: average tick times window
        int24 twapTick; // the same as a whole tick, rounded down, for the event
        int24 tickAfter;
        uint256 bought;
        uint256 minOut;
        uint256 sellBefore;
        uint256 buyBefore;
    }

    bytes32 public constant MANDATE_TYPEHASH = keccak256(
        "Mandate(address owner,address agent,address sellToken,address buyToken,uint24 poolFee,uint256 maxSell,uint256 maxSellPerFill,uint256 minSellPerFill,uint32 minInterval,uint64 validAfter,uint64 validUntil,uint256 startRateE18,uint256 endRateE18,uint32 twapWindow,uint24 maxTwapSlipTicks,uint8 triggerKind,int24 triggerTick,uint16 maxFeeBps,uint256 series,uint256 version,bytes32 intentHash)"
    );

    uint8 public constant TRIGGER_NONE = 0;
    uint8 public constant TRIGGER_AT_OR_BELOW = 1;
    uint8 public constant TRIGGER_AT_OR_ABOVE = 2;

    /// @notice Hard ceiling on the executor fee (1%), whatever the mandate says.
    uint16 public constant MAX_FEE_BPS = 100;
    /// @notice Shortest pool history accepted for the band and the trigger.
    uint32 public constant MIN_TWAP_WINDOW = 300;
    /// @notice Widest TWAP band (about 10%) that a mandate without a price floor may rely on.
    uint24 public constant MAX_UNFLOORED_SLIP_TICKS = 1_000;

    uint256 private constant RATE_SCALE = 1e18;
    uint256 private constant BPS = 10_000;
    uint256 private constant REVOKED = type(uint256).max;
    /// @dev Uniswap V3 price bounds; a swap with a limit just inside them never stops early on price.
    uint160 private constant MIN_SQRT_RATIO = 4295128739;
    uint160 private constant MAX_SQRT_RATIO = 1461446703485210103287273052203988822378723970342;

    IPermit2 public immutable PERMIT2;
    IV3Factory public immutable FACTORY;

    /// @notice Lowest version of each series that may still execute. The maximum value means revoked.
    mapping(address owner => mapping(uint256 series => uint256 version)) public liveVersion;
    /// @notice The one mandate of that version that may execute: the first of its version to be
    ///         executed or put in force. A series therefore carries one mandate at a time.
    mapping(address owner => mapping(uint256 series => bytes32 digest)) public liveDigest;
    mapping(bytes32 budgetKey => Budget) private _budgets;

    // Set only while a fill is waiting for the pool to collect its payment.
    address private transient _payPool;
    address private transient _payOwner;
    address private transient _payToken;
    uint256 private transient _payAmount;

    event Filled(
        bytes32 indexed digest,
        address indexed owner,
        address indexed executor,
        address sellToken,
        address buyToken,
        uint256 sold,
        uint256 ownerOut,
        uint256 fee,
        uint256 minOut,
        int24 twapTick,
        int24 tickAfter
    );
    event Activated(address indexed owner, uint256 indexed series, uint256 version, bytes32 digest);
    event Revoked(address indexed owner, uint256 indexed series);

    error NotAContract();
    error BadSignature();
    error BadMandate();
    error Unprotected();
    error NotYetValid();
    error Expired();
    error Superseded();
    error NotAuthorized();
    error TriggerNotMet(int24 twapTick, int24 triggerTick);
    error BadAmount();
    error BudgetExceeded(uint256 remaining);
    error TooSoon(uint256 nextFillAt);
    error FeeTooHigh();
    error NoPool();
    error NotPool();
    error PartialSwap();
    error BelowLimit(uint256 ownerOut, uint256 minOut);
    error TwapBandExceeded(int24 tickAfter, int24 twapTick);
    error Overdrawn();

    constructor(IPermit2 permit2, IV3Factory factory) EIP712("Dojang", "1") {
        if (address(permit2).code.length == 0 || address(factory).code.length == 0) revert NotAContract();
        PERMIT2 = permit2;
        FACTORY = factory;
    }

    // ------------------------------------------------------------------ execution

    /// @notice Execute part of a mandate: sell `sellAmount` of the owner's sellToken in the pool and
    ///         send the proceeds, minus the executor fee, to the owner.
    /// @param m the mandate exactly as signed
    /// @param signature the owner's EIP-712 signature (an EOA signature, or ERC-1271 for a contract wallet)
    /// @param sellAmount how much sellToken to sell now
    /// @param feeBps the fee the caller takes, at most `m.maxFeeBps`
    /// @param minOwnerOut the least the owner must receive from this execution, on the caller's own
    ///        word. It can only tighten the mandate's floor. An agent sets it so that a trade it decided
    ///        on at one price cannot land at a worse one.
    /// @return ownerOut buyToken sent to the owner
    /// @return fee buyToken sent to the caller
    function fill(Mandate calldata m, bytes calldata signature, uint256 sellAmount, uint16 feeBps, uint256 minOwnerOut)
        public
        nonReentrant
        returns (uint256 ownerOut, uint256 fee)
    {
        bytes32 digest = _verify(m, signature);
        _checkTerms(m, digest, sellAmount, feeBps);
        return _settle(m, digest, sellAmount, feeBps, minOwnerOut);
    }

    /// @notice Same as `fill`, but first hands the owner's signed Permit2 allowance to Permit2, so the
    ///         owner never has to send a transaction for it.
    /// @dev Only an allowance for this mandate's token and for this contract is passed on. It is
    ///      submitted best-effort: if someone already submitted it, or it is not usable, `fill` proceeds
    ///      on whatever allowance Permit2 holds, and fails there if that is not enough. An allowance
    ///      signed with an expiration of zero lasts one block by Permit2's rule, so anyone who submits
    ///      it a block early leaves nothing to fill on: sign an expiry in the future.
    function fillWithPermit(
        Mandate calldata m,
        bytes calldata signature,
        uint256 sellAmount,
        uint16 feeBps,
        uint256 minOwnerOut,
        IPermit2.PermitSingle calldata permit,
        bytes calldata permitSignature
    ) external returns (uint256 ownerOut, uint256 fee) {
        if (permit.details.token == m.sellToken && permit.spender == address(this)) {
            try PERMIT2.permit(m.owner, permit, permitSignature) {} catch {}
        }
        return fill(m, signature, sellAmount, feeBps, minOwnerOut);
    }

    /// @notice Pool callback: pay for the swap with the owner's tokens, pulled through Permit2.
    /// @dev Only the pool of the fill in progress can get here, and only once per fill.
    function uniswapV3SwapCallback(int256 amount0Delta, int256 amount1Delta, bytes calldata) external {
        address pool = _payPool;
        if (pool == address(0) || msg.sender != pool) revert NotPool();
        _payPool = address(0);

        int256 owed = amount0Delta > 0 ? amount0Delta : amount1Delta;
        // The whole amount is sold or nothing is: a pool that runs out of liquidity is not a fill.
        if (owed <= 0 || uint256(owed) != _payAmount) revert PartialSwap();
        // `_payAmount` was checked to fit 160 bits before the swap.
        PERMIT2.transferFrom(_payOwner, pool, uint160(uint256(owed)), _payToken);
    }

    // ------------------------------------------------------------------ replacing and revoking

    /// @notice Put a signed mandate in force without executing it. Every lower version of the same
    ///         series, and any other mandate of the same version, stops being executable at once,
    ///         whatever the dates of the new one. Anyone may submit it, so replacing or cancelling a
    ///         mandate costs the owner a signature and no gas. (To cancel, sign a higher version with
    ///         `maxSell` of zero.)
    /// @dev Until this is on chain the lower versions can still execute. An owner who needs certainty
    ///      this instant calls `revoke`. Ending the Permit2 allowance stops everything for a token too,
    ///      but only if no allowance signed earlier is still unused: Permit2 keeps its nonce when an
    ///      allowance is zeroed, so such a signature must be voided there as well (`invalidateNonces`).
    function activate(Mandate calldata m, bytes calldata signature) external {
        bytes32 digest = _verify(m, signature);
        if (m.version == REVOKED) revert BadMandate();
        if (!_putInForce(m, digest)) revert Superseded();
    }

    /// @notice Kill every mandate of one of the caller's series, present and future.
    function revoke(uint256 series) external {
        liveVersion[msg.sender][series] = REVOKED;
        emit Revoked(msg.sender, series);
    }

    // ------------------------------------------------------------------ views

    /// @notice The EIP-712 digest the owner signs for `m`.
    function hashMandate(Mandate calldata m) public view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(MANDATE_TYPEHASH, m)));
    }

    /// @notice How much a series has sold of a token, and when it last executed.
    function budgetOf(address owner, uint256 series, address sellToken)
        external
        view
        returns (uint256 spent, uint64 lastFill)
    {
        Budget storage b = _budgets[_budgetKey(owner, series, sellToken)];
        return (b.spent, b.lastFill);
    }

    /// @notice The least the owner must receive per unit sold at `timestamp`, scaled by 1e18.
    /// @dev Rounded up at every step, in the owner's favour.
    function rateAt(Mandate calldata m, uint256 timestamp) public pure returns (uint256) {
        if (m.startRateE18 == m.endRateE18 || timestamp <= m.validAfter) return m.startRateE18;
        if (timestamp >= m.validUntil) return m.endRateE18;
        uint256 elapsed = timestamp - m.validAfter;
        uint256 span = uint256(m.validUntil) - m.validAfter;
        if (m.startRateE18 > m.endRateE18) {
            return m.startRateE18 - Math.mulDiv(m.startRateE18 - m.endRateE18, elapsed, span);
        }
        return m.startRateE18 + Math.mulDiv(m.endRateE18 - m.startRateE18, elapsed, span, Math.Rounding.Ceil);
    }

    /// @notice The pool's time-weighted and current ticks for a pair, as a buy-per-sell price.
    function poolTicks(address sellToken, address buyToken, uint24 poolFee, uint32 window)
        external
        view
        returns (int24 twapTick, int24 spotTick)
    {
        address pool = FACTORY.getPool(sellToken, buyToken, poolFee);
        if (pool == address(0)) revert NoPool();
        bool zeroForOne = sellToken < buyToken;
        (, twapTick) = _twap(pool, window, zeroForOne);
        (, int24 tick) = IV3Pool(pool).slot0();
        spotTick = zeroForOne ? tick : -tick;
    }

    // ------------------------------------------------------------------ internals

    /// @dev An owner's own key always speaks for the owner, also when the address carries code
    ///      (EIP-7702). A contract wallet is asked through ERC-1271.
    function _verify(Mandate calldata m, bytes calldata signature) private view returns (bytes32 digest) {
        digest = hashMandate(m);
        if (m.owner == address(0)) revert BadSignature();
        (address recovered, ECDSA.RecoverError err,) = ECDSA.tryRecoverCalldata(digest, signature);
        if (err == ECDSA.RecoverError.NoError && recovered == m.owner) return digest;
        if (
            m.owner.code.length == 0 || !SignatureChecker.isValidERC1271SignatureNowCalldata(m.owner, digest, signature)
        ) {
            revert BadSignature();
        }
    }

    /// @dev Puts `m` in force for its series if it is newer than what the series carries, or if it is
    ///      the first mandate the series has seen (of any version, including zero). Returns false if
    ///      the series already carries a mandate of this version, which may or may not be this one.
    ///      Reverts for a lower version and for a revoked series.
    function _putInForce(Mandate calldata m, bytes32 digest) private returns (bool) {
        uint256 live = liveVersion[m.owner][m.series];
        if (live == REVOKED || m.version < live) revert Superseded();
        if (m.version == live && liveDigest[m.owner][m.series] != bytes32(0)) return false;
        liveVersion[m.owner][m.series] = m.version;
        liveDigest[m.owner][m.series] = digest;
        emit Activated(m.owner, m.series, m.version, digest);
        return true;
    }

    /// @dev Everything that can be decided before touching the pool. Records the spend.
    function _checkTerms(Mandate calldata m, bytes32 digest, uint256 sellAmount, uint16 feeBps) private {
        // The mandate itself must make sense.
        if (m.validUntil <= m.validAfter || m.maxFeeBps > MAX_FEE_BPS || m.triggerKind > TRIGGER_AT_OR_ABOVE) {
            revert BadMandate();
        }
        if ((m.maxTwapSlipTicks != 0 || m.triggerKind != TRIGGER_NONE) && m.twapWindow < MIN_TWAP_WINDOW) {
            revert BadMandate();
        }
        // A mandate with neither a price floor nor a meaningful TWAP band would let the executor name
        // the price.
        if (
            (m.startRateE18 == 0 || m.endRateE18 == 0)
                && (m.maxTwapSlipTicks == 0 || m.maxTwapSlipTicks > MAX_UNFLOORED_SLIP_TICKS)
        ) revert Unprotected();

        if (block.timestamp < m.validAfter) revert NotYetValid();
        if (block.timestamp > m.validUntil) revert Expired();
        if (feeBps > m.maxFeeBps) revert FeeTooHigh();

        // A named agent executes at will. Anyone else needs a trigger (checked against the pool in
        // `_settle`), or a mandate that names no agent.
        if (m.agent != address(0) && msg.sender != m.agent && m.triggerKind == TRIGGER_NONE) revert NotAuthorized();

        // The highest version number is how a revoked series is marked, so no mandate may carry it.
        if (m.version == REVOKED) revert BadMandate();
        // Either this mandate comes into force now, or it must be the one already in force.
        if (!_putInForce(m, digest) && liveDigest[m.owner][m.series] != digest) revert Superseded();

        Budget storage b = _budgets[_budgetKey(m.owner, m.series, m.sellToken)];
        uint256 spent = b.spent;
        uint256 remaining = m.maxSell > spent ? m.maxSell - spent : 0;
        if (sellAmount > remaining) revert BudgetExceeded(remaining);
        if (sellAmount == 0 || sellAmount > m.maxSellPerFill || sellAmount > type(uint160).max) revert BadAmount();
        if (sellAmount < m.minSellPerFill && sellAmount != remaining) revert BadAmount();
        uint256 last = b.lastFill;
        if (last != 0 && block.timestamp < last + m.minInterval) revert TooSoon(last + m.minInterval);

        // sellAmount fits 160 bits and spent fits 192, so the sum cannot wrap 256; it must still fit 192.
        uint256 newSpent = spent + sellAmount;
        if (newSpent > type(uint192).max) revert BadAmount();
        b.spent = uint192(newSpent);
        b.lastFill = uint64(block.timestamp);
    }

    /// @dev Swap in the pool, then check the price terms against what actually happened and pay out.
    function _settle(Mandate calldata m, bytes32 digest, uint256 sellAmount, uint16 feeBps, uint256 minOwnerOut)
        private
        returns (uint256 ownerOut, uint256 fee)
    {
        Outcome memory o;
        o.pool = FACTORY.getPool(m.sellToken, m.buyToken, m.poolFee);
        if (o.pool == address(0)) revert NoPool();
        o.zeroForOne = m.sellToken < m.buyToken;

        // The pool's history is read only when this fill depends on it, so a mandate with a price
        // floor, or an agent acting ahead of the trigger, never waits on the oracle.
        bool gated = m.triggerKind != TRIGGER_NONE && msg.sender != m.agent;
        if (gated || m.maxTwapSlipTicks != 0) (o.twapSum, o.twapTick) = _twap(o.pool, m.twapWindow, o.zeroForOne);
        if (gated) {
            // Compared as sums, so no rounding of the average can open the mandate a tick early.
            int256 trigger = int256(m.triggerTick) * int256(uint256(m.twapWindow));
            if (m.triggerKind == TRIGGER_AT_OR_BELOW ? o.twapSum > trigger : o.twapSum < trigger) {
                revert TriggerNotMet(o.twapTick, m.triggerTick);
            }
        }

        o.sellBefore = IERC20(m.sellToken).balanceOf(m.owner);
        o.buyBefore = IERC20(m.buyToken).balanceOf(m.owner);
        o.bought = _swap(o.pool, o.zeroForOne, m.owner, m.sellToken, sellAmount);
        (, int24 tick) = IV3Pool(o.pool).slot0();
        o.tickAfter = o.zeroForOne ? tick : -tick;

        fee = o.bought * feeBps / BPS;
        ownerOut = o.bought - fee;
        // The floor is the mandate's, or the executor's own promise if that is higher.
        o.minOut =
            Math.max(Math.mulDiv(sellAmount, rateAt(m, block.timestamp), RATE_SCALE, Math.Rounding.Ceil), minOwnerOut);
        if (ownerOut < o.minOut) revert BelowLimit(ownerOut, o.minOut);
        // The swap moves the price against the owner, so the price after it is the worst price paid.
        // Keeping that within the band of the TWAP stops a fill at a price someone pushed there.
        if (
            m.maxTwapSlipTicks != 0
                && (int256(o.tickAfter) + int256(uint256(m.maxTwapSlipTicks))) * int256(uint256(m.twapWindow))
                    < o.twapSum
        ) revert TwapBandExceeded(o.tickAfter, o.twapTick);

        IERC20(m.buyToken).safeTransfer(m.owner, ownerOut);
        if (fee != 0) IERC20(m.buyToken).safeTransfer(msg.sender, fee);

        _checkWallet(m, o, sellAmount, ownerOut);

        emit Filled(
            digest,
            m.owner,
            msg.sender,
            m.sellToken,
            m.buyToken,
            sellAmount,
            ownerOut,
            fee,
            o.minOut,
            o.twapTick,
            o.tickAfter
        );
    }

    /// @dev The mandate is judged on what the owner's wallet actually saw, not on what transfers reported:
    ///      no more than the amount sold left it, and everything this fill says it paid arrived.
    function _checkWallet(Mandate calldata m, Outcome memory o, uint256 sellAmount, uint256 ownerOut) private view {
        uint256 sellAfter = IERC20(m.sellToken).balanceOf(m.owner);
        if (o.sellBefore > sellAfter && o.sellBefore - sellAfter > sellAmount) revert Overdrawn();
        uint256 buyAfter = IERC20(m.buyToken).balanceOf(m.owner);
        if (buyAfter < o.buyBefore + ownerOut) {
            revert BelowLimit(buyAfter > o.buyBefore ? buyAfter - o.buyBefore : 0, ownerOut);
        }
    }

    function _swap(address pool, bool zeroForOne, address owner, address sellToken, uint256 sellAmount)
        private
        returns (uint256 bought)
    {
        _payPool = pool;
        _payOwner = owner;
        _payToken = sellToken;
        _payAmount = sellAmount;
        // `sellAmount` was checked to fit 160 bits.
        (int256 amount0, int256 amount1) = IV3Pool(pool)
            .swap(
                address(this), zeroForOne, int256(sellAmount), zeroForOne ? MIN_SQRT_RATIO + 1 : MAX_SQRT_RATIO - 1, ""
            );
        // The callback cleared `_payPool` when it paid. If it never ran, nothing was sold.
        if (_payPool != address(0)) revert PartialSwap();
        int256 received = zeroForOne ? amount1 : amount0;
        if (received >= 0) revert PartialSwap();
        bought = uint256(-received);
    }

    /// @dev The pool's tick summed over the last `window` seconds, as a buy-per-sell price, and the
    ///      same as an average tick rounded down.
    function _twap(address pool, uint32 window, bool zeroForOne) private view returns (int256 sum, int24 tick) {
        if (window == 0) revert BadMandate();
        uint32[] memory secondsAgos = new uint32[](2);
        secondsAgos[0] = window;
        (int56[] memory cumulative,) = IV3Pool(pool).observe(secondsAgos);
        // The pool's accumulator is 56 bits wide and meant to wrap, so its difference is taken in 56 bits.
        unchecked {
            sum = int256(cumulative[1] - cumulative[0]);
        }
        if (!zeroForOne) sum = -sum;
        int256 span = int256(uint256(window));
        int256 average = sum / span;
        if (sum < 0 && sum % span != 0) average--;
        // An average of ticks lies within the tick range, which fits 24 bits.
        tick = int24(average);
    }

    function _budgetKey(address owner, uint256 series, address sellToken) private pure returns (bytes32) {
        return keccak256(abi.encode(owner, series, sellToken));
    }
}
