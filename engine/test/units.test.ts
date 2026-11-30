// Run with `npm test`. No network and no chain needed.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { whyUnfillable } from '../src/api.ts';
import { parseTrade } from '../src/chat.ts';
import type { Network, Token } from '../src/config.ts';
import { DraftError, buildDraft, checkRequest, describe } from '../src/draft.ts';
import type { DraftContext } from '../src/draft.ts';
import { atEdge, rateAt } from '../src/keeper.ts';
import { edgeBps } from '../src/ledger.ts';
import { canonicalJson, hashMandate, intentHash, mandateFromJson, mandateToJson } from '../src/mandate.ts';
import { combine } from '../src/reference.ts';
import { bpsFromTicks, fmtAmountLimit, fmtDurationExact, fmtNumberLimit, fmtRateLimit, parseAmount, plainNumber, priceFromRate, priceFromTick, priceToE18, rateFromPrice, tickFromPrice, ticksFromBps } from '../src/units.ts';

const USDT: Token = { symbol: 'USDT', address: '0xF1B50eD67A9e2CC94Ad3c477779E2d4cBfFf9029', decimals: 6, quote: true };
const WBTC: Token = { symbol: 'WBTC', address: '0x6119CA49a79f5825C8B345F8d7aC36B272565b14', decimals: 8, ref: 'BTC' };
const WETH: Token = { symbol: 'WETH', address: '0xefd4bC9afD210517803f293ABABd701CaeeCdfd0', decimals: 18, ref: 'ETH' };
const network: Network = {
  key: 'fork', label: 'test', chainId: 177, rpcUrl: '', walletRpcUrl: '', explorer: null,
  permit2: '0x000000000022D473030F116dDEE9F6B43aC78BA3', factory: '0x972cA9D1662F5e029cD18327D29026532E84c742',
  multicall3: '0xcA11bde05977b3631167028862bE2a173976CA11', tokens: [USDT, WBTC, WETH],
  pools: [{ base: 'WBTC', quote: 'USDT', fee: 3000 }, { base: 'WETH', quote: 'USDT', fee: 3000 }], reference: 'exchange',
};
const ctx: DraftContext = {
  network, dojang: '0x663F3ad617193148711d28f5334eE4Ed07016602', agent: '0x70997970C51812dc3A010C7d01b50e0d17dc79C8',
  agentFeeBps: 5, now: 1_800_000_000, prices: { WBTC: 60_000, WETH: 1_650 }, refName: 'the price on exchanges', refShort: 'exchanges',
};
const owner = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';

test('a price becomes the rate the contract checks, and back', () => {
  // Selling 1 WBTC (1e8 units) at 60,000 must bring at least 60,000 USDT (6e10 units).
  const sell = rateFromPrice(priceToE18('60000'), 'sell', WBTC, USDT);
  assert.equal((10n ** 8n * sell) / 10n ** 18n, 60_000n * 10n ** 6n);
  // Buying with 60,000 USDT at 60,000 must bring at least 1 WBTC.
  const buy = rateFromPrice(priceToE18('60000'), 'buy', WBTC, USDT);
  assert.ok((60_000n * 10n ** 6n * buy) / 10n ** 18n >= 10n ** 8n - 1n);
  // 18-decimal asset against a 6-decimal quote.
  const eth = rateFromPrice(priceToE18(1650.5), 'buy', WETH, USDT);
  const got = (1650_500000n * eth) / 10n ** 18n;
  assert.ok(got >= 10n ** 18n - 10n ** 6n && got <= 10n ** 18n + 10n ** 12n);
  for (const [price, side, base] of [[60_000, 'sell', WBTC], [59_123.45, 'buy', WBTC], [1650.5, 'buy', WETH], [1702, 'sell', WETH]] as const) {
    const back = priceFromRate(rateFromPrice(priceToE18(price), side, base, USDT), side, base, USDT);
    assert.ok(Math.abs(back / price - 1) < 1e-9, `${price} ${side} ${base.symbol} came back as ${back}`);
  }
});

test('a price becomes the tick the contract compares, in the right direction', () => {
  // The WBTC/USDT pool traded at tick 64049 when 1 WBTC was 60,460 USDT (checked on chain).
  assert.ok(Math.abs(tickFromPrice(60_460, 'sell', WBTC, USDT) - 64_049) <= 1);
  // Seen from the buyer of WBTC, the same price is the negative tick.
  assert.ok(Math.abs(tickFromPrice(60_460, 'buy', WBTC, USDT) + 64_049) <= 1);
  // A lower WBTC price is a lower tick for a seller and a higher one for a buyer.
  assert.ok(tickFromPrice(57_000, 'sell', WBTC, USDT) < tickFromPrice(60_000, 'sell', WBTC, USDT));
  assert.ok(tickFromPrice(57_000, 'buy', WBTC, USDT) > tickFromPrice(60_000, 'buy', WBTC, USDT));
  assert.ok(Math.abs(priceFromTick(tickFromPrice(57_000, 'sell', WBTC, USDT), 'sell', WBTC, USDT) / 57_000 - 1) < 2e-4);
  assert.equal(ticksFromBps(100), 100);
  assert.ok(Math.abs(bpsFromTicks(100) - 100.5) < 0.1);
});

test('prices must be plain positive numbers', () => {
  assert.throws(() => priceToE18('abc'));
  assert.throws(() => priceToE18('-5'));
  assert.throws(() => priceToE18('0'));
  assert.equal(priceToE18('59,000.50'), 59_000_500000000000000000n);
});

test('a comma is read only where it groups thousands', () => {
  assert.equal(plainNumber('59,000.50'), '59000.50');
  assert.equal(plainNumber('1,234,567'), '1234567');
  assert.equal(plainNumber(' 0.5 '), '0.5');
  assert.equal(plainNumber('.5'), '0.5', 'a leading dot has one reading');
  // "0,5" could mean a half or five. It becomes a signed limit, so it is refused, not guessed.
  assert.throws(() => plainNumber('0,5'), /dot for decimals/);
  assert.throws(() => plainNumber('1,00'), /dot for decimals/);
  assert.throws(() => parseAmount('0,5', USDT));
  assert.equal(parseAmount('1,000', USDT), 1_000_000000n);
});

test('a request is taken at its word, type by type', () => {
  const ok = { owner, kind: 'dca', side: 'buy', asset: 'WETH', amount: 90 };
  assert.deepEqual(checkRequest({ ...ok, open: false, junk: 1 }), { ...ok, amountIn: undefined, open: false });
  assert.throws(() => checkRequest({ ...ok, open: 'false' }), /true or false/, 'the text "false" would otherwise open the mandate to anyone');
  assert.throws(() => checkRequest({ ...ok, slices: '3' }), /slices must be a number/);
  assert.throws(() => checkRequest({ ...ok, kind: 'yolo' }), DraftError);
  assert.throws(() => checkRequest({ ...ok, amount: Number.NaN }), /amount must be a number/);
  assert.throws(() => checkRequest({ ...ok, version: '-1' }), /whole number/);
  assert.throws(() => checkRequest(null), DraftError);
});

test('a size given in the other token is converted where the owner would expect', () => {
  // 0.001 WBTC at a limit of 60,000 is a 60 USDT order: the budget buys exactly that much at the limit.
  const d = buildDraft({ owner, kind: 'limit', side: 'buy', asset: 'WBTC', amount: 0.001, amountIn: 'asset', limitPrice: '60,000' }, ctx);
  assert.equal(d.mandate.maxSell, '60000000');
  assert.match(d.summary.warnings.join(' '), /limited in what it sells/);
  // Without a limit it is converted at the current price (60,000 in this context).
  const dca = buildDraft({ owner, kind: 'dca', side: 'buy', asset: 'WBTC', amount: 0.002, amountIn: 'asset', slices: 2 }, ctx);
  assert.equal(dca.mandate.maxSell, '120000000');
  // A band that would round to nothing, or be wider than the contract accepts, is refused before signing.
  assert.throws(() => buildDraft({ owner, kind: 'dca', side: 'buy', asset: 'WETH', amount: 90, bandBps: 0.1 }, ctx), /band/);
  assert.throws(() => buildDraft({ owner, kind: 'dca', side: 'buy', asset: 'WETH', amount: 90, bandBps: 2000 }, ctx), /band/);
});

test('the same instruction always hashes to the same value', () => {
  const a = intentHash({ kind: 'dca', text: 'x', params: { slices: 3, asset: 'WETH' } });
  const b = intentHash({ params: { asset: 'WETH', slices: 3 }, text: 'x', kind: 'dca' } as never);
  assert.equal(a, b);
  assert.notEqual(a, intentHash({ kind: 'dca', text: 'x', params: { slices: 4, asset: 'WETH' } }));
  assert.equal(canonicalJson({ b: 1, a: [2, { d: 1, c: 2 }] }), '{"a":[2,{"c":2,"d":1}],"b":1}');
});

test('drafts carry exactly what was asked, and survive a trip through JSON', () => {
  const d = buildDraft({ owner, kind: 'dca', side: 'buy', asset: 'WETH', amount: 90, slices: 3, everySeconds: 300 }, ctx);
  const m = mandateFromJson(d.mandate);
  assert.equal(m.maxSell, 90_000000n);
  assert.equal(m.maxSellPerFill, 30_000000n);
  assert.equal(m.minSellPerFill, 30_000000n, 'whole slices only, so nobody can waste an interval on a crumb');
  assert.equal(m.minInterval, 300);
  assert.equal(m.sellToken, USDT.address);
  assert.equal(m.buyToken, WETH.address);
  assert.equal(m.agent, ctx.agent);
  assert.equal(m.intentHash, intentHash(d.intent));
  assert.equal(d.digest, hashMandate(m, 177, ctx.dojang));
  assert.deepEqual(mandateToJson(mandateFromJson(d.mandate)), d.mandate);
  assert.equal(d.typedData.primaryType, 'Mandate');
  assert.equal(d.typedData.message.maxSell, '90000000');
});

test('every kind of draft has price protection the contract will accept', () => {
  const drafts = [
    buildDraft({ owner, kind: 'limit', side: 'buy', asset: 'WBTC', amount: 100, limitPrice: 59_000 }, ctx),
    buildDraft({ owner, kind: 'patient', side: 'sell', asset: 'WBTC', amount: 0.002 }, ctx),
    buildDraft({ owner, kind: 'dca', side: 'buy', asset: 'WETH', amount: 100 }, ctx),
    buildDraft({ owner, kind: 'accumulate', side: 'buy', asset: 'WBTC', amount: 200, minEdgeBps: 40 }, ctx),
    buildDraft({ owner, kind: 'stop', side: 'sell', asset: 'WBTC', amount: 0.003, stopPrice: 57_000 }, ctx),
  ];
  for (const d of drafts) {
    const m = mandateFromJson(d.mandate);
    const floored = m.startRateE18 > 0n && m.endRateE18 > 0n;
    const banded = m.maxTwapSlipTicks > 0 && m.maxTwapSlipTicks <= 1000;
    assert.ok(floored || banded, `${d.intent.kind} has no protection`);
    if (m.maxTwapSlipTicks || m.triggerKind) assert.ok(m.twapWindow >= 300, `${d.intent.kind} window too short`);
    assert.ok(m.maxFeeBps <= 100);
    assert.ok(m.validUntil > m.validAfter);
    assert.ok(describe(m, network).worstCase.length >= 2);
  }
  const stop = mandateFromJson((drafts[4] as (typeof drafts)[number]).mandate);
  assert.equal(stop.triggerKind, 1);
  assert.ok(Math.abs(priceFromTick(stop.triggerTick, 'sell', WBTC, USDT) / 57_000 - 1) < 2e-4);
  assert.ok(Math.abs(priceFromRate(stop.startRateE18, 'sell', WBTC, USDT) / (57_000 * 0.95) - 1) < 1e-6, 'floor defaults to 5% under the stop');
  const patient = mandateFromJson((drafts[1] as (typeof drafts)[number]).mandate);
  assert.ok(patient.startRateE18 > patient.endRateE18, 'a patient order starts at the better price');
});

test('requests that cannot be honoured are refused with a reason', () => {
  assert.throws(() => buildDraft({ owner, kind: 'limit', side: 'buy', asset: 'DOGE', amount: 10, limitPrice: 1 }, ctx), DraftError);
  assert.throws(() => buildDraft({ owner, kind: 'limit', side: 'buy', asset: 'WBTC', amount: 10 }, ctx), /limit price/);
  assert.throws(() => buildDraft({ owner, kind: 'stop', side: 'buy', asset: 'WBTC', amount: 10, stopPrice: 1 }, ctx), DraftError);
  assert.throws(() => buildDraft({ owner, kind: 'stop', side: 'sell', asset: 'WBTC', amount: 0.01, stopPrice: 57_000, floorPrice: 58_000 }, ctx), /floor/);
  assert.throws(() => buildDraft({ owner, kind: 'dca', side: 'buy', asset: 'WETH', amount: 100, hours: 24 * 31 }, ctx), /30 days/);
  assert.throws(() => buildDraft({ owner, kind: 'accumulate', side: 'buy', asset: 'WETH', amount: 100, open: true }, ctx), /agent/);
  assert.throws(() => buildDraft({ owner: 'nobody', kind: 'dca', side: 'buy', asset: 'WETH', amount: 100 }, ctx), /wallet/);
});

test('the rate the agent computes matches the contract rule', () => {
  const d = buildDraft({ owner, kind: 'patient', side: 'buy', asset: 'WETH', amount: 100, hours: 1 }, ctx);
  const m = mandateFromJson(d.mandate);
  const [from, to] = [Number(m.validAfter), Number(m.validUntil)];
  assert.equal(from, ctx.now - 60, 'a mandate starts a minute back, so it is in force the moment it is signed');
  assert.equal(rateAt(m, from), m.startRateE18);
  assert.equal(rateAt(m, to), m.endRateE18);
  const mid = rateAt(m, Math.round((from + to) / 2));
  assert.ok(mid < m.startRateE18 && mid > m.endRateE18);
  // The contract rounds up in both directions (see test_risingRate_roundsUpForTheOwner).
  const tiny = { ...m, validAfter: 0n, validUntil: 1000n };
  assert.equal(rateAt({ ...tiny, startRateE18: 1n, endRateE18: 2n }, 500), 2n);
  assert.equal(rateAt({ ...tiny, startRateE18: 2n, endRateE18: 1n }, 500), 2n);
  assert.equal(rateAt({ ...tiny, startRateE18: 2n, endRateE18: 1n }, 1000), 1n);
});

test('a reference price needs two tight sources that agree', () => {
  const tight = (source: string, mid: number) => ({ source, bid: mid * 0.9999, ask: mid * 1.0001 });
  assert.equal(combine('BTC', [tight('a', 60_000)]).price, null, 'one source is not enough');
  const two = combine('BTC', [tight('a', 60_000), tight('b', 60_012)]);
  assert.ok(two.price !== null && Math.abs(two.price - 60_006) < 1);
  const withOutlier = combine('BTC', [tight('a', 60_000), tight('b', 60_010), tight('c', 61_500)]);
  assert.deepEqual(withOutlier.sources, ['a', 'b']);
  assert.ok(withOutlier.rejected.some((r) => r.source === 'c'));
  const wideBook = combine('HSK', [tight('a', 0.08), { source: 'b', bid: 0.0792, ask: 0.0815 }, tight('c', 0.0801)]);
  assert.deepEqual(wideBook.sources, ['a', 'c']);
  assert.equal(combine('HSK', [tight('a', 0.08), tight('b', 0.09)]).price, null, 'two sources that disagree are no reference');
});

test('a fill is graded from the owner’s side', () => {
  assert.ok(Math.abs(edgeBps('buy', 59_400, 60_000) - 101.01) < 0.1, 'bought 1% under the reference');
  assert.ok(Math.abs(edgeBps('sell', 60_600, 60_000) - 100) < 0.01, 'sold 1% over the reference');
  assert.ok(edgeBps('buy', 60_300, 60_000) < 0);
});

test('the built-in parser reads the common requests', () => {
  assert.deepEqual(parseTrade('Buy 100 USDT of WBTC at 59,000 or lower'), { kind: 'limit', side: 'buy', asset: 'WBTC', amount: 100, amountIn: undefined, hours: undefined, limitPrice: 59_000 });
  // A price is never read as the amount. This sentence once produced a 60,000 USDT budget.
  const priced = parseTrade('Buy 0.001 WBTC at 60,000 USDT') as Record<string, unknown>;
  assert.deepEqual([priced.kind, priced.amount, priced.amountIn, priced.limitPrice], ['limit', 0.001, 'asset', 60_000]);
  assert.deepEqual(parseTrade('Buy 100 USDT of 0.002 WBTC'), { missing: 'size, given once (either the USDT amount or the amount of the asset, not both)' });
  assert.deepEqual(parseTrade('Buy 0,5 WETH at 1600'), { missing: 'amount (write it like 0.5 or 1,000)' });
  const upTo = parseTrade('buy up to 100 usdt of weth') as Record<string, unknown>;
  assert.deepEqual([upTo.kind, upTo.amount, upTo.limitPrice], ['patient', 100, undefined], '"up to" is not a price');
  // "25 every 30 minutes, 4 times" names one purchase; the mandate is for all four.
  const dca = parseTrade('buy 25 usdt of weth every 30 minutes, 4 times') as Record<string, unknown>;
  assert.deepEqual([dca.kind, dca.amount, dca.everySeconds, dca.slices], ['dca', 100, 1800, 4]);
  const apart = parseTrade('Buy 90 USDT of WETH in 3 slices, 5 minutes apart') as Record<string, unknown>;
  assert.deepEqual([apart.kind, apart.amount, apart.slices, apart.everySeconds], ['dca', 90, 3, 300]);
  const lag = parseTrade('Buy 200 USDT of WBTC when the pool is 0.5% cheaper than exchanges') as Record<string, unknown>;
  assert.equal(lag.kind, 'accumulate');
  assert.equal(lag.minEdgeBps, 50);
  const dear = parseTrade('Sell 0.002 WBTC when the pool is 0.5% above exchanges') as Record<string, unknown>;
  assert.deepEqual([dear.kind, dear.side, dear.amount, dear.minEdgeBps], ['accumulate', 'sell', 0.002, 50]);
  const stop = parseTrade('Sell 0.003 WBTC if it falls to 57000') as Record<string, unknown>;
  assert.deepEqual([stop.kind, stop.side, stop.amount, stop.stopPrice], ['stop', 'sell', 0.003, 57_000]);
  const zh = parseTrade('用 100 USDT 买 WBTC，价格 59000 以下') as Record<string, unknown>;
  assert.deepEqual([zh.kind, zh.side, zh.asset, zh.amount, zh.limitPrice], ['limit', 'buy', 'WBTC', 100, 59_000]);
  const zhStop = parseTrade('WBTC 跌到 57000 就卖出 0.002 WBTC') as Record<string, unknown>;
  assert.deepEqual([zhStop.kind, zhStop.side, zhStop.stopPrice], ['stop', 'sell', 57_000]);
  assert.deepEqual(parseTrade('buy some bitcoin'), { missing: 'amount' });
  assert.deepEqual(parseTrade('buy 100 usdt of something'), { missing: 'asset' });
  assert.equal(parseTrade('what is the weather'), null);
});

test('no number in a sentence is dropped, and none is read as part of another', () => {
  const read = (text: string) => parseTrade(text) as Record<string, unknown>;
  // ".001" once came out as 1: the parser started reading after the dot, and 60 USDT became 60,000.
  const dot = read('Buy .001 WBTC at 60000');
  assert.deepEqual([dot.kind, dot.amount, dot.amountIn, dot.limitPrice], ['limit', 0.001, 'asset', 60_000]);
  assert.equal(buildDraft({ ...(dot as object), owner } as never, ctx).mandate.maxSell, '60000000');
  // A floor said in words is a limit like any other. It used to be dropped, leaving the default 5% under the stop.
  const floor = read('Sell 1 WETH if it falls to 1500 but never below 1480');
  assert.deepEqual([floor.kind, floor.stopPrice, floor.floorPrice], ['stop', 1500, 1480]);
  // So is a ceiling on a schedule, and so is the time the schedule is given.
  const capped = read('Buy 100 USDT of WETH in 4 slices never above 1600 for 2 hours');
  assert.deepEqual([capped.kind, capped.amount, capped.slices, capped.everySeconds, capped.hours, capped.limitPrice], ['dca', 100, 4, 1800, 2, 1600]);
  // The price may stand before its keyword, as it does in Korean and often in Chinese.
  const ko = read('100 USDT로 WBTC를 59000 이하에 매수');
  assert.deepEqual([ko.kind, ko.side, ko.amount, ko.limitPrice], ['limit', 'buy', 100, 59_000]);
  const zh = read('用 100 USDT 买 WBTC，59000 以下');
  assert.deepEqual([zh.kind, zh.amount, zh.limitPrice], ['limit', 100, 59_000]);
  assert.deepEqual([read('Buy 100 USDT of WBTC, max price 59000').limitPrice, read('sell 0.01 wbtc, never below 60000').limitPrice], [59_000, 60_000]);

  // What is not understood is asked about, by name.
  assert.equal(read('buy 1k usdt of wbtc').amount, 1000, '"1k" is one number, a thousand');
  assert.match((read('buy 1 gazillion usdt of wbtc').missing as string) ?? '', /meaning of "1"/);
  assert.match((read('buy 100 usdt of wbtc at 59000 before dec 5').missing as string) ?? '', /meaning of "5"/);
  assert.match((read('WBTC가 57000까지 떨어지면 0.002 매도').missing as string) ?? '', /meaning of "0.002"/);
  assert.match((read('buy 100 usdt of wbtc with 1% slippage').missing as string) ?? '', /meaning of "1%"/);
  assert.match((read('sell 1 wbtc at 61000 never below 60000').missing as string) ?? '', /given once/);
  assert.match((read('buy 100 usdt of wbtc never below 50000').missing as string) ?? '', /direction of the price limit/);
  assert.match((read('sell 0.01 wbtc in 2 slices if it falls to 57000').missing as string) ?? '', /stop/);
  // "Every hour" with no count and no end is not a quantity anyone can sign.
  assert.match((read('buy 25 USDT of WETH every hour').missing as string) ?? '', /number of executions or a duration/);
  const span = read('buy 25 USDT of WETH every hour for 6 hours');
  assert.deepEqual([span.kind, span.amount, span.slices, span.everySeconds, span.hours], ['dca', 150, 6, 3600, 6]);
  // A percentage named with a pool is that pool's name, not a margin.
  const pools = read('Buy 20 USDT of WHSK when the 0.05% pool is 0.5% dearer than this one');
  assert.deepEqual([pools.kind, pools.minEdgeBps], ['accumulate', 50]);
  // Quotation marks hide nothing: a limit said inside them is a limit.
  const quoted = read('Buy 100 USDT of WETH, "never above 1600"');
  assert.deepEqual([quoted.kind, quoted.amount, quoted.limitPrice], ['limit', 100, 1600]);
});

test('a number is read whole, with its unit, for one asset, and in the direction it was said', () => {
  const read = (text: string) => parseTrade(text) as Record<string, unknown>;
  const refused = (text: string, why: RegExp) => assert.match((read(text).missing as string) ?? `accepted: ${JSON.stringify(read(text))}`, why, text);
  // "over 12 hours" once became a price of 1 and a duration of 2 hours.
  const over = read('Buy 100 USDT of WETH in 4 slices over 12 hours');
  assert.deepEqual([over.kind, over.amount, over.slices, over.hours, over.everySeconds, over.limitPrice], ['dca', 100, 4, 12, 10_800, undefined]);
  // A multiplier is part of the number: written out where it has one meaning, refused where it has not.
  assert.equal(read('Sell 0.002 WBTC at 60k').limitPrice, 60_000);
  assert.equal(read('卖出 0.002 WBTC，价格 6 万以上').limitPrice, 60_000);
  assert.deepEqual([read('用 1 万 USDT 买 WBTC，价格 5.9 万以下').amount, read('用 1 万 USDT 买 WBTC，价格 5.9 万以下').limitPrice], [10_000, 59_000]);
  assert.equal(read('Buy 1.5k USDT of WBTC at 59,000').amount, 1500);
  refused('Sell 0.002 WBTC at 60 grand', /meaning of "60"/);
  refused('Sell 0.002 WBTC at 1.5m', /meaning of "1.5"/);
  refused('buy 100w usdt of wbtc', /meaning of "100"/);
  // Two assets in one sentence: one of them would be ignored, and it once was the one being sold.
  refused('Sell 0.1 WETH for WBTC', /one at a time/);
  // "Sell if the price is below 1500" is a stop. As a limit it would sell at once, above 1500.
  const below = read('Sell 1 WETH if the price is below 1500');
  assert.deepEqual([below.kind, below.stopPrice], ['stop', 1500]);
  refused('Sell 1 WETH below 1500', /kind of order/);
  refused('在 2000 以上时买 100 USDT 的 WETH', /direction of the price/);
  refused('Buy 100 USDT of WETH when it is above 2000', /direction of the price/);
  assert.deepEqual([read('Sell 1 WETH when the price is above 2000').kind, read('Sell 1 WETH when the price is above 2000').limitPrice], ['limit', 2000]);
  assert.deepEqual([read('Buy 100 USDT of WETH if the price is below 1500').kind, read('Buy 100 USDT of WETH if the price is below 1500').limitPrice], ['limit', 1500]);
  // A pool named as the place to trade is not the pool this agent trades, so it is not waved through.
  refused('Buy 100 USDT of WETH in the 0.05% pool', /meaning of "0.05%"/);
  assert.equal(read('Buy 20 USDT of WHSK when the pool is 0.5% cheaper than the 0.05% pool').comparedPoolPct, 0.05);
  // Words that announce a schedule the parser cannot read are not skipped over.
  refused('buy 25 usdt of weth every week, 4 times', /schedule/);
  refused('buy 100 usdt of weth per day', /schedule/);
  assert.equal(read('buy 100 usdt of wbtc at 59000 usdt per wbtc').limitPrice, 59_000, '"per WBTC" is a price, not a schedule');
  assert.match((read('buy 25 USDT of WETH every hour').missing as string) ?? '', /number of executions or a duration/);
  // A schedule executes when its time comes; "only if 0.5% cheaper" must not turn into "wait, then buy anyway".
  refused('buy 25 USDT of WETH every hour, 4 times, only if it is 0.5% cheaper than exchanges', /schedule and a margin/);
});

test('across many sentences, every number comes out as the number that went in', () => {
  const read = (text: string) => parseTrade(text) as Record<string, unknown>;
  const amounts: [string, number][] = [['100', 100], ['0.002', 0.002], ['.5', 0.5], ['1,250', 1250], ['12', 12], ['2', 2]];
  const prices: [string, number][] = [['59000', 59_000], ['59,000', 59_000], ['1600.5', 1600.5], ['57k', 57_000], ['12', 12], ['120', 120], ['1', 1]];
  const counts = [2, 4, 12, 24];
  let checked = 0;
  for (const [a, amount] of amounts) {
    for (const [p, price] of prices) {
      const limit = read(`Buy ${a} USDT of WBTC at ${p}`);
      assert.deepEqual([limit.kind, limit.amount, limit.limitPrice], ['limit', amount, price], `Buy ${a} USDT of WBTC at ${p}`);
      const stop = read(`Sell ${a} WBTC if it falls to ${p}`);
      assert.deepEqual([stop.kind, stop.amount, stop.stopPrice, stop.floorPrice], ['stop', amount, price, undefined], `Sell ${a} WBTC if it falls to ${p}`);
      const capped = read(`buy ${a} usdt of weth, never above ${p}, within ${a === '.5' ? '3' : '12'} hours`);
      assert.deepEqual([capped.kind, capped.amount, capped.limitPrice, capped.hours], ['limit', amount, price, a === '.5' ? 3 : 12], `never above ${p}`);
      checked += 3;
      for (const n of counts) {
        const sliced = read(`Buy ${a} USDT of WETH in ${n} slices over ${n * 3} hours, never above ${p}`);
        assert.deepEqual([sliced.kind, sliced.amount, sliced.slices, sliced.hours, sliced.everySeconds, sliced.limitPrice], ['dca', amount, n, n * 3, 10_800, price], `${a} in ${n} slices over ${n * 3} hours, never above ${p}`);
        const each = read(`buy ${a} usdt of weth every ${n} minutes, ${n} times`);
        assert.deepEqual([each.kind, each.slices, each.everySeconds], ['dca', n, n * 60], `${a} every ${n} minutes, ${n} times`);
        assert.ok(Math.abs((each.amount as number) - amount * n) < 1e-9 * amount * n + 1e-12, `${a} × ${n}`);
        checked += 2;
      }
    }
  }
  assert.ok(checked > 400);
});

test('every example the help text gives is read as it is meant, in all three languages', () => {
  const read = (text: string) => parseTrade(text) as Record<string, unknown>;
  for (const text of ['buy 100 USDT of WBTC at 59000 or lower', '用 100 USDT 买 WBTC，价格 59000 以下', '100 USDT로 WBTC를 59000 이하에 매수']) {
    const r = read(text);
    assert.deepEqual([r.kind, r.side, r.asset, r.amount, r.limitPrice], ['limit', 'buy', 'WBTC', 100, 59_000], text);
  }
  for (const text of ['buy 25 USDT of WETH every hour, 4 times', '每小时买 25 USDT 的 WETH，共 4 次', '매시간 25 USDT씩 WETH 4번 매수']) {
    const r = read(text);
    assert.deepEqual([r.kind, r.side, r.asset, r.amount, r.slices, r.everySeconds], ['dca', 'buy', 'WETH', 100, 4, 3600], text);
  }
  for (const text of ['buy 200 USDT of WBTC when the pool is 0.5% cheaper than exchanges', '池子比交易所便宜 0.5% 时买入 200 USDT 的 WBTC']) {
    const r = read(text);
    assert.deepEqual([r.kind, r.side, r.amount, r.minEdgeBps], ['accumulate', 'buy', 200, 50], text);
  }
  const en = read('sell 0.002 WBTC if it falls to 57000, never below 55000');
  const zh = read('WBTC 跌到 57000 就卖出 0.002 WBTC，不低于 55000');
  for (const r of [en, zh]) assert.deepEqual([r.kind, r.side, r.amount, r.stopPrice, r.floorPrice], ['stop', 'sell', 0.002, 57_000, 55_000]);
  const ko = read('WBTC가 57000까지 떨어지면 0.002 WBTC 매도');
  assert.deepEqual([ko.kind, ko.side, ko.amount, ko.stopPrice], ['stop', 'sell', 0.002, 57_000]);
  assert.deepEqual([read('WBTC 跌到 57000 就卖出 0.002 个').amount, read('WBTC 跌到 57000 就卖出 0.002 个').stopPrice], [0.002, 57_000]);
});

test('a limit on the card is never rounded in the reader’s favour', () => {
  // "No more than" must not show less than what was signed, nor "no less than" more.
  assert.equal(fmtAmountLimit(1_000_004_999n, USDT, 'up'), '1,000.01 USDT');
  assert.equal(fmtAmountLimit(1_000_000_000n, USDT, 'up'), '1,000 USDT');
  assert.equal(fmtAmountLimit(100_004_999n, WBTC, 'up'), '1.0001 WBTC');
  assert.equal(fmtAmountLimit(33_333_333n, USDT, 'up'), '33.3334 USDT');
  assert.equal(fmtAmountLimit(12_345_649n, WBTC, 'up'), '0.123457 WBTC');
  assert.equal(fmtAmountLimit(12_345_649n, WBTC, 'down'), '0.123456 WBTC');
  assert.equal(fmtNumberLimit(61_000.006, 'down'), '61,000');
  assert.equal(fmtNumberLimit(59_000.004, 'up'), '59,000.01');
  assert.equal(fmtNumberLimit(59_000, 'up'), '59,000');
  assert.equal(fmtNumberLimit(58_999.99999999999, 'up'), '59,000', 'arithmetic noise is not part of a limit');
  assert.equal(fmtNumberLimit(0.08456789, 'down'), '0.0845678', 'six significant digits below one');
  assert.equal(fmtNumberLimit(0.08456789, 'up'), '0.0845679');
  // A price is shown from the rate the contract checks, in whole numbers. A floor a hair under 59,000 is not "59,000".
  const hair = rateFromPrice(priceToE18('58999.99999999'), 'sell', WBTC, USDT);
  assert.equal(fmtRateLimit(hair, 'sell', WBTC, USDT), '58,999.99');
  assert.equal(fmtRateLimit(rateFromPrice(priceToE18('59000'), 'sell', WBTC, USDT), 'sell', WBTC, USDT), '59,000');
  assert.equal(fmtRateLimit(rateFromPrice(priceToE18('59000'), 'buy', WBTC, USDT), 'buy', WBTC, USDT), '59,000');
  assert.equal(fmtRateLimit(rateFromPrice(priceToE18('59000.004'), 'buy', WBTC, USDT), 'buy', WBTC, USDT), '59,000.01');
  assert.equal(fmtRateLimit(rateFromPrice(priceToE18('1650.5'), 'buy', WETH, USDT), 'buy', WETH, USDT), '1,650.5');
  // An interval that is a limit is written out: "2 minutes" for 90 seconds would promise more than was signed.
  assert.equal(fmtDurationExact(90), '1 minute 30 seconds');
  assert.equal(fmtDurationExact(300), '5 minutes');
  assert.equal(fmtDurationExact(3600), '1 hour');
  const fast = buildDraft({ owner, kind: 'dca', side: 'buy', asset: 'WETH', amount: 90, slices: 3, everySeconds: 90 }, ctx);
  assert.match(fast.summary.worstCase[0] ?? '', /every 1 minute 30 seconds\./);

  const buy = buildDraft({ owner, kind: 'limit', side: 'buy', asset: 'WBTC', amount: '1000.004999', limitPrice: '59000.004' }, ctx);
  assert.match(buy.summary.worstCase[0] ?? '', /No more than 1,000\.01 USDT/);
  assert.match(buy.summary.worstCase[1] ?? '', /never pay more than 59,000\.01 USDT/);
  const sell = buildDraft({ owner, kind: 'limit', side: 'sell', asset: 'WBTC', amount: '1.00004999', limitPrice: '61000.006' }, ctx);
  assert.match(sell.summary.worstCase[0] ?? '', /No more than 1\.0001 WBTC/);
  assert.match(sell.summary.worstCase[1] ?? '', /never receive less than 61,000 USDT/);
  // A total too small to divide into executions is refused, not signed with a minimum of zero.
  assert.throws(() => buildDraft({ owner, kind: 'limit', side: 'buy', asset: 'WBTC', amount: '0.000005', limitPrice: 59_000 }, ctx), /too small/);
});

test('a schedule keeps the price limit and the time it was given', () => {
  const d = buildDraft({ owner, kind: 'dca', side: 'buy', asset: 'WETH', amount: 100, slices: 4, everySeconds: 1800, hours: 2, limitPrice: 1600 }, ctx);
  const m = mandateFromJson(d.mandate);
  assert.ok(m.startRateE18 > 0n && m.startRateE18 === m.endRateE18, 'the ceiling is a floor on what is received, enforced on chain');
  assert.ok(Math.abs(priceFromRate(m.startRateE18, 'buy', WETH, USDT) / 1600 - 1) < 1e-9);
  assert.ok(m.maxTwapSlipTicks > 0, 'the band stays as well');
  assert.equal(Number(m.validUntil - m.validAfter), 2 * 3600 + 60, 'it ends when the owner said it ends');
  assert.match(d.intent.text, /Never above 1,600 USDT per WETH/);
  // Waiting for a better price must not push the last execution past the end: 4 × (wait + 60 s) fits in what is left.
  const patience = Number(d.intent.params.patienceSeconds);
  assert.ok(patience > 0 && 3 * 1800 + 4 * (patience + 60) <= 2 * 3600, `patience ${patience}`);
  assert.throws(() => buildDraft({ owner, kind: 'dca', side: 'buy', asset: 'WETH', amount: 100, slices: 4, everySeconds: 3600, hours: 2 }, ctx), /does not fit/);
  // Sized in the asset, with a ceiling: the budget is what that much costs at the ceiling, not at today's price.
  const sized = buildDraft({ ...(parseTrade('Buy .01 WBTC in 2 slices, never above 50000') as object), owner } as never, ctx);
  assert.equal(sized.mandate.maxSell, '500000000', '0.01 WBTC at 50,000 is 500 USDT, though WBTC stands at 60,000');
});

test('a mandate that could never execute is recognised from its numbers', () => {
  const ok = mandateFromJson(buildDraft({ owner, kind: 'limit', side: 'buy', asset: 'WBTC', amount: 100, limitPrice: 59_000 }, ctx).mandate);
  assert.equal(whyUnfillable(ok), null);
  assert.match(whyUnfillable({ ...ok, startRateE18: 0n, endRateE18: 0n }) ?? '', /no price protection/);
  assert.match(whyUnfillable({ ...ok, maxTwapSlipTicks: 50, twapWindow: 60 }) ?? '', /shorter than 300 seconds/);
  assert.match(whyUnfillable({ ...ok, triggerKind: 3, twapWindow: 600 }) ?? '', /trigger/);
  // Total 100, at most 10 per execution, at least 20: nothing up to 10 reaches 20, and the remainder of 100 is over 10.
  assert.match(whyUnfillable({ ...ok, maxSell: 100n, maxSellPerFill: 10n, minSellPerFill: 20n }) ?? '', /least it allows per execution is more than the most/);
  assert.equal(whyUnfillable({ ...ok, maxSell: 10n, maxSellPerFill: 10n, minSellPerFill: 20n }), null, 'the whole of it in one execution is the remainder');
});

test('who is bound by a stop’s trigger is said on the card', () => {
  // With an exchange price to act on, the agent is named, and the contract does not hold it to the trigger.
  const named = buildDraft({ owner, kind: 'stop', side: 'sell', asset: 'WBTC', amount: 0.003, stopPrice: 57_000 }, ctx);
  assert.equal(mandateFromJson(named.mandate).agent, ctx.agent);
  assert.ok(named.summary.worstCase.some((line) => /does not bind the agent you name/.test(line) && /54,150 USDT per WBTC or better/.test(line)), named.summary.worstCase.join(' | '));
  // Without one there is nothing to act on early, so the stop is open and its trigger binds everyone, on chain.
  const elsewhere: DraftContext = { ...ctx, network: { ...network, reference: 'sibling' }, refName: 'the price in the 0.05% pool', refShort: 'the 0.05% pool' };
  const open = buildDraft({ owner, kind: 'stop', side: 'sell', asset: 'WBTC', amount: 0.003, stopPrice: 57_000 }, elsewhere);
  assert.equal(mandateFromJson(open.mandate).agent, '0x0000000000000000000000000000000000000000');
  assert.ok(!open.summary.worstCase.some((line) => /does not bind/.test(line)));
  assert.match(open.intent.text, /nobody before that/);
});

test('the name of a mandate is part of what is signed', () => {
  const d = buildDraft({ owner, kind: 'limit', side: 'buy', asset: 'WBTC', amount: 100, limitPrice: 59_000 }, ctx);
  assert.equal(d.intent.title, d.summary.title);
  assert.equal(d.mandate.intentHash, intentHash(d.intent));
  assert.notEqual(intentHash({ ...d.intent, title: 'Something else' }), d.mandate.intentHash);
});

test('an early execution must land at the margin it was decided on', () => {
  // Decided at +0.50% when +0.20% was asked: the owner may get a little less, but never under +0.20%.
  const floor = atEdge(1_000_000n, 20, 50);
  assert.ok(Number(floor) / 1_000_000 >= 1.002 / 1.005 && floor <= 997_016n, String(floor));
  assert.ok(atEdge(1_000_000n, 20, 20) >= 1_000_000n, 'decided exactly at the margin: nothing to give');
  // Every rounding goes the owner's way, at any size: the result is never under the exact figure.
  assert.ok(atEdge(10n ** 18n, 20, 50.000006) >= 997_014_924_777_901_538n);
});
