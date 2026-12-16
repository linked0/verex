# Wallet dropdown: MetaMask first, then Jayverse Wallet — handoff brief (2026-12-01)

> **Start here if you are picking this up cold.** Branch: `claude/verex-metamask` (already created in
> `/Users/jay/work/verex`, at `main`). **Status 2026-12-01 18:30 KST:** phase 1 (§3 steps 1–13) is built
> and passes §4. Step 14 (`/config` chain fields + MetaMask's add-chain on 4902) and two low review fixes
> (a cancel racing a fill; Approve hidden while the jUSD allowance is below the order's need) are done and
> independently reviewed. All of it is **uncommitted**, waiting for jay's review. **The uncommitted change
> includes a schema migration:** `packages/api/prisma/migrations/20261201100000_order_cancel_requested` adds a
> nullable `Order.cancelRequestedAt` for the cancel-vs-fill race fix. It is already applied to jay's local
> `verex` database (17:52 KST). The undo steps are in the history entry "Cancel racing a fill, follow-up".
> **Next:** jay's MetaMask click test (localhost:8545 as Sepolia's default RPC, a test account). The real
> 4902 → add → switch path can't be reached on the local fork, because MetaMask knows Sepolia: it needs an API
> on the devnet 313370 with a devnet-seeded DB, or a prod deploy. The findings still open for jay are in the
> history entry "Follow-up run: step 14, cancel race and Approve…", except its medium "The gate over-blocks", fixed
> in the later entry "Approve gate is per side…" (Sign follows the traded side; see step 9's note). See [history 2026-12-01](../../history/2026-12-01.md). This file is the whole spec. The research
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
  - redeem through the wallet — **done early, 2026-12-02** (jay: "add redeem button"): Portfolio shows Redeem on a
    winning row of your own wallet; it sends `redeemPositions` and reports the tx to `POST /redeem`. See
    [history 2026-12-02](../../history/2026-12-02.md);
  - simulate-before-sign inside Jayverse Wallet.
- **Local first:** `:3000` web, `:4000` API, anvil on `:8545`. Deploying to staging or prod needs jay's
  explicit go.
- **Chain by environment:** local uses the anvil Sepolia fork (11155111). Staging uses real Sepolia
  (11155111). **Prod uses the Jayverse devnet, 313370**: `scripts/deploy.env.prod` has
  `DEPLOY_TARGET=devnet` since 2026-09-15; `current-plan.md` §0 still says Sepolia and is out of date.
  So the connect flow must take the chain from `/config` and never hardcode 11155111.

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
   - **The sdk's `signOrder` can't sign through a browser wallet as written.** It takes `signer.account`
     from a WalletClient, and a JSON-RPC (EIP-1193) account has no local `signTypedData`
     ([orders.ts:75-98](../../../packages/sdk/src/orders.ts)).
   - `ORDER_TYPES` and `domainOf` are private ([orders.ts:14,31](../../../packages/sdk/src/orders.ts)).
   - Export them, plus a helper that calls `walletClient.signTypedData({account: address, …})`, which
     sends `eth_signTypedData_v4`. MetaMask and the Jayverse extension both use that helper.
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
      - **Changed 2026-12-02 (jay: "my test MetaMask wallet is connected already … the check mark should be on the
        MetaMask line"):** this revert now covers only step 1. Once the wallet returns an account it is selected and saved
        at once, before the chain switch. A refused or unanswered switch keeps it selected, with one line ("connected, but
        not on Verex's chain yet"); the trade panel's switch button and signing's chain check keep it from trading on the
        wrong chain. A step that waits more than 5 s shows a hint saying what to approve in the wallet; picking another
        wallet cancels the wait, and a late answer is ignored. See [history 2026-12-02](../../history/2026-12-02.md).
   - Don't depend on numeric error codes for the Jayverse extension: it sends only `{message}`.
   - **`wallet_addEthereumChain` details (MetaMask):**
     - For Sepolia, `nativeCurrency.symbol` must be `SepoliaETH`, or MetaMask fails with a symbol
       mismatch.
     - Adding `http://localhost:8545` under Sepolia does **not** make it the default RPC; MetaMask
       switches back to its own default. Tell the user once to pick localhost as Sepolia's default by
       hand.
     - For prod's devnet 313370, MetaMask needs the chain added first, with name, RPC URL and symbol. See
       API step 14.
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
   - *(2026-12-01 review)* Only the traded side's approval disables Sign, matching the API's `checkExternalFunds`:
     a BUY needs a jUSD allowance ≥ its makerAmount, a SELL needs only `isApprovedForAll`. A missing approval for the
     other side still shows the panel, marked optional, and the step that unblocks the current side is sent first.
10. **TradePanel, external mode:**
    - Limit tab only; the Market tab is disabled with a one-line reason.
    - Build the Order: `maker = signer = address`, `taker = 0x0`, `signatureType 0`, `feeRateBps 0`,
      `expiration 0`, `nonce 0`, a random `salt`, `tokenId` from the outcome, amounts from the shared
      `limitAmountsE6`.
    - Sign with `eth_signTypedData_v4`. The domain is from `/config` (`chainId` + `exchange`) with the
      sdk's name and version. MetaMask **refuses a domain chainId that differs from the active chain**,
      which is why step 5 comes first.
    - Every address in the typed data must be canonical 0x 40-hex; MetaMask validates this.
    - In our own code, assert that the domain chainId equals `eth_chainId` before signing. The Jayverse
      extension doesn't enforce MetaMask's rule, so without this check a test with it would hide a
      failure that MetaMask would show.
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
14. **`/config` gains `chainName`, `rpcUrl` (public) and `nativeSymbol`**, so the web can call
    `wallet_addEthereumChain` for any environment:
    - local: `http://127.0.0.1:8545`, `SepoliaETH`;
    - staging: a public Sepolia RPC, `SepoliaETH`;
    - prod: `https://devnet.jaylabs.xyz/rpc` and the devnet symbol.
    Only public URLs go here; never one with an API key.

### Step 2: Jayverse Wallet in the list (after MetaMask works)

- **Verex side:** almost free. The same discovery code finds it by rdns
  `xyz.jaylabs.jayverse.testwallet`, and its `eth_signTypedData_v4` produces a byte-identical Verex order
  signature (checked offline on 2026-12-01).
- **The extension auto-approves everything, with no popup and for every site.** Use it only with test
  keys, ideally in a separate Chrome profile.
- **jayverse-wallet repo:** separate repo, separate branch, ask jay before starting. Smallest fixes, in
  order:
  1. `pnpm install && pnpm build:ext`. `extension/dist` is **gitignored**, not committed. The local
     build on jay's laptop is from 2026-09-10 and older than the source, and a fresh clone on another
     machine has no build at all.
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

Researched and independently re-verified on 2026-12-01 against MetaMask's docs, its extension and core
source (commits from 2026-11-30), its live feature flags, and rabbit's code. Each line says how sure we
are.

**Bottom line.** Nothing blocks jay's agent demos on Sepolia, as long as **the human grants once in
MetaMask and the agent then signs with its own key**. The limits that do bite are which chains are
allowed (31337 and the devnet 313370 are not) and what a grant can cover (moving tokens only).

1. **MetaMask never signs unattended** (confirmed). It has no auto-approve or headless mode, and e2e
   tools such as Synpress or dAppwright click through its UI in a headed browser.
   - In J2 (`/live/agent/console`), MetaMask makes one grant, and the agent's server key
     (`AGENT_PRIVATE_KEY`) signs every Verex order (`rabbit/lib/agent-wallet.ts`).
2. **ERC-7715 Advanced Permissions are in regular MetaMask, not only Flask** (confirmed).
   - In production since 13.17.0 (2026-02-05).
   - Stream and periodic types need **≥13.23.0**; allowance types need **≥13.32.1** (2026-05-28).
   - The current release is 13.59.0 (2026-11-26).
   - rabbit's `SessionKeyDemo.tsx:6,302-303` says 13.23.0 but asks for `erc20-token-allowance`, so its
     message is wrong.
   - The RPC is `wallet_requestExecutionPermissions`. "`wallet_grantPermissions`", in rabbit's Bird View
     `std.ts:27`, is an old name.
3. **A grant can only move tokens** (confirmed).
   - The types are native/ERC-20 stream, periodic, allowance and token-approval revocation.
   - So the agent can pull jUSD from the user up to the cap, but can't call Verex *as* the user. It
     trades from its own address, which is J2's design.
4. **Chains are allowed by chain ID only** (confirmed in source and live flags).
   - MetaMask checks a remote list of EIP-7702 chains. `0xaa36a7` (Sepolia) is on it, so the localhost
     fork that reports 11155111 qualifies; grants worked there on 2026-08-31 and 09-02.
   - **31337 (`0x7a69`) and the devnet 313370 (`0x4c81a`) are not on it.** MetaMask throws "not
     supported on chains" before any popup.
   - So rabbit's `/live/aa` session-key demo (on 313370) can't grant.
   - The **deployed** rabbit and Verex prod run on 313370 since 2026-09-15, and `MandatePanel` sends
     every chain except exactly 31337 to the 7715 path. So the **cloud J2 console very likely can't grant
     today** (inferred, not tried).
   - An unlisted network has to ask MetaMask to be added (docs: supported-networks page).
5. **The granting account must be a MetaMask smart account** (EOA + EIP-7702; confirmed).
   - Since 13.49.0 (2026-09-17) the grant popup itself shows the upgrade screen for an account that isn't
     upgraded yet. Hardware and QR accounts can't grant at all.
   - **That upgrade goes out through the chain's DEFAULT RPC.** For a fresh test account on the fork,
     localhost must be Sepolia's default RPC and the account needs fork ETH. Otherwise the upgrade lands
     on real Sepolia and the fork never sees it.
   - After an anvil restart, MetaMask reads the account's code live, so it most likely sees the account
     as not upgraded again (not tested).
6. **No custom 7702 delegate** (confirmed in source).
   - MetaMask rejects any site transaction carrying an `authorizationList`: "External EIP-7702
     transactions are not supported".
   - It upgrades only to its own delegate, `EIP7702StatelessDeleGatorImpl` (`0x63c0…E32B` on Sepolia),
     and only when a dapp sends an atomic `wallet_sendCalls` batch (EIP-5792) or a grant asks for it.
   - That's why the DIY 7702 demo (alice `docs/jayv/tasks/task-eip7702-diy.md`) uses a burner key.
7. **Other signing rules** (confirmed):
   - `eth_signTypedData_v4` fails when the domain chainId differs from the active chain.
   - MetaMask also refuses a raw `Delegation` signature whose delegator is one of its own accounts.
   - MetaMask refuses typed data whose `verifyingContract` is the user's own account.
   - `eth_sign` was removed in 12.3.0.
   - While a 7715 request is open, MetaMask blocks the site's other calls.
8. **Verex-specific (corrected).** The exchange checks EOA orders with plain ECDSA and
   `maker == signer`; there is no ERC-1271 path.
   - A **7702-upgraded MetaMask account still works as a maker**: same key, and MetaMask's delegate
     implements `onERC1155Received`, so fills can deliver tokens to it.
   - A smart account at a **different address** (e.g. a Hybrid account) can't be the maker. That's why J2
     bounds funding, not individual trades.
   - A DIY 7702 delegate without `onERC1155Received` would make every CTF transfer to that account revert.
9. **The same account in two roles.** On the 11155111 fork, J2's 7715 path uses **the user's own upgraded
   MetaMask account as the delegator**. If that account is also Verex's MetaMask-mode trader, the agent
   draws from the same jUSD the user trades with. Use separate accounts unless that's the demo.
10. **Revoke.** We found no MetaMask RPC that revokes a 7715 grant. `wallet_revokePermissions` only
    disconnects the site, and rabbit's revoke only writes to its DB. The trust-free option is on-chain
    `disableDelegation`; whether rabbit can call it for a wallet-issued grant is open.
11. **Fork hazards:**
    - A transaction signed on the fork is valid on real Sepolia.
    - A 7715 grant made on the fork names the same chain id and the same DelegationManager as real
      Sepolia, so it may be redeemable there too (inferred).
    - → Always use a **separate test account**.
    - After an anvil restart, clear MetaMask's nonce cache: Settings › Developer tools › "Delete activity
      and nonce data".
12. **Mobile.** dapp-facing 7715 is very likely extension-only today: MetaMask Mobile doesn't ship the
    permissions snap (8.22.0 is unreleased). A phone also can't reach the laptop's `localhost:8545`.
13. **Room for Jayverse Wallet.** MetaMask's balance-change preview runs only on 15 mainnets, not on
    Sepolia (support docs). Simulate-before-sign on testnets is a real gap Jayverse Wallet can fill.

**Follow-ups found in rabbit** (not part of this task; for jay):
- `SessionKeyDemo.tsx` states the wrong minimum version.
- `/live/aa/page.tsx:30-33` says the demo runs on Sepolia, but it is on 313370.
- `MandatePanel` treats "not 31337" as "MetaMask supports this chain"; it should route by MetaMask's
  supported-chain answer.
- The only chain-mismatch guard (409) is on the 31337 path.
- rabbit's MetaMask code reads `window.ethereum` directly, which the Jayverse extension overwrites in the
  same browser profile.
