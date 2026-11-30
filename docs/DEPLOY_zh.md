# 在 HSK 测试网上部署并留下真实交易（中文操作指南）

这份指南给项目作者自己用。做完之后，你会有一个测试网上的合约地址和几笔可以在区块浏览器上打开的真实成交，README 和提交文案里的"尚未部署"就可以换成这些链接。全程大约 20 分钟。

所有步骤里的私钥都只出现在你自己的终端和 `.env` 里。不要把私钥发给任何人，也不要提交到 git（`.env` 已在 `.gitignore` 中）。

这份指南里的操作顺序和数额，已经在测试网的本地分叉上用一个只有 1 HSK 的钱包完整走通过（2026-11-30）。真实测试网上还没有人走过，那一遍由你来完成。

## 你需要两个地址

| 地址 | 用途 | 需要什么 |
|---|---|---|
| 你的钱包（MetaMask 里的账户） | 部署合约；在网页上签授权书 | 测试网 HSK：部署一次，再给每个代币做一次 Permit2 授权 |
| agent 的地址（新生成，专用） | 执行成交，支付 gas，收取执行费 | 少量测试网 HSK。它不需要任何代币，也动不了任何人的资金 |

两个地址不要用同一个。agent 的密钥要放进 `.env` 给程序读取，所以它必须是一个什么都不持有的新地址。

## 步骤

### 1. 生成 agent 的密钥

```bash
cast wallet new
```

记下输出的 Address 和 Private key。这个密钥只用于测试网。

### 2. 领测试网 HSK

打开水龙头 <https://faucet.hsk.xyz/>（会跳转到 `faucet.hskchain.net`），给你的钱包地址和 agent 地址各领一次。每个地址 24 小时内只能领一次，一次 1 个 HSK。

1 个 HSK 够用：测试网 gas 价格约 1 gwei，部署合约大约花 0.01 HSK，一次代币授权约 0.0001 HSK，agent 执行一笔成交约 0.0003 HSK。下面的步骤会把其中 0.6 个包装成 WHSK 用来交易。

### 3. 把部署用的密钥存进 Foundry 的密钥库

这样密钥不会出现在命令行历史里。按提示粘贴你钱包的私钥，再设一个密码。

```bash
cast wallet import dojang-deployer --interactive
```

### 4. 部署

在项目根目录运行。它会提示输入上一步设的密码。

```bash
npm run deploy -- testnet --account dojang-deployer
```

这条命令做两件事：先用 Foundry 广播部署交易，等链上确认这个地址确实有合约之后，才把地址和区块号写进 `deployments/testnet.json`。这个文件可以提交到仓库，里面只有地址和区块号。

- 广播失败（比如余额不够）不会留下任何记录，补足余额后原样再运行一次即可。
- 如果广播成功但记录那一步被打断，再运行一次同样的命令：它会发现上一笔部署已经上链，只补记录，不会重复部署。
- 如果你是自己用 `forge script` 广播的，运行 `npm run deploy -- testnet --record-only` 补上记录。
- 如果 Foundry 提示无法确定发送地址，在命令末尾加上 `--sender <你的钱包地址>`。`testnet` 之后的参数都会原样交给 `forge script`。

### 5. 配置并启动

```bash
cp .env.example .env
```

用编辑器打开 `.env`，填两项：

- `NETWORK=testnet`
- `AGENT_PRIVATE_KEY=` 后面填第 1 步生成的私钥

想用大模型对话，再填 `ANTHROPIC_API_KEY`。不填也能用，对话由内置规则解析。

```bash
npm start
```

引擎启动时会先核对 `deployments/testnet.json` 里的地址：上面的合约代码必须和本仓库编译出来的逐字节一致，而且接在这条链的 Permit2 和 HSKSwap 工厂上。核对不过它会直接报错退出，不会带着错误地址对外服务。

终端打印出 `open http://localhost:8788` 后，用装有 MetaMask 的浏览器打开这个地址。

### 6. 在网页上走一遍

测试网上交易的是 WHSK/USDT 的 0.30% 池子，对照价格取自同一交易对的 0.05% 池子。测试网代币没有真实价格（目前 1 WHSK 约合 66 个测试 USDT），这一点页面和文档里都写明了。

1. 点 **Connect wallet**。MetaMask 会提示添加 HSK Chain Testnet 并切换过去。如果页面提示"Your wallet is still on another network"，在 MetaMask 里手动切到这个网络再试。
2. 在 WHSK 卡片上点 **Wrap HSK**，输入 `0.6`，把 0.6 个 HSK 包装成 WHSK（池子交易的是 WHSK）。剩下的 HSK 留作 gas。
3. 在对话框输入 `Sell 0.5 WHSK in 2 slices, 5 minutes apart`，发送。
4. 在草稿卡片上点 **Set allowance**，保持默认数额 0.5，点 **Sign allowance**。第一次会先发一笔 Permit2 授权交易（每个代币只需一次），然后签一份额度。
5. 点 **Sign with your wallet**。之后不用再做任何操作：agent 会先等最多 3 分钟看池子价格有没有更好，然后成交第一笔；第二笔在 5 分钟间隔之后。两笔共得到约 33 个测试 USDT。
6. 卖出得到 USDT 之后，再试一份买入：`Buy 20 USDT of WHSK when the pool is 0.5% cheaper than the 0.05% pool`，同样设置额度（20 USDT）并签名。两个池子目前相差约 1.3%，这份授权书会立刻成交第一笔 4 USDT，之后每隔至少 2 分钟一笔。

内置规则读句子很严格：每个数字都要带上它是什么（0.5 WHSK、20 USDT、5 minutes）。读不懂的数字它不会忽略，而是反问。

如果某一步迟迟没有成交，看 **Mandates** 里那一行 agent 的说明，它会写出在等什么。测试网的池子价格随时会变：如果第 6 步写着差距不够，把指令里的 0.5% 调小，或者换成 `Buy 20 USDT of WHSK in 2 slices, 5 minutes apart`。

每笔成交都会出现在 **Public ledger**，交易哈希可以点开到测试网区块浏览器 <https://testnet-explorer.hskchain.net>。

### 7. 把证据写回文档

- README 的"What has been checked, and where"一节：把"Not done yet"那一段里关于部署的部分换成合约地址和两三笔成交的浏览器链接。
- `docs/SUBMISSION.md`：填上 Contract 链接，以及"What has been verified"最后一条。
- 录视频时可以把第 6 段换成真实的浏览器页面（见 `docs/DEMO_SCRIPT.md`）。

### 8. 让公开账本页面显示你的部署（给评委的在线链接）

`web/ledger.html` 是一个不需要服务器的页面：访问者的浏览器自己去链上读合约事件，统计部署以来的全部成交，列出最近 200 笔，并显示合约当前持有的余额（应当是零）。

这个仓库的 GitHub Pages 已经打开，页面地址是 <https://escapedshark.github.io/dojang/web/ledger.html>。在部署记录提交之前，它显示的是"No deployment is recorded yet"。你要做的只有一步：把第 4 步生成的 `deployments/testnet.json` 提交并推送。

```bash
git add deployments/testnet.json
```

```bash
git commit -m "Record the testnet deployment"
```

```bash
git push
```

推送后一两分钟页面就会列出成交。这个地址已经填在提交文案的 Live ledger 一栏。

### 9.（可选）在区块浏览器上验证合约源码

测试网浏览器是 Blockscout，它的验证接口在 `https://testnet-explorer.hskchain.net/api/`（2026-11-30 确认这个接口有应答）。下面这条命令本身我没有实际运行过，因为还没有部署；如果报错，以浏览器合约页面上"Verify & Publish"给出的说明为准。

```bash
forge verify-contract <合约地址> contracts/src/Dojang.sol:Dojang \
  --chain 133 --verifier blockscout --verifier-url https://testnet-explorer.hskchain.net/api/ \
  --constructor-args $(cast abi-encode "constructor(address,address)" 0x000000000022D473030F116dDEE9F6B43aC78BA3 0x2dC2c21D1049F786C535bF9d45F999dB5474f3A0)
```

## 主网

部署和启动的命令相同，把 `testnet` 换成 `mainnet`（`npm run deploy -- mainnet --account …`，`.env` 里 `NETWORK=mainnet`）。不同的地方：

- 主网可交易 WBTC、WETH、WHSK 三个池子，USDT 是 6 位小数；对照价格取自交易所，不是另一个池子。上面第 6 步的指令要换成主网的资产和数额。
- 按主网目前约 500 gwei 的 gas 价格，部署一次约 1.7 个 HSK，一笔成交约 0.12 HSK。
- 主网上是真实资产：授权书和 Permit2 额度都从很小的数额开始，合约没有经过专业审计。

## 出问题时

- **引擎启动时报 `There is no contract at …`、`is not the Dojang contract this engine was built with` 或 `is not the Dojang this engine expects`**：引擎读到的地址不对。先看 `.env`：如果里面设置了 `DOJANG_ADDRESS`，它优先于 `deployments/testnet.json`，把它删掉或改对。如果没有设置，重新运行第 4 步的命令。如果你改过合约源码再部署，先运行 `npm run abi`。
- **引擎启动时报 `AGENT_PRIVATE_KEY must be 0x + 64 hex digits`**：`.env` 里的密钥格式不对，引擎不会启动。
- **页面右上角显示 Agent watching only**：`.env` 里没有填 `AGENT_PRIVATE_KEY`。这时引擎只观察、起草和保存授权书，不发交易。
- **授权书一直显示等待**：看 **Mandates** 里那一行说明，agent 会写出它在等什么（间隔没到、价格没到、额度不够、钱包里代币不够）。
- **想立刻让 agent 停下**：在 `data/testnet/` 下建一个名为 `PAUSE` 的空文件。删掉它就恢复。
- **想立刻收回授权**：在钱包栏对应代币上点 **End now**（钱包会发两笔交易：先作废还没上链的额度签名，再清零链上额度），或在授权书上点 **Cancel** 后选 **Revoke on chain now**。
- **换了合约地址（重新部署）之后**：引擎的状态文件按合约地址命名，新合约从空白开始，旧合约的授权书和成交记录不会混进来。旧授权书是给旧合约签的，对新合约无效，需要重新签。
