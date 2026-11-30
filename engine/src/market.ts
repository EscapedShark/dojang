// Watches the HSKSwap pools and the reference prices, and keeps a short history of the gap between them.
import type { Address } from 'viem';
import { erc20Abi, factoryAbi, poolAbi } from './abi/external.ts';
import type { Clients } from './chain.ts';
import type { Network, Token } from './config.ts';
import { tokenBySymbol } from './config.ts';
import { fetchReference } from './reference.ts';
import type { Reference } from './reference.ts';
import { priceFromSqrtX96 } from './units.ts';

const TWAP_WINDOW = 1800;
const LN_TICK = Math.log(1.0001);

const observationsAbi = [
  {
    type: 'function', name: 'observations', stateMutability: 'view', inputs: [{ type: 'uint256' }],
    outputs: [
      { name: 'blockTimestamp', type: 'uint32' }, { name: 'tickCumulative', type: 'int56' },
      { name: 'secondsPerLiquidityCumulativeX128', type: 'uint160' }, { name: 'initialized', type: 'bool' },
    ],
  },
] as const;

export type PoolView = {
  asset: string;
  base: Token;
  quote: Token;
  fee: number;
  address: Address;
  baseIsToken0: boolean;
  /** Spot price of the asset in the quote token, before fees. */
  price: number;
  /** The pool's 30-minute average price, or null when the pool's history does not reach back that far. */
  twapPrice: number | null;
  /** Pool-native ticks (token1 per token0). */
  tick: number;
  twapTick: number | null;
  liquidity: string;
  /** Unix time of the pool's latest price observation: the last block in which its price moved or its liquidity changed. */
  lastTouched: number;
  /** When this view was read, in milliseconds. A pool that could not be read keeps its last view, and its age with it. */
  at: number;
  reference: Reference | null;
  /** What the pool is compared with: the exchange price where there is one, else the pool's own average. */
  refPrice: number | null;
  refKind: Network['reference'];
  /** Pool price relative to the reference, in basis points. Positive: the asset costs more in the pool. */
  gapBps: number | null;
};

export type Snapshot = {
  at: number;
  block: number;
  pools: PoolView[];
  /** What the Dojang contract itself holds of each token right now. It should always be nothing. */
  held: { symbol: string; balance: string }[];
};
export type HistoryPoint = { t: number; pool: number; ref: number | null };

export class Market {
  private readonly clients: Clients;
  private readonly network: Network;
  private readonly dojang: Address;
  private pools: { asset: string; base: Token; quote: Token; fee: number; address: Address; baseIsToken0: boolean; sibling: Address | null }[] = [];
  private refs = new Map<string, Reference>();
  private refsAt = 0;
  snapshot: Snapshot | null = null;
  readonly history = new Map<string, HistoryPoint[]>();

  constructor(clients: Clients, network: Network, dojang: Address) {
    this.clients = clients;
    this.network = network;
    this.dojang = dojang;
  }

  async init(): Promise<void> {
    for (const spec of this.network.pools) {
      const base = tokenBySymbol(this.network, spec.base);
      const quote = tokenBySymbol(this.network, spec.quote);
      const address = await this.clients.pub.readContract({
        address: this.network.factory,
        abi: factoryAbi,
        functionName: 'getPool',
        args: [base.address, quote.address, spec.fee],
      });
      if (/^0x0+$/.test(address)) throw new Error(`No ${spec.base}/${spec.quote} pool with fee ${spec.fee} on ${this.network.label}`);
      const baseIsToken0 = base.address.toLowerCase() < quote.address.toLowerCase();
      let sibling: Address | null = null;
      if (spec.sibling) {
        sibling = await this.clients.pub.readContract({ address: this.network.factory, abi: factoryAbi, functionName: 'getPool', args: [base.address, quote.address, spec.sibling] });
        if (/^0x0+$/.test(sibling)) throw new Error(`No ${spec.base}/${spec.quote} pool with fee ${spec.sibling} to compare with`);
      }
      this.pools.push({ asset: base.symbol, base, quote, fee: spec.fee, address, baseIsToken0, sibling });
    }
  }

  poolAddresses(): Address[] {
    return this.pools.map((p) => p.address);
  }

  private async refreshReferences(): Promise<void> {
    if (this.network.reference !== 'exchange' || Date.now() - this.refsAt < 8_000) return;
    this.refsAt = Date.now();
    const assets = this.pools.map((p) => p.base.ref).filter((a): a is NonNullable<Token['ref']> => !!a);
    const results = await Promise.all(assets.map((a) => fetchReference(a)));
    for (const r of results) this.refs.set(r.asset, r);
  }

  async refresh(block: number): Promise<Snapshot> {
    const { pub } = this.clients;
    // The time a reading is given is the time it was asked for. Answers come back at different speeds,
    // and stamping them all when the slowest one arrives would call an old price fresh.
    const asked = Date.now();
    const before = this.snapshot?.held ?? [];
    const [, held, states] = await Promise.all([
      this.refreshReferences(),
      Promise.all(
        this.network.tokens.map(async (t) => ({
          symbol: t.symbol,
          // One token that cannot be read just now keeps its last figure; the tick goes on.
          balance: await pub
            .readContract({ address: t.address, abi: erc20Abi, functionName: 'balanceOf', args: [this.dojang] })
            .then((b) => b.toString())
            .catch(() => before.find((h) => h.symbol === t.symbol)?.balance ?? '0'),
        })),
      ),
      Promise.all(
        this.pools.map(async (p) => {
          const [slot0, liquidity, observed] = await Promise.all([
            pub.readContract({ address: p.address, abi: poolAbi, functionName: 'slot0' }),
            pub.readContract({ address: p.address, abi: poolAbi, functionName: 'liquidity' }),
            // A pool whose history does not reach back far enough still has a price worth showing.
            pub.readContract({ address: p.address, abi: poolAbi, functionName: 'observe', args: [[TWAP_WINDOW, 0]] }).catch(() => null),
          ]);
          const [last, other] = await Promise.all([
            pub.readContract({ address: p.address, abi: observationsAbi, functionName: 'observations', args: [BigInt(slot0[2])] }),
            p.sibling ? pub.readContract({ address: p.sibling, abi: poolAbi, functionName: 'slot0' }) : null,
          ]);
          return { slot0, liquidity, observed, lastTouched: Number(last[0]), siblingSqrt: other ? other[0] : null };
        }).map((reading) => reading.catch(() => null)),
      ),
    ]);

    const at = Date.now();
    const previous = this.snapshot?.pools ?? [];
    const pools: PoolView[] = this.pools.flatMap((p, i) => {
      const s = states[i];
      // A pool that could not be read keeps its last known view, with the time it was read: the page
      // can still show it, and the agent, which looks at that time, does not act on it.
      if (!s) return previous.filter((v) => v.asset === p.asset);
      const [d0, d1] = p.baseIsToken0 ? [p.base.decimals, p.quote.decimals] : [p.quote.decimals, p.base.decimals];
      const raw = priceFromSqrtX96(s.slot0[0], d0, d1);
      const cumulative = s.observed?.[0];
      // No average is better than a made-up one: when the history is too short, there is none.
      const twapTick = cumulative ? Math.floor(Number((cumulative[1] as bigint) - (cumulative[0] as bigint)) / TWAP_WINDOW) : null;
      const rawTwap = twapTick === null ? null : Math.exp(twapTick * LN_TICK) * 10 ** (d0 - d1);
      const price = p.baseIsToken0 ? raw : 1 / raw;
      const twapPrice = rawTwap === null ? null : p.baseIsToken0 ? rawTwap : 1 / rawTwap;
      const reference = (p.base.ref && this.refs.get(p.base.ref)) || null;
      const refKind = this.network.reference;
      let siblingPrice: number | null = null;
      if (s.siblingSqrt !== null) {
        const rawOther = priceFromSqrtX96(s.siblingSqrt, d0, d1);
        siblingPrice = p.baseIsToken0 ? rawOther : 1 / rawOther;
      }
      const refPrice = refKind === 'exchange' ? (reference?.price ?? null) : refKind === 'sibling' ? siblingPrice : twapPrice;
      const view: PoolView = {
        asset: p.asset,
        base: p.base,
        quote: p.quote,
        fee: p.fee,
        address: p.address,
        baseIsToken0: p.baseIsToken0,
        price,
        twapPrice,
        tick: s.slot0[1],
        twapTick,
        liquidity: s.liquidity.toString(),
        lastTouched: s.lastTouched,
        at: asked,
        reference,
        refPrice,
        refKind,
        gapBps: refPrice ? (price / refPrice - 1) * 10_000 : null,
      };
      return [view];
    });

    for (const p of pools) {
      if (p.at !== asked) continue; // not read this time: no new point
      const series = this.history.get(p.asset) ?? [];
      series.push({ t: at, pool: p.price, ref: p.refPrice });
      if (series.length > 1500) series.splice(0, series.length - 1500);
      this.history.set(p.asset, series);
    }
    this.snapshot = { at: asked, block, pools, held };
    return this.snapshot;
  }

  pool(asset: string): PoolView | undefined {
    return this.snapshot?.pools.find((p) => p.asset === asset);
  }

  /** Current price of every asset in the quote token, for sizing and for drafts. A pool not read for a minute has none. */
  prices(): Record<string, number | undefined> {
    const out: Record<string, number | undefined> = {};
    for (const p of this.snapshot?.pools ?? []) if (Date.now() - p.at < 60_000) out[p.asset] = p.refPrice ?? p.price;
    return out;
  }
}
