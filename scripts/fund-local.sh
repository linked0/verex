#!/usr/bin/env bash
# verex — give the smart-wallets keys gas on the local Sepolia fork (anvil :8545).
#
# Sets each address to 100 ETH with `anvil_setBalance` — a cheat call, so no
# transaction is signed and nothing can be replayed on real Sepolia. Funded:
#   VEREX_DEPLOYER_KEY           deploys exchange B, SafeApprovals, F, P (WP8)
#   VEREX_RELAYER_KEY            the API's relayer lane (gasless setup/redeem)
#   ALTO_EXECUTOR_PRIVATE_KEYS   Alto's executor(s) — comma list, each one funded
#   ALTO_UTILITY_PRIVATE_KEY     Alto's utility key (deploys its simulation contracts)
# plus any extra 0x addresses given as arguments (e.g. a fresh e2e test key).
# VEREX_PAYMASTER_SIGNER_KEY only signs off-chain, so it gets no ETH.
#
# Safety:
#   - runs the fork guard (scripts/fork-guard.sh, spec T16) before anything;
#   - refuses the whole run if any address is on the forbidden list
#     (anvil #0–#9, the operator, the demo wallets, the two existing Hybrid
#     accounts — spec §2.1), before funding anything;
#   - reads only the four key names above (environment first, then the
#     repo-root .env) — never VEREX_OPERATOR_KEY;
#   - prints addresses and balances only, never a key.
#
# Usage:  pnpm fund:local [0xExtraAddress ...]
#         FORK_RPC_URL=http://127.0.0.1:8545 scripts/fund-local.sh
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
# shellcheck source=fork-guard.sh
source "$ROOT/scripts/fork-guard.sh"

RPC="${FORK_RPC_URL:-$FORK_GUARD_DEFAULT_RPC}"
AMOUNT_HEX=0x56BC75E2D63100000 # 100 ETH
API_URL="http://127.0.0.1:4000"  # only read, for the demo-wallet addresses
KEY_NAMES="VEREX_DEPLOYER_KEY VEREX_RELAYER_KEY ALTO_EXECUTOR_PRIVATE_KEYS ALTO_UTILITY_PRIVATE_KEY"

fork_guard "$RPC" || exit 1

# env_value NAME → its value from the environment, else from <repo>/.env (the
# last line wins, as in dotenv). Captured by the caller, never printed.
env_value() {
  local name="$1" value="${!1:-}"
  if [ -z "$value" ] && [ -f "$ROOT/.env" ]; then
    value="$(grep -E "^[[:space:]]*(export[[:space:]]+)?${name}=" "$ROOT/.env" | tail -1 | cut -d= -f2- | tr -d "\"' \r\t")" || true
  fi
  printf '%s' "$value"
}

# Derive "NAME ADDRESS" lines with viem (from packages/api). The keys reach
# node through its environment only — never argv, never stdout.
pairs="$(
  for n in $KEY_NAMES; do
    export "$n=$(env_value "$n")"
  done
  cd "$ROOT/packages/api"
  # shellcheck disable=SC2086
  node -e '
    const { privateKeyToAccount } = require("viem/accounts");
    for (const name of process.argv.slice(1)) {
      const keys = (process.env[name] || "").split(",").map((s) => s.trim()).filter(Boolean);
      if (keys.length === 0) {
        console.error(`❌ ${name} is not set — see scripts/README.md "Smart wallets on the fork"`);
        process.exit(1);
      }
      keys.forEach((k, i) => {
        const label = keys.length > 1 ? `${name}[${i}]` : name;
        if (!/^0x[0-9a-fA-F]{64}$/.test(k)) {
          console.error(`❌ ${label} is not a 0x + 64-hex private key`);
          process.exit(1);
        }
        console.log(`${label} ${privateKeyToAccount(k).address}`);
      });
    }' $KEY_NAMES
)"

for extra in "$@"; do
  if ! [[ "$extra" =~ ^0x[0-9a-fA-F]{40}$ ]]; then
    echo "❌ '$extra' is not a 0x address" >&2
    exit 1
  fi
  pairs="$pairs
arg $extra"
done

# Forbidden (spec §2.1, §8 item 14): never funded, never used as test owners.
FORBIDDEN="
0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266 anvil #0 (foreign 7702 delegate)
0x70997970c51812dc3a010c7d01b50e0d17dc79c8 anvil #1 / demo wallet #1
0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc anvil #2 / demo wallet #2
0x90f79bf6eb2c4f870365e785982e1f101e93b906 anvil #3 / demo wallet #3
0x15d34aaf54267db7d7c367839aaf71a00a2c6a65 anvil #4 / demo wallet #4
0x9965507d1a55bcc2695c58ba16fb37d819b0a4dc anvil #5 / demo wallet #5
0x976ea74026e726554db657fa54763abd0c3a0aa9 anvil #6 (foreign 7702 delegate)
0x14dc79964da2c08b23698b3d3cc7ca32193d9955 anvil #7 (foreign 7702 delegate)
0x23618e81e3f5cdf7f54c3d65f7fbc0abf5b21e8f anvil #8 (foreign 7702 delegate)
0xa0ee7a142d267c1f36714e4a8f75612f20a79720 anvil #9 (foreign 7702 delegate)
0xabdb93c5642f3342d5195fcf8c1a735e32266d8b operator / demo wallet #0
0x6471b693cd31541523e63b0b9924ff6189872c0f Hybrid account of anvil #0
0x4663f3d1eb3d820dae3335eb792abe4e45e38c1b Hybrid account of anvil #1
"
# Best effort: if jay's API answers, its demo wallets #0–#5 are forbidden too
# (they follow VEREX_DEMO_MNEMONIC, which could differ from the list above).
for i in 0 1 2 3 4 5; do
  demo="$(curl -s --max-time 2 "$API_URL/wallet/$i" 2>/dev/null \
    | grep -o '"address":"0x[0-9a-fA-F]\{40\}"' | head -1 | cut -d'"' -f4)" || true
  if [ -n "$demo" ]; then
    FORBIDDEN="$FORBIDDEN
$(printf '%s' "$demo" | tr 'A-F' 'a-f') demo wallet #$i (from $API_URL)"
  fi
done

refused=0
while read -r label addr; do
  [ -n "$label" ] || continue
  lower="$(printf '%s' "$addr" | tr 'A-F' 'a-f')"
  hit="$(printf '%s\n' "$FORBIDDEN" | grep -m1 "^$lower " || true)"
  if [ -n "$hit" ]; then
    echo "❌ $label → $addr is forbidden: ${hit#* }" >&2
    refused=1
  fi
done <<EOF
$pairs
EOF
if [ "$refused" -ne 0 ]; then
  echo "❌ refusing to fund anything — use fresh keys only (spec T17)" >&2
  exit 1
fi

echo "▶ anvil_setBalance 100 ETH on $RPC"
while read -r label addr; do
  [ -n "$label" ] || continue
  cast rpc --rpc-url "$RPC" anvil_setBalance "$addr" "$AMOUNT_HEX" >/dev/null
  balance="$(cast balance --rpc-url "$RPC" --ether "$addr")"
  printf '  %-30s %s  %s ETH\n' "$label" "$addr" "$balance"
done <<EOF
$pairs
EOF
