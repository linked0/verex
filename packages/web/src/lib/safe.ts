// Design B, the owner's Polymarket-style Safe (spec dec-02 §2.4, WP12): the
// browser half.
//
//   · `safeAddress`: the owner's Safe, as the active exchange derives it
//     (`getSafeAddress`), cross-checked with VerexSafeFactory's
//     `computeProxyAddress` — the factory the relayer creates it with.
//   · `describeSafeTx`: a readable summary of a SafeTx — what each inner call
//     does, in the active language — shown to the owner before every
//     signature popup (`confirmSafeTx`). Anything it can't read is listed as
//     unknown, and `confirmSafeTx` refuses it outright.
//   · builders for the SafeTxs the adapter sends: redeem, withdraw (to the
//     owner only), cancel (on-chain, optional), approve (a MultiSend for an
//     exchange added after the Safe was created).
//   · signing: CreateProxy and SafeTx typed data, as the owner.
//
// Every SafeTx keeps safeTxGas = baseGas = gasPrice = 0 and gasToken =
// refundReceiver = 0: the relayer pays and the Safe refunds nothing, which
// the API's /relayer/safe/exec insists on (relayer/kind-safe.ts).
//
// Loaded only by the Safe adapter (lib/wallet-kinds/safe.ts) and its test,
// so @verex/sdk stays out of the every-page bundle.

import {
  decodeFunctionData,
  encodeFunctionData,
  formatUnits,
  getAddress,
  isAddress,
  parseAbi,
  zeroAddress,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import {
  CTFExchangeAbi,
  MULTISEND_CALL_ONLY_130,
  MultiSendAbi,
  SafeAbi,
  VerexSafeFactoryAbi,
  buildSafeTx,
  createProxyTypedData,
  encodeMultiSend,
  safeTxTypedData,
  type Order,
  type SafeTx,
} from "@verex/sdk";
import { DEFAULT_LOCALE, LOCALE_STORAGE_KEY, isLocale, translator, type Locale, type Translate } from "@/lib/i18n";
import type { ReadySigner } from "@/lib/wallet-signing";
import { WalletStepError } from "@/lib/wallets";

export type SafePurpose = "redeem" | "withdraw" | "cancel" | "approve";

const MAX_UINT256 = BigInt("0x" + "f".repeat(64));
const ZERO_PARENT: Hex = "0x0000000000000000000000000000000000000000000000000000000000000000";

const TOKEN_ABI = parseAbi([
  "function approve(address spender, uint256 amount) returns (bool)",
  "function transfer(address to, uint256 amount) returns (bool)",
  "function setApprovalForAll(address operator, bool approved)",
  "function redeemPositions(address collateralToken, bytes32 parentCollectionId, bytes32 conditionId, uint256[] indexSets)",
]);

const EXCHANGE_SAFE_ABI = parseAbi([
  "function getSafeFactory() view returns (address)",
  "function getSafeAddress(address _addr) view returns (address)",
]);

const same = (a: string | null | undefined, b: string | null | undefined) =>
  !!a && !!b && isAddress(a, { strict: false }) && isAddress(b, { strict: false }) && a.toLowerCase() === b.toLowerCase();

const isEmptyCode = (code: Hex | string | null | undefined) => code === undefined || code === null || code === "" || code === "0x";

/// `0x5CDb…3cE6`
export const shortAddress = (a: string) => (a.length > 12 ? `${getAddress(a).slice(0, 6)}…${getAddress(a).slice(-4)}` : a);

// ── The Safe's address and state ────────────────────────────────────────────

/// The owner's Safe on `exchange` (`getSafeAddress(owner)`), or null while
/// that exchange has no Safe factory. With `factory` (`/config.safeFactory`)
/// the exchange must use that factory, and the factory must derive the same
/// address: the relayer creates the Safe with it.
export async function safeAddress(
  pc: PublicClient,
  args: { exchange: Address; owner: Address; factory?: string | null },
): Promise<Address | null> {
  const onExchange = await pc.readContract({ address: args.exchange, abi: EXCHANGE_SAFE_ABI, functionName: "getSafeFactory" });
  if (same(onExchange, zeroAddress)) return null;
  if (args.factory && !same(onExchange, args.factory)) {
    throw new Error(`the exchange's Safe factory is ${onExchange}, not ${args.factory} as /config says`);
  }
  const safe = getAddress(
    await pc.readContract({ address: args.exchange, abi: EXCHANGE_SAFE_ABI, functionName: "getSafeAddress", args: [args.owner] }),
  );
  if (args.factory) {
    const fromFactory = await pc.readContract({
      address: getAddress(args.factory),
      abi: VerexSafeFactoryAbi,
      functionName: "computeProxyAddress",
      args: [args.owner],
    });
    if (!same(fromFactory, safe)) throw new Error(`the factory derives ${fromFactory} for ${args.owner}, the exchange ${safe}`);
  }
  return safe;
}

export async function isSafeDeployed(pc: PublicClient, safe: Address): Promise<boolean> {
  return !isEmptyCode(await pc.getCode({ address: safe }));
}

/// The Safe's current nonce: a SafeTx must carry exactly this.
export async function readSafeNonce(pc: PublicClient, safe: Address): Promise<bigint> {
  return pc.readContract({ address: safe, abi: SafeAbi, functionName: "nonce" });
}

// ── Builders ────────────────────────────────────────────────────────────────

/// Redeem the Safe's position: `CTF.redeemPositions(jUSD, 0, conditionId, [1, 2])`
/// from the Safe (redeemer = the Safe).
export function buildRedeemSafeTx(args: { ctf: Address; jusd: Address; conditionId: Hex; nonce: bigint }): SafeTx {
  return buildSafeTx({
    to: args.ctf,
    data: encodeFunctionData({
      abi: TOKEN_ABI,
      functionName: "redeemPositions",
      args: [getAddress(args.jusd), ZERO_PARENT, args.conditionId, [BigInt(1), BigInt(2)]],
    }),
    nonce: args.nonce,
  });
}

/// Withdraw `amountE6` jUSD from the Safe to its owner — the only recipient
/// the relayer accepts.
export function buildWithdrawSafeTx(args: { jusd: Address; owner: Address; amountE6: bigint; nonce: bigint }): SafeTx {
  if (args.amountE6 <= BigInt(0)) throw new Error("withdraw amount must be positive");
  return buildSafeTx({
    to: args.jusd,
    data: encodeFunctionData({ abi: TOKEN_ABI, functionName: "transfer", args: [getAddress(args.owner), args.amountE6] }),
    nonce: args.nonce,
  });
}

/// An on-chain cancel (optional; the off-chain owner signature is the normal
/// cancel): `exchange.cancelOrder(order)` for one of the Safe's orders, or
/// `exchange.incrementNonce()` to void every order at the current nonce.
export function buildCancelSafeTx(args: { exchange: Address; nonce: bigint; order?: Order }): SafeTx {
  const data = args.order
    ? encodeFunctionData({
        abi: CTFExchangeAbi,
        functionName: "cancelOrder",
        args: [
          {
            ...args.order,
            side: Number(args.order.side),
            signatureType: Number(args.order.signatureType),
          },
        ],
      })
    : encodeFunctionData({ abi: CTFExchangeAbi, functionName: "incrementNonce" });
  return buildSafeTx({ to: args.exchange, data, nonce: args.nonce });
}

/// Approve an exchange the Safe wasn't set up for (one delegatecall to
/// MultiSendCallOnly): `jUSD.approve(exchange, max)` and/or
/// `CTF.setApprovalForAll(exchange, true)`.
export function buildApproveSafeTx(args: {
  jusd: Address;
  ctf: Address;
  exchange: Address;
  nonce: bigint;
  steps?: ("jusd" | "ctf")[];
}): SafeTx {
  const steps = args.steps && args.steps.length > 0 ? args.steps : ["jusd", "ctf"];
  const ex = getAddress(args.exchange);
  const calls = steps.map((s) =>
    s === "jusd"
      ? { to: getAddress(args.jusd), data: encodeFunctionData({ abi: TOKEN_ABI, functionName: "approve", args: [ex, MAX_UINT256] }) }
      : { to: getAddress(args.ctf), data: encodeFunctionData({ abi: TOKEN_ABI, functionName: "setApprovalForAll", args: [ex, true] }) },
  );
  return buildSafeTx({ to: MULTISEND_CALL_ONLY_130, data: encodeMultiSend(calls), operation: 1, nonce: args.nonce });
}

// ── The readable summary ────────────────────────────────────────────────────

export type SummaryKey = "safe.summary.approve" | "safe.summary.redeem" | "safe.summary.withdraw" | "safe.summary.cancel";

/// One line the owner reads: an i18n key and its placeholders.
export type SafeTxLine = { key: SummaryKey; vars: Record<string, string> };

export type SafeTxSummary = {
  safe: Address;
  nonce: bigint;
  /// The purpose every call agrees on, or null when they are mixed or any is
  /// unknown.
  purpose: SafePurpose | null;
  /// One line per action (an exchange's two approvals are one line).
  lines: SafeTxLine[];
  /// What could not be read, or breaks Verex's rules (a refund field, a
  /// delegatecall elsewhere, a call to an unknown contract, a transfer to
  /// someone other than the owner…). Never empty means never signed.
  unknown: string[];
};

export type DescribeContext = {
  safe: Address;
  owner: Address;
  jusd: Address;
  ctf: Address;
  /// Exchange A and, once deployed, B.
  exchanges: readonly string[];
  /// Market names by conditionId (lowercase), for a redeem; else the slug or the condition is shown.
  markets?: Record<string, string>;
};

type Call = { to: Address; value: bigint; data: Hex; operation: number };

function multiSendCalls(data: Hex): Call[] | null {
  try {
    const d = decodeFunctionData({ abi: MultiSendAbi, data });
    if (d.functionName !== "multiSend") return null;
    const hex = (d.args[0] as Hex).slice(2);
    const out: Call[] = [];
    let i = 0;
    while (i < hex.length) {
      if (i + 170 > hex.length) return null;
      const operation = parseInt(hex.slice(i, i + 2), 16);
      const to = getAddress(`0x${hex.slice(i + 2, i + 42)}`);
      const value = BigInt(`0x${hex.slice(i + 42, i + 106)}`);
      const len = Number(BigInt(`0x${hex.slice(i + 106, i + 170)}`));
      if (i + 170 + len * 2 > hex.length) return null;
      const callData = `0x${hex.slice(i + 170, i + 170 + len * 2)}` as Hex;
      out.push({ to, value, data: callData, operation });
      i += 170 + len * 2;
    }
    return out.length ? out : null;
  } catch {
    return null;
  }
}

type Read =
  | { purpose: "approve"; exchange: Address; what: "jusd" | "ctf" }
  | { purpose: "redeem"; conditionId: Hex }
  | { purpose: "withdraw"; amount: bigint }
  | { purpose: "cancel"; exchange: Address };

function readCall(c: Call, ctx: DescribeContext): Read | string {
  const where = `${shortAddress(c.to)} ${c.data.slice(0, 10)}`;
  if (c.operation !== 0) return `delegatecall inside a batch: ${where}`;
  if (c.value !== BigInt(0)) return `sends ${formatUnits(c.value, 18)} ETH: ${where}`;
  const knownExchange = ctx.exchanges.find((x) => same(x, c.to));
  if (knownExchange) {
    try {
      const d = decodeFunctionData({ abi: CTFExchangeAbi, data: c.data });
      if (d.functionName === "incrementNonce") return { purpose: "cancel", exchange: getAddress(knownExchange) };
      if (d.functionName === "cancelOrder") {
        const order = d.args[0] as { maker: string };
        if (!same(order.maker, ctx.safe)) return `cancelOrder for another maker ${order.maker}`;
        return { purpose: "cancel", exchange: getAddress(knownExchange) };
      }
      return `exchange call ${d.functionName}`;
    } catch {
      return `unreadable exchange call: ${where}`;
    }
  }
  let d: { functionName: string; args?: readonly unknown[] };
  try {
    d = decodeFunctionData({ abi: TOKEN_ABI, data: c.data }) as typeof d;
  } catch {
    return `unknown call: ${where}`;
  }
  const args = d.args ?? [];
  if (same(c.to, ctx.jusd)) {
    if (d.functionName === "transfer") {
      const [to, amount] = args as [Address, bigint];
      if (!same(to, ctx.owner)) return `jUSD transfer to ${to}, not to the owner`;
      return { purpose: "withdraw", amount };
    }
    if (d.functionName === "approve") {
      const [spender] = args as [Address, bigint];
      const ex = ctx.exchanges.find((x) => same(x, spender));
      if (!ex) return `jUSD approve for ${spender}, not an exchange`;
      return { purpose: "approve", exchange: getAddress(ex), what: "jusd" };
    }
  }
  if (same(c.to, ctx.ctf)) {
    if (d.functionName === "setApprovalForAll") {
      const [operator, approved] = args as [Address, boolean];
      const ex = ctx.exchanges.find((x) => same(x, operator));
      if (!ex || !approved) return `CTF setApprovalForAll(${operator}, ${approved})`;
      return { purpose: "approve", exchange: getAddress(ex), what: "ctf" };
    }
    if (d.functionName === "redeemPositions") {
      const [collateral, parent, conditionId, indexSets] = args as [Address, Hex, Hex, readonly bigint[]];
      const sets = indexSets.map(String).join(",");
      if (!same(collateral, ctx.jusd) || parent.toLowerCase() !== ZERO_PARENT || sets !== "1,2") {
        return `redeemPositions with unexpected terms (${collateral}, ${parent}, [${sets}])`;
      }
      return { purpose: "redeem", conditionId };
    }
  }
  return `${d.functionName} on ${shortAddress(c.to)}`;
}

/// What `tx` does from `ctx.safe`, for the owner to read before signing.
/// Pure: no chain reads.
export function describeSafeTx(tx: SafeTx, ctx: DescribeContext): SafeTxSummary {
  const unknown: string[] = [];
  if (tx.safeTxGas !== BigInt(0) || tx.baseGas !== BigInt(0) || tx.gasPrice !== BigInt(0)) {
    unknown.push(`gas refund fields set (safeTxGas ${tx.safeTxGas}, baseGas ${tx.baseGas}, gasPrice ${tx.gasPrice})`);
  }
  if (!same(tx.gasToken, zeroAddress) || !same(tx.refundReceiver, zeroAddress)) {
    unknown.push(`refund to ${tx.refundReceiver} in ${tx.gasToken}`);
  }
  if (tx.value !== BigInt(0)) unknown.push(`sends ${formatUnits(tx.value, 18)} ETH`);

  let calls: Call[] = [];
  if (tx.operation === 0) {
    calls = [{ to: getAddress(tx.to), value: tx.value, data: tx.data, operation: 0 }];
  } else if (same(tx.to, MULTISEND_CALL_ONLY_130)) {
    const inner = multiSendCalls(tx.data);
    if (inner) calls = inner;
    else unknown.push("an unreadable MultiSend batch");
  } else {
    unknown.push(`delegatecall to ${tx.to}`);
  }

  const reads: Read[] = [];
  for (const c of calls) {
    const r = readCall(c, ctx);
    if (typeof r === "string") unknown.push(r);
    else reads.push(r);
  }

  const lines: SafeTxLine[] = [];
  const seen = new Set<string>();
  const push = (key: SummaryKey, vars: Record<string, string>) => {
    const id = `${key}|${JSON.stringify(vars)}`;
    if (!seen.has(id)) {
      seen.add(id);
      lines.push({ key, vars });
    }
  };
  for (const r of reads) {
    switch (r.purpose) {
      case "approve":
        push("safe.summary.approve", { exchange: shortAddress(r.exchange) });
        break;
      case "cancel":
        push("safe.summary.cancel", { exchange: shortAddress(r.exchange) });
        break;
      case "redeem":
        push("safe.summary.redeem", {
          market: ctx.markets?.[r.conditionId.toLowerCase()] ?? `${r.conditionId.slice(0, 10)}…`,
        });
        break;
      case "withdraw":
        push("safe.summary.withdraw", { amount: formatUnits(r.amount, 6), owner: shortAddress(ctx.owner) });
        break;
    }
  }
  const purposes = new Set(reads.map((r) => r.purpose));
  const purpose = unknown.length === 0 && purposes.size === 1 ? [...purposes][0]! : null;
  return { safe: getAddress(ctx.safe), nonce: tx.nonce, purpose, lines, unknown };
}

/// The summary as the confirmation text: a heading, one line per action,
/// then the Safe and its owner. Unknown parts are listed last, untranslated.
export function safeTxSummaryText(summary: SafeTxSummary, t: Translate, owner?: Address): string {
  const parts = [t("nav.tradeFromSafe"), ...summary.lines.map((l) => `• ${t(l.key, l.vars)}`)];
  if (summary.unknown.length) parts.push(...summary.unknown.map((u) => `⚠ ${u}`));
  parts.push("", `${t("wallet.tradingAccount")}: ${summary.safe} · #${summary.nonce}`);
  if (owner) parts.push(`${t("wallet.owner")}: ${owner}`);
  return parts.join("\n");
}

// ── Confirmation before every signature ─────────────────────────────────────

/// Shows `text` and resolves true when the owner agrees. The default is the
/// browser's `window.confirm`; a page may install its own dialog.
export type SafeConfirm = (text: string, summary: SafeTxSummary | null) => boolean | Promise<boolean>;

let confirmImpl: SafeConfirm | null = null;

/// Install (or, with null, remove) the dialog `confirmSafeTx` uses.
export function setSafeConfirm(fn: SafeConfirm | null): void {
  confirmImpl = fn;
}

/// `t` for the language the page is in (LocaleProvider keeps it in
/// localStorage), for prompts raised outside React.
export function pageTranslator(): Translate {
  let locale: Locale = DEFAULT_LOCALE;
  try {
    const stored = typeof window !== "undefined" ? window.localStorage.getItem(LOCALE_STORAGE_KEY) : null;
    if (isLocale(stored)) locale = stored;
  } catch {
    // storage blocked: English
  }
  return translator(locale);
}

/// Fails closed: with no dialog to show the summary in (no hook installed and
/// no `window.confirm`), nothing is signed.
async function ask(text: string, summary: SafeTxSummary | null): Promise<void> {
  let ok: boolean;
  if (confirmImpl) ok = await confirmImpl(text, summary);
  else if (typeof window !== "undefined" && typeof window.confirm === "function") ok = window.confirm(text);
  else throw new Error("no confirmation dialog available — refusing to sign a Safe transaction");
  if (!ok) throw new WalletStepError("wallet.rejected");
}

/// Show the owner what `summary` does and wait for a yes; throws
/// `wallet.rejected` on a no. A summary with anything unknown is refused
/// without asking: the adapter only builds transactions it can describe.
export async function confirmSafeTx(summary: SafeTxSummary, owner: Address, t: Translate = pageTranslator()): Promise<void> {
  if (summary.unknown.length > 0 || summary.lines.length === 0) {
    throw new Error(`refusing to sign a Safe transaction Verex can't describe: ${summary.unknown.join("; ") || "no actions"}`);
  }
  await ask(safeTxSummaryText(summary, t, owner), summary);
}

/// The CreateProxy prompt: the Safe to be created, and the exchanges its
/// setup approves (SafeApprovals approves A and, once deployed, B).
export function safeCreateText(args: { safe: Address; owner: Address; exchanges: readonly string[] }, t: Translate): string {
  return [
    t("setup.safeCreate"),
    ...args.exchanges.map((x) => `• ${t("safe.summary.approve", { exchange: shortAddress(x) })}`),
    "",
    `${t("wallet.tradingAccount")}: ${getAddress(args.safe)}`,
    `${t("wallet.owner")}: ${getAddress(args.owner)}`,
  ].join("\n");
}

/// The same, before the CreateProxy signature.
export async function confirmSafeCreate(
  args: { safe: Address; owner: Address; exchanges: readonly string[] },
  t: Translate = pageTranslator(),
): Promise<void> {
  await ask(safeCreateText(args, t), null);
}

// ── Signing as the owner ────────────────────────────────────────────────────

/// Safe 1.3.0 reads v 27/28 as an ECDSA signature; a wallet that answers
/// v 0/1 is moved there (v = 0 would mean a contract signature to the Safe).
export function normalizeV(signature: Hex): Hex {
  if (!/^0x[0-9a-fA-F]{130}$/.test(signature)) throw new Error("the wallet returned a signature that isn't 65 bytes");
  const v = parseInt(signature.slice(130), 16);
  if (v === 27 || v === 28) return signature;
  if (v === 0 || v === 1) return `${signature.slice(0, 130)}${(v + 27).toString(16)}` as Hex;
  throw new Error(`the wallet returned a signature with v = ${v}`);
}

function ownerAccount(signer: ReadySigner) {
  const account = signer.walletClient.account;
  if (!account || !same(account.address, signer.owner.address)) {
    throw new Error(`the signing wallet isn't the owner ${signer.owner.address}`);
  }
  return account;
}

/// CreateProxy(0, 0, 0) for `factory`, signed by the owner.
export async function signCreateProxy(signer: ReadySigner, factory: Address): Promise<Hex> {
  const typed = createProxyTypedData({ factory, chainId: signer.config.chainId });
  return normalizeV(await signer.walletClient.signTypedData({ account: ownerAccount(signer), ...typed }));
}

/// `tx` for `safe`, signed by the owner (Safe 1.3.0 EIP-712).
export async function signSafeTx(signer: ReadySigner, safe: Address, tx: SafeTx): Promise<Hex> {
  const typed = safeTxTypedData({ safe, chainId: signer.config.chainId, tx });
  return normalizeV(await signer.walletClient.signTypedData({ account: ownerAccount(signer), ...typed }));
}
