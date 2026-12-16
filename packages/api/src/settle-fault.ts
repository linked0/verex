// Whose fault is a failed fill? (spec WP9a, §4 "Re-delegation breaking
// ERC-1155 receipt").
//
// SETTLE_MATCH settles each matched pair with `matchOrders`. When one reverts,
// the old handler reopened the maker and retried, so a maker that was itself
// broken (a bad signature, a burned nonce, a receive hook that reverts, an
// emptied wallet) went back on the book and failed every later taker. Now the
// handler gathers a few facts after the revert (book.ts `gatherFillFacts`) and
// this module decides:
//
//   transient  the error was not a revert (RPC down, nonce race, out of gas
//              money): throw, so the worker retries the job.
//   maker      the maker can't settle: cancel it with a `cancelReason`, give
//              the fill back, and carry on with the job's other fills.
//   taker      the taker can't settle: stop, and let `onFailed` give back the
//              unsettled fills and cancel the taker.
//   unknown    a revert neither side explains: retry like before; once the
//              attempts run out `onFailed` reopens the makers.
//
// It also holds the per-fill send/resume rule (`settleFillTx`, Wave 2F and
// 3F): each fill's transaction is signed locally first, its hash is stored
// in the job's result *before* it is broadcast, and a retry reads that hash
// before it simulates anything, so neither an RPC drop after a mined fill nor
// a crash between the send and the store can get an innocent maker cancelled
// or a fill settled twice. `onFailed` reads the same stored hashes
// (`readPriorFillTx`, `onFailedFillAction`) before it gives anything back.
// And the give-back's crossing check (`remainderCrossesBook`).
//
// No chain or database imports (one type-only Prisma import, and viem's pure
// keccak256): chain and database come in as arguments, so all of it is
// unit-tested (test/settle-fault.test.ts), and the crossing query also
// against a scratch Postgres (test/order-cancel.db.test.ts).

import type { Prisma } from "@prisma/client";
import { keccak256, type Hex } from "viem";

export type FillFault = "maker" | "taker" | "transient" | "unknown";

export interface FillFailureFacts {
  /// `validateOrder(order)` on the order's exchange passes, or fails only for
  /// a reason that is not the order's own (see `isOrderOwnRevert`).
  makerValid: boolean;
  takerValid: boolean;
  /// The side that receives outcome tokens (the BUY side) answers
  /// `onERC1155Received`; always true for the SELL side and for an EOA.
  makerReceiveOk: boolean;
  takerReceiveOk: boolean;
  /// Balance and approval cover this fill: jUSD balance + allowance for a BUY,
  /// token balance + `isApprovedForAll` for a SELL, both toward the exchange.
  makerFundsOk: boolean;
  takerFundsOk: boolean;
  /// Agent orders (type 4) only, absent for the rest: the cap the maker gave
  /// its agent covers this fill. `validateOrder` can't tell, since it doesn't
  /// know the fill, and it passes while any of the cap is left.
  makerCapOk?: boolean;
  takerCapOk?: boolean;
  /// The failure was not a contract revert.
  transient: boolean;
  /// Optional detail for the reason text (a decoded revert name).
  makerError?: string;
  takerError?: string;
}

export interface FillClassification {
  fault: FillFault;
  /// Human-readable, stored as `Order.cancelReason` for a maker or taker fault.
  reason: string;
}

/// The decision table. Order matters: a transient error says nothing about
/// either order; the maker is checked before the taker because a broken maker
/// would fail every later taker too, while a broken taker only fails its own
/// job.
export function classifyFillFailure(f: FillFailureFacts): FillClassification {
  if (f.transient) return { fault: "transient", reason: "transient error (not a revert)" };
  if (!f.makerValid) return { fault: "maker", reason: withDetail("settlement fault: maker order is no longer valid", f.makerError) };
  if (!f.makerReceiveOk) return { fault: "maker", reason: "settlement fault: maker cannot receive outcome tokens (onERC1155Received)" };
  if (!f.makerFundsOk) return { fault: "maker", reason: "settlement fault: maker balance or approval does not cover the fill" };
  if (f.makerCapOk === false) return { fault: "maker", reason: "settlement fault: the cap on the maker's agent does not cover the fill" };
  if (!f.takerValid) return { fault: "taker", reason: withDetail("settlement fault: taker order is no longer valid", f.takerError) };
  if (!f.takerReceiveOk) return { fault: "taker", reason: "settlement fault: taker cannot receive outcome tokens (onERC1155Received)" };
  if (!f.takerFundsOk) return { fault: "taker", reason: "settlement fault: taker balance or approval does not cover the fill" };
  if (f.takerCapOk === false) return { fault: "taker", reason: "settlement fault: the cap on the taker's agent does not cover the fill" };
  return { fault: "unknown", reason: "settlement reverted for a reason neither order explains" };
}

function withDetail(reason: string, detail?: string): string {
  return detail ? `${reason} (${detail})` : reason;
}

/// `validateOrder` reverts that are the order's own doing: its signature, its
/// nonce, its expiry, or its maker having cancelled or filled it on-chain.
/// Anything else (an unregistered token, a paused exchange) is the same for
/// both sides and must not get a maker cancelled.
const ORDER_OWN_REVERTS = new Set([
  "InvalidSignature",
  "InvalidNonce",
  "OrderExpired",
  "OrderFilledOrCancelled",
  "NotOwner",
  "NotTaker",
  "ECDSA: invalid signature",
  "ECDSA: invalid signature length",
  "ECDSA: invalid signature 's' value",
]);

export function isOrderOwnRevert(errorName: string): boolean {
  return ORDER_OWN_REVERTS.has(errorName);
}

/// Thrown by SETTLE_MATCH to stop the job without retries: the worker fails a
/// job at once when the error's `retryable` is false, and hands the error to
/// `onFailed` as its `cause`.
export class NonRetryableSettleError extends Error {
  readonly retryable = false;
  constructor(
    readonly fault: FillFault,
    readonly reason: string,
    /// The fill's maker order, when the fault is tied to one fill.
    readonly makerOrderId?: string,
  ) {
    super(reason);
    this.name = "NonRetryableSettleError";
  }
}

/// True when `e` (or anything in its `cause` chain) is a contract revert:
/// viem's ContractFunctionRevertedError (simulateContract / readContract), the
/// SDK's ExchangeRevertError, or an error book.ts marks `{revert: true}` for a
/// transaction that was mined but reverted. Everything else is transient.
export function isRevertError(e: unknown): boolean {
  for (let c: any = e, depth = 0; c && depth < 10; c = c.cause, depth++) {
    if (c.revert === true) return true;
    if (c.name === "ContractFunctionRevertedError" || c.name === "ExchangeRevertError") return true;
  }
  return false;
}

/// `Order.cancelReason` for a taker whose given-back remainder would have
/// rested crossed (see takerStatusAfterGiveBack).
export const REMAINDER_CROSSES_REASON = "maker fault: remainder not re-matched (it would cross the book)";

export interface TakerAfterGiveBack {
  status: "OPEN" | "PARTIALLY_FILLED" | "FILLED" | "CANCELLED";
  /// Set only when this decision is what cancels the order and it is not the
  /// owner's own request; stored as `Order.cancelReason`.
  cancelReason?: string;
}

/// What happens to a taker order after one of its fills is given back,
/// because the *maker* was at fault (so the taker did nothing wrong). Returns
/// the new status (and a cancel reason when it applies), or null to leave it.
///
///   - CANCELLED / EXPIRED stay as they are.
///   - A market (IOC) order has no stored signature and never rests: CANCELLED,
///     which with `sizeFilled > 0` reads "partly filled, rest cancelled".
///   - A limit order whose owner asked to cancel while the fill was pending
///     (`cancelRequestedAt`) is CANCELLED, as `reopenOrCancelMaker` does.
///   - A limit order with nothing left to rest stays FILLED.
///   - A limit order whose remainder would cross the book (`crossesBook`, see
///     remainderCrossesBook) is CANCELLED with REMAINDER_CROSSES_REASON. It
///     is not re-matched here: the give-back runs outside placeOrder, and the
///     MM may have re-quoted around the fill since, so resting it would leave
///     a crossed book (a bid at 0.60 beside asks at 0.58) until the next fill.
///   - Any other limit order goes back on the book with its remainder: OPEN
///     when nothing is left filled, PARTIALLY_FILLED otherwise. Its stored
///     signature covers its full size, so the remainder can still settle.
export function takerStatusAfterGiveBack(row: {
  status: string;
  size: unknown;
  /// After the give-back.
  sizeFilled: unknown;
  hasSignedOrder: boolean;
  cancelRequested: boolean;
  /// A live opposite order at or inside this order's limit exists on its
  /// book (remainderCrossesBook).
  crossesBook: boolean;
}): TakerAfterGiveBack | null {
  if (row.status === "CANCELLED" || row.status === "EXPIRED") return null;
  if (!row.hasSignedOrder || row.cancelRequested) return { status: "CANCELLED" };
  const size = Number(row.size);
  const filled = Number(row.sizeFilled);
  const nothingFilled = filled <= 1e-6; // float dust from the decrement counts as nothing
  if (!nothingFilled && filled >= size - 1e-6) return { status: "FILLED" };
  if (row.crossesBook) return { status: "CANCELLED", cancelReason: REMAINDER_CROSSES_REASON };
  return { status: nothingFilled ? "OPEN" : "PARTIALLY_FILLED" };
}

/// Would the taker's given-back remainder cross the book it would rest in?
/// True when a live opposite order with something left on the same outcome
/// and the same exchange, from a different maker and owner, sits at or inside
/// the taker's limit price: the rows placeOrder's matcher would lock for it
/// (book.ts). A null `exchange` is A's (`legacyExchange`); addresses compare
/// lowercased (§8 item 19).
///
/// Run it inside the give-back transaction, after its Market and Order locks
/// (giveBackFill's lock order). The Market lock serializes placements on this
/// market, so no order can join the book before the transaction commits; a
/// concurrent cancel can only make the answer more cautious.
export async function remainderCrossesBook(
  tx: Pick<Prisma.TransactionClient, "$queryRaw">,
  takerOrderId: string,
  legacyExchange: string,
): Promise<boolean> {
  const rows = await tx.$queryRaw<{ one: number }[]>`
    SELECT 1 AS one
    FROM "Order" AS o
    JOIN "Order" AS t ON t.id = ${takerOrderId}
    WHERE o."outcomeId" = t."outcomeId"
      AND o.side <> t.side
      AND o.status IN ('OPEN', 'PARTIALLY_FILLED')
      AND o.size > o."sizeFilled"
      AND lower(o."maker") <> lower(t."maker")
      AND lower(COALESCE(o."owner", o."maker")) <> lower(COALESCE(t."owner", t."maker"))
      AND lower(COALESCE(o."exchange", ${legacyExchange})) = lower(COALESCE(t."exchange", ${legacyExchange}))
      AND CASE WHEN t.side = 'BUY' THEN o.price <= t.price ELSE o.price >= t.price END
    LIMIT 1
  `;
  return rows.length > 0;
}

// ── One fill's transaction: send, or resume a stored one ───────────────────

type TxHash = `0x${string}`;

const TX_HASH_RE = /^0x[0-9a-fA-F]{64}$/;

interface ReceiptLike {
  status: "success" | "reverted";
}

/// The reads the resume check needs. viem's PublicClient fits.
export interface FillTxReader {
  getTransactionReceipt(args: { hash: TxHash }): Promise<ReceiptLike>;
  getTransaction(args: { hash: TxHash }): Promise<unknown>;
  waitForTransactionReceipt(args: { hash: TxHash; timeout?: number }): Promise<ReceiptLike>;
}

/// How long one fill waits for its receipt (viem's default is 180 s, past
/// the worker's 2-minute stuck-job window).
export const FILL_RECEIPT_TIMEOUT_MS = 90_000;

/// What an earlier attempt's stored hash says, read before anything is
/// simulated again:
///   none     no (well-formed) hash stored: settle as usual;
///   missing  the node knows neither a receipt nor the tx: it never landed
///            (or was recorded and never broadcast), so settle as before
///            (simulate and send again);
///   mined    the tx is mined (a pending one is waited out first, never sent
///            beside): `status` decides.
/// Any other read failure throws, and the worker retries the job.
export type PriorFillTx =
  | { state: "none" }
  | { state: "missing"; txHash: TxHash }
  | { state: "mined"; txHash: TxHash; status: "success" | "reverted" };

function hasErrorName(e: unknown, name: string): boolean {
  for (let c: any = e, depth = 0; c && depth < 10; c = c.cause, depth++) {
    if (c.name === name) return true;
  }
  return false;
}

export async function priorFillTx(
  client: FillTxReader,
  stored: unknown,
  timeoutMs: number = FILL_RECEIPT_TIMEOUT_MS,
): Promise<PriorFillTx> {
  if (typeof stored !== "string" || !TX_HASH_RE.test(stored)) return { state: "none" };
  const hash = stored as TxHash;
  try {
    const receipt = await client.getTransactionReceipt({ hash });
    return { state: "mined", txHash: hash, status: receipt.status };
  } catch (e) {
    if (!hasErrorName(e, "TransactionReceiptNotFoundError")) throw e;
  }
  try {
    await client.getTransaction({ hash });
  } catch (e) {
    if (hasErrorName(e, "TransactionNotFoundError")) return { state: "missing", txHash: hash };
    throw e;
  }
  // Known but not mined yet: wait for it. A second matchOrders sent beside it
  // could fill the same maker twice on-chain.
  const receipt = await client.waitForTransactionReceipt({ hash, timeout: timeoutMs });
  return { state: "mined", txHash: hash, status: receipt.status };
}

/// A mined transaction that reverted: it moved nothing, and isRevertError
/// reads it as a revert so the fill gets classified.
function minedRevert(txHash: TxHash): Error {
  return Object.assign(new Error(`matchOrders ${txHash} reverted on-chain`), { revert: true });
}

export type FillTxOutcome =
  | { outcome: "settled"; txHash: TxHash; resumed: boolean }
  /// `failure` is a revert (isRevertError): classify it. `txHash` is null
  /// when the simulation reverted and nothing was sent.
  | { outcome: "reverted"; failure: unknown; txHash: TxHash | null; resumed: boolean };

/// A fill's transaction, signed and not yet sent: its hash is known before
/// anything leaves this process.
export interface PreparedFillTx {
  /// keccak256 of the signed raw transaction, the hash the node reports.
  hash: TxHash;
  /// eth_sendRawTransaction of exactly that signed transaction.
  broadcast: () => Promise<unknown>;
}

export interface FillTxDeps {
  client: FillTxReader;
  /// The hash an earlier attempt of this job stored for this fill, if any.
  storedHash: unknown;
  /// Simulate matchOrders and sign it locally (presignTransaction), without
  /// broadcasting. A simulation revert throws.
  prepare: () => Promise<PreparedFillTx>;
  /// Store the hash in the job's result, so a retry (and onFailed) finds it.
  record: (txHash: TxHash) => Promise<void>;
  receiptTimeoutMs?: number;
}

/// Settle one fill, or finish the one an earlier attempt sent:
///   1. a stored hash is read first (priorFillTx): mined success is settled
///      with no new simulation; mined revert is classified; missing goes on;
///   2. prepare (simulate, then sign locally); a simulation revert is
///      returned for classification, any other error throws (transient: the
///      job retries);
///   3. record the hash BEFORE the broadcast. If the record fails, nothing
///      was sent, so the error throws and the job simply retries;
///   4. broadcast, then wait for the receipt. Either failing throws, and the
///      retry resumes at 1 on the recorded hash: pending or mined, it is
///      waited out or settled (never simulated and sent beside); never
///      broadcast, it reads as missing and is prepared and sent anew.
/// So no crash or failed call between the send and the store can leave a
/// broadcast fill without its hash.
export async function settleFillTx(d: FillTxDeps): Promise<FillTxOutcome> {
  const timeout = d.receiptTimeoutMs ?? FILL_RECEIPT_TIMEOUT_MS;
  const prior = await priorFillTx(d.client, d.storedHash, timeout);
  if (prior.state === "mined") {
    return prior.status === "success"
      ? { outcome: "settled", txHash: prior.txHash, resumed: true }
      : { outcome: "reverted", failure: minedRevert(prior.txHash), txHash: prior.txHash, resumed: true };
  }

  let prepared: PreparedFillTx;
  try {
    prepared = await d.prepare();
  } catch (e) {
    if (!isRevertError(e)) throw e;
    return { outcome: "reverted", failure: e, txHash: null, resumed: false };
  }
  const txHash = prepared.hash;

  await d.record(txHash);
  await prepared.broadcast();
  const receipt = await d.client.waitForTransactionReceipt({ hash: txHash, timeout });
  return receipt.status === "success"
    ? { outcome: "settled", txHash, resumed: false }
    : { outcome: "reverted", failure: minedRevert(txHash), txHash, resumed: false };
}

/// The wallet calls presignTransaction makes; viem's WalletClient fits.
export interface PresignWallet {
  account?: { address: string; type: string } | undefined;
  prepareTransactionRequest(args: { to: TxHash; data: Hex }): Promise<unknown>;
  signTransaction(request: never): Promise<Hex>;
  sendRawTransaction(args: { serializedTransaction: Hex }): Promise<unknown>;
}

/// Sign `tx` with `wallet`'s own local account (nonce, gas and fees filled in
/// as writeContract would) and return its hash, keccak256 of the signed raw
/// transaction, before anything is broadcast. The signer is the wallet's: no
/// key is passed in. `broadcast()` sends exactly those signed bytes.
export async function presignTransaction(wallet: PresignWallet, tx: { to: TxHash; data: Hex }): Promise<PreparedFillTx> {
  if (wallet.account?.type !== "local") throw new Error("presignTransaction needs a wallet with a local account");
  const request = await wallet.prepareTransactionRequest({ to: tx.to, data: tx.data });
  const serializedTransaction = await wallet.signTransaction(request as never);
  const hash = keccak256(serializedTransaction);
  return { hash, broadcast: () => wallet.sendRawTransaction({ serializedTransaction }) };
}

// ── onFailed: a stored hash decides each unsettled fill (Wave 3F) ─────────

/// How long onFailed spends reading one stored hash, in all.
export const ONFAILED_READ_TIMEOUT_MS = 5_000;

/// priorFillTx for onFailed: bounded by `timeoutMs` in all, and null instead
/// of an error when the stored hash can't be read (the node is down or slow,
/// or `client()` itself fails). No hash stored means `none`, read nothing.
export async function readPriorFillTx(
  client: () => Promise<FillTxReader>,
  stored: unknown,
  timeoutMs: number = ONFAILED_READ_TIMEOUT_MS,
): Promise<PriorFillTx | null> {
  if (typeof stored !== "string" || !TX_HASH_RE.test(stored)) return { state: "none" };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer in ${timeoutMs} ms`)), timeoutMs);
  });
  try {
    return await Promise.race([(async () => priorFillTx(await client(), stored, timeoutMs))(), deadline]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export type OnFailedFillAction =
  /// The stored hash mined successfully: the fill settled. Mark its trades
  /// CONFIRMED with that hash; give nothing back.
  | { action: "confirm"; txHash: TxHash }
  /// Nothing moved on-chain for it (no hash, never landed, or mined
  /// reverted): give it back, as onFailed always did.
  | { action: "giveBack" }
  /// The stored hash could not be read: it may have mined. Leave its trades
  /// PENDING for a manual check rather than reopen a maker the chain may
  /// already have filled.
  | { action: "hold" };

/// What a SETTLE_MATCH onFailed does with one unsettled fill, from its
/// stored hash's state (readPriorFillTx; null = unreadable).
export function onFailedFillAction(prior: PriorFillTx | null): OnFailedFillAction {
  if (prior === null) return { action: "hold" };
  if (prior.state === "mined" && prior.status === "success") return { action: "confirm", txHash: prior.txHash };
  return { action: "giveBack" };
}
