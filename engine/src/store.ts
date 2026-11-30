// What the engine remembers between restarts: signed mandates, signed allowances, fills it has seen,
// and its own decision log. One JSON file, rewritten atomically. The chain stays the source of truth
// for anything that matters (what was sold, what is still allowed).
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import type { Address, Hex } from 'viem';
import type { Intent, MandateJson, PermitJson } from './mandate.ts';

export type Status = 'active' | 'done' | 'expired' | 'replaced' | 'cancelled';

export type NextStep = {
  at: number;
  /** fill: about to execute. wait: terms not met yet. blocked: needs the owner to do something. */
  state: 'fill' | 'wait' | 'blocked';
  why: string;
  edgeBps?: number | null;
};

export type MandateRecord = {
  digest: Hex;
  mandate: MandateJson;
  signature: Hex;
  intent: Intent;
  title: string;
  createdAt: number;
  status: Status;
  /** Series spend and last execution time as last read from the contract. */
  spent: string;
  lastFill: number;
  next: NextStep | null;
  /** When the current slice of a paced mandate became executable; used for the agent's patience. */
  dueSince?: number;
};

export type PermitRecord = {
  owner: Address;
  permit: PermitJson;
  signature: Hex;
  createdAt: number;
  /** Set when it replaced an earlier signature that was never used: the agent then puts it on chain at once. */
  supersedes?: boolean;
};

export type FillRecord = {
  tx: Hex;
  logIndex: number;
  block: number;
  time: number;
  digest: Hex;
  owner: Address;
  executor: Address;
  sellToken: Address;
  buyToken: Address;
  sold: string;
  ownerOut: string;
  fee: string;
  minOut: string;
  twapTick: number;
  tickAfter: number;
  /** Asset traded, direction and price paid or received, all fees included. */
  asset: string | null;
  side: 'buy' | 'sell' | null;
  price: number | null;
  /** Reference price when the engine saw the fill, and how the fill compares, in basis points (positive is better). */
  refPrice: number | null;
  edgeBps: number | null;
  gasHsk: number | null;
};

/** A transaction the agent has sent and not yet seen confirmed. Nothing else is sent while one is out. */
export type PendingTx = {
  tx: Hex;
  sentAt: number;
  what: string;
  digest?: Hex;
  /** Set when the agent pays for this one on an owner's behalf, so its gas is counted as such however its receipt is found. */
  sponsoredFor?: Address;
};

export type LogEntry = { t: number; level: 'info' | 'warn' | 'error'; text: string; digest?: Hex; tx?: Hex };

type State = {
  mandates: MandateRecord[];
  permits: PermitRecord[];
  fills: FillRecord[];
  log: LogEntry[];
  cursor: number;
  gas: { day: string; spentHsk: number };
  pending: PendingTx | null;
  /** Transactions the agent paid for on an owner's behalf today (putting a version or an allowance in force), and their gas. */
  sponsored: { day: string; byOwner: Record<string, number>; gasHsk?: number };
  /** Messages the language model has answered today. Kept here so a restart does not hand out a fresh allowance. */
  chat?: { day: string; answered: number };
};

const EMPTY: State = {
  mandates: [],
  permits: [],
  fills: [],
  log: [],
  cursor: 0,
  gas: { day: '', spentHsk: 0 },
  pending: null,
  sponsored: { day: '', byOwner: {} },
};

export class Store {
  private readonly file: string;
  private state: State;
  private dirty = false;

  /**
   * The state belongs to one deployment of the contract on one chain, and the file is named after
   * it. A redeployment therefore starts empty: mandates signed for the old contract are not valid
   * for the new one, and its fills are not this one's history.
   */
  constructor(dir: string, deployment: { chainId: number; dojang: string }) {
    mkdirSync(dir, { recursive: true });
    this.file = `${dir}/state-${deployment.chainId}-${deployment.dojang.toLowerCase()}.json`;
    // A file from before states were named after their deployment does not say whose it is, so it is
    // not read. Saying so beats silently starting without the mandates it may hold.
    if (!existsSync(this.file) && existsSync(`${dir}/state.json`)) {
      console.warn(`[store] ${dir}/state.json was written by an earlier version and is not read. If it belongs to this deployment, rename it to ${this.file.slice(dir.length + 1)}.`);
    }
    this.state = existsSync(this.file) ? { ...structuredClone(EMPTY), ...JSON.parse(readFileSync(this.file, 'utf8')) } : structuredClone(EMPTY);
    setInterval(() => this.flush(), 1500).unref();
  }

  private touch(): void {
    this.dirty = true;
  }

  flush(): void {
    if (!this.dirty) return;
    this.dirty = false;
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.state));
    renameSync(tmp, this.file);
  }

  // ---- mandates
  get mandates(): readonly MandateRecord[] {
    return this.state.mandates;
  }

  mandate(digest: string): MandateRecord | undefined {
    return this.state.mandates.find((m) => m.digest.toLowerCase() === digest.toLowerCase());
  }

  addMandate(record: MandateRecord): void {
    if (this.mandate(record.digest)) return;
    this.state.mandates.push(record);
    // History is kept, but not without end: past a few thousand records the oldest finished ones go.
    if (this.state.mandates.length > 5000) {
      let drop = this.state.mandates.length - 4000;
      this.state.mandates = this.state.mandates.filter((m) => m.status === 'active' || drop-- <= 0);
    }
    this.touch();
  }

  updateMandate(digest: string, patch: Partial<MandateRecord>): void {
    const m = this.mandate(digest);
    if (!m) return;
    Object.assign(m, patch);
    this.touch();
  }

  // ---- the one transaction that may be outstanding
  get pending(): PendingTx | null {
    return this.state.pending;
  }

  setPending(pending: PendingTx | null): void {
    this.state.pending = pending;
    this.touch();
    this.flush(); // must survive a crash right after sending
  }

  // ---- what the agent pays for on an owner's behalf
  sponsoredToday(owner: string): number {
    const day = new Date().toISOString().slice(0, 10);
    if (this.state.sponsored.day !== day) this.state.sponsored = { day, byOwner: {} };
    return this.state.sponsored.byOwner[owner.toLowerCase()] ?? 0;
  }

  /** Gas, in HSK, spent today on transactions the agent paid for on owners' behalf. */
  sponsoredGasToday(): number {
    this.sponsoredToday('');
    return this.state.sponsored.gasHsk ?? 0;
  }

  addSponsored(owner: string, gasHsk: number): void {
    const n = this.sponsoredToday(owner);
    this.state.sponsored.byOwner[owner.toLowerCase()] = n + 1;
    this.state.sponsored.gasHsk = (this.state.sponsored.gasHsk ?? 0) + gasHsk;
    this.touch();
  }

  // ---- permits (the latest signed allowance per owner and token)
  get permits(): readonly PermitRecord[] {
    return this.state.permits;
  }

  permit(owner: string, token: string): PermitRecord | undefined {
    return this.state.permits.find(
      (p) => p.owner.toLowerCase() === owner.toLowerCase() && p.permit.details.token.toLowerCase() === token.toLowerCase(),
    );
  }

  /**
   * Forget a signed allowance that can no longer be used: this one, by its signature. The owner may
   * have signed a new one for the same token in the meantime, and that one must stay.
   */
  dropPermit(owner: string, token: string, signature: string): void {
    const before = this.state.permits.length;
    this.state.permits = this.state.permits.filter(
      (p) => !(p.owner.toLowerCase() === owner.toLowerCase() && p.permit.details.token.toLowerCase() === token.toLowerCase() && p.signature.toLowerCase() === signature.toLowerCase()),
    );
    if (this.state.permits.length !== before) this.touch();
  }

  setPermit(record: PermitRecord): void {
    this.state.permits = this.state.permits.filter(
      (p) => !(p.owner.toLowerCase() === record.owner.toLowerCase() && p.permit.details.token.toLowerCase() === record.permit.details.token.toLowerCase()),
    );
    this.state.permits.push(record);
    this.touch();
  }

  // ---- fills
  get fills(): readonly FillRecord[] {
    return this.state.fills;
  }

  /** Adds a fill, or completes one that was first seen without a reference price. Returns true if it was new. */
  addFill(fill: FillRecord): boolean {
    const known = this.state.fills.find((f) => f.tx === fill.tx && f.logIndex === fill.logIndex);
    if (known) {
      if (known.refPrice === null && fill.refPrice !== null) Object.assign(known, { refPrice: fill.refPrice, edgeBps: fill.edgeBps });
      if (known.gasHsk === null && fill.gasHsk !== null) known.gasHsk = fill.gasHsk;
      this.touch();
      return false;
    }
    this.state.fills.push(fill);
    this.state.fills.sort((a, b) => a.block - b.block || a.logIndex - b.logIndex);
    this.touch();
    return true;
  }

  // ---- indexer cursor
  get cursor(): number {
    return this.state.cursor;
  }

  set cursor(block: number) {
    this.state.cursor = block;
    this.touch();
  }

  // ---- the model's daily allowance
  chatAnsweredToday(): number {
    const day = new Date().toISOString().slice(0, 10);
    if (this.state.chat?.day !== day) this.state.chat = { day, answered: 0 };
    return this.state.chat.answered;
  }

  addChatAnswered(): void {
    this.chatAnsweredToday();
    (this.state.chat as { answered: number }).answered++;
    this.touch();
  }

  // ---- gas budget
  gasSpentToday(): number {
    const day = new Date().toISOString().slice(0, 10);
    if (this.state.gas.day !== day) this.state.gas = { day, spentHsk: 0 };
    return this.state.gas.spentHsk;
  }

  addGas(hsk: number): void {
    this.gasSpentToday();
    this.state.gas.spentHsk += hsk;
    this.touch();
  }

  // ---- decision log
  get log(): readonly LogEntry[] {
    return this.state.log;
  }

  note(level: LogEntry['level'], text: string, extra: { digest?: Hex; tx?: Hex } = {}): void {
    const last = this.state.log[this.state.log.length - 1];
    // The same remark about the same mandate is kept once, with the latest time.
    if (last && last.text === text && last.digest === extra.digest && !extra.tx) {
      last.t = Date.now();
    } else {
      this.state.log.push({ t: Date.now(), level, text, ...extra });
      if (this.state.log.length > 400) this.state.log.splice(0, this.state.log.length - 400);
    }
    this.touch();
    if (level !== 'info' || extra.tx) console.log(`[${level}] ${text}${extra.tx ? ` ${extra.tx}` : ''}`);
  }
}
