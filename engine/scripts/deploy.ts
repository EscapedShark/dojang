// Deploys the Dojang contract and records where it is, in that order.
//
//   npm run deploy -- testnet --account <keystore name>       (or mainnet)
//   npm run deploy -- testnet --record-only                   (after running `forge script` yourself)
//
// Everything after the network name is passed to `forge script`, which is what asks for the key:
// this script never sees it. The record in deployments/<network>.json is written last, from the
// receipt, and only if the chain itself says there is a contract at the address. A broadcast that
// fails therefore leaves no record behind, and an earlier record is not overwritten by a failure.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { TransactionNotFoundError, TransactionReceiptNotFoundError, createPublicClient, getAddress, http } from 'viem';
import type { Address, Hex, TransactionReceipt } from 'viem';
import { dojangAbi } from '../src/abi/dojang.ts';
import { isThisBuild } from '../src/abi/match.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const NETWORKS = {
  mainnet: { chainId: 177, alias: 'hsk_mainnet', rpc: 'https://mainnet.hsk.xyz', explorer: 'https://hsk.blockscout.com' },
  testnet: { chainId: 133, alias: 'hsk_testnet', rpc: 'https://testnet.hsk.xyz', explorer: 'https://testnet-explorer.hskchain.net' },
} as const;

function fail(message: string): never {
  console.error(`\n${message}`);
  process.exit(1);
}

const [name, ...rest] = process.argv.slice(2);
const network = NETWORKS[name as keyof typeof NETWORKS];
if (!network) fail('Say which network: npm run deploy -- testnet --account <keystore name>   (or mainnet)');
let recordOnly = rest.includes('--record-only');
const forgeArgs = rest.filter((a) => a !== '--record-only');
// DEPLOY_RPC_URL points both steps at another node of the same chain, for instance a local copy used to rehearse.
const rpcUrl = process.env.DEPLOY_RPC_URL ?? network.rpc;
const file = `${ROOT}deployments/${name}.json`;
// What forge itself writes down about a broadcast: the transaction it sent.
const runFile = `${ROOT}broadcast/Deploy.s.sol/${network.chainId}/run-latest.json`;

type Created = { hash: Hex | null; address: string | null };
function lastBroadcast(): Created | null {
  if (!existsSync(runFile)) return null;
  const run = JSON.parse(readFileSync(runFile, 'utf8')) as { transactions?: { hash?: Hex | null; transactionType?: string; contractName?: string; contractAddress?: string | null }[] };
  const tx = (run.transactions ?? []).find((t) => t.transactionType === 'CREATE' && t.contractName === 'Dojang');
  return tx ? { hash: tx.hash ?? null, address: tx.contractAddress ?? null } : null;
}

const pub = createPublicClient({ transport: http(rpcUrl) });
const chainId = await pub.getChainId().catch(() => fail(`Could not reach the node at ${rpcUrl}.`));
if (chainId !== network.chainId) fail(`The node at ${rpcUrl} is chain ${chainId}, not ${name} (${network.chainId}).`);
const record: { dojang?: string; block?: number } = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
const recorded = record.dojang ?? null;

// "The chain has no such transaction" is an answer. A node that could not be asked has given none,
// and a deployment must not be repeated on the strength of a timeout.
async function receiptOf(hash: Hex): Promise<TransactionReceipt | null> {
  try {
    return await pub.getTransactionReceipt({ hash });
  } catch (e) {
    if (e instanceof TransactionReceiptNotFoundError) return null;
    return fail(`Could not ask the node about transaction ${hash} (${e instanceof Error ? e.message.split('\n')[0] : e}). Nothing was done. Try again in a moment.`);
  }
}
async function known(hash: Hex): Promise<boolean> {
  try {
    await pub.getTransaction({ hash });
    return true;
  } catch (e) {
    if (e instanceof TransactionNotFoundError) return false;
    return fail(`Could not ask the node about transaction ${hash} (${e instanceof Error ? e.message.split('\n')[0] : e}). Nothing was done. Try again in a moment.`);
  }
}

if (!recordOnly) {
  // An earlier attempt may have left its mark. What became of it decides what to do now, so that a
  // retry neither deploys a second contract by accident nor trips over the first attempt's leftovers.
  const earlier = lastBroadcast();
  if (earlier?.hash) {
    const landed = await receiptOf(earlier.hash);
    // Unrecorded means: newer than what the record holds. A broadcast file left over from an older
    // deployment than the recorded one is history, and must not put the record back.
    const unrecorded = landed?.status === 'success' && !!landed.contractAddress && landed.contractAddress.toLowerCase() !== recorded?.toLowerCase() && Number(landed.blockNumber) > (record.block ?? 0);
    if (unrecorded) {
      console.log(`An earlier deployment (${earlier.hash}) reached the chain but was never recorded. Recording it instead of deploying again.`);
      recordOnly = true;
    } else if (!landed && (await known(earlier.hash))) {
      fail(`An earlier deployment transaction (${earlier.hash}) is still waiting to be confirmed. Run this again with --record-only once it is.`);
    }
  }
  if (!recordOnly) {
    if (recorded) console.log(`Deploying again. The contract recorded so far, ${recorded}, stays where it is; the record will point to the new one.`);
    // Whatever is left of an attempt that never reached the chain is set aside rather than resumed.
    const fresh = earlier && !forgeArgs.includes('--resume') ? ['--start-fresh'] : [];
    const run = spawnSync('forge', ['script', 'contracts/script/Deploy.s.sol', '--rpc-url', process.env.DEPLOY_RPC_URL ?? network.alias, '--broadcast', ...fresh, ...forgeArgs], { cwd: ROOT, stdio: 'inherit' });
    if (run.error) fail(`Could not run forge: ${run.error.message}. Is Foundry installed (https://getfoundry.sh)?`);
    if (run.status !== 0) fail(`The deployment did not go through, so nothing was recorded. deployments/${name}.json is as it was.`);
  }
}

const created = lastBroadcast();
if (!created?.hash) fail(`There is no Dojang deployment in ${runFile}. Run the deployment first.`);

// The chain has the last word, not the file.
const receipt = await receiptOf(created.hash);
if (!receipt) fail(`The chain has no receipt for the deployment transaction ${created.hash} yet. If it is still pending, run this again with --record-only in a moment.`);
if (receipt.status !== 'success' || !receipt.contractAddress) fail(`The deployment transaction ${created.hash} was refused on chain. Nothing was recorded.`);
const dojang: Address = getAddress(receipt.contractAddress);
const code = await pub.getCode({ address: dojang });
if (!code || code === '0x') fail(`The chain shows no contract at ${dojang}. Nothing was recorded.`);
if (!isThisBuild(code)) fail(`The code at ${dojang} is not what engine/src/abi/dojang.ts holds. Run "npm run abi" so the engine matches the contract that was deployed, then "npm run deploy -- ${name} --record-only".`);
const domain = await pub.readContract({ address: dojang, abi: dojangAbi, functionName: 'eip712Domain' }).catch(() => null);
if (!domain || domain[1] !== 'Dojang') fail(`The contract at ${dojang} does not answer as Dojang. Nothing was recorded.`);
if (recorded && recorded.toLowerCase() !== dojang.toLowerCase() && Number(receipt.blockNumber) <= (record.block ?? 0)) {
  fail(`deployments/${name}.json already records a later deployment (${recorded}, block ${record.block}) than the one in the broadcast file (${dojang}, block ${receipt.blockNumber}). It was left as it is.`);
}

mkdirSync(`${ROOT}deployments`, { recursive: true });
writeFileSync(`${file}.tmp`, `${JSON.stringify({ dojang, block: Number(receipt.blockNumber) }, null, 2)}\n`);
renameSync(`${file}.tmp`, file);

console.log(`\nDojang is deployed on ${name} at ${dojang}, in block ${receipt.blockNumber}.`);
console.log(`  recorded in   deployments/${name}.json`);
console.log(`  transaction   ${network.explorer}/tx/${created.hash}`);
console.log(`  contract      ${network.explorer}/address/${dojang}`);
