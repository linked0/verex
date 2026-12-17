#!/usr/bin/env bash
# verex — give the ten UMA voter wallets (#11–#20) test UMA and gas on the local
# Sepolia fork (anvil :8545).
#
# For each wallet:
#   1. removes the 7702 delegate real Sepolia has on it (these keys are public,
#      so strangers have delegated them; with that code in place the wallet
#      can't receive Yes/No tokens);
#   2. sets its balance to 100 ETH for gas;
#   3. tops it up to 10,000 UMA from the test token's owner, who holds about
#      3 million. The fork comes with the token; nothing is minted or deployed.
# Safe to re-run: a wallet that already has 10,000 UMA or more gets none.
#
# Steps 1 and 2 are anvil cheat calls, and step 3 impersonates the owner, so no
# key is used and nothing here can be replayed on real Sepolia.
#
# The tokens live on the fork, so scripts/reset.sh keeps them. A brand-new fork
# starts without them: run this again.
#
# Usage:  pnpm fund:voters
#         FORK_RPC_URL=http://127.0.0.1:8545 scripts/fund-uma-voters.sh
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
# shellcheck source=fork-guard.sh
source "$ROOT/scripts/fork-guard.sh"

RPC="${FORK_RPC_URL:-$FORK_GUARD_DEFAULT_RPC}"
UMA=0xc00F1d7E535D83404587437738974A8762bE266a # UMA's test token on Sepolia
TARGET=10000000000000000000000                 # 10,000 UMA (18 decimals)
GAS_HEX=0x56BC75E2D63100000                    # 100 ETH

# Wallets #11–#20 of anvil's public mnemonic. Keys: /docs/how-to on the site.
VOTERS="
0x71bE63f3384f5fb98995898A86B02Fb2426c5788
0xFABB0ac9d68B0B445fB7357272Ff202C5651694a
0x1CBd3b2770909D4e10f157cABC84C7264073C9Ec
0xdF3e18d64BC6A983f673Ab319CCaE4f1a57C7097
0xcd3B766CCDd6AE721141F452C550Ca635964ce71
0x2546BcD3c84621e976D8185a91A922aE77ECEc30
0xbDA5747bFD65F08deb54cb465eB87D40e51B197E
0xdD2FD4581271e230360230F9337D5c0430Bf44C0
0x8626f6940E2eb28930eFb4CeF49B2d1F2C9C1199
0x09DB0a93B389bEF724429898f539AEB7ac2Dd55f
"

fork_guard "$RPC" || exit 1

uma_of() { cast call --rpc-url "$RPC" "$UMA" 'balanceOf(address)(uint256)' "$1" | cut -d' ' -f1; }

# Role 0 of UMA's token is its owner, who holds the unstaked supply.
OWNER="$(cast call --rpc-url "$RPC" "$UMA" 'getMember(uint256)(address)' 0)"
cast rpc --rpc-url "$RPC" anvil_impersonateAccount "$OWNER" >/dev/null
trap 'cast rpc --rpc-url "$RPC" anvil_stopImpersonatingAccount "$OWNER" >/dev/null' EXIT

echo "▶ funding 10 UMA voters on $RPC"
n=0
for addr in $VOTERS; do
  n=$((n + 1))
  cast rpc --rpc-url "$RPC" anvil_setCode "$addr" 0x >/dev/null
  cast rpc --rpc-url "$RPC" anvil_setBalance "$addr" "$GAS_HEX" >/dev/null
  short="$(echo "d = $TARGET - $(uma_of "$addr"); if (d > 0) d else 0" | bc)"
  if [ "$short" != 0 ]; then
    cast send --rpc-url "$RPC" --unlocked --from "$OWNER" "$UMA" 'transfer(address,uint256)' "$addr" "$short" >/dev/null
  fi
  printf '  UMA Voter %-2s (#%s)  %s  %s UMA\n' "$n" "$((n + 10))" "$addr" "$(cast from-wei "$(uma_of "$addr")")"
done
