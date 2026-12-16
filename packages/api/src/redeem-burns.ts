// How a split redeem divided between Yes and No, read from its receipt.
//
// `PayoutRedemption` carries only the total. For a winner that is enough: the
// total is the winning side's. For an UMA "Unresolvable" market ([1, 1], every
// token pays 50¢) it is not: 10 No bought for 6 jUSD and redeemed for 5 was
// recorded on Yes, so the history showed +5 where the truth is −1 (review of
// PR #30, 2026-12-02).
//
// The same receipt does say it: `redeemPositions` burns each held side with
// its own ERC-1155 `TransferSingle` to the zero address, before it emits
// `PayoutRedemption`. A merge burns with `TransferBatch`, so one in the same
// transaction (a smart account's batch) is not counted.
//
// `redemptionOf` is the other direction, for a demo wallet: the API sends that
// redeem itself, so it knows the holdings and works out what each side pays.
//
// Pure: no database and no chain, so the tests need neither.
import { getAddress, parseAbi, parseEventLogs, zeroAddress, type Address, type Log } from "viem";

const transferSingleAbi = parseAbi([
  "event TransferSingle(address indexed operator, address indexed from, address indexed to, uint256 id, uint256 value)",
]);

/// What `tokens` (6 decimals) of one outcome pay when a resolved market is
/// redeemed: $1 each for the winner, 0 for the loser. With no winner (UMA
/// "Unresolvable") each side pays 50¢, rounded down as the CTF does.
export function redemptionOf(
  resolvedOutcomeId: string | null,
  outcomeId: string,
  tokens: bigint,
): { price: number; paid: bigint } {
  if (!resolvedOutcomeId) return { price: 0.5, paid: tokens / 2n };
  return resolvedOutcomeId === outcomeId ? { price: 1, paid: tokens } : { price: 0, paid: 0n };
}

export interface SplitSide {
  outcomeId: string;
  /// Outcome tokens burned (6 decimals).
  burned: bigint;
  /// jUSD this side paid (6 decimals): half its tokens, rounded down as the CTF does.
  paid: bigint;
}

/// One entry per outcome the redemption at `redemptionLogIndex` burned, or
/// null when those burns don't add up to `payout`: the redemption was then not
/// of this market's jUSD positions, and there is nothing true to record.
export function splitSides(args: {
  logs: Log[];
  ctf: Address;
  holder: Address;
  redemptionLogIndex: number;
  payout: bigint;
  outcomes: { id: string; tokenId: string }[];
}): SplitSide[] | null {
  const burns = parseEventLogs({
    abi: transferSingleAbi,
    logs: args.logs.filter((l) => getAddress(l.address) === getAddress(args.ctf)),
  }).filter(
    (e) =>
      e.logIndex < args.redemptionLogIndex &&
      getAddress(e.args.from) === getAddress(args.holder) &&
      e.args.to === zeroAddress,
  );
  const sides = args.outcomes
    .map((o) => {
      const burned = burns.filter((e) => e.args.id === BigInt(o.tokenId)).reduce((sum, e) => sum + e.args.value, 0n);
      return { outcomeId: o.id, burned, paid: burned / 2n };
    })
    .filter((s) => s.burned > 0n);
  return sides.reduce((sum, s) => sum + s.paid, 0n) === args.payout ? sides : null;
}
