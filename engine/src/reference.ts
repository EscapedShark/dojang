// A reference price for each asset from the public tickers of several exchanges.
// One exchange can be stale, thin or simply wrong, so a price counts only if at least two
// independent sources with a tight bid/ask agree on it.

export type Quote = { source: string; bid: number; ask: number };

export type Reference = {
  asset: string;
  /** Median mid price of the sources that agree, or null when fewer than two do. */
  price: number | null;
  /** Sources used for the price. */
  sources: string[];
  /** Largest distance of a used source from the median, in basis points. */
  spreadBps: number | null;
  /** Sources that answered but were left out, with the reason. */
  rejected: { source: string; why: string }[];
  at: number;
};

type Fetcher = (asset: string) => { url: string; pick: (body: any) => { bid: unknown; ask: unknown } | undefined } | null;

const SOURCES: Record<string, Fetcher> = {
  binance: (a) =>
    a === 'HSK'
      ? null
      : { url: `https://data-api.binance.vision/api/v3/ticker/bookTicker?symbol=${a}USDT`, pick: (b) => ({ bid: b?.bidPrice, ask: b?.askPrice }) },
  okx: (a) =>
    a === 'HSK'
      ? null
      : { url: `https://www.okx.com/api/v5/market/ticker?instId=${a}-USDT`, pick: (b) => ({ bid: b?.data?.[0]?.bidPx, ask: b?.data?.[0]?.askPx }) },
  bybit: (a) =>
    a === 'HSK'
      ? null
      : {
          url: `https://api.bybit.com/v5/market/tickers?category=spot&symbol=${a}USDT`,
          pick: (b) => ({ bid: b?.result?.list?.[0]?.bid1Price, ask: b?.result?.list?.[0]?.ask1Price }),
        },
  gate: (a) => ({
    url: `https://api.gateio.ws/api/v4/spot/tickers?currency_pair=${a}_USDT`,
    pick: (b) => ({ bid: b?.[0]?.highest_bid, ask: b?.[0]?.lowest_ask }),
  }),
  kucoin: (a) => ({
    url: `https://api.kucoin.com/api/v1/market/orderbook/level1?symbol=${a}-USDT`,
    pick: (b) => ({ bid: b?.data?.bestBid, ask: b?.data?.bestAsk }),
  }),
  hashkey: (a) => ({
    url: `https://api-glb.hashkey.com/quote/v1/ticker/bookTicker?symbol=${a}USDT`,
    pick: (b) => ({ bid: b?.[0]?.b, ask: b?.[0]?.a }),
  }),
  mexc: (a) =>
    a === 'HSK'
      ? { url: `https://api.mexc.com/api/v3/ticker/bookTicker?symbol=${a}USDT`, pick: (b) => ({ bid: b?.bidPrice, ask: b?.askPrice }) }
      : null,
};

/** A source whose own bid and ask are further apart than this says little about the price. */
export const MAX_BOOK_SPREAD_BPS = 60;
/** Sources further than this from the median are left out. */
export const MAX_DISAGREEMENT_BPS = 60;

async function fetchQuote(source: string, asset: string, timeoutMs: number): Promise<Quote | { source: string; why: string }> {
  const spec = SOURCES[source]?.(asset);
  if (!spec) return { source, why: 'not listed' };
  try {
    const res = await fetch(spec.url, { signal: AbortSignal.timeout(timeoutMs), headers: { accept: 'application/json' } });
    if (!res.ok) return { source, why: `HTTP ${res.status}` };
    const picked = spec.pick(await res.json());
    const bid = Number(picked?.bid);
    const ask = Number(picked?.ask);
    if (!(bid > 0) || !(ask > 0) || ask < bid) return { source, why: 'no usable bid/ask' };
    return { source, bid, ask };
  } catch (e) {
    return { source, why: e instanceof Error && e.name === 'TimeoutError' ? 'timed out' : 'unreachable' };
  }
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? (sorted[mid] as number) : ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;
}

/** Combine quotes into one reference. Exported so the rule can be tested without the network. */
export function combine(asset: string, quotes: Quote[], rejected: { source: string; why: string }[] = [], at = Date.now()): Reference {
  const out: Reference = { asset, price: null, sources: [], spreadBps: null, rejected: [...rejected], at };
  const tight: (Quote & { mid: number })[] = [];
  for (const q of quotes) {
    const mid = (q.bid + q.ask) / 2;
    const spread = ((q.ask - q.bid) / mid) * 10_000;
    if (spread > MAX_BOOK_SPREAD_BPS) out.rejected.push({ source: q.source, why: `bid/ask ${spread.toFixed(0)} bps apart` });
    else tight.push({ ...q, mid });
  }
  if (tight.length < 2) return out;
  const centre = median(tight.map((q) => q.mid));
  const agreeing = tight.filter((q) => {
    const off = Math.abs(q.mid / centre - 1) * 10_000;
    if (off > MAX_DISAGREEMENT_BPS) out.rejected.push({ source: q.source, why: `${off.toFixed(0)} bps from the others` });
    return off <= MAX_DISAGREEMENT_BPS;
  });
  if (agreeing.length < 2) return out;
  const price = median(agreeing.map((q) => q.mid));
  out.price = price;
  out.sources = agreeing.map((q) => q.source);
  out.spreadBps = Math.max(...agreeing.map((q) => Math.abs(q.mid / price - 1) * 10_000));
  return out;
}

export async function fetchReference(asset: string, timeoutMs = 4000): Promise<Reference> {
  const results = await Promise.all(Object.keys(SOURCES).map((s) => fetchQuote(s, asset, timeoutMs)));
  const quotes = results.filter((r): r is Quote => 'bid' in r);
  const rejected = results.filter((r): r is { source: string; why: string } => 'why' in r && r.why !== 'not listed');
  return combine(asset, quotes, rejected);
}
