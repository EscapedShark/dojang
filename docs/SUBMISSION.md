# DoraHacks submission text

Copy each block into the matching field. Square brackets mark what to fill in once it exists; do not submit with a bracket left in.

## Name

Dojang

## One line

Sign, don't deposit: a trading agent for HSKSwap that trades from your own wallet, under a mandate you sign.

## Track

AI Agent Trading

## Links

- Repository: https://github.com/EscapedShark/dojang
- Demo video: [YouTube URL]
- Contract: [explorer URL of the deployed contract, or delete this line if it is not deployed yet]
- Live ledger: https://escapedshark.github.io/dojang/web/ledger.html [delete this line if the contract is not deployed when you submit: the page then has nothing to list]

## Description

### The problem

Most trading agents ask for the same thing first: deposit your funds into a vault we control. From then on, how safe you are depends on that vault's code, its keys, and whoever holds them.

### What Dojang does instead

Dojang never takes a deposit. You sign a **mandate**: what may be sold for what, how much in total and per trade, how often, at what price, and until when. You also sign a capped, expiring allowance through Uniswap's Permit2. Your tokens stay in your own wallet. For each trade, one contract pulls exactly the amount being sold, swaps it in the HSKSwap pool, and sends what was bought straight back to your wallet in the same transaction. If any term of the mandate is not met, the transaction reverts.

*Dojang* (도장) is the personal seal Koreans stamp on a document instead of signing it.

### What you can do with it

Tell the agent what you want in plain language, in English, Chinese or Korean. It drafts a mandate and states the worst case before you sign.

- **Limit and patient orders**, which HSKSwap does not have. Anyone may execute them once the pool reaches your price, for a small fee you cap.
- **Scheduled buying**, where the agent may wait a little within each interval for the pool to be cheaper than exchanges.
- **Lag capture**: HSKSwap's pools are thin and lag exchange prices. The agent trades for you only when the pool is out of line by a margin you set, pool fee included.
- **Stop-loss in two layers**: the agent sells as soon as exchanges trade at your stop, while the pool is still catching up. If the agent is offline, anyone may execute once the pool's own time-weighted price confirms the fall. The card says plainly which of the two the contract enforces and which you trust the agent for.

Position size, trade frequency, risk appetite and target assets are the fields of a mandate. To adjust one, ask in the chat and sign the replacement: a signature, no gas. The old version stops the moment the new one is on chain.

### Why it is new

The entries we looked at in this track follow one pattern: one owner, one vault, one agent. Dojang is wallet-native:

- **No custody.** The contract has no owner, no admin, no upgrade path, and keeps nothing between trades. The app shows its balance, read from the chain: nothing.
- **One contract for everyone.** Any number of wallets, any agent. A mandate names the agent allowed to execute it, or nobody, in which case anyone may.
- **The worst case is known before you sign.** The mandate's limits are enforced by our contract, and the amount at risk is capped a second time by the Permit2 allowance, in audited code that is not ours.
- **It gives HSKSwap limit and stop orders**, and every fill is a swap in an HSKSwap pool.
- **It has the shape of HSP.** In HashKey's settlement protocol the payer signs an authorization and a gateway executes it. Dojang applies the same shape to trading: the owner signs a mandate and an agent executes it.

### How the brief is covered

| The brief | Dojang |
|---|---|
| Monitor markets, analyze on-chain data | Pool price, 30-minute average and liquidity for every pool, each tick; the median of up to six exchanges, used only when two or more agree |
| Identify signals, execute autonomously | The gap between pool and exchanges, stop levels and due slices; each decision is simulated against the contract, then sent |
| Spot arbitrage and spread opportunities | Lag-capture mandates; on the test network, the spread between two HSKSwap pools of the same pair |
| Sustained profitability | Each execution is listed in public and, wherever a reference price exists at that moment, graded against it, gains and losses alike |
| Strict risk controls and stop-loss | Enforced by the contract: budget, pace, dates, price floor, price band, fee cap. Two-layer stop-loss. Three ways to stop: cancel by signature, revoke on chain, end the allowance |
| Conversational interface, positions and P&L | Chat with drafts to sign; mandates, positions and P&L, market, public ledger |
| Adjust size, frequency, risk appetite, assets | Ask in the chat; sign the replacement |

### What has been verified

- 47 contract tests run against a fork of HSK mainnet with the real Permit2, factory, pools and tokens. Five of them use tokens built to cheat (taking a cut, overcharging, re-entering).
- 24 unit tests for the off-chain side, including every example sentence of the built-in parser in English, Chinese and Korean, and several hundred generated ones.
- An end-to-end script drives the whole system on a local mainnet fork: a signed allowance carried on chain by the first fill, scheduled buys, a stop-loss, replacing and cancelling by signature, lowering and ending an allowance, P&L.
- The test-network configuration and the deployment command were rehearsed on a local fork of HSK testnet, with a wallet holding the 1 HSK the faucet gives.
- Five independent reviews by a second AI model (the contract, the contract and engine, the changed contract, the whole project with its documents, then the fixes) found one contract bug, a parser that could misread a request, and some fifty other points. Each is listed in the repository with what was done about it, and what was deliberately left and why. They are not a professional audit, and the README says so.
- [Deployed on HSK testnet at … with these transactions: … / Not yet deployed on a public network.]

### What comes next

A professional audit before anyone signs a mandate of real size; a public keeper set so open orders never depend on one operator; an MCP server so any agent can ask a user for a mandate.

### Built with

Solidity 0.8.34 (Foundry, OpenZeppelin 5.6.1), Uniswap Permit2, HSKSwap V3 pools, TypeScript on Node (viem), plain HTML/CSS/JavaScript, Claude for the conversation.
