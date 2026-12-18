# Runbook: deploy a verex environment (staging or prod)

One procedure, two isolated environments. Every step below is written with a
`<target>` parameter — substitute from this table:

| | **staging** | **prod** |
|---|---|---|
| Deploy config | `scripts/deploy.env` | `scripts/deploy.env.prod` |
| Chain env file | `packages/contracts/.env` | `packages/contracts/.env.prod` |
| Deploy command | `./scripts/deploy.sh` | `./scripts/deploy-prod.sh` |
| Cloud Run services | `verex-web` / `verex-api` | `verex-web-prod` / `verex-api-prod` |
| Cloud SQL / DB | `verex-db` / `verex` | `verex-db-prod` / `verex_prod` |
| Secret suffix | `-verex` | `-verex_prod` |
| Manifest target | `staging` | `prod` |
| Domain | none — `*.run.app` only | `verex.jaylabs.xyz` (§9) |

> **Naming (2026-07-28)**: the pre-production environment is **staging** — both in prose
> and in the technical identifier (`VEREX_DEPLOY_TARGET=staging`, the `staging` entry in
> `deployments.json`, `<target> = staging` in every script; the old `test` value now
> fails fast with a rename hint). GCP resource names stay unsuffixed (`verex-web`,
> `verex-db`, `-verex` secrets) — those are live infrastructure and were never named
> "test".

Nothing is shared between environments except the GCP project (`verex-499205`), the
region, and the chain itself. You run every command yourself — nothing here broadcasts
a transaction on your behalf.

**Critical rule, applies throughout**: the key that broadcasts the contract deploy (§2)
becomes the CTF Exchange's *permanent* admin/operator, and the same key must be what
`VEREX_OPERATOR_KEY` holds at runtime. If they ever differ, every operator-signed call
(fillOrder, reportPayouts, registerToken, faucet mint) reverts forever — no fix short
of redeploying. **One fresh operator key per environment** — reusing a key across two
live environments on the same chain also makes the two APIs race on the account nonce.
`check-deployment` (§2) verifies all of this on-chain; don't skip it.

## 0. Prerequisites

- **Pick a chain** (both environments currently use Ethereum Sepolia):

  | Chain | `VEREX_CHAIN_ID` | RPC provider |
  |---|---|---|
  | Ethereum Sepolia | `11155111` | Alchemy or Infura Sepolia endpoint |
  | Base Sepolia | `84532` | Alchemy or Infura Base Sepolia endpoint |

  Supporting another chain is a one-line addition to `CHAINS` in
  `packages/sdk/src/chain.ts` — nothing else here changes.
- `gcloud auth login` **and** `gcloud auth application-default login` (the Cloud SQL
  proxy inside `deploy.sh` uses ADC).
- `foundry` (`forge`, `cast`) installed.
- An RPC URL for the chosen chain (the two environments may share one).
- A faucet to claim test ETH for a brand-new address (0.1–0.5 ETH is plenty).
- Billing awareness: each environment's first run creates its own Cloud SQL instance
  (db-f1-micro, **~$10+/mo**) plus Cloud Run/Build usage.

## 1. Chain env file + a NEW operator key

```bash
cd packages/contracts
cast wallet new        # prints a new address + private key — this environment's operator
cp .env.example <chain env file>
# edit it: VEREX_RPC_URL, VEREX_CHAIN_ID, VEREX_OPERATOR_KEY=<key printed above>.
# Delete everything below the operator-key section — the address block only
# serves local DemoMarket runs; the deploy flow reads deployments.json instead.
```

Load it into your shell (shell env wins over the `.env` foundry auto-loads, so other
environments' values are shadowed for this session), verify, and fund from a faucet:

```bash
set -a; source <chain env file>; set +a
cast wallet address $VEREX_OPERATOR_KEY     # must print the address cast just generated
cast balance $(cast wallet address $VEREX_OPERATOR_KEY) --rpc-url $VEREX_RPC_URL
```

Re-run the balance check until nonzero. **Every later step assumes this same shell**;
if you open a new terminal, re-run the `source` line.

## 2. Deploy the backbone, gate-check it, record it in the manifest

```bash
cd packages/contracts
forge script script/DeployCTF.s.sol --rpc-url $VEREX_RPC_URL --broadcast
```

Then — **immediately, in the same sitting** (forge's `broadcast/.../run-latest.json` is
per chain id and both environments share it; the next deploy overwrites it) — gate-check
the pending broadcast:

```bash
pnpm --filter @verex/api check-deployment <target>
```

It verifies on-chain: deployer == `$VEREX_OPERATOR_KEY` (the critical rule), the
addresses aren't the *other* environment's backbone, code exists at all three, the
exchange's collateral/CTF wiring is consistent, and the operator holds admin+operator.
Only when it prints `✓ all checks passed`:

```bash
pnpm --filter @verex/api save-deployment <target>
```

This writes the environment's entry in `packages/contracts/deployments.json` straight
from the broadcast artifact (no copy-paste). **Review the diff and commit it** — the
committed manifest, not any `.env` file, is what the seed uses (addresses are public
on-chain data; git history doubles as the audit trail).

## 2b. Optional: the UMA oracle adapter

Skip this if the environment resolves markets from the operator key — that is the default
and nothing else in this runbook depends on it.

```bash
DRY_RUN=1 ./scripts/deploy-uma-adapter.sh <target>   # preflight only
./scripts/deploy-uma-adapter.sh <target>             # deploy + record in the manifest
```

Two things to know before running it, both consequences of `conditionId =
keccak256(oracle, questionId, 2)` — the resolver is part of a market's identity:

- **Deploy it before creating any market that uses it.** A live market can never be
  repointed at a different oracle; pointing at one computes a different market entirely.
- **It needs WETH, not jUSD.** UMA only accepts whitelisted bond currencies and Verex's
  JUSD is not one. ~0.011 WETH per market resolution, refundable.

Then re-seed so the environment gets its UMA-resolved market:

```bash
VEREX_DEPLOY_TARGET=<target> pnpm --filter @verex/api seed
```

**Full procedure — prerequisites, per-market lifecycle, local testing, troubleshooting:
[uma-adapter.md](uma-adapter.md).**

## 3. Demo mnemonic: generate, store, fund

Each environment gets a **fresh** mnemonic (shared mnemonic = shared demo wallets =
cross-env balance bleed; never anvil's public default):

```bash
cd packages/api
pnpm exec tsx scripts/gen-demo-mnemonic.ts --store <target>
```

`--store <target>` sends the mnemonic **straight into Secret Manager**
(`verex-demo-mnemonic-<DB_NAME>`, via gcloud stdin — never argv, never disk) *before*
funding, so a funding failure can't lose it. It then funds each of the 5 derived
demo-wallet addresses with 0.01 ETH from the operator, waiting for each confirmation.
Whenever you need the words again:

```bash
gcloud secrets versions access latest --secret=verex-demo-mnemonic-<DB_NAME>
```

Spot-check the balances — the generator's last line is this exact command ready to
paste, real mnemonic filled in (leading space keeps it out of shell history where
`HIST_IGNORE_SPACE`/`ignorespace` is enabled). Each address should print `0.01 ETH`:

```bash
VEREX_DEMO_MNEMONIC="<printed by the generator>" pnpm --filter @verex/api exec tsx scripts/check-demo-balance.ts
```

## 4. Chain secrets in Secret Manager

```bash
cd "$(git rev-parse --show-toplevel)"
./scripts/setup-chain-secrets.sh <target>
```

Reads `PROJECT_ID`/`DB_NAME` from the deploy config (so the secret names can't drift
from what `deploy.sh` later reads), takes `VEREX_RPC_URL`/`VEREX_OPERATOR_KEY` from
your sourced shell, prints the operator address for you to eyeball-confirm, and prompts
for the mnemonic — **press Enter alone to keep the version §3 stored**. Creates missing
secrets / adds versions to existing ones (`deploy.sh` reads `:latest`; re-running is
always safe) and round-trip-verifies all three without printing anything sensitive.
Expect: `✓ all three '<target>' secrets are set and verified`. `deploy.sh` only ever
*reads* these — this script is the single writer.

## 4b. Optional: Stripe funding (card payment → jUSD mint)

Off by default. Without these two secrets the `/funding` endpoints answer 503 and
everything else deploys and runs exactly as before, so skip this section entirely
unless you want the onboarding demo live.

**Test keys only.** The API refuses anything but `sk_test_…` by prefix — a live key
would take a real charge for a demo-chain token.

```bash
# Stripe Dashboard → Developers → API keys (TEST mode)
printf '%s' 'sk_test_…' | gcloud secrets create verex-stripe-secret-key-${DB_NAME} \
    --replication-policy=automatic --data-file=-
```

Then register the webhook, because the secret you need comes from doing so:

1. Stripe Dashboard → Developers → Webhooks → **Add endpoint**
2. URL: `https://<verex-api Cloud Run URL>/webhooks/stripe`
3. Event: **`checkout.session.completed`** (that one only)
4. Copy the signing secret it shows (`whsec_…`)

```bash
printf '%s' 'whsec_…' | gcloud secrets create verex-stripe-webhook-secret-${DB_NAME} \
    --replication-policy=automatic --data-file=-
```

Re-run the deploy. It prints `▶ Stripe funding: enabled` and points
`VEREX_WEB_URL` at the deployed web origin so Checkout returns the browser to
the right place — its default is `http://localhost:3000`, which on Cloud Run
would bounce a paying user to their own machine.

**Create both or neither.** The deploy fails if only the key exists: a checkout
whose webhook cannot be verified takes the payment and mints nothing.

**No publishable key is needed.** Verex uses hosted Checkout — the browser goes to
`checkout.stripe.com`, so no Stripe.js runs on our pages.

### Verifying it

Pay with `4242 4242 4242 4242`, any future expiry, any CVC. Then:

- `/funding` shows the **on-chain jUSD** balance and the deposit with its mint tx
- a row stuck on *"mint queued"* means the charge landed but the mint did not —
  `curl -X POST <api>/funding/settle` retries it, and is safe to call
  repeatedly (each deposit is claimed before minting, so it cannot mint twice)

The money is never lost by a failed mint, only delayed: the `Deposit` row is
committed with the Stripe event, and settling is a separate retryable step.

## 5. Optional: local verification before the cloud

To try the app against the real chain from your machine first: fill `packages/api/.env`
with `DATABASE_URL` (local Postgres) and source the chain env file, then run the seed
locally with `VEREX_DEPLOY_TARGET=<target>` and start the API normally — confirm
`GET /wallet/1` returns a balance and one BUY completes in the browser (first trade is
slow: real chained confirmations, ~2–15s each).

**Know what the seed does — it is destructive and one-time per backbone:**
- **DB**: every run first wipes `Trade`, `PricePoint`, `Outcome`, `Market`,
  `ChainConfig`, then recreates the 10 built-in markets — never appends.
- **On-chain**: each market's `questionId` is a deterministic hash of its slug, so
  re-seeding an **already-seeded backbone** reverts with `"condition already prepared"`.
  One real seed per deployed backbone — after that, always `SKIP_SEED=1` (§7).
- Exception: demo-wallet jUSD balances are **topped up**, not reset.

## 6. Sanity-check the deploy config

Open the deploy config (table above) and confirm the environment's service/DB names,
`VEREX_CHAIN_ID`, and — load-bearing — `DEPLOY_TARGET=<target>`: `deploy.sh` refuses a
chain deploy without it, and passes it to the seed as `VEREX_DEPLOY_TARGET` so the seed
reads the right manifest entry, after preflighting that the chain id matches and all
three addresses hold contract code on the RPC.

## 7. Run the deploy

Confirm the operator still holds gas for the ~32 seed transactions (>~0.05 ETH is
comfortable):

```bash
cast balance $(cast wallet address $VEREX_OPERATOR_KEY) --rpc-url $VEREX_RPC_URL
```

Then run the environment's deploy command (table above). First run, in order: enables
APIs → creates the Cloud SQL instance + DB + `DATABASE_URL` secret → migrates → seeds
(**one-time, ~32 on-chain txs, several minutes**) → builds the API and web images
(repo-root workspace builds) → deploys the API service, then the web service wired to it.
Nothing is deployed until both images are built.

There is **no separate seed command by design**: the seed
(`packages/api/prisma/seed.ts`) runs *inside* `deploy.sh` — it tunnels to the new DB
via the Cloud SQL Auth Proxy, migrates, then executes the seed with
`VEREX_DEPLOY_TARGET` and the chain secrets threaded in. Do **not** set `SKIP_SEED` on
a first run; on every **later** run of an already-seeded environment, `SKIP_SEED=1` is
**mandatory** (§5).

## 8. Verify on the raw `*.run.app` URLs

The script prints both URLs at the end:

```bash
curl <api-url>/health
```

Then open the web URL and complete one BUY with a demo wallet (first trade is slower
than local — chained real confirmations).

**Telling the two environments apart:** both run the identical `seed.ts`, so they show
the same 10 markets with similar volumes/prices — the data is **twin, not shared**.
Isolation is per-environment all the way down (own Cloud SQL instance, own database,
own secrets, own backbone, own operator key). To verify from GCP at any time:

```bash
gcloud sql instances list --project verex-499205
gcloud run services describe <api service> --region asia-northeast3 \
  --format="value(spec.template.spec.containers[0].env)"
```

The service's `DATABASE_URL` secret name and its attached Cloud SQL instance must both
carry the environment's suffix (`-verex` / `-verex_prod`, `verex-db` / `verex-db-prod`)
— if they ever don't, stop and investigate before deploying anything.

## 9. Domain — prod only, via Firebase Hosting

The staging environment stays on `*.run.app`. For prod, ignore `deploy.sh`'s closing
`setup-dns.sh` hint — Cloud Run domain mapping is unsupported in `asia-northeast3`
(see the header of `scripts/setup-domain-firebase.sh`). Use the Firebase route,
overriding its default service (which is the **staging** service, `verex-web`):

```bash
SERVICE=verex-web-prod ./scripts/setup-domain-firebase.sh verex.jaylabs.xyz
```

Then update `firebase.json`'s rewrite `serviceId` to `verex-web-prod` and commit — the
REST release is what takes effect, but the checked-in file should mirror it.

## 10. Day-2

- Redeploy: the environment's deploy command with `SKIP_SEED=1` (mandatory after the
  first successful seed — §5).
- New markets / backbone changes: that's a **new backbone** — repeat from §2 with a
  fresh `save-deployment`, and treat the next deploy as a first run (real seed, no
  `SKIP_SEED`).
- Staging idle? `./scripts/staging-down.sh` stops the DB and scales the API to zero
  (~$40-65/mo → ~$1-2/mo; storage/images/secrets kept). `./scripts/staging-up.sh`
  reverses it (~2 min). Never half-down it — a throttled API with a live DB drains
  the MM books (2026-07-29 prod incident).

## 11. Devnet (313370) redeploy

Production (`verex-api-prod`, `verex.jaylabs.xyz`) runs on the Jayverse devnet, chain
`313370` (RPC `https://devnet.jaylabs.xyz/rpc`), a resettable fork of Sepolia. A reset wipes
every contract Verex deployed there. Sepolia's own contracts survive it: Safe 1.3.0, the 7702
DeleGator and DelegationManager, EntryPoint v0.7. The Jayverse jUSD `0x3090…19a6` is **not** one
of them: Jayverse deployed it on the devnet itself (`token` group in jayverse-devnet's
`deployments/devnet.json`), and public Sepolia has no code there (checked 2026-12-18). If a reset
takes it, the script's collateral guard stops at step 0.
`scripts/devnet-redeploy.sh` puts Verex back (spec `docs/tasks/details/dec-02-smart-wallets-spec.md`
§9, P3-DEPLOY): a new ConditionalTokens + exchange A on the Jayverse jUSD, then exchange B,
SafeApprovals and the VerexSafeFactory F, all deployed and administered by the **prod operator**
`0x6346…04b5` (§9 D2; the critical rule at the top of this runbook).

> **The real run needs jay's go.** §11.1–§11.3 are read-only or local. From §11.4 on, the
> commands send real devnet transactions with the prod operator key, and §11.6 wipes and reseeds
> production's database.

### 11.1 When: detect a reset

```bash
for k in jusd ctf exchange exchange1271 safeFactory; do
  a=$(jq -r ".devnet.$k // empty" packages/contracts/deployments.json)
  [ -n "$a" ] && echo "$k $a $(cast codesize "$a" --rpc-url https://devnet.jaylabs.xyz/rpc)"
done
```

`0` at `exchange` means the devnet was reset: redeploy. (`jusd` keeps its code when the entry
already names the Jayverse jUSD.) The script checks the same thing and refuses to deploy over a
recorded exchange that still has code, unless `--force`.

### 11.2 Before you start

- `foundry`, `jq`, `node`, `gcloud`, and `pnpm install` at the repo root (the script derives the
  operator's address with viem, so the key never goes on a command line).
- `./scripts/devnet-redeploy.sh --self-test`: offline checks of the operator guard.
- The operator key is shared with `verex-api-prod`. With no contract code there is nothing for it
  to send, but if the operator has a pending transaction the script refuses. If in doubt, park
  production first (`./scripts/prod-down.sh`) and bring it back with `./scripts/prod-up.sh` before
  §11.6, because `deploy.sh`'s migrate needs the database running.

### 11.3 Rehearse on a plain local anvil (nothing reaches 313370)

**Never fork the devnet for this.** `anvil --fork-url https://devnet.jaylabs.xyz/rpc` sends the
devnet's own node a burst of state reads (balances, code, storage) for everything the rehearsal
touches, and twice its node froze right after one (2026-12-16 and 2026-12-18; both restarted with
jayverse-devnet's `scripts/safe-restart.sh`). Rehearse on a plain anvil with chain id 313370 instead, and copy in
the only three contracts the script needs: the Jayverse jUSD (it exists only on the devnet), and
the Safe 1.3.0 L2 singleton and fallback handler. That's three `eth_getCode` reads from the
devnet and nothing else.

Use a throwaway key, never the prod key: a transaction signed for chain 313370 on the local
chain is just as valid on the real devnet.

```bash
anvil --port 8546 --chain-id 313370 --silent &   # plain chain, no fork; note its pid
L=http://127.0.0.1:8546
for a in 0x3090fb4F937B7E45A721Fe030db37df2b6C619A6 \
         0x3E5c63644E683549055b9Be8653de26E0B4CD36E \
         0xf48f2B2d2a534e402487b3ee7C18c33Aec0Fe5e4; do   # jUSD, Safe L2 1.3.0, fallback handler
  cast rpc anvil_setCode "$a" "$(cast code "$a" --rpc-url https://devnet.jaylabs.xyz/rpc)" --rpc-url $L
done
cast wallet new                                   # throwaway address + key
cast rpc anvil_setBalance <throwaway address> 0x56BC75E2D63100000 --rpc-url $L   # 100 ETH
VEREX_OPERATOR_KEY=<throwaway key> ./scripts/devnet-redeploy.sh --rpc $L --no-record --dry-run
VEREX_OPERATOR_KEY=<throwaway key> ./scripts/devnet-redeploy.sh --rpc $L --no-record
kill <anvil pid>
```

On a loopback RPC the operator may be any key except the staging operator `0xABDB…6d8B`, which is
refused everywhere (§9 D2). `--no-record` leaves `deployments.json` alone. A good run ends with
every step-5 check ✓ and the address summary (2026-12-18 rehearsal: 4 s). Two things look odd
and are expected: the guard warns that `DELEGATOR_7702`, `DELEGATION_MANAGER` and
`MULTISEND_CALL_ONLY_130` have no code (the API needs them at runtime, this deploy doesn't), and
jUSD's symbol prints empty (only its code was copied, not its storage).

### 11.4 The redeploy (jay's go)

Fund the operator if it holds under 0.2 ETH (`MIN_OPERATOR_ETH`). The devnet faucet gives
10 ETH per address per day:

```bash
curl -X POST https://devnet.jaylabs.xyz/faucet -H 'content-type: application/json' \
  -d '{"address":"0x6346dCD73421e7D6CA9A47e3e8abA07c6f0704b5"}'
```

Then a dry run (guards plus forge's simulation of DeployCTF) and the real run. The key goes from
Secret Manager straight into that one command's environment:

```bash
VEREX_OPERATOR_KEY="$(gcloud secrets versions access latest --secret=verex-operator-key-verex_prod --project verex-499205)" \
  ./scripts/devnet-redeploy.sh --rpc https://devnet.jaylabs.xyz/rpc --dry-run
VEREX_OPERATOR_KEY="$(gcloud secrets versions access latest --secret=verex-operator-key-verex_prod --project verex-499205)" \
  ./scripts/devnet-redeploy.sh --rpc https://devnet.jaylabs.xyz/rpc
```

On a remote RPC it refuses any operator but `EXPECTED_OPERATOR` (default the prod operator), and
the staging operator always. It records both halves in `packages/contracts/deployments.json` under
`devnet` (`save-deployment devnet`, then `save-deployment devnet --smart-wallets`, which adds
`exchange1271`, `safeApprovals` and `safeFactory`), reads every address and wire back from the
chain, and prints the summary. **Review the diff and commit `deployments.json`.**

If step 3 fails after step 1 succeeded, run the script again: it starts over with a new backbone,
which costs nothing on the devnet.

### 11.5 The relayer key

The relayer (gasless setup, redeem, Safe transactions) signs with its own fresh key; the API
refuses the operator's (spec T17). Create it straight into Secret Manager, so it is never shown,
then fund it from the faucet:

```bash
cast wallet new --json | jq -j '.[0].private_key' \
  | gcloud secrets create verex-relayer-key-verex_prod --replication-policy=automatic --data-file=- --project verex-499205
RELAYER=$(cast wallet address "$(gcloud secrets versions access latest --secret=verex-relayer-key-verex_prod --project verex-499205)")
curl -X POST https://devnet.jaylabs.xyz/faucet -H 'content-type: application/json' -d "{\"address\":\"$RELAYER\"}"
```

### 11.6 Reseed production and deploy

Confirm `scripts/deploy.env.prod` has `VEREX_CHAIN_ID=313370` and `DEPLOY_TARGET=devnet` (§6;
production has run on the devnet since 2026-09-15). A new backbone means a first run (§10): a
real seed, **no `SKIP_SEED`**.

```bash
./scripts/deploy-prod.sh        # deploy.sh with scripts/deploy.env.prod
```

The seed reads the committed `devnet` entry and checks code at every address in it, wipes the
market tables and `ChainConfig`, recreates the markets on the new CTF (each registered on exchange
A and on B), and writes `ChainConfig`: `jusdAddr`/`ctfAddr`/`exchangeAddr`, plus `exchange1271Addr`,
`safeFactoryAddr` and `safeApprovalsAddr`. `activeExchange` stays `legacy` and `paymasterAddr`
stays null: no 4337 on the devnet (§9 D10). The demo wallets each hold about 0.01 ETH of devnet gas
for their approvals; faucet them if a seed approval runs out.

Then the relayer settings. `deploy.sh` sets them on every run, so nothing is set by hand:

- when `verex-relayer-key-<db>` exists (§11.5), it grants the run service account access and
  passes it as `VEREX_RELAYER_KEY`;
- on chain 313370 it adds `VEREX_RELAYER_ON_DEVNET=1`, without which the relayer refuses any
  non-loopback node;
- `VEREX_WEB_ORIGINS`, the CORS allowlist on `/relayer/*` and `/aa/*` (§9 D4), becomes
  `https://$DOMAIN` plus the web service's `run.app` URL. A first deploy with no `DOMAIN` adds the
  web URL once the web service exists.

Check after the deploy:

```bash
gcloud run services describe verex-api-prod --region asia-northeast3 --project verex-499205 \
  --format='value(spec.template.spec.containers[0].env)' | tr ';' '\n' | grep -E 'RELAYER|WEB_ORIGINS'
```

### 11.7 Verify

- `curl <api-url>/config`: chain `313370`, the new addresses, and `preflight.ok: true`.
- Done when (spec §9): a fresh Verex wallet with 0 ETH sets up, trades and redeems on the devnet.
- Later deploys of the same backbone: `SKIP_SEED=1 ./scripts/deploy-prod.sh`.
