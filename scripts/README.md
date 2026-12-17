# scripts/ — what every command means (learning guide)

This folder has the scripts below. This guide explains **each section** so the Docker, Postgres, and
GCP (Cloud SQL / Cloud Run / Secret Manager) commands aren't a black box.

| Script | What it does | Where it runs |
|--------|--------------|---------------|
| [`dev-local.sh`](dev-local.sh) | local dev DB (Docker Postgres) + schema + seed | your machine |
| [`deploy.sh`](deploy.sh) | deploy two services + managed DB to GCP (**DRAFT**) | Google Cloud |
| [`fork-guard.sh`](fork-guard.sh) | refuse unless the RPC is the local anvil Sepolia fork | your machine |
| [`fund-local.sh`](fund-local.sh) | give the smart-wallet keys 100 ETH on the fork (`pnpm fund:local`) | your machine |
| [`fund-uma-voters.sh`](fund-uma-voters.sh) | give the ten UMA voters (#11–20) 10,000 test UMA and gas on the fork (`pnpm fund:voters`) | your machine |
| [`aa-local.sh`](aa-local.sh) | run the ERC-4337 bundler (Alto) on :4337 (`pnpm aa:bundler`) | your machine |
| [`aa-libs.sh`](aa-libs.sh) | fetch the `aa` foundry profile's Solidity libs into `packages/contracts/lib-aa` (`pnpm aa:libs`) | your machine |

## Concepts in 30 seconds
- **Docker** — runs software inside an isolated "container," so you don't install it on your Mac directly. We use it for a throwaway local Postgres.
- **Postgres** — the SQL database that stores markets & outcomes.
- **Cloud SQL** — Google's **managed Postgres** (the cloud version of your local Docker Postgres).
- **Cloud Run** — Google service that runs your app in containers, auto-scaling. Gives each service a `*.run.app` URL.
- **Secret Manager** — Google's vault for secrets (e.g. `DATABASE_URL`).

---

## `dev-local.sh` — line by line

### 1. Start Postgres in Docker
```bash
docker run -d --name verex-pg -e POSTGRES_PASSWORD=dev -e POSTGRES_DB=verex -p 5432:5432 postgres:16
```
| Part | Meaning |
|------|---------|
| `docker run` | start a new container |
| `-d` | **detached** — run in the background |
| `--name verex-pg` | give it a name so you can refer to it later (`docker stop verex-pg`) |
| `-e POSTGRES_PASSWORD=dev` | set an env var **inside** the container — Postgres uses it as the DB password |
| `-e POSTGRES_DB=verex` | create a database named `verex` on first start |
| `-p 5432:5432` | map container port 5432 → your Mac's port 5432, so you can connect at `localhost:5432` |
| `postgres:16` | the **image** to run — official Postgres v16 (downloaded once) |

Helper commands in the script:
- `docker ps -aq -f "name=^verex-pg$"` — list the container's id **if it already exists** (so we don't create it twice → idempotent).
- `docker start verex-pg` — start an existing, stopped container.
- `docker exec verex-pg pg_isready -U postgres` — ask Postgres "are you ready for connections?"; we loop until yes (the DB takes a second to boot).
- `docker stop verex-pg` / `docker rm -f verex-pg` — stop / delete the container.

### 2. The connection string (`DATABASE_URL`)
```
postgresql://postgres:dev@localhost:5432/verex
            └─user──┘ └pwd┘ └──host───┘ port └db┘
```
This is what Prisma (the API) uses to connect. Locally the host is `localhost:5432` (the port we mapped). **In the cloud it's different** — see deploy.sh.

### 3. Prisma (set up the tables + data)
- `prisma db push` — create the tables directly from `schema.prisma` (no migration files; fast for dev).
- `seed` — runs `prisma/seed.ts` to insert the 10 sample markets.

### 4. Write local env files
```bash
[ -f packages/api/.env ] || echo "DATABASE_URL=..." > packages/api/.env
```
`[ -f file ] || cmd` = "if the file does **not** exist, run cmd." So it only writes the env file
when missing (won't overwrite yours). Both files are git-ignored.

---

## `deploy.sh` — line by line (GCP)

### 1. Project + enable APIs
```bash
gcloud config set project "$PROJECT_ID"
gcloud services enable run.googleapis.com cloudbuild.googleapis.com ... sqladmin.googleapis.com
```
- `config set project` — choose **which GCP project** all following commands act on.
- `services enable` — turn on the APIs we use. **GCP APIs are off by default**; you enable the ones you need (Cloud Run, Cloud Build, Artifact Registry, Secret Manager, Cloud SQL Admin).

### 2. Cloud SQL (managed Postgres)
```bash
gcloud sql instances create verex-db --database-version=POSTGRES_16 --tier=db-f1-micro --region=...
gcloud sql databases create verex --instance=verex-db
gcloud sql users create verex --instance=verex-db --password=...
```
- `instances create` — create the **Postgres server** (`--tier=db-f1-micro` = smallest/cheapest).
- `databases create` — create the `verex` database inside that server.
- `users create` / `set-password` — the DB user + its password.
- `connectionName` (`project:region:instance`) — Cloud SQL's unique address.
- **Unix socket** — Cloud Run reaches Cloud SQL **not** via `localhost:5432`, but through a special socket path `/cloudsql/<connectionName>`. That's why the cloud URL ends with `?host=/cloudsql/...` instead of a normal host:port.

### 3. Secret Manager (store `DATABASE_URL`)
```bash
printf '%s' "$DATABASE_URL" | gcloud secrets create verex-database-url --data-file=-
gcloud secrets add-iam-policy-binding verex-database-url --member="serviceAccount:$RUN_SA" --role=roles/secretmanager.secretAccessor
```
- `secrets create` / `versions add` — store the secret (each update is a new **version**).
- `--data-file=-` — read the secret value from **stdin** (the `| pipe`), so the password is **never typed on the command line or printed** — it goes straight into the vault.
- `add-iam-policy-binding ... secretAccessor` — give the Cloud Run **service account** permission to *read* that secret. (A service account = a non-human "robot" identity the running app uses.)

### 4. Deploy to Cloud Run
```bash
gcloud run deploy verex-api --source packages/api --region=... \
  --add-cloudsql-instances "$CONN_NAME" \
  --set-secrets "DATABASE_URL=verex-database-url:latest" \
  --allow-unauthenticated
```
- `run deploy --source packages/api` — **build** a container from that folder (via Cloud Build) and deploy it.
- `--add-cloudsql-instances` — attach the Cloud SQL instance so the app can reach it via the unix socket.
- `--set-secrets DATABASE_URL=verex-database-url:latest` — inject the secret from Secret Manager as the `DATABASE_URL` env var (`:latest` = newest version).
- `--set-env-vars NEXT_PUBLIC_API_URL=...` — a **non-secret** env var (plain value).
- `--allow-unauthenticated` — make the service **public** (anyone can open the URL). Without it, the URL would require Google auth.
- `status.url` — the auto `*.run.app` URL of the deployed service (your "staging" before the real domain).

### 5. Domain mapping (go live)
```bash
gcloud beta run domain-mappings create --service verex-web --domain verex.jaylabs.xyz --region=...
```
Points `verex.jaylabs.xyz` at the web service. GCP then prints a **DNS record** you add at your
domain registrar to prove ownership.

### Who authenticates the deploy?
**`gcloud` itself** — your `gcloud auth login` on your machine. The app's `AUTH_GOOGLE_*` /
`DATABASE_URL` are **cargo** carried *to* the app, not what authenticates the deploy.

---

## Safety
- `scripts/deploy.env` (your `PROJECT_ID`, and any `DB_PASSWORD`) is **git-ignored** — never committed.
- `deploy.sh` is a **DRAFT** — it creates **billable** resources (Cloud SQL, Cloud Run). Review and run it carefully (ideally to the `*.run.app` URL first; map the real domain last).

---

## Smart wallets on the fork

Four scripts for the smart-wallets build (spec:
[`docs/tasks/details/dec-02-smart-wallets-spec.md`](../docs/tasks/details/dec-02-smart-wallets-spec.md)).
`fork-guard.sh`, `fund-local.sh` and `aa-local.sh` only ever talk to the **local anvil fork of
Sepolia** (`http://127.0.0.1:8545`, chain id 11155111). Override the RPC with `FORK_RPC_URL`; the
guard still has to pass. `aa-libs.sh` never touches the fork: it only clones pinned Solidity
libraries from GitHub.

### Why a fork guard (`fork-guard.sh`)
The fork has the **same chain id as real Sepolia**, and the exchange, DelegationManager, EntryPoint
and Safe contracts also exist there. So "the chain id is right" or "the exchange has code" proves
nothing — a signed transaction could be replayed on real Sepolia. Every script that sends anything
runs the guard first, and it refuses unless **all three** hold:

| Check | Meaning |
|-------|---------|
| the URL is a bare loopback origin | `127.0.0.1`, `localhost` or `[::1]`, an optional port and `/` — nothing else (rule below) |
| `eth_chainId == 0xaa36a7` | it is the Sepolia fork, not a plain 31337 anvil |
| `web3_clientVersion` starts with `anvil/` | it is anvil, not a real Sepolia node |

The URL rule is one regex over the **whole** URL string, checked before any request is made:

```
^https?://(127\.0\.0\.1|localhost|\[::1\])(:[0-9]+)?/?$
```

So no userinfo, path, query or fragment. That matters because the host is not always what it looks
like. Some refused URLs:

| URL | Why it is refused |
|-----|-------------------|
| `http://evil.com#@127.0.0.1:8545` | the host is `evil.com`; `#@127.0.0.1:8545` is only a fragment, and curl, cast and Alto connect to evil.com |
| `http://evil.com?x=@127.0.0.1:8545` | the same trick with a query |
| `http://127.0.0.1@evil.example.com:8545` | `127.0.0.1@` is userinfo; the host is `evil.example.com` |
| `http://127.0.0.1.evil.example:8545` | a public name that merely starts with `127.0.0.1` |
| `https://ethereum-sepolia-rpc.publicnode.com` | a remote node |
| `http://127.0.0.2:8545`, `http://127.0.0.1:8545/rpc` | strict on purpose: only the three hosts, and no path |

A refused URL is not echoed, because a remote RPC URL often carries an API key. Anything that
reimplements the guard (say, a TypeScript script that cannot import `src/`) must match the same regex
against the raw URL string, not cut the host out with string surgery.

```bash
scripts/fork-guard.sh                                # exit 0 = ok, 1 = refused
scripts/fork-guard.sh --self-test                    # the URL rule against ~40 good and bad URLs, offline
source scripts/fork-guard.sh; fork_guard "$RPC" || exit 1   # from another script
```

### The keys (repo-root `.env`, appended 2026-12-02)
All are **fresh throwaway keys** made with viem `generatePrivateKey` — never an anvil default key,
never the operator. The API reads the root `.env` first (`packages/api/src/env.ts`).

| Name | Used by | Gets ETH? |
|------|---------|-----------|
| `VEREX_DEPLOYER_KEY` | the smart-wallets deploy (exchange B, SafeApprovals, Safe factory, paymaster) | yes |
| `VEREX_RELAYER_KEY` | the API's relayer lane (gasless setup, redeem, Safe txs) | yes |
| `VEREX_PAYMASTER_SIGNER_KEY` | the API signs paymaster data (off-chain only) | no |
| `ALTO_EXECUTOR_PRIVATE_KEYS` | Alto's executor(s), comma-separated | yes, each |
| `ALTO_UTILITY_PRIVATE_KEY` | Alto's utility key (deploys its simulation contracts) | yes |

Settings added with them: `VEREX_RELAYER_RATE_PER_MIN=6`,
`VEREX_RELAYER_DAILY_GAS_WEI=1000000000000000000` (1 ETH per rolling 24 h), `VEREX_AA_MODE=bundler`
(or `self-relay`), `VEREX_BUNDLER_URL=http://127.0.0.1:4337`. Optional:
`VEREX_RELAYER_ONBOARD_PER_HOUR` (default 20), the new accounts (7702 first setups, Safe creates,
4337 deploy ops) the relayer and paymaster start per rolling hour for all owners together. The
daily budget is split per kind, 40% 7702, 40% Safe, 20% 4337 (`relayer/policy.ts` `KIND_BUDGET_PCT`).

`VEREX_OPERATOR_KEY` is the **real Sepolia staging operator key**: none of these scripts reads it.

On a new machine, from the repo root. The first command adds any missing key (freshly generated)
and any missing setting (the defaults above) to the root `.env`. It prints names only, never a
value, and keeps whatever is already there:
```bash
(cd packages/api && node -e '
const fs=require("fs"),{generatePrivateKey}=require("viem/accounts"),p="../../.env";
const t=fs.existsSync(p)?fs.readFileSync(p,"utf8"):"";
const has=n=>new RegExp("^[ \\t]*(export[ \\t]+)?"+n+"=","m").test(t);
const keys=["VEREX_DEPLOYER_KEY","VEREX_RELAYER_KEY","VEREX_PAYMASTER_SIGNER_KEY","ALTO_EXECUTOR_PRIVATE_KEYS","ALTO_UTILITY_PRIVATE_KEY"];
const defs={VEREX_RELAYER_RATE_PER_MIN:"6",VEREX_RELAYER_DAILY_GAS_WEI:"1000000000000000000",VEREX_AA_MODE:"bundler",VEREX_BUNDLER_URL:"http://127.0.0.1:4337"};
const add=[...keys.filter(n=>!has(n)).map(n=>n+"="+generatePrivateKey()),
  ...Object.keys(defs).filter(n=>!has(n)).map(n=>n+"="+defs[n])];
if(add.length)fs.appendFileSync(p,(t&&!t.endsWith("\n")?"\n":"")+add.join("\n")+"\n",{mode:0o600});
console.log("added:",add.map(l=>l.split("=")[0]).join(" ")||"(none)")')
pnpm aa:libs      # Solidity libs for the `aa` foundry profile (gitignored), see aa-libs.sh below
pnpm fund:local   # 100 ETH each for the deployer, relayer and Alto keys (anvil :8545 must be up)
```

### `fund-local.sh` — `pnpm fund:local [0xExtra …]`
1. Runs the fork guard.
2. Reads **only** the four funded key names above (environment first, then the root `.env`) and
   derives their addresses with viem; the keys go to node through its environment, never argv.
3. Refuses the **whole run**, before funding anything, if any address is on the forbidden list:
   anvil #0–#9 (#0 and #6–#9 carry foreign 7702 delegates; #1–#5 are demo wallets), the operator
   `0xABDB…6d8B` (demo wallet #0), and the existing Hybrid accounts `0x6471…2C0f` and `0x4663…8c1b`.
   If the API on :4000 answers, its `/wallet/0..5` addresses are added to the list too.
4. `cast rpc anvil_setBalance <addr> 0x56BC75E2D63100000` (100 ETH) on each — a cheat call, so
   nothing is signed. Extra `0x…` arguments (say, a fresh e2e test key) are checked and funded too.
5. Prints labels, addresses and balances only. Safe to re-run: it just resets each to 100 ETH.

### `aa-local.sh` — `pnpm aa:bundler`
Runs **Alto 0.0.21** (`npx -y @pimlico/alto@0.0.21`) in the foreground on **:4337** against the
fork, serving EntryPoint v0.7 `0x0000000071727De22E5E9d8BAf0edAc6f37da032` with `--safe-mode false`.
Ctrl-C stops it.

> ⚠ **Alto 0.0.21 binds 0.0.0.0.** It is hard-coded (`esm/rpc/server.js:108`), and Alto has no
> host option. While it runs, :4337, debug endpoints included, is reachable from the LAN and
> Tailscale. Run it **only** during smart-wallets WP14, and stop it afterwards. Its
> banner says `listening on 0.0.0.0:4337 (reach it at http://127.0.0.1:4337)`.

Before starting it, the script:
- runs the fork guard;
- checks with `eth_getCode` that EntryPoint v0.7, SimpleFactory, the HybridDeleGator impl, the
  DelegationManager and EIP7702StatelessDeleGator `0x63c0…` all have code;
- refuses if :4337 is already in use. It **never** uses :3000, Alto's default, because that is the web;
- refuses if an Alto key has no ETH (run `pnpm fund:local` first).

How the two keys reach Alto. They are never in any process's argv, so `ps` never shows them:

| Part | Meaning |
|------|---------|
| `umask 077`, `mktemp -d`, then `alto.env` | the two `ALTO_*` keys go into a 0600 file in a fresh 0700 temp dir. The `printf` builtin writes it, and a builtin has no argv |
| `env -i PATH=… HOME=… DOTENV_CONFIG_PATH=/dev/null bash -c …` | a clean shell with an **empty** environment plus just these, so no operator, relayer or deployer key reaches Alto |
| child: `set -a; . alto.env; rm alto.env; rmdir <dir>; cd /; exec npx …` | the child loads the keys into its environment, deletes the file and the temp dir, then becomes Alto. Nothing is left on disk, even if Alto is killed |
| keys via `ALTO_*` env, not flags | Alto reads every flag from `ALTO_<FLAG>` (yargs `.env("ALTO")`) |
| `DOTENV_CONFIG_PATH=/dev/null`, working dir `/` | Alto calls `dotenv.config()` at start, and npx reads `.npmrc` and package.json from its working dir. Neither sees the repo's files (the root `.env` holds the operator key) |
| `--port 4337` | the conventional bundler port; the web reaches it only through the API's `/aa/bundler` |
| `--enable-cors --enable-debug-endpoints --log-level info` | browser-friendly, `debug_bundler_*` methods for tests, readable logs |

Dry run: `ALTO_DRY_RUN=1 pnpm aa:bundler` runs every check and the key handoff. The clean child then
prints the command it would exec and its environment **names** (never values), and exits without
starting Alto.

Check it once it is up:
```bash
curl -s -XPOST -H 'content-type: application/json' localhost:4337 \
  -d '{"jsonrpc":"2.0","id":1,"method":"eth_supportedEntryPoints","params":[]}'
```

### `aa-libs.sh` — `pnpm aa:libs`
Fetches the Solidity libraries of the isolated `aa` foundry profile (the paymaster) into
`packages/contracts/lib-aa/`, which is gitignored:

| Folder | Library | Pinned to |
|--------|---------|-----------|
| `lib-aa/account-abstraction` | eth-infinitism account-abstraction | v0.7.0, commit `7af70c89…` |
| `lib-aa/oz-v5` | OpenZeppelin contracts | v5.0.2, commit `dbb6104c…` |

Each one is a shallow clone of the pinned tag, checked against the pinned commit, with `.git`
removed. They are plain folders, not submodules, and the default foundry profile never sees them.
**Run it on every fresh checkout before any `FOUNDRY_PROFILE=aa` build, test or script**, or those
fail on missing imports. It is safe to re-run: pinned folders are skipped. To re-fetch both, run
`bash scripts/aa-libs.sh --force`.
