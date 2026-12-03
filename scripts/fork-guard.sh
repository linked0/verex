#!/usr/bin/env bash
# verex — fork guard (smart-wallets spec T16, §8 item 27).
#
# Every script that SENDS anything to the local Sepolia fork runs this first.
# The fork shares chain id 11155111 with real Sepolia, and the deployed
# contracts (exchange, DM, EntryPoint, Safe singletons) also have code on real
# Sepolia — so "the chain id is right" or "the exchange has code" is NOT a
# guard. All three checks must pass:
#   1. the whole RPC URL is a bare loopback origin:
#        ^https?://(127\.0\.0\.1|localhost|\[::1\])(:[0-9]+)?/?$
#      No userinfo, path, query or fragment, so a URL such as
#      'http://evil.com#@127.0.0.1:8545' (curl would connect to evil.com) is
#      refused before any request is made;
#   2. eth_chainId == 0xaa36a7 (11155111);
#   3. web3_clientVersion starts with "anvil/".
#
# Use it either way:
#   source scripts/fork-guard.sh; fork_guard "$RPC" || exit 1
#   scripts/fork-guard.sh [rpc-url]        # exit 0 = ok, 1 = refused
#   scripts/fork-guard.sh --self-test      # offline tests of check 1, no network
# The default RPC is $FORK_RPC_URL, else http://127.0.0.1:8545.
# It only reads (two JSON-RPC calls); it never sends a transaction.
#
# A reimplementation (say, in TypeScript) must match the same regex against
# the raw URL string, not cut the host out with string surgery.

FORK_GUARD_DEFAULT_RPC="http://127.0.0.1:8545"
FORK_GUARD_CHAIN_ID="0xaa36a7"
FORK_GUARD_URL_RE='^https?://(127\.0\.0\.1|localhost|\[::1\])(:[0-9]+)?/?$'

# fork_rpc <url> <method> [params-json] → prints the raw JSON-RPC response.
# --globoff: no curl URL globbing; --noproxy '*': always connect straight to
# the loopback host, never through an http(s)_proxy that could answer for it.
fork_rpc() {
  curl -s --globoff --noproxy '*' --max-time 5 -X POST -H 'content-type: application/json' "$1" \
    -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"$2\",\"params\":${3:-[]}}"
}

# fork_result <json> → prints the string "result" field (empty if absent).
fork_result() {
  printf '%s' "$1" | sed -n 's/.*"result":"\([^"]*\)".*/\1/p'
}

# fork_url_ok <url> → status 0 only if the whole URL matches FORK_GUARD_URL_RE.
fork_url_ok() {
  [[ "$1" =~ $FORK_GUARD_URL_RE ]]
}

fork_guard() {
  local url="${1:-${FORK_RPC_URL:-$FORK_GUARD_DEFAULT_RPC}}"
  local chain version

  # The refused URL is not echoed: a remote RPC URL often carries an API key.
  if ! fork_url_ok "$url"; then
    echo "❌ fork guard: the RPC URL is not a bare loopback origin — refusing to send" >&2
    echo "   allowed: http(s)://127.0.0.1, localhost or [::1], an optional :port and '/'; no userinfo, path, query or fragment" >&2
    return 1
  fi

  chain="$(fork_result "$(fork_rpc "$url" eth_chainId)")"
  if [ -z "$chain" ]; then
    echo "❌ fork guard: no answer to eth_chainId from $url (is anvil :8545 up?)" >&2
    return 1
  fi
  if [ "$(printf '%s' "$chain" | tr 'A-F' 'a-f')" != "$FORK_GUARD_CHAIN_ID" ]; then
    echo "❌ fork guard: eth_chainId is $chain, expected $FORK_GUARD_CHAIN_ID (Sepolia fork)" >&2
    return 1
  fi

  version="$(fork_result "$(fork_rpc "$url" web3_clientVersion)")"
  case "$version" in
    anvil/*) ;;
    *) echo "❌ fork guard: web3_clientVersion is '${version:-<none>}', not anvil/* — refusing to send" >&2; return 1 ;;
  esac

  echo "✓ fork guard: $url is $version, chain $chain"
}

# _fork_guard_stubbed_run → self-test helper; call it only inside $( … ), so
# its fork_rpc stub (answers exactly like the fork, marks every call on
# stderr) lives and dies in that subshell.
_fork_guard_stubbed_run() {
  local u r
  fork_rpc() {
    echo "STUB_FORK_RPC_CALLED" >&2
    case "$2" in
      eth_chainId) printf '{"jsonrpc":"2.0","id":1,"result":"0xaa36a7"}' ;;
      web3_clientVersion) printf '{"jsonrpc":"2.0","id":1,"result":"anvil/v1.6.0"}' ;;
    esac
  }
  for u in "http://evil.com#@127.0.0.1:8545" "http://evil.com?x=@127.0.0.1:8545"; do
    if r="$(fork_guard "$u" 2>&1)"; then echo "FAIL  guard   $u passed the stubbed anvil"
    elif [[ "$r" == *STUB_FORK_RPC_CALLED* ]]; then echo "FAIL  guard   $u was probed before it was refused"
    else echo "ok    guard   $u refused with no request"; fi
  done
  # Control: through a good URL the same stub is reached and passes.
  if r="$(fork_guard "http://127.0.0.1:8545" 2>&1)" && [[ "$r" == *STUB_FORK_RPC_CALLED* ]]; then
    echo "ok    guard   http://127.0.0.1:8545 reaches the stub and passes (control)"
  else
    echo "FAIL  guard   http://127.0.0.1:8545 did not pass the stubbed anvil (control)"
  fi
}

# fork_guard_self_test → checks the URL rule offline; exit status = failures > 0.
fork_guard_self_test() {
  local u out passed=0 failed=0
  local accept=(
    "http://127.0.0.1:8545"
    "http://127.0.0.1:8545/"
    "https://127.0.0.1:8545"
    "http://127.0.0.1"
    "http://localhost:8545"
    "http://localhost:8545/"
    "http://[::1]:8545"
  )
  local refuse=(
    "http://evil.com#@127.0.0.1:8545"
    "http://evil.com?x=@127.0.0.1:8545"
    "http://evil.com/#@127.0.0.1:8545"
    "http://evil.com/?x=@127.0.0.1:8545"
    "http://127.0.0.1:8545#@evil.com"
    "http://127.0.0.1:8545?x=@evil.com"
    "http://127.0.0.1:8545/#frag"
    "http://127.0.0.1:8545/?x=1"
    "http://127.0.0.1@evil.example.com:8545"
    "http://user@127.0.0.1:8545"
    "http://user:pw@127.0.0.1:8545"
    "http://evil.com\\@127.0.0.1:8545"
    "http://127.0.0.1:8545@evil.example"
    "http://127.0.0.1.evil.example:8545"
    "http://localhost.evil.example:8545"
    "http://127.0.0.1:8545/rpc"
    "http://127.0.0.1%2f@evil.example"
    "http://127.0.0.2:8545"
    "http://127.1:8545"
    "http://2130706433:8545"
    "http://0x7f000001:8545"
    "http://[::ffff:127.0.0.1]:8545"
    "http://[::1]@evil.example:8545"
    "http://127.0.0.1:"
    "http://127.0.0.1:8545:80"
    "http://{127.0.0.1,evil.example}:8545"
    "https://ethereum-sepolia-rpc.publicnode.com"
    "ws://127.0.0.1:8545"
    "127.0.0.1:8545"
    " http://127.0.0.1:8545"
    "http://127.0.0.1:8545 "
    $'http://127.0.0.1:8545\nhttp://evil.example'
    ""
  )

  for u in "${accept[@]}"; do
    if fork_url_ok "$u"; then passed=$((passed + 1)); echo "ok    accept  $(printf '%q' "$u")"
    else failed=$((failed + 1)); echo "FAIL  accept  $(printf '%q' "$u") was refused"; fi
  done
  for u in "${refuse[@]}"; do
    if fork_url_ok "$u"; then failed=$((failed + 1)); echo "FAIL  refuse  $(printf '%q' "$u") was accepted"
    else passed=$((passed + 1)); echo "ok    refuse  $(printf '%q' "$u")"; fi
  done

  # End to end through fork_guard (stubbed, see below): the '#@' and '?x=@'
  # forms must be refused before any request.
  out="$(_fork_guard_stubbed_run)"
  echo "$out"
  passed=$((passed + $(printf '%s\n' "$out" | grep -c '^ok ' || true)))
  failed=$((failed + $(printf '%s\n' "$out" | grep -c '^FAIL ' || true)))

  echo "fork guard self-test: $passed passed, $failed failed"
  [ "$failed" -eq 0 ]
}

# Run directly (not sourced): check and exit with the result.
if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  case "${1:-}" in
    --self-test) fork_guard_self_test; exit $? ;;
  esac
  fork_guard "${1:-}"
  exit $?
fi
