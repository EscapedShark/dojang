// Reads every Filled event of the Dojang contract from the chain, prices each fill against the
// reference, and works out positions and profit and loss per owner. Everything here can be rebuilt
// from the chain; only the reference price at the time of a fill is the engine's own observation.
import { formatEther } from 'viem';
import type { Address, Hex, Log } from 'viem';
import { dojangAbi } from './abi/dojang.ts';
import type { Clients } from './chain.ts';
import type { Clock } from './clock.ts';
import type { Config, Token } from './config.ts';
import { quoteToken, tokenByAddress } from './config.ts';
import type { Market } from './market.ts';
import type { FillRecord, Store } from './store.ts';
import { toNumber } from './units.ts';

const CHUNK = 4_000;
/** A fill older than this when first seen is not graded: the reference price has moved on. */
const FRESH_SECONDS = 90;

type FilledArgs = {
  digest: Hex;
  owner: Address;
  executor: Address;
  sellToken: Address;
  buyToken: Address;
  sold: bigint;
  ownerOut: bigint;
  fee: bigint;
  minOut: bigint;
  twapTick: number;
  tickAfter: number;
};

export type AssetPnl = {
  asset: string;
  /** Net amount of the asset acquired through Dojang and still held, by these fills. */
  position: number;
  /** What that position cost, in the quote token. */
  cost: number;
  avgCost: number | null;
  price: number | null;
  value: number | null;
  unrealized: number | null;
  realized: number;
  bought: number;
  sold: number;
};

export type Pnl = {
  quote: string;
  assets: AssetPnl[];
  totals: {
    fills: number;
    volume: number;
    realized: number;
    unrealized: number | null;
    /** Value gained or lost against the exchange price at the moment of each fill, summed. */
    edgeValue: number;
    gradedVolume: number;
    feesPaid: number;
  };
};

export class Ledger {
  private readonly cfg: Config;
  private readonly clients: Clients;
  private readonly market: Market;
  private readonly store: Store;
  private readonly quote: Token;
  private readonly clock: Clock;

  constructor(cfg: Config, clients: Clients, market: Market, store: Store, clock: Clock) {
    this.cfg = cfg;
    this.clients = clients;
    this.market = market;
    this.store = store;
    this.quote = quoteToken(cfg.network);
    this.clock = clock;
  }

  /** Pull Filled events up to the head of the chain. */
  async sync(head: number): Promise<void> {
    let from = Math.max(this.store.cursor + 1, this.cfg.deployment.block);
    while (from <= head) {
      const to = Math.min(from + CHUNK - 1, head);
      const logs = await this.clients.pub.getContractEvents({
        address: this.cfg.deployment.dojang,
        abi: dojangAbi,
        eventName: 'Filled',
        fromBlock: BigInt(from),
        toBlock: BigInt(to),
      });
      const times = new Map<bigint, number>();
      for (const log of logs) {
        if (!times.has(log.blockNumber)) {
          const block = await this.clients.pub.getBlock({ blockNumber: log.blockNumber });
          times.set(log.blockNumber, Number(block.timestamp));
        }
        this.record(log, times.get(log.blockNumber) as number, null);
      }
      this.store.cursor = to;
      from = to + 1;
    }
  }

  /** Store one Filled log. `gasHsk` is known only for fills this engine sent. */
  record(log: Log<bigint, number, false> & { args: unknown }, time: number, gasHsk: number | null): FillRecord {
    const a = log.args as FilledArgs;
    const fill: FillRecord = {
      tx: log.transactionHash,
      logIndex: log.logIndex,
      block: Number(log.blockNumber),
      time,
      digest: a.digest,
      owner: a.owner,
      executor: a.executor,
      sellToken: a.sellToken,
      buyToken: a.buyToken,
      sold: a.sold.toString(),
      ownerOut: a.ownerOut.toString(),
      fee: a.fee.toString(),
      minOut: a.minOut.toString(),
      twapTick: a.twapTick,
      tickAfter: a.tickAfter,
      asset: null,
      side: null,
      price: null,
      refPrice: null,
      edgeBps: null,
      gasHsk,
    };
    const priced = this.price(a.sellToken, a.buyToken, a.sold, a.ownerOut + (selfExecuted(a) ? a.fee : 0n));
    if (priced) {
      fill.asset = priced.asset;
      fill.side = priced.side;
      fill.price = priced.price;
      const ref = this.market.pool(priced.asset)?.refPrice ?? null;
      if (ref && Math.abs(this.clock.now() - time) <= FRESH_SECONDS) {
        fill.refPrice = ref;
        fill.edgeBps = edgeBps(priced.side, priced.price, ref);
      }
    }
    this.store.addFill(fill);
    return fill;
  }

  /** The price a fill was done at, all fees included, in quote per asset. */
  price(sellToken: Address, buyToken: Address, sold: bigint, ownerOut: bigint): { asset: string; side: 'buy' | 'sell'; price: number; notional: number } | null {
    const sell = tokenByAddress(this.cfg.network, sellToken);
    const buy = tokenByAddress(this.cfg.network, buyToken);
    if (!sell || !buy || ownerOut === 0n || sold === 0n) return null;
    if (sell.address === this.quote.address) {
      const paid = toNumber(sold, sell);
      return { asset: buy.symbol, side: 'buy', price: paid / toNumber(ownerOut, buy), notional: paid };
    }
    if (buy.address === this.quote.address) {
      const got = toNumber(ownerOut, buy);
      return { asset: sell.symbol, side: 'sell', price: got / toNumber(sold, sell), notional: got };
    }
    return null;
  }

  fillsOf(owner?: string): FillRecord[] {
    const all = this.store.fills;
    return owner ? all.filter((f) => f.owner.toLowerCase() === owner.toLowerCase()) : [...all];
  }

  /** Positions and profit and loss from an owner's fills, at average cost. */
  pnl(owner: string): Pnl {
    const byAsset = new Map<string, AssetPnl>();
    const totals = { fills: 0, volume: 0, realized: 0, unrealized: 0 as number | null, edgeValue: 0, gradedVolume: 0, feesPaid: 0 };
    for (const f of this.fillsOf(owner)) {
      if (!f.asset || !f.side || f.price === null) continue;
      const base = this.cfg.network.tokens.find((t) => t.symbol === f.asset) as Token;
      const a = byAsset.get(f.asset) ?? { asset: f.asset, position: 0, cost: 0, avgCost: null, price: null, value: null, unrealized: null, realized: 0, bought: 0, sold: 0 };
      byAsset.set(f.asset, a);
      const buying = f.side === 'buy';
      // An owner who executes their own mandate is also the executor: the fee comes back to the same
      // wallet. It is then part of what they received, and not a fee they paid.
      const own = selfExecuted(f);
      const received = BigInt(f.ownerOut) + (own ? BigInt(f.fee) : 0n);
      const baseAmount = toNumber(buying ? received : BigInt(f.sold), base);
      const quoteAmount = toNumber(buying ? BigInt(f.sold) : received, this.quote);
      const feeQuote = own ? 0 : buying ? toNumber(BigInt(f.fee), base) * f.price : toNumber(BigInt(f.fee), this.quote);
      totals.fills++;
      totals.volume += quoteAmount;
      totals.feesPaid += feeQuote;
      if (f.refPrice !== null) {
        // What the owner gained or lost against trading the same amount of the asset at the reference.
        totals.edgeValue += buying ? baseAmount * (f.refPrice - f.price) : baseAmount * (f.price - f.refPrice);
        totals.gradedVolume += quoteAmount;
      }
      if (buying) {
        a.position += baseAmount;
        a.cost += quoteAmount;
        a.bought += baseAmount;
      } else {
        // Only the part that Dojang itself bought has a known cost. Anything sold beyond that came
        // from elsewhere in the wallet and has no profit or loss to report.
        const tracked = Math.min(baseAmount, a.position);
        const costOut = a.position > 0 ? (a.cost / a.position) * tracked : 0;
        a.realized += quoteAmount * (tracked / baseAmount) - costOut;
        a.position -= tracked;
        a.cost -= costOut;
        a.sold += baseAmount;
      }
    }
    for (const a of byAsset.values()) {
      if (a.position < 1e-12) {
        a.position = 0;
        a.cost = 0;
      }
      a.avgCost = a.position > 0 ? a.cost / a.position : null;
      const pool = this.market.pool(a.asset);
      a.price = pool?.refPrice ?? pool?.price ?? null;
      a.value = a.price === null ? null : a.position * a.price;
      a.unrealized = a.value === null ? null : a.value - a.cost;
      totals.realized += a.realized;
      if (totals.unrealized !== null) totals.unrealized = a.unrealized === null ? null : totals.unrealized + a.unrealized;
    }
    return { quote: this.quote.symbol, assets: [...byAsset.values()], totals };
  }
}

function selfExecuted(f: { owner: string; executor: string }): boolean {
  return f.owner.toLowerCase() === f.executor.toLowerCase();
}

/** How a fill compares with the reference: positive means the owner did better than the reference price. */
export function edgeBps(side: 'buy' | 'sell', price: number, ref: number): number {
  return (side === 'buy' ? ref / price - 1 : price / ref - 1) * 10_000;
}

export function gasOf(receipt: { gasUsed: bigint; effectiveGasPrice: bigint; l1Fee?: unknown }): number {
  let wei = receipt.gasUsed * receipt.effectiveGasPrice;
  // OP Stack chains add a fee for posting the transaction to L1.
  if (typeof receipt.l1Fee === 'bigint') wei += receipt.l1Fee;
  else if (typeof receipt.l1Fee === 'string') wei += BigInt(receipt.l1Fee);
  return Number(formatEther(wei));
}
