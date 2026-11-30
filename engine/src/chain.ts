// viem clients for the configured network.
import { createPublicClient, createWalletClient, defineChain, http } from 'viem';
import type { Account, Chain, PublicClient, Transport, WalletClient } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import type { Config } from './config.ts';

export type Clients = {
  chain: Chain;
  pub: PublicClient<Transport, Chain>;
  /** Present only when an agent key is configured. */
  wallet: WalletClient<Transport, Chain, Account> | null;
  agent: Account | null;
};

export function makeClients(cfg: Config): Clients {
  const n = cfg.network;
  const chain = defineChain({
    id: n.chainId,
    name: n.label,
    nativeCurrency: { name: 'HSK', symbol: 'HSK', decimals: 18 },
    rpcUrls: { default: { http: [n.rpcUrl] } },
    blockExplorers: n.explorer ? { default: { name: 'Blockscout', url: n.explorer } } : undefined,
    contracts: { multicall3: { address: n.multicall3 } },
  });
  // The public RPC rejects bursts, so reads made in the same tick are folded into one multicall and
  // failed requests are retried with a growing delay.
  const transport = http(n.rpcUrl, { retryCount: 5, retryDelay: 500, timeout: 20_000 });
  const pub = createPublicClient({ chain, transport, batch: { multicall: { wait: 20 } }, pollingInterval: 2_000 });
  const agent = cfg.agentKey ? privateKeyToAccount(cfg.agentKey) : null;
  const wallet = agent ? createWalletClient({ account: agent, chain, transport }) : null;
  return { chain, pub, wallet, agent };
}
