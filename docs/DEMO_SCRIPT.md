# Dojang 演示视频脚本（约 3 分 30 秒）

画面和旁白用英文，操作说明用中文。全片只讲一件事：别的 agent 要你先把钱存进去，Dojang 只要你签名。旁白约 480 词，每分钟约 135 词；嫌紧就把第 5 段中间等待的画面剪短。

## 录制前准备

- 终端里运行 `npm run fork`，等它打印出 `open http://localhost:8788`。它启动的是 HSK 主网的本地分叉：池子、Permit2 和交易所价格都是真实的，交易只发生在本机。
- 页面右上角一直显示 **Mainnet fork (local)**，不要裁掉。片中所有成交都是分叉上的成交，旁白里也这样说。
- 如果已经在测试网或主网部署，在第 6 段换成浏览器里真实的区块浏览器页面，并把旁白里的 "on a fork of mainnet" 改成实际情况。没有部署就不要出现区块浏览器。
- 浏览器宽度 1400 以上，系统外观用浅色。关掉通知。`.env` 和终端里的任何密钥不入画（`npm run fork` 不需要密钥）。
- 第 4 段的"池子比交易所贵"取决于录制当时的行情。指令里的百分比是扣掉池子 0.3% 手续费之后的净优势，所以要它成交，池子和交易所的差距至少要有"指令里的百分比 + 0.3% + 约 0.15%"：写 0.5% 就需要 1% 左右的差距，0.6% 的差距是不够的。最省事的做法是直接用对话框上方的建议按钮（对话开始后它们收在 **Examples for the market right now** 里，点一下展开）：页面只在差距够用时才给出这一条，里面的百分比是按当前差距算好的。旁白中方括号里的数字按屏幕上的实际读数念。如果三个池子的差距都不够，先用 **Fork controls** 里的 "Another trader buys"（或 sells）把某个池子推开 1% 以上，并在旁白里说明这是模拟的另一位交易者。
- 第 5 段要用 **Fork controls** 两次：先让另一位交易者把池价压低，再让时间过去 30 分钟。它是分叉上才有的控件，画面上保留它的黄色说明框。

## 分镜与旁白

### 1. 问题（0:00–0:20）

打开首页，不连接钱包。停在标题 **The agent gets your signature, not your funds** 和它下面的 **Held by the Dojang contract right now: nothing**。

> Most trading agents start by asking you to deposit: put your funds in our vault, and trust the agent. Dojang never asks for that. You keep your tokens in your own wallet, and you give the agent a signature instead. This line is read from the chain: the contract is holding nothing.

### 2. 一句话变成一份授权书（0:20–0:55）

点 **Use the demo wallet**。在对话框输入 `Buy 90 USDT of WETH in 3 slices, 5 minutes apart`，发送。草稿卡片出现后，鼠标依次停在条款和 **Worst case** 上。

> I say what I want in plain words. The agent turns it into a mandate: what may be sold, for what, how much, how often, and until when. And before I sign anything, it tells me the worst that can happen. No more than ninety USDT can ever leave my wallet under this mandate, thirty at a time, five minutes apart, and every trade must stay within one percent of the pool's own average price. The contract enforces each of these.

### 3. 签名，钱还在钱包里（0:55–1:30）

点卡片上的 **Set allowance**，保持默认，点 **Sign allowance**。回到卡片点 **Sign with your wallet**，红色印章盖下。切到 **Mandates**，停在 agent 的那一行说明上；等它成交（它最多等三分钟看有没有更好的价格，可以剪掉等待；如果超过四分钟还没成交，那一行会写明原因）。成交后指向钱包栏里 USDT 余额和额度的变化。

> First an allowance: a cap and an expiry, enforced by Uniswap's Permit2, not by our code. Then the mandate. That red seal is a dojang, the stamp Koreans use instead of a signature. Now the agent works alone, and it says what it is doing: the slice is due, and it is waiting a little for the pool to be cheaper than exchanges. There. Thirty USDT left my wallet and WETH arrived in the same transaction. The allowance counted down. And the contract still holds nothing.

### 4. 池子滞后时才成交（1:30–2:00）

切到 **Market**，停在差距最大的那张卡片。回到对话，点 **Examples for the market right now**，再点其中"when the pool is …% above（或 cheaper than）exchanges"那一条（没有就按"录制前准备"先把池子推开），发送。在卡片上点 **Set allowance**：如果卖的是 WBTC，把数额改成 `0.01`，第 5 段的止损也要用这份 WBTC 额度；然后签额度，再签授权书。成交后切到 **Public ledger**，指向 **vs exchanges** 一列。

> HSKSwap's pools are thin, so their prices lag the big exchanges. Right now WBTC costs [X] percent more in the pool. So I tell the agent: sell only when the pool is at least [Z] percent above exchanges, pool fee included. It did, [Y] percent better than the exchange price at that moment. Each execution the agent makes is graded like this and listed in public, the good ones and the bad ones.

### 5. 止损，agent 不在也有效（2:00–2:45）

输入 `Sell 0.003 WBTC if it falls to [当前价格的 97%]`（也可以点建议按钮里的止损那一条）。如果卡片上出现额度不足的提示，先点提示里的 **Set allowance** 签一份额度，再点 **Sign with your wallet**。在 **Mandates** 展开 **Terms, worst case and the signed record**，指向 **Who executes**，以及 **Worst case** 里说明"触发条件约束不了你指名的 agent"的那一句：这是如实告知，不要跳过。然后到 **Market** 底部的 **Fork controls**，选 **Another trader sells WBTC worth 1200 USDT**，点 **Trade**。回到 **Mandates**：授权书还在等待，agent 的说明里写着交易所价格没到止损位。再回 **Fork controls** 点 **Let time pass: 30 minutes**，回到 **Mandates** 看止损成交。

> A stop-loss is a mandate too. The agent watches exchanges and sells as soon as they trade at my stop, while the pool is still catching up. The card is plain about what that means: the agent I name is trusted to wait for the stop, and the contract holds it to the floor. Now I let another trader push the pool down. Look: the agent does not sell. Exchanges have not moved, and a price inside one pool can be pushed by one trade. But half an hour later the pool's own average has confirmed the fall. From that point the contract lets anyone execute the stop, with or without our server. Here our agent did, above the floor I signed.

### 6. 改主意不花 gas；合约没有主人（2:45–3:15）

在一份仍然有效的授权书上点 **Cancel**，在对话里点 **Sign cancellation**，等状态变成 **Cancelled**。然后切到编辑器里的 `contracts/src/Dojang.sol` 顶部注释，再切到终端里 `forge test` 的结果（两组共 47 个通过）。

> Changing my mind costs a signature and no gas: a keeper puts the cancellation on chain. The contract has no owner, no admin and no upgrade path. Forty-seven tests run against a fork of HSK mainnet with the real Permit2 and the real pools, including tokens built to cheat. Everything you saw happened on a fork of mainnet.

### 7. 收尾（3:15–3:25）

回到首页顶部。叠上 GitHub 地址；如果已经部署，再叠上合约地址。

> One contract, any number of wallets, any agent. Dojang. Sign, don't deposit.

## 上传

- 上传到 YouTube，可见性选"公开"或"不公开列出"。标题可用 `Dojang: sign, don't deposit | HSK Chain Horizon Hackathon Seoul, Track 1`。
- 校对英文字幕里的资产名、数字和正负号。把视频链接填进 [提交文案](SUBMISSION.md) 和 README。
