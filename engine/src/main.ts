// Starts the engine: market watcher, ledger, agent loop and the HTTP API with the web app.
import type { Address } from 'viem';
import { dojangAbi } from './abi/dojang.ts';
import { isThisBuild } from './abi/match.ts';
import { Api } from './api.ts';
import type { DevHandler } from './api.ts';
import { makeClients } from './chain.ts';
import type { Clients } from './chain.ts';
import { Clock } from './clock.ts';
import { loadConfig } from './config.ts';
import type { Config } from './config.ts';
import { Keeper } from './keeper.ts';
import { Ledger } from './ledger.ts';
import { Market } from './market.ts';
import { Store } from './store.ts';

export async function start(cfg: Config = loadConfig(), dev?: DevHandler) {
  const clients = makeClients(cfg);
  const chainId = await clients.pub.getChainId();
  if (chainId !== cfg.network.chainId) throw new Error(`The RPC at ${cfg.network.rpcUrl} is chain ${chainId}, expected ${cfg.network.chainId}.`);
  await checkDeployment(clients, cfg);

  const market = new Market(clients, cfg.network, cfg.deployment.dojang);
  await market.init();
  const store = new Store(cfg.dataDir, { chainId: cfg.network.chainId, dojang: cfg.deployment.dojang });
  const clock = new Clock();
  const ledger = new Ledger(cfg, clients, market, store, clock);
  const keeper = new Keeper(cfg, clients, market, store, ledger, clock);
  const deps = { cfg, clients, market, store, ledger, keeper, clock };
  const api = new Api(deps);
  if (dev) api.onDev(dev);

  const { makeChat } = await import('./chat.ts');
  api.onChat(makeChat(deps, api));

  await keeper.tick();
  setInterval(() => void keeper.tick(), cfg.tickMs);
  await api.listen();

  console.log(`Dojang engine on ${cfg.network.label} (chain ${cfg.network.chainId})`);
  console.log(`  contract  ${cfg.deployment.dojang}`);
  console.log(`  agent     ${clients.agent ? clients.agent.address : 'none (watching only: set AGENT_PRIVATE_KEY to execute)'}`);
  console.log(`  chat      ${cfg.chat === 'model' ? `model ${cfg.model}` : 'built-in rules (set ANTHROPIC_API_KEY for the model)'}`);
  console.log(`  open      http://localhost:${cfg.port}`);
  process.on('SIGINT', () => {
    store.flush();
    process.exit(0);
  });
  process.on('SIGTERM', () => {
    store.flush();
    process.exit(0);
  });
  return { ...deps, api };
}

/**
 * The configured address is what owners are asked to name as the spender of their Permit2 allowance.
 * If it were anything but the Dojang contract, that allowance would be for someone else. So before
 * anything is served, the address is checked: the code there must be, byte for byte, what this
 * repository compiles to, and it must answer as Dojang on this chain, wired to this Permit2 and this
 * factory. A deployment that failed to reach the chain, a mistyped address, or a contract that only
 * calls itself Dojang stops the engine here.
 */
async function checkDeployment(clients: Clients, cfg: Config): Promise<void> {
  const address = cfg.deployment.dojang;
  const where = `${address} on ${cfg.network.label}`;
  const code = await clients.pub.getCode({ address });
  if (!code || code === '0x') {
    throw new Error(`There is no contract at ${where}. Check DOJANG_ADDRESS or deployments/${cfg.network.key}.json: the deployment may not have reached the chain.`);
  }
  if (!isThisBuild(code)) {
    throw new Error(`The code at ${where} is not the Dojang contract this engine was built with. If the contract was changed and deployed again, run "npm run abi" and restart; otherwise check DOJANG_ADDRESS.`);
  }
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  try {
    const read = <T extends 'PERMIT2' | 'FACTORY'>(functionName: T) => clients.pub.readContract({ address, abi: dojangAbi, functionName }) as Promise<Address>;
    const [permit2, factory, domain] = await Promise.all([read('PERMIT2'), read('FACTORY'), clients.pub.readContract({ address, abi: dojangAbi, functionName: 'eip712Domain' })]);
    const [, name, version, domainChain, verifying] = domain;
    if (name !== 'Dojang' || version !== '1' || Number(domainChain) !== cfg.network.chainId || !same(verifying, address)) throw new Error('it does not sign as Dojang on this chain');
    if (!same(permit2, cfg.network.permit2)) throw new Error(`it uses ${permit2} as Permit2, not ${cfg.network.permit2}`);
    if (!same(factory, cfg.network.factory)) throw new Error(`it uses the pool factory ${factory}, not ${cfg.network.factory}`);
  } catch (e) {
    throw new Error(`The contract at ${where} is not the Dojang this engine expects: ${e instanceof Error ? e.message.split('\n')[0] : String(e)}. Check DOJANG_ADDRESS.`);
  }
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop() as string)) {
  start().catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
