// verex — choose which exchange matches and settles: `legacy` (exchange A) or `erc1271`
// (exchange B). docs/tasks/details/dec-02-smart-wallets-spec.md T3, WP8, §8 items 1, 3, 13.
//
// Only one exchange is active at a time. Orders signed for the other one are PARKED: they leave
// matching and the book, and come back when the setting flips back. This script never cancels
// anything. It:
//   1. runs the fork guard (T16);
//   2. refuses while any SETTLE_MATCH job is PENDING or RUNNING (§8 item 3: a match settles on
//      the exchange its orders were signed for, so let in-flight settlement finish first);
//   3. for `erc1271`, requires that B has code, holds jUSD/CTF, has the operator as admin and
//      operator with its jUSD/CTF approvals, and has every Market row registered;
//   3b. API readiness (Wave 2F), before any write and in --dry-run too: GET /config must show
//      the API on the fork (chainId 11155111, loopback rpcUrl), `activeExchange` as a string and
//      `exchanges.erc1271` == B, i.e. WP9b's wiring is live and can honour the flip. A flip to
//      `erc1271` is refused otherwise. A flip back to `legacy` only warns: legacy is what an
//      API without that wiring uses anyway, and refusing it (say, with :4000 down) would leave
//      the DB on erc1271 for the next API start (§8 item 13 flips back in a `finally`);
//   4. updates ChainConfig.activeExchange (compare-and-set on the old value);
//   5. prints how many OPEN / PARTIALLY_FILLED orders are now parked;
//   6. posts the MM re-quote, POST /admin/mm/config {accountIndex:0, action:"requote"}, after
//      every flip in either direction (§8 item 1), so the MM's ladders move to the active
//      exchange at once — but only when GET /config answered and the API is on the loopback
//      fork (the re-quote makes it sign MM orders), as --requote-only requires too. A legacy
//      flip-back whose API is unreachable or off the fork still writes the DB, posts nothing,
//      and exits 2 with the --requote-only hint. Then it checks that /config.exchange is the
//      new exchange.
// It writes only ChainConfig.activeExchange and sends no transaction. WP14 owns the flip
// window: pause rabbit's J2 ticks while it is `erc1271`, and flip back in a `finally` (§8 13).
//
// Usage (from packages/api):
//   pnpm exec tsx scripts/set-active-exchange.ts <legacy|erc1271> [--api http://127.0.0.1:4000]
//   pnpm exec tsx scripts/set-active-exchange.ts erc1271 --dry-run # every check; writes nothing
//   pnpm exec tsx scripts/set-active-exchange.ts --status          # read-only
//   pnpm exec tsx scripts/set-active-exchange.ts --requote-only    # retry a failed re-quote
//   pnpm exec tsx scripts/set-active-exchange.ts --self-test       # offline readiness tests
// Exit codes: 0 ok, 1 refused or failed (nothing changed unless it says so), 2 flipped but the
// re-quote or the /config check failed, or the re-quote was not posted (a flip to erc1271 only
// happens after the readiness check passed; a flip back to legacy goes ahead with a warning).
import { PrismaClient } from "@prisma/client";
import { createPublicClient, formatUnits, getAddress, http, parseAbi, type Address, type Hex } from "viem";
import { CTFExchangeAbi, isSameAddress } from "@verex/sdk";
import { DEFAULT_FORK_RPC, apiForkProblem, assertLocalFork, readEnv } from "./lib/fork-guard";

const DEFAULT_API = "http://127.0.0.1:4000";
type Kind = "legacy" | "erc1271";

const ERC20_ABI = parseAbi(["function allowance(address owner, address spender) view returns (uint256)"]);
const ERC1155_ABI = parseAbi(["function isApprovedForAll(address owner, address operator) view returns (bool)"]);

interface Args {
  mode: "flip" | "status" | "requote-only";
  target?: Kind;
  /// Run every check of a flip and report what it would park; write and post nothing.
  dryRun: boolean;
  api: string;
}

function parseArgs(argv: string[]): Args {
  const a: Args = { mode: "flip", dryRun: false, api: DEFAULT_API };
  for (let i = 0; i < argv.length; i++) {
    const x = argv[i];
    if (x === "legacy" || x === "erc1271") a.target = x;
    else if (x === "--status") a.mode = "status";
    else if (x === "--requote-only") a.mode = "requote-only";
    else if (x === "--dry-run") a.dryRun = true;
    else if (x === "--api") a.api = argv[++i] ?? "";
    else if (x === "--help" || x === "-h") {
      console.log("usage: tsx scripts/set-active-exchange.ts <legacy|erc1271> [--dry-run] | --status | --requote-only  [--api http://127.0.0.1:4000]");
      process.exit(0);
    } else throw new Error(`unknown argument ${x}`);
  }
  if (a.mode === "flip" && !a.target) throw new Error("say which exchange: legacy or erc1271 (or --status)");
  if (a.mode !== "flip" && a.target) throw new Error(`${a.mode === "status" ? "--status" : "--requote-only"} takes no exchange`);
  if (a.dryRun && a.mode !== "flip") throw new Error("--dry-run goes with legacy or erc1271");
  if (!/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?\/?$/.test(a.api)) throw new Error("--api must be a loopback URL");
  a.api = a.api.replace(/\/$/, "");
  return a;
}

const log = (m = "") => console.log(m);

/// OPEN / PARTIALLY_FILLED orders per exchange (a null exchange is a legacy order), and how many
/// of them are parked under `active`.
async function orderCounts(prisma: PrismaClient, legacy: Address, active: Address) {
  const rows = await prisma.$queryRaw<{ exchange: string; mm: boolean; n: number }[]>`
    SELECT lower(COALESCE("exchange", ${legacy})) AS exchange, "isMM" AS mm, count(*)::int AS n
    FROM "Order"
    WHERE status IN ('OPEN', 'PARTIALLY_FILLED')
    GROUP BY 1, 2`;
  let parked = 0;
  let parkedMm = 0;
  let live = 0;
  for (const r of rows) {
    if (r.exchange === active.toLowerCase()) live += r.n;
    else {
      parked += r.n;
      if (r.mm) parkedMm += r.n;
    }
  }
  return { parked, parkedMm, live };
}

async function postRequote(api: string): Promise<{ ok: boolean; detail: string }> {
  try {
    const res = await fetch(`${api}/admin/mm/config`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ accountIndex: 0, action: "requote" }),
      signal: AbortSignal.timeout(120_000),
    });
    const text = await res.text();
    if (res.ok) return { ok: true, detail: `${res.status}` };
    return { ok: false, detail: `${res.status} ${text.slice(0, 300)}` };
  } catch (e) {
    return { ok: false, detail: (e as Error).message };
  }
}

interface ApiConfig {
  chainId?: unknown;
  rpcUrl?: unknown;
  exchange?: string;
  activeExchange?: unknown;
  exchanges?: { legacy?: string | null; erc1271?: string | null } | null;
}

async function configExchange(api: string): Promise<ApiConfig | null> {
  try {
    const res = await fetch(`${api}/config`, { signal: AbortSignal.timeout(5_000) });
    if (!res.ok) return null;
    return (await res.json()) as ApiConfig;
  } catch {
    return null;
  }
}

/// Wave 2F readiness: why the API can't honour a flip, or [] when it can. The API must be on the
/// fork and run WP9b's wiring (/config.activeExchange is a string, /config.exchanges.erc1271 is
/// B), so the flip, the parked-order filter and the re-quote all take effect.
function apiReadinessProblems(conf: ApiConfig | null, B: Address | null): string[] {
  if (!conf) return ["GET /config did not answer 200 with JSON"];
  const problems: string[] = [];
  const fork = apiForkProblem(conf);
  if (fork) problems.push(fork);
  if (typeof conf.activeExchange !== "string") problems.push("/config.activeExchange is missing");
  if (!B) problems.push("ChainConfig.exchange1271Addr is not set");
  else if (!isSameAddress(conf.exchanges?.erc1271, B)) {
    problems.push(`/config.exchanges.erc1271 is ${JSON.stringify(conf.exchanges?.erc1271 ?? null)}, expected B ${B}`);
  }
  return problems;
}

/// A flip to erc1271 needs a ready API; a flip back to legacy goes ahead with a warning.
function readinessVerdict(target: Kind, problems: string[]): "ok" | "refuse" | "warn" {
  if (problems.length === 0) return "ok";
  return target === "erc1271" ? "refuse" : "warn";
}

/// Why the MM re-quote must not be posted, or null when it may: the re-quote makes the API sign
/// MM orders, so GET /config must have answered and put the API on the loopback fork (the same
/// rule as --requote-only).
function requoteBlocker(conf: ApiConfig | null): string | null {
  if (!conf) return "GET /config did not answer 200 with JSON";
  return apiForkProblem(conf);
}

/// Step 6 after a DB flip: post the re-quote when requoteBlocker allows it. Exit 2 when it was
/// not posted or failed; the flip itself stays done either way.
async function requoteAfterFlip(
  conf: ApiConfig | null,
  post: () => Promise<{ ok: boolean; detail: string }>,
  out: (m: string) => void,
): Promise<{ posted: boolean; ok: boolean; exit: 0 | 2 }> {
  const blocker = requoteBlocker(conf);
  if (blocker) {
    out(`✗ MM re-quote NOT posted: the API is unreachable or not on the fork (${blocker}) — run --requote-only once it is`);
    out("  the flip IS done");
    return { posted: false, ok: false, exit: 2 };
  }
  const r = await post();
  if (r.ok) {
    out(`✓ MM re-quote posted (${r.detail})`);
    return { posted: true, ok: true, exit: 0 };
  }
  out(`✗ MM re-quote failed: ${r.detail}`);
  out("  the flip IS done; retry with --requote-only (needs WP9b's action:\"requote\" in mm-admin.ts)");
  return { posted: true, ok: false, exit: 2 };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const env = readEnv(["VEREX_RPC_URL", "DATABASE_URL"] as const);
  const rpcUrl = env.VEREX_RPC_URL ?? DEFAULT_FORK_RPC;
  const fork = await assertLocalFork(rpcUrl);
  log(`✓ fork guard: ${fork.rpcUrl} is ${fork.clientVersion}, chain ${fork.chainIdHex}`);
  const pc = createPublicClient({ transport: http(rpcUrl) });
  const prisma = new PrismaClient(env.DATABASE_URL ? { datasourceUrl: env.DATABASE_URL } : undefined);
  try {
    const cfg = await prisma.chainConfig.findUnique({ where: { id: 1 } });
    if (!cfg) throw new Error("no ChainConfig row 1");
    const legacy = getAddress(cfg.exchangeAddr);
    const b = cfg.exchange1271Addr ? getAddress(cfg.exchange1271Addr) : null;
    const current = cfg.activeExchange as Kind;
    if (current !== "legacy" && current !== "erc1271") throw new Error(`ChainConfig.activeExchange holds an unknown value ${JSON.stringify(cfg.activeExchange)}`);
    const addrOf = (k: Kind): Address => {
      if (k === "legacy") return legacy;
      if (!b) throw new Error("ChainConfig.exchange1271Addr is not set — run deploy-smart-wallets.ts first");
      return b;
    };
    log(`  exchange A (legacy) ${legacy} · exchange B (erc1271) ${b ?? "—"} · active: ${current}`);

    if (args.mode === "status") {
      const c = await orderCounts(prisma, legacy, addrOf(current));
      log(`  OPEN/PARTIALLY_FILLED: ${c.live} on the active exchange, ${c.parked} parked (${c.parkedMm} of them MM)`);
      return;
    }
    if (args.mode === "requote-only") {
      // The re-quote makes the API sign MM orders, so the API itself must be on the fork.
      const blocker = requoteBlocker(await configExchange(args.api));
      if (blocker) throw new Error(`refusing to post the re-quote: ${blocker}`);
      const r = await postRequote(args.api);
      log(r.ok ? `✓ MM re-quote posted (${r.detail})` : `✗ MM re-quote failed: ${r.detail}`);
      if (!r.ok) process.exitCode = 2;
      return;
    }

    const target = args.target!;
    const targetAddr = addrOf(target);

    // §8 item 3: no flip while settlement is in flight.
    const settling = await prisma.chainJob.count({ where: { type: "SETTLE_MATCH", status: { in: ["PENDING", "RUNNING"] } } });
    if (settling > 0) throw new Error(`${settling} SETTLE_MATCH job(s) are PENDING or RUNNING — refusing to flip; re-run when settlement is idle`);
    log("  ✓ no SETTLE_MATCH job is PENDING or RUNNING");

    if (target === "erc1271") {
      const B = targetAddr;
      const problems: string[] = [];
      const code = await pc.getCode({ address: B });
      if (!code || code === "0x") problems.push(`B ${B} has no code`);
      else {
        const read = <T>(functionName: string, args: unknown[] = []) =>
          pc.readContract({ address: B, abi: CTFExchangeAbi, functionName, args } as any) as Promise<T>;
        const operator = getAddress(cfg.operator);
        if (!isSameAddress(await read<Address>("getCollateral"), cfg.jusdAddr)) problems.push("B.getCollateral() is not jUSD");
        if (!isSameAddress(await read<Address>("getCtf"), cfg.ctfAddr)) problems.push("B.getCtf() is not the CTF");
        if (!(await read<boolean>("isOperator", [operator]))) problems.push("the operator is not B's operator");
        const allowance = await pc.readContract({ address: getAddress(cfg.jusdAddr), abi: ERC20_ABI, functionName: "allowance", args: [operator, B] });
        if (allowance === 0n) problems.push("the operator has no jUSD allowance for B");
        const approved = await pc.readContract({ address: getAddress(cfg.ctfAddr), abi: ERC1155_ABI, functionName: "isApprovedForAll", args: [operator, B] });
        if (!approved) problems.push("the operator's CTF is not approved for B");
        const markets = await prisma.market.findMany({ select: { slug: true, yesTokenId: true, noTokenId: true, conditionId: true } });
        const missing: string[] = [];
        for (const m of markets) {
          const [complement, cid] = await read<readonly [bigint, Hex]>("registry", [BigInt(m.yesTokenId)]);
          if (complement !== BigInt(m.noTokenId) || cid.toLowerCase() !== m.conditionId.toLowerCase()) missing.push(m.slug);
        }
        if (missing.length > 0) problems.push(`${missing.length}/${markets.length} markets are not registered on B: ${missing.join(", ")}`);
        else log(`  ✓ all ${markets.length} Market rows are registered on B`);
        if (problems.length === 0) log(`  ✓ B has code, jUSD/CTF, the operator as operator, ${formatUnits(allowance, 6)} jUSD allowance and CTF approval`);
      }
      if (problems.length > 0) throw new Error(`refusing to activate erc1271:\n    - ${problems.join("\n    - ")}\n  run deploy-smart-wallets.ts (it resumes and registers)`);
    }

    if (current === target) {
      const c = await orderCounts(prisma, legacy, targetAddr);
      log(`· activeExchange is already ${target} — nothing changed, no re-quote posted`);
      log(`  OPEN/PARTIALLY_FILLED: ${c.live} on the active exchange, ${c.parked} parked (${c.parkedMm} of them MM)`);
      return;
    }

    // Wave 2F: the API must be able to honour the flip before the DB changes (and in --dry-run).
    const apiConf = await configExchange(args.api);
    const problems = apiReadinessProblems(apiConf, b);
    const verdict = readinessVerdict(target, problems);
    if (verdict === "refuse") {
      throw new Error(`WP9b wiring not live — refusing to flip (nothing written):\n    - ${problems.join("\n    - ")}`);
    }
    if (verdict === "warn") {
      log(`  ⚠ the API is not ready (${problems.join("; ")}); flipping back to legacy anyway — legacy is what it uses without WP9b's wiring`);
    } else log(`  ✓ API ready: on the fork, /config.activeExchange = ${JSON.stringify(apiConf?.activeExchange)}, /config.exchanges.erc1271 == B`);

    if (args.dryRun) {
      const c = await orderCounts(prisma, legacy, targetAddr);
      const blocker = requoteBlocker(apiConf);
      log(
        `· --dry-run: every check passed; would flip ${current} → ${target} (${targetAddr}) and then ` +
          (blocker ? `NOT post the MM re-quote (${blocker}) and exit 2 — run --requote-only once the API is up on the fork` : "post the MM re-quote"),
      );
      log(`  a flip now would park ${c.parked} OPEN/PARTIALLY_FILLED order(s) (${c.parkedMm} MM, which the re-quote replaces) and leave ${c.live} live`);
      log("  nothing was written and nothing was posted");
      return;
    }

    // Compare-and-set: only flip from the value we checked against.
    const updated = await prisma.chainConfig.updateMany({ where: { id: 1, activeExchange: current }, data: { activeExchange: target } });
    if (updated.count !== 1) throw new Error("ChainConfig.activeExchange changed under us — nothing written; re-run");
    log(`✓ ChainConfig.activeExchange: ${current} → ${target} (${targetAddr})`);
    const late = await prisma.chainJob.count({ where: { type: "SETTLE_MATCH", status: { in: ["PENDING", "RUNNING"] } } });
    if (late > 0) log(`  ⚠ ${late} SETTLE_MATCH job(s) appeared during the flip; they settle on the exchange stored in their payload`);

    const before = await orderCounts(prisma, legacy, targetAddr);
    log(`  now parked: ${before.parked} OPEN/PARTIALLY_FILLED order(s) (${before.parkedMm} MM, ${before.parked - before.parkedMm} users); ${before.live} on ${target}. Nothing was cancelled.`);

    // The /config read before the write: a flip to erc1271 got here only with it ready; a
    // legacy flip-back may have none, or one off the fork.
    const rq = await requoteAfterFlip(apiConf, () => postRequote(args.api), log);
    let exit: number = rq.exit;
    if (rq.ok) {
      const after = await orderCounts(prisma, legacy, targetAddr);
      log(`  after the re-quote: ${after.parked} parked (${after.parkedMm} MM), ${after.live} on ${target}`);
    }
    const conf = await configExchange(args.api);
    if (conf && isSameAddress(conf.exchange, targetAddr)) log(`✓ /config.exchange == ${targetAddr}${conf.activeExchange ? ` (activeExchange ${conf.activeExchange})` : ""}`);
    else {
      log(`✗ /config.exchange is ${conf?.exchange ?? "(no answer)"}, expected ${targetAddr} (WP9b's chain.ts reads activeExchange)`);
      exit = 2;
    }
    process.exitCode = exit;
  } finally {
    await prisma.$disconnect();
  }
}

/// Offline: the readiness gate, its verdict and the post-flip re-quote rule. No network, no DB.
async function selfTest(): Promise<number> {
  let passed = 0;
  let failed = 0;
  const check = (ok: boolean, label: string) => {
    if (ok) passed++;
    else failed++;
    console.log(`${ok ? "ok  " : "FAIL"}  ${label}`);
  };
  const B = getAddress("0xADdFC5A8e081398bC233f26A6616fa98B21F3F38");
  const A = getAddress("0x5CDb61BbEB1251637811776Dc336df5ae6893cE6");
  const live: ApiConfig = { chainId: 11155111, rpcUrl: "http://127.0.0.1:8545", exchange: A, activeExchange: "legacy", exchanges: { legacy: A, erc1271: B } };
  const has = (ps: string[], re: RegExp) => ps.some((p) => re.test(p));

  check(apiReadinessProblems(live, B).length === 0, "ready: live WP9b /config");
  check(apiReadinessProblems({ ...live, exchanges: { legacy: A, erc1271: B.toLowerCase() } }, B).length === 0, "ready: erc1271 compared case-insensitively");
  check(has(apiReadinessProblems(null, B), /did not answer/), "not ready: no /config");
  const pre = apiReadinessProblems({ chainId: 11155111, rpcUrl: "http://127.0.0.1:8545", exchange: A }, B);
  check(has(pre, /activeExchange is missing/) && has(pre, /erc1271 is null/), "not ready: a pre-WP9b /config (no activeExchange, no exchanges)");
  check(has(apiReadinessProblems({ ...live, activeExchange: null }, B), /activeExchange is missing/), "not ready: activeExchange null");
  check(has(apiReadinessProblems({ ...live, exchanges: { legacy: A, erc1271: null } }, B), /erc1271 is null, expected B/), "not ready: exchanges.erc1271 null");
  check(has(apiReadinessProblems({ ...live, exchanges: { legacy: A, erc1271: A } }, B), /expected B/), "not ready: exchanges.erc1271 is another address");
  check(has(apiReadinessProblems(live, null), /exchange1271Addr is not set/), "not ready: no B in ChainConfig");
  check(has(apiReadinessProblems({ ...live, chainId: 1 }, B), /chainId is 1/), "not ready: API on another chain");
  check(has(apiReadinessProblems({ ...live, rpcUrl: "https://sepolia.example/v3/KEY" }, B), /not a bare loopback/), "not ready: API on a remote RPC");

  check(readinessVerdict("erc1271", []) === "ok" && readinessVerdict("legacy", []) === "ok", "verdict: ready → ok");
  check(readinessVerdict("erc1271", ["x"]) === "refuse", "verdict: erc1271 without readiness → refuse");
  check(readinessVerdict("legacy", ["x"]) === "warn", "verdict: legacy without readiness → warn and flip back");

  // Step 6 after the flip: the re-quote is posted only to an API that answered and is on the fork.
  const run = async (conf: ApiConfig | null, ok = true) => {
    let posts = 0;
    const lines: string[] = [];
    const r = await requoteAfterFlip(conf, async () => (posts++, { ok, detail: ok ? "200" : "400 unknown action" }), (m) => lines.push(m));
    return { ...r, posts, text: lines.join("\n") };
  };
  const offFork = { ...live, rpcUrl: "https://sepolia.example/v3/KEY" };
  const legacyWarnOffFork = apiReadinessProblems(offFork, B);
  check(readinessVerdict("legacy", legacyWarnOffFork) === "warn", "legacy flip-back with the API off the fork: warn, the DB flip goes ahead");
  const rOff = await run(offFork);
  check(rOff.posts === 0 && !rOff.posted && rOff.exit === 2 && /--requote-only/.test(rOff.text) && /not on the fork/.test(rOff.text), "legacy warn path, API off the fork: no re-quote posted, exit 2, --requote-only hint");
  check(!rOff.text.includes("sepolia.example") && !rOff.text.includes("KEY"), "…and the remote rpcUrl is never echoed");
  const rChain = await run({ ...live, chainId: 1 });
  check(rChain.posts === 0 && rChain.exit === 2, "API on another chain: no re-quote posted, exit 2");
  const rDown = await run(null);
  check(rDown.posts === 0 && rDown.exit === 2 && /did not answer/.test(rDown.text), "API unreachable: no re-quote posted, exit 2");
  const rPre = await run({ chainId: 11155111, rpcUrl: "http://127.0.0.1:8545", exchange: A });
  check(rPre.posts === 1 && rPre.posted, "a pre-WP9b API on the fork (legacy warn path) still gets the re-quote");
  const rLive = await run(live);
  check(rLive.posts === 1 && rLive.ok && rLive.exit === 0, "ready API: re-quote posted once, exit 0");
  const rFail = await run(live, false);
  check(rFail.posts === 1 && !rFail.ok && rFail.exit === 2 && /--requote-only/.test(rFail.text), "re-quote answered non-2xx: exit 2 with the --requote-only hint");
  check(requoteBlocker(live) === null && requoteBlocker(null) !== null && requoteBlocker(offFork) !== null, "requoteBlocker: the same fork rule --requote-only uses");

  console.log(`set-active-exchange.ts self-test: ${passed} passed, ${failed} failed`);
  return failed;
}

if (process.argv[2] === "--self-test") {
  selfTest().then(
    (n) => process.exit(n === 0 ? 0 : 1),
    (e) => {
      console.error(e);
      process.exit(1);
    },
  );
} else {
  main().catch((e) => {
    console.error(`❌ ${(e as Error).message}`);
    process.exit(1);
  });
}
