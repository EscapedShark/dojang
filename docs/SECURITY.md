# What Dojang protects, and what it does not

Dojang's contract is new and has not been professionally audited. This page says what it enforces, what it assumes, where its protection ends, and what five outside reviews found.

## The owner's worst case, in three layers

1. **The wallet.** Tokens stay in the owner's wallet. Nothing is deposited, so there is no balance to steal from a contract, and nothing to withdraw if the project disappears.
2. **The Permit2 allowance.** Dojang moves tokens only through Uniswap's canonical Permit2 (`0x000000000022D473030F116dDEE9F6B43aC78BA3`). The owner signs an allowance for one token with a total amount and an expiry. Permit2 counts it down and refuses anything beyond it or after it. This limit is enforced by Permit2's code, not ours: if Dojang's contract were wrong in any way, the allowance is still the most that could leave the wallet. The owner can end it at any time in Permit2 itself, without touching Dojang. That takes two calls: `invalidateNonces` voids an allowance that is signed and not yet used (a signature cannot be taken back, only voided), and `lockdown` zeroes what is on chain. The app's "End now" sends both, the first one whether or not it knows of such a signature. Allowance signatures are numbered and only the next number can be used, so voiding one makes the one after it usable if someone signed that far ahead; "Void unused signatures" therefore skips a thousand numbers at once. A new allowance replaces the one before it; it does not add to it.
3. **The mandate.** Inside the allowance, each execution must satisfy the mandate the owner signed: tokens, pool, total, most and least per execution, time between executions, dates, price floor, price band, trigger, executor fee, who may execute.

The web app shows the worst case of a draft before it is signed. That text is computed from the mandate's own fields (`describe` in `engine/src/draft.ts`), not from what was asked for. Limits are rounded against the reader: an amount or price shown after "no more than" is rounded up, one shown after "no less than" is rounded down.

## Who can do what

| Party | Can | Cannot |
|---|---|---|
| The agent named in a mandate | Execute that mandate when it chooses, inside its limits, including before a trigger is met: a trigger binds everyone else, not the agent the owner names. Take a fee up to the mandate's cap. Ours follows the instruction the owner signed, and waits when it cannot tell whether the condition holds | Exceed any limit, trade another pair, send proceeds anywhere but the owner's wallet, touch the allowance beyond the mandate |
| Anyone | Execute a mandate that names no agent, or any mandate once its on-chain trigger is met; submit a signature the owner made (a newer version, a cancellation, a Permit2 allowance) | Execute an agent-only mandate; change, forge or replay a signature on another chain or deployment |
| Whoever deployed the contract | Nothing. There is no owner, admin, upgrade or pause | |
| Whoever runs the engine | Decide when to execute agent mandates, and choose not to; store signed mandates | Sign for an owner. The engine never sees an owner's key |
| The chat (model or rules) | Read the market and the account; prepare drafts | Sign, send transactions, or change a signed mandate |

## What is assumed

- **Permit2 and the HSKSwap factory are what they claim to be.** Both addresses are fixed at deployment. We checked Permit2's domain separator on HSK mainnet and testnet against the canonical formula.
- **The pool is found through the factory**, and the callback that pays for a swap accepts a call only from that pool, only while a fill is in progress, only once, and only for the exact amount being sold. The context lives in transient storage and is cleared before Permit2 is called.
- **Tokens move the amount they are told to.** This is measured, not trusted: the owner's balances are read before and after each fill, and the fill reverts if more than the amount sold left the wallet or less arrived than the fill reports as paid. Fee-on-transfer tokens therefore fail rather than short the owner. A token that lies about balances can defeat any such check; the tokens are the ones the owner names in the mandate.

## Where the protection ends

- **A price floor is the only protection that does not depend on the pool.** The band and the trigger use the pool's own time-weighted price over a window the mandate sets (five minutes at least). On a pool that hardly trades, someone willing to hold its price off-market for that window can move the average. The pools on HSKSwap are thin. For anything where the price matters, sign a floor.
- **A band says nothing about very small amounts.** It bounds the pool's price after the trade. On amounts of a few token units, rounding inside the pool can cost far more than its fee. Mandates drafted by the app carry a minimum size per execution.
- **Inside the band, the executor chooses the moment.** A dishonest executor can trade against the owner's order within the band (push the price, fill, push it back). The band width, the pool fee and the executor fee together are the worst case, and that sum is what the app shows.
- **The contract rejects a mandate with no price protection, but cannot judge a silly one.** A floor of nearly zero counts as a floor. Without a floor, the band may be at most 1,000 ticks (about 10%).
- **The band is exact to one tick (0.01%).** It compares the pool's tick after the swap with the average tick.
- **A trigger does not bind the agent a mandate names.** The contract checks the trigger for every caller except that agent, so a named agent can sell a stop at any time, at the floor or better. That is what lets ours act on exchange prices while the pool's average is still catching up; it also means the owner is trusting it to wait for the stop. The card says so. On a network where the agent has no exchange price to act on, stops are drafted open instead, and the trigger binds everyone.
- **Replacing and cancelling take effect when they reach the chain.** Until then the previous version can still execute, though not by this agent, which stops once it holds the newer signature, looks once more immediately before it builds the transaction (a few hundredths of a second remain between that look and the broadcast), and no longer hands out the old version's signature. Anyone holding a newer version the owner signed can submit it, and doing so retires older versions at once, whatever the dates of the new one. An owner who needs certainty this instant calls `revoke` or ends the allowance.
- **A stop-loss is a stop-limit.** It needs an executor and it has a floor. If the price jumps below the floor, it does not sell.
- **The instruction hash is a record, not a rule.** `intentHash` commits the owner's signature to the instruction as the draft states it, title included (for example "only when the pool is 0.5% better than exchanges"). That is the text on the card, not what was typed into the chat: if the two differ, the card is what was signed. The contract cannot check exchange prices, so it cannot enforce that part. It makes the agent's behaviour checkable afterwards: every fill is public, and those the engine sees as they happen are graded against the reference price of that moment.
- **The built-in parser is strict, and the card is still the last word.** It refuses a sentence with a number it cannot place rather than drop the number. It does not understand everything a person might write, and a language model understands more but can misread. Either way, what counts is the card: read it before signing.
- **If the pool's price history cannot cover the window, mandates that need it wait.** HSKSwap's pools keep 240 observations (64 on one testnet pool); an unusually busy half hour could outrun that. A mandate with a floor and no band, and an agent acting ahead of a trigger, do not read the history at all.
- **What you sign is numbers.** A wallet shows the mandate's raw fields. The app's reading of them is ours; a careful owner compares the two. The page and the server that drafts for it are one party: the page does not check the server, and the wallet's own display is the only independent look.
- **The API has no accounts, so mandates are not private.** Anyone who knows a wallet's address can ask the engine for that wallet's mandates and their terms, stop levels included, before they execute. The agent's log shows a visitor only what is on chain and what concerns the wallet they name, but naming a wallet takes no proof. A mandate is public on chain from its first execution in any case.
- **One transaction at a time.** The agent sends nothing new while an earlier transaction of its own is unconfirmed, and gives up on one only when the node no longer knows it. A transaction stuck in the node's pool therefore stops the agent until the operator replaces it. In the instant between a transaction leaving and being recorded, a crash could lead to it being sent twice; both would still have to fit the mandate.

## What outside reviews found

After the contract passed its own tests we asked a second AI model (OpenAI Codex, read-only access to the repository, not told what we believed) to look for faults: first in the contract, then in the contract and the engine together, then in the contract once more after the changes, then in the whole project, these documents included, then in the fixes made after that. Each time it reported no way to forge a mandate, fake the pool's callback, or get a successful fill past a mandate's budget. What it did find, and what was done about each:

**First review: the contract**

| Finding | What we did |
|---|---|
| `revoke` did not stop a mandate whose version was the largest possible number | A revoked series refuses every version, and that number may not appear in a mandate at all. Test `test_highestVersionIsReservedForRevocation` |
| Floors and budgets were checked on reported amounts, so a token that takes a cut could short the owner | The owner's balances are measured around each fill. Tests in `Hostile.t.sol` |
| The pool's history was read even when a fill did not need it, so an unavailable oracle could block a floor-only order or the agent's early exit | It is read only when the band or the trigger applies. Two tests |
| Rounding an average tick could open a trigger one tick early | Triggers and bands compare sums, with no division |
| A rising floor was rounded down | It is rounded up, in the owner's favour. Test `test_risingRate_roundsUpForTheOwner` |
| The contract said it never holds a balance, but anyone can send it tokens | The statement now says a fill leaves nothing behind |
| A thin pool decides both the trigger and the band; the shortest window was 60 seconds | Shortest window raised to 300 seconds; the limit is stated above |
| The executor fee could be signed as high as 5% | Hard ceiling lowered to 1% |

**Second review: the contract and the engine**

| Finding | What we did |
|---|---|
| Lowering an allowance took effect only with the next trade, and ending one left a signed, unused allowance usable | The agent puts a changed allowance on chain at once. The app shows what is on chain and what is only signed apart. Ending an allowance also voids the unused signature (Permit2 `invalidateNonces`) |
| The built-in parser could take a price for the amount: "buy 0.001 WBTC at 60,000 USDT" drafted a 60,000 USDT budget | A price is taken out of the sentence before amounts are read; two sizes, or a number that could be read two ways ("0,5"), are refused. Unit tests |
| Anyone could make the agent spend gas by submitting ever newer signed versions | The agent pays to put a version in force only when it retires a mandate it holds, a few times per wallet per day, inside its daily gas budget |
| Started without its demo wallet, a fork of mainnet would have let a real mainnet wallet sign and send | A fork runs under a chain id of its own |
| The fork script deleted whatever folder `DATA_DIR` named | Each fork uses a fresh temporary folder and deletes nothing |
| Two mandates of the same version could both execute, so a signed cancellation did not stop another order of its version | A series carries one mandate at a time: the contract binds it (`liveDigest`). Tests `test_seriesCarriesOneMandateAtATime`, `test_signedCancellation_alsoStopsAnotherMandateOfItsVersion` |
| A token taking a cut could deliver less than the fill reported and still clear a low floor | The owner's balance must rise by everything the fill reports as paid. Test `test_revert_whenTheBoughtTokenArrivesShortEvenAboveTheFloor` |
| The agent did not always do what was signed: it sold a stop on the pool's own spot price, which one trade can move; it executed a scheduled buy at once when there was no reference price; it did not re-check its edge when the transaction went out | It follows the signed instruction to the letter. And `fill` now takes the executor's own minimum, which the agent sets wherever it decided on a margin, so such a trade cannot land below that margin. Test `test_executorFloor_tightensTheMandateAndNeverLoosensIt` |
| The agent could execute a mandate after receiving its cancellation, and a cancellation could be turned away when the agent was full | Newer signed versions are handled first, a mandate with a newer signed version is never executed by the agent, and a newer version of a mandate it holds does not count against the wallet's number of mandates (up to three may wait for the chain at a time, and one more if it is a cancellation) |
| A transaction whose confirmation timed out could be sent again | One transaction at a time, recorded before the wait; nothing new is sent until it is confirmed, or until the node no longer knows it |
| One pool or one mandate that could not be read stopped the whole pass | Each is isolated |
| The API stored mandates it could not trade or display, and stale or unlimited allowance signatures | Checked before storing: pool, dates, instruction, that the terms can be displayed; an allowance must be finite, unexpired and for the wallet's current state |
| The fork controls were reachable wherever the server was; views returned every signature | The fork controls answer to the local machine only. POST requests must be JSON from the same origin. A signature is published only for mandates anyone may execute |
| Smaller: the text "false" read as true; a band that rounded to nothing; the gain of a sale overstated; a look-alike event could be recorded; a 56-bit difference taken in 256 bits | Fixed, with a test wherever one applies |

**Third review: the contract again, after the changes**

| Finding | What we did |
|---|---|
| A comment in the contract said that ending the Permit2 allowance stops everything at once. It does not if an allowance signed earlier is still unused, because Permit2 keeps its nonce | The comment now says so. The app already voids such a signature when an allowance is ended |
| The first mandate of a new series could come into force by executing but not by `activate`, so two mandates signed for one new series could not be told apart in advance | Both paths share one rule. Test `test_activate_canChooseTheFirstMandateOfAFreshSeries` |
| The check that no more than the amount sold left the wallet added two numbers that could, at the very top of the number range, overflow | It compares a difference instead |
| An allowance signed with an expiration of zero lasts one block, so anyone who submits it early leaves nothing to fill on | Stated in the contract. The API accepts only allowances with an expiry in the future |

It confirmed the arithmetic of the price checks, the callback, the conversions and the signature encoding, and repeated two limits that are stated above: a band without a floor is not a minimum price, and a trigger needs the pool to hold enough history.

**Fourth review: the whole project, with its documents**

No fault was found in the contract. Every finding was first checked against the code, and seven were reproduced by running them, before anything was changed.

| Finding | What we did |
|---|---|
| The built-in parser could still change what was asked. ".001 WBTC" was read as 1, so a 60 USDT request became 60,000 again. "Never below 98", "never above 1600" and "for 2 hours" were dropped. A price written before its keyword ("59000 이하") was not seen. Three of the help text's own examples were misread | Each number the parser understands is taken out of the sentence, and a sentence with a number left over is refused, naming the number. Limits said in words are read; a schedule keeps its price limit and its duration. Unit tests hold the reported sentences and every help example in three languages |
| Under the built-in rules, "change my order" drafted a new order beside the old one, and "cancel my order" picked one when two fitted | A change is drafted as a replacement of that mandate. With more than one candidate the rules ask instead of picking; a title in quotes names the one meant |
| "End now" voided only a signed allowance this server knew of. One signed elsewhere, or lost by the server, could still be put on chain | Ending an allowance always voids the current signature number first, and a control in the dialog does so even when nothing is known to be signed. A signature that replaces an unused one is put on chain at once, which voids the old one |
| The engine never checked that the configured address is the Dojang contract, though it names that address as the spender of every allowance; the deploy script wrote its record before its transaction was sent | The engine asks the address who it is at start-up and stops on a wrong answer. Deployment is recorded from the receipt, once the chain shows a contract there |
| A pool that could not be read kept its whole previous view, exchange price included, under a fresh time | Every view carries the time it was read. The agent does not act on one older than 20 seconds |
| The agent could send a mandate whose cancellation had arrived a moment earlier in the same pass | It looks once more immediately before sending: a newer signed version, the pause file, the age of the prices |
| A stop's card said the agent sells when the stop is reached; the contract does not hold a named agent to the trigger | The card states it. See "A trigger does not bind the agent a mandate names" above |
| A scheduled trade executed early could land half a percent under the price it was decided on | It must land at the margin the owner asked for |
| The page did not check that the wallet had really switched network after adding it, and kept the drafts of one account after a switch to another | Network and account are checked before every signature and transaction; a draft made for another account can no longer be signed |
| The public ledger page wrote what a node returned into the page as it came. A link naming a hostile node could run script there | Everything a node returns is checked to be the hex it should be, and escaped; the page also checks the node's chain and says over which blocks it counted |
| Limits on the card were rounded to the nearest (1,000.004999 shown as 1,000); the fee was called a share of what the owner receives; a 30-minute average was shown when none could be read | Ceilings round up and floors down; the wording is corrected; no average is shown where there is none |
| The allowance dialog kept its amount when another token was chosen, and asked for an unlimited token approval even where a sufficient one existed | The amount is cleared; the approval is asked for only when needed, and the dialog says what it is |
| An executor other than the agent could not get the allowance signature a first execution needs | It is published with every mandate anyone may execute |
| Signing costs nothing, and some limits did not hold: versions of one mandate could pile up without end, sponsored transactions could use the whole gas budget, the model had no daily limit, the log read out each new instruction to every visitor, mandates the contract would never execute were stored, a mandate's title was not part of what was signed | Three versions may wait per mandate; sponsored gas has a quarter of the budget; the model has a daily limit; the log shows a visitor what is on chain or theirs; such mandates are refused; the title is inside the signed instruction |
| Smaller: an owner executing their own mandate was shown the fee as paid; a replacement did not say what its mandate had already sold; the wallet's value left out its HSK; engine state was shared between deployments; half the fork script missed a setting in `.env`; the library versions staged for the first commit were not the ones compiled | Fixed |
| Statements in these documents that went further than the code: "every fill is graded", "up to seven exchanges" (six, or four for HSK), "the agent stops the moment it holds the newer signature" (now true), a demo script whose numbers could not execute | Corrected, here and in the README |

**Fifth review: the fixes made after the fourth**

The code this review read was written the same day. It found real faults in it, most of them in the sentence parser, which had just been rewritten. That is worth saying plainly: new code here should be assumed to have more.

| Finding | What we did |
|---|---|
| The parser could still draft something other than what was asked. A sentence naming two assets ("sell 0.1 WETH for WBTC") drafted a sale of the wrong one. "Over 12 hours" was split into a price of 1 and a duration of 2 hours. "60k" and "6 万" were read as 60 and 6. "Sell if the price is below 1,500" became a limit that would sell at once. A limit said inside quotation marks, and a pool named as the place to trade, were dropped. "Every hour, only if 0.5% cheaper" became "wait, then buy anyway" | Two assets are refused. A number is read whole or not at all; "k", "thousand", "万" and their like are written out, and other suffixes leave the number unread. A price has a direction that must fit the side: a sale "below" a price with a condition is a stop, and a purchase "above" a price is refused. Quotation marks hide nothing. A pool can be named only as what a price is compared with, and must be the one this network compares with. A schedule and a margin together are refused. A test runs several hundred generated sentences and requires every number to come out as it went in |
| "Change" named the mandate by its title, so a misspelt title, or two mandates of one title, could again end in a second order | The page sends the mandate's hash with the message. A change that finds no single mandate to apply to drafts nothing |
| An allowance does not name its owner. If the wallet moved to another account between the draft and the signature, the second account signed an allowance meant for the first | Every step of a wallet flow is tied to the account it started under and stops if the wallet has moved; replies that arrive after a switch produce no signable draft |
| "Void unused signatures" could fail in the wallet and report nothing | A step that fails is reported with the wallet's reason, and what is still to do is listed |
| The agent could carry an older, larger allowance signature on chain after a smaller one had arrived, and could drop a newly signed allowance while clearing a used one | The allowance is part of the last look before sending; a signature is cleared by itself, not by its token |
| A replacement that could execute waited for a sponsored transaction the agent was no longer allowed to pay for, while the version it replaced was already stopped | It comes into force with its first execution instead; only a cancellation needs the sponsored transaction |
| A reading was stamped with the time the slowest answer arrived; mandates late in a busy pass could be skipped every time for stale prices | A reading carries the time it was asked for, and the market is read again within a pass before a mandate is weighed on anything older than eight seconds |
| A size given in the other token was converted at today's price even where the order had a price limit, and in floating point | It is converted at the limit, in whole units, rounded up |
| A replacement did not account for the pause since the mandate's last execution; its card asked for an allowance for the whole amount, not for what was left | A replacement that could not execute before it expires is refused; the card asks for what is left |
| The deploy command took a failed query for "no such transaction" and could deploy twice; an old broadcast file could overwrite a newer record | A failed query stops it; a record is only replaced by a later deployment |
| Start-up asked the contract who it was, and a contract can answer anything | The deployed code is compared with this build byte for byte, apart from the values the constructor writes |
| Smaller: sponsored gas was not counted when a sponsored transaction reverted or was found after a restart; the model's daily count was lost on restart; a price floor a hair under a round number showed as the round number; "every 90 seconds" showed as "every 2 minutes"; the two ledgers disagreed about an owner's own execution; a mandate with a least per execution above its most was stored; the server went on handing out a mandate's signature after receiving its cancellation | Fixed |

Not changed, and stated instead: the band bounds the pool's price, not the last unit of a tiny fill (see above); the engine's own ledger follows the chain's head and does not unwind a reorganisation, while the public ledger page reads the chain afresh every time; the page does not re-derive what the server drafts, because the two are one party and the wallet's display is the independent check; the API stays without accounts, so a wallet's mandates can be read by whoever knows its address; the agent judges a trigger one tick more strictly than the contract, on purpose; the day's gas budget can be passed by the one transaction that reaches it; the last look before sending comes before the transaction is built and signed, not after; the agent takes one node's word that a transaction it gave up on is gone (a second one then uses the same number, so at most one of the two can land).

These were automated reviews. They are not an audit.

## Running the agent

- Give the agent a key of its own that holds a little HSK for gas and nothing else. It needs no approvals and no tokens.
- `data/<network>/PAUSE`: while this file exists the agent sends nothing.
- `DAILY_GAS_BUDGET_HSK` (default 5) stops it for the day once that much gas is spent. A quarter of it at most goes to transactions the agent pays for without a fee (putting a signed replacement, cancellation or allowance on chain), six per wallet per day, so that these cannot crowd out executions.
- At start-up the engine compares the code at the configured address with this build of the contract, byte for byte, checks that it is wired to this chain's Permit2 and factory, and stops if either fails. Its state file is named after the chain and the contract, so another deployment starts empty.
- The HTTP API listens on `127.0.0.1` unless `HOST` is set. It has no accounts: it accepts only mandates and allowances that carry a valid signature of their owner, and re-derives everything from them. The chat endpoint is rate-limited per network address (20 messages a minute), and the model answers `DOJANG_CHAT_DAILY_LIMIT` messages a day in all (default 500, counted across restarts; one message can take the model several calls); past that the built-in rules answer.
- A local fork runs under a chain id of its own (900177, or 900133 for a fork of the test network), so a browser wallet connected to the real HSK Chain is never mistaken for it, and nothing signed for a fork is valid on a real network. Its "demo wallet" signs through anvil's unlocked test account and exists only there. The fork controls answer to this machine only, under its own name (`localhost`, `127.0.0.1`), whatever `HOST` says, and each fork keeps its data in a temporary folder of its own.
