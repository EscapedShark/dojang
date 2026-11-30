// Conversions between what people say ("60,000 USDT per WBTC") and what the contract checks
// (raw-unit rates scaled by 1e18, and pool ticks of the buy-per-sell price).
import { formatUnits, parseUnits } from 'viem';
import type { Token } from './config.ts';

const E18 = 10n ** 18n;
const LN_TICK = Math.log(1.0001);

/**
 * A number as people type it, turned into plain digits: "59,000.50" is 59000.50.
 * A comma is accepted only where it groups thousands. "0,5" is refused rather than read as 5 or as
 * 0.5, because the two readings differ tenfold and this number becomes a signed limit.
 */
export function plainNumber(input: string | number): string {
  if (typeof input === 'number') return toPlain(input);
  const text = String(input).trim().replace(/[ _]/g, '');
  if (/^\d+(\.\d+)?$/.test(text)) return text;
  if (/^\.\d+$/.test(text)) return `0${text}`; // ".5" has one reading
  if (/^\d{1,3}(,\d{3})+(\.\d+)?$/.test(text)) return text.replace(/,/g, '');
  throw new Error(`"${input}" is not a number I can read. Write it with a dot for decimals, like 0.5 or 59,000.50.`);
}

/** Parse a human price such as "60000" or 60123.45 into an 18-decimal fixed-point integer. */
export function priceToE18(price: string | number): bigint {
  const text = plainNumber(price);
  const [whole = '0', frac = ''] = text.split('.');
  const value = parseUnits(`${whole}.${frac.slice(0, 18) || '0'}`, 18);
  if (value <= 0n) throw new Error('price must be greater than zero');
  return value;
}

/** A number as plain decimal text, never exponent notation. */
export function toPlain(n: number): string {
  if (!Number.isFinite(n) || n < 0) throw new Error(`${n} is not a usable number`);
  return n.toLocaleString('en-US', { useGrouping: false, maximumFractionDigits: 18 });
}

function pow10(n: number): bigint {
  return 10n ** BigInt(n);
}

/**
 * The contract's rate for "the owner receives at least this many buy-token units per sell-token unit",
 * from a human price of `base` in `quote`.
 * - selling base: the price is a minimum, and the owner receives quote.
 * - buying base:  the price is a maximum, and the owner receives base.
 * The rate is rounded up, in the owner's favour.
 */
export function rateFromPrice(priceE18: bigint, side: 'buy' | 'sell', base: Token, quote: Token): bigint {
  if (side === 'sell') {
    // quoteRaw per baseRaw = price * 10^(dq - db)
    const shift = quote.decimals - base.decimals;
    return shift >= 0 ? priceE18 * pow10(shift) : ceilDiv(priceE18, pow10(-shift));
  }
  // baseRaw per quoteRaw = 10^(db - dq) / price
  const shift = base.decimals - quote.decimals;
  const numerator = E18 * E18 * (shift >= 0 ? pow10(shift) : 1n);
  const denominator = priceE18 * (shift >= 0 ? 1n : pow10(-shift));
  return ceilDiv(numerator, denominator);
}

/** The human price a rate stands for. Inverse of `rateFromPrice`, for display. */
export function priceFromRate(rateE18: bigint, side: 'buy' | 'sell', base: Token, quote: Token): number {
  if (rateE18 === 0n) return side === 'buy' ? Infinity : 0;
  const rate = Number(rateE18) / 1e18;
  return side === 'sell' ? rate * 10 ** (base.decimals - quote.decimals) : 10 ** (base.decimals - quote.decimals) / rate;
}

function ceilDiv(a: bigint, b: bigint): bigint {
  return (a + b - 1n) / b;
}

/** Tick of the buy-per-sell price (the orientation the contract uses) for a human price of base in quote. */
export function tickFromPrice(price: number, side: 'buy' | 'sell', base: Token, quote: Token): number {
  if (!(price > 0)) throw new Error('price must be greater than zero');
  const rawQuotePerBase = price * 10 ** (quote.decimals - base.decimals);
  const buyPerSell = side === 'sell' ? rawQuotePerBase : 1 / rawQuotePerBase;
  return Math.floor(Math.log(buyPerSell) / LN_TICK);
}

/** Human price of base in quote for a buy-per-sell tick. Inverse of `tickFromPrice`. */
export function priceFromTick(tick: number, side: 'buy' | 'sell', base: Token, quote: Token): number {
  const buyPerSell = Math.exp(tick * LN_TICK);
  const rawQuotePerBase = side === 'sell' ? buyPerSell : 1 / buyPerSell;
  return rawQuotePerBase * 10 ** (base.decimals - quote.decimals);
}

/** How many ticks a move of `bps` basis points is. One tick is a factor of 1.0001. */
export function ticksFromBps(bps: number): number {
  return Math.round(Math.log(1 + bps / 10_000) / LN_TICK);
}

export function bpsFromTicks(ticks: number): number {
  return (Math.exp(ticks * LN_TICK) - 1) * 10_000;
}

/** Price of token0 in token1, in human units, from a Uniswap V3 sqrtPriceX96. */
export function priceFromSqrtX96(sqrtPriceX96: bigint, decimals0: number, decimals1: number): number {
  const ratio = Number(sqrtPriceX96) / 2 ** 96;
  return ratio * ratio * 10 ** (decimals0 - decimals1);
}

export function parseAmount(amount: string | number, token: Token): bigint {
  const text = plainNumber(amount);
  const [whole = '0', frac = ''] = text.split('.');
  return parseUnits(`${whole}.${frac.slice(0, token.decimals) || '0'}`, token.decimals);
}

export function toNumber(raw: bigint, token: Token): number {
  return Number(formatUnits(raw, token.decimals));
}

/** A token amount for display: enough digits to be exact for small amounts, no trailing noise. */
export function fmtAmount(raw: bigint, token: Token): string {
  const n = toNumber(raw, token);
  return `${fmtNumber(n)} ${token.symbol}`;
}

export function fmtNumber(n: number, maxSig = 6): string {
  if (n === 0) return '0';
  const abs = Math.abs(n);
  if (abs >= 1000) return n.toLocaleString('en-US', { maximumFractionDigits: 2 });
  if (abs >= 1) return n.toLocaleString('en-US', { maximumFractionDigits: 4 });
  return Number(n.toPrecision(maxSig)).toLocaleString('en-US', { maximumFractionDigits: 12 });
}

/**
 * A limit, for display. A number shown after "no more than" must not be smaller than the real one,
 * and a number shown after "no less than" must not be larger. So these do not round to the nearest:
 * they round against the reader, up for a ceiling and down for a floor.
 */
export function fmtAmountLimit(raw: bigint, token: Token, round: 'up' | 'down'): string {
  return `${limitText(formatUnits(raw, token.decimals), round)} ${token.symbol}`;
}

export function fmtNumberLimit(n: number, round: 'up' | 'down'): string {
  if (!Number.isFinite(n) || n < 0) return String(n);
  // Fifteen significant digits are what a double holds; only what lies beyond them is arithmetic noise.
  return limitText(toPlain(Number(n.toPrecision(15))), round);
}

/**
 * The price a rate stands for, as a limit to show. It is computed in whole numbers from the very
 * rate the contract checks, never through a floating-point price, and rounded against the reader:
 * a purchase's highest price up, a sale's lowest price down.
 */
export function fmtRateLimit(rateE18: bigint, side: 'buy' | 'sell', base: Token, quote: Token): string {
  if (rateE18 <= 0n) return side === 'buy' ? 'any price' : '0';
  const places = 30;
  const scale = pow10(places);
  const up = base.decimals >= quote.decimals ? pow10(base.decimals - quote.decimals) : 1n;
  const down = base.decimals >= quote.decimals ? 1n : pow10(quote.decimals - base.decimals);
  // sell: price = rate × 10^(db − dq) / 1e18, rounded down.  buy: price = 1e18 × 10^(db − dq) / rate, rounded up.
  const scaled = side === 'sell' ? (rateE18 * up * scale) / (E18 * down) : ceilDiv(E18 * up * scale, rateE18 * down);
  const digits = scaled.toString().padStart(places + 1, '0');
  return limitText(`${digits.slice(0, -places)}.${digits.slice(-places)}`, side === 'buy' ? 'up' : 'down');
}

/** Same grid as fmtNumber: 2 decimals from a thousand up, 4 from one up, 6 significant digits below one. */
function limitText(plain: string, round: 'up' | 'down'): string {
  const [whole = '0', frac = ''] = plain.split('.');
  const leadingZeros = frac.length - frac.replace(/^0+/, '').length;
  const places = whole.length >= 4 ? 2 : whole !== '0' ? 4 : Math.min(18, leadingZeros + 6);
  let scaled = BigInt(whole + frac.slice(0, places).padEnd(places, '0'));
  if (round === 'up' && /[1-9]/.test(frac.slice(places))) scaled += 1n;
  const digits = scaled.toString().padStart(places + 1, '0');
  const kept = digits.slice(digits.length - places).replace(/0+$/, '');
  return `${BigInt(digits.slice(0, digits.length - places)).toLocaleString('en-US')}${kept ? `.${kept}` : ''}`;
}

/** A duration that is itself a limit ("at least 90 seconds apart"), in full: a rounded one would state another limit. */
export function fmtDurationExact(seconds: number): string {
  let left = Math.max(0, Math.round(seconds));
  const parts: string[] = [];
  for (const [size, name] of [[86_400, 'day'], [3600, 'hour'], [60, 'minute'], [1, 'second']] as const) {
    const n = Math.floor(left / size);
    if (n) parts.push(`${n} ${name}${n === 1 ? '' : 's'}`);
    left -= n * size;
  }
  return parts.join(' ') || '0 seconds';
}

export function fmtDuration(seconds: number): string {
  if (seconds < 90) return `${Math.round(seconds)} seconds`;
  if (seconds < 5400) return `${Math.round(seconds / 60)} minutes`;
  if (seconds < 172_800) return `${trim(seconds / 3600)} hours`;
  return `${trim(seconds / 86_400)} days`;
}

/** A duration as an adjective: "30-minute", "1-hour". */
export function fmtWindow(seconds: number): string {
  if (seconds < 90) return `${Math.round(seconds)}-second`;
  if (seconds < 5400) return `${Math.round(seconds / 60)}-minute`;
  return `${trim(seconds / 3600)}-hour`;
}

function trim(n: number): string {
  return Number(n.toFixed(1)).toString();
}
