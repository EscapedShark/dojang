// Turns a request in trading terms ("buy 100 USDT of WBTC in 4 hourly slices") into a Mandate ready
// to sign, together with a plain statement of what the owner is agreeing to and the worst that can
// happen under it. Nothing here needs the chain or a key.
import { getAddress, isAddress } from 'viem';
import type { Address } from 'viem';
import type { Network, Token } from './config.ts';
import { quoteToken, tokenBySymbol } from './config.ts';
import {
  MAX_FEE_BPS,
  MAX_UNFLOORED_SLIP_TICKS,
  TRIGGER_AT_OR_BELOW,
  TRIGGER_NONE,
  ZERO_ADDRESS,
  hashMandate,
  intentHash,
  mandateToJson,
  mandateTypedData,
} from './mandate.ts';
import type { Intent, Mandate, MandateJson } from './mandate.ts';
import {
  bpsFromTicks,
  fmtAmountLimit,
  fmtDuration,
  fmtDurationExact,
  fmtNumber,
  fmtRateLimit,
  fmtWindow,
  parseAmount,
  priceFromTick,
  priceToE18,
  rateFromPrice,
  tickFromPrice,
  ticksFromBps,
  toNumber,
} from './units.ts';

export type DraftRequest = {
  owner: string;
  kind: Intent['kind'];
  side: 'buy' | 'sell';
  /** The asset being bought or sold against the quote token, e.g. "WBTC". */
  asset: string;
  /** Total size. In the quote token for buys and in the asset for sells, unless `amountIn` says otherwise. */
  amount: string | number;
  amountIn?: 'quote' | 'asset';
  /** limit: the worst acceptable price. dca, accumulate: an optional hard limit on the price. */
  limitPrice?: string | number;
  /** patient: explicit start and end prices, or offsets from the current price in basis points. */
  startPrice?: string | number;
  endPrice?: string | number;
  startBps?: number;
  endBps?: number;
  /** dca */
  slices?: number;
  everySeconds?: number;
  /** accumulate: size of one execution, in the token being sold. */
  perFill?: string | number;
  /** accumulate, dca: how much better than the exchange price the pool must be. */
  minEdgeBps?: number;
  /** stop */
  stopPrice?: string | number;
  floorPrice?: string | number;
  hours?: number;
  /** Width of the band around the pool's average price, in basis points. */
  bandBps?: number;
  /** Let anyone execute instead of only the agent. */
  open?: boolean;
  feeBps?: number;
  /** Set both to replace an existing mandate: same series, next version. */
  series?: string;
  version?: string;
};

export type DraftContext = {
  network: Network;
  dojang: Address;
  agent: Address | null;
  agentFeeBps: number;
  now: number;
  /** Current price of each asset in the quote token (exchange reference, or the pool where there is none). */
  prices: Record<string, number | undefined>;
  /** What the pool is compared with on this network: "the price on exchanges", and its short form "exchanges". */
  refName: string;
  refShort: string;
};

export type Term = { label: string; value: string };

export type Draft = {
  digest: string;
  mandate: MandateJson;
  intent: Intent;
  typedData: ReturnType<typeof mandateTypedData>;
  summary: { title: string; terms: Term[]; worstCase: string[]; warnings: string[] };
};

const MAX_HOURS = 24 * 30;
const E18 = 10n ** 18n;

function ceilDiv(a: bigint, b: bigint): bigint {
  return (a + b - 1n) / b;
}

export class DraftError extends Error {}

function need<T>(value: T | undefined, what: string): T {
  if (value === undefined || value === null || value === '') throw new DraftError(`Missing ${what}.`);
  return value;
}

function positive(n: number | undefined, fallback: number, what: string): number {
  const v = n ?? fallback;
  if (!Number.isFinite(v) || v <= 0) throw new DraftError(`${what} must be greater than zero.`);
  return v;
}

/** Numbers typed by people are read strictly; anything unclear is refused, in words the person can act on. */
function amountOf(value: string | number | undefined, token: Token, what = 'the amount'): bigint {
  try {
    return parseAmount(need(value, what), token);
  } catch (e) {
    throw e instanceof DraftError ? e : new DraftError(e instanceof Error ? e.message : `Could not read ${what}.`);
  }
}

function priceE18(value: string | number | undefined, what: string): bigint {
  try {
    return priceToE18(need(value, what));
  } catch (e) {
    throw e instanceof DraftError ? e : new DraftError(e instanceof Error ? e.message : `Could not read ${what}.`);
  }
}

function priceOf(value: string | number | undefined, what: string): number {
  return Number(priceE18(value, what)) / 1e18;
}

const KINDS = ['limit', 'patient', 'dca', 'accumulate', 'stop'] as const;
const NUMERIC = ['startBps', 'endBps', 'slices', 'everySeconds', 'minEdgeBps', 'hours', 'bandBps', 'feeBps'] as const;
const QUANTITIES = ['amount', 'limitPrice', 'startPrice', 'endPrice', 'perFill', 'stopPrice', 'floorPrice'] as const;

/**
 * Checks a request that came over HTTP or from a model before anything is built from it. Types are
 * taken literally: the text "false" is not the boolean false, and it would otherwise open a mandate
 * to everyone.
 */
export function checkRequest(body: unknown): DraftRequest {
  if (!body || typeof body !== 'object') throw new DraftError('The request is empty.');
  const b = body as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  if (typeof b.owner !== 'string') throw new DraftError('Connect a wallet first.');
  out.owner = b.owner;
  if (!KINDS.includes(b.kind as (typeof KINDS)[number])) throw new DraftError(`The kind of mandate must be one of: ${KINDS.join(', ')}.`);
  out.kind = b.kind;
  if (b.side !== 'buy' && b.side !== 'sell') throw new DraftError('Say whether to buy or to sell.');
  out.side = b.side;
  if (typeof b.asset !== 'string' || b.asset.length > 16) throw new DraftError('Name the asset to trade.');
  out.asset = b.asset;
  if (b.amountIn !== undefined && b.amountIn !== 'quote' && b.amountIn !== 'asset') throw new DraftError('amountIn must be "quote" or "asset".');
  out.amountIn = b.amountIn;
  for (const key of QUANTITIES) {
    const v = b[key];
    if (v === undefined || v === null) continue;
    if (typeof v === 'number' ? !Number.isFinite(v) || v < 0 : typeof v !== 'string' || v.length > 40) throw new DraftError(`${key} must be a number.`);
    out[key] = v;
  }
  for (const key of NUMERIC) {
    const v = b[key];
    if (v === undefined || v === null) continue;
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) throw new DraftError(`${key} must be a number.`);
    out[key] = v;
  }
  if (b.open !== undefined && b.open !== null) {
    if (typeof b.open !== 'boolean') throw new DraftError('open must be true or false.');
    out.open = b.open;
  }
  for (const key of ['series', 'version'] as const) {
    const v = b[key];
    if (v === undefined || v === null) continue;
    if (typeof v !== 'string' || !/^\d{1,78}$/.test(v)) throw new DraftError(`${key} must be a whole number.`);
    out[key] = v;
  }
  return out as DraftRequest;
}

function randomSeries(): bigint {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  return BigInt(`0x${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`);
}

export function buildDraft(req: DraftRequest, ctx: DraftContext): Draft {
  if (!isAddress(req.owner)) throw new DraftError('Connect a wallet first.');
  const owner = getAddress(req.owner);
  const quote = quoteToken(ctx.network);
  let base: Token;
  try {
    base = tokenBySymbol(ctx.network, need(req.asset, 'the asset'));
  } catch {
    const known = ctx.network.tokens.filter((t) => !t.quote).map((t) => t.symbol).join(', ');
    throw new DraftError(`"${req.asset}" is not traded here. Available: ${known}.`);
  }
  if (base.quote) throw new DraftError(`Pick the asset to trade against ${quote.symbol}, not ${quote.symbol} itself.`);
  if (req.side !== 'buy' && req.side !== 'sell') throw new DraftError('Say whether to buy or to sell.');
  const pool = ctx.network.pools.find((p) => p.base === base.symbol && p.quote === quote.symbol);
  if (!pool) throw new DraftError(`There is no ${base.symbol}/${quote.symbol} pool on ${ctx.network.label}.`);

  const side = req.side;
  const sell = side === 'buy' ? quote : base;
  const buy = side === 'buy' ? base : quote;
  const price = ctx.prices[base.symbol];
  const warnings: string[] = [];

  // ---- size
  const sizeUnit = req.amountIn ?? (side === 'buy' ? 'quote' : 'asset');
  let maxSell: bigint;
  if ((sizeUnit === 'quote') === (side === 'buy')) {
    maxSell = amountOf(req.amount, sell);
  } else {
    // The size was given in the token to be received. A mandate is limited in what it sells, so the
    // size is converted: at the limit price where there is one (the budget then buys exactly that
    // much at the limit), at the current price otherwise.
    const other = side === 'buy' ? base : quote;
    const otherRaw = amountOf(req.amount, other);
    const given = toNumber(otherRaw, other);
    // A hard price limit is the price the order is sized for, in a limit order and in a schedule or a
    // lag-capture order that carries one: at the limit the budget buys exactly the amount asked for.
    const atLimit = req.limitPrice !== undefined && (req.kind === 'limit' || req.kind === 'dca' || req.kind === 'accumulate');
    const at = atLimit ? priceE18(req.limitPrice, 'the limit price') : price ? priceToE18(price) : undefined;
    if (!at) throw new DraftError(`No current ${base.symbol} price to convert the amount with; give it in ${sell.symbol}.`);
    // In whole units, rounded up: the budget must not fall a unit short of what was asked for.
    const [unitBase, unitQuote] = [10n ** BigInt(base.decimals), 10n ** BigInt(quote.decimals)];
    maxSell = side === 'buy' ? ceilDiv(otherRaw * at * unitQuote, E18 * unitBase) : ceilDiv(otherRaw * E18 * unitBase, at * unitQuote);
    warnings.push(
      `You gave the size as ${fmtNumber(given)} ${other.symbol}. A mandate is limited in what it sells, so this one is for up to ${fmtAmountLimit(maxSell, sell, 'up')}: ${atLimit ? 'that much at the limit price, and more if the pool gives a better one' : `${fmtNumber(given)} ${other.symbol} at the current price`}.`,
    );
  }
  if (maxSell <= 0n) throw new DraftError('The amount must be greater than zero.');

  // Limit and patient orders are for anyone to execute. So is a stop where the agent has no exchange
  // price to act on ahead of the pool: its trigger then binds every executor, on chain.
  const open = req.open ?? (req.kind === 'limit' || req.kind === 'patient' || (req.kind === 'stop' && ctx.network.reference !== 'exchange'));
  if (!open && !ctx.agent) throw new DraftError('No agent is running, so only mandates that anyone may execute can be drafted.');
  const agent = open ? ZERO_ADDRESS : (ctx.agent as Address);
  const maxFeeBps = Math.round(req.feeBps ?? (open ? 10 : ctx.agentFeeBps));
  if (maxFeeBps < 0 || maxFeeBps > MAX_FEE_BPS) throw new DraftError(`The executor fee must be between 0 and ${MAX_FEE_BPS / 100}%.`);

  const m: Mandate = {
    owner,
    agent,
    sellToken: sell.address,
    buyToken: buy.address,
    poolFee: pool.fee,
    maxSell,
    maxSellPerFill: maxSell,
    minSellPerFill: 0n,
    minInterval: 0,
    // A minute back, so the mandate is in force at once even if this clock runs a little ahead of the chain's.
    validAfter: BigInt(ctx.now - 60),
    validUntil: 0n,
    startRateE18: 0n,
    endRateE18: 0n,
    twapWindow: 0,
    maxTwapSlipTicks: 0,
    triggerKind: TRIGGER_NONE,
    triggerTick: 0,
    maxFeeBps,
    series: req.series ? BigInt(req.series) : randomSeries(),
    version: req.version ? BigInt(req.version) : 0n,
    intentHash: '0x',
  };

  const verb = side === 'buy' ? 'Buy' : 'Sell';
  const sizeText = side === 'buy' ? `${base.symbol} with up to ${fmtAmountLimit(maxSell, sell, 'up')}` : `up to ${fmtAmountLimit(maxSell, sell, 'up')}`;
  // A price the owner must never do worse than, shown from the rate that will be signed: the highest
  // for a purchase (rounded up), the lowest for a sale (rounded down).
  const worstPrice = (rateE18: bigint) => fmtRateLimit(rateE18, side, base, quote);
  const who = open ? 'Anyone may execute it' : 'Only the Dojang agent may execute it';
  let hours: number;
  let intent: Intent;
  let title: string;

  switch (req.kind) {
    case 'limit': {
      const limit = priceE18(req.limitPrice, 'the limit price');
      m.startRateE18 = m.endRateE18 = rateFromPrice(limit, side, base, quote);
      m.minSellPerFill = maxSell / 10n;
      hours = positive(req.hours, 72, 'The duration');
      const shown = worstPrice(m.startRateE18);
      if (price) {
        const off = side === 'buy' ? Number(limit) / 1e18 / price - 1 : 1 - Number(limit) / 1e18 / price;
        if (off > 0.03) warnings.push(`The limit is ${(off * 100).toFixed(1)}% ${side === 'buy' ? 'above' : 'below'} the current price, so it can execute right away. You still receive the pool's price, not the limit.`);
      }
      title = `${verb} ${base.symbol} at ${shown} or better`;
      intent = {
        kind: 'limit',
        text: `${verb} ${sizeText} at ${shown} ${quote.symbol} per ${base.symbol} or better. ${who}, in parts if the pool cannot take it all at that price.`,
        params: { side, asset: base.symbol, limitPrice: shown },
      };
      break;
    }
    case 'patient': {
      const from = req.startPrice !== undefined ? priceOf(req.startPrice, 'the starting price') : undefined;
      const to = req.endPrice !== undefined ? priceOf(req.endPrice, 'the end price') : undefined;
      if ((from === undefined || to === undefined) && !price) throw new DraftError(`No current ${base.symbol} price; give explicit start and end prices.`);
      const better = positive(req.startBps, 100, 'The starting offset') / 10_000;
      const worse = (req.endBps ?? 30) / 10_000;
      const start = from ?? (price as number) * (side === 'buy' ? 1 - better : 1 + better);
      const end = to ?? (price as number) * (side === 'buy' ? 1 + worse : 1 - worse);
      if (side === 'buy' ? start > end : start < end) throw new DraftError('The starting price must be the better one for you; the order relaxes toward the end price.');
      m.startRateE18 = rateFromPrice(priceToE18(start), side, base, quote);
      m.endRateE18 = rateFromPrice(priceToE18(end), side, base, quote);
      m.minSellPerFill = maxSell / 10n;
      hours = positive(req.hours, 6, 'The duration');
      title = `${verb} ${base.symbol} patiently, ${worstPrice(m.startRateE18)} → ${worstPrice(m.endRateE18)}`;
      intent = {
        kind: 'patient',
        text: `${verb} ${sizeText}. Ask for ${worstPrice(m.startRateE18)} ${quote.symbol} per ${base.symbol} at first and relax step by step to ${worstPrice(m.endRateE18)} over ${fmtDuration(hours * 3600)}, so the order can execute as soon as the pool offers the going price. ${who}.`,
        params: { side, asset: base.symbol, startPrice: worstPrice(m.startRateE18), endPrice: worstPrice(m.endRateE18) },
      };
      break;
    }
    case 'dca': {
      const slices = Math.round(positive(req.slices, 4, 'The number of slices'));
      const every = Math.round(positive(req.everySeconds, 3600, 'The interval'));
      if (slices > 500) throw new DraftError('At most 500 slices.');
      if (every < 60) throw new DraftError('The interval must be at least one minute.');
      const slice = maxSell / BigInt(slices);
      if (slice === 0n) throw new DraftError('The amount is too small to split into that many slices.');
      const band = bandTicks(req.bandBps);
      let patience = open ? 0 : Math.min(Math.floor(every / 2), 1800);
      const minEdgeBps = Math.round(req.minEdgeBps ?? 20);
      // A duration the owner names is a limit like any other: the whole schedule has to fit inside it,
      // waiting included.
      if (req.hours !== undefined) {
        const room = positive(req.hours, 1, 'The duration') * 3600 - (slices - 1) * every;
        if (room <= 0) {
          throw new DraftError(`${slices} executions ${fmtDurationExact(every)} apart take at least ${fmtDurationExact((slices - 1) * every)}. That does not fit in ${fmtDurationExact(req.hours * 3600)}.`);
        }
        patience = Math.max(0, Math.min(patience, Math.floor(room / slices) - 60));
      }
      m.maxSellPerFill = m.minSellPerFill = slice;
      m.maxSell = slice * BigInt(slices);
      m.minInterval = every;
      m.twapWindow = 1800;
      m.maxTwapSlipTicks = band;
      let cap = '';
      if (req.limitPrice !== undefined) {
        const limit = priceE18(req.limitPrice, 'the price limit');
        m.startRateE18 = m.endRateE18 = rateFromPrice(limit, side, base, quote);
        cap = ` Never ${side === 'buy' ? 'above' : 'below'} ${worstPrice(m.startRateE18)} ${quote.symbol} per ${base.symbol}.`;
      }
      hours = req.hours ?? (slices * (every + patience) + every) / 3600;
      title = `${verb} ${base.symbol} in ${slices} slices, one every ${fmtDurationExact(every)}`;
      const each = `${verb} ${fmtAmountLimit(slice, sell, 'up')} ${side === 'buy' ? `of ${base.symbol} ` : ''}every ${fmtDurationExact(every)}, ${slices} times.${cap}`;
      intent = {
        kind: 'dca',
        text:
          patience > 0
            ? `${each} When a slice is due, wait up to ${fmtDuration(patience)} for the pool to be at least ${(minEdgeBps / 100).toFixed(2)}% better than ${ctx.refName}, then execute regardless. ${who}.`
            : `${each} ${who}.`,
        params: patience > 0 ? { side, asset: base.symbol, slices, everySeconds: every, patienceSeconds: patience, minEdgeBps } : { side, asset: base.symbol, slices, everySeconds: every },
      };
      break;
    }
    case 'accumulate': {
      if (open) throw new DraftError('This instruction depends on a comparison the contract cannot make by itself, so it needs the agent.');
      const per = req.perFill !== undefined ? parseAmount(req.perFill, sell) : maxSell / 5n;
      if (per <= 0n || per > maxSell) throw new DraftError('The size of one execution must be between zero and the total.');
      const band = bandTicks(req.bandBps);
      const minEdgeBps = Math.round(positive(req.minEdgeBps, 30, 'The required edge'));
      m.maxSellPerFill = per;
      m.minSellPerFill = per / 10n;
      m.minInterval = 120;
      m.twapWindow = 1800;
      m.maxTwapSlipTicks = band;
      let cap = '';
      if (req.limitPrice !== undefined) {
        const limit = priceE18(req.limitPrice, 'the price cap');
        m.startRateE18 = m.endRateE18 = rateFromPrice(limit, side, base, quote);
        cap = ` Never ${side === 'buy' ? 'above' : 'below'} ${worstPrice(m.startRateE18)} ${quote.symbol} per ${base.symbol}.`;
      }
      hours = positive(req.hours, 48, 'The duration');
      title = ctx.network.reference === 'exchange' ? `${verb} ${base.symbol} only when the pool lags the market` : `${verb} ${base.symbol} only when the pool beats ${ctx.refShort}`;
      intent = {
        kind: 'accumulate',
        text: `${verb} ${sizeText}, at most ${fmtAmountLimit(per, sell, 'up')} at a time, and only when executing in the pool is at least ${(minEdgeBps / 100).toFixed(2)}% better than ${ctx.refName}, pool fee included.${cap} ${who}.`,
        params: { side, asset: base.symbol, minEdgeBps },
      };
      break;
    }
    case 'stop': {
      if (side !== 'sell') throw new DraftError('A stop sells an asset you hold when its price falls.');
      const stop = priceOf(req.stopPrice, 'the stop price');
      const floor = req.floorPrice !== undefined ? priceOf(req.floorPrice, 'the floor') : stop * 0.95;
      if (floor >= stop) throw new DraftError('The floor must be below the stop price.');
      if (price && stop >= price) warnings.push(`The stop price is not below the current price (${fmtNumber(price)}), so this would sell right away.`);
      m.triggerKind = TRIGGER_AT_OR_BELOW;
      m.triggerTick = tickFromPrice(stop, 'sell', base, quote);
      m.twapWindow = 600;
      m.startRateE18 = m.endRateE18 = rateFromPrice(priceToE18(floor), 'sell', base, quote);
      m.minSellPerFill = maxSell / 4n;
      hours = positive(req.hours, 168, 'The duration');
      title = `Stop-loss: sell ${base.symbol} at ${fmtNumber(stop)}`;
      const floorText = worstPrice(m.startRateE18);
      intent = {
        kind: 'stop',
        text: open
          ? `If ${base.symbol} falls to ${fmtNumber(stop)} ${quote.symbol}, sell ${sizeText} for no less than ${floorText} ${quote.symbol} each. Anyone may execute once the pool's 10-minute average price is at or below the stop, and nobody before that.`
          : `If ${base.symbol} falls to ${fmtNumber(stop)} ${quote.symbol}, sell ${sizeText} for no less than ${floorText} ${quote.symbol} each. ${ctx.network.reference === 'exchange' ? 'The agent sells as soon as exchanges trade at the stop, while the pool is still catching up.' : "The agent sells once the pool's 10-minute average price is at or below the stop."} If the agent is not there, anyone may execute once the pool's 10-minute average price is at or below the stop.`,
        params: { side, asset: base.symbol, stopPrice: fmtNumber(stop), floorPrice: floorText },
      };
      break;
    }
    default:
      throw new DraftError(`Unknown kind of mandate: ${String(req.kind)}.`);
  }

  if (hours > MAX_HOURS) throw new DraftError('A mandate may last 30 days at most. Sign a new one after that.');
  // The least one execution may sell comes from dividing the total. A total of a few raw units divides to nothing.
  if (m.minSellPerFill === 0n) throw new DraftError('The amount is too small to trade here. Give a larger one.');
  m.validUntil = BigInt(ctx.now + Math.round(hours * 3600));
  // The name is part of the instruction the owner signs, so it cannot be changed afterwards.
  intent = { ...intent, title };
  m.intentHash = intentHash(intent);

  return {
    digest: hashMandate(m, ctx.network.chainId, ctx.dojang),
    mandate: mandateToJson(m),
    intent,
    typedData: mandateTypedData(m, ctx.network.chainId, ctx.dojang),
    summary: { title, ...describe(m, ctx.network), warnings },
  };
}

/**
 * The band in ticks, checked after conversion: a band that rounds to nothing would silently be no
 * band, and one wider than the contract accepts would make every execution revert.
 */
function bandTicks(bps: number | undefined): number {
  const ticks = ticksFromBps(positive(bps, 100, 'The band'));
  if (ticks < 1 || ticks > MAX_UNFLOORED_SLIP_TICKS) throw new DraftError('The band must be between 0.01% and 10%.');
  return ticks;
}

/** What a signed mandate allows, read back from the mandate itself rather than from the request. */
export function describe(m: Mandate, network: Network): { terms: Term[]; worstCase: string[] } {
  const quote = quoteToken(network);
  const sell = network.tokens.find((t) => t.address.toLowerCase() === m.sellToken.toLowerCase());
  const buy = network.tokens.find((t) => t.address.toLowerCase() === m.buyToken.toLowerCase());
  if (!sell || !buy) return { terms: [{ label: 'Tokens', value: `${m.sellToken} → ${m.buyToken}` }], worstCase: [] };
  const side: 'buy' | 'sell' = sell.address === quote.address ? 'buy' : 'sell';
  const base = side === 'buy' ? buy : sell;
  const unit = `${quote.symbol} per ${base.symbol}`;
  const open = m.agent === ZERO_ADDRESS;
  const floored = m.startRateE18 !== 0n && m.endRateE18 !== 0n;
  const bandPct = bpsFromTicks(m.maxTwapSlipTicks) / 100;
  const lifetime = Number(m.validUntil - m.validAfter);

  // Every limit below is rounded against the reader: a ceiling up, a floor down. See fmtAmountLimit.
  const most = (raw: bigint) => fmtAmountLimit(raw, sell, 'up');
  const worstPrice = (rateE18: bigint) => fmtRateLimit(rateE18, side, base, quote);
  // The lower rate is the worse one for the owner on either side: it is what they receive per unit sold.
  const worstRate = m.startRateE18 < m.endRateE18 ? m.startRateE18 : m.endRateE18;
  const terms: Term[] = [
    { label: side === 'buy' ? 'Spend' : 'Sell', value: `up to ${most(m.maxSell)} for ${buy.symbol}` },
  ];
  if (m.maxSellPerFill < m.maxSell || m.minInterval > 0) {
    terms.push({
      label: 'Pace',
      value: `at most ${most(m.maxSellPerFill)} per execution` + (m.minInterval ? `, at least ${fmtDurationExact(m.minInterval)} apart` : ''),
    });
  }
  if (floored) {
    terms.push({
      label: side === 'buy' ? 'Highest price' : 'Lowest price',
      value: m.startRateE18 === m.endRateE18 ? `${worstPrice(m.startRateE18)} ${unit}` : `${worstPrice(m.startRateE18)} at first, relaxing to ${worstPrice(m.endRateE18)} ${unit}`,
    });
  }
  if (m.maxTwapSlipTicks) {
    terms.push({ label: 'Price band', value: `within ${bandPct.toFixed(2)}% of the pool's ${fmtWindow(m.twapWindow)} average` });
  }
  if (m.triggerKind !== TRIGGER_NONE) {
    const at = priceFromTick(m.triggerTick, side, base, quote);
    // In buy-per-sell terms "at or below" means the sold token got cheaper. For a sale that is the
    // asset falling; for a purchase it is the asset rising.
    const falls = (m.triggerKind === TRIGGER_AT_OR_BELOW) === (side === 'sell');
    terms.push({
      label: 'Trigger',
      value: `pool's ${fmtWindow(m.twapWindow)} average at or ${falls ? 'below' : 'above'} ${fmtNumber(at)} ${unit}`,
    });
  }
  terms.push({
    label: 'Who executes',
    value: open ? 'anyone' : m.triggerKind !== TRIGGER_NONE ? `the agent ${short(m.agent)}; anyone once the trigger is met` : `only the agent ${short(m.agent)}`,
  });
  terms.push({ label: 'Executor fee', value: `at most ${(m.maxFeeBps / 100).toFixed(2)}% of what each execution buys, taken before it reaches you` });
  // A date too far out to print must not break the page that lists it.
  const until = Number(m.validUntil);
  const untilText = until < 4_102_444_800 ? `${new Date(until * 1000).toISOString().replace('T', ' ').slice(0, 16)} UTC` : 'a date beyond the year 2100';
  terms.push({ label: 'Expires', value: `${untilText} (${fmtDuration(lifetime)})` });

  const worstCase: string[] = [];
  const perInterval = m.minInterval ? ` and no more than ${most(m.maxSellPerFill)} every ${fmtDurationExact(m.minInterval)}` : '';
  worstCase.push(`No more than ${most(m.maxSell)} can leave your wallet under this mandate${perInterval}.`);
  if (floored) {
    worstCase.push(
      side === 'buy'
        ? `You never pay more than ${worstPrice(worstRate)} ${unit}, all fees included.`
        : `You never receive less than ${worstPrice(worstRate)} ${unit}, all fees included.`,
    );
  } else {
    const poolFeePct = m.poolFee / 10_000;
    const total = bandPct + poolFeePct + m.maxFeeBps / 100;
    worstCase.push(
      `There is no fixed price. Each execution must leave the pool within ${bandPct.toFixed(2)}% of its own ${fmtWindow(m.twapWindow)} average, so with the pool's ${poolFeePct.toFixed(2)}% fee and the executor fee the worst execution is about ${total.toFixed(2)}% worse than that average.`,
    );
  }
  if (m.triggerKind !== TRIGGER_NONE && !open) {
    // The contract checks the trigger for everyone but the named agent. That the agent waits for the
    // stop is its instruction, and an instruction is not something a contract can check.
    worstCase.push(
      `The trigger does not bind the agent you name. The contract lets that agent execute at any time${floored ? `, at ${worstPrice(worstRate)} ${unit} or better` : ''}; that it waits for the stop is its instruction, which the contract cannot check. Everyone else must wait for the trigger.`,
    );
  }
  worstCase.push('Your tokens stay in your wallet until the moment of each execution, and what you buy arrives in the same transaction.');
  return { terms, worstCase };
}

export function short(address: string): string {
  return `${address.slice(0, 6)}…${address.slice(-4)}`;
}

/** Which way a mandate trades, in the pair's own terms. */
export function sideOf(m: Mandate, network: Network): { side: 'buy' | 'sell'; base: Token; quote: Token } | null {
  const quote = quoteToken(network);
  const sell = network.tokens.find((t) => t.address.toLowerCase() === m.sellToken.toLowerCase());
  const buy = network.tokens.find((t) => t.address.toLowerCase() === m.buyToken.toLowerCase());
  if (!sell || !buy) return null;
  if (sell.address === quote.address) return { side: 'buy', base: buy, quote };
  if (buy.address === quote.address) return { side: 'sell', base: sell, quote };
  return null;
}

export { toNumber };
