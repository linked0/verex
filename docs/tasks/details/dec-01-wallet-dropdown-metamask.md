# Wallet dropdown: MetaMask first, then Jayverse Wallet — handoff brief (2026-12-01)

> **Start here if you are picking this up cold.** Branch: `claude/verex-metamask` (already created in
> `/Users/jay/work/verex`, at `main`). Nothing is built yet; this file is the whole spec. The research
> behind it was done on 2026-12-01 by reading verex, rabbit, jayverse-wallet and MetaMask's docs. Every
> claim below has a file:line or URL so you can re-check it.

## 1. What jay asked for

jay (2026-12-01, a screenshot of the wallet dropdown with a handwritten note): *"add MetaMask and my wallet
to this list. First, add MetaMask."* "My wallet" = **our wallet app**, i.e. the **Jayverse Wallet**
browser extension in `/Users/jay/work/jayverse-wallet`.

Decided with jay:
- **Keep the native `<select>`** in [SiteNav.tsx:85-110](../../../packages/web/src/components/SiteNav.tsx).
  Add native `<optgroup>`s; do **not** swap it for a Radix dropdown.
  ```
  Your wallets
    MetaMask            ← "MetaMask (connect)" until connected, then "MetaMask · 0x12…ab"
    Jayverse Wallet     ← step 2; listed only when the extension announces itself
  Demo wallets
    ✓ Demo Wallet 1 … 5
    Operator Wallet
  ```
- **No wagmi / RainbowKit / WalletConnect.** Use EIP-1193 providers found through **EIP-6963**, with viem
  (already used by `packages/sdk`) for typed data and calls.
- **Phase 1 scope:**
  - connect;
  - balance and portfolio by address;
  - faucet to the address;
  - a one-time "Approve for trading" step;
  - **limit orders** signed in the wallet;
  - **cancel by signature**.
- **Phase 2, not now:**
  - market orders (a limit at a price bound the user signs);
  - redeem through the wallet;
  - simulate-before-sign inside Jayverse Wallet.
- **Local first:** `:3000` web, `:4000` API, anvil on `:8545`. Deploying to staging or prod needs jay's
  explicit go.

## 2. What already exists (don't rebuild)

**API, "W6", is already merged.** An external wallet can trade today.
- **Orders:** `POST /orders` accepts a client-signed `signedOrder`. It must be a **limit order**; market
  orders are rejected on purpose ([book.ts:46-51](../../../packages/api/src/book.ts),
  [book.ts:366](../../../packages/api/src/book.ts)).
- **Signature checks** in `verifyExternalOrder` ([book.ts:218-261](../../../packages/api/src/book.ts)):
  - `signatureType` must be **EOA (0)**;
  - `maker == signer`;
  - `taker` must be the zero address;
  - `tokenId` and `side` must match the request;
  - `feeRateBps` must be **0**;
  - `expiration` is 0 or in the future;
  - `makerAmount`/`takerAmount` must equal `limitAmountsE6(side, sizeE6, price)`
    ([book.ts:200](../../../packages/api/src/book.ts), currently **private to the API**);
  - the signature must recover to `signer`.
- **Funds** ([book.ts:263-312](../../../packages/api/src/book.ts)): the server only reads and rejects.
  - BUY needs a jUSD balance **and** a jUSD allowance to the exchange.
  - SELL needs the token balance **and** `CTF.isApprovedForAll(user, exchange)`.
  - The server cannot approve on the user's behalf.
- **Reads:**
  - `GET /wallet/:address` and `GET /wallet/:address/history` take a 0x address
    ([index.ts:588-620](../../../packages/api/src/index.ts)).
  - `GET /config` returns `chainId`, `exchange` (the EIP-712 `verifyingContract`), `ctf` and `jusd`
    ([index.ts:58-97](../../../packages/api/src/index.ts)).
- **Faucet:** `POST /faucet {address}` mints jUSD to any address
  ([index.ts:634-667](../../../packages/api/src/index.ts)).
- **Gas:** trading costs the user no gas, because the operator sends `matchOrders`. Approving and
  redeeming do cost gas.
- **Typed data:** the EIP-712 Order type and domain are in
  [packages/sdk/src/orders.ts](../../../packages/sdk/src/orders.ts) (`signOrder`, `hashOrder`,
  `recoverOrderSigner`). The sdk builds to `dist/`.

**Missing in the API (phase 1 adds these):**
- Cancel: `DELETE /orders/:id` takes only `accountIndex` ([index.ts:371](../../../packages/api/src/index.ts)).
- Open orders: `GET /orders` takes only `accountIndex` ([index.ts:385](../../../packages/api/src/index.ts)).
- Phase 2: `GET /wallet/:index/redeems` is index-only.

**Web:**
- [WalletProvider.tsx](../../../packages/web/src/components/WalletProvider.tsx) holds only `accountIndex`
  (localStorage `verex-account`, values 0..5; 0 = operator/admin).
- 12 files consume it: TradePanel, PortfolioClient, FaucetButton, FundingChip, CreateClient, ResolvePanel,
  GroupResolvePanel, UmaOraclePanel, AdminMmClient, FundingClient, SiteNav and lib/api.ts.
- The web package has **no viem and no `@verex/sdk` dependency**, and no `window.ethereum` code.

## 3. Phase 1 — build steps

### Web (`packages/web`)

1. **Dependencies:** add `"@verex/sdk": "workspace:*"` and `viem` (same major as the sdk). Reuse the
   sdk's Order types and domain; don't copy them.
2. **Share the amount maths.** Move `limitAmountsE6` from `api/src/book.ts` into the sdk and export it.
   The API and the web must compute identical `makerAmount`/`takerAmount`, or every order fails with
   "amounts do not match".
3. **`lib/wallets.ts`: EIP-6963 discovery.**
   - Listen for `eip6963:announceProvider`, then dispatch `eip6963:requestProvider`.
   - Pick providers by rdns: `io.metamask` (MetaMask), `xyz.jaylabs.jayverse.testwallet` (Jayverse Wallet).
   - **Never use `window.ethereum`.** The Jayverse extension overwrites it unconditionally
     (`jayverse-wallet/extension/src/inpage.ts:62,70-76`), so which wallet owns it depends on injection
     order.
4. **WalletProvider: two wallet kinds.**
   - Wallet state is `{kind:'demo', index}` or `{kind:'external', rdns, address}`.
   - Keep `accountIndex` working for existing consumers. Add `address`, `isExternal` and a `provider`
     handle.
   - Persist the choice. Reconnect silently with `eth_accounts` (no popup) on load.
   - Follow `accountsChanged`/`chainChanged`. The Jayverse extension does **not** emit
     `accountsChanged`, so don't depend on it.
5. **Connect flow** (when an option is picked in the select):
   1. Call `eth_requestAccounts`.
   2. Read `/config.chainId`. If `eth_chainId` already equals it, skip the switch.
   3. Otherwise call `wallet_switchEthereumChain`. On error 4902, MetaMask only: `wallet_addEthereumChain`.
   4. If the user cancels or anything fails, **revert to the previous wallet** and show one line.
   - Don't depend on numeric error codes for the Jayverse extension: it sends only `{message}`.
   - If MetaMask isn't announced, the option reads "MetaMask (install)" and links to metamask.io.
6. **SiteNav:**
   - optgroups as drawn in §1; the option label shows the short address once connected;
   - the chip shows the address's jUSD.
   - **Hide in external mode:** Create, Resolve, UMA, MM admin and Add funds (Stripe, which is tied to a
     demo index for now).
7. **Reads by address:** `getWallet(address)` → `/wallet/:address`, plus history by address. Portfolio,
   positions and history must all key on the address.
8. **Faucet:** in external mode, `FaucetButton` posts `{address}`.
9. **Approve for trading** (once per address):
   - Read the jUSD `allowance(user, exchange)` and the CTF `isApprovedForAll(user, exchange)` with
     `eth_call` through the wallet's provider.
   - If either is missing, show one button that sends both transactions: jUSD `approve(exchange, …)` and
     CTF `setApprovalForAll(exchange, true)`.
   - Wait for the receipts. Each step needs a little ETH; say so if the balance is 0.
10. **TradePanel, external mode:**
    - Limit tab only; the Market tab is disabled with a one-line reason.
    - Build the Order: `maker = signer = address`, `taker = 0x0`, `signatureType 0`, `feeRateBps 0`,
      `expiration 0`, `nonce 0`, a random `salt`, `tokenId` from the outcome, amounts from the shared
      `limitAmountsE6`.
    - Sign with `eth_signTypedData_v4`. The domain is from `/config` (`chainId` + `exchange`) with the
      sdk's name and version. MetaMask **refuses a domain chainId that differs from the active chain**,
      which is why step 5 comes first.
    - `POST /orders {slug, outcome, side, type:'limit', amount, price, signedOrder}`. uint256 values
      travel as decimal strings.
11. **i18n:** every new string goes into `lib/i18n.ts` in both ko and en.

### API (`packages/api`)

12. **`GET /orders?address=0x…`:** the open orders whose maker is that address. Keep the `accountIndex`
    form.
13. **Signed cancel: `DELETE /orders/:id {address, signature, deadline}`.**
    - The signature is EIP-712 over `CancelOrder{orderId, deadline}`, with Verex's domain and the active
      chainId.
    - Verify that the recovered signer equals the stored order's maker, and that `deadline` is in the
      future and at most about 10 minutes away (replay bound).
    - Reject a missing or forged signature with 401/403.
    - The demo-wallet `accountIndex` cancel stays unchanged.

### Step 2: Jayverse Wallet in the list (after MetaMask works)

- **Verex side:** almost free. The same discovery code finds it by rdns
  `xyz.jaylabs.jayverse.testwallet`, and its `eth_signTypedData_v4` produces a byte-identical Verex order
  signature (checked offline on 2026-12-01).
- **The extension auto-approves everything, with no popup and for every site.** Use it only with test
  keys, ideally in a separate Chrome profile.
- **jayverse-wallet repo:** separate repo, separate branch, ask jay before starting. Smallest fixes, in
  order:
  1. `pnpm build:ext`. `extension/dist` is from 2026-09-10 and older than the source.
  2. Return EIP-1193 error codes 4001/4100/4902 through the background script.
  3. `eth_requestAccounts` while locked: throw 4100 or open the popup instead of returning `[]`.
  4. Emit `accountsChanged`.
  5. `wallet_switchEthereumChain`: prefer the selected network when its chainId matches. Today 0xaa36a7
     always picks the localhost fork.
- **Simulate-before-sign** (its real selling point) is larger and phase 2: a confirm window calling
  `/api/simulate`, an Order typed-data decoder, Verex addresses in `lib/address-book.ts`, and decoding of
  ERC-1155 ApprovalForAll.

## 4. How to test

- **Chain caveat:** the local anvil fork keeps Sepolia's id **11155111**, so MetaMask treats it as
  Sepolia. jay adds `http://localhost:8545` as an extra RPC under MetaMask's Sepolia network and uses a
  **separate test account**, because a transaction signed on the fork is also valid on real Sepolia.
- **Automated end to end:** headless Chrome can't drive MetaMask. Load the **Jayverse Wallet extension**
  (`--load-extension=/Users/jay/work/jayverse-wallet/extension/dist`, after a rebuild) in a Playwright
  persistent context. It auto-approves and runs the same EIP-6963/1193 path as MetaMask. anvil #0 on the
  fork is funded. The test:
  1. connect;
  2. faucet;
  3. approve (2 txs mined);
  4. a limit BUY that crosses the LMSR ladder fills, and the position appears under `/wallet/:address`;
  5. a resting limit order is cancelled by signature;
  6. a forged cancel is rejected.
- **Must still pass:**
  - demo wallets 1–5 and Operator behave exactly as before;
  - `tsc` passes for web, api and sdk;
  - 0 console errors;
  - no horizontal overflow at 390 px.
- **Last step, by jay:** one real click-through in MetaMask.

## 5. Ground rules

- **Branches:**
  - Work on `claude/verex-metamask`.
  - Never commit to or merge into `main`, and don't deploy; jay reviews first (verex
    `.claude/CLAUDE.md`).
  - No `git reset --hard` or other destructive git.
- **Never print or read secret values.** Check `.env` and keys for presence only.
- **Shared processes:**
  - jay's servers already run through gitboard: Verex web on :3000, API on :4000. **Don't start a second
    `next dev`.**
  - **Never stop or restart anvil** (:8545, jay's working chain).
- **Test networks only.** No MainNet, ever.
- **History:** log the work in verex's own history convention, `docs/history/YYYY-MM-DD.md` (KST date;
  check with `TZ=Asia/Seoul date`).

## 6. jay's second question: MetaMask's limits for the agent demos

Researched 2026-12-01. The MetaMask-docs track was still being re-verified when this was written, so
re-check the version numbers before relying on them.

1. **MetaMask never signs unattended.** Every signature needs a human click, so an agent can't run
   through MetaMask. The working pattern is **human grants once in MetaMask, agent signs with its own
   key**.
   - J2 (the mandated trader in rabbit, `/live/agent/console`) already works this way: MetaMask grants
     an ERC-7715 allowance, then the agent's server key (`AGENT_PRIVATE_KEY`) signs every Verex order
     (`rabbit/lib/agent-wallet.ts`, `MandatePanel.tsx:112-241`).
   - No current scenario needs the agent to sign through MetaMask.
2. **ERC-7715 Advanced Permissions work only on chains in MetaMask's list.**
   - 11155111 is on it, and grants worked on the localhost Sepolia fork (2026-08-31 and 09-02,
     `rabbit/docs/history/2026-08-31-rabbit-history.md`).
   - 31337 is **not** on it.
   - The Jayverse devnet **313370 is not** on it, so rabbit's `/live/aa` session-key demo, which now
     points at 313370, is probably blocked (no successful grant recorded).
3. **Advanced Permissions need a MetaMask smart account** (a 7702-upgraded EOA) and a minimum MetaMask
   version. MetaMask's docs say ≥13.32.1 for `erc20-token-allowance`; rabbit's code says 13.23.0, which
   is likely stale.
4. **Dapps can't make MetaMask sign a raw EIP-7702 authorization** to our own delegate contract. That's
   why the DIY 7702 demo (alice `docs/jayv/tasks/task-eip7702-diy.md`) uses a burner key.
5. **`eth_signTypedData_v4` refuses a domain chainId that differs from the active chain.** The
   Hyperliquid panel hit this on 2026-07-21.
6. **Verex-specific:** the exchange accepts only **EOA** signatures with `maker == signer`; there is no
   ERC-1271 path. So a MetaMask smart account or DeleGator can never be the Verex maker. This is why J2
   bounds **funding**, not individual trades.
7. **Shared balance:** if the same MetaMask account is used both for Verex's new MetaMask mode and as the
   J2 mandate owner, the agent draws from the same jUSD the user trades with. Use separate accounts
   unless that's the intended demo.

**Stale notes found in rabbit** (not part of this task; tell jay, don't fix here):
- `lib/chains.ts:354` says the 7715 popup on the fork was "not checked", although it worked.
- `app/live/aa/page.tsx:30-33` says the demo runs on Sepolia.
- The MetaMask version in the `SessionKeyDemo.tsx` error text is out of date.
