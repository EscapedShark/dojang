// A page with no server: it reads the Dojang contract's events straight from an HSK Chain node and
// shows them. Host it anywhere static (GitHub Pages works). It finds the contract in
// ../deployments/<network>.json, or takes it from the address bar:
//   ledger.html?network=testnet&contract=0x…&from=<block>
//
// The node is not trusted. It may be one a link named (?rpc=…), and whatever it answers is checked
// to be the hex it should be before it is shown, and is never written into the page as markup.

const NETWORKS = {
  mainnet: {
    label: 'HSK Chain',
    chainId: 177,
    forkId: 900177,
    rpc: 'https://mainnet.hsk.xyz',
    explorer: 'https://hsk.blockscout.com',
    quote: 'USDT',
    tokens: {
      '0xf1b50ed67a9e2cc94ad3c477779e2d4cbfff9029': ['USDT', 6],
      '0x6119ca49a79f5825c8b345f8d7ac36b272565b14': ['WBTC', 8],
      '0xefd4bc9afd210517803f293ababd701caeecdfd0': ['WETH', 18],
      '0xb210d2120d57b758ee163cffb43e73728c471cf1': ['WHSK', 18],
    },
  },
  testnet: {
    label: 'HSK Chain Testnet',
    chainId: 133,
    forkId: 900133,
    rpc: 'https://testnet.hsk.xyz',
    explorer: 'https://testnet-explorer.hskchain.net',
    quote: 'USDT',
    tokens: {
      '0x98b6173a8b7dfc52ce8bc88f1184a918a1ccaa4f': ['USDT', 18],
      '0xca8aaceec5db1e91b9ed3a344ba026c4a2b3ebf6': ['WHSK', 18],
    },
  },
};

// keccak256("Filled(bytes32,address,address,address,address,uint256,uint256,uint256,uint256,int24,int24)")
const FILLED = '0x0ac56fd2d576371a25f11da9547e16d01cad74d684841713e4f410f83ead47d4';
const CHUNK = 4000; // the public node refuses wider log queries
const RECENT = 200_000; // how far back to look when nobody says where the contract began
const SHOWN = 200;

const $ = (id) => document.getElementById(id);
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const short = (a) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

/** What a node says is data until it is checked: `bytes` bytes of hex, or the page stops. */
function hex(value, bytes, what) {
  if (typeof value !== 'string' || !new RegExp(`^0x[0-9a-fA-F]{${bytes * 2}}$`).test(value)) throw new Error(`the node returned something that is not ${what}`);
  return value.toLowerCase();
}

function quantity(value, what) {
  if (typeof value !== 'string' || !/^0x[0-9a-fA-F]{1,64}$/.test(value)) throw new Error(`the node returned something that is not ${what}`);
  return BigInt(value);
}

function num(n) {
  if (!Number.isFinite(n)) return '—';
  const abs = Math.abs(n);
  if (abs >= 1000) return n.toLocaleString('en-US', { maximumFractionDigits: 2 });
  if (abs >= 1) return n.toLocaleString('en-US', { maximumFractionDigits: 4 });
  return Number(n.toPrecision(6)).toLocaleString('en-US', { maximumFractionDigits: 12 });
}

let rpcUrl = '';
let id = 0;
async function rpc(method, params) {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(rpcUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) });
    const body = res.ok ? await res.json() : { error: { message: `HTTP ${res.status}` } };
    if (!body.error) return body.result;
    if (attempt >= 4) throw new Error(String(body.error.message ?? 'the node refused the request').slice(0, 200));
    await pause(600 * (attempt + 1)); // the public node asks callers to slow down now and then
  }
}

function decode(log, contract, first, head) {
  if (!log || !Array.isArray(log.topics) || log.topics.length < 4) throw new Error('the node returned something that is not a Filled event');
  // What was asked for is what must come back: this contract's logs, of this event, from these blocks.
  // A node that answers with anything else is not answering the question, and nothing of it is counted.
  if (hex(log.address, 20, 'a contract address') !== contract || hex(log.topics[0], 32, 'an event') !== FILLED) throw new Error('the node returned an event of another contract or kind');
  const block = Number(quantity(log.blockNumber, 'a block number'));
  if (block < first || block > head) throw new Error('the node returned an event from outside the blocks asked for');
  const data = hex(log.data, 8 * 32, 'the data of a Filled event').slice(2);
  const word = (i) => data.slice(64 * i, 64 * i + 64);
  const address = (word64) => `0x${word64.slice(24)}`;
  return {
    tx: hex(log.transactionHash, 32, 'a transaction hash'),
    block,
    owner: address(hex(log.topics[2], 32, 'an address').slice(2)),
    executor: address(hex(log.topics[3], 32, 'an address').slice(2)),
    sellToken: address(word(0)),
    buyToken: address(word(1)),
    sold: BigInt(`0x${word(2)}`),
    ownerOut: BigInt(`0x${word(3)}`),
    fee: BigInt(`0x${word(4)}`),
  };
}

async function main() {
  const query = new URLSearchParams(location.search);
  let key = query.get('network');
  let contract = query.get('contract');
  let from = Number(query.get('from') ?? 0);

  // Without an address in the URL, look for a recorded deployment, mainnet first.
  for (const candidate of key ? [key] : ['mainnet', 'testnet']) {
    if (contract) break;
    try {
      const res = await fetch(`../deployments/${candidate}.json`, { cache: 'no-store' });
      if (!res.ok) continue;
      const d = await res.json();
      key = candidate;
      contract = d.dojang;
      from = from || Number(d.block);
    } catch {
      // not there: try the next one
    }
  }
  const network = Object.hasOwn(NETWORKS, key ?? '') ? NETWORKS[key] : null;
  if (!network || !/^0x[0-9a-fA-F]{40}$/.test(contract ?? '')) {
    $('net').textContent = 'no deployment found';
    $('fills').innerHTML = '<div class="empty">No deployment is recorded yet. Add <span class="mono">?network=testnet&amp;contract=0x…&amp;from=&lt;block&gt;</span> to the address to point this page at one.</div>';
    return;
  }
  contract = contract.toLowerCase();
  from = Number.isSafeInteger(from) && from > 0 ? from : 0;

  const named = query.get('rpc');
  rpcUrl = network.rpc;
  if (named) {
    const url = new URL(named);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('the node address must start with http:// or https://');
    rpcUrl = url.href;
  }

  // The node must be on the chain this page claims to show. A local fork has a chain id of its own
  // and no block explorer; anything else is the wrong chain.
  const chainId = Number(quantity(await rpc('eth_chainId', []), 'a chain id'));
  const fork = chainId === network.forkId;
  if (chainId !== network.chainId && !fork) throw new Error(`the node at ${new URL(rpcUrl).host} is on chain ${chainId}, not on ${network.label} (${network.chainId})`);
  $('net').textContent = fork ? `${network.label}, local fork` : network.label;

  // Links are built from values that passed `hex` above, and are escaped all the same.
  const link = (kind, value) => (fork ? `<span class="mono" title="${esc(value)}">${esc(short(value))}</span>` : `<a class="mono" href="${esc(`${network.explorer}/${kind}/${value}`)}" target="_blank" rel="noopener">${esc(short(value))}</a>`);
  $('source').innerHTML = `contract ${link('address', contract)} · node ${esc(new URL(rpcUrl).host)}${named ? ' (named by the link you opened, not by this page)' : ''}`;
  $('how').textContent = `How to check this page: it lists every log of the contract whose first topic is ${FILLED}, the hash of Filled(bytes32,address,address,address,address,uint256,uint256,uint256,uint256,int24,int24).`;

  // A token this page does not know has no symbol and no decimals to trust: its amounts are shown raw.
  const known = (a) => network.tokens[a.toLowerCase()];
  const amount = (raw, a) => (known(a) ? `${num(Number(raw) / 10 ** known(a)[1])} ${known(a)[0]}` : `${raw.toLocaleString('en-US')} raw units of ${short(a)}`);

  // What the contract holds right now: balanceOf(contract) for each token it is known to trade.
  const symbols = Object.values(network.tokens).map(([symbol]) => symbol).join(', ');
  const balances = await Promise.all(
    Object.keys(network.tokens).map(async (t) => [t, quantity(await rpc('eth_call', [{ to: t, data: `0x70a08231000000000000000000000000${contract.slice(2)}` }, 'latest']), 'a balance')]),
  );
  const holding = balances.filter(([, b]) => b > 0n);
  $('held').innerHTML = `<span class="chip"><span class="dot ${holding.length ? 'off' : 'on'}"></span>Held by the contract right now, of ${esc(symbols)}: ${holding.length ? holding.map(([t, b]) => esc(amount(b, t))).join(', ') : 'nothing'}</span>`;

  // Every Filled event since the deployment, or over the recent past when the deployment block is not known.
  const head = Number(quantity(await rpc('eth_blockNumber', []), 'a block number'));
  const first = from || Math.max(0, head - RECENT);
  const range = from ? `since block ${first.toLocaleString('en-US')}, where the contract was deployed` : `in the last ${(head - first).toLocaleString('en-US')} blocks only: no deployment block was given`;
  const logs = [];
  for (let start = first; start <= head; start += CHUNK) {
    const end = Math.min(head, start + CHUNK - 1);
    const chunk = await rpc('eth_getLogs', [{ address: contract, topics: [FILLED], fromBlock: `0x${start.toString(16)}`, toBlock: `0x${end.toString(16)}` }]);
    if (!Array.isArray(chunk)) throw new Error('the node returned something that is not a list of events');
    logs.push(...chunk);
    $('fills').innerHTML = `<div class="empty">Reading the chain… block ${end.toLocaleString('en-US')} of ${head.toLocaleString('en-US')}</div>`;
    await pause(120);
  }
  const fills = logs.map((log) => decode(log, contract, first, head)).reverse();
  // An owner who executed their own mandate received the executor fee as well: both went to one wallet.
  const received = (f) => (f.owner === f.executor ? f.ownerOut + f.fee : f.ownerOut);

  const times = new Map();
  for (const block of new Set(fills.slice(0, SHOWN).map((f) => f.block))) {
    const header = await rpc('eth_getBlockByNumber', [`0x${block.toString(16)}`, false]);
    times.set(block, Number(quantity(header?.timestamp, 'a block time')));
  }

  const quote = Object.entries(network.tokens).find(([, [symbol]]) => symbol === network.quote)?.[0];
  const quoteOf = (f) => (f.sellToken === quote ? Number(f.sold) : f.buyToken === quote ? Number(received(f)) : 0) / 10 ** (network.tokens[quote]?.[1] ?? 18);
  const tile = (label, value, sub) => `<div class="tile"><div class="tile-label">${esc(label)}</div><div class="tile-value num">${esc(value)}</div><div class="tile-sub">${esc(sub)}</div></div>`;
  $('tiles').innerHTML =
    tile('Executions', fills.length.toLocaleString('en-US'), range) +
    tile('Wallets served', new Set(fills.map((f) => f.owner)).size, 'each from its own balance') +
    tile('Executors', new Set(fills.map((f) => f.executor)).size, 'anyone may execute an open mandate') +
    tile('Volume', num(fills.reduce((sum, f) => sum + quoteOf(f), 0)), `${network.quote}, wallet to wallet`);

  if (!fills.length) {
    $('fills').innerHTML = `<div class="empty">No trade was settled ${esc(range)}.</div>`;
    return;
  }
  $('fills').innerHTML = `<div class="table-wrap"><table>
    <thead><tr><th>Time</th><th>Wallet</th><th>Sold from the wallet</th><th>Received in the wallet</th><th class="r">Executor fee</th><th>Executed by</th><th>Transaction</th></tr></thead>
    <tbody>${fills.slice(0, SHOWN).map((f) => `<tr>
      <td class="num">${times.has(f.block) ? esc(new Date(times.get(f.block) * 1000).toISOString().replace('T', ' ').slice(0, 19)) : `block ${esc(f.block)}`}</td>
      <td>${link('address', f.owner)}</td>
      <td class="num">${esc(amount(f.sold, f.sellToken))}</td>
      <td class="num">${esc(amount(received(f), f.buyToken))}</td>
      <td class="r num">${f.owner === f.executor ? 'none: own execution' : esc(amount(f.fee, f.buyToken))}</td>
      <td>${link('address', f.executor)}</td>
      <td>${link('tx', f.tx)}</td>
    </tr>`).join('')}</tbody></table></div>
    <div class="chart-caption">${fills.length > SHOWN ? `Showing the latest ${SHOWN} of ${fills.length.toLocaleString('en-US')}. ` : ''}Counted ${esc(range)}. Times are UTC.</div>`;
}

main().catch((e) => {
  $('fills').innerHTML = `<div class="empty">Could not read the chain: ${esc(e.message)}. Reload to try again.</div>`;
});
