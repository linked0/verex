// Relayer kind "7702" (src/relayer/kind-7702.ts, spec §3 WP11): the checks
// behind POST /relayer/7702/setup and /redeem — the pinned delegation
// templates, the 7702 authorization rule (the API's chain id — 11155111 on
// the fork, 313370 on the devnet — never 0; the DeleGator; the user's nonce
// and signature), the user's code, and the
// redeem's market. Offline: fresh throwaway viem keys and injected reads; no
// database, no RPC. Run: `pnpm --filter @verex/api test`.
import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify, { type FastifyInstance } from "fastify";
import {
  decodeFunctionData,
  encodeErrorResult,
  encodeFunctionData,
  getAddress,
  maxUint256,
  parseAbi,
  zeroHash,
  type Address,
  type Hex,
  type SignedAuthorization,
} from "viem";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import {
  DELEGATION_MANAGER,
  DELEGATOR_7702,
  DelegationManagerAbi,
  buildTemplate,
  delegationTypedData,
  designatorFor,
  encodeExecutionSingle,
  exactCalldataCaveat,
  executionFor,
  type Delegation,
  type DelegationTemplateKind,
  type DelegationTemplateParams,
  type SignedDelegation,
} from "@verex/sdk";

import { RelayError, toJsonSafe } from "../src/relayer/policy";
import { enqueueRelay, type RelayPayload, type RelayRequest, type RelaySendArgs, type RelaySendResult } from "../src/relayer/send";
import {
  DELEGATION_ERRORS_ABI,
  FORK_CHAIN_ID,
  RelayConflictError,
  assertNotSetUp,
  checkRedeemOnChain,
  checkSetup,
  codeState,
  decode7702Revert,
  handleRelayJob,
  makeK7702Kind,
  parseAuthorization,
  parseRedeemBody,
  parseSetupBody,
  priorRedeems,
  redeemRequest,
  replyKind7702Error,
  settleSetupAuthorization,
  type K7702Deps,
  type Kind7702Context,
  type Kind7702Reads,
  type Market7702Row,
  type RedeemJobRow,
  type SetupJobRow,
} from "../src/relayer/kind-7702";

const JUSD: Address = "0x9aAE996165b442F77405381fD520F5f5875a79eC";
const CTF: Address = "0xf959D7C9287432B73aC5AfA0e367a2D3895eF0Bc";
const EXCHANGE_A: Address = "0x5CDb61BbEB1251637811776Dc336df5ae6893cE6";
const EXCHANGE_B: Address = "0xADdFC5A8e081398bC233f26A6616fa98B21F3F38";
const DEAD: Address = getAddress("0x000000000000000000000000000000000000dead");
const CONDITION: Hex = `0x${"ab".repeat(32)}`;

// Fresh throwaway keys (spec T17). The relayer here is only an address.
const U: PrivateKeyAccount = privateKeyToAccount(generatePrivateKey());
const OTHER: PrivateKeyAccount = privateKeyToAccount(generatePrivateKey());
const RELAYER: Address = privateKeyToAccount(generatePrivateKey()).address;
const ATTACKER: Address = privateKeyToAccount(generatePrivateKey()).address;

const CTX: Kind7702Context = { chainId: FORK_CHAIN_ID, jusd: JUSD, ctf: CTF, exchange: EXCHANGE_A, relayer: RELAYER };
const PARAMS: DelegationTemplateParams = { delegator: U.address, delegate: RELAYER, jusd: JUSD, ctf: CTF, exchange: EXCHANGE_A };

/// The body as it crosses HTTP: bigints become decimal strings.
const wire = <T>(v: T): unknown => JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x)));

async function sign(d: Delegation, by: PrivateKeyAccount = U): Promise<SignedDelegation> {
  return { ...d, signature: await by.signTypedData(delegationTypedData(d, FORK_CHAIN_ID)) };
}
const signedTemplate = (kind: DelegationTemplateKind, params = PARAMS, by: PrivateKeyAccount = U) =>
  sign(buildTemplate(kind, params), by);

function authFor(o: { by?: PrivateKeyAccount; chainId?: number; nonce?: number; contract?: Address } = {}) {
  return (o.by ?? U).signAuthorization({
    contractAddress: o.contract ?? DELEGATOR_7702,
    chainId: o.chainId ?? FORK_CHAIN_ID,
    nonce: o.nonce ?? 0,
  });
}

/// Fake reads. Allowances and CTF approvals are per spender / operator
/// (default 0 / false); balances are [YES, NO]; redeemJobs and setupJobs are
/// newest first (setupJobs may be a function over a test's own queue).
function reads(o: {
  code?: Hex;
  nonce?: number;
  market?: Market7702Row | null;
  balances?: [bigint, bigint];
  allowances?: Record<string, bigint>;
  approvals?: Record<string, boolean>;
  redeemJobs?: RedeemJobRow[];
  setupJobs?: SetupJobRow[] | ((user: Address, exchange: Address) => SetupJobRow[]);
  calls?: { positionBalances: [Address, readonly bigint[]][]; redeemJobs: [Address, string][]; setupJobs?: [Address, Address][] };
} = {}): Kind7702Reads {
  return {
    getCode: async () => o.code,
    getTransactionCount: async () => o.nonce ?? 0,
    findMarket: async () => (o.market === undefined ? null : o.market),
    positionBalances: async (holder, ids) => {
      o.calls?.positionBalances.push([holder, ids]);
      return ids.map((id) => (id === 1n ? (o.balances?.[0] ?? 0n) : id === 2n ? (o.balances?.[1] ?? 0n) : 0n));
    },
    jusdAllowance: async (_owner, spender) => o.allowances?.[spender.toLowerCase()] ?? 0n,
    ctfApproved: async (_owner, operator) => o.approvals?.[operator.toLowerCase()] ?? false,
    redeemJobs: async (user, slug) => {
      o.calls?.redeemJobs.push([user, slug]);
      return o.redeemJobs ?? [];
    },
    setupJobs: async (user, exchange) => {
      o.calls?.setupJobs?.push([user, exchange]);
      return typeof o.setupJobs === "function" ? o.setupJobs(user, exchange) : (o.setupJobs ?? []);
    },
  };
}

const RESOLVED_MARKET: Market7702Row = {
  slug: "e2e-sw-7702-test",
  status: "RESOLVED",
  conditionId: CONDITION,
  yesTokenId: "1",
  noTokenId: "2",
};

async function setupBody(o: { authorization?: SignedAuthorization | null; delegations?: unknown[] } = {}) {
  const delegations = o.delegations ?? [await signedTemplate("jusdApprove"), await signedTemplate("ctfApprove")];
  const authorization = o.authorization === undefined ? await authFor() : o.authorization;
  return wire({ user: U.address, ...(authorization ? { authorization } : {}), delegations });
}

/// Rejects with a 400 RelayError whose message matches `re`.
async function rejects400(p: Promise<unknown>, re: RegExp) {
  await assert.rejects(p, (e: unknown) => {
    assert.ok(e instanceof RelayError, `expected RelayError, got ${String(e)}`);
    assert.equal(e.code, "rejected");
    assert.equal(e.statusCode, 400);
    assert.match(e.message, re);
    return true;
  });
}

const erc20 = parseAbi(["function approve(address spender, uint256 amount) returns (bool)"]);

// ── Setup: the happy path ───────────────────────────────────────────────────

test("setup: a fresh user's body passes, and the relayed tx is type 4 to the DelegationManager with the rebuilt templates", async () => {
  const body = await setupBody();
  const checked = await checkSetup(body, CTX, reads({ code: undefined, nonce: 0 }));
  assert.equal(checked.parsed.user, U.address);
  assert.ok(checked.authorization);
  assert.equal(checked.request.to, DELEGATION_MANAGER);
  assert.equal(checked.request.authorizationList?.length, 1);
  assert.equal(checked.request.authorizationList?.[0]?.address, DELEGATOR_7702);
  assert.equal(checked.request.authorizationList?.[0]?.chainId, FORK_CHAIN_ID);

  const { functionName, args } = decodeFunctionData({ abi: DelegationManagerAbi, data: checked.request.data });
  assert.equal(functionName, "redeemDelegations");
  const [contexts, modes, executions] = args as unknown as [Hex[], Hex[], Hex[]];
  assert.equal(contexts.length, 2);
  assert.deepEqual(modes, [zeroHash, zeroHash]);
  assert.deepEqual(executions, [
    encodeExecutionSingle(executionFor("jusdApprove", PARAMS)),
    encodeExecutionSingle(executionFor("ctfApprove", PARAMS)),
  ]);
  // The relayed delegations are the SDK templates with the user's signatures, nothing more.
  for (const [i, kind] of (["jusdApprove", "ctfApprove"] as const).entries()) {
    const want = { ...buildTemplate(kind, PARAMS), signature: (body as any).delegations[i].signature };
    assert.deepEqual(checked.parsed.delegations[i], want);
  }
});

test("setup: letter case and extra fields in the body don't reach the chain (rebuilt, not copied)", async () => {
  const d = await signedTemplate("jusdApprove");
  const noisy = {
    ...d,
    delegate: d.delegate.toLowerCase(),
    delegator: d.delegator.toLowerCase(),
    caveats: d.caveats.map((c) => ({ ...c, enforcer: c.enforcer.toLowerCase(), extra: "ignored" })),
    note: "ignored too",
  };
  const body = await setupBody({ delegations: [noisy, await signedTemplate("ctfApprove")] });
  const p = await parseSetupBody(body, CTX);
  assert.deepEqual(p.delegations[0], { ...buildTemplate("jusdApprove", PARAMS), signature: d.signature });
});

// ── Setup: template mismatch ────────────────────────────────────────────────

test("setup: a tampered spender is refused even when the user signed it", async () => {
  const good = buildTemplate("jusdApprove", PARAMS);
  const evilCall = encodeFunctionData({ abi: erc20, functionName: "approve", args: [ATTACKER, maxUint256] });
  const tampered = await sign({ ...good, caveats: good.caveats.map((c, i) => (i === 3 ? exactCalldataCaveat(evilCall) : c)) });
  const body = await setupBody({ delegations: [tampered, await signedTemplate("ctfApprove")] });
  await rejects400(parseSetupBody(body, CTX), /delegation 0 \(jusdApprove\): caveat 3: unexpected terms/);
});

test("setup: every other template deviation is a 400 naming the delegation", async () => {
  const jusd = await signedTemplate("jusdApprove");
  const ctf = await signedTemplate("ctfApprove");
  const cases: [unknown[], RegExp][] = [
    [[ctf, jusd], /delegation 0 \(jusdApprove\)/], // swapped
    [[jusd], /delegations must be \[jusdApprove, ctfApprove\]/],
    [[jusd, ctf, ctf], /delegations must be/],
    [[await signedTemplate("jusdApprove", { ...PARAMS, delegate: ATTACKER }), ctf], /unexpected delegate/],
    [[jusd, await signedTemplate("ctfApprove", { ...PARAMS, exchange: EXCHANGE_B })], /delegation 1 \(ctfApprove\): caveat 3: unexpected terms/],
    [[{ ...jusd, salt: "0x01" }, ctf], /salt must be 0/],
    [[{ ...jusd, authority: `0x${"11".repeat(32)}` }, ctf], /authority must be ROOT/],
    [[{ ...jusd, caveats: jusd.caveats.slice(0, 3) }, ctf], /expected 4 caveats/],
    [[{ ...jusd, signature: "0x" }, ctf], /signature must be a 65-byte hex string/],
    [[await signedTemplate("jusdApprove", PARAMS, OTHER), ctf], /is signed by 0x[0-9a-fA-F]{40}, not the user/],
  ];
  for (const [delegations, re] of cases) {
    await rejects400(parseSetupBody(await setupBody({ delegations }), CTX), re);
  }
  // Signed for exchange B while A is active: the spender differs from the active exchange.
  const forB = { ...PARAMS, exchange: EXCHANGE_B };
  await rejects400(
    parseSetupBody(await setupBody({ delegations: [await signedTemplate("jusdApprove", forB), await signedTemplate("ctfApprove", forB)] }), CTX),
    /delegation 0 \(jusdApprove\): caveat 3: unexpected terms/,
  );
  await rejects400(parseSetupBody(wire({ user: "0x1234", delegations: [jusd, ctf] }), CTX), /user is not a 0x address/);
  await rejects400(parseSetupBody(wire({ user: RELAYER, delegations: [jusd, ctf] }), CTX), /cannot be the relayer/);
});

// ── Setup: the authorization ────────────────────────────────────────────────

test("setup: authorization chainId 0, another chain, another address or another signer is a 400", async () => {
  const cases: [SignedAuthorization, RegExp][] = [
    [await authFor({ chainId: 0 }), /chainId 0 is valid on every chain/],
    [await authFor({ chainId: 1 }), /chainId must be 11155111, not 1/],
    [await authFor({ contract: DEAD }), /must delegate to EIP7702StatelessDeleGator 0x63c0c19a282a1B52b07dD5a65b58948A07DAE32B/],
    [await authFor({ by: OTHER }), new RegExp(`authorization is signed by ${OTHER.address}, not the user ${U.address}`)],
  ];
  for (const [authorization, re] of cases) {
    await rejects400(parseSetupBody(await setupBody({ authorization }), CTX), re);
  }
  const good = wire(await authFor()) as Record<string, unknown>;
  await rejects400(parseSetupBody(await setupBody({ authorization: { ...good, yParity: undefined, v: undefined } as any }), CTX), /yParity is missing/);
  await rejects400(parseSetupBody(await setupBody({ authorization: { ...good, yParity: 2 } as any }), CTX), /yParity must be 0 or 1/);
  assert.throws(() => parseAuthorization("0xdeadbeef"), RelayError);
});

test("setup: the authorization nonce must be the user's current nonce", async () => {
  const p = await parseSetupBody(await setupBody({ authorization: await authFor({ nonce: 0 }) }), CTX);
  await rejects400(settleSetupAuthorization(p, reads({ code: undefined, nonce: 3 })), /nonce must be 3 \(the user's current nonce\), not 0/);
  assert.equal((await settleSetupAuthorization(p, reads({ code: "0x", nonce: 0 })))?.nonce, 0);
});

test("setup: a legacy v (27/28) and decimal-string numbers are accepted", async () => {
  const a = await authFor();
  const legacy = wire({ address: a.address, chainId: String(a.chainId), nonce: "0", r: a.r, s: a.s, v: a.yParity === 0 ? 27 : 28 });
  const parsed = parseAuthorization(legacy);
  assert.deepEqual(parsed, { address: a.address, chainId: FORK_CHAIN_ID, nonce: 0, r: a.r, s: a.s, yParity: a.yParity });
});

// ── Setup: the user's code ──────────────────────────────────────────────────

test("setup: a user already delegated elsewhere, or with contract code, is refused", async () => {
  const p = await parseSetupBody(await setupBody(), CTX);
  await rejects400(
    settleSetupAuthorization(p, reads({ code: designatorFor(DEAD) })),
    new RegExp(`already delegated to ${DEAD}, not Verex's DeleGator`),
  );
  await rejects400(settleSetupAuthorization(p, reads({ code: "0x6080604052" })), /has contract code/);
  assert.deepEqual(codeState(designatorFor(DEAD)), { kind: "foreign", delegate: DEAD });
  assert.deepEqual(codeState(designatorFor(DELEGATOR_7702)), { kind: "verex" });
  assert.deepEqual(codeState(undefined), { kind: "empty" });
});

test("setup: a user already on Verex's DeleGator is set up without an authorization (one sent is dropped)", async () => {
  const withAuth = await checkSetup(await setupBody(), CTX, reads({ code: designatorFor(DELEGATOR_7702), nonce: 1 }));
  assert.equal(withAuth.authorization, null);
  assert.equal(withAuth.request.authorizationList, undefined);
  const without = await checkSetup(await setupBody({ authorization: null }), CTX, reads({ code: designatorFor(DELEGATOR_7702) }));
  assert.equal(without.request.authorizationList, undefined);
  assert.equal(without.request.data, withAuth.request.data);
  // An un-upgraded user must send one.
  await rejects400(checkSetup(await setupBody({ authorization: null }), CTX, reads({ code: undefined })), /not delegated yet — send the 7702 authorization/);
});

// ── Setup: replaying a finished setup (Wave 3F) ─────────────────────────────

/// Rejects with a RelayConflictError (409 at the route) of `conflict`.
async function rejects409(p: Promise<unknown>, conflict: RelayConflictError["conflict"], re: RegExp) {
  await assert.rejects(p, (e: unknown) => {
    assert.ok(e instanceof RelayConflictError, `expected RelayConflictError, got ${String(e)}`);
    assert.equal(e.conflict, conflict);
    assert.equal(e.httpStatus, 409);
    assert.equal(e.code, "rejected");
    assert.equal(e.retryable, false, "a RELAY job fails at once on it");
    assert.match(e.message, re);
    return true;
  });
}

const DONE_ON_A = {
  code: designatorFor(DELEGATOR_7702),
  allowances: { [EXCHANGE_A.toLowerCase()]: maxUint256 },
  approvals: { [EXCHANGE_A.toLowerCase()]: true },
};

test("setup: replaying the public setup of a user who is already set up is a 409 — with or without its authorization", async () => {
  // The first setup's body (authorization at nonce 0) and the same delegations without one.
  for (const body of [await setupBody(), await setupBody({ authorization: null })]) {
    await rejects409(checkSetup(body, CTX, reads({ ...DONE_ON_A, nonce: 1 })), "alreadySetUp", /already set up for exchange 0x5CDb61BbEB1251637811776Dc336df5ae6893cE6 .*nothing to relay/);
  }
});

test("setup: a re-setup still passes when an approval for the active exchange is missing (B after the flip, or one approval lowered)", async () => {
  // After the erc1271 flip: set up on A, nothing on B yet; the body carries B's templates (§8 item 9).
  const ctxB: Kind7702Context = { ...CTX, exchange: EXCHANGE_B };
  const forB = { ...PARAMS, exchange: EXCHANGE_B };
  const bodyB = await setupBody({ authorization: null, delegations: [await signedTemplate("jusdApprove", forB), await signedTemplate("ctfApprove", forB)] });
  const toB = await checkSetup(bodyB, ctxB, reads(DONE_ON_A));
  assert.equal(toB.authorization, null);
  assert.deepEqual(toB.parsed.delegations[0], { ...buildTemplate("jusdApprove", forB), signature: (bodyB as any).delegations[0].signature });
  // …and once B is set up as well, B's replay is refused too.
  const doneOnB = { ...DONE_ON_A, allowances: { [EXCHANGE_B.toLowerCase()]: maxUint256 }, approvals: { [EXCHANGE_B.toLowerCase()]: true } };
  await rejects409(checkSetup(bodyB, ctxB, reads(doneOnB)), "alreadySetUp", /already set up for exchange 0xADdFC5A8e081398bC233f26A6616fa98B21F3F38/);

  // On A: only one of the two approvals in place, or an allowance below max.
  const body = await setupBody({ authorization: null });
  await checkSetup(body, CTX, reads({ ...DONE_ON_A, approvals: {} }));
  await checkSetup(body, CTX, reads({ ...DONE_ON_A, allowances: { [EXCHANGE_A.toLowerCase()]: maxUint256 - 1n } }));
  await checkSetup(body, CTX, reads({ ...DONE_ON_A, allowances: {} }));
});

test("setup: the 'already set up' check never runs for a fresh user (the authorization path)", async () => {
  // A fresh EOA that approved A by itself earlier still needs the delegation: allowed.
  const fresh = await checkSetup(await setupBody(), CTX, reads({ code: undefined, nonce: 0, allowances: DONE_ON_A.allowances, approvals: DONE_ON_A.approvals }));
  assert.ok(fresh.authorization);
  await assertNotSetUp(U.address, EXCHANGE_A, reads({}));
});

test("routes: a RelayConflictError answers 409 {code:'rejected', conflict}; other refusals keep their status", async () => {
  const app = Fastify();
  app.post("/x", async (req, reply) => {
    const which = (req.body as { which: string }).which;
    const e =
      which === "conflict"
        ? new RelayConflictError("alreadySetUp", "already set up")
        : which === "rejected"
          ? new RelayError("rejected", "bad body")
          : new RelayError("rateLimited", "slow down");
    return replyKind7702Error(reply, e);
  });
  await app.ready();
  const conflict = await app.inject({ method: "POST", url: "/x", payload: { which: "conflict" } });
  assert.equal(conflict.statusCode, 409);
  assert.deepEqual(conflict.json(), { error: "already set up", code: "rejected", conflict: "alreadySetUp" });
  assert.equal((await app.inject({ method: "POST", url: "/x", payload: { which: "rejected" } })).statusCode, 400);
  assert.equal((await app.inject({ method: "POST", url: "/x", payload: { which: "rate" } })).statusCode, 429);
  await app.close();
});

test("setup and redeem refuse to run off the Sepolia fork (503 disabled)", async () => {
  await assert.rejects(parseSetupBody(await setupBody(), { ...CTX, chainId: 31337 }), (e: unknown) => {
    assert.ok(e instanceof RelayError);
    assert.equal(e.code, "disabled");
    assert.equal(e.statusCode, 503);
    return true;
  });
  await assert.rejects(parseRedeemBody({}, { ...CTX, chainId: 1 }), (e: unknown) => e instanceof RelayError && e.code === "disabled");
});

test("P3: on the Jayverse devnet (313370) setup and redeem run, signed for 313370; a fork signature doesn't carry over", async () => {
  const DEVNET_ID = 313370;
  const DEVNET: Kind7702Context = { ...CTX, chainId: DEVNET_ID };
  const signFor = async (kind: DelegationTemplateKind, chainId: number) => {
    const d = buildTemplate(kind, PARAMS);
    return { ...d, signature: await U.signTypedData(delegationTypedData(d, chainId)) };
  };
  const devnetDelegations = [await signFor("jusdApprove", DEVNET_ID), await signFor("ctfApprove", DEVNET_ID)];
  const body = await setupBody({ authorization: await authFor({ chainId: DEVNET_ID }), delegations: devnetDelegations });
  const checked = await checkSetup(body, DEVNET, reads({ code: undefined, nonce: 0 }));
  assert.equal(checked.authorization?.chainId, DEVNET_ID);
  assert.equal(checked.request.to, DELEGATION_MANAGER);

  // The fork's (11155111) authorization or delegations are refused on the devnet, and the other way round.
  await rejects400(
    parseSetupBody(await setupBody({ delegations: devnetDelegations }), DEVNET),
    /authorization chainId must be 313370, not 11155111/,
  );
  await rejects400(parseSetupBody(await setupBody({ authorization: await authFor({ chainId: DEVNET_ID }) }), DEVNET), /is signed by 0x[0-9a-fA-F]{40}, not the user/);
  await rejects400(parseSetupBody(body, CTX), /is signed by 0x[0-9a-fA-F]{40}, not the user/);

  // Redeem: the template signed for 313370 checks out on the devnet.
  const redeem = wire({ user: U.address, slug: RESOLVED_MARKET.slug, delegation: await signFor("redeem", DEVNET_ID) });
  const p = await parseRedeemBody(redeem, DEVNET);
  const r = await checkRedeemOnChain(p, DEVNET, reads({ code: designatorFor(DELEGATOR_7702), market: RESOLVED_MARKET, balances: [5n, 0n] }));
  assert.equal(r.conditionId, RESOLVED_MARKET.conditionId);
});

// ── Redeem ──────────────────────────────────────────────────────────────────

async function redeemBody(o: { delegation?: unknown; slug?: string } = {}) {
  return wire({ user: U.address, slug: o.slug ?? RESOLVED_MARKET.slug, delegation: o.delegation ?? (await signedTemplate("redeem")) });
}
const SET_UP = designatorFor(DELEGATOR_7702);

test("redeem: an unresolved or unknown market is a 400", async () => {
  const p = await parseRedeemBody(await redeemBody(), CTX);
  await rejects400(
    checkRedeemOnChain(p, CTX, reads({ code: SET_UP, market: { ...RESOLVED_MARKET, status: "OPEN" }, balances: [5n, 0n] })),
    /market e2e-sw-7702-test is not resolved yet \(status OPEN\)/,
  );
  await rejects400(checkRedeemOnChain(p, CTX, reads({ code: SET_UP, market: null })), /market e2e-sw-7702-test not found/);
});

test("redeem: the user must be set up, sign the redeem template, and hold something", async () => {
  const p = await parseRedeemBody(await redeemBody(), CTX);
  await rejects400(checkRedeemOnChain(p, CTX, reads({ code: undefined, market: RESOLVED_MARKET, balances: [5n, 0n] })), /is not set up/);
  await rejects400(
    checkRedeemOnChain(p, CTX, reads({ code: designatorFor(DEAD), market: RESOLVED_MARKET, balances: [5n, 0n] })),
    /is delegated to 0x000000000000000000000000000000000000dEaD/,
  );
  await rejects400(checkRedeemOnChain(p, CTX, reads({ code: SET_UP, market: RESOLVED_MARKET, balances: [0n, 0n] })), /nothing to redeem/);
  // An approval template is not a redeem delegation.
  await rejects400(parseRedeemBody(await redeemBody({ delegation: await signedTemplate("jusdApprove") }), CTX), /delegation \(redeem\)/);
  // A redeem delegation whose collateral is not jUSD.
  const bad = await signedTemplate("redeem", { ...PARAMS, jusd: ATTACKER });
  await rejects400(parseRedeemBody(await redeemBody({ delegation: bad }), CTX), /delegation \(redeem\): caveat 3: unexpected terms/);
  await rejects400(parseRedeemBody(await redeemBody({ delegation: await signedTemplate("redeem", PARAMS, OTHER) }), CTX), /not the user/);
  await rejects400(parseRedeemBody(wire({ user: U.address, delegation: await signedTemplate("redeem") }), CTX), /slug is required/);
});

test("redeem: the holding is one CTF balanceOfBatch over the market's YES and NO position ids", async () => {
  const p = await parseRedeemBody(await redeemBody(), CTX);
  const calls = { positionBalances: [] as [Address, readonly bigint[]][], redeemJobs: [] as [Address, string][] };
  await rejects400(checkRedeemOnChain(p, CTX, reads({ code: SET_UP, market: RESOLVED_MARKET, balances: [0n, 0n], calls })), /holds no e2e-sw-7702-test outcome tokens — nothing to redeem/);
  assert.deepEqual(calls.positionBalances, [[U.address, [1n, 2n]]]);
  // Either side alone is enough.
  await checkRedeemOnChain(p, CTX, reads({ code: SET_UP, market: RESOLVED_MARKET, balances: [7n, 0n] }));
  await checkRedeemOnChain(p, CTX, reads({ code: SET_UP, market: RESOLVED_MARKET, balances: [0n, 7n] }));
  // A market row without usable position ids is refused before any read.
  await rejects400(checkRedeemOnChain(p, CTX, reads({ code: SET_UP, market: { ...RESOLVED_MARKET, yesTokenId: "" }, balances: [5n, 5n] })), /no valid position ids/);
});

test("redeem: at most one relayed redeem per (user, market) — a gifted dust position can't make the relayer redeem again", async () => {
  const p = await parseRedeemBody(await redeemBody(), CTX);
  const calls = { positionBalances: [] as [Address, readonly bigint[]][], redeemJobs: [] as [Address, string][] };
  // Already CONFIRMED once: the user (or an attacker who gifted 1 unit) holds tokens again → 409.
  await rejects409(
    checkRedeemOnChain(p, CTX, reads({ code: SET_UP, market: RESOLVED_MARKET, balances: [1n, 0n], redeemJobs: [{ id: "r1", status: "CONFIRMED" }], calls })),
    "alreadyRedeemed",
    /already redeemed e2e-sw-7702-test for .* \(job r1\)/,
  );
  assert.deepEqual(calls.redeemJobs, [[U.address, "e2e-sw-7702-test"]]);
  // Queued or running: the route answers that job instead of queueing another.
  for (const status of ["PENDING", "RUNNING"]) {
    const r = await checkRedeemOnChain(p, CTX, reads({ code: SET_UP, market: RESOLVED_MARKET, balances: [1n, 0n], redeemJobs: [{ id: "q1", status }] }));
    assert.equal(r.inFlightJobId, "q1");
  }
  // Nothing before: a fresh redeem.
  assert.equal((await checkRedeemOnChain(p, CTX, reads({ code: SET_UP, market: RESOLVED_MARKET, balances: [1n, 0n] }))).inFlightJobId, null);
  // Inside the job, its own row never counts, and later-queued duplicates don't stop it.
  const inJob = await checkRedeemOnChain(
    p,
    CTX,
    reads({ code: SET_UP, market: RESOLVED_MARKET, balances: [1n, 0n], redeemJobs: [{ id: "q2", status: "PENDING" }, { id: "self", status: "RUNNING" }] }),
    { jobId: "self" },
  );
  assert.equal(inJob.inFlightJobId, null);
  // …but another job that already mined it stops a racing duplicate.
  await rejects409(
    checkRedeemOnChain(p, CTX, reads({ code: SET_UP, market: RESOLVED_MARKET, balances: [1n, 0n], redeemJobs: [{ id: "self", status: "RUNNING" }, { id: "r0", status: "CONFIRMED" }] }), { jobId: "self" }),
    "alreadyRedeemed",
    /job r0/,
  );
});

test("priorRedeems: CONFIRMED and in-flight jobs, newest first, never the job itself", () => {
  const j = (id: string, status: string): RedeemJobRow => ({ id, status });
  assert.deepEqual(priorRedeems([], null), { confirmed: null, inFlight: null });
  assert.deepEqual(priorRedeems([j("b", "PENDING"), j("a", "CONFIRMED")], null), { confirmed: "a", inFlight: "b" });
  assert.deepEqual(priorRedeems([j("c", "CONFIRMED"), j("b", "CONFIRMED")], null), { confirmed: "c", inFlight: null });
  assert.deepEqual(priorRedeems([j("self", "CONFIRMED"), j("x", "FAILED")], "self"), { confirmed: null, inFlight: null });
});

test("redeem: a resolved market gives redeemPositions(jUSD, 0, conditionId, [1, 2]) through the DelegationManager", async () => {
  const p = await parseRedeemBody(await redeemBody(), CTX);
  const { conditionId, execution } = await checkRedeemOnChain(p, CTX, reads({ code: SET_UP, market: RESOLVED_MARKET, balances: [0n, 3n] }));
  assert.equal(conditionId, CONDITION);
  assert.deepEqual(execution, executionFor("redeem", { jusd: JUSD, ctf: CTF, conditionId: CONDITION }));
  const req = redeemRequest(p, execution);
  assert.equal(req.to, DELEGATION_MANAGER);
  assert.equal(req.authorizationList, undefined);
  const { args } = decodeFunctionData({ abi: DelegationManagerAbi, data: req.data });
  const [, , executions] = args as unknown as [Hex[], Hex[], Hex[]];
  assert.deepEqual(executions, [encodeExecutionSingle(execution)]);
});

// ── Reverts and dispatch ────────────────────────────────────────────────────

test("reverts decode with the DelegationManager ABI and the enforcers' Error(string)", () => {
  const enforcer = encodeErrorResult({
    abi: parseAbi(["error Error(string)"]),
    errorName: "Error",
    args: ["ExactCalldataEnforcer:invalid-calldata"],
  });
  // The shape viem gives an eth_call revert: CallExecutionError → … → RpcRequestError {data}.
  const viemLike = { name: "CallExecutionError", details: "execution reverted", cause: { name: "RpcRequestError", data: enforcer } };
  assert.equal(decode7702Revert(viemLike), "ExactCalldataEnforcer:invalid-calldata");
  const custom = encodeErrorResult({ abi: DELEGATION_ERRORS_ABI, errorName: "InvalidDelegate" });
  assert.equal(decode7702Revert({ name: "CallExecutionError", cause: { data: custom } }), "InvalidDelegate");
  assert.equal(
    decode7702Revert({ name: "CallExecutionError", details: "execution reverted: result for condition not received yet" }),
    "result for condition not received yet",
  );
});

// ── The real routes and job handler (makeK7702Kind with fake deps) ──────────

const TX: Hex = `0x${"5e".repeat(32)}`;

/// The kind over fake deps: `r` are the reads; enqueue, simulate, send and
/// recordRedeem are recorded. Payloads go through JSON, as enqueueRelay stores
/// them. `simulateMs` makes the simulation a real wait (an eth_call), so a
/// parallel request gets to run in between.
function harness(r: Kind7702Reads, over: Partial<K7702Deps> = {}, ctx: Kind7702Context = CTX, simulateMs = 0) {
  const enqueued: RelayPayload[] = [];
  const simulated: [Address, RelayRequest][] = [];
  const sent: RelaySendArgs[] = [];
  const recorded: { slug: string; address: Address; txHash: Hex }[] = [];
  const deps: K7702Deps = {
    chain: async () => ({
      context: () => ctx,
      activeExchange: ctx.exchange,
      reads: r,
      simulate: async (from, request) => {
        simulated.push([from, request]);
        if (simulateMs > 0) await new Promise((done) => setTimeout(done, simulateMs));
      },
    }),
    precheck: async () => {},
    enqueue: async (p) => {
      enqueued.push(JSON.parse(JSON.stringify(toJsonSafe(p))));
      return `job-${enqueued.length}`;
    },
    priorTxHash: async () => null,
    send: async (args): Promise<RelaySendResult> => {
      sent.push(args);
      return { txHash: TX, status: "success", gasUsed: 210_000n, resumed: false };
    },
    recordRedeem: async (req) => {
      recorded.push(req);
      return { jusdReceived: 7, recorded: true };
    },
    ...over,
  };
  return { kind: makeK7702Kind(deps), enqueued, simulated, sent, recorded };
}

async function withApp<T>(kind: ReturnType<typeof makeK7702Kind>, fn: (app: FastifyInstance) => Promise<T>): Promise<T> {
  const app = Fastify();
  kind.register(app);
  await app.ready();
  try {
    return await fn(app);
  } finally {
    await app.close();
  }
}

async function post(app: FastifyInstance, url: string, payload: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const r = await app.inject({ method: "POST", url, payload: payload as Record<string, unknown> });
  return { status: r.statusCode, body: r.json() as Record<string, unknown> };
}

test("route /relayer/7702/setup: a fresh user's setup is simulated once and queued with the exchange its delegations name", async () => {
  const calls = { positionBalances: [], redeemJobs: [], setupJobs: [] as [Address, Address][] };
  const h = harness(reads({ code: undefined, nonce: 0, calls }));
  const r = await withApp(h.kind, (app) => setupBody().then((b) => post(app, "/relayer/7702/setup", b)));
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body, { jobId: "job-1" });
  assert.equal(h.simulated.length, 1);
  assert.equal(h.simulated[0]![0], RELAYER);
  assert.equal(h.simulated[0]![1].authorizationList?.length, 1);
  assert.equal(h.enqueued.length, 1);
  const p = h.enqueued[0]!;
  assert.equal(p.kind, "7702");
  assert.equal(p.action, "setup");
  assert.equal(p.subject, U.address);
  assert.equal((p.body as { exchange: string }).exchange, EXCHANGE_A);
  assert.deepEqual(calls.setupJobs, [[U.address, EXCHANGE_A]], "looked for a queued setup for (user, active exchange)");
});

test("route /relayer/7702/setup: a replayed setup of a user who is already set up is 409 {code:'rejected', conflict:'alreadySetUp'}; nothing simulated or queued", async () => {
  const h = harness(reads({ ...DONE_ON_A, nonce: 1 }));
  for (const body of [await setupBody(), await setupBody({ authorization: null })]) {
    const r = await withApp(h.kind, (app) => post(app, "/relayer/7702/setup", body));
    assert.equal(r.status, 409);
    assert.equal(r.body.code, "rejected");
    assert.equal(r.body.conflict, "alreadySetUp");
    assert.match(String(r.body.error), /already set up for exchange 0x5CDb61BbEB1251637811776Dc336df5ae6893cE6/);
  }
  assert.equal(h.simulated.length + h.enqueued.length, 0);
});

test("route /relayer/7702/setup: a second setup while one is queued answers the same jobId and queues nothing — also for two parallel POSTs", async () => {
  // One already PENDING: answered with its id.
  const pending = harness(reads({ code: undefined, nonce: 0, setupJobs: [{ id: "s1", status: "PENDING" }] }));
  const r = await withApp(pending.kind, (app) => setupBody().then((b) => post(app, "/relayer/7702/setup", b)));
  assert.deepEqual(r.body, { jobId: "s1" });
  assert.equal(pending.simulated.length + pending.enqueued.length, 0);

  // Nothing queued yet, two POSTs at once (a double click): one job, the same id for both.
  // The simulation takes 30 ms, so without the per-user lock the second request
  // would find nothing queued while the first is still simulating.
  const queue: SetupJobRow[] = [];
  let h!: ReturnType<typeof harness>;
  h = harness(
    reads({ code: undefined, nonce: 0, setupJobs: () => queue }),
    {
      enqueue: async (p) => {
        h.enqueued.push(JSON.parse(JSON.stringify(toJsonSafe(p))));
        const id = `job-${h.enqueued.length}`;
        queue.unshift({ id, status: "PENDING" });
        return id;
      },
    },
    CTX,
    30,
  );
  const body = await setupBody();
  const [a, b] = await withApp(h.kind, (app) => Promise.all([post(app, "/relayer/7702/setup", body), post(app, "/relayer/7702/setup", body)]));
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  assert.deepEqual(a.body, { jobId: "job-1" });
  assert.deepEqual(b.body, { jobId: "job-1" });
  assert.equal(h.enqueued.length, 1, "one job queued");
  assert.equal(h.simulated.length, 1, "simulated once");

  // A setup queued for another exchange (A, before the flip) doesn't answer one for B.
  const ctxB: Kind7702Context = { ...CTX, exchange: EXCHANGE_B };
  const forB = { ...PARAMS, exchange: EXCHANGE_B };
  const onB = harness(reads({ ...DONE_ON_A, setupJobs: (_u, x) => (x === EXCHANGE_A ? [{ id: "a-job", status: "PENDING" }] : []) }), {}, ctxB);
  const bodyB = await setupBody({ authorization: null, delegations: [await signedTemplate("jusdApprove", forB), await signedTemplate("ctfApprove", forB)] });
  const rb = await withApp(onB.kind, (app) => post(app, "/relayer/7702/setup", bodyB));
  assert.deepEqual(rb.body, { jobId: "job-1" });
  assert.equal((onB.enqueued[0]!.body as { exchange: string }).exchange, EXCHANGE_B);
});

test("route /relayer/7702/redeem: an in-flight redeem answers its jobId (no simulate, no enqueue); after a CONFIRMED one it is 409 alreadyRedeemed", async () => {
  const queued = harness(reads({ code: SET_UP, market: RESOLVED_MARKET, balances: [1n, 0n], redeemJobs: [{ id: "q1", status: "PENDING" }] }));
  const r = await withApp(queued.kind, async (app) => post(app, "/relayer/7702/redeem", await redeemBody()));
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { jobId: "q1" });
  assert.equal(queued.simulated.length + queued.enqueued.length, 0);

  const done = harness(reads({ code: SET_UP, market: RESOLVED_MARKET, balances: [1n, 0n], redeemJobs: [{ id: "r1", status: "CONFIRMED" }] }));
  const c = await withApp(done.kind, async (app) => post(app, "/relayer/7702/redeem", await redeemBody()));
  assert.equal(c.status, 409);
  assert.equal(c.body.code, "rejected");
  assert.equal(c.body.conflict, "alreadyRedeemed");
  assert.equal(done.simulated.length + done.enqueued.length, 0);

  // Holding nothing: 400, nothing simulated or queued.
  const empty = harness(reads({ code: SET_UP, market: RESOLVED_MARKET, balances: [0n, 0n] }));
  const e = await withApp(empty.kind, async (app) => post(app, "/relayer/7702/redeem", await redeemBody()));
  assert.equal(e.status, 400);
  assert.match(String(e.body.error), /nothing to redeem/);
  assert.equal(empty.simulated.length + empty.enqueued.length, 0);

  // A fresh redeem is simulated and queued once.
  const fresh = harness(reads({ code: SET_UP, market: RESOLVED_MARKET, balances: [1n, 0n] }));
  const f = await withApp(fresh.kind, async (app) => post(app, "/relayer/7702/redeem", await redeemBody()));
  assert.deepEqual(f.body, { jobId: "job-1" });
  assert.equal(fresh.simulated.length, 1);
  assert.equal(fresh.enqueued[0]!.slug, RESOLVED_MARKET.slug);
});

test("routes: the relayer's own limits answer 429 / 503 before anything is read", async () => {
  const limited = harness(reads({ code: undefined }), { precheck: async () => { throw new RelayError("rateLimited", "rate limit: 6 relayed actions per minute per owner"); } });
  const r = await withApp(limited.kind, (app) => setupBody().then((b) => post(app, "/relayer/7702/setup", b)));
  assert.equal(r.status, 429);
  assert.equal(r.body.code, "rateLimited");
  const off = harness(reads({ code: undefined }), { precheck: async () => { throw new RelayError("disabled", "relayer disabled: VEREX_RELAYER_KEY is unset"); } });
  assert.equal((await withApp(off.kind, async (app) => post(app, "/relayer/7702/redeem", await redeemBody()))).status, 503);
  assert.equal(limited.enqueued.length + off.enqueued.length, 0);
});

const jobCtx = { jobId: "job-x", attempts: 0 };

test("job setup: re-checked at run time, then one send; a setup that is already done by then sends nothing", async () => {
  const route = harness(reads({ code: undefined, nonce: 0 }));
  await withApp(route.kind, (app) => setupBody().then((b) => post(app, "/relayer/7702/setup", b)));
  const payload = route.enqueued[0]!;

  const run = harness(reads({ code: undefined, nonce: 0 }));
  const result = await run.kind.handleRelayJob(payload, jobCtx);
  assert.equal(run.sent.length, 1);
  assert.equal(run.sent[0]!.request.to, DELEGATION_MANAGER);
  assert.equal(run.sent[0]!.request.authorizationList?.length, 1);
  assert.equal(run.sent[0]!.jobId, "job-x");
  assert.equal(result.txHash, TX);
  assert.equal(result.exchange, EXCHANGE_A);

  // Set up meanwhile (another tab, or MetaMask): the job fails at once, nothing sent.
  const late = harness(reads({ ...DONE_ON_A, nonce: 1 }));
  await rejects409(late.kind.handleRelayJob(payload, jobCtx), "alreadySetUp", /nothing to relay/);
  assert.equal(late.sent.length + late.simulated.length, 0);

  // A resumed job (tx already out) skips the checks and only waits on it.
  const resumed = harness(reads({ ...DONE_ON_A, nonce: 1 }), {
    priorTxHash: async () => TX,
    send: async (args) => {
      resumed.sent.push(args);
      return { txHash: TX, status: "success", gasUsed: 1n, resumed: true };
    },
  });
  const r2 = await resumed.kind.handleRelayJob(payload, jobCtx);
  assert.equal(r2.resumed, true);
  assert.equal(resumed.sent[0]!.request.data, "0x", "resume-only request: relaySend waits on the stored hash");
  assert.equal(resumed.simulated.length, 0);
});

test("job redeem: re-checked, sent once, and recorded for the user", async () => {
  const route = harness(reads({ code: SET_UP, market: RESOLVED_MARKET, balances: [3n, 0n] }));
  await withApp(route.kind, async (app) => post(app, "/relayer/7702/redeem", await redeemBody()));
  const payload = route.enqueued[0]!;
  const run = harness(reads({ code: SET_UP, market: RESOLVED_MARKET, balances: [3n, 0n], redeemJobs: [{ id: "job-x", status: "RUNNING" }] }));
  const result = await run.kind.handleRelayJob(payload, jobCtx);
  assert.equal(run.sent.length, 1);
  assert.deepEqual(run.recorded, [{ slug: RESOLVED_MARKET.slug, address: U.address, txHash: TX }]);
  assert.equal(result.recorded, true);
  assert.equal(result.jusdReceived, 7);
  // Emptied meanwhile: refused, nothing sent.
  const emptied = harness(reads({ code: SET_UP, market: RESOLVED_MARKET, balances: [0n, 0n] }));
  await rejects400(emptied.kind.handleRelayJob(payload, jobCtx), /nothing to redeem/);
  assert.equal(emptied.sent.length, 0);
});

test("a RELAY job with an unknown 7702 action fails at once (RelayError, no retry)", async () => {
  await assert.rejects(
    handleRelayJob({ kind: "7702", action: "withdraw", subject: U.address, address: U.address, body: {} }, { jobId: "j", attempts: 0 }),
    (e: unknown) => e instanceof RelayError && e.retryable === false && /no action "withdraw"/.test(e.message),
  );
});

// ── WP14 final review: the onboarding cap through the real route ───────────

test("route /relayer/7702/setup: the 21st fresh-key setup within an hour is 429; a re-setup without an authorization is no onboarding", async () => {
  // enqueueRelay is the real one, over a fake ChainJob table.
  const jobs: { createdAt: number; payload: Record<string, unknown> }[] = [];
  const now = Date.now();
  const enqueueDeps = {
    store: {
      chainJob: {
        count: async ({ where }: { where: { createdAt: { gt: Date }; payload: { path: string[]; equals: unknown } } }) =>
          jobs.filter((j) => j.createdAt > where.createdAt.gt.getTime() && j.payload[where.payload.path[0]!] === where.payload.equals).length,
      },
    } as never,
    enqueue: async (_type: "RELAY", payload: unknown) => {
      jobs.push({ createdAt: now, payload: payload as Record<string, unknown> });
      return `job-${jobs.length}`;
    },
    now: () => now,
  };
  const h = harness(reads({ code: undefined, nonce: 0 }), { enqueue: (p) => enqueueRelay(p, enqueueDeps) });
  const freshSetup = async () => {
    const k = privateKeyToAccount(generatePrivateKey());
    const params = { ...PARAMS, delegator: k.address };
    return wire({
      user: k.address,
      authorization: await authFor({ by: k }),
      delegations: [await signedTemplate("jusdApprove", params, k), await signedTemplate("ctfApprove", params, k)],
    });
  };
  await withApp(h.kind, async (app) => {
    for (let i = 0; i < 20; i++) {
      const r = await post(app, "/relayer/7702/setup", await freshSetup());
      assert.equal(r.status, 200, JSON.stringify(r.body));
    }
    const r21 = await post(app, "/relayer/7702/setup", await freshSetup());
    assert.equal(r21.status, 429, JSON.stringify(r21.body));
    assert.equal(r21.body.code, "rateLimited");
    assert.match(String(r21.body.error), /at most 20 new accounts per hour/);
  });
  assert.equal(jobs.length, 20);
  assert.ok(jobs.every((j) => j.payload.onboard === true && j.payload.action === "setup"));

  // A user already on Verex's DeleGator re-approving (B after the flip) carries
  // no authorization: it is no onboarding, and still queues at the cap.
  const ctxB: Kind7702Context = { ...CTX, exchange: EXCHANGE_B };
  const forB = { ...PARAMS, exchange: EXCHANGE_B };
  const onB = harness(reads({ ...DONE_ON_A }), { enqueue: (p) => enqueueRelay(p, enqueueDeps) }, ctxB);
  const bodyB = await setupBody({ authorization: null, delegations: [await signedTemplate("jusdApprove", forB), await signedTemplate("ctfApprove", forB)] });
  const rb = await withApp(onB.kind, (app) => post(app, "/relayer/7702/setup", bodyB));
  assert.equal(rb.status, 200, JSON.stringify(rb.body));
  assert.equal(jobs.length, 21);
  assert.equal("onboard" in jobs[20]!.payload, false);
});
