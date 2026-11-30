// The agent's loop. Each tick it looks at the market and at every mandate it holds, decides for each
// one whether to execute now, wait, or ask the owner for something, and sends at most one transaction
// at a time. It can only ever do what a mandate allows: every decision is first run against the
// contract as a simulation, and the contract has the last word again when the transaction lands.
//
// The contract cannot see an exchange price or read an instruction. Following the instruction the
// owner signed ("only when the pool is 0.5% better than exchanges") is this file's job, and it is
// written to follow it to the letter: when the condition cannot be established, the agent waits.
import { existsSync } from 'node:fs';
import { BaseError, ContractFunctionRevertedError, TransactionNotFoundError, TransactionReceiptNotFoundError, parseEventLogs } from 'viem';
import type { Address, Hex, TransactionReceipt } from 'viem';
import { dojangAbi } from './abi/dojang.ts';
import { erc20Abi, permit2Abi, permit2Errors } from './abi/external.ts';
import type { Clients } from './chain.ts';
import type { Clock } from './clock.ts';
import type { Config, Token } from './config.ts';
import { referenceShort, tokenByAddress } from './config.ts';
import { sideOf } from './draft.ts';
import { edgeBps, gasOf } from './ledger.ts';
import type { Ledger } from './ledger.ts';
import { TRIGGER_AT_OR_BELOW, TRIGGER_NONE, ZERO_ADDRESS, mandateFromJson, permitFromJson } from './mandate.ts';
import type { Mandate, PermitSingle } from './mandate.ts';
import type { Market, PoolView } from './market.ts';
import type { MandateRecord, NextStep, Status, Store } from './store.ts';
import { bpsFromTicks, fmtAmount, fmtDuration, fmtNumber, fmtWindow, priceFromRate, priceFromTick, toNumber } from './units.ts';

const ABI = [...dojangAbi, ...permit2Errors] as const;
const PERMIT2_ABI = [...permit2Abi, ...permit2Errors] as const;
const MAX_UINT = 2n ** 256n - 1n;
const NO_DIGEST = `0x${'0'.repeat(64)}`;
/** Used to simulate when no agent key is configured: enough to tell owners what would happen. */
const NOBODY: Address = '0x000000000000000000000000000000000000dEaD';
/** How long a sent transaction may stay unconfirmed before the agent stops waiting for it. */
const PENDING_GIVE_UP_MS = 10 * 60_000;
/** Transactions the agent pays for on one wallet's behalf per day: putting a version or an allowance in force. */
const SPONSORED_PER_OWNER_PER_DAY = 6;
/** The share of the daily gas budget that may go to such transactions, so that they can never crowd out executions. */
const SPONSORED_SHARE = 0.25;
/** A decision rests on prices that were just read. Past this age it is not acted on; it is made again on fresh ones. */
const MAX_PRICE_AGE_MS = 20_000;
/** Within a pass, the market is read again before a mandate is weighed if the last reading is older than this. */
const REFRESH_AFTER_MS = 8_000;
/** An exchange price older than this is no price: the agent then waits, as it does when there is none. */
const MAX_REFERENCE_AGE_MS = 45_000;
/** For "execute regardless" fills: how far the result may fall short of the simulation before the fill is void. */
const LANDING_SLACK = 0.005;
/** Refusals that trading a smaller amount can cure. */
const SHRINKABLE = new Set(['BelowLimit', 'TwapBandExceeded', 'PartialSwap']);

type OnChain = {
  spent: bigint;
  lastFill: number;
  live: bigint;
  liveDigest: Hex;
  balance: bigint;
  tokenAllowance: bigint;
  permitAmount: bigint;
  permitExpiration: number;
  permitNonce: number;
};

type Sim = { ok: true; ownerOut: bigint; fee: bigint } | { ok: false; error: string; args: readonly unknown[]; text: string };

/** Thrown at the last look before sending, when something that arrived since the decision takes it back. */
class Held extends Error {}

type Plan = {
  amount: bigint;
  feeBps: number;
  /** The agent's own promise to the contract: if the owner would receive less than this, nothing moves. */
  minOwnerOut: bigint;
  permit: { permit: PermitSingle; signature: Hex } | null;
  why: string;
  edge: number | null;
};

export class Keeper {
  private readonly cfg: Config;
  private readonly clients: Clients;
  private readonly market: Market;
  private readonly store: Store;
  private readonly ledger: Ledger;
  private readonly clock: Clock;
  private running: Promise<void> | null = null;
  /** Set when something this pass did changes what other mandates should show; one more pass follows at once. */
  private again = false;
  /** False while an earlier transaction of the agent is still unconfirmed. */
  private clear = true;
  private lastSimText = '';
  lastTick = 0;
  lastError: string | null = null;

  constructor(cfg: Config, clients: Clients, market: Market, store: Store, ledger: Ledger, clock: Clock) {
    this.cfg = cfg;
    this.clients = clients;
    this.market = market;
    this.store = store;
    this.ledger = ledger;
    this.clock = clock;
  }

  /** The operator's kill switch: while a file named PAUSE exists in the data folder, nothing is sent. */
  paused(): boolean {
    return existsSync(`${this.cfg.dataDir}/PAUSE`);
  }

  /** One pass over the market and every mandate. Passes never overlap. */
  tick(): Promise<void> {
    this.running ??= this.pass().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  /** A pass that is guaranteed to start after this call, for when something just changed. */
  async tickFresh(): Promise<void> {
    if (this.running) await this.running;
    return this.tick();
  }

  private async pass(): Promise<void> {
    await this.once();
    if (this.again) {
      this.again = false;
      await this.once();
    }
  }

  private async once(): Promise<void> {
    try {
      // The latest block, asked for directly: a cached block number would make the agent act on old time.
      const block = await this.clients.pub.getBlock();
      const now = Number(block.timestamp);
      this.clock.set(now);
      const snapshot = await this.market.refresh(Number(block.number));
      this.clear = await this.settlePending();
      // The ledger is a record, not a condition for acting: a log query that fails is made again next time.
      await this.ledger.sync(snapshot.block).catch((e) => this.store.note('warn', `Could not read new executions from the chain just now: ${messageOf(e)}`));
      await this.relayAllowances(now);

      const active = this.store.mandates.filter((r) => r.status === 'active');
      // One mandate that cannot be read must not stop the others.
      const chain = await Promise.all(active.map((r) => this.read(mandateFromJson(r.mandate)).catch(() => null)));
      // Newer versions first: a signed replacement or cancellation is acted on before the mandate it retires.
      const order = active
        .map((rec, i) => ({ rec, c: chain[i] ?? null, v: BigInt(rec.mandate.version) }))
        .sort((a, b) => (a.v === b.v ? 0 : a.v > b.v ? -1 : 1));
      let time = now;
      for (const item of order) {
        const { rec } = item;
        let c = item.c;
        // Transactions sent for the mandates before this one take seconds each. What was read at the
        // start of the pass has aged by then, so it is read again: every mandate is weighed on fresh
        // prices and on its own current state, wherever it stands in the queue.
        if (Date.now() - (this.market.snapshot?.at ?? 0) > REFRESH_AFTER_MS) {
          try {
            const head = await this.clients.pub.getBlock();
            time = Number(head.timestamp);
            this.clock.set(time);
            await this.market.refresh(Number(head.number));
            c = await this.read(mandateFromJson(rec.mandate)).catch(() => null);
          } catch {
            // the staleness check in `consider` says so to the owner
          }
        }
        if (!c) {
          this.set(rec, 'wait', 'The chain could not be read for this mandate just now.');
          continue;
        }
        try {
          await this.consider(rec, c, time);
        } catch (e) {
          this.store.note('error', `Could not evaluate "${rec.title}": ${messageOf(e)}`, { digest: rec.digest });
        }
      }
      this.lastTick = Date.now();
      this.lastError = null;
    } catch (e) {
      this.lastError = messageOf(e);
      console.error(`[tick] ${this.lastError}`);
    }
  }

  // ------------------------------------------------------------------ sending, one transaction at a time

  /** Why nothing can be sent right now, or null if it can. */
  private cannotSend(): string | null {
    if (!this.clients.wallet) return 'No agent key is configured, so the agent only watches.';
    if (this.paused()) return 'The operator has paused the agent.';
    if (this.store.gasSpentToday() >= this.cfg.dailyGasBudget) return "The agent's gas budget for today is used up.";
    if (!this.clear) return 'An earlier transaction of the agent is still waiting to be confirmed.';
    return null;
  }

  /** The same, for transactions the agent pays for without earning a fee. */
  private cannotSponsor(owner: Address): string | null {
    const why = this.cannotSend();
    if (why) return why;
    if (this.store.sponsoredToday(owner) >= SPONSORED_PER_OWNER_PER_DAY) {
      return 'The agent has already paid for as many of these as it does per wallet per day. Send it from the wallet instead.';
    }
    if (this.store.sponsoredGasToday() >= this.cfg.dailyGasBudget * SPONSORED_SHARE) {
      return 'The agent has spent what it sets aside per day for transactions it pays for on owners\' behalf. Send it from the wallet instead.';
    }
    return null;
  }

  /** The newest version the owner has signed for a mandate's series, as the store has it this instant. */
  private newestSigned(m: Mandate): bigint {
    let newest = -1n;
    for (const o of this.store.mandates) {
      if (o.status === 'active' && sameSeries(o, m) && BigInt(o.mandate.version) > newest) newest = BigInt(o.mandate.version);
    }
    return newest;
  }

  /**
   * The last look before an execution leaves. A pass takes seconds: it reads the chain, simulates, and
   * waits for the transactions of the mandates before this one. A cancellation, a replacement or the
   * operator's pause may have arrived in that time, and the prices the decision rests on have aged.
   */
  private lastLook(rec: MandateRecord, m: Mandate, pool: PoolView, plan: Plan): void {
    if (this.paused()) throw new Held('The operator has paused the agent.');
    if (this.store.mandate(rec.digest)?.status !== 'active') throw new Held('This mandate is no longer active.');
    if (this.newestSigned(m) > m.version) throw new Held('A newer version of this mandate was signed while this execution was being prepared. This one stops.');
    // The allowance too: one signed a moment ago, perhaps a smaller one, must not be beaten to the
    // chain by the one this execution was planned with. Both carry the same number, and the first to land voids the other.
    const signed = this.store.permit(m.owner, m.sellToken);
    if ((signed?.signature ?? null) !== (plan.permit?.signature ?? null)) throw new Held('The allowance for this token was signed anew while this execution was being prepared. It will be weighed again.');
    if (Date.now() - pool.at > MAX_PRICE_AGE_MS) throw new Held('The prices this decision was made on are no longer fresh. It will be made again.');
  }

  /**
   * Looks after a transaction that was sent earlier and never seen confirmed (a timeout, a restart).
   * Until it is confirmed or given up on, nothing new is sent, so nothing is sent twice.
   */
  private async settlePending(): Promise<boolean> {
    const p = this.store.pending;
    if (!p) return true;
    const { pub } = this.clients;
    let receipt: TransactionReceipt | null = null;
    try {
      receipt = await pub.getTransactionReceipt({ hash: p.tx });
    } catch (e) {
      // "No receipt yet" is an answer. Any other failure means the node could not be asked, and proves nothing.
      if (!(e instanceof TransactionReceiptNotFoundError)) return false;
    }
    if (receipt) {
      this.account(receipt, p.sponsoredFor);
      this.store.setPending(null);
      this.store.note('info', `An earlier transaction (${p.what}) is confirmed${receipt.status === 'success' ? '' : ', and was refused on chain'}.`, { digest: p.digest, tx: p.tx });
      return true;
    }
    if (Date.now() - p.sentAt < PENDING_GIVE_UP_MS) return false;
    // Past the wait. A transaction the node still holds can still land, and another sent now could land
    // beside it. Only one the node no longer knows is given up on.
    const known = await pub.getTransaction({ hash: p.tx }).then(
      () => true,
      (e) => !(e instanceof TransactionNotFoundError),
    );
    if (known) {
      this.store.note('warn', `A transaction of the agent (${p.what}) is still unconfirmed after ${fmtDuration(PENDING_GIVE_UP_MS / 1000)}. Nothing else is sent until it confirms or the node drops it.`, { digest: p.digest });
      return false;
    }
    // No transaction link here: it never reached the chain, and what it was for is the owner's business only.
    this.store.note('warn', `Stopped waiting for a transaction the node no longer knows (${p.what}).`, { digest: p.digest });
    this.store.setPending(null);
    return true;
  }

  /** Books what a transaction cost. One the agent paid on an owner's behalf counts against that allowance too, whether or not it succeeded. */
  private account(receipt: TransactionReceipt, sponsoredFor?: Address): void {
    const gas = gasOf(receipt);
    this.store.addGas(gas);
    if (sponsoredFor) this.store.addSponsored(sponsoredFor, gas);
  }

  /** Sends one transaction and waits for it. If the wait runs out, the record stays and blocks further sending. */
  private async send(what: string, digest: Hex | undefined, write: () => Promise<Hex>, sponsoredFor?: Address): Promise<TransactionReceipt> {
    const tx = await write();
    this.store.setPending({ tx, sentAt: Date.now(), what, digest, ...(sponsoredFor ? { sponsoredFor } : {}) });
    this.clear = false;
    const receipt = await this.clients.pub.waitForTransactionReceipt({ hash: tx, timeout: 90_000 });
    this.store.setPending(null);
    this.clear = true;
    this.account(receipt, sponsoredFor);
    return receipt;
  }

  /**
   * An owner who signs a new allowance while an older one is still on chain wants the new one to
   * count from now, most of all when it is lower. The same goes for one that replaces a signature
   * never used: until the new one is on chain, the old one is still good for whoever holds it.
   * The first fill would carry the new allowance anyway; this puts it on chain without waiting.
   */
  private async relayAllowances(now: number): Promise<void> {
    const { pub, wallet } = this.clients;
    const permit2 = this.cfg.network.permit2;
    const dojang = this.cfg.deployment.dojang;
    // Read every signed allowance's state in one batch, then act on the few that need it.
    const records = [...this.store.permits];
    const states = await Promise.all(
      records.map((r) => pub.readContract({ address: permit2, abi: permit2Abi, functionName: 'allowance', args: [r.owner, r.permit.details.token, dojang] }).catch(() => null)),
    );
    for (const [i, record] of records.entries()) {
      const state = states[i];
      if (!state) continue;
      try {
        const p = permitFromJson(record.permit);
        const [amount, expiration, nonce] = state;
        if (p.details.nonce < nonce || p.sigDeadline <= BigInt(now) || p.details.expiration <= now) {
          this.store.dropPermit(record.owner, p.details.token, record.signature); // used, voided or expired: nothing more to do with it
          continue;
        }
        const standing = expiration > now ? amount : 0n;
        if (p.details.nonce !== nonce || (standing === 0n && !record.supersedes) || !wallet || this.cannotSponsor(record.owner)) continue;
        // The states above were read a moment ago. The owner may have signed yet another allowance since.
        const current = () => this.store.permit(record.owner, p.details.token)?.signature === record.signature;
        if (!current()) continue;
        const token = tokenByAddress(this.cfg.network, p.details.token);
        const receipt = await this.send(
          `putting a new allowance in force for ${record.owner}`,
          undefined,
          async () => {
            const { request } = await pub.simulateContract({ address: permit2, abi: PERMIT2_ABI, functionName: 'permit', args: [record.owner, p, record.signature], account: wallet.account });
            if (this.paused()) throw new Held('The operator has paused the agent.');
            if (!current()) throw new Held('A newer allowance was signed.');
            return wallet.writeContract(request);
          },
          record.owner,
        );
        if (receipt.status === 'success') {
          const text = (raw: bigint) => (token ? fmtAmount(raw, token) : raw.toString());
          const replaced = standing > 0n ? `It replaces the ${text(standing)} that was on chain.` : 'An allowance signed before it and never used is void from now on.';
          this.store.note('info', `Put the newly signed allowance of ${text(p.details.amount)} in force for ${record.owner}. ${replaced}`, { tx: receipt.transactionHash });
        }
      } catch (e) {
        if (e instanceof Held) continue; // nothing was sent; the next pass looks again
        this.store.note('warn', `Could not put a signed allowance of ${record.owner} on chain: ${decodeRevert(e).error}`);
      }
    }
  }

  // ------------------------------------------------------------------ one mandate

  /** Everything the chain knows that bears on one mandate, in a single batched call. */
  private async read(m: Mandate): Promise<OnChain> {
    const { pub } = this.clients;
    const dojang = this.cfg.deployment.dojang;
    const permit2 = this.cfg.network.permit2;
    const [budget, live, liveDigest, balance, tokenAllowance, permit] = await Promise.all([
      pub.readContract({ address: dojang, abi: dojangAbi, functionName: 'budgetOf', args: [m.owner, m.series, m.sellToken] }),
      pub.readContract({ address: dojang, abi: dojangAbi, functionName: 'liveVersion', args: [m.owner, m.series] }),
      pub.readContract({ address: dojang, abi: dojangAbi, functionName: 'liveDigest', args: [m.owner, m.series] }),
      pub.readContract({ address: m.sellToken, abi: erc20Abi, functionName: 'balanceOf', args: [m.owner] }),
      pub.readContract({ address: m.sellToken, abi: erc20Abi, functionName: 'allowance', args: [m.owner, permit2] }),
      pub.readContract({ address: permit2, abi: permit2Abi, functionName: 'allowance', args: [m.owner, m.sellToken, dojang] }),
    ]);
    return {
      spent: budget[0],
      lastFill: Number(budget[1]),
      live,
      liveDigest,
      balance,
      tokenAllowance,
      permitAmount: permit[0],
      permitExpiration: permit[1],
      permitNonce: permit[2],
    };
  }

  private set(rec: MandateRecord, state: NextStep['state'], why: string, edge: number | null = null): void {
    this.store.updateMandate(rec.digest, { next: { at: Date.now(), state, why, edgeBps: edge } });
  }

  private retire(rec: MandateRecord, status: Status, why: string): void {
    this.store.updateMandate(rec.digest, { status, next: null });
    this.store.note('info', `"${rec.title}" is ${status}: ${why}`, { digest: rec.digest });
  }

  private async consider(rec: MandateRecord, c: OnChain, now: number): Promise<void> {
    const m = mandateFromJson(rec.mandate);
    const network = this.cfg.network;
    const ref = referenceShort(network);
    this.store.updateMandate(rec.digest, { spent: c.spent.toString(), lastFill: c.lastFill });
    const others = this.store.mandates.filter((o) => o.digest !== rec.digest && sameSeries(o, m));
    const isCancellation = (version: bigint) => others.some((o) => BigInt(o.mandate.version) === version && o.mandate.maxSell === '0');
    const inForce = c.live === m.version && c.liveDigest.toLowerCase() === rec.digest.toLowerCase();

    // ---- has the mandate run its course?
    if (c.live === MAX_UINT) return this.retire(rec, 'cancelled', 'the owner revoked its series on chain');
    if (c.live > m.version) {
      const cancelled = isCancellation(c.live);
      return this.retire(rec, cancelled ? 'cancelled' : 'replaced', cancelled ? 'the owner cancelled it' : `version ${c.live} of the series is in force`);
    }
    if (c.live === m.version && c.liveDigest !== NO_DIGEST && !inForce) {
      // A series carries one mandate at a time, and another one of this version got there first.
      const cancelled = this.store.mandate(c.liveDigest)?.mandate.maxSell === '0';
      return this.retire(rec, cancelled ? 'cancelled' : 'replaced', cancelled ? 'the owner cancelled it' : 'another mandate of the same version is in force');
    }
    if (m.version > c.live && others.some((o) => o.status === 'active' && BigInt(o.mandate.version) < m.version)) {
      // A signed replacement or cancellation of something we hold. Putting it on chain at once retires
      // the old version for everyone, and the agent pays for that while it may. When it may not, a
      // replacement is not left waiting: the contract puts it in force with its first execution, which
      // pays for itself. Only a cancellation, which never executes, has to wait for the owner then.
      if (m.maxSell === 0n || !this.cannotSponsor(m.owner)) return this.activate(rec, m);
    }
    if (m.maxSell === 0n) {
      if (inForce) return this.retire(rec, 'cancelled', 'it is the cancellation of its series, and it is on chain');
      if (others.length) return this.retire(rec, 'cancelled', 'what it cancels is no longer active here');
      if (now > Number(m.validUntil)) return this.retire(rec, 'expired', 'its time ran out');
      return this.set(rec, 'blocked', 'This cancellation is signed, but the agent does not hold the mandate it cancels. Revoke the series from the wallet to put it on chain.');
    }
    if (c.spent >= m.maxSell) return this.retire(rec, 'done', 'everything it allowed has been executed');
    if (now > Number(m.validUntil)) return this.retire(rec, 'expired', 'its time ran out');
    // The owner has signed something newer for this series. Whatever the chain still allows, we do not execute this one.
    if (m.version < this.newestSigned(m)) return this.set(rec, 'wait', 'A newer version of this mandate is signed. This one stops as soon as that is on chain.');

    const info = sideOf(m, network);
    const pool = info ? this.market.pool(info.base.symbol) : undefined;
    if (!info || !pool || pool.fee !== m.poolFee) return this.set(rec, 'blocked', 'This pair or pool is not one the agent trades.');
    if (Date.now() - pool.at > MAX_PRICE_AGE_MS) return this.set(rec, 'wait', 'The pool could not be read just now. The agent does not act on old prices.');
    const poolFee = pool.fee / 1_000_000;
    const sell = info.side === 'buy' ? info.quote : info.base;

    // ---- who may execute
    const us = this.clients.agent?.address;
    const ours = !!us && m.agent.toLowerCase() === us.toLowerCase();
    const open = m.agent === ZERO_ADDRESS;
    if (!open && !ours && m.triggerKind === TRIGGER_NONE) return this.set(rec, 'wait', 'Another agent is named in this mandate.');

    // ---- time
    if (now < Number(m.validAfter)) return this.set(rec, 'wait', `Starts in ${fmtDuration(Number(m.validAfter) - now)}.`);
    const dueAt = c.lastFill ? c.lastFill + m.minInterval : 0;
    if (now < dueAt) {
      if (rec.dueSince) this.store.updateMandate(rec.digest, { dueSince: undefined });
      return this.set(rec, 'wait', `Next execution allowed in ${fmtDuration(dueAt - now)}.`);
    }
    const dueSince = rec.dueSince ?? now;
    if (!rec.dueSince) this.store.updateMandate(rec.digest, { dueSince });

    // ---- size: what the mandate, the wallet and the allowance each permit
    const remaining = m.maxSell - c.spent;
    const least = min(m.minSellPerFill > 0n ? m.minSellPerFill : 1n, remaining);
    let most = min(m.maxSellPerFill, remaining);
    if (c.balance < least) return this.set(rec, 'blocked', `The wallet holds ${fmtAmount(c.balance, sell)}; one execution needs at least ${fmtAmount(least, sell)}.`);
    most = min(most, c.balance);
    if (c.tokenAllowance < least) return this.set(rec, 'blocked', `${sell.symbol} is not yet approved for Permit2. That is a one-time transaction from the wallet.`);
    most = min(most, c.tokenAllowance);

    // The newest allowance the owner signed governs, whether or not it is on chain yet.
    let permit: Plan['permit'] = null;
    const signed = this.store.permit(m.owner, m.sellToken);
    const p = signed ? permitFromJson(signed.permit) : null;
    const standing = c.permitExpiration > now ? c.permitAmount : 0n;
    if (p && signed && p.details.nonce === c.permitNonce && p.sigDeadline > BigInt(now) && p.details.expiration > now) {
      if (p.details.amount < least) {
        return this.set(rec, 'blocked', `The ${sell.symbol} allowance you signed (${fmtAmount(p.details.amount, sell)}) is smaller than one execution of this mandate (${fmtAmount(least, sell)}).`);
      }
      permit = { permit: p, signature: signed.signature };
      most = min(most, p.details.amount);
    } else if (standing >= least) {
      most = min(most, standing);
    } else {
      return this.set(rec, 'blocked', `Dojang's ${sell.symbol} allowance is ${standing === 0n ? 'missing or expired' : `down to ${fmtAmount(standing, sell)}`}. Sign a new allowance.`);
    }

    // ---- the instruction
    const feeBps = Math.min(m.maxFeeBps, ours ? this.cfg.agentFeeBps : 10);
    const from = us ?? NOBODY;
    const sim = (amount: bigint) => this.simulate(m, rec.signature, amount, feeBps, 0n, permit, from);
    const grade = (amount: bigint, ownerOut: bigint) => this.grade(info.side, info.base, info.quote, amount, ownerOut, pool);
    const plan = (amount: bigint, ownerOut: bigint, why: string, minOwnerOut = 0n): Plan => ({ amount, feeBps, minOwnerOut, permit, why, edge: grade(amount, ownerOut) });
    let chosen: Plan | null = null;
    let waiting = '';
    let edgeSeen: number | null = null;

    switch (rec.intent.kind) {
      case 'limit':
      case 'patient': {
        const limit = priceFromRate(rateAt(m, now), info.side, info.base, info.quote);
        const reach = info.side === 'buy' ? pool.price * (1 + poolFee) : pool.price * (1 - poolFee);
        const away = info.side === 'buy' ? reach / limit - 1 : limit / reach - 1;
        waiting = `The pool gives about ${fmtNumber(reach)} after its fee; the mandate needs ${fmtNumber(limit)} or better (${pct(away)} away).`;
        if (away > 0.0015) break; // clearly out of reach: no need to ask the chain
        const found = await this.largest(sim, least, most);
        if (found) chosen = plan(found.amount, found.ownerOut, `The pool reached the price the mandate asks for (${fmtNumber(limit)}).`);
        break;
      }
      case 'dca': {
        const r = await sim(most);
        if (!r.ok) {
          waiting = r.text;
          break;
        }
        const edge = grade(most, r.ownerOut);
        edgeSeen = edge;
        const wanted = Number(rec.intent.params.minEdgeBps ?? NaN);
        const patience = Number(rec.intent.params.patienceSeconds ?? 0);
        const waited = now - dueSince;
        // "Execute regardless" still means at about the price just seen, not at whatever the next block brings.
        const floor = (r.ownerOut * BigInt(Math.round((1 - LANDING_SLACK) * 1e6))) / 1_000_000n;
        if (!ours || !(patience > 0) || Number.isNaN(wanted)) {
          chosen = plan(most, r.ownerOut, 'The slice is due.', floor);
        } else if (edge !== null && edge >= wanted) {
          // Executing ahead of the wait is right only at the margin asked for. If the pool moves before
          // the transaction lands, the owner must still get that margin over the reference just seen.
          chosen = plan(most, r.ownerOut, `The slice is due and the pool is ${bps(edge)} better than ${ref} (asked: ${bps(wanted)}).`, max(floor, atEdge(r.ownerOut, wanted, edge)));
        } else if (waited >= patience) {
          const note = edge === null ? ', with no reference price to compare with' : ` although the pool is ${bps(edge)} against ${ref}`;
          chosen = plan(most, r.ownerOut, `The slice has been due for ${fmtDuration(waited)}; executing as instructed${note}.`, floor);
        } else if (edge === null) {
          waiting = `The slice is due, but there is no reliable reference price right now. Waiting up to ${fmtDuration(patience - waited)} more before executing regardless.`;
        } else {
          waiting = `The slice is due. The pool is ${bps(edge)} against ${ref}; waiting up to ${fmtDuration(patience - waited)} more for ${bps(wanted)}.`;
        }
        break;
      }
      case 'accumulate': {
        const wanted = Number(rec.intent.params.minEdgeBps ?? 30);
        if (pool.gapBps === null) {
          waiting = 'There is no reliable reference price right now, so the agent does not act.';
          break;
        }
        // The gap before fees, seen from the owner's side. Even the smallest fill pays the pool fee.
        const best = (info.side === 'buy' ? -pool.gapBps : pool.gapBps) - poolFee * 10_000;
        waiting = `The pool is ${bps(best)} against ${ref} after its fee; the instruction asks for ${bps(wanted)}.`;
        edgeSeen = best;
        if (best < wanted) break;
        for (let amount = most; amount >= least && amount > 0n; amount /= 2n) {
          const r = await sim(amount);
          if (!r.ok) {
            waiting = r.text;
            if (!SHRINKABLE.has(r.error)) break;
            continue;
          }
          const edge = grade(amount, r.ownerOut);
          edgeSeen = edge;
          if (edge !== null && edge >= wanted) {
            // The owner must receive at least what the required edge implies at the reference just seen.
            // If the pool moves before the transaction lands, the contract voids it.
            chosen = plan(amount, r.ownerOut, `Executing ${fmtAmount(amount, sell)} is ${bps(edge)} better than ${ref} (asked: ${bps(wanted)}).`, atEdge(r.ownerOut, wanted, edge));
            break;
          }
          waiting = `At ${fmtAmount(amount, sell)} the execution would be ${bps(edge ?? 0)} against ${ref}; the instruction asks for ${bps(wanted)}.`;
        }
        break;
      }
      case 'stop': {
        const stop = priceFromTick(m.triggerTick, info.side, info.base, info.quote);
        // As signed: the agent acts when exchanges trade at the stop. A price inside the pool is not
        // that, because one trade can move it. The pool's own average is the other way in, open to anyone.
        const fresh = pool.reference && Date.now() - pool.reference.at < MAX_REFERENCE_AGE_MS;
        const seen = ours && pool.refKind === 'exchange' && fresh ? (pool.reference?.price ?? null) : null;
        let why = '';
        if (seen !== null && seen <= stop) {
          why = `${info.base.symbol} is at ${fmtNumber(seen)} on exchanges, at or below the stop of ${fmtNumber(stop)}.`;
        } else if (await this.triggerMet(m)) {
          why = `The pool's ${fmtWindow(m.twapWindow)} average price is at or below the stop of ${fmtNumber(stop)}.`;
        } else {
          waiting =
            seen !== null
              ? `Watching. ${info.base.symbol} is at ${fmtNumber(seen)} on exchanges; the stop is ${fmtNumber(stop)} (${pct(seen / stop - 1)} above).`
              : `Watching. The pool's ${fmtWindow(m.twapWindow)} average price has not reached the stop of ${fmtNumber(stop)}.`;
          break;
        }
        const found = await this.largest(sim, least, most);
        if (found) chosen = plan(found.amount, found.ownerOut, why);
        else waiting = `${why} It cannot execute yet. ${this.lastSimText}`;
        break;
      }
    }

    if (!chosen) return this.set(rec, 'wait', waiting || 'Waiting.', edgeSeen);
    const blocked = this.cannotSend();
    if (blocked) return this.set(rec, this.clients.wallet ? 'blocked' : 'fill', `${chosen.why} ${blocked}`, chosen.edge);
    this.set(rec, 'fill', chosen.why, chosen.edge);
    await this.execute(rec, m, chosen, pool, info.side);
  }

  /** Whether the pool's own average price has crossed a mandate's trigger, as the contract will judge it. */
  private async triggerMet(m: Mandate): Promise<boolean> {
    if (m.triggerKind === TRIGGER_NONE) return false;
    try {
      const [twapTick] = await this.clients.pub.readContract({
        address: this.cfg.deployment.dojang,
        abi: dojangAbi,
        functionName: 'poolTicks',
        args: [m.sellToken, m.buyToken, m.poolFee, m.twapWindow],
      });
      // The view rounds the average down; a strict comparison keeps this on the safe side of the contract's exact one.
      return m.triggerKind === TRIGGER_AT_OR_BELOW ? twapTick < m.triggerTick : twapTick > m.triggerTick;
    } catch {
      return false;
    }
  }

  /** The largest amount between `least` and `most` that the contract accepts right now, if any. */
  private async largest(sim: (amount: bigint) => Promise<Sim>, least: bigint, most: bigint): Promise<{ amount: bigint; ownerOut: bigint } | null> {
    const top = await sim(most);
    if (top.ok) return { amount: most, ownerOut: top.ownerOut };
    this.lastSimText = top.text;
    // Only a failure about price or depth can be cured by trading less.
    if (!SHRINKABLE.has(top.error) || least >= most) return null;
    let lo = least;
    let hi = most;
    let best: { amount: bigint; ownerOut: bigint } | null = null;
    const bottom = await sim(least);
    if (bottom.ok) best = { amount: least, ownerOut: bottom.ownerOut };
    else this.lastSimText = bottom.text;
    for (let i = 0; i < 5 && hi - lo > least / 4n + 1n; i++) {
      const mid = (lo + hi) / 2n;
      const r = await sim(mid);
      if (r.ok) {
        lo = mid;
        best = { amount: mid, ownerOut: r.ownerOut };
      } else {
        hi = mid;
      }
    }
    return best;
  }

  private grade(side: 'buy' | 'sell', base: Token, quote: Token, sold: bigint, ownerOut: bigint, pool: PoolView): number | null {
    if (!pool.refPrice || ownerOut === 0n) return null;
    const price = side === 'buy' ? toNumber(sold, quote) / toNumber(ownerOut, base) : toNumber(ownerOut, quote) / toNumber(sold, base);
    return edgeBps(side, price, pool.refPrice);
  }

  private async simulate(m: Mandate, signature: Hex, amount: bigint, feeBps: number, minOwnerOut: bigint, permit: Plan['permit'], from: Address): Promise<Sim> {
    try {
      const common = { address: this.cfg.deployment.dojang, abi: ABI, account: from } as const;
      const { result } = permit
        ? await this.clients.pub.simulateContract({ ...common, functionName: 'fillWithPermit', args: [m, signature, amount, feeBps, minOwnerOut, permit.permit, permit.signature] })
        : await this.clients.pub.simulateContract({ ...common, functionName: 'fill', args: [m, signature, amount, feeBps, minOwnerOut] });
      return { ok: true, ownerOut: result[0], fee: result[1] };
    } catch (e) {
      const { error, args } = decodeRevert(e);
      return { ok: false, error, args, text: this.explain(m, error, args) };
    }
  }

  /** A contract refusal in the owner's terms. */
  private explain(m: Mandate, error: string, args: readonly unknown[]): string {
    const info = sideOf(m, this.cfg.network);
    const buy = info ? (info.side === 'buy' ? info.base : info.quote) : null;
    switch (error) {
      case 'BelowLimit':
        return buy ? `The pool would give ${fmtAmount(args[0] as bigint, buy)}; at least ${fmtAmount(args[1] as bigint, buy)} is required.` : 'The pool price is short of the limit.';
      case 'TwapBandExceeded': {
        const off = bpsFromTicks(Number(args[1]) - Number(args[0])) / 100;
        return `Executing now would leave the pool ${off.toFixed(2)}% worse than its ${fmtWindow(m.twapWindow)} average; the mandate allows ${(bpsFromTicks(m.maxTwapSlipTicks) / 100).toFixed(2)}%.`;
      }
      case 'PartialSwap':
        return 'The pool does not have the liquidity to take that amount.';
      case 'TriggerNotMet':
        return "The pool's average price has not reached the trigger.";
      case 'TooSoon':
        return 'The interval since the last execution has not passed.';
      case 'BudgetExceeded':
        return 'The mandate has nothing left to execute.';
      case 'InsufficientAllowance':
      case 'AllowanceExpired':
        return "Dojang's allowance is used up or expired. Sign a new allowance.";
      case 'Superseded':
        return 'A newer version of this mandate is in force.';
      case 'NotAuthorized':
        return 'Only the agent named in the mandate may execute it.';
      case 'Unprotected':
      case 'BadMandate':
        return 'The contract does not accept the terms of this mandate.';
      default:
        return `The contract refused: ${error}.`;
    }
  }

  private async activate(rec: MandateRecord, m: Mandate): Promise<void> {
    const { wallet, pub } = this.clients;
    const blocked = this.cannotSponsor(m.owner);
    if (!wallet || blocked) return this.set(rec, 'blocked', `This version is signed but not yet on chain. ${blocked ?? ''}`.trim());
    try {
      const receipt = await this.send(
        `putting version ${m.version} of "${rec.title}" in force`,
        rec.digest,
        async () => {
          const { request } = await pub.simulateContract({ address: this.cfg.deployment.dojang, abi: ABI, functionName: 'activate', args: [m, rec.signature], account: wallet.account });
          if (this.paused()) throw new Held('The operator has paused the agent.');
          return wallet.writeContract(request);
        },
        m.owner,
      );
      if (receipt.status !== 'success') {
        this.store.note('warn', `Putting version ${m.version} of "${rec.title}" in force was refused on chain.`, { digest: rec.digest, tx: receipt.transactionHash });
        return;
      }
      this.store.note('info', `Put version ${m.version} of "${rec.title}" in force for the owner.`, { digest: rec.digest, tx: receipt.transactionHash });
      this.again = true; // the versions it retires should show as retired without waiting for the next tick
    } catch (e) {
      if (e instanceof Held) return this.set(rec, 'blocked', `This version is signed but not yet on chain. ${e.message}`);
      this.store.note('error', `Could not put version ${m.version} of "${rec.title}" in force: ${decodeRevert(e).error}`, { digest: rec.digest });
    }
  }

  private async execute(rec: MandateRecord, m: Mandate, plan: Plan, pool: PoolView, side: 'buy' | 'sell'): Promise<void> {
    const { wallet, pub } = this.clients;
    if (!wallet) return;
    const dojang = this.cfg.deployment.dojang;
    const common = { address: dojang, abi: ABI, account: wallet.account } as const;
    try {
      // A fill uses about 250,000 gas. Without that much the transaction would only fail, so say so instead.
      const [balance, gasPrice] = await Promise.all([pub.getBalance({ address: wallet.account.address }), pub.getGasPrice()]);
      if (balance < gasPrice * 500_000n) {
        this.set(rec, 'blocked', `${plan.why} The agent's own address (${wallet.account.address}) has too little HSK to pay for gas.`, plan.edge);
        return;
      }
      const receipt = await this.send(`executing "${rec.title}"`, rec.digest, async () => {
        if (plan.permit) {
          const { request } = await pub.simulateContract({
            ...common,
            functionName: 'fillWithPermit',
            args: [m, rec.signature, plan.amount, plan.feeBps, plan.minOwnerOut, plan.permit.permit, plan.permit.signature],
          });
          this.lastLook(rec, m, pool, plan);
          return wallet.writeContract(request);
        }
        const { request } = await pub.simulateContract({ ...common, functionName: 'fill', args: [m, rec.signature, plan.amount, plan.feeBps, plan.minOwnerOut] });
        this.lastLook(rec, m, pool, plan);
        return wallet.writeContract(request);
      });
      if (receipt.status !== 'success') {
        this.store.note('warn', `The execution of "${rec.title}" was refused on chain; nothing moved.`, { digest: rec.digest, tx: receipt.transactionHash });
        return;
      }
      const block = await pub.getBlock({ blockNumber: receipt.blockNumber });
      // Only this contract's own event for this mandate counts; a token could emit a look-alike.
      const own = receipt.logs.filter((l) => l.address.toLowerCase() === dojang.toLowerCase());
      const log = parseEventLogs({ abi: dojangAbi, logs: own, eventName: 'Filled' }).find((l) => l.args.digest.toLowerCase() === rec.digest.toLowerCase());
      if (!log) return;
      const fill = this.ledger.record(log, Number(block.timestamp), gasOf(receipt));
      // The reference seen just before sending is the fairest yardstick for this fill.
      if (pool.refPrice && fill.price !== null) {
        fill.refPrice = pool.refPrice;
        fill.edgeBps = edgeBps(side, fill.price, pool.refPrice);
        this.store.addFill({ ...fill });
      }
      const left = m.maxSell - BigInt(rec.spent) - plan.amount;
      this.store.updateMandate(rec.digest, {
        dueSince: undefined,
        spent: (BigInt(rec.spent) + plan.amount).toString(),
        lastFill: Number(block.timestamp),
        next: {
          at: Date.now(),
          state: 'wait',
          why: left <= 0n ? 'Executed in full.' : m.minInterval ? `Executed. Next execution allowed in ${fmtDuration(m.minInterval)}.` : 'Executed. Looking at what is left.',
          edgeBps: fill.edgeBps,
        },
      });
      const sell = side === 'buy' ? pool.quote : pool.base;
      const buy = side === 'buy' ? pool.base : pool.quote;
      const graded = fill.edgeBps === null ? '' : `, ${bps(fill.edgeBps)} against ${referenceShort(this.cfg.network)}`;
      this.store.note('info', `Executed "${rec.title}": ${fmtAmount(plan.amount, sell)} → ${fmtAmount(BigInt(fill.ownerOut), buy)} at ${fmtNumber(fill.price ?? 0)}${graded}. ${plan.why}`, {
        digest: rec.digest,
        tx: receipt.transactionHash,
      });
    } catch (e) {
      if (e instanceof Held) {
        this.set(rec, 'wait', e.message, plan.edge);
        return;
      }
      const { error, args } = decodeRevert(e);
      this.store.note('warn', `Did not execute "${rec.title}": ${this.explain(m, error, args)}`, { digest: rec.digest });
    }
  }
}

/**
 * What the owner must receive for an execution simulated at `edge` to still be `wanted` better than
 * the reference it was measured against. Rounded up, in the owner's favour.
 */
export function atEdge(ownerOut: bigint, wantedBps: number, edgeBps: number): bigint {
  // The factor wanted/seen is taken a little too high rather than a little too low at every step:
  // its numerator rounded up, its denominator down, the division up.
  const numerator = BigInt(Math.ceil((1 + wantedBps / 10_000) * 1e12));
  const denominator = BigInt(Math.floor((1 + edgeBps / 10_000) * 1e12));
  return (ownerOut * numerator + denominator - 1n) / denominator;
}

/** The contract's `rateAt`, mirrored so the agent can tell how far the market is from a mandate's price. */
export function rateAt(m: Mandate, timestamp: number): bigint {
  const t = BigInt(timestamp);
  if (m.startRateE18 === m.endRateE18 || t <= m.validAfter) return m.startRateE18;
  if (t >= m.validUntil) return m.endRateE18;
  const elapsed = t - m.validAfter;
  const span = m.validUntil - m.validAfter;
  // Both branches round the rate up, as the contract does.
  return m.startRateE18 > m.endRateE18
    ? m.startRateE18 - ((m.startRateE18 - m.endRateE18) * elapsed) / span
    : m.startRateE18 + ((m.endRateE18 - m.startRateE18) * elapsed + span - 1n) / span;
}

export function decodeRevert(e: unknown): { error: string; args: readonly unknown[] } {
  if (e instanceof BaseError) {
    const reverted = e.walk((x) => x instanceof ContractFunctionRevertedError);
    if (reverted instanceof ContractFunctionRevertedError) {
      if (reverted.data?.errorName) return { error: reverted.data.errorName, args: reverted.data.args ?? [] };
      if (reverted.reason) return { error: reverted.reason, args: [] };
      // Permit2 moves tokens with a helper that reverts with a plain string when the wallet is short.
      return { error: reverted.signature ?? reverted.shortMessage, args: [] };
    }
    return { error: e.shortMessage, args: [] };
  }
  return { error: messageOf(e), args: [] };
}

function messageOf(e: unknown): string {
  return e instanceof BaseError ? e.shortMessage : e instanceof Error ? e.message : String(e);
}

function sameSeries(o: MandateRecord, m: Mandate): boolean {
  return o.mandate.owner.toLowerCase() === m.owner.toLowerCase() && BigInt(o.mandate.series) === m.series;
}

function min(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}

function max(a: bigint, b: bigint): bigint {
  return a > b ? a : b;
}

function bps(value: number): string {
  return `${value >= 0 ? '+' : '−'}${(Math.abs(value) / 100).toFixed(2)}%`;
}

function pct(fraction: number): string {
  return `${(Math.abs(fraction) * 100).toFixed(2)}%`;
}
