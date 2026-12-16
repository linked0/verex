# Web wallet code map for the three smart-wallet designs (verex `packages/web`)

Branch `claude/verex-smart-wallets`, HEAD `96a1b0b` (MetaMask phase 1 is committed). I only read files and ran `eth_call`, `eth_getCode` and curl GETs. Nothing was edited or sent.

## Facts

1. **Libraries.**
   - The web depends only on `viem` `^2.21.0`, which resolves to 2.48.8. It has no account-abstraction library (`packages/web/package.json`).
   - viem 2.48.8 already has `sendCalls`, `getCapabilities`, `waitForCallsStatus` (with `forceAtomic`), `signAuthorization` on local accounts, `generatePrivateKey`, `createBundlerClient`, `createPaymasterClient`, `entryPoint07Address`, and the accounts `toCoinbaseSmartAccount`, `toSoladySmartAccount` and `toSimple7702SmartAccount`.
   - Rabbit uses `@metamask/smart-accounts-kit` 1.7.0 (peer `viem ^2.31.4`), with `Implementation.Hybrid`, `deployParams [owner,[],[],[]]` and `deploySalt "0x"` (`rabbit/lib/delegation.ts:140-147`).
2. **`WalletProvider.tsx`.**
   - `WalletSelection` is either `demo{index}` or `external{rdns,address}` (32-34). `NO_DEMO_INDEX = -1` (37).
   - localStorage keys are `verex-account` and `verex-wallet` (39-40). The context shape is at 49-84.
   - The summary is fetched with `target` = index or address, keyed by `walletKey` (145-146, 160-175).
   - Connect flow: `eth_requestAccounts` → select → `getConfig` → `ensureChain` (334-398).
   - `provider` exists only for external wallets (289-292). `address` is the external address, or `summary.address` for a demo wallet (418-423). `isExternal = kind === "external"` (416).
3. **`lib/wallets.ts`.**
   - EIP-6963 discovery keeps only the rdns values in `KNOWN_WALLETS` (25-33, 41-54).
   - Also here: `Eip1193Provider` (16-20), `walletErrorCode`/`walletErrorText` (69-90) and `ensureChain` (120-169).
4. **`lib/wallet-signing.ts`.**
   - `readySigner({provider, rdns, address})` needs an EIP-1193 provider. It calls `getConfig()` fresh on every call, runs `ensureChain`, and re-checks `eth_accounts` (71-106).
   - The clients are built over `custom(provider)` (103-104).
   - `buildLimitOrder` hardcodes `maker = signer = address`, `nonce 0` and `SignatureType.EOA` (125-151).
   - `signLimitOrder` calls the SDK's `signOrder` (173-175). `signCancel` signs with a 300 s deadline (179-183).
5. **How the web knows which exchange to sign for.**
   - The domain is `{chainId: config.chainId, verifyingContract: getAddress(config.exchange)}` (`wallet-signing.ts:102`).
   - `config.exchange` is the API's `chain.exchangeAddr`, taken from the ChainConfig DB row (`api/src/index.ts:63-75`, `api/src/chain.ts:246`).
   - Domain name and version are fixed: "Polymarket CTF Exchange" / "1" (`sdk/src/orders.ts:31-32, 56-62`). Cancel uses the same domain (`sdk/src/cancel.ts:45-50`).
   - The approval spender is also `config.exchange` (`ExternalTradePanel.tsx:453, 467-473, 510-512`).
   - POST /orders carries no exchange field (`api.ts:455-472`). The API verifies against its own `exchangeAddr` (`book.ts:195, 217`).
   - Live `/config`: chainId 11155111, exchange `0x5CDb61BbEB1251637811776Dc336df5ae6893cE6`, ctf `0xf959D7C9…F0Bc`, jusd `0x9aAE9961…79eC`, rpcUrl `http://127.0.0.1:8545`. There is no `smartAccount`, AA or second-exchange field.
6. **Order and cancel checks today.**
   - SDK `SignatureType` has only 0, 1 and 2 (`sdk/src/types.ts:15-19`).
   - API intake rejects anything but EOA and requires `maker == signer` (`book.ts:222-223`).
   - A cancel's recovered signer must equal `address`, which must equal the maker (`cancel-auth.ts:100-103`).
7. **`ApproveTrading` (`ExternalTradePanel.tsx:395-585`).**
   - It reads through the wallet's own provider: a chain check, a `getCode` check on exchange/ctf/jusd (the `wrongRpc` guard), the allowance, `isApprovedForAll` and the ETH balance (434-480).
   - `approve()` sends `jusd.approve` and `ct.setApprovalForAll` one after the other with `walletClient` (496-521).
   - A `noGas` warning shows at 474 and 560.
   - `lib/approval.ts:44-60` is pure shortfall logic and works for every wallet kind as it is.
8. **Redeem.** `external-redeem.ts:29-88` simulates and calls `writeContract(redeemPositions)` from the wallet, waits for the receipt, then reports `POST /redeem {slug, address, txHash}`. `PortfolioClient.tsx` checks `wallet.kind === "external"` (156, 164-170) and `isExternal` (416, 454).
9. **`OpenOrders.tsx`.** It lists orders by `address` (36). Cancel works only when `wallet.kind === "external"`, and calls `readySigner` → `signCancel` → `cancelOrderSigned({address, …})` (45-52).
10. **`SiteNav.tsx`.**
    - There are two native `<select>`s: a compact `w-20` one for phones and a full one. Each has the optgroups "Your wallets" and "Demo wallets".
    - Option values are `ext:<rdns>` or the demo index (18, 71-88, 163-206). The external options come from `KNOWN_WALLETS` (49-69).
    - A `<select>` can't hold buttons. The panel pattern to copy for an export menu is in `FaucetButton.tsx:151-211`.
11. **Other places that check `isExternal`.**
    - `FundingChip` is hidden (`FundingChip.tsx:18-21`).
    - `FaucetButton` mints to `address` (`FaucetButton.tsx:99, 121`).
    - The Funding page, Create page and UMA panel are gated (`FundingClient.tsx:108`, `CreateClient.tsx:233`, `UmaOraclePanel.tsx:92`).
    - `TradePanel.tsx:37-38` picks the panel and dynamic-imports `ExternalTradePanel`, so the SDK stays out of the demo-wallet bundle (24-34).
12. **i18n.** The `en` dictionary is at `i18n.ts:31-1020`, and `ko` is `Record<MessageKey,string>` (527-529), so every new key must be added in both. The existing wallet, approve, orders and redeem keys are at 488-524.
13. **What is on the fork (`:8545`).**
    - Chain id `0xaa36a7`, hardfork `Bpo2`, which is after Prague, so 7702 transactions are accepted. `eth_supportedEntryPoints` returns -32601, so there is no bundler.
    - Canonical v1.3.0 contracts with code: Stateless7702 `0x63c0…`, DelegationManager `0xdb9B…`, EntryPoint v0.7 `0x0000…a032`, SimpleFactory `0x69Aa2f9fe1572F1B640E1bbc512f5c3a734fc77c` and HybridDeleGatorImpl `0x48dBe696A4D990079e039489bA2053B36E8FFEC4`.
    - Enforcers with code: AllowedTargets `0x7F20…4EeB`, AllowedMethods `0x2c21…42B5`, AllowedCalldata `0xc2b0…0f55` and ExactExecution `0x1467…bbb`.
14. **Safe on the current exchange.**
    - `getSafeFactory()` and `getProxyFactory()` both return 0, and `getSafeAddress(owner)` reverts. It calls `IPolySafeFactory(safeFactory).masterCopy()` (`contracts/lib/ctf-exchange/src/exchange/mixins/PolyFactoryHelper.sol:41-59`).
    - So the web cannot work out a Safe address until `setSafeFactory` has run.
    - `nonces(operator) = 0`.
15. **Jayverse Wallet extension.** It handles only `eth_chainId`, `net_version`, `wallet_switchEthereumChain`, `eth_requestAccounts`/`eth_accounts`, `eth_sendTransaction`, `personal_sign` and `eth_signTypedData_v4`. Everything else goes to the node (`jayverse-wallet/extension/src/background.ts:57-108`). So `wallet_getCapabilities` comes back as -32601 from anvil.
16. **RPC trap.** `CHAINS[11155111]` is viem's `sepolia`, whose default RPC is public Sepolia (`sdk/src/chain.ts:25`). Today that is safe only because every client uses `custom(provider)`. A client for a browser key built on the default `http()` would read and write real Sepolia.
17. **API path.** Browser calls to the API go through the same-origin `/backend/*` proxy (`api.ts:134-139`). A relayer or bundler endpoint should be reached the same way.

## What the build must change here

**Wallet model (`components/WalletProvider.tsx`)**
- Add `{kind:"local", address}` (the Verex wallet) to `WalletSelection`. Add a `tradeFrom: "self"|"safe"|"4337"` mode, saved per owner under `verex-trade-from`.
- Derive `tradingAccount = {kind:'eoa'|'7702'|'safe'|'4337', owner, address}`:
  - Safe: `address` = `readContract(exchange.getSafeAddress(owner))`. A revert means "Safe not enabled", and the option is hidden.
  - 4337: `address` = the counterfactual address from `toMetaMaskSmartAccount({implementation: Hybrid, deployParams: [owner,[],[],[]], deploySalt: "0x"})`.
- Point the context's `address` at `tradingAccount.address`, so getWallet, OpenOrders, Faucet and Portfolio follow it with no further change. Add a separate `owner`.
- Make `isExternal = kind !== "demo"`, so the Create, Funding, UMA and TradePanel gates keep holding.
- Put the mode into `walletKey` (`ext:${owner}:${mode}`) so one account's balance never shows under another.
- Add `smartStatus` from `getCode`.

**`lib/wallets.ts`**
- Add a `VEREX_LOCAL` id and the name "Verex wallet" outside `KNOWN_WALLETS`, which `watchWallets` filters on. Make `walletName` handle it.
- Add `isMethodUnsupported(e)` for codes -32601, 4200 and 4100. It covers the `getCapabilities` fallback for Jayverse and older MetaMask.

**New `lib/local-wallet.ts`**
- `generatePrivateKey`, then store the key in localStorage under `verex-local-key` (testnet only).
- Restore, export (reveal, copy, download), import and forget. `localAccount()` uses `privateKeyToAccount`. The key never goes to the API.

**`lib/wallet-signing.ts`**
- Change `readySigner` to take an owner, either `{provider, rdns}` or `{local account}`, plus the `tradingAccount`.
  - For a local owner: no `ensureChain`. Use `http(config.rpcUrl)`, never the chain's default RPC, and assert that `eth_chainId === config.chainId`.
- Set `domain.verifyingContract` from the exchange the API selects (see the bullet after this list).
- Change `buildLimitOrder` to take `{maker, signer, signatureType}`:
  - 0: maker = signer = U.
  - 2: maker = Safe, signer = owner.
  - 3: maker = account; the signer field waits on the exchange patch. The signature is the owner's `eth_signTypedData_v4` over the same Order digest.
- Set `nonce` from `exchange.nonces(maker)` instead of `BigInt(0)`, for the Phase 0 intake check.

**The exchange for the 4337 track.** Keep the single `config.exchange` as the one exchange the API chose (A today, B once the type-3 exchange is selected). Orders signed for A can't settle on B, because the domain's `verifyingContract` differs, so makers can only match each other on one exchange. `getConfig` is fetched `no-store` on every sign and every approval read (`wallet-signing.ts:76`, `ExternalTradePanel.tsx:441`). So the domain and the spender switch automatically, and the approval panel re-detects missing approvals on B. If the API exposes both exchanges instead, the web needs a domain and a spender per kind, and type-0 users would need approvals on both.

**New `lib/smart-account-7702.ts`**
- `readDelegation(pc, addr)`: the code starts with `0xef0100`, and the delegate is compared against `0x63c0…`.
- `atomicCapability(provider, addr, chainId)` returns `supported`, `ready` or `unsupported`.
- `setupViaSendCalls(walletClient, [approve, setApprovalForAll])` uses `sendCalls({forceAtomic: true})`, then `waitForCallsStatus`.
- `signUpgradeAuthorization(localAccount)` uses `contractAddress 0x63c0…` and `chainId 11155111`, never 0.
- `signPinnedDelegation(localAccount, relayer)`: AllowedTargets/AllowedMethods or ExactExecution caveats. It also checks that a delegation the server built matches the expected template and refuses to sign anything else.

**New `lib/safe.ts`**
- `safeAddress`; SafeTx EIP-712 typed data (domain = the Safe); MultiSend for the approvals; `describeSafeTx()`, a readable summary to show next to each wallet popup; and the Safe factory's create signature.

**New `lib/smart-account-4337.ts`**
- `hybridAccount(owner)` through smart-accounts-kit, `isDeployed`, and `sendUserOp(calls)`.
- The UserOp path is `createBundlerClient` plus `createPaymasterClient` against a `/backend` proxy URL, or the API's self-relay endpoint.
- Block signing until the account is deployed. `isValidSignature` on an address with no code fails.

**`lib/api.ts`**
- `ApiConfig` (585-606) gains `smartAccount{delegator, delegationManager, entryPoint, enforcers}`, `safeFactory`, `aa{hybridImpl, simpleFactory, bundler?, paymaster?}` and `relayer`.
- Add the relay calls: 7702 setup, 7702 redeem, Safe create, Safe exec, UserOp, and a status call.
- Extend the `cancelOrderSigned` body with signer and maker, to match the API's new contract.

**`ExternalTradePanel.tsx`**
- Derive `rdns` (60) from the owner instead.
- `submit` (114-146): use the new `readySigner` and the new `buildLimitOrder`, branched by kind.
- `ApproveTrading.check` (434-480): read `tradingAccount.address`. Run the chain and `wrongRpc` checks only when the owner is a provider wallet.
- `approve` (496-521), by kind:
  - eoa: as today.
  - MetaMask with `atomic` `ready` or `supported`: one `wallet_sendCalls`.
  - Verex wallet: relayer setup (authorization plus delegation).
  - Safe: the relayer creates the Safe and sends the approval SafeTx.
  - 4337: one UserOp that deploys the account and approves.
- Hide `noGas` (474, 560) for the gasless kinds.
- The note at 370 should show both the trading account and the owner.

**`OpenOrders.tsx` (45-52)**
- Drop the `wallet.kind === "external"` check. The owner signs the cancel, and the maker or signer goes into the body.

**`external-redeem.ts` (29-88)**
- Branch by kind:
  - eoa and MetaMask 7702: as today, since U is the sender.
  - Verex wallet: relayer `redeemDelegations`.
  - Safe: a SafeTx through the relayer.
  - 4337: a UserOp.
- In every case, report `address = tradingAccount.address` with the hash that actually mined.

**`PortfolioClient.tsx` (156, 164-170, 271-273)**
- Pass the owner and the trading account, and label the balance card by kind.

**`SiteNav.tsx`**
- Under "Your wallets", add `local:verex`, labelled "Verex wallet (create)" or "Verex wallet · 0x…".
- Add a "Trade from" optgroup (`from:self`, `from:safe`, `from:4337`) that shows only when an owner wallet is active.
  - Hide Safe while the safe factory is 0. Hide 4337 while `config.aa` is absent.
- Give it compact labels for the `w-20` select.
- New `components/SmartAccountBadge.tsx` beside the wallet box. A delegate other than `0x63c0…` gets a warning.
- New `components/VerexWalletMenu.tsx`: a popover for export and forget, built like the faucet panel.

**Other files**
- `FaucetButton.tsx` (99, 121) needs no logic change once `address` is the trading account. `FundingChip`, `FundingClient` and `TradePanel` need no change.
- `i18n.ts`: add every new key to both `en` and `ko`: `nav.verexWallet*`, `nav.tradeFrom*`, `wallet.smartBadge`, `wallet.unknownDelegate`, `wallet.localKeyWarning`, `wallet.export*`, `setup.*` per kind, `safe.summary.*`, `aa.*` and `relay.*` errors.
- `package.json`: add `@metamask/smart-accounts-kit@1.7.0`, the same version as rabbit. Import it only dynamically, from the self-custody components.
- Tests: add `test/trading-account.test.ts` (address derivation and kind → signatureType) and `test/delegation-template.test.ts`. Run them with `../api/node_modules/.bin/tsx --test`.

**Cheapest 4337 implementation.** Use MetaMask's HybridDeleGator through smart-accounts-kit.
- Its factory and implementation already have code on the fork.
- Rabbit already uses the same code path.
- It shares the DelegationManager and enforcers with track A.
- The other candidates are worse:
  - `toCoinbaseSmartAccount` and `toSoladySmartAccount` wrap the signed hash before it reaches `isValidSignature` (replay-safe or ERC-7739 typed data), so MetaMask would show an unreadable message. Their factories were not checked on the fork.
  - `toSimple7702SmartAccount` is design A (same address), not C.
  - `permissionless` isn't installed anywhere.

## Unknowns

- **API contracts.** The relayer, bundler and paymaster endpoint names, and whether the bundler goes through the `/backend` proxy. The cancel body for Safe and 4337 (does the API check against the signer or the maker?).
- **Type 3.** Whether the `signer` field is the account or the owner. The exchange patch decides.
- **Hybrid signatures.** Whether HybridDeleGator v1.3.0's `isValidSignature` accepts the owner's raw 65-byte ECDSA over the Order digest with no wrapper. Not tested here; it needs a fork test.
- **UserOp signing.** Whether smart-accounts-kit 1.7.0 signs UserOps as typed data, which decides what MetaMask's popup shows. Also whether it bundles cleanly in Next 14 with viem 2.48.8 (it depends on `ox` 0.8.1).
- **MetaMask on the fork.** The real `wallet_getCapabilities` answer on 11155111 with a localhost RPC (`ready` or `supported`).
- **Polymarket Safe details.** The factory's CreateProxy typed data, and the Safe version (the SafeTx typehash differs between 1.3 and 1.4). Also whether the factory's setup helper approves the exchange at creation, which would make the approval SafeTx unnecessary.
- **Verex wallet key storage.** Plain localStorage, or encrypted with a passphrase through WebCrypto, and the export format.
- **Exchange selection.** How `/config` selects exchange B (switch the single `exchange` field, or add a second one), and what happens to resting orders signed for A after the switch.
- **Replay to Sepolia.** The fork shares chain id 11155111 with real Sepolia, so 7702 authorizations and delegations signed here are valid there too. Use throwaway keys only.