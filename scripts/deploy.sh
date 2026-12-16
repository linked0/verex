#!/usr/bin/env bash
# verex → GCP Cloud Run deploy. Two services (verex-api + verex-web) + Cloud SQL Postgres.
#
# ⚠️ Reviewed, not yet run end-to-end. Creates BILLABLE resources (Cloud SQL, Cloud Run).
#    Set a GCP budget cap first. Best run WITH jay, and test the *.run.app URL before the domain.
#
# Prereqs:
#   1) gcloud auth login   AND   gcloud auth application-default login   (the proxy uses ADC)
#   2) scripts/deploy.env filled (PROJECT_ID, REGION)
#   3) Docker not needed locally — Cloud Build builds the Dockerfiles in each package.
set -euo pipefail
cd "$(dirname "$0")/.."

# Env file is selectable so one script serves both environments (Task 5 isolation):
#   staging (default):  ./scripts/deploy.sh                          → scripts/deploy.env
#   production:         DEPLOY_ENV=scripts/deploy.env.prod ./scripts/deploy.sh
ENV_FILE=${DEPLOY_ENV:-scripts/deploy.env}
[ -f "$ENV_FILE" ] || { echo "❌ $ENV_FILE missing — copy scripts/deploy.env.example"; exit 1; }
source "$ENV_FILE" # PROJECT_ID / REGION / SERVICE_WEB / SERVICE_API
: "${PROJECT_ID:?set PROJECT_ID in scripts/deploy.env}"
REGION=${REGION:-asia-northeast3}
SERVICE_WEB=${SERVICE_WEB:-verex-web}
SERVICE_API=${SERVICE_API:-verex-api}
DB_INSTANCE=${DB_INSTANCE:-verex-db}
DB_NAME=${DB_NAME:-verex}
DB_USER=${DB_USER:-verex}
DOMAIN=${DOMAIN:-}                       # e.g. staging.verex.jaylabs.xyz (setup-dns.sh hint)
SKIP_SEED=${SKIP_SEED:-}                 # set to skip seed.ts entirely (schema migration
                                          # still runs) — for a backbone that's already
                                          # been prepared/seeded elsewhere (re-running
                                          # seed.ts's on-chain calls against an
                                          # already-prepared backbone reverts, it isn't
                                          # idempotent); populate the DB by other means
                                          # first (e.g. a dump/restore from another seeded
                                          # DB) before deploying with this set
VEREX_CHAIN_ID=${VEREX_CHAIN_ID:-}       # unset = today's DB-only/trading-disabled deploy;
                                          # 11155111 = Ethereum Sepolia, 84532 = Base
                                          # Sepolia — requires the 3 secrets below
DEPLOY_TARGET=${DEPLOY_TARGET:-}         # staging|prod|devnet — which committed backbone entry in
                                          # packages/contracts/deployments.json seed.ts
                                          # uses; required whenever VEREX_CHAIN_ID is set
TELEGRAM_CHAT_ID=${TELEGRAM_CHAT_ID:-}   # unset = Telegram trade/faucet/resolve notifications
                                          # simply off; when set, requires the bot-token
                                          # secret below to already exist
SECRET_NAME="verex-database-url-${DB_NAME}" # per-DB secret so staging/prod don't collide
AR_REPO=${AR_REPO:-verex}
API_IMAGE="${REGION}-docker.pkg.dev/${PROJECT_ID}/${AR_REPO}/api:${DB_NAME}"
WEB_IMAGE="${REGION}-docker.pkg.dev/${PROJECT_ID}/${AR_REPO}/web:${DB_NAME}"

echo "▶ Project / APIs ($PROJECT_ID)"
gcloud config set project "$PROJECT_ID" >/dev/null
gcloud services enable run.googleapis.com cloudbuild.googleapis.com \
  artifactregistry.googleapis.com secretmanager.googleapis.com sqladmin.googleapis.com

PROJECT_NUMBER=$(gcloud projects describe "$PROJECT_ID" --format='value(projectNumber)')
RUN_SA="${PROJECT_NUMBER}-compute@developer.gserviceaccount.com"

# --- Cloud SQL (Postgres), smallest tier ---
echo "▶ Cloud SQL ($DB_INSTANCE)"
if ! gcloud sql instances describe "$DB_INSTANCE" >/dev/null 2>&1; then
  gcloud sql instances create "$DB_INSTANCE" \
    --database-version=POSTGRES_16 --edition=ENTERPRISE --tier=db-f1-micro --region="$REGION"
fi
gcloud sql databases create "$DB_NAME" --instance="$DB_INSTANCE" 2>/dev/null || true
CONN_NAME=$(gcloud sql instances describe "$DB_INSTANCE" --format='value(connectionName)')

# --- DB password + DATABASE_URL secret (AUTO-GENERATED; reused on re-runs, never printed) ---
echo "▶ Secret Manager ($SECRET_NAME)"
if gcloud secrets describe "$SECRET_NAME" >/dev/null 2>&1; then
  echo "  - reusing existing DATABASE_URL secret"
  DATABASE_URL=$(gcloud secrets versions access latest --secret="$SECRET_NAME")
else
  DB_PASSWORD=$(openssl rand -base64 24 | tr -d '/+=' | cut -c1-24)
  gcloud sql users create "$DB_USER" --instance="$DB_INSTANCE" --password="$DB_PASSWORD" 2>/dev/null \
    || gcloud sql users set-password "$DB_USER" --instance="$DB_INSTANCE" --password="$DB_PASSWORD"
  # Cloud Run reaches Cloud SQL via a unix socket: /cloudsql/<connectionName>
  DATABASE_URL="postgresql://${DB_USER}:${DB_PASSWORD}@localhost/${DB_NAME}?host=/cloudsql/${CONN_NAME}"
  printf '%s' "$DATABASE_URL" | gcloud secrets create "$SECRET_NAME" --replication-policy=automatic --data-file=-
fi
gcloud secrets add-iam-policy-binding "$SECRET_NAME" \
  --member="serviceAccount:$RUN_SA" --role=roles/secretmanager.secretAccessor >/dev/null

# --- Chain secrets (only when VEREX_CHAIN_ID is set — leaves DB-only deploys untouched) ---
# These three must already exist in Secret Manager before running this script — see
# docs/runbooks/deploy.md for exact creation commands (RPC URL and operator
# key are yours to provide; the demo mnemonic must be a FRESH one you generate, never
# anvil's public default). This script only reads them, it never creates or prints them.
SEED_CHAIN_ENV=()
API_CHAIN_SECRETS=""
if [ -n "$VEREX_CHAIN_ID" ]; then
  case "$DEPLOY_TARGET" in
    staging|prod|devnet) ;;
    test) echo "❌ DEPLOY_TARGET 'test' was renamed to 'staging' (2026-07-28) — update $ENV_FILE"; exit 1;;
    *) echo "❌ DEPLOY_TARGET must be 'staging', 'prod' or 'devnet' in $ENV_FILE (picks the deployments.json backbone)"; exit 1;;
  esac
  echo "▶ Chain secrets (chain id $VEREX_CHAIN_ID)"
  RPC_SECRET="verex-rpc-url-${DB_NAME}"
  OPERATOR_SECRET="verex-operator-key-${DB_NAME}"
  MNEMONIC_SECRET="verex-demo-mnemonic-${DB_NAME}"
  for s in "$RPC_SECRET" "$OPERATOR_SECRET" "$MNEMONIC_SECRET"; do
    gcloud secrets describe "$s" >/dev/null 2>&1 \
      || { echo "❌ $s missing — see docs/runbooks/deploy.md, then re-run"; exit 1; }
    gcloud secrets add-iam-policy-binding "$s" \
      --member="serviceAccount:$RUN_SA" --role=roles/secretmanager.secretAccessor >/dev/null
  done
  SEED_CHAIN_ENV=(
    "VEREX_DEPLOY_TARGET=$DEPLOY_TARGET"
    "VEREX_RPC_URL=$(gcloud secrets versions access latest --secret="$RPC_SECRET")"
    "VEREX_CHAIN_ID=$VEREX_CHAIN_ID"
    "VEREX_OPERATOR_KEY=$(gcloud secrets versions access latest --secret="$OPERATOR_SECRET")"
    "VEREX_DEMO_MNEMONIC=$(gcloud secrets versions access latest --secret="$MNEMONIC_SECRET")"
  )
  API_CHAIN_SECRETS=",VEREX_RPC_URL=${RPC_SECRET}:latest,VEREX_OPERATOR_KEY=${OPERATOR_SECRET}:latest,VEREX_DEMO_MNEMONIC=${MNEMONIC_SECRET}:latest"
fi

# --- Telegram notification secret (optional; unset TELEGRAM_CHAT_ID = feature simply off) ---
# Same non-creating pattern as the chain secrets above: this script only reads
# it. Create with: printf '%s' '<token from @BotFather>' |
#   gcloud secrets create verex-telegram-bot-token-${DB_NAME} --replication-policy=automatic --data-file=-
API_TELEGRAM_SECRET=""
WEB_TELEGRAM_SECRET=""
if [ -n "$TELEGRAM_CHAT_ID" ]; then
  TG_SECRET="verex-telegram-bot-token-${DB_NAME}"
  gcloud secrets describe "$TG_SECRET" >/dev/null 2>&1 \
    || { echo "❌ $TG_SECRET missing — create it first (see comment above), then re-run"; exit 1; }
  gcloud secrets add-iam-policy-binding "$TG_SECRET" \
    --member="serviceAccount:$RUN_SA" --role=roles/secretmanager.secretAccessor >/dev/null
  API_TELEGRAM_SECRET=",TELEGRAM_BOT_TOKEN=${TG_SECRET}:latest"
  # The web service needs it too — the home page sends a "someone visited" ping
  # (packages/web/src/lib/visitor-notify.ts), so it reads the same secret.
  WEB_TELEGRAM_SECRET="TELEGRAM_BOT_TOKEN=${TG_SECRET}:latest"
fi

# --- Stripe funding secrets (optional; absent = funding endpoints answer 503) ---
# Opt-in per environment, and deliberately NOT fatal when missing: the funding
# leg is one feature, and an environment without it should still deploy. Unlike
# the chain secrets above, these are looked up by presence rather than required.
# Create with (TEST keys only — the API refuses sk_live_ by prefix):
#   printf '%s' 'sk_test_…' | gcloud secrets create verex-stripe-secret-key-${DB_NAME} \
#       --replication-policy=automatic --data-file=-
#   printf '%s' 'whsec_…'   | gcloud secrets create verex-stripe-webhook-secret-${DB_NAME} \
#       --replication-policy=automatic --data-file=-
# Then register https://<api url>/webhooks/stripe in the Stripe dashboard for
# the checkout.session.completed event, and re-run this script.
API_STRIPE_SECRETS=""
STRIPE_KEY_SECRET="verex-stripe-secret-key-${DB_NAME}"
STRIPE_HOOK_SECRET="verex-stripe-webhook-secret-${DB_NAME}"
if gcloud secrets describe "$STRIPE_KEY_SECRET" >/dev/null 2>&1; then
  if gcloud secrets describe "$STRIPE_HOOK_SECRET" >/dev/null 2>&1; then
    for s in "$STRIPE_KEY_SECRET" "$STRIPE_HOOK_SECRET"; do
      gcloud secrets add-iam-policy-binding "$s" \
        --member="serviceAccount:$RUN_SA" --role=roles/secretmanager.secretAccessor >/dev/null
    done
    API_STRIPE_SECRETS=",STRIPE_SECRET_KEY=${STRIPE_KEY_SECRET}:latest,STRIPE_WEBHOOK_SECRET=${STRIPE_HOOK_SECRET}:latest"
    echo "▶ Stripe funding: enabled (card payments mint jUSD)"
  else
    # Half-configured is worse than off: checkout would create sessions the
    # webhook can never verify, so the user pays and nothing is ever minted.
    echo "❌ $STRIPE_KEY_SECRET exists but $STRIPE_HOOK_SECRET does not."
    echo "   Create the webhook secret too, or delete the key secret — a"
    echo "   checkout with no verifiable webhook takes payment and mints nothing."
    exit 1
  fi
else
  echo "▶ Stripe funding: off (no $STRIPE_KEY_SECRET — /funding answers 503)"
fi

# --- Migrate + seed via the Cloud SQL Auth Proxy (local TCP tunnel on :5433) ---
echo "▶ Migrate + seed (Cloud SQL Auth Proxy)"
PROXY=./cloud-sql-proxy
if [ ! -x "$PROXY" ]; then
  OS=$(uname -s | tr '[:upper:]' '[:lower:]')
  M=$(uname -m); case "$M" in arm64|aarch64) ARCH=arm64;; *) ARCH=amd64;; esac
  echo "  - downloading cloud-sql-proxy ($OS/$ARCH)"
  curl -sL "https://storage.googleapis.com/cloud-sql-connectors/cloud-sql-proxy/v2.13.0/cloud-sql-proxy.${OS}.${ARCH}" -o "$PROXY"
  chmod +x "$PROXY"
fi
"$PROXY" --port 5433 "$CONN_NAME" &
PROXY_PID=$!
trap 'kill "$PROXY_PID" 2>/dev/null || true' EXIT
sleep 5
# Rewrite the socket URL to a local-TCP URL through the proxy (keeps user:pass).
LOCAL_URL=$(printf '%s' "$DATABASE_URL" | sed -E 's#@localhost/([^?]+)\?host=.*#@localhost:5433/\1#')
DATABASE_URL="$LOCAL_URL" pnpm --filter @verex/api exec prisma migrate deploy
if [ -n "$SKIP_SEED" ]; then
  echo "  - SKIP_SEED set — leaving DB rows as-is (expects them already populated, e.g. via a prior dump/restore)"
elif [ -n "$VEREX_CHAIN_ID" ]; then
  # Operator must already hold gas on this chain before this runs — it
  # self-mints/approves as its first on-chain actions. Real deploy: ~32
  # sequential operator-signed transactions, budget several minutes.
  echo "  - seeding against chain id $VEREX_CHAIN_ID (real deploy, can take a few minutes)"
  DATABASE_URL="$LOCAL_URL" env "${SEED_CHAIN_ENV[@]+"${SEED_CHAIN_ENV[@]}"}" pnpm --filter @verex/api exec tsx prisma/seed.ts
else
  # No VEREX_CHAIN_ID set — markets browse fine; trades return "trading is
  # disabled in this environment".
  DATABASE_URL="$LOCAL_URL" SEED_DB_ONLY=1 pnpm --filter @verex/api exec tsx prisma/seed.ts
fi
kill "$PROXY_PID" 2>/dev/null || true
trap - EXIT

# --- Deploy API ---
# The API and the web app both depend on the workspace package @verex/sdk, so
# both images are built from the REPO ROOT context (cloudbuild-api.yaml,
# cloudbuild-web.yaml) — `--source packages/…` can't resolve workspace:*.
# Both are built before either is deployed: a web build that fails then leaves
# the running pair alone, instead of a new API behind an old web.
echo "▶ Build API and web images (repo-root workspace builds)"
gcloud artifacts repositories describe "$AR_REPO" --location="$REGION" >/dev/null 2>&1 \
  || gcloud artifacts repositories create "$AR_REPO" --location="$REGION" --repository-format=docker
pnpm --filter @verex/sdk sync-abis   # generated abis must exist in the build context
gcloud builds submit --config cloudbuild-api.yaml --substitutions "_IMAGE=$API_IMAGE" .
gcloud builds submit --config cloudbuild-web.yaml --substitutions "_IMAGE=$WEB_IMAGE" .

echo "▶ Deploy $SERVICE_API"
# --max-instances 1 (API): 데모 트래픽엔 인스턴스 1개(동시 80요청)로 충분하고, 무엇보다
# ChainJob 워처가 인스턴스마다 하나씩 돌아서 2개 이상이면 같은 체인 이벤트를 중복 처리한다.
# 웹은 무상태라 2로 — 하나가 재시작 중일 때의 여유분 (jay, 2026-08-12).
API_ENV_PAIRS=()
[ -n "$VEREX_CHAIN_ID" ] && API_ENV_PAIRS+=("VEREX_CHAIN_ID=$VEREX_CHAIN_ID")
[ -n "$TELEGRAM_CHAT_ID" ] && API_ENV_PAIRS+=("TELEGRAM_CHAT_ID=$TELEGRAM_CHAT_ID")
# VEREX_WEB_URL — where Stripe sends the browser back after Checkout. Its
# default is http://localhost:3000, which on Cloud Run would bounce a paying
# user to their own machine, so it must be set explicitly whenever funding is
# on. DOMAIN if there is one; otherwise the web service's own run.app URL,
# resolved below once that service exists.
if [ -n "$API_STRIPE_SECRETS" ] && [ -n "$DOMAIN" ]; then
  API_ENV_PAIRS+=("VEREX_WEB_URL=https://$DOMAIN")
fi
# --- Relayer (smart wallets: gasless 7702 setup, redeem, Safe transactions; spec §9) ---
# Optional, like Stripe: on only when verex-relayer-key-<db> exists (runbook §11.5 creates it
# straight into Secret Manager, never shown). Passed here because --set-env-vars/--set-secrets
# replace the whole set, so values set by hand after a deploy would be wiped by the next one.
API_RELAYER_SECRET=""
RELAYER_SECRET="verex-relayer-key-${DB_NAME}"
if [ -n "$VEREX_CHAIN_ID" ] && gcloud secrets describe "$RELAYER_SECRET" >/dev/null 2>&1; then
  gcloud secrets add-iam-policy-binding "$RELAYER_SECRET" \
    --member="serviceAccount:$RUN_SA" --role=roles/secretmanager.secretAccessor >/dev/null
  API_RELAYER_SECRET=",VEREX_RELAYER_KEY=${RELAYER_SECRET}:latest"
  # The relayer refuses any non-loopback node unless this is set, and only 313370 honours it.
  [ "$VEREX_CHAIN_ID" = "313370" ] && API_ENV_PAIRS+=("VEREX_RELAYER_ON_DEVNET=1")
  echo "▶ Relayer: enabled ($RELAYER_SECRET)"
fi
# VEREX_WEB_ORIGINS — the CORS allowlist on /relayer/* and /aa/* (spec §9 D4). Its default is
# the local dev origins, which would refuse the deployed web. The custom DOMAIN, plus the web
# service's run.app URL when it already exists (a first deploy backfills it below).
WEB_ORIGINS=()
[ -n "$DOMAIN" ] && WEB_ORIGINS+=("https://$DOMAIN")
EXISTING_WEB_URL=$(gcloud run services describe "$SERVICE_WEB" --region "$REGION" --format='value(status.url)' 2>/dev/null || true)
[ -n "$EXISTING_WEB_URL" ] && WEB_ORIGINS+=("$EXISTING_WEB_URL")
[ ${#WEB_ORIGINS[@]} -gt 0 ] && API_ENV_PAIRS+=("VEREX_WEB_ORIGINS=$(IFS=,; echo "${WEB_ORIGINS[*]}")")
# Joined with gcloud's custom delimiter (^|^), because VEREX_WEB_ORIGINS itself holds commas.
API_ENV_ARGS=()
[ ${#API_ENV_PAIRS[@]} -gt 0 ] && API_ENV_ARGS=(--set-env-vars "^|^$(IFS='|'; echo "${API_ENV_PAIRS[*]}")")
gcloud run deploy "$SERVICE_API" --image "$API_IMAGE" --region "$REGION" \
  --add-cloudsql-instances "$CONN_NAME" \
  --set-secrets "DATABASE_URL=${SECRET_NAME}:latest${API_CHAIN_SECRETS}${API_TELEGRAM_SECRET}${API_STRIPE_SECRETS}${API_RELAYER_SECRET}" \
  "${API_ENV_ARGS[@]+"${API_ENV_ARGS[@]}"}" \
  --max-instances 1 \
  --allow-unauthenticated
API_URL=$(gcloud run services describe "$SERVICE_API" --region "$REGION" --format='value(status.url)')

# --- Deploy Web (API_URL is a RUNTIME env, no rebuild needed) ---
echo "▶ Deploy $SERVICE_WEB"
WEB_ENV_PAIRS=("API_URL=$API_URL")
[ -n "$TELEGRAM_CHAT_ID" ] && WEB_ENV_PAIRS+=("TELEGRAM_CHAT_ID=$TELEGRAM_CHAT_ID")
WEB_SECRET_ARGS=()
[ -n "$WEB_TELEGRAM_SECRET" ] && WEB_SECRET_ARGS=(--set-secrets "$WEB_TELEGRAM_SECRET")
gcloud run deploy "$SERVICE_WEB" --image "$WEB_IMAGE" --region "$REGION" \
  --set-env-vars "$(IFS=,; echo "${WEB_ENV_PAIRS[*]}")" \
  "${WEB_SECRET_ARGS[@]+"${WEB_SECRET_ARGS[@]}"}" \
  --max-instances 2 \
  --allow-unauthenticated
WEB_URL=$(gcloud run services describe "$SERVICE_WEB" --region "$REGION" --format='value(status.url)')

# With no custom DOMAIN the web origin is only knowable after the web service
# exists, so backfill it now. Without this the API would keep its localhost
# default and Stripe would return a paying user to their own machine.
if [ -n "$API_STRIPE_SECRETS" ] && [ -z "$DOMAIN" ]; then
  echo "▶ Point Stripe's Checkout return at $WEB_URL"
  gcloud run services update "$SERVICE_API" --region "$REGION" \
    --update-env-vars "VEREX_WEB_URL=$WEB_URL" >/dev/null
fi

# First deploy with no DOMAIN: the web origin exists only now, so add it to the allowlist.
if [ -z "$DOMAIN" ] && [ -z "$EXISTING_WEB_URL" ]; then
  echo "▶ Allow $WEB_URL on the API's /relayer/* and /aa/* (CORS)"
  gcloud run services update "$SERVICE_API" --region "$REGION" \
    --update-env-vars "^|^VEREX_WEB_ORIGINS=$WEB_URL" >/dev/null
fi

echo
echo "✅ API: $API_URL   (health: curl $API_URL/health)"
echo "✅ Web: $WEB_URL   ← TEST HERE FIRST (before mapping the domain)"
echo "ℹ️  Environment stack (isolated per env — data may LOOK identical, both seed the"
echo "    same markets): Cloud SQL $DB_INSTANCE / DB $DB_NAME / secrets verex-*-${DB_NAME}"
if [ -n "$VEREX_CHAIN_ID" ]; then
  echo "✅ Trading is live against chain id $VEREX_CHAIN_ID."
else
  echo "⚠️  Trading is disabled in the cloud — set VEREX_CHAIN_ID in scripts/deploy.env to go live."
fi
if [ -n "$DOMAIN" ]; then
  echo "👉 Go live — domain mapping + Cloud DNS record in one step:"
  echo "    ./scripts/setup-dns.sh $PROJECT_ID $REGION $SERVICE_WEB $DOMAIN"
fi
