// HTTP API and static web app. The page, the chat and any other agent use the same endpoints:
// ask for a draft, have the owner sign it in their own wallet, hand the signature back.
// The server never sees a key of an owner and never signs for one.
import { createReadStream, readdirSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname, join } from 'node:path';
import { encodeFunctionData, formatEther, getAddress, isAddress, isHex } from 'viem';
import type { Address, Hex } from 'viem';
import { dojangAbi } from './abi/dojang.ts';
import { erc20Abi, permit2Abi } from './abi/external.ts';
import type { Clients } from './chain.ts';
import type { Clock } from './clock.ts';
import type { Config } from './config.ts';
import { ROOT, referenceName, referenceShort, tokenByAddress, tokenBySymbol } from './config.ts';
import { DraftError, buildDraft, checkRequest, describe, sideOf } from './draft.ts';
import type { Draft, DraftContext } from './draft.ts';
import type { Keeper } from './keeper.ts';
import type { Ledger } from './ledger.ts';
import {
  MAX_FEE_BPS,
  MAX_UNFLOORED_SLIP_TICKS,
  MIN_TWAP_WINDOW,
  TRIGGER_AT_OR_ABOVE,
  TRIGGER_NONE,
  ZERO_ADDRESS,
  hashMandate,
  intentHash,
  mandateFromJson,
  mandateToJson,
  mandateTypedData,
  permitFromJson,
  permitToJson,
  permitTypedData,
  verifyPermit,
} from './mandate.ts';
import type { Intent, Mandate, MandateJson, PermitJson, PermitSingle } from './mandate.ts';
import type { Market } from './market.ts';
import type { MandateRecord, Store } from './store.ts';
import { fmtAmount, fmtAmountLimit, fmtDurationExact, parseAmount } from './units.ts';

export type Deps = { cfg: Config; clients: Clients; market: Market; store: Store; ledger: Ledger; keeper: Keeper; clock: Clock };
export type ChatHandler = (body: { owner?: string; messages: { role: 'user' | 'assistant'; content: string }[]; replaces?: string }) => Promise<unknown>;
export type DevHandler = (action: string, body: any) => Promise<unknown>;

const MAX_UINT160 = 2n ** 160n - 1n;
const MAX_ACTIVE_PER_OWNER = 25;
const MAX_ACTIVE_TOTAL = 1000;
/** Versions of one mandate that may be signed and waiting to reach the chain at the same time. */
const MAX_VERSIONS_WAITING = 3;
const MAX_MANDATE_SECONDS = 31 * 86_400;
const INTENT_KINDS = ['limit', 'patient', 'dca', 'accumulate', 'stop'];
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
/** The names this machine answers to. The fork controls are refused under any other, which is how a page elsewhere would have to reach them. */
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

export class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function json(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(text);
}

async function readBody(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > 256_000) throw new HttpError(413, 'Request too large.');
    chunks.push(chunk as Buffer);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'The request body is not valid JSON.');
  }
}

/**
 * The contract's own checks that do not depend on the market. A mandate that fails one can never
 * execute, so it is turned away instead of being stored and tried on every tick.
 */
export function whyUnfillable(m: Mandate): string | null {
  if (m.triggerKind > TRIGGER_AT_OR_ABOVE) return 'its trigger is of a kind the contract does not know.';
  if ((m.maxTwapSlipTicks !== 0 || m.triggerKind !== TRIGGER_NONE) && m.twapWindow < MIN_TWAP_WINDOW) return `its price window is shorter than ${MIN_TWAP_WINDOW} seconds.`;
  const floored = m.startRateE18 !== 0n && m.endRateE18 !== 0n;
  if (!floored && (m.maxTwapSlipTicks === 0 || m.maxTwapSlipTicks > MAX_UNFLOORED_SLIP_TICKS)) return 'it has no price protection.';
  if (m.maxSellPerFill === 0n) return 'it allows nothing per execution.';
  // Below the least, only the final remainder may be sold. If the least is more than the most and the
  // total is more than the most as well, no first execution exists.
  if (m.minSellPerFill > m.maxSellPerFill && m.maxSell > m.maxSellPerFill) return 'the least it allows per execution is more than the most.';
  return null;
}

function ownerParam(value: unknown): Address {
  if (typeof value !== 'string' || !isAddress(value)) throw new HttpError(400, 'A wallet address is required.');
  return getAddress(value);
}

export class Api {
  private readonly d: Deps;
  private chat: ChatHandler | null = null;
  private dev: DevHandler | null = null;
  private readonly chatHits = new Map<string, number[]>();
  /** The files of the web app, listed once. Nothing else on disk can be served, whatever path is asked for. */
  private readonly files = new Map<string, string>();

  constructor(deps: Deps) {
    this.d = deps;
    const dir = join(ROOT, 'web');
    for (const name of readdirSync(dir)) {
      const file = join(dir, name);
      if (MIME[extname(name)] && statSync(file).isFile()) this.files.set(`/${name}`, file);
    }
  }

  onChat(handler: ChatHandler): void {
    this.chat = handler;
  }

  /** Controls that exist only on a local fork: a wallet to sign with, and ways to move the market. */
  onDev(handler: DevHandler): void {
    this.dev = handler;
  }

  draftContext(): DraftContext {
    const { cfg, clients, market } = this.d;
    return {
      network: cfg.network,
      dojang: cfg.deployment.dojang,
      agent: clients.agent?.address ?? null,
      agentFeeBps: cfg.agentFeeBps,
      now: this.d.clock.now(),
      prices: market.prices(),
      refName: referenceName(cfg.network),
      refShort: referenceShort(cfg.network),
    };
  }

  listen(): Promise<void> {
    const server = createServer((req, res) => {
      this.route(req, res).catch((e) => {
        if (e instanceof HttpError || e instanceof DraftError) return json(res, e instanceof HttpError ? e.status : 422, { error: e.message });
        console.error('[api]', e);
        json(res, 500, { error: 'Something went wrong on the server.' });
      });
    });
    // With the fork controls on, the server is for this machine only, whatever HOST says.
    const host = this.dev ? '127.0.0.1' : (process.env.HOST ?? '127.0.0.1');
    return new Promise((resolve) => server.listen(this.d.cfg.port, host, () => resolve()));
  }

  private async route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const path = url.pathname;
    const method = req.method ?? 'GET';
    if (!path.startsWith('/api/')) return this.serveStatic(path, res);

    if (method === 'GET') {
      switch (path) {
        case '/api/config':
          return json(res, 200, this.config());
        case '/api/market':
          return json(res, 200, this.marketView());
        case '/api/account':
          return json(res, 200, await this.account(ownerParam(url.searchParams.get('owner'))));
        case '/api/fills':
          return json(res, 200, { fills: this.d.ledger.fillsOf().slice(-200).reverse() });
        case '/api/log':
          return json(res, 200, { log: this.logFor(url.searchParams.get('owner')) });
        case '/api/receipt': {
          const hash = url.searchParams.get('hash') ?? '';
          if (!isHex(hash) || hash.length !== 66) throw new HttpError(400, 'A transaction hash is required.');
          const receipt = await this.d.clients.pub.getTransactionReceipt({ hash }).catch(() => null);
          return json(res, 200, { status: receipt?.status ?? null });
        }
        case '/api/mandate': {
          const rec = this.d.store.mandate(url.searchParams.get('digest') ?? '');
          if (!rec) throw new HttpError(404, 'No such mandate.');
          return json(res, 200, this.view(rec));
        }
      }
      throw new HttpError(404, 'Not found.');
    }
    if (method !== 'POST') throw new HttpError(405, 'Method not allowed.');
    // A page on another site must not be able to post here through a visitor's browser. Requiring a
    // JSON content type makes the browser ask first, and a request that names another origin is refused.
    if (!/^application\/json\b/i.test(req.headers['content-type'] ?? '')) throw new HttpError(415, 'Send JSON with content-type: application/json.');
    const origin = req.headers.origin;
    if (origin && new URL(origin).host !== req.headers.host) throw new HttpError(403, 'Requests from other sites are not accepted.');
    const body = await readBody(req);
    switch (path) {
      case '/api/draft':
        return json(res, 200, buildDraft(checkRequest(body), this.draftContext()));
      case '/api/mandates':
        return json(res, 200, await this.submit(body));
      case '/api/replace-draft':
        return json(res, 200, await this.replaceDraft(body));
      case '/api/cancel-draft':
        return json(res, 200, await this.cancelDraft(body));
      case '/api/allowance/draft':
        return json(res, 200, await this.allowanceDraft(body));
      case '/api/allowance':
        return json(res, 200, await this.allowanceSubmit(body));
      case '/api/allowance/end-draft':
        return json(res, 200, await this.allowanceEndDraft(body));
      case '/api/chat': {
        if (!this.chat) throw new HttpError(503, 'Chat is not available.');
        this.limitChat(req.socket.remoteAddress ?? 'unknown');
        return json(res, 200, await this.chat(body));
      }
    }
    if (path.startsWith('/api/dev/')) {
      if (!this.dev) throw new HttpError(404, 'Not available on this network.');
      if (!LOOPBACK.has(req.socket.remoteAddress ?? '') || !LOCAL_HOSTS.has((req.headers.host ?? '').replace(/:\d+$/, ''))) {
        throw new HttpError(403, 'The fork controls answer to this machine only.');
      }
      return json(res, 200, await this.dev(path.slice('/api/dev/'.length), body));
    }
    throw new HttpError(404, 'Not found.');
  }

  /**
   * The agent's log as one visitor may see it: what is on chain anyway (entries with a transaction),
   * and what concerns the mandates of the wallet they name. An instruction someone else has signed
   * and that has not executed yet is not broadcast to every visitor.
   */
  private logFor(owner: string | null) {
    const mine = new Set(
      owner && isAddress(owner) ? this.d.store.mandates.filter((r) => r.mandate.owner.toLowerCase() === owner.toLowerCase()).map((r) => r.digest.toLowerCase()) : [],
    );
    return this.d.store.log
      .filter((l) => !!l.tx || (!!l.digest && mine.has(l.digest.toLowerCase())))
      .slice(-80)
      .reverse();
  }

  /** Messages per network address per minute. A second, daily limit on the model itself is in chat.ts. */
  private limitChat(who: string): void {
    const now = Date.now();
    const recent = (this.chatHits.get(who) ?? []).filter((t) => now - t < 60_000);
    if (recent.length >= 20) throw new HttpError(429, 'Too many messages. Try again in a minute.');
    recent.push(now);
    this.chatHits.set(who, recent);
  }

  private serveStatic(path: string, res: ServerResponse): void {
    const file = this.files.get(path === '/' ? '/index.html' : path);
    if (!file) {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('Not found');
      return;
    }
    res.writeHead(200, { 'content-type': MIME[extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-cache' });
    createReadStream(file).pipe(res);
  }

  // ------------------------------------------------------------------ views

  config() {
    const { cfg, clients, keeper } = this.d;
    return {
      network: { key: cfg.network.key, label: cfg.network.label, chainId: cfg.network.chainId, explorer: cfg.network.explorer, walletRpcUrl: cfg.network.walletRpcUrl },
      dojang: cfg.deployment.dojang,
      permit2: cfg.network.permit2,
      agent: clients.agent?.address ?? null,
      agentFeeBps: cfg.agentFeeBps,
      tokens: cfg.network.tokens,
      reference: cfg.network.reference,
      referenceShort: referenceShort(cfg.network),
      chat: cfg.chat,
      devWallet: !!this.dev,
      agentState: !clients.wallet ? 'watching' : keeper.paused() ? 'paused' : 'running',
    };
  }

  marketView() {
    const { market, keeper } = this.d;
    const history: Record<string, { t: number; pool: number; ref: number | null }[]> = {};
    for (const [asset, points] of market.history) {
      const step = Math.max(1, Math.ceil(points.length / 240));
      history[asset] = points.filter((_, i) => i % step === 0 || i === points.length - 1);
    }
    return { snapshot: market.snapshot, history, lastTick: keeper.lastTick, error: keeper.lastError, chainTime: this.d.clock.now() };
  }

  view(rec: MandateRecord) {
    const m = mandateFromJson(rec.mandate);
    const info = sideOf(m, this.d.cfg.network);
    // A newer signed version of the same series that is not on chain yet: this one is about to stop.
    const newer = this.d.store.mandates.find(
      (o) => o.status === 'active' && o.mandate.owner.toLowerCase() === m.owner.toLowerCase() && BigInt(o.mandate.series) === m.series && BigInt(o.mandate.version) > m.version,
    );
    // A signature is what lets someone execute. It is published only where the owner signed for
    // exactly that: a mandate anyone may execute, at once or once its trigger is met.
    const publiclyExecutable = m.agent === ZERO_ADDRESS || m.triggerKind !== TRIGGER_NONE;
    // An executor other than this agent also needs the owner's allowance. While that is only signed
    // and not on chain yet, it is published with the mandate: `fillWithPermit` carries it. Like the
    // mandate, it lets nobody do more than the owner signed.
    // Once the owner has signed a newer version, this server stops handing out what is needed to
    // execute the old one. (Whoever already has it can still use it until the newer one is on chain.)
    const handedOut = publiclyExecutable && rec.status === 'active' && !newer;
    const signed = handedOut ? this.d.store.permit(m.owner, m.sellToken) : undefined;
    return {
      ...rec,
      signature: handedOut ? rec.signature : null,
      allowance: signed ? { permit: signed.permit, signature: signed.signature } : null,
      ...describe(m, this.d.cfg.network),
      superseding: newer ? (newer.mandate.maxSell === '0' ? 'cancel' : 'replace') : null,
      asset: info?.base.symbol ?? null,
      side: info?.side ?? null,
      open: m.agent === ZERO_ADDRESS,
    };
  }

  async account(owner: Address) {
    const { cfg, clients, store, ledger } = this.d;
    const { pub } = clients;
    const now = this.d.clock.now();
    const [native, ...perToken] = await Promise.all([
      pub.getBalance({ address: owner }),
      ...cfg.network.tokens.map(async (t) => {
        const [balance, approved, allowance] = await Promise.all([
          pub.readContract({ address: t.address, abi: erc20Abi, functionName: 'balanceOf', args: [owner] }),
          pub.readContract({ address: t.address, abi: erc20Abi, functionName: 'allowance', args: [owner, cfg.network.permit2] }),
          pub.readContract({ address: cfg.network.permit2, abi: permit2Abi, functionName: 'allowance', args: [owner, t.address, cfg.deployment.dojang] }),
        ]);
        const signed = store.permit(owner, t.address);
        const pending = signed && signed.permit.details.nonce === allowance[2] && Number(signed.permit.sigDeadline) > now && signed.permit.details.expiration > now ? signed.permit : null;
        const live = allowance[1] > now ? allowance[0] : 0n;
        return {
          symbol: t.symbol,
          address: t.address,
          decimals: t.decimals,
          balance: balance.toString(),
          /** Whether the wallet's ERC-20 approval for Permit2 covers everything it holds of this token. */
          approvedPermit2: approved > 0n && approved >= balance,
          /** What Dojang can pull right now, as Permit2 has it on chain. */
          allowance: live.toString(),
          allowanceExpires: live > 0n ? allowance[1] : 0,
          /**
           * An allowance the owner has signed that is not on chain yet. It replaces the one above when
           * it gets there: with the next execution, or at once if it changes an existing allowance.
           */
          signedAllowance: pending ? { amount: pending.details.amount, expires: pending.details.expiration, replacesUnused: !!signed?.supersedes } : null,
          nonce: allowance[2],
        };
      }),
    ]);
    // A cancellation is stored as a mandate of zero size; it is shown through the mandate it cancels.
    const mine = store.mandates.filter((r) => r.mandate.owner.toLowerCase() === owner.toLowerCase() && r.mandate.maxSell !== '0');
    return {
      owner,
      native: formatEther(native),
      tokens: perToken,
      mandates: mine.map((r) => this.view(r)).reverse(),
      fills: ledger.fillsOf(owner).reverse(),
      pnl: ledger.pnl(owner),
    };
  }

  // ------------------------------------------------------------------ mandates

  /** Accept a signed mandate. Everything is re-derived and re-checked; nothing is taken on trust. */
  async submit(body: { mandate?: MandateJson; signature?: string; intent?: Intent }) {
    const { cfg, clients, store } = this.d;
    if (!body.mandate || !body.intent || !isHex(body.signature)) throw new HttpError(400, 'mandate, intent and signature are required.');
    let m: Mandate;
    try {
      m = mandateFromJson(body.mandate);
      m.owner = getAddress(m.owner);
    } catch {
      throw new HttpError(400, 'The mandate is malformed.');
    }
    if (intentHash(body.intent) !== m.intentHash) throw new HttpError(422, 'The instruction does not match the hash in the mandate.');
    const digest = hashMandate(m, cfg.network.chainId, cfg.deployment.dojang);
    const valid = await clients.pub.verifyTypedData({
      address: m.owner,
      ...mandateTypedDataForVerify(m, cfg.network.chainId, cfg.deployment.dojang),
      signature: body.signature as Hex,
    });
    if (!valid) throw new HttpError(422, 'The signature does not match the mandate and its owner.');
    // A valid signature is not enough: the mandate must also be one this agent can read, show and trade.
    const now = this.d.clock.now();
    const info = sideOf(m, cfg.network);
    const pool = info && cfg.network.pools.find((x) => x.base === info.base.symbol && x.quote === info.quote.symbol);
    if (!info || info.base.quote || !pool) throw new HttpError(422, 'This pair is not traded here.');
    if (pool.fee !== m.poolFee) throw new HttpError(422, `The agent trades the ${(pool.fee / 10_000).toFixed(2)}% pool of this pair, not the ${(m.poolFee / 10_000).toFixed(2)}% one.`);
    if (Number(m.validUntil) < now) throw new HttpError(422, 'The mandate has already expired.');
    if (m.validUntil <= m.validAfter || Number(m.validUntil) > now + MAX_MANDATE_SECONDS || Number(m.validAfter) > now + MAX_MANDATE_SECONDS) {
      throw new HttpError(422, 'A mandate may run for 30 days at most, starting within 30 days.');
    }
    if (m.maxFeeBps > MAX_FEE_BPS || m.version >= 2n ** 255n) throw new HttpError(422, 'The contract would refuse this mandate.');
    // A cancellation is a mandate of zero size: it is only ever put in force, never executed.
    const never = m.maxSell === 0n ? null : whyUnfillable(m);
    if (never) throw new HttpError(422, `The contract would never execute this mandate: ${never}`);
    const intent = body.intent;
    if (
      !INTENT_KINDS.includes(intent.kind) ||
      typeof intent.text !== 'string' ||
      intent.text.length > 800 ||
      (intent.title !== undefined && (typeof intent.title !== 'string' || intent.title.length > 120)) ||
      !intent.params ||
      typeof intent.params !== 'object' ||
      JSON.stringify(intent.params).length > 600
    ) {
      throw new HttpError(422, 'The instruction is not in a form the agent understands.');
    }
    try {
      describe(m, cfg.network);
    } catch {
      throw new HttpError(422, 'The terms of this mandate cannot be shown, so it is not accepted.');
    }

    const existing = store.mandate(digest);
    if (!existing) {
      // Signing costs nothing, so the number of mandates one wallet can keep the agent busy with is capped.
      // A new version of a series the agent already holds replaces rather than adds, and a cancellation
      // must always get through.
      const active = store.mandates.filter((r) => r.status === 'active');
      const mine = active.filter((r) => r.mandate.owner.toLowerCase() === m.owner.toLowerCase());
      const versions = mine.filter((r) => BigInt(r.mandate.series) === m.series);
      if (versions.length) {
        // The agent only ever acts on the newest version it holds, so an older or equal one has no use,
        // and versions that pile up without reaching the chain are work for nothing.
        if (versions.some((r) => BigInt(r.mandate.version) >= m.version)) {
          throw new HttpError(409, 'A version of this mandate at least as new is already signed. Draft the change again.');
        }
        // The one in force, the versions waiting behind it, and room for a cancellation.
        if (versions.length >= 1 + MAX_VERSIONS_WAITING + (m.maxSell === 0n ? 1 : 0)) {
          throw new HttpError(429, `${versions.length} versions of this mandate are signed and not on chain yet. Wait for them to land, or revoke the series from the wallet.`);
        }
      } else {
        if (mine.length >= MAX_ACTIVE_PER_OWNER) throw new HttpError(429, `A wallet may have ${MAX_ACTIVE_PER_OWNER} active mandates here at most. Cancel one first.`);
        if (active.length >= MAX_ACTIVE_TOTAL) throw new HttpError(429, 'The agent is at capacity. Try again later.');
      }
      store.addMandate({
        digest,
        mandate: mandateToJson(m),
        signature: body.signature as Hex,
        intent: body.intent,
        // The title is part of the signed instruction. One sent beside it is not taken.
        title: String(intent.title ?? intent.kind).slice(0, 120),
        createdAt: Date.now(),
        status: 'active',
        spent: '0',
        lastFill: 0,
        next: null,
      });
      store.note('info', `New mandate from ${m.owner}: ${body.intent.text}`, { digest });
    }
    return this.view(store.mandate(digest) as MandateRecord);
  }

  private async liveVersion(m: Mandate): Promise<bigint> {
    return this.d.clients.pub.readContract({ address: this.d.cfg.deployment.dojang, abi: dojangAbi, functionName: 'liveVersion', args: [m.owner, m.series] });
  }

  private nextVersion(m: Mandate, live: bigint): bigint {
    let v = live > m.version ? live : m.version;
    for (const o of this.d.store.mandates) {
      if (o.mandate.owner.toLowerCase() === m.owner.toLowerCase() && BigInt(o.mandate.series) === m.series && BigInt(o.mandate.version) > v) v = BigInt(o.mandate.version);
    }
    return v + 1n;
  }

  /** A changed copy of a mandate: same series, next version. Signing it retires the old one. */
  async replaceDraft(body: { digest?: string; request?: unknown }): Promise<Draft & { replaces: string; alreadySold: string }> {
    const rec = this.d.store.mandate(String(body.digest ?? ''));
    if (!rec || !body.request || typeof body.request !== 'object') throw new HttpError(404, 'No such mandate.');
    const old = mandateFromJson(rec.mandate);
    const version = this.nextVersion(old, await this.liveVersion(old));
    const request = checkRequest({ ...body.request, owner: old.owner, series: old.series.toString(), version: version.toString() });
    const draft = buildDraft(request, this.draftContext());
    // The contract counts what a series sells as one budget per token sold, across all its versions.
    // A replacement therefore starts from what is already sold, and its card has to say so.
    const next = mandateFromJson(draft.mandate);
    const [spent, lastFill] = await this.d.clients.pub.readContract({ address: this.d.cfg.deployment.dojang, abi: dojangAbi, functionName: 'budgetOf', args: [next.owner, next.series, next.sellToken] });
    // So is the pause between executions: it runs from the mandate's last execution, under whichever version.
    const earliest = lastFill > 0n && next.minInterval > 0 ? Number(lastFill) + next.minInterval : 0;
    if (earliest >= Number(next.validUntil)) {
      throw new HttpError(422, `This mandate last executed ${fmtDurationExact(this.d.clock.now() - Number(lastFill))} ago, and the pause between executions counts from there. With ${fmtDurationExact(next.minInterval)} between executions this version would expire before it could execute once: give it more time or a shorter pause.`);
    }
    if (earliest > this.d.clock.now()) {
      draft.summary.warnings.push(`The pause between executions counts from this mandate's last execution, so the first execution of this version cannot come for another ${fmtDurationExact(earliest - this.d.clock.now())}.`);
    }
    if (spent > 0n) {
      const token = tokenByAddress(this.d.cfg.network, next.sellToken);
      const sold = token ? fmtAmount(spent, token) : spent.toString();
      const total = token ? fmtAmountLimit(next.maxSell, token, 'up') : next.maxSell.toString();
      if (spent >= next.maxSell) {
        throw new HttpError(422, `This mandate has already sold ${sold}, and a replacement keeps counting from there. A new total of ${total} would leave nothing to execute: give a larger total, or cancel the mandate instead.`);
      }
      const left = token ? fmtAmountLimit(next.maxSell - spent, token, 'up') : (next.maxSell - spent).toString();
      draft.summary.warnings.push(`This mandate has already sold ${sold}. A replacement keeps counting from there: of the ${total} this version allows, at most ${left} is left to execute.`);
    }
    // `alreadySold` lets the page work out what is left to execute, and so how much allowance is needed.
    return { ...draft, replaces: rec.digest, alreadySold: spent.toString() };
  }

  /** Two ways to cancel: a signature that anyone can relay (no gas), or a transaction from the wallet. */
  async cancelDraft(body: { digest?: string }) {
    const { cfg, store } = this.d;
    const rec = store.mandate(body.digest ?? '');
    if (!rec) throw new HttpError(404, 'No such mandate.');
    const old = mandateFromJson(rec.mandate);
    const now = this.d.clock.now();
    const intent: Intent = { kind: old.maxSell === 0n ? 'limit' : rec.intent.kind, title: `Cancel: ${rec.title}`.slice(0, 120), text: `Cancel: ${rec.title}`, params: { cancels: rec.digest } };
    const tombstone: Mandate = {
      ...old,
      maxSell: 0n,
      maxSellPerFill: 0n,
      minSellPerFill: 0n,
      validAfter: BigInt(now - 60),
      validUntil: BigInt(now + 3600),
      version: this.nextVersion(old, await this.liveVersion(old)),
      intentHash: intentHash(intent),
    };
    return {
      replaces: rec.digest,
      digest: hashMandate(tombstone, cfg.network.chainId, cfg.deployment.dojang),
      mandate: mandateToJson(tombstone),
      intent,
      title: intent.title as string,
      typedData: mandateTypedData(tombstone, cfg.network.chainId, cfg.deployment.dojang),
      revokeTx: {
        to: cfg.deployment.dojang,
        data: encodeFunctionData({ abi: dojangAbi, functionName: 'revoke', args: [old.series] }),
      },
    };
  }

  // ------------------------------------------------------------------ allowance

  /** The Permit2 allowance the owner signs: how much of one token Dojang may pull in total, and until when. */
  async allowanceDraft(body: { owner?: string; token?: string; amount?: string | number; days?: number }) {
    const { cfg, clients } = this.d;
    const owner = ownerParam(body.owner);
    const token = this.knownToken(body.token);
    let amount: bigint;
    try {
      amount = parseAmount(typeof body.amount === 'number' || typeof body.amount === 'string' ? body.amount : '', token);
    } catch (e) {
      throw new HttpError(422, e instanceof Error ? e.message : 'Give an amount.');
    }
    const days = typeof body.days === 'number' ? body.days : 7;
    if (amount <= 0n || amount >= MAX_UINT160) throw new HttpError(422, 'Give a finite amount greater than zero.');
    if (!(days > 0) || days > 90) throw new HttpError(422, 'The allowance may last between a few minutes and 90 days.');
    const [approved, current] = await Promise.all([
      clients.pub.readContract({ address: token.address, abi: erc20Abi, functionName: 'allowance', args: [owner, cfg.network.permit2] }),
      clients.pub.readContract({ address: cfg.network.permit2, abi: permit2Abi, functionName: 'allowance', args: [owner, token.address, cfg.deployment.dojang] }),
    ]);
    const now = this.d.clock.now();
    const permit: PermitSingle = {
      details: { token: token.address, amount, expiration: now + Math.round(days * 86_400), nonce: current[2] },
      spender: cfg.deployment.dojang,
      sigDeadline: BigInt(now + Math.round(days * 86_400)),
    };
    return {
      permit: permitToJson(permit),
      typedData: permitTypedData(permit, cfg.network.chainId, cfg.network.permit2),
      /**
       * The standard approval that lets Permit2 work for this wallet: unlimited, as Permit2 is the
       * layer that enforces amounts. Asked for only when what is approved does not cover this allowance.
       */
      approveTx:
        approved >= amount
          ? null
          : { to: token.address, data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [cfg.network.permit2, 2n ** 256n - 1n] }) },
    };
  }

  private knownToken(symbol: unknown) {
    try {
      return tokenBySymbol(this.d.cfg.network, String(symbol ?? ''));
    } catch {
      throw new HttpError(422, 'That token is not traded here.');
    }
  }

  /**
   * What the wallet must send to end Dojang's allowance for a token for good. Permit2's `lockdown`
   * zeroes the amount on chain. It does not cancel an allowance that was signed and not yet used:
   * that signature could put an allowance back, so its number is invalidated first.
   */
  async allowanceEndDraft(body: { owner?: string; token?: string; all?: boolean }) {
    const { cfg, clients, store } = this.d;
    const owner = ownerParam(body.owner);
    const token = this.knownToken(body.token);
    const pair = [token.address, cfg.deployment.dojang] as const;
    const [amount, expiration, nonce] = await clients.pub.readContract({ address: cfg.network.permit2, abi: permit2Abi, functionName: 'allowance', args: [owner, ...pair] });
    const now = this.d.clock.now();
    const signed = store.permit(owner, token.address);
    const outstanding = !!signed && signed.permit.details.nonce === nonce && Number(signed.permit.sigDeadline) > now;
    const standing = amount > 0n && expiration > now;
    // Whether a signed, unused allowance exists is not something this server can know: one may have
    // been signed elsewhere, or handed to a server that has since lost it. So ending an allowance
    // always voids the current signature number too, and `all` asks for that even when nothing is known.
    const txs: { kind: 'void' | 'end'; what: string; to: Address; data: Hex }[] = [];
    if (outstanding || standing || body.all === true) {
      // Allowance signatures are numbered, and only the next number in line can be used. Voiding it
      // makes the one after it usable, if someone signed that far ahead. Asked to void whatever may
      // exist, a thousand numbers are skipped at once; it costs the same.
      const skip = body.all === true ? 1000 : 1;
      txs.push({
        kind: 'void',
        what: outstanding
          ? `Void the ${token.symbol} allowance you signed that is not on chain yet`
          : `Void any ${token.symbol} allowance you may have signed that is not on chain yet`,
        to: cfg.network.permit2,
        data: encodeFunctionData({ abi: permit2Abi, functionName: 'invalidateNonces', args: [...pair, nonce + skip] }),
      });
    }
    if (standing) {
      txs.push({
        kind: 'end',
        what: `End the ${token.symbol} allowance that is on chain`,
        to: cfg.network.permit2,
        data: encodeFunctionData({ abi: permit2Abi, functionName: 'lockdown', args: [[{ token: pair[0], spender: pair[1] }]] }),
      });
    }
    return { txs };
  }

  async allowanceSubmit(body: { owner?: string; permit?: PermitJson; signature?: string }) {
    const { cfg, store } = this.d;
    const owner = ownerParam(body.owner);
    if (!body.permit || !isHex(body.signature)) throw new HttpError(400, 'permit and signature are required.');
    let permit: PermitSingle;
    try {
      permit = permitFromJson(body.permit);
    } catch {
      throw new HttpError(400, 'The allowance is malformed.');
    }
    const now = this.d.clock.now();
    if (permit.spender.toLowerCase() !== cfg.deployment.dojang.toLowerCase()) throw new HttpError(422, 'This allowance is not for Dojang.');
    if (!cfg.network.tokens.some((t) => t.address.toLowerCase() === permit.details.token.toLowerCase())) throw new HttpError(422, 'That token is not traded here.');
    if (permit.details.amount <= 0n || permit.details.amount >= MAX_UINT160) throw new HttpError(422, 'An allowance must be a finite amount.');
    if (permit.details.expiration <= now || permit.sigDeadline <= BigInt(now)) throw new HttpError(422, 'This allowance has already expired.');
    // Only the allowance Permit2 would accept next is kept, so an old signature cannot push a newer one aside.
    const current = await this.d.clients.pub.readContract({ address: cfg.network.permit2, abi: permit2Abi, functionName: 'allowance', args: [owner, permit.details.token, cfg.deployment.dojang] });
    if (permit.details.nonce !== current[2]) throw new HttpError(422, 'This allowance was signed for an earlier state of the wallet. Draft it again.');
    const valid = await verifyPermit(this.d.clients.pub, owner, permit, body.signature as Hex, cfg.network.chainId, cfg.network.permit2);
    if (!valid) throw new HttpError(422, 'The signature does not match the allowance and its owner.');
    // An allowance signed earlier for the same number stays usable by whoever holds it until that number
    // is used. Marking the new one makes the agent put it on chain at once, which voids the old one.
    const earlier = store.permit(owner, permit.details.token);
    const supersedes = !!earlier && earlier.permit.details.nonce === permit.details.nonce && earlier.signature.toLowerCase() !== (body.signature as string).toLowerCase();
    store.setPermit({ owner, permit: permitToJson(permit), signature: body.signature as Hex, createdAt: Date.now(), ...(supersedes || earlier?.supersedes ? { supersedes: true } : {}) });
    return { ok: true, replacesUnused: supersedes };
  }
}

function mandateTypedDataForVerify(m: Mandate, chainId: number, dojang: Address) {
  const td = mandateTypedData(m, chainId, dojang);
  return { domain: td.domain, types: { Mandate: td.types.Mandate }, primaryType: 'Mandate' as const, message: m };
}
