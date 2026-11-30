// Networks, addresses and settings. Everything that differs between HSK mainnet, the testnet and a
// local fork of mainnet lives here.
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Address, Hex } from 'viem';

export const ROOT = fileURLToPath(new URL('../../', import.meta.url));

export type Token = {
  symbol: string;
  address: Address;
  decimals: number;
  /** Ticker on centralised exchanges, when the token tracks a traded asset. */
  ref?: 'BTC' | 'ETH' | 'HSK';
  /** The token prices are quoted in. */
  quote?: boolean;
  /** The wrapped form of the chain's gas token: HSK can be wrapped into it one for one. */
  wrapped?: boolean;
};

/** `sibling` names another fee tier of the same pair to compare this pool with, where there is no exchange price. */
export type PoolSpec = { base: string; quote: string; fee: number; sibling?: number };

export type Network = {
  key: 'mainnet' | 'testnet' | 'fork';
  label: string;
  chainId: number;
  rpcUrl: string;
  /** The public RPC a browser wallet is told about. Never the operator's own endpoint, which may carry a key. */
  walletRpcUrl: string;
  explorer: string | null;
  permit2: Address;
  factory: Address;
  multicall3: Address;
  tokens: Token[];
  pools: PoolSpec[];
  /**
   * What a fill is graded against. Exchange prices where the tokens are real; on the test network,
   * where they are not, the same pair's other pool; failing that, the pool's own average.
   */
  reference: 'exchange' | 'sibling' | 'twap';
};

const PERMIT2: Address = '0x000000000022D473030F116dDEE9F6B43aC78BA3';
const MULTICALL3: Address = '0xcA11bde05977b3631167028862bE2a173976CA11';

const MAINNET_TOKENS: Token[] = [
  { symbol: 'USDT', address: '0xF1B50eD67A9e2CC94Ad3c477779E2d4cBfFf9029', decimals: 6, quote: true },
  { symbol: 'WBTC', address: '0x6119CA49a79f5825C8B345F8d7aC36B272565b14', decimals: 8, ref: 'BTC' },
  { symbol: 'WETH', address: '0xefd4bC9afD210517803f293ABABd701CaeeCdfd0', decimals: 18, ref: 'ETH' },
  { symbol: 'WHSK', address: '0xB210D2120d57b758EE163cFfb43e73728c471Cf1', decimals: 18, ref: 'HSK', wrapped: true },
];
const MAINNET_POOLS: PoolSpec[] = [
  { base: 'WBTC', quote: 'USDT', fee: 3000 },
  { base: 'WETH', quote: 'USDT', fee: 3000 },
  { base: 'WHSK', quote: 'USDT', fee: 3000 },
];

const NETWORKS: Record<Network['key'], Network> = {
  mainnet: {
    key: 'mainnet',
    label: 'HSK Chain',
    chainId: 177,
    rpcUrl: 'https://mainnet.hsk.xyz',
    walletRpcUrl: 'https://mainnet.hsk.xyz',
    explorer: 'https://hsk.blockscout.com',
    permit2: PERMIT2,
    factory: '0x972cA9D1662F5e029cD18327D29026532E84c742',
    multicall3: MULTICALL3,
    tokens: MAINNET_TOKENS,
    pools: MAINNET_POOLS,
    reference: 'exchange',
  },
  testnet: {
    key: 'testnet',
    label: 'HSK Chain Testnet',
    chainId: 133,
    rpcUrl: 'https://testnet.hsk.xyz',
    walletRpcUrl: 'https://testnet.hsk.xyz',
    explorer: 'https://testnet-explorer.hskchain.net',
    permit2: PERMIT2,
    factory: '0x2dC2c21D1049F786C535bF9d45F999dB5474f3A0',
    multicall3: MULTICALL3,
    // Testnet tokens are play money and their price is arbitrary, so nothing is compared with
    // exchanges. The 0.30% pool is traded, because it has liquidity on both sides, and it is
    // compared with the 0.05% pool of the same pair. (That one has almost nothing on its bid side:
    // checked on 2026-11-30, selling 0.04 WHSK into it moved its price more than twentyfold.)
    tokens: [
      { symbol: 'USDT', address: '0x98B6173A8B7DFc52ce8bc88f1184a918A1CCaa4F', decimals: 18, quote: true },
      { symbol: 'WHSK', address: '0xCA8aAceEC5Db1e91B9Ed3a344bA026c4a2B3ebF6', decimals: 18, wrapped: true },
    ],
    pools: [{ base: 'WHSK', quote: 'USDT', fee: 3000, sibling: 500 }],
    reference: 'sibling',
  },
  // A fork gets a chain id of its own. With mainnet's id, a browser wallet connected to the real
  // HSK Chain would pass for the right network, and what it signed or sent would be real.
  fork: {
    key: 'fork',
    label: 'Mainnet fork (local)',
    chainId: 900_177,
    rpcUrl: 'http://127.0.0.1:8545',
    walletRpcUrl: 'http://127.0.0.1:8545',
    explorer: null,
    permit2: PERMIT2,
    factory: '0x972cA9D1662F5e029cD18327D29026532E84c742',
    multicall3: MULTICALL3,
    tokens: MAINNET_TOKENS,
    pools: MAINNET_POOLS,
    reference: 'exchange',
  },
};

export type Deployment = { dojang: Address; block: number };

export type Config = {
  network: Network;
  deployment: Deployment;
  /** Key of the agent that executes mandates. Without it the engine watches and drafts but never sends. */
  agentKey: Hex | null;
  /** Executor fee the agent charges, in basis points of what the owner buys. */
  agentFeeBps: number;
  port: number;
  dataDir: string;
  tickMs: number;
  /** The agent stops sending transactions once it has spent this much gas (in HSK) in a UTC day. */
  dailyGasBudget: number;
  /** model: Claude drafts from natural language. rules: the built-in parser, which needs no account. */
  chat: 'model' | 'rules';
  model: string;
  effort: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  /** Messages the model answers per UTC day, over all visitors. Past it the built-in rules answer. */
  chatDailyLimit: number;
};

function env(name: string): string | undefined {
  const v = process.env[name];
  return v === undefined || v === '' ? undefined : v;
}

/** A .env file is optional. It is read by Node itself, never printed, and never overrides what the shell already set. */
export function loadEnv(): void {
  if (existsSync(`${ROOT}.env`)) process.loadEnvFile(`${ROOT}.env`);
}

export function loadConfig(): Config {
  loadEnv();

  const key = (env('NETWORK') ?? 'fork') as Network['key'];
  let base = NETWORKS[key];
  if (!base) throw new Error(`NETWORK must be one of ${Object.keys(NETWORKS).join(', ')}`);
  // A local fork is of mainnet unless FORK_OF=testnet says otherwise.
  if (key === 'fork' && env('FORK_OF') === 'testnet') {
    base = { ...NETWORKS.testnet, key: 'fork', label: 'Testnet fork (local)', chainId: 900_133, rpcUrl: base.rpcUrl, walletRpcUrl: base.walletRpcUrl, explorer: null };
  }
  const network: Network = { ...base, rpcUrl: env('RPC_URL') ?? base.rpcUrl };

  const file = `${ROOT}deployments/${key}.json`;
  const fromFile: Partial<Deployment> = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  const dojang = (env('DOJANG_ADDRESS') ?? fromFile.dojang) as Address | undefined;
  if (!dojang) {
    throw new Error(`No Dojang deployment for "${key}". Deploy first (see README) or set DOJANG_ADDRESS.`);
  }

  const agentKey = env('AGENT_PRIVATE_KEY') as Hex | undefined;
  if (agentKey && !/^0x[0-9a-fA-F]{64}$/.test(agentKey)) throw new Error('AGENT_PRIVATE_KEY must be 0x + 64 hex digits');

  return {
    network,
    deployment: { dojang, block: Number(env('DOJANG_BLOCK') ?? fromFile.block ?? 0) },
    agentKey: agentKey ?? null,
    agentFeeBps: Number(env('AGENT_FEE_BPS') ?? 5),
    port: Number(env('PORT') ?? 8788),
    dataDir: env('DATA_DIR') ?? `${ROOT}data/${key}`,
    tickMs: Number(env('TICK_MS') ?? 12_000),
    dailyGasBudget: Number(env('DAILY_GAS_BUDGET_HSK') ?? 5),
    // The Anthropic SDK finds its own credentials (ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN, or an
    // `ant auth login` profile). DOJANG_CHAT=model turns the model on for the profile case.
    chat: (env('DOJANG_CHAT') ?? (env('ANTHROPIC_API_KEY') || env('ANTHROPIC_AUTH_TOKEN') ? 'model' : 'rules')) === 'model' ? 'model' : 'rules',
    model: env('DOJANG_MODEL') ?? 'claude-opus-5-5',
    effort: (env('DOJANG_EFFORT') ?? 'low') as Config['effort'],
    chatDailyLimit: Number(env('DOJANG_CHAT_DAILY_LIMIT') ?? 500),
  };
}

export function tokenBySymbol(network: Network, symbol: string): Token {
  const t = network.tokens.find((x) => x.symbol.toLowerCase() === symbol.toLowerCase());
  if (!t) throw new Error(`Unknown token ${symbol} on ${network.label}`);
  return t;
}

export function tokenByAddress(network: Network, address: string): Token | undefined {
  return network.tokens.find((x) => x.address.toLowerCase() === address.toLowerCase());
}

/** What the pool is compared with, as it reads after "better than": "the price on exchanges". */
export function referenceName(network: Network): string {
  if (network.reference === 'exchange') return 'the price on exchanges';
  if (network.reference === 'sibling') return `the price in ${referenceShort(network)}`;
  return "the pool's own 30-minute average";
}

/** The same, short: "exchanges", "the 0.30% pool". */
export function referenceShort(network: Network): string {
  if (network.reference === 'exchange') return 'exchanges';
  const sibling = network.pools.find((p) => p.sibling)?.sibling;
  if (network.reference === 'sibling' && sibling) return `the ${(sibling / 10_000).toFixed(2)}% pool`;
  return 'the pool average';
}

export function quoteToken(network: Network): Token {
  const t = network.tokens.find((x) => x.quote);
  if (!t) throw new Error('network has no quote token');
  return t;
}
