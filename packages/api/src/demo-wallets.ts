// Which wallet indexes a request may act as.
//
// #1-9 are the demo wallets every environment has. #11-20 are the ten UMA
// voters: demo wallets that also hold UMA test tokens, so a dispute has a jury
// that isn't the traders themselves. They exist only where the node is local,
// because their tokens and gas come from `pnpm fund:voters`, which only works
// on the Sepolia fork. #10 belongs to neither, so voter n is always #(10 + n).

import { IS_LOCAL_NODE } from "./chain";

export const UMA_VOTER_INDEXES: readonly number[] = Array.from({ length: 10 }, (_, i) => 11 + i);

/// The UMA test token on Sepolia (what UMA's Sepolia VotingV2 stakes). A fork
/// of Sepolia has it at the same address; a plain anvil does not.
export const UMA_SEPOLIA_TOKEN = "0xc00F1d7E535D83404587437738974A8762bE266a" as const;

export function isUmaVoter(index: number, local = IS_LOCAL_NODE): boolean {
  return local && UMA_VOTER_INDEXES.includes(index);
}

/// A wallet that may trade, use the faucet, redeem and vote. Never the operator.
export function isDemoWallet(index: number, local = IS_LOCAL_NODE): boolean {
  return (Number.isInteger(index) && index >= 1 && index <= 9) || isUmaVoter(index, local);
}

/// For error messages: what `isDemoWallet` accepts here.
export const DEMO_WALLET_RANGE = IS_LOCAL_NODE ? "1..9 or 11..20" : "1..9";
