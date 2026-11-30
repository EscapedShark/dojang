# Dojang 도장

**Sign, don't deposit.** A trading agent for [HSKSwap](https://app.hskswap.com) on HSK Chain that gets your signature, not your funds.

Every trading agent we looked at asks you to deposit into a vault that the agent, or its owner, controls. Dojang asks for a signature instead. You sign a *mandate*: what may be sold for what, how much, how often, at what price, until when. Your tokens stay in your own wallet. For each trade, one contract pulls exactly the amount being sold, swaps it in the HSKSwap pool, and sends what was bought straight back to you, in the same transaction. Anything outside the mandate reverts.

A *dojang* is the personal seal Koreans stamp on a document instead of signing it.

Built for the HSK Chain Horizon Hackathon · Seoul, Track 1 (AI Agent Trading).

![The Dojang web app on a local fork of HSK mainnet: on the left a stop-loss drafted from one sentence, with its terms; on the right the wallet, what Dojang may pull from it, and a scheduled purchase the agent has completed](docs/app.jpg)

## What is different

| | A vault agent | Dojang |
|---|---|---|
| Where your funds are | In a contract someone else controls | In your wallet, until the instant of each trade |
| Who it serves | One owner per vault | Any number of wallets, one contract, no admin |
| What the agent can do | Whatever the vault's code and keys allow | Only what you signed, and the worst case is shown before you sign |
| Changing your mind | A transaction to the vault | A new signature. No gas |
| If the agent disappears | Funds wait for an owner action | Nothing to recover. Limit and stop orders can be executed by anyone who has the signed mandate, which the API publishes for exactly these |

HSKSwap has no limit orders and no stop orders. A mandate that names no agent is exactly that: an order anyone may execute once its terms are met, for a small fee you cap.

## How a trade happens

```mermaid
sequenceDiagram
    autonumber
    actor Owner
    participant Agent as Agent (or anyone)
    participant Dojang as Dojang contract
    participant Permit2
    participant Pool as HSKSwap pool
    Owner->>Agent: "Buy 90 USDT of WETH in 3 slices" (chat)
    Agent-->>Owner: draft mandate + its worst case
    Owner->>Agent: signature of the mandate, signature of a capped, expiring allowance
    Note over Owner: funds are still in the wallet
    Agent->>Dojang: fill(mandate, signature, amount)
    Dojang->>Dojang: check signature, version, budget, pace, dates, who is calling
    Dojang->>Pool: swap
    Pool->>Dojang: callback: pay me
    Dojang->>Permit2: move exactly `amount` from the owner to the pool
    Pool-->>Dojang: tokens bought
    Dojang->>Dojang: check price floor, price band, balances actually moved
    Dojang-->>Owner: tokens bought, minus the executor fee
```

If any check fails the whole transaction reverts and nothing has moved.

## What you can ask for

Say it in the chat, in English, 中文 or 한국어. The agent drafts; you sign.

| Mandate | What it does | Who executes |
|---|---|---|
| Limit | Buy at a price or lower, sell at a price or higher | Anyone |
| Patient order | Starts better than the market and relaxes over hours, so it can execute as soon as the pool offers the going price | Anyone |
| Scheduled (DCA) | The same amount at an interval, optionally never above (or below) a price. The agent may wait a little within each interval for the pool to be cheaper than exchanges | The agent, or anyone |
| Lag capture | Trades only when the pool is out of line with exchanges by a margin you set, pool fee included | The agent |
| Stop-loss | Sells if the price falls to a level, never below a floor. The agent acts as soon as exchanges trade at the stop; if the agent is gone, anyone may act once the pool's own average price confirms. Where there is no exchange price (the test network), the stop is open to anyone and the pool's average is the only trigger | The agent, then anyone |

"Position size, trade frequency, risk appetite and target assets" are the fields of a mandate. Adjusting one means signing a replacement; the old version stops as soon as the new one is on chain, and the agent puts it there for you (a few times per wallet per day; beyond that, from your wallet).

The built-in parser reads these sentences without a language model, and it reads them strictly: every number has to say what it is (100 USDT, 0.002 WBTC, at 59,000, never below 57,000, 4 times, for 6 hours). A number it cannot place is not dropped. The sentence is refused, and the reply says which number.

## What the contract enforces

[`contracts/src/Dojang.sol`](contracts/src/Dojang.sol) has no owner, no admin, no upgrade path and no pause. A fill leaves nothing behind in it. For every execution it checks, on chain:

- the owner's EIP-712 signature over the whole mandate (EOA or ERC-1271 wallet);
- who is calling: the named agent, or anyone if no agent is named, or anyone once the pool's time-weighted price has crossed the mandate's trigger;
- the total budget, the most and the least per execution (the final remainder may be smaller than the least), and the minimum time between executions;
- that the mandate is the one in force for its series: a series carries one mandate at a time, and a newer version or a cancellation retires the rest;
- the validity dates;
- the price: a floor on what the owner receives per unit sold (fixed or moving linearly), and/or a band below the pool's own time-weighted price that the swap may not push the price out of, against the owner;
- the executor fee, capped by the mandate and by a hard 1% ceiling;
- the executor's own promise: whoever executes may state the least the owner must receive from this execution, and the contract holds them to it. Our agent states one wherever it decided on a margin (lag capture, and a scheduled trade executed early), so such a trade cannot land below the margin it was decided on;
- the owner's balances before and after: no more than the amount sold left the wallet, and everything the execution reports as paid arrived.

A mandate with no price protection at all is rejected. On top of the mandate sits the Permit2 allowance, enforced by Uniswap's canonical Permit2 and not by our code: a cap and an expiry on everything Dojang can pull under that allowance, which the owner can end from the wallet, in Permit2 itself, without involving Dojang. (Ending it takes two calls there: one voids an allowance that is signed and not yet used, one zeroes what is on chain. The app sends both.)

What this does **not** protect against is written down in [`docs/SECURITY.md`](docs/SECURITY.md).

## Try it in two minutes

You need Node 22.18 or newer and [Foundry](https://getfoundry.sh).

```bash
git clone --recurse-submodules https://github.com/EscapedShark/dojang.git && cd dojang
npm install
npm run fork
```

Open <http://localhost:8788>. `npm run fork` starts a private copy of HSK mainnet on your machine (the real Permit2, the real HSKSwap pools, live exchange prices), deploys the contract there, and starts the agent. Click **Use the demo wallet**, pick one of the suggested requests, set an allowance, sign, and watch the agent execute. The Market tab has two controls that exist only on a fork: let another trader move the pool, and let time pass.

Nothing on the fork touches the real chain. It runs under a chain id of its own, so a real wallet cannot be mistaken for it, and every key it uses comes from Foundry's public test mnemonic.

## How the brief is covered

| The brief asks for | Where it is |
|---|---|
| Monitor markets | [`engine/src/market.ts`](engine/src/market.ts): every pool's price, 30-minute average, liquidity and when its price last moved, each tick. [`engine/src/reference.ts`](engine/src/reference.ts): the median of up to six exchanges (four for HSK), used only when at least two with a tight book agree |
| Analyze on-chain data, identify signals | The gap between pool and reference, stop levels, due slices; and on chain, the pool's time-weighted price is read by the contract itself |
| Execute orders autonomously | [`engine/src/keeper.ts`](engine/src/keeper.ts): each decision is simulated against the contract, looked at once more for a cancellation or stale prices, then sent. One loop serves every wallet |
| Spot arbitrage and spread opportunities in real time | Lag-capture mandates: the agent trades for you only when the pool is out of line. On the test network, where tokens have no exchange price, the same logic runs between two HSKSwap pools of the same pair |
| Sustained profitability | Each execution the engine sees as it happens is graded against the reference price at that moment (one with no reference price, or found later, is listed ungraded), and the sum is shown, gains and losses alike. A grade says how well a trade was executed; it is not a promise of profit |
| Strict risk controls and stop-loss rules | Enforced by the contract, not by the agent's good behaviour. Two-layer stop-loss. Outer cap and expiry in Permit2. Three ways to stop: cancel by signature, `revoke` on chain, end the allowance |
| A conversational interface with positions and P&L | The web app: chat on the left; mandates, positions and P&L, market and a public ledger on the right |
| Adjust size, frequency, risk appetite and target assets | Ask in the chat; the agent drafts a replacement mandate and you sign it |

## What has been checked, and where

| Claim | How it was checked |
|---|---|
| The contract does what it says | 47 Foundry tests against a fork of **HSK mainnet** at block 30,839,000: the real Permit2, factory, pools and tokens. The tests conjure balances and move the clock; nothing else about the real contracts is altered. `forge test` |
| Tokens that misbehave cannot short the owner or re-enter | 5 of those tests create a real pool on the forked factory for a token that takes a cut, overcharges, or calls back in |
| The whole system works end to end | [`engine/test/fork.e2e.ts`](engine/test/fork.e2e.ts) on a local mainnet fork, through the same HTTP API the page uses and a wallet that signs with a test key: signed allowance carried on chain by the first fill, scheduled buys, a stop-loss that holds while only the pool moves and executes once the pool's average confirms, replacing and cancelling by signature and through the chat, lowering and ending an allowance, what the API refuses, P&L. `npm run fork`, then `npm run test:fork` in a second terminal |
| The off-chain maths matches the contract, requests are read strictly, and limits are shown rounded against the reader | 24 unit tests, `npm test`. They include every example the help text gives, in English, Chinese and Korean, and a sweep of several hundred generated sentences in which every number must come out as the number that went in |
| The test-network configuration works | Run by hand on a local fork of **HSK testnet** (`FORK_OF=testnet npm run fork`), with a wallet holding the 1 HSK the faucet gives: the walk-through in [`docs/DEPLOY_zh.md`](docs/DEPLOY_zh.md), a scheduled sale and a purchase that captured the spread between the 0.30% and 0.05% WHSK/USDT pools. The deploy command was run there too, failing and succeeding |
| An outside look | Five reviews by a second AI model that was not told what we believed: the contract, then the contract and the engine, then the changed contract, then the whole project with its documents, then the fixes made after that. They found no way to forge a mandate, fake the pool's callback or exceed a budget. They did find a bug in revocation, a parser that more than once could draft something other than what was asked (a 60,000 USDT order from a 60 USDT request; the wrong asset when a sentence named two), and some fifty ways the agent, the API, the page or these documents could do or say other than what was signed. Each is listed in [`docs/SECURITY.md`](docs/SECURITY.md) with what was done about it, and what was left as it is and why. The last review was of code written the same day, and it found faults in it: expect more to be there. This is not a professional audit |

Not done yet, and labelled as such until it is: a deployment on the public test network or on mainnet; a run of the chat with a language model (it has only been run with the built-in rules); and a session with a real browser wallet. What a wallet is asked to sign was checked once against MetaMask's own signing library, and it produces the digests the contract expects, but adding the network, switching accounts and sending transactions through an extension have not been exercised.

A fill costs about 220,000 to 250,000 gas in the fork tests. At the roughly 500 gwei HSK Chain charged in late November 2026 that is about 0.12 HSK, or one US cent with HSK near $0.08.

## Run it on a public network

```bash
# 1. Deploy. This broadcasts with Foundry, then writes deployments/testnet.json (or mainnet.json)
#    once the chain confirms the contract is there. A failed broadcast leaves no record.
npm run deploy -- testnet --account <your keystore>

# 2. Configure. Copy .env.example to .env and fill in NETWORK and the agent's key.
cp .env.example .env

# 3. Start.
npm start
```

A step-by-step walk-through, in Chinese, is in [`docs/DEPLOY_zh.md`](docs/DEPLOY_zh.md).

The agent's key only pays gas and collects the executor fee. It cannot move anyone's funds outside a mandate, so it needs no more than a little HSK. Use a fresh key for it, never a wallet that holds anything.

Before it serves anything the engine checks the configured address: the code there must be this repository's contract, byte for byte, and it must be wired to this chain's Permit2 and pool factory. Otherwise it stops. Its state is kept per contract address, so a redeployment starts clean.

Without `AGENT_PRIVATE_KEY` the engine still runs: it watches, drafts, stores signed mandates and shows what it would do, and mandates that anyone may execute stay executable by others. `GET /api/mandate?digest=…` returns such a mandate with its signature and, while the owner's allowance is signed but not yet on chain, that signature as well, which is what `fillWithPermit` takes.

To stop the agent at once, create a file named `PAUSE` in its data folder (`data/<network>/PAUSE`). It keeps watching and sends nothing.

**A ledger anyone can check.** [`web/ledger.html`](web/ledger.html) is a page with no server behind it: the visitor's browser reads the contract's events from an HSK Chain node and lists every trade settled since the deployment block, plus what the contract holds right now of the tokens it trades (nothing). It checks that the node is on the right chain, and that what the node returns is what it should be before showing it. It finds the contract in `deployments/`, so once that file is committed it shows the live ledger at <https://escapedshark.github.io/dojang/web/ledger.html>, where GitHub Pages serves this repository as it is. Until a deployment is recorded the page says so.

The chat uses Claude when `ANTHROPIC_API_KEY` is set (model `claude-opus-5-5` unless `DOJANG_MODEL` says otherwise) and a built-in parser when it is not, or once the model has answered `DOJANG_CHAT_DAILY_LIMIT` messages in a day (500 unless set). Either way it can only read and draft: signing happens in your wallet.

## Layout

```
contracts/src/Dojang.sol        the settlement contract (under 500 lines, a fifth of them comments)
contracts/test/                 fork tests: behaviour, signatures, hostile tokens
contracts/script/Deploy.s.sol   deployment for HSK mainnet and testnet
engine/scripts/deploy.ts        broadcasts it, then records the address once the chain confirms it
engine/src/mandate.ts           the mandate, its EIP-712 form, the Permit2 allowance
engine/src/draft.ts             request in trading terms -> mandate + plain statement of the worst case
engine/src/market.ts            pools; reference.ts: exchange prices
engine/src/keeper.ts            the agent's loop: decide, simulate, execute, explain
engine/src/ledger.ts            fills from the chain, positions, profit and loss
engine/src/chat.ts              conversation: Claude with tools, or built-in rules
engine/src/api.ts               HTTP API and the web app
engine/scripts/fork.ts          the local fork with its demo wallet
web/                            the web app: plain HTML, CSS and JavaScript, no build step
web/ledger.html                 the public ledger: a static page that reads the chain by itself
index.html, .nojekyll           for GitHub Pages: the repository is served as static files and lands on the ledger
docs/SECURITY.md                what is enforced, what is not, and what the review found
docs/DEMO_SCRIPT.md             the demo video, shot by shot
docs/SUBMISSION.md              the text for the hackathon submission
```

## Limits

- The contract is new and unaudited. Sign small mandates with short lives, and keep the Permit2 allowance small too: it is the hard ceiling on what any bug here could cost you.
- The profit comes from the same place as for anyone trading these pools against exchanges: the pool lags. The pools are thin (at block 30,839,000 a 300 USDT trade moved the WBTC pool about 1.3%), so this works at small sizes only.
- A stop-loss needs someone to execute it. The agent does, and anyone else may; if nobody does, nothing happens. A stop has a floor, so in a fall that jumps past the floor it does not sell.
- A stop that names the agent trusts the agent to wait for the stop. The contract holds everyone else to the trigger, and holds the agent to the floor only. The card says so before you sign.
- The band and the trigger read the pool's own time-weighted price. On a pool that hardly trades, someone prepared to hold its price off-market for the whole window can move that average. A price floor does not depend on it.
- Until a replacement or cancellation is on chain, the old version can still execute. The agent stops executing it once it holds the newer signature, looks once more just before it builds the transaction, and stops handing the old version's signature out; anyone else who already has it may still use it. For certainty this instant, use `revoke` or end the allowance.
- The engine's API has no accounts. Anyone who knows a wallet's address can read that wallet's mandates and their terms there, before they execute. A mandate is public on chain from its first execution in any case; do not sign one whose terms must stay secret.
- A band without a floor bounds the pool's price after the trade, not every last unit: on amounts of a few token units, rounding inside the pool can cost more than its fee. Mandates drafted here carry a minimum size per execution for that reason.

## Licence

MIT. Depends on OpenZeppelin Contracts 5.6.1, forge-std, viem and, optionally, the Anthropic SDK.
