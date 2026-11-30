// The conversation. Plain language goes in; what comes out is an answer and, when the user asked for a
// trade, a draft mandate for them to review and sign. Two engines produce the same kind of reply:
//   model: Claude reads the request and calls the tools below.
//   rules: a small built-in parser, so the app works with no model account at all.
// Neither can sign, send, or move anything. The only thing a tool can create is a draft.
import Anthropic from '@anthropic-ai/sdk';
import { betaTool } from '@anthropic-ai/sdk/helpers/beta/json-schema';
import { getAddress, isAddress } from 'viem';
import type { Address } from 'viem';
import { HttpError } from './api.ts';
import type { Api, ChatHandler, Deps } from './api.ts';
import { referenceShort } from './config.ts';
import { DraftError, buildDraft } from './draft.ts';
import type { Draft, DraftRequest } from './draft.ts';
import { fmtNumber } from './units.ts';

type Turn = { role: 'user' | 'assistant'; content: string };
type AnyDraft = Draft & { replaces?: string };
/** The mandate a change applies to, when the page has named it. */
type Target = { digest: string; title: string };
type Cancel = Awaited<ReturnType<Api['cancelDraft']>>;

export type ChatReply = {
  reply: string;
  drafts: AnyDraft[];
  cancels: Cancel[];
  engine: 'model' | 'rules';
  /** Set when the model was asked for but the built-in rules answered instead. */
  note?: string;
};

const SYSTEM = `You are the conversational side of Dojang, a trading agent for HSKSwap, the decentralised exchange on HSK Chain.

How Dojang works. The user never deposits. They sign a mandate: a short list of limits saying what may be sold for what, how much in total and per execution, how often, at what price, and until when. They also sign a capped, expiring allowance (Permit2). Their tokens stay in their own wallet. For each execution the Dojang contract pulls exactly the amount being sold, swaps it in the HSKSwap pool, and sends what was bought back to the wallet in the same transaction. The contract refuses anything outside the mandate, so the worst case of a mandate is known before it is signed.

What you can do. You read the market, the user's account and the agent's own log with tools, and you prepare drafts with tools. A draft does nothing by itself: the app shows it as a card, and the user reviews it and signs it in their wallet. You cannot sign, send transactions, move funds, or alter a signed mandate. Changing a mandate means drafting a replacement that the user signs; cancelling means drafting a cancellation that the user signs.

Kinds of mandate, for draft_mandate:
- limit: buy at a price or lower, or sell at a price or higher. Anyone may execute it once the pool gets there.
- patient: an order that starts at a better price than the market and relaxes over some hours, so it can execute as soon as the pool offers the going price. Use it for "no rush", "get me a good price today".
- dca: the same amount at a regular interval, optionally with a hard price limit (limit_price). The agent may wait a little within each interval for the pool to be cheaper than exchanges.
- accumulate: trade only when the pool lags exchange prices by at least some margin. Use it for "buy when it is cheap against Binance", "only if the pool is behind".
- stop: sell an asset if its price falls to a level, with a floor below which it will not sell.

Rules.
- Every number you state (price, balance, gap, profit) comes from a tool result in this conversation. If you do not have it, call the tool. Never estimate from memory.
- When the user asks for a trade, call a draft tool. If something essential is missing (the asset, the size, or the price for a limit or a stop), ask one short question instead of guessing. Use sensible defaults for everything else and say which ones you used.
- Never drop a limit the user stated. "Never above 1600", "no lower than 98", "for 2 hours", "4 times" each go into the draft (limit_price, floor_price, hours, slices). If a number the user gave has no place in the draft, or could be read two ways (an amount or a price, USDT or the asset), ask before drafting.
- To change an existing mandate use draft_change, never draft_mandate: a second mandate beside the first would leave both in force. If more than one mandate could be meant, ask which.
- After drafting, say in two or three sentences what the draft will do and what the worst case is, in plain words, and pass on anything under "warnings". The card shows the full terms, so do not list them all. Never describe a draft as placed, active or executed: it is waiting for a signature.
- If the account shows something in the way (no allowance, a token not yet approved for Permit2, too small a balance, the agent paused), tell the user what to do about it.
- On a network whose tokens have no exchange price, get_market says under "comparedWith" what the pool is compared with instead; use those words, not "exchanges".
- You explain and you draft; you do not recommend what to buy or sell, and you do not predict prices.
- Reply in the language the user writes in. Be brief and concrete. Plain sentences, no headings, no tables.`;

const DRAFT_SCHEMA = {
  type: 'object',
  properties: {
    kind: { type: 'string', enum: ['limit', 'patient', 'dca', 'accumulate', 'stop'] },
    side: { type: 'string', enum: ['buy', 'sell'], description: 'Whether the asset is bought or sold.' },
    asset: { type: 'string', description: 'The asset traded against USDT: WBTC, WETH or WHSK.' },
    amount: { type: 'number', description: 'Total size of the whole mandate, not of one execution. In USDT for a buy and in the asset for a sell, unless amount_in says otherwise. For "25 USDT every hour, 4 times" the total is 100.' },
    amount_in: { type: 'string', enum: ['quote', 'asset'], description: 'Set to "asset" when a buy is sized in the asset, or to "quote" when a sell is sized in USDT.' },
    limit_price: { type: 'number', description: 'limit: the worst acceptable price in USDT per asset. dca, accumulate: an optional hard limit on the price (highest for a purchase, lowest for a sale).' },
    start_price: { type: 'number', description: 'patient: explicit first price (the better one for the user).' },
    end_price: { type: 'number', description: 'patient: explicit last price (the worst the user accepts).' },
    start_bps: { type: 'number', description: 'patient: how much better than the current price to start, in basis points. Default 100.' },
    end_bps: { type: 'number', description: 'patient: how much worse than the current price to end, in basis points. Default 30.' },
    slices: { type: 'integer', description: 'dca: number of executions. Default 4.' },
    every_seconds: { type: 'integer', description: 'dca: seconds between executions. Default 3600.' },
    per_fill: { type: 'number', description: 'accumulate: size of one execution, in the token being sold. Default a fifth of the total.' },
    min_edge_bps: { type: 'number', description: 'accumulate, dca: how much better than the exchange price the execution must be, in basis points, pool fee included. Default 30 for accumulate.' },
    stop_price: { type: 'number', description: 'stop: the price in USDT at which to sell.' },
    floor_price: { type: 'number', description: 'stop: the lowest price to accept. Default 5% under the stop.' },
    hours: { type: 'number', description: 'How long the mandate lasts. Defaults depend on the kind; 720 at most. For dca the whole schedule must fit inside it.' },
    band_bps: { type: 'number', description: 'dca, accumulate: how far below its own 30-minute average an execution may leave the pool, in basis points. Default 100.' },
    open: { type: 'boolean', description: 'Let anyone execute instead of only the Dojang agent. Default true for limit and patient (and for a stop where there is no exchange price), false otherwise.' },
  },
  required: ['kind', 'side', 'asset', 'amount'],
  additionalProperties: false,
} as const;

type DraftInput = {
  kind: DraftRequest['kind'];
  side: 'buy' | 'sell';
  asset: string;
  amount: number;
  amount_in?: 'quote' | 'asset';
  limit_price?: number;
  start_price?: number;
  end_price?: number;
  start_bps?: number;
  end_bps?: number;
  slices?: number;
  every_seconds?: number;
  per_fill?: number;
  min_edge_bps?: number;
  stop_price?: number;
  floor_price?: number;
  hours?: number;
  band_bps?: number;
  open?: boolean;
};

function toRequest(owner: Address, a: DraftInput): DraftRequest {
  return {
    owner,
    kind: a.kind,
    side: a.side,
    asset: a.asset,
    amount: a.amount,
    amountIn: a.amount_in,
    limitPrice: a.limit_price,
    startPrice: a.start_price,
    endPrice: a.end_price,
    startBps: a.start_bps,
    endBps: a.end_bps,
    slices: a.slices,
    everySeconds: a.every_seconds,
    perFill: a.per_fill,
    minEdgeBps: a.min_edge_bps,
    stopPrice: a.stop_price,
    floorPrice: a.floor_price,
    hours: a.hours,
    bandBps: a.band_bps,
    open: a.open,
  };
}

/** Models that accept the server-side refusal fallback. */
const FALLBACK_MODELS = /^claude-(opus-5|sonnet-5-5|fable-5)/;

export function makeChat(deps: Deps, api: Api): ChatHandler {
  const { cfg } = deps;
  // Credentials are resolved by the SDK itself; no key is read or handled here.
  const client = cfg.chat === 'model' ? new Anthropic({ timeout: 90_000, maxRetries: 1 }) : null;

  // ---- facts, shared by both engines
  const marketFacts = () => {
    const snap = deps.market.snapshot;
    if (!snap) return { note: 'The market has not been read yet.' };
    return {
      network: cfg.network.label,
      comparedWith: cfg.network.reference === 'exchange' ? 'the median price of several exchanges' : `${referenceShort(cfg.network)} (this network's tokens have no exchange price)`,
      pools: snap.pools.map((p) => ({
        asset: p.asset,
        poolPrice: round(p.price),
        referencePrice: p.refPrice === null ? null : round(p.refPrice),
        poolVsReferencePct: p.gapBps === null ? null : Number((p.gapBps / 100).toFixed(2)),
        poolAverage30m: p.twapPrice === null ? null : round(p.twapPrice),
        poolFeePct: p.fee / 10_000,
        exchangeSources: p.reference?.sources ?? [],
        minutesSincePoolPriceLastMoved: Math.max(0, Math.round((deps.clock.now() - p.lastTouched) / 60)),
      })),
      reading: 'poolVsReferencePct above zero means the asset costs more in the pool than the reference says; below zero means it is cheaper in the pool. The pool charges its fee on every trade.',
    };
  };

  const accountFacts = async (owner: Address | null) => {
    if (!owner) return { note: 'No wallet is connected. Ask the user to connect one.' };
    const a = await api.account(owner);
    const dec = (symbol: string) => cfg.network.tokens.find((t) => t.symbol === symbol)?.decimals ?? 18;
    return {
      wallet: owner,
      agent: deps.keeper.paused() ? 'paused by the operator' : deps.clients.wallet ? 'running' : 'not running (drafts that anyone may execute still work)',
      gasToken: `${fmtNumber(Number(a.native))} HSK`,
      tokens: a.tokens.map((t) => ({
        symbol: t.symbol,
        balance: Number(t.balance) / 10 ** dec(t.symbol),
        approvedForPermit2: t.approvedPermit2,
        allowanceOnChain: Number(t.allowance) / 10 ** dec(t.symbol),
        allowanceExpires: t.allowanceExpires ? new Date(t.allowanceExpires * 1000).toISOString() : null,
        allowanceSignedNotYetOnChain: t.signedAllowance ? Number(t.signedAllowance.amount) / 10 ** dec(t.symbol) : null,
      })),
      mandates: a.mandates.slice(0, 12).map((m) => ({
        id: m.digest,
        title: m.title,
        status: m.status,
        instruction: m.intent.text,
        executedSoFar: `${Number(m.spent) / 10 ** dec(m.side === 'buy' ? cfg.network.tokens.find((t) => t.quote)?.symbol ?? '' : m.asset ?? '')} of ${Number(m.mandate.maxSell) / 10 ** dec(m.side === 'buy' ? cfg.network.tokens.find((t) => t.quote)?.symbol ?? '' : m.asset ?? '')}`,
        nextStep: m.next?.why ?? null,
      })),
      profitAndLoss: {
        unit: a.pnl.quote,
        executions: a.pnl.totals.fills,
        volume: round(a.pnl.totals.volume),
        realized: round(a.pnl.totals.realized),
        unrealized: a.pnl.totals.unrealized === null ? null : round(a.pnl.totals.unrealized),
        againstReferencePriceAtExecution: round(a.pnl.totals.edgeValue),
        executorFeesPaid: round(a.pnl.totals.feesPaid),
        positions: a.pnl.assets.map((x) => ({ asset: x.asset, held: x.position, averageCost: x.avgCost === null ? null : round(x.avgCost), priceNow: x.price === null ? null : round(x.price), unrealized: x.unrealized === null ? null : round(x.unrealized), realized: round(x.realized) })),
      },
      lastExecutions: a.fills.slice(0, 5).map((f) => ({ when: new Date(f.time * 1000).toISOString(), side: f.side, asset: f.asset, price: f.price === null ? null : round(f.price), againstReferenceBps: f.edgeBps === null ? null : Math.round(f.edgeBps) })),
    };
  };

  /** The agent's own account of what it did, for the mandates of one wallet. */
  const logFacts = (owner: Address | null) => {
    if (!owner) return { note: 'No wallet is connected.' };
    const mine = new Set(deps.store.mandates.filter((m) => m.mandate.owner.toLowerCase() === owner.toLowerCase()).map((m) => m.digest));
    const entries = deps.store.log.filter((l) => l.digest && mine.has(l.digest)).slice(-15).reverse();
    return {
      entries: entries.map((l) => ({ when: new Date(l.t).toISOString(), kind: l.level, what: l.text, transaction: l.tx ?? null })),
      waitingNow: deps.store.mandates.filter((m) => mine.has(m.digest) && m.status === 'active' && m.next).map((m) => ({ mandate: m.title, state: m.next?.state, why: m.next?.why })),
    };
  };

  const summarise = (d: AnyDraft) => ({
    drafted: d.summary.title,
    instruction: d.intent.text,
    terms: d.summary.terms,
    worstCase: d.summary.worstCase,
    warnings: d.summary.warnings,
    status: 'A card with this draft is now shown to the user. Nothing happens until they sign it.',
  });

  // ---- model
  async function withModel(owner: Address | null, turns: Turn[]): Promise<ChatReply> {
    const drafts: AnyDraft[] = [];
    const cancels: Cancel[] = [];
    const needWallet = 'No wallet is connected, so nothing can be drafted. Ask the user to connect one.';

    const tools = [
      betaTool({
        name: 'get_market',
        description: 'Current price of each asset in the HSKSwap pool and the reference it is compared with (exchange prices on mainnet), the gap between the two, and when the price in the pool last moved. Call this before stating any price.',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        run: () => JSON.stringify(marketFacts()),
      }),
      betaTool({
        name: 'get_account',
        description: "The connected wallet: balances, what Dojang is allowed to pull, the user's mandates with their status and next step, positions, profit and loss, recent executions.",
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        run: async () => JSON.stringify(await accountFacts(owner)),
      }),
      betaTool({
        name: 'get_agent_log',
        description: 'What the agent did for this wallet and why, newest first: each execution with its reason, each refusal, and what every active mandate is waiting for right now. Use it for "why did you trade" and "why has nothing happened".',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        run: () => JSON.stringify(logFacts(owner)),
      }),
      betaTool({
        name: 'draft_mandate',
        description: 'Prepare a new mandate for the user to review and sign. Returns what it will do and its worst case. It does not place or execute anything.',
        inputSchema: DRAFT_SCHEMA,
        run: (args) => {
          if (!owner) return needWallet;
          try {
            const draft = buildDraft(toRequest(owner, args as DraftInput), api.draftContext());
            drafts.push(draft);
            return JSON.stringify(summarise(draft));
          } catch (e) {
            if (e instanceof DraftError) return `Not drafted: ${e.message}`;
            throw e;
          }
        },
      }),
      betaTool({
        name: 'draft_change',
        description: 'Prepare a replacement for one of the user\'s mandates (new size, pace, price, band or duration). The user signs it; the old version then stops. Give the full new terms, not only what changed. Get the id from get_account.',
        inputSchema: { ...DRAFT_SCHEMA, properties: { mandate_id: { type: 'string', description: 'The id of the mandate to replace.' }, ...DRAFT_SCHEMA.properties }, required: ['mandate_id', ...DRAFT_SCHEMA.required] },
        run: async (args) => {
          if (!owner) return needWallet;
          const { mandate_id, ...rest } = args as DraftInput & { mandate_id: string };
          try {
            const draft = await api.replaceDraft({ digest: mandate_id, request: toRequest(owner, rest) });
            drafts.push(draft);
            return JSON.stringify(summarise(draft));
          } catch (e) {
            return `Not drafted: ${e instanceof Error ? e.message : 'unknown error'}`;
          }
        },
      }),
      betaTool({
        name: 'draft_cancel',
        description: "Prepare the cancellation of one of the user's mandates. The user signs it (no gas) or sends it from the wallet. Get the id from get_account.",
        inputSchema: { type: 'object', properties: { mandate_id: { type: 'string' } }, required: ['mandate_id'], additionalProperties: false },
        run: async (args) => {
          if (!owner) return needWallet;
          try {
            const cancel = await api.cancelDraft({ digest: (args as { mandate_id: string }).mandate_id });
            cancels.push(cancel);
            return JSON.stringify({ drafted: cancel.title, status: 'A cancellation card is now shown to the user. The mandate stays in force until they sign it.' });
          } catch (e) {
            return `Not drafted: ${e instanceof Error ? e.message : 'unknown error'}`;
          }
        },
      }),
    ];

    const final = await (client as Anthropic).beta.messages.toolRunner({
      model: cfg.model,
      max_tokens: 16000,
      // If the model declines a request on policy grounds, the API retries it on a fallback model.
      ...(FALLBACK_MODELS.test(cfg.model) ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as const } : {}),
      output_config: { effort: cfg.effort },
      cache_control: { type: 'ephemeral' },
      system: SYSTEM,
      tools,
      messages: turns.map((t) => ({ role: t.role, content: t.content })),
      max_iterations: 6,
    });

    if (final.stop_reason === 'refusal') {
      return { reply: 'I cannot help with that request.', drafts: [], cancels: [], engine: 'model' };
    }
    const reply = final.content
      .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === 'text')
      .map((b) => b.text)
      .join('\n')
      .trim();
    return { reply: reply || (drafts.length || cancels.length ? 'The draft is ready to review.' : 'I have nothing to add.'), drafts, cancels, engine: 'model' };
  }

  // ---- rules
  async function withRules(owner: Address | null, turns: Turn[], note?: string, target: Target | null = null): Promise<ChatReply> {
    const text = turns[turns.length - 1]?.content ?? '';
    const say = phrases(text);
    const base: ChatReply = { reply: '', drafts: [], cancels: [], engine: 'rules', ...(note ? { note } : {}) };
    const t = text.toLowerCase();

    if (/\b(help|what can you do)\b|帮助|怎么用|도움/.test(t)) return { ...base, reply: say.help };
    if (/\b(position|positions|portfolio|p&l|pnl|profit|balance|balances|holdings)\b|持仓|盈亏|余额|仓位|포지션|손익|잔액/.test(t)) {
      if (!owner) return { ...base, reply: say.connect };
      const a = await api.account(owner);
      const held = a.pnl.assets.filter((x) => x.position > 0).map((x) => `${fmtNumber(x.position)} ${x.asset} (${signed(x.unrealized)} ${a.pnl.quote})`);
      const active = a.mandates.filter((m) => m.status === 'active').length;
      return { ...base, reply: say.portfolio(a.pnl.totals.fills, held, signed(a.pnl.totals.realized), signed(a.pnl.totals.unrealized), signed(a.pnl.totals.edgeValue), a.pnl.quote, active) };
    }
    if (/\b(market|price|prices|gap|spread|lag)\b|行情|价格|价差|시세|가격/.test(t) && !/\b(buy|sell)\b|买|卖|매수|매도/.test(t)) {
      const snap = deps.market.snapshot;
      const lines = (snap?.pools ?? []).map((p) => `${p.asset}: ${fmtNumber(p.price)} ${say.inPool}${p.refPrice && p.refKind !== 'twap' ? `, ${fmtNumber(p.refPrice)} ${p.refKind === 'exchange' ? say.onExchanges : `(${referenceShort(cfg.network)})`} (${p.gapBps !== null && p.gapBps >= 0 ? '+' : '−'}${Math.abs((p.gapBps ?? 0) / 100).toFixed(2)}%)` : ''}`);
      return { ...base, reply: lines.join('\n') || say.unknown };
    }
    if (/\bwhy\b|what are you waiting|为什么|怎么没|怎么还没|왜/.test(t)) {
      if (!owner) return { ...base, reply: say.connect };
      const facts = logFacts(owner);
      const waiting = (facts.waitingNow ?? []).map((w) => `${w.mandate}: ${w.why}`);
      const done = (facts.entries ?? []).slice(0, 3).map((e) => e.what);
      return { ...base, reply: [...waiting, ...done].join('\n') || say.nothingYet };
    }
    if (/\b(cancel|revoke|stop the mandate)\b|取消|撤销|취소/.test(t)) {
      if (!owner) return { ...base, reply: say.connect };
      const a = await api.account(owner);
      const asset = assetIn(t);
      const fitting = a.mandates.filter((m) => m.status === 'active' && (target ? m.digest === target.digest : !asset || m.asset === asset));
      if (!fitting.length) return { ...base, reply: say.nothingToCancel };
      // Which one is the owner's to say. Picking for them could cancel the wrong order and leave the other running.
      if (fitting.length > 1) return { ...base, reply: say.whichToCancel(fitting.map((m) => m.title)) };
      const one = fitting[0] as (typeof fitting)[number];
      return { ...base, reply: say.cancel(one.title), cancels: [await api.cancelDraft({ digest: one.digest })] };
    }

    const parsed = parseTrade(text);
    if (!parsed) return { ...base, reply: target ? say.changeNeedsTerms(target.title) : say.unknown };
    if (!owner) return { ...base, reply: say.connect };
    if ('missing' in parsed) return { ...base, reply: say.missing(parsed.missing) };
    const { comparedPoolPct, ...request } = parsed;
    // "Cheaper than the 0.05% pool" names a pool. It has to be the one this network actually compares with.
    if (comparedPoolPct !== undefined) {
      const sibling = cfg.network.reference === 'sibling' ? cfg.network.pools.find((p) => p.base === request.asset)?.sibling : undefined;
      if (!sibling || Math.abs(sibling / 10_000 - comparedPoolPct) > 1e-9) {
        return { ...base, reply: say.missing(`pool to compare with (here the pool is compared with ${referenceShort(cfg.network)}, not with a ${comparedPoolPct}% pool)`) };
      }
    }
    try {
      // "Change my order to ..." must end as a replacement of that order. A fresh draft would leave the
      // old one in force, and the owner with two orders where they asked for one. So a change with no
      // single mandate to apply it to drafts nothing.
      if (target || /\b(change|replace|update|modify|amend|adjust|edit|instead)\b|改成|改为|修改|调整|更改|换成|변경|수정|바꿔|바꾸/.test(t)) {
        let chosen = target;
        if (!chosen) {
          const a = await api.account(owner);
          const fitting = a.mandates.filter((m) => m.status === 'active' && m.asset === request.asset);
          if (fitting.length > 1) return { ...base, reply: say.whichToChange(fitting.map((m) => m.title)) };
          const only = fitting[0];
          if (!only) return { ...base, reply: say.nothingToChange(request.asset) };
          chosen = { digest: only.digest, title: only.title };
        }
        const draft = await api.replaceDraft({ digest: chosen.digest, request: { ...request, owner } });
        return { ...base, reply: say.replacing(chosen.title, draft.summary.warnings), drafts: [draft] };
      }
      const draft = buildDraft({ ...request, owner }, api.draftContext());
      return { ...base, reply: say.drafted(draft.summary.warnings), drafts: [draft] };
    } catch (e) {
      if (e instanceof DraftError || e instanceof HttpError) return { ...base, reply: e.message };
      throw e;
    }
  }

  return async (body) => {
    const owner = typeof body.owner === 'string' && isAddress(body.owner) ? getAddress(body.owner) : null;
    const turns: Turn[] = (Array.isArray(body.messages) ? body.messages : [])
      .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim())
      .map((m) => ({ role: m.role, content: m.content.slice(0, 4000) }))
      .slice(-12);
    while (turns.length && turns[0]?.role !== 'user') turns.shift();
    if (!turns.length || turns[turns.length - 1]?.role !== 'user') return { reply: 'Say what you would like to do.', drafts: [], cancels: [], engine: cfg.chat } satisfies ChatReply;

    // The page names the mandate when "Change" was pressed on one. It must be the caller's own and still in force.
    let target: Target | null = null;
    if (typeof body.replaces === 'string') {
      const rec = deps.store.mandate(body.replaces);
      if (!rec || !owner || rec.mandate.owner.toLowerCase() !== owner.toLowerCase() || rec.status !== 'active' || rec.mandate.maxSell === '0') {
        return { reply: 'That mandate is no longer active, so there is nothing to change. Ask for a new one instead.', drafts: [], cancels: [], engine: 'rules' } satisfies ChatReply;
      }
      target = { digest: rec.digest, title: rec.title };
    }

    if (!client) return withRules(owner, turns, undefined, target);
    // Every message the model answers costs the operator money, and the per-address limit does not
    // bound the total. Past a day's allowance the built-in rules answer instead.
    if (deps.store.chatAnsweredToday() >= cfg.chatDailyLimit) return withRules(owner, turns, 'The model has answered as many messages as it does here in a day, so the built-in rules answered.', target);
    deps.store.addChatAnswered();
    try {
      // The model is told which mandate the button was pressed on, in the turn it answers.
      const asked = target
        ? turns.map((turn, i) => (i === turns.length - 1 ? { ...turn, content: `${turn.content}\n\n[The user pressed "Change" on their mandate "${target.title}", id ${target.digest}. Draft its replacement with draft_change and this id; do not draft a new mandate.]` } : turn))
        : turns;
      return await withModel(owner, asked);
    } catch (e) {
      // The built-in rules answer instead, and the reply says why.
      let why = 'The model could not be reached';
      if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError) why = 'The model account was not accepted';
      else if (e instanceof Anthropic.RateLimitError) why = 'The model is rate-limited right now';
      else if (e instanceof Anthropic.BadRequestError) why = 'The model rejected the request';
      else if (e instanceof Anthropic.APIConnectionError) why = 'The model could not be reached';
      else if (e instanceof Anthropic.APIError) why = `The model returned an error (${e.status ?? 'unknown'})`;
      else throw e;
      console.error(`[chat] ${why}: ${e.message}`);
      return withRules(owner, turns, `${why}, so the built-in rules answered.`, target);
    }
  };
}

// ------------------------------------------------------------------ the built-in parser

/** Every asset a sentence names. Different spellings of one asset count once. */
function assetsIn(t: string): string[] {
  const found: string[] = [];
  if (/\b(wbtc|btc|bitcoin)\b|比特币|비트코인/.test(t)) found.push('WBTC');
  if (/\b(weth|eth|ether|ethereum)\b|以太|이더/.test(t)) found.push('WETH');
  if (/\b(whsk|hsk)\b/.test(t)) found.push('WHSK');
  return found;
}

function assetIn(t: string): string | null {
  return assetsIn(t)[0] ?? null;
}

// A number as people type it: 59,000 · 0.5 · .5. Never part of a longer one: not the "001" of ".001",
// and not the "1" of "12", which a pattern that fails on the whole number would otherwise fall back to.
const NUM = String.raw`(?<![\d.,])(\d[\d,]*(?:\.\d+)?|\.\d+)(?!\d|[.,]\d)`;
const ASSET_WORD = String.raw`(?:wbtc|btc|weth|eth|whsk|hsk)`;
const QUOTE_WORD = String.raw`(?:usdt|usd|dollars?|美元|刀|달러)`;
const UNIT_AFTER = String.raw`(?:%|times|slices|parts|hours?|hrs?|days?|minutes?|mins?|小时|分钟|天|次|份|笔|번|회)`;
/**
 * What may not follow a price: a letter glued to it, or a word that multiplies it. "60k" and "6 万"
 * are written out before parsing (see `spellOut`); anything else of the kind ("60 grand", "6w",
 * "1.5m") leaves the number unread, and an unread number refuses the sentence.
 */
const PLAIN = String.raw`(?![a-z])(?!\s*(?:k|m|mn|mil|mm|b|bn|w|grand|lakh|crore|thousand|million|billion)\b)(?!\s*[千万萬亿億百천만억백])`;
/** Words that put a price before the number ("at 59,000") and after it ("59,000 or lower", "59000 이하"). */
const PRICE_BEFORE = String.raw`(?:\bat\b|@|\bbelow\b|\bunder\b|\babove\b|\bover\b|(?<!up )\bto\b|\breaches\b|\bhits\b|\b(?:max(?:imum)?|min(?:imum)?|limit)\s+price(?:\s+of)?|\bprice(?:\s+of)?|跌到|跌破|低于|高于|涨到|限价|价格|가격)`;
const PRICE_AFTER = String.raw`(?:or\s+(?:lower|less|below|better|cheaper|under|higher|above|more|over)|이하|이상|까지|以下|以上|以内)`;
/** A hard limit said in so many words: "never below 98", "not above 1600", "不低于 98". */
const BOUND = String.raw`(?:\b(?:never|not|no|nothing)\b(?:\s+(?:sell|buy|pay|go|be|it|for|at))*\s+(below|under|lower|cheaper|above|over|higher|dearer)(?:\s+than)?|(不低于|最低价?|底价|不高于|最高价?))`;
const COMPARES = /cheaper|dearer|premium|lags?\b|lagging|behind|discount|(?:below|above|under|over|than) (?:the )?(?:exchanges?|binance|market|other pool|[\d.]+\s*% pool|pool)|便宜|滞后|落后|价差|高于交易所|低于交易所|저렴|싸/;

function num(text: string | undefined): number | undefined {
  if (!text) return undefined;
  // "59,000" groups thousands. "0,5" does not, and guessing which decimal it means is not this parser's call.
  if (text.includes(',') && !/^\d{1,3}(,\d{3})+(\.\d+)?$/.test(text)) return undefined;
  const n = Number(text.replace(/,/g, ''));
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

/** "60k", "6 万", "1.5 thousand" written out as digits, by moving the decimal point: no arithmetic, no rounding. */
function spellOut(t: string): string {
  const POWERS: Record<string, number> = { k: 3, thousand: 3, 千: 3, 천: 3, 万: 4, 萬: 4, 만: 4, million: 6, 百万: 6 };
  return t.replace(/(?<![\d.,])(\d[\d,]*(?:\.\d+)?|\.\d+)\s*(百万|thousand(?![a-z])|million(?![a-z])|k(?![a-z])|[千万萬천만])/g, (whole, digits: string, unit: string) => {
    if (digits.includes(',') && !/^\d{1,3}(,\d{3})+(\.\d+)?$/.test(digits)) return whole;
    const [int = '', frac = ''] = digits.replace(/,/g, '').split('.');
    const places = POWERS[unit] as number;
    const moved = `${int}${frac.padEnd(places, '0').slice(0, places)}`.replace(/^0+(?=\d)/, '');
    const rest = frac.slice(places);
    return ` ${moved || '0'}${rest ? `.${rest}` : ''} `;
  });
}

export type ParsedTrade = Omit<DraftRequest, 'owner'> & {
  /** Set when the sentence compares with "the N% pool". Whether that pool is the one this network compares with is the caller's to check. */
  comparedPoolPct?: number;
};

/**
 * Reads a trade out of a sentence. Returns null when the sentence is not about a trade, and says what
 * is missing or unclear rather than guess: whatever comes out of here becomes a limit someone signs.
 *
 * A number can be a price, a hard limit on the price, an amount to spend, an amount of the asset, a
 * count, an interval or a duration. They are told apart by what stands next to them, and each one
 * that is understood is taken out of the sentence. The rules that follow from that:
 *  - a price is taken out before amounts are looked for, so "buy 0.001 WBTC at 60,000 USDT" is
 *    0.001 WBTC at a price of 60,000, never a 60,000 USDT order;
 *  - a number is read whole or not at all;
 *  - a number that is still in the sentence at the end was not understood. It is never dropped:
 *    the sentence is refused, and the reply says which number;
 *  - what was understood but has no place in the order it belongs to (a margin on a stop, a second
 *    asset, a price on the wrong side) refuses the sentence too.
 */
export function parseTrade(text: string): ParsedTrade | { missing: string } | null {
  const t = spellOut(text.toLowerCase().replace(/[，、；。]/g, ' , ').replace(/,(?!\d)/g, ' , ')).replace(/\s+/g, ' ');
  const buy = /\b(buy|purchase|accumulate|dca)\b|买|购|定投|매수|사줘/.test(t);
  const sell = /\b(sell|stop[- ]?loss|stop)\b|卖|止损|매도|손절/.test(t);
  if (!buy && !sell) return null;
  const side: 'buy' | 'sell' = sell && !/\bbuy\b|买|매수/.test(t) ? 'sell' : 'buy';
  const assets = assetsIn(t);
  if (!assets.length) return { missing: 'asset' };
  // Every pair here is one asset against USDT. A sentence that names two would have one of them ignored.
  if (assets.length > 1) return { missing: `asset, one at a time (the sentence names ${assets.join(' and ')}; each is traded against USDT)` };
  const asset = assets[0] as string;

  let rest = t;
  const take = (pattern: string): RegExpMatchArray | null => {
    const m = rest.match(new RegExp(pattern));
    if (m && m.index !== undefined) rest = `${rest.slice(0, m.index)} ${rest.slice(m.index + m[0].length)}`;
    return m;
  };
  const unreadable = (what: string) => ({ missing: `${what} (write it like 59,000 or 0.5)` });
  const compares = COMPARES.test(t);

  // ---- "the 0.05% pool" names what a price is compared with. Only a comparison may name one: said of
  // the trade itself ("buy in the 0.05% pool") it asks for a pool this agent does not trade, and stays unread.
  const poolMatch = compares ? take(`${NUM}\\s*%\\s*(?:pool|池子?|풀)`) : null;
  const comparedPoolPct = num(poolMatch?.[1]);
  if (poolMatch && comparedPoolPct === undefined) return unreadable('pool');

  // ---- a hard limit on the price: "never below 98", "not above 1600"
  const boundMatch = take(`${BOUND}\\s*\\$?\\s*${NUM}(?!\\s*(?:${UNIT_AFTER}|${ASSET_WORD}\\b))(?:\\s*${QUOTE_WORD})?${PLAIN}`);
  const bound = num(boundMatch?.[3]);
  if (boundMatch && bound === undefined) return unreadable('price limit');
  const boundKind = !boundMatch ? null : /below|under|lower|cheaper|不低于|最低|底价/.test(boundMatch[1] ?? boundMatch[2] ?? '') ? 'floor' : 'cap';

  // ---- the price, if one is named: "at 59,000", "below 57000 USDT", "跌到 57000", "59000 이하"
  const priceMatch =
    take(`${PRICE_BEFORE}\\s*\\$?\\s*${NUM}(?!\\s*(?:${UNIT_AFTER}|${ASSET_WORD}\\b))(?:\\s*${QUOTE_WORD})?${PLAIN}(?:\\s*${PRICE_AFTER})?`) ??
    take(`${NUM}(?:\\s*${QUOTE_WORD})?\\s*${PRICE_AFTER}`);
  const price = num(priceMatch?.[1]);
  if (priceMatch && price === undefined) return unreadable('price');
  // Which way the words around the price point. "At 59,000" points nowhere; a side gives it its meaning.
  const said = priceMatch?.[0] ?? '';
  const points = !priceMatch ? null : /below|under|lower|less|cheaper|max|低于|以下|以内|이하|跌到|跌破/.test(said) ? 'down' : /above|over|higher|more|min|高于|以上|이상|涨到/.test(said) ? 'up' : 'at';

  // ---- the size: a number next to the quote token is money to spend or receive; next to the asset, a quantity of it
  const quoteMatch = take(`${NUM}\\s*${QUOTE_WORD}`) ?? take(`\\$\\s*${NUM}`);
  const assetMatch = take(`${NUM}\\s*(?:${ASSET_WORD}\\b|个|枚|개)`);
  if (quoteMatch && assetMatch) return { missing: 'size, given once (either the USDT amount or the amount of the asset, not both)' };
  const sized = quoteMatch ?? assetMatch;
  const given = num(sized?.[1]);
  if (sized && given === undefined) return { missing: 'amount (write it like 0.5 or 1,000)' };
  const sizedInQuote = !!quoteMatch;
  const amountIn = sizedInQuote === (side === 'buy') ? undefined : sizedInQuote ? ('quote' as const) : ('asset' as const);

  // ---- pace, count and duration
  const every =
    take(`every\\s*(?:${NUM})?\\s*(minutes?|mins?|hours?|hrs?|days?)`) ??
    take(`${NUM}\\s*(minutes?|mins?|hours?|hrs?|days?)\\s*apart`) ??
    take(`每\\s*(?:${NUM})?\\s*个?\\s*(分钟|小时|天)`) ??
    take(`(?:${NUM})?\\s*(분|시간|일)\\s*마다`);
  const everyPlain = every ? null : take('매\\s*(분|시간|일)') ?? take('\\b(hourly|daily)\\b');
  const unit = every?.[2] ?? everyPlain?.[1] ?? '';
  const per = /min|分钟|분/.test(unit) ? 60 : /da[yi]|天|일/.test(unit) ? 86_400 : 3600;
  const everyCount = every?.[1] ? num(every[1]) : 1;
  if (every && everyCount === undefined) return unreadable('interval');
  const everySeconds = every || everyPlain ? (everyCount ?? 1) * per : undefined;

  const timesMatch = take(`${NUM}\\s*(?:times|次|번|회)`);
  const partsMatch = take(`${NUM}\\s*(?:slices|parts|instal?lments|orders|份|笔)`);
  const hoursMatch =
    take(`(?:for|within|over|in)\\s+(?:the next\\s+)?${NUM}\\s*(hours?|hrs?|h\\b|days?|d\\b)`) ?? take(`${NUM}\\s*(小时|天|시간|일)\\s*(?:内|以内|之内|동안|이내|안에)`);
  const pctMatch = take(`${NUM}\\s*%`);
  const times = num(timesMatch?.[1]);
  const parts = num(partsMatch?.[1]);
  const hoursGiven = num(hoursMatch?.[1]);
  const pct = num(pctMatch?.[1]);
  if ((timesMatch && times === undefined) || (partsMatch && parts === undefined)) return unreadable('number of executions');
  if (hoursMatch && hoursGiven === undefined) return unreadable('duration');
  if (pctMatch && pct === undefined) return unreadable('percentage');
  const hours = hoursGiven === undefined ? undefined : hoursGiven * (/day|d\b|天|일/.test(hoursMatch?.[2] ?? '') ? 24 : 1);

  // ---- nothing may be left over: a number that was not understood must not silently vanish from a signed limit
  const stray = rest.match(/\d+(?:[.,]\d+)*|\.\d+/);
  if (stray) return { missing: `meaning of "${stray[0]}" (say every number with what it is: 100 USDT, 0.002 WBTC, at 59,000, never below 57,000, 4 times, for 6 hours)` };
  if (given === undefined) return { missing: 'amount' };

  const common = { side, asset, amount: given, amountIn, hours };
  const paced = everySeconds !== undefined || !!timesMatch || !!partsMatch;
  // Words that announce a schedule, with no schedule read out of them: an order for the whole amount
  // at once is not what was asked for.
  if (everySeconds === undefined && /\b(every|each|hourly|daily|weekly|monthly)\b|\bper\b(?!\s*(?:coin|unit|token|wbtc|btc|weth|eth|whsk|hsk)\b)|每|마다|매(?:분|시간|일|주)/.test(rest)) {
    return { missing: 'schedule (say it like "every 30 minutes, 4 times" or "in 4 slices, 1 hour apart")' };
  }
  // A percentage is understood as one thing only: the margin against exchanges, or against the other pool.
  if (pct !== undefined && !compares) return { missing: `meaning of "${pctMatch?.[1]}%" (a percentage is read only as a margin, as in "0.5% cheaper than exchanges")` };

  // ---- stop: a price to act at, and optionally a floor under it. "Sell if the price is below 1500"
  // is one as well: read as an ordinary limit it would sell at once, at any price above 1500.
  const conditional = /\b(if|when|once|whenever|should)\b|如果|当|一旦|就|면/.test(t);
  const stopSaid = /\bstop\b|stop[- ]?loss|止损|손절|\b(falls?|drops?|dips?|declines?)\b.*\b(below|under|to)\b|跌到|跌破|떨어지면|하락하면|내려가면/.test(t);
  if (side === 'sell' && (stopSaid || (points === 'down' && conditional))) {
    if (!price) return { missing: 'stop price' };
    if (boundKind === 'cap') return { missing: 'direction of the price limit (a stop can have a lowest price to accept, not a highest one)' };
    if (paced || pct !== undefined) return { missing: 'pace or margin of a stop (a stop sells once its price is reached; it has no schedule and no margin)' };
    return { kind: 'stop', ...common, stopPrice: price, floorPrice: bound };
  }

  // Everywhere else there is room for one price, and it limits in one direction: a purchase has a
  // highest price, a sale a lowest one. Anything else is a different order than a limit.
  if (price !== undefined && bound !== undefined) return { missing: 'price, given once (the sentence names two)' };
  if (boundKind !== null && (side === 'buy') !== (boundKind === 'cap')) return { missing: 'direction of the price limit (a purchase can have a highest price, a sale a lowest one)' };
  if (side === 'buy' && points === 'up') return { missing: 'direction of the price (I can buy at a price or lower; buying only once the price has risen above a level is not an order I can draft)' };
  if (side === 'sell' && points === 'down') return { missing: 'kind of order ("sell if it falls to 1,500" is a stop; "sell at 1,500 or higher" is a limit)' };
  const limitPrice = bound ?? price;

  if (paced || /\bdca\b|\bslices\b|\binstal?lments\b|定投|分批|적립/.test(t)) {
    // A schedule executes when its time comes; a margin executes only at that margin. Together they
    // would have to be one or the other, and which is the owner's to say.
    if (pct !== undefined) return { missing: 'choice between a schedule and a margin (a scheduled order executes when its time comes; "when the pool is 0.5% cheaper" executes only then)' };
    let slices: number;
    let total = given;
    let interval = everySeconds;
    if (times !== undefined || parts !== undefined) {
      slices = Math.round((times ?? parts) as number);
      // "25 USDT every hour, 4 times" names the size of one purchase; "100 USDT in 4 slices" names the total.
      if (times !== undefined && parts === undefined) total = given * slices;
      interval ??= hours !== undefined ? Math.floor((hours * 3600) / slices) : 3600;
    } else if (interval !== undefined && hours !== undefined) {
      // "25 USDT every hour for 6 hours": six purchases of 25.
      slices = Math.round((hours * 3600) / interval);
      total = given * slices;
    } else if (interval !== undefined) {
      return { missing: 'number of executions or a duration (for example "4 times" or "for 6 hours")' };
    } else {
      slices = 4;
      interval = hours !== undefined ? Math.floor((hours * 3600) / slices) : 3600;
    }
    if (!(slices >= 1)) return { missing: 'number of executions (at least one)' };
    return { kind: 'dca', ...common, amount: total, everySeconds: interval, slices, limitPrice };
  }
  if (compares) return { kind: 'accumulate', ...common, minEdgeBps: pct !== undefined ? pct * 100 : undefined, limitPrice, comparedPoolPct };
  if (limitPrice !== undefined) return { kind: 'limit', ...common, limitPrice };
  // "Buy 100 USDT of WBTC" with nothing else: a patient order is the gentle default.
  return { kind: 'patient', ...common };
}

/** What the parser asks for, in Chinese. Its questions are few and fixed; anything else is passed through. */
function zhMissing(what: string): string {
  const stray = what.match(/^meaning of "(.+?)"/);
  if (stray) return `“${stray[1]}”指的是什么。每个数字都请带上它是什么：100 USDT、0.002 WBTC、价格 59000、不低于 57000、4 次、6 小时内`;
  const fixed: Record<string, string> = {
    asset: '交易哪个资产（WBTC、WETH 或 WHSK）',
    amount: '数量（例如 100 USDT 或 0.002 WBTC）',
    'stop price': '止损价',
    'size, given once (either the USDT amount or the amount of the asset, not both)': '数量只说一种：要么是 USDT 金额，要么是资产数量',
    'price, given once (the sentence names two)': '价格只说一个（句子里出现了两个）',
    'direction of the price limit (a purchase can have a highest price, a sale a lowest one)': '价格限制的方向（买入只能设最高价，卖出只能设最低价）',
    'direction of the price limit (a stop can have a lowest price to accept, not a highest one)': '价格限制的方向（止损只能设可接受的最低价）',
    'number of executions or a duration (for example "4 times" or "for 6 hours")': '一共执行几次，或持续多久（例如“共 4 次”或“6 小时内”）',
    'number of executions (at least one)': '执行次数（至少一次）',
    'pace or margin of a stop (a stop sells once its price is reached; it has no schedule and no margin)': '止损单没有分批和价差条件：价格到了就卖',
    'direction of the price (I can buy at a price or lower; buying only once the price has risen above a level is not an order I can draft)': '价格的方向（我能起草“某个价格或更低时买入”；“涨过某个价格才买”这种单我起草不了）',
    'kind of order ("sell if it falls to 1,500" is a stop; "sell at 1,500 or higher" is a limit)': '这是哪种单（“跌到 1500 就卖”是止损；“1500 或更高时卖出”是限价）',
    'choice between a schedule and a margin (a scheduled order executes when its time comes; "when the pool is 0.5% cheaper" executes only then)': '定时还是按价差，二选一（定时单到点就执行；“便宜 0.5% 时”只在那时执行）',
    'schedule (say it like "every 30 minutes, 4 times" or "in 4 slices, 1 hour apart")': '执行的节奏（例如“每 30 分钟一次，共 4 次”）',
  };
  if (fixed[what]) return fixed[what] as string;
  const two = what.match(/^asset, one at a time \(the sentence names (.+?);/);
  if (two) return `一次只交易一种资产（句子里出现了 ${two[1]}；每种资产都是对 USDT 交易）`;
  if (what.startsWith('pool to compare with')) return `对照的池子（${what.slice(what.indexOf('(') + 1, -1)}）`;
  const form = what.match(/^(.+?) \(write it like/);
  return form ? `${({ amount: '数量', price: '价格', 'price limit': '价格限制', interval: '间隔', duration: '时长', percentage: '百分比', 'number of executions': '次数' } as Record<string, string>)[form[1] as string] ?? form[1]}的写法（小数用点，例如 0.5 或 59,000）` : what;
}

/** The same in Korean. */
function koMissing(what: string): string {
  const stray = what.match(/^meaning of "(.+?)"/);
  if (stray) return `"${stray[1]}"이(가) 무엇인지. 숫자마다 무엇인지 함께 적어 주세요: 100 USDT, 0.002 WBTC, 59000 이하, 4번, 6시간 동안`;
  const fixed: Record<string, string> = {
    asset: '자산 (WBTC, WETH, WHSK)',
    amount: '수량 (예: 100 USDT 또는 0.002 WBTC)',
    'stop price': '손절가',
    'size, given once (either the USDT amount or the amount of the asset, not both)': '수량은 한 번만: USDT 금액 또는 자산 수량 중 하나',
    'price, given once (the sentence names two)': '가격은 하나만 (문장에 두 개가 있습니다)',
    'direction of the price limit (a purchase can have a highest price, a sale a lowest one)': '가격 제한의 방향 (매수는 최고가, 매도는 최저가만 가능)',
    'direction of the price limit (a stop can have a lowest price to accept, not a highest one)': '가격 제한의 방향 (손절은 받아들일 최저가만 가능)',
    'number of executions or a duration (for example "4 times" or "for 6 hours")': '몇 번 실행할지 또는 기간 (예: "4번" 또는 "6시간 동안")',
    'number of executions (at least one)': '실행 횟수 (한 번 이상)',
    'pace or margin of a stop (a stop sells once its price is reached; it has no schedule and no margin)': '손절에는 분할이나 가격 차 조건이 없습니다: 가격에 도달하면 매도합니다',
    'direction of the price (I can buy at a price or lower; buying only once the price has risen above a level is not an order I can draft)': '가격의 방향 (특정 가격 이하 매수는 가능하지만, 가격이 오른 뒤에만 매수하는 주문은 만들 수 없습니다)',
    'kind of order ("sell if it falls to 1,500" is a stop; "sell at 1,500 or higher" is a limit)': '주문 종류 ("1500까지 떨어지면 매도"는 손절, "1500 이상에 매도"는 지정가)',
    'choice between a schedule and a margin (a scheduled order executes when its time comes; "when the pool is 0.5% cheaper" executes only then)': '일정과 가격 차 중 하나 (일정 주문은 시간이 되면 실행되고, 가격 차 주문은 그때만 실행됩니다)',
    'schedule (say it like "every 30 minutes, 4 times" or "in 4 slices, 1 hour apart")': '실행 일정 (예: "30분마다 25 USDT씩 4번")',
  };
  if (fixed[what]) return fixed[what] as string;
  return /\(write it like/.test(what) ? `${what.split(' (')[0]} (소수점은 마침표로: 0.5, 59,000)` : what;
}

function signed(n: number | null): string {
  if (n === null) return '—';
  return `${n >= 0 ? '+' : '−'}${fmtNumber(Math.abs(n))}`;
}

function round(n: number): number {
  return Number(n.toPrecision(7));
}

/** The few fixed sentences of the built-in rules, in the language of the message. */
function phrases(text: string) {
  const zh = /[一-鿿]/.test(text);
  const ko = /[가-힯]/.test(text);
  if (zh) {
    return {
      help: '可以这样说：“用 100 USDT 买 WBTC，价格 59000 以下”“每小时买 25 USDT 的 WETH，共 4 次”“池子比交易所便宜 0.5% 时买入 200 USDT 的 WBTC”“WBTC 跌到 57000 就卖出 0.002 WBTC，不低于 55000”“我的持仓和盈亏”“现在行情”。每个数字都请带上它是什么（100 USDT、0.002 WBTC、价格 59000）。我只起草授权书，签名在你的钱包里完成。',
      connect: '请先连接钱包。',
      unknown: '没听明白。可以说“用 100 USDT 买 WBTC，价格 59000 以下”，或者输入“帮助”。',
      nothingToCancel: '没有可以取消的生效授权书。',
      nothingYet: 'agent 还没有为这个钱包做过任何事。',
      inPool: '（池子）',
      onExchanges: '（交易所）',
      missing: (what: string) => `还需要说清楚：${zhMissing(what)}。`,
      cancel: (title: string) => `已准备好取消“${title}”。签名后生效，不需要 gas。`,
      whichToCancel: (titles: string[]) => `有 ${titles.length} 份生效中的授权书都符合：${titles.map((x) => `“${x}”`).join('、')}。我不替你挑：请在右侧 Mandates 里，在要取消的那一份上点 Cancel。`,
      whichToChange: (titles: string[]) => `有 ${titles.length} 份生效中的授权书都符合：${titles.map((x) => `“${x}”`).join('、')}。我不替你挑：请先在右侧 Mandates 里取消不要的那一份，再告诉我新的条款。`,
      replacing: (title: string, warnings: string[]) => `这是“${title}”的替换稿。签名后旧的那份停止，新的生效，不需要 gas。请核对卡片上的条款和最坏情况。${warnings.length ? `\n注意：${warnings.join(' ')}` : ''}`,
      nothingToChange: (asset: string) => `你没有生效中的 ${asset} 授权书可以修改，所以我没有起草。想要一份新的，就直接说出来，不要带“修改”。`,
      changeNeedsTerms: (title: string) => `请把“${title}”的新条款完整说一遍，例如：用 100 USDT 买 WBTC，价格 59000 以下。`,
      drafted: (warnings: string[]) => `草稿已备好。请核对下面卡片上的条款和最坏情况，确认无误后在钱包里签名。${warnings.length ? `\n注意：${warnings.join(' ')}` : ''}`,
      portfolio: (fills: number, held: string[], realized: string, unrealized: string, edge: string, quote: string, active: number) =>
        `已成交 ${fills} 笔，生效中的授权书 ${active} 份。\n持仓：${held.length ? held.join('，') : '无'}。\n已实现盈亏 ${realized} ${quote}，未实现 ${unrealized} ${quote}。\n相对成交当时的交易所价格：${edge} ${quote}。`,
    };
  }
  if (ko) {
    return {
      help: '이렇게 말해 보세요: "100 USDT로 WBTC를 59000 이하에 매수", "매시간 25 USDT씩 WETH 4번 매수", "WBTC가 57000까지 떨어지면 0.002 WBTC 매도", "내 포지션과 손익", "시세". 숫자마다 무엇인지 함께 적어 주세요 (100 USDT, 0.002 WBTC, 59000 이하). 저는 위임장 초안만 만들고, 서명은 지갑에서 직접 하십니다.',
      connect: '먼저 지갑을 연결해 주세요.',
      unknown: '이해하지 못했습니다. "100 USDT로 WBTC를 59000 이하에 매수"처럼 말하거나 "도움"을 입력하세요.',
      nothingToCancel: '취소할 활성 위임장이 없습니다.',
      nothingYet: '에이전트가 이 지갑에 대해 아직 한 일이 없습니다.',
      inPool: '(풀)',
      onExchanges: '(거래소)',
      missing: (what: string) => `다음을 분명히 해 주세요: ${koMissing(what)}.`,
      cancel: (title: string) => `"${title}" 취소를 준비했습니다. 서명하면 적용되며 가스가 들지 않습니다.`,
      whichToCancel: (titles: string[]) => `해당하는 활성 위임장이 ${titles.length}개 있습니다: ${titles.map((x) => `"${x}"`).join(', ')}. 제가 고르지 않겠습니다. 오른쪽 Mandates에서 취소할 위임장의 Cancel을 눌러 주세요.`,
      whichToChange: (titles: string[]) => `해당하는 활성 위임장이 ${titles.length}개 있습니다: ${titles.map((x) => `"${x}"`).join(', ')}. 제가 고르지 않겠습니다. 오른쪽 Mandates에서 필요 없는 것을 먼저 취소한 뒤 새 조건을 말씀해 주세요.`,
      replacing: (title: string, warnings: string[]) => `"${title}"의 교체 초안입니다. 서명하면 이전 위임장은 멈추고 새 위임장이 적용되며 가스가 들지 않습니다. 카드의 조건과 최악의 경우를 확인하세요.${warnings.length ? `\n주의: ${warnings.join(' ')}` : ''}`,
      nothingToChange: (asset: string) => `변경할 활성 ${asset} 위임장이 없어서 초안을 만들지 않았습니다. 새 위임장을 원하시면 "변경" 없이 말씀해 주세요.`,
      changeNeedsTerms: (title: string) => `"${title}"의 새 조건을 전부 말씀해 주세요. 예: 100 USDT로 WBTC를 59000 이하에 매수.`,
      drafted: (warnings: string[]) => `초안이 준비되었습니다. 아래 카드의 조건과 최악의 경우를 확인한 뒤 지갑에서 서명하세요.${warnings.length ? `\n주의: ${warnings.join(' ')}` : ''}`,
      portfolio: (fills: number, held: string[], realized: string, unrealized: string, edge: string, quote: string, active: number) =>
        `체결 ${fills}건, 활성 위임장 ${active}개.\n보유: ${held.length ? held.join(', ') : '없음'}.\n실현 손익 ${realized} ${quote}, 미실현 ${unrealized} ${quote}.\n체결 당시 거래소 가격 대비: ${edge} ${quote}.`,
    };
  }
  return {
    help: 'Try: "buy 100 USDT of WBTC at 59000 or lower", "buy 25 USDT of WETH every hour, 4 times", "buy 200 USDT of WBTC when the pool is 0.5% cheaper than exchanges", "sell 0.002 WBTC if it falls to 57000, never below 55000", "change my WBTC order to ...", "my positions and P&L", "market". Say every number with what it is (100 USDT, 0.002 WBTC, at 59000). I only draft mandates; you sign them in your own wallet.',
    connect: 'Connect a wallet first.',
    unknown: 'I did not catch that. Try "buy 100 USDT of WBTC at 59000 or lower", or type "help".',
    nothingToCancel: 'There is no active mandate to cancel.',
    nothingYet: 'The agent has not done anything for this wallet yet.',
    inPool: 'in the pool',
    onExchanges: 'on exchanges',
    missing: (what: string) => `One thing needs to be clear first: the ${what}.`,
    cancel: (title: string) => `The cancellation of "${title}" is ready. It takes effect once you sign it, and costs you no gas.`,
    whichToCancel: (titles: string[]) => `${titles.length} of your active mandates fit that: ${titles.map((x) => `"${x}"`).join(', ')}. I will not pick one for you. Press Cancel on the one you mean, in the Mandates tab.`,
    whichToChange: (titles: string[]) => `${titles.length} of your active mandates fit that: ${titles.map((x) => `"${x}"`).join(', ')}. I will not pick one for you. Cancel the one you no longer want in the Mandates tab, then tell me the new terms.`,
    replacing: (title: string, warnings: string[]) => `Here is the replacement for "${title}". Once you sign it the old version stops and this one takes over; it costs you no gas. Check the terms and the worst case on the card.${warnings.length ? `\nNote: ${warnings.join(' ')}` : ''}`,
    nothingToChange: (asset: string) => `You have no active ${asset} mandate to change, so I drafted nothing. If you want a new one, ask for it without the word "change".`,
    changeNeedsTerms: (title: string) => `Tell me the new terms of "${title}" in full, for example: buy 100 USDT of WBTC at 59,000 or lower.`,
    drafted: (warnings: string[]) => `Here is the draft. Check the terms and the worst case on the card; if it is what you want, sign it with your wallet.${warnings.length ? `\nNote: ${warnings.join(' ')}` : ''}`,
    portfolio: (fills: number, held: string[], realized: string, unrealized: string, edge: string, quote: string, active: number) =>
      `${fills} executions so far, ${active} active mandates.\nHolding: ${held.length ? held.join(', ') : 'nothing bought through Dojang yet'}.\nRealized ${realized} ${quote}, unrealized ${unrealized} ${quote}.\nAgainst the exchange price at the time of each execution: ${edge} ${quote}.`,
  };
}
