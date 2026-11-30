// The Dojang web app. No framework and no build step: it talks to the engine's HTTP API and to the
// wallet. Everything that needs a signature is signed in the wallet; this page never sees a key.

const $ = (selector, root = document) => root.querySelector(selector);
const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const state = {
  config: null,
  owner: null,
  account: null,
  market: null,
  fills: [],
  log: [],
  tab: 'mandates',
  thread: [], // { role: 'user' | 'bot' | 'note', text, cards: [id] }
  cards: new Map(), // id -> { kind: 'mandate' | 'cancel', draft, status, error }
  open: new Set(), // mandates whose details are unfolded
  thinking: false,
  epoch: 0, // goes up when the wallet changes account, so answers asked for the old one are dropped
  changing: null, // { digest, title } while the next message is the new terms of that mandate
  examples: false, // show the example requests again after the conversation has started
};

// ------------------------------------------------------------------ plumbing

async function api(path, body) {
  const res = await fetch(path, body === undefined ? undefined : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error || `Request failed (${res.status})`);
  return json;
}

const wallet = {
  async request(method, params = []) {
    // On a local fork the engine relays to anvil's demo account. A fork also has a chain id of its
    // own, so a wallet that is connected to the real HSK Chain is never taken for the fork's.
    if (state.config.devWallet) return (await api('/api/dev/rpc', { method, params })).result;
    if (!window.ethereum) throw new Error('No browser wallet found. Install MetaMask or another wallet and reload.');
    return window.ethereum.request({ method, params });
  },
};

async function ensureChain() {
  if (state.config.devWallet) return;
  const n = state.config.network;
  const wanted = `0x${n.chainId.toString(16)}`;
  const onIt = async () => Number(await wallet.request('eth_chainId')) === n.chainId;
  if (await onIt()) return;
  try {
    await wallet.request('wallet_switchEthereumChain', [{ chainId: wanted }]);
  } catch (e) {
    if (e?.code !== 4902) throw e;
    await wallet.request('wallet_addEthereumChain', [{
      chainId: wanted,
      chainName: n.label,
      nativeCurrency: { name: 'HSK', symbol: 'HSK', decimals: 18 },
      rpcUrls: [n.walletRpcUrl],
      blockExplorerUrls: n.explorer ? [n.explorer] : [],
    }]);
    // Adding a network does not oblige a wallet to switch to it. Ask once more, then look.
    if (!(await onIt())) await wallet.request('wallet_switchEthereumChain', [{ chainId: wanted }]).catch(() => {});
  }
  // Whatever the wallet answered, what counts is where it is now. A transaction sent on another
  // network would go to whatever lives at these addresses there.
  if (!(await onIt())) throw new Error(`Your wallet is still on another network. Switch it to ${n.label}, then try again.`);
}

/**
 * Something that asks the wallet in several steps (draft, approve, sign, submit) belongs to the
 * account it started under. If the wallet moves to another account halfway, the remaining steps
 * must not be carried out by that one: a signature made there would be valid for it.
 */
function session() {
  const owner = state.owner;
  const epoch = state.epoch;
  return {
    owner,
    same: () => state.epoch === epoch && state.owner === owner,
    check() {
      if (!this.same()) throw new Error('Your wallet changed account while this was in progress. Nothing more was done. Start again from the account you mean.');
    },
  };
}

/** The wallet must be on the account a step was started for: both as the page knows it and as the wallet reports it now. */
async function ensureAccount(owner) {
  const accounts = await wallet.request('eth_accounts');
  const current = String(accounts?.[0] ?? '').toLowerCase();
  if (!owner || !state.owner || current !== owner.toLowerCase() || state.owner.toLowerCase() !== owner.toLowerCase()) {
    throw new Error('Your wallet is on another account than the one this was prepared for. Nothing was sent. Start again from the account you mean.');
  }
}

async function sendTx(tx, owner = state.owner) {
  await ensureChain();
  await ensureAccount(owner);
  const hash = await wallet.request('eth_sendTransaction', [{ from: owner, to: tx.to, data: tx.data, ...(tx.value ? { value: tx.value } : {}) }]);
  for (let i = 0; i < 90; i++) {
    const { status } = await api(`/api/receipt?hash=${hash}`);
    if (status === 'success') return hash;
    if (status === 'reverted') throw new Error('The transaction was reverted.');
    await new Promise((r) => setTimeout(r, 1500));
  }
  throw new Error('The transaction was sent but is not confirmed yet. Check again in a moment.');
}

async function signTyped(typedData, owner = state.owner) {
  await ensureChain();
  await ensureAccount(owner);
  return wallet.request('eth_signTypedData_v4', [owner, JSON.stringify(typedData)]);
}

function friendly(e) {
  if (e?.code === 4001 || /user rejected|denied/i.test(e?.message ?? '')) return 'You declined in the wallet. Nothing was signed.';
  return e?.message || String(e);
}

// ------------------------------------------------------------------ formatting

function num(n, sig = 6) {
  if (n === null || n === undefined || Number.isNaN(n)) return '—';
  if (n === 0) return '0';
  const abs = Math.abs(n);
  if (abs >= 1000) return n.toLocaleString('en-US', { maximumFractionDigits: 2 });
  if (abs >= 1) return n.toLocaleString('en-US', { maximumFractionDigits: 4 });
  return Number(n.toPrecision(sig)).toLocaleString('en-US', { maximumFractionDigits: 12 });
}
const token = (symbol) => state.config.tokens.find((t) => t.symbol === symbol);
const tokenAt = (address) => state.config.tokens.find((t) => t.address.toLowerCase() === String(address).toLowerCase());
const units = (raw, decimals) => Number(raw) / 10 ** decimals;
const amount = (raw, t) => (t ? `${num(units(raw, t.decimals))} ${t.symbol}` : String(raw));
const short = (a) => (a ? `${a.slice(0, 6)}…${a.slice(-4)}` : '');
/** An amount of the quote token: cents for real sums, a little more for small ones. */
function money(n) {
  if (n === null || n === undefined || Number.isNaN(n)) return '—';
  const abs = Math.abs(n);
  return abs.toLocaleString('en-US', abs >= 1 || abs === 0 ? { minimumFractionDigits: 2, maximumFractionDigits: 2 } : { maximumSignificantDigits: 3 });
}
const gain = (n) => (n === null || n === undefined ? '—' : `<span class="num ${n > 0 ? 'up' : n < 0 ? 'down' : ''}">${n > 0 ? '+' : n < 0 ? '−' : ''}${money(n)}</span>`);
const signed = (n, suffix = '') => (n === null || n === undefined ? '—' : `<span class="num ${n > 0 ? 'up' : n < 0 ? 'down' : ''}">${n > 0 ? '+' : n < 0 ? '−' : ''}${num(Math.abs(n))}${suffix}</span>`);
const pct = (bps) => (bps === null || bps === undefined ? '—' : `<span class="num ${bps > 0 ? 'up' : bps < 0 ? 'down' : ''}">${bps > 0 ? '+' : bps < 0 ? '−' : ''}${(Math.abs(bps) / 100).toFixed(2)}%</span>`);
const clock = (seconds) => new Date(seconds * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
const day = (seconds) => new Date(seconds * 1000).toLocaleDateString([], { month: 'short', day: 'numeric' });
const when = (seconds) => (new Date(seconds * 1000).toDateString() === new Date().toDateString() ? clock(seconds) : `${day(seconds)} ${clock(seconds)}`);
function ago(seconds) {
  if (seconds < 90) return `${Math.max(0, Math.round(seconds))} s ago`;
  if (seconds < 5400) return `${Math.round(seconds / 60)} min ago`;
  if (seconds < 172800) return `${(seconds / 3600).toFixed(1)} h ago`;
  return `${Math.round(seconds / 86400)} days ago`;
}
function txLink(hash) {
  const explorer = state.config.network.explorer;
  return explorer
    ? `<a class="mono" href="${esc(explorer)}/tx/${esc(hash)}" target="_blank" rel="noopener">${esc(short(hash))}</a>`
    : `<span class="mono" title="${esc(hash)} (a local fork has no block explorer)">${esc(short(hash))}</span>`;
}
const who = (address) => (state.config.agent && address.toLowerCase() === state.config.agent.toLowerCase() ? 'agent' : short(address));

// ------------------------------------------------------------------ header and wallet strip

function renderHeader() {
  const c = state.config;
  const net = $('#net');
  net.textContent = c.network.label;
  net.classList.toggle('fork', c.network.key !== 'mainnet');
  net.title = c.network.key === 'fork' ? 'A private copy of the chain on this machine: the real pools and prices as they were when it was started. Nothing here touches the real chain.' : `Contract ${c.dojang}`;
  const agent = $('#agent');
  agent.hidden = false;
  const label = { running: 'Agent running', paused: 'Agent paused', watching: 'Agent watching only' }[c.agentState];
  agent.innerHTML = `<span class="dot ${c.agentState === 'running' ? 'on' : 'off'}"></span>${esc(label)}${c.agent ? ` · <span class="mono">${esc(short(c.agent))}</span>` : ''}`;
  agent.title = c.agentState === 'watching' ? 'No agent key is configured. Mandates that anyone may execute still work.' : c.agent ? `Executor address ${c.agent}` : '';
  const button = $('#connect');
  button.hidden = false;
  button.textContent = state.owner ? short(state.owner) : c.devWallet ? 'Use the demo wallet' : 'Connect wallet';
  button.classList.toggle('primary', !state.owner);
  button.title = state.owner ?? '';
}

function renderStrip() {
  const el = $('#strip');
  const held = state.market?.snapshot?.held ?? [];
  const nothing = held.length > 0 && held.every((h) => h.balance === '0');
  const heldLine = held.length
    ? `<span class="chip"><span class="dot ${nothing ? 'on' : 'off'}"></span>Held by the Dojang contract right now: ${nothing ? 'nothing' : held.filter((h) => h.balance !== '0').map((h) => esc(amount(h.balance, token(h.symbol)))).join(', ')}</span>`
    : '';
  if (!state.owner) {
    el.innerHTML = `<div class="card hero">
      <h1>The agent gets your signature, not your funds.</h1>
      <p>Most trading agents ask you to deposit into a vault. Dojang asks for a signature. You sign a mandate that says what may be traded, how much, how often, at what price and until when. Your tokens stay in your wallet until the moment of each trade on HSKSwap, and the contract refuses anything outside what you signed.</p>
      <div class="held">${heldLine}<button class="btn primary" data-action="connect">${state.config.devWallet ? 'Use the demo wallet' : 'Connect wallet'}</button></div>
    </div>`;
    return;
  }
  const a = state.account;
  if (!a) {
    el.innerHTML = '<div class="card strip"><div class="empty">Reading your wallet…</div></div>';
    return;
  }
  const now = state.market?.chainTime ?? Date.now() / 1000;
  const tokens = a.tokens.map((t) => {
    // What is on chain and what is only signed so far are different facts, and are shown apart.
    const allowance = BigInt(t.allowance);
    const until = (at) => {
      const days = (at - now) / 86400;
      return `until ${day(at)} (${days >= 1 ? `${Math.round(days)} days` : `${Math.max(0, Math.round(days * 24))} h`})`;
    };
    const onChain = allowance > 0n ? `Dojang may pull <b class="num">${esc(amount(t.allowance, t))}</b> ${esc(until(t.allowanceExpires))}` : '';
    const signed = t.signedAllowance
      ? `<span class="muted">${onChain ? 'You signed a change to' : 'You signed'} <b class="num">${esc(amount(t.signedAllowance.amount, t))}</b> ${esc(until(t.signedAllowance.expires))}. ${
        t.signedAllowance.replacesUnused ? 'It replaces one you signed before and never used. That one stays usable by whoever holds it until this one is on chain; the agent is putting it there now.'
        : onChain ? 'It replaces the allowance above as soon as it is on chain.' : 'It goes on chain with the first trade.'}</span>`
      : '';
    const allow = onChain || signed ? [onChain, signed].filter(Boolean).join('<br>') : '<span class="muted">Dojang may pull nothing</span>';
    const any = allowance > 0n || !!t.signedAllowance;
    return `<div class="token">
      <div class="token-top"><span class="token-sym">${esc(t.symbol)}</span><span class="token-bal num">${esc(num(units(t.balance, t.decimals)))}</span></div>
      <div class="token-allow">${allow}</div>
      <div class="token-actions">
        <button class="btn small" data-action="allowance" data-token="${esc(t.symbol)}">${any ? 'Change allowance' : 'Set allowance'}</button>
        ${any ? `<button class="btn small quiet" data-action="lockdown" data-token="${esc(t.symbol)}" title="From your wallet, in Permit2 itself: voids any allowance you signed that is not on chain yet, then zeroes what is on chain. Dojang is not involved.">End now</button>` : ''}
        ${token(t.symbol)?.wrapped ? `<button class="btn small quiet" data-action="wrap" data-token="${esc(t.symbol)}" title="HSKSwap pools trade ${esc(t.symbol)}, the wrapped form of HSK. Wrapping is one for one and can be undone.">Wrap HSK</button>` : ''}
      </div>
    </div>`;
  }).join('');
  el.innerHTML = `<div class="card strip">
    <div class="strip-head">
      <h2 class="card-title">Your wallet <span class="mono muted">${esc(short(a.owner))}</span></h2>
      <span class="strip-note">Your tokens stay here. The allowance is all Dojang can ever reach. ${heldLine}</span>
    </div>
    <div class="tokens">${tokens}</div>
    <div class="strip-note" style="margin-top:8px">${esc(num(Number(a.native)))} HSK for gas. You need gas only for the one-time Permit2 approval per token; signing mandates and allowances is free.</div>
  </div>`;
}

// ------------------------------------------------------------------ conversation

function suggestions() {
  const pools = state.market?.snapshot?.pools ?? [];
  const graded = pools.filter((p) => p.gapBps !== null && p.refKind !== 'twap');
  const dear = [...graded].sort((a, b) => b.gapBps - a.gapBps)[0];
  const cheap = [...graded].sort((a, b) => a.gapBps - b.gapBps)[0];
  const first = pools[0];
  const ref = state.config.referenceShort;
  // About this many USDT worth of an asset, as a round number.
  const some = (p, usd) => Number((usd / p.price).toPrecision(1));
  // The margin a pool can deliver right now: its gap, less the pool's own fee, less room for the
  // executor fee and for what the trade itself moves the price. Suggesting more would draft a
  // mandate that waits for nothing.
  const margin = (p) => Math.min(1, Math.floor((Math.abs(p.gapBps) - p.fee / 100 - 15) / 10) / 10);
  const list = [];
  if (first) list.push(`Buy 60 USDT of ${(cheap ?? first).asset} in 3 slices, 5 minutes apart`);
  if (dear && dear.gapBps > 0 && margin(dear) >= 0.2) list.push(`Sell ${some(dear, 120)} ${dear.asset} when the pool is ${margin(dear)}% above ${ref}`);
  if (cheap && cheap.gapBps < 0 && margin(cheap) >= 0.2) list.push(`Buy 100 USDT of ${cheap.asset} when the pool is ${margin(cheap)}% cheaper than ${ref}`);
  if (first) list.push(`Sell ${some(first, 180)} ${first.asset} if it falls to ${num(Number(((first.refPrice ?? first.price) * 0.97).toPrecision(4)))}`);
  if (first) list.push(`Buy 50 USDT of ${first.asset} at ${num(Number(((first.refPrice ?? first.price) * 0.99).toPrecision(5)))} or lower`);
  list.push('My positions and P&L', 'Market');
  return list.slice(0, 5);
}

function renderSuggest() {
  // Examples help before the first message; after that they would only crowd the conversation.
  const examples = suggestions();
  const list = examples.map((s) => `<button type="button" data-action="suggest">${esc(s)}</button>`).join('');
  // Once the conversation has started they are folded away, one press from coming back: they are
  // worked out from the market as it is now, which is what makes them worth asking for again.
  const changing = state.changing ? `<span class="chip">Changing: ${esc(state.changing.title)} <button type="button" class="chip-x" data-action="stop-changing" aria-label="Stop changing this mandate">×</button></span>` : '';
  $('#suggest').innerHTML = changing + (!state.thread.length || state.examples ? list : '<button type="button" data-action="examples">Examples for the market right now</button>');
  $('#say').placeholder = examples[examples.length - 3] ?? 'Say what you want to trade';
  $('#engine-note').textContent = state.config.chat === 'model'
    ? 'Answered by a language model. It can read the market and your account and prepare drafts. It cannot sign or send anything.'
    : 'Answered by built-in rules (no language model is configured). They can prepare drafts; they cannot sign or send anything.';
}

function cardHtml(id) {
  const card = state.cards.get(id);
  const d = card.draft;
  const signedNow = card.status === 'signed';
  const stale = card.status === 'stale';
  const stamp = signedNow ? '<div class="stamp done" aria-label="Signed">도장</div>' : '<div class="stamp" aria-hidden="true">seal<br>here</div>';
  const busy = card.status === 'signing';
  const status = card.status === 'error' ? `<span class="doc-status err">${esc(card.error)}</span>`
    : stale ? '<span class="doc-status err">Drafted for another account. Ask again from this one.</span>'
    : busy ? '<span class="doc-status">Waiting for your wallet…</span>'
    : signedNow ? `<span class="doc-status">${card.kind === 'cancel' ? 'Signed. The cancellation goes on chain within seconds.' : 'Signed. It is now with the agent; see Mandates.'}</span>` : '';

  if (card.kind === 'cancel') {
    return `<div class="doc" data-card="${esc(id)}">${stamp}
      <div class="doc-kind">Cancellation · draft</div>
      <div class="doc-title">${esc(d.title)}</div>
      <p class="doc-text">Signing this retires the mandate. A keeper puts it on chain for you, so it costs you no gas. Until it is on chain the mandate can still execute; if you need it stopped this instant, revoke on chain instead.</p>
      <div class="doc-actions">
        ${signedNow || stale ? '' : `<button class="btn primary" data-action="sign-card" data-id="${esc(id)}" ${busy ? 'disabled' : ''}>Sign cancellation</button>
        <button class="btn" data-action="revoke-card" data-id="${esc(id)}" ${busy ? 'disabled' : ''}>Revoke on chain now</button>`}
        ${status}
      </div></div>`;
  }

  const sellToken = tokenAt(d.mandate.sellToken);
  const held = state.account?.tokens.find((t) => t.address.toLowerCase() === d.mandate.sellToken.toLowerCase());
  // The allowance that will govern: the newest one signed, or else the one on chain.
  const allowed = held ? BigInt(held.signedAllowance ? held.signedAllowance.amount : held.allowance) : 0n;
  // A replacement counts on from what its mandate has already sold, so only the rest needs an allowance.
  const sold = BigInt(d.alreadySold ?? 0);
  const needed = BigInt(d.mandate.maxSell) > sold ? BigInt(d.mandate.maxSell) - sold : 0n;
  const short_ = held && allowed < needed;
  const notice = !signedNow && !stale && short_
    ? `<div class="warning">Dojang's ${esc(sellToken.symbol)} allowance is ${esc(amount(allowed, sellToken))}; this mandate may still use up to ${esc(amount(needed, sellToken))}. <button class="btn small" data-action="allowance" data-token="${esc(sellToken.symbol)}" data-amount="${esc(units(needed, sellToken.decimals))}">Set allowance</button></div>`
    : '';
  return `<div class="doc" data-card="${esc(id)}">${stamp}
    <div class="doc-kind">${d.replaces ? 'Replacement' : 'Mandate'} · draft · ${esc(d.intent.kind)}</div>
    <div class="doc-title">${esc(d.summary.title)}</div>
    <p class="doc-text">${esc(d.intent.text)}</p>
    <dl class="terms">${d.summary.terms.map((t) => `<dt>${esc(t.label)}</dt><dd>${esc(t.value)}</dd>`).join('')}</dl>
    <div class="worst"><b>Worst case</b>${d.summary.worstCase.map((w) => `<p>${esc(w)}</p>`).join('')}</div>
    ${d.summary.warnings.map((w) => `<div class="warning">${esc(w)}</div>`).join('')}
    ${notice}
    <div class="doc-actions">
      ${signedNow || stale ? '' : `<button class="btn primary" data-action="sign-card" data-id="${esc(id)}" ${busy ? 'disabled' : ''}>Sign with your wallet</button>`}
      ${status}
    </div></div>`;
}

function renderThread() {
  const el = $('#thread');
  const stick = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
  const intro = state.thread.length ? '' : `<div class="msg bot">Say what you want in your own words, in English, 中文 or 한국어. I prepare a mandate and tell you the worst that can happen under it. Nothing happens until you sign it in your wallet.</div>`;
  el.innerHTML = intro + state.thread.map((m) => {
    if (m.role === 'note') return `<div class="msg note">${esc(m.text)}</div>`;
    const cards = (m.cards ?? []).map(cardHtml).join('');
    return `<div class="msg ${m.role === 'user' ? 'user' : 'bot'}">${esc(m.text)}</div>${cards}`;
  }).join('') + (state.thinking ? '<div class="msg bot typing">Thinking…</div>' : '');
  if (stick) el.scrollTop = el.scrollHeight;
}

async function say(text) {
  text = text.trim();
  if (!text || state.thinking) return;
  state.thread.push({ role: 'user', text });
  state.thinking = true;
  const flow = session();
  // The mandate being changed goes with this message and no further.
  const changing = state.changing;
  state.changing = null;
  state.examples = false;
  renderSuggest();
  renderThread();
  $('#thread').scrollTop = $('#thread').scrollHeight;
  try {
    const messages = state.thread.filter((m) => m.role !== 'note').map((m) => ({ role: m.role === 'user' ? 'user' : 'assistant', content: m.text }));
    const r = await api('/api/chat', { owner: flow.owner, messages, ...(changing ? { replaces: changing.digest } : {}) });
    // An answer that arrives after the wallet has moved to another account carries drafts for the old one.
    const status = flow.same() ? 'draft' : 'stale';
    const cards = [];
    for (const draft of r.drafts ?? []) {
      const id = `card-${state.cards.size + 1}`;
      state.cards.set(id, { kind: 'mandate', draft, status });
      cards.push(id);
    }
    for (const draft of r.cancels ?? []) {
      const id = `card-${state.cards.size + 1}`;
      state.cards.set(id, { kind: 'cancel', draft, status });
      cards.push(id);
    }
    if (r.note) state.thread.push({ role: 'note', text: r.note });
    state.thread.push({ role: 'bot', text: r.reply, cards });
  } catch (e) {
    state.thread.push({ role: 'note', text: friendly(e) });
  }
  state.thinking = false;
  renderThread();
  $('#thread').scrollTop = $('#thread').scrollHeight;
}

async function signCard(id) {
  const card = state.cards.get(id);
  if (!card || card.status === 'signing' || card.status === 'stale') return;
  if (!state.owner && !(await connect())) return;
  card.status = 'signing';
  renderThread();
  try {
    const d = card.draft;
    if (d.mandate.owner.toLowerCase() !== state.owner.toLowerCase()) throw new Error('This draft was made for another account. Ask again from this one.');
    const signature = await signTyped(d.typedData, d.mandate.owner);
    // The title travels inside the instruction, whose hash is part of what was just signed.
    await api('/api/mandates', { mandate: d.mandate, signature, intent: d.intent });
    card.status = 'signed';
    setTab('mandates');
  } catch (e) {
    card.status = 'error';
    card.error = friendly(e);
  }
  renderThread();
  refresh();
}

async function revokeCard(id) {
  const card = state.cards.get(id);
  if (!card || card.status === 'signing' || card.status === 'stale') return;
  card.status = 'signing';
  renderThread();
  try {
    // `revoke` acts on the sender's own mandates. Sent from another account it would revoke nothing
    // of this one, and the page would still say it was done.
    const owner = card.draft.mandate.owner;
    if (!state.owner || owner.toLowerCase() !== state.owner.toLowerCase()) throw new Error('This cancellation was prepared for another account. Ask again from this one.');
    await sendTx(card.draft.revokeTx, owner);
    card.status = 'signed';
  } catch (e) {
    card.status = 'error';
    card.error = friendly(e);
  }
  renderThread();
  refresh();
}

/** Put a cancellation card for one mandate into the conversation. */
async function cancelMandate(digest) {
  const flow = session();
  try {
    const draft = await api('/api/cancel-draft', { digest });
    const id = `card-${state.cards.size + 1}`;
    state.cards.set(id, { kind: 'cancel', draft, status: flow.same() ? 'draft' : 'stale' });
    state.thread.push({ role: 'bot', text: 'Here is the cancellation. Sign it, or revoke on chain if it must stop this instant.', cards: [id] });
  } catch (e) {
    state.thread.push({ role: 'note', text: friendly(e) });
  }
  renderThread();
  $('#thread').scrollTop = $('#thread').scrollHeight;
}

// ------------------------------------------------------------------ panels

const STATUS = {
  active: ['●', 'Active'],
  done: ['✓', 'Completed'],
  expired: ['◷', 'Expired'],
  replaced: ['↻', 'Replaced'],
  cancelled: ['✕', 'Cancelled'],
};
const NEXT_ICON = { fill: '▶', wait: '…', blocked: '!' };

function mandateHtml(m) {
  const sell = tokenAt(m.mandate.sellToken);
  const done = Number(m.spent) / Math.max(1, Number(m.mandate.maxSell));
  const [icon, label] = m.status === 'active' && m.superseding === 'cancel' ? ['◷', 'Cancelling…']
    : m.status === 'active' && m.superseding === 'replace' ? ['↻', 'Being replaced…']
    : STATUS[m.status] ?? ['', m.status];
  const fills = (state.account?.fills ?? []).filter((f) => f.digest === m.digest).length;
  const next = m.status === 'active' && m.next
    ? `<div class="next ${esc(m.next.state)}"><span class="next-icon" aria-hidden="true">${NEXT_ICON[m.next.state] ?? ''}</span><div><span class="sr">${esc(m.next.state)}: </span>${esc(m.next.why)}<small>The agent’s view ${esc(ago((Date.now() - m.next.at) / 1000))}</small></div></div>`
    : m.status === 'active' ? '<div class="next wait"><span class="next-icon">…</span><div>The agent has not looked at this yet.</div></div>' : '';
  return `<article class="card mandate">
    <div class="mandate-top">
      <div><div class="mandate-title">${esc(m.title)}</div><div class="muted" style="font-size:13.5px">${esc(m.intent.text)}</div></div>
      <span class="status ${esc(m.status)}"><span aria-hidden="true">${icon}</span>${esc(label)}</span>
    </div>
    <div class="progress" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.round(done * 100)}"><span style="width:${Math.min(100, done * 100).toFixed(1)}%"></span></div>
    <div class="progress-label"><span class="num">${esc(amount(m.spent, sell))} of ${esc(amount(m.mandate.maxSell, sell))} executed</span><span>${fills} execution${fills === 1 ? '' : 's'}</span></div>
    ${next}
    <details data-digest="${esc(m.digest)}" ${state.open.has(m.digest) ? 'open' : ''}>
      <summary>Terms, worst case and the signed record</summary>
      <dl class="terms">${m.terms.map((t) => `<dt>${esc(t.label)}</dt><dd>${esc(t.value)}</dd>`).join('')}
        <dt>Version</dt><dd class="num">${esc(m.mandate.version)}</dd>
        <dt>Mandate hash</dt><dd class="mono" title="${esc(m.digest)}">${esc(short(m.digest))}</dd>
        <dt>Instruction hash</dt><dd class="mono" title="The hash of the instruction text above is part of what you signed: ${esc(m.mandate.intentHash)}">${esc(short(m.mandate.intentHash))}</dd>
      </dl>
      <div class="worst"><b>Worst case</b>${m.worstCase.map((w) => `<p>${esc(w)}</p>`).join('')}</div>
    </details>
    ${m.status === 'active' ? `<div class="mandate-actions">
      <button class="btn small" data-action="change" data-digest="${esc(m.digest)}" data-title="${esc(m.title)}">Change</button>
      <button class="btn small" data-action="cancel" data-digest="${esc(m.digest)}">Cancel</button>
    </div>` : ''}
  </article>`;
}

function panelMandates() {
  if (!state.owner) return '<div class="card empty">Connect a wallet to see your mandates. The public ledger and the market are open to everyone.</div>';
  const list = state.account?.mandates ?? [];
  if (!list.length) return '<div class="card empty">No mandates yet. Tell the agent what you want on the left; it will draft one for you to sign.</div>';
  const rank = { active: 0, done: 1, replaced: 2, cancelled: 3, expired: 4 };
  return [...list].sort((a, b) => (rank[a.status] - rank[b.status]) || b.createdAt - a.createdAt).map(mandateHtml).join('');
}

function fillsTable(fills, withOwner) {
  if (!fills.length) return '<div class="empty">No executions yet.</div>';
  const quote = state.config.tokens.find((t) => t.quote);
  return `<div class="table-wrap"><table>
    <thead><tr><th>Time</th>${withOwner ? '<th>Wallet</th>' : ''}<th>Trade</th><th class="r">Price</th><th class="r" title="How the execution compares with the reference price at that moment. Positive is better for the owner.">vs ${esc(state.config.referenceShort)}</th><th>Executed by</th><th>Transaction</th></tr></thead>
    <tbody>${fills.map((f) => {
      const sell = tokenAt(f.sellToken);
      const buy = tokenAt(f.buyToken);
      return `<tr>
        <td class="num">${esc(when(f.time))}</td>
        ${withOwner ? `<td class="mono">${esc(short(f.owner))}</td>` : ''}
        <td class="num">${esc(amount(f.sold, sell))} → ${esc(amount(f.owner.toLowerCase() === f.executor.toLowerCase() ? BigInt(f.ownerOut) + BigInt(f.fee) : f.ownerOut, buy))}</td>
        <td class="r num">${f.price === null ? '—' : `${esc(num(f.price))} ${esc(quote?.symbol ?? '')}`}</td>
        <td class="r">${pct(f.edgeBps)}</td>
        <td>${esc(who(f.executor))}</td>
        <td>${txLink(f.tx)}</td>
      </tr>`;
    }).join('')}</tbody></table></div>`;
}

function panelPositions() {
  if (!state.owner) return '<div class="card empty">Connect a wallet to see positions and profit and loss.</div>';
  const a = state.account;
  if (!a) return '<div class="card empty">Reading…</div>';
  const p = a.pnl;
  const t = p.totals;
  const graded = t.gradedVolume > 0 ? `on ${money(t.gradedVolume)} ${p.quote} of graded volume` : 'no graded executions yet';
  const assets = p.assets.length
    ? `<div class="table-wrap"><table>
      <thead><tr><th>Asset</th><th class="r">Bought</th><th class="r">Sold</th><th class="r" title="What these trades bought and have not sold again">Still held</th><th class="r">Average cost</th><th class="r">Value now</th><th class="r">Unrealized</th><th class="r">Realized</th></tr></thead>
      <tbody>${p.assets.map((x) => `<tr>
        <td>${esc(x.asset)}</td><td class="r num">${esc(num(x.bought))}</td><td class="r num">${esc(num(x.sold))}</td><td class="r num">${esc(num(x.position))}</td>
        <td class="r num">${esc(x.avgCost === null ? '—' : money(x.avgCost))}</td><td class="r num">${esc(money(x.value))}</td><td class="r">${gain(x.unrealized)}</td><td class="r">${gain(x.realized)}</td>
      </tr>`).join('')}</tbody></table></div>
      <div class="chart-caption">Profit and loss is counted on what these mandates bought. Selling tokens you already held has no cost to compare with, so it shows under Sold only.</div>`
    : '<div class="empty">Nothing traded through Dojang yet.</div>';
  // The wallet valued at reference prices: this is where the position actually is.
  const prices = Object.fromEntries((state.market?.snapshot?.pools ?? []).map((x) => [x.asset, x.refPrice ?? x.price]));
  const priceOf = (x) => (token(x.symbol)?.quote ? 1 : prices[x.symbol]);
  // HSK itself is worth what its wrapped form is, one for one.
  const wrapped = state.config.tokens.find((x) => x.wrapped);
  const hskPrice = wrapped ? prices[wrapped.symbol] : undefined;
  const unpriced = a.tokens.filter((x) => BigInt(x.balance) > 0n && priceOf(x) === undefined).map((x) => x.symbol);
  if (Number(a.native) > 0 && hskPrice === undefined) unpriced.push('HSK');
  const worth = a.tokens.reduce((sum, x) => sum + units(x.balance, x.decimals) * (priceOf(x) ?? 0), 0) + Number(a.native) * (hskPrice ?? 0);
  return `<div class="tiles">
      <div class="tile"><div class="tile-label">Wallet value</div><div class="tile-value num">${esc(money(worth))}</div><div class="tile-sub">${esc(p.quote)}, all of it in your own wallet${unpriced.length ? `. Not counted, for lack of a price: ${esc(unpriced.join(', '))}` : ''}</div></div>
      <div class="tile"><div class="tile-label">Executions</div><div class="tile-value num">${t.fills}</div><div class="tile-sub">${esc(money(t.volume))} ${esc(p.quote)} traded</div></div>
      <div class="tile"><div class="tile-label">Unrealized</div><div class="tile-value">${gain(t.unrealized)}</div><div class="tile-sub">${esc(p.quote)}, at the current reference price</div></div>
      <div class="tile"><div class="tile-label">Realized</div><div class="tile-value">${gain(t.realized)}</div><div class="tile-sub">${esc(p.quote)}, at average cost</div></div>
      <div class="tile"><div class="tile-label">Against the reference at execution</div><div class="tile-value">${gain(t.edgeValue)}</div><div class="tile-sub">${esc(p.quote)}, ${esc(graded)}</div></div>
      <div class="tile"><div class="tile-label">Executor fees paid</div><div class="tile-value num">${esc(money(t.feesPaid))}</div><div class="tile-sub">${esc(p.quote)}</div></div>
    </div>
    <div class="card" style="margin-bottom:14px"><div class="card-head"><h2 class="card-title">Positions built by your mandates</h2></div><div class="pad">${assets}</div></div>
    <div class="card"><div class="card-head"><h2 class="card-title">Your executions</h2></div><div class="pad">${fillsTable(a.fills, false)}</div></div>`;
}

function chartHtml(asset) {
  const points = (state.market?.history?.[asset] ?? []).filter((p) => p.ref);
  if (points.length < 3) return '<div class="chart-caption">Collecting prices…</div>';
  const gaps = points.map((p) => (p.pool / p.ref - 1) * 100);
  const low = Math.min(...gaps);
  const high = Math.max(...gaps);
  const lo = Math.min(0, low);
  const hi = Math.max(0, high);
  const sign = (g) => `${g >= 0 ? '+' : '−'}${Math.abs(g).toFixed(2)}%`;
  const pad = Math.max(0.05, (hi - lo) * 0.12);
  const y = (g) => 96 - ((g - (lo - pad)) / (hi - lo + 2 * pad)) * 96;
  const x = (i) => (i / (points.length - 1)) * 320;
  const path = gaps.map((g, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(g).toFixed(1)}`).join('');
  const minutes = Math.max(1, Math.round((points[points.length - 1].t - points[0].t) / 60000));
  return `<div class="chart" data-chart="${esc(asset)}">
    <svg viewBox="0 0 320 96" preserveAspectRatio="none" role="img" aria-label="Pool price relative to the reference over the last ${minutes} minutes">
      <line x1="0" x2="320" y1="${y(0).toFixed(1)}" y2="${y(0).toFixed(1)}" stroke="var(--line)" stroke-width="1" stroke-dasharray="3 3" vector-effect="non-scaling-stroke"/>
      <path d="${path}" fill="none" stroke="var(--ink)" stroke-width="2" stroke-linejoin="round" vector-effect="non-scaling-stroke"/>
      <line class="cross" x1="0" x2="0" y1="0" y2="96" stroke="var(--ink-3)" stroke-width="1" vector-effect="non-scaling-stroke" visibility="hidden"/>
    </svg>
    <div class="chart-tip"></div>
    <div class="chart-caption">Pool against the reference over the last ${minutes} min: between ${sign(low)} and ${sign(high)}. The dashed line marks equal prices.</div>
  </div>`;
}

function poolsHtml() {
  const snap = state.market?.snapshot;
  if (!snap) return '<div class="card empty">Reading the pools…</div>';
  const now = state.market.chainTime;
  return `<div class="pools">${snap.pools.map((p) => {
    const sources = p.reference?.sources?.length ? p.reference.sources.join(', ') : null;
    const short_ = state.config.referenceShort;
    const refLabel = p.refKind === 'exchange' ? 'Exchanges, median' : short_.charAt(0).toUpperCase() + short_.slice(1);
    const where = p.refKind === 'exchange' ? 'on exchanges' : p.refKind === 'sibling' ? `in ${short_}` : 'on average over 30 minutes';
    const verdict = p.gapBps === null ? 'No reliable reference price right now' : `${p.asset} costs ${Math.abs(p.gapBps / 100).toFixed(2)}% ${p.gapBps >= 0 ? 'more' : 'less'} in this pool than ${where}`;
    // A pool that could not be read keeps its last figures; the agent does not act on them.
    const behind = Math.round((snap.at - p.at) / 1000);
    return `<div class="card pool">
      ${behind > 0 ? `<div class="warning">This pool could not be read for the last ${behind} s. These are the last figures seen; the agent does not act on them.</div>` : ''}
      <div class="pool-head"><span class="pool-asset">${esc(p.asset)} / ${esc(p.quote.symbol)}</span><span class="muted" style="font-size:13px">fee ${(p.fee / 10000).toFixed(2)}%</span></div>
      <div class="pool-gap">${pct(p.gapBps)}</div>
      <div class="muted" style="font-size:13.5px">${esc(verdict)}</div>
      <div class="pool-rows num">
        <span>HSKSwap pool</span><span>${esc(num(p.price))}</span>
        <span>${esc(refLabel)}</span><span>${esc(num(p.refPrice))}</span>
        <span>Pool, 30-min average</span><span>${p.twapPrice === null ? 'not enough history' : esc(num(p.twapPrice))}</span>
        <span>Pool price last moved</span><span>${esc(ago(now - p.lastTouched))}</span>
        ${sources ? `<span>Sources</span><span style="font-size:12.5px">${esc(sources)}</span>` : ''}
      </div>
      ${chartHtml(p.asset)}
    </div>`;
  }).join('')}</div>`;
}

function forkBoxHtml() {
  if (!state.config.devWallet) return '';
  const assets = state.config.tokens.filter((t) => !t.quote).map((t) => `<option>${esc(t.symbol)}</option>`).join('');
  return `<div class="forkbox">
    <h3>Fork controls: this is a private copy of the chain</h3>
    <p>These stand in for what the real market and the clock do by themselves. A second trader buys or sells in the pool, or time passes. They exist only on a local fork.</p>
    <div class="forkrow"><label for="fk-asset">Another trader</label>
      <select id="fk-dir"><option value="down">sells</option><option value="up">buys</option></select>
      <select id="fk-asset">${assets}</select>
      <label for="fk-usd">worth</label><input id="fk-usd" value="600" inputmode="decimal"> <span>USDT in the pool</span>
      <button class="btn small" data-action="fork-move">Trade</button></div>
    <div class="forkrow"><label>Let time pass</label>
      <button class="btn small" data-action="fork-skip" data-seconds="300">5 minutes</button>
      <button class="btn small" data-action="fork-skip" data-seconds="1800">30 minutes</button>
      <button class="btn small" data-action="fork-skip" data-seconds="3600">1 hour</button>
      <span id="fk-status" class="muted"></span></div>
  </div>`;
}

function panelLedger() {
  const log = state.log.length
    ? `<ul class="log">${state.log.slice(0, 40).map((l) => `<li><time>${esc(new Date(l.t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }))}</time><span class="${esc(l.level)}">${esc(l.text)} ${l.tx ? txLink(l.tx) : ''}</span></li>`).join('')}</ul>`
    : '<div class="empty">The agent has nothing to report yet.</div>';
  return `<div class="card" style="margin-bottom:14px"><div class="card-head"><h2 class="card-title">Executions, read from the chain</h2><span class="muted" style="font-size:13px">contract <span class="mono" title="${esc(state.config.dojang)}">${esc(short(state.config.dojang))}</span></span></div><div class="pad">${fillsTable(state.fills, true)}</div></div>
    <div class="card"><div class="card-head"><h2 class="card-title">What the agent did and why</h2></div><div class="pad">${log}</div></div>`;
}

function renderPanel() {
  const panel = $('#panel');
  for (const tab of document.querySelectorAll('.tab')) tab.setAttribute('aria-selected', String(tab.dataset.tab === state.tab));
  $('#count-mandates').textContent = state.account ? ` ${state.account.mandates.filter((m) => m.status === 'active').length}` : '';
  $('#count-ledger').textContent = state.fills.length ? ` ${state.fills.length}` : '';
  if (state.tab === 'market') {
    // The fork controls hold what the user typed, so they are built once and left alone.
    if (!$('#pools', panel)) panel.innerHTML = `<div id="pools"></div>${forkBoxHtml()}`;
    $('#pools', panel).innerHTML = poolsHtml();
    return;
  }
  panel.innerHTML = state.tab === 'mandates' ? panelMandates() : state.tab === 'positions' ? panelPositions() : panelLedger();
}

function setTab(tab) {
  state.tab = tab;
  $('#panel').innerHTML = '';
  renderPanel();
}

// ------------------------------------------------------------------ allowance dialog

const allowanceDialog = $('#allowance');

function openAllowance(symbol, suggested) {
  if (!state.owner) return connect();
  const select = $('#al-token');
  select.innerHTML = state.config.tokens.map((t) => `<option ${t.symbol === symbol ? 'selected' : ''}>${esc(t.symbol)}</option>`).join('');
  const held = state.account?.tokens.find((t) => t.symbol === symbol);
  $('#al-amount').value = suggested ?? (held ? Math.min(units(held.balance, held.decimals), symbol === 'USDT' ? 500 : units(held.balance, held.decimals)) : '');
  $('#al-error').hidden = true;
  $('#al-steps').innerHTML = '';
  $('#al-submit').disabled = false;
  allowanceDialog.showModal();
}

// The amount on screen was meant for the token the dialog opened with. Carried over to another
// token it would be a different sum of money altogether, so it is cleared and asked for again.
$('#al-token').addEventListener('change', () => {
  $('#al-amount').value = '';
  $('#al-steps').innerHTML = '';
  $('#al-error').hidden = true;
  $('#al-amount').focus();
});

async function submitAllowance(event) {
  event.preventDefault();
  const steps = $('#al-steps');
  const error = $('#al-error');
  const button = $('#al-submit');
  error.hidden = true;
  button.disabled = true;
  const show = (items) => { steps.innerHTML = items.map(([cls, text]) => `<li class="${cls}"><span aria-hidden="true">${cls === 'ok' ? '✓' : cls === 'now' ? '▶' : '·'}</span>${esc(text)}</li>`).join(''); };
  // An allowance does not name its owner: whoever signs it has granted it. So every step below is
  // tied to the account the dialog was opened for, and stops if the wallet has moved on.
  const flow = session();
  try {
    const symbol = $('#al-token').value;
    const draft = await api('/api/allowance/draft', { owner: flow.owner, token: symbol, amount: $('#al-amount').value, days: Number($('#al-days').value) });
    flow.check();
    const approve = `Approve Permit2 for ${symbol} (one transaction, once per token)`;
    const sign = 'Sign the allowance (free)';
    if (draft.approveTx) {
      show([['now', approve], ['', sign]]);
      await sendTx(draft.approveTx, flow.owner);
      flow.check();
    }
    show([...(draft.approveTx ? [['ok', approve]] : []), ['now', sign]]);
    const signature = await signTyped(draft.typedData, flow.owner);
    flow.check();
    await api('/api/allowance', { owner: flow.owner, permit: draft.permit, signature });
    allowanceDialog.close();
    await refresh();
    renderThread();
  } catch (e) {
    error.textContent = friendly(e);
    error.hidden = false;
  }
  button.disabled = false;
}

/** Turn HSK into its wrapped form, which is what the pools trade. A plain transaction from the wallet. */
async function wrap(symbol) {
  const text = prompt(`How much HSK to wrap into ${symbol}? It is one for one, and stays in your wallet.`, '1');
  if (!text) return;
  const match = /^(\d+)(?:\.(\d{1,18}))?$/.exec(text.trim());
  if (!match) {
    state.thread.push({ role: 'note', text: 'Give a plain number, for example 2.5.' });
    return renderThread();
  }
  const wei = BigInt(match[1]) * 10n ** 18n + BigInt((match[2] ?? '').padEnd(18, '0') || '0');
  try {
    await sendTx({ to: token(symbol).address, data: '0xd0e30db0', value: `0x${wei.toString(16)}` }, state.owner);
  } catch (e) {
    state.thread.push({ role: 'note', text: friendly(e) });
    renderThread();
  }
  refresh();
}

/**
 * End Dojang's allowance for a token, from the wallet. Up to two transactions to Permit2: one voids an
 * allowance that was signed and not used yet, so that signature cannot bring an allowance back, and
 * one zeroes what is on chain. The agent may be acting on the old state at the same moment, so the
 * chain is read again after each round until there is nothing left to end.
 */
async function lockdown(symbol, all = false) {
  const flow = session();
  // `all` voids the signature numbers even when nothing is known to be signed: for an allowance
  // signed elsewhere, or one this server never received. It is asked for until it has been done.
  let voided = false;
  let failed = null;
  try {
    for (let round = 0; round < 3; round++) {
      const { txs } = await api('/api/allowance/end-draft', { owner: flow.owner, token: symbol, all: all && !voided });
      if (!txs.length) break;
      if (round === 0) {
        const steps = txs.map((t, i) => `${i + 1}. ${t.what}`).join('\n');
        if (!confirm(`End Dojang's ${symbol} allowance? Your mandates that sell ${symbol} stop executing until you set a new one.\n\nYour wallet will send:\n${steps}`)) return;
      }
      failed = null;
      for (const tx of txs) {
        try {
          flow.check();
          await sendTx(tx, flow.owner);
          if (tx.kind === 'void') voided = true;
        } catch (e) {
          if (e?.code === 4001 || !flow.same()) throw e; // declined in the wallet, or another account: stop asking
          failed = e; // the allowance may have changed under us; look again
          break;
        }
      }
    }
    const left = await api('/api/allowance/end-draft', { owner: flow.owner, token: symbol, all: all && !voided });
    // Nothing is reported as ended unless it is. A step that failed is said, with the reason the wallet gave.
    if (left.txs.length) {
      state.thread.push({ role: 'note', text: `The ${symbol} allowance is not fully ended${failed ? `: ${friendly(failed)}` : ''}. Still to do: ${left.txs.map((t) => t.what).join('; ')}. Press "${all ? 'Void unused signatures' : 'End now'}" once more.` });
    }
  } catch (e) {
    state.thread.push({ role: 'note', text: friendly(e) });
  }
  renderThread();
  refresh();
}

// ------------------------------------------------------------------ wallet connection and refresh

async function connect() {
  try {
    const accounts = await wallet.request('eth_requestAccounts');
    if (!accounts?.length) return false;
    await ensureChain();
    state.owner = accounts[0];
    state.account = null;
    renderHeader();
    renderStrip();
    await refresh();
    renderThread();
    return true;
  } catch (e) {
    state.thread.push({ role: 'note', text: friendly(e) });
    renderThread();
    return false;
  }
}

let refreshing = false;
async function refresh() {
  if (refreshing) return;
  refreshing = true;
  const epoch = state.epoch;
  const owner = state.owner;
  try {
    const [market, fills, log, account, config] = await Promise.all([
      api('/api/market'),
      api('/api/fills'),
      api(`/api/log${owner ? `?owner=${owner}` : ''}`),
      owner ? api(`/api/account?owner=${owner}`) : null,
      api('/api/config'),
    ]);
    // The wallet changed account while this was on its way: what came back belongs to the other one.
    if (epoch !== state.epoch) {
      refreshing = false;
      return refresh();
    }
    state.market = market;
    state.fills = fills.fills;
    state.log = log.log;
    state.config = config;
    if (account) state.account = account;
    renderHeader();
    renderStrip();
    renderPanel();
    if (!state.thread.length) renderSuggest();
  } catch (e) {
    $('#net').textContent = 'engine unreachable';
  }
  refreshing = false;
}

// ------------------------------------------------------------------ events

document.addEventListener('click', async (event) => {
  const el = event.target.closest('[data-action], [data-tab]');
  if (!el) return;
  if (el.dataset.tab) return setTab(el.dataset.tab);
  switch (el.dataset.action) {
    case 'connect':
      if (!state.owner) await connect();
      break;
    case 'suggest':
      $('#say').value = el.textContent;
      $('#say').focus();
      break;
    case 'sign-card':
      await signCard(el.dataset.id);
      break;
    case 'revoke-card':
      await revokeCard(el.dataset.id);
      break;
    case 'allowance':
      openAllowance(el.dataset.token, el.dataset.amount);
      break;
    case 'close-allowance':
      allowanceDialog.close();
      break;
    case 'lockdown':
      await lockdown(el.dataset.token);
      break;
    case 'void-signatures': {
      const symbol = $('#al-token').value;
      allowanceDialog.close();
      await lockdown(symbol, true);
      break;
    }
    case 'wrap':
      await wrap(el.dataset.token);
      break;
    case 'cancel':
      await cancelMandate(el.dataset.digest);
      break;
    case 'change':
      // Which mandate is meant goes with the next message by its hash, not by its name: two mandates
      // can carry the same title, and a name typed slightly wrong would match none.
      state.changing = { digest: el.dataset.digest, title: el.dataset.title };
      renderSuggest();
      $('#say').value = '';
      $('#say').placeholder = 'The new terms in full, for example: buy 100 USDT of WBTC at 59,000 or lower';
      $('#say').focus();
      break;
    case 'stop-changing':
      state.changing = null;
      renderSuggest();
      break;
    case 'examples':
      state.examples = true;
      renderSuggest();
      break;
    case 'fork-move': {
      const status = $('#fk-status');
      el.disabled = true;
      try {
        const r = await api('/api/dev/move', { asset: $('#fk-asset').value, direction: $('#fk-dir').value, usd: Number($('#fk-usd').value) });
        status.textContent = `Done. The pool is now at ${num(r.price)}.`;
      } catch (e) {
        status.textContent = friendly(e);
      }
      el.disabled = false;
      refresh();
      break;
    }
    case 'fork-skip': {
      const status = $('#fk-status');
      el.disabled = true;
      try {
        await api('/api/dev/skip', { seconds: Number(el.dataset.seconds) });
        status.textContent = `Done. ${el.textContent} passed on the fork.`;
      } catch (e) {
        status.textContent = friendly(e);
      }
      el.disabled = false;
      refresh();
      break;
    }
  }
});

document.addEventListener('toggle', (event) => {
  const digest = event.target.dataset?.digest;
  if (!digest) return;
  if (event.target.open) state.open.add(digest);
  else state.open.delete(digest);
}, true);

$('#composer').addEventListener('submit', (event) => {
  event.preventDefault();
  const box = $('#say');
  const text = box.value;
  box.value = '';
  box.style.height = '';
  say(text);
});
$('#say').addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    $('#composer').requestSubmit();
  }
});
$('#say').addEventListener('input', (event) => {
  event.target.style.height = '';
  event.target.style.height = `${Math.min(120, event.target.scrollHeight)}px`;
});
$('#allowance-form').addEventListener('submit', submitAllowance);

// Chart hover: the nearest reading under the pointer.
document.addEventListener('mousemove', (event) => {
  const chart = event.target.closest?.('.chart');
  for (const other of document.querySelectorAll('.chart')) {
    if (other !== chart) {
      $('.chart-tip', other).style.display = 'none';
      $('.cross', other)?.setAttribute('visibility', 'hidden');
    }
  }
  if (!chart) return;
  const points = (state.market?.history?.[chart.dataset.chart] ?? []).filter((p) => p.ref);
  const svg = $('svg', chart);
  const box = svg.getBoundingClientRect();
  if (points.length < 3 || event.clientY > box.bottom) return;
  const fraction = Math.min(1, Math.max(0, (event.clientX - box.left) / box.width));
  const i = Math.round(fraction * (points.length - 1));
  const p = points[i];
  const gap = (p.pool / p.ref - 1) * 100;
  const tip = $('.chart-tip', chart);
  tip.style.display = 'block';
  tip.style.left = `${(i / (points.length - 1)) * box.width}px`;
  tip.style.top = '0px';
  tip.textContent = `${new Date(p.t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })} · pool ${num(p.pool)} · reference ${num(p.ref)} · ${gap >= 0 ? '+' : '−'}${Math.abs(gap).toFixed(2)}%`;
  const cross = $('.cross', chart);
  cross.setAttribute('x1', String((i / (points.length - 1)) * 320));
  cross.setAttribute('x2', String((i / (points.length - 1)) * 320));
  cross.setAttribute('visibility', 'visible');
});

if (window.ethereum?.on) {
  window.ethereum.on('accountsChanged', (accounts) => {
    if (state.config?.devWallet) return;
    state.owner = accounts[0] ?? null;
    state.account = null;
    state.epoch++;
    // A draft is one wallet's mandate. On another account it must not stay signable.
    for (const card of state.cards.values()) if (card.status !== 'signed') card.status = 'stale';
    if (allowanceDialog.open) allowanceDialog.close();
    renderHeader();
    renderStrip();
    renderThread();
    renderPanel();
    refresh();
  });
}

// ------------------------------------------------------------------ start

(async function start() {
  try {
    state.config = await api('/api/config');
  } catch {
    // Served without its engine (a static host such as GitHub Pages, or the engine is down). The
    // page says what it is and where to go, rather than sit there waiting.
    $('#net').textContent = 'no engine here';
    $('#say').disabled = true;
    $('#composer button').disabled = true;
    $('#thread').innerHTML = '<div class="msg bot">This is the Dojang app. It works together with the Dojang engine, and no engine is running at this address. To try it, run it yourself: the repository shows how, in two minutes, on a private copy of the chain.</div>';
    $('#panel').innerHTML = '<div class="card empty">What needs no engine is the <a href="ledger.html">public ledger</a>: the contract\'s executions, read from the chain by your own browser. The source is at <a href="https://github.com/EscapedShark/dojang">github.com/EscapedShark/dojang</a>.</div>';
    return;
  }
  renderHeader();
  renderStrip();
  renderThread();
  renderPanel();
  await refresh();
  renderSuggest();
  setInterval(refresh, 4000);
})();
