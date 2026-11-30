// The Mandate as the contract defines it, how it is signed (EIP-712), and how it travels as JSON.
import { hashTypedData, keccak256, toBytes, verifyTypedData } from 'viem';
import type { Address, Hex } from 'viem';

export type Mandate = {
  owner: Address;
  agent: Address;
  sellToken: Address;
  buyToken: Address;
  poolFee: number;
  maxSell: bigint;
  maxSellPerFill: bigint;
  minSellPerFill: bigint;
  minInterval: number;
  validAfter: bigint;
  validUntil: bigint;
  startRateE18: bigint;
  endRateE18: bigint;
  twapWindow: number;
  maxTwapSlipTicks: number;
  triggerKind: number;
  triggerTick: number;
  maxFeeBps: number;
  series: bigint;
  version: bigint;
  intentHash: Hex;
};

export const TRIGGER_NONE = 0;
export const TRIGGER_AT_OR_BELOW = 1;
export const TRIGGER_AT_OR_ABOVE = 2;
export const ZERO_ADDRESS: Address = '0x0000000000000000000000000000000000000000';
export const MAX_FEE_BPS = 100;
export const MAX_UNFLOORED_SLIP_TICKS = 1000;
/** The shortest window the contract accepts for its time-weighted price. */
export const MIN_TWAP_WINDOW = 300;

// Field order and types must match `Dojang.Mandate` exactly; engine/test checks this against the contract.
export const MANDATE_TYPES = {
  Mandate: [
    { name: 'owner', type: 'address' },
    { name: 'agent', type: 'address' },
    { name: 'sellToken', type: 'address' },
    { name: 'buyToken', type: 'address' },
    { name: 'poolFee', type: 'uint24' },
    { name: 'maxSell', type: 'uint256' },
    { name: 'maxSellPerFill', type: 'uint256' },
    { name: 'minSellPerFill', type: 'uint256' },
    { name: 'minInterval', type: 'uint32' },
    { name: 'validAfter', type: 'uint64' },
    { name: 'validUntil', type: 'uint64' },
    { name: 'startRateE18', type: 'uint256' },
    { name: 'endRateE18', type: 'uint256' },
    { name: 'twapWindow', type: 'uint32' },
    { name: 'maxTwapSlipTicks', type: 'uint24' },
    { name: 'triggerKind', type: 'uint8' },
    { name: 'triggerTick', type: 'int24' },
    { name: 'maxFeeBps', type: 'uint16' },
    { name: 'series', type: 'uint256' },
    { name: 'version', type: 'uint256' },
    { name: 'intentHash', type: 'bytes32' },
  ],
} as const;

const BIG_FIELDS = ['maxSell', 'maxSellPerFill', 'minSellPerFill', 'validAfter', 'validUntil', 'startRateE18', 'endRateE18', 'series', 'version'] as const;

export type MandateJson = { [K in keyof Mandate]: Mandate[K] extends bigint ? string : Mandate[K] };

export function mandateToJson(m: Mandate): MandateJson {
  const out: Record<string, unknown> = { ...m };
  for (const k of BIG_FIELDS) out[k] = m[k].toString();
  return out as MandateJson;
}

export function mandateFromJson(j: MandateJson): Mandate {
  const out: Record<string, unknown> = { ...j };
  for (const k of BIG_FIELDS) out[k] = BigInt(j[k]);
  for (const k of ['poolFee', 'minInterval', 'twapWindow', 'maxTwapSlipTicks', 'triggerKind', 'triggerTick', 'maxFeeBps'] as const) {
    out[k] = Number(j[k]);
  }
  return out as Mandate;
}

export function domain(chainId: number, dojang: Address) {
  return { name: 'Dojang', version: '1', chainId, verifyingContract: dojang } as const;
}

export function hashMandate(m: Mandate, chainId: number, dojang: Address): Hex {
  return hashTypedData({ domain: domain(chainId, dojang), types: MANDATE_TYPES, primaryType: 'Mandate', message: m });
}

export function verifyMandate(m: Mandate, signature: Hex, chainId: number, dojang: Address): Promise<boolean> {
  return verifyTypedData({
    address: m.owner,
    domain: domain(chainId, dojang),
    types: MANDATE_TYPES,
    primaryType: 'Mandate',
    message: m,
    signature,
  });
}

/** The exact JSON a wallet expects for `eth_signTypedData_v4`. */
export function mandateTypedData(m: Mandate, chainId: number, dojang: Address) {
  return {
    domain: domain(chainId, dojang),
    types: {
      EIP712Domain: [
        { name: 'name', type: 'string' },
        { name: 'version', type: 'string' },
        { name: 'chainId', type: 'uint256' },
        { name: 'verifyingContract', type: 'address' },
      ],
      ...MANDATE_TYPES,
    },
    primaryType: 'Mandate' as const,
    message: mandateToJson(m),
  };
}

// ------------------------------------------------------------------ Permit2 allowance

export type PermitSingle = {
  details: { token: Address; amount: bigint; expiration: number; nonce: number };
  spender: Address;
  sigDeadline: bigint;
};

export const PERMIT_TYPES = {
  PermitSingle: [
    { name: 'details', type: 'PermitDetails' },
    { name: 'spender', type: 'address' },
    { name: 'sigDeadline', type: 'uint256' },
  ],
  PermitDetails: [
    { name: 'token', type: 'address' },
    { name: 'amount', type: 'uint160' },
    { name: 'expiration', type: 'uint48' },
    { name: 'nonce', type: 'uint48' },
  ],
} as const;

export function permitDomain(chainId: number, permit2: Address) {
  return { name: 'Permit2', chainId, verifyingContract: permit2 } as const;
}

export type PermitJson = {
  details: { token: Address; amount: string; expiration: number; nonce: number };
  spender: Address;
  sigDeadline: string;
};

export function permitToJson(p: PermitSingle): PermitJson {
  return { details: { ...p.details, amount: p.details.amount.toString() }, spender: p.spender, sigDeadline: p.sigDeadline.toString() };
}

export function permitFromJson(j: PermitJson): PermitSingle {
  return {
    details: { token: j.details.token, amount: BigInt(j.details.amount), expiration: Number(j.details.expiration), nonce: Number(j.details.nonce) },
    spender: j.spender,
    sigDeadline: BigInt(j.sigDeadline),
  };
}

export function permitTypedData(p: PermitSingle, chainId: number, permit2: Address) {
  return {
    domain: permitDomain(chainId, permit2),
    types: {
      EIP712Domain: [
        { name: 'name', type: 'string' },
        { name: 'chainId', type: 'uint256' },
        { name: 'verifyingContract', type: 'address' },
      ],
      ...PERMIT_TYPES,
    },
    primaryType: 'PermitSingle' as const,
    message: permitToJson(p),
  };
}

/** Checks an allowance signature through the chain client, so contract wallets (ERC-1271) are accepted too. */
export function verifyPermit(
  pub: { verifyTypedData: (args: any) => Promise<boolean> },
  owner: Address,
  p: PermitSingle,
  signature: Hex,
  chainId: number,
  permit2: Address,
): Promise<boolean> {
  return pub.verifyTypedData({
    address: owner,
    domain: permitDomain(chainId, permit2),
    types: PERMIT_TYPES,
    primaryType: 'PermitSingle',
    message: p,
    signature,
  });
}

// ------------------------------------------------------------------ intent

/** The instruction the agent is asked to follow. Its hash is part of what the owner signs. */
export type Intent = {
  kind: 'limit' | 'patient' | 'dca' | 'accumulate' | 'stop';
  /** The name the mandate is listed under. Part of the hash, so nobody can relabel a signed mandate. */
  title?: string;
  /** Plain-language statement of the instruction, shown to the owner before signing. */
  text: string;
  params: Record<string, string | number | boolean>;
};

/** JSON with keys in a fixed order, so the same intent always hashes to the same value. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export function intentHash(intent: Intent): Hex {
  return keccak256(toBytes(canonicalJson(intent)));
}
