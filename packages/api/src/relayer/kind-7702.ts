// Relayer kind "7702": design A, P2 — the Verex wallet (a browser key with 0 ETH)
// set up and redeemed through the relayer (dec-02-smart-wallets-spec.md §2.3,
// §3 WP11). WP11 owns this file.
//
// Routes (each answers {jobId}; refusals go through replyKind7702Error:
// 400 / 429 / 503 with {error, code}, and 409 with {error, code:'rejected',
// conflict} for an action that is already done):
//
//   POST /relayer/7702/setup  {user, authorization?, delegations: [jusdApprove, ctfApprove]}
//     - the two delegations must be byte-for-byte the SDK templates for
//       (user, relayer, jUSD, CTF, the ACTIVE exchange), apart from the
//       signature, which must recover to the user (templateMismatch + an
//       offline EIP-712 recover). The relayed objects are rebuilt from the
//       templates, never taken from the body;
//     - the authorization, when the user has no code yet: address must be
//       EIP7702StatelessDeleGator 0x63c0…, chainId the API's chain (11155111
//       on the fork, 313370 on the devnet; never 0), nonce the user's current
//       nonce, and it must recover to the user;
//     - a user already delegated to 0x63c0… is set up WITHOUT an
//       authorization (any one sent is dropped); a user delegated anywhere
//       else, or with contract code, is refused;
//     - a user already delegated to 0x63c0… who ALSO already has the max jUSD
//       allowance and the CTF approval for the active exchange is refused with
//       409 "already set up" (Wave 3F): after the first setup both signed
//       delegations sit in public calldata and never expire, so without this
//       anyone could replay them and burn relayer gas. A re-setup for a NEW
//       exchange (after the erc1271 flip, B's allowances are missing) still
//       goes through;
//     - a setup for (user, active exchange) that is already queued or running
//       answers that job's id and queues nothing (Wave 3F round 2): a double
//       click, a second tab or a retry would otherwise queue a duplicate that
//       fails at run time with "already set up". The route's check-and-queue
//       runs one at a time per user, so two parallel POSTs can't both queue;
//     - simulated with eth_call {authorizationList}, then one type-4
//       transaction `to: DelegationManager` (gas cap 1.5M) on the relayer lane.
//
//   POST /relayer/7702/redeem {user, delegation, slug}
//     - the redeem template for the user, signed by the user;
//     - the user must already be delegated to 0x63c0…, the market RESOLVED,
//       and the user must hold some of its outcome tokens (CTF balanceOfBatch
//       over the market's two position ids), so a public redeem delegation
//       can't be replayed against an empty position to burn relayer gas;
//     - at most one relayed redeem per (user, market) (Wave 3F): the redeem
//       delegation is reusable, so once it is public, anyone could gift the
//       user a dust position and have the relayer redeem it, again and again.
//       A second POST while one is queued answers that job's id (409 once it
//       has mined); a FAILED one may be retried;
//     - execution: CTF.redeemPositions(jUSD, 0x0, conditionId, [1, 2]),
//       checked once more against policy.allowCall;
//     - after the receipt, recordExternalRedeem(slug, user, txHash).
//
// Reverts are decoded with the DelegationManager / DeleGator error ABI (and
// Error(string), which the caveat enforcers use).
//
// The checks are plain functions over injected reads (Kind7702Reads), and the
// routes and the job handler are built by makeK7702Kind(deps) over injected
// chain, queue and send dependencies (K7702Deps), so test/relayer-7702.test.ts
// runs all of them offline. The kind-module contract with relayer/routes.ts:
// register(app) and handleRelayJob(payload, ctx), bound to the live deps; one
// relaySend per job; RelayError for a refusal (the job fails at once).

import type { FastifyInstance, FastifyReply } from "fastify";
import {
  decodeErrorResult,
  getAddress,
  isAddress,
  isHex,
  maxUint256,
  pad,
  parseAbi,
  recoverTypedDataAddress,
  type Address,
  type Hex,
  type PublicClient,
  type SignedAuthorization,
} from "viem";
import { recoverAuthorizationAddress } from "viem/utils";
import {
  DELEGATION_MANAGER,
  DELEGATOR_7702,
  buildTemplate,
  checksumAddress,
  delegateOf,
  delegationTypedData,
  encodeRedeemDelegations,
  executionFor,
  isSameAddress,
  templateMismatch,
  type DelegationTemplateKind,
  type DelegationTemplateParams,
  type Execution,
  type SignedDelegation,
} from "@verex/sdk";
import { prisma } from "../db";
import { SMART_ACCOUNT_CHAIN_IDS, loadChain, relayerAddress, type ChainCtx } from "../chain";
import { recordExternalRedeem } from "../resolve";
import { revertDetail } from "../revert";
import { MAX_GAS_SETUP, RelayError, assertAllowedCall } from "./policy";
import {
  enqueueRelay,
  relayPrecheck,
  relaySend,
  replyRelayError,
  type RelayJobCtx,
  type RelayPayload,
  type RelayRequest,
  type RelaySendArgs,
  type RelaySendResult,
} from "./send";

/// The Sepolia fork's chain id. The MetaMask v1.3.0 contracts (DeleGator,
/// DelegationManager, enforcers) exist there and on the Jayverse devnet
/// (chain.ts SMART_ACCOUNT_CHAIN_IDS); 7702 relaying runs nowhere else.
export const FORK_CHAIN_ID = 11155111;

/// A redeem is one redeemDelegations with one execution (~230k gas on the
/// fork); the setup cap of spec §4 covers it with room to spare.
export const MAX_GAS_REDEEM = MAX_GAS_SETUP;

/// The setup delegations, in the order the body carries them.
export const SETUP_TEMPLATES: readonly ["jusdApprove", "ctfApprove"] = ["jusdApprove", "ctfApprove"];

/// A 65-byte ECDSA signature (r ‖ s ‖ v): the DeleGator's isValidSignature
/// (and the DelegationManager's EOA path) accept nothing else.
const SIG65_RE = /^0x[0-9a-fA-F]{130}$/;
const TX_HASH_RE = /^0x[0-9a-fA-F]{64}$/;

/// What the checks need from the chain config.
export interface Kind7702Context {
  chainId: number;
  jusd: Address;
  ctf: Address;
  /// The ACTIVE exchange (`/config.exchange`): the approval templates name it.
  exchange: Address;
  /// The relayer's address: the delegate of every template.
  relayer: Address;
}

/// The market row a redeem needs.
export interface Market7702Row {
  slug: string;
  status: string;
  conditionId: string;
  yesTokenId: string;
  noTokenId: string;
}

/// A RELAY job for the same 7702 redeem (user, slug) or setup (user, exchange).
export interface RedeemJobRow {
  id: string;
  status: string;
}
export type SetupJobRow = RedeemJobRow;

/// The reads the checks make (live: chain.publicClient and Prisma).
export interface Kind7702Reads {
  getCode(address: Address): Promise<Hex | undefined>;
  /// The user's next nonce (block tag "pending").
  getTransactionCount(address: Address): Promise<number>;
  findMarket(slug: string): Promise<Market7702Row | null>;
  /// CTF ERC-1155 balanceOfBatch([holder, …], tokenIds), in tokenIds' order.
  positionBalances(holder: Address, tokenIds: readonly bigint[]): Promise<readonly bigint[]>;
  /// jUSD allowance(owner → spender).
  jusdAllowance(owner: Address, spender: Address): Promise<bigint>;
  /// CTF isApprovedForAll(owner, operator).
  ctfApproved(owner: Address, operator: Address): Promise<boolean>;
  /// RELAY jobs of kind 7702, action redeem, for (user, slug) that are
  /// PENDING, RUNNING or CONFIRMED.
  redeemJobs(user: Address, slug: string): Promise<readonly RedeemJobRow[]>;
  /// RELAY jobs of kind 7702, action setup, for (user, exchange) that are
  /// PENDING or RUNNING, newest first.
  setupJobs(user: Address, exchange: Address): Promise<readonly SetupJobRow[]>;
}

const reject = (message: string) => new RelayError("rejected", message);

/// A refusal because the action is already done: the route answers 409 (the
/// `code` stays "rejected", which the web already maps); inside a RELAY job it
/// fails at once like any RelayError.
export class RelayConflictError extends RelayError {
  readonly httpStatus = 409 as const;
  constructor(
    readonly conflict: "alreadySetUp" | "alreadyRedeemed",
    message: string,
  ) {
    super("rejected", message);
    this.name = "RelayConflictError";
  }
}

/// The routes' error answer: 409 for a RelayConflictError, else replyRelayError.
export function replyKind7702Error(reply: FastifyReply, e: unknown) {
  if (e instanceof RelayConflictError) {
    return reply.status(e.httpStatus).send({ error: e.message, code: e.code, conflict: e.conflict });
  }
  return replyRelayError(reply, e);
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function parseAddress(v: unknown, what: string): Address {
  if (typeof v !== "string" || !isAddress(v, { strict: false })) throw reject(`${what} is not a 0x address`);
  return getAddress(v);
}

/// A non-negative safe integer sent as a number, a decimal string or a 0x hex string.
function parseUint(v: unknown, what: string): number {
  let n: number = NaN;
  if (typeof v === "number") n = v;
  else if (typeof v === "string" && /^[0-9]{1,16}$/.test(v)) n = Number(v);
  else if (typeof v === "string" && /^0x[0-9a-fA-F]{1,13}$/.test(v)) n = Number(BigInt(v));
  if (!Number.isSafeInteger(n) || n < 0) throw reject(`${what} must be a non-negative integer`);
  return n;
}

/// r or s: up to 32 bytes of hex, left-padded to 32.
function parseWord(v: unknown, what: string): Hex {
  if (typeof v !== "string" || !/^0x[0-9a-fA-F]{1,64}$/.test(v)) throw reject(`${what} must be a 32-byte hex value`);
  return pad(v as Hex, { size: 32 });
}

// ── Code ────────────────────────────────────────────────────────────────────

export type CodeState =
  | { kind: "empty" }
  | { kind: "verex" }
  | { kind: "foreign"; delegate: Address }
  | { kind: "contract" };

/// What sits at the user's address: nothing (a plain EOA), the designator of
/// Verex's DeleGator (`0xef0100 ‖ 0x63c0…`), another 7702 delegate, or
/// contract code.
export function codeState(code: Hex | string | null | undefined): CodeState {
  if (code === undefined || code === null || code === "" || code === "0x") return { kind: "empty" };
  const delegate = delegateOf(code);
  if (delegate === null) return { kind: "contract" };
  return isSameAddress(delegate, DELEGATOR_7702) ? { kind: "verex" } : { kind: "foreign", delegate };
}

function assertSmartAccountChain(ctx: Kind7702Context) {
  if (!SMART_ACCOUNT_CHAIN_IDS.has(ctx.chainId)) {
    throw new RelayError(
      "disabled",
      `7702 relaying runs only where the MetaMask contracts are (chains ${[...SMART_ACCOUNT_CHAIN_IDS].join(", ")}), not chain ${ctx.chainId}`,
    );
  }
}

/// The template parameters for `user` (spec T11: delegate = the relayer,
/// the active exchange as the approvals' spender).
export function templateParams(user: Address, ctx: Kind7702Context): DelegationTemplateParams {
  return { delegator: user, delegate: ctx.relayer, jusd: ctx.jusd, ctf: ctx.ctf, exchange: ctx.exchange };
}

// ── The authorization ───────────────────────────────────────────────────────

/// The body's authorization as viem's SignedAuthorization. Numbers may arrive
/// as numbers, decimal or hex strings (bigints travel as strings); `v`
/// (27/28) stands in for a missing `yParity`.
export function parseAuthorization(v: unknown): SignedAuthorization {
  if (!isRecord(v)) throw reject("authorization must be an object {address, chainId, nonce, r, s, yParity}");
  const address = parseAddress(v.address, "authorization.address");
  const chainId = parseUint(v.chainId, "authorization.chainId");
  const nonce = parseUint(v.nonce, "authorization.nonce");
  const r = parseWord(v.r, "authorization.r");
  const s = parseWord(v.s, "authorization.s");
  let yParity: number;
  if (v.yParity !== undefined && v.yParity !== null) {
    yParity = parseUint(v.yParity, "authorization.yParity");
  } else if (v.v !== undefined && v.v !== null) {
    const legacy = parseUint(v.v, "authorization.v");
    yParity = legacy === 27 ? 0 : legacy === 28 ? 1 : legacy;
  } else {
    throw reject("authorization.yParity is missing");
  }
  if (yParity !== 0 && yParity !== 1) throw reject("authorization.yParity must be 0 or 1");
  return { address, chainId, nonce, r, s, yParity };
}

/// The offline half of the authorization rule: chainId the API's chain (never
/// 0, which every chain would accept), the DeleGator, and the user's signature.
/// The nonce is checked against the chain in `settleSetupAuthorization`.
export async function checkAuthorization(
  auth: SignedAuthorization,
  user: Address,
  ctx: Kind7702Context,
): Promise<void> {
  if (auth.chainId === 0) {
    throw reject(`authorization chainId 0 is valid on every chain — sign it for chain ${ctx.chainId}`);
  }
  if (auth.chainId !== ctx.chainId) {
    throw reject(`authorization chainId must be ${ctx.chainId}, not ${auth.chainId}`);
  }
  if (!isSameAddress(auth.address, DELEGATOR_7702)) {
    throw reject(`authorization must delegate to EIP7702StatelessDeleGator ${DELEGATOR_7702}, not ${auth.address}`);
  }
  let signer: Address;
  try {
    signer = await recoverAuthorizationAddress({ authorization: auth });
  } catch {
    throw reject("authorization signature does not recover to an address");
  }
  if (!isSameAddress(signer, user)) throw reject(`authorization is signed by ${signer}, not the user ${user}`);
}

// ── Delegations ─────────────────────────────────────────────────────────────

/// `d` must be exactly the `kind` template for `params` (templateMismatch),
/// carry a 65-byte signature, and that signature must recover to the
/// delegator over the DelegationManager domain. Returns the REBUILT template
/// with the signature: nothing else from the body is ever relayed.
export async function checkDelegation(
  d: unknown,
  kind: DelegationTemplateKind,
  params: DelegationTemplateParams,
  chainId: number,
  label: string,
): Promise<SignedDelegation> {
  const why = templateMismatch(d, kind, params);
  if (why) throw reject(`${label} (${kind}): ${why}`);
  const signature = (d as { signature?: unknown }).signature;
  if (typeof signature !== "string" || !SIG65_RE.test(signature)) {
    throw reject(`${label} (${kind}): signature must be a 65-byte hex string`);
  }
  const rebuilt: SignedDelegation = { ...buildTemplate(kind, params), signature: signature as Hex };
  let signer: Address;
  try {
    signer = await recoverTypedDataAddress({ ...delegationTypedData(rebuilt, chainId), signature: rebuilt.signature });
  } catch {
    throw reject(`${label} (${kind}): signature does not recover to an address`);
  }
  if (!isSameAddress(signer, params.delegator)) {
    throw reject(`${label} (${kind}) is signed by ${signer}, not the user ${params.delegator}`);
  }
  return rebuilt;
}

// ── Setup ───────────────────────────────────────────────────────────────────

export interface ParsedSetup {
  user: Address;
  params: DelegationTemplateParams;
  /// Rebuilt templates with the user's signatures: [jusdApprove, ctfApprove].
  delegations: [SignedDelegation, SignedDelegation];
  /// Checked offline (chainId, DeleGator, signer); null when none was sent.
  authorization: SignedAuthorization | null;
}

/// The setup body, checked without the chain (see the file comment).
export async function parseSetupBody(body: unknown, ctx: Kind7702Context): Promise<ParsedSetup> {
  assertSmartAccountChain(ctx);
  if (!isRecord(body)) throw reject("body must be a JSON object {user, authorization?, delegations}");
  const user = parseAddress(body.user, "user");
  if (isSameAddress(user, ctx.relayer)) throw reject("the user cannot be the relayer");
  const params = templateParams(user, ctx);
  const list = body.delegations;
  if (!Array.isArray(list) || list.length !== SETUP_TEMPLATES.length) {
    throw reject(`delegations must be [${SETUP_TEMPLATES.join(", ")}]`);
  }
  const d0 = await checkDelegation(list[0], SETUP_TEMPLATES[0], params, ctx.chainId, "delegation 0");
  const d1 = await checkDelegation(list[1], SETUP_TEMPLATES[1], params, ctx.chainId, "delegation 1");
  let authorization: SignedAuthorization | null = null;
  if (body.authorization !== undefined && body.authorization !== null) {
    authorization = parseAuthorization(body.authorization);
    await checkAuthorization(authorization, user, ctx);
  }
  return { user, params, delegations: [d0, d1], authorization };
}

/// The authorization the setup transaction carries, from the user's code:
///   - no code: the authorization is required, with nonce == the user's nonce;
///   - already Verex's DeleGator: none (an authorization sent anyway is dropped);
///   - another delegate or contract code: refused.
export async function settleSetupAuthorization(
  p: ParsedSetup,
  reads: Pick<Kind7702Reads, "getCode" | "getTransactionCount">,
): Promise<SignedAuthorization | null> {
  const state = codeState(await reads.getCode(p.user));
  switch (state.kind) {
    case "verex":
      return null;
    case "foreign":
      throw reject(
        `user ${p.user} is already delegated to ${state.delegate}, not Verex's DeleGator ${DELEGATOR_7702} — refusing to set it up`,
      );
    case "contract":
      throw reject(`user ${p.user} has contract code; only an EOA can be set up`);
    case "empty": {
      if (!p.authorization) {
        throw reject(
          `user ${p.user} is not delegated yet — send the 7702 authorization (DeleGator ${DELEGATOR_7702}, this chain's id, the user's nonce)`,
        );
      }
      const nonce = await reads.getTransactionCount(p.user);
      if (p.authorization.nonce !== nonce) {
        throw reject(`authorization nonce must be ${nonce} (the user's current nonce), not ${p.authorization.nonce}`);
      }
      return p.authorization;
    }
  }
}

/// The setup transaction: redeemDelegations([jusdApprove, ctfApprove]) to the
/// DelegationManager, type 4 when it carries the authorization.
export function setupRequest(p: ParsedSetup, authorization: SignedAuthorization | null): RelayRequest {
  const data = encodeRedeemDelegations([
    { delegations: [p.delegations[0]], execution: executionFor(SETUP_TEMPLATES[0], p.params) },
    { delegations: [p.delegations[1]], execution: executionFor(SETUP_TEMPLATES[1], p.params) },
  ]);
  return { to: DELEGATION_MANAGER, data, ...(authorization ? { authorizationList: [authorization] } : {}) };
}

export interface CheckedSetup {
  parsed: ParsedSetup;
  authorization: SignedAuthorization | null;
  request: RelayRequest;
}

/// Refuse (409) a setup that would change nothing: the user already has the
/// max jUSD allowance (jUSD never draws a max allowance down) and the CTF
/// approval for `exchange`. Called only for a user already on Verex's
/// DeleGator; an exchange whose approvals are missing (B after the flip) or a
/// user who lowered an approval passes.
export async function assertNotSetUp(
  user: Address,
  exchange: Address,
  reads: Pick<Kind7702Reads, "jusdAllowance" | "ctfApproved">,
): Promise<void> {
  const [allowance, approved] = await Promise.all([reads.jusdAllowance(user, exchange), reads.ctfApproved(user, exchange)]);
  if (allowance === maxUint256 && approved) {
    throw new RelayConflictError(
      "alreadySetUp",
      `user ${user} is already set up for exchange ${exchange} (Verex's DeleGator, max jUSD allowance, CTF approval) — nothing to relay`,
    );
  }
}

/// parseSetupBody, then the chain half (the authorization from the user's
/// code; nothing to do when already set up), then the request.
export async function checkSetup(body: unknown, ctx: Kind7702Context, reads: Kind7702Reads): Promise<CheckedSetup> {
  const parsed = await parseSetupBody(body, ctx);
  const authorization = await settleSetupAuthorization(parsed, reads);
  // No authorization means the user is already on Verex's DeleGator.
  if (authorization === null) await assertNotSetUp(parsed.user, ctx.exchange, reads);
  return { parsed, authorization, request: setupRequest(parsed, authorization) };
}

// ── Redeem ──────────────────────────────────────────────────────────────────

export interface ParsedRedeem {
  user: Address;
  slug: string;
  params: DelegationTemplateParams;
  /// The rebuilt redeem template with the user's signature.
  delegation: SignedDelegation;
}

export async function parseRedeemBody(body: unknown, ctx: Kind7702Context): Promise<ParsedRedeem> {
  assertSmartAccountChain(ctx);
  if (!isRecord(body)) throw reject("body must be a JSON object {user, delegation, slug}");
  const user = parseAddress(body.user, "user");
  if (isSameAddress(user, ctx.relayer)) throw reject("the user cannot be the relayer");
  const slug = body.slug;
  if (typeof slug !== "string" || slug.length === 0 || slug.length > 200) throw reject("slug is required");
  const params = templateParams(user, ctx);
  const delegation = await checkDelegation(body.delegation, "redeem", params, ctx.chainId, "delegation");
  return { user, slug, params, delegation };
}

export interface CheckedRedeemChain {
  conditionId: Hex;
  execution: Execution;
  /// Another redeem job for (user, slug) is queued or running: the route
  /// answers its id instead of queueing a second one. Null otherwise (and
  /// always null inside a job).
  inFlightJobId: string | null;
}

/// What the earlier relayed redeems of (user, slug) allow: a CONFIRMED one
/// (other than `self`) means the relayer already redeemed this market for the
/// user, a PENDING / RUNNING one is answered by its id at the route. `jobs`
/// newest first; FAILED jobs are not passed in and never count.
export function priorRedeems(
  jobs: readonly RedeemJobRow[],
  self: string | null,
): { confirmed: string | null; inFlight: string | null } {
  let confirmed: string | null = null;
  let inFlight: string | null = null;
  for (const j of jobs) {
    if (j.id === self) continue;
    if (j.status === "CONFIRMED") confirmed ??= j.id;
    else if (j.status === "PENDING" || j.status === "RUNNING") inFlight ??= j.id;
  }
  return { confirmed, inFlight };
}

/// The chain half of a redeem: the user is Verex's 7702 account, the market
/// is RESOLVED, the execution passes the shared allowlist, the user holds
/// something to redeem (a redeem of nothing would only burn relayer gas), and
/// the relayer has not already redeemed this market for the user (file
/// header). `jobId` is the RELAY job running the check, which never counts
/// against itself; queued duplicates only matter at the route.
export async function checkRedeemOnChain(
  p: ParsedRedeem,
  ctx: Kind7702Context,
  reads: Kind7702Reads,
  opts: { jobId?: string } = {},
): Promise<CheckedRedeemChain> {
  const state = codeState(await reads.getCode(p.user));
  if (state.kind !== "verex") {
    throw reject(
      state.kind === "foreign"
        ? `user ${p.user} is delegated to ${state.delegate}, not Verex's DeleGator ${DELEGATOR_7702}`
        : `user ${p.user} is not set up (no 7702 delegation to ${DELEGATOR_7702}) — run the setup first`,
    );
  }
  const market = await reads.findMarket(p.slug);
  if (!market) throw reject(`market ${p.slug} not found`);
  if (market.status !== "RESOLVED") throw reject(`market ${p.slug} is not resolved yet (status ${market.status})`);
  if (!/^0x[0-9a-fA-F]{64}$/.test(market.conditionId)) throw reject(`market ${p.slug} has no valid conditionId`);
  const conditionId = market.conditionId as Hex;
  const execution = executionFor("redeem", { jusd: ctx.jusd, ctf: ctx.ctf, conditionId });
  assertAllowedCall(
    { to: execution.target, data: execution.callData, value: execution.value },
    { jusd: ctx.jusd, ctf: ctx.ctf, activeExchange: ctx.exchange, owner: p.user, resolvedConditionIds: [conditionId] },
  );
  if (!/^\d{1,78}$/.test(market.yesTokenId) || !/^\d{1,78}$/.test(market.noTokenId)) {
    throw reject(`market ${p.slug} has no valid position ids`);
  }
  const balances = await reads.positionBalances(p.user, [BigInt(market.yesTokenId), BigInt(market.noTokenId)]);
  if (balances.length !== 2) throw new Error(`balanceOfBatch answered ${balances.length} balances for 2 ids`);
  if (balances.every((b) => b === 0n)) throw reject(`user ${p.user} holds no ${p.slug} outcome tokens — nothing to redeem`);

  const prior = priorRedeems(await reads.redeemJobs(p.user, p.slug), opts.jobId ?? null);
  if (prior.confirmed) {
    throw new RelayConflictError(
      "alreadyRedeemed",
      `the relayer already redeemed ${p.slug} for ${p.user} (job ${prior.confirmed}); it redeems each market once per account`,
    );
  }
  return { conditionId, execution, inFlightJobId: opts.jobId ? null : prior.inFlight };
}

export function redeemRequest(p: ParsedRedeem, execution: Execution): RelayRequest {
  return { to: DELEGATION_MANAGER, data: encodeRedeemDelegations([{ delegations: [p.delegation], execution }]) };
}

// ── Reverts ─────────────────────────────────────────────────────────────────

/// DelegationManager v1.3.0 and EIP7702StatelessDeleGator v1.3.0 errors
/// (from @metamask/delegation-abis 1.1.0). The caveat enforcers revert with
/// Error(string), which decodeErrorResult adds by itself.
export const DELEGATION_ERRORS_ABI = parseAbi([
  "error AlreadyDisabled()",
  "error AlreadyEnabled()",
  "error BatchDataLengthMismatch()",
  "error CannotUseADisabledDelegation()",
  "error ECDSAInvalidSignature()",
  "error ECDSAInvalidSignatureLength(uint256 length)",
  "error ECDSAInvalidSignatureS(bytes32 s)",
  "error EmptySignature()",
  "error EnforcedPause()",
  "error InvalidAuthority()",
  "error InvalidDelegate()",
  "error InvalidDelegator()",
  "error InvalidEOASignature()",
  "error InvalidERC1271Signature()",
  "error ExecutionFailed()",
  "error NotDelegationManager()",
  "error NotEntryPoint()",
  "error NotEntryPointOrSelf()",
  "error NotSelf()",
  "error UnauthorizedCallContext()",
  "error UnsupportedCallType(bytes1 callType)",
  "error UnsupportedExecType(bytes1 execType)",
]);

/// The revert reason of a failed eth_call / estimateGas against the
/// DelegationManager: a decoded custom error ("InvalidDelegate"), the
/// enforcer's string ("ExactCalldataEnforcer:invalid-calldata"), or what the
/// node said. Undefined when nothing names it.
export function decode7702Revert(e: unknown): string | undefined {
  const causes: any[] = [];
  for (let c: any = e, depth = 0; c && depth < 10; c = c.cause, depth++) causes.push(c);
  for (const c of causes) {
    const raw = typeof c.data === "string" ? c.data : typeof c.data?.data === "string" ? c.data.data : undefined;
    if (raw && isHex(raw) && raw.length >= 10) {
      try {
        const r = decodeErrorResult({ abi: DELEGATION_ERRORS_ABI, data: raw });
        const name: string = r.errorName; // includes "Error" / "Panic", which viem adds to the ABI
        const args = (r.args ?? []) as readonly unknown[];
        if (name === "Error") return String(args[0]);
        return args.length > 0 ? `${name}(${args.map(String).join(", ")})` : name;
      } catch {
        // a selector outside this ABI: fall through to the node's text
      }
    }
  }
  for (const c of causes) {
    if (typeof c.details === "string") {
      const m = /reverted:?\s*(.+)$/i.exec(c.details);
      if (m && m[1]) return m[1].trim();
    }
  }
  // revertDetail's own fallback is viem's metaMessages (the raw call dump):
  // only its named reason or error is worth passing on.
  const named = revertDetail({ cause: e, metaMessages: [] });
  return named ? named : undefined;
}

/// A simulation that reverted, as opposed to a node that didn't answer.
function isRevert(e: unknown): boolean {
  for (let c: any = e, depth = 0; c && depth < 10; c = c.cause, depth++) {
    if (c.name === "ExecutionRevertedError" || c.name === "ContractFunctionRevertedError") return true;
    if (typeof c.details === "string" && /revert/i.test(c.details)) return true;
  }
  return false;
}

/// eth_call the relayed request from the relayer (with its authorizationList,
/// so an un-upgraded user simulates as upgraded). A revert is a refusal with
/// the decoded reason; an RPC failure is rethrown as is.
export async function simulate7702(pc: PublicClient, from: Address, request: RelayRequest): Promise<void> {
  try {
    await pc.call({
      account: from,
      to: request.to,
      data: request.data,
      ...(request.authorizationList && request.authorizationList.length > 0
        ? { authorizationList: request.authorizationList }
        : {}),
    });
  } catch (e) {
    if (isRevert(e)) throw reject(`simulation reverted: ${decode7702Revert(e) ?? "no reason given"}`);
    throw e;
  }
}

// ── Live context and reads ──────────────────────────────────────────────────

const CTF_READ_ABI = parseAbi([
  "function balanceOfBatch(address[] accounts, uint256[] ids) view returns (uint256[])",
  "function isApprovedForAll(address account, address operator) view returns (bool)",
]);
const JUSD_ALLOWANCE_ABI = parseAbi(["function allowance(address owner, address spender) view returns (uint256)"]);

function liveContext(chain: ChainCtx): Kind7702Context {
  const relayer = relayerAddress();
  if (!relayer) throw new RelayError("disabled", "the relayer is off (GET /relayer/status says why)");
  return {
    chainId: chain.chainId,
    jusd: getAddress(chain.jusdAddr),
    ctf: getAddress(chain.ctfAddr),
    exchange: getAddress(chain.exchangeAddr),
    relayer,
  };
}

function liveReads(chain: ChainCtx): Kind7702Reads {
  const pc = chain.publicClient;
  return {
    getCode: (address) => pc.getCode({ address }),
    getTransactionCount: (address) => pc.getTransactionCount({ address, blockTag: "pending" }),
    findMarket: (slug) =>
      prisma.market.findUnique({
        where: { slug },
        select: { slug: true, status: true, conditionId: true, yesTokenId: true, noTokenId: true },
      }),
    positionBalances: (holder, tokenIds) =>
      pc.readContract({
        address: chain.ctfAddr,
        abi: CTF_READ_ABI,
        functionName: "balanceOfBatch",
        args: [tokenIds.map(() => holder), [...tokenIds]],
      }),
    jusdAllowance: (owner, spender) =>
      pc.readContract({ address: chain.jusdAddr, abi: JUSD_ALLOWANCE_ABI, functionName: "allowance", args: [owner, spender] }),
    ctfApproved: (owner, operator) =>
      pc.readContract({ address: chain.ctfAddr, abi: CTF_READ_ABI, functionName: "isApprovedForAll", args: [owner, operator] }),
    redeemJobs: (user, slug) =>
      prisma.chainJob.findMany({
        where: {
          type: "RELAY",
          status: { in: ["PENDING", "RUNNING", "CONFIRMED"] },
          AND: [
            { payload: { path: ["kind"], equals: "7702" } },
            { payload: { path: ["action"], equals: "redeem" } },
            // enqueueRelay stores the subject checksummed.
            { payload: { path: ["subject"], equals: checksumAddress(user) } },
            { payload: { path: ["slug"], equals: slug } },
          ],
        },
        orderBy: { createdAt: "desc" },
        take: 20,
        select: { id: true, status: true },
      }),
    setupJobs: (user, exchange) =>
      prisma.chainJob.findMany({
        where: {
          type: "RELAY",
          status: { in: ["PENDING", "RUNNING"] },
          AND: [
            { payload: { path: ["kind"], equals: "7702" } },
            { payload: { path: ["action"], equals: "setup" } },
            { payload: { path: ["subject"], equals: checksumAddress(user) } },
            // The route stores the exchange the delegations name, checksummed.
            { payload: { path: ["body", "exchange"], equals: checksumAddress(exchange) } },
          ],
        },
        orderBy: { createdAt: "desc" },
        take: 20,
        select: { id: true, status: true },
      }),
  };
}

/// The body's `user`, before anything else is read: relayPrecheck needs it.
function bodyUser(body: unknown): Address {
  if (!isRecord(body)) throw reject("body must be a JSON object");
  return parseAddress(body.user, "user");
}

// ── Dependencies (live by default) ──────────────────────────────────────────

/// One request's (or job's) view of the chain.
export interface K7702Chain {
  /// The checks' context. Throws RelayError("disabled") while the relayer is
  /// off; a resumed job never calls it.
  context(): Kind7702Context;
  /// The active exchange, for a job's result.
  activeExchange: Address;
  reads: Kind7702Reads;
  /// eth_call the relayed request from `from` (simulate7702).
  simulate(from: Address, request: RelayRequest): Promise<void>;
}

/// What the routes and the job handler reach outside this module.
export interface K7702Deps {
  chain(): Promise<K7702Chain>;
  /// relayPrecheck: relayer on, rate limit, budget and the 7702 share (503 / 429 / 503).
  precheck(user: Address): Promise<void>;
  /// enqueueRelay: refuses (429) an `onboard` job past the hourly onboarding cap.
  enqueue(p: RelayPayload): Promise<string>;
  /// The tx an earlier attempt of this job already broadcast, if any.
  priorTxHash(jobId: string): Promise<Hex | null>;
  send(args: RelaySendArgs): Promise<RelaySendResult>;
  recordRedeem(req: { slug: string; address: Address; txHash: Hex }): Promise<{ jusdReceived: number; recorded: boolean }>;
}

async function liveChain(): Promise<K7702Chain> {
  const chain = await loadChain();
  return {
    context: () => liveContext(chain),
    activeExchange: getAddress(chain.exchangeAddr),
    reads: liveReads(chain),
    simulate: (from, request) => simulate7702(chain.publicClient, from, request),
  };
}

const liveDeps: K7702Deps = {
  chain: liveChain,
  precheck: (user) => relayPrecheck(user, { kind: "7702" }),
  enqueue: (p) => enqueueRelay(p),
  async priorTxHash(jobId) {
    // relaySend stores the hash in job.result straight after broadcast.
    const row = await prisma.chainJob.findUnique({ where: { id: jobId }, select: { result: true } });
    const h = isRecord(row?.result) ? row!.result.txHash : undefined;
    return typeof h === "string" && TX_HASH_RE.test(h) ? (h as Hex) : null;
  },
  send: (args) => relaySend(args),
  recordRedeem: (req) => recordExternalRedeem(req),
};

/// What relaySend gets on a resumed job. Never sent: with a stored hash,
/// relaySend only waits for that transaction (send.ts step 1), and re-checking
/// the body would now fail (the user's nonce and code have moved on).
const RESUME_ONLY: RelayRequest = { to: DELEGATION_MANAGER, data: "0x" };

// ── Routes and RELAY jobs ───────────────────────────────────────────────────

export interface K7702Kind {
  register(app: FastifyInstance): void;
  handleRelayJob(payload: RelayPayload, job: RelayJobCtx): Promise<Record<string, unknown>>;
}

/// The kind module bound to `deps` (tests pass fakes; register/handleRelayJob
/// below bind the live deps).
export function makeK7702Kind(deps: K7702Deps): K7702Kind {
  // One check-then-queue at a time per (action, user): two parallel POSTs for
  // the same setup or redeem can't both see "nothing queued" (one API process).
  const locks = new Map<string, Promise<unknown>>();
  function oneAtATime<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = locks.get(key) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.catch(() => undefined);
    locks.set(key, tail);
    void tail.then(() => {
      if (locks.get(key) === tail) locks.delete(key);
    });
    return run;
  }

  function register(app: FastifyInstance): void {
    app.post("/relayer/7702/setup", async (req, reply) => {
      try {
        const body = req.body ?? {};
        const user = bodyUser(body);
        return await oneAtATime(`setup:${user.toLowerCase()}`, async () => {
          await deps.precheck(user);
          const chain = await deps.chain();
          const ctx = chain.context();
          const checked = await checkSetup(body, ctx, chain.reads);
          // The same setup is already queued or running: answer its job.
          const queued = await chain.reads.setupJobs(user, ctx.exchange);
          if (queued.length > 0) return { jobId: queued[0]!.id };
          await chain.simulate(ctx.relayer, checked.request);
          const jobId = await deps.enqueue({
            kind: "7702",
            action: "setup",
            subject: user,
            address: user,
            purpose: "setup",
            // A first delegation is a new account: it counts against the
            // onboarding cap (enqueueRelay refuses past it, 429).
            ...(checked.authorization !== null ? { onboard: true } : {}),
            body: {
              user,
              // The exchange the delegations name (setupJobs matches on it).
              exchange: ctx.exchange,
              // The checked original; the job decides again from the user's code.
              authorization: checked.parsed.authorization,
              delegations: checked.parsed.delegations,
            },
          });
          return { jobId };
        });
      } catch (e) {
        return replyKind7702Error(reply, e);
      }
    });

    app.post("/relayer/7702/redeem", async (req, reply) => {
      try {
        const body = req.body ?? {};
        const user = bodyUser(body);
        return await oneAtATime(`redeem:${user.toLowerCase()}`, async () => {
          await deps.precheck(user);
          const chain = await deps.chain();
          const ctx = chain.context();
          const parsed = await parseRedeemBody(body, ctx);
          const { conditionId, execution, inFlightJobId } = await checkRedeemOnChain(parsed, ctx, chain.reads);
          // The same redeem is already queued: answer its job, queue nothing.
          if (inFlightJobId) return { jobId: inFlightJobId };
          await chain.simulate(ctx.relayer, redeemRequest(parsed, execution));
          const jobId = await deps.enqueue({
            kind: "7702",
            action: "redeem",
            subject: user,
            address: user,
            purpose: "redeem",
            slug: parsed.slug,
            body: { user, slug: parsed.slug, conditionId, delegation: parsed.delegation },
          });
          return { jobId };
        });
      } catch (e) {
        return replyKind7702Error(reply, e);
      }
    });
  }

  async function runSetup(payload: RelayPayload, job: RelayJobCtx): Promise<Record<string, unknown>> {
    const chain = await deps.chain();
    let request = RESUME_ONLY;
    if (!(await deps.priorTxHash(job.jobId))) {
      // Re-checked at run time: the relayer, the active exchange and the user's
      // code may have changed since the route queued it.
      const ctx = chain.context();
      const checked = await checkSetup(payload.body, ctx, chain.reads);
      if (!isSameAddress(checked.parsed.user, payload.subject)) throw reject("job subject is not the setup's user");
      await chain.simulate(ctx.relayer, checked.request);
      request = checked.request;
    }
    const sent = await deps.send({ kind: "7702", subject: payload.subject, request, maxGas: MAX_GAS_SETUP, jobId: job.jobId });
    if (sent.status !== "success") throw reject(`setup transaction ${sent.txHash} reverted on-chain`);
    const state = codeState(await chain.reads.getCode(payload.address));
    return {
      txHash: sent.txHash,
      user: payload.address,
      exchange: chain.activeExchange,
      delegated: state.kind === "verex",
      gasUsed: sent.gasUsed,
      resumed: sent.resumed,
    };
  }

  async function runRedeem(payload: RelayPayload, job: RelayJobCtx): Promise<Record<string, unknown>> {
    const chain = await deps.chain();
    let request = RESUME_ONLY;
    if (!(await deps.priorTxHash(job.jobId))) {
      const ctx = chain.context();
      const parsed = await parseRedeemBody(payload.body, ctx);
      if (!isSameAddress(parsed.user, payload.subject) || parsed.slug !== payload.slug) {
        throw reject("job subject or slug does not match the redeem body");
      }
      const { execution } = await checkRedeemOnChain(parsed, ctx, chain.reads, { jobId: job.jobId });
      request = redeemRequest(parsed, execution);
      await chain.simulate(ctx.relayer, request);
    }
    const sent = await deps.send({ kind: "7702", subject: payload.subject, request, maxGas: MAX_GAS_REDEEM, jobId: job.jobId });
    if (sent.status !== "success") throw reject(`redeem transaction ${sent.txHash} reverted on-chain`);
    const slug = payload.slug ?? "";
    const base = { txHash: sent.txHash, user: payload.address, slug, gasUsed: sent.gasUsed, resumed: sent.resumed };
    try {
      const r = await deps.recordRedeem({ slug, address: payload.address, txHash: sent.txHash });
      return { ...base, jusdReceived: r.jusdReceived, recorded: r.recorded || r.jusdReceived > 0 };
    } catch (e) {
      // The redeem itself mined. A 4xx verdict from the record step is kept
      // with the result (no retry); anything else retries, and the retry only
      // waits on the stored hash before recording again (idempotent on txHash).
      const status = (e as { statusCode?: unknown }).statusCode;
      if (typeof status === "number" && status >= 400 && status < 500) {
        return { ...base, jusdReceived: 0, recorded: false, recordError: (e as Error).message };
      }
      throw e;
    }
  }

  async function handleRelayJob(payload: RelayPayload, job: RelayJobCtx): Promise<Record<string, unknown>> {
    switch (payload.action) {
      case "setup":
        return runSetup(payload, job);
      case "redeem":
        return runRedeem(payload, job);
      default:
        throw reject(`relayer kind "7702" has no action ${JSON.stringify(payload.action)}`);
    }
  }

  return { register, handleRelayJob };
}

const live = makeK7702Kind(liveDeps);

/// POST /relayer/7702/setup and /relayer/7702/redeem (relayer/routes.ts).
export function register(app: FastifyInstance): void {
  live.register(app);
}

/// One RELAY job of kind "7702" on the relayer lane (relayer/routes.ts).
export function handleRelayJob(payload: RelayPayload, job: RelayJobCtx): Promise<Record<string, unknown>> {
  return live.handleRelayJob(payload, job);
}
