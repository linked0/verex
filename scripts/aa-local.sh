#!/usr/bin/env bash
# verex — run the ERC-4337 bundler (Alto 0.0.21) against the local Sepolia fork.
#
# Serves EntryPoint v0.7 on port 4337, in the foreground (Ctrl-C stops it).
# The web never calls it directly; it goes through the API's `/aa/bundler`
# proxy (VEREX_BUNDLER_URL=http://127.0.0.1:4337).
#
# ⚠ Alto 0.0.21 binds 0.0.0.0 (hard-coded, esm/rpc/server.js:108; it has no
#   host option). While it runs, :4337 — debug endpoints included — is
#   reachable from the LAN and Tailscale. Run it only during smart-wallets
#   WP14 (spec §8 item 27) and stop it afterwards.
#
# Before starting it:
#   - runs the fork guard (scripts/fork-guard.sh, spec T16);
#   - checks with eth_getCode that EntryPoint v0.7, SimpleFactory, the
#     HybridDeleGator impl, the DelegationManager and EIP7702StatelessDeleGator
#     have code;
#   - refuses if :4337 is already taken (never :3000 — Alto's default port is
#     jay's web);
#   - refuses if an Alto key has no ETH (run `pnpm fund:local` first).
#
# Secrets (spec §8 item 16, §8 item 27): reads ONLY ALTO_EXECUTOR_PRIVATE_KEYS
# and ALTO_UTILITY_PRIVATE_KEY (environment first, then the repo-root .env).
# No key is ever in a process's argv:
#   - the two keys go into a 0600 file inside a fresh 0700 temp dir (written
#     by the printf builtin, so no process sees them as arguments);
#   - `env -i PATH HOME DOTENV_CONFIG_PATH=/dev/null` starts a clean bash that
#     sources the file, deletes it and the temp dir, `cd /`, then execs npx.
#     Nothing is left on disk once Alto starts, and no operator, relayer or
#     deployer key reaches the child;
#   - Alto reads the keys from its ALTO_* environment (yargs `.env("ALTO")`),
#     never from flags. DOTENV_CONFIG_PATH=/dev/null and the `/` working
#     directory stop Alto's `dotenv.config()` and npx from picking up any
#     `.env`, `.npmrc` or package.json of the repo.
#
# Usage:  pnpm aa:bundler
#         ALTO_DRY_RUN=1 pnpm aa:bundler   # every check and the key handoff,
#                                          # then print the command (no keys)
#                                          # and exit instead of starting Alto
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
# shellcheck source=fork-guard.sh
source "$ROOT/scripts/fork-guard.sh"

RPC="${FORK_RPC_URL:-$FORK_GUARD_DEFAULT_RPC}"
PORT=4337
ALTO_VERSION=0.0.21
ENTRY_POINT_07=0x0000000071727De22E5E9d8BAf0edAc6f37da032
MODE=run
[ "${ALTO_DRY_RUN:-}" = 1 ] && MODE=dry-run

fork_guard "$RPC" || exit 1

# Contracts Alto and the 4337 track need (spec §2.1).
missing=0
for pair in \
  "EntryPoint v0.7:$ENTRY_POINT_07" \
  "SimpleFactory:0x69Aa2f9fe1572F1B640E1bbc512f5c3a734fc77c" \
  "HybridDeleGator impl:0x48dBe696A4D990079e039489bA2053B36E8FFEC4" \
  "DelegationManager:0xdb9B1e94B5b69Df7e401DDbedE43491141047dB3" \
  "EIP7702StatelessDeleGator:0x63c0c19a282a1B52b07dD5a65b58948A07DAE32B"; do
  name="${pair%%:*}"
  addr="${pair#*:}"
  code="$(fork_result "$(fork_rpc "$RPC" eth_getCode "[\"$addr\",\"latest\"]")")"
  if [ -z "$code" ] || [ "$code" = "0x" ]; then
    echo "❌ $name $addr has no code on $RPC" >&2
    missing=1
  else
    echo "✓ $name $addr ($(( (${#code} - 2) / 2 )) bytes)"
  fi
done
[ "$missing" -eq 0 ] || exit 1

if lsof -nP -iTCP:"$PORT" -sTCP:LISTEN >/dev/null 2>&1; then
  echo "❌ :$PORT is already in use — is Alto running already? (lsof -nP -iTCP:$PORT -sTCP:LISTEN)" >&2
  exit 1
fi

# env_value NAME → its value from the environment, else from <repo>/.env (the
# last line wins, as in dotenv). Captured by the caller, never printed.
env_value() {
  local name="$1" value="${!1:-}"
  if [ -z "$value" ] && [ -f "$ROOT/.env" ]; then
    value="$(grep -E "^[[:space:]]*(export[[:space:]]+)?${name}=" "$ROOT/.env" | tail -1 | cut -d= -f2- | tr -d "\"' \r\t")" || true
  fi
  printf '%s' "$value"
}

executor_keys="$(env_value ALTO_EXECUTOR_PRIVATE_KEYS)"
utility_key="$(env_value ALTO_UTILITY_PRIVATE_KEY)"
if [ -z "$executor_keys" ] || [ -z "$utility_key" ]; then
  echo "❌ ALTO_EXECUTOR_PRIVATE_KEYS and ALTO_UTILITY_PRIVATE_KEY must be set — see scripts/README.md \"Smart wallets on the fork\"" >&2
  exit 1
fi

# Every Alto key needs gas: the utility key deploys Alto's simulation contracts
# at start, and the executors send handleOps. Addresses only are printed.
addresses="$(
  export ALTO_EXECUTOR_PRIVATE_KEYS="$executor_keys" ALTO_UTILITY_PRIVATE_KEY="$utility_key"
  cd "$ROOT/packages/api"
  node -e '
    const { privateKeyToAccount } = require("viem/accounts");
    for (const name of ["ALTO_EXECUTOR_PRIVATE_KEYS", "ALTO_UTILITY_PRIVATE_KEY"]) {
      const keys = process.env[name].split(",").map((s) => s.trim()).filter(Boolean);
      keys.forEach((k, i) => {
        const label = keys.length > 1 ? `${name}[${i}]` : name;
        if (!/^0x[0-9a-fA-F]{64}$/.test(k)) {
          console.error(`❌ ${label} is not a 0x + 64-hex private key`);
          process.exit(1);
        }
        console.log(`${label} ${privateKeyToAccount(k).address}`);
      });
    }'
)"
unfunded=0
while read -r label addr; do
  [ -n "$label" ] || continue
  balance="$(fork_result "$(fork_rpc "$RPC" eth_getBalance "[\"$addr\",\"latest\"]")")"
  if [ -z "$balance" ] || [ "$balance" = "0x0" ]; then
    echo "❌ $label $addr has no ETH on the fork — run \`pnpm fund:local\` first" >&2
    unfunded=1
  else
    echo "✓ $label $addr has gas"
  fi
done <<EOF
$addresses
EOF
[ "$unfunded" -eq 0 ] || exit 1

# Key handoff (see the header). The EXIT trap removes the temp dir only if
# this script dies before the exec below; a successful exec skips it, and the
# child removes the file and the dir itself.
umask 077
RUN_DIR="$(mktemp -d "${TMPDIR:-/tmp}/verex-alto.XXXXXX")"
trap 'rm -rf "$RUN_DIR"' EXIT
ENV_FILE="$RUN_DIR/alto.env"
printf 'ALTO_EXECUTOR_PRIVATE_KEYS=%q\nALTO_UTILITY_PRIVATE_KEY=%q\n' "$executor_keys" "$utility_key" >"$ENV_FILE"
unset executor_keys utility_key

# The clean child: $1 key file, $2 its temp dir, $3 run|dry-run, then the
# command to exec. Only non-secret values are ever in its argv.
read -r -d '' CHILD <<'SH' || true
set -eu
env_file=$1 run_dir=$2 mode=$3
shift 3
trap 'rm -f "$env_file"; rmdir "$run_dir" 2>/dev/null || true' EXIT
set -a
. "$env_file"
set +a
rm -f "$env_file"
rmdir "$run_dir"
trap - EXIT
cd /
if [ "$mode" = dry-run ]; then
  if [ -e "$env_file" ] || [ -e "$run_dir" ]; then
    echo "❌ dry run: the key file or its temp dir is still on disk" >&2
    exit 1
  fi
  echo "ALTO_DRY_RUN=1 — Alto NOT started. The key file and its temp dir are already deleted."
  echo "  would exec, from $(pwd):"
  printf '   '; printf ' %q' "$@"; echo
  echo "  with only these environment names (values not shown): $(compgen -e | sort | tr '\n' ' ')"
  exit 0
fi
exec "$@"
SH

echo "⚠ Alto $ALTO_VERSION binds 0.0.0.0 (hard-coded): :$PORT, debug endpoints included, is reachable from the LAN and Tailscale while it runs."
echo "  Run it only during smart-wallets WP14, and stop it (Ctrl-C) afterwards."
if [ "$MODE" = dry-run ]; then
  echo "▶ dry run: all checks passed; handing the keys to the clean child, which will NOT start Alto."
else
  echo "▶ Alto $ALTO_VERSION listening on 0.0.0.0:$PORT (reach it at http://127.0.0.1:$PORT) → $RPC (EntryPoint v0.7, safe mode off)."
fi
exec env -i PATH="$PATH" HOME="$HOME" DOTENV_CONFIG_PATH=/dev/null \
  "$BASH" -c "$CHILD" aa-local-alto "$ENV_FILE" "$RUN_DIR" "$MODE" \
  npx -y "@pimlico/alto@$ALTO_VERSION" \
  --rpc-url "$RPC" \
  --entrypoints "$ENTRY_POINT_07" \
  --safe-mode false \
  --port "$PORT" \
  --enable-cors \
  --enable-debug-endpoints \
  --log-level info
