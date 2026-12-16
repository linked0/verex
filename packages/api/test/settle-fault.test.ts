// Whose fault is a failed fill (settle-fault.ts): the classification table,
// the revert detector, the taker's status after a give-back (with the
// crossing check), the non-retryable error the worker fails at once, the
// per-fill send/resume rule with injected clients (the hash is recorded
// before the broadcast, Wave 3F), the local presign with a real viem wallet
// on a throwaway key and a fake node, and onFailed's per-fill decision. No
// database, no chain: the crossing query's SQL itself runs in
// test/order-cancel.db.test.ts.
// Run: `pnpm --filter @verex/api test`.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  TransactionNotFoundError,
  TransactionReceiptNotFoundError,
  createWalletClient,
  custom,
  defineChain,
  encodeFunctionData,
  keccak256,
  parseAbi,
  parseTransaction,
  recoverTransactionAddress,
  toHex,
  type Hex,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

import {
  NonRetryableSettleError,
  ONFAILED_READ_TIMEOUT_MS,
  REMAINDER_CROSSES_REASON,
  classifyFillFailure,
  isOrderOwnRevert,
  isRevertError,
  onFailedFillAction,
  presignTransaction,
  priorFillTx,
  readPriorFillTx,
  remainderCrossesBook,
  settleFillTx,
  takerStatusAfterGiveBack,
  type FillFailureFacts,
  type FillTxReader,
  type PreparedFillTx,
} from "../src/settle-fault";

const ALL_OK: FillFailureFacts = {
  makerValid: true,
  takerValid: true,
  makerReceiveOk: true,
  takerReceiveOk: true,
  makerFundsOk: true,
  takerFundsOk: true,
  transient: false,
};

const fault = (over: Partial<FillFailureFacts>) => classifyFillFailure({ ...ALL_OK, ...over }).fault;

test("the classification table", () => {
  const rows: [Partial<FillFailureFacts>, string][] = [
    // transient wins over everything: it says nothing about either order
    [{ transient: true }, "transient"],
    [{ transient: true, makerValid: false, takerValid: false }, "transient"],
    // maker faults
    [{ makerValid: false }, "maker"],
    [{ makerReceiveOk: false }, "maker"],
    [{ makerFundsOk: false }, "maker"],
    // the maker is checked first: a broken maker fails every later taker too
    [{ makerValid: false, takerValid: false }, "maker"],
    [{ makerFundsOk: false, takerReceiveOk: false }, "maker"],
    // taker faults
    [{ takerValid: false }, "taker"],
    [{ takerReceiveOk: false }, "taker"],
    [{ takerFundsOk: false }, "taker"],
    // nothing explains it
    [{}, "unknown"],
  ];
  for (const [over, want] of rows) {
    assert.equal(fault(over), want, JSON.stringify(over));
  }
});

test("an agent order whose cap does not cover the fill is that order's fault", () => {
  const rows: [Partial<FillFailureFacts>, string][] = [
    [{ makerCapOk: false }, "maker"],
    [{ takerCapOk: false }, "taker"],
    [{ makerCapOk: false, takerCapOk: false }, "maker"],
    [{ makerCapOk: true, takerCapOk: true }, "unknown"],
    // an order without an agent has no such fact
    [{ makerCapOk: undefined, takerCapOk: undefined }, "unknown"],
    [{ transient: true, takerCapOk: false }, "transient"],
    // the maker's other facts still come first, and a taker's cap never hides them
    [{ makerFundsOk: false, takerCapOk: false }, "maker"],
  ];
  for (const [over, want] of rows) assert.equal(fault(over), want, JSON.stringify(over));
  assert.match(classifyFillFailure({ ...ALL_OK, takerCapOk: false }).reason, /cap on the taker's agent/);
  assert.match(classifyFillFailure({ ...ALL_OK, makerCapOk: false }).reason, /cap on the maker's agent/);
});

test("the reason names the side and carries the decoded revert", () => {
  const v = classifyFillFailure({ ...ALL_OK, makerValid: false, makerError: "InvalidNonce" });
  assert.equal(v.fault, "maker");
  assert.match(v.reason, /maker order is no longer valid \(InvalidNonce\)/);
  assert.match(classifyFillFailure({ ...ALL_OK, makerReceiveOk: false }).reason, /onERC1155Received/);
  assert.match(classifyFillFailure({ ...ALL_OK, takerFundsOk: false }).reason, /taker balance or approval/);
});

test("only an order's own validateOrder reverts count against it", () => {
  for (const name of ["InvalidSignature", "InvalidNonce", "OrderExpired", "OrderFilledOrCancelled"]) {
    assert.equal(isOrderOwnRevert(name), true, name);
  }
  // The same for both sides: an operator/config problem, not the maker's.
  for (const name of ["InvalidTokenId", "Paused", "NotOperator", "FeeTooHigh", "execution reverted"]) {
    assert.equal(isOrderOwnRevert(name), false, name);
  }
});

test("isRevertError: reverts vs transient failures", () => {
  // viem's simulateContract shape: ContractFunctionExecutionError ← ContractFunctionRevertedError
  const reverted = Object.assign(new Error("matchOrders reverted"), {
    name: "ContractFunctionExecutionError",
    cause: Object.assign(new Error("reverted"), { name: "ContractFunctionRevertedError" }),
  });
  assert.equal(isRevertError(reverted), true);
  assert.equal(isRevertError(Object.assign(new Error("x"), { name: "ExchangeRevertError" })), true);
  assert.equal(isRevertError(Object.assign(new Error("mined, reverted"), { revert: true })), true);

  const http = Object.assign(new Error("HTTP request failed"), {
    name: "ContractFunctionExecutionError",
    cause: Object.assign(new Error("fetch failed"), { name: "HttpRequestError" }),
  });
  assert.equal(isRevertError(http), false);
  assert.equal(isRevertError(new Error("nonce too low")), false);
  assert.equal(isRevertError(undefined), false);
});

test("NonRetryableSettleError: retryable is false, fault and maker id travel with it", () => {
  const e = new NonRetryableSettleError("taker", "settlement fault: taker …", "cmmaker");
  assert.equal(e.retryable, false);
  assert.equal(e.fault, "taker");
  assert.equal(e.makerOrderId, "cmmaker");
  assert.equal(e.message, "settlement fault: taker …");
  assert.ok(e instanceof Error);
});

test("taker after a maker-fault give-back: a limit order's remainder rests again", () => {
  const limit = { hasSignedOrder: true, cancelRequested: false, crossesBook: false };
  assert.deepEqual(takerStatusAfterGiveBack({ ...limit, status: "FILLED", size: 10, sizeFilled: 6 }), {
    status: "PARTIALLY_FILLED",
  });
  assert.deepEqual(takerStatusAfterGiveBack({ ...limit, status: "FILLED", size: 10, sizeFilled: 0 }), { status: "OPEN" });
  assert.deepEqual(
    takerStatusAfterGiveBack({ ...limit, status: "PARTIALLY_FILLED", size: "10.000000", sizeFilled: "0.000000" }),
    { status: "OPEN" },
  );
  // float dust left by the decrement still counts as nothing filled
  assert.deepEqual(takerStatusAfterGiveBack({ ...limit, status: "FILLED", size: 10, sizeFilled: 1e-9 }), {
    status: "OPEN",
  });
  // nothing left to rest (another fill still covers it): stays FILLED
  assert.deepEqual(takerStatusAfterGiveBack({ ...limit, status: "FILLED", size: 10, sizeFilled: 10 }), {
    status: "FILLED",
  });
});

test("taker after a give-back: a remainder that would cross the book is cancelled with a reason", () => {
  const crossing = { hasSignedOrder: true, cancelRequested: false, crossesBook: true };
  const cancelled = { status: "CANCELLED", cancelReason: REMAINDER_CROSSES_REASON };
  // partly filled or not at all: it would rest crossed, so it is cancelled
  assert.deepEqual(takerStatusAfterGiveBack({ ...crossing, status: "FILLED", size: 10, sizeFilled: 6 }), cancelled);
  assert.deepEqual(takerStatusAfterGiveBack({ ...crossing, status: "FILLED", size: 10, sizeFilled: 0 }), cancelled);
  assert.deepEqual(takerStatusAfterGiveBack({ ...crossing, status: "PARTIALLY_FILLED", size: 10, sizeFilled: 1e-9 }), cancelled);
  assert.match(REMAINDER_CROSSES_REASON, /maker fault: remainder not re-matched/);
  // nothing left to rest: crossing doesn't matter
  assert.deepEqual(takerStatusAfterGiveBack({ ...crossing, status: "FILLED", size: 10, sizeFilled: 10 }), { status: "FILLED" });
  // the owner's own cancel and an IOC keep no fault reason, crossing or not
  assert.deepEqual(
    takerStatusAfterGiveBack({ ...crossing, cancelRequested: true, status: "FILLED", size: 10, sizeFilled: 6 }),
    { status: "CANCELLED" },
  );
  assert.deepEqual(
    takerStatusAfterGiveBack({ ...crossing, hasSignedOrder: false, status: "FILLED", size: 10, sizeFilled: 6 }),
    { status: "CANCELLED" },
  );
  // already closed: left alone
  assert.equal(takerStatusAfterGiveBack({ ...crossing, status: "CANCELLED", size: 10, sizeFilled: 6 }), null);
});

test("taker after a give-back: IOC, cancel-requested and closed orders", () => {
  const row = { size: 5, sizeFilled: 3, crossesBook: false };
  // A market (IOC) order never rests: no stored signature → CANCELLED.
  assert.deepEqual(
    takerStatusAfterGiveBack({ ...row, status: "FILLED", hasSignedOrder: false, cancelRequested: false }),
    { status: "CANCELLED" },
  );
  // Its owner asked to cancel while the fill was pending.
  assert.deepEqual(
    takerStatusAfterGiveBack({ ...row, status: "FILLED", hasSignedOrder: true, cancelRequested: true }),
    { status: "CANCELLED" },
  );
  // Already closed: left alone.
  assert.equal(
    takerStatusAfterGiveBack({ ...row, status: "CANCELLED", hasSignedOrder: true, cancelRequested: false }),
    null,
  );
  assert.equal(
    takerStatusAfterGiveBack({ ...row, sizeFilled: 0, status: "EXPIRED", hasSignedOrder: true, cancelRequested: false }),
    null,
  );
});

test("remainderCrossesBook: binds the taker id and exchange A, true only when a row comes back", async () => {
  const LEGACY = "0x5CDb61BbEB1251637811776Dc336df5ae6893cE6";
  const seen: { sql: string; values: unknown[] }[] = [];
  const fakeTx = (rows: unknown[]) => ({
    $queryRaw: (async (strings: TemplateStringsArray, ...values: unknown[]) => {
      seen.push({ sql: strings.join("?"), values });
      return rows;
    }) as any,
  });
  assert.equal(await remainderCrossesBook(fakeTx([{ one: 1 }]), "cmtaker", LEGACY), true);
  assert.equal(await remainderCrossesBook(fakeTx([]), "cmtaker", LEGACY), false);
  const { sql, values } = seen[0]!;
  assert.deepEqual(values, ["cmtaker", LEGACY, LEGACY]);
  // the matcher's filters (book.ts placeOrder), on the taker's own book
  for (const part of [
    `o.status IN ('OPEN', 'PARTIALLY_FILLED')`,
    `o.side <> t.side`,
    `lower(o."maker") <> lower(t."maker")`,
    `lower(COALESCE(o."owner", o."maker")) <> lower(COALESCE(t."owner", t."maker"))`,
    `o.price <= t.price`,
    `o.price >= t.price`,
  ]) {
    assert.ok(sql.includes(part), part);
  }
});

// ── settleFillTx / priorFillTx: one fill's send, or the resume of a stored one ──

const H1 = `0x${"a1".repeat(32)}` as const;
const H2 = `0x${"b2".repeat(32)}` as const;

type Receipt = { status: "success" | "reverted" };

/// A fake node. `receipts` are mined txs; `pending` are known, not mined
/// (they mine when waited on); `down` makes every read fail like a dropped
/// RPC. `calls` records each read in order.
function fakeNode(opts: { receipts?: Record<string, Receipt>; pending?: Record<string, Receipt>; down?: boolean } = {}) {
  const receipts: Record<string, Receipt> = { ...(opts.receipts ?? {}) };
  const pending: Record<string, Receipt> = { ...(opts.pending ?? {}) };
  const calls: string[] = [];
  const down = opts.down ?? false;
  const rpcDown = () => Object.assign(new Error("fetch failed"), { name: "HttpRequestError" });
  const client: FillTxReader = {
    async getTransactionReceipt({ hash }) {
      calls.push(`receipt:${hash.slice(0, 4)}`);
      if (down) throw rpcDown();
      const r = receipts[hash];
      if (!r) throw new TransactionReceiptNotFoundError({ hash });
      return r;
    },
    async getTransaction({ hash }) {
      calls.push(`tx:${hash.slice(0, 4)}`);
      if (down) throw rpcDown();
      if (!receipts[hash] && !pending[hash]) throw new TransactionNotFoundError({ hash });
      return { hash };
    },
    async waitForTransactionReceipt({ hash }) {
      calls.push(`wait:${hash.slice(0, 4)}`);
      if (down) throw rpcDown();
      if (pending[hash]) {
        receipts[hash] = pending[hash]!;
        delete pending[hash];
      }
      const r = receipts[hash];
      if (!r) throw Object.assign(new Error("timed out"), { name: "WaitForTransactionReceiptTimeoutError" });
      return r;
    },
  };
  return { calls, receipts, pending, client };
}

/// prepare() fakes that log into the node's call list: "prepare" when the
/// tx is simulated and signed (nothing sent), "broadcast" when it is sent.
/// `mines` is the receipt the node gives the tx once it is broadcast (and
/// never before). `fail` makes prepare throw; `broadcastFails` makes the
/// broadcast throw, after (`reached: true`) or without the node getting it.
function sender(
  node: ReturnType<typeof fakeNode>,
  opts: { hash?: `0x${string}`; mines?: Receipt; fail?: unknown; broadcastFails?: { reached: boolean } } = {},
) {
  let prepares = 0;
  let broadcasts = 0;
  return {
    get prepares() {
      return prepares;
    },
    get broadcasts() {
      return broadcasts;
    },
    prepare: async (): Promise<PreparedFillTx> => {
      prepares++;
      node.calls.push("prepare");
      if (opts.fail) throw opts.fail;
      const hash = opts.hash ?? H2;
      return {
        hash,
        broadcast: async () => {
          broadcasts++;
          node.calls.push("broadcast");
          const reached = opts.broadcastFails ? opts.broadcastFails.reached : true;
          if (reached) {
            if (opts.mines) node.receipts[hash] = opts.mines;
            else node.pending[hash] = { status: "success" };
          }
          if (opts.broadcastFails) throw Object.assign(new Error("fetch failed"), { name: "HttpRequestError" });
          return hash;
        },
      };
    },
  };
}

function recorder(node: ReturnType<typeof fakeNode>, fail = false) {
  const stored: string[] = [];
  return {
    stored,
    record: async (h: `0x${string}`) => {
      node.calls.push("record");
      if (fail) throw new Error("db down");
      stored.push(h);
    },
  };
}

const simulationRevert = () =>
  Object.assign(new Error("matchOrders reverted"), {
    name: "ContractFunctionExecutionError",
    cause: Object.assign(new Error("reverted"), { name: "ContractFunctionRevertedError" }),
  });

test("settleFillTx: no stored hash → prepare, record the hash, THEN broadcast, then wait", async () => {
  const node = fakeNode();
  const s = sender(node, { mines: { status: "success" } });
  const r = recorder(node);
  const out = await settleFillTx({ client: node.client, storedHash: undefined, prepare: s.prepare, record: r.record });
  assert.deepEqual(out, { outcome: "settled", txHash: H2, resumed: false });
  assert.deepEqual(node.calls, ["prepare", "record", "broadcast", "wait:0xb2"], "the hash is stored before anything is sent");
  assert.deepEqual(r.stored, [H2]);
});

test("settleFillTx: a stored hash that mined → CONFIRMED with no new simulation or send", async () => {
  const node = fakeNode({ receipts: { [H1]: { status: "success" } } });
  const s = sender(node);
  const r = recorder(node);
  const out = await settleFillTx({ client: node.client, storedHash: H1, prepare: s.prepare, record: r.record });
  assert.deepEqual(out, { outcome: "settled", txHash: H1, resumed: true });
  assert.equal(s.prepares, 0);
  assert.deepEqual(node.calls, ["receipt:0xa1"]);
});

test("settleFillTx: a stored hash that mined reverted → classified, not re-sent", async () => {
  const node = fakeNode({ receipts: { [H1]: { status: "reverted" } } });
  const s = sender(node);
  const out = await settleFillTx({ client: node.client, storedHash: H1, prepare: s.prepare, record: recorder(node).record });
  assert.equal(out.outcome, "reverted");
  assert.equal(out.resumed, true);
  assert.equal(out.txHash, H1);
  assert.ok(out.outcome === "reverted" && isRevertError(out.failure), "the failure reads as a revert");
  assert.equal(s.prepares, 0);
});

test("settleFillTx: a stored hash the node doesn't know → settle as before (prepare and send again)", async () => {
  const node = fakeNode();
  const s = sender(node, { hash: H2, mines: { status: "success" } });
  const r = recorder(node);
  const out = await settleFillTx({ client: node.client, storedHash: H1, prepare: s.prepare, record: r.record });
  assert.deepEqual(out, { outcome: "settled", txHash: H2, resumed: false });
  assert.deepEqual(node.calls, ["receipt:0xa1", "tx:0xa1", "prepare", "record", "broadcast", "wait:0xb2"]);
  assert.deepEqual(r.stored, [H2], "the new hash replaces the stale one");
});

test("settleFillTx: a stored hash still pending → waited out, never sent beside", async () => {
  const node = fakeNode({ pending: { [H1]: { status: "success" } } });
  const s = sender(node);
  const out = await settleFillTx({ client: node.client, storedHash: H1, prepare: s.prepare, record: recorder(node).record });
  assert.deepEqual(out, { outcome: "settled", txHash: H1, resumed: true });
  assert.equal(s.prepares, 0);
  assert.deepEqual(node.calls, ["receipt:0xa1", "tx:0xa1", "wait:0xa1"]);
});

test("settleFillTx: the stored hash can't be read (RPC down) → throws to retry, sends nothing", async () => {
  const node = fakeNode({ down: true });
  const s = sender(node);
  await assert.rejects(
    settleFillTx({ client: node.client, storedHash: H1, prepare: s.prepare, record: recorder(node).record }),
    (e: any) => e.name === "HttpRequestError" && e.retryable !== false,
  );
  assert.equal(s.prepares, 0);
});

test("settleFillTx: a malformed stored value is ignored", async () => {
  const node = fakeNode();
  const s = sender(node, { mines: { status: "success" } });
  for (const stored of [null, 42, "0x1234", { hash: H1 }]) {
    node.calls.length = 0;
    const out = await settleFillTx({ client: node.client, storedHash: stored, prepare: s.prepare, record: recorder(node).record });
    assert.equal(out.outcome, "settled");
    assert.equal(node.calls[0], "prepare", JSON.stringify(stored));
  }
});

test("settleFillTx: a simulation revert is returned for classification; anything else throws", async () => {
  const node = fakeNode();
  const r = recorder(node);
  const out = await settleFillTx({
    client: node.client,
    storedHash: undefined,
    prepare: sender(node, { fail: simulationRevert() }).prepare,
    record: r.record,
  });
  assert.equal(out.outcome, "reverted");
  assert.equal(out.txHash, null, "nothing was sent");
  assert.equal(out.resumed, false);
  assert.deepEqual(r.stored, []);

  await assert.rejects(
    settleFillTx({
      client: node.client,
      storedHash: undefined,
      prepare: sender(node, { fail: new Error("nonce too low") }).prepare,
      record: r.record,
    }),
    /nonce too low/,
  );
  assert.ok(!node.calls.includes("broadcast"));
});

test("settleFillTx: a tx that mined reverted after this send → classified with its hash", async () => {
  const node = fakeNode();
  const out = await settleFillTx({
    client: node.client,
    storedHash: undefined,
    prepare: sender(node, { mines: { status: "reverted" } }).prepare,
    record: recorder(node).record,
  });
  assert.equal(out.outcome, "reverted");
  assert.equal(out.txHash, H2);
  assert.ok(out.outcome === "reverted" && isRevertError(out.failure));
});

test("settleFillTx: RPC drops after a mined send → the retry confirms it from the stored hash (no maker blamed)", async () => {
  // Attempt 1: the tx mines, then the receipt wait fails (RPC drop).
  const node = fakeNode();
  const first = sender(node, { hash: H1, mines: { status: "success" } });
  const r = recorder(node);
  node.client.waitForTransactionReceipt = async ({ hash }) => {
    node.calls.push(`wait:${hash.slice(0, 4)}`);
    throw Object.assign(new Error("fetch failed"), { name: "HttpRequestError" });
  };
  await assert.rejects(
    settleFillTx({ client: node.client, storedHash: undefined, prepare: first.prepare, record: r.record }),
    (e: any) => e.name === "HttpRequestError" && e.retryable !== false, // retryable: the worker retries
  );
  assert.deepEqual(r.stored, [H1]);

  // Attempt 2 reads the stored hash first: mined success, so no simulation
  // (which would revert OrderFilledOrCancelled and blame the maker) and no send.
  const second = sender(node);
  const out = await settleFillTx({ client: node.client, storedHash: r.stored[0], prepare: second.prepare, record: r.record });
  assert.deepEqual(out, { outcome: "settled", txHash: H1, resumed: true });
  assert.equal(second.prepares, 0);
});

test("settleFillTx: the record fails → nothing is broadcast, and the error is retryable", async () => {
  const node = fakeNode();
  const s = sender(node, { hash: H1, mines: { status: "success" } });
  await assert.rejects(
    settleFillTx({ client: node.client, storedHash: undefined, prepare: s.prepare, record: recorder(node, true).record }),
    (e: any) => /db down/.test(e.message) && e.retryable !== false && !(e instanceof NonRetryableSettleError),
  );
  assert.equal(s.broadcasts, 0, "a hash that could not be stored is never sent");
  assert.deepEqual(node.calls, ["prepare", "record"]);
  assert.equal(node.receipts[H1], undefined, "nothing reached the node");
});

test("settleFillTx: the broadcast throws but the node got it → the hash is kept and the retry resumes on it", async () => {
  const node = fakeNode();
  const r = recorder(node);
  const first = sender(node, { hash: H1, broadcastFails: { reached: true } });
  await assert.rejects(
    settleFillTx({ client: node.client, storedHash: undefined, prepare: first.prepare, record: r.record }),
    (e: any) => e.name === "HttpRequestError" && e.retryable !== false,
  );
  assert.deepEqual(r.stored, [H1], "recorded before the failed broadcast");
  assert.deepEqual(node.calls, ["prepare", "record", "broadcast"]);

  // The retry finds the tx pending at the node: waited out, nothing sent beside.
  node.calls.length = 0;
  const second = sender(node, { hash: H2 });
  const out = await settleFillTx({ client: node.client, storedHash: r.stored[0], prepare: second.prepare, record: r.record });
  assert.deepEqual(out, { outcome: "settled", txHash: H1, resumed: true });
  assert.equal(second.prepares, 0);
  assert.deepEqual(node.calls, ["receipt:0xa1", "tx:0xa1", "wait:0xa1"]);
});

test("settleFillTx: recorded but never broadcast (crash, or the send never reached the node) → reads as missing, sent anew", async () => {
  const node = fakeNode();
  const r = recorder(node);
  const first = sender(node, { hash: H1, broadcastFails: { reached: false } });
  await assert.rejects(settleFillTx({ client: node.client, storedHash: undefined, prepare: first.prepare, record: r.record }));
  assert.deepEqual(r.stored, [H1]);
  assert.deepEqual(await priorFillTx(node.client, H1), { state: "missing", txHash: H1 }, "the recorded hash reads as missing");

  node.calls.length = 0;
  const second = sender(node, { hash: H2, mines: { status: "success" } });
  const out = await settleFillTx({ client: node.client, storedHash: r.stored[0], prepare: second.prepare, record: r.record });
  assert.deepEqual(out, { outcome: "settled", txHash: H2, resumed: false });
  assert.deepEqual(node.calls, ["receipt:0xa1", "tx:0xa1", "prepare", "record", "broadcast", "wait:0xb2"]);
  assert.deepEqual(r.stored, [H1, H2]);
});

test("priorFillTx: the three states", async () => {
  assert.deepEqual(await priorFillTx(fakeNode().client, undefined), { state: "none" });
  assert.deepEqual(await priorFillTx(fakeNode().client, H1), { state: "missing", txHash: H1 });
  assert.deepEqual(await priorFillTx(fakeNode({ receipts: { [H1]: { status: "success" } } }).client, H1), {
    state: "mined",
    txHash: H1,
    status: "success",
  });
  assert.deepEqual(await priorFillTx(fakeNode({ pending: { [H1]: { status: "reverted" } } }).client, H1), {
    state: "mined",
    txHash: H1,
    status: "reverted",
  });
});

// ── presignTransaction: a real viem wallet on a throwaway key, a fake node ──

const FORK = defineChain({
  id: 11155111,
  name: "fake fork",
  nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: ["http://127.0.0.1:1"] } }, // never dialled: the transport is custom
});

/// A JSON-RPC node in memory: enough for prepareTransactionRequest, and it
/// answers eth_sendRawTransaction with keccak256 of the bytes, like a node.
function fakeRpc(opts: { chainId?: number; nonce?: number } = {}) {
  const methods: string[] = [];
  const raws: Hex[] = [];
  const request = async ({ method, params }: { method: string; params?: any }) => {
    methods.push(method);
    switch (method) {
      case "eth_chainId":
        return toHex(opts.chainId ?? FORK.id);
      case "eth_getTransactionCount":
        return toHex(opts.nonce ?? 7);
      case "eth_estimateGas":
        return toHex(210_000);
      case "eth_maxPriorityFeePerGas":
        return toHex(1_000_000_000);
      case "eth_gasPrice":
        return toHex(2_000_000_000);
      case "eth_getBlockByNumber":
        return { number: "0x10", baseFeePerGas: "0x7", hash: `0x${"11".repeat(32)}`, timestamp: "0x1", transactions: [] };
      case "eth_sendRawTransaction":
        raws.push(params[0]);
        return keccak256(params[0]);
      default:
        throw Object.assign(new Error(`method ${method} not supported`), { code: -32601 });
    }
  };
  return { methods, raws, request };
}

const MATCH_ABI = parseAbi(["function matchOrders(uint256 a, uint256 b)"]);
const EXCHANGE = "0x5CDb61BbEB1251637811776Dc336df5ae6893cE6" as const;
const DATA = encodeFunctionData({ abi: MATCH_ABI, functionName: "matchOrders", args: [1n, 2n] });

test("presignTransaction: the hash is known before anything is sent, and the broadcast sends exactly those bytes", async () => {
  const account = privateKeyToAccount(generatePrivateKey()); // throwaway, never funded
  const rpc = fakeRpc({ nonce: 7 });
  const wallet = createWalletClient({ account, chain: FORK, transport: custom({ request: rpc.request }) });

  const p = await presignTransaction(wallet, { to: EXCHANGE, data: DATA });
  assert.match(p.hash, /^0x[0-9a-f]{64}$/);
  assert.ok(!rpc.methods.includes("eth_sendRawTransaction"), "nothing broadcast by presign");

  const nodeHash = await p.broadcast();
  assert.equal(rpc.raws.length, 1);
  const raw = rpc.raws[0]!;
  assert.equal(keccak256(raw), p.hash, "the stored hash is keccak256 of the signed bytes");
  assert.equal(nodeHash, p.hash, "and the hash the node reports");
  const tx = parseTransaction(raw);
  assert.equal(tx.to?.toLowerCase(), EXCHANGE.toLowerCase());
  assert.equal(tx.data, DATA);
  assert.equal(tx.nonce, 7, "the pending nonce, as writeContract takes it");
  assert.equal(tx.chainId, FORK.id);
  assert.equal(tx.gas, 210_000n);
  assert.equal(await recoverTransactionAddress({ serializedTransaction: raw as any }), account.address, "signed by the wallet's own account");
});

test("presignTransaction: refuses a wallet without a local account, and a node on another chain", async () => {
  const rpc = fakeRpc();
  const noAccount = createWalletClient({ chain: FORK, transport: custom({ request: rpc.request }) });
  await assert.rejects(presignTransaction(noAccount, { to: EXCHANGE, data: DATA }), /local account/);
  const jsonRpc = createWalletClient({ account: EXCHANGE, chain: FORK, transport: custom({ request: rpc.request }) });
  await assert.rejects(presignTransaction(jsonRpc, { to: EXCHANGE, data: DATA }), /local account/);
  const wrongChain = createWalletClient({
    account: privateKeyToAccount(generatePrivateKey()),
    chain: FORK,
    transport: custom({ request: fakeRpc({ chainId: 1 }).request }),
  });
  await assert.rejects(presignTransaction(wrongChain, { to: EXCHANGE, data: DATA }), /chain/i);
  assert.ok(!rpc.methods.includes("eth_sendRawTransaction"));
});

test("settleFillTx with the real presign: eth_sendRawTransaction comes only after the record", async () => {
  const account = privateKeyToAccount(generatePrivateKey());
  const rpc = fakeRpc();
  const wallet = createWalletClient({ account, chain: FORK, transport: custom({ request: rpc.request }) });
  const node = fakeNode();
  const order: string[] = [];
  const stored: string[] = [];
  const out = await settleFillTx({
    client: node.client,
    storedHash: undefined,
    prepare: async () => {
      const p = await presignTransaction(wallet, { to: EXCHANGE, data: DATA });
      return {
        hash: p.hash,
        broadcast: async () => {
          order.push(`send:${rpc.methods.filter((m) => m === "eth_sendRawTransaction").length}`);
          const h = await p.broadcast();
          node.receipts[p.hash] = { status: "success" };
          return h;
        },
      };
    },
    record: async (h) => {
      order.push(`record:${rpc.methods.filter((m) => m === "eth_sendRawTransaction").length}`);
      stored.push(h);
    },
  });
  assert.equal(out.outcome, "settled");
  assert.deepEqual(order, ["record:0", "send:0"], "recorded while nothing had been sent");
  assert.equal(stored[0], keccak256(rpc.raws[0]!), "the recorded hash is the broadcast tx's");
});

// ── onFailed: a stored hash decides each unsettled fill ──────────────────────

test("onFailedFillAction: confirm a mined success, hold an unreadable hash, give back the rest", () => {
  assert.deepEqual(onFailedFillAction({ state: "mined", txHash: H1, status: "success" }), { action: "confirm", txHash: H1 });
  assert.deepEqual(onFailedFillAction({ state: "mined", txHash: H1, status: "reverted" }), { action: "giveBack" });
  assert.deepEqual(onFailedFillAction({ state: "missing", txHash: H1 }), { action: "giveBack" });
  assert.deepEqual(onFailedFillAction({ state: "none" }), { action: "giveBack" });
  assert.deepEqual(onFailedFillAction(null), { action: "hold" });
});

test("readPriorFillTx: no hash reads nothing; mined, reverted and missing as priorFillTx", async () => {
  let asked = 0;
  const lazy = (c: FillTxReader) => async () => {
    asked++;
    return c;
  };
  for (const stored of [undefined, null, "0x12", 5]) {
    assert.deepEqual(await readPriorFillTx(lazy(fakeNode().client), stored), { state: "none" });
  }
  assert.equal(asked, 0, "no client is built (no loadChain) without a stored hash");
  assert.deepEqual(await readPriorFillTx(lazy(fakeNode({ receipts: { [H1]: { status: "success" } } }).client), H1), {
    state: "mined",
    txHash: H1,
    status: "success",
  });
  assert.deepEqual(await readPriorFillTx(lazy(fakeNode({ receipts: { [H1]: { status: "reverted" } } }).client), H1), {
    state: "mined",
    txHash: H1,
    status: "reverted",
  });
  assert.deepEqual(await readPriorFillTx(lazy(fakeNode().client), H1), { state: "missing", txHash: H1 });
  assert.equal(ONFAILED_READ_TIMEOUT_MS, 5_000);
});

test("readPriorFillTx: unreadable → null (hold): node down, client fails, or no answer in time", async () => {
  assert.equal(await readPriorFillTx(async () => fakeNode({ down: true }).client, H1), null);
  assert.equal(
    await readPriorFillTx(async () => {
      throw new Error("ChainConfig missing");
    }, H1),
    null,
  );
  const hanging: FillTxReader = {
    getTransactionReceipt: () => new Promise(() => {}),
    getTransaction: () => new Promise(() => {}),
    waitForTransactionReceipt: () => new Promise(() => {}),
  };
  const t0 = Date.now();
  assert.equal(await readPriorFillTx(async () => hanging, H1, 50), null);
  assert.ok(Date.now() - t0 < 1_000, "bounded by the timeout");
  // Pending, and still not mined when the short wait runs out: hold.
  const slow = fakeNode({ pending: { [H1]: { status: "success" } } });
  slow.client.waitForTransactionReceipt = async () => {
    throw Object.assign(new Error("timed out"), { name: "WaitForTransactionReceiptTimeoutError" });
  };
  assert.deepEqual(onFailedFillAction(await readPriorFillTx(async () => slow.client, H1)), { action: "hold" });
});
