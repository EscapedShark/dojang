// End-to-end check against a running fork (start it first with `npm run fork`):
//   node engine/test/fork.e2e.ts
// It does what a user does in the web app, through the same HTTP API: sign an allowance, sign
// mandates, and then watches the agent execute them on the forked chain. It exits non-zero on the
// first thing that is not as expected.
import assert from 'node:assert/strict';

const API = process.env.DOJANG_API ?? 'http://127.0.0.1:8788';

async function call(path: string, body?: unknown): Promise<any> {
  const res = await fetch(`${API}${path}`, body === undefined ? undefined : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const json = (await res.json()) as any;
  if (!res.ok) throw new Error(`${path}: ${json.error ?? res.status}`);
  return json;
}

async function wallet(method: string, params: unknown[] = []): Promise<any> {
  return (await call('/api/dev/rpc', { method, params })).result;
}

async function until<T>(what: string, check: () => Promise<T | null | undefined | false>, seconds = 60): Promise<T> {
  const deadline = Date.now() + seconds * 1000;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 1500));
  }
}

const step = (text: string) => console.log(`\n== ${text}`);

async function signAndSubmit(owner: string, draft: any): Promise<any> {
  const signature = await wallet('eth_signTypedData_v4', [owner, JSON.stringify(draft.typedData)]);
  return call('/api/mandates', { mandate: draft.mandate, signature, intent: draft.intent });
}

async function main() {
  const config = await call('/api/config');
  assert.equal(config.network.key, 'fork', 'this script only runs against the local fork');
  const [owner] = await wallet('eth_requestAccounts');
  console.log(`contract ${config.dojang}\nagent    ${config.agent}\nwallet   ${owner}`);

  step('market');
  const market = await call('/api/market');
  for (const p of market.snapshot.pools) {
    console.log(`${p.asset.padEnd(5)} pool ${p.price.toPrecision(7)}  reference ${p.refPrice?.toPrecision(7) ?? 'none'}  gap ${p.gapBps === null ? 'n/a' : `${(p.gapBps / 100).toFixed(2)}%`}  sources ${p.reference?.sources.join(',') ?? '-'}`);
  }
  assert.equal(market.snapshot.pools.length, 3);

  step('allowance: one approval to Permit2, then a signed, capped, expiring allowance for Dojang');
  for (const [token, amount] of [['USDT', '600'], ['WBTC', '0.01']] as const) {
    const a = await call('/api/allowance/draft', { owner, token, amount, days: 3 });
    if (a.approveTx) await wallet('eth_sendTransaction', [{ from: owner, to: a.approveTx.to, data: a.approveTx.data }]);
    const signature = await wallet('eth_signTypedData_v4', [owner, JSON.stringify(a.typedData)]);
    await call('/api/allowance', { owner, permit: a.permit, signature });
  }
  let account = await call(`/api/account?owner=${owner}`);
  const usdt = account.tokens.find((t: any) => t.symbol === 'USDT');
  assert.equal(usdt.approvedPermit2, true);
  assert.equal(usdt.allowance, '0', 'nothing is on chain yet');
  assert.equal(usdt.signedAllowance.amount, '600000000', 'the allowance is signed and waiting');
  console.log(`USDT allowance for Dojang: ${Number(usdt.signedAllowance.amount) / 1e6}, expires ${new Date(usdt.signedAllowance.expires * 1000).toISOString()} (signed, not yet on chain)`);

  step('mandate 1: buy WETH in 3 slices, 5 minutes apart (the agent executes)');
  const dca = await call('/api/draft', { owner, kind: 'dca', side: 'buy', asset: 'WETH', amount: 90, slices: 3, everySeconds: 300 });
  console.log(dca.intent.text);
  for (const line of dca.summary.worstCase) console.log(`  worst case: ${line}`);
  const dcaRecord = await signAndSubmit(owner, dca);
  assert.equal(dcaRecord.status, 'active');
  assert.equal(dcaRecord.title, dca.summary.title, 'the title comes from the signed instruction');
  assert.equal(dcaRecord.signature, null, 'the signature of a mandate only the agent may execute is not handed out');

  step('tampering: the same signature with a larger amount is rejected');
  const signature = await wallet('eth_signTypedData_v4', [owner, JSON.stringify(dca.typedData)]);
  await assert.rejects(call('/api/mandates', { mandate: { ...dca.mandate, maxSell: '900000000' }, signature, intent: dca.intent }), /signature does not match/);

  step('the first slice: the agent says what it is waiting for, then time passes');
  // Wait until the agent has actually weighed the slice (a first look can fail on a slow node and say only that).
  const view = await until('the agent to weigh the slice', async () => {
    const next = (await call(`/api/mandate?digest=${dcaRecord.digest}`)).next;
    // If the pool is already better than asked, the agent executes at once and never says it is waiting.
    return next && /slice is due|Executed/.test(next.why) ? next : null;
  }, 90);
  console.log(`next step: ${view.why}`);
  if (!/Executed/.test(view.why)) await call('/api/dev/skip', { seconds: 200 });
  const first = await until('the first fill', async () => {
    const a = await call(`/api/account?owner=${owner}`);
    return a.fills.find((f: any) => f.digest === dcaRecord.digest);
  });
  console.log(`filled: sold ${Number(first.sold) / 1e6} USDT, received ${Number(first.ownerOut) / 1e18} WETH at ${first.price.toFixed(2)}, ${first.edgeBps === null ? 'ungraded' : `${first.edgeBps.toFixed(0)} bps vs exchanges`}, executor ${first.executor}`);
  assert.equal(first.executor.toLowerCase(), config.agent.toLowerCase());
  assert.equal(first.sold, '30000000');
  account = await call(`/api/account?owner=${owner}`);
  const usdtAfter = account.tokens.find((t: any) => t.symbol === 'USDT');
  assert.equal(usdtAfter.signedAllowance, null, 'the first fill carried the signed allowance on chain');
  assert.equal(usdtAfter.allowance, '570000000', 'Permit2 counts the allowance down');
  assert.equal(BigInt(usdtAfter.balance), 2000_000000n - 30_000000n, 'exactly one slice left the wallet');

  step('the second slice is not allowed before its time');
  const waiting = (await call(`/api/mandate?digest=${dcaRecord.digest}`)).next;
  console.log(`next step: ${waiting.why}`);
  assert.equal(waiting.state, 'wait');
  assert.match(waiting.why, /Next execution allowed in/);

  step('five minutes later (time moved on the fork)');
  await call('/api/dev/skip', { seconds: 310 });
  await call('/api/dev/skip', { seconds: 200 });
  await until('the second fill', async () => (await call(`/api/account?owner=${owner}`)).fills.filter((f: any) => f.digest === dcaRecord.digest).length >= 2);

  step('a replacement keeps counting from what the mandate has already sold');
  const more = await call('/api/replace-draft', { digest: dcaRecord.digest, request: { kind: 'dca', side: 'buy', asset: 'WETH', amount: 90, slices: 3, everySeconds: 300 } });
  console.log(more.summary.warnings.join(' '));
  assert.match(more.summary.warnings.join(' '), /already sold 60 USDT.*at most 30 USDT is left/);
  assert.equal(more.alreadySold, '60000000', 'the page is told what is left to cover with an allowance');
  // The pause between executions carries over as well, counted from the mandate's last execution.
  const later = await call('/api/replace-draft', { digest: dcaRecord.digest, request: { kind: 'dca', side: 'buy', asset: 'WETH', amount: 90, slices: 1, everySeconds: 600, hours: 2 } });
  assert.match(later.summary.warnings.join(' '), /first execution of this version cannot come for another/);
  await assert.rejects(
    call('/api/replace-draft', { digest: dcaRecord.digest, request: { kind: 'dca', side: 'buy', asset: 'WETH', amount: 90, slices: 1, everySeconds: 7200, hours: 1 } }),
    /would expire before it could execute once/,
  );

  step('mandate 2: stop-loss on WBTC, executable by the agent early and by anyone once the pool average confirms');
  const wbtc = market.snapshot.pools.find((p: any) => p.asset === 'WBTC');
  const stopPrice = Math.round(wbtc.price * 0.97);
  const stop = await call('/api/draft', { owner, kind: 'stop', side: 'sell', asset: 'WBTC', amount: 0.004, stopPrice });
  console.log(stop.intent.text);
  assert.ok(stop.summary.worstCase.some((line: string) => /does not bind the agent you name/.test(line)), 'the card says the named agent is not held to the trigger');
  const stopRecord = await signAndSubmit(owner, stop);
  await until('the agent to start watching', async () => {
    const next = (await call(`/api/mandate?digest=${stopRecord.digest}`)).next;
    return next && /Watching/.test(next.why) ? next : null;
  }, 90);
  console.log(`next step: ${(await call(`/api/mandate?digest=${stopRecord.digest}`)).next.why}`);

  step('the pool price drops 5% (another trader sells into the pool); exchanges have not moved');
  await call('/api/dev/move', { asset: 'WBTC', direction: 'down', usd: 1250 });
  const held = (await call(`/api/mandate?digest=${stopRecord.digest}`)).next;
  console.log(`next step: ${held.why}`);
  assert.equal(held.state, 'wait', 'a price inside the pool alone does not make the agent sell: one trade can move it');
  assert.equal((await call(`/api/account?owner=${owner}`)).fills.filter((f: any) => f.digest === stopRecord.digest).length, 0);

  step('the pool stays down for eleven minutes: its 10-minute average is now below the stop');
  await call('/api/dev/skip', { seconds: 660 });
  const stopFill = await until('the stop to execute', async () => (await call(`/api/account?owner=${owner}`)).fills.find((f: any) => f.digest === stopRecord.digest), 90);
  console.log(`stop executed: sold ${Number(stopFill.sold) / 1e8} WBTC at ${stopFill.price.toFixed(0)} (stop ${stopPrice}, floor ${Math.round(stopPrice * 0.95)})`);
  assert.ok(stopFill.price >= stopPrice * 0.95, 'never below the signed floor');

  step('mandate 3: a limit order, then replace it with one signature, then cancel it with one signature');
  const eth = market.snapshot.pools.find((p: any) => p.asset === 'WETH');
  const limit = await call('/api/draft', { owner, kind: 'limit', side: 'buy', asset: 'WETH', amount: 50, limitPrice: Math.round(eth.price * 0.9) });
  const limitRecord = await signAndSubmit(owner, limit);
  const changed = await call('/api/replace-draft', { digest: limitRecord.digest, request: { kind: 'limit', side: 'buy', asset: 'WETH', amount: 40, limitPrice: Math.round(eth.price * 0.92) } });
  assert.equal(changed.mandate.series, limit.mandate.series);
  assert.equal(changed.mandate.version, '1');
  const changedRecord = await signAndSubmit(owner, changed);
  await until('the old version to be retired on chain', async () => (await call(`/api/mandate?digest=${limitRecord.digest}`)).status === 'replaced');
  console.log('version 0 is retired on chain; the owner sent no transaction');
  // A second mandate of a version that is already signed has no use, and is not stored.
  const twin = { ...changed.typedData, message: { ...changed.typedData.message, maxSell: '39000000' } };
  await assert.rejects(call('/api/mandates', { mandate: twin.message, signature: await wallet('eth_signTypedData_v4', [owner, JSON.stringify(twin)]), intent: changed.intent }), /at least as new/);

  step('asking the built-in rules to change or cancel "my WETH order" when two fit');
  const newLimit = Math.round(eth.price * 0.91);
  const vague = await call('/api/chat', { owner, messages: [{ role: 'user', content: `Change my WETH order to buy 30 USDT of WETH at ${newLimit}` }] });
  if (vague.engine === 'rules') {
    console.log(`[rules] ${vague.reply}`);
    assert.equal(vague.drafts.length, 0, 'two WETH mandates are active: the rules do not pick one, and do not draft a third');
    // Pressing "Change" on a mandate names it by its hash; the message is only the new terms.
    const exact = await call('/api/chat', { owner, replaces: changedRecord.digest, messages: [{ role: 'user', content: `buy 30 USDT of WETH at ${newLimit}` }] });
    console.log(`[rules] ${exact.reply}`);
    assert.equal(exact.drafts.length, 1);
    assert.equal(exact.drafts[0].replaces, changedRecord.digest, 'a change is a replacement of that mandate, not a new one beside it');
    assert.equal(exact.drafts[0].mandate.series, limit.mandate.series);
    assert.equal(exact.drafts[0].mandate.version, '2');
    assert.equal(exact.drafts[0].mandate.maxSell, '30000000');
    const which = await call('/api/chat', { owner, messages: [{ role: 'user', content: 'cancel my WETH order' }] });
    console.log(`[rules] ${which.reply}`);
    assert.equal(which.cancels.length, 0, 'nor do they pick one to cancel');
    const gone = await call('/api/chat', { owner, replaces: limitRecord.digest, messages: [{ role: 'user', content: `buy 30 USDT of WETH at ${newLimit}` }] });
    assert.equal(gone.drafts.length, 0, 'a mandate that is no longer active cannot be changed, and no new one is drafted in its place');
    const none = await call('/api/chat', { owner, messages: [{ role: 'user', content: 'Change my WHSK order to buy 30 USDT of WHSK at 0.07' }] });
    assert.equal(none.drafts.length, 0, 'a change with nothing to change drafts nothing');
  }
  const cancel = await call('/api/cancel-draft', { digest: changedRecord.digest });
  await signAndSubmit(owner, cancel);
  await until('the cancellation', async () => (await call(`/api/mandate?digest=${changedRecord.digest}`)).status === 'cancelled');
  console.log('version 1 is cancelled on chain; the owner sent no transaction');

  step('a lower allowance takes effect at once, and ending one voids what was signed');
  const lower = await call('/api/allowance/draft', { owner, token: 'USDT', amount: '100', days: 2 });
  assert.equal(lower.approveTx, null, 'Permit2 is already approved for USDT');
  await call('/api/allowance', { owner, permit: lower.permit, signature: await wallet('eth_signTypedData_v4', [owner, JSON.stringify(lower.typedData)]) });
  const lowered = await until('the lower allowance to reach the chain', async () => {
    const t = (await call(`/api/account?owner=${owner}`)).tokens.find((x: any) => x.symbol === 'USDT');
    return t.allowance === '100000000' && t.signedAllowance === null ? t : null;
  });
  console.log(`on chain now: ${Number(lowered.allowance) / 1e6} USDT; the agent put it there, the owner only signed`);
  // An allowance that is signed but unused must not survive "End now".
  const again = await call('/api/allowance/draft', { owner, token: 'WETH', amount: '0.1', days: 2 });
  if (again.approveTx) await wallet('eth_sendTransaction', [{ from: owner, to: again.approveTx.to, data: again.approveTx.data }]);
  await call('/api/allowance', { owner, permit: again.permit, signature: await wallet('eth_signTypedData_v4', [owner, JSON.stringify(again.typedData)]) });
  // A mandate anyone may execute is published with everything another executor needs: its signature,
  // and the allowance the owner signed for it while that is not on chain yet.
  const openSell = await signAndSubmit(owner, await call('/api/draft', { owner, kind: 'limit', side: 'sell', asset: 'WETH', amount: 0.01, limitPrice: Math.round(eth.price * 1.5) }));
  const published = await call(`/api/mandate?digest=${openSell.digest}`);
  assert.ok(published.signature && published.allowance?.signature, 'an executor other than the agent can get the mandate and the allowance it needs');
  for (const [symbol, steps] of [['USDT', 2], ['WETH', 1]] as const) {
    const end = await call('/api/allowance/end-draft', { owner, token: symbol });
    // Always the signature number first, then what is on chain: USDT has both, WETH was only signed.
    assert.equal(end.txs.length, steps, `${symbol}: ${end.txs.map((t: any) => t.what).join(' | ')}`);
    assert.equal(end.txs[0].kind, 'void');
    for (const tx of end.txs) await wallet('eth_sendTransaction', [{ from: owner, to: tx.to, data: tx.data }]);
    const t = (await call(`/api/account?owner=${owner}`)).tokens.find((x: any) => x.symbol === symbol);
    assert.equal(t.allowance, '0', `${symbol}: nothing on chain`);
    assert.equal(t.signedAllowance, null, `${symbol}: the signed allowance is void`);
  }
  console.log('USDT and WETH allowances ended from the wallet; the unused WETH signature can no longer be used');
  // Whether something was signed elsewhere, this server cannot know. On request it voids regardless.
  assert.equal((await call('/api/allowance/end-draft', { owner, token: 'WHSK' })).txs.length, 0);
  const anyway = await call('/api/allowance/end-draft', { owner, token: 'WHSK', all: true });
  assert.equal(anyway.txs.length, 1);
  assert.match(anyway.txs[0].what, /Void any WHSK allowance you may have signed/);

  step('what the API refuses');
  const post = (path: string, body: string, headers: Record<string, string>) => fetch(`${API}${path}`, { method: 'POST', headers, body });
  assert.equal((await post('/api/draft', '{}', { 'content-type': 'text/plain' })).status, 415, 'a form post from another page');
  assert.equal((await post('/api/draft', '{}', { 'content-type': 'application/json', origin: 'https://example.com' })).status, 403, 'another origin');
  const ask = { owner, kind: 'limit', side: 'buy', asset: 'WETH', amount: 50, limitPrice: Math.round(eth.price * 0.9) };
  await assert.rejects(call('/api/draft', { ...ask, open: 'false' }), /true or false/);
  await assert.rejects(call('/api/draft', { ...ask, amount: '0,5' }), /dot for decimals/);
  const wrongPool = await call('/api/draft', ask);
  const tampered = { ...wrongPool.typedData, message: { ...wrongPool.typedData.message, poolFee: 500 } };
  await assert.rejects(
    call('/api/mandates', { mandate: tampered.message, signature: await wallet('eth_signTypedData_v4', [owner, JSON.stringify(tampered)]), intent: wrongPool.intent }),
    /0\.30% pool/,
  );
  // A signed mandate cannot be given another name, and one the contract would never execute is not stored.
  const honest = await wallet('eth_signTypedData_v4', [owner, JSON.stringify(wrongPool.typedData)]);
  await assert.rejects(call('/api/mandates', { mandate: wrongPool.mandate, signature: honest, intent: { ...wrongPool.intent, title: 'Free money' } }), /does not match the hash/);
  const bare = { ...wrongPool.typedData, message: { ...wrongPool.typedData.message, startRateE18: '0', endRateE18: '0' } };
  await assert.rejects(call('/api/mandates', { mandate: bare.message, signature: await wallet('eth_signTypedData_v4', [owner, JSON.stringify(bare)]), intent: wrongPool.intent }), /never execute this mandate: it has no price protection/);
  // What one wallet has asked for is not read out to every visitor.
  const everyone = (await call('/api/log')).log as { text: string; tx?: string }[];
  assert.ok(everyone.every((l) => l.tx), 'without a wallet the log shows only what is on chain');
  assert.ok(((await call(`/api/log?owner=${owner}`)).log as { text: string }[]).some((l) => /New mandate from/.test(l.text)));
  for (const sentence of ['Buy 0.001 WBTC at 60,000 USDT', 'Buy .001 WBTC at 60000']) {
    const sized = await call('/api/chat', { owner, messages: [{ role: 'user', content: sentence }] });
    if (sized.engine !== 'rules') continue;
    assert.equal(sized.drafts[0].mandate.maxSell, '60000000', `${sentence}: a 60 USDT order, whatever the punctuation`);
    console.log(`"${sentence}" drafts a budget of ${Number(sized.drafts[0].mandate.maxSell) / 1e6} USDT`);
  }
  const odd = await call('/api/draft', { ...ask, amount: '1000.004999' });
  assert.match(odd.summary.worstCase[0], /No more than 1,000\.01 USDT/, 'a ceiling is rounded up, never down');

  step('positions and profit and loss');
  account = await call(`/api/account?owner=${owner}`);
  console.log(JSON.stringify(account.pnl.totals));
  for (const a of account.pnl.assets) console.log(`${a.asset}: position ${a.position}, cost ${a.cost.toFixed(2)}, value ${a.value?.toFixed(2)}, unrealized ${a.unrealized?.toFixed(2)}, realized ${a.realized.toFixed(2)}`);
  assert.ok(account.pnl.totals.fills >= 3);

  step('chat (built-in rules or the model, whichever is configured)');
  const chat = await call('/api/chat', { owner, messages: [{ role: 'user', content: 'Buy 60 USDT of WBTC when the pool is at least 0.4% cheaper than exchanges' }] });
  console.log(`[${chat.engine}] ${chat.reply}`);
  assert.equal(chat.drafts.length, 1);
  assert.equal(chat.drafts[0].intent.kind, 'accumulate');

  console.log('\nAll checks passed.');
}

main().catch((e) => {
  console.error(`\nFAILED: ${e instanceof Error ? e.message : e}`);
  process.exit(1);
});
