# @verex/wallet

The wallet logic of Verex: everything that signs, builds what is signed, or decides which account trades. No React, no styles and no screen text.

Two websites use it, so while both exist they run the same code:

- the Verex website (`packages/web`), through thin files in `packages/web/src/lib`
- the Jayverse site, which keeps a built copy in `vendor/verex-wallet` (`scripts/sync-verex-sdk.mjs` in that repo copies it)

Words come from the caller. A function that has something to say asks for a message by name (`src/messages.ts`), and the website supplies the text.

| File | What it does |
| --- | --- |
| `src/wallets.ts`, `src/local-wallet.ts` | Wallets in the browser: finding them, and the Verex wallet whose key stays in this browser |
| `src/wallet-kinds/` | One file for each kind of account: plain, 7702, Safe, 4337 |
| `src/wallet-signing.ts` | The signed order |
| `src/api.ts` | Calls to the Verex API. The website sets the base address |

Tests: `pnpm --filter @verex/wallet test`. One of them checks the bytes of a signed order against `test/golden-order.json`, made before this package was split out.
