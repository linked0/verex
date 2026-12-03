# API map: smart wallets (7702, Safe type 2, 4337 type 3)

All paths are relative to `/Users/jay/work/verex/packages/api` unless they say otherwise. The branch is `claude/verex-smart-wallets` (HEAD `96a1b0b`). Nothing under `packages/api` is modified yet. The API runs as `tsx watch src/index.ts`, so jay's :4000 will hot-reload on every edit to `src/`.

## Facts

**Order intake** (`src/book.ts`)

1. `POST /orders` (`src/index.ts:368-379`) goes to `placeOrder` (`src/book.ts:349`). There are two ways in, and only one may be sent:
   - `accountIndex`: a demo wallet, and the server signs.
   - `signedOrder`: an external order, limit only (`book.ts:352-361`).

   `user` is set to `getAddress(clientOrder.maker)` (`book.ts:395`).
2. `verifyExternalOrder` (`book.ts:210-247`):
   - It allows only type 0: `signatureType !== EOA` gets a 400 (`:222`), and so does `maker != signer` (`:223`).
   - It requires taker = 0, a matching tokenId and side, a fee of 0, and an expiry not yet passed. The amounts must equal `limitAmountsE6` (`:224-238`).
   - It then runs an ECDSA recover through the SDK's `recoverOrderSigner` and compares the result with `o.signer` (`:240-246`).
   - It makes no eth_call: no `validateOrder`, no nonce check, no `eth_getCode`.
3. `checkExternalFunds` (`book.ts:254-300`) only reads, always at `user`, which is the maker:
   - BUY: jUSD `balanceOf` and `allowance(user, chain.exchangeAddr)`.
   - SELL: CTF `balanceOf` and `isApprovedForAll(user, chain.exchangeAddr)`.

   Because it keys on the maker, it is already correct for a Safe or a 4337 maker.
4. Demo wallets go through `ensureFunds` (`book.ts:306-347`), which mints and approves lazily against `chain.exchangeAddr`. The operator MM skips every funds check (`book.ts:406-408`), because the seed pre-approved it (`prisma/seed.ts:759-771`).
5. The self-match exclusion compares maker only: `AND maker <> ${user}` in the `FOR UPDATE` lock query (`book.ts:450-457`).
6. The order row (`book.ts:570-585`) stores `maker`, `makerIndex`, `signedOrder` (JSON with signer and signatureType inside, `book.ts:131-147`) and `orderHash`. The hash uses the domain `{chainId, chain.exchangeAddr}` (`book.ts:567`). Demo orders always carry `nonce: 0n` and type 0 (`book.ts:180-194`).

**Settlement and failure handling** (`SETTLE_MATCH`)

7. Settlement is a job (`book.ts:848-906`):
   - For each fill it calls `chain.exchangeAs(0).matchOrders(...)`, so **the operator (index 0) signs every `matchOrders`** (`book.ts:896-898`).
   - An external taker reuses its stored signed order with a partial `takerFillAmount` (`book.ts:880-883`). A demo taker gets a fresh signature per fill (`:885-894`).
   - The SDK's `matchOrders` runs `simulateContract` first, so a revert throws before anything is sent (`packages/sdk/src/exchange.ts:116-134`).
8. There is no try/catch per fill. The first fill that reverts aborts the job, and every later fill in it is lost (`book.ts:854-904`). The worker then:
   - retries up to 3 times, with 5 s and 25 s backoff (`src/worker.ts:32,42,119-133`);
   - calls `onFailed(job, error: string)` with only the string from `shortMessage ?? message`, not the error object (`worker.ts:120,141`);
   - writes `result: {error}` (`worker.ts:135-138`), replacing anything the handler stored.
9. `onFailed` (`book.ts:910-945`):
   - For every PENDING fill it marks the trades FAILED, decrements the maker's `sizeFilled` and calls `reopenOrCancelMaker`. That reopens the maker as PARTIALLY_FILLED unless `cancelRequestedAt` is set (`src/order-cancel.ts:143-157`).
   - It marks the taker CANCELLED as a whole and never decrements the taker's `sizeFilled` (`book.ts:941-944`).
   - So a maker that is itself broken (a bad signature, a burned nonce, a receive hook that reverts) is reopened, and it fails every later taker.
10. The worker is one strictly serial lane for all job types, and that serial order is its nonce management (`worker.ts:5-8,64-80`; `prisma/schema.prisma:282-285`).

**Signed cancel**

11. `DELETE /orders/:id` with `{address, signature, deadline}` (`index.ts:392-413`) goes to `cancelOpenOrderSigned` (`book.ts:741-757`), then `parseSignedCancel` (`src/cancel-auth.ts:56-76`) and `verifySignedCancel` (`cancel-auth.ts:82-106`).
   - The check is a plain `recoverCancelSigner` (ECDSA only), then `recovered == address` and `address == order.maker`.
   - The domain is `{chainId, chain.exchangeAddr}` (`book.ts:754`).
   - The module is deliberately free of chain imports so it can be tested without one (`cancel-auth.ts:4-7`; test call at `test/cancel-auth.test.ts:39-40`).
   - The row-locked write happens in `cancelIfOpen` (`order-cancel.ts:93-135`).

**`/config` and how the exchange is chosen**

12. `/config` (`index.ts:63-107`) returns:
   - `chainId`, `exchange`, `ctf`, `jusd`, `operator`, `tradingEnabled`;
   - `umaAvailable`, `umaAdapter`, `umaOracleMock`;
   - `chainName`, `rpcUrl`, `nativeSymbol`, from `walletChainInfo` (`src/wallet-chain.ts:45-55`).

   Live on :4000 it reports chainId 11155111, exchange `0x5CDb61BbEB1251637811776Dc336df5ae6893cE6`, ctf `0xf959…F0Bc`, jusd `0x9aAE…79eC`, operator `0xABDB…6d8B` and rpcUrl `http://127.0.0.1:8545`.
13. The exchange address comes from the single `ChainConfig` row, `id=1` (`schema.prisma:70-91`), which `loadChain` reads (`src/chain.ts:192-298`):
   - The cache key is jusd, ctf, exchange, umaAdapter and umaOracle (`chain.ts:199-208`).
   - `exchangeAs(i)` binds `cfg.exchangeAddr` (`chain.ts:258-263`).
   - The seed writes the row with `deleteMany` then `create` (`prisma/seed.ts:813-829`). The backbone comes from `deployments.json` when `VEREX_DEPLOY_TARGET` is not `local`, otherwise from `JUSD_ADDR`/`CTF_ADDR`/`EXCHANGE_ADDR`, otherwise from a fresh `forge` deploy (`seed.ts:586-620`).
   - There is no notion of a second exchange anywhere.

   Everything that touches the exchange reads `chain.exchangeAddr`: the intake domain, the funds checks, `ensureFunds`, `hashOrder`, settlement, the cancel domain, `/config`, `registerToken` in `src/market-create.ts:103` (through `src/group-create.ts:290`) and `addOperator` in `seed.ts:760`.

**Redeem**

14. `POST /redeem` (`index.ts:598-620`) has two forms:
   - Demo `{slug, accountIndex}` goes to `redeemPosition`, which queues a REDEEM job that signs as the user's own key (`src/resolve.ts:479-572`).
   - External `{slug, address, txHash}` goes to `recordExternalRedeem` (`resolve.ts:363-433`). It verifies the receipt succeeded, then finds a CTF `PayoutRedemption` with `redeemer == address` and the market's conditionId.

   Since `redeemer` is the CTF's `msg.sender`, the external form already works when a 7702 batch, a relayer's `redeemDelegations`, a Safe `execTransaction` or a 4337 `handleOps` executes the call from the account. `pendingRedeems` and `/wallet/:index/redeems` take a demo index only (`resolve.ts:452-473`, `index.ts:640-646`).

**Prisma `Order` model** (`schema.prisma:240-266`)

15. Columns: `id`, `marketId`, `outcomeId`, `maker`, `makerIndex?`, `side`, `price`, `size`, `sizeFilled`, `status`, `isMM`, `signedOrder Json?`, `orderHash @unique?`, `expiresAt?`, `cancelRequestedAt?`, `createdAt`, `updatedAt`. Indexes are `(outcomeId, status, side, price, createdAt)` and `(maker, status)`.
   - There is no `signer`, `signatureType` or `exchange` column.
   - `ChainJobType` is `SETTLE_MATCH | RESOLVE | REDEEM | CREATE_GROUP` (`schema.prisma:268-273`).
   - The last migration is `prisma/migrations/20261201100000_order_cancel_requested`, a plain `ALTER TABLE`.

**Env var names** (no values)

16. Root `.env` holds `VEREX_RPC_URL`, `VEREX_CHAIN_ID` and `VEREX_OPERATOR_KEY`. `packages/api/.env` holds `DATABASE_URL`, `PORT`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` and `VEREX_WEB_URL`.
   - The code also reads `VEREX_DEMO_MNEMONIC`, `VEREX_DEPLOY_TARGET`, `JUSD_ADDR`, `CTF_ADDR`, `EXCHANGE_ADDR`, `SEED_DB_ONLY` and `TELEGRAM_NOTIFY_LOCAL`.
   - The order of loading is defined in `src/env.ts:61-65`. `logEnv` masks any key that matches `/KEY|SECRET|TOKEN|PASSWORD|MNEMONIC|DATABASE_URL|PRIVATE/` (`env.ts:42`), so a name like `VEREX_RELAYER_KEY` is masked automatically.
   - `IS_LOCAL_NODE` is detected from a loopback RPC URL (`chain.ts:60-70`).

**What the SDK provides**

17. The `SignatureType` enum is EOA 0, POLY_PROXY 1, POLY_GNOSIS_SAFE 2, with no 3 (`packages/sdk/src/types.ts:15-19`).
   - `ExchangeClient` has no `nonces`, `validateOrder` or `getSafeAddress`, although `CTFExchangeAbi` has them all, plus `setSafeFactory`, `getSafeFactory`, `isValidNonce`, `incrementNonce` and `validateOrderSignature`.
   - The resolved viem version is 2.48.8, so `publicClient.verifyTypedData` (with ERC-1271 and 6492) and `authorizationList` are available.

**Live state on :8545** (eth_call and getCode only)

18. Exchange `getSafeFactory()` and `getProxyFactory()` both return `0x0`. `nonces(operator)` is 0, and the operator `isOperator` is true. `eth_supportedEntryPoints` returns -32601 (method not found).
19. Code at the plan's addresses:
   - `0x63c0…` has code (11185 bytes; `NAME` is "EIP7702StatelessDeleGator", `VERSION` is "1.3.0").
   - DelegationManager `0xdb9B…` has code, and so does EntryPoint `0x0000000071727De22E5E9d8BAf0edAc6f37da032`.
   - Two addresses I recalled from MetaMask's v1.3.0 deployment also have code: HybridDeleGator `0x48dB…FEC4` (20203 bytes) and SimpleFactory `0x69Aa…c77c` (751 bytes). The contracts mapper should confirm them (see Unknowns).
20. **The operator `0xABDB…6d8B` already has code `0xef0100‖63c0…`.** Every MM resting order today is therefore a type-0 order from a 7702 account, and it settles, which shows 7702 makers work unchanged. Demo wallets #1–#5 have no code.
21. `prisma/seed.ts:706-756` already has an ERC-1155 receiver probe: an eth_call of `onERC1155Received` to the account, expecting `0xf23a6e61`. The intake check can reuse it.
22. Exchange facts behind the intake checks:
   - `validateOrder(order)` is public and view. It checks expiry, signature by type, fee, tokenId, `isFilledOrCancelled` and `nonces[maker] == order.nonce` (`packages/contracts/lib/ctf-exchange/src/exchange/mixins/Trading.sol:29-32,64-83`).
   - `incrementNonce` is keyed on `msg.sender`, so for a Safe or a 4337 account it must come from the account (`NonceManager.sol:9-18`).
   - Type 2 checks the owner's ECDSA signature and `getSafeAddress(signer) == maker`, and `getSafeAddress` calls `safeFactory.masterCopy()` (`Signatures.sol:105-111`, `PolyFactoryHelper.sol:46-59`). With the factory at 0, any type-2 or type-1 order reverts.

## What the build must change here

**Schema and migration** (`prisma/schema.prisma` plus a new migration)
- Add to `Order`:
  - `signer String`, backfilled as `UPDATE "Order" SET signer = maker`;
  - `signatureType Int @default(0)`;
  - `exchange String`, backfilled from `ChainConfig.exchangeAddr`;
  - optionally `owner String?` for type 3 (see Unknowns);
  - optionally `cancelReason String?`, to record why `onFailed` cancelled an order.
- Add `@@index([signer, status])`.
- Add to `ChainConfig`: `exchange1271Addr String?`, `activeExchange String @default("legacy")` and `safeFactoryAddr String?`.
- Add `RELAY` (or `RELAY_7702`, `RELAY_SAFE`, `RELAY_4337`) to `ChainJobType`.
- New model `RelayerSpend {id, kind, from, txHash, gasUsed, gasCostWei, createdAt}` with an index on `(from, createdAt)` and `(createdAt)`. It backs the per-address rate limit and the daily gas budget, so both survive restarts.
- Run `prisma generate` afterwards. A regenerated client may need jay to restart his `tsx watch`, which this agent must not do.

**`src/chain.ts`**
- In `loadChain`, resolve `exchangeAddr` from `activeExchange` (`legacy` gives `exchangeAddr`, `erc1271` gives `exchange1271Addr`).
- Add `exchangeFor(addr)` so settlement and cancel can bind the exchange an order was signed for.
- Add the new fields to the cache key (`:199-208`).
- Add `relayerWalletClient()`, built from `VEREX_RELAYER_KEY` with viem `privateKeyToAccount`. Refuse when it is unset, and refuse unless `IS_LOCAL_NODE` (this work is local-fork only).

**`src/book.ts` `verifyExternalOrder`**: replace `:222-223` and `:240-246` with one `verifyOrderSignature(order, exchange)` that branches by type:
- **Type 0** (plain wallet or 7702):
  - Keep the `maker == signer` check and the ECDSA recover.
  - Add the delegate allowlist: `getCode(maker)`. `0x` passes. `0xef0100‖X` passes only if X is `0x63c0c19a282a1B52b07dD5a65b58948A07DAE32B`. Any other code gets a 400.
  - Optionally add the `onERC1155Received` probe from `seed.ts:713-739`.
- **Type 2** (Safe):
  - Require `exchange.getSafeFactory() != 0`, otherwise 400 "Safe trading not enabled".
  - Run the same ECDSA recover, which must equal `signer` (the owner).
  - Require `maker == exchange.getSafeAddress(signer)`, read by eth_call.
  - Require `getCode(maker) != 0x`: the Safe must already be deployed, because the approvals have to come from it.
- **Type 3** (4337, valid only when the active exchange is the ERC-1271 one):
  - Require `getCode(maker) != 0x`.
  - Check by eth_call that `IERC1271(maker).isValidSignature(hashOrder(order, {chainId, exchange}), sig) == 0x1626ba7e`.
  - Reject type 3 when the maker's code is a 7702 designator; type 0 already covers those accounts.
  - Reject type 1 always.
- **For every type**:
  - Read `exchange.nonces(maker)` and give a 400 "nonce must be N" when they differ.
  - Then call `exchange.validateOrder(order)` by eth_call as the authoritative final check. Map `InvalidSignature`, `InvalidNonce`, `OrderExpired`, `OrderFilledOrCancelled` and `InvalidTokenId` to 400 messages.
  - Move `revertDetail` out of `index.ts:358-364` into a shared module so this check can use it.

**`src/book.ts` `placeOrder`**
- Compute `takerSigner`: `clientOrder.signer`, or `account(i).address` for a demo wallet.
- Change the lock query at `:450-457` to `AND maker <> ${user} AND signer <> ${takerSigner} AND exchange = ${chain.exchangeAddr}`, plus owner exclusion if `owner` is added.
- Write `signer`, `signatureType` and `exchange` on `tx.order.create` (`:570-585`).
- `checkExternalFunds` (`:254-300`) stays the same, since it keys on the maker. The allowance target becomes the order's exchange.

**`SETTLE_MATCH` `run`** (`book.ts:848-906`)
- Settle through the exchange the maker order was signed for: `chain.exchangeFor(makerRow.exchange).matchOrders(...)`. Add `exchange` to `SettlePayload`.
- Wrap each fill in try/catch. When one reverts, decide whose fault it was:
  - Run eth_call `validateOrder(makerSigned)`. If it reverts, the maker is at fault.
  - If the maker is a BUY order (it receives ERC-1155) and its code fails the allowlist or the hook probe, the maker is at fault.
  - Otherwise, check the taker the same way.
- If the maker is at fault, compensate that fill now: trades FAILED, decrement the maker's `sizeFilled`, set the maker CANCELLED with a `cancelReason`, decrement the market volume, and **also decrement the taker's `sizeFilled`**. Then continue with the remaining fills instead of throwing.
- Throw only on errors that look transient (RPC, gas).

**`SETTLE_MATCH` `onFailed`** (`book.ts:910-945`)
- Keep `reopenOrCancelMaker` only for failures that are not the maker's fault.
- Read the fault classification from a non-retryable error class.

**`src/worker.ts`**
- Change the `onFailed` signature to `onFailed(job, error: string, cause?: unknown)`.
- Fail at once, without retrying, when `e.retryable === false`.
- Keep any `result` the handler wrote instead of overwriting it (`:135-138`).
- Add lanes: `registerHandler(type, h, {lane})`, so RELAY jobs (relayer key) drain in their own serial loop, separate from the operator lane. That is the plan's "own key and nonce lane".

**Signed cancel** (`src/cancel-auth.ts` `verifySignedCancel`)
- Change the rule to "signed by the order's signer": require `address == order.signer`, not `== order.maker`.
  - Type 0 / 7702: the signer is the maker.
  - Type 2: the signer is the Safe's owner. Recovering the owner directly is the only workable check, because a Safe's own ERC-1271 wraps the hash.
  - Type 3: the signer is the account, checked through ERC-1271.
- Verify with an injected `verify(typed, address, sig)` that wraps `publicClient.verifyTypedData` (ERC-1271 and 6492 aware). That keeps the module free of chain imports for `test/cancel-auth.test.ts`; tests pass in viem's offline `verifyTypedData`.
- `cancelOpenOrderSigned` (`book.ts:741-757`) passes `order.signer` and the domain's `verifyingContract: order.exchange`.

**`/config`** (`index.ts:63-107`)
- Keep `exchange` as the active exchange, for back-compat.
- Add:
  - `exchanges: {legacy, erc1271}`;
  - `safeFactory`;
  - `smartAccount: {delegator: 0x63c0…, delegationManager: 0xdb9B…, entryPoint: 0x0000…a032, hybridDeleGator, simpleFactory}`;
  - `relayer: {address, enabled, dailyBudgetLeftWei}`.
- Extend the browse-only fallback (`:92-105`) with the same keys set to null.

**Second exchange (design C, beside the current one)**
- The seed and save scripts must write `exchange1271Addr`. `seed.ts:813-829` rewrites the whole row, so it must carry the new fields.
- On the new exchange: run `addOperator(operator)`, and have the operator call `ct.setApprovalForAll(new, true)` and `jusd.approve(new, buffer)`. Without these approvals the MM's fills revert, because the MM skips the funds check (`book.ts:406-408`).
- Call `registerToken` for every existing market on the new exchange; `market-create.ts:101-105` already tolerates `AlreadyRegistered`.
- `market-create.ts` and `group-create.ts:290` must register on both exchanges while both are live.
- Flipping `activeExchange` needs a lazy DB sweep that cancels resting orders signed for the other exchange.

**Safe (design B, on the existing exchange)**
- After the contracts track deploys `VerexSafeFactory`, an admin script calls `exchange.setSafeFactory(factory)` from the operator (index 0 is the exchange admin) and stores `safeFactoryAddr`.

**Relayer module**: new `src/relayer.ts`, plus a pure `src/relayer-policy.ts` that can be tested on its own, following the pattern of `cancel-auth.ts` and `order-cancel.ts`. Its routes queue RELAY jobs and are polled through `/jobs/:id`:
- **7702 setup** (`POST /relayer/7702/setup`):
  - It takes a signed authorization. Require address == 0x63c0…, chainId 11155111 (never 0) and nonce == U's current nonce.
  - It sends a type-4 transaction from the relayer with `authorizationList`, `to: U`, and pinned approvals via `redeemDelegations`.
- **Delegated calls** (`POST /relayer/delegations/redeem`): call DelegationManager `redeemDelegations`, decoding each execution against the allowlist:
  - jUSD `approve(activeExchange, *)`;
  - CTF `setApprovalForAll(activeExchange, true)`;
  - CTF `redeemPositions(jUSD, 0x0, conditionId of a RESOLVED market, [1, 2])`;
  - withdrawals only back to the owner, if decision 5 allows them.
- **Safe** (`POST /relayer/safe/create` and `/relayer/safe/exec`): create through the factory, then `execTransaction` with the inner call decoded against the same allowlist, plus `incrementNonce` and `cancelOrder`.
- **4337 self-relay** (`POST /relayer/4337/handle-ops`): `EntryPoint.handleOps` with the relayer as beneficiary, and the UserOp `callData` decoded against the same allowlist.
- **For every send**: simulate first, then check the per-`from` rate limit and the daily gas budget (`RelayerSpend`). Wait for the receipt and return the mined hash.
- **After a relayed redeem**: call `recordExternalRedeem` internally so the history row appears.
- **Portfolio chips**: add `pendingRedeems(address)` next to the index form (`resolve.ts:452`).
- **New env var names**: `VEREX_RELAYER_KEY`, `VEREX_RELAYER_DAILY_GAS_WEI`, `VEREX_RELAYER_RATE_PER_MIN`.

**Optional**
- `GET /orders?signer=` lists everything one owner signed across their accounts (`index.ts:418-427`, `book.ts:819-829`).

**SDK dependencies** (the SDK mapper's area, but intake needs them)
- `SignatureType.POLY_1271 = 3`.
- `ExchangeClient` gains `nonces`, `validateOrder`, `getSafeAddress` and `getSafeFactory`.

## Unknowns

- **Type-3 signer rule.** It is not decided whether the patched exchange requires `signer == maker` for type 3 (as in Polymarket's v2), or `signer = owner`. If it is `signer == maker`, self-match by owner needs a separate `Order.owner`, read from the account (for example HybridDeleGator `owner()`, unverified) or from a claim the API verifies.
- **HybridDeleGator signature hash.** It is unconfirmed whether HybridDeleGator v1.3.0 `isValidSignature` checks the raw EIP-712 digest or wraps it. Verify by eth_call once an account is deployed on the fork. The HybridDeleGator and SimpleFactory addresses come from my recall; only their code size was checked.
- **"Selected by config".** It could mean one active exchange at a time (recommended: no partitioned book, and old orders are swept on a flip) or both exchanges live with the book split by `Order.exchange`. jay needs to confirm.
- **Safe ERC-1155 fallback handler.** The Safe needs one so it can receive positions. Which handler the Verex factory installs, and whether the intake probe should check it, is undecided.
- **Fault attribution.** Whether `validateOrder` by eth_call after a revert is enough to tell a maker fault from a taker fault is unproven. In particular, a taker-side receive-hook revert is not covered by `validateOrder`.
- **Relayer key on the fork.** `VEREX_RELAYER_KEY` doesn't exist yet. Whether the relayer derives from the anvil mnemonic (for example index 10) on the fork, or must always have an explicit key, is jay's call.
- **Hot reload.** It is unknown whether jay's running `tsx watch` picks up a regenerated Prisma client without a restart.