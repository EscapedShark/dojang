// A complete Dojang running against real HSK Chain state, on this machine, with nothing at stake.
//
//   npm run fork
//
// It starts anvil as a fork of HSK mainnet (the real Permit2, the real HSKSwap pools, live prices at
// the moment of the fork), deploys the Dojang contract there, gives a demo wallet some tokens, and
// starts the engine with a demo agent. Every key used here comes from anvil's public test mnemonic.
// None of it touches the real chain.
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createPublicClient,
  createTestClient,
  createWalletClient,
  encodeAbiParameters,
  http,
  keccak256,
  parseUnits,
  toHex,
} from 'viem';
import type { Address, Hex } from 'viem';
import { mnemonicToAccount } from 'viem/accounts';
import { dojangAbi, dojangBytecode } from '../src/abi/dojang.ts';
import { erc20Abi } from '../src/abi/external.ts';
import type { DevHandler } from '../src/api.ts';
import { ROOT, loadConfig, loadEnv, tokenBySymbol } from '../src/config.ts';
import { start } from '../src/main.ts';

// The settings below are read once, here. A .env file must be loaded first, or a FORK_OF written in
// it would be seen by the engine and not by this script, and the two would fork different chains.
loadEnv();
// FORK_OF=testnet forks the HSK test network instead, to rehearse a testnet deployment.
const OF_TESTNET = process.env.FORK_OF === 'testnet';
const UPSTREAM = process.env.FORK_URL ?? (OF_TESTNET ? 'https://testnet.hsk.xyz' : 'https://mainnet.hsk.xyz');
const PORT = Number(process.env.ANVIL_PORT ?? 8545);
const RPC = `http://127.0.0.1:${PORT}`;
const TEST_MNEMONIC = 'test test test test test test test test test test test junk';
// HSKSwap SwapRouter02, used only by the stand-in trader below.
const ROUTER: Address = OF_TESTNET ? '0xa6914E66690c6794244B5f66a09eAEbf66254237' : '0x2c16f75b95Cf1390c328aB70e2CEE7f4b80bD8F3';
const DEMO_BALANCES: Record<string, string> = { USDT: '2000', WBTC: '0.02', WETH: '0.5', WHSK: OF_TESTNET ? '50' : '10000' };

const account = (i: number) => mnemonicToAccount(TEST_MNEMONIC, { addressIndex: i });
const owner = account(0); // the demo wallet the web page signs with
const agent = account(1); // the agent's executor key
const deployer = account(2);
const trader = account(3); // someone else in the market, used to move the pool price on request

const routerAbi = [
  {
    type: 'function', name: 'exactInputSingle', stateMutability: 'payable',
    inputs: [{
      name: 'params', type: 'tuple',
      components: [
        { name: 'tokenIn', type: 'address' }, { name: 'tokenOut', type: 'address' }, { name: 'fee', type: 'uint24' },
        { name: 'recipient', type: 'address' }, { name: 'amountIn', type: 'uint256' },
        { name: 'amountOutMinimum', type: 'uint256' }, { name: 'sqrtPriceLimitX96', type: 'uint160' },
      ],
    }],
    outputs: [{ name: 'amountOut', type: 'uint256' }],
  },
] as const;

async function rpc(method: string, params: unknown[] = []): Promise<any> {
  const res = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const body = (await res.json()) as { result?: unknown; error?: { message: string } };
  if (body.error) throw new Error(body.error.message);
  return body.result;
}

async function waitForRpc(): Promise<void> {
  for (let i = 0; i < 120; i++) {
    try {
      await rpc('eth_chainId');
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  throw new Error('anvil did not start. Is Foundry installed (https://getfoundry.sh)?');
}

async function main() {
  process.env.NETWORK = 'fork';
  process.env.RPC_URL = RPC;
  process.env.DOJANG_ADDRESS = '0x0000000000000000000000000000000000000001'; // placeholder until deployed
  // Every fork starts empty, in a folder of its own. Nothing that already exists is touched,
  // whatever DATA_DIR may be set to for a real network.
  process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'dojang-fork-'));
  const network = loadConfig().network;

  const anvil = spawn(
    'anvil',
    ['--fork-url', UPSTREAM, '--chain-id', String(network.chainId), '--port', String(PORT), '--host', '127.0.0.1', '--block-time', '2', '--retries', '8', '--fork-retry-backoff', '800', '--silent'],
    { stdio: ['ignore', 'inherit', 'inherit'] },
  );
  const stop = () => anvil.kill('SIGTERM');
  process.on('exit', stop);
  anvil.on('exit', (code) => {
    if (code !== null && code !== 0) {
      console.error(`anvil exited with code ${code}. Is port ${PORT} already in use?`);
      process.exit(1);
    }
  });
  await waitForRpc();

  const chain = { id: network.chainId, name: network.label, nativeCurrency: { name: 'HSK', symbol: 'HSK', decimals: 18 }, rpcUrls: { default: { http: [RPC] } } } as const;
  const pub = createPublicClient({ chain, transport: http(RPC) });
  const test = createTestClient({ chain, transport: http(RPC), mode: 'anvil' });
  const wallet = (a: ReturnType<typeof account>) => createWalletClient({ account: a, chain, transport: http(RPC) });

  // ---- deploy
  const hash = await wallet(deployer).deployContract({ abi: dojangAbi, bytecode: dojangBytecode, args: [network.permit2, network.factory] });
  const receipt = await pub.waitForTransactionReceipt({ hash });
  const dojang = receipt.contractAddress as Address;
  mkdirSync(`${ROOT}deployments`, { recursive: true });
  writeFileSync(`${ROOT}deployments/fork.json`, `${JSON.stringify({ dojang, block: Number(receipt.blockNumber) }, null, 2)}\n`);

  // ---- balances for the demo wallet and for the other trader
  const give = async (who: Address, symbol: string, amount: string) => {
    const token = tokenBySymbol(network, symbol);
    await setBalance(token.address, who, parseUnits(amount, token.decimals));
  };
  const setBalance = async (token: Address, who: Address, amount: bigint) => {
    // Find the storage slot of balanceOf[who] by trying the usual layouts, then write it.
    const bases = [...Array.from({ length: 12 }, (_, i) => BigInt(i)), 0x52c63247e1f47db19d5ce0460030c497f067ca4cebf71ba98eeadabe20bace00n];
    for (const base of bases) {
      const slot = keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [who, base]));
      const before = await pub.getStorageAt({ address: token, slot });
      await test.setStorageAt({ address: token, index: slot, value: toHex(amount, { size: 32 }) });
      if ((await pub.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [who] })) === amount) return;
      await test.setStorageAt({ address: token, index: slot, value: before ?? toHex(0n, { size: 32 }) });
    }
    throw new Error(`could not set a balance of ${token}`);
  };
  for (const t of network.tokens) await give(owner.address, t.symbol, DEMO_BALANCES[t.symbol] ?? '100');
  for (const t of network.tokens) {
    await setBalance(t.address, trader.address, parseUnits('1000000', t.decimals));
    await wallet(trader).writeContract({ address: t.address, abi: erc20Abi, functionName: 'approve', args: [ROUTER, 2n ** 256n - 1n] });
  }

  // ---- controls that exist only here
  const dev: DevHandler = async (action, body) => {
    if (action === 'rpc') {
      // The demo wallet: anvil holds the test key and signs what the page asks, as a browser wallet would.
      const { method, params = [] } = body as { method: string; params?: any[] };
      const mine = (a: unknown) => typeof a === 'string' && a.toLowerCase() === owner.address.toLowerCase();
      switch (method) {
        case 'eth_accounts':
        case 'eth_requestAccounts':
          return { result: [owner.address] };
        case 'eth_chainId':
          return { result: toHex(network.chainId) };
        case 'wallet_switchEthereumChain':
          return { result: null };
        case 'eth_signTypedData_v4':
          if (!mine(params[0])) throw new Error('The demo wallet only signs for its own address.');
          return { result: await rpc(method, params) };
        case 'eth_sendTransaction': {
          if (!mine(params[0]?.from)) throw new Error('The demo wallet only sends from its own address.');
          const tx = (await rpc(method, params)) as Hex;
          await pub.waitForTransactionReceipt({ hash: tx });
          return { result: tx };
        }
        default:
          throw new Error(`The demo wallet does not support ${method}.`);
      }
    }
    if (action === 'move') {
      // Another market participant trades in the pool, as happens on the real chain all day.
      const { asset, direction, usd } = body as { asset: string; direction: 'up' | 'down'; usd: number };
      const base = tokenBySymbol(network, asset);
      const quote = network.tokens.find((t) => t.quote);
      const pool = network.pools.find((p) => p.base === base.symbol);
      if (!quote || !pool || !(usd > 0) || usd > 50_000) throw new Error('Give an asset and an amount in USDT up to 50,000.');
      const price = (await engine).market.pool(base.symbol)?.price ?? 0;
      const up = direction === 'up';
      const amountIn = up ? parseUnits(usd.toFixed(quote.decimals), quote.decimals) : parseUnits((usd / price).toFixed(base.decimals), base.decimals);
      const tx = await wallet(trader).writeContract({
        address: ROUTER,
        abi: routerAbi,
        functionName: 'exactInputSingle',
        args: [{ tokenIn: up ? quote.address : base.address, tokenOut: up ? base.address : quote.address, fee: pool.fee, recipient: trader.address, amountIn, amountOutMinimum: 0n, sqrtPriceLimitX96: 0n }],
      });
      await pub.waitForTransactionReceipt({ hash: tx });
      await (await engine).keeper.tickFresh();
      return { tx, price: (await engine).market.pool(base.symbol)?.price };
    }
    if (action === 'skip') {
      const seconds = Math.round(Number((body as { seconds: number }).seconds));
      if (!(seconds > 0) || seconds > 30 * 86_400) throw new Error('Give a number of seconds up to 30 days.');
      await test.increaseTime({ seconds });
      await test.mine({ blocks: 1 });
      await (await engine).keeper.tickFresh();
      return { chainTime: (await engine).clock.now() };
    }
    throw new Error(`Unknown fork control: ${action}`);
  };

  // ---- the engine, with the demo agent
  process.env.DOJANG_ADDRESS = dojang;
  process.env.DOJANG_BLOCK = String(receipt.blockNumber);
  process.env.AGENT_PRIVATE_KEY = toHex(agent.getHdKey().privateKey as Uint8Array);
  const cfg = loadConfig();
  const engine = start(cfg, dev);
  await engine;
  const info = (await rpc('anvil_nodeInfo')) as { forkConfig?: { forkBlockNumber?: number } };
  console.log(`  fork      ${UPSTREAM} at block ${info.forkConfig?.forkBlockNumber ?? '?'}, served on ${RPC}`);
  console.log(`  data      ${cfg.dataDir} (thrown away with the fork)`);
  console.log(`  wallet    ${owner.address} (demo wallet with ${network.tokens.map((t) => `${DEMO_BALANCES[t.symbol] ?? '100'} ${t.symbol}`).join(', ')})`);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
