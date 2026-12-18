# Verex smart wallets: implementation spec for all three designs on the local fork

*Status (2026-12-14, KST): waves 0–4 are built and committed (`c49676e`, 2026-12-03). **P3, the devnet launch, is in progress: see §9**, on branch `claude/verex-p3-devnet`.*

***§8 overrides anything above it that it contradicts.** §8 holds the fixes from the completeness critic.*

*Sources:*
- *The plan, `~/work/alice/docs/jayv/candidates/cand-verex-smart-wallets.md` (#5033). The relevant sections are Overview, How it works, Phases, Cheap extras, Decisions, Risks, "Implementing all three wallets" and "7702, 7710 and 7715".*
- *Six read-only maps from 2026-12-02: contracts, api, web, aa-infra, rabbit-delegation and jayverse-wallet.*

*Citations: a reference like `book.ts:222` points into one of those maps. A line marked **[assumption]** has not been verified yet.*

---

## 0. Resume here

**Repos and branches:**
- **verex** `/Users/jay/work/verex`, branch `claude/verex-smart-wallets`. jay has four uncommitted files here that **no WP touches**:
  - `docs/history/2026-12-02.md`
  - `packages/web/src/content/docs/how-to.ts`
  - `packages/web/src/lib/docs.ts`
  - `packages/web/src/content/docs/wallets.ts`
- **rabbit**: WP7 works in a **separate worktree**, `/Users/jay/work/rabbit-wt-smart-wallets`, on branch `claude/verex-smart-wallets` created from `main`. The node_modules there is a symlink to rabbit's. `/Users/jay/work/rabbit` itself stays on `claude/agent-office`, untouched: it holds jay's uncommitted agent-office work, and its `next dev` serves :3100. (`claude/agent-office` has no commits beyond `main`, and none of WP7's files are modified there.)
- **jayverse-wallet** `/Users/jay/work/jayverse-wallet`. It is on `main` and clean. WP0 creates `claude/verex-smart-wallets`.

**Running services that must not be disturbed:**
- web :3000 (`next dev`)
- API :4000 (`tsx watch src/index.ts`). **Observed 2026-12-02: it reloads only when `src/index.ts` is saved or touched**, not on saves of other modules (atomic saves seem to drop their watch). The coordinator reloads it: check that no ChainJob is PENDING/RUNNING, `touch packages/api/src/index.ts`, then confirm one new `[tsx] change in ./src/index.ts` + one `Server listening` in api.log, one :4000 listener and `/health` 200 (§8c item 1)
- anvil :8545 (a fork of Sepolia, chain id 11155111, started with `--state ./anvil-sepolia-state.json`)
- rabbit `next dev` :3100 (jay's, from `/Users/jay/work/rabbit`)
- jayverse-wallet dev :3060 (jay's). `pnpm build:ext` rewrites `extension/dist`, which jay's Chrome loads; the change takes effect on his next extension reload.

**To resume:** find the first row in this table that isn't `done`, read that WP in §3, and continue from it. Update the row when the WP finishes.

| WP | Wave · depends on | Status |
|---|---|---|
| WP0 COORD | 0 · none | done 2026-12-02 (kit 1.7.0 exact in web/api/sdk-dev, viem 2.48.8 unchanged; jayverse-wallet branch; rabbit worktree; markets snapshot `smart-wallets-maps/wp0-markets-snapshot.json`) |
| WP1 C-EXCH · WP2 C-AA · WP3 SDK · WP4 DB · WP5 INFRA · WP6 JW · WP7 RABBIT | 1 · WP0 | done 2026-12-02 (reviewed; minor fixes go to wave 1F; digest `smart-wallets-maps/wave1-digest.md`; migration applied, API restarted 17:03 KST) |
| WP8 DEPLOY · WP9a API-ORDERS · WP9b API-PLATFORM · WP10a WEB-WALLET · WP10b WEB-TRADE | 2 · see each WP | done 2026-12-02 (reviewed; B/SA/F/P deployed on :8545, addresses in §8c; all Wave 2 code live since the 18:12 KST reload; review fixes go to Wave 2F; digest `smart-wallets-maps/wave2-digest.md`) |
| WP11 TRACK-A (7702) · WP12 TRACK-B (Safe) · WP13 TRACK-C (4337) | 3 · Wave 2 | done 2026-12-02 with Wave 2F (reviewed; code not live on :4000 until the WP14 reload; one major review defect (paymaster fee cap) and minors go to Wave 3F; digest `smart-wallets-maps/wave3-digest.md`) |
| WP14 VERIFY | 4 · all | done 2026-12-02 with Wave 3F (14A reload + all suites, 14B legacy e2e: 7702 44/44, Safe 70/70, Jayverse P5 15/15, rabbit P4 22/22; 14C erc1271 window 20:29:14–20:30:19 KST: 4337 70/70, four makers 125/125, UI 20/20 on :3011; 14D restore checks; final 3-lens review + fix round; coordinator fixed the last regression at 21:10 KST and reloaded :4000. All code live. **Nothing committed; open decisions for jay in §8d**; digest `smart-wallets-maps/wave4-digest.md`) |

---

## 1. Decisions

### 1.1 Made by jay

1. **Build all three designs:**
   - (A) EIP-7702 at the same address, using MetaMask's `EIP7702StatelessDeleGator` (P1, P2, P4, P5);
   - (B) a Polymarket-style Safe with signature type 2;
   - (C) an ERC-4337 account at a new address, with signature type 3.
2. **Local fork only:** Anvil :8545, chain id 11155111.
   - Never restart or reset anvil.
   - No devnet (313370) or prod deploys.
3. **Branch:** `claude/verex-smart-wallets`, stacked on phase 1 (`96a1b0b`).
4. **4337 uses a second exchange** deployed *beside* the current one, and config selects between them.
5. **No commits or pushes** until jay reviews. This is the GitHub policy in his CLAUDE.md; jay authorized committing phase 1 only. WPs never run git, and the coordinator leaves every wave in the working tree. Each wave's file list is recorded in its history entry, so jay can review the waves one by one.

### 1.2 Adopted from the plan's recommendations (jay may override)

- **Delegation framework:** MetaMask's canonical v1.3.0 set, already on the fork (plan decision 3).
- **Verex wallet key:** held in the browser, with an export button (plan decision 4).
- **Relayer:** its own key, a daily gas budget, and withdrawals only back to the owner (plan decision 5).
- **Exchange patch:** copy the exchange into `packages/contracts/src`, as the build brief says. This answers "Decisions left" #1 in the plan.
- **Cheap extras, all included:**
  - `Order.signer` and `Order.signatureType` columns;
  - self-match exclusion by owner;
  - cancels checked with `verifyTypedData`;
  - a fill that fails because of the maker cancels that maker's order;
  - a nonce check at intake;
  - relayer hygiene;
  - the web refuses any delegation that isn't the expected template;
  - remove rabbit's `encodeBetCalls`.

### 1.3 Technical decisions made in this spec

| # | Decision | Why |
|---|---|---|
| T1 | Exchange B is a copy of `lib/ctf-exchange/src/exchange/` in `packages/contracts/src/exchange-v2/`, as `contract VerexCTFExchange`. Its EIP-712 domain stays `"Polymarket CTF Exchange","1"`. | The name `src/exchange/` is already taken by an automatic remapping. The rename avoids clashing with the artifact that sync-abis reads. Keeping the domain means the SDK's `signOrder` works unchanged; only `verifyingContract` differs. |
| T2 | Type 3 (`POLY_1271`) requires `signer == maker`, where maker is the account. The exchange calls `maker.isValidSignature(orderDigest, sig)` as a staticcall capped at **200,000 gas**. Every type gets an explicit branch, and anything else returns false. With a zero factory, types 1 and 2 return false instead of reverting. | This is the smallest new on-chain rule. The gas cap stops a hostile maker from burning the operator's `matchOrders` gas. |
| T3 | **Only one exchange is active at a time**, set by `ChainConfig.activeExchange` (`legacy` = A, `erc1271` = B). Orders signed for the other exchange are **parked**: they leave matching and the book, but are not cancelled, and they come back when the setting flips back. The default stays `legacy`. A script flips it. | Four maker kinds can only fill against each other on one exchange. Parking leaves jay's existing orders untouched. |
| T4 | One `VerexSafeFactory` F is set with `setSafeFactory` on **both** A and B. Safe setup delegatecalls `SafeApprovals`, which approves jUSD and CTF for A and B. | One Safe address per owner on both exchanges. A new Safe can trade right away. |
| T5 | The Safe singleton is the canonical GnosisSafeL2 1.3.0 `0x3E5c63644E683549055b9Be8653de26E0B4CD36E`, with CompatibilityFallbackHandler 1.3.0 `0xf48f2B2d2a534e402487b3ee7C18c33Aec0Fe5e4`. | Both are on the fork. The handler answers the ERC-1155 receive calls, and the SafeTx typehash is the well-known 1.3.0 one. |
| T6 | A new column, `Order.owner`, always holds the EOA that controls the order: the maker for type 0, the signer for type 2, and the verified owner for type 3. Self-match exclusion and signed cancel both key on `owner`. | For type 3, `signer == maker` (the account), so owner is the only field that groups one person's accounts. |
| T7 | Every new `Order` and `ChainConfig` column is **nullable** or has a default, and is backfilled. The migration runs with `prisma migrate deploy` only. | jay's running API keeps working between the migration and its next reload. |
| T8 | Delegations are **hand-encoded with viem** in `@verex/sdk`. `@metamask/smart-accounts-kit@1.7.0` (exact) is an sdk devDependency, used only in a golden test, and a runtime dependency of web and api for HybridDeleGator accounts only. | The sdk is copied into rabbit, so it stays viem-only. The kit is the reference for byte-exact encoding. |
| T9 | The Verex wallet key is kept **in plain text** in localStorage under `verex-local-key`. The option shows only when `/config.localWalletAllowed` is set, which the API sets from `IS_LOCAL_NODE`. Its signed delegations also stay in the browser, and the API checks them again on every relay. | The fork is testnet only, and the API holds no per-user delegation state. |
| T10 | The relayer uses a fresh key, `VEREX_RELAYER_KEY`, in its **own worker lane**. Every send is simulated first. It is limited per subject (`VEREX_RELAYER_RATE_PER_MIN`, default 6) and by a rolling 24-hour gas budget (`VEREX_RELAYER_DAILY_GAS_WEI`, default 1 ETH), both stored in `RelayerSpend`. It refuses to run unless `IS_LOCAL_NODE`. | This is the plan's relayer hygiene, and the limits survive restarts. |
| T11 | 7702 delegation templates use salt 0, `maxUint256` approve, `SingleDefault` mode, `authority = ROOT`, and `delegate = relayer`. | The API can rebuild each template byte for byte. The enforcers reject batch mode (rabbit-delegation fact 4). |
| T12 | The 4337 account is MetaMask's HybridDeleGator from SimpleFactory, with `deployParams [owner,[],[],[]]` and `deploySalt "0x"`, on EntryPoint v0.7. The bundler is Alto 0.0.21 on **:4337**, and the paymaster is eth-infinitism `VerifyingPaymaster` v0.7, built in a separate foundry profile, `aa`. The web reaches the bundler only through the API proxy at `/aa/bundler`. | Everything except the paymaster is already on the fork, and Hybrid's `isValidSignature` accepts the raw order digest (aa-infra fact 5). The separate profile keeps OpenZeppelin 5 out of the exchange build. |
| T13 | The SDK's ABIs don't change: the exchange ABI is identical, because the enum is still `uint8`. The Safe factory ABI is written by hand. The SDK is rebuilt with `tsc` only, skipping `sync-abis`. | No dependency on forge's `out/` while parallel forge builds run. |
| T14 | P5 (Jayverse Wallet `wallet_sendCalls`) is the **automated stand-in for MetaMask P1**. The web gates one-click setup on `wallet_getCapabilities`, not on the wallet's rdns. | It's the same web code path. MetaMask itself is checked by hand. |
| T15 | All npm dependencies are added once, in Wave 0. | One change to `pnpm-lock.yaml`, so parallel WPs never conflict on it. |
| T16 | **Fork guard** for every script that sends anything: the RPC is loopback, `eth_chainId == 0xaa36a7`, **and** `web3_clientVersion` starts with `anvil/`. | "The exchange address has code" is not a guard: `0x5cdb…` also has code on real Sepolia (contracts fact 21). |
| T17 | New keys (relayer, Alto executor and utility, paymaster signer, test owners) are always fresh. They are funded with `anvil_setBalance`, never from the operator. Anvil #0 and #6–#9, the operator and the demo wallets are **never** used as test owners. | Avoids replay and nonce clashes, and those accounts carry foreign 7702 delegates (aa-infra fact 6). |
| T18 | rabbit gets no schema change. The delegator kind (`7702` or `hybrid`) is stored inside the existing `StoredMandate` JSON. | `prisma/schema.prisma` in rabbit already has someone else's uncommitted edits. |
| T19 | The 4337 self-relay mode (the API acting as a minimal bundler) is a **fallback**. It is built only if Alto fails against this anvil in WP13. | Alto has never been run against this anvil (aa-infra Unknowns). |

---

## 2. Architecture

### 2.1 Contracts on :8545

**Already deployed (checked):**
- Exchange A (legacy, the current one): `0x5CDb61BbEB1251637811776Dc336df5ae6893cE6`.
  - `safeFactory` and `proxyFactory` are 0.
  - Its admin and operator is `0xABDB93C5642f3342D5195fcf8c1A735e32266d8B`. That address is itself 7702-delegated to `0x63c0…`.
  - Anvil #0 is **not** its admin.
- CTF `0xf959D7C9287432B73aC5AfA0e367a2D3895eF0Bc`, jUSD `0x9aAE996165b442F77405381fD520F5f5875a79eC`, UMA adapter `0x0f12FbC0DcF1963B661D9fae19269Abda90B3308`.
- 7702 and 7710 (MetaMask v1.3.0):
  - `EIP7702StatelessDeleGator` `0x63c0c19a282a1B52b07dD5a65b58948A07DAE32B`
  - DelegationManager (DM) `0xdb9B1e94B5b69Df7e401DDbedE43491141047dB3`
- Enforcers:
  - AllowedTargets `0x7F20f61b1f09b08D970938F6fa563634d65c4EeB`
  - AllowedMethods `0x2c21fD0Cb9DC8445CB3fb0DC5E7Bb0Aca01842B5`
  - AllowedCalldata `0xc2b0d624c1c4319760C96503BA27C347F3260f55`
  - ExactCalldata `0x99F2e9bF15ce5eC84685604836F71aB835DBBdED`
  - ValueLte `0x92Bf12322527cAA612fd31a0e810472BBB106A8F`
  - ERC20TransferAmount `0xf100b0819427117EcF76Ed94B358B1A5b5C6D2Fc`
  - Timestamp `0x1046bb45C8d673d4ea75321280DB34899413c069`
  - LimitedCalls `0x04658B29F6b82ed55274221a06Fc97D318E25416`
  - Nonce `0xDE4f2FAC4B3D87A1d9953Ca5FC09FCa7F366254f`
- 4337:
  - EntryPoint v0.7 `0x0000000071727De22E5E9d8BAf0edAc6f37da032`
  - HybridDeleGator impl `0x48dBe696A4D990079e039489bA2053B36E8FFEC4`
  - SimpleFactory `0x69Aa2f9fe1572F1B640E1bbc512f5c3a734fc77c`
  - SimpleAccountFactory v0.7 `0x91E60e0613810449d098b0b5Ec8b51A0FE8c8985` (tests only)
- Safe 1.3.0:
  - GnosisSafeL2 `0x3E5c63644E683549055b9Be8653de26E0B4CD36E`
  - CompatibilityFallbackHandler `0xf48f2B2d2a534e402487b3ee7C18c33Aec0Fe5e4`
  - MultiSendCallOnly `0x40A2…130D`. The full canonical address `0x40A2aCCbd92BCA938b02010E17A5b8929b49130D` is **[assumption]**; check it with `getCode` in WP12.
- Deterministic deployer `0x4e59b44847b379578588920cA78FbF26c0B4956C`.

**Deployed by this build (WP8):**
- Exchange B: `VerexCTFExchange(jusd, ctf, 0, 0)`.
- `SafeApprovals(jusd, ctf, A, B)`.
- `VerexSafeFactory` F, built from (`0x3E5c…`, `0xf48f…`, SafeApprovals).
- `VerexPaymaster` P (a VerifyingPaymaster v0.7), with 10 ETH deposited at the EntryPoint.

**Do not use as test owners:**
- anvil #0 `0xf39F…2266`: its delegate `0xff0bdcd0…`'s `onERC1155Received` reverts;
- anvil #6–#9;
- the operator;
- demo wallets #0–#5;
- the existing Hybrid accounts `0x6471b693cD31541523e63b0b9924ff6189872C0f` (owner #0) and `0x4663f3D1EB3d820dAE3335eB792ABE4E45e38c1b` (owner #1). These two may be used only inside in-memory forge fork tests.

**Order EIP-712 domain:** `{name:"Polymarket CTF Exchange", version:"1", chainId:11155111, verifyingContract: <the order's exchange>}`.

### 2.2 Shared model

**Trading account (web).** `tradingAccount = {kind: 'eoa'|'7702'|'safe'|'4337', owner, address}`.
- Every signature comes from `owner`.
- Orders, portfolio, open orders, faucet and redeem all key on `address`.

**Signature types:**

| Type | Wallet | How the API and the exchange check it |
|---|---|---|
| 0 | plain wallet, 7702 | maker = signer = U, ECDSA by U. The API also allows only maker code that is empty or `0xef0100‖0x63c0…`. |
| 2 | Safe | maker = Safe, signer = owner. ECDSA by the owner, `getSafeAddress(owner) == maker`, and the Safe must already be deployed (API check). |
| 3 | 4337 (B only) | maker = signer = the account. ERC-1271 `isValidSignature(digest, ownerSig)`. The API also checks `hybridAddressFor(owner) == maker` and that code is deployed. |

**Exchange selection:**
- `/config.exchange` is always the active exchange.
- Every new order and every signed cancel uses the domain of the order's own exchange.
- Matching and the book include only rows where `COALESCE(exchange, legacyAddr) = active`.
- Settlement binds `chain.exchangeFor(order.exchange)`.

**Relayer:** one key and one RELAY worker lane, with an allowlist per kind (`7702`, `safe`, `4337`) and one shared budget.

### 2.3 Design A: 7702 at the same address

**P1 · setup in a provider wallet (MetaMask, or the Jayverse Wallet after P5):**
1. The web calls `wallet_getCapabilities(U, ["0xaa36a7"])`.
2. If `atomic` is `ready` or `supported`, it sends `wallet_sendCalls` with `atomicRequired:true` and two calls: `jUSD.approve(exchange, max)` and `CTF.setApprovalForAll(exchange, true)`. It then waits with `waitForCallsStatus`.
3. The wallet sends one type-4 transaction from U to U, carrying `execute(batchMode, …)`. U pays the gas.
4. The web reads `getCode(U) == 0xef0100‖63c0…` and shows the badge.
5. If the capability is `unsupported`, the web falls back to today's two-transaction `ApproveTrading`.

**P2 · setup with the Verex wallet (browser key, 0 ETH):**
1. The browser reads U's nonce and calls `signAuthorization({contractAddress: 0x63c0…, chainId: 11155111, nonce})`. It does **not** pass `executor:'self'`.
2. It builds the `jusdApprove` and `ctfApprove` templates with the sdk (`delegate = /config.relayer.address`, `exchange = /config.exchange`), checks each with `isExpectedTemplate`, and signs them with the DM domain.
3. It sends `POST /relayer/7702/setup`.
4. The relayer sends a type-4 transaction `to: DM`, with `data: redeemDelegations([ctx1, ctx2], [0x00…, 0x00…], [exec1, exec2])` and `authorizationList: [auth]`.
5. If U is already delegated to `0x63c0…`, the setup is sent without an authorization.

**Order (P1 and P2):**
- Type 0; `nonce = exchange.nonces(U)`.
- Signed through the provider's `eth_signTypedData_v4`, or the local `account.signTypedData`.

**Intake:** the type-0 checks, the delegate allowlist, the nonce, and `validateOrder` by eth_call.

**Settlement:** unchanged. The operator calls `matchOrders` on the active exchange, and the DeleGator's `onERC1155Received` accepts the outcome tokens.

**Cancel:** U signs the cancel typed data and sends `DELETE /orders/:id`. No on-chain cancel is needed.

**Redeem:**
- Provider wallet: U sends `redeemPositions` itself, as today (`external-redeem.ts:29-88`).
- Verex wallet:
  1. The browser sends `POST /relayer/7702/redeem` with the stored signed redeem delegation and the market slug.
  2. The relayer calls `redeemDelegations` with `redeemPositions(jUSD, 0x0, conditionId, [1,2])`.
  3. The CTF emits `PayoutRedemption` with `redeemer = U`.
  4. The API calls `recordExternalRedeem` itself.

**P4 · rabbit J2:**
- U (a 7702 account) signs a delegation to the agent: ValueLte(0), ERC20TransferAmount(jUSD, cap) and Timestamp(0, expiry).
- MetaMask U uses the 7715 path, which already works on the fork. A Jayverse Wallet or other direct-signing U signs the delegation directly with delegator = U.
- The agent redeems `jUSD.transfer(agent, amount)` through DM, in SingleDefault mode.
- Revoke: U sends `DM.disableDelegation(delegation)`.

**P5 · Jayverse Wallet extension:** it implements `wallet_getCapabilities`, `wallet_sendCalls` and `wallet_getCallsStatus` itself, signing the type-4 transaction with `signAuthorization({contractAddress: 0x63c0…, executor:'self'})` (the recipe proven in rabbit's `/live/7702`). Verex then takes the P1 path with no extra code.

### 2.4 Design B: Polymarket-style Safe, type 2

**Setup:**
1. The owner signs `CreateProxy(address paymentToken,uint256 payment,address paymentReceiver)` = (0, 0, 0). The domain is `{name:"Polymarket Contract Proxy Factory", chainId, verifyingContract: F}`, with no version field.
2. The browser sends `POST /relayer/safe/create`.
3. The relayer calls `F.createProxy(0, 0, 0, sig)`, which creates the Safe with CREATE2 using salt `keccak256(abi.encode(owner))` and the initcode from `PolySafeLib.getContractBytecode(masterCopy)`.
4. `setup([owner], 1, SafeApprovals, approveExchanges(), handler, 0, 0, 0)` gives the new Safe approvals for A and B.
5. The owner never needs ETH.

**Order:**
- Type 2: maker = Safe = `exchange.getSafeAddress(owner)`, signer = owner.
- `nonce = exchange.nonces(Safe)`; signed by the owner.

**Intake:**
- `getSafeFactory() != 0`;
- the ECDSA signature recovers to the signer;
- `getSafeAddress(signer) == maker`;
- `getCode(maker) != 0x`;
- the nonce check, then `validateOrder`.
- The funds check reads balances at the Safe (`book.ts:254-300` already keys on the maker).

**Settlement:**
- The exchange checks the owner's ECDSA and the CREATE2 re-derivation (`Signatures.sol:105-111`).
- ERC-1155 tokens reach the Safe through its fallback handler.

**Cancel:** off-chain, signed by the owner. An on-chain `cancelOrder` or `incrementNonce` is possible through a SafeTx, but optional.

**Redeem, withdraw and later approvals:**
- The owner signs a Safe 1.3.0 `SafeTx` with domain `{chainId, verifyingContract: Safe}` and `safeTxGas = baseGas = gasPrice = 0`, `gasToken = refundReceiver = 0`.
- The relayer submits it with `execTransaction`.
- Redeem is `CTF.redeemPositions` (`redeemer = Safe`, reported with `address = Safe`).
- Withdraw is `jUSD.transfer(owner, x)`.
- Approvals for any later exchange go through MultiSendCallOnly with a delegatecall.

### 2.5 Design C: ERC-4337 account at a new address, type 3, exchange B

**Prerequisites:**
- B is deployed, and every DB market is registered on B.
- `activeExchange = erc1271`; otherwise the 4337 kind is hidden.
- Alto is up on :4337 (`VEREX_AA_MODE=bundler`), and P has a deposit.

**Setup ("enable trading"):**
1. The web derives the counterfactual Hybrid address X for the owner through the kit.
2. It sends **one UserOp**: `factory` = SimpleFactory, `factoryData` deploys Hybrid for `[owner,[],[],[]]` with salt `0x`, and `callData = execute(batch, [jUSD.approve(B,max), CTF.setApprovalForAll(B,true)])`.
3. Paymaster data comes from `POST /aa/paymaster` (ERC-7677). The API checks the call against its allowlist, then signs.
4. The UserOp goes `POST /aa/bundler` → Alto → `EntryPoint.handleOps`.
5. The owner signs the UserOp as EIP-712 typed data with the `HybridDeleGator` domain. Neither the owner nor X ever holds ETH.

**Order:**
- Type 3: maker = signer = X, `nonce = B.nonces(X)`.
- `signature` is the owner's `eth_signTypedData_v4` over the Order with domain B: the raw digest, with no wrapping.
- The body carries `owner`.

**Intake:**
- The active exchange is `erc1271`.
- `getCode(X)` is non-empty and is **not** a 7702 designator.
- `hybridAddressFor(owner) == X`.
- eth_call `X.isValidSignature(digest, sig) == 0x1626ba7e`.
- The nonce check, then `B.validateOrder`.

**Settlement:**
- The operator calls `B.matchOrders`.
- B's type-3 branch calls `X.isValidSignature` under the 200k gas cap.
- ERC-1155 tokens reach X through Hybrid's receive hook (aa-infra fact 5).

**Cancel:** off-chain, signed by the owner. On-chain `B.cancelOrder` through a UserOp is allowlisted.

**Redeem:** a UserOp calling `execute(single, CTF.redeemPositions(jUSD,0,cid,[1,2]))`, then `POST /redeem {slug, address: X, txHash: <bundle tx hash>}`.

**Withdraw:** a UserOp calling `jUSD.transfer(owner, x)`.

**Self-relay fallback (T19):** `/aa/bundler` answers the same JSON-RPC subset itself and submits `EntryPoint.handleOps([op], relayer)` from the RELAY lane.

### 2.6 Interfaces between packages

These are fixed so that WPs in the same wave can build in parallel.

**Contracts (WP1 and WP2)**
- `VerexCTFExchange`: the same ABI as `CTFExchange`. `SignatureType` gains `POLY_1271 = 3`.
- `VerexSafeFactory`:
  - getters: `masterCopy()`, `fallbackHandler()`, `approvals()`, `domainSeparator()`, `CREATE_PROXY_TYPEHASH()`, `getSalt(address)`, `computeProxyAddress(address owner)`;
  - `createProxy(address paymentToken, uint256 payment, address paymentReceiver, (uint8 v, bytes32 r, bytes32 s) sig)`;
  - event `ProxyCreation(address proxy, address owner)`.
- `SafeApprovals.approveExchanges()`.
- `VerexPaymaster` (inherits VerifyingPaymaster v0.7): `getHash(PackedUserOperation, uint48 validUntil, uint48 validAfter)`, `deposit()`, `verifyingSigner()`.
- Forge scripts print these labels: `VerexCTFExchange: 0x…`, `SafeApprovals: 0x…`, `VerexSafeFactory: 0x…`, `VerexPaymaster: 0x…`.

**SDK (WP3), exports from `@verex/sdk`; all additive**
- `SignatureType.POLY_1271 = 3`.
- `ExchangeClient` gains `nonces(addr)`, `validateOrder(signedOrder)` (eth_call, which throws a decoded revert), `getSafeAddress(owner)`, `getSafeFactory()` and `isValidNonce(addr, n)`.
- `smart-account.ts`:
  - the constants in §2.1: `DELEGATOR_7702`, `DELEGATION_MANAGER`, `ENTRY_POINT_07`, `HYBRID_IMPL`, `SIMPLE_FACTORY`, `ENFORCERS`, `SAFE_L2_130`, `SAFE_FALLBACK_130`, `MULTISEND_CALL_ONLY_130`;
  - `delegateOf(code): Address | null`;
  - `isAllowedEoaCode(code): boolean`, true for `0x` or `0xef0100‖0x63c0…`.
- `delegation.ts`:
  - types `Caveat`, `Delegation`, `SignedDelegation`;
  - `ROOT_AUTHORITY`;
  - `buildTemplate(kind: 'jusdApprove'|'ctfApprove'|'redeem', {delegator, delegate, jusd, ctf, exchange})`;
  - `delegationTypedData(d, chainId)`, `hashDelegation(d)`, `isExpectedTemplate(d, kind, params)`;
  - `executionFor(kind, params)`, which returns `{target, value, callData}`;
  - `encodeExecutionSingle(exec)`, `MODE_SINGLE_DEFAULT`;
  - `encodeRedeemDelegations(entries: {delegations: SignedDelegation[], execution}[])`, which returns calldata for `redeemDelegations(bytes[],bytes32[],bytes[])`.
- `safe.ts`:
  - `VerexSafeFactoryAbi`, `SafeAbi` (`execTransaction`, `nonce`, `getOwners`, `getTransactionHash`);
  - `createProxyTypedData({factory, chainId})`;
  - `safeTxTypedData({safe, chainId, tx})`;
  - `encodeMultiSend(calls)`;
  - type `SafeTx`.

**Database (WP4), `packages/api/prisma/schema.prisma`**
- `Order` gains:
  - `signer String?`, `owner String?`, `signatureType Int @default(0)`, `exchange String?`, `cancelReason String?`;
  - `@@index([owner, status])`.
- `ChainConfig` gains `exchange1271Addr String?`, `safeFactoryAddr String?`, `safeApprovalsAddr String?`, `paymasterAddr String?` and `activeExchange String @default("legacy")`.
- `enum ChainJobType` gains `RELAY`.
- New `model RelayerSpend`: `{ id (same id convention as the existing models), kind String, subject String, txHash String @unique, gasUsed BigInt, gasCostWei BigInt, createdAt DateTime @default(now()) }`, with `@@index([subject, createdAt])` and `@@index([createdAt])`.
- The migration's SQL backfills:
  - `signer = maker` and `owner = maker` where they are null;
  - `exchange = (SELECT "exchangeAddr" FROM "ChainConfig" WHERE id = 1)` where it is null.
  - Check the quoted column names against the existing migrations.

**API internals (WP9b provides, WP9a and Wave 3 consume)**
- `chain` gains:
  - `exchangeAddr`, which is the **active** exchange;
  - `legacyExchangeAddr`, `exchange1271Addr | null`, `activeExchangeKind: 'legacy'|'erc1271'`;
  - `safeFactoryAddr | null`, `paymasterAddr | null`;
  - `exchangeFor(addr)` (operator-signed `ExchangeClient`) and `exchangeReader(addr)`.
- `relayerWalletClient()` (in `chain.ts`) throws unless `IS_LOCAL_NODE` and `VEREX_RELAYER_KEY` are both set.
- The `loadChain` cache key also includes `exchange1271Addr`, `safeFactoryAddr`, `paymasterAddr` and `activeExchange`.
- `worker.ts` (WP9a provides):
  - `registerHandler(type, handler, {lane?: 'operator'|'relayer'})`;
  - the handler's `onFailed(job, error: string, cause?: unknown)`;
  - an error with `retryable === false` fails at once;
  - a handler's own `result` is kept.
- `relayer/send.ts` (WP9b) is `relaySend({kind, subject, request, maxGas})`. It:
  1. simulates the call;
  2. checks the rate limit and the budget;
  3. sends from the relayer;
  4. waits for the receipt;
  5. writes `RelayerSpend`;
  6. returns `{txHash, status, gasUsed}`.
- `relayer/policy.ts` (WP9b, pure functions):
  - `checkRate(spends, subject, now, perMin)`;
  - `budgetLeft(spends, now, dailyWei)`;
  - the shared decoders `decodeErc20Approve`, `decodeSetApprovalForAll`, `decodeRedeemPositions` and `decodeErc20Transfer`;
  - `allowCall(call, ctx)` for the common inner calls, where `ctx = {jusd, ctf, activeExchange, owner, resolvedConditionIds}`.
- Per-kind modules, which WP9b creates as stubs that **WP11, WP12 and WP13 own**: `relayer/kind-7702.ts`, `relayer/kind-safe.ts` and `relayer/kind-aa.ts`. Each exports `register(app: FastifyInstance)` and `handleRelayJob(payload)`.
- `aa-account.ts` (WP9a): `hybridAddressFor(owner): Promise<Address>` through the kit. **[assumption]** this works offline, with a dummy signer.
- `revert.ts` (built by WP9b-core per §8 item 7; exists, do not recreate): `revertDetail(e)`, moved out of `index.ts:358-364`.

**API over HTTP (WP9a and WP9b provide, the web consumes). Bigints travel as decimal strings.**
- `GET /config` adds:
  - `activeExchange`, `exchanges:{legacy, erc1271|null}`, `safeFactory|null`;
  - `smartAccount:{delegator, delegationManager, entryPoint, hybridImpl, simpleFactory, enforcers:{…}}`;
  - `aa:{mode:'bundler'|'self-relay', bundlerPath:'/aa/bundler', paymasterPath:'/aa/paymaster', paymaster}|null`;
  - `relayer:{address, enabled, dailyBudgetLeftWei}|null`;
  - `localWalletAllowed`.
  - The browse-only fallback (`index.ts:92-105`) returns the same keys set to null or false.
- `POST /orders {signedOrder, owner?}` accepts types 0, 2 and 3. Every rejection is a 400 with a clear message: "nonce must be N", "Safe trading not enabled", "unknown smart-account delegate", "type 3 needs the ERC-1271 exchange", "account not deployed", and so on.
- `DELETE /orders/:id {address, signature, deadline}`: `address` must equal `order.owner`. The cancel domain's `verifyingContract` is `order.exchange`.
- `GET /orders?address=` (maker, unchanged) and `GET /orders?owner=` (new). Each row includes `exchange`, `signatureType`, `owner`, `cancelReason` and `parked: boolean`.
- `GET /redeems/pending?address=0x…`.
- Relay routes; each returns `{jobId}`, and the caller polls `GET /jobs/:id` until it gets `{status, result:{txHash}}`. Errors are 400 (rejected), 429 (rate limit) or 503 (budget used up, or relayer off).
  - `POST /relayer/7702/setup {user, authorization?, delegations:[SignedDelegation, SignedDelegation]}`
  - `POST /relayer/7702/redeem {user, delegation, slug}`
  - `POST /relayer/safe/create {owner, signature}`
  - `POST /relayer/safe/exec {safe, tx: SafeTx, signature, purpose:'redeem'|'withdraw'|'cancel'|'approve', slug?}`
  - `GET /relayer/status`
- `POST /aa/paymaster` (ERC-7677 JSON-RPC) and `POST /aa/bundler` (JSON-RPC proxy or self-relay). Both are owned by WP13.

**Web (WP10a provides, WP10b and Wave 3 consume)**
- `useWallet()` gains:
  - `owner: {kind:'provider', rdns, address} | {kind:'local', address} | null`;
  - `tradeFrom: 'self'|'safe'|'4337'` and `setTradeFrom()`;
  - `tradingAccount: {kind, owner, address, deployed, delegate}`;
  - `address` (now `tradingAccount.address`);
  - `isExternal` (now `kind !== "demo"`);
  - `smartStatus` and `refreshAccount()`.
- `lib/wallet-kinds/types.ts` defines `KindAdapter { kind; signatureType: 0|2|3; gasless; needsSetup(ctx); setup(ctx, onStatus); signOrder(ctx, unsigned); signCancel(ctx, order); redeem(ctx, market); withdraw?(ctx, amountE6) }`. Its context is `ctx = {config, tradingAccount, signer: ReadySigner, publicClient}`.
- `lib/wallet-kinds/index.ts` exports `adapterFor(tradingAccount, capabilities)`.
- The adapter files are `eoa.ts` (WP10b), `k7702.ts` (WP11), `safe.ts` (WP12) and `aa4337.ts` (WP13). WP10b creates the last three as stubs that throw `not implemented`.
- i18n keys: WP10a adds **all** of them, in both `en` and `ko`. Wave 3 only uses them. A WP that needs a new key adds it to `lib/i18n-pending.md` (WP14 merges these).

  | Group | Keys |
  |---|---|
  | `nav` | `nav.verexWallet`, `nav.verexWalletCreate`, `nav.tradeFrom`, `nav.tradeFromSelf`, `nav.tradeFromSafe`, `nav.tradeFrom4337` |
  | `wallet` | `wallet.badge7702`, `wallet.badgeSafe`, `wallet.badge4337`, `wallet.unknownDelegate`, `wallet.localKeyWarning`, `wallet.export`, `wallet.exportCopy`, `wallet.exportDownload`, `wallet.import`, `wallet.forget`, `wallet.forgetConfirm`, `wallet.owner`, `wallet.tradingAccount` |
  | `setup`, `safe` | `setup.oneClick`, `setup.gasless`, `setup.safeCreate`, `setup.aaEnable`, `setup.pending`, `setup.done`, `safe.summary.approve`, `safe.summary.redeem`, `safe.summary.withdraw`, `safe.summary.cancel` |
  | `aa`, `relay`, other | `aa.notDeployed`, `aa.bundlerDown`, `aa.exchangeNotActive`, `relay.rateLimited`, `relay.budgetExhausted`, `relay.rejected`, `relay.disabled`, `orders.parked`, `withdraw.toOwner` |

---

## 3. Work packages

### 3.0 Rules for every WP

**Ownership:**
- A WP edits **only** the files it lists.
- If it needs a change in someone else's file, it records the exact change in its final report, and WP14 applies it.
- No WP runs `git`, except WP0 and WP2's `forge install`.

**Never run:**
- `scripts/reset.sh`, `scripts/dev-local.sh`, `pnpm db:reset`, `prisma migrate dev`, `prisma migrate reset`;
- `forge script DeployCTF`;
- `next build` (it overwrites the `.next` folder that jay's `next dev` uses);
- a second `next dev` or API;
- `anvil_reset`, `evm_increaseTime`, `evm_mine`;
- rabbit's `scripts/verify-delegation.mjs` or `scripts/deploy-delegation.mjs`.

**Allowed state changes on :8545:**
- transactions from fresh keys;
- `anvil_setBalance` on fresh keys only;
- WP8's deploy.

**Type-checking:**
- `pnpm --filter @verex/api exec tsc --noEmit`
- `pnpm --filter @verex/web exec tsc --noEmit`
- `pnpm --filter @verex/sdk exec tsc` (this emits `dist`, which is intended: additive only)

**Tests:**
- API: `pnpm --filter @verex/api test`, which runs `tsx --test test/*.test.ts`.
- Web: from `packages/web`, `../api/node_modules/.bin/tsx --test test/*.test.ts`.
- SDK: `pnpm --filter @verex/sdk test` (vitest).

**Secrets:** never print a value from a `.env` file; refer to names only.

**Hot reload:** jay's :3000 reloads on every save; :4000 reloads only on a save or touch of `src/index.ts` (see §0 and §8c item 1). Write new modules first, and wire the imports last. Every WP ends with a green `tsc --noEmit` and with `curl :4000/health` and `curl :4000/config` answering.

### Wave 0 (serial)

**WP0 COORD**

*Owns:*
- the rabbit and jayverse-wallet branches;
- `packages/{web,api,sdk}/package.json`, dependency lines only;
- `pnpm-lock.yaml`.

*Steps:*
1. **Read-only preflight:**
   - verex branch and HEAD are as in §0;
   - `curl :4000/config` matches §2.1;
   - `web3_clientVersion` starts with `anvil/`, and `eth_chainId` is `0xaa36a7`;
   - `/markets` lists 11 markets.
2. **Branches:**
   - `git -C /Users/jay/work/jayverse-wallet switch -c claude/verex-smart-wallets`
   - `git -C /Users/jay/work/rabbit switch -c claude/verex-smart-wallets`
   - The rabbit switch carries the other uncommitted files along untouched. WP7 must not edit any of them: `app/chains/page.tsx`, `app/globals.css`, `app/live/7702/page.tsx`, `app/live/LiveRail.tsx`, `app/live/layout.tsx`, `app/live/stack/*`, `docs/tasks/current-plan.md`, `lib/chains.ts`, `lib/devnet.ts`, `lib/poc-cards.ts`, `middleware.ts`, `package.json`, `prisma/schema.prisma`, `scripts/deploy.sh`, and the untracked folders.
3. **Dependencies, one lockfile change:**
   - `pnpm --filter @verex/web add @metamask/smart-accounts-kit@1.7.0 --save-exact`
   - `pnpm --filter @verex/api add @metamask/smart-accounts-kit@1.7.0 --save-exact`
   - `pnpm --filter @verex/sdk add -D @metamask/smart-accounts-kit@1.7.0 --save-exact`
   - Then confirm viem still resolves to 2.48.8 in all three packages.

*Test:* `pnpm --filter @verex/web exec tsc --noEmit` and the api equivalent stay green, and :3000 and :4000 still answer.

### Wave 1 (parallel; the file sets don't overlap)

**WP1 C-EXCH: exchange v2, Safe factory, deploy script, forge tests**

*Files, all new, under `packages/contracts/`:*
- `src/exchange-v2/**`: copies of `BaseExchange.sol`, `CTFExchange.sol` (renamed `VerexCTFExchange.sol`), `interfaces/*`, `libraries/*` and `mixins/*` from `lib/ctf-exchange/src/exchange/`. Not `test/` or `scripts/`.
- `src/safe/VerexSafeFactory.sol` and `src/safe/SafeApprovals.sol`
- `script/DeploySmartWallets.s.sol`
- `test/VerexExchange1271.t.sol`, `test/mocks/Mock1271Account.sol` and `test/SmartWallets.fork.t.sol`

*Implement:*
- **In the copied files:**
  - Change `common/…` imports to `ctf-exchange/common/…`. This applies at `BaseExchange.sol:5` and to TransferHelper's `SafeTransferLib`.
  - Rename the contract to `VerexCTFExchange` and keep `Hashing("Polymarket CTF Exchange","1")`.
  - `libraries/OrderStructs.sol`: add `POLY_1271` as the fourth enum member. The typehash doesn't change.
  - `mixins/Signatures.sol`: add an explicit branch for EOA, POLY_PROXY, POLY_GNOSIS_SAFE and POLY_1271, and end with `return false`.
  - Add `verify1271Signature(signer, maker, digest, sig)`. It returns false when `signer != maker` or `maker.code.length == 0`. Otherwise it does a staticcall to `isValidSignature` with `{gas: 200_000}` and requires a 32-byte return equal to `0x1626ba7e`.
  - Types 1 and 2 return false when their factory is 0, instead of reverting.
- **`VerexSafeFactory`:**
  - pragma `=0.8.15`;
  - it imports the **original** `ctf-exchange/exchange/libraries/PolySafeLib.sol`, so the derived address matches A's `getSafeAddress` by construction;
  - its constructor takes `(masterCopy, fallbackHandler, approvals)`;
  - EIP-712 domain `EIP712Domain(string name,uint256 chainId,address verifyingContract)` with name "Polymarket Contract Proxy Factory", and `CreateProxy(address paymentToken,uint256 payment,address paymentReceiver)`;
  - `createProxy`:
    1. recover the owner with OpenZeppelin 4.7 ECDSA;
    2. require a non-zero owner and no code at the target address;
    3. CREATE2 with salt `keccak256(abi.encode(owner))` and initcode `PolySafeLib.getContractBytecode(masterCopy)`;
    4. call `setup([owner], 1, approvals, abi.encodeCall(SafeApprovals.approveExchanges, ()), fallbackHandler, paymentToken, payment, paymentReceiver)`;
    5. emit `ProxyCreation`.
  - `computeProxyAddress(owner) = PolySafeLib.getSafeAddress(owner, masterCopy, address(this))`.
- **`SafeApprovals`:**
  - immutables `jusd`, `ctf`, `exA`, `exB`;
  - `approveExchanges()` runs by delegatecall inside the Safe, and calls `approve(max)` and `setApprovalForAll(true)` for each non-zero exchange.
- **`DeploySmartWallets.s.sol`:**
  - It reads `VEREX_OPERATOR_KEY` with `vm.envUint` and broadcasts with that key. Never pass the key as a CLI argument.
  - Environment: `JUSD_ADDR`, `CTF_ADDR`, `EXCHANGE_ADDR`, `SAFE_MASTER_COPY`, `SAFE_FALLBACK_HANDLER`.
  - Preflight checks:
    - chain id is 11155111 or 31337;
    - every input address has code;
    - `A.isAdmin(deployer)`;
    - `A.getCollateral() == jusd` and `A.getCtf() == ctf`.
  - Steps, in order:
    1. Deploy `B = new VerexCTFExchange(jusd, ctf, 0, 0)`.
    2. Deploy `SafeApprovals(jusd, ctf, A, B)`.
    3. Deploy `F = new VerexSafeFactory(mc, fh, approvals)`.
    4. Call `A.setSafeFactory(F)` and `B.setSafeFactory(F)`.
    5. Operator approvals to B: `jusd.approve(B, <same amount as seed.ts:759-771>)` and `ctf.setApprovalForAll(B, true)`.
    6. Print the labels in §2.6.

*Test:*
- Run `forge build`, then `forge test --match-path test/VerexExchange1271.t.sol`. Set it up like `CTFFillOrder.t.sol:59-96`. Cases:
  - a type-3 fill and match succeed through `Mock1271Account`, which holds an owner key and the ERC-1155 hooks;
  - a wrong signature gives `InvalidSignature`;
  - signer ≠ maker fails;
  - a maker with no code fails;
  - type 0 behaves as before;
  - type 2 with a zero factory returns false;
  - `hashOrder` equals upstream's except for `verifyingContract`.
- Run `FORK_URL=http://127.0.0.1:8545 forge test --match-path test/SmartWallets.fork.t.sol`. The test uses `vm.createSelectFork(vm.envString("FORK_URL"))` and returns early when `FORK_URL` is unset. Forge forks in memory and sends nothing to anvil. In the fork, the test:
  1. deploys B, the approvals and F;
  2. calls `vm.prank(0xABDB…)` then `A.setSafeFactory(F)`;
  3. with a fresh owner, checks `A.getSafeAddress(o) == F.computeProxyAddress(o) == the created Safe`;
  4. checks the Safe's allowances on A and B;
  5. receives ERC-1155 tokens at the Safe;
  6. fills a type-2 order through `A.matchOrders` on a fresh condition (`prepareCondition`, plus `registerToken` pranked as the operator);
  7. fills a type-3 order on B from the existing Hybrid `0x4663…8c1b` (owner anvil #1, usable only in memory), using `deal` for jUSD and pranked approvals. This confirms the raw-digest `isValidSignature`.
- The existing suite stays green.
- `out/CTFExchange.sol/CTFExchange.json` still exists (contracts Unknown 8).

**WP2 C-AA: paymaster contracts in an isolated foundry profile**

*Files:*
- `packages/contracts/foundry.toml`: add a `[profile.aa]` block only, with `src='src-aa'`, `test='test-aa'`, `script='script-aa'`, `out='out-aa'`, `cache_path='cache-aa'`, `auto_detect_remappings=false`, and remappings `@openzeppelin/contracts/=lib/oz-v5/contracts/` and `account-abstraction/=lib/account-abstraction/contracts/`.
- `.gitmodules`, `packages/contracts/foundry.lock`, `lib/account-abstraction` (v0.7.0) and `lib/oz-v5` (OpenZeppelin v5.0.2). Install with `forge install eth-infinitism/account-abstraction@v0.7.0` and `forge install oz-v5=OpenZeppelin/openzeppelin-contracts@v5.0.2`.
- New `src-aa/VerexPaymaster.sol`: `contract VerexPaymaster is VerifyingPaymaster`, with the constructor `(IEntryPoint, signer)`.
- New `script-aa/DeployPaymaster.s.sol`: `new VerexPaymaster(EP07, vm.envAddress("PAYMASTER_SIGNER_ADDR"))`, then `deposit{value: 10 ether}()`, broadcast with `vm.envUint("VEREX_RELAYER_KEY")`, printing `VerexPaymaster: 0x…`.
- New `test-aa/Paymaster.fork.t.sol`.
- Root `.gitignore`: add `packages/contracts/out-aa/` and `packages/contracts/cache-aa/`.

*Test:*
- `forge remappings` in the **default** profile gives the same output before and after the install. Save both outputs and diff them; `common/`, `exchange/` and `openzeppelin-contracts/` must be unchanged.
- The default `forge build` stays green.
- Run `FOUNDRY_PROFILE=aa FORK_URL=http://127.0.0.1:8545 forge test`. In memory, the test deploys the paymaster and deposits, then sends a v0.7 `PackedUserOperation` for a fresh eth-infinitism SimpleAccount v0.7 (factory `0x91E6…8985`) through `handleOps`. A correct paymaster signature succeeds; a tampered one reverts with `AA34`.
- Record the exact `paymasterAndData` layout and the `getHash` inputs, taken from `lib/account-abstraction/contracts/samples/VerifyingPaymaster.sol`, in the WP report for WP13.

**WP3 SDK**

*Files under `packages/sdk/`:*
- Changed: `src/types.ts` (add `POLY_1271 = 3`), `src/exchange.ts` (`nonces`, `validateOrder`, `getSafeAddress`, `getSafeFactory`, `isValidNonce`; the ABI already has them all) and `src/index.ts` (exports).
- New: `src/smart-account.ts`, `src/delegation.ts`, `src/safe.ts`, `test/delegation.test.ts` and `test/safe.test.ts`.
- `test/orders.test.ts` gains type 2 and type 3 round trips.

*Implement* the exports in §2.6. Delegation terms:
- AllowedTargets: the packed target addresses.
- AllowedMethods: the packed 4-byte selectors.
- ValueLte: a `uint256`.
- ExactCalldata: the raw calldata.
- AllowedCalldata: a `uint256` start index followed by the value bytes.

The three templates (T11), each with `delegate = relayer` and `authority = ROOT`:
- **jusdApprove:** AllowedTargets[jUSD], AllowedMethods[`approve`], ValueLte(0), ExactCalldata(`approve(exchange, max)`).
- **ctfApprove:** AllowedTargets[CTF], AllowedMethods[`setApprovalForAll`], ValueLte(0), ExactCalldata(`setApprovalForAll(exchange, true)`).
- **redeem:** AllowedTargets[CTF], AllowedMethods[`redeemPositions(address,bytes32,bytes32,uint256[])`], ValueLte(0), AllowedCalldata(4, pad32(jUSD)), AllowedCalldata(36, bytes32(0)).

These were proven by eth_call (rabbit-delegation fact 14).

*Test:*
- `pnpm --filter @verex/sdk test`. The **golden test** checks that the encoded caveats, `hashDelegation`, the typed-data hash and the `redeemDelegations` calldata are byte-identical to kit 1.7.0's `createDelegation`, `encodeDelegations` and delegation hash.
- `safe.test.ts`: the CreateProxy typehash starts with `0xdee5f558`, and the SafeTx typehash is the 1.3.0 constant.
- Then run `pnpm --filter @verex/sdk exec tsc` (not `pnpm build`, which would run sync-abis while WP1 is writing `out/`).
- No existing export is renamed or removed.

**WP4 DB**

*Files:*
- `packages/api/prisma/schema.prisma`
- a new migration folder `packages/api/prisma/migrations/20261202120000_smart_wallets/migration.sql`

*Implement:* the schema in §2.6, plus the backfill SQL. `ALTER TYPE "ChainJobType" ADD VALUE 'RELAY'`.

*Run:*
- `pnpm --filter @verex/api exec prisma migrate deploy`
- `pnpm --filter @verex/api exec prisma generate`

*Test:*
- `prisma migrate status` is clean.
- SQL: `SELECT count(*) FROM "Order" WHERE signer IS NULL OR owner IS NULL OR exchange IS NULL` returns 0.
- `curl :4000/markets` and the book still answer. jay's old code is still running, and the new columns are nullable.
- `test/order-cancel.db.test.ts` still passes.

**WP5 INFRA: keys, funding, bundler script**

*Files:*
- New: `scripts/fork-guard.sh` (T16), `scripts/fund-local.sh`, `scripts/aa-local.sh`.
- Root `package.json`: add the scripts `fund:local` and `aa:bundler`.
- `scripts/README.md`: a new section.
- Root `.env`: **append** only.

*Implement:*
- **Generate fresh keys** with `node -e` and viem `generatePrivateKey`, from `packages/api`. Write them to `.env` without echoing them: `VEREX_RELAYER_KEY`, `VEREX_PAYMASTER_SIGNER_KEY`, `ALTO_EXECUTOR_PRIVATE_KEYS`, `ALTO_UTILITY_PRIVATE_KEY`.
- **Add the settings:** `VEREX_RELAYER_RATE_PER_MIN=6`, `VEREX_RELAYER_DAILY_GAS_WEI=1000000000000000000`, `VEREX_AA_MODE=bundler`, `VEREX_BUNDLER_URL=http://127.0.0.1:4337`.
- **`fund-local.sh`:**
  - runs the guard;
  - refuses any address on the forbidden list (§2.1);
  - calls `cast rpc anvil_setBalance <addr> 0x56BC75E2D63100000` for the relayer, the Alto executor and the Alto utility key;
  - prints addresses only.
- **`aa-local.sh`:**
  - runs the guard;
  - checks with `getCode` that EntryPoint v0.7, SimpleFactory, the Hybrid impl, DM and `0x63c0…` all have code;
  - refuses if :4337 is busy;
  - runs `npx -y @pimlico/alto@0.0.21 --rpc-url http://127.0.0.1:8545 --entrypoints 0x0000000071727De22E5E9d8BAf0edAc6f37da032 --executor-private-keys "$ALTO_EXECUTOR_PRIVATE_KEYS" --utility-private-key "$ALTO_UTILITY_PRIVATE_KEY" --safe-mode false --port 4337 --enable-cors --enable-debug-endpoints --log-level info` in the foreground. **Never** use :3000, which is Alto's default.

*Test:*
- Run `fund-local.sh` once and check the three balances.
- Do **not** start Alto here; WP14 does that.

**WP6 JW: Jayverse Wallet P5**

*Repo:* `/Users/jay/work/jayverse-wallet`, branch `claude/verex-smart-wallets`.

*Files:*
- `extension/src/background.ts`, `extension/src/popup.ts`, `extension/src/content.ts`, `extension/manifest.json`
- new `extension/tsconfig.json`
- new `extension/e2e/smart-account.e2e.cjs`

*Implement (jayverse-wallet map, "What the build must change here"):*
- **Constants:** `DELEGATOR = 0x63c0…` and `BATCH_MODE = 0x01‖00×31`.
- **`accountKind(addr)`:** returns `'eoa'`, `'smart'` or `'other'`, and refuses `'other'`.
- **`sendBatch`:**
  - takes a promise-chain mutex;
  - adds `signAuthorization({contractAddress: DELEGATOR, executor:'self'})` while the account is still `'eoa'`;
  - sends with `sendTransaction({to: self, data: execute(BATCH_MODE, abi.encode((address,uint256,bytes)[])), authorizationList?})`.
- **New handlers:**
  - `wallet_getCapabilities`: `ready`, `supported` or `unsupported`;
  - `wallet_sendCalls`: reply 5710 on the wrong chain, 4100 on the wrong `from`, 5700 on a required capability it doesn't support; it returns `{id: txHash}`;
  - `wallet_getCallsStatus`: status 100, 200 or 500 with receipts;
  - `jayverse_upgradeSmartAccount`: accepted only from extension pages, where `_sender.tab` is absent.
- **Error replies:** include `code`.
- **`eth_sendTransaction`:** check that `from` is the unlocked account.
- **Popup:** a badge, plus an "Upgrade to smart account" button.
- **`content.ts:26`:** post events with `target:"jayverse-event"` (fixes `chainChanged`).
- **Manifest:** version 0.3.0, with the description fixed.

*Test:*
- `pnpm build:ext`, and `npx tsc -p extension/tsconfig.json --noEmit`.
- E2E steps 1–6 from the map, using the playwright-core harness pattern (persistent context with `--load-extension=<dist>`, unlock through `chrome.storage.session`), with a **fresh** throwaway key and the `fork` network. The host page is `http://localhost:3000`; the script calls `window.ethereum` methods directly. The final step, placing and cancelling a Verex order, moves to WP14.
- If an empty `execute` batch reverts, upgrade with a type-4 send to `0x0` with no data (jayverse-wallet map, Unknowns).

**WP7 RABBIT: P4 agent budget from a 7702 U, plus cleanup**

*Repo:* `/Users/jay/work/rabbit`, branch `claude/verex-smart-wallets`.

*Files:*
- Changed: `lib/delegation.ts`, `app/api/agent/mandate/prepare/route.ts`, `app/api/agent/mandate/route.ts`, `app/live/agent/console/MandatePanel.tsx`, `lib/agent-tick.ts`, `app/api/agent/participants/route.ts`.
- New: `app/live/agent/console/AgentPositions.tsx`, `scripts/p4-7702-e2e.mts`.
- Cleanup: `lib/verex-client.ts` (remove `encodeBetCalls`, `:244-291`), `app/api/markets/quote/route.ts`, `app/markets/BetDrawer.tsx`, and `lib/aa-bet.ts` if nothing else imports it.
- **None** of the files WP0 listed as someone else's.

*Implement:*
- **`lib/delegation.ts`:**
  - add a `delegatorKind: '7702'|'hybrid'` stored inside the `StoredMandate` JSON (T18);
  - in 7702 mode, require `getCode(owner) == 0xef0100‖environment.implementations.EIP7702StatelessDeleGatorImpl`, set `delegator = owner`, and skip `ownerSmartAccount` and `ensureOwnerDeployed`;
  - refresh the stale comments at `:33-40` and `:128-136`.
- **`prepare/route.ts:71-83`:** branch on the kind; for 7702, use the faucet to fund U and don't deploy.
- **`MandatePanel.tsx:222-227`:** choose the path by **wallet kind**: MetaMask takes 7715 (already works on the fork); any other injected 7702 wallet signs the delegation directly; 31337 keeps Hybrid.
- **Mandate route `DELETE`:**
  - return the calldata for `DM.disableDelegation(delegation)`; for 7715, decode the delegation from `context` with the kit's `decodeDelegations`;
  - MandatePanel sends it from U through the wallet;
  - the route confirms by reading `disabledDelegations(hash)`;
  - the DB row stays as a mirror.
- **`agent-tick.ts:243-263`:** draw exactly the order's `jusdE6`, and count what was drawn, not `placed.totalJusd`.
- **Agent positions:** the participants route adds `verex.wallet(agentAddress())` positions, and `AgentPositions.tsx` shows them.
- **Cleanup:** remove the operator-only `fillOrder` leg. The bet drawer shows that bets go through signed orders.

*Test:*
- `npx tsc --noEmit` in rabbit.
- `scripts/p4-7702-e2e.mts` (run with tsx, rabbit env, against :8545):
  1. take a fresh U, funded with `anvil_setBalance` and faucet jUSD;
  2. self-upgrade U with `signAuthorization(executor:'self')` and a type-4 send to itself, as in rabbit's `/live/7702`;
  3. `buildMandate` with cap 10 and expiry now + 1 h;
  4. U signs it;
  5. `simulateMandateDraw` and `redeemMandate` succeed for 5;
  6. a draw of 6 more reverts with `ERC20TransferAmountEnforcer:allowance-exceeded`;
  7. U sends `disableDelegation`;
  8. the next draw reverts.
- No `evm_increaseTime`, and no use of `.delegation-anvil.json`.

### Wave 2 (parallel; needs Wave 1)

**WP8 DEPLOY: deploy B, F, P on :8545 and record them in ChainConfig**

*Depends on:* WP1, WP2, WP3, WP4, WP5.

*Files, all new:*
- `packages/api/scripts/deploy-smart-wallets.ts`
- `packages/api/scripts/set-active-exchange.ts`
- `packages/api/scripts/lib/fork-guard.ts`

Do not import `prisma/seed.ts`; it runs when imported.

*Implement `deploy-smart-wallets.ts`:*
1. Run the guard (T16).
2. **Idempotent:** if `ChainConfig.exchange1271Addr` is set and has code, say so and go straight to the registration step.
3. **Preflight:**
   - no `ChainJob` is PENDING or RUNNING;
   - the operator's `pending` nonce equals its `latest` nonce (avoids clashing with the worker);
   - the operator is A's admin.
4. Run `forge script script/DeploySmartWallets.s.sol --rpc-url $RPC --broadcast`.
   - Pass the environment from ChainConfig plus T5's singleton and handler.
   - Pass the key through the environment only.
   - Parse the printed labels.
5. Run `FOUNDRY_PROFILE=aa forge script script-aa/DeployPaymaster.s.sol --broadcast`, with `PAYMASTER_SIGNER_ADDR` derived from `VEREX_PAYMASTER_SIGNER_KEY`.
6. For every `Market` row, if `B.registry(yesTokenId)` is not set yet, call `registerToken(yes, no, conditionId)` on B through the sdk (`sdk/src/exchange.ts:47`). Ignore `AlreadyRegistered`.
7. `prisma.chainConfig.update({where:{id:1}})` with `exchange1271Addr`, `safeFactoryAddr`, `safeApprovalsAddr` and `paymasterAddr`. Leave **`activeExchange` alone**, and never use deleteMany or create.
8. Print a summary.

*Implement `set-active-exchange.ts <legacy|erc1271>`:*
- run the guard;
- for `erc1271`, require that B has code and that every market is registered on B;
- update the row;
- print how many OPEN or PARTIALLY_FILLED orders are now parked;
- never cancel anything.

*Test (eth_call):*
- B has code; `B.getCollateral() == jUSD`; `B.getCtf() == CTF`;
- `A.getSafeFactory() == F` and `B.getSafeFactory() == F`;
- `B.isOperator(operator)`; the operator's allowance and `isApprovedForAll` on B;
- `B.registry(yes)` is set for all 11 markets;
- `EntryPoint.balanceOf(P) == 10 ETH`;
- `/config.exchange` is still A, and `/markets` still lists 11.
- A second run prints "already deployed" and sends nothing.

**WP9a API-ORDERS: intake, settlement fault, cancel, worker**

*Depends on:* WP3, WP4. It uses the `chain` interface WP9b provides.

*Files:*
- Changed: `packages/api/src/book.ts`, `src/cancel-auth.ts`, `src/order-cancel.ts`, `src/worker.ts`.
- New: `src/order-verify.ts`, `src/settle-fault.ts`, `src/aa-account.ts` (`src/revert.ts` came from WP9b-core).
- Tests: new `test/order-verify.test.ts` and `test/settle-fault.test.ts`; updated `test/cancel-auth.test.ts`.

*Implement:*
- **`order-verify.ts` `verifyOrderSignature(order, {exchange, chainId, owner?})`.** It replaces `book.ts:222-223` and `:240-246`.
  - The type checks follow §2.2–2.5.
  - Type 1 is always rejected.
  - For every type, it then:
    1. requires `nonce == exchange.nonces(maker)`;
    2. runs `validateOrder` by eth_call, mapping `InvalidSignature`, `InvalidNonce`, `OrderExpired`, `OrderFilledOrCancelled` and `InvalidTokenId` to 400 errors.
  - For a contract maker on a BUY order, it probes `onERC1155Received` (the probe from `seed.ts:706-756`).
  - It returns `{signer, owner, signatureType}`.
- **`book.ts`:**
  - **`placeOrder`:**
    - compute `takerOwner`;
    - the lock query at `:450-457` becomes `AND COALESCE(owner, maker) <> ${takerOwner} AND COALESCE(exchange, ${legacy}) = ${chain.exchangeAddr}`;
    - `tx.order.create` (`:570-585`) writes `signer`, `owner`, `signatureType` and `exchange`;
    - demo orders get `owner = maker = account(i)` and `exchange = active`;
    - `checkExternalFunds` reads the allowance for the active exchange.
  - **Book and depth reads** (`book.ts:784`, `:820`) and every OPEN-order query filter on the active exchange. `GET /orders` rows add a computed `parked` flag.
  - **`SETTLE_MATCH`:**
    - settle with `chain.exchangeFor(makerRow.exchange ?? legacy).matchOrders` (`:896-898`), and add `exchange` to `SettlePayload`;
    - wrap **each fill** in try/catch;
    - on a revert, call `classifyFillFailure()`.
    - When the maker is at fault: mark the trades FAILED, decrement the maker's and **the taker's** `sizeFilled`, set the maker CANCELLED with `cancelReason`, roll back the market volume, and continue with the remaining fills.
    - When the taker is at fault: cancel what's left of the taker and stop.
    - When the error is transient (RPC or gas): throw, so the job retries.
  - **`onFailed` (`:910-945`):** keep `reopenOrCancelMaker` only when the failure was not the maker's fault, and always decrement the taker's `sizeFilled`.
  - **`cancelOpenOrderSigned` (`:741-757`):** pass `order.owner ?? order.maker`, use `verifyingContract: order.exchange ?? legacy`, and inject `verify = publicClient.verifyTypedData`.
- **`settle-fault.ts`:** the pure `classifyFillFailure({makerValid, takerValid, makerReceiveOk, takerReceiveOk, makerFundsOk, takerFundsOk, transient})`, plus a `NonRetryableSettleError` with `retryable=false`.
- **`cancel-auth.ts`:** require `address == order.owner`, and check the signature through an injected `verify(typed, address, sig)`. The module stays free of chain imports.
- **`worker.ts`:**
  - the `onFailed(job, error, cause?)` signature;
  - `retryable === false` fails at once;
  - keep a `result` the handler stored (`:135-138`);
  - lanes: `registerHandler(type, h, {lane})`, where the `relayer` lane is its own serial loop (`:64-80`).
- **`aa-account.ts`:** `hybridAddressFor(owner)` through the kit, with `deployParams [owner,[],[],[]]` and `deploySalt '0x'`. Cache the results.

*Test:*
- `test/order-verify.test.ts`, offline with viem local accounts and a stubbed reader:
  - type 0 passes with empty code and with the `0x63c0` designator; any other designator gives 400;
  - type 2 passes or fails by factory, derivation and deployment;
  - type 3 passes or fails by active exchange, designator, derivation and the 1271 result;
  - a nonce mismatch gives 400.
- `test/settle-fault.test.ts`: the classification table.
- `test/cancel-auth.test.ts`: the owner rule, with viem's offline `verifyTypedData`.
- Existing tests stay green, and `tsc --noEmit` is green.
- A live check against :4000 after reload: a demo order still places and settles, and `/markets` still answers.

**WP9b API-PLATFORM: chain, config, relayer skeleton, market registration**

*Depends on:* WP3, WP4.

*Files:*
- Changed: `packages/api/src/chain.ts`, `src/index.ts`, `src/resolve.ts`, `src/market-create.ts`, `src/group-create.ts`, `src/mm-admin.ts`.
- New: `src/relayer/index.ts`, `src/relayer/policy.ts`, `src/relayer/send.ts`, `src/relayer/routes.ts`.
- New stubs that Wave 3 owns: `src/relayer/kind-7702.ts`, `src/relayer/kind-safe.ts`, `src/relayer/kind-aa.ts`.
- Test: new `test/relayer-policy.test.ts`.

*Implement:*
- **`chain.ts`:** everything in §2.6 under "API internals", including the cache key (`:199-208`).
- **`index.ts`:**
  - the `/config` fields (`:63-107`);
  - `GET /orders?owner=`;
  - `GET /redeems/pending`;
  - import `revertDetail` from `./revert`;
  - register `RELAY` with `{lane:'relayer'}` through `relayer/index.ts`;
  - call `registerRelayerRoutes(app)`.
- **`relayer/routes.ts`:**
  - `GET /relayer/status`;
  - calls each kind's `register(app)`;
  - a RELAY job dispatches to the kind's `handleRelayJob`.
- **`relayer/send.ts`** and **`relayer/policy.ts`:** as in §2.6.
- **`resolve.ts`:**
  - `pendingRedeems(address)` next to the index form (`:452`);
  - export `recordExternalRedeem` for relayed redeems.
- **`market-create.ts:101-106` and `group-create.ts:290`:** register new markets on A **and**, when it's set, on B.
- **`mm-admin.ts:113`:** filter by the active exchange.

*Test:*
- `test/relayer-policy.test.ts`: the rate limit, the rolling budget, and the allow and deny cases for each decoder (approve to another spender, a transfer to someone other than the owner, redeem with other collateral, an unresolved conditionId).
- `tsc --noEmit` is green.
- `curl :4000/config` shows the new fields, with `activeExchange: "legacy"`, `exchanges.erc1271 = B` and `safeFactory = F`. `/relayer/status` shows the relayer as enabled.

**WP10a WEB-WALLET: wallet model, Verex wallet, picker, i18n**

*Depends on:* WP3 (types). It uses the API contract in §2.6.

*Files under `packages/web/src/`:*
- Changed: `components/WalletProvider.tsx`, `lib/wallets.ts`, `lib/wallet-signing.ts`, `lib/api.ts`, `lib/i18n.ts`, `components/SiteNav.tsx`.
- New: `lib/local-wallet.ts`, `lib/trading-account.ts`, `components/SmartAccountBadge.tsx`, `components/VerexWalletMenu.tsx`, `test/trading-account.test.ts`.

*Implement (web map):*
- **`WalletProvider.tsx`:**
  - the `local` selection;
  - `tradeFrom`, stored under `verex-trade-from` per owner;
  - `tradingAccount` derivation:
    - Safe: `exchange.getSafeAddress(owner)`; if it reverts, the Safe option is hidden;
    - 4337: the address comes from a dynamic import of the kit;
  - `walletKey = ext:${owner}:${mode}`;
  - `smartStatus` from `getCode`;
  - `isExternal = kind !== "demo"`.
- **`wallets.ts`:**
  - a `VEREX_LOCAL` id outside `KNOWN_WALLETS`;
  - `walletName`;
  - `isMethodUnsupported(e)`, true for -32601, 4200 and 4100.
- **`local-wallet.ts`:**
  - generate, restore, export (reveal, copy, download), import and forget;
  - the key never goes to the API.
- **`wallet-signing.ts`:**
  - `readySigner` takes an owner and the trading account;
  - a local owner gets `http(config.rpcUrl)`, **never** the chain's default RPC, and an assertion that `eth_chainId` matches;
  - `buildLimitOrder({maker, signer, signatureType, nonce})`, with the nonce from `exchange.nonces(maker)`.
- **`trading-account.ts`:** pure functions for kind → signature type, maker and signer.
- **`api.ts`:**
  - the `ApiConfig` fields;
  - relay client calls and job polling;
  - `cancelOrderSigned` sends `address = owner`;
  - `GET /orders?owner=`.
- **`SiteNav.tsx`:**
  - `local:verex` under "Your wallets";
  - a "Trade from" optgroup;
  - compact labels for the `w-20` select;
  - Safe hidden while `safeFactory` is null; 4337 hidden unless `activeExchange === 'erc1271' && aa`;
  - the Verex wallet only when `localWalletAllowed`.
- **`SmartAccountBadge.tsx`:** the badge, with a warning for an unknown delegate.
- **`VerexWalletMenu.tsx`:** built like `FaucetButton.tsx:151-211`.
- **`i18n.ts`:** every key in §2.6, in both `en` and `ko`.

*Test:*
- `test/trading-account.test.ts`;
- `tsc --noEmit`;
- with jay's :3000, the demo and MetaMask/Jayverse selections behave exactly as before.

**WP10b WEB-TRADE: dispatch trade surfaces through the kind adapters**

*Depends on:* WP10a's interface (§2.6).

*Files under `packages/web/src/`:*
- Changed: `components/ExternalTradePanel.tsx`, `components/OpenOrders.tsx`, `lib/external-redeem.ts`, `app/portfolio/PortfolioClient.tsx`.
- New: `lib/wallet-kinds/types.ts`, `lib/wallet-kinds/index.ts`, `lib/wallet-kinds/eoa.ts`.
- New stubs: `lib/wallet-kinds/k7702.ts`, `safe.ts`, `aa4337.ts`.
- Test: new `test/wallet-kinds.test.ts`.

*Implement:*
- **`ExternalTradePanel.tsx`:**
  - `submit` (`:114-146`) goes through `adapter.signOrder`;
  - `ApproveTrading.check` (`:434-480`) reads at `tradingAccount.address`, and runs the chain and `wrongRpc` checks only for a provider owner;
  - `approve` (`:496-521`) goes through `adapter.setup`;
  - `noGas` (`:474`, `:560`) is hidden when the adapter is gasless;
  - the note at `:370` shows both the owner and the trading account.
- **`eoa.ts`:** today's behaviour, moved here unchanged.
- **`OpenOrders.tsx:45-52`:** drop the `kind === "external"` gate, sign with `adapter.signCancel` using the order's `exchange` domain, and label parked orders.
- **`external-redeem.ts`:** becomes `adapter.redeem` and reports `address = tradingAccount.address`.
- **`PortfolioClient.tsx` (`:156`, `:164-170`, `:271-273`):** pass the owner and the trading account, and label the balance card by kind.

*Test:*
- `test/wallet-kinds.test.ts` (adapter selection);
- the existing `approval.test.ts` stays green;
- `tsc --noEmit`;
- on :3000 with the Jayverse Wallet before P5, the existing type-0 approve, order, cancel and redeem still work.

### Wave 3 (parallel; one track per WP, needs Wave 2)

**WP11 TRACK-A (7702)**

*Files:*
- `packages/api/src/relayer/kind-7702.ts` and new `packages/api/test/relayer-7702.test.ts`
- `packages/web/src/lib/smart-account-7702.ts` and `packages/web/src/lib/wallet-kinds/k7702.ts`
- new `packages/web/test/delegation-template.test.ts`
- new `packages/api/scripts/e2e-7702.ts`

*API side:*
- **`/relayer/7702/setup`:**
  - recover the authorization's signer and require it to be the user;
  - require `address == 0x63c0…`, `chainId == 11155111` (never 0) and `nonce == getTransactionCount(user)`;
  - refuse if U is already delegated to something other than `0x63c0`;
  - rebuild both templates for (user, relayer, jUSD, CTF, active exchange) and require byte equality apart from the signature;
  - simulate with `call({authorizationList})`, then send a type-4 transaction `to: DM` (max gas 1.5M);
  - without an authorization, send a plain `redeemDelegations`.
- **`/relayer/7702/redeem`:**
  - require the redeem template for that user;
  - require the market to be RESOLVED;
  - execution: `redeemPositions(jUSD, 0, conditionId, [1,2])`;
  - after the receipt, call `recordExternalRedeem(slug, user, txHash)`.
- Decode reverts with the DelegationManager ABI.

*Web side:*
- **`smart-account-7702.ts`:** `readDelegation`, `atomicCapability`, `setupViaSendCalls` (`forceAtomic`), `signUpgradeAuthorization` (chainId 11155111, never 0), `signPinnedDelegation` (refuses anything other than a template).
- **`k7702.ts` adapter:**
  - provider owner with an atomic capability: `sendCalls` for setup, and today's redeem;
  - local owner: relayer setup and relayer redeem, with the signed redeem delegation stored in localStorage under `verex-local-delegations:<U>:<exchange>`;
  - orders and cancels are type 0, signed by the owner.

*Test:*
- `relayer-7702.test.ts`: template mismatch, authorization checks (chainId 0, wrong address, wrong nonce), an unresolved market.
- `delegation-template.test.ts`: the web refuses a tampered spender.
- An eth_call-level check on the fork: the setup calldata simulates OK for a fresh U.
- `e2e-7702.ts`, which runs in WP14:
  1. take a fresh local key with 0 ETH and faucet jUSD;
  2. relayer setup;
  3. check that the code is `0xef0100‖63c0` and that both allowances are set;
  4. a type-0 BUY fills against the MM;
  5. cancel a resting order;
  6. resolve a test market through the existing local resolve route, then redeem through the relayer;
  7. U's `eth_getBalance` stays 0 throughout;
  8. a non-template delegation gives 400, and its raw `redeemDelegations` eth_call reverts with `ExactCalldataEnforcer:invalid-calldata`.

**WP12 TRACK-B (Safe)**

*Files:*
- `packages/api/src/relayer/kind-safe.ts` and new `packages/api/test/relayer-safe.test.ts`
- `packages/web/src/lib/safe.ts` and `packages/web/src/lib/wallet-kinds/safe.ts`
- new `packages/web/test/safe-summary.test.ts`
- new `packages/api/scripts/e2e-safe.ts`

*API side:*
- **`/relayer/safe/create`:** check that the factory domain's signature recovers to the owner and that no code is at `computeProxyAddress(owner)`; simulate; call `createProxy(0,0,0,sig)`; return the Safe address.
- **`/relayer/safe/exec`:**
  - require `getOwners() == [owner]` (threshold 1), the Safe's current `nonce()`, and zero for `safeTxGas`, `baseGas`, `gasPrice`, `gasToken` and `refundReceiver`;
  - `operation = 0`, or `1` only when `to` is MultiSendCallOnly, after checking its full address with `getCode`;
  - decode every inner call against `policy.allowCall`, adding `exchange.cancelOrder` and `incrementNonce` for the active exchange, and `jUSD.transfer(owner, x)`;
  - the signature must recover the owner over `safeTxTypedData`;
  - simulate, then call `execTransaction`;
  - for a redeem, record it with `address = safe`.

*Web side:*
- **`safe.ts`:** `safeAddress`, `describeSafeTx()` (a readable summary shown before every popup) and builders for redeem, withdraw and cancel.
- **`safe.ts` adapter:**
  - `needsSetup` checks for code at the Safe address;
  - `setup` signs CreateProxy and relays it;
  - orders are type 2 with maker = Safe and signer = owner;
  - cancel is the owner's off-chain signature;
  - redeem and withdraw are SafeTxs through the relayer.

*Test:*
- `relayer-safe.test.ts`: a non-zero gas field, a wrong nonce, a transfer to someone other than the owner, a delegatecall to anything other than MultiSendCallOnly.
- `safe-summary.test.ts`.
- `e2e-safe.ts`, which runs in WP14:
  1. take a fresh owner with 0 ETH;
  2. create the Safe;
  3. check its address with `A.getSafeAddress` and its allowances on A and B;
  4. faucet jUSD to the Safe;
  5. a type-2 BUY fills and the Safe holds ERC-1155 tokens;
  6. cancel by owner signature;
  7. redeem through a SafeTx, with a history row for the Safe;
  8. withdraw jUSD to the owner;
  9. the owner's ETH stays 0.

**WP13 TRACK-C (4337)**

*Files:*
- `packages/api/src/relayer/kind-aa.ts`, new `packages/api/src/aa-paymaster.ts`, new `packages/api/src/aa-bundler.ts`, new `packages/api/test/aa-paymaster.test.ts`
- `packages/web/src/lib/smart-account-4337.ts` and `packages/web/src/lib/wallet-kinds/aa4337.ts`
- new `packages/api/scripts/e2e-4337.ts`

*API side:*
- **`aa-paymaster.ts`:** ERC-7677 `pm_getPaymasterStubData` and `pm_getPaymasterData`.
  - `context.owner` is required, and `hybridAddressFor(owner)` must equal `sender`.
  - If there is a `factory`, it must be SimpleFactory.
  - Decode the Hybrid `execute(mode, data)` call, single or batch, and allow only:
    - `jUSD.approve(B, max)`;
    - `CTF.setApprovalForAll(B, true)`;
    - `B.cancelOrder` and `B.incrementNonce`;
    - `CTF.redeemPositions(jUSD, 0, resolvedCid, [1,2])`;
    - `jUSD.transfer(owner, x)`.
  - `validUntil = now + 300 s`.
  - Get the hash with an eth_call to `P.getHash(packedOp, validUntil, validAfter)`, with the layout from WP2's report. Sign with `signMessage({raw})` using `VEREX_PAYMASTER_SIGNER_KEY`.
  - It shares the relayer's rate limit and budget, using subject = owner.
- **`aa-bundler.ts`, `POST /aa/bundler`:**
  - forwards a fixed list of methods to `VEREX_BUNDLER_URL`: `eth_chainId`, `eth_supportedEntryPoints`, `eth_estimateUserOperationGas`, `eth_sendUserOperation`, `eth_getUserOperationReceipt`, `eth_getUserOperationByHash`, `pimlico_getUserOperationGasPrice`;
  - re-runs the allowlist before `eth_sendUserOperation`.
- **Self-relay fallback (T19), built only if the Alto smoke test fails:** answer the same methods locally, with fixed generous gas limits, and send `EntryPoint.handleOps([op], relayer)` through a RELAY job.
- **`kind-aa.ts`:** `register(app)` mounts both routes; it also handles the self-relay jobs.

*Web side:*
- **`smart-account-4337.ts`:**
  - `hybridAccount(owner)` with the kit's `toMetaMaskSmartAccount`, with the signer being the owner's wallet client or local account;
  - `createBundlerClient({transport: http('/backend/aa/bundler'), paymaster: createPaymasterClient({transport: http('/backend/aa/paymaster')}), paymasterContext: {owner}, userOperation:{estimateFeesPerGas: pimlico_getUserOperationGasPrice → fast}})`;
  - `sendUserOp(calls)` → `waitForUserOperationReceipt`, which returns the bundle `transactionHash`.
- **`aa4337.ts` adapter:**
  - setup is one UserOp that deploys the account and sets both approvals;
  - `signOrder` refuses until the account is deployed, signs the Order typed data with domain B through the owner, and the body includes `owner`;
  - redeem and withdraw are UserOps.

*Test:*
- `aa-paymaster.test.ts`: a wrong sender, a disallowed call, a non-owner transfer, an unresolved condition.
- Smoke-test Alto with `curl :4337 eth_supportedEntryPoints`, only once WP14 has started it. The self-relay decision is made there.
- `e2e-4337.ts`, which runs in WP14 after `set-active-exchange.ts erc1271`:
  1. take a fresh owner;
  2. the enable-trading UserOp leaves code at X and allowances on B;
  3. both the owner's and X's ETH stay 0;
  4. faucet jUSD to X;
  5. a type-3 BUY passes intake and fills on B, and X holds ERC-1155 tokens;
  6. cancel by owner signature;
  7. redeem through a UserOp, with a history row for X;
  8. withdraw to the owner.

### Wave 4 (serial)

**WP14 VERIFY: integration on :8545 and :3000**

*Files:* it may fix bugs inside any WP's files (and records which WP each fix belongs to). It also merges `lib/i18n-pending.md`, if one exists, into `i18n.ts` and deletes the file.

*Sequence:*
1. Type-check everything; run all unit test suites and `forge test` (default profile, `aa` profile, and the fork tests).
2. Run `scripts/aa-local.sh` in the background on :4337, and smoke-test it with `eth_supportedEntryPoints`. Alto is not a Verex dev server and doesn't touch :3000, :4000 or :8545 state beyond sending its own transactions. Stop it at the end unless jay wants it kept.
3. With `activeExchange = legacy`: run `e2e-7702.ts`, `e2e-safe.ts`, WP6's Playwright P5 test (now including the order fill and cancel step), and WP7's `p4-7702-e2e.mts`.
4. Run `set-active-exchange.ts erc1271`. Check that `/config.exchange == B`, that the MM re-quotes on B on its next cycle (`mm.ts:73-76` cancels and re-places), and that A's user orders show as parked.
5. Run `e2e-4337.ts`.
6. **Four-maker test** on one market on B: a plain EOA (type 0), a 7702 Verex wallet (type 0), a Safe (type 2) and a 4337 account (type 3) place crossing orders, fill against each other, and then cancel and redeem.
7. Playwright UI pass on :3000:
   - the picker shows Verex wallet and Trade from (self, Safe, smart account);
   - the badges render;
   - the portfolio shows each trading address.
8. Run `set-active-exchange.ts legacy`, and check that the parked A orders reappear in the book.
9. Report the diff summary per repo, uncommitted, for jay's review.

---

## 4. Risks and guards

**Relayer abuse:**
- Every relayed call is either a pinned delegation template (ExactCalldata, AllowedCalldata) or an inner call decoded against `policy.allowCall`.
- Each request is simulated before sending, and has a per-kind gas cap (1.5M for setup, 3M for `handleOps`).
- A per-subject rate limit and a rolling 24-hour budget are kept in `RelayerSpend`.
- 429 or 503 responses when a limit is hit.
- The relayer refuses unless `IS_LOCAL_NODE`.
- Its key sits in its own lane, so it never shares a nonce with the operator.
- The paymaster's signatures expire after 5 minutes, and it sponsors only allowlisted callData from Hybrid accounts derived from a known owner.

**Replay on the 11155111 fork:** the fork shares its chain id, DM, EntryPoint and Safe singletons with real Sepolia.
- Only fresh throwaway keys sign authorizations, delegations, UserOps and Safe transactions.
- `chainId` is never 0 in an authorization.
- The new operator deploys start at nonce ≥ 600, while real Sepolia's nonce is 447 (contracts fact 21).
- `packages/contracts/broadcast/` is gitignored.
- The fork guard (T16) is in every sending script.

**Re-delegation breaking ERC-1155 receipt:**
- The type-0 intake allows only empty code or the `0x63c0` designator.
- A contract maker on a BUY order gets the `onERC1155Received` probe.
- A settlement fault caused by the maker cancels that maker with `cancelReason`, instead of reopening it.
- The web badge warns about an unknown delegate, and the Jayverse Wallet refuses `'other'` code.
- **Watch:** if demo wallet #0 is anvil #0 (delegate `0xff0bdcd0…`), its BUY fills already fail today. WP9a must check this and report it (§7).

**Hot browser keys:**
- The key is in plain localStorage, for testnet only. A warning banner shows, and export and forget are available.
- The option appears only when the API runs on a local node.
- The key never goes to the API.
- Clients use `http(config.rpcUrl)` with a chain-id assertion, never viem's default Sepolia RPC (web fact 16).

**Not disturbing jay's setup:**
- The never-run list in §3.0.
- New database columns are nullable, and the migration runs with `migrate deploy` only.
- SDK changes are additive.
- B sits *beside* A, `activeExchange` stays `legacy` except during WP14, and parked orders are never cancelled.
- The WP8 preflight checks the operator's nonce and an idle job queue.
- Alto uses :4337, not :3000.
- jay's four uncommitted verex files and rabbit's unrelated uncommitted files are never edited.
- No commits.

**New code in the settlement path:** B's type-3 branch is covered by forge unit and fork tests, and the staticcall is gas-capped. A itself is untouched apart from `setSafeFactory`.

**Hot reload mid-edit:** a half-finished save can crash :4000 or :3000 until the next good save. Write new modules first, wire them last, and end every WP with a green `tsc`.

---

## 5. Done-when checks

**Design A, 7702 (on :8545 and :3000):**
- P1/P5:
  - With the Jayverse Wallet and a fresh key, `wallet_getCapabilities` answers `ready`.
  - One `wallet_sendCalls` succeeds with status 200. Afterwards `eth_getCode(U) == 0xef0100‖63c0c19a…`, jUSD allowance to the active exchange is max, and `isApprovedForAll` is true.
  - The capabilities now answer `supported`, and a second `sendCalls` carries no `authorizationList`.
  - A type-0 order fills, cancels and redeems.
  - The badge shows "Smart account".
  - Manual: jay repeats this in MetaMask.
- P2:
  - A fresh Verex wallet has `eth_getBalance(U) == 0` from setup to redeem.
  - The setup transaction is type 4, sent by the relayer.
  - It fills, cancels, and redeems through the relayer.
  - `PayoutRedemption.redeemer == U`, and the history row appears.
  - A non-template execution is rejected by the API, and reverts on-chain with `ExactCalldataEnforcer`.
  - The rate limit returns 429.
- P4:
  - The rabbit agent draws from a 7702 U within its cap.
  - A draw over the cap reverts with `allowance-exceeded`.
  - After the on-chain `disableDelegation`, draws revert.
  - The console shows the agent's positions.

**Design B, Safe:**
- `A.getSafeFactory() == B.getSafeFactory() == F`.
- For a fresh owner, `F.computeProxyAddress(o) == A.getSafeAddress(o)` and equals the created Safe.
- The owner's ETH is 0 throughout.
- The Safe has allowances on A and B.
- A type-2 order (maker = Safe, signer = owner) fills, and the Safe holds the outcome tokens.
- Cancel by owner signature works.
- Redeem by SafeTx works, with `redeemer == Safe` and a history row.
- jUSD withdraws to the owner.
- :3000 shows the caption "Trade from: Safe" (`header [data-trading-account="safe"]`; its tooltip's first line reads "Trade from: Verex Safe (no gas)") with a readable summary before each signature.

**Design C, 4337:**
- `ChainConfig.exchange1271Addr = B`, and B has code.
- `B.registry(yesTokenId)` is set for all 11 markets.
- `/config.exchanges.erc1271 == B`.
- With `activeExchange = erc1271`:
  - `/config.exchange == B`;
  - `:4337 eth_supportedEntryPoints` includes `0x0000000071727De22E5E9d8BAf0edAc6f37da032`;
  - `EntryPoint.balanceOf(P) > 0`.
- A fresh owner's enable-trading UserOp deploys X and sets its approvals on B, with the owner's and X's ETH both at 0.
- A type-3 order is accepted at intake, and `B.matchOrders` fills it.
- Cancel by owner signature works.
- Redeem by UserOp works, with `redeemer == X` and a history row.
- jUSD withdraws to the owner.
- :3000 shows the caption "Trade from: Smart account (4337)" (`header [data-trading-account="4337"]`; its tooltip's first line reads "Trade from: Smart account (no gas)").

**All three together:**
- On one market on B, four makers (plain, 7702, Safe, 4337) fill against each other, cancel and redeem, and each shows its own address in the portfolio.
- After `set-active-exchange legacy`, A's parked orders are back in the book.
- jay's :3000, :4000 and :8545 were never restarted, and `/markets` still lists 11.

---

## 6. Out of scope

- P3, the devnet 313370 launch: the backbone redeploy on the Jayverse jUSD `0x3090…19a6`, prod `/config`, funding the devnet relayer, and an ETH drip for MetaMask on devnet.
- Any prod or Cloud Run change.
- Alto or a paymaster on devnet (plan "Decisions left" #2).
- The session-signer order type 4 for agents.
- Embedded login (Privy, Turnkey, KMS).
- EIP-3009 gasless deposits.
- ERC-6492 counterfactual signatures.
- Changes to exchange A beyond `setSafeFactory`.
- A P4 grant UI signed with the Verex wallet's key (the key lives at the :3000 origin, and it's undecided who would store the grant), and showing agent positions in verex web (that needs an owner → agent link).
- Updating `seed.ts`. After any future `db:reset`, re-run `deploy-smart-wallets.ts`.
- Commits, pushes and PRs (jay reviews first).

---

## 7. Unknowns and assumptions to verify (owner WP in brackets)

1. Whether `hybridAddressFor(owner)` can be computed through the kit offline with a dummy signer. The fallback is reading `owner()` on a deployed Hybrid, which is also unverified. [WP9a, WP13]
2. Whether Alto 0.0.21 runs against anvil 1.6.0 with `--safe-mode false`, given the fee floor (base fee 7 wei). If it doesn't, build the T19 self-relay fallback. [WP13, WP14]
3. The VerifyingPaymaster v0.7 `paymasterAndData` offsets and `getHash` inputs; confirm them from the vendored source. [WP2 → WP13]
4. MultiSendCallOnly 1.3.0's full address, `0x40A2aCCbd92BCA938b02010E17A5b8929b49130D`; confirm with `getCode`. [WP12]
5. Whether an empty `execute` batch on `0x63c0` succeeds for the upgrade-only path in P5. [WP6]
6. MetaMask's real `wallet_getCapabilities` answer on the fork with a localhost RPC. This is a manual check by jay. [WP14]
7. Whether demo wallet #0 is anvil #0, whose delegate breaks ERC-1155 receipt. Check with `getCode` on the derived address. [WP9a]
8. Whether kit 1.7.0 (with ox 0.8.1) bundles under Next 14 with viem 2.48.8 when dynamically imported. [WP10a, WP13]
9. Whether jay's `tsx watch` picks up the regenerated Prisma client on its next source-triggered restart. If not, jay restarts it himself; no agent restarts it. [WP4]
10. Whether forge's artifact paths survive about 30 duplicated file names; `out/CTFExchange.sol/CTFExchange.json` must stay where it is. [WP1]
11. Whether the operator's pending transactions could clash with the worker during the WP8 deploy (mitigated by the preflight). [WP8]
12. Which caveats MetaMask's 7715 `erc20-token-allowance` context uses (ERC20PeriodTransfer or ERC20TransferAmount). Decode a real grant. [WP7]
13. The shape of `/jobs/:id` results for RELAY jobs; keep it compatible with the existing callers. [WP9b]
14. Whether the fault classification, using `validateOrder` plus the receive probe after a revert, separates maker faults from taker faults in practice. The unit tests cover the table, and the e2e covers one real maker fault. [WP9a, WP14]

---

## 8. Binding fixes from the completeness critic (2026-12-02)

These override §1–§7 wherever they disagree. The numbers are the critic's.

1. **The MM re-quotes after every flip.**
   - WP9b adds `action:"requote"` to `mmConfigWrite` in `mm-admin.ts`. It calls `repostAll()` and leaves `paused` unchanged.
   - `set-active-exchange.ts` posts `{accountIndex:0, action:"requote"}` after each flip, in both directions.
   - WP14 step 4 no longer waits for a "next cycle", since there isn't one. `postLadders` cancels MM orders on both exchanges, so only parked **non-MM** orders come back.
2. **A separate deployer key, and as few operator transactions as possible.**
   - New `VEREX_DEPLOYER_KEY` (fresh, funded by `fund-local.sh`).
   - The forge script runs under that key. It deploys B, SafeApprovals and F, then calls `B.setSafeFactory(F)`, `B.addAdmin(operator)` and `B.addOperator(operator)`.
   - The TypeScript wrapper uses the deployer key for every `registerToken` on B (the deployer is B's admin).
   - The operator sends only three transactions: `A.setSafeFactory(F)`, `jusd.approve(B)` and `ctf.setApprovalForAll(B)`. They go one at a time from the wrapper through viem, each with a fresh `pending` nonce and one retry on "nonce too low".
   - Drop the `A.isAdmin(deployer)` preflight. Run a forge dry-run (no `--broadcast`) first. The operator is itself 7702-delegated (inherited from real Sepolia).
3. **Settlement signs the taker for the payload's exchange.**
   - In WP9a, `buildSignedOrder` gets `exchangeAddr: p.exchange`, and `SettlePayload.exchange` is filled in when the match is made.
   - `set-active-exchange.ts` refuses to flip while any SETTLE_MATCH job is PENDING or RUNNING.
4. **Worker lanes.**
   - `claimNext(laneTypes)` filters `type: {in: laneTypes}` in both the `findFirst` and the claim `updateMany`.
   - Each lane has its own `draining` flag and its own `recoverStuck`, and `wake()` wakes every lane.
   - RELAY is registered in the same save that creates the relayer lane.
5. **RELAY jobs are idempotent.**
   - `relaySend` writes `{txHash}` to `job.result` and a `RelayerSpend` row with status SENT straight after broadcast.
   - A re-run that finds a hash waits on that receipt instead of sending again.
   - Policy rejections throw `retryable:false`.
6. **`RelayerSpend` can record paymaster sponsorship.**
   - Columns: `txHash String? @unique`, `userOpHash String? @unique`, `status` (SIGNED, SENT, MINED), and nullable gas fields.
   - Count only `pm_getPaymasterData` and real broadcasts.
   - Charge the budget at signing (`maxCost`), and reconcile through `eth_getUserOperationReceipt` in `/aa/bundler`.
7. **Wave 2 runs in order, so jay's live :4000 and :3000 never load half-wired code.**
   - The order is WP9b-core (additive `chain.ts` plus `revert.ts`, owned by WP9b) → WP9a → WP9b wiring (`index.ts`, relayer registration), and WP10a → WP10b.
   - WP9b's test allows `exchanges.erc1271` and `safeFactory` to be null. The check that they are set moves to WP8's test.
   - WP8's scripts import nothing from `src/`.
8. **The e2e tests never touch jay's markets.**
   - New `scripts/lib/e2e-market.ts` creates non-UMA markets through `POST /market-groups`, with the slug prefix `e2e-sw-`. It waits for CREATE_GROUP and checks the registry on A and B.
   - The e2e scripts resolve only `e2e-sw-` markets.
   - Instead of "lists 11", WP0 snapshots jay's 11 slugs, statuses and centers, and WP14 compares the snapshot at the end.
9. **The four-maker test gets B approvals first.** WP14 step 6 re-runs the 7702 relayer setup for B (no authorization), has the plain EOA approve B, and funds all four makers. `e2e-7702.ts` reads the active exchange from `/config`.
10. **F's approvals can be replaced.**
    - `VerexSafeFactory` keeps an admin-settable `approvals` slot. The Safe address depends only on F, `masterCopy` and the owner, so the address doesn't change when the slot does.
    - Add `deploy-smart-wallets.ts --redeploy-b`. It keeps F, points it at a new SafeApprovals, and re-approves existing Safes through a MultiSend SafeTx.
11. **rabbit runs in its worktree** (see §0). Run a baseline `tsc` there before editing. Keep the `ownerSmartAccount` export, and add `app/api/agent/preflight/route.ts` to WP7's files for 7702 mode.
12. **The AA contracts live in their own profile.** The AA libraries go under `packages/contracts/lib-aa/`, and `libs=["lib-aa","lib"]` is set only in `[profile.aa]`, so the default profile stays byte-identical. WP2 runs only `FOUNDRY_PROFILE=aa` commands, uses `--shallow`, and installs before WP1's first build (or vendors the sources without git).
13. **The flip is short.** Pause rabbit's J2 ticks during the `erc1271` window, and flip back in a `finally`, even if a step fails. The window lasts only for WP14 steps 4–7.
14. **The delegate allowlist applies to BUY orders only**, the orders that receive ERC-1155 tokens. SELLs from accounts with foreign delegates (anvil #0 and #6–#9 in the Jayverse Wallet) keep working. `GET /wallet/0` is the operator, not anvil #0, so §4's "Watch" and §7 item 7 are moot.
15. **WP6's e2e key gets gas:** `anvil_setBalance` runs after the fork guard.
16. **`aa-local.sh` reads only the two `ALTO_*` names** and runs Alto under `env -i PATH=… HOME=… ALTO_…`, so no operator or relayer key reaches the child process.
17. **The fork test uses aliased imports** (`Order as OrderV2`) and doesn't import `^0.8.24` sources.
18. **Cancel verification stays offline.** `recoverTypedDataAddress == order.owner`; the owner is always an EOA. `cancel-auth.ts` stays free of chain imports.
19. **Addresses compare case-insensitively.** Every writer stores `getAddress(x)`, SQL compares `lower(…)`, and a unit test covers mixed case.
20. **DB test reality.** `order-cancel.db.test.ts` is skipped unless `VEREX_TEST_DATABASE_URL` is set, so say so in the report. Re-run the idempotent backfill at the end of WP9a and again before the flip.
21. **Docs.** This file is the resumable handoff, linked from alice #5033 and from `docs/tasks/current-plan.md`. Every wave appends titled blocks to verex `docs/history/<date>.md` (append only) and to alice's `docs/history/<date>-rabbit-history.md` and `<date>-jayverse-wallet-history.md` for those repos.

**Assumptions the critic resolved:**
- MultiSendCallOnly `0x40A2aCCbd92BCA938b02010E17A5b8929b49130D` has 410 bytes of code on :8545.
- Kit 1.7.0 derives the Hybrid address offline: owner anvil #1 gives `0x4663f3D1EB3d820dAE3335eB792ABE4E45e38c1b`, which matches the deployed account.
- jUSD `0x9aAE…` has no code on real Sepolia, so the web's `wrongRpc` guard still works.
- `/backend` proxies POST bodies, so `/aa/*` works through it.
- `POST /orders` passes the body to `placeOrder` whole, so `owner` needs no `index.ts` change.

### 8b. Runtime rules from the verex docs/funding session (Clark, 2026-12-02)

22. **The operator key is never used to sign on the fork.** `VEREX_OPERATOR_KEY` in the repo-root `.env` is the **real Sepolia staging operator key**, and the fork shares chain id 11155111 with real Sepolia, so a signed transaction could be replayed there. This overrides §8 item 2 and WP1's script:
    - The three operator-only transactions (`A.setSafeFactory(F)`, `jusd.approve(B)`, `ctf.setApprovalForAll(B)`) are sent through `anvil_impersonateAccount(operator)` plus `eth_sendTransaction` from that address, then `anvil_stopImpersonatingAccount`. No signature exists, so there is nothing to replay. The fork guard (T16) runs first.
    - `DeploySmartWallets.s.sol` never reads `VEREX_OPERATOR_KEY`; it broadcasts with `VEREX_DEPLOYER_KEY` only.
    - No script, test, log line, page or commit may print, copy or echo the value of that key, or of any key.
23. **One API only.** :4000 is a single detached `nohup pnpm --filter @verex/api dev` (log `~/Library/Logs/verex/api.log`), and it also runs the settlement worker. Never start a second API or worker; `tsx watch` reloads on save. Read that log to check reloads.
24. **`packages/api/.env` belongs to the funding session.** Its `STRIPE_WEBHOOK_SECRET` (the Stripe CLI's signing secret) must not be reverted, and no WP edits that file.
25. **Card funding must keep working.** A `stripe listen` forwarder sends to `localhost:4000/webhooks/stripe`. No WP changes that route or `funding.ts`. WP14 checks that `/webhooks/stripe` still answers after the final reload.
26. **Restarting the API (coordinator only, never a WP).** `tsx watch` reloads on changes under `packages/api/src`, but **not** on a regenerated Prisma client. After WP4's `prisma generate`, and before any Wave 2 code that reads the new columns goes live, the coordinator restarts the single API:
    1. Check that no `ChainJob` is PENDING or RUNNING.
    2. Find the current process tree, `pnpm → tsx watch → server`, with `pgrep -fl "@verex/api"` and `lsof -iTCP:4000 -sTCP:LISTEN`. PIDs change, so never reuse old ones.
    3. Kill that one tree.
    4. Start it again: `cd ~/work/verex && nohup pnpm --filter @verex/api dev > ~/Library/Logs/verex/api.log 2>&1 < /dev/null &`.
    5. Confirm `lsof -iTCP:4000 -sTCP:LISTEN` shows exactly one listener, and that `/config` and `/webhooks/stripe` answer. The Stripe forwarder reconnects by itself.

27. **Wave 1 review fixes (wave 1F, before or beside Wave 2):**
    - **Paymaster stub.** `pm_getPaymasterStubData` NEVER signs with `VEREX_PAYMASTER_SIGNER_KEY`. It returns `abi.encode(uint48 validUntil, uint48 0)` followed by the constant 65-byte dummy `0xfffffffffffffffffffffffffffffff0000000000000000000000000000000007aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa1c`, which fails softly with AA34. Only `pm_getPaymasterData` signs, after the allowlist check and the budget charge at `maxCost`.
    - **Contracts.**
      - Pin `pragma solidity 0.8.15;` in `SafeApprovals.sol` and `Mock1271Account.sol`.
      - `DeploySmartWallets.s.sol` gets an optional `SAFE_FACTORY_ADDR`. When set, it requires code and `F.admin() == deployer`, skips deploying F, deploys B and a new SafeApprovals, calls `F.setApprovals(newSA)`, then B's `setSafeFactory`, `addAdmin` and `addOperator`. The postflight checks `f.approvals() == newSA`.
      - `DeployPaymaster.s.sol` requires `VEREX_DEPLOYER_KEY`, with no fallback.
      - `[profile.aa]` pins solc.
      - Leave the v2 `IConditionalTokens.sol` verbatim. sync-abis now resolves that name to the v2 copy, whose ABI is identical.
    - **SDK.**
      - `templateMismatch` rejects a caveat with no `args`.
      - `VerexSafeFactoryAbi` gains `setApprovals`, `admin`, `setAdmin`, `getContractBytecode`, `ApprovalsUpdated` and `AdminUpdated`.
    - **Infra.**
      - `fork-guard.sh` accepts only `^https?://(127\.0\.0\.1|localhost|\[::1\])(:[0-9]+)?/?$`.
      - `aa-local.sh` warns that Alto binds 0.0.0.0, so it runs only during WP14 and is stopped afterwards. It keeps keys out of argv and cleans up its temp dir.
      - The README's fresh-machine snippet adds the four settings and `aa:libs`, and the root `package.json` gets `aa:libs`.
    - **jayverse-wallet:** WP6's five review items.
    - **rabbit:**
      - derive `delegatorKind` on the server from `getCode(owner)`;
      - count a draw even when placing the order fails;
      - keep `pendingDisable` in `localStorage`;
      - remove stale UI copy, including `page.tsx` and `MarketsClient.tsx`;
      - fix the e2e `check(true)`.
    - **Pre-existing, reported to jay rather than changed:** the verex faucet and settlement sign on the fork with `VEREX_OPERATOR_KEY`.

### 8c. Wave 2 outcomes and rules for Wave 2F onwards (coordinator, 2026-12-02 18:15 KST)

1. **API reloads.** `tsx watch` reloads :4000 only on a save or touch of `src/index.ts`. Only the coordinator (or the single WP14 agent running at that moment) reloads it: no ChainJob PENDING/RUNNING, then `touch packages/api/src/index.ts`, then check api.log, one listener and `/health`. Wave 2F and Wave 3 agents never reload it; their live API checks belong to WP14.
2. **Deployed on :8545 by WP8** (ChainConfig id 1, `activeExchange = legacy`):
   - exchange B (VerexCTFExchange) `0xADdFC5A8e081398bC233f26A6616fa98B21F3F38`
   - SafeApprovals `0xE6a2C33bDc0647a25f8fE9CF34931e7D452573Cf`
   - VerexSafeFactory F `0xDeED1eee6f80176aBF5d9f2Ba95c613891Fe7877` (A.getSafeFactory == B.getSafeFactory == F)
   - VerexPaymaster P `0x5ad90F725C84915D1406a8fe2DDc91622D27f466` (10 ETH EntryPoint deposit, verifyingSigner `0x2F15deaa90eA3ab06a3086f56EA2761E8cDa8e46`)
   - deployer `0xcca619C1a00cC373FB66bAbE3EE74B01450fB6B0` (B admin+operator, F.admin, P.owner); relayer `0x80b8d64Df7eB9c7bFe74000888860Ad98A924ED1` (100 ETH)
   - all 32 Market rows registered on B.
3. **File ownership added:** `packages/api/scripts/lib/e2e-market.ts` belongs to WP8 (created in Wave 2); WP11-WP14 import it. A new `packages/api/tsconfig.scripts.json` (Wave 2F) type-checks `packages/api/scripts`.
4. **Operator key (pre-existing, reported to jay, unchanged):** the API itself signs operator transactions on the fork with VEREX_OPERATOR_KEY: settlement (matchOrders), CREATE_GROUP (now including registerToken on B), resolve, MM ladders, faucet. New scripts never do; WP14 keeps e2e markets to the minimum (`reuse:true`; about five in total: 7702, Safe, the Jayverse extension's order step, 4337 and the four-maker market, since each e2e resolves its own market) until jay decides.
5. **Second web dev server on :3011** (`NEXT_DIST_DIR=.next-verify`) is the sanctioned verification port for Claude sessions; leave it running, never use :3000 for tests that need a fresh build.
6. Wave 2's handoffs, open issues and review defects: `smart-wallets-maps/wave2-digest.md`.


### 8d. Wave 3F + WP14 outcomes and open decisions (coordinator, 2026-12-02 21:15 KST)

**State:** all three tracks (7702, Safe, 4337) are built, reviewed and proven end to end on the fork. All code is live on :4000 (last reload 21:10 KST, pid 16828). `activeExchange` is back on `legacy`; Alto is stopped. **Nothing is committed** in verex, the rabbit worktree or jayverse-wallet. Full record: `smart-wallets-maps/wave4-digest.md`.

**New rules added in WP14 (live):**
1. **Per-kind relayer budget shares:** `KIND_BUDGET_PCT = {7702: 40, safe: 40, 4337: 20}` of `VEREX_RELAYER_DAILY_GAS_WEI` (relayer/policy.ts). A flood through one kind can't drain the other two. `/relayer/status` shows `kindBudgetLeftWei`.
2. **Onboarding cap:** at most `VEREX_RELAYER_ONBOARD_PER_HOUR` (default 20) first-time 7702 setups or Safe creates per hour, and 20 4337 deploy ops (process-local). Back-to-back e2e runs with many fresh keys can hit 429.
3. **Paymaster:** at most 25 unsent SIGNED rows (`PM_OUTSTANDING_MAX_ROWS`), fee cap (node × 5 + 1 gwei), fee floor (node / 2), gas floors 10k call / 30k verification. Rows settle only once `head.timestamp > validUntil`.
4. **e2e markets made (5, the budget):** `e2e-sw-7702-mx60x18i`, `e2e-sw-safe-mx60xsa7`, `e2e-sw-4337-mx61mkc3`, `e2e-sw-four-mx61mrmc` (RESOLVED) and `e2e-sw-jw-mx611pqq` (OPEN, reused by later Jayverse P5 runs). They show on :3000's browse list.

**Open decisions for jay (none blocks the review):**
1. **Rotate the Alto keys** (`ALTO_EXECUTOR_PRIVATE_KEYS`, `ALTO_UTILITY_PRIVATE_KEY` in the root .env) before the next `pnpm aa:bundler`, then `pnpm fund:local`. 14C's `pgrep -fl` printed their values once into a local session transcript. Fork-only keys.
2. **Operator key on the fork** (§8c item 4): the fork operator nonce is now about 637. Check the real Sepolia nonce of `0xABDB…266d8B`; a fork-only operator key is the lasting fix.
3. **e2e-sw-* markets:** hide them from GET /markets (filter `slug startsWith 'e2e-sw-'`), or leave them. Resolving `e2e-sw-jw` costs one operator-signed reportPayouts and would let the Jayverse P5 redeem step run.
4. **Hardening not done:** CORS on :4000 echoes any Origin on /relayer/* and /aa/* (delegator fix in the digest); Alto runs with `--enable-cors --enable-debug-endpoints` on 0.0.0.0; no per-subject daily cap; no LimitedCalls caveat on the 7702 setup delegations (a lowered approval can be re-raised by anyone holding the public calldata); Safe routes check the rate before enqueue without a lock; unbounded owner caches in aa-account.ts.
5. **Pre-existing, found on the way:** `postLadders` returns before cancelling MM orders on closed markets (160 stale orders on the 8 world-series markets); `stripe listen` and anvil carry API keys in argv.
6. **Rabbit:** whether the ERC-7715 mandate path should validate `context`/`delegationManager`.
7. **Manual checks only jay can do:** P1 one-click setup + order in MetaMask; the 4337 account from MetaMask or the Jayverse Wallet in an erc1271 window (Alto running); the rabbit agent console's positions panel; reload the Jayverse extension (dist rebuilt).
8. **DB suite:** `VEREX_TEST_DATABASE_URL=<verex_cancel_race URL> pnpm --filter @verex/api exec tsx --test test/order-cancel.db.test.ts` (17 tests; the URL is only in packages/api/.env).
9. **Commit together:** `packages/api/prisma/migrations/20261202120000_smart_wallets/` with `schema.prisma`; the migration is already applied to the live DB.

---

## 9. P3 — the devnet (313370) launch (2026-12-14)

*jay, 2026-12-14: "you can start implement P3 after commit. I will let you know when we deploy it to production", then "For the items that I should decide, you can do as you think is proper." The waves above were committed on 2026-12-03 (verex `c49676e` on local main, rabbit `a7c7338` pushed, jayverse-wallet `99c16d9`); the 12-07 Coinbase Wallet and 12-10 off-hint work were committed on 2026-12-14 (`e51fe79`, `4cc5fc1`, `732e9b1`; wallet `bcca3db`). Branches are stacked: `claude/verex-metamask` (PR #30) → `claude/verex-smart-wallets` → `claude/verex-coinbase-wallet` → `claude/verex-p3-devnet`. None of the three new verex branches is pushed yet.*

### 9.0 Why now: production is down

Checked read-only on 2026-12-14 10:30 KST: `verex-api-prod` serves `chainId 313370, tradingEnabled true`, but its jUSD `0x55F1…27e6`, CTF `0x8676…1B40` and exchange `0xF9ab…91b5` have **no code** on the devnet (it was reset after the 2026-10-10 outage). The Jayverse jUSD `0x3090fb4f937b7e45a721fe030db37df2b6c619a6` and the canonical 7702 pieces (DeleGator `0x63c0…`, DelegationManager `0xdb9B…`, EntryPoint v0.7) do have code, because the devnet is a fork of Sepolia.

### 9.1 Decisions (made by Claude on jay's delegation, 2026-12-14)

| # | Decision | Why |
|---|---|---|
| D1 | No Alto key rotation; Alto never runs on devnet in P3. | The leaked values are fork-only keys holding fork ETH, and the root `.env` is jay's file. |
| D2 | Devnet is deployed and run by the **prod operator** `0x6346…04b5` (its key is in Secret Manager). The staging operator `0xABDB…266d8B` must never sign on 313370; the redeploy script refuses it. The fork keeps its operator. | Deployer = exchange admin (the 2026-09-15 NotAdmin lesson). Changing the fork operator needs jay's `.env` and an API restart. |
| D3 | Hide `e2e-sw-*` markets from `GET /markets` and `/categories`. | Test markets clutter browse; nothing else reads them. |
| D4 | Before the relayer goes public: a CORS allowlist on `/relayer/*` and `/aa/*` (`VEREX_WEB_ORIGINS`), and a per-subject daily cap on sponsored actions. LimitedCalls on setup delegations, the Safe-route lock and the owner caches stay follow-ups. | The relayer spends real (devnet) gas for anyone who can reach it. |
| D5 | `postLadders` stale MM orders: follow-up, not P3. | Pre-existing, unrelated to wallets. |
| D6 | Rabbit's 7715 path should validate `context`/`delegationManager`: yes, as a rabbit follow-up. | Not on the devnet critical path. |
| D10 | 4337 (design C) stays fork-only: no bundler or paymaster on devnet. Devnet gets plain wallets, 7702 and Safe. Exchange B is still deployed, so 4337 later is a config flip. | Matches §6 (no Alto/paymaster on devnet). |
| D11 | The Verex wallet (browser key) is offered on the devnet too. | The devnet is disposable and faucet-funded; the gasless path is P3's "done when". |
| D12 | MetaMask's ETH on devnet comes from the devnet's own faucet (`POST https://devnet.jaylabs.xyz/faucet {address}`, 10 ETH per address per day, CORS `*`), through a button in Verex. No new drip server. | It already exists, with budgets. |

### 9.2 Work packages

| WP | What | Status |
|---|---|---|
| P3-API | `SMART_ACCOUNT_CHAIN_ID` → both 11155111 and 313370; relayer allowed on devnet only with `VEREX_RELAYER_ON_DEVNET=1`; `localWalletAllowed` on devnet; a **preflight** that checks code at jUSD, CTF, the active exchange(s) and the 7702 pieces, and turns `tradingEnabled` off with `preflight: {ok, missing[]}` in `/config` when any is missing; CORS allowlist (D4); per-subject daily cap (D4); hide `e2e-sw-*` (D3). Unit tests for each. | done 2026-12-14 (`9a1f634`…`05ee3d7`, merged `2e3f36e`). New env: `VEREX_RELAYER_ON_DEVNET` (only `1` turns it on), `VEREX_WEB_ORIGINS` (default the local dev origins), `VEREX_RELAYER_SUBJECT_DAILY` (default 30). `/config` gains `preflight: {ok, missing[], error?} \| null`; `tradingEnabled = chainId !== 0 && preflight.ok`; POST /orders, /trade and /relayer/* answer 503 while it fails. Every smart-account address has code on devnet (checked read-only). API tests 289/290 (1 skipped: DB). |
| P3-WEB | A "Get devnet ETH" button for a plain wallet on 313370 (D12); a banner when `/config.preflight.ok` is false; the Verex wallet offered when `/config.localWalletAllowed`. | done 2026-12-14 (`36a1e41`, `e98c7c8`, `6279d53`, merged `fbca42a`). Also fixed a browser-side pin: the Verex wallet refused to sign 7702 off 11155111. Web tests 125/125. |
| P3-DEPLOY | `scripts/devnet-redeploy.sh`: DeployCTF on `COLLATERAL_ADDRESS=0x3090…19a6` → `save-deployment.ts` → DeploySmartWallets (B, SafeApprovals, F) → setSafeFactory on A → a code check of every address. `--rpc` and `--dry-run`; refuses the staging operator (D2). Runbook §11 "Devnet redeploy". | done 2026-12-14 (`b2470cd`, `9ec845a`, `f1c8547`, merged `42a6128`; `deploy.sh` now passes the relayer settings, `5e50c12`). DeploySmartWallets.s.sol has a devnet path (deployer = operator, sends the operator wiring itself); seed.ts writes exchange1271/safeFactory/safeApprovals and registers markets on B. |
| P3-REHEARSE | Run P3-DEPLOY against a **local** anvil on :8546 (no transaction reaches 313370), then the preflight check against it. Since 2026-12-18 a **plain** anvil with three contracts copied in (runbook §11.3), never a fork of the devnet: that froze the devnet's node on 2026-12-16 and 2026-12-18. | done 2026-12-14 on a private anvil fork of the devnet (:8546): 11 txs, 11.44M gas (≈0.011 ETH at 1 gwei), 24/24 on-chain checks, staging-operator guard 12/12. Nothing reached 313370. |
| P3-LAUNCH | **Deployed 2026-12-18** (jay's go). Real redeploy on 313370, prod DB reseed (`DEPLOY_TARGET=devnet`), relayer key in Secret Manager + funded from the faucet, `VEREX_WEB_ORIGINS` and `VEREX_RELAYER_ON_DEVNET=1` on `verex-api-prod`, then `deploy.sh`. Prod `/config`: `preflight.ok: true`. Left: the fresh 0-ETH wallet check by hand. See [history 2026-12-18](../../history/2026-12-18.md). | deployed; wallet check open |

**Done when (P3-LAUNCH):** prod `/config` shows `preflight.ok: true` with contracts that have code, and a fresh Verex wallet with 0 ETH sets up, trades and redeems on devnet.

### 9.3 State after the build (2026-12-14) and what is left

All P3 code is on `claude/verex-p3-devnet` (worktree `~/work/verex-wt-p3`; merged tree: sdk/api/web `tsc` clean, API 289/290, web 125/125, redeploy self-test 12/12). Not pushed.

**2026-12-16:** PR #32, retargeted at `main` and tested together with that day's fixes and the agent-key change to exchange B, which the 12-14 rehearsal predates. The redeploy, the recording, the seed and the gasless flow were all rehearsed on a private chain 313370 (log: [2026-12-16](../../history/2026-12-16.md)). Nothing is deployed.

**2026-12-17:** the code and its two database migrations are in production, with the old market rows kept (`SKIP_SEED=1`). `/config` there shows `preflight.ok: false`, so the site can be browsed but not traded. The four launch steps below are all still open (log: [2026-12-17](../../history/2026-12-17.md)).

**P3-LAUNCH, in order, when jay says go:**
1. Top up the prod operator from the devnet faucet: it holds 0.0688 ETH and the script's guard needs 0.2.
2. `./scripts/devnet-redeploy.sh --rpc https://devnet.jaylabs.xyz/rpc --dry-run`, then without `--dry-run` (runbook §11.4), and commit `deployments.json`.
3. Create the relayer key in Secret Manager and fund it from the faucet (§11.5).
4. `./scripts/deploy-prod.sh` (a real seed: it wipes and recreates the prod markets on the new CTF), then §11.7.

Before step 1, check that the devnet answers (`cast chain-id --rpc-url https://devnet.jaylabs.xyz/rpc`): on 2026-12-16 its node hung. Before step 4:
- Pick new closing dates in `seed.ts`. 23 of its 31 markets are past theirs, so they come up closed and without a book.
- The demo wallets need devnet ETH (0.01 each is enough). The seed stops at `[2b]` without it, after the operator's setup transactions.

**Follow-ups (not blocking the launch):**
- Web: the trade panels don't read `tradingEnabled` yet; the banner explains and the API refuses with 503.
- Web: the header "Get devnet ETH" button is hidden at 640–767 px (the header row is already full there).
- D4 leftovers: LimitedCalls on the 7702 setup delegations, the Safe-route rate lock, the unbounded owner caches.
- D5 `postLadders` stale MM orders; D6 rabbit's 7715 `context`/`delegationManager` check.
- A devnet reset wipes Verex again: its backbone is not in the jayverse-devnet seed. Until it is, re-run §11 after a reset (the preflight now makes the outage visible).
- 4337 on devnet needs a bundler and paymaster there (D10).
