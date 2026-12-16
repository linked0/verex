#!/usr/bin/env bash
# Fetch the Solidity libraries of the isolated `aa` foundry profile into
# packages/contracts/lib-aa/ (gitignored). Smart wallets WP2, see
# docs/tasks/details/dec-02-smart-wallets-spec.md (WP2 and §8 item 12).
#
#   lib-aa/account-abstraction  eth-infinitism/account-abstraction  v0.7.0
#   lib-aa/oz-v5                OpenZeppelin/openzeppelin-contracts v5.0.2
#
# Each one is a shallow clone of the pinned tag, checked against the pinned
# commit, with .git removed: plain folders, no submodule, so the repo's
# .gitmodules and packages/contracts/foundry.lock are never touched, and the
# default foundry profile never sees these libraries.
#
# Usage:  scripts/aa-libs.sh            # fetch what is missing, skip what is pinned
#         scripts/aa-libs.sh --force    # re-fetch both, replacing the folders
# Then:   cd packages/contracts && FOUNDRY_PROFILE=aa forge build
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEST="$ROOT/packages/contracts/lib-aa"

FORCE=0
case "${1:-}" in
  "") ;;
  --force) FORCE=1 ;;
  *) echo "usage: $0 [--force]" >&2; exit 2 ;;
esac

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

# fetch <folder> <git url> <tag> <expected commit> <file that must exist>
fetch() {
  local name="$1" url="$2" tag="$3" sha="$4" probe="$5"
  local target="$DEST/$name" pin="$url $tag $sha"

  if [[ -f "$target/.aa-lib-pin" && "$(cat "$target/.aa-lib-pin")" == "$pin" && $FORCE -eq 0 ]]; then
    echo "lib-aa/$name: already at $tag ($sha)"
    return
  fi
  if [[ -e "$target" && $FORCE -eq 0 ]]; then
    echo "error: lib-aa/$name exists but is not pinned to $tag; re-run with --force to replace it" >&2
    exit 1
  fi

  echo "lib-aa/$name: fetching $url@$tag"
  git clone --quiet --depth 1 --single-branch --branch "$tag" \
    -c advice.detachedHead=false "$url" "$TMP/$name"
  local got
  got="$(git -C "$TMP/$name" rev-parse HEAD)"
  if [[ "$got" != "$sha" ]]; then
    echo "error: $url tag $tag resolved to $got, expected $sha" >&2
    exit 1
  fi
  rm -rf "$TMP/$name/.git"
  [[ -f "$TMP/$name/$probe" ]] || { echo "error: $name@$tag has no $probe" >&2; exit 1; }
  printf '%s' "$pin" > "$TMP/$name/.aa-lib-pin"

  mkdir -p "$DEST"
  rm -rf "$target"
  mv "$TMP/$name" "$target"
  echo "lib-aa/$name: $tag ($sha)"
}

fetch account-abstraction https://github.com/eth-infinitism/account-abstraction.git \
  v0.7.0 7af70c8993a6f42973f520ae0752386a5032abe7 contracts/samples/VerifyingPaymaster.sol
fetch oz-v5 https://github.com/OpenZeppelin/openzeppelin-contracts.git \
  v5.0.2 dbb6104ce834628e473d2173bbc9d47f81a9eec3 contracts/utils/cryptography/MessageHashUtils.sol
