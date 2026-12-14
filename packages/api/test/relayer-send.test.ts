// relaySend (src/relayer/send.ts) with injected fakes: the §8 item 5 resume
// on a stored hash, the refusals before any send (value, simulation, gas cap,
// rate, budget), the gas-limit rule, and the record-then-wait order. Plus the
// T17 guard in chain.ts (the relayer key is never the operator's), with fresh
// throwaway keys only. No database, no node, nothing is signed or sent.
// Run: `pnpm --filter @verex/api test`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { TransactionNotFoundError, toHex, type Address, type Hex } from "viem";
import { english, generateMnemonic, generatePrivateKey, mnemonicToAccount, privateKeyToAccount } from "viem/accounts";

import { IS_LOCAL_NODE, relayerAddress } from "../src/chain";
import { BIGINT_MAX, RelayError, kindBudgetCap, relayerLimits, type SpendLike } from "../src/relayer/policy";
import {
  enqueueRelay,
  relayerDisabledReason,
  relayerSummary,
  relayPrecheck,
  relaySend,
  type RelayPayload,
  type RelayPublicClient,
  type RelaySendArgs,
  type RelayStore,
  type RelayWallet,
} from "../src/relayer/send";

// Nothing in this process may reach a real key: whatever an env file put
// here is dropped, and each test sets throwaway values of its own.
delete process.env.VEREX_OPERATOR_KEY;
delete process.env.VEREX_RELAYER_KEY;
delete process.env.VEREX_DEMO_MNEMONIC;
process.env.VEREX_RELAYER_RATE_PER_MIN = "6";
process.env.VEREX_RELAYER_SUBJECT_DAILY = "30";
process.env.VEREX_RELAYER_DAILY_GAS_WEI = (10n ** 18n).toString(); // 1 ETH

const SUBJECT: Address = privateKeyToAccount(generatePrivateKey()).address;
const OTHER: Address = privateKeyToAccount(generatePrivateKey()).address;
const TARGET: Address = "0xdb9B1e94B5b69Df7e401DDbedE43491141047dB3"; // the DelegationManager (never called here)
const DATA: Hex = "0xcafe0001";
const H_OLD = `0x${"0a".repeat(32)}` as Hex;
const H_NEW = `0x${"0b".repeat(32)}` as Hex;
const GWEI = 10n ** 9n;
const MINED = { status: "success" as const, gasUsed: 90_000n, effectiveGasPrice: GWEI };

const args = (over: Partial<RelaySendArgs> = {}): RelaySendArgs => ({
  kind: "7702",
  subject: SUBJECT,
  request: { to: TARGET, data: DATA },
  maxGas: 1_500_000n,
  jobId: "cmjob1",
  ...over,
});

/// RelayerSpend reads as Postgres would answer them, over `spends`: findMany
/// only for one subject (the rate limit) and groupBy by kind (the budget).
/// Every writer stores subjects checksummed (§8 item 19); the fake compares
/// case-insensitively so seeds may use any case. A findMany without a subject
/// would load the whole day, which the WP14 final review ruled out: it throws.
function spendTable(spends: SpendLike[], calls: string[], extra: Record<string, unknown> = {}) {
  const at = (s: SpendLike) => new Date(s.createdAt as Date | string | number).getTime();
  const after = (s: SpendLike, gt?: Date) => !gt || at(s) > gt.getTime();
  return {
    findMany: async ({ where }: { where?: { subject?: string; createdAt?: { gt: Date } } } = {}) => {
      calls.push("spends.read");
      if (!where?.subject) throw new Error("loaded every RelayerSpend row (no subject filter)");
      return spends.filter((s) => s.subject.toLowerCase() === where.subject!.toLowerCase() && after(s, where.createdAt?.gt));
    },
    groupBy: async ({ where }: { where: { createdAt?: { gt: Date }; gasCostWei: null | { not: null } } }) => {
      calls.push("spends.sum");
      const known = where.gasCostWei !== null;
      const by = new Map<string, bigint>();
      for (const s of spends) {
        if (!after(s, where.createdAt?.gt) || (known ? s.gasCostWei == null : s.gasCostWei != null)) continue;
        const k = s.kind ?? "";
        by.set(k, (by.get(k) ?? 0n) + ((known ? s.gasCostWei : s.maxCostWei) ?? 0n));
      }
      return [...by].map(([kind, v]) => ({ kind, _sum: known ? { gasCostWei: v } : { maxCostWei: v } }));
    },
    ...extra,
  };
}

/// One fake world: the store (ChainJob result + RelayerSpend rows), the node,
/// and the relayer's wallet, all logging into one ordered `calls` list.
function world(opts: {
  jobResult?: unknown;
  spends?: SpendLike[];
  estimate?: bigint | Error;
  /// For getTransaction on the stored hash.
  storedTx?: "known" | "notFound" | "down";
  receipt?: typeof MINED | { status: "reverted"; gasUsed: bigint; effectiveGasPrice: bigint } | Error;
  /// Rows already in RelayerSpend for the stored hash (a resume's SENT row).
  sentRowFor?: Hex;
  failRecord?: boolean;
} = {}) {
  const calls: string[] = [];
  const spendRows: Record<string, unknown>[] = opts.sentRowFor ? [{ txHash: opts.sentRowFor, status: "SENT" }] : [];
  let result: unknown = opts.jobResult ?? null;
  const sent: Record<string, unknown>[] = [];
  const simulated: Record<string, unknown>[] = [];

  const store = {
    chainJob: {
      findUnique: async () => {
        calls.push("job.read");
        return { result };
      },
      update: async ({ data }: { data: { result: unknown } }) => {
        calls.push("job.write");
        result = data.result;
        return {};
      },
    },
    relayerSpend: spendTable(opts.spends ?? [], calls, {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        calls.push(`spend.create:${data.status}`);
        spendRows.push({ ...data });
        return data;
      },
      updateMany: async ({ where, data }: { where: { txHash: string }; data: Record<string, unknown> }) => {
        calls.push(`spend.update:${data.status}`);
        const rows = spendRows.filter((r) => r.txHash === where.txHash);
        for (const r of rows) Object.assign(r, data);
        return { count: rows.length };
      },
    }),
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
      calls.push("db.tx");
      if (opts.failRecord) throw new Error("db down");
      return fn(store);
    },
  };

  const client = {
    getTransaction: async ({ hash }: { hash: Hex }) => {
      calls.push("node.getTransaction");
      if (opts.storedTx === "notFound") throw new TransactionNotFoundError({ hash });
      if (opts.storedTx === "down") throw Object.assign(new Error("fetch failed"), { name: "HttpRequestError" });
      return { hash };
    },
    waitForTransactionReceipt: async ({ hash }: { hash: Hex }) => {
      calls.push(`node.wait:${hash.slice(0, 4)}`);
      const r = opts.receipt ?? MINED;
      if (r instanceof Error) throw r;
      return r;
    },
    estimateGas: async (req: Record<string, unknown>) => {
      calls.push("node.estimateGas");
      simulated.push(req);
      const e = opts.estimate ?? 100_000n;
      if (e instanceof Error) throw e;
      return e;
    },
    estimateFeesPerGas: async () => {
      calls.push("node.fees");
      return { maxFeePerGas: 2n * GWEI, maxPriorityFeePerGas: GWEI };
    },
  };

  const wallet = {
    // A fresh local account; its sendTransaction below is a fake, so nothing signs.
    account: privateKeyToAccount(generatePrivateKey()),
    sendTransaction: async (req: Record<string, unknown>) => {
      calls.push("wallet.send");
      sent.push(req);
      return H_NEW;
    },
  };

  return {
    calls,
    sent,
    simulated,
    spendRows,
    get result() {
      return result;
    },
    deps: {
      store: store as unknown as RelayStore,
      publicClient: client as unknown as RelayPublicClient,
      walletClient: wallet as unknown as RelayWallet,
    },
  };
}

const isRelayError = (code: string) => (e: unknown) => {
  assert.ok(e instanceof RelayError, `expected RelayError(${code}), got ${String(e)}`);
  assert.equal(e.code, code);
  assert.equal(e.retryable, false);
  return true;
};

test("a fresh send: simulate, check, send, record SENT and job.result.txHash, then wait and mark MINED", async () => {
  const w = world({ jobResult: { kept: "yes" } });
  const out = await relaySend(args(), w.deps);
  assert.deepEqual(out, { txHash: H_NEW, status: "success", gasUsed: 90_000n, resumed: false });
  assert.deepEqual(w.calls, [
    "job.read", // the resume check: nothing stored
    "node.estimateGas",
    "node.fees",
    "spends.read", // the subject's last 24 hours (rate limit and daily cap)
    "spends.sum", // two aggregates by kind (budget and the kind's share)
    "spends.sum",
    "wallet.send",
    "db.tx",
    "spend.create:SENT",
    "job.read",
    "job.write",
    "node.wait:0x0b", // only after the hash is recorded
    "spend.update:MINED",
  ]);
  assert.deepEqual(w.result, { kept: "yes", txHash: H_NEW, relayStatus: "SENT" });
  assert.equal(w.spendRows.length, 1);
  assert.equal(w.spendRows[0]!.status, "MINED");
  assert.equal(w.spendRows[0]!.gasCostWei, 90_000n * GWEI);
  assert.equal(w.spendRows[0]!.maxCostWei, 130_000n * 2n * GWEI, "charged at gas limit × max fee");
  const req = w.sent[0]!;
  assert.equal(req.to, TARGET);
  assert.equal(req.data, DATA);
  assert.equal(req.value, 0n);
  assert.equal(req.maxFeePerGas, 2n * GWEI);
  assert.equal("authorizationList" in req, false);
});

test("a stored txHash: no new send — it waits on that hash and returns resumed:true", async () => {
  const w = world({ jobResult: { txHash: H_OLD, relayStatus: "SENT" }, storedTx: "known", sentRowFor: H_OLD });
  const out = await relaySend(args(), w.deps);
  assert.deepEqual(out, { txHash: H_OLD, status: "success", gasUsed: 90_000n, resumed: true });
  assert.deepEqual(w.calls, ["job.read", "node.getTransaction", "node.wait:0x0a", "spend.update:MINED"]);
  assert.equal(w.sent.length, 0);
  assert.equal(w.spendRows[0]!.status, "MINED");
});

test("a stored txHash whose SENT row is missing: the resume writes a MINED row", async () => {
  const w = world({ jobResult: { txHash: H_OLD }, storedTx: "known" });
  const out = await relaySend(args(), w.deps);
  assert.equal(out.resumed, true);
  assert.deepEqual(w.calls.slice(-2), ["spend.update:MINED", "spend.create:MINED"]);
  assert.equal(w.spendRows[0]!.txHash, H_OLD);
  assert.equal(w.spendRows[0]!.subject, SUBJECT);
});

test("a stored txHash the node no longer knows (TransactionNotFound): retryable:false, nothing sent", async () => {
  const w = world({ jobResult: { txHash: H_OLD }, storedTx: "notFound" });
  await assert.rejects(relaySend(args(), w.deps), (e: any) => {
    assert.equal(e.retryable, false);
    assert.match(e.message, /no longer known to the node — not resending/);
    assert.ok(!(e instanceof RelayError), "not a policy refusal");
    return true;
  });
  assert.equal(w.sent.length, 0);
  assert.ok(!w.calls.includes("node.estimateGas"));
});

test("a stored txHash while the node is down: a retryable error, nothing sent", async () => {
  const w = world({ jobResult: { txHash: H_OLD }, storedTx: "down" });
  await assert.rejects(relaySend(args(), w.deps), (e: any) => e.name === "HttpRequestError" && e.retryable !== false);
  assert.equal(w.sent.length, 0);
});

test("without a jobId there is no resume read and no job.result write", async () => {
  const w = world({ jobResult: { txHash: H_OLD } });
  const out = await relaySend(args({ jobId: undefined }), w.deps);
  assert.equal(out.resumed, false);
  assert.equal(out.txHash, H_NEW);
  assert.ok(!w.calls.includes("job.read"));
  assert.ok(!w.calls.includes("job.write"));
});

test("value != 0 is refused before anything else", async () => {
  const w = world();
  await assert.rejects(relaySend(args({ request: { to: TARGET, data: DATA, value: 1n } }), w.deps), isRelayError("rejected"));
  assert.deepEqual(w.calls, ["job.read"]);
  // an explicit 0 is fine
  const ok = world();
  assert.equal((await relaySend(args({ request: { to: TARGET, data: DATA, value: 0n } }), ok.deps)).txHash, H_NEW);
});

test("estimate > maxGas: RelayError rejected before any send", async () => {
  const w = world({ estimate: 1_500_001n });
  await assert.rejects(relaySend(args({ maxGas: 1_500_000n }), w.deps), (e: unknown) => {
    isRelayError("rejected")(e);
    assert.match((e as Error).message, /needs 1500001 gas; the cap for this action is 1500000/);
    return true;
  });
  assert.equal(w.sent.length, 0);
  assert.ok(!w.calls.includes("spends.read"));
});

test("gas = min(estimate × 13/10, maxGas)", async () => {
  const cases: [estimate: bigint, maxGas: bigint, gas: bigint][] = [
    [100_000n, 1_500_000n, 130_000n],
    [100_001n, 1_500_000n, 130_001n], // 130001.3 rounds down
    [1_200_000n, 1_500_000n, 1_500_000n], // 1_560_000 capped
    [1_500_000n, 1_500_000n, 1_500_000n], // exactly at the cap is allowed
  ];
  for (const [estimate, maxGas, gas] of cases) {
    const w = world({ estimate });
    await relaySend(args({ maxGas }), w.deps);
    assert.equal(w.sent[0]!.gas, gas, `estimate ${estimate}, cap ${maxGas}`);
  }
});

test("maxCost > budgetLeft: budgetExhausted, nothing sent", async () => {
  // 1 ETH budget; another owner already spent all but 0.0001 ETH today.
  const now = Date.now();
  const spent = 10n ** 18n - 10n ** 14n;
  const w = world({ spends: [{ subject: OTHER, createdAt: now - 3_600_000, status: "MINED", gasCostWei: spent }] });
  // needs 130_000 gas × 2 gwei = 0.00026 ETH > 0.0001 ETH left
  await assert.rejects(relaySend(args(), w.deps), (e: unknown) => {
    isRelayError("budgetExhausted")(e);
    assert.match((e as Error).message, /has 100000000000000 wei left; this needs up to 260000000000000/);
    return true;
  });
  assert.equal(w.sent.length, 0);

  // control: with 0.001 ETH left it goes through
  const ok = world({ spends: [{ subject: OTHER, createdAt: now - 3_600_000, status: "MINED", gasCostWei: 10n ** 18n - 10n ** 15n }] });
  assert.equal((await relaySend(args(), ok.deps)).txHash, H_NEW);
});

test("the per-subject rate limit is re-checked at send time", async () => {
  const now = Date.now();
  const mine = Array.from({ length: 6 }, (_, i) => ({ subject: SUBJECT.toLowerCase(), createdAt: now - 1_000 * (i + 1) }));
  const w = world({ spends: mine });
  await assert.rejects(relaySend(args(), w.deps), isRelayError("rateLimited"));
  assert.equal(w.sent.length, 0);
  // someone else's spends don't count against this subject
  const ok = world({ spends: mine.map((s) => ({ ...s, subject: OTHER })) });
  assert.equal((await relaySend(args(), ok.deps)).txHash, H_NEW);
});

test("the per-subject daily cap (P3, D4) is re-checked at send time: 30 in 24 hours, though the minute is free", async () => {
  const now = Date.now();
  // 30 spends over the last 23 hours, none in the last minute.
  const mine: SpendLike[] = Array.from({ length: 30 }, (_, i) => ({ subject: SUBJECT, createdAt: now - 120_000 - i * 2_700_000 }));
  const w = world({ spends: mine });
  await assert.rejects(relaySend(args(), w.deps), (e: unknown) => {
    isRelayError("rateLimited")(e);
    assert.equal((e as RelayError).statusCode, 429);
    assert.match((e as Error).message, /^daily cap: 30 sponsored actions per owner in 24 hours — try again in \d+ h \d+ min$/);
    return true;
  });
  assert.equal(w.sent.length, 0, "nothing sent");
  // 29 of them, another subject's 30, or the oldest past 24 hours: it sends.
  assert.equal((await relaySend(args(), world({ spends: mine.slice(1) }).deps)).txHash, H_NEW);
  assert.equal((await relaySend(args(), world({ spends: mine.map((x) => ({ ...x, subject: OTHER })) }).deps)).txHash, H_NEW);
  const aged = mine.map((x, i) => (i === 29 ? { ...x, createdAt: now - 24 * 3_600_000 - 1_000 } : x));
  assert.equal((await relaySend(args(), world({ spends: aged }).deps)).txHash, H_NEW);
});

test("a simulation revert is a refusal; an RPC failure during simulation is retryable", async () => {
  const revert = Object.assign(new Error("Execution reverted"), {
    name: "EstimateGasExecutionError",
    cause: Object.assign(new Error("execution reverted"), { name: "ExecutionRevertedError" }),
  });
  const w = world({ estimate: revert });
  await assert.rejects(relaySend(args(), w.deps), (e: unknown) => {
    isRelayError("rejected")(e);
    assert.match((e as Error).message, /simulation reverted/);
    return true;
  });
  assert.equal(w.sent.length, 0);

  const down = world({ estimate: Object.assign(new Error("fetch failed"), { name: "HttpRequestError" }) });
  await assert.rejects(relaySend(args(), down.deps), (e: any) => e.name === "HttpRequestError" && e.retryable !== false);
  assert.equal(down.sent.length, 0);
});

test("a cost beyond what RelayerSpend can store is refused", async () => {
  const w = world({ estimate: BIGINT_MAX / GWEI }); // × 2 gwei max fee overflows BIGINT_MAX
  await assert.rejects(relaySend(args({ maxGas: BIGINT_MAX }), w.deps), (e: unknown) => {
    isRelayError("rejected")(e);
    assert.match((e as Error).message, /beyond what the relayer records/);
    return true;
  });
  assert.equal(w.sent.length, 0);
});

test("broadcast but the record fails: retryable:false, so a retry can't send it twice", async () => {
  const w = world({ failRecord: true });
  await assert.rejects(relaySend(args(), w.deps), (e: any) => {
    assert.equal(e.retryable, false);
    assert.match(e.message, new RegExp(`broadcast ${H_NEW} but could not record it`));
    return true;
  });
  assert.equal(w.sent.length, 1);
  assert.ok(!w.calls.some((c) => c.startsWith("node.wait")));
});

test("a receipt wait that fails after the record throws retryably (the retry resumes on the stored hash)", async () => {
  const w = world({ receipt: Object.assign(new Error("timed out"), { name: "WaitForTransactionReceiptTimeoutError" }) });
  await assert.rejects(relaySend(args(), w.deps), (e: any) => e.retryable !== false);
  assert.equal((w.result as { txHash?: string }).txHash, H_NEW);
  // the retry: same job, hash stored, node now answers
  const retry = world({ jobResult: w.result, storedTx: "known", sentRowFor: H_NEW });
  const out = await relaySend(args(), retry.deps);
  assert.deepEqual(out, { txHash: H_NEW, status: "success", gasUsed: 90_000n, resumed: true });
  assert.equal(retry.sent.length, 0);
});

test("a reverted receipt is returned (status 'reverted'), not thrown", async () => {
  const w = world({ receipt: { status: "reverted", gasUsed: 50_000n, effectiveGasPrice: GWEI } });
  const out = await relaySend(args(), w.deps);
  assert.equal(out.status, "reverted");
  assert.equal(w.spendRows[0]!.status, "MINED");
});

test("an authorization list makes it a type-4 send, in the simulation and the send", async () => {
  const w = world();
  const auth = [{ address: TARGET, chainId: 11155111, nonce: 0, r: H_OLD, s: H_OLD, yParity: 0 }] as any;
  await relaySend(args({ request: { to: TARGET, data: DATA, authorizationList: auth } }), w.deps);
  assert.equal(w.simulated[0]!.authorizationList, auth);
  assert.equal(w.simulated[0]!.account, (w.deps.walletClient as unknown as { account: unknown }).account);
  assert.equal(w.sent[0]!.authorizationList, auth);
  // an empty list is no list
  const plain = world();
  await relaySend(args({ request: { to: TARGET, data: DATA, authorizationList: [] } }), plain.deps);
  assert.equal("authorizationList" in plain.simulated[0]!, false);
  assert.equal("authorizationList" in plain.sent[0]!, false);
});

// ── The relayer is off without a key, and never the operator (chain.ts, T17) ──

test("no relayer key: relaySend refuses with RelayError disabled (default wallet path)", async () => {
  delete process.env.VEREX_RELAYER_KEY;
  const w = world();
  const { walletClient: _unused, ...noWallet } = w.deps;
  await assert.rejects(relaySend(args(), noWallet), (e: unknown) => {
    isRelayError("disabled")(e);
    assert.match((e as Error).message, /VEREX_RELAYER_KEY/);
    return true;
  });
  assert.equal(w.sent.length, 0);
});

test(
  "T17: a relayer key equal to the operator's is refused, even before any loadChain()",
  { skip: IS_LOCAL_NODE ? false : "VEREX_RPC_URL is not loopback here, so the relayer is off for that reason" },
  () => {
    const key = generatePrivateKey();
    const other = generatePrivateKey();
    try {
      // Same throwaway key for both: refused.
      process.env.VEREX_OPERATOR_KEY = key;
      process.env.VEREX_RELAYER_KEY = key;
      assert.equal(relayerAddress(), null);
      assert.match(relayerDisabledReason() ?? "", /is the operator's key/);
      // Mixed case / whitespace in the env value changes nothing.
      process.env.VEREX_RELAYER_KEY = ` ${key.toUpperCase().replace("0X", "0x")}\n`;
      assert.equal(relayerAddress(), null);
      assert.match(relayerDisabledReason() ?? "", /is the operator's key/);

      // A different key: allowed, and only the address comes back.
      process.env.VEREX_RELAYER_KEY = other;
      assert.equal(relayerAddress(), privateKeyToAccount(other).address);
      assert.equal(relayerDisabledReason(), null);

      // No operator key: account 0 is the demo mnemonic's, and that is refused too.
      delete process.env.VEREX_OPERATOR_KEY;
      const mnemonic = generateMnemonic(english);
      process.env.VEREX_DEMO_MNEMONIC = mnemonic;
      const hd = mnemonicToAccount(mnemonic).getHdKey().privateKey;
      assert.ok(hd);
      process.env.VEREX_RELAYER_KEY = toHex(hd);
      assert.equal(relayerAddress(), null);
      assert.match(relayerDisabledReason() ?? "", /is the operator's key/);
      process.env.VEREX_RELAYER_KEY = other;
      assert.equal(relayerAddress(), privateKeyToAccount(other).address);
    } finally {
      delete process.env.VEREX_OPERATOR_KEY;
      delete process.env.VEREX_RELAYER_KEY;
      delete process.env.VEREX_DEMO_MNEMONIC;
    }
  },
);

// ── WP14 final review: kind shares, the onboarding cap, no full-row reads ──

const BUDGET = 10n ** 18n;
const COST = 130_000n * 2n * GWEI; // what args() is charged: 130k gas × 2 gwei

test("kind shares: a flood of 4337 charges (its whole 20%) leaves 7702's and Safe's shares untouched", async () => {
  const now = Date.now();
  // Thousands of made-up owners' 4337 rows, signed and completed, filling 4337's share exactly.
  const share4337 = kindBudgetCap(BUDGET, "4337");
  const flood: SpendLike[] = Array.from({ length: 2_000 }, (_, i) => ({
    subject: privateKeyToAccount(generatePrivateKey()).address,
    kind: "4337",
    createdAt: now - 1_000 - i,
    ...(i % 2 === 0 ? { status: "SIGNED", maxCostWei: share4337 / 2_000n } : { status: "MINED", maxCostWei: 10n ** 16n, gasCostWei: share4337 / 2_000n }),
  }));
  for (const kind of ["7702", "safe"] as const) {
    const w = world({ spends: flood });
    assert.equal((await relaySend(args({ kind }), w.deps)).txHash, H_NEW, `${kind} still sends`);
  }
  // A 4337 self-relay send is refused: its share is used up, though 80% of the budget is left.
  const w = world({ spends: flood });
  await assert.rejects(relaySend(args({ kind: "4337" }), w.deps), (e: unknown) => {
    isRelayError("budgetExhausted")(e);
    assert.match((e as Error).message, /the 4337 share of the 24-hour budget \(20%, 200000000000000000 wei\) has 0 wei left/);
    return true;
  });
  assert.equal(w.sent.length, 0);
});

test("kind shares: 7702 at its 40% is refused with the budget left; Safe keeps its own", async () => {
  const now = Date.now();
  const cap7702 = kindBudgetCap(BUDGET, "7702");
  const spends: SpendLike[] = [{ subject: OTHER, kind: "7702", createdAt: now - 60_000, status: "MINED", gasCostWei: cap7702 - COST + 1n }];
  const w = world({ spends });
  await assert.rejects(relaySend(args({ kind: "7702" }), w.deps), (e: unknown) => {
    isRelayError("budgetExhausted")(e);
    assert.match((e as Error).message, /the 7702 share of the 24-hour budget \(40%, 400000000000000000 wei\) has \d+ wei left; this needs up to 260000000000000/);
    return true;
  });
  assert.equal(w.sent.length, 0);
  assert.equal((await relaySend(args({ kind: "safe" }), world({ spends }).deps)).txHash, H_NEW);
  // One wei less and 7702 fits exactly.
  const fits = world({ spends: [{ ...spends[0]!, gasCostWei: cap7702 - COST }] });
  assert.equal((await relaySend(args({ kind: "7702" }), fits.deps)).txHash, H_NEW);
});

test("relayerSummary: two aggregates, no RelayerSpend row loaded; per-kind left", async () => {
  const now = Date.now();
  const calls: string[] = [];
  const spends: SpendLike[] = [
    { subject: OTHER, kind: "4337", createdAt: now - 1_000, maxCostWei: 5n * 10n ** 16n },
    { subject: OTHER, kind: "7702", createdAt: now - 2_000, maxCostWei: 10n ** 17n, gasCostWei: 10n ** 16n },
    { subject: OTHER, kind: "safe", createdAt: now - 25 * 3_600_000, gasCostWei: 10n ** 17n }, // older than a day
  ];
  const s = await relayerSummary({ relayerSpend: spendTable(spends, calls) } as unknown as RelayStore);
  assert.deepEqual(calls, ["spends.sum", "spends.sum"], "aggregates only: findMany never ran");
  assert.equal(s.spent24hWei, 6n * 10n ** 16n);
  assert.equal(s.subjectDaily, 30);
  assert.equal(s.dailyBudgetLeftWei, BUDGET - 6n * 10n ** 16n);
  assert.deepEqual(s.kindBudgetLeftWei, {
    "7702": kindBudgetCap(BUDGET, "7702") - 10n ** 16n,
    safe: kindBudgetCap(BUDGET, "safe"),
    "4337": kindBudgetCap(BUDGET, "4337") - 5n * 10n ** 16n,
  });
});

/// A ChainJob table for the onboarding cap: count() answers what Postgres
/// would for {type, createdAt > gt, payload.onboard == true}.
function jobTable(now: () => number) {
  const jobs: { type: string; createdAt: number; payload: Record<string, unknown> }[] = [];
  const chainJob = {
    count: async ({ where }: { where: { type: string; createdAt: { gt: Date }; payload: { path: string[]; equals: unknown } } }) => {
      await Promise.resolve();
      return jobs.filter(
        (j) => j.type === where.type && j.createdAt > where.createdAt.gt.getTime() && j.payload[where.payload.path[0]!] === where.payload.equals,
      ).length;
    },
    findMany: async () => [],
  };
  const enqueue = async (type: "RELAY", payload: unknown) => {
    // A DB insert takes a moment: without the lock, parallel requests would all count the same total.
    await new Promise((done) => setTimeout(done, 2));
    jobs.push({ type, createdAt: now(), payload: payload as Record<string, unknown> });
    return `job-${jobs.length}`;
  };
  return { jobs, store: { chainJob }, enqueue };
}

const onboardPayload = (kind: "7702" | "safe" = "7702"): RelayPayload => {
  const who = privateKeyToAccount(generatePrivateKey()).address;
  return { kind, action: kind === "7702" ? "setup" : "create", subject: who, address: who, body: {}, onboard: true };
};

test("onboarding cap: the 21st new account within an hour is 429 rateLimited; other jobs still queue; the hour frees it", async () => {
  let t = Date.now();
  const j = jobTable(() => t);
  const deps = { store: j.store as never, enqueue: j.enqueue, now: () => t, limits: () => relayerLimits({}) };
  for (let i = 0; i < 20; i++) await enqueueRelay(onboardPayload(i % 2 ? "safe" : "7702"), deps);
  assert.ok(j.jobs.every((x) => x.payload.onboard === true));
  await assert.rejects(enqueueRelay(onboardPayload(), deps), (e: unknown) => {
    isRelayError("rateLimited")(e);
    assert.equal((e as RelayError).statusCode, 429);
    assert.match((e as Error).message, /at most 20 new accounts per hour, for all owners together/);
    return true;
  });
  assert.equal(j.jobs.length, 20);
  // A redeem or a re-setup (no onboard) is not an onboarding: it queues, and is stored without the flag.
  const plain = { ...onboardPayload(), action: "redeem", onboard: undefined };
  await enqueueRelay(plain, deps);
  assert.equal(j.jobs.length, 21);
  assert.equal("onboard" in j.jobs[20]!.payload, false);
  // An hour later the slots are free again.
  t += 3_600_001;
  await enqueueRelay(onboardPayload(), deps);
  assert.equal(j.jobs.length, 22);
});

test("onboarding cap: 30 parallel fresh-key requests queue exactly 20 (count and insert are one step)", async () => {
  const t = Date.now();
  const j = jobTable(() => t);
  const deps = { store: j.store as never, enqueue: j.enqueue, now: () => t, limits: () => relayerLimits({}) };
  const results = await Promise.allSettled(Array.from({ length: 30 }, () => enqueueRelay(onboardPayload(), deps)));
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 20);
  assert.equal(j.jobs.length, 20);
  for (const r of results) if (r.status === "rejected") isRelayError("rateLimited")(r.reason);
});

test("relayPrecheck: the kind's share and the onboarding cap answer before anything is queued; aggregates only", async () => {
  const now = Date.now();
  const calls: string[] = [];
  const j = jobTable(() => now);
  for (let i = 0; i < 20; i++) j.jobs.push({ type: "RELAY", createdAt: now - 1_000, payload: { onboard: true } });
  const spends: SpendLike[] = [{ subject: OTHER, kind: "safe", createdAt: now - 1_000, gasCostWei: kindBudgetCap(BUDGET, "safe") }];
  const store = { chainJob: j.store.chainJob, relayerSpend: spendTable(spends, calls) } as never;
  const deps = { store, disabledReason: () => null, now: () => now, limits: () => relayerLimits({}) };
  // Safe's share is used up: a Safe exec is refused; a 7702 one passes.
  await assert.rejects(relayPrecheck(SUBJECT, { kind: "safe" }, deps), (e: unknown) => {
    isRelayError("budgetExhausted")(e);
    assert.match((e as Error).message, /the safe share of the 24-hour budget \(40%, \d+ wei\) has 0 wei left/);
    return true;
  });
  await relayPrecheck(SUBJECT, { kind: "7702" }, deps);
  // 20 onboardings in the last hour: the 21st is refused at the route already.
  await assert.rejects(relayPrecheck(SUBJECT, { kind: "7702", onboard: true }, deps), isRelayError("rateLimited"));
  // Per call: one findMany for the subject's last 24 hours (spendTable throws
  // on any other) and two aggregates.
  assert.deepEqual(calls.filter((c) => c === "spends.read").length, 3);
  assert.deepEqual(calls.filter((c) => c === "spends.sum").length, 6);
});

test("relayPrecheck: the per-subject daily cap (P3, D4) answers 429 before anything is queued; unsent queued jobs count", async () => {
  const now = Date.now();
  const calls: string[] = [];
  const mine: SpendLike[] = Array.from({ length: 28 }, (_, i) => ({ subject: SUBJECT, kind: "7702", createdAt: now - 120_000 - i * 3_000_000, gasCostWei: 1n }));
  let queued: { result: unknown }[] = [];
  const store = {
    chainJob: { findMany: async () => queued, count: async () => 0 },
    relayerSpend: spendTable(mine, calls),
  } as never;
  const deps = { store, disabledReason: () => null, now: () => now, limits: () => relayerLimits({ VEREX_RELAYER_SUBJECT_DAILY: "30" }) };
  // 28 sent today: passes. Plus one queued job that already broadcast (its spend row exists): still passes.
  queued = [{ result: { txHash: H_OLD } }];
  await relayPrecheck(SUBJECT, { kind: "7702" }, deps);
  // Plus two queued that haven't broadcast: they count as if sent now, so the 31st is refused.
  queued = [{ result: null }, { result: { relayStatus: "x" } }];
  await assert.rejects(relayPrecheck(SUBJECT, { kind: "safe" }, deps), (e: unknown) => {
    isRelayError("rateLimited")(e);
    assert.equal((e as RelayError).statusCode, 429);
    assert.match((e as Error).message, /^daily cap: 30 sponsored actions per owner in 24 hours/);
    return true;
  });
  // Another owner is not affected, and a lower cap from the env applies.
  await relayPrecheck(OTHER, { kind: "safe" }, deps);
  queued = [];
  await assert.rejects(
    relayPrecheck(SUBJECT, { kind: "7702" }, { ...deps, limits: () => relayerLimits({ VEREX_RELAYER_SUBJECT_DAILY: "28" }) }),
    /daily cap: 28 sponsored actions/,
  );
});
