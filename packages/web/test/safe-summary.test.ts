// Design B in the browser (lib/safe.ts and lib/wallet-kinds/safe.ts, spec
// dec-02 §2.4, WP12): the readable SafeTx summary shown before every
// signature, the confirmation gate, the builders, owner signing, and the Safe
// adapter's flows against a faked API and chain.
//
// The web has no test runner of its own; borrow the API's tsx:
//   cd packages/web && ../api/node_modules/.bin/tsx --test test/safe-summary.test.ts
//
// Offline: the API is a stubbed `fetch`, the chain a fake PublicClient, and
// signing uses a fresh viem key (local accounts sign in-process).
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createWalletClient,
  decodeFunctionData,
  encodeFunctionData,
  getAddress,
  http,
  parseAbi,
  recoverTypedDataAddress,
  zeroAddress,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import {
  CTFExchangeAbi,
  MULTISEND_CALL_ONLY_130,
  MultiSendAbi,
  buildSafeTx,
  createProxyTypedData,
  recoverCancelSigner,
  recoverOrderSigner,
  safeTxTypedData,
  type SafeTx,
} from "@verex/sdk";

import type { ApiConfig } from "../src/lib/api";
import { translator } from "../src/lib/i18n";
import {
  buildApproveSafeTx,
  buildCancelSafeTx,
  buildRedeemSafeTx,
  buildWithdrawSafeTx,
  confirmSafeCreate,
  confirmSafeTx,
  describeSafeTx,
  normalizeV,
  safeAddress,
  safeCreateText,
  safeTxSummaryText,
  setSafeConfirm,
  signCreateProxy,
  signSafeTx,
  type DescribeContext,
} from "../src/lib/safe";
import type { TradingAccount } from "../src/lib/trading-account";
import { buildLimitOrder, type ReadySigner } from "../src/lib/wallet-signing";
import { WalletStepError } from "../src/lib/wallets";
import { kindConfig, type KindContext } from "../src/lib/wallet-kinds/types";
import { safeAdapter } from "../src/lib/wallet-kinds/safe";

const CHAIN_ID = 11155111;
const EXCHANGE_A = getAddress("0x5CDb61BbEB1251637811776Dc336df5ae6893cE6");
const EXCHANGE_B = getAddress("0xADdFC5A8e081398bC233f26A6616fa98B21F3F38");
const CTF = getAddress("0xf959D7C9287432B73aC5AfA0e367a2D3895eF0Bc");
const JUSD = getAddress("0x9aAE996165b442F77405381fD520F5f5875a79eC");
const FACTORY = getAddress("0xDeED1eee6f80176aBF5d9f2Ba95c613891Fe7877");
const SAFE = getAddress("0x5afe5afe5afe5afe5afe5afe5afe5afe5afe5afe");
const STRANGER = getAddress("0x2222222222222222222222222222222222222222");
const CID = `0x${"ab".repeat(32)}` as Hex;
const MAX = BigInt("0x" + "f".repeat(64));
const ZERO = BigInt(0);

const ownerAcct = privateKeyToAccount(generatePrivateKey());
const OWNER = ownerAcct.address;
const en = translator("en");
const ko = translator("ko");

const DESCRIBE: DescribeContext = {
  safe: SAFE,
  owner: OWNER,
  jusd: JUSD,
  ctf: CTF,
  exchanges: [EXCHANGE_A, EXCHANGE_B],
  markets: { [CID.toLowerCase()]: "will-it-rain" },
};

const tokenAbi = parseAbi([
  "function transfer(address to, uint256 amount) returns (bool)",
  "function approve(address spender, uint256 amount) returns (bool)",
]);

// ── describeSafeTx ──────────────────────────────────────────────────────────

test("describe: a redeem names the market", () => {
  const s = describeSafeTx(buildRedeemSafeTx({ ctf: CTF, jusd: JUSD, conditionId: CID, nonce: BigInt(4) }), DESCRIBE);
  assert.equal(s.purpose, "redeem");
  assert.deepEqual(s.unknown, []);
  assert.deepEqual(s.lines, [{ key: "safe.summary.redeem", vars: { market: "will-it-rain" } }]);
  assert.equal(s.nonce, BigInt(4));
  // an unnamed condition falls back to the condition id
  const bare = describeSafeTx(buildRedeemSafeTx({ ctf: CTF, jusd: JUSD, conditionId: CID, nonce: ZERO }), { ...DESCRIBE, markets: undefined });
  assert.match(bare.lines[0]!.vars.market!, /^0xabababab/);
});

test("describe: a withdraw says how much goes to which owner", () => {
  const s = describeSafeTx(buildWithdrawSafeTx({ jusd: JUSD, owner: OWNER, amountE6: BigInt(12_500_000), nonce: ZERO }), DESCRIBE);
  assert.equal(s.purpose, "withdraw");
  assert.deepEqual(s.lines, [
    { key: "safe.summary.withdraw", vars: { amount: "12.5", owner: `${OWNER.slice(0, 6)}…${OWNER.slice(-4)}` } },
  ]);
  assert.throws(() => buildWithdrawSafeTx({ jusd: JUSD, owner: OWNER, amountE6: ZERO, nonce: ZERO }), /positive/);
});

test("describe: a transfer to anyone but the owner is unknown, never a withdraw", () => {
  const tx = buildSafeTx({ to: JUSD, data: encodeFunctionData({ abi: tokenAbi, functionName: "transfer", args: [STRANGER, BigInt(1)] }), nonce: ZERO });
  const s = describeSafeTx(tx, DESCRIBE);
  assert.equal(s.purpose, null);
  assert.equal(s.lines.length, 0);
  assert.match(s.unknown[0]!, /not to the owner/);
});

test("describe: an approve MultiSend is one line per exchange; approving anything else is unknown", () => {
  const forB = describeSafeTx(buildApproveSafeTx({ jusd: JUSD, ctf: CTF, exchange: EXCHANGE_B, nonce: BigInt(2) }), DESCRIBE);
  assert.equal(forB.purpose, "approve");
  assert.deepEqual(forB.lines, [{ key: "safe.summary.approve", vars: { exchange: "0xADdF…3F38" } }]);
  const ctfOnly = buildApproveSafeTx({ jusd: JUSD, ctf: CTF, exchange: EXCHANGE_A, nonce: ZERO, steps: ["ctf"] });
  const inner = decodeFunctionData({ abi: MultiSendAbi, data: ctfOnly.data });
  assert.equal(inner.functionName, "multiSend");
  assert.equal(ctfOnly.operation, 1);
  assert.equal(ctfOnly.to, MULTISEND_CALL_ONLY_130);
  const rogue = buildApproveSafeTx({ jusd: JUSD, ctf: CTF, exchange: STRANGER, nonce: ZERO });
  const s = describeSafeTx(rogue, DESCRIBE);
  assert.equal(s.purpose, null);
  assert.equal(s.unknown.length, 2);
});

test("describe: on-chain cancels on a known exchange; another maker's order is unknown", () => {
  const nonceTx = buildCancelSafeTx({ exchange: EXCHANGE_A, nonce: ZERO });
  assert.deepEqual(describeSafeTx(nonceTx, DESCRIBE).lines, [{ key: "safe.summary.cancel", vars: { exchange: "0x5CDb…3cE6" } }]);
  const order = { ...buildLimitOrder({ tokenId: "1", side: "BUY", amount: 1, price: 0.5, maker: SAFE, signer: OWNER, signatureType: 2, nonce: ZERO }) };
  const own = describeSafeTx(buildCancelSafeTx({ exchange: EXCHANGE_B, nonce: ZERO, order }), DESCRIBE);
  assert.equal(own.purpose, "cancel");
  const theirs = describeSafeTx(buildCancelSafeTx({ exchange: EXCHANGE_B, nonce: ZERO, order: { ...order, maker: STRANGER } }), DESCRIBE);
  assert.match(theirs.unknown[0]!, /another maker/);
  const decoded = decodeFunctionData({ abi: CTFExchangeAbi, data: buildCancelSafeTx({ exchange: EXCHANGE_B, nonce: ZERO, order }).data });
  assert.equal(decoded.functionName, "cancelOrder");
});

test("describe: refund fields, ETH, a stray delegatecall and unknown contracts are all flagged", () => {
  const base = buildRedeemSafeTx({ ctf: CTF, jusd: JUSD, conditionId: CID, nonce: ZERO });
  const flagged: [SafeTx, RegExp][] = [
    [{ ...base, safeTxGas: BigInt(1) }, /gas refund fields/],
    [{ ...base, gasPrice: BigInt(1), gasToken: JUSD }, /gas refund fields/],
    [{ ...base, refundReceiver: STRANGER }, /refund to/],
    [{ ...base, value: BigInt(1) }, /sends .* ETH/],
    [{ ...base, operation: 1 }, /delegatecall to/],
    [buildSafeTx({ to: STRANGER, data: "0xdeadbeef", nonce: ZERO }), /unknown call/],
    [buildSafeTx({ to: MULTISEND_CALL_ONLY_130, data: "0x8d80ff0a", operation: 1, nonce: ZERO }), /unreadable MultiSend/],
  ];
  for (const [tx, re] of flagged) {
    const s = describeSafeTx(tx, DESCRIBE);
    assert.equal(s.purpose, null, re.source);
    assert.ok(s.unknown.some((u) => re.test(u)), `${re} in ${JSON.stringify(s.unknown)}`);
  }
});

test("summary text: heading, one line per action, the Safe, its nonce and the owner — in English and Korean", () => {
  const s = describeSafeTx(buildRedeemSafeTx({ ctf: CTF, jusd: JUSD, conditionId: CID, nonce: BigInt(9) }), DESCRIBE);
  const textEn = safeTxSummaryText(s, en, OWNER);
  assert.match(textEn, /^Verex Safe \(no gas\)\n• Redeem this Safe's winnings in will-it-rain\n/);
  assert.ok(textEn.includes(`Trading account: ${SAFE} · #9`));
  assert.ok(textEn.includes(`Owner: ${OWNER}`));
  const textKo = safeTxSummaryText(s, ko, OWNER);
  assert.ok(textKo.includes("will-it-rain 마켓에서 이 Safe가 받을 몫을 정산 받습니다"));
  assert.ok(textKo.includes(`거래 계정: ${SAFE}`));
  const create = safeCreateText({ safe: SAFE, owner: OWNER, exchanges: [EXCHANGE_A, EXCHANGE_B] }, en);
  assert.match(create, /^Create my Safe \(no gas\)\n• Let the exchange 0x5CDb…3cE6 .*\n• Let the exchange 0xADdF…3F38 /);
});

// ── The confirmation gate ───────────────────────────────────────────────────

test("confirm: asks with the summary text, throws wallet.rejected on a no, refuses an unknown tx without asking", async () => {
  const asked: string[] = [];
  let answer = true;
  setSafeConfirm((text) => {
    asked.push(text);
    return answer;
  });
  try {
    const ok = describeSafeTx(buildWithdrawSafeTx({ jusd: JUSD, owner: OWNER, amountE6: BigInt(1_000_000), nonce: ZERO }), DESCRIBE);
    await confirmSafeTx(ok, OWNER, en);
    assert.equal(asked.length, 1);
    assert.match(asked[0]!, /Send 1 jUSD from this Safe to your wallet/);
    answer = false;
    await assert.rejects(confirmSafeTx(ok, OWNER, en), (e: unknown) => e instanceof WalletStepError && e.key === "wallet.rejected");
    const bad = describeSafeTx(buildSafeTx({ to: STRANGER, data: "0x", nonce: ZERO }), DESCRIBE);
    await assert.rejects(confirmSafeTx(bad, OWNER, en), /can't describe/);
    assert.equal(asked.length, 2); // the unknown tx never reached the dialog
  } finally {
    setSafeConfirm(null);
  }
});

/// Runs `fn` with `globalThis.window` set to `win` (undefined removes it),
/// and no setSafeConfirm hook, then puts both back.
async function withWindow<T>(win: object | undefined, fn: () => Promise<T>): Promise<T> {
  const g = globalThis as { window?: unknown };
  const had = Object.prototype.hasOwnProperty.call(g, "window");
  const before = g.window;
  setSafeConfirm(null);
  if (win === undefined) delete g.window;
  else g.window = win;
  try {
    return await fn();
  } finally {
    if (had) g.window = before;
    else delete g.window;
  }
}

test("confirm fails closed: with no hook and no window.confirm, nothing is approved", async () => {
  const ok = describeSafeTx(buildWithdrawSafeTx({ jusd: JUSD, owner: OWNER, amountE6: BigInt(1_000_000), nonce: ZERO }), DESCRIBE);
  const create = { safe: SAFE, owner: OWNER, exchanges: [EXCHANGE_A, EXCHANGE_B] };
  const noDialog = /no confirmation dialog available/;
  // No window at all (a worker, a test runner), and a window without confirm.
  for (const win of [undefined, {}]) {
    await withWindow(win, async () => {
      await assert.rejects(confirmSafeTx(ok, OWNER, en), noDialog);
      await assert.rejects(confirmSafeCreate(create, en), noDialog);
    });
  }
  // The browser's own dialog still decides when it is there.
  const prompts: string[] = [];
  await withWindow({ confirm: (text: string) => (prompts.push(text), true) }, async () => {
    await confirmSafeTx(ok, OWNER, en);
  });
  await withWindow({ confirm: () => false }, async () => {
    await assert.rejects(confirmSafeTx(ok, OWNER, en), (e: unknown) => e instanceof WalletStepError && e.key === "wallet.rejected");
  });
  assert.equal(prompts.length, 1);
  assert.match(prompts[0]!, /Send 1 jUSD from this Safe to your wallet/);
});

// ── Signing ─────────────────────────────────────────────────────────────────

test("normalizeV: v 0/1 becomes 27/28; anything else is refused", () => {
  const body = `0x${"11".repeat(64)}`;
  assert.equal(normalizeV(`${body}1b` as Hex), `${body}1b`);
  assert.equal(normalizeV(`${body}00` as Hex), `${body}1b`);
  assert.equal(normalizeV(`${body}01` as Hex), `${body}1c`);
  assert.throws(() => normalizeV(`${body}1f` as Hex), /v = 31/);
  assert.throws(() => normalizeV("0x1234"), /65 bytes/);
});

// ── Fakes for the adapter ───────────────────────────────────────────────────

type ChainState = {
  code: Map<string, Hex>;
  nonce: bigint;
  allowance: bigint;
  approved: boolean;
  jusdBalance: bigint;
  tokens: bigint;
};

function fakeChain(over: Partial<ChainState> = {}) {
  const state: ChainState = {
    code: new Map([[SAFE.toLowerCase(), "0x6080" as Hex]]),
    nonce: BigInt(3),
    allowance: MAX,
    approved: true,
    jusdBalance: BigInt(20_000_000),
    tokens: BigInt(5_000_000),
    ...over,
  };
  const reads: string[] = [];
  const pc = {
    async getCode(a: { address: Address }) {
      reads.push(`getCode ${a.address}`);
      return state.code.get(a.address.toLowerCase());
    },
    async getBalance() {
      return ZERO;
    },
    async readContract(a: { address: Address; functionName: string; args?: readonly unknown[] }) {
      reads.push(a.functionName);
      switch (a.functionName) {
        case "getSafeFactory":
          return FACTORY;
        case "getSafeAddress":
        case "computeProxyAddress":
          return (a.args![0] as string).toLowerCase() === OWNER.toLowerCase() ? SAFE : STRANGER;
        case "nonce":
          return state.nonce;
        case "allowance":
          return state.allowance;
        case "isApprovedForAll":
          return state.approved;
        case "payoutDenominator":
          return BigInt(1);
        case "balanceOf":
          return a.address.toLowerCase() === JUSD.toLowerCase() ? state.jusdBalance : state.tokens;
        default:
          throw new Error(`unexpected read ${a.functionName}`);
      }
    },
  } as unknown as PublicClient;
  return { pc, state, reads };
}

const CONFIG = {
  chainId: CHAIN_ID,
  exchange: EXCHANGE_A,
  ctf: CTF,
  jusd: JUSD,
  rpcUrl: "http://127.0.0.1:8545",
  tradingEnabled: true,
  umaAvailable: false,
  umaAdapter: null,
  activeExchange: "legacy",
  exchanges: { legacy: EXCHANGE_A, erc1271: EXCHANGE_B },
  safeFactory: FACTORY,
} satisfies ApiConfig;
const KIND_CONFIG = kindConfig(CONFIG)!;

const SAFE_ACCOUNT: TradingAccount = { kind: "safe", owner: OWNER, address: SAFE, deployed: true, delegate: null };

function ctxFor(pc: PublicClient, account: TradingAccount = SAFE_ACCOUNT): KindContext {
  const walletClient = createWalletClient({ account: ownerAcct, transport: http("http://127.0.0.1:9", { retryCount: 0 }) });
  const signer: ReadySigner = {
    config: KIND_CONFIG,
    domain: { chainId: CHAIN_ID, verifyingContract: EXCHANGE_A },
    walletClient,
    publicClient: pc,
    owner: { kind: "local", address: OWNER },
    tradingAccount: account,
  };
  return { config: KIND_CONFIG, tradingAccount: account, signer, publicClient: pc };
}

type Posted = { path: string; body: any };

/// Stubs the browser API (`/backend/...`): relay routes answer a job, the job
/// is CONFIRMED with `txHash`, a market and the redeem report answer too.
async function withApi<T>(fn: (posted: Posted[], hooks: { onJob?: () => void }) => Promise<T>): Promise<T> {
  const posted: Posted[] = [];
  const hooks: { onJob?: () => void } = {};
  const real = globalThis.fetch;
  const txHash = `0x${"77".repeat(32)}`;
  globalThis.fetch = (async (input: string, init?: { method?: string; body?: string }) => {
    const path = String(input);
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    if (init?.method === "POST") posted.push({ path, body: init.body ? JSON.parse(init.body) : null });
    if (path === "/backend/relayer/safe/create" || path === "/backend/relayer/safe/exec") return json(200, { jobId: `job-${posted.length}` });
    if (path.startsWith("/backend/jobs/")) {
      hooks.onJob?.();
      return json(200, { id: path.split("/").pop(), type: "RELAY", status: "CONFIRMED", result: { txHash } });
    }
    if (path.startsWith("/backend/markets/")) return json(200, { conditionId: CID, yesTokenId: "11", noTokenId: "22" });
    if (path === "/backend/redeem") return json(200, { slug: "will-it-rain", jusdReceived: 5, txHash, recorded: false });
    return json(404, { error: `unexpected ${path}` });
  }) as typeof fetch;
  try {
    return await fn(posted, hooks);
  } finally {
    globalThis.fetch = real;
  }
}

async function withConfirm<T>(answer: boolean, fn: (asked: string[]) => Promise<T>): Promise<T> {
  const asked: string[] = [];
  setSafeConfirm((text) => {
    asked.push(text);
    return answer;
  });
  try {
    return await fn(asked);
  } finally {
    setSafeConfirm(null);
  }
}

// ── The adapter ─────────────────────────────────────────────────────────────

test("signCreateProxy / signSafeTx: the owner's signatures, v 27/28, over the factory and Safe domains", async () => {
  const { pc } = fakeChain();
  const ctx = ctxFor(pc);
  const sig = await signCreateProxy(ctx.signer, FACTORY);
  assert.equal(await recoverTypedDataAddress({ ...createProxyTypedData({ factory: FACTORY, chainId: CHAIN_ID }), signature: sig }), OWNER);
  assert.ok(["1b", "1c"].includes(sig.slice(-2)));
  const tx = buildWithdrawSafeTx({ jusd: JUSD, owner: OWNER, amountE6: BigInt(1), nonce: BigInt(3) });
  const s2 = await signSafeTx(ctx.signer, SAFE, tx);
  assert.equal(await recoverTypedDataAddress({ ...safeTxTypedData({ safe: SAFE, chainId: CHAIN_ID, tx }), signature: s2 }), OWNER);
});

test("safeAddress: null without a factory; the exchange's and the factory's answers must agree with /config", async () => {
  const { pc } = fakeChain();
  assert.equal(await safeAddress(pc, { exchange: EXCHANGE_A, owner: OWNER, factory: FACTORY }), SAFE);
  await assert.rejects(safeAddress(pc, { exchange: EXCHANGE_A, owner: OWNER, factory: STRANGER }), /not 0x2222/);
  const noFactory = {
    readContract: async () => zeroAddress,
  } as unknown as PublicClient;
  assert.equal(await safeAddress(noFactory, { exchange: EXCHANGE_A, owner: OWNER }), null);
});

test("adapter needsSetup: no code → not deployed (and never 'no gas'); deployed → approvals read at the Safe", async () => {
  const a = safeAdapter({ owner: "local" });
  assert.equal(a.kind, "safe");
  assert.equal(a.signatureType, 2);
  assert.equal(a.gasless, true);
  const empty = fakeChain({ code: new Map() });
  assert.deepEqual(await a.needsSetup({ config: KIND_CONFIG, tradingAccount: SAFE_ACCOUNT, publicClient: empty.pc }), {
    deployed: false,
    allowance: ZERO,
    ctfApproved: false,
    noGas: false,
  });
  const live = fakeChain({ allowance: BigInt(7), approved: false });
  assert.deepEqual(await a.needsSetup({ config: KIND_CONFIG, tradingAccount: SAFE_ACCOUNT, publicClient: live.pc }), {
    deployed: true,
    allowance: BigInt(7),
    ctfApproved: false,
    noGas: false,
  });
  await assert.rejects(
    a.needsSetup({ config: KIND_CONFIG, tradingAccount: { ...SAFE_ACCOUNT, kind: "eoa" }, publicClient: live.pc }),
    /Safe adapter got a eoa account/,
  );
});

test("adapter setup: summary, CreateProxy signed by the owner, relayed; no approve step when A and B came with it", async () => {
  const chain = fakeChain({ code: new Map() });
  const statuses: string[] = [];
  await withConfirm(true, (asked) =>
    withApi(async (posted, hooks) => {
      hooks.onJob = () => chain.state.code.set(SAFE.toLowerCase(), "0x6080"); // the deploy lands
      await safeAdapter({ owner: "local" }).setup(ctxFor(chain.pc), (s) => statuses.push(s.phase));
      assert.equal(asked.length, 1);
      assert.match(asked[0]!, /Create my Safe/);
      assert.ok(asked[0]!.includes(SAFE));
      assert.deepEqual(posted.map((p) => p.path), ["/backend/relayer/safe/create"]);
      assert.equal(posted[0]!.body.owner, OWNER);
      const signer = await recoverTypedDataAddress({
        ...createProxyTypedData({ factory: FACTORY, chainId: CHAIN_ID }),
        signature: posted[0]!.body.signature,
      });
      assert.equal(signer, OWNER);
      assert.deepEqual(statuses, ["pending"]);
    }),
  );
});

test("adapter setup: a deployed Safe missing the active exchange's approvals gets one approve SafeTx", async () => {
  const chain = fakeChain({ allowance: ZERO, approved: false, nonce: BigInt(6) });
  const cfgB = kindConfig({ ...CONFIG, exchange: EXCHANGE_B, activeExchange: "erc1271" })!;
  const ctx = { ...ctxFor(chain.pc), config: cfgB };
  ctx.signer = { ...ctx.signer, config: cfgB };
  await withConfirm(true, (asked) =>
    withApi(async (posted) => {
      await safeAdapter({ owner: "provider" }).setup(ctx, () => {}, { steps: ["jusd", "ctf"], jusdAmountE6: BigInt(1_000_000) });
      assert.match(asked[0]!, /Let the exchange 0xADdF…3F38 move this Safe's jUSD/);
      assert.equal(posted.length, 1);
      const body = posted[0]!.body;
      assert.equal(posted[0]!.path, "/backend/relayer/safe/exec");
      assert.equal(body.purpose, "approve");
      assert.equal(body.safe, SAFE);
      assert.equal(body.tx.operation, 1);
      assert.equal(body.tx.nonce, "6");
      assert.equal(body.tx.safeTxGas, "0");
      const tx = buildApproveSafeTx({ jusd: JUSD, ctf: CTF, exchange: EXCHANGE_B, nonce: BigInt(6) });
      assert.equal(body.tx.data, tx.data);
      assert.equal(await recoverTypedDataAddress({ ...safeTxTypedData({ safe: SAFE, chainId: CHAIN_ID, tx }), signature: body.signature }), OWNER);
    }),
  );
});

test("adapter redeem: preflight at the Safe, summary, SafeTx relayed with the slug, then reported for the Safe", async () => {
  const chain = fakeChain({ nonce: BigInt(8) });
  const sent: string[] = [];
  await withConfirm(true, (asked) =>
    withApi(async (posted) => {
      const r = await safeAdapter({ owner: "local" }).redeem(ctxFor(chain.pc), { slug: "will-it-rain", onSent: (h) => sent.push(h) });
      assert.match(asked[0]!, /Redeem this Safe's winnings in will-it-rain/);
      const exec = posted.find((p) => p.path === "/backend/relayer/safe/exec")!;
      assert.equal(exec.body.purpose, "redeem");
      assert.equal(exec.body.slug, "will-it-rain");
      assert.equal(exec.body.tx.to, CTF);
      assert.equal(exec.body.tx.nonce, "8");
      const report = posted.find((p) => p.path === "/backend/redeem")!;
      assert.equal(report.body.address, SAFE);
      assert.deepEqual(r, { txHash: `0x${"77".repeat(32)}`, jusdReceived: 5, recorded: true });
      assert.deepEqual(sent, [`0x${"77".repeat(32)}`]);
    }),
  );
});

test("adapter redeem: a 'no' at the summary sends nothing to the relayer", async () => {
  const chain = fakeChain();
  await withConfirm(false, () =>
    withApi(async (posted) => {
      await assert.rejects(
        safeAdapter({ owner: "local" }).redeem(ctxFor(chain.pc), { slug: "will-it-rain" }),
        (e: unknown) => e instanceof WalletStepError && e.key === "wallet.rejected",
      );
      assert.equal(posted.length, 0);
    }),
  );
});

test("adapter with no confirmation dialog: setup and redeem sign nothing and relay nothing", async () => {
  const signed: string[] = [];
  const spy = (ctx: KindContext): KindContext => {
    const wc = ctx.signer.walletClient;
    const walletClient = Object.assign(Object.create(wc), {
      signTypedData: async (...args: Parameters<typeof wc.signTypedData>) => {
        signed.push(String(args[0].primaryType));
        return wc.signTypedData(...args);
      },
    }) as typeof wc;
    return { ...ctx, signer: { ...ctx.signer, walletClient } };
  };
  await withWindow(undefined, () =>
    withApi(async (posted) => {
      const fresh = fakeChain({ code: new Map() });
      await assert.rejects(safeAdapter({ owner: "local" }).setup(spy(ctxFor(fresh.pc)), () => {}), /no confirmation dialog available/);
      const live = fakeChain();
      await assert.rejects(safeAdapter({ owner: "local" }).redeem(spy(ctxFor(live.pc)), { slug: "will-it-rain" }), /no confirmation dialog available/);
      assert.deepEqual(signed, []);
      assert.equal(posted.length, 0);
    }),
  );
});

test("adapter withdraw: jUSD to the owner only, within the Safe's balance", async () => {
  const chain = fakeChain({ jusdBalance: BigInt(3_000_000) });
  const a = safeAdapter({ owner: "provider" });
  await withConfirm(true, (asked) =>
    withApi(async (posted) => {
      await assert.rejects(a.withdraw!(ctxFor(chain.pc), BigInt(3_000_001)), /less than/);
      assert.equal(asked.length, 0);
      const r = await a.withdraw!(ctxFor(chain.pc), BigInt(3_000_000));
      assert.equal(r.txHash, `0x${"77".repeat(32)}`);
      const body = posted[0]!.body;
      assert.equal(body.purpose, "withdraw");
      const d = decodeFunctionData({ abi: tokenAbi, data: body.tx.data });
      assert.deepEqual(d.args, [OWNER, BigInt(3_000_000)]);
    }),
  );
});

test("adapter signOrder: type 2, maker = the Safe, signer = the owner; anything else is refused", async () => {
  const { pc } = fakeChain();
  const ctx = ctxFor(pc);
  const a = safeAdapter({ owner: "local" });
  const unsigned = buildLimitOrder({ tokenId: "11", side: "BUY", amount: 10, price: 0.42, maker: SAFE, signer: OWNER, signatureType: 2, nonce: ZERO });
  const { order, owner } = await a.signOrder(ctx, unsigned);
  assert.equal(owner, undefined);
  assert.equal(await recoverOrderSigner(order, { chainId: CHAIN_ID, verifyingContract: EXCHANGE_A }), OWNER);
  await assert.rejects(a.signOrder(ctx, { ...unsigned, maker: OWNER }), /needs maker/);
  await assert.rejects(a.signOrder(ctx, { ...unsigned, signatureType: 0 }), /signature type 2/);
});

test("adapter signCancel: the owner signs over the order's own exchange", async () => {
  const { pc } = fakeChain();
  const c = await safeAdapter({ owner: "local" }).signCancel(ctxFor(pc), { id: "order-1", exchange: EXCHANGE_B });
  assert.equal(c.address, OWNER);
  const signer = await recoverCancelSigner(
    { orderId: "order-1", deadline: BigInt(c.deadline) },
    { chainId: CHAIN_ID, verifyingContract: EXCHANGE_B },
    c.signature,
  );
  assert.equal(signer, OWNER);
});
