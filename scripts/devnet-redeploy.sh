#!/usr/bin/env bash
# verex — redeploy Verex's contracts on the Jayverse devnet (chain 313370).
#
# When: after a devnet reset wiped them (runbook docs/runbooks/deploy.md §11; spec
# docs/tasks/details/dec-02-smart-wallets-spec.md §9, P3-DEPLOY). A reset shows as no code at
# the recorded exchange:
#   cast codesize "$(jq -r .devnet.exchange packages/contracts/deployments.json)" \
#     --rpc-url https://devnet.jaylabs.xyz/rpc          # 0 = reset
#
# What it does, in order:
#   0. Guards, read-only: the operator is not the staging operator (spec §9 D2, refused even on a
#      local rehearsal chain) and, on a non-loopback RPC, is EXPECTED_OPERATOR (the prod operator: the
#      deployer becomes exchange A's permanent admin, so it must be the key verex-api-prod signs
#      with); eth_chainId is 313370; the recorded devnet exchange has no code (else --force);
#      the collateral and the Safe 1.3.0 singleton + fallback handler have code; the operator has
#      at least MIN_OPERATOR_ETH and no pending transaction.
#   1. DeployCTF.s.sol on COLLATERAL_ADDRESS → a new ConditionalTokens + exchange A, deployed by
#      the operator (deployer = admin; the 2026-09-15 NotAdmin lesson).
#   2. save-deployment devnet → packages/contracts/deployments.json   (skipped with --no-record)
#   3. DeploySmartWallets.s.sol → exchange B, SafeApprovals, VerexSafeFactory F, with the operator
#      as deployer and admin. On 313370 the same broadcast also sends the operator calls the fork
#      wrapper sends by impersonation: A.setSafeFactory(F), jUSD.approve(B, 100,000 jUSD) and
#      CTF.setApprovalForAll(B, true).
#   4. save-deployment devnet --smart-wallets                          (skipped with --no-record)
#   5. Code at every new address, and the wiring read back from the chain.
#   6. A summary: the addresses and what to set next.
#   --dry-run runs 0 and forge's simulation of 1 (no --broadcast), then stops: step 3 needs
#   exchange A on chain, so the whole path is rehearsed on a plain local anvil instead (runbook
#   §11.3; never a fork of the devnet, which froze its node twice).
#
# The key: VEREX_OPERATOR_KEY, from the environment only, never a CLI argument. forge gets it
# through its own environment and its output is redacted; this script never prints it. On the
# real devnet it is the prod operator's key from Secret Manager, e.g.
#   VEREX_OPERATOR_KEY="$(gcloud secrets versions access latest --secret=verex-operator-key-verex_prod)" \
#     ./scripts/devnet-redeploy.sh --rpc https://devnet.jaylabs.xyz/rpc --dry-run
#
# Usage:
#   scripts/devnet-redeploy.sh --rpc <url> [--dry-run] [--no-record] [--force]
#   scripts/devnet-redeploy.sh --self-test     # offline tests of the operator guard, no network
# Env:
#   VEREX_OPERATOR_KEY   required: the deployer and admin of everything deployed here
#   COLLATERAL_ADDRESS   default 0x3090…19a6, the Jayverse jUSD (one jUSD per chain)
#   EXPECTED_OPERATOR    default 0x6346…04b5, the prod operator (checked on non-loopback RPCs)
#   MIN_OPERATOR_ETH     default 0.2 (this deploy plus the reseed's few hundred transactions)
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CONTRACTS="$ROOT/packages/contracts"
MANIFEST="$CONTRACTS/deployments.json"
SDK_SMART_ACCOUNT="$ROOT/packages/sdk/src/smart-account.ts"

DEVNET_CHAIN_ID=313370
JAYVERSE_JUSD=0x3090fb4f937b7e45a721fe030db37df2b6c619a6
PROD_OPERATOR=0x6346dCD73421e7D6CA9A47e3e8abA07c6f0704b5
STAGING_OPERATOR=0xABDB93C5642f3342D5195fcf8c1A735e32266d8B
# DeploySmartWallets.s.sol OPERATOR_JUSD_APPROVAL (seed.ts OPERATOR_JUSD_BUFFER): 100,000 jUSD, 6 dp.
OPERATOR_JUSD_APPROVAL=100000000000

# fork_url_ok: is the RPC a bare loopback origin (the same rule as the fork guard).
# shellcheck source=fork-guard.sh
source "$ROOT/scripts/fork-guard.sh"

say() { printf '\n\033[1m%s\033[0m\n' "$*"; }
ok() { echo "  ✓ $*"; }
warn() { echo "  ⚠ $*"; }
die() { echo "❌ $*" >&2; exit 1; }
lower() { printf '%s' "$1" | tr 'A-F' 'a-f'; }
same_addr() { [ "$(lower "$1")" = "$(lower "$2")" ]; }
# ge <a> <b>: integer a >= b, for wei amounts beyond bash's 64-bit arithmetic.
ge() { node -e 'process.exit(BigInt(process.argv[1]) >= BigInt(process.argv[2]) ? 0 : 1)' "$1" "$2"; }

# operator_refusal <operator> <loopback 0|1> <expected> → prints why and returns 1 when this
# operator must not deploy; prints nothing and returns 0 otherwise. Pure (no key, no network),
# so --self-test runs it on plain addresses.
operator_refusal() {
  local op="$1" loopback="$2" expected="$3"
  if same_addr "$op" "$STAGING_OPERATOR"; then
    echo "the operator is the STAGING operator $STAGING_OPERATOR: it must never sign on chain $DEVNET_CHAIN_ID (spec §9 D2)," \
      "not even on a local rehearsal chain, where a 313370 signature is just as valid on the real devnet." \
      "Use the prod operator's key (Secret Manager verex-operator-key-verex_prod), or a throwaway key for a rehearsal."
    return 1
  fi
  if [ "$loopback" != 1 ] && ! same_addr "$op" "$expected"; then
    echo "the operator $op is not the expected operator $expected. The deployer becomes exchange A's permanent admin," \
      "so it must be the key verex-api-prod signs with (runbook 'critical rule'). Set EXPECTED_OPERATOR only if prod's operator really changed."
    return 1
  fi
  return 0
}

# operator_address → the address of $KEY, derived by viem from the environment (cast would need
# the key on argv). Never prints the key, even when it is malformed.
operator_address() {
  (cd "$ROOT/packages/api" && OPERATOR_KEY_IN="$KEY" node -e '
    try {
      const { privateKeyToAccount } = require("viem/accounts");
      process.stdout.write(privateKeyToAccount(process.env.OPERATOR_KEY_IN).address);
    } catch { process.exit(1); }')
}

# redact: replaces the key (hex any case, and its decimal form, as a trace prints a uint256).
redact() {
  REDACT_HEX="${KEY#0x}" perl -MMath::BigInt -pe '
    BEGIN { $| = 1; $h = lc $ENV{REDACT_HEX}; $d = Math::BigInt->from_hex($h)->bstr; }
    s/\Q$h\E/<redacted>/gi; s/\Q$d\E/<redacted>/g;'
}

# forge_run <script> <broadcast 0|1> [NAME=VALUE ...] → runs forge in a subshell whose environment
# has the given variables exported (never argv) and no FOUNDRY_*/ETH_* from this shell (a stray
# FOUNDRY_PROFILE would change the build, ETH_RPC_URL the target). Every variable the two scripts
# read is passed explicitly, so foundry's own .env loading can't fill one in. Output: redacted,
# shown, and kept in $FORGE_OUT.
forge_run() {
  local script="$1" broadcast="$2"
  shift 2
  local args=(script "$script" --rpc-url "$RPC")
  if [ "$broadcast" = 1 ]; then args+=(--broadcast --slow); fi
  echo "  \$ forge ${args[*]}"
  echo "    env: $(printf '%s ' "${@%%=*}")(names only)"
  local status=0
  (
    for v in $(compgen -e); do
      case "$v" in FOUNDRY_* | ETH_* | DAPP_*) unset "$v" ;; esac
    done
    export FOUNDRY_PROFILE=default NO_COLOR=1
    for kv in "$@"; do export "${kv?}"; done
    cd "$CONTRACTS"
    forge "${args[@]}"
  ) 2>&1 | redact | tee "$FORGE_OUT" | sed 's/^/    | /' || status=$?
  local done_re='Script ran successfully'
  if [ "$broadcast" = 1 ]; then done_re='ONCHAIN EXECUTION COMPLETE & SUCCESSFUL'; fi
  [ "$status" -eq 0 ] && grep -q "$done_re" "$FORGE_OUT"
}

# run_return <script> <name> → a `returns` address from this run's broadcast artifact. "This run"
# is forge's own timestamp (ms) against $RUN_START: the file is per chain id, so a rehearsal and
# the real run in one checkout write the same path.
run_return() {
  local f="$CONTRACTS/broadcast/$1/$DEVNET_CHAIN_ID/run-latest.json" v
  [ -f "$f" ] && [ "$(jq '(.timestamp // 0) / 1000 | floor' "$f")" -ge "$RUN_START" ] \
    || die "$f was not written by this run"
  v="$(jq -r --arg n "$2" '.returns[$n].value // empty' "$f")"
  [[ "$v" =~ ^0x[0-9a-fA-F]{40}$ ]] || die "$f has no '$2' address in its returns"
  printf '%s' "$v"
}

codesize() { cast codesize "$1" --rpc-url "$RPC"; }

# sdk_address <NAME> → an address constant from packages/sdk/src/smart-account.ts, the single
# source for the canonical Safe pieces (the fork wrapper reads the same constants).
sdk_address() {
  local v
  v="$(sed -n "s/^export const $1: Address = \"\(0x[0-9a-fA-F]\{40\}\)\";.*/\1/p" "$SDK_SMART_ACCOUNT")"
  [ -n "$v" ] || die "no $1 in $SDK_SMART_ACCOUNT"
  printf '%s' "$v"
}

main() {
  RPC=""
  local dry=0 record=1 force=0
  while [ $# -gt 0 ]; do
    case "$1" in
      --rpc) RPC="${2:-}"; shift 2 ;;
      --dry-run) dry=1; shift ;;
      --no-record) record=0; shift ;;
      --force) force=1; shift ;;
      -h | --help) sed -n '2,/^set -euo/p' "${BASH_SOURCE[0]}" | sed '$d; s/^# \{0,1\}//'; exit 0 ;;
      *) die "unknown argument '$1' (see --help)" ;;
    esac
  done
  [ -n "$RPC" ] || die "--rpc <url> is required (the real devnet: https://devnet.jaylabs.xyz/rpc)"
  KEY="$(printf '%s' "${VEREX_OPERATOR_KEY:-}" | tr -d '[:space:]')"
  [ -n "$KEY" ] || die "VEREX_OPERATOR_KEY is unset (environment only; see the header)"
  [[ "$KEY" =~ ^0x[0-9a-fA-F]{64}$ ]] || die "VEREX_OPERATOR_KEY is not 0x followed by 64 hex characters (its value is not printed)"
  local collateral="${COLLATERAL_ADDRESS:-$JAYVERSE_JUSD}"
  local expected="${EXPECTED_OPERATOR:-$PROD_OPERATOR}"
  local min_eth="${MIN_OPERATOR_ETH:-0.2}"
  local loopback=0
  if fork_url_ok "$RPC"; then loopback=1; fi
  local t0=$SECONDS ts why

  say "0/6 · Guards (read-only) · $RPC$([ "$loopback" = 1 ] && echo ' (loopback: a rehearsal)')"
  OPERATOR="$(operator_address)" || die "VEREX_OPERATOR_KEY is not a valid private key (its value is not printed)"
  if ! why="$(operator_refusal "$OPERATOR" "$loopback" "$expected")"; then die "$why"; fi
  ok "operator $OPERATOR (not the staging operator)"
  if [ "$loopback" = 1 ] && same_addr "$OPERATOR" "$PROD_OPERATOR"; then
    warn "rehearsing with the PROD operator's key: these 313370 transactions are valid on the real devnet too. A throwaway key is safer."
  fi

  local chain
  chain="$(cast chain-id --rpc-url "$RPC")" || die "no answer to eth_chainId from $RPC"
  [ "$chain" = "$DEVNET_CHAIN_ID" ] || die "eth_chainId is $chain, not $DEVNET_CHAIN_ID (the Jayverse devnet)"
  ok "chain $chain · node $(cast client --rpc-url "$RPC" 2>/dev/null || echo '?')"

  local recorded
  recorded="$(jq -r '.devnet.exchange // empty' "$MANIFEST")"
  if [ -n "$recorded" ] && [ "$(codesize "$recorded")" != 0 ]; then
    if [ "$force" = 1 ]; then
      warn "the recorded devnet exchange $recorded still has code: deploying a new backbone anyway (--force)"
    else
      die "the recorded devnet exchange $recorded still has code, so the devnet was not reset. A new backbone plus the reseed would replace prod's markets. Re-run with --force if that is what you want."
    fi
  else
    ok "recorded devnet exchange ${recorded:-<none>} has no code (the devnet was reset)"
  fi

  [ "$(codesize "$collateral")" != 0 ] || die "COLLATERAL_ADDRESS $collateral has no code on $RPC"
  ok "collateral $collateral: $(cast call "$collateral" 'symbol()(string)' --rpc-url "$RPC" 2>/dev/null || echo '?'), code $(codesize "$collateral") bytes"

  local master fallback
  master="$(sdk_address SAFE_L2_130)"
  fallback="$(sdk_address SAFE_FALLBACK_130)"
  [ "$(codesize "$master")" != 0 ] || die "Safe 1.3.0 singleton $master has no code on $RPC (DeploySmartWallets needs it)"
  [ "$(codesize "$fallback")" != 0 ] || die "Safe 1.3.0 fallback handler $fallback has no code on $RPC"
  ok "Safe 1.3.0 singleton $master and fallback handler $fallback have code"
  # Not needed by this deploy, but the API's runtime (7702 setup, Safe MultiSend) is: say so now.
  local piece missing=""
  for piece in DELEGATOR_7702 DELEGATION_MANAGER MULTISEND_CALL_ONLY_130; do
    [ "$(codesize "$(sdk_address "$piece")")" != 0 ] || missing="$missing $piece"
  done
  if [ -n "$missing" ]; then warn "no code at runtime piece(s):$missing (packages/sdk/src/smart-account.ts); the API's preflight will flag them"
  else ok "runtime pieces DELEGATOR_7702, DELEGATION_MANAGER, MULTISEND_CALL_ONLY_130 have code"; fi

  local bal min_wei
  bal="$(cast balance "$OPERATOR" --rpc-url "$RPC")"
  min_wei="$(cast to-wei "$min_eth")"
  ge "$bal" "$min_wei" || die "the operator has $(cast from-wei "$bal") ETH, under MIN_OPERATOR_ETH=$min_eth. Fund it first: curl -X POST https://devnet.jaylabs.xyz/faucet -H 'content-type: application/json' -d '{\"address\":\"$OPERATOR\"}'"
  ok "operator balance $(cast from-wei "$bal") ETH (≥ $min_eth) · gas price $(cast gas-price --rpc-url "$RPC") wei"

  local n_latest n_pending
  n_latest="$(cast nonce "$OPERATOR" --block latest --rpc-url "$RPC")"
  n_pending="$(cast nonce "$OPERATOR" --block pending --rpc-url "$RPC")"
  [ "$n_latest" = "$n_pending" ] || die "the operator has $((n_pending - n_latest)) pending transaction(s): something else (verex-api-prod?) is sending with this key. Park it (scripts/prod-down.sh) and re-run."
  ok "operator nonce $n_latest, nothing pending"

  FORGE_OUT="$(mktemp "${TMPDIR:-/tmp}/devnet-redeploy-forge.XXXXXX")"
  trap 'rm -f "$FORGE_OUT"' EXIT

  # ── 1. CTF + exchange A
  ts=$SECONDS
  say "1/6 · DeployCTF.s.sol: ConditionalTokens + exchange A on $collateral$([ "$dry" = 1 ] && echo ' (dry run)')"
  RUN_START=$(date +%s)
  local broadcast=1
  if [ "$dry" = 1 ]; then broadcast=0; fi
  forge_run script/DeployCTF.s.sol "$broadcast" "VEREX_OPERATOR_KEY=$KEY" "COLLATERAL_ADDRESS=$collateral" \
    || die "DeployCTF.s.sol failed (output above)"
  if [ "$dry" = 1 ]; then
    ok "simulation ok ($((SECONDS - ts))s); the addresses above are predictions for nonce $n_latest"
    say "Dry run done ($((SECONDS - t0))s): guards passed, DeployCTF simulates."
    echo "  Not simulated: DeploySmartWallets.s.sol, which needs exchange A on chain. Rehearse the whole"
    echo "  path on a plain local anvil first (runbook docs/runbooks/deploy.md §11.3), then run without --dry-run."
    return 0
  fi
  local jusd ctf exA
  jusd="$(run_return DeployCTF.s.sol jusd)"
  ctf="$(run_return DeployCTF.s.sol ctf)"
  exA="$(run_return DeployCTF.s.sol exchange)"
  same_addr "$jusd" "$collateral" || die "DeployCTF returned jUSD $jusd, not COLLATERAL_ADDRESS $collateral"
  ok "ConditionalTokens $ctf · exchange A $exA ($((SECONDS - ts))s)"

  # ── 2. record the backbone
  say "2/6 · Record the backbone in deployments.json"
  if [ "$record" = 1 ]; then
    (cd "$ROOT" && env -u VEREX_OPERATOR_KEY VEREX_CHAIN_ID="$DEVNET_CHAIN_ID" \
      pnpm --silent --filter @verex/api save-deployment devnet) || die "save-deployment devnet failed"
  else
    echo "  skipped (--no-record)"
  fi

  # ── 3. B, SafeApprovals, F (+ the operator wiring on 313370)
  ts=$SECONDS
  say "3/6 · DeploySmartWallets.s.sol: exchange B, SafeApprovals, VerexSafeFactory F, operator wiring"
  RUN_START=$(date +%s)
  forge_run script/DeploySmartWallets.s.sol 1 \
    "JUSD_ADDR=$jusd" "CTF_ADDR=$ctf" "EXCHANGE_ADDR=$exA" \
    "SAFE_MASTER_COPY=$master" "SAFE_FALLBACK_HANDLER=$fallback" \
    "OPERATOR_ADDR=$OPERATOR" "SAFE_FACTORY_ADDR=" "VEREX_DEPLOYER_KEY=$KEY" \
    || die "DeploySmartWallets.s.sol failed (output above). CTF + A are deployed$([ "$record" = 1 ] && echo ' and recorded'); re-running starts over with a new backbone, which is harmless on the devnet."
  local exB sa factory
  exB="$(run_return DeploySmartWallets.s.sol exchangeB)"
  sa="$(run_return DeploySmartWallets.s.sol approvals)"
  factory="$(run_return DeploySmartWallets.s.sol factory)"
  ok "exchange B $exB · SafeApprovals $sa · F $factory ($((SECONDS - ts))s)"

  # ── 4. record the smart-wallet set
  say "4/6 · Record exchange1271 / safeApprovals / safeFactory in deployments.json"
  if [ "$record" = 1 ]; then
    (cd "$ROOT" && env -u VEREX_OPERATOR_KEY VEREX_CHAIN_ID="$DEVNET_CHAIN_ID" \
      pnpm --silent --filter @verex/api save-deployment devnet --smart-wallets) || die "save-deployment devnet --smart-wallets failed"
  else
    echo "  skipped (--no-record)"
  fi

  # ── 5. verify from the chain
  say "5/6 · Code and wiring, read back from $RPC"
  local fails=0
  expect() { # <label> <got> <want>
    if [ "$(lower "$2")" = "$(lower "$3")" ]; then ok "$1"; else echo "  ✗ $1: got $2, want $3"; fails=$((fails + 1)); fi
  }
  rd() { cast call "$1" "$2" "${@:3}" --rpc-url "$RPC" 2>/dev/null | awk '{print $1}'; }
  local name addr size
  for name in ctf exA exB sa factory; do
    addr="${!name}"
    size="$(codesize "$addr")"
    if [ "$size" != 0 ]; then ok "code at $name $addr ($size bytes)"; else echo "  ✗ no code at $name $addr"; fails=$((fails + 1)); fi
  done
  expect "A.getCollateral() == jUSD" "$(rd "$exA" 'getCollateral()(address)')" "$jusd"
  expect "A.getCtf() == CTF" "$(rd "$exA" 'getCtf()(address)')" "$ctf"
  expect "A.isAdmin(operator)" "$(rd "$exA" 'isAdmin(address)(bool)' "$OPERATOR")" true
  expect "A.isOperator(operator)" "$(rd "$exA" 'isOperator(address)(bool)' "$OPERATOR")" true
  expect "A.getSafeFactory() == F" "$(rd "$exA" 'getSafeFactory()(address)')" "$factory"
  expect "A.getSafeAddress(operator) == F.computeProxyAddress(operator)" \
    "$(rd "$exA" 'getSafeAddress(address)(address)' "$OPERATOR")" "$(rd "$factory" 'computeProxyAddress(address)(address)' "$OPERATOR")"
  expect "B.getCollateral() == jUSD" "$(rd "$exB" 'getCollateral()(address)')" "$jusd"
  expect "B.getCtf() == CTF" "$(rd "$exB" 'getCtf()(address)')" "$ctf"
  expect "B.isAdmin(operator)" "$(rd "$exB" 'isAdmin(address)(bool)' "$OPERATOR")" true
  expect "B.isOperator(operator)" "$(rd "$exB" 'isOperator(address)(bool)' "$OPERATOR")" true
  expect "B.getSafeFactory() == F" "$(rd "$exB" 'getSafeFactory()(address)')" "$factory"
  expect "SafeApprovals.exA() == A" "$(rd "$sa" 'exA()(address)')" "$exA"
  expect "SafeApprovals.exB() == B" "$(rd "$sa" 'exB()(address)')" "$exB"
  expect "F.approvals() == SafeApprovals" "$(rd "$factory" 'approvals()(address)')" "$sa"
  expect "F.masterCopy() == Safe 1.3.0 L2 singleton" "$(rd "$factory" 'masterCopy()(address)')" "$master"
  expect "F.fallbackHandler() == Safe 1.3.0 fallback handler" "$(rd "$factory" 'fallbackHandler()(address)')" "$fallback"
  expect "F.admin() == operator" "$(rd "$factory" 'admin()(address)')" "$OPERATOR"
  expect "CTF.isApprovedForAll(operator, B)" "$(rd "$ctf" 'isApprovedForAll(address,address)(bool)' "$OPERATOR" "$exB")" true
  local allowance
  allowance="$(rd "$jusd" 'allowance(address,address)(uint256)' "$OPERATOR" "$exB")"
  if [ -n "$allowance" ] && ge "$allowance" "$OPERATOR_JUSD_APPROVAL"; then ok "jUSD.allowance(operator, B) = $allowance (≥ 100,000 jUSD)"
  else echo "  ✗ jUSD.allowance(operator, B) = ${allowance:-?}, want ≥ $OPERATOR_JUSD_APPROVAL"; fails=$((fails + 1)); fi
  [ "$fails" -eq 0 ] || die "$fails check(s) failed — do not reseed prod on this backbone"

  # ── 6. summary
  say "6/6 · Done in $((SECONDS - t0))s — chain $DEVNET_CHAIN_ID, operator $OPERATOR"
  cat <<SUMMARY
  jUSD (collateral)       $jusd
  ConditionalTokens       $ctf
  exchange A (legacy)     $exA
  exchange B (ERC-1271)   $exB
  SafeApprovals           $sa
  VerexSafeFactory F      $factory

  ChainConfig fields the prod reseed writes from deployments.json 'devnet':
    jusdAddr, ctfAddr, exchangeAddr      ← jusd, ctf, exchange
    exchange1271Addr                     ← exchange1271 (B; activeExchange stays "legacy")
    safeFactoryAddr, safeApprovalsAddr   ← safeFactory, safeApprovals
    paymasterAddr                        stays null (no 4337 on the devnet, spec §9 D10)
SUMMARY
  if [ "$record" = 1 ]; then
    cat <<NEXT
  Next (runbook §11): review and commit packages/contracts/deployments.json; fund and store the
  relayer key; reseed prod with DEPLOY_TARGET=devnet (./scripts/deploy-prod.sh, no SKIP_SEED);
  then set VEREX_RELAYER_ON_DEVNET=1 and VEREX_WEB_ORIGINS on verex-api-prod.
NEXT
  else
    echo "  --no-record: deployments.json was not touched (a rehearsal)."
  fi
}

# self_test → offline: the operator rule, then main itself refusing the staging operator before
# it sends any request or runs forge. No key and no network: operator_address, cast, forge and
# node are stubbed, and the RPC points at a closed port.
self_test() {
  local passed=0 failed=0 r got
  local throwaway=0x1111111111111111111111111111111111111111
  local anvil0=0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266
  t() { # <want ok|refuse> <label> <operator> <loopback>
    if r="$(operator_refusal "$3" "$4" "$PROD_OPERATOR")"; then got=ok; else got=refuse; fi
    if [ "$got" = "$1" ]; then passed=$((passed + 1)); echo "ok    $1  $2"
    else failed=$((failed + 1)); echo "FAIL  $2: wanted $1, got $got${r:+ ($r)}"; fi
  }
  t refuse "staging operator on the real devnet" "$STAGING_OPERATOR" 0
  t refuse "staging operator on a local chain" "$STAGING_OPERATOR" 1
  t refuse "staging operator, lower case" "$(lower "$STAGING_OPERATOR")" 1
  t refuse "staging operator, upper-case hex" "0xABDB93C5642F3342D5195FCF8C1A735E32266D8B" 0
  t ok "prod operator on the real devnet" "$PROD_OPERATOR" 0
  t ok "prod operator, lower case" "$(lower "$PROD_OPERATOR")" 0
  t ok "prod operator on a local chain" "$PROD_OPERATOR" 1
  t refuse "another key on the real devnet" "$throwaway" 0
  t refuse "anvil #0 on the real devnet" "$anvil0" 0
  t ok "throwaway key on a local chain" "$throwaway" 1

  # End to end: main with the staging operator must die at the guard, before any request.
  r="$(
    operator_address() { printf '%s' "$STAGING_OPERATOR"; }
    cast() { echo "STUB_CAST_CALLED" >&2; return 1; }
    forge() { echo "STUB_FORGE_CALLED" >&2; return 1; }
    VEREX_OPERATOR_KEY="0x$(printf '%064d' 1)" main --rpc http://127.0.0.1:9 --dry-run 2>&1
  )" && got=passed || got=refused
  if [ "$got" = refused ] && [[ "$r" == *"STAGING operator"* ]] && [[ "$r" != *STUB_* ]]; then
    passed=$((passed + 1)); echo "ok    main refuses the staging operator before any cast/forge call"
  else
    failed=$((failed + 1)); echo "FAIL  main with the staging operator: $got; output: $r"
  fi
  # Control: the same harness with the prod operator gets past the guard and reaches cast.
  r="$(
    operator_address() { printf '%s' "$PROD_OPERATOR"; }
    cast() { echo "STUB_CAST_CALLED" >&2; return 1; }
    forge() { echo "STUB_FORGE_CALLED" >&2; return 1; }
    VEREX_OPERATOR_KEY="0x$(printf '%064d' 1)" main --rpc http://127.0.0.1:9 --dry-run 2>&1
  )" || true
  if [[ "$r" == *STUB_CAST_CALLED* ]] && [[ "$r" != *"STAGING operator"* ]]; then
    passed=$((passed + 1)); echo "ok    main lets the prod operator past the guard (control: reaches cast)"
  else
    failed=$((failed + 1)); echo "FAIL  control: the prod operator did not reach cast; output: $r"
  fi

  echo "devnet-redeploy self-test: $passed passed, $failed failed"
  [ "$failed" -eq 0 ]
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  case "${1:-}" in
    --self-test) self_test; exit $? ;;
  esac
  main "$@"
fi
