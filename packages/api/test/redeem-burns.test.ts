// src/redeem-burns.ts. redemptionOf: what each side of a resolved market pays.
// splitSides: which side of an "Unresolvable" market a redeem burned, from the
// receipt's logs. Logs are encoded here in the shape
// the conditional-tokens contract emits them. No database, no chain.
// Run: `pnpm --filter @verex/api test`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { encodeAbiParameters, encodeEventTopics, parseAbi, zeroAddress, type Address, type Log } from "viem";

import { redemptionOf, splitSides } from "../src/redeem-burns";

const CTF: Address = "0x5CDb61BbEB1251637811776Dc336df5ae6893cE6";
const OTHER_TOKEN: Address = "0xADdFC5A8e081398bC233f26A6616fa98B21F3F38";
const HOLDER: Address = "0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc";
const STRANGER: Address = "0x976EA74026E726554dB657fA54763abd0C3a0aa9";
const OUTCOMES = [
  { id: "yes", tokenId: "11" },
  { id: "no", tokenId: "22" },
];
const REDEMPTION = 100; // the PayoutRedemption's logIndex
const abi = parseAbi([
  "event TransferSingle(address indexed operator, address indexed from, address indexed to, uint256 id, uint256 value)",
  "event TransferBatch(address indexed operator, address indexed from, address indexed to, uint256[] ids, uint256[] values)",
]);
const usd = (n: number) => BigInt(Math.round(n * 1e6));

function log(address: Address, logIndex: number, topics: unknown, data: `0x${string}`): Log {
  return { address, logIndex, topics, data, blockHash: "0x0", blockNumber: 1n, transactionHash: "0x0", transactionIndex: 0, removed: false } as Log;
}
function burn(id: bigint, value: bigint, o: { at?: number; from?: Address; to?: Address; address?: Address } = {}): Log {
  const from = o.from ?? HOLDER;
  return log(
    o.address ?? CTF,
    o.at ?? 1,
    encodeEventTopics({ abi, eventName: "TransferSingle", args: { operator: from, from, to: o.to ?? zeroAddress } }),
    encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }], [id, value]),
  );
}
const split = (logs: Log[], payout: bigint) =>
  splitSides({ logs, ctf: CTF, holder: HOLDER, redemptionLogIndex: REDEMPTION, payout, outcomes: OUTCOMES });

test("a winner pays $1 a token and a loser nothing", () => {
  assert.deepEqual(redemptionOf("yes", "yes", usd(10)), { price: 1, paid: usd(10) });
  assert.deepEqual(redemptionOf("yes", "no", usd(10)), { price: 0, paid: 0n });
});

test("no winner: each side pays 50¢ a token, rounded down", () => {
  assert.deepEqual(redemptionOf(null, "yes", usd(10)), { price: 0.5, paid: usd(5) });
  assert.deepEqual(redemptionOf(null, "no", 3n), { price: 0.5, paid: 1n });
});

test("only No held: the redeem is a No redeem, not a Yes one", () => {
  // The review's example: 10 No, paid 5.
  assert.deepEqual(split([burn(22n, usd(10))], usd(5)), [{ outcomeId: "no", burned: usd(10), paid: usd(5) }]);
});

test("both sides held: one entry each, adding up to the payout", () => {
  assert.deepEqual(split([burn(11n, usd(4)), burn(22n, usd(10), { at: 2 })], usd(7)), [
    { outcomeId: "yes", burned: usd(4), paid: usd(2) },
    { outcomeId: "no", burned: usd(10), paid: usd(5) },
  ]);
});

test("each side is rounded down on its own, as the contract pays it", () => {
  assert.deepEqual(split([burn(11n, 3n), burn(22n, 5n, { at: 2 })], 3n), [
    { outcomeId: "yes", burned: 3n, paid: 1n },
    { outcomeId: "no", burned: 5n, paid: 2n },
  ]);
});

test("other movements in the same transaction are not this redeem's", () => {
  const noise = [
    burn(22n, usd(50), { from: STRANGER }), // someone else's burn
    burn(22n, usd(50), { to: STRANGER }), // a transfer, not a burn
    burn(33n, usd(50)), // another market's token
    burn(22n, usd(50), { address: OTHER_TOKEN }), // another contract
    burn(22n, usd(50), { at: REDEMPTION + 1 }), // a later redeem
    log(
      CTF,
      3,
      encodeEventTopics({ abi, eventName: "TransferBatch", args: { operator: HOLDER, from: HOLDER, to: zeroAddress } }),
      encodeAbiParameters([{ type: "uint256[]" }, { type: "uint256[]" }], [[11n, 22n], [usd(50), usd(50)]]),
    ), // a merge
  ];
  assert.deepEqual(split([...noise, burn(22n, usd(10), { at: 4 })], usd(5)), [
    { outcomeId: "no", burned: usd(10), paid: usd(5) },
  ]);
});

test("burns that don't make the payout: null, so nothing is recorded", () => {
  assert.equal(split([], usd(5)), null);
  assert.equal(split([burn(22n, usd(10))], usd(10)), null);
});
